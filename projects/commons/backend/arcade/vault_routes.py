"""The save vault's page API, and the part of the RomM API that Manic EMU uses to sync with it."""
from __future__ import annotations

import base64
import binascii
import gzip
import hashlib
import logging
import re
import tempfile
import threading
import time
import unicodedata
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from functools import partial
from pathlib import PurePosixPath
from typing import IO
from urllib.parse import quote
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile
from storage3.utils import StorageException

from commons_account.routes import current_user, current_user_live, require_live_user
from fridge.routes import Reply, replies_after_thaw
from .fridge_maps import STORE_ERRORS, FridgeMapAsset, own_fridge_files, stream_fridge_file, warm_fridge_file
from .save_vault import G1R, HISTORY_SHOWN, MAX_ROMS, SaveVault, UnknownDevice, VaultFull, VaultMissing, VaultUnavailable, describe

logger = logging.getLogger(__name__)

HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
ROM_LABEL = "roms"
POKEMON = "pokemon-gen1"
PLATFORMS = {"gba": (1, "Game Boy Advance"), "gbc": (2, "Game Boy Color"), "gb": (3, "Game Boy"),
             "nds": (4, "Nintendo DS")}
PLATFORM_BY_ID = {number: platform for platform, (number, _) in PLATFORMS.items()}
PICTURES = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp"}
MAX_PICTURE_BYTES = 2 * 1024 * 1024
MAX_ROM_BYTES = 64 * 1024 * 1024
MAX_DS_ROM_BYTES = 512 * 1024 * 1024
MAX_ADDED_ROM_BYTES = 32 * 1024 * 1024
MAX_ROM_UPLOADS = 8
MAX_PART_BYTES = 2 * 1024 * 1024
UPLOAD_IDLE_SECONDS = 600
UPLOAD_SECONDS = 3600
UPLOAD_LOST = "The upload was interrupted. Start it again."
PACK_BYTES = 1024 * 1024
GAME_BOY_LOGO = bytes.fromhex("ceed6666cc0d000b")
DS_LOGO_CHECKSUM = bytes.fromhex("56cf")
MAX_SAVE_BYTES = 1024 * 1024
# The largest DS cartridges save 8 MiB, and some emulators add a short footer.
MAX_DS_SAVE_BYTES = 8 * 1024 * 1024 + 1024
MAX_STATE_BYTES = 8 * 1024 * 1024
MAX_UPLOAD_BYTES = 12 * 1024 * 1024
MAX_SESSIONS = 100
MAX_SESSION_MS = 24 * 3600 * 1000
TOKEN = re.compile(r"cozysave_[A-Za-z0-9_-]{43}")
CARTRIDGE_CODE = re.compile(r"[A-Z0-9]{4}")
READ_TRIES = 3
MAX_ID = 2**63 - 1

router = APIRouter()


def vault(request: Request) -> SaveVault:
    return SaveVault(request.app.state.mcp_supabase)


def sent_token(request: Request) -> str:
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() == "basic":
        try:
            value = base64.b64decode(value, validate=True).decode().partition(":")[2]
        except (binascii.Error, UnicodeDecodeError):
            return ""
    elif scheme.lower() != "bearer":
        return ""
    return value.strip()


def device_user(request: Request) -> str:
    refused = HTTPException(401, "Create a new device password on the Saves page", headers=HEADERS)
    token = sent_token(request)
    if not TOKEN.fullmatch(token):
        raise refused
    try:
        request.state.vault_device, user_id = vault(request).device_owner(token)
        return user_id
    except UnknownDevice:
        raise refused from None


def platform_of(file_name: str) -> str | None:
    suffix = PurePosixPath(file_name).suffix.lower().removeprefix(".")
    return suffix if suffix in PLATFORMS else None


def rom_limit(platform: str) -> int:
    return MAX_DS_ROM_BYTES if platform == "nds" else MAX_ROM_BYTES


def save_limit(platform: str) -> int:
    return MAX_DS_SAVE_BYTES if platform == "nds" else MAX_SAVE_BYTES


