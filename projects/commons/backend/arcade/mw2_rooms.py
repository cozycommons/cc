"""Modern Warfare 2 (Xbox 360 TU6 `mw2mp`) rooms and System Link WebSocket relay."""
from __future__ import annotations

from dataclasses import dataclass, field
import math
import os
import re
import time
from typing import Any, Callable
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket
from fastapi.requests import HTTPConnection
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from commons_account.routes import current_user
from .bo1_relay import Bo1Peer, Bo1Relay, Bo1RelayLimits
from .bo1_rooms import (
    FRAME_HEADER_BYTES,
    MAX_DATAGRAM_BYTES,
    MAX_SUBNET_OCTET,
    SUBNET_CIDR,
    Bo1RelayListener,
    Bo1RelaySeat,
    ip_from_octet,
    ip_text,
)
from .mw2_fridge import issue_mw2_fridge_token
from .origin import public_websocket_origin, request_origin
from .room_base import (
    HOST_GRACE_SECONDS,
    MEMBER_STALE_SECONDS,
    RELAY_TICKET_TTL_SECONDS,
    ROOM_CODE_RE,
    BaseRoomHub,
    KickRequest,
    RelayTicketSigner,
    checked_code,
    display_name,
    env_int,
    room_store,
)
from .store import Store

GAME_ID = "mw2"
CODE_PREFIX = "mw2"
ROOM_IDLE_TTL_SECONDS = 30 * 60.0
KICK_COOLDOWN_SECONDS = 60.0
DEFAULT_MAX_PLAYERS = 18
# TU6 has 18 slots and the host always uses one.
MAX_BOTS = DEFAULT_MAX_PLAYERS - 1
DEFAULT_BOTS = 11
DEFAULT_MAP = "mp_rust"
DEFAULT_GAMETYPE = "war"
DEFAULT_BOT_DIFFICULTY = "mixed"
DEFAULT_HOSTED_CLIENT_URL = "/arcade/mw2/web/"

RELAY_TICKET_PREFIX = "mw2t."
_TICKET_SIGNER = RelayTicketSigner(
    prefix=RELAY_TICKET_PREFIX,
    key_domain="cozy-arcade-mw2-relay-v1",
    ttl_seconds=RELAY_TICKET_TTL_SECONDS,
)
RELAY_TICKET_RE = _TICKET_SIGNER.pattern

MAPS: dict[str, str] = {
    "mp_rust": "Rust",
    "mp_terminal": "Terminal",
    "mp_highrise": "Highrise",
    "mp_boneyard": "Scrapyard",
    "mp_favela": "Favela",
    "mp_afghan": "Afghan",
    "mp_estate": "Estate",
    "mp_nightshift": "Skidrow",
    "mp_quarry": "Quarry",
    "mp_checkpoint": "Karachi",
    "mp_rundown": "Rundown",
    "mp_derail": "Derail",
    "mp_subbase": "Sub Base",
    "mp_underpass": "Underpass",
    "mp_brecourt": "Wasteland",
    "mp_invasion": "Invasion",
}

GAMETYPES: dict[str, str] = {
    "war": "Team Deathmatch",
    "dm": "Free-for-All",
    "dom": "Domination",
    "sd": "Search & Destroy",
}

BOT_DIFFICULTIES: dict[str, str] = {
    "mixed": "Mixed",
    "recruit": "Recruit",
    "regular": "Regular",
    "hardened": "Hardened",
    "veteran": "Veteran",
}


def max_active_rooms() -> int:
    return env_int("MW2_MAX_ROOMS", 16, 1, 128)


def _clean_client_url(value: str | None) -> str:
    raw = (value or "").strip()
    if not raw:
        return ""
    parts = urlsplit(raw)
    if parts.scheme not in {"https", "http"} or not parts.hostname:
        return ""
    if parts.scheme == "http" and parts.hostname not in {"localhost", "127.0.0.1", "::1"}:
        return ""
    return raw


def configured_client_url() -> str:
    return _clean_client_url(os.environ.get("MW2_CLIENT_URL")) or DEFAULT_HOSTED_CLIENT_URL


