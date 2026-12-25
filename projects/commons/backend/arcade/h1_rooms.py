"""Cozy Commons Call of Duty: Modern Warfare Remastered (`h1`) Private Waiting Room.

Follows the Open Halo CE & MW2 zero-publishing architecture:
  - Zero copyrighted MWR files (`.ff`, `.pak`, `.iwd`, `.exe`, `.dll`) on cozy-vps or in Git.
  - Base ~60 GB game stays locally in each player's own Steam install (AppID 393080 / 393100)
    alongside open-source `auroramod/h1-mod` (`h1-mod.exe`) — NEVER stored in Cozy Fridge.
  - Owner-only Cozy Fridge (`class=irreplaceable`, `app=arcade`, label `h1-saves`) is scoped
    strictly to tiny personal configs, saves, and custom loadouts (`players2/`, `userraw/`).
  - Private networking uses `cozy-tunnel` (UDP 27016 only, empty TCP allowlist) + per-room
    `g_password` + `sv_lanOnly 1` with zero public master-server listing.
"""
from __future__ import annotations

import base64
from dataclasses import dataclass, field
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import threading
import time
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user
from fridge.store import Store as FridgeStore
from .fridge_maps import LISTING_TTL_SECONDS, MAX_LISTINGS, state_ttl_cache
from .store import Store

ROOM_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{3,31}$")
ROOM_PASSWORD_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
TUNNEL_GRANT_PREFIX = "h1t."
TUNNEL_GRANT_RE = re.compile(r"^h1t\.[A-Za-z0-9_-]{24,400}\.[A-Za-z0-9_-]{22}$")
LAUNCH_TICKET_PREFIX = "h1l."
LAUNCH_TICKET_PURPOSE = "h1-thin-launch"
LAUNCH_TICKET_TTL_SECONDS = 120
LAUNCH_TICKET_RE = re.compile(r"^h1l\.[A-Za-z0-9_-]{24,400}\.[A-Za-z0-9_-]{22}$")
SAFE_NAME_RE = re.compile(r"[^\x20-\x7E]|[\";\\$`]")

ARCADE_APP_SLUG = "arcade"
H1_FRIDGE_LABEL = "h1-saves"
H1_UDP_PORT = 27016
H1_DEFAULT_CFG = "cozy_h1.cfg"
H1_EXECUTABLE = "h1-mod.exe"

PINNED_H1_MOD: dict[str, str] = {
    "repo": "cozycommons/h1-mod",
    "tag": "v2.1.1-cozy.1",
    "filename": H1_EXECUTABLE,
    "sha256": "0776896e3824286bef7b9a3d523c68a6296de46c9df052a720dfc5b342992ff1",
    "download_url": "https://github.com/cozycommons/h1-mod/releases/download/v2.1.1-cozy.1/h1-mod.exe",
}

OFFICIAL_LINKS: dict[str, str] = {
    "h1_mod_releases": "https://github.com/cozycommons/h1-mod/releases",
    "h1_mod_upstream": "https://github.com/auroramod/h1-mod",
    "steam_mwr_sp": "https://store.steampowered.com/app/393080/",
    "steam_mwr_mp": "https://store.steampowered.com/app/393100/",
}

ALLOWED_MAPS: dict[str, str] = {
    "mp_shipment": "Shipment",
    "mp_crash": "Crash",
    "mp_backlot": "Backlot",
    "mp_vacant": "Vacant",
    "mp_crossfire": "Crossfire",
    "mp_strike": "Strike",
    "mp_overgrown": "Overgrown",
    "mp_bog": "Bog",
    "mp_cargoship": "Wet Work",
    "mp_broadcast": "Broadcast",
    "mp_convoy": "Ambush",
    "mp_citystreets": "District",
    "mp_countdown": "Countdown",
    "mp_farm": "Downpour",
    "mp_pipeline": "Pipeline",
    "mp_showdown": "Showdown",
    "mp_bloc": "Bloc",
    "mp_killhouse": "Killhouse",
}

ALLOWED_GAMETYPES: dict[str, str] = {
    "war": "Team Deathmatch",
    "dm": "Free-for-All",
    "dom": "Domination",
    "sd": "Search and Destroy",
    "hq": "Headquarters",
    "koth": "Hardpoint",
    "kc": "Kill Confirmed",
}

ALLOWED_BOT_DIFFICULTIES: dict[int, str] = {
    0: "Recruit",
    1: "Regular",
    2: "Hardened / Veteran",
}