def picture_type(file_name: str) -> str | None:
    return PICTURES.get(PurePosixPath(file_name).suffix.lower().removeprefix("."))


def fridge_files(request: Request, user_id: str) -> list[FridgeMapAsset]:
    """Games and pictures in one listing, so a page that shows both asks Fridge once."""
    return own_fridge_files(request, user_id, ROM_LABEL, lambda name, _label: bool(platform_of(name) or picture_type(name)))


def roms(request: Request, user_id: str) -> dict[str, FridgeMapAsset]:
    return {file.sha256: file for file in reversed(fridge_files(request, user_id))
            if (platform := platform_of(file.name)) and 0 < file.size <= rom_limit(platform) and len(file.name) <= 255}


def picture_names(file_name: str) -> tuple[str, str]:
    """The name itself, then the name without what differs between dumps: region tags, versions and the word Pokemon."""
    name = PurePosixPath(file_name).stem.casefold()
    plain = "".join(char for char in unicodedata.normalize("NFKD", name) if not unicodedata.combining(char))
    plain = re.sub(r"\([^)]*\)|\[[^\]]*\]|^\d{4} - |\bv?\d+(\.\d+)+\w*", " ", plain)
    return name, re.sub(r"pokemon|version|[\W_]", "", plain)


def covers(request: Request, user_id: str) -> dict[str, FridgeMapAsset]:
    """The player's pictures by name, the newest library first. A missing picture never stops a game."""
    try:
        files = fridge_files(request, user_id)
    except STORE_ERRORS:
        logger.warning("arcade save vault could not read Fridge", exc_info=True)
        return {}
    return {name: file for file in reversed(files) if picture_type(file.name) and 0 < file.size <= MAX_PICTURE_BYTES
            for name in picture_names(file.name) if name}


def cover_of(game: dict, pictures: dict[str, FridgeMapAsset]) -> FridgeMapAsset | None:
    exact, plain = picture_names(game["file_name"])
    return pictures.get(exact) or pictures.get(plain)


def cover_id(game: dict, pictures: dict[str, FridgeMapAsset]) -> str | None:
    cover = cover_of(game, pictures)
    return cover.sha256[:16] if cover else None


def send_cover(request: Request, user_id: str, game_id: int, headers: dict[str, str]) -> Reply:
    game = answer(vault(request).game, user_id, checked(game_id))
    cover = cover_of(game, covers(request, user_id))
    if cover is None:
        raise HTTPException(404, "No picture for that game", headers=headers)
    return stream_fridge_file(request, user_id, cover, headers, picture_type(cover.name))


def library(request: Request, user_id: str) -> tuple[list[dict], dict[str, FridgeMapAsset]]:
    """The player's games, and the ROMs in their Fridge now by hash. A game keeps its saves after its ROM is gone."""
    found = roms(request, user_id)
    games = vault(request).add_games(user_id, [
        {"rom_sha256": sha, "file_name": rom.name, "platform": platform_of(rom.name)} for sha, rom in found.items()])
    return games, found


def library_now(request: Request, user_id: str) -> tuple[list[dict], dict[str, FridgeMapAsset], bool]:
    """The library, or only what the vault knows and False while Cozy Fridge is not answering."""
    try:
        return *library(request, user_id), True
    except STORE_ERRORS:
        logger.warning("arcade save vault could not read Fridge", exc_info=True)
        return vault(request).games(user_id), {}, False


def available(game: dict, found: dict[str, FridgeMapAsset]) -> bool:
    return bool(game["rom_blob"]) or game["rom_sha256"] in found


def is_game(platform: str, head: bytes) -> bool:
    """The marks every cartridge header carries, because the console refuses to start without them."""
    if platform == "nds":
        return head[0x15C:0x15E] == DS_LOGO_CHECKSUM
    return head[0xB2:0xB3] == b"\x96" if platform == "gba" else head[0x104:0x10C] == GAME_BOY_LOGO


