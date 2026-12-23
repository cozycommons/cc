from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import math
import os
import re
import secrets
import time
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Protocol

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.requests import HTTPConnection
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user
from .origin import public_websocket_origin
from .store import Store

GAME_ID = "openbf"
PROTOCOL = 13
MAX_DATAGRAM_BYTES = 1200
HOST_PEER_ID = 0
MAX_PEER_ID = 0xFFFF
MAX_BOTS = 32
HOST_GRACE_SECONDS = 180.0
MEMBER_STALE_SECONDS = 180.0
LOADING_GRACE_SECONDS = 900.0
KICK_COOLDOWN_SECONDS = 60.0
ENGINE_ASSET = "web/openbf/pkg/game_bg.wasm"
RELAY_TICKET_PREFIX = "or."
RELAY_TICKET_TTL_SECONDS = 6 * 3600

ROOM_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{3,31}$")
BUILD_ID_RE = re.compile(r"^[A-Za-z0-9._+-]{1,64}$")
RELAY_TICKET_RE = re.compile(r"^or\.[A-Za-z0-9_-]{16,400}\.[A-Za-z0-9_-]{22}$")
logger = logging.getLogger(__name__)

@dataclass(frozen=True)
class OpenbfMap:
    label: str
    game: str
    mode_eras: dict[str, tuple[str, ...]]

    @property
    def eras(self) -> tuple[str, ...]:
        return tuple(era for era in ("gcw", "cw") if any(era in eras for eras in self.mode_eras.values()))