MATCH_PRESETS: dict[str, dict[str, Any]] = {
    "shipment_ffa_chaos": {
        "id": "shipment_ffa_chaos",
        "name": "Shipment FFA Chaos",
        "description": "Non-stop close-quarters Free-for-All mayhem on Shipment with 11 Regular bots.",
        "map": "mp_shipment",
        "gametype": "dm",
        "bots_count": 11,
        "bot_difficulty": 1,
        "max_clients": 12,
        "score_limit": 30,
        "time_limit": 10,
    },
    "crash_tdm_classic": {
        "id": "crash_tdm_classic",
        "name": "Crash 6v6 TDM",
        "description": "Iconic 6v6 Team Deathmatch around the downed chopper on Crash.",
        "map": "mp_crash",
        "gametype": "war",
        "bots_count": 10,
        "bot_difficulty": 1,
        "max_clients": 12,
        "score_limit": 75,
        "time_limit": 10,
    },
    "backlot_domination": {
        "id": "backlot_domination",
        "name": "Backlot Domination",
        "description": "Three-flag tactical Domination across Backlot on Hardened/Veteran bots.",
        "map": "mp_backlot",
        "gametype": "dom",
        "bots_count": 10,
        "bot_difficulty": 2,
        "max_clients": 12,
        "score_limit": 200,
        "time_limit": 15,
    },
    "vacant_hardpoint": {
        "id": "vacant_hardpoint",
        "name": "Vacant Hardpoint",
        "description": "Tight hallway and warehouse Hardpoint rotations inside Vacant.",
        "map": "mp_vacant",
        "gametype": "koth",
        "bots_count": 10,
        "bot_difficulty": 1,
        "max_clients": 12,
        "score_limit": 250,
        "time_limit": 10,
    },
    "crossfire_snipers_tdm": {
        "id": "crossfire_snipers_tdm",
        "name": "Crossfire Snipers",
        "description": "Long-lane sniper duels down Crossfire's street against Hardened/Veteran bots.",
        "map": "mp_crossfire",
        "gametype": "war",
        "bots_count": 10,
        "bot_difficulty": 2,
        "max_clients": 12,
        "score_limit": 75,
        "time_limit": 10,
    },
    "strike_search_destroy": {
        "id": "strike_search_destroy",
        "name": "Strike S&D",
        "description": "Competitive 6v6 Search & Destroy on Strike with Hardened/Veteran bots.",
        "map": "mp_strike",
        "gametype": "sd",
        "bots_count": 10,
        "bot_difficulty": 2,
        "max_clients": 12,
        "score_limit": 4,
        "time_limit": 3,
    },
    "overgrown_kill_confirmed": {
        "id": "overgrown_kill_confirmed",
        "name": "Overgrown Kill Confirmed",
        "description": "Creekbed and barn dog-tag sweeps across Overgrown.",
        "map": "mp_overgrown",
        "gametype": "kc",
        "bots_count": 10,
        "bot_difficulty": 1,
        "max_clients": 12,
        "score_limit": 65,
        "time_limit": 10,
    },
    "bog_headquarters": {
        "id": "bog_headquarters",
        "name": "Bog Headquarters",
        "description": "Relaxed Recruit-bot Headquarters holds around the stranded tank on Bog.",
        "map": "mp_bog",
        "gametype": "hq",
        "bots_count": 10,
        "bot_difficulty": 0,
        "max_clients": 12,
        "score_limit": 250,
        "time_limit": 15,
    },
}

MAX_ROOMS = 40
MAX_MEMBERS_PER_ROOM = 18
MAX_BOTS = 17
ROOM_IDLE_TTL_SECONDS = 30 * 60
ROOM_IN_PROGRESS_TTL_SECONDS = 4 * 3600
MEMBER_STALE_SECONDS = 45
KICK_COOLDOWN_SECONDS = 60.0
GRANT_TTL_SECONDS = 6 * 3600

router = APIRouter(prefix="/h1", tags=["arcade-h1"])

_FALLBACK_GRANT_KEY = secrets.token_bytes(32)
_FALLBACK_LAUNCH_KEY = secrets.token_bytes(32)


def _grant_key() -> bytes:
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if material:
        return hashlib.sha256(f"cozy-arcade-h1-grant-v1:{material}".encode("utf-8")).digest()
    return _FALLBACK_GRANT_KEY


def _launch_ticket_key() -> bytes:
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if material:
        return hashlib.sha256(f"cozy-arcade-h1-launch-v1:{material}".encode("utf-8")).digest()
    return _FALLBACK_LAUNCH_KEY


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_decode(encoded: str) -> bytes:
    return base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))


def _hmac_sig16(key: bytes, payload: str) -> str:
    digest = hmac.new(key, payload.encode("ascii"), hashlib.sha256).digest()[:16]
    return _b64url_encode(digest)


def _new_room_password() -> str:
    """Mint a per-room `g_password` strictly matching `[A-Za-z0-9_-]{16,24}`."""
    return secrets.token_urlsafe(15)


def issue_tunnel_grant(
    code: str,
    user_id: str,
    role: str,
    *,
    ttl_seconds: int = GRANT_TTL_SECONDS,
) -> dict[str, Any]:
    """Mint a signed `cozy-tunnel` grant scoped strictly to UDP 27016 with empty TCP allowlist."""
    if not ROOM_CODE_RE.fullmatch(code or ""):
        raise ValueError("Invalid room code")
    uid = str(user_id or "")[:64]
    if not uid:
        raise ValueError("Invalid user id")
    if role not in ("host", "guest"):
        raise ValueError("Invalid tunnel role")
    exp = int(time.time()) + max(60, int(ttl_seconds))
    raw = json.dumps(
        {"g": "h1", "r": code, "u": uid, "role": role, "p": H1_UDP_PORT, "tcp": [], "e": exp},
        separators=(",", ":"),
    ).encode("utf-8")
    payload = _b64url_encode(raw)
    sig = _hmac_sig16(_grant_key(), payload)
    return {
        "grant": f"{TUNNEL_GRANT_PREFIX}{payload}.{sig}",
        "expires_at": exp,
        "udp_port": H1_UDP_PORT,
        "tcp_ports": [],
    }