def cartridge_code(platform: str, head: bytes) -> str | None:
    if platform == "gba":
        raw = head[0xAC:0xB0]
    elif platform == "nds":
        raw = head[0x0C:0x10]
    elif len(head) > 0x143 and head[0x143] in (0x80, 0xC0):
        raw = head[0x13F:0x143]
    else:
        return None
    try:
        code = raw.decode("ascii")
    except UnicodeDecodeError:
        return None
    return code if CARTRIDGE_CODE.fullmatch(code) and any(char.isalpha() for char in code) else None


def answer(call, *args):
    try:
        return call(*args)
    except VaultMissing:
        raise HTTPException(404, "Not found", headers=HEADERS) from None
    except VaultFull:
        raise HTTPException(507, "Your save vault has reached its limit", headers=HEADERS) from None


def reply(body, status: int = 200) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers=HEADERS)


def attachment(data: bytes, file_name: str) -> Response:
    return Response(data, media_type="application/octet-stream", headers={
        **HEADERS, "Content-Disposition": f"attachment; filename*=UTF-8''{quote(file_name, safe='')}"})


def title(game: dict) -> str:
    return PurePosixPath(game["file_name"]).stem


def clean_name(value: str | None, fallback: str) -> str:
    name = (value or "").replace("\\", "/").rsplit("/", 1)[-1]
    return name if name.isprintable() and 1 <= len(name) <= 255 and name.strip(". ") else fallback


async def capped_form(request: Request):
    size = 0

    async def receive():
        nonlocal size
        message = await request.receive()
        size += len(message.get("body", b""))
        if size > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "Upload exceeds the size limit", headers=HEADERS)
        return message

    return await Request(request.scope, receive).form(max_files=2, max_fields=8)


async def read_capped(request: Request, limit: int) -> bytes:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > limit:
            raise HTTPException(413, "File exceeds the size limit", headers=HEADERS)
        body.extend(chunk)
    return bytes(body)


@dataclass
class Staged:
    upload_id: str
    file: IO[bytes]
    size: int = 0
    started: float = field(default_factory=time.monotonic)
    touched: float = field(default_factory=time.monotonic)
    lock: threading.Lock = field(default_factory=threading.Lock)


class Uploads:
    """Game files on their way in, one per player. A page sends small parts because the proxy ends a request after a minute."""

    def __init__(self):
        self.lock = threading.Lock()
        self.by_user: dict[str, Staged] = {}

    def add(self, user_id: str, upload_id: str, offset: int, part: bytes) -> int:
        staged = self._begin(user_id, upload_id) if offset == 0 else self._find(user_id, upload_id)
        with staged.lock:
            if staged.file.closed or (offset != staged.size and offset + len(part) != staged.size):
                raise HTTPException(409, UPLOAD_LOST, headers=HEADERS)
            if offset + len(part) > MAX_ADDED_ROM_BYTES:
                raise HTTPException(413, "Games can be up to 32 MB", headers=HEADERS)
            staged.file.seek(offset)
            staged.file.write(part)
            staged.size, staged.touched = offset + len(part), time.monotonic()
            return staged.size

    @contextmanager
    def finish(self, user_id: str, upload_id: str):
        staged = self._find(user_id, upload_id)
        if not staged.lock.acquire(blocking=False):
            raise HTTPException(409, UPLOAD_LOST, headers=HEADERS)
        try:
            if staged.file.closed:
                raise HTTPException(409, UPLOAD_LOST, headers=HEADERS)
            staged.file.seek(0)
            yield staged.file
        finally:
            with self.lock:
                staged.file.close()
                if self.by_user.get(user_id) is staged:
                    del self.by_user[user_id]
            staged.lock.release()

    def _begin(self, user_id: str, upload_id: str) -> Staged:
        with self.lock:
            now = time.monotonic()
            for owner, old in list(self.by_user.items()):
                stale = now - old.touched > UPLOAD_IDLE_SECONDS or now - old.started > UPLOAD_SECONDS
                if (owner == user_id or stale) and old.lock.acquire(blocking=False):
                    old.file.close()
                    old.lock.release()
                    del self.by_user[owner]
            if user_id in self.by_user or len(self.by_user) >= MAX_ROM_UPLOADS:
                raise HTTPException(503, "Other games are uploading. Try again in a few minutes.",
                                    headers={**HEADERS, "Retry-After": "60"})
            staged = self.by_user[user_id] = Staged(upload_id, tempfile.TemporaryFile())
            return staged

    def _find(self, user_id: str, upload_id: str) -> Staged:
        with self.lock:
            staged = self.by_user.get(user_id)
        if staged is None or staged.upload_id != upload_id:
            raise HTTPException(409, UPLOAD_LOST, headers=HEADERS)
        return staged