BOTH = ("gcw", "cw")
GCW = ("gcw",)
CW = ("cw",)
MAPS: dict[str, OpenbfMap] = {
    "tat1": OpenbfMap("Tatooine: Dune Sea", "bf1", {"con": BOTH, "hunt": GCW}),
    "bf1_tat2": OpenbfMap("Tatooine: Mos Eisley", "bf1", {"con": BOTH, "hunt": GCW}),
    "bf1_bes1": OpenbfMap("Bespin: Platforms", "bf1", {"con": BOTH}),
    "bf1_bes2": OpenbfMap("Bespin: Cloud City", "bf1", {"con": BOTH}),
    "bf1_end1": OpenbfMap("Endor: Bunker", "bf1", {"con": GCW, "hunt": GCW}),
    "bf1_geo1": OpenbfMap("Geonosis: Spire", "bf1", {"con": CW, "hunt": CW}),
    "bf1_hot1": OpenbfMap("Hoth: Echo Base", "bf1", {"con": GCW}),
    "bf1_kam1": OpenbfMap("Kamino: Tipoca City", "bf1", {"con": CW}),
    "bf1_kas1": OpenbfMap("Kashyyyk: Islands", "bf1", {"con": BOTH, "hunt": CW}),
    "bf1_kas2": OpenbfMap("Kashyyyk: Docks", "bf1", {"con": BOTH, "hunt": CW}),
    "bf1_nab1": OpenbfMap("Naboo: Plains", "bf1", {"con": BOTH, "hunt": CW}),
    "bf1_nab2": OpenbfMap("Naboo: Theed", "bf1", {"con": BOTH, "hunt": CW}),
    "bf1_rhn1": OpenbfMap("Rhen Var: Harbor", "bf1", {"con": BOTH}),
    "bf1_rhn2": OpenbfMap("Rhen Var: Citadel", "bf1", {"con": BOTH}),
    "bf1_yav1": OpenbfMap("Yavin 4: Temple", "bf1", {"con": BOTH}),
    "bf1_yav2": OpenbfMap("Yavin 4: Arena", "bf1", {"con": BOTH}),
    "tat2": OpenbfMap("Tatooine: Mos Eisley", "bf2", {"con": BOTH, "ctf": BOTH, "eli": GCW, "hunt": GCW}),
    "bf2_cor1": OpenbfMap("Coruscant: Jedi Temple", "bf2", {"con": BOTH, "ctf": BOTH, "eli": GCW}),
    "bf2_dag1": OpenbfMap("Dagobah: Swamp", "bf2", {"con": BOTH, "ctf": BOTH}),
    "bf2_dea1": OpenbfMap("Death Star: Interior", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_end1": OpenbfMap("Endor: Bunker", "bf2", {"con": GCW, "1flag": GCW, "hunt": GCW}),
    "bf2_fel1": OpenbfMap("Felucia: Marshland", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_geo1": OpenbfMap("Geonosis: Dust Plains", "bf2", {"con": CW, "ctf": CW, "hunt": CW}),
    "bf2_hot1": OpenbfMap("Hoth: Echo Base", "bf2", {"con": GCW, "1flag": GCW, "hunt": GCW}),
    "bf2_kam1": OpenbfMap("Kamino: Tipoca City", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_kas2": OpenbfMap("Kashyyyk: Docks", "bf2", {"con": BOTH, "ctf": BOTH, "hunt": CW}),
    "bf2_mus1": OpenbfMap("Mustafar: Refinery", "bf2", {"con": BOTH, "ctf": BOTH}),
    "bf2_myg1": OpenbfMap("Mygeeto: War-Torn City", "bf2", {"con": BOTH, "ctf": BOTH}),
    "bf2_nab2": OpenbfMap("Naboo: Theed", "bf2", {"con": BOTH, "ctf": BOTH, "hunt": CW}),
    "bf2_pol1": OpenbfMap("Polis Massa: Medical Facility", "bf2", {"con": BOTH, "ctf": BOTH}),
    "bf2_tan1": OpenbfMap("Tantive IV: Interior", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_tat3": OpenbfMap("Tatooine: Jabba's Palace", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_uta1": OpenbfMap("Utapau: Sinkhole", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_yav1": OpenbfMap("Yavin 4: Temple", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_spa1": OpenbfMap("Space Yavin", "bf2", {"ass": GCW, "1flag": GCW}),
    "bf2_spa3": OpenbfMap("Space Kashyyyk", "bf2", {"ass": CW, "1flag": CW}),
    "bf2_spa6": OpenbfMap("Space Mygeeto", "bf2", {"ass": CW, "1flag": CW}),
    "bf2_spa7": OpenbfMap("Space Felucia", "bf2", {"ass": CW, "1flag": CW}),
    "bf2_spa8": OpenbfMap("Space Hoth", "bf2", {"ass": GCW, "1flag": GCW}),
    "bf2_spa9": OpenbfMap("Space Tatooine", "bf2", {"ass": GCW, "1flag": GCW}),
}
GAMES = {"bf2": "Battlefront II", "bf1": "Battlefront I"}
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


def env_int(name: str, default: int, low: int, high: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(low, min(high, int(raw)))
    except ValueError:
        return default


def max_players_per_room() -> int:
    return env_int("OPENBF_MAX_PLAYERS", 8, 2, 16)


def max_active_rooms() -> int:
    return env_int("OPENBF_MAX_ROOMS", 4, 1, 64)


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
    loading_until: float = 0.0


@dataclass
class OpenbfRoom:
    code: str
    host_user_id: str
    settings: Any
    status: str = "waiting"
    match_seq: int = 0
    next_peer_id: int = HOST_PEER_ID + 1
    banned: set[str] = field(default_factory=set)
    kicked: dict[str, float] = field(default_factory=dict)
    engine: str | None = None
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
    entry = MAPS[settings.map_name]
    if settings.mode not in entry.mode_eras:
        raise HTTPException(400, f"{entry.label} ({GAMES[entry.game]}) has no {MODES[settings.mode]} mode.")
    if settings.era not in entry.mode_eras[settings.mode]:
        raise HTTPException(
            400, f"{entry.label} ({GAMES[entry.game]}) has no {ERAS[settings.era]} {MODES[settings.mode]} battle.",
        )
    if settings.difficulty not in DIFFICULTIES:
        raise HTTPException(400, "Unknown difficulty.")
    if not 0 <= settings.bots <= MAX_BOTS:
        raise HTTPException(400, f"Bots must be between 0 and {MAX_BOTS}.")
    if settings.build_id is not None and not BUILD_ID_RE.fullmatch(settings.build_id):
        raise HTTPException(400, "Invalid build id.")
    if not 1 <= settings.protocol <= 0xFFFF:
        raise HTTPException(400, "Invalid protocol version.")


class OpenbfRoomHub:
    game_id = GAME_ID
    label = "Battlefront"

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
        self.active_engine: str | None = None

    def validate(self, settings: Any) -> None:
        validate_settings(settings)

    def code_prefix(self, settings: Any) -> str:
        return settings.map_name.replace("_", "-")

    def describe(self, s: Any) -> dict[str, Any]:
        return {
            "map": s.map_name,
            "map_label": MAPS[s.map_name].label,
            "game": MAPS[s.map_name].game,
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
        }

    def compatible(self, room: OpenbfRoom) -> bool:
        return room.settings.protocol == PROTOCOL and room.engine in (None, self.active_engine)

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
        return member.relay_connected or member.loading_until > now or member.last_seen_at >= now - grace

    def _room(self, code: str) -> OpenbfRoom:
        self.sweep()
        room = self.rooms.get(code)
        if room is None:
            raise HTTPException(404, f"{self.label} room not found or closed.")
        return room

    def _hosted_room(self, code: str, user_id: str) -> OpenbfRoom:
        room = self._room(code)
        if room.host_user_id != user_id:
            raise HTTPException(403, "Only the room host can do that.")
        return room

    def serialize(self, room: OpenbfRoom, *, viewer_user_id: str | None = None) -> dict[str, Any]:
        members = sorted(room.members.values(), key=lambda m: m.peer_id)
        return {
            "code": room.code,
            "game": self.game_id,
            "host_user_id": room.host_user_id,
            "is_host": viewer_user_id == room.host_user_id,
            "status": room.status,
            "match_seq": room.match_seq,
            "max_players": self.max_players,
            "member_count": len(members),
            "settings": self.describe(room.settings),
            "compatible": self.compatible(room),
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

    def create(self, *, user_id: str, name: str, settings: Any) -> dict[str, Any]:
        self.validate(settings)
        self.sweep()
        if any(room.host_user_id == user_id for room in self.rooms.values()):
            raise HTTPException(409, f"You already host a {self.label} room. Close it first.")
        if len(self.rooms) >= self.max_rooms:
            raise HTTPException(429, f"All {self.label} rooms are busy right now. Try again soon.")
        now = self.clock()
        slug = self.code_prefix(settings)
        code = f"{slug}-{secrets.token_hex(3)}"
        while code in self.rooms:
            code = f"{slug}-{secrets.token_hex(3)}"
        room = OpenbfRoom(code=code, host_user_id=user_id, settings=settings, created_at=now)
        room.members[user_id] = OpenbfMember(
            user_id=user_id, name=name, peer_id=HOST_PEER_ID, ready=True, joined_at=now, last_seen_at=now,
        )
        self.rooms[code] = room
        return self.serialize(room, viewer_user_id=user_id)

    def join(self, code: str, *, user_id: str, name: str, rejoin: bool = False) -> dict[str, Any]:
        room = self._room(code)
        now = self.clock()
        if user_id in room.banned:
            raise HTTPException(403, "The host removed you from this room.")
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
            if len(room.members) >= self.max_players:
                raise HTTPException(409, f"This {self.label} room is full.")
            if room.next_peer_id > MAX_PEER_ID:
                raise HTTPException(409, f"This {self.label} room cannot take more players.")
            member = OpenbfMember(user_id=user_id, name=name, peer_id=room.next_peer_id, joined_at=now)
            room.next_peer_id += 1
            room.members[user_id] = member
            room.kicked.pop(user_id, None)
        member.name = name or member.name
        member.last_seen_at = now
        return self.serialize(room, viewer_user_id=user_id)

    def update_settings(self, code: str, *, user_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        merged = replace(room.settings, **changes)
        self.validate(merged)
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

    def launch(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._room(code)
        member = room.members.get(user_id)
        if member is None:
            raise HTTPException(403, "Join the room first.")
        member.loading_until = self.clock() + LOADING_GRACE_SECONDS
        if user_id == room.host_user_id:
            room.engine = self.active_engine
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
        else:
            room.kicked[target_user_id] = self.clock() + KICK_COOLDOWN_SECONDS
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
        member.loading_until = 0.0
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


def note_active_engine(conn: HTTPConnection, hub: OpenbfRoomHub = Depends(openbf_hub)) -> None:
    packages = getattr(conn.app.state, "arcade_packages", None)
    if packages is None or not hub.rooms:
        return
    try:
        bundle = packages.current()
    except Exception:  # Rooms live in memory and keep working while Storage is down.
        logger.warning("Could not read the active Battlefront engine", exc_info=True)
        return
    hub.active_engine = bundle.manifest["assets"].get(ENGINE_ASSET, {}).get("file") if bundle else None


def room_store(conn: HTTPConnection) -> Store:
    return Store(conn.app.state.mcp_supabase)


def relay_url(conn: HTTPConnection, code: str) -> str:
    return f"{public_websocket_origin(conn)}/arcade/relay/{code}"


async def display_name(state: Store, user_id: str, fallback: str = "Trooper") -> str:
    return (await run_in_threadpool(state.display_name, user_id)) or fallback


def checked_code(code: str, label: str = "Battlefront") -> str:
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, f"{label} room not found or closed.")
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


router = APIRouter(prefix="/openbf", tags=["arcade-openbf"], dependencies=[Depends(note_active_engine)])


@router.get("/meta")
async def openbf_meta(_user=Depends(current_user), hub: OpenbfRoomHub = Depends(openbf_hub)):
    return {
        "game": GAME_ID,
        "protocol": PROTOCOL,
        "games": [{"id": key, "label": label} for key, label in GAMES.items()],
        "maps": [
            {
                "id": key,
                "label": entry.label,
                "game": entry.game,
                "eras": sorted(entry.eras),
                "modes": list(entry.mode_eras),
                "mode_eras": {mode: list(eras) for mode, eras in entry.mode_eras.items()},
            }
            for key, entry in MAPS.items()
        ],
        "eras": [{"id": key, "label": label} for key, label in ERAS.items()],
        "modes": [{"id": key, "label": label} for key, label in MODES.items()],
        "difficulties": list(DIFFICULTIES),
        "max_bots": MAX_BOTS,
        "max_players": hub.max_players,
        "max_rooms": hub.max_rooms,
        "max_datagram_bytes": MAX_DATAGRAM_BYTES,
    }


@router.post("/rooms")
async def create_openbf_room(
    payload: CreateOpenbfRoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(room_store),
    hub: OpenbfRoomHub = Depends(openbf_hub),
):
    name = await display_name(state, str(user.id))
    return hub.create(user_id=str(user.id), name=name, settings=(payload or CreateOpenbfRoomRequest()).settings())


@router.patch("/rooms/{code}")
async def update_openbf_room(
    code: str,
    payload: UpdateOpenbfRoomRequest,
    user=Depends(current_user),
    hub: OpenbfRoomHub = Depends(openbf_hub),
):
    return hub.update_settings(checked_code(code), user_id=str(user.id), changes=payload.changes())


def add_member_routes(router: APIRouter, hub_of: Callable[..., OpenbfRoomHub], *, fallback_name: str) -> None:
    @router.get("/rooms")
    async def list_rooms(user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        return {"rooms": hub.list_rooms(viewer_user_id=str(user.id))}

    @router.get("/rooms/{code}")
    async def get_room(
        code: str,
        request: Request,
        user=Depends(current_user),
        state: Store = Depends(room_store),
        hub: OpenbfRoomHub = Depends(hub_of),
    ):
        checked_code(code, hub.label)
        name = await display_name(state, str(user.id), fallback_name)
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

    @router.post("/rooms/{code}/join")
    async def rejoin_room(
        code: str,
        user=Depends(current_user),
        state: Store = Depends(room_store),
        hub: OpenbfRoomHub = Depends(hub_of),
    ):
        checked_code(code, hub.label)
        name = await display_name(state, str(user.id), fallback_name)
        return hub.join(code, user_id=str(user.id), name=name, rejoin=True)

    @router.post("/rooms/{code}/ready")
    async def ready_room(
        code: str,
        payload: ReadyRequest,
        user=Depends(current_user),
        hub: OpenbfRoomHub = Depends(hub_of),
    ):
        return hub.set_ready(checked_code(code, hub.label), user_id=str(user.id), ready=payload.ready)

    @router.post("/rooms/{code}/launch")
    async def launch_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        return hub.launch(checked_code(code, hub.label), user_id=str(user.id))

    @router.post("/rooms/{code}/kick")
    async def kick_member(
        code: str,
        payload: KickRequest,
        user=Depends(current_user),
        hub: OpenbfRoomHub = Depends(hub_of),
    ):
        return hub.kick(
            checked_code(code, hub.label), user_id=str(user.id), target_user_id=payload.user_id, ban=payload.ban,
        )

    @router.post("/rooms/{code}/start")
    async def start_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        return hub.start(checked_code(code, hub.label), user_id=str(user.id))

    @router.post("/rooms/{code}/leave")
    async def leave_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        return hub.leave(checked_code(code, hub.label), user_id=str(user.id))

    @router.post("/rooms/{code}/close")
    async def close_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        return hub.close(checked_code(code, hub.label), user_id=str(user.id))


add_member_routes(router, openbf_hub, fallback_name="Trooper")
