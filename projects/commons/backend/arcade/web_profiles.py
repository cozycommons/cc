"""Per-account cloud profile & save-state sync for WebGL / WASM web bundles.

Each signed-in Cozy Commons user's OPFS save state (`save/**` excluding cache maps,
plus `config.toml`, UI preset, and up to 5 named save-state snapshots) is stored as
a gzip-compressed JSON blob in the private `arcade-packages` Storage bucket at:

    web-profiles/{user_id}/{game_id}.json.gz

The first save of a day (UTC) keeps the profile it replaces as an earlier copy, one per day played for 14 days:

    web-profiles/{user_id}/{game_id}/earlier/{day % 14}.json.gz

A short-lived, game-scoped HMAC token (`wp.<jwt>`) allows the credential-free player
page (`/arcade/s/{code}/`) to sync that user's own profile without ever holding a
Commons bearer token or cookies.
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import threading
import time
import zlib
from contextlib import contextmanager
from pathlib import PurePosixPath
from typing import Any, Iterator

import jwt

from .bo1_profile import BO1_PROFILE_GAMES, summarize_bo1_progress, validate_bo1_progress
from .budget import Budget
from .controls import GAME_ID
from .package_store import BUCKET, _is_missing_blob_error

PROFILE_PREFIX = "web-profiles"
EARLIER_DAYS = 14
DAY_SECONDS = 24 * 3600
TOKEN_PREFIX = "wp."
TOKEN_TTL_SECONDS = 7 * 24 * 3600
LAUNCH_TICKET_PREFIX = "wl."
LAUNCH_TICKET_TTL_SECONDS = 24 * 3600
LAUNCH_RENEWABLE_SECONDS = 7 * 24 * 3600
# A ticket with this scope reads the member's own map files and does nothing else.
PRELOAD_SCOPE = "preload"
PRELOAD_TICKET_TTL_SECONDS = 30 * 60
LAUNCH_TICKET_RE = re.compile(r"^wl\.[A-Za-z0-9_-]{24,360}\.[A-Za-z0-9_-]{22}$")
_DIGEST_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_COMPRESSED_BYTES = 8 * 1024 * 1024  # 8 MiB compressed per user/game
MAX_RAW_JSON_BYTES = 16 * 1024 * 1024
MAX_FILES_PER_STATE = 256
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_SLOTS = 5
MAX_CONFIG_BYTES = 256 * 1024  # Halo's own config.toml is about 64 KiB, mostly comments
SLOT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
CACHE_MAP_RE = re.compile(r"^cache\d+\.map$", re.IGNORECASE)
PRESETS = frozenset({"smooth", "balanced", "crisp", "max_fps"})
USER_KEY_HEX_CHARS = 24
_LOCK_STRIPES = 64
# Well above the busiest game page, which saves every 15 s.
SAVES_PER_SECOND = 0.5
SAVE_BURST = 60
MAX_OPEN_SAVES = 6
MAX_PLAYERS_COUNTED = 4096
MAX_SAVED_GAMES = 100

_FALLBACK_SECRET = secrets.token_bytes(32)
logger = logging.getLogger(__name__)


def _signing_key() -> bytes:
    """Derive a stable HMAC key from server env so profile tokens survive container restarts."""
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if material:
        return hashlib.sha256(f"cozy-arcade-web-profile-v1:{material}".encode("utf-8")).digest()
    return _FALLBACK_SECRET


def _launch_signing_key() -> bytes:
    """Separate HMAC key domain for signed-in member web_bundle launch tickets."""
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if material:
        return hashlib.sha256(f"cozy-arcade-web-launch-v1:{material}".encode("utf-8")).digest()
    return hashlib.sha256(b"cozy-arcade-web-launch-fallback:" + _FALLBACK_SECRET).digest()


def issue_launch_ticket(user_id: str, game: str, digest: str, *, ttl_seconds: int = LAUNCH_TICKET_TTL_SECONDS,
                        started_at: int | None = None, scope: str | None = None) -> dict[str, Any]:
    """Mint a stateless 24-hour player-origin launch ticket for a signed-in Commons member.

    One with a ``scope`` works only where ``verify_launch_ticket`` is asked for that scope.
    """
    if not isinstance(game, str) or not GAME_ID.match(game):
        raise ValueError("Invalid game id")
    if not isinstance(digest, str) or not _DIGEST_RE.fullmatch(digest):
        raise ValueError("Invalid package digest")
    now = int(time.time())
    exp = now + max(60, int(ttl_seconds))
    claims = {"g": game, "d": digest, "u": str(user_id)[:64], "e": exp,
              **({} if started_at is None else {"s": started_at}), **({} if scope is None else {"p": scope})}
    raw = json.dumps(claims, separators=(",", ":")).encode("utf-8")
    payload = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    sig = base64.urlsafe_b64encode(
        hmac.new(_launch_signing_key(), payload.encode("ascii"), hashlib.sha256).digest()[:16]
    ).decode("ascii").rstrip("=")
    return {"ticket": f"{LAUNCH_TICKET_PREFIX}{payload}.{sig}", "expires_at": exp}


def verify_launch_ticket(ticket: str, *, allow_scope: str | None = None) -> dict[str, Any] | None:
    """Verify a member launch ticket and return ``{game, digest, user_id, expires_at, started_at}`` or None.

    A scoped ticket is refused unless the caller names its scope.
    """
    if not isinstance(ticket, str) or not LAUNCH_TICKET_RE.fullmatch(ticket):
        return None
    body = ticket.removeprefix(LAUNCH_TICKET_PREFIX)
    payload, _, sig = body.partition(".")
    expected = base64.urlsafe_b64encode(
        hmac.new(_launch_signing_key(), payload.encode("ascii"), hashlib.sha256).digest()[:16]
    ).decode("ascii").rstrip("=")
    if not hmac.compare_digest(sig, expected):
        return None
    try:
        padded = payload + "=" * ((4 - len(payload) % 4) % 4)
        claims = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(claims, dict) or ("p" in claims and (allow_scope is None or claims["p"] != allow_scope)):
        return None
    game = claims.get("g")
    digest = claims.get("d")
    user_id = claims.get("u")
    exp = claims.get("e")
    started_at = claims.get("s")
    if (
        not isinstance(game, str) or not GAME_ID.match(game)
        or not isinstance(digest, str) or not _DIGEST_RE.fullmatch(digest)
        or not isinstance(user_id, str) or not user_id
        or not isinstance(exp, int) or exp < int(time.time())
        or not isinstance(started_at, int | None)
    ):
        return None
    return {"game": game, "digest": digest, "user_id": user_id, "expires_at": exp,
            "started_at": exp - LAUNCH_TICKET_TTL_SECONDS if started_at is None else started_at}


def renew_launch_ticket(claims: dict[str, Any], until: int) -> dict[str, Any] | None:
    """A fresh ticket for the same launch, until a week after the launch itself and never past ``until``."""
    left = min(claims["started_at"] + LAUNCH_RENEWABLE_SECONDS, until) - int(time.time())
    if left < 60:
        return None
    return issue_launch_ticket(claims["user_id"], claims["game"], claims["digest"],
                               ttl_seconds=min(LAUNCH_TICKET_TTL_SECONDS, left), started_at=claims["started_at"])


def _user_key_secret() -> bytes:
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    return hashlib.sha256(f"cozy-arcade-web-user-key-v1:{material}".encode("utf-8")).digest()


def user_key(user_id: str) -> str:
    return hmac.new(_user_key_secret(), str(user_id).encode("utf-8"), hashlib.sha256).hexdigest()[:USER_KEY_HEX_CHARS]


class TooManySaves(Exception):
    pass


class ProfileConflict(Exception):
    def __init__(self, current_rev: int, updated_at: int | None):
        super().__init__("conflict")
        self.current_rev = current_rev
        self.updated_at = updated_at

    def body(self) -> dict[str, Any]:
        return {"error": "conflict", "current_rev": self.current_rev, "updated_at": self.updated_at}


def stored_rev(doc: dict[str, Any] | None) -> int:
    if doc is None:
        return 0
    rev = doc.get("rev")
    return rev if isinstance(rev, int) and not isinstance(rev, bool) and rev >= 1 else 1


def _validate_base_rev(base_rev: Any) -> int | None:
    if base_rev is None:
        return None
    if not isinstance(base_rev, int) or isinstance(base_rev, bool) or base_rev < 0:
        raise ValueError("base_rev must be a non-negative integer")
    return base_rev


def issue_profile_token(user_id: str, game: str, *, display_name: str | None = None) -> dict[str, Any]:
    if not isinstance(game, str) or not GAME_ID.match(game):
        raise ValueError("Invalid game id")
    now = int(time.time())
    exp = now + TOKEN_TTL_SECONDS
    claims: dict[str, Any] = {
        "sub": str(user_id),
        "game": game,
        "scope": "arcade:web_profile",
        "iat": now,
        "exp": exp,
    }
    if display_name:
        claims["name"] = str(display_name)[:64]
    encoded = jwt.encode(claims, _signing_key(), algorithm="HS256")
    return {
        "token": TOKEN_PREFIX + encoded,
        "expires_at": exp,
        "expires_in": TOKEN_TTL_SECONDS,
        "user_id": str(user_id),
        "game": game,
        "display_name": claims.get("name"),
    }


def verify_profile_token(token: str, *, expected_game: str) -> dict[str, Any] | None:
    if not isinstance(token, str) or not token.startswith(TOKEN_PREFIX) or len(token) > 1024:
        return None
    try:
        claims = jwt.decode(
            token.removeprefix(TOKEN_PREFIX),
            _signing_key(),
            algorithms=["HS256"],
            options={"require": ["sub", "game", "scope", "exp"]},
        )
    except jwt.InvalidTokenError:
        return None
    if claims.get("scope") != "arcade:web_profile" or claims.get("game") != expected_game:
        return None
    sub = claims.get("sub")
    if not isinstance(sub, str) or not sub:
        return None
    return {
        "user_id": sub,
        "game": expected_game,
        "display_name": claims.get("name") if isinstance(claims.get("name"), str) else None,
        "expires_at": int(claims["exp"]),
    }


def _validate_file_map(files: Any) -> dict[str, str]:
    if files is None:
        return {}
    if not isinstance(files, dict):
        raise ValueError("files must be an object mapping relative paths to base64 payloads")
    if len(files) > MAX_FILES_PER_STATE:
        raise ValueError(f"At most {MAX_FILES_PER_STATE} save files are allowed per snapshot")
    cleaned: dict[str, str] = {}
    for raw_path, raw_b64 in files.items():
        if not isinstance(raw_path, str) or not isinstance(raw_b64, str):
            raise ValueError("Save file entries must be strings")
        if "\\" in raw_path or "\x00" in raw_path or len(raw_path) > 180:
            raise ValueError("Invalid save file path")
        parsed = PurePosixPath(raw_path)
        if parsed.is_absolute() or ".." in parsed.parts or not parsed.parts:
            raise ValueError("Unsafe save file path")
        if any(part in {"", "."} for part in parsed.parts):
            raise ValueError("Unsafe save file path")
        norm = parsed.as_posix()
        if not (norm == "config.toml" or norm.startswith("save/")):
            raise ValueError("Save files must live under save/ or be config.toml")
        if CACHE_MAP_RE.match(parsed.name) or norm.startswith("save/z/maps/"):
            raise ValueError("Cache map files must not be uploaded into profile saves")
        try:
            decoded = base64.b64decode(raw_b64.encode("ascii"), validate=True)
        except Exception:
            raise ValueError(f"Invalid base64 payload for {norm}") from None
        if len(decoded) > MAX_FILE_BYTES:
            raise ValueError(f"Save file {norm} exceeds size limit")
        cleaned[norm] = raw_b64
    return cleaned


_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_CRC32_RE = re.compile(r"^crc32:[0-9a-f]{8}$")


def _validate_checksums(checksums: Any, files: dict[str, str]) -> None:
    if checksums is None:
        return
    if not isinstance(checksums, dict):
        raise ValueError("checksums must be an object mapping file paths to digests")
    if len(checksums) > MAX_FILES_PER_STATE:
        raise ValueError("Too many checksum entries")
    for raw_path, raw_digest in checksums.items():
        if not isinstance(raw_path, str) or not isinstance(raw_digest, str):
            raise ValueError("Checksum entries must be strings")
        if raw_path not in files:
            raise ValueError(f"Checksum references missing file {raw_path}")
        digest = raw_digest.strip().lower()
        decoded = base64.b64decode(files[raw_path].encode("ascii"), validate=True)
        if _SHA256_RE.fullmatch(digest):
            actual = hashlib.sha256(decoded).hexdigest()
            if not hmac.compare_digest(actual, digest):
                raise ValueError(f"Checksum mismatch for {raw_path}")
        elif _CRC32_RE.fullmatch(digest):
            actual = f"crc32:{zlib.crc32(decoded) & 0xFFFFFFFF:08x}"
            if not hmac.compare_digest(actual, digest):
                raise ValueError(f"Checksum mismatch for {raw_path}")
        else:
            raise ValueError(f"Unsupported checksum format for {raw_path}")


def _validate_config(config_toml: Any) -> str | None:
    if config_toml is None:
        return None
    if not isinstance(config_toml, str):
        raise ValueError("config_toml must be a string")
    if len(config_toml.encode("utf-8")) > MAX_CONFIG_BYTES:
        raise ValueError("config_toml exceeds size limit")
    return config_toml


def _validate_slots(slots: Any) -> list[dict[str, Any]]:
    if slots is None:
        return []
    if not isinstance(slots, list):
        raise ValueError("slots must be a list")
    if len(slots) > MAX_SLOTS:
        raise ValueError(f"At most {MAX_SLOTS} save-state slots are allowed")
    cleaned: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in slots:
        if not isinstance(item, dict):
            raise ValueError("Invalid save slot")
        slot_id = item.get("id")
        name = item.get("name")
        if not isinstance(slot_id, str) or not SLOT_ID_RE.fullmatch(slot_id) or slot_id in seen_ids:
            raise ValueError("Invalid or duplicate save slot id")
        seen_ids.add(slot_id)
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 64:
            raise ValueError("Save slot name must be 1 to 64 characters")
        saved_at = item.get("saved_at")
        stamp = int(saved_at) if isinstance(saved_at, (int, float)) and not isinstance(saved_at, bool) and saved_at > 0 else int(time.time())
        cleaned.append({
            "id": slot_id,
            "name": name.strip(),
            "saved_at": stamp,
            "config_toml": _validate_config(item.get("config_toml")),
            "files": _validate_file_map(item.get("files")),
        })
    return cleaned


class WebProfileStore:
    """Thread-safe per-user profile & save-state store backed by private Storage."""

    def __init__(self, client=None):
        self.client = client
        self.lock = threading.RLock()
        self._stripes = tuple(threading.Lock() for _ in range(_LOCK_STRIPES))
        self._mem: dict[str, bytes] = {}
        self._budgets: dict[str, Budget] = {}
        self._open_saves: dict[str, int] = {}

    def _key_lock(self, key: str) -> threading.Lock:
        stripe = hashlib.blake2b(key.encode("utf-8"), digest_size=2).digest()
        return self._stripes[int.from_bytes(stripe, "big") % _LOCK_STRIPES]

    @contextmanager
    def saving(self, user_id: str) -> Iterator[None]:
        """Holds one of the player's save slots, from before the upload is read until it is stored."""
        with self.lock:
            if len(self._budgets) >= MAX_PLAYERS_COUNTED:
                self._budgets = {user: budget for user, budget in self._budgets.items() if budget.fill() < budget.burst}
            budget = self._budgets.setdefault(user_id, Budget(SAVES_PER_SECOND, SAVE_BURST))
            open_saves = self._open_saves.get(user_id, 0)
            if open_saves >= MAX_OPEN_SAVES or not budget.take():
                raise TooManySaves
            self._open_saves[user_id] = open_saves + 1
        try:
            yield
        finally:
            with self.lock:
                self._open_saves[user_id] -= 1
                if not self._open_saves[user_id]:
                    del self._open_saves[user_id]

    def _saved_games(self, key: str) -> int:
        if self.client is None:
            return 0
        try:
            entries = self.client.storage.from_(BUCKET).list(key.rpartition("/")[0], {"limit": 3 * MAX_SAVED_GAMES})
            return sum(entry["name"].endswith(".json.gz") for entry in entries)
        except Exception:
            logger.warning("Could not count a player's saved games", exc_info=True)
            return 0

    @staticmethod
    def _key(user_id: str, game: str) -> str:
        safe_user = re.sub(r"[^A-Za-z0-9_-]", "", str(user_id))
        if not safe_user:
            raise ValueError("Invalid user id")
        if not GAME_ID.match(game):
            raise ValueError("Invalid game id")
        return f"{PROFILE_PREFIX}/{safe_user}/{game}.json.gz"

    def get(self, user_id: str, game: str) -> dict[str, Any] | None:
        doc = self._load(user_id, game)
        if doc is None:
            return None
        return {**doc, "rev": stored_rev(doc), "user_key": user_key(user_id)}

    def _load(self, user_id: str, game: str) -> dict[str, Any] | None:
        return self._decode(self._download(self._key(user_id, game)))

    def _download(self, key: str) -> bytes | None:
        if self.client is None:
            with self.lock:
                return self._mem.get(key)
        try:
            return self.client.storage.from_(BUCKET).download(key)
        except Exception as exc:
            if _is_missing_blob_error(exc):
                return None
            raise

    def _upload(self, key: str, blob: bytes) -> None:
        if self.client is None:
            with self.lock:
                self._mem[key] = blob
            return
        self.client.storage.from_(BUCKET).upload(
            key,
            blob,
            file_options={"content-type": "application/gzip", "upsert": "true"},
        )

    def _earlier_key(self, key: str, slot: str) -> str:
        return f"{key.removesuffix('.json.gz')}/earlier/{slot}.json.gz"

    def _keep_earlier(self, key: str, raw: bytes, doc: dict[str, Any] | None, now: int) -> None:
        if doc is None:
            slot = "unreadable"
        else:
            saved_day = int(doc.get("updated_at") or 0) // DAY_SECONDS
            if saved_day == now // DAY_SECONDS:
                return
            slot = str(saved_day % EARLIER_DAYS)
        try:
            self._upload(self._earlier_key(key, slot), raw)
        except Exception:
            logger.warning("Could not keep an earlier web profile", exc_info=True)

    @staticmethod
    def _validate_earlier_slot(slot: str) -> str:
        if not isinstance(slot, str) or not re.fullmatch(r"\d{1,2}", slot):
            raise ValueError("Invalid backup slot")
        num = int(slot)
        if not 0 <= num < EARLIER_DAYS:
            raise ValueError("Invalid backup slot")
        return str(num)

    def _earlier_slots(self, key: str) -> list[str]:
        prefix = f"{key.removesuffix('.json.gz')}/earlier/"
        if self.client is None:
            with self.lock:
                names = [k.removeprefix(prefix) for k in self._mem if k.startswith(prefix)]
        else:
            try:
                entries = self.client.storage.from_(BUCKET).list(prefix.rstrip("/"), {"limit": EARLIER_DAYS + 8})
                names = [str(entry.get("name") or "") for entry in entries]
            except Exception:
                logger.warning("Could not list earlier web profiles", exc_info=True)
                return []
        slots: list[str] = []
        for name in names:
            if not name.endswith(".json.gz"):
                continue
            candidate = name.removesuffix(".json.gz")
            if re.fullmatch(r"\d{1,2}", candidate) and 0 <= int(candidate) < EARLIER_DAYS:
                slots.append(str(int(candidate)))
        return sorted(set(slots), key=int)

    def list_earlier(self, user_id: str, game: str) -> list[dict[str, Any]]:
        key = self._key(user_id, game)
        backups: list[dict[str, Any]] = []
        for slot in self._earlier_slots(key):
            doc = self._decode(self._download(self._earlier_key(key, slot)))
            if doc is None:
                continue
            files = doc.get("files") if isinstance(doc.get("files"), dict) else {}
            entry: dict[str, Any] = {
                "slot": slot,
                "updated_at": int(doc.get("updated_at") or 0),
                "rev": stored_rev(doc),
                "file_count": len(files),
            }
            if game in BO1_PROFILE_GAMES:
                summary = summarize_bo1_progress(files)
                if summary is None:
                    continue
                entry["summary"] = summary
            backups.append(entry)
        backups.sort(key=lambda item: (item["updated_at"], item["rev"]), reverse=True)
        return backups

    def restore_earlier(
        self,
        user_id: str,
        game: str,
        slot: str,
        *,
        base_rev: int | None = None,
        display_name: str | None = None,
    ) -> dict[str, Any]:
        clean_slot = self._validate_earlier_slot(slot)
        checked_base_rev = _validate_base_rev(base_rev)
        key = self._key(user_id, game)
        with self._key_lock(key):
            backup_raw = self._download(self._earlier_key(key, clean_slot))
            backup_doc = self._decode(backup_raw)
            if backup_doc is None:
                raise LookupError("Backup slot not found")
            files = _validate_file_map(backup_doc.get("files"))
            if game in BO1_PROFILE_GAMES:
                validate_bo1_progress(files, allow_regression=True)
            config_toml = _validate_config(backup_doc.get("config_toml"))
            slots = _validate_slots(backup_doc.get("slots"))
            preset = backup_doc.get("preset")
            if preset not in PRESETS:
                preset = "smooth"
            replaced = self._download(key)
            existing = self._decode(replaced)
            current_rev = stored_rev(existing)
            if checked_base_rev is not None and checked_base_rev != current_rev:
                raise ProfileConflict(current_rev, existing.get("updated_at") if existing else None)
            now = int(time.time())
            next_rev = current_rev + 1
            before_rev = {
                "config_toml": config_toml,
                "display_name": display_name or (backup_doc.get("display_name") if isinstance(backup_doc.get("display_name"), str) else None),
                "files": files,
                "game": game,
                "preset": preset,
            }
            after_rev = {
                "slots": slots,
                "updated_at": now,
                "user_id": str(user_id),
                "v": 1,
            }
            head_json = json.dumps(before_rev, sort_keys=True, separators=(",", ":")).encode("utf-8")[:-1]
            tail_json = json.dumps(after_rev, sort_keys=True, separators=(",", ":")).encode("utf-8")[1:]
            raw_json = head_json + f',"rev":{next_rev},'.encode("ascii") + tail_json
            compressed = gzip.compress(raw_json, compresslevel=6, mtime=0)
            if len(compressed) > MAX_COMPRESSED_BYTES:
                raise ValueError("Profile save state exceeds 8 MiB compressed size limit")
            if replaced:
                self._keep_earlier(key, replaced, existing, now)
            self._upload(key, compressed)
        return {
            "ok": True,
            "game": game,
            "updated_at": now,
            "rev": next_rev,
            "user_key": user_key(user_id),
            "restored_slot": clean_slot,
            "preset": preset,
            "file_count": len(files),
            "slot_count": len(slots),
            "compressed_bytes": len(compressed),
        }

    @staticmethod
    def _decode(raw: bytes | None) -> dict[str, Any] | None:
        if not raw:
            return None
        try:
            decoded = gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw
            doc = json.loads(decoded.decode("utf-8"))
        except (OSError, EOFError, UnicodeDecodeError, json.JSONDecodeError):
            logger.warning("Corrupt web profile blob in storage")
            return None
        return doc if isinstance(doc, dict) else None

    def put(self, user_id: str, game: str, payload: dict[str, Any], *, display_name: str | None = None) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ValueError("Profile payload must be a JSON object")
        base_rev = _validate_base_rev(payload.get("base_rev"))
        preset = payload.get("preset")
        if preset is not None and (not isinstance(preset, str) or preset not in PRESETS):
            raise ValueError(f"preset must be one of {sorted(PRESETS)}")
        cleaned_files = _validate_file_map(payload.get("files"))
        _validate_checksums(payload.get("checksums"), cleaned_files)
        now = int(time.time())
        before_rev = {
            "config_toml": _validate_config(payload.get("config_toml")),
            "display_name": display_name or (payload.get("display_name") if isinstance(payload.get("display_name"), str) else None),
            "files": cleaned_files,
            "game": game,
            "preset": preset or "smooth",
        }
        after_rev = {
            "slots": _validate_slots(payload.get("slots")),
            "updated_at": now,
            "user_id": str(user_id),
            "v": 1,
        }
        head_json = json.dumps(before_rev, sort_keys=True, separators=(",", ":")).encode("utf-8")[:-1]
        tail_json = json.dumps(after_rev, sort_keys=True, separators=(",", ":")).encode("utf-8")[1:]
        if len(head_json) + 1 + len(tail_json) + 1 > MAX_RAW_JSON_BYTES:
            raise ValueError("Profile save state exceeds uncompressed size limit")

        key = self._key(user_id, game)
        with self._key_lock(key):
            replaced = self._download(key)
            existing = self._decode(replaced)
            current_rev = stored_rev(existing)
            if base_rev is not None and base_rev != current_rev:
                raise ProfileConflict(current_rev, existing.get("updated_at") if existing else None)
            if game in BO1_PROFILE_GAMES:
                validate_bo1_progress(cleaned_files, existing.get("files") if existing else None)
            next_rev = current_rev + 1
            raw_json = head_json + f',"rev":{next_rev},'.encode("ascii") + tail_json
            compressed = gzip.compress(raw_json, compresslevel=6, mtime=0)
            if len(compressed) > MAX_COMPRESSED_BYTES:
                raise ValueError("Profile save state exceeds 8 MiB compressed size limit")
            if replaced:
                self._keep_earlier(key, replaced, existing, now)
            elif self._saved_games(key) >= MAX_SAVED_GAMES:
                raise ValueError(f"At most {MAX_SAVED_GAMES} games can keep a save")
            self._upload(key, compressed)
        return {
            "ok": True,
            "game": game,
            "updated_at": now,
            "rev": next_rev,
            "user_key": user_key(user_id),
            "preset": before_rev["preset"],
            "file_count": len(before_rev["files"]),
            "slot_count": len(after_rev["slots"]),
            "compressed_bytes": len(compressed),
        }


_shared: dict[int, WebProfileStore] = {}


def shared_web_profiles(client) -> WebProfileStore:
    return _shared.setdefault(id(client), WebProfileStore(client))