uploads = Uploads()


def pack(source: IO[bytes], packed: IO[bytes]) -> str:
    digest = hashlib.sha256()
    with gzip.GzipFile(fileobj=packed, mode="wb", compresslevel=6, mtime=0) as out:
        while chunk := source.read(PACK_BYTES):
            digest.update(chunk)
            out.write(chunk)
    packed.flush()
    return digest.hexdigest()


# ---- The Saves page

def web_save(row: dict, head_save_id: int | None) -> dict:
    return {**{key: row[key] for key in ("id", "bytes", "save_count", "info", "source", "held", "created_at")},
            "current": row["id"] == head_save_id}


@router.get("/vault")
def vault_overview(request: Request, user=Depends(current_user)):
    user_id, state = str(user.id), vault(request)
    games, found, fridge = library_now(request, user_id)
    pokemon = [game for game in state.pokemon(user_id) if game["head_at"]]
    pictures = covers(request, user_id) if fridge else {}
    waiting = Counter(row["game_id"] for row in state.held(user_id))
    return reply({
        "fridge": fridge,
        "devices": state.devices(user_id),
        "games": [{
            "id": game["id"], "name": title(game), "platform": PLATFORMS[game["platform"]][1],
            "cartridge_code": game.get("cartridge_code"), "current_save_id": game["head_save_id"],
            "available": is_available, "uploaded": bool(game["rom_blob"]), "saved_at": game["head_at"], "play_ms": game["play_ms"],
            "held": waiting[game["id"]], "cover": cover_id(game, pictures),
        } for game in games if (is_available := available(game, found)) or game["head_at"] or game["id"] in waiting] + [{
            "id": game["id"], "name": title(game), "platform": "Cozy Arcade", "player": POKEMON, "current_save_id": game["head_save_id"],
            "available": True, "uploaded": False, "saved_at": game["head_at"], "play_ms": 0, "held": waiting[game["id"]],
        } for game in pokemon],
    })


@router.put("/vault/uploads/{upload_id}")
async def vault_upload_part(upload_id: UUID, request: Request, offset: int = Query(ge=0, le=MAX_ADDED_ROM_BYTES),
                            user=Depends(current_user)):
    part = await read_capped(request, MAX_PART_BYTES)
    if not part:
        raise HTTPException(422, "That file is empty", headers=HEADERS)
    return reply({"received": await run_in_threadpool(uploads.add, str(user.id), str(upload_id), offset, part)})


@router.get("/vault/games/{game_id}/cover")
@replies_after_thaw
def vault_cover(game_id: int, request: Request, user=Depends(current_user)):
    return send_cover(request, str(user.id), game_id, HEADERS)


class NewGame(BaseModel):
    model_config = ConfigDict(extra="forbid")
    upload_id: UUID
    name: str = Field(min_length=1, max_length=255)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


@router.post("/vault/games")
def vault_add_game(body: NewGame, request: Request, user=Depends(current_user)):
    file_name = clean_name(body.name, "")
    platform = platform_of(file_name)
    if platform is None:
        raise HTTPException(422, "Choose a .gba, .gbc, .gb or .nds file", headers=HEADERS)
    user_id = str(user.id)
    with uploads.finish(user_id, str(body.upload_id)) as source, tempfile.NamedTemporaryFile() as packed:
        head = source.read(512)
        size = source.seek(0, 2)
        source.seek(0)
        if not is_game(platform, head):
            raise HTTPException(422, f"That file is not a {PLATFORMS[platform][1]} game", headers=HEADERS)
        if pack(source, packed) != body.sha256:
            raise HTTPException(422, "The upload was damaged on the way. Try again.", headers=HEADERS)
        try:
            game_id = vault(request).add_rom(user_id, body.sha256, file_name, platform, size, packed.name,
                                             cartridge_code(platform, head))
        except VaultFull:
            raise HTTPException(507, f"You can keep {MAX_ROMS} games here. Remove one first.", headers=HEADERS) from None
    return reply({"id": game_id}, 201)


