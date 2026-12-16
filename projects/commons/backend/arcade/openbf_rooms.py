from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.requests import HTTPConnection
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user
from .origin import player_origin
from .store import Store

GAME_ID = "openbf"
PROTOCOL = 13
MAX_DATAGRAM_BYTES = 1200
HOST_PEER_ID = 0
MAX_PEER_ID = 0xFFFF
MAX_BOTS = 32
HOST_GRACE_SECONDS = 30.0
MEMBER_STALE_SECONDS = 45.0
RELAY_TICKET_PREFIX = "or."
RELAY_TICKET_TTL_SECONDS = 6 * 3600

ROOM_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{3,31}$")
BUILD_ID_RE = re.compile(r"^[A-Za-z0-9._+-]{1,64}$")
RELAY_TICKET_RE = re.compile(r"^or\.[A-Za-z0-9_-]{16,400}\.[A-Za-z0-9_-]{22}$")

BOTH_ERAS = frozenset({"cw", "gcw"})
MAPS: dict[str, tuple[str, frozenset[str]]] = {
    "bes1": ("Bespin: Platforms", BOTH_ERAS),
    "bes2": ("Bespin: Cloud City", BOTH_ERAS),
    "end1": ("Endor: Bunker", frozenset({"gcw"})),
    "geo1": ("Geonosis: Spire", frozenset({"cw"})),
    "hot1": ("Hoth: Echo Base", frozenset({"gcw"})),
    "kam1": ("Kamino: Tipoca City", frozenset({"cw"})),
    "kas1": ("Kashyyyk: Islands", BOTH_ERAS),
    "kas2": ("Kashyyyk: Docks", BOTH_ERAS),
    "nab1": ("Naboo: Plains", BOTH_ERAS),
    "nab2": ("Naboo: Theed", BOTH_ERAS),
    "rhn1": ("Rhen Var: Harbor", BOTH_ERAS),
    "rhn2": ("Rhen Var: Citadel", BOTH_ERAS),
    "tat1": ("Tatooine: Dune Sea", BOTH_ERAS),
    "tat2": ("Tatooine: Mos Eisley", BOTH_ERAS),
    "yav1": ("Yavin 4: Temple", BOTH_ERAS),
    "yav2": ("Yavin 4: Arena", BOTH_ERAS),
}
ERAS = {"cw": "Clone Wars", "gcw": "Galactic Civil War"}
MODES = {
    "con": "Conquest",
    "ctf": "Capture the Flag",
    "1flag": "One Flag CTF",
    "hunt": "Hunt",
    "ass": "Assault",
    "eli": "Hero Assault",
}
REFUSED_MODES = {
    "campaign": "Campaign is single-player only in openbf.",
    "xl": "XL is available in single-player Instant Action only.",
}
DIFFICULTIES = ("easy", "normal", "hard", "elite")


def _env_int(name: str, default: int, low: int, high: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(low, min(high, int(raw)))
    except ValueError:
        return default


def max_players_per_room() -> int:
    return _env_int("OPENBF_MAX_PLAYERS", 8, 2, 16)


def max_active_rooms() -> int:
    return _env_int("OPENBF_MAX_ROOMS", 4, 1, 64)


def _ticket_key() -> bytes:
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if material:
        return hashlib.sha256(f"cozy-arcade-openbf-relay-v1:{material}".encode("utf-8")).digest()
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

    def match_started(self, code: str, message: dict[str, Any]) -> None: ...


@dataclass
class OpenbfSettings:
    map_name: str = "tat2"
    era: str = "gcw"
    mode: str = "con"
    bots: int = 16
    difficulty: str = "normal"
    cheats: bool = False
    awards: bool = True
    build_id: str | None = None
    protocol: int = PROTOCOL


@dataclass
class OpenbfMember:
    user_id: str
    name: str
    peer_id: int
    ready: bool = False
    relay_connected: bool = False
    joined_at: float = field(default_factory=time.time)
    last_seen_at: float = field(default_factory=time.time)


@dataclass
class OpenbfRoom:
    code: str
    host_user_id: str
    settings: OpenbfSettings
    status: str = "waiting"
    match_seq: int = 0
    next_peer_id: int = HOST_PEER_ID + 1
    banned: set[str] = field(default_factory=set)
    members: dict[str, OpenbfMember] = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)