def issue_mw2_relay_ticket(code: str, user_id: str, *, ttl_seconds: int = RELAY_TICKET_TTL_SECONDS) -> dict[str, Any]:
    return _TICKET_SIGNER.issue(code, user_id, ttl_seconds=ttl_seconds)


def verify_mw2_relay_ticket(ticket: Any) -> dict[str, Any] | None:
    return _TICKET_SIGNER.verify(ticket)


@dataclass
class Mw2Settings:
    map_name: str = DEFAULT_MAP
    gametype: str = DEFAULT_GAMETYPE
    max_players: int = DEFAULT_MAX_PLAYERS
    bots: int = DEFAULT_BOTS
    bot_difficulty: str = DEFAULT_BOT_DIFFICULTY


@dataclass
class Mw2Member:
    user_id: str
    name: str
    seat_octet: int = 1
    membership_seq: int = 1
    ready: bool = False
    local_players: int = 1
    relay_connected: bool = False
    peer_ip: int | None = None
    callsign: dict[str, Any] | None = None
    joined_at: float = field(default_factory=time.time)
    last_seen_at: float = field(default_factory=time.time)
    loading_until: float = 0.0


@dataclass
class Mw2Room:
    code: str
    host_user_id: str
    settings: Mw2Settings
    status: str = "waiting"
    match_seq: int = 0
    settings_seq: int = 0
    next_membership_seq: int = 2
    banned: set[str] = field(default_factory=set)
    kicked: dict[str, float] = field(default_factory=dict)
    members: dict[str, Mw2Member] = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)
    touched_at: float = field(default_factory=time.time)


def validate_settings(settings: Mw2Settings) -> None:
    if settings.map_name not in MAPS:
        raise HTTPException(400, "Unknown Modern Warfare 2 map.")
    if settings.gametype not in GAMETYPES:
        raise HTTPException(400, "Unknown Modern Warfare 2 gametype.")
    if not 2 <= settings.max_players <= DEFAULT_MAX_PLAYERS:
        raise HTTPException(400, f"Modern Warfare 2 rooms support between 2 and {DEFAULT_MAX_PLAYERS} players.")
    if not 0 <= settings.bots <= MAX_BOTS:
        raise HTTPException(400, f"Choose between 0 and {MAX_BOTS} bots.")
    if settings.bot_difficulty not in BOT_DIFFICULTIES:
        raise HTTPException(400, "Unknown Modern Warfare 2 bot difficulty.")


