"""The save vault's page API, and the part of the RomM API that Manic EMU uses to sync with it."""
from __future__ import annotations

import base64
import binascii
import logging
import re
import threading
import time
from collections import OrderedDict
from datetime import datetime
from pathlib import PurePosixPath
from urllib.parse import quote
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

from commons_account.routes import current_user, current_user_live, require_live_user
from connector_auth import hash_bearer_token

from .fridge_maps import STORE_ERRORS, FridgeMapAsset, own_fridge_files, stream_fridge_file, warm_fridge_file
from .save_vault import SaveVault, UnknownDevice, VaultFull, VaultMissing

logger = logging.getLogger(__name__)

HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
ROM_LABEL = "roms"
PLATFORMS = {"gba": (1, "Game Boy Advance"), "gbc": (2, "Game Boy Color"), "gb": (3, "Game Boy")}
PLATFORM_BY_ID = {number: platform for platform, (number, _) in PLATFORMS.items()}
MAX_ROM_BYTES = 64 * 1024 * 1024
MAX_SAVE_BYTES = 1024 * 1024
MAX_STATE_BYTES = 8 * 1024 * 1024
MAX_UPLOAD_BYTES = 12 * 1024 * 1024
MAX_SESSIONS = 100
MAX_SESSION_MS = 24 * 3600 * 1000
TOKEN = re.compile(r"cozysave_[A-Za-z0-9_-]{43}")
FAILED_TOKENS_PER_MINUTE = 30
MAX_ADDRESSES = 2000
MAX_ID = 2**63 - 1

router = APIRouter()


def vault(request: Request) -> SaveVault:
    return SaveVault(request.app.state.mcp_supabase)


class TokenAttempts:
    """Slows guessing per address. A token that has worked in this process is never slowed."""

    def __init__(self):
        self.lock = threading.Lock()
        self.failed: OrderedDict[str, list[float]] = OrderedDict()
        self.good: OrderedDict[str, None] = OrderedDict()

    def allowed(self, address: str, token_hash: str) -> bool:
        with self.lock:
            recent = [at for at in self.failed.get(address, []) if time.monotonic() - at < 60]
            return token_hash in self.good or len(recent) < FAILED_TOKENS_PER_MINUTE

    def record(self, address: str, token_hash: str, worked: bool) -> None:
        with self.lock:
            if worked:
                self.good[token_hash] = None
                self.good.move_to_end(token_hash)
            else:
                self.good.pop(token_hash, None)
                self.failed[address] = [*self.failed.pop(address, []), time.monotonic()][-FAILED_TOKENS_PER_MINUTE:]
            for known in (self.failed, self.good):
                while len(known) > MAX_ADDRESSES:
                    known.popitem(last=False)


attempts = TokenAttempts()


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
    address, token_hash = request.client.host if request.client else "", hash_bearer_token(token)
    if not attempts.allowed(address, token_hash):
        raise HTTPException(429, "Too many attempts. Try again in a minute.", headers={**HEADERS, "Retry-After": "60"})
    try:
        user_id = vault(request).device_user(token)
    except UnknownDevice:
        attempts.record(address, token_hash, False)
        raise refused from None
    attempts.record(address, token_hash, True)
    return user_id


def platform_of(file_name: str) -> str | None:
    suffix = PurePosixPath(file_name).suffix.lower().removeprefix(".")
    return suffix if suffix in PLATFORMS else None


def roms(request: Request, user_id: str) -> dict[str, FridgeMapAsset]:
    files = own_fridge_files(request, user_id, ROM_LABEL, lambda name, _label: platform_of(name) is not None)
    return {file.sha256: file for file in reversed(files) if 0 < file.size <= MAX_ROM_BYTES and len(file.name) <= 255}


def library(request: Request, user_id: str) -> tuple[list[dict], dict[str, FridgeMapAsset]]:
    """The player's games, and the ROMs in their Fridge now by hash. A game keeps its saves after its ROM is gone."""
    found = roms(request, user_id)
    games = vault(request).add_games(user_id, [
        {"rom_sha256": sha, "file_name": rom.name, "platform": platform_of(rom.name)} for sha, rom in found.items()])
    return games, found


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


# ---- The Saves page

def web_save(row: dict, head_save_id: int | None) -> dict:
    return {**{key: row[key] for key in ("id", "bytes", "save_count", "info", "source", "held", "created_at")},
            "current": row["id"] == head_save_id}


@router.get("/vault")
def vault_overview(request: Request, user=Depends(current_user)):
    user_id, state = str(user.id), vault(request)
    try:
        games, found = library(request, user_id)
        fridge = True
    except STORE_ERRORS:
        logger.warning("arcade save vault could not read Fridge", exc_info=True)
        games, found, fridge = state.games(user_id), {}, False
    waiting = [row["game_id"] for row in state.held(user_id)]
    return reply({
        "fridge": fridge,
        "devices": state.devices(user_id),
        "games": [{
            "id": game["id"], "name": title(game), "platform": PLATFORMS[game["platform"]][1],
            "in_fridge": game["rom_sha256"] in found, "saved_at": game["head_at"], "play_ms": game["play_ms"],
            "held": waiting.count(game["id"]),
        } for game in games],
    })


@router.get("/vault/games/{game_id}/saves")
def vault_history(game_id: int, request: Request, user=Depends(current_user)):
    state, user_id = vault(request), str(user.id)
    game = answer(state.game, user_id, checked(game_id))
    return reply({"saves": [web_save(row, game["head_save_id"]) for row in state.saves(user_id, game["id"], "save")]})