@dataclass(frozen=True)
class RelaySeat:
    peer_id: int
    is_host: bool
    name: str


def validate_settings(settings: OpenbfSettings) -> None:
    if settings.mode in REFUSED_MODES:
        raise HTTPException(400, REFUSED_MODES[settings.mode])
    if settings.mode not in MODES:
        raise HTTPException(400, "Unknown openbf game mode.")
    if settings.era not in ERAS:
        raise HTTPException(400, "Unknown openbf era.")
    if settings.map_name not in MAPS:
        raise HTTPException(400, "Unknown openbf map.")
    if settings.era not in MAPS[settings.map_name][1]:
        raise HTTPException(400, f"{MAPS[settings.map_name][0]} has no {ERAS[settings.era]} battle.")
    if settings.difficulty not in DIFFICULTIES:
        raise HTTPException(400, "Unknown difficulty.")
    if not 0 <= settings.bots <= MAX_BOTS:
        raise HTTPException(400, f"Bots must be between 0 and {MAX_BOTS}.")
    if settings.build_id is not None and not BUILD_ID_RE.fullmatch(settings.build_id):
        raise HTTPException(400, "Invalid build id.")
    if not 1 <= settings.protocol <= 0xFFFF:
        raise HTTPException(400, "Invalid protocol version.")