def verify_tunnel_grant(grant: Any) -> dict[str, Any] | None:
    """Verify an `h1t.<payload>.<sig>` cozy-tunnel grant and return claims or None."""
    if not isinstance(grant, str) or not TUNNEL_GRANT_RE.fullmatch(grant):
        return None
    payload, _, sig = grant.removeprefix(TUNNEL_GRANT_PREFIX).partition(".")
    if not hmac.compare_digest(sig, _hmac_sig16(_grant_key(), payload)):
        return None
    try:
        claims = json.loads(_b64url_decode(payload).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(claims, dict):
        return None
    if (
        claims.get("g") != "h1"
        or not isinstance(claims.get("r"), str)
        or not ROOM_CODE_RE.fullmatch(claims["r"])
        or not isinstance(claims.get("u"), str)
        or not claims["u"]
        or claims.get("role") not in ("host", "guest")
        or claims.get("p") != H1_UDP_PORT
        or claims.get("tcp") != []
        or not isinstance(claims.get("e"), int)
        or isinstance(claims.get("e"), bool)
        or claims["e"] < int(time.time())
    ):
        return None
    return {
        "game": "h1",
        "room": claims["r"],
        "user_id": claims["u"],
        "role": claims["role"],
        "udp_port": H1_UDP_PORT,
        "tcp_ports": [],
        "expires_at": claims["e"],
    }


def issue_launch_ticket(
    code: str,
    user_id: str,
    match_seq: int,
    *,
    ttl_seconds: int = LAUNCH_TICKET_TTL_SECONDS,
) -> dict[str, Any]:
    """Mint a short-lived, single-use signed ticket for the cross-platform `cozy-arcade://` thin launcher."""
    if not ROOM_CODE_RE.fullmatch(code or ""):
        raise ValueError("Invalid room code")
    uid = str(user_id or "")[:64]
    if not uid:
        raise ValueError("Invalid user id")
    exp = int(time.time()) + max(30, min(300, int(ttl_seconds)))
    nonce = secrets.token_hex(8)
    raw = json.dumps(
        {"p": LAUNCH_TICKET_PURPOSE, "r": code, "u": uid, "m": int(match_seq), "n": nonce, "e": exp},
        separators=(",", ":"),
    ).encode("utf-8")
    payload = _b64url_encode(raw)
    sig = _hmac_sig16(_launch_ticket_key(), payload)
    return {"ticket": f"{LAUNCH_TICKET_PREFIX}{payload}.{sig}", "expires_at": exp, "nonce": nonce}


def verify_launch_ticket(ticket: Any) -> dict[str, Any] | None:
    """Verify an `h1l.<payload>.<sig>` thin-launcher ticket and return claims or None."""
    if not isinstance(ticket, str) or not LAUNCH_TICKET_RE.fullmatch(ticket):
        return None
    payload, _, sig = ticket.removeprefix(LAUNCH_TICKET_PREFIX).partition(".")
    if not hmac.compare_digest(sig, _hmac_sig16(_launch_ticket_key(), payload)):
        return None
    try:
        claims = json.loads(_b64url_decode(payload).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(claims, dict):
        return None
    if (
        claims.get("p") != LAUNCH_TICKET_PURPOSE
        or not isinstance(claims.get("r"), str)
        or not ROOM_CODE_RE.fullmatch(claims["r"])
        or not isinstance(claims.get("u"), str)
        or not claims["u"]
        or not isinstance(claims.get("m"), int)
        or isinstance(claims.get("m"), bool)
        or not isinstance(claims.get("n"), str)
        or len(claims["n"]) < 8
        or not isinstance(claims.get("e"), int)
        or isinstance(claims.get("e"), bool)
        or claims["e"] < int(time.time())
    ):
        return None
    return {
        "room": claims["r"],
        "user_id": claims["u"],
        "match_seq": claims["m"],
        "nonce": claims["n"],
        "expires_at": claims["e"],
    }


def _safe_game_name(raw: str) -> str:
    cleaned = SAFE_NAME_RE.sub("", (raw or "").strip())[:32].strip()
    return cleaned or "CozyPlayer"


def _render_h1_server_cfg(room: H1Room) -> str:
    effective_bots = min(room.bots_count, room.max_clients - 1) if room.bots_count > 0 else 0
    fill_mode = 1 if (room.bots_autofill and effective_bots > 0) else 0
    lines = [
        "// Generated by Cozy Commons — private MWR (h1-mod) LAN/cozy-tunnel server",
        f'set sv_hostname "Cozy MWR {room.code}"',
        "set onlinegame 1",
        "set sv_lanOnly 1",
        "set cg_auto_update 0",
        f'set g_password "{room.room_password}"',
        "set sv_allowDownload 0",
        "set sv_wwwDownload 0",
        f"set sv_maxclients {room.max_clients}",
        f"set g_gametype {room.gametype}",
        f"set scr_{room.gametype}_scorelimit {room.score_limit}",
        f"set scr_{room.gametype}_timelimit {room.time_limit}",
        "// Built-in official MWR bots (host-only auto-fill config)",
        f"set bot_difficultydefault {room.bot_difficulty}",
        f"set bots_manage_fill {effective_bots}",
        f"set bots_manage_fill_mode {fill_mode}",
        "set bots_manage_fill_kick 1",
        f'set sv_mapRotation "gametype {room.gametype} map {room.map_name}"',
        "map_rotate",
    ]
    return "\n".join(lines) + "\n"


@dataclass
class H1Member:
    user_id: str
    name: str
    ready: bool = False
    joined_at: float = field(default_factory=time.time)
    last_seen_at: float = field(default_factory=time.time)


@dataclass
class H1Room:
    code: str
    host_user_id: str
    room_password: str = field(default_factory=_new_room_password)
    map_name: str = "mp_crash"
    gametype: str = "war"
    bots_count: int = 10
    bot_difficulty: int = 1
    max_clients: int = 12
    score_limit: int = 75
    time_limit: int = 10
    bots_autofill: bool = True
    status: str = "waiting"  # waiting | in_progress
    match_seq: int = 0
    started_at: float | None = None
    created_at: float = field(default_factory=time.time)
    touched_at: float = field(default_factory=time.time)
    members: dict[str, H1Member] = field(default_factory=dict)
    kicked: dict[str, float] = field(default_factory=dict)


def _validate_settings(
    *,
    map_name: str,
    gametype: str,
    bots_count: int,
    bot_difficulty: int,
    max_clients: int,
    score_limit: int,
    time_limit: int,
) -> None:
    if map_name not in ALLOWED_MAPS:
        raise HTTPException(422, f"Unsupported MWR map: {map_name}")
    if gametype not in ALLOWED_GAMETYPES:
        raise HTTPException(422, f"Unsupported MWR gametype: {gametype}")
    if isinstance(bots_count, bool) or not (0 <= int(bots_count) <= MAX_BOTS):
        raise HTTPException(422, f"bots_count must be between 0 and {MAX_BOTS}.")
    if isinstance(bot_difficulty, bool) or int(bot_difficulty) not in ALLOWED_BOT_DIFFICULTIES:
        raise HTTPException(422, "bot_difficulty must be 0 (Recruit), 1 (Regular), or 2 (Hardened / Veteran).")
    if isinstance(max_clients, bool) or not (2 <= int(max_clients) <= MAX_MEMBERS_PER_ROOM):
        raise HTTPException(422, f"max_clients must be between 2 and {MAX_MEMBERS_PER_ROOM}.")
    if isinstance(score_limit, bool) or not (0 <= int(score_limit) <= 100000):
        raise HTTPException(422, "score_limit must be between 0 and 100000.")
    if isinstance(time_limit, bool) or not (0 <= int(time_limit) <= 120):
        raise HTTPException(422, "time_limit must be between 0 and 120.")


class H1CreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    preset: str | None = None
    map: str = "mp_crash"
    gametype: str = "war"
    bots_count: int = Field(default=10, ge=0, le=MAX_BOTS)
    bot_difficulty: int = Field(default=1, ge=0, le=2)
    max_clients: int = Field(default=12, ge=2, le=MAX_MEMBERS_PER_ROOM)
    score_limit: int = Field(default=75, ge=0, le=100000)
    time_limit: int = Field(default=10, ge=0, le=120)
    bots_autofill: bool = True


class H1SettingsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    preset: str | None = None
    map: str | None = None
    gametype: str | None = None
    bots_count: int | None = Field(default=None, ge=0, le=MAX_BOTS)
    bot_difficulty: int | None = Field(default=None, ge=0, le=2)
    max_clients: int | None = Field(default=None, ge=2, le=MAX_MEMBERS_PER_ROOM)
    score_limit: int | None = Field(default=None, ge=0, le=100000)
    time_limit: int | None = Field(default=None, ge=0, le=120)
    bots_autofill: bool | None = None


class H1ReadyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ready: bool = True


class H1KickRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=128)


class H1TransferHostRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=128)