@router.post("/vault/games/{game_id}/saves")
async def vault_upload(game_id: int, request: Request, user=Depends(current_user)):
    data = await read_capped(request, MAX_SAVE_BYTES)
    if not data:
        raise HTTPException(422, "That file is empty", headers=HEADERS)
    state, user_id = vault(request), str(user.id)
    game = await run_in_threadpool(answer, state.game, user_id, checked(game_id))
    result = await run_in_threadpool(answer, state.push, user_id, game["id"], "save", f"{title(game)}.sav"[-255:], data, "web")
    return reply({"id": result["save"]["id"], "current": result["current"], "held": result["save"]["held"]})


@router.get("/vault/games/{game_id}/saves/{save_id}/file")
def vault_download(game_id: int, save_id: int, request: Request, user=Depends(current_user)):
    state, user_id = vault(request), str(user.id)
    game = answer(state.game, user_id, checked(game_id))
    save = answer(state.save, user_id, checked(save_id), "save")
    if save["game_id"] != game["id"]:
        raise HTTPException(404, "Not found", headers=HEADERS)
    return attachment(state.read(user_id, save), f"{title(game)}.sav")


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


def checked(number: int) -> int:
    if not 0 < number <= MAX_ID:
        raise HTTPException(404, "Not found", headers=HEADERS)
    return number


def romm_time(value: str | None) -> str | None:
    return datetime.fromisoformat(value).isoformat(timespec="microseconds") if value else None


def romm_rom(game: dict, rom: FridgeMapAsset | None) -> dict:
    number, name = PLATFORMS[game["platform"]]
    return {
        "id": game["id"], "name": title(game), "fs_name": game["file_name"], "fs_size_bytes": rom.size if rom else 0,
        "platform_id": number, "platform_display_name": name, "has_manual": False,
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
        raise HTTPException(503, "Cozy Fridge is not answering", headers={**HEADERS, "Retry-After": "5"}) from None


@romm.get("/platforms")
def romm_platforms(request: Request, user_id: str = Depends(device_user)):
    games, found = romm_library(request, user_id)
    here = [game["platform"] for game in games if game["rom_sha256"] in found]
    return reply([{"id": number, "name": name, "rom_count": here.count(platform)}
                  for platform, (number, name) in PLATFORMS.items() if platform in here])


@romm.get("/roms")
def romm_roms(request: Request, user_id: str = Depends(device_user), platform_id: int | None = None,
              search_term: str = Query("", max_length=200), limit: int = Query(250, ge=1, le=1000),
              offset: int = Query(0, ge=0, le=100000)):
    games, found = romm_library(request, user_id)
    items = [game for game in games if game["rom_sha256"] in found
             and platform_id in (None, PLATFORMS[game["platform"]][0])
             and search_term.strip().lower() in game["file_name"].lower()]
    return reply({"items": [romm_rom(game, found[game["rom_sha256"]]) for game in items[offset:offset + limit]],
                  "total": len(items), "limit": limit, "offset": offset})


@romm.get("/roms/{rom_id}")
def romm_one_rom(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    game = answer(vault(request).game, user_id, checked(rom_id))
    try:
        rom = roms(request, user_id).get(game["rom_sha256"])
    except STORE_ERRORS:
        rom = None
    if rom:
        warm_fridge_file(request, user_id, rom)
    return reply(romm_rom(game, rom))


@romm.get("/roms/{rom_id}/content/{file_name:path}")
def romm_rom_file(rom_id: int, file_name: str, request: Request, user_id: str = Depends(device_user)):
    game = answer(vault(request).game, user_id, checked(rom_id))
    _, found = romm_library(request, user_id)
    rom = found.get(game["rom_sha256"])
    if rom is None:
        raise HTTPException(404, "That game is not in your Fridge", headers=HEADERS)
    return stream_fridge_file(request, user_id, rom, HEADERS)


@romm.put("/roms/{rom_id}")
async def romm_edit_rom(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    """Manic sends a name and cover before each save and gives up if this fails. Neither is kept."""
    await read_capped(request, MAX_UPLOAD_BYTES)
    return reply(romm_rom(await run_in_threadpool(answer, vault(request).game, user_id, checked(rom_id)), None))


@romm.put("/roms/{rom_id}/props")
async def romm_props(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    await read_capped(request, MAX_UPLOAD_BYTES)
    await run_in_threadpool(answer, vault(request).played, user_id, checked(rom_id), 0)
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
    result = await run_in_threadpool(answer, vault(request).push, user_id, checked(rom_id), kind, name, data, "device")
    head = result["save"]["id"] if result["current"] else None
    return reply(romm_save(request, result["save"], head, result["head_at"]))


@romm.post("/saves")
async def romm_push_save(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    return await romm_push(request, user_id, rom_id, "save", MAX_SAVE_BYTES)


@romm.post("/states")
async def romm_push_state(rom_id: int, request: Request, user_id: str = Depends(device_user)):
    return await romm_push(request, user_id, rom_id, "state", MAX_STATE_BYTES)


def saved_file(request: Request, user_id: str, save_id: int, kind: str) -> Response:
    state = vault(request)
    row = answer(state.save, user_id, checked(save_id), kind)
    return attachment(state.read(user_id, row), row["file_name"])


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
        answer(vault(request).played, user_id, rom_id, milliseconds)
    return reply({"created_count": len(body.sessions)}, 201)


router.include_router(romm)