@router.delete("/vault/games/{game_id}/rom")
def vault_remove_rom(game_id: int, request: Request, user=Depends(current_user_live)):
    require_live_user(user)
    answer(vault(request).remove_rom, str(user.id), checked(game_id))
    return reply({"ok": True})


@router.get("/vault/games/{game_id}/saves")
def vault_history(game_id: int, request: Request, user=Depends(current_user),
                  before: int | None = Query(None, gt=0, le=MAX_ID)):
    state, user_id = vault(request), str(user.id)
    game = answer(state.any_game, user_id, checked(game_id))
    rows = state.saves(user_id, game["id"], "save", before)
    return reply({"saves": [web_save(row, game["head_save_id"]) for row in rows], "more": len(rows) == HISTORY_SHOWN})


@router.post("/vault/games/{game_id}/saves")
async def vault_upload(game_id: int, request: Request, user=Depends(current_user)):
    state, user_id = vault(request), str(user.id)
    game = await run_in_threadpool(answer, state.game, user_id, checked(game_id))
    data = await read_capped(request, save_limit(game["platform"]))
    if not data:
        raise HTTPException(422, "That file is empty", headers=HEADERS)
    result = await run_in_threadpool(answer, state.push, user_id, game["id"], "save", f"{title(game)}.sav"[-255:], data, "web")
    return reply({"id": result["save"]["id"], "current": result["current"], "held": result["save"]["held"]})


class CarryOver(BaseModel):
    model_config = ConfigDict(extra="forbid")
    from_game_id: int = Field(gt=0, le=MAX_ID)
    # The save the player was shown as current, or 0. Pages from before 0122 leave it out.
    current_save_id: int | None = Field(None, ge=0, le=MAX_ID)


@router.post("/vault/games/{game_id}/saves/carry-over")
def vault_carry_over(game_id: int, body: CarryOver, request: Request, user=Depends(current_user)):
    state, user_id = vault(request), str(user.id)
    target_id, source_id = checked(game_id), checked(body.from_game_id)
    target = answer(state.game, user_id, target_id)
    source = answer(state.game, user_id, source_id)
    if source["id"] == target["id"]:
        raise HTTPException(422, "Choose another game to continue from", headers=HEADERS)
    if source["platform"] != target["platform"]:
        raise HTTPException(422, "Choose a game for the same console", headers=HEADERS)
    data = None
    for _ in range(READ_TRIES):
        if source["head_save_id"] is None:
            raise HTTPException(422, "That game has no save yet", headers=HEADERS)
        try:
            head = state.save(user_id, source["head_save_id"], "save")
            if head["info"].get("blank"):
                raise HTTPException(422, "Blank saves cannot be copied", headers=HEADERS)
            if head["bytes"] > save_limit(target["platform"]):
                raise HTTPException(413, "File exceeds the size limit", headers=HEADERS)
            data = state.read(user_id, head)
        except (VaultMissing, StorageException, httpx.HTTPError):
            source = answer(state.game, user_id, source_id)
            continue
        break
    if data is None:
        raise HTTPException(503, "That save is not available right now", headers={**HEADERS, "Retry-After": "5"})
    if not data or describe(data)["info"].get("blank"):
        raise HTTPException(422, "Blank saves cannot be copied", headers=HEADERS)
    if len(data) > save_limit(target["platform"]):
        raise HTTPException(413, "File exceeds the size limit", headers=HEADERS)
    shown = body.current_save_id if body.current_save_id is not None else target["head_save_id"] or 0
    result = answer(partial(state.push, chosen=True, based_on=shown), user_id, target["id"], "save",
                    f"{title(target)}.sav"[-255:], data, "web")
    return reply({"id": result["save"]["id"], "current": result["current"], "copied": result["stored"]})