class FpsControlsProfile(BaseModel):
    """Cross-game FPS sensitivity & control profile (CoD/Quake m_yaw=0.022 scale)."""

    model_config = ConfigDict(extra="forbid")
    apply: bool = False
    sensitivity: float = Field(default=3.0, ge=0.1, le=30.0)
    fov: int = Field(default=90, ge=65, le=120)
    fps_cap: int = Field(default=144, ge=0, le=300)
    raw_mouse: bool = True
    invert_y: bool = False
    ads_mode: Literal["unchanged", "hold", "toggle"] = "unchanged"


class H1LaunchTicketRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    controls: FpsControlsProfile | None = None


class H1LaunchExchangeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ticket: str = Field(min_length=24, max_length=512)


class H1RoomHub:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._rooms: dict[str, H1Room] = {}
        self._used_launch_nonces: dict[str, int] = {}
        self._pending_launch_controls: dict[str, tuple[int, dict[str, Any]]] = {}

    def _sweep_nonces_locked(self, now: float) -> None:
        cutoff = int(now)
        expired = [n for n, exp in self._used_launch_nonces.items() if exp < cutoff]
        for n in expired:
            self._used_launch_nonces.pop(n, None)
        expired_ctrl = [n for n, (exp, _) in self._pending_launch_controls.items() if exp < cutoff]
        for n in expired_ctrl:
            self._pending_launch_controls.pop(n, None)

    def store_launch_controls(self, nonce: str, expires_at: int, controls: dict[str, Any]) -> None:
        with self._lock:
            self._sweep_nonces_locked(time.time())
            self._pending_launch_controls[nonce] = (expires_at, controls)

    def consume_launch_ticket(self, ticket: str) -> tuple[H1Room, str, dict[str, Any]]:
        claims = verify_launch_ticket(ticket)
        if claims is None:
            raise HTTPException(401, "Invalid or expired H1 launch ticket.")
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            self._sweep_nonces_locked(now)
            nonce = claims["nonce"]
            if nonce in self._used_launch_nonces:
                raise HTTPException(401, "H1 launch ticket has already been used.")
            room = self._rooms.get(claims["room"])
            if room is None:
                raise HTTPException(404, "MWR waiting room not found.")
            if room.status != "in_progress" or room.match_seq != claims["match_seq"]:
                raise HTTPException(409, "Match is no longer active; start a fresh match from the lobby.")
            if claims["user_id"] not in room.members:
                raise HTTPException(403, "You are no longer a member of this MWR room.")
            self._used_launch_nonces[nonce] = claims["expires_at"]
            pending = self._pending_launch_controls.pop(nonce, None)
            controls = pending[1] if pending is not None else FpsControlsProfile(apply=False).model_dump()
            room.touched_at = now
            return room, claims["user_id"], controls

    def _sweep_locked(self, now: float) -> None:
        expired = []
        for code, room in self._rooms.items():
            ttl = ROOM_IN_PROGRESS_TTL_SECONDS if room.status == "in_progress" else ROOM_IDLE_TTL_SECONDS
            if not room.members or now - room.touched_at > ttl:
                expired.append(code)
        for code in expired:
            self._rooms.pop(code, None)

    def _new_code_locked(self) -> str:
        for _ in range(32):
            code = f"h1-{secrets.token_hex(3)}"
            if code not in self._rooms:
                return code
        raise HTTPException(503, "Too many active MWR rooms.")

    def create(
        self,
        *,
        user_id: str,
        name: str,
        map_name: str,
        gametype: str,
        bots_count: int,
        bot_difficulty: int,
        max_clients: int,
        score_limit: int,
        time_limit: int,
        bots_autofill: bool,
    ) -> H1Room:
        _validate_settings(
            map_name=map_name,
            gametype=gametype,
            bots_count=bots_count,
            bot_difficulty=bot_difficulty,
            max_clients=max_clients,
            score_limit=score_limit,
            time_limit=time_limit,
        )
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            if len(self._rooms) >= MAX_ROOMS:
                raise HTTPException(503, "Maximum active MWR rooms reached.")
            code = self._new_code_locked()
            room = H1Room(
                code=code,
                host_user_id=user_id,
                room_password=_new_room_password(),
                map_name=map_name,
                gametype=gametype,
                bots_count=bots_count,
                bot_difficulty=bot_difficulty,
                max_clients=max_clients,
                score_limit=score_limit,
                time_limit=time_limit,
                bots_autofill=bots_autofill,
                created_at=now,
                touched_at=now,
                members={
                    user_id: H1Member(
                        user_id=user_id,
                        name=name,
                        ready=True,
                        joined_at=now,
                        last_seen_at=now,
                    )
                },
            )
            self._rooms[code] = room
            return room

    def get_or_join(self, code: str, *, user_id: str, name: str, rejoin: bool = False) -> H1Room:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "MWR waiting room not found.")
            if user_id in room.kicked:
                if not rejoin:
                    raise HTTPException(403, detail={
                        "code": "arcade_room.kicked",
                        "message": "The host removed you from this room. You can join again after a short wait.",
                    })
                wait = math.ceil(room.kicked[user_id] - now)
                if wait > 0:
                    raise HTTPException(429, f"The host removed you a moment ago. Try again in {wait} s.")
            member = room.members.get(user_id)
            if member is None:
                if len(room.members) >= room.max_clients:
                    raise HTTPException(409, "MWR waiting room is full.")
                room.kicked.pop(user_id, None)
                room.members[user_id] = H1Member(user_id=user_id, name=name, joined_at=now, last_seen_at=now)
            else:
                member.name = name
                member.last_seen_at = now
            room.touched_at = now
            return room

    def update_settings(self, code: str, *, user_id: str, patch: H1SettingsPatch) -> H1Room:
        now = time.time()
        preset_vals: dict[str, Any] = {}
        if patch.preset is not None:
            preset = MATCH_PRESETS.get(patch.preset)
            if preset is None:
                raise HTTPException(422, f"Unknown MWR preset: {patch.preset}")
            preset_vals = preset
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "MWR waiting room not found.")
            if room.host_user_id != user_id:
                raise HTTPException(403, "Only the room host can change match settings.")
            map_name = patch.map if patch.map is not None else preset_vals.get("map", room.map_name)
            gametype = patch.gametype if patch.gametype is not None else preset_vals.get("gametype", room.gametype)
            bots_count = patch.bots_count if patch.bots_count is not None else preset_vals.get("bots_count", room.bots_count)
            bot_difficulty = (
                patch.bot_difficulty
                if patch.bot_difficulty is not None
                else preset_vals.get("bot_difficulty", room.bot_difficulty)
            )
            max_clients = (
                patch.max_clients if patch.max_clients is not None else preset_vals.get("max_clients", room.max_clients)
            )
            score_limit = (
                patch.score_limit if patch.score_limit is not None else preset_vals.get("score_limit", room.score_limit)
            )
            time_limit = (
                patch.time_limit if patch.time_limit is not None else preset_vals.get("time_limit", room.time_limit)
            )
            bots_autofill = patch.bots_autofill if patch.bots_autofill is not None else room.bots_autofill
            _validate_settings(
                map_name=map_name,
                gametype=gametype,
                bots_count=bots_count,
                bot_difficulty=bot_difficulty,
                max_clients=max_clients,
                score_limit=score_limit,
                time_limit=time_limit,
            )
            room.map_name = map_name
            room.gametype = gametype
            room.bots_count = bots_count
            room.bot_difficulty = bot_difficulty
            room.max_clients = max_clients
            room.score_limit = score_limit
            room.time_limit = time_limit
            room.bots_autofill = bots_autofill
            room.touched_at = now
            return room

    def set_ready(self, code: str, *, user_id: str, ready: bool) -> H1Room:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "MWR waiting room not found.")
            member = room.members.get(user_id)
            if member is None:
                raise HTTPException(404, "Not a member of this MWR room.")
            member.ready = ready
            member.last_seen_at = now
            room.touched_at = now
            return room

    def kick(self, code: str, *, actor_user_id: str, target_user_id: str) -> H1Room:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "MWR waiting room not found.")
            if room.host_user_id != actor_user_id:
                raise HTTPException(403, "Only the room host can kick members.")
            if target_user_id == actor_user_id:
                raise HTTPException(400, "Host cannot kick themselves; leave or transfer host instead.")
            if target_user_id not in room.members:
                raise HTTPException(404, "Target user is not in this MWR room.")
            room.members.pop(target_user_id, None)
            room.kicked[target_user_id] = now + KICK_COOLDOWN_SECONDS
            room.touched_at = now
            return room

    def member_room(self, code: str, *, user_id: str) -> H1Room:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "MWR waiting room not found.")
            member = room.members.get(user_id)
            if member is None:
                raise HTTPException(403, "Join this MWR room first.")
            member.last_seen_at = now
            room.touched_at = now
            return room

    def transfer_host(self, code: str, *, actor_user_id: str, target_user_id: str) -> H1Room:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "MWR waiting room not found.")
            if room.host_user_id != actor_user_id:
                raise HTTPException(403, "Only the room host can transfer host.")
            if target_user_id == actor_user_id:
                raise HTTPException(400, "You are already the room host.")
            target = room.members.get(target_user_id)
            if target is None:
                raise HTTPException(404, "Target user is not in this MWR room.")
            room.host_user_id = target_user_id
            target.ready = True
            room.touched_at = now
            return room

    def mark_started(self, code: str, *, user_id: str) -> H1Room:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "MWR waiting room not found.")
            if room.host_user_id != user_id:
                raise HTTPException(403, "Only the room host can start the match.")
            if room.status != "in_progress":
                room.status = "in_progress"
                room.match_seq += 1
                room.started_at = now
            room.touched_at = now
            return room

    def reset_waiting(self, code: str, *, user_id: str) -> H1Room:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "MWR waiting room not found.")
            if room.host_user_id != user_id:
                raise HTTPException(403, "Only the room host can return the room to waiting.")
            room.status = "waiting"
            # Rotate per-room g_password so next match gets a fresh room secret.
            room.room_password = _new_room_password()
            for m in room.members.values():
                m.ready = m.user_id == room.host_user_id
            room.touched_at = now
            return room

    def leave(self, code: str, *, user_id: str) -> bool:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                return False
            room.members.pop(user_id, None)
            if not room.members:
                self._rooms.pop(code, None)
                return True
            if room.host_user_id == user_id:
                next_host = min(room.members.values(), key=lambda m: m.joined_at)
                room.host_user_id = next_host.user_id
                next_host.ready = True
            room.touched_at = now
            return True