class Mw2RoomHub(BaseRoomHub):
    label = "Modern Warfare 2"

    def __init__(
        self,
        *,
        max_rooms: int | None = None,
        host_grace_s: float = HOST_GRACE_SECONDS,
        member_stale_s: float = MEMBER_STALE_SECONDS,
        room_idle_ttl_s: float = ROOM_IDLE_TTL_SECONDS,
        clock: Callable[[], float] = time.time,
    ):
        super().__init__(
            max_rooms=max_rooms if max_rooms is not None else max_active_rooms(),
            host_grace_s=host_grace_s,
            member_stale_s=member_stale_s,
            room_idle_ttl_s=room_idle_ttl_s,
            clock=clock,
        )
        self.rooms: dict[str, Mw2Room] = {}
        self.relay: Bo1RelayListener | None = None

    def on_wt_relay(self, room: Mw2Room) -> bool:
        return False

    @staticmethod
    def _total_players(room: Mw2Room) -> int:
        return sum(max(1, min(4, m.local_players)) for m in room.members.values())

    def serialize(self, room: Mw2Room, *, viewer_user_id: str | None = None) -> dict[str, Any]:
        s = room.settings
        members = sorted(
            room.members.values(),
            key=lambda m: (0 if m.user_id == room.host_user_id else 1, m.peer_ip or 0xFFFFFFFF, m.joined_at),
        )
        connected_count = sum(1 for m in members if m.relay_connected)
        total_human_players = sum(max(1, min(4, m.local_players)) for m in members)
        return {
            "code": room.code,
            "game": GAME_ID,
            "host_user_id": room.host_user_id,
            "is_host": viewer_user_id == room.host_user_id,
            "status": room.status,
            "match_seq": room.match_seq,
            "settings_seq": room.settings_seq,
            "max_players": s.max_players,
            "member_count": len(members),
            "total_human_players": total_human_players,
            "peer_count": connected_count,
            "subnet": SUBNET_CIDR,
            "settings": {
                "map": s.map_name,
                "map_label": MAPS[s.map_name],
                "gametype": s.gametype,
                "gametype_label": GAMETYPES[s.gametype],
                "max_players": s.max_players,
                "bots": s.bots,
                "bot_difficulty": s.bot_difficulty,
                "bot_difficulty_label": BOT_DIFFICULTIES[s.bot_difficulty],
            },
            "members": [
                {
                    "user_id": m.user_id,
                    "name": m.name,
                    "ready": m.ready,
                    "local_players": max(1, min(4, m.local_players)),
                    "is_host": m.user_id == room.host_user_id,
                    "connected": m.relay_connected,
                    "ip": ip_text(m.peer_ip) if m.peer_ip is not None else None,
                    "callsign": m.callsign,
                }
                for m in members
            ],
        }

    def list_rooms(self, *, viewer_user_id: str) -> list[dict[str, Any]]:
        self.sweep()
        rooms = sorted(self.rooms.values(), key=lambda r: r.created_at, reverse=True)
        return [self.serialize(room, viewer_user_id=viewer_user_id) for room in rooms]

    def create(
        self,
        *,
        user_id: str,
        name: str,
        settings: Mw2Settings,
        local_players: int = 1,
        callsign: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        validate_settings(settings)
        if not 1 <= local_players <= 4:
            raise HTTPException(400, "Local players must be between 1 and 4.")
        if local_players > settings.max_players:
            raise HTTPException(400, f"Local players ({local_players}) cannot exceed room limit ({settings.max_players}).")
        self._check_create_capacity(user_id)
        now = self.clock()
        code = self._allocate_code(CODE_PREFIX)
        room = Mw2Room(code=code, host_user_id=user_id, settings=settings, created_at=now, touched_at=now)
        room.members[user_id] = Mw2Member(
            user_id=user_id,
            name=name,
            seat_octet=1,
            ready=True,
            local_players=local_players,
            callsign=dict(callsign) if callsign is not None else None,
            joined_at=now,
            last_seen_at=now,
        )
        self.rooms[code] = room
        return self.serialize(room, viewer_user_id=user_id)

    @staticmethod
    def _allocate_seat_octet(room: Mw2Room) -> int:
        used = {m.seat_octet for m in room.members.values()}
        cap = min(max(room.settings.max_players, len(room.members) + 1), MAX_SUBNET_OCTET)
        for candidate in range(1, cap + 1):
            if candidate not in used:
                return candidate
        for candidate in range(1, MAX_SUBNET_OCTET + 1):
            if candidate not in used:
                return candidate
        raise HTTPException(409, "This Modern Warfare 2 room is full.")

    def join(
        self,
        code: str,
        *,
        user_id: str,
        name: str,
        rejoin: bool = False,
        callsign: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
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
            if self._total_players(room) >= room.settings.max_players:
                raise HTTPException(409, "This Modern Warfare 2 room is full.")
            seat_octet = self._allocate_seat_octet(room)
            seq = room.next_membership_seq
            room.next_membership_seq += 1
            member = Mw2Member(
                user_id=user_id,
                name=name,
                seat_octet=seat_octet,
                membership_seq=seq,
                callsign=dict(callsign) if callsign is not None else None,
                joined_at=now,
                last_seen_at=now,
            )
            room.members[user_id] = member
            room.kicked.pop(user_id, None)
        elif callsign is not None:
            member.callsign = dict(callsign)
        member.name = name or member.name
        member.last_seen_at = now
        room.touched_at = now
        return self.serialize(room, viewer_user_id=user_id)

    def update_settings(self, code: str, *, user_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        merged = Mw2Settings(
            map_name=changes.get("map_name", room.settings.map_name),
            gametype=changes.get("gametype", room.settings.gametype),
            max_players=changes.get("max_players", room.settings.max_players),
            bots=changes.get("bots", room.settings.bots),
            bot_difficulty=changes.get("bot_difficulty", room.settings.bot_difficulty),
        )
        validate_settings(merged)
        total = self._total_players(room)
        if total > merged.max_players:
            raise HTTPException(409, f"Cannot reduce room limit to {merged.max_players} with {total} players present.")
        if merged != room.settings:
            room.settings_seq += 1
        room.settings = merged
        room.touched_at = self.clock()
        return self.serialize(room, viewer_user_id=user_id)

    def room_state_for_member(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._room(code)
        if user_id in room.banned or user_id not in room.members:
            raise self._room_not_found()
        s = room.settings
        return {
            "code": room.code,
            "status": room.status,
            "match_seq": room.match_seq,
            "settings_seq": room.settings_seq,
            "is_host": user_id == room.host_user_id,
            "total_human_players": self._total_players(room),
            "settings": {
                "map": s.map_name,
                "map_label": MAPS[s.map_name],
                "gametype": s.gametype,
                "gametype_label": GAMETYPES[s.gametype],
                "max_players": s.max_players,
                "bots": s.bots,
                "bot_difficulty": s.bot_difficulty,
                "bot_difficulty_label": BOT_DIFFICULTIES[s.bot_difficulty],
            },
        }

    def kick(self, code: str, *, user_id: str, target_user_id: str, ban: bool) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        payload = super().kick(code, user_id=user_id, target_user_id=target_user_id, ban=ban)
        if not ban:
            room.kicked[target_user_id] = self.clock() + KICK_COOLDOWN_SECONDS
        return payload

    def set_ready(self, code: str, *, user_id: str, ready: bool | None = None, local_players: int | None = None) -> dict[str, Any]:
        room = self._room(code)
        member = self._require_member(room, user_id)
        if local_players is not None:
            if not 1 <= local_players <= 4:
                raise HTTPException(400, "Local players must be between 1 and 4.")
            other_players = sum(
                max(1, min(4, m.local_players))
                for uid, m in room.members.items()
                if uid != user_id
            )
            if other_players + local_players > room.settings.max_players:
                raise HTTPException(409, f"Not enough seats in this room ({room.settings.max_players} max).")
            member.local_players = local_players
        if ready is not None:
            member.ready = ready
        now = self.clock()
        member.last_seen_at = now
        self._touch(room, now)
        return self.serialize(room, viewer_user_id=user_id)

    def set_callsign(self, code: str, *, user_id: str, callsign: dict[str, Any]) -> dict[str, Any]:
        room = self._room(code)
        member = self._require_member(room, user_id)
        member.callsign = dict(callsign)
        now = self.clock()
        member.last_seen_at = now
        self._touch(room, now)
        return self.serialize(room, viewer_user_id=user_id)

    def start(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        room.status = "in_progress"
        room.match_seq += 1
        room.touched_at = self.clock()
        return self.serialize(room, viewer_user_id=user_id)

    def peer_summary(self, code: str, *, viewer_user_id: str) -> dict[str, Any]:
        room = self._room(code)
        if viewer_user_id not in room.members:
            raise self._room_not_found()
        connected = sorted(
            (m for m in room.members.values() if m.relay_connected and m.peer_ip is not None),
            key=lambda m: m.peer_ip or 0,
        )
        return {
            "code": room.code,
            "max_players": room.settings.max_players,
            "member_count": len(room.members),
            "peer_count": len(connected),
            "subnet": SUBNET_CIDR,
            "peers": [
                {
                    "user_id": m.user_id,
                    "name": m.name,
                    "ip": ip_text(m.peer_ip),
                    "is_host": m.user_id == room.host_user_id,
                }
                for m in connected
                if m.peer_ip is not None
            ],
        }

    def relay_attach(self, code: str, user_id: str) -> Bo1RelaySeat | None:
        self.sweep()
        room = self.rooms.get(code)
        member = room.members.get(user_id) if room is not None else None
        if room is None or member is None or user_id in room.banned:
            return None
        used_octets = {
            m.peer_ip & 0xFF
            for uid, m in room.members.items()
            if uid != user_id and m.relay_connected and m.peer_ip is not None
        }
        if member.relay_connected and member.peer_ip is not None and (member.peer_ip & 0xFF) not in used_octets:
            assigned_ip = member.peer_ip
        elif 1 <= member.seat_octet <= MAX_SUBNET_OCTET and member.seat_octet not in used_octets:
            assigned_ip = ip_from_octet(member.seat_octet)
        else:
            cap = min(room.settings.max_players, MAX_SUBNET_OCTET)
            octet = next((candidate for candidate in range(1, cap + 1) if candidate not in used_octets), None)
            if octet is None:
                return None
            member.seat_octet = octet
            assigned_ip = ip_from_octet(octet)
        now = self.clock()
        member.relay_connected = True
        member.loading_until = 0.0
        member.peer_ip = assigned_ip
        member.last_seen_at = now
        room.touched_at = now
        return Bo1RelaySeat(
            user_id=user_id,
            ip=assigned_ip,
            ip_text=ip_text(assigned_ip),
            is_host=user_id == room.host_user_id,
            name=member.name,
            max_players=room.settings.max_players,
        )

    def relay_detach(self, code: str, user_id: str) -> None:
        room = self.rooms.get(code)
        member = room.members.get(user_id) if room is not None else None
        if member is not None:
            now = self.clock()
            member.relay_connected = False
            member.peer_ip = None
            member.last_seen_at = now
            if room is not None:
                room.touched_at = now


class Mw2Relay(Bo1Relay):
    """12-byte Cozy System Link WebSocket star relay for MW2 TU6 rooms (10.36.0.0/24)."""

    def __init__(self, hub: Mw2RoomHub, limits: Bo1RelayLimits | None = None):
        super().__init__(hub, limits=limits)  # type: ignore[arg-type]

    async def _authenticate(self, websocket: WebSocket, code: str) -> Bo1Peer | None:
        ticket = websocket.query_params.get("ticket")
        claims = verify_mw2_relay_ticket(ticket)
        if claims is None or claims["room"] != code:
            await websocket.close(4401, "relay ticket required")
            return None
        user_id = claims["user_id"]
        seat = self.hub.relay_attach(code, user_id)
        if seat is None:
            room = self.hub.rooms.get(code)
            if room is not None and user_id in room.banned:
                await websocket.close(4403, "removed from room")
            elif room is not None and user_id in room.members:
                await websocket.close(4409, "room is full")
            else:
                await websocket.close(4404, "not a member of this room")
            return None
        return Bo1Peer(websocket, code, seat, self.limits)


_SHARED_HUB = Mw2RoomHub()


def mw2_hub(conn: HTTPConnection) -> Mw2RoomHub:
    existing = getattr(conn.app.state, "arcade_mw2_rooms", None)
    return existing if existing is not None else _SHARED_HUB


def mw2_relay(hub: Mw2RoomHub = Depends(mw2_hub)) -> Mw2Relay:
    return hub.relay if isinstance(hub.relay, Mw2Relay) else Mw2Relay(hub)


_store = room_store


def relay_base_url(conn: HTTPConnection, code: str) -> str:
    return f"{public_websocket_origin(conn)}/arcade/mw2/relay/{code}"


def relay_url(conn: HTTPConnection, code: str, ticket: str) -> str:
    return f"{relay_base_url(conn, code)}?ticket={ticket}"


def _checked_code(code: str) -> str:
    return checked_code(code, Mw2RoomHub.label)


class Mw2CallsignRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title_id: str = Field(default="task-force", pattern=r"^[a-z0-9-]{1,32}$")
    emblem_id: str = Field(default="skull", pattern=r"^([a-z0-9-]{1,32}|tf:[1-9][0-9]{0,2}\.gif)$")
    clan_tag: str = Field(default="", max_length=4)
    prestige: int = Field(default=0, ge=0, le=10)
    rank: int = Field(default=70, ge=1, le=70)

    @field_validator("clan_tag")
    @classmethod
    def _normalize_clan_tag(cls, value: str) -> str:
        return re.sub(r"[^A-Z0-9]", "", value.upper())[:4]

    def normalized(self) -> dict[str, Any]:
        return {
            "title_id": self.title_id,
            "emblem_id": self.emblem_id,
            "clan_tag": self.clan_tag,
            "prestige": self.prestige,
            "rank": self.rank,
        }


class CreateMw2RoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str = DEFAULT_MAP
    gametype: str = DEFAULT_GAMETYPE
    max_players: int = Field(default=DEFAULT_MAX_PLAYERS, ge=2, le=DEFAULT_MAX_PLAYERS)
    bots: int = Field(default=DEFAULT_BOTS, ge=0, le=MAX_BOTS)
    bot_difficulty: str = DEFAULT_BOT_DIFFICULTY
    local_players: int = Field(default=1, ge=1, le=4)
    callsign: Mw2CallsignRequest | None = None

    def settings(self) -> Mw2Settings:
        settings = Mw2Settings(
            map_name=self.map,
            gametype=self.gametype,
            max_players=self.max_players,
            bots=self.bots,
            bot_difficulty=self.bot_difficulty,
        )
        validate_settings(settings)
        return settings


class JoinMw2RoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    callsign: Mw2CallsignRequest | None = None


class UpdateMw2RoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str | None = None
    gametype: str | None = None
    max_players: int | None = Field(default=None, ge=2, le=DEFAULT_MAX_PLAYERS)
    bots: int | None = Field(default=None, ge=0, le=MAX_BOTS)
    bot_difficulty: str | None = None

    def changes(self) -> dict[str, Any]:
        raw = self.model_dump(exclude_none=True)
        if "map" in raw:
            raw["map_name"] = raw.pop("map")
        return raw


class Mw2ReadyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ready: bool | None = None
    local_players: int | None = Field(default=None, ge=1, le=4)


router = APIRouter(prefix="/mw2", tags=["arcade-mw2"])
relay_router = APIRouter()


@router.get("/meta")
async def mw2_meta(_user=Depends(current_user), hub: Mw2RoomHub = Depends(mw2_hub)):
    return {
        "game": GAME_ID,
        "subnet": SUBNET_CIDR,
        "frame_header_bytes": FRAME_HEADER_BYTES,
        "max_datagram_bytes": MAX_DATAGRAM_BYTES,
        "max_rooms": hub.max_rooms,
        "max_players": DEFAULT_MAX_PLAYERS,
        "default_map": DEFAULT_MAP,
        "maps": [{"id": key, "label": label} for key, label in MAPS.items()],
        "gametypes": [{"id": key, "label": label} for key, label in GAMETYPES.items()],
        "max_bots": MAX_BOTS,
        "bot_difficulties": [{"id": key, "label": label} for key, label in BOT_DIFFICULTIES.items()],
        "client_url": configured_client_url(),
    }


@router.get("/rooms")
async def list_mw2_rooms(
    user=Depends(current_user),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    return {"rooms": hub.list_rooms(viewer_user_id=str(user.id))}


@router.post("/rooms")
async def create_mw2_room(
    payload: CreateMw2RoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(room_store),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    req = payload or CreateMw2RoomRequest()
    name = await display_name(state, str(user.id), "Soldier")
    return hub.create(
        user_id=str(user.id),
        name=name,
        settings=req.settings(),
        local_players=req.local_players,
        callsign=req.callsign.normalized() if req.callsign is not None else None,
    )


@router.get("/rooms/{code}")
async def get_mw2_room(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(room_store),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    _checked_code(code)
    uid = str(user.id)
    name = await display_name(state, uid, "Soldier")
    room = hub.join(code, user_id=uid, name=name)
    ticket = issue_mw2_relay_ticket(code, uid)
    fridge_tok = issue_mw2_fridge_token(uid)
    fridge_base = f"{request_origin(request)}/arcade/mw2/fridge"
    return {
        **room,
        "relay": {
            "url": relay_url(request, code, ticket["ticket"]),
            "base_url": relay_base_url(request, code),
            "ticket": ticket["ticket"],
            "expires_at": ticket["expires_at"],
            "subnet": SUBNET_CIDR,
            "max_players": room["max_players"],
        },
        "fridge": {
            "token": fridge_tok["token"],
            "expires_at": fridge_tok["expires_at"],
            "game_url": f"{fridge_base}/game/",
            "update_url": f"{fridge_base}/update/",
        },
    }


@router.post("/rooms/{code}/join")
async def rejoin_mw2_room(
    code: str,
    payload: JoinMw2RoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(room_store),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    _checked_code(code)
    name = await display_name(state, str(user.id), "Soldier")
    callsign = payload.callsign.normalized() if payload is not None and payload.callsign is not None else None
    return hub.join(code, user_id=str(user.id), name=name, rejoin=True, callsign=callsign)


def _relay_ticket_user(code: str, request: Request) -> str:
    ticket = (request.headers.get("x-mw2-relay-ticket") or "").strip()
    claims = verify_mw2_relay_ticket(ticket)
    if claims is None or claims["room"] != code:
        raise HTTPException(401, "Valid MW2 relay ticket required.")
    return str(claims["user_id"])


@router.get("/rooms/{code}/state")
async def get_mw2_room_state(
    code: str,
    request: Request,
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    checked = _checked_code(code)
    uid = _relay_ticket_user(checked, request)
    return JSONResponse(
        hub.room_state_for_member(checked, user_id=uid),
        headers={"Cache-Control": "private, no-store"},
    )


@router.patch("/rooms/{code}/state")
async def patch_mw2_room_state(
    code: str,
    payload: UpdateMw2RoomRequest,
    request: Request,
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    checked = _checked_code(code)
    uid = _relay_ticket_user(checked, request)
    hub.update_settings(checked, user_id=uid, changes=payload.changes())
    return JSONResponse(
        hub.room_state_for_member(checked, user_id=uid),
        headers={"Cache-Control": "private, no-store"},
    )


@router.get("/rooms/{code}/peers")
async def get_mw2_room_peers(
    code: str,
    user=Depends(current_user),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    return hub.peer_summary(_checked_code(code), viewer_user_id=str(user.id))


@router.patch("/rooms/{code}")
async def update_mw2_room(
    code: str,
    payload: UpdateMw2RoomRequest,
    user=Depends(current_user),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    return hub.update_settings(_checked_code(code), user_id=str(user.id), changes=payload.changes())


@router.post("/rooms/{code}/ready")
async def ready_mw2_room(
    code: str,
    payload: Mw2ReadyRequest,
    user=Depends(current_user),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    return hub.set_ready(
        _checked_code(code),
        user_id=str(user.id),
        ready=payload.ready,
        local_players=payload.local_players,
    )


@router.put("/rooms/{code}/callsign")
async def update_mw2_callsign(
    code: str,
    payload: Mw2CallsignRequest,
    user=Depends(current_user),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    return hub.set_callsign(
        _checked_code(code),
        user_id=str(user.id),
        callsign=payload.normalized(),
    )


@router.post("/rooms/{code}/launch")
async def launch_mw2_room(code: str, user=Depends(current_user), hub: Mw2RoomHub = Depends(mw2_hub)):
    return hub.launch(_checked_code(code), user_id=str(user.id))


@router.post("/rooms/{code}/kick")
async def kick_mw2_member(
    code: str,
    payload: KickRequest,
    user=Depends(current_user),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    return hub.kick(_checked_code(code), user_id=str(user.id), target_user_id=payload.user_id, ban=payload.ban)


@router.post("/rooms/{code}/start")
async def start_mw2_room(
    code: str,
    user=Depends(current_user),
    hub: Mw2RoomHub = Depends(mw2_hub),
):
    return hub.start(_checked_code(code), user_id=str(user.id))


@router.post("/rooms/{code}/leave")
async def leave_mw2_room(code: str, user=Depends(current_user), hub: Mw2RoomHub = Depends(mw2_hub)):
    return hub.leave(_checked_code(code), user_id=str(user.id))


@router.post("/rooms/{code}/close")
async def close_mw2_room(code: str, user=Depends(current_user), hub: Mw2RoomHub = Depends(mw2_hub)):
    return hub.close(_checked_code(code), user_id=str(user.id))


@relay_router.websocket("/mw2/relay/{code}")
async def mw2_relay_socket(websocket: WebSocket, code: str, relay: Mw2Relay = Depends(mw2_relay)):
    if not ROOM_CODE_RE.fullmatch(code):
        await websocket.close(4404)
        return
    await websocket.accept()
    await relay.serve(websocket, code)
