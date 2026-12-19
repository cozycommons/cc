"""Cozy Arcade System Link rooms and HMAC relay tickets (TimeSplitters 2 & native Xbox titles).

Manages lobby rooms, player seats, region/release compatibility metadata, and
short-lived relay tickets for native Xbox System Link games tunneled over
Cozy Link. Never accepts, stores, or serves copyrighted game files — only
room metadata and optional SHA-1/version strings.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.requests import HTTPConnection
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user
from .origin import player_origin
from .store import Store

DEFAULT_GAME_ID = "timesplitters2"
MAX_DATAGRAM_BYTES = 1516  # 1,514-byte Xbox Ethernet frame + 2-byte headroom
HOST_PEER_ID = 0
BROADCAST_PEER_ID = 0xFFFF
MAX_ASSIGNABLE_PEER_ID = 0xFFFE
HOST_GRACE_SECONDS = 30.0
MEMBER_STALE_SECONDS = 45.0
RELAY_TICKET_PREFIX = "sl."
RELAY_TICKET_TTL_SECONDS = 6 * 3600

ROOM_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{3,31}$")
RELEASE_RE = re.compile(r"^[A-Za-z0-9._+-]{1,32}$")
RELAY_TICKET_RE = re.compile(r"^sl\.[A-Za-z0-9_-]{16,400}\.[A-Za-z0-9_-]{22}$")

REGIONS: dict[str, str] = {
    "usa": "USA (NTSC-U)",
    "pal": "PAL (Europe)",
}

SYSLINK_GAMES: dict[str, dict[str, Any]] = {
    "timesplitters2": {
        "id": "timesplitters2",
        "title": "TimeSplitters 2",
        "slug": "ts2",
        "title_id": "4553000A",
        "default_release": "v0.5.2",
        "upstream_repo": "https://github.com/phobos665/split2-recomp",
        "upstream_release_url": "https://github.com/phobos665/split2-recomp/releases/tag/v0.5.2",
        "regions": ("usa", "pal"),
        "xbe_sha1": {
            "usa": "3ec95fe3ae9e7794d83a5b489ad8583f352e0c18",
            "pal": "2809eb147385723eaa90c425be89ee4db033fc5a",
        },
        "max_consoles": 16,
        "default_max_players": 8,
        "fridge_label": "timesplitters2",
    },
}

MAX_TELEMETRY_RTT_MS = 10_000.0
MAX_TELEMETRY_FRAMES = 10_000_000_000
MAX_TELEMETRY_MACS = 64
TELEMETRY_FIELDS = ("rtt_ms", "max_frame_bytes", "tx_frames", "rx_frames", "mac_count")


def _env_int(name: str, default: int, low: int, high: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(low, min(high, int(raw)))
    except ValueError:
        return default


def max_active_rooms() -> int:
    return _env_int("SYSLINK_MAX_ROOMS", 8, 1, 64)


def _ticket_key() -> bytes:
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if material:
        return hashlib.sha256(f"cozy-arcade-syslink-relay-v1:{material}".encode("utf-8")).digest()
    return _FALLBACK_TICKET_KEY


_FALLBACK_TICKET_KEY = secrets.token_bytes(32)


def _sign(payload: str) -> str:
    digest = hmac.new(_ticket_key(), payload.encode("ascii"), hashlib.sha256).digest()[:16]
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def issue_relay_ticket(code: str, user_id: str, *, ttl_seconds: int = RELAY_TICKET_TTL_SECONDS) -> dict[str, Any]:
    if not ROOM_CODE_RE.fullmatch(code):
        raise ValueError("Invalid room code")
    exp = int(time.time()) + max(60, int(ttl_seconds))
    raw = json.dumps({"r": code, "u": str(user_id)[:64], "e": exp}, separators=(",", ":")).encode("utf-8")
    payload = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    return {"ticket": f"{RELAY_TICKET_PREFIX}{payload}.{_sign(payload)}", "expires_at": exp}


def verify_relay_ticket(ticket: Any) -> dict[str, Any] | None:
    if not isinstance(ticket, str) or not RELAY_TICKET_RE.fullmatch(ticket):
        return None
    payload, _, sig = ticket.removeprefix(RELAY_TICKET_PREFIX).partition(".")
    if not hmac.compare_digest(sig, _sign(payload)):
        return None
    try:
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(claims, dict):
        return None
    code, user_id, exp = claims.get("r"), claims.get("u"), claims.get("e")
    if (
        not isinstance(code, str) or not ROOM_CODE_RE.fullmatch(code)
        or not isinstance(user_id, str) or not user_id
        or not isinstance(exp, int) or exp < int(time.time())
    ):
        return None
    return {"room": code, "user_id": user_id, "expires_at": exp}


class RelayListener(Protocol):
    def room_closed(self, code: str, reason: str) -> None: ...

    def member_removed(self, code: str, peer_id: int, reason: str) -> None: ...


@dataclass
class SyslinkSettings:
    game: str = DEFAULT_GAME_ID
    region: str = "usa"
    release: str = "v0.5.2"
    note: str = ""
    max_players: int = 8
    is_private: bool = False


@dataclass
class SyslinkMember:
    user_id: str
    name: str
    peer_id: int
    ready: bool = False
    relay_connected: bool = False
    reported_build: str | None = None
    reported_region: str | None = None
    rtt_ms: float | None = None
    max_frame_bytes: int | None = None
    tx_frames: int = 0
    rx_frames: int = 0
    mac_count: int = 0
    joined_at: float = field(default_factory=time.time)
    last_seen_at: float = field(default_factory=time.time)


@dataclass
class SyslinkRoom:
    code: str
    host_user_id: str
    settings: SyslinkSettings
    next_peer_id: int = HOST_PEER_ID + 1
    banned: set[str] = field(default_factory=set)
    members: dict[str, SyslinkMember] = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)


@dataclass(frozen=True)
class RelaySeat:
    peer_id: int
    is_host: bool
    name: str
    region: str
    release: str


def validate_settings(settings: SyslinkSettings) -> None:
    game_meta = SYSLINK_GAMES.get(settings.game)
    if game_meta is None:
        raise HTTPException(400, "Unknown System Link game.")
    if settings.region not in game_meta["regions"]:
        raise HTTPException(400, f"Unsupported region for {game_meta['title']}.")
    if not RELEASE_RE.fullmatch(settings.release):
        raise HTTPException(400, "Invalid release version.")
    if len(settings.note) > 80:
        raise HTTPException(400, "Room note must be 80 characters or fewer.")
    max_c = int(game_meta["max_consoles"])
    if not 2 <= settings.max_players <= max_c:
        raise HTTPException(400, f"Max consoles must be between 2 and {max_c}.")


class SyslinkRoomHub:
    def __init__(
        self,
        *,
        max_rooms: int | None = None,
        host_grace_s: float = HOST_GRACE_SECONDS,
        member_stale_s: float = MEMBER_STALE_SECONDS,
        clock: Callable[[], float] = time.time,
    ):
        self.max_rooms = max_rooms if max_rooms is not None else max_active_rooms()
        self.host_grace_s = host_grace_s
        self.member_stale_s = member_stale_s
        self.clock = clock
        self.rooms: dict[str, SyslinkRoom] = {}
        self.relay: RelayListener | None = None

    def sweep(self) -> None:
        now = self.clock()
        for code in list(self.rooms):
            room = self.rooms[code]
            host = room.members.get(room.host_user_id)
            if host is None or not self._present(host, now, self.host_grace_s):
                self._close(room, "host_left")
                continue
            for member in list(room.members.values()):
                if member.user_id != room.host_user_id and not self._present(member, now, self.member_stale_s):
                    self._remove(room, member, "timeout")

    @staticmethod
    def _present(member: SyslinkMember, now: float, grace: float) -> bool:
        return member.relay_connected or member.last_seen_at >= now - grace

    def _room(self, code: str) -> SyslinkRoom:
        self.sweep()
        room = self.rooms.get(code)
        if room is None:
            raise HTTPException(404, "System Link room not found or closed.")
        return room

    def _hosted_room(self, code: str, user_id: str) -> SyslinkRoom:
        room = self._room(code)
        if room.host_user_id != user_id:
            raise HTTPException(403, "Only the room host can do that.")
        return room

    def serialize(self, room: SyslinkRoom, *, viewer_user_id: str | None = None) -> dict[str, Any]:
        s = room.settings
        game_meta = SYSLINK_GAMES[s.game]
        members = sorted(room.members.values(), key=lambda m: m.peer_id)
        connected_count = sum(1 for m in members if m.relay_connected)
        return {
            "code": room.code,
            "game": s.game,
            "game_title": game_meta["title"],
            "title_id": game_meta["title_id"],
            "host_user_id": room.host_user_id,
            "is_host": viewer_user_id == room.host_user_id,
            "is_private": s.is_private,
            "status": "live" if connected_count > 0 else "waiting",
            "max_players": s.max_players,
            "member_count": len(members),
            "connected_count": connected_count,
            "settings": {
                "game": s.game,
                "region": s.region,
                "region_label": REGIONS.get(s.region, s.region.upper()),
                "release": s.release,
                "note": s.note,
                "max_players": s.max_players,
                "is_private": s.is_private,
                "expected_xbe_sha1": game_meta["xbe_sha1"].get(s.region),
            },
            "members": [
                {
                    "user_id": m.user_id,
                    "name": m.name,
                    "peer_id": m.peer_id,
                    "ready": m.ready,
                    "is_host": m.user_id == room.host_user_id,
                    "connected": m.relay_connected,
                    "build": m.reported_build,
                    "region": m.reported_region,
                    "region_mismatch": bool(
                        m.reported_region
                        and m.reported_region.lower() != "unknown"
                        and m.reported_region.lower() != s.region
                    ),
                    "release_mismatch": bool(
                        m.reported_build
                        and m.reported_build.lower() != "unknown"
                        and m.reported_build != s.release
                    ),
                    "rtt_ms": m.rtt_ms,
                    "max_frame_bytes": m.max_frame_bytes,
                    "tx_frames": m.tx_frames,
                    "rx_frames": m.rx_frames,
                    "mac_count": m.mac_count,
                }
                for m in members
            ],
        }

    def list_rooms(self, *, viewer_user_id: str, game: str | None = None) -> list[dict[str, Any]]:
        self.sweep()
        rooms = sorted(self.rooms.values(), key=lambda r: r.created_at, reverse=True)
        rooms = [
            r for r in rooms
            if (not r.settings.is_private)
            or r.host_user_id == viewer_user_id
            or viewer_user_id in r.members
        ]
        if game:
            rooms = [r for r in rooms if r.settings.game == game]
        return [self.serialize(room, viewer_user_id=viewer_user_id) for room in rooms]

    def create(self, *, user_id: str, name: str, settings: SyslinkSettings) -> dict[str, Any]:
        validate_settings(settings)
        self.sweep()
        if any(room.host_user_id == user_id for room in self.rooms.values()):
            raise HTTPException(409, "You already host a System Link room. Close it first.")
        if len(self.rooms) >= self.max_rooms:
            raise HTTPException(429, "All System Link rooms are busy right now. Try again soon.")
        now = self.clock()
        prefix = SYSLINK_GAMES[settings.game]["slug"]
        code = f"{prefix}-{secrets.token_hex(3)}"
        while code in self.rooms:
            code = f"{prefix}-{secrets.token_hex(3)}"
        room = SyslinkRoom(code=code, host_user_id=user_id, settings=settings, created_at=now)
        room.members[user_id] = SyslinkMember(
            user_id=user_id, name=name, peer_id=HOST_PEER_ID, ready=True, joined_at=now, last_seen_at=now,
        )
        self.rooms[code] = room
        return self.serialize(room, viewer_user_id=user_id)

    def join(self, code: str, *, user_id: str, name: str) -> dict[str, Any]:
        room = self._room(code)
        now = self.clock()
        if user_id in room.banned:
            raise HTTPException(403, "The host removed you from this room.")
        member = room.members.get(user_id)
        if member is None:
            if len(room.members) >= room.settings.max_players:
                raise HTTPException(409, "This System Link room is full.")
            if room.next_peer_id > MAX_ASSIGNABLE_PEER_ID:
                raise HTTPException(409, "This System Link room cannot take more players.")
            member = SyslinkMember(user_id=user_id, name=name, peer_id=room.next_peer_id, joined_at=now)
            room.next_peer_id += 1
            room.members[user_id] = member
        member.name = name or member.name
        member.last_seen_at = now
        return self.serialize(room, viewer_user_id=user_id)

    def update_settings(self, code: str, *, user_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        if "game" in changes and changes["game"] != room.settings.game:
            raise HTTPException(400, "Cannot change the game of an existing room.")
        merged = SyslinkSettings(**{**room.settings.__dict__, **changes})
        validate_settings(merged)
        if merged.max_players < len(room.members):
            raise HTTPException(400, "Max consoles cannot be lower than current room size.")
        room.settings = merged
        return self.serialize(room, viewer_user_id=user_id)

    def set_ready(self, code: str, *, user_id: str, ready: bool) -> dict[str, Any]:
        room = self._room(code)
        member = room.members.get(user_id)
        if member is None:
            raise HTTPException(403, "Join the room first.")
        member.ready = ready
        member.last_seen_at = self.clock()
        return self.serialize(room, viewer_user_id=user_id)

    def kick(self, code: str, *, user_id: str, target_user_id: str, ban: bool) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        if target_user_id == user_id:
            raise HTTPException(400, "The host cannot remove themselves. Close the room instead.")
        target = room.members.get(target_user_id)
        if target is None:
            raise HTTPException(404, "That player is not in this room.")
        if ban:
            room.banned.add(target_user_id)
        self._remove(room, target, "banned" if ban else "kicked")
        return self.serialize(room, viewer_user_id=user_id)

    def leave(self, code: str, *, user_id: str) -> dict[str, Any]:
        self.sweep()
        room = self.rooms.get(code)
        if room is None:
            return {"left": True, "closed": True}
        if room.host_user_id == user_id:
            self._close(room, "host_left")
            return {"left": True, "closed": True}
        member = room.members.get(user_id)
        if member is not None:
            self._remove(room, member, "left")
        return {"left": True, "closed": False}

    def close(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        self._close(room, "closed_by_host")
        return {"closed": True}

    def relay_attach(
        self,
        code: str,
        user_id: str,
        *,
        build: str | None = None,
        region: str | None = None,
    ) -> RelaySeat | None:
        self.sweep()
        room = self.rooms.get(code)
        member = room.members.get(user_id) if room is not None else None
        if room is None or member is None or user_id in room.banned:
            return None
        member.relay_connected = True
        member.last_seen_at = self.clock()
        if isinstance(build, str) and build.strip():
            member.reported_build = build.strip()[:32]
        if isinstance(region, str) and region.strip():
            member.reported_region = region.strip().lower()[:16]
        return RelaySeat(
            peer_id=member.peer_id,
            is_host=user_id == room.host_user_id,
            name=member.name,
            region=room.settings.region,
            release=room.settings.release,
        )

    def relay_detach(self, code: str, user_id: str) -> None:
        room = self.rooms.get(code)
        member = room.members.get(user_id) if room is not None else None
        if member is not None:
            member.relay_connected = False
            member.rtt_ms = None
            member.max_frame_bytes = None
            member.tx_frames = 0
            member.rx_frames = 0
            member.mac_count = 0
            member.last_seen_at = self.clock()

    def record_telemetry(self, code: str, user_id: str, payload: dict[str, Any]) -> bool:
        room = self.rooms.get(code)
        member = room.members.get(user_id) if room is not None else None
        if member is None or not member.relay_connected:
            return False
        updates: dict[str, Any] = {}
        for key in TELEMETRY_FIELDS:
            if key not in payload:
                continue
            raw = payload[key]
            if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw):
                return False
            if key == "rtt_ms":
                updates[key] = round(max(0.0, min(MAX_TELEMETRY_RTT_MS, float(raw))), 1)
            elif key == "max_frame_bytes":
                updates[key] = max(0, min(MAX_DATAGRAM_BYTES, int(raw)))
            elif key in ("tx_frames", "rx_frames"):
                updates[key] = max(0, min(MAX_TELEMETRY_FRAMES, int(raw)))
            elif key == "mac_count":
                updates[key] = max(0, min(MAX_TELEMETRY_MACS, int(raw)))
        if not updates:
            return False
        for key, value in updates.items():
            setattr(member, key, value)
        member.last_seen_at = self.clock()
        return True

    def peers(self, code: str) -> list[RelaySeat]:
        room = self.rooms.get(code)
        if room is None:
            return []
        return [
            RelaySeat(
                peer_id=m.peer_id,
                is_host=m.user_id == room.host_user_id,
                name=m.name,
                region=room.settings.region,
                release=room.settings.release,
            )
            for m in sorted(room.members.values(), key=lambda m: m.peer_id)
            if m.relay_connected
        ]

    def _remove(self, room: SyslinkRoom, member: SyslinkMember, reason: str) -> None:
        room.members.pop(member.user_id, None)
        if self.relay is not None:
            self.relay.member_removed(room.code, member.peer_id, reason)

    def _close(self, room: SyslinkRoom, reason: str) -> None:
        self.rooms.pop(room.code, None)
        if self.relay is not None:
            self.relay.room_closed(room.code, reason)


_SHARED_HUB = SyslinkRoomHub()


def syslink_hub(conn: HTTPConnection) -> SyslinkRoomHub:
    existing = getattr(conn.app.state, "arcade_syslink_rooms", None)
    return existing if existing is not None else _SHARED_HUB


def _store(conn: HTTPConnection) -> Store:
    return Store(conn.app.state.mcp_supabase)


def relay_url(conn: HTTPConnection, code: str) -> str:
    base = player_origin() or f"{conn.url.scheme}://{conn.url.netloc}"
    scheme, _, rest = base.partition("://")
    ws_scheme = "wss" if scheme in {"https", "wss"} else "ws"
    return f"{ws_scheme}://{rest}/arcade/syslink/relay/{code}"


async def _display_name(state: Store, user_id: str) -> str:
    return (await run_in_threadpool(state.display_name, user_id)) or "Player"


def _checked_code(code: str) -> str:
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "System Link room not found or closed.")
    return code


class CreateSyslinkRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game: str = DEFAULT_GAME_ID
    region: str = "usa"
    release: str = "v0.5.2"
    note: str = Field(default="", max_length=80)
    max_players: int = Field(default=8, ge=2, le=16)
    is_private: bool = False

    def settings(self) -> SyslinkSettings:
        return SyslinkSettings(
            game=self.game.strip().lower(),
            region=self.region.strip().lower(),
            release=self.release.strip(),
            note=self.note.strip(),
            max_players=self.max_players,
            is_private=self.is_private,
        )


class UpdateSyslinkRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    region: str | None = None
    release: str | None = None
    note: str | None = Field(default=None, max_length=80)
    max_players: int | None = Field(default=None, ge=2, le=16)
    is_private: bool | None = None

    def changes(self) -> dict[str, Any]:
        raw = self.model_dump(exclude_none=True)
        if "region" in raw:
            raw["region"] = raw["region"].strip().lower()
        if "release" in raw:
            raw["release"] = raw["release"].strip()
        if "note" in raw:
            raw["note"] = raw["note"].strip()
        return raw


class ReadyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ready: bool


class KickRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=64)
    ban: bool = False


router = APIRouter(prefix="/syslink", tags=["arcade-syslink"])


@router.get("/meta")
async def syslink_meta(_user=Depends(current_user), hub: SyslinkRoomHub = Depends(syslink_hub)):
    return {
        "games": [
            {
                "id": g["id"],
                "title": g["title"],
                "slug": g["slug"],
                "title_id": g["title_id"],
                "default_release": g["default_release"],
                "upstream_repo": g["upstream_repo"],
                "upstream_release_url": g["upstream_release_url"],
                "regions": [{"id": r, "label": REGIONS[r]} for r in g["regions"]],
                "max_consoles": g["max_consoles"],
                "default_max_players": g["default_max_players"],
                "fridge_label": g["fridge_label"],
            }
            for g in SYSLINK_GAMES.values()
        ],
        "max_rooms": hub.max_rooms,
        "max_datagram_bytes": MAX_DATAGRAM_BYTES,
        "broadcast_peer_id": BROADCAST_PEER_ID,
        "mesh": True,
    }


@router.get("/rooms")
async def list_syslink_rooms(
    game: str | None = Query(default=None),
    user=Depends(current_user),
    hub: SyslinkRoomHub = Depends(syslink_hub),
):
    return {"rooms": hub.list_rooms(viewer_user_id=str(user.id), game=game)}


@router.post("/rooms")
async def create_syslink_room(
    payload: CreateSyslinkRoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: SyslinkRoomHub = Depends(syslink_hub),
):
    name = await _display_name(state, str(user.id))
    return hub.create(user_id=str(user.id), name=name, settings=(payload or CreateSyslinkRoomRequest()).settings())


@router.get("/rooms/{code}")
async def get_syslink_room(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: SyslinkRoomHub = Depends(syslink_hub),
):
    _checked_code(code)
    name = await _display_name(state, str(user.id))
    room = hub.join(code, user_id=str(user.id), name=name)
    me = next(m for m in room["members"] if m["user_id"] == str(user.id))
    ticket = issue_relay_ticket(code, str(user.id))
    url = relay_url(request, code)
    return {
        **room,
        "relay": {
            "url": url,
            "ticket": ticket["ticket"],
            "expires_at": ticket["expires_at"],
            "peer_id": me["peer_id"],
            "max_datagram_bytes": MAX_DATAGRAM_BYTES,
            "broadcast_peer_id": BROADCAST_PEER_ID,
            "mesh": True,
            "room": code,
            "game": room["game"],
            "region": room["settings"]["region"],
            "release": room["settings"]["release"],
        },
    }


@router.patch("/rooms/{code}")
async def update_syslink_room(
    code: str,
    payload: UpdateSyslinkRoomRequest,
    user=Depends(current_user),
    hub: SyslinkRoomHub = Depends(syslink_hub),
):
    return hub.update_settings(_checked_code(code), user_id=str(user.id), changes=payload.changes())


@router.post("/rooms/{code}/ready")
async def ready_syslink_room(
    code: str,
    payload: ReadyRequest,
    user=Depends(current_user),
    hub: SyslinkRoomHub = Depends(syslink_hub),
):
    return hub.set_ready(_checked_code(code), user_id=str(user.id), ready=payload.ready)


@router.post("/rooms/{code}/kick")
async def kick_syslink_member(
    code: str,
    payload: KickRequest,
    user=Depends(current_user),
    hub: SyslinkRoomHub = Depends(syslink_hub),
):
    return hub.kick(_checked_code(code), user_id=str(user.id), target_user_id=payload.user_id, ban=payload.ban)


@router.post("/rooms/{code}/leave")
async def leave_syslink_room(
    code: str,
    user=Depends(current_user),
    hub: SyslinkRoomHub = Depends(syslink_hub),
):
    return hub.leave(_checked_code(code), user_id=str(user.id))


@router.post("/rooms/{code}/close")
async def close_syslink_room(
    code: str,
    user=Depends(current_user),
    hub: SyslinkRoomHub = Depends(syslink_hub),
):
    return hub.close(_checked_code(code), user_id=str(user.id))