_SHARED_HUB = H1RoomHub()


def _hub(request: Request) -> H1RoomHub:
    existing = getattr(request.app.state, "arcade_h1_rooms", None)
    return existing if existing is not None else _SHARED_HUB


def _display_name(request: Request, user: Any) -> str:
    uid = str(getattr(user, "id", ""))
    sb = getattr(request.app.state, "mcp_supabase", None)
    if sb is not None and uid:
        try:
            name = Store(sb).display_name(uid)
            if name:
                return _safe_game_name(name)
        except Exception:
            pass
    return _safe_game_name(str(getattr(user, "email", "") or "CozyPlayer").split("@", 1)[0])


def _matches_h1_saves_label(label: str) -> bool:
    normalized = (label or "").strip().lower()
    return normalized == H1_FRIDGE_LABEL or normalized.startswith(f"{H1_FRIDGE_LABEL}-")


def _fridge_store(request: Request) -> Any:
    injected = getattr(request.app.state, "fridge_store", None)
    if injected is not None:
        return injected
    supabase = getattr(request.app.state, "fridge_supabase", None)
    if supabase is None:
        return None
    return FridgeStore(supabase)


def _owner_fridge_saves_status(request: Request, owner_user_id: str) -> dict[str, Any]:
    """Check ONLY the caller's own Cozy Fridge for `h1-saves` (tiny personal configs/saves, NEVER 60 GB Steam game)."""
    base = {
        "configured": False,
        "saves_found": False,
        "app": ARCADE_APP_SLUG,
        "class": "irreplaceable",
        "label": H1_FRIDGE_LABEL,
        "owner_only": True,
        "scope": "personal_saves_and_configs_only",
        "steam_game_excluded": True,
        "allowed_subdirs": ["players2", "userraw"],
    }
    fridge = _fridge_store(request)
    if fridge is None or not owner_user_id:
        return base
    base["configured"] = True
    slot = state_ttl_cache(request, "arcade_h1_fridge_status", max_entries=MAX_LISTINGS).of((id(fridge), owner_user_id))
    with slot.lock:
        if time.monotonic() < slot.expires_at and slot.value is not None:
            base["saves_found"] = slot.value
            return base
        try:
            if hasattr(fridge, "owned_library"):
                entries = fridge.owned_library(owner_user_id, ARCADE_APP_SLUG)
            elif hasattr(fridge, "library"):
                entries = [e for e in fridge.library(owner_user_id, ARCADE_APP_SLUG) if not e.get("shared")]
            elif hasattr(fridge, "objects"):
                entries = fridge.objects(owner_user_id, 0, 200)
            else:
                entries = []
        except Exception:
            return base
        found = any(_matches_h1_saves_label(str(e.get("label", ""))) for e in entries)
        slot.value = found
        slot.expires_at = time.monotonic() + LISTING_TTL_SECONDS
    base["saves_found"] = found
    return base


