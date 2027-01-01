"""Every emulator save a player sends, kept in private Storage with its history in Postgres."""
from __future__ import annotations

import gzip
import hashlib
import logging
import secrets
import threading
import zlib
from collections.abc import Iterator
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import httpx
from postgrest.exceptions import APIError
from storage3.utils import StorageException

from connector_auth import hash_bearer_token, resolve_row_by_token

from . import gen3_save
from .package_store import BUCKET

logger = logging.getLogger(__name__)


class HideLinkTokens(logging.Filter):
    """httpx logs every address it opens, and a signed Storage link is enough to download a file."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(arg.copy_with(query=None) if isinstance(arg, httpx.URL) and "token" in arg.params else arg
                                for arg in record.args)
        return True


logging.getLogger("httpx").addFilter(HideLinkTokens())

TOKEN_PREFIX = "cozysave_"
TOKEN_COLUMNS = "id,user_id,token_hash,last_used_at"
DEVICE_COLUMNS = "id,label,created_at,last_used_at"
GAME_COLUMNS = "id,rom_sha256,file_name,platform,cartridge_code,head_save_id,head_at,play_ms,last_played_at,rom_blob,rom_bytes"
SAVE_COLUMNS = "id,game_id,kind,file_name,blob,bytes,save_count,info,source,held,created_at,content_sha256,file_sha256"
MAX_DEVICES = 10
MAX_GAMES = 500
G1R = "g1r"
G1R_SLOTS = 5
MAX_ROMS = 10
ROM_LINK_SECONDS = 60
MAX_STATES_PER_GAME = 20
DAILY_SAVES = 300
MAX_TOTAL_BYTES = 512 * 1024 * 1024
MAX_PLAY_BYTES = 256 * 1024 * 1024
HISTORY_SHOWN = 100
USED_EVERY = timedelta(minutes=5)
NOT_NULL_VIOLATION = "23502"


class VaultMissing(Exception):
    pass


class VaultFull(Exception):
    pass


class VaultUnavailable(Exception):
    pass


class UnknownDevice(Exception):
    pass


class RomStream:
    """Streams an unpacked ROM and idempotently closes the upstream response and client."""

    def __init__(self, http: httpx.Client, response: httpx.Response):
        self._http = http
        self._response = response
        self._lock = threading.Lock()
        self._closed = False
        self._raw: Iterator[bytes] | None = None
        self._unpack = None
        self._tail = b""

    def __iter__(self) -> RomStream:
        return self

    def __next__(self) -> bytes:
        if self._closed:
            raise StopIteration
        try:
            if self._raw is None:
                self._raw = iter(self._response.iter_raw(1 << 16))
                self._unpack = zlib.decompressobj(wbits=31)
            while not self._tail:
                try:
                    self._tail = next(self._raw)
                except StopIteration:
                    out = self._unpack.flush()
                    self.close()
                    return out
            out = self._unpack.decompress(self._tail, 1 << 20)
            self._tail = self._unpack.unconsumed_tail
            return out
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
        try:
            self._response.close()
        finally:
            self._http.close()

    def __enter__(self) -> RomStream:
        return self

    def __exit__(self, *_exc) -> None:
        self.close()

    def __del__(self) -> None:
        self.close()


def describe(data: bytes) -> dict:
    """What a battery save says about itself. The clock an emulator appends after a 128 KiB save is not progress."""
    save = gen3_save.read(data)
    if save is None:
        blank = len(set(data[:len(data) // 512 * 512] or data)) == 1
        return {"content_sha256": hashlib.sha256(data).hexdigest(), "info": {"blank": True} if blank else {}}
    return {
        "content_sha256": hashlib.sha256(data[:gen3_save.SAVE_BYTES]).hexdigest(),
        "save_count": save.count, "trainer_id": save.trainer_id,
        "info": {"trainer": save.trainer, "play_seconds": save.play_seconds},
    }


def file_sha256(save: dict) -> str | None:
    """The hash of the stored file, or None for a save kept before 0119 whose content hash left its clock out."""
    if save["file_sha256"] or (save["save_count"] is not None and save["bytes"] != gen3_save.SAVE_BYTES):
        return save["file_sha256"]
    return save["content_sha256"]


class SaveVault:
    """Callers pass the signed-in or token-verified user id, and every query is limited to it."""

    def __init__(self, client):
        self.client = client

    def add_device(self, user_id: str, label: str) -> dict:
        if len(self.devices(user_id)) >= MAX_DEVICES:
            raise VaultFull
        token = TOKEN_PREFIX + secrets.token_urlsafe(32)
        row = self.client.table("arcade_vault_tokens").insert(
            {"user_id": user_id, "label": label, "token_hash": hash_bearer_token(token)}).execute().data[0]
        return {**{key: row[key] for key in DEVICE_COLUMNS.split(",")}, "token": token}

    def devices(self, user_id: str) -> list[dict]:
        return (self.client.table("arcade_vault_tokens").select(DEVICE_COLUMNS).eq("user_id", user_id)
                .order("created_at").execute().data)

    def remove_device(self, user_id: str, device_id: str) -> bool:
        return bool(self.client.table("arcade_vault_tokens").delete().eq("user_id", user_id).eq("id", device_id)
                    .execute().data)

    def device_owner(self, token: str) -> tuple[str, str]:
        """The device and the player it belongs to."""
        row = resolve_row_by_token(self.client, "arcade_vault_tokens", token, prefix=TOKEN_PREFIX,
                                   columns=TOKEN_COLUMNS, error_type=UnknownDevice)
        now = datetime.now(timezone.utc)
        used = row["last_used_at"]
        if used is None or now - datetime.fromisoformat(used) > USED_EVERY:
            (self.client.table("arcade_vault_tokens").update({"last_used_at": now.isoformat()})
             .eq("id", row["id"]).execute())
        return row["id"], row["user_id"]

    def games(self, user_id: str) -> list[dict]:
        """The player's cartridge games."""
        rows = (self.client.table("arcade_vault_games").select(GAME_COLUMNS).eq("user_id", user_id)
                .order("file_name").limit(MAX_GAMES + G1R_SLOTS).execute().data)
        return [row for row in rows if row.get("platform") != G1R]

    def pokemon(self, user_id: str) -> list[dict]:
        """The slots of the Pokémon web game, which keeps saves in a format no emulator reads."""
        return (self.client.table("arcade_vault_games").select(GAME_COLUMNS).eq("user_id", user_id).eq("platform", G1R)
                .order("file_name").execute().data)

    def add_pokemon(self, user_id: str, slots: dict[str, str]) -> list[dict]:
        """`slots` maps each slot's hash to its file name."""
        known = self.pokemon(user_id)
        new = [{"user_id": user_id, "rom_sha256": sha, "file_name": name, "platform": G1R}
               for sha, name in slots.items() if sha not in {game["rom_sha256"] for game in known}]
        if not new:
            return known
        self.client.table("arcade_vault_games").upsert(
            new, on_conflict="user_id,rom_sha256", ignore_duplicates=True).execute()
        return self.pokemon(user_id)

    def add_games(self, user_id: str, roms: list[dict]) -> list[dict]:
        """Returns the player's games after adding any of these ROMs that are new."""
        known = self.games(user_id)
        seen = {game["rom_sha256"] for game in known}
        new = [{"user_id": user_id, **rom} for rom in roms if rom["rom_sha256"] not in seen][:MAX_GAMES - len(known)]
        if not new:
            return known
        self.client.table("arcade_vault_games").upsert(
            new, on_conflict="user_id,rom_sha256", ignore_duplicates=True).execute()
        return self.games(user_id)

    def game(self, user_id: str, game_id: int) -> dict:
        """A cartridge game. Nothing that expects a battery save may reach a Pokémon slot."""
        game = self.any_game(user_id, game_id)
        if game["platform"] == G1R:
            raise VaultMissing
        return game

    def any_game(self, user_id: str, game_id: int) -> dict:
        rows = (self.client.table("arcade_vault_games").select(GAME_COLUMNS).eq("user_id", user_id).eq("id", game_id)
                .limit(1).execute().data)
        if not rows:
            raise VaultMissing
        return rows[0]

    def add_rom(self, user_id: str, rom_sha256: str, file_name: str, platform: str, size: int, packed: str,
                cartridge_code: str | None = None) -> int:
        """Keeps a game file. `packed` is the path of the gzipped ROM."""
        blob = str(uuid4())
        key = self._rom_key(user_id, blob)
        existing = (self.client.table("arcade_vault_games").select("rom_blob").eq("user_id", user_id)
                    .eq("rom_sha256", rom_sha256).limit(1).execute().data)
        known = bool(existing and existing[0].get("rom_blob"))
        if not known:
            self._upload_file(key, packed)
        try:
            result = self._call("arcade_vault_keep_rom", {
                "p_user_id": user_id, "p_rom_sha256": rom_sha256, "p_file_name": file_name, "p_platform": platform,
                "p_blob": blob, "p_bytes": size, "p_max_roms": MAX_ROMS, "p_max_games": MAX_GAMES,
            })
        except (VaultMissing, VaultFull):
            if not known:
                self._drop(key)
            raise
        if not known and not result["stored"]:
            self._drop(key)
        if known and result["stored"]:
            try:
                self._upload_file(key, packed)
            except Exception:
                self.remove_rom(user_id, result["id"])
                raise
        if cartridge_code is not None:
            (self.client.table("arcade_vault_games").update({"cartridge_code": cartridge_code})
             .eq("user_id", user_id).eq("id", result["id"]).execute())
        return result["id"]

    def remove_rom(self, user_id: str, game_id: int) -> None:
        self._drop(self._rom_key(user_id, self._call("arcade_vault_drop_rom", {"p_user_id": user_id, "p_game_id": game_id})))

    def open_rom(self, user_id: str, game: dict) -> RomStream:
        """Unpacks the file as it arrives, so a download never holds a whole game in memory."""
        try:
            link = self._bucket().create_signed_url(self._rom_key(user_id, game["rom_blob"]), ROM_LINK_SECONDS)["signedURL"]
        except (httpx.HTTPError, StorageException):
            raise VaultUnavailable from None
        http = httpx.Client(timeout=30)
        response = None
        try:
            response = http.send(http.build_request("GET", link, headers={"Accept-Encoding": "identity"}), stream=True)
            response.raise_for_status()
        except httpx.HTTPError:
            if response is not None:
                response.close()
            http.close()
            raise VaultUnavailable from None
        except BaseException:
            if response is not None:
                response.close()
            http.close()
            raise
        return RomStream(http, response)

    def saves(self, user_id: str, game_id: int, kind: str, before: int | None = None) -> list[dict]:
        query = (self.client.table("arcade_vault_saves").select(SAVE_COLUMNS).eq("user_id", user_id)
                 .eq("game_id", game_id).eq("kind", kind))
        if before is not None:
            query = query.lt("id", before)
        return query.order("id", desc=True).limit(HISTORY_SHOWN).execute().data

    def held(self, user_id: str) -> list[dict]:
        return (self.client.table("arcade_vault_saves").select("id,game_id").eq("user_id", user_id).eq("held", True)
                .limit(1000).execute().data)

    def save(self, user_id: str, save_id: int, kind: str) -> dict:
        rows = (self.client.table("arcade_vault_saves").select(SAVE_COLUMNS).eq("user_id", user_id).eq("id", save_id)
                .eq("kind", kind).limit(1).execute().data)
        if not rows:
            raise VaultMissing
        return rows[0]

    def account_live(self, user_id: str) -> bool:
        return self._call("arcade_account_live", {"p_user_id": user_id})

    def heads(self, user_id: str, games: list[dict]) -> dict[int, dict]:
        """Each game's current save, by game id."""
        ids = [game["head_save_id"] for game in games if game["head_save_id"]]
        rows = [] if not ids else (self.client.table("arcade_vault_saves").select(SAVE_COLUMNS).eq("user_id", user_id)
                                   .in_("id", ids).execute().data)
        return {row["game_id"]: row for row in rows}

    def push(self, user_id: str, game_id: int, kind: str, file_name: str, data: bytes, source: str, **about_push) -> dict:
        """`about_push` is `based_on`, `chosen` and `launched_at` from a browser, or a phone's `device_id`."""
        about = describe(data) if kind == "save" else {"content_sha256": hashlib.sha256(data).hexdigest()}
        sent = {"kind": kind, "file_name": file_name, "bytes": len(data), "source": source,
                "file_sha256": hashlib.sha256(data).hexdigest(), **about, **about_push}

        def record(blob: str | None) -> dict:
            return self._call("arcade_vault_push", {
                "p_user_id": user_id, "p_game_id": game_id, "p_save": {**sent, "blob": blob},
                "p_daily_limit": DAILY_SAVES, "p_total_bytes": MAX_PLAY_BYTES if source == "play" else MAX_TOTAL_BYTES,
                "p_max_states": MAX_STATES_PER_GAME,
            })

        result = None
        if kind == "save" and self._has_save(user_id, game_id, about["content_sha256"]):
            try:
                # Without a file the database refuses a new row, so one never exists before its file does.
                result = record(None)
            except APIError as error:
                if error.code != NOT_NULL_VIOLATION:
                    raise
        if result is None:
            blob = str(uuid4())
            key = self._key(user_id, blob)
            self._upload(key, data)
            try:
                result = record(blob)
            except (VaultMissing, VaultFull):
                self._drop(key)
                raise
            if not result["stored"]:
                self._drop(key)
        if result["dropped_blobs"]:
            self._drop(*(self._key(user_id, dropped) for dropped in result["dropped_blobs"]))
        return result

    def device_loaded(self, user_id: str, device_id: str, save: dict) -> None:
        """If this fails the phone still gets its save, and its next push may be held."""
        try:
            self._call("arcade_vault_device_has", {
                "p_user_id": user_id, "p_device_id": device_id, "p_game_id": save["game_id"], "p_save_id": save["id"],
                "p_synced": True})
        except Exception:
            logger.warning("arcade save vault did not record what a device loaded", exc_info=True)

    def read(self, user_id: str, save: dict) -> bytes:
        return gzip.decompress(self._bucket().download(self._key(user_id, save["blob"])))

    def use(self, user_id: str, game_id: int, save_id: int) -> None:
        self._call("arcade_vault_use", {"p_user_id": user_id, "p_game_id": game_id, "p_save_id": save_id})

    def dismiss(self, user_id: str, game_id: int, save_id: int) -> None:
        if not (self.client.table("arcade_vault_saves").update({"held": False}).eq("user_id", user_id)
                .eq("game_id", game_id).eq("id", save_id).execute().data):
            raise VaultMissing

    def played(self, user_id: str, game_id: int, milliseconds: int) -> bool:
        return self._call("arcade_vault_played", {"p_user_id": user_id, "p_game_id": game_id, "p_ms": milliseconds})

    def _has_save(self, user_id: str, game_id: int, content_sha256: str) -> bool:
        return bool(self.client.table("arcade_vault_saves").select("id").eq("user_id", user_id).eq("game_id", game_id)
                    .eq("kind", "save").eq("content_sha256", content_sha256).limit(1).execute().data)

    def _call(self, name: str, values: dict):
        try:
            return self.client.rpc(name, values).execute().data
        except APIError as error:
            if error.code != "P0001":
                raise
            raise (VaultFull if "limit reached" in (error.message or "") else VaultMissing) from None

    def _bucket(self):
        return self.client.storage.from_(BUCKET)

    def _key(self, user_id: str, blob: str) -> str:
        return f"save-vault/{user_id}/{blob}.gz"

    def _rom_key(self, user_id: str, blob: str) -> str:
        return f"save-vault/{user_id}/roms/{blob}.gz"

    def _upload_file(self, key: str, packed: str) -> None:
        with open(packed, "rb") as file:
            self._bucket().upload(key, file, file_options={"content-type": "application/gzip"})

    def _upload(self, key: str, data: bytes) -> None:
        self._bucket().upload(key, gzip.compress(data, mtime=0), file_options={"content-type": "application/gzip"})

    def _drop(self, *keys: str) -> None:
        try:
            self._bucket().remove(list(keys))
        except Exception:
            logger.warning("arcade save vault left an unused file in Storage", exc_info=True)