class OpenbfRoomHub:
    def __init__(
        self,
        *,
        max_rooms: int | None = None,
        max_players: int | None = None,
        host_grace_s: float = HOST_GRACE_SECONDS,
        member_stale_s: float = MEMBER_STALE_SECONDS,
        clock: Callable[[], float] = time.time,
    ):
        self.max_rooms = max_rooms if max_rooms is not None else max_active_rooms()
        self.max_players = max_players if max_players is not None else max_players_per_room()
        self.host_grace_s = host_grace_s
        self.member_stale_s = member_stale_s
        self.clock = clock
        self.rooms: dict[str, OpenbfRoom] = {}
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
    def _present(member: OpenbfMember, now: float, grace: float) -> bool:
        return member.relay_connected or member.last_seen_at >= now - grace

    def _room(self, code: str) -> OpenbfRoom:
        self.sweep()
        room = self.rooms.get(code)
        if room is None:
            raise HTTPException(404, "Battlefront room not found or closed.")
        return room

    def _hosted_room(self, code: str, user_id: str) -> OpenbfRoom:
        room = self._room(code)
        if room.host_user_id != user_id:
            raise HTTPException(403, "Only the room host can do that.")
        return room

    def serialize(self, room: OpenbfRoom, *, viewer_user_id: str | None = None) -> dict[str, Any]:
        s = room.settings
        members = sorted(room.members.values(), key=lambda m: m.peer_id)
        return {
            "code": room.code,
            "game": GAME_ID,
            "host_user_id": room.host_user_id,
            "is_host": viewer_user_id == room.host_user_id,
            "status": room.status,
            "match_seq": room.match_seq,
            "max_players": self.max_players,
            "member_count": len(members),
            "settings": {
                "map": s.map_name,
                "map_label": MAPS[s.map_name][0],
                "era": s.era,
                "era_label": ERAS[s.era],
                "mode": s.mode,
                "mode_label": MODES[s.mode],
                "bots": s.bots,
                "difficulty": s.difficulty,
                "cheats": s.cheats,
                "awards": s.awards,
                "build_id": s.build_id,
                "protocol": s.protocol,
            },
            "compatible": s.protocol == PROTOCOL,
            "members": [
                {
                    "user_id": m.user_id,
                    "name": m.name,
                    "peer_id": m.peer_id,
                    "ready": m.ready,
                    "is_host": m.user_id == room.host_user_id,
                    "connected": m.relay_connected,
                }
                for m in members
            ],
        }

    def list_rooms(self, *, viewer_user_id: str) -> list[dict[str, Any]]:
        self.sweep()
        rooms = sorted(self.rooms.values(), key=lambda r: r.created_at, reverse=True)
        return [self.serialize(room, viewer_user_id=viewer_user_id) for room in rooms]

    def create(self, *, user_id: str, name: str, settings: OpenbfSettings) -> dict[str, Any]:
        validate_settings(settings)
        self.sweep()
        if any(room.host_user_id == user_id for room in self.rooms.values()):
            raise HTTPException(409, "You already host a Battlefront room. Close it first.")
        if len(self.rooms) >= self.max_rooms:
            raise HTTPException(429, "All Battlefront rooms are busy right now. Try again soon.")
        now = self.clock()
        code = f"{settings.map_name}-{secrets.token_hex(3)}"
        while code in self.rooms:
            code = f"{settings.map_name}-{secrets.token_hex(3)}"
        room = OpenbfRoom(code=code, host_user_id=user_id, settings=settings, created_at=now)
        room.members[user_id] = OpenbfMember(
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
            if len(room.members) >= self.max_players:
                raise HTTPException(409, "This Battlefront room is full.")
            if room.next_peer_id > MAX_PEER_ID:
                raise HTTPException(409, "This Battlefront room cannot take more players.")
            member = OpenbfMember(user_id=user_id, name=name, peer_id=room.next_peer_id, joined_at=now)
            room.next_peer_id += 1
            room.members[user_id] = member
        member.name = name or member.name
        member.last_seen_at = now
        return self.serialize(room, viewer_user_id=user_id)

    def update_settings(self, code: str, *, user_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        merged = OpenbfSettings(**{**room.settings.__dict__, **changes})
        validate_settings(merged)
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

    def start(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        room.status = "in_progress"
        room.match_seq += 1
        payload = self.serialize(room, viewer_user_id=user_id)
        if self.relay is not None:
            self.relay.match_started(code, {"t": "start", "match_seq": room.match_seq, "settings": payload["settings"]})
        return payload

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

    def relay_attach(self, code: str, user_id: str) -> RelaySeat | None:
        self.sweep()
        room = self.rooms.get(code)
        member = room.members.get(user_id) if room is not None else None
        if room is None or member is None or user_id in room.banned:
            return None
        member.relay_connected = True
        member.last_seen_at = self.clock()
        return RelaySeat(peer_id=member.peer_id, is_host=user_id == room.host_user_id, name=member.name)

    def relay_detach(self, code: str, user_id: str) -> None:
        room = self.rooms.get(code)
        member = room.members.get(user_id) if room is not None else None
        if member is not None:
            member.relay_connected = False
            member.last_seen_at = self.clock()

    def peers(self, code: str) -> list[RelaySeat]:
        room = self.rooms.get(code)
        if room is None:
            return []
        return [
            RelaySeat(peer_id=m.peer_id, is_host=m.user_id == room.host_user_id, name=m.name)
            for m in sorted(room.members.values(), key=lambda m: m.peer_id)
            if m.relay_connected
        ]

    def _remove(self, room: OpenbfRoom, member: OpenbfMember, reason: str) -> None:
        room.members.pop(member.user_id, None)
        if self.relay is not None:
            self.relay.member_removed(room.code, member.peer_id, reason)

    def _close(self, room: OpenbfRoom, reason: str) -> None:
        self.rooms.pop(room.code, None)
        if self.relay is not None:
            self.relay.room_closed(room.code, reason)


_SHARED_HUB = OpenbfRoomHub()


def openbf_hub(conn: HTTPConnection) -> OpenbfRoomHub:
    existing = getattr(conn.app.state, "arcade_openbf_rooms", None)
    return existing if existing is not None else _SHARED_HUB


def _store(conn: HTTPConnection) -> Store:
    return Store(conn.app.state.mcp_supabase)


def relay_url(conn: HTTPConnection, code: str) -> str:
    base = player_origin() or f"{conn.url.scheme}://{conn.url.netloc}"
    scheme, _, rest = base.partition("://")
    ws_scheme = "wss" if scheme in {"https", "wss"} else "ws"
    return f"{ws_scheme}://{rest}/arcade/relay/{code}"


async def _display_name(state: Store, user_id: str) -> str:
    return (await run_in_threadpool(state.display_name, user_id)) or "Trooper"


def _checked_code(code: str) -> str:
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Battlefront room not found or closed.")
    return code


class CreateOpenbfRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str = "tat2"
    era: str = "gcw"
    mode: str = "con"
    bots: int = Field(default=16, ge=0, le=MAX_BOTS)
    difficulty: str = "normal"
    cheats: bool = False
    awards: bool = True
    build_id: str | None = Field(default=None, max_length=64)
    protocol: int = Field(default=PROTOCOL, ge=1, le=0xFFFF)

    def settings(self) -> OpenbfSettings:
        return OpenbfSettings(
            map_name=self.map, era=self.era, mode=self.mode, bots=self.bots, difficulty=self.difficulty,
            cheats=self.cheats, awards=self.awards, build_id=self.build_id, protocol=self.protocol,
        )


class UpdateOpenbfRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str | None = None
    era: str | None = None
    mode: str | None = None
    bots: int | None = Field(default=None, ge=0, le=MAX_BOTS)
    difficulty: str | None = None
    cheats: bool | None = None
    awards: bool | None = None
    build_id: str | None = Field(default=None, max_length=64)
    protocol: int | None = Field(default=None, ge=1, le=0xFFFF)

    def changes(self) -> dict[str, Any]:
        raw = self.model_dump(exclude_none=True)
        if "map" in raw:
            raw["map_name"] = raw.pop("map")
        return raw


class ReadyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ready: bool


class KickRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=64)
    ban: bool = False


router = APIRouter(prefix="/openbf", tags=["arcade-openbf"])


@router.get("/meta")
async def openbf_meta(_user=Depends(current_user), hub: OpenbfRoomHub = Depends(openbf_hub)):
    return {
        "game": GAME_ID,
        "protocol": PROTOCOL,
        "maps": [{"id": key, "label": label, "eras": sorted(eras)} for key, (label, eras) in MAPS.items()],
        "eras": [{"id": key, "label": label} for key, label in ERAS.items()],
        "modes": [{"id": key, "label": label} for key, label in MODES.items()],
        "difficulties": list(DIFFICULTIES),
        "max_bots": MAX_BOTS,
        "max_players": hub.max_players,
        "max_rooms": hub.max_rooms,
        "max_datagram_bytes": MAX_DATAGRAM_BYTES,
    }


@router.get("/rooms")
async def list_openbf_rooms(user=Depends(current_user), hub: OpenbfRoomHub = Depends(openbf_hub)):
    return {"rooms": hub.list_rooms(viewer_user_id=str(user.id))}


@router.post("/rooms")
async def create_openbf_room(
    payload: CreateOpenbfRoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: OpenbfRoomHub = Depends(openbf_hub),
):
    name = await _display_name(state, str(user.id))
    return hub.create(user_id=str(user.id), name=name, settings=(payload or CreateOpenbfRoomRequest()).settings())


@router.get("/rooms/{code}")
async def get_openbf_room(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: OpenbfRoomHub = Depends(openbf_hub),
):
    _checked_code(code)
    name = await _display_name(state, str(user.id))
    room = hub.join(code, user_id=str(user.id), name=name)
    me = next(m for m in room["members"] if m["user_id"] == str(user.id))
    ticket = issue_relay_ticket(code, str(user.id))
    return {
        **room,
        "relay": {
            "url": relay_url(request, code),
            "ticket": ticket["ticket"],
            "expires_at": ticket["expires_at"],
            "peer_id": me["peer_id"],
        },
    }


@router.patch("/rooms/{code}")
async def update_openbf_room(
    code: str,
    payload: UpdateOpenbfRoomRequest,
    user=Depends(current_user),
    hub: OpenbfRoomHub = Depends(openbf_hub),
):
    return hub.update_settings(_checked_code(code), user_id=str(user.id), changes=payload.changes())


@router.post("/rooms/{code}/ready")
async def ready_openbf_room(
    code: str,
    payload: ReadyRequest,
    user=Depends(current_user),
    hub: OpenbfRoomHub = Depends(openbf_hub),
):
    return hub.set_ready(_checked_code(code), user_id=str(user.id), ready=payload.ready)


@router.post("/rooms/{code}/kick")
async def kick_openbf_member(
    code: str,
    payload: KickRequest,
    user=Depends(current_user),
    hub: OpenbfRoomHub = Depends(openbf_hub),
):
    return hub.kick(_checked_code(code), user_id=str(user.id), target_user_id=payload.user_id, ban=payload.ban)


@router.post("/rooms/{code}/start")
async def start_openbf_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(openbf_hub)):
    return hub.start(_checked_code(code), user_id=str(user.id))


@router.post("/rooms/{code}/leave")
async def leave_openbf_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(openbf_hub)):
    return hub.leave(_checked_code(code), user_id=str(user.id))


@router.post("/rooms/{code}/close")
async def close_openbf_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(openbf_hub)):
    return hub.close(_checked_code(code), user_id=str(user.id))