def _serialized_presets() -> list[dict[str, Any]]:
    return [
        {
            **preset,
            "map_label": ALLOWED_MAPS[preset["map"]],
            "gametype_label": ALLOWED_GAMETYPES[preset["gametype"]],
            "bot_difficulty_label": ALLOWED_BOT_DIFFICULTIES[preset["bot_difficulty"]],
        }
        for preset in MATCH_PRESETS.values()
    ]


def _launch_bundle(room: H1Room, *, user_id: str) -> dict[str, Any] | None:
    if room.status != "in_progress":
        return None
    is_host = room.host_user_id == user_id
    role = "host" if is_host else "guest"
    grant = issue_tunnel_grant(room.code, user_id, role)
    client_argv = [
        H1_EXECUTABLE,
        "-multiplayer",
        "+set",
        "cg_auto_update",
        "0",
        "+set",
        "password",
        room.room_password,
        "+connect",
        f"127.0.0.1:{H1_UDP_PORT}",
    ]
    tunnel_argv = (
        ["cozy-tunnel", "host", "--udp", str(H1_UDP_PORT), "--game", "h1", "--room", room.code]
        if is_host
        else ["cozy-tunnel", "join", "--room", room.code]
    )
    payload: dict[str, Any] = {
        "game": "h1",
        "runtime": "h1-mod",
        "role": role,
        "udp_port": H1_UDP_PORT,
        "tcp_ports": [],
        "lan_only": True,
        "auto_update_disabled": True,
        "public_master_server": False,
        "tunnel_grant": grant["grant"],
        "tunnel_expires_at": grant["expires_at"],
        "tunnel_argv": tunnel_argv,
        "tunnel_cmd": " ".join(tunnel_argv),
        "room_password": room.room_password,
        "client_argv": client_argv,
        "client_cmd": " ".join(client_argv),
        "pinned_binary": dict(PINNED_H1_MOD),
        "fridge": {
            "app": ARCADE_APP_SLUG,
            "class": "irreplaceable",
            "label": H1_FRIDGE_LABEL,
            "owner_only": True,
            "scope": "personal_saves_and_configs_only",
            "steam_game_excluded": True,
        },
    }
    if is_host:
        server_argv = [
            H1_EXECUTABLE,
            "-dedicated",
            "+set",
            "cg_auto_update",
            "0",
            "+set",
            "onlinegame",
            "1",
            "+set",
            "net_port",
            str(H1_UDP_PORT),
            "+set",
            "sv_lanOnly",
            "1",
            "+set",
            "g_password",
            room.room_password,
            "+exec",
            H1_DEFAULT_CFG,
            "+map_rotate",
        ]
        payload["cfg_name"] = H1_DEFAULT_CFG
        payload["cfg_path"] = f"h1-mod/{H1_DEFAULT_CFG}"
        payload["server_cfg"] = _render_h1_server_cfg(room)
        payload["server_argv"] = server_argv
        payload["server_cmd"] = " ".join(server_argv)
        payload["bot_spawn_cmd"] = f"spawnBot {room.bots_count}" if room.bots_count > 0 else ""
    return payload