@router.get("/vault/games/{game_id}/saves/{save_id}/file")
def vault_download(game_id: int, save_id: int, request: Request, user=Depends(current_user)):
    state, user_id = vault(request), str(user.id)
    game = answer(state.any_game, user_id, checked(game_id))
    save = answer(state.save, user_id, checked(save_id), "save")
    if save["game_id"] != game["id"]:
        raise HTTPException(404, "Not found", headers=HEADERS)
    return attachment(state.read(user_id, save), game["file_name"] if game["platform"] == G1R else f"{title(game)}.sav")


@router.post("/vault/games/{game_id}/saves/{save_id}/use")
def vault_use(game_id: int, save_id: int, request: Request, user=Depends(current_user)):
    answer(vault(request).use, str(user.id), checked(game_id), checked(save_id))
    return reply({"ok": True})


@router.post("/vault/games/{game_id}/saves/{save_id}/dismiss")
def vault_dismiss(game_id: int, save_id: int, request: Request, user=Depends(current_user)):
    answer(vault(request).dismiss, str(user.id), checked(game_id), checked(save_id))
    return reply({"ok": True})


class NewDevice(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label: str = Field(min_length=1, max_length=40)

    @field_validator("label")
    @classmethod
    def readable(cls, value: str) -> str:
        if not value.isprintable() or not value.strip():
            raise ValueError("Use a short plain name")
        return value.strip()


@router.post("/vault/devices")
def vault_add_device(body: NewDevice, request: Request, user=Depends(current_user_live)):
    require_live_user(user)
    try:
        return reply(vault(request).add_device(str(user.id), body.label), 201)
    except VaultFull:
        raise HTTPException(409, "Remove a device before adding another", headers=HEADERS) from None


@router.delete("/vault/devices/{device_id}")
def vault_remove_device(device_id: UUID, request: Request, user=Depends(current_user_live)):
    require_live_user(user)
    if not vault(request).remove_device(str(user.id), str(device_id)):
        raise HTTPException(404, "Not found", headers=HEADERS)
    return reply({"ok": True})


# ---- RomM, as Manic EMU calls it

romm = APIRouter(prefix="/vault/romm/api")
# Manic asks for a cover at this address on the server's host, whatever path its RomM address has.
MANIC_COVERS = "/assets/romm/resources/cozy"
manic_covers = APIRouter(prefix=MANIC_COVERS)


def checked(number: int) -> int:
    if not 0 < number <= MAX_ID:
        raise HTTPException(404, "Not found", headers=HEADERS)
    return number


def romm_time(value: str | None) -> str | None:
    return datetime.fromisoformat(value).isoformat(timespec="microseconds") if value else None


def romm_rom(game: dict, rom: FridgeMapAsset | None, cover: FridgeMapAsset | None = None) -> dict:
    number, name = PLATFORMS[game["platform"]]
    size = game["rom_bytes"] or (rom.size if rom else None)
    return {
        "id": game["id"], "name": title(game), "fs_name": game["file_name"], **({"fs_size_bytes": size} if size else {}),
        "platform_id": number, "platform_display_name": name, "has_manual": False,
        **({"path_cover_large": f"{MANIC_COVERS}/{game['id']}/{cover.sha256[:16]}"} if cover else {}),
        "rom_user": {"last_played": romm_time(game["last_played_at"])},
    }


def romm_save(request: Request, row: dict, head_save_id: int | None, head_at: str | None) -> dict:
    route = "romm_save_file" if row["kind"] == "save" else "romm_state_file"
    return {
        "id": row["id"], "rom_id": row["game_id"], "file_name": row["file_name"], "file_size_bytes": row["bytes"],
        "download_path": request.url_for(route, save_id=row["id"]).path, "emulator": None, "screenshot": None,
        "updated_at": romm_time(head_at if row["id"] == head_save_id else row["created_at"]),
    }


def romm_library(request: Request, user_id: str) -> tuple[list[dict], dict[str, FridgeMapAsset]]:
    try:
        return library(request, user_id)
    except STORE_ERRORS:
        logger.warning("arcade save vault could not read Fridge", exc_info=True)
        games = vault(request).games(user_id)
        if any(game["rom_blob"] for game in games):
            return games, {}
        raise HTTPException(503, "Cozy Fridge is not answering", headers={**HEADERS, "Retry-After": "5"}) from None


@romm.get("/platforms")
def romm_platforms(request: Request, user_id: str = Depends(device_user)):
    games, found = romm_library(request, user_id)
    here = [game["platform"] for game in games if available(game, found)]
    return reply([{"id": number, "name": name, "rom_count": here.count(platform)}
                  for platform, (number, name) in PLATFORMS.items() if platform in here])


@romm.get("/roms")
def romm_roms(request: Request, user_id: str = Depends(device_user), platform_id: int | None = None,
              search_term: str = Query("", max_length=200), limit: int = Query(250, ge=1, le=1000),
              offset: int = Query(0, ge=0, le=100000)):
    games, found = romm_library(request, user_id)
    items = [game for game in games if available(game, found)
             and platform_id in (None, PLATFORMS[game["platform"]][0])
             and search_term.strip().lower() in game["file_name"].lower()]
    pictures = covers(request, user_id)
    return reply({"items": [romm_rom(game, found.get(game["rom_sha256"]), cover_of(game, pictures))
                            for game in items[offset:offset + limit]],
                  "total": len(items), "limit": limit, "offset": offset})


@romm.get("/roms/{rom_id}")
def romm_one_rom(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    game = answer(vault(request).game, user_id, checked(rom_id))
    cover = cover_of(game, covers(request, user_id))
    if cover:
        warm_fridge_file(request, user_id, cover)
    if game["rom_blob"]:
        return reply(romm_rom(game, None, cover))
    try:
        rom = roms(request, user_id).get(game["rom_sha256"])
    except STORE_ERRORS:
        rom = None
    if rom:
        warm_fridge_file(request, user_id, rom)
    return reply(romm_rom(game, rom, cover))


@manic_covers.get("/{rom_id}/{version}")
@replies_after_thaw
def romm_cover(rom_id: int, version: str, request: Request, user_id: str = Depends(device_user)):
    return send_cover(request, user_id, rom_id, HEADERS)


def added_rom(request: Request, user_id: str, game: dict, headers: dict[str, str]) -> StreamingResponse:
    try:
        data = vault(request).open_rom(user_id, game)
    except VaultUnavailable:
        raise HTTPException(503, "That game file is not available right now", headers={**HEADERS, "Retry-After": "5"}) from None
    close = getattr(data, "close", None)
    return StreamingResponse(
        data,
        media_type="application/octet-stream",
        headers={**headers, "Content-Length": str(game["rom_bytes"])},
        background=BackgroundTask(close) if callable(close) else None,
    )


@romm.get("/roms/{rom_id}/content/{file_name:path}")
@replies_after_thaw
def romm_rom_file(rom_id: int, file_name: str, request: Request, user_id: str = Depends(device_user)):
    game = answer(vault(request).game, user_id, checked(rom_id))
    if game["rom_blob"]:
        return added_rom(request, user_id, game, HEADERS)
    try:
        found = roms(request, user_id)
    except STORE_ERRORS:
        logger.warning("arcade save vault could not read Fridge", exc_info=True)
        raise HTTPException(503, "Cozy Fridge is not answering", headers={**HEADERS, "Retry-After": "5"}) from None
    rom = found.get(game["rom_sha256"])
    if rom is None:
        raise HTTPException(404, "Add that game again on the Saves page", headers=HEADERS)
    return stream_fridge_file(request, user_id, rom, HEADERS)


@romm.put("/roms/{rom_id}")
async def romm_edit_rom(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    """Manic sends a name and cover before each save and gives up if this fails. Neither is kept."""
    async for _ in request.stream():
        pass
    return reply(romm_rom(await run_in_threadpool(answer, vault(request).game, user_id, checked(rom_id)), None))


@romm.put("/roms/{rom_id}/props")
async def romm_props(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    if not await run_in_threadpool(vault(request).played, user_id, checked(rom_id), 0):
        raise HTTPException(404, "Not found", headers=HEADERS)
    return reply({"rom_id": rom_id})


@romm.get("/saves")
def romm_saves(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    """Only the current save, so a device never picks an older or held one."""
    state = vault(request)
    game = answer(state.game, user_id, checked(rom_id))
    if game["head_save_id"] is None:
        return reply([])
    head = answer(state.save, user_id, game["head_save_id"], "save")
    return reply([romm_save(request, head, game["head_save_id"], game["head_at"])])


@romm.get("/states")
def romm_states(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    state = vault(request)
    game = answer(state.game, user_id, checked(rom_id))
    return reply([romm_save(request, row, None, None) for row in state.saves(user_id, game["id"], "state")])


async def romm_push(request: Request, user_id: str, rom_id: int, kind: str, limit: int) -> JSONResponse:
    form = await capped_form(request)
    try:
        sent = form.get(f"{kind}File")
        if not isinstance(sent, UploadFile):
            raise HTTPException(422, f"Send the file as {kind}File", headers=HEADERS)
        data = await sent.read(limit + 1)
        name = clean_name(sent.filename, f"game.{'sav' if kind == 'save' else 'manicstate'}")
    finally:
        await form.close()
    if not data:
        raise HTTPException(422, "That file is empty", headers=HEADERS)
    if len(data) > limit:
        raise HTTPException(413, "File exceeds the size limit", headers=HEADERS)
    game = await run_in_threadpool(answer, vault(request).game, user_id, checked(rom_id))
    if kind == "save" and len(data) > save_limit(game["platform"]):
        raise HTTPException(413, "File exceeds the size limit", headers=HEADERS)
    push = partial(vault(request).push, device_id=request.state.vault_device)
    result = await run_in_threadpool(answer, push, user_id, checked(rom_id), kind, name, data, "device")
    head = result["save"]["id"] if result["current"] else None
    return reply(romm_save(request, result["save"], head, result["head_at"]))


@romm.post("/saves")
async def romm_push_save(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    return await romm_push(request, user_id, rom_id, "save", MAX_DS_SAVE_BYTES)


@romm.post("/states")
async def romm_push_state(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    return await romm_push(request, user_id, rom_id, "state", MAX_STATE_BYTES)


def saved_file(request: Request, user_id: str, save_id: int, kind: str) -> Response:
    state = vault(request)
    row = answer(state.save, user_id, checked(save_id), kind)
    data = state.read(user_id, row)
    if kind == "save":
        state.device_loaded(user_id, request.state.vault_device, row)
    return attachment(data, row["file_name"])


@romm.get("/saves/{save_id}/content", name="romm_save_file")
def romm_save_file(save_id: int, request: Request, user_id: str = Depends(device_user)):
    return saved_file(request, user_id, save_id, "save")


@romm.get("/states/{save_id}/content", name="romm_state_file")
def romm_state_file(save_id: int, request: Request, user_id: str = Depends(device_user)):
    return saved_file(request, user_id, save_id, "state")


@romm.get("/play-sessions")
def romm_play_sessions(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    """One session with the whole total, because Manic replaces its own total with the sum of these."""
    game = answer(vault(request).game, user_id, checked(rom_id))
    if not game["play_ms"]:
        return reply([])
    at = romm_time(game["last_played_at"])
    return reply([{"id": game["id"], "rom_id": game["id"], "start_time": at, "end_time": at, "duration_ms": game["play_ms"]}])


class PlaySession(BaseModel):
    rom_id: int = Field(gt=0, le=MAX_ID)
    duration_ms: int = Field(ge=0, le=MAX_SESSION_MS)


class PlaySessions(BaseModel):
    sessions: list[PlaySession] = Field(max_length=MAX_SESSIONS)


@romm.post("/play-sessions")
def romm_add_play_sessions(body: PlaySessions, request: Request, user_id: str = Depends(device_user)):
    totals: dict[int, int] = {}
    for session in body.sessions:
        totals[session.rom_id] = totals.get(session.rom_id, 0) + session.duration_ms
    for rom_id, milliseconds in totals.items():
        vault(request).played(user_id, rom_id, milliseconds)
    return reply({"created_count": len(body.sessions)}, 201)


router.include_router(romm)