def _serialize_room(
    room: H1Room,
    *,
    user_id: str,
    fridge_status: dict[str, Any],
) -> dict[str, Any]:
    now = time.time()
    members = [
        {
            "id": m.user_id,
            "name": m.name,
            "is_host": m.user_id == room.host_user_id,
            "ready": m.ready,
            "online": (now - m.last_seen_at) <= MEMBER_STALE_SECONDS,
        }
        for m in sorted(room.members.values(), key=lambda x: x.joined_at)
    ]
    return {
        "code": room.code,
        "status": room.status,
        "match_seq": room.match_seq,
        "is_host": room.host_user_id == user_id,
        "member_count": len(members),
        "all_ready": bool(members) and all(m["ready"] for m in members),
        "settings": {
            "map": room.map_name,
            "map_label": ALLOWED_MAPS[room.map_name],
            "gametype": room.gametype,
            "gametype_label": ALLOWED_GAMETYPES[room.gametype],
            "bots_count": room.bots_count,
            "bot_difficulty": room.bot_difficulty,
            "bot_difficulty_label": ALLOWED_BOT_DIFFICULTIES[room.bot_difficulty],
            "max_clients": room.max_clients,
            "score_limit": room.score_limit,
            "time_limit": room.time_limit,
            "bots_autofill": room.bots_autofill,
        },
        "members": members,
        "fridge": fridge_status,
        "launch": _launch_bundle(room, user_id=user_id),
    }


def _check_code(code: str) -> str:
    if not ROOM_CODE_RE.fullmatch(code or ""):
        raise HTTPException(400, "Invalid MWR room code.")
    return code


@router.get("/meta")
async def h1_meta(request: Request, response: Response, user: Any = Depends(current_user)) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    uid = str(getattr(user, "id", ""))
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return {
        "game": "h1",
        "title": "Call of Duty: Modern Warfare Remastered",
        "runtime": "h1-mod",
        "maps": [{"id": k, "label": v} for k, v in ALLOWED_MAPS.items()],
        "gametypes": [{"id": k, "label": v} for k, v in ALLOWED_GAMETYPES.items()],
        "bot_difficulties": [{"value": k, "label": v} for k, v in ALLOWED_BOT_DIFFICULTIES.items()],
        "presets": _serialized_presets(),
        "max_bots": MAX_BOTS,
        "max_clients": MAX_MEMBERS_PER_ROOM,
        "networking": {
            "transport": "cozy-tunnel",
            "udp_port": H1_UDP_PORT,
            "tcp_ports": [],
            "lan_only": True,
            "public_master_server": False,
        },
        "official_links": dict(OFFICIAL_LINKS),
        "pinned_binary": dict(PINNED_H1_MOD),
        "fridge": fridge_status,
    }


@router.get("/presets")
async def h1_presets(response: Response, user: Any = Depends(current_user)) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return {"presets": _serialized_presets()}


@router.post("/rooms")
async def h1_create_room(
    body: H1CreateRequest,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    uid = str(getattr(user, "id", ""))
    name = await run_in_threadpool(_display_name, request, user)

    resolved: dict[str, Any] = {
        "map": body.map,
        "gametype": body.gametype,
        "bots_count": body.bots_count,
        "bot_difficulty": body.bot_difficulty,
        "max_clients": body.max_clients,
        "score_limit": body.score_limit,
        "time_limit": body.time_limit,
        "bots_autofill": body.bots_autofill,
    }
    if body.preset is not None:
        preset = MATCH_PRESETS.get(body.preset)
        if preset is None:
            raise HTTPException(422, f"Unknown MWR preset: {body.preset}")
        for field_name in ("map", "gametype", "bots_count", "bot_difficulty", "max_clients", "score_limit", "time_limit"):
            if field_name not in body.model_fields_set:
                resolved[field_name] = preset[field_name]

    room = _hub(request).create(
        user_id=uid,
        name=name,
        map_name=resolved["map"],
        gametype=resolved["gametype"],
        bots_count=resolved["bots_count"],
        bot_difficulty=resolved["bot_difficulty"],
        max_clients=resolved["max_clients"],
        score_limit=resolved["score_limit"],
        time_limit=resolved["time_limit"],
        bots_autofill=resolved["bots_autofill"],
    )
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return _serialize_room(room, user_id=uid, fridge_status=fridge_status)


@router.get("/rooms/{code}")
async def h1_get_room(
    code: str,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    name = await run_in_threadpool(_display_name, request, user)
    room = _hub(request).get_or_join(code, user_id=uid, name=name)
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return _serialize_room(room, user_id=uid, fridge_status=fridge_status)


@router.post("/rooms/{code}/join")
async def h1_rejoin_room(
    code: str,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    name = await run_in_threadpool(_display_name, request, user)
    room = _hub(request).get_or_join(code, user_id=uid, name=name, rejoin=True)
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return _serialize_room(room, user_id=uid, fridge_status=fridge_status)


@router.patch("/rooms/{code}")
async def h1_patch_room(
    code: str,
    body: H1SettingsPatch,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    room = _hub(request).update_settings(code, user_id=uid, patch=body)
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return _serialize_room(room, user_id=uid, fridge_status=fridge_status)


@router.post("/rooms/{code}/ready")
async def h1_ready_room(
    code: str,
    body: H1ReadyRequest,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    room = _hub(request).set_ready(code, user_id=uid, ready=body.ready)
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return _serialize_room(room, user_id=uid, fridge_status=fridge_status)


@router.post("/rooms/{code}/kick")
async def h1_kick_member(
    code: str,
    body: H1KickRequest,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    room = _hub(request).kick(code, actor_user_id=uid, target_user_id=body.user_id)
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return _serialize_room(room, user_id=uid, fridge_status=fridge_status)


@router.post("/rooms/{code}/transfer-host")
async def h1_transfer_host(
    code: str,
    body: H1TransferHostRequest,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    room = _hub(request).transfer_host(code, actor_user_id=uid, target_user_id=body.user_id)
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return _serialize_room(room, user_id=uid, fridge_status=fridge_status)


@router.post("/rooms/{code}/start")
async def h1_start_room(
    code: str,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    room = _hub(request).mark_started(code, user_id=uid)
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return _serialize_room(room, user_id=uid, fridge_status=fridge_status)


@router.post("/rooms/{code}/reset")
async def h1_reset_room(
    code: str,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    room = _hub(request).reset_waiting(code, user_id=uid)
    fridge_status = await run_in_threadpool(_owner_fridge_saves_status, request, uid)
    return _serialize_room(room, user_id=uid, fridge_status=fridge_status)


@router.post("/rooms/{code}/launch-ticket")
async def h1_mint_launch_ticket(
    code: str,
    request: Request,
    response: Response,
    body: H1LaunchTicketRequest | None = None,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    """Mint a 120s single-use signed ticket for the `cozy-arcade://` thin launcher."""
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    hub = _hub(request)
    room = hub.member_room(code, user_id=uid)
    if room.status != "in_progress":
        raise HTTPException(409, "Match has not started yet.")
    issued = issue_launch_ticket(room.code, uid, room.match_seq)
    controls = (body.controls if body and body.controls is not None else FpsControlsProfile(apply=False)).model_dump()
    hub.store_launch_controls(issued["nonce"], issued["expires_at"], controls)
    return {
        "game": "h1",
        "room": room.code,
        "ticket": issued["ticket"],
        "expires_at": issued["expires_at"],
        "protocol_scheme": "cozy-arcade",
    }


@router.post("/launch-exchange")
async def h1_exchange_launch_ticket(
    body: H1LaunchExchangeRequest,
    request: Request,
    response: Response,
) -> dict[str, Any]:
    """Exchange a single-use `h1l.` thin-launcher ticket for the typed host/guest launch payload."""
    response.headers["Cache-Control"] = "no-store"
    room, uid, controls = _hub(request).consume_launch_ticket(body.ticket)
    launch = _launch_bundle(room, user_id=uid)
    if launch is None:
        raise HTTPException(409, "Match is not active.")
    return {
        "game": "h1",
        "room": room.code,
        "match_seq": room.match_seq,
        "settings": {
            "map": room.map_name,
            "map_label": ALLOWED_MAPS[room.map_name],
            "gametype": room.gametype,
            "gametype_label": ALLOWED_GAMETYPES[room.gametype],
            "bots_count": room.bots_count,
            "bot_difficulty": room.bot_difficulty,
            "max_clients": room.max_clients,
            "score_limit": room.score_limit,
            "time_limit": room.time_limit,
        },
        "controls": controls,
        "launch": launch,
    }


@router.post("/rooms/{code}/leave")
async def h1_leave_room(
    code: str,
    request: Request,
    response: Response,
    user: Any = Depends(current_user),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    _check_code(code)
    uid = str(getattr(user, "id", ""))
    left = _hub(request).leave(code, user_id=uid)
    return {"ok": left}
