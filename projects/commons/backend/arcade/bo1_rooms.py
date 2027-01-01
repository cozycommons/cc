from __future__ import annotations

import math
import os
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.requests import HTTPConnection
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from commons_account.routes import current_user
from .bo1_fridge import issue_bo1_fridge_token
from .origin import public_websocket_origin, request_origin
from .room_base import (
    HOST_GRACE_SECONDS,
    LOADING_GRACE_SECONDS,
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

GAME_ID = "bo1"
FRAME_HEADER_BYTES = 12
MAX_DATAGRAM_BYTES = 4096
SUBNET = 0x0A240000  # 10.36.0.0
SUBNET_MASK = 0xFFFFFF00  # 255.255.255.0
SUBNET_CIDR = "10.36.0.0/24"
BROADCAST_IP = 0xFFFFFFFF  # 255.255.255.255
SUBNET_BROADCAST_IP = SUBNET | (~SUBNET_MASK & 0xFFFFFFFF)  # 10.36.0.255
MAX_SUBNET_OCTET = 254

ROOM_IDLE_TTL_SECONDS = 30 * 60.0
KICK_COOLDOWN_SECONDS = 60.0
RELAY_TICKET_PREFIX = "br."
_TICKET_SIGNER = RelayTicketSigner(
    prefix=RELAY_TICKET_PREFIX,
    key_domain="cozy-arcade-bo1-relay-v1",
    ttl_seconds=RELAY_TICKET_TTL_SECONDS,
)
RELAY_TICKET_RE = _TICKET_SIGNER.pattern

MODES: dict[str, str] = {
    "zm": "Zombies",
    "mp": "Multiplayer",
}
MODE_MAX_PLAYERS: dict[str, int] = {
    "zm": 4,
    "mp": 18,
}
DEFAULT_MAP_BY_MODE: dict[str, str] = {
    "zm": "zombie_theater",
    "mp": "mp_nuked",
}

MP_GAMETYPES = (
    "tdm",
    "dm",
    "dom",
    "sd",
    "ctf",
    "koth",
    "sab",
    "dem",
    "gun",
    "oic",
    "shrp",
    "hlnd",
)
MAX_BOTS = 17
BOT_DIFFICULTIES: dict[str, str] = {
    "easy": "Recruit",
    "normal": "Regular",
    "hard": "Hardened",
    "fu": "Veteran",
}
GAMETYPES: dict[str, str] = {
    "zclassic": "Classic Zombies",
    "zdoa": "Dead Ops Arcade",
    "tdm": "Team Deathmatch",
    "dm": "Free-for-All",
    "dom": "Domination",
    "sd": "Search & Destroy",
    "ctf": "Capture the Flag",
    "koth": "Headquarters",
    "sab": "Sabotage",
    "dem": "Demolition",
    "gun": "Gun Game",
    "oic": "One in the Chamber",
    "shrp": "Sharpshooter",
    "hlnd": "Sticks and Stones",
}


@dataclass(frozen=True)
class Bo1Map:
    label: str
    mode: str
    gametypes: tuple[str, ...]


# Only maps the game library has: the map packs are not in it.
MAPS: dict[str, Bo1Map] = {
    "zombie_theater": Bo1Map("Kino der Toten", "zm", ("zclassic",)),
    "zombie_pentagon": Bo1Map("Five", "zm", ("zclassic",)),
    "zombietron": Bo1Map("Dead Ops Arcade", "zm", ("zdoa",)),
    "mp_nuked": Bo1Map("Nuketown", "mp", MP_GAMETYPES),
    "mp_firingrange": Bo1Map("Firing Range", "mp", MP_GAMETYPES),
    "mp_mountain": Bo1Map("Summit", "mp", MP_GAMETYPES),
    "mp_cosmodrome": Bo1Map("Launch", "mp", MP_GAMETYPES),
    "mp_array": Bo1Map("Array", "mp", MP_GAMETYPES),
    "mp_cracked": Bo1Map("Cracked", "mp", MP_GAMETYPES),
    "mp_crisis": Bo1Map("Crisis", "mp", MP_GAMETYPES),
    "mp_duga": Bo1Map("Grid", "mp", MP_GAMETYPES),
    "mp_hanoi": Bo1Map("Hanoi", "mp", MP_GAMETYPES),
    "mp_havoc": Bo1Map("Jungle", "mp", MP_GAMETYPES),
    "mp_radiation": Bo1Map("Radiation", "mp", MP_GAMETYPES),
    "mp_russianbase": Bo1Map("WMD", "mp", MP_GAMETYPES),
    "mp_villa": Bo1Map("Villa", "mp", MP_GAMETYPES),
    "mp_cairo": Bo1Map("Havana", "mp", MP_GAMETYPES),
}


def ip_from_octet(octet: int) -> int:
    if not 1 <= octet <= MAX_SUBNET_OCTET:
        raise ValueError("Subnet octet must be between 1 and 254")
    return SUBNET | octet


def ip_text(ip: int) -> str:
    return f"{(ip >> 24) & 0xFF}.{(ip >> 16) & 0xFF}.{(ip >> 8) & 0xFF}.{ip & 0xFF}"


def is_broadcast_ip(ip: int) -> bool:
    return ip == BROADCAST_IP or ip == SUBNET_BROADCAST_IP


def max_active_rooms() -> int:
    return env_int("BO1_MAX_ROOMS", 16, 1, 128)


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


DEFAULT_HOSTED_CLIENT_URL = "/arcade/bo1/web/"


def configured_client_urls() -> dict[str, str]:
    base = _clean_client_url(os.environ.get("BO1_CLIENT_URL"))
    zm = _clean_client_url(os.environ.get("BO1_ZM_CLIENT_URL")) or base
    mp = _clean_client_url(os.environ.get("BO1_MP_CLIENT_URL")) or base
    return {
        "default": base or zm or mp or DEFAULT_HOSTED_CLIENT_URL,
        "zm": zm or DEFAULT_HOSTED_CLIENT_URL,
        "mp": mp or DEFAULT_HOSTED_CLIENT_URL,
    }


def issue_bo1_relay_ticket(code: str, user_id: str, *, ttl_seconds: int = RELAY_TICKET_TTL_SECONDS) -> dict[str, Any]:
    return _TICKET_SIGNER.issue(code, user_id, ttl_seconds=ttl_seconds)


def verify_bo1_relay_ticket(ticket: Any) -> dict[str, Any] | None:
    return _TICKET_SIGNER.verify(ticket)


class Bo1RelayListener(Protocol):
    def room_closed(self, code: str, reason: str) -> None: ...

    def member_removed(self, code: str, user_id: str, reason: str) -> None: ...


@dataclass
class Bo1Settings:
    mode: str = "zm"
    map_name: str = "zombie_theater"
    gametype: str = "zclassic"
    max_players: int = 4
    bots: int = 0
    bot_difficulty: str = "normal"


@dataclass
class Bo1Member:
    user_id: str
    name: str
    seat_octet: int = 1
    membership_seq: int = 1
    ready: bool = False
    local_players: int = 1
    relay_connected: bool = False
    peer_ip: int | None = None
    joined_at: float = field(default_factory=time.time)
    last_seen_at: float = field(default_factory=time.time)
    loading_until: float = 0.0
    files_map: str = ""
    files_percent: int | None = None


@dataclass
class Bo1Room:
    code: str
    host_user_id: str
    settings: Bo1Settings
    status: str = "waiting"
    alone: bool = False
    match_seq: int = 0
    settings_seq: int = 0
    next_membership_seq: int = 2
    banned: set[str] = field(default_factory=set)
    kicked: dict[str, float] = field(default_factory=dict)
    members: dict[str, Bo1Member] = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)
    touched_at: float = field(default_factory=time.time)

    def closed_to_friends(self, now: float) -> bool:
        host = self.members.get(self.host_user_id)
        return self.alone and host is not None and (host.relay_connected or host.loading_until > now)


@dataclass(frozen=True)
class Bo1RelaySeat:
    user_id: str
    ip: int
    ip_text: str
    is_host: bool
    name: str
    max_players: int


def default_settings_for_mode(mode: str, *, map_name: str | None = None, gametype: str | None = None, max_players: int | None = None, bots: int | None = None, bot_difficulty: str | None = None) -> Bo1Settings:
    if mode not in MODES:
        raise HTTPException(400, "Unknown Black Ops 1 mode. Choose 'zm' (Zombies) or 'mp' (Multiplayer).")
    chosen_map = map_name if map_name is not None else DEFAULT_MAP_BY_MODE[mode]
    entry = MAPS.get(chosen_map)
    chosen_gametype = gametype if gametype is not None else (entry.gametypes[0] if entry is not None else ("zclassic" if mode == "zm" else "tdm"))
    chosen_max = max_players if max_players is not None else MODE_MAX_PLAYERS[mode]
    settings = Bo1Settings(
        mode=mode,
        map_name=chosen_map,
        gametype=chosen_gametype,
        max_players=chosen_max,
        bots=bots if bots is not None else 0,
        bot_difficulty=bot_difficulty if bot_difficulty is not None else "normal",
    )
    validate_settings(settings)
    return settings


def validate_settings(settings: Bo1Settings) -> None:
    if settings.mode not in MODES:
        raise HTTPException(400, "Unknown Black Ops 1 mode. Choose 'zm' (Zombies) or 'mp' (Multiplayer).")
    entry = MAPS.get(settings.map_name)
    if entry is None:
        raise HTTPException(400, "Unknown Black Ops 1 map.")
    if entry.mode != settings.mode:
        raise HTTPException(400, f"{entry.label} is a {MODES[entry.mode]} map, not {MODES[settings.mode]}.")
    if settings.gametype not in GAMETYPES or settings.gametype not in entry.gametypes:
        raise HTTPException(400, f"{entry.label} does not support gametype '{settings.gametype}'.")
    cap = MODE_MAX_PLAYERS[settings.mode]
    if not 2 <= settings.max_players <= cap:
        raise HTTPException(400, f"{MODES[settings.mode]} rooms support between 2 and {cap} players.")
    if settings.bots and settings.mode != "mp":
        raise HTTPException(400, "Bots play in Multiplayer rooms only.")
    if not 0 <= settings.bots <= MAX_BOTS:
        raise HTTPException(400, f"Choose between 0 and {MAX_BOTS} bots.")
    if settings.bot_difficulty not in BOT_DIFFICULTIES:
        raise HTTPException(400, "Unknown bot difficulty.")


class Bo1RoomHub(BaseRoomHub):
    label = "Black Ops 1"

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
        self.rooms: dict[str, Bo1Room] = {}
        self.relay: Bo1RelayListener | None = None

    def on_wt_relay(self, room: Bo1Room) -> bool:
        return False

    @staticmethod
    def _total_players(room: Bo1Room) -> int:
        return sum(max(1, min(4, m.local_players)) for m in room.members.values())

    def serialize(self, room: Bo1Room, *, viewer_user_id: str | None = None) -> dict[str, Any]:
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
            "mode": s.mode,
            "mode_label": MODES[s.mode],
            "host_user_id": room.host_user_id,
            "is_host": viewer_user_id == room.host_user_id,
            "status": room.status,
            "alone": room.closed_to_friends(self.clock()),
            "match_seq": room.match_seq,
            "settings_seq": room.settings_seq,
            "max_players": s.max_players,
            "member_count": len(members),
            "total_human_players": total_human_players,
            "peer_count": connected_count,
            "subnet": SUBNET_CIDR,
            "settings": {
                "mode": s.mode,
                "mode_label": MODES[s.mode],
                "map": s.map_name,
                "map_label": MAPS[s.map_name].label,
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
                    "files": m.files_percent if viewer_user_id in room.members and m.files_map == s.map_name else None,
                    "ip": ip_text(m.peer_ip) if m.peer_ip is not None else None,
                }
                for m in members
            ],
        }

    def list_rooms(self, *, viewer_user_id: str, mode: str | None = None) -> list[dict[str, Any]]:
        self.sweep()
        if mode is not None and mode not in MODES:
            raise HTTPException(400, "Unknown Black Ops 1 mode.")
        rooms = sorted(self.rooms.values(), key=lambda r: r.created_at, reverse=True)
        now = self.clock()
        rooms = [r for r in rooms if viewer_user_id in r.members or not r.closed_to_friends(now)]
        if mode is not None:
            rooms = [r for r in rooms if r.settings.mode == mode]
        return [self.serialize(room, viewer_user_id=viewer_user_id) for room in rooms]

    def create(self, *, user_id: str, name: str, settings: Bo1Settings, local_players: int = 1) -> dict[str, Any]:
        validate_settings(settings)
        if not 1 <= local_players <= 4:
            raise HTTPException(400, "Local players must be between 1 and 4.")
        if local_players > settings.max_players:
            raise HTTPException(400, f"Local players ({local_players}) cannot exceed room limit ({settings.max_players}).")
        self._check_create_capacity(user_id)
        now = self.clock()
        code = self._allocate_code(settings.mode)
        room = Bo1Room(code=code, host_user_id=user_id, settings=settings, created_at=now, touched_at=now)
        room.members[user_id] = Bo1Member(
            user_id=user_id, name=name, seat_octet=1, ready=True, local_players=local_players, joined_at=now, last_seen_at=now,
        )
        self.rooms[code] = room
        return self.serialize(room, viewer_user_id=user_id)

    @staticmethod
    def _allocate_seat_octet(room: Bo1Room) -> int:
        used = {m.seat_octet for m in room.members.values()}
        cap = min(max(room.settings.max_players, len(room.members) + 1), MAX_SUBNET_OCTET)
        for candidate in range(1, cap + 1):
            if candidate not in used:
                return candidate
        for candidate in range(1, MAX_SUBNET_OCTET + 1):
            if candidate not in used:
                return candidate
        raise HTTPException(409, "This Black Ops 1 room is full.")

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
            if self._total_players(room) >= room.settings.max_players:
                raise HTTPException(409, "This Black Ops 1 room is full.")
            seat_octet = self._allocate_seat_octet(room)
            seq = room.next_membership_seq
            room.next_membership_seq += 1
            member = Bo1Member(
                user_id=user_id,
                name=name,
                seat_octet=seat_octet,
                membership_seq=seq,
                joined_at=now,
                last_seen_at=now,
            )
            room.members[user_id] = member
            room.kicked.pop(user_id, None)
        member.name = name or member.name
        member.last_seen_at = now
        room.touched_at = now
        return self.serialize(room, viewer_user_id=user_id)

    def update_settings(self, code: str, *, user_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        next_mode = changes.get("mode", room.settings.mode)
        if next_mode not in MODES:
            raise HTTPException(400, "Unknown Black Ops 1 mode. Choose 'zm' (Zombies) or 'mp' (Multiplayer).")
        mode_changed = next_mode != room.settings.mode
        next_map = changes.get("map_name")
        if next_map is None:
            next_map = DEFAULT_MAP_BY_MODE[next_mode] if mode_changed else room.settings.map_name
        entry = MAPS.get(next_map)
        next_gametype = changes.get("gametype")
        if next_gametype is None:
            if mode_changed or (entry is not None and room.settings.gametype not in entry.gametypes):
                next_gametype = entry.gametypes[0] if entry is not None else room.settings.gametype
            else:
                next_gametype = room.settings.gametype
        next_max = changes.get("max_players")
        if next_max is None:
            next_max = MODE_MAX_PLAYERS[next_mode] if mode_changed else room.settings.max_players
        next_bots = changes.get("bots")
        if next_bots is None:
            next_bots = 0 if mode_changed else room.settings.bots
        merged = Bo1Settings(
            mode=next_mode,
            map_name=next_map,
            gametype=next_gametype,
            max_players=next_max,
            bots=next_bots,
            bot_difficulty=changes.get("bot_difficulty") or room.settings.bot_difficulty,
        )
        validate_settings(merged)
        total = self._total_players(room)
        if total > merged.max_players:
            raise HTTPException(409, f"Cannot reduce room limit to {merged.max_players} with {total} players present.")
        if merged != room.settings:
            room.settings_seq += 1
        room.settings = merged
        if not room.members[user_id].relay_connected:
            room.alone = False
        room.touched_at = self.clock()
        return self.serialize(room, viewer_user_id=user_id)

    def room_state_for_member(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._room(code)
        if user_id in room.banned or user_id not in room.members:
            raise self._room_not_found()
        s = room.settings
        return {
            "code": room.code,
            "mode": s.mode,
            "status": room.status,
            "match_seq": room.match_seq,
            "settings_seq": room.settings_seq,
            "is_host": user_id == room.host_user_id,
            "total_human_players": self._total_players(room),
            "settings": {
                "mode": s.mode,
                "map": s.map_name,
                "map_label": MAPS[s.map_name].label,
                "gametype": s.gametype,
                "gametype_label": GAMETYPES[s.gametype],
                "bots": s.bots,
                "bot_difficulty": s.bot_difficulty,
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

    def set_files(self, code: str, *, user_id: str, map_name: str, percent: int | None) -> dict[str, Any]:
        room = self._room(code)
        member = self._require_member(room, user_id)
        member.files_map = map_name
        member.files_percent = percent
        member.last_seen_at = self.clock()
        return self.serialize(room, viewer_user_id=user_id)

    def start(self, code: str, *, user_id: str, alone: bool = False) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        room.status = "in_progress"
        room.alone = alone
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
            "mode": room.settings.mode,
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


_SHARED_HUB = Bo1RoomHub()


def bo1_hub(conn: HTTPConnection) -> Bo1RoomHub:
    existing = getattr(conn.app.state, "arcade_bo1_rooms", None)
    return existing if existing is not None else _SHARED_HUB


_store = room_store


def relay_base_url(conn: HTTPConnection, code: str) -> str:
    return f"{public_websocket_origin(conn)}/arcade/bo1/relay/{code}"


def relay_url(conn: HTTPConnection, code: str, ticket: str) -> str:
    return f"{relay_base_url(conn, code)}?ticket={ticket}"


def _checked_code(code: str) -> str:
    return checked_code(code, Bo1RoomHub.label)


class CreateBo1RoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: str = "zm"
    map: str | None = None
    gametype: str | None = None
    max_players: int | None = Field(default=None, ge=2, le=18)
    bots: int | None = Field(default=None, ge=0, le=MAX_BOTS)
    bot_difficulty: str | None = None
    local_players: int = Field(default=1, ge=1, le=4)

    def settings(self) -> Bo1Settings:
        return default_settings_for_mode(
            self.mode,
            map_name=self.map,
            gametype=self.gametype,
            max_players=self.max_players,
            bots=self.bots,
            bot_difficulty=self.bot_difficulty,
        )


class Bo1ReadyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ready: bool | None = None
    local_players: int | None = Field(default=None, ge=1, le=4)


class Bo1FilesRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str = Field(min_length=1, max_length=64)
    percent: int | None = Field(ge=0, le=100)


class UpdateBo1RoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: str | None = None
    map: str | None = None
    gametype: str | None = None
    max_players: int | None = Field(default=None, ge=2, le=18)
    bots: int | None = Field(default=None, ge=0, le=MAX_BOTS)
    bot_difficulty: str | None = None

    def changes(self) -> dict[str, Any]:
        raw = self.model_dump(exclude_none=True)
        if "map" in raw:
            raw["map_name"] = raw.pop("map")
        return raw


router = APIRouter(prefix="/bo1", tags=["arcade-bo1"])


@router.get("/meta")
async def bo1_meta(_user=Depends(current_user), hub: Bo1RoomHub = Depends(bo1_hub)):
    clients = configured_client_urls()
    return {
        "game": GAME_ID,
        "subnet": SUBNET_CIDR,
        "frame_header_bytes": FRAME_HEADER_BYTES,
        "max_datagram_bytes": MAX_DATAGRAM_BYTES,
        "max_rooms": hub.max_rooms,
        "modes": [
            {"id": key, "label": label, "max_players": MODE_MAX_PLAYERS[key], "default_map": DEFAULT_MAP_BY_MODE[key]}
            for key, label in MODES.items()
        ],
        "maps": [
            {
                "id": key,
                "label": entry.label,
                "mode": entry.mode,
                "gametypes": list(entry.gametypes),
            }
            for key, entry in MAPS.items()
        ],
        "gametypes": [{"id": key, "label": label} for key, label in GAMETYPES.items()],
        "max_bots": MAX_BOTS,
        "bot_difficulties": [{"id": key, "label": label} for key, label in BOT_DIFFICULTIES.items()],
        "client_url": clients["default"],
        "client_urls": {"zm": clients["zm"], "mp": clients["mp"]},
        "prestige": True,
    }


@router.get("/rooms")
async def list_bo1_rooms(
    mode: str | None = None,
    user=Depends(current_user),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    return {"rooms": hub.list_rooms(viewer_user_id=str(user.id), mode=mode)}


@router.post("/rooms")
async def create_bo1_room(
    payload: CreateBo1RoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(room_store),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    req = payload or CreateBo1RoomRequest()
    name = await display_name(state, str(user.id), "Operator")
    return hub.create(user_id=str(user.id), name=name, settings=req.settings(), local_players=req.local_players)


@router.get("/rooms/{code}")
async def get_bo1_room(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(room_store),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    _checked_code(code)
    uid = str(user.id)
    name = await display_name(state, uid, "Operator")
    room = hub.join(code, user_id=uid, name=name)
    ticket = issue_bo1_relay_ticket(code, uid)
    fridge_tok = issue_bo1_fridge_token(uid)
    fridge_base = f"{request_origin(request)}/arcade/bo1/fridge"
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
async def rejoin_bo1_room(
    code: str,
    user=Depends(current_user),
    state: Store = Depends(room_store),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    _checked_code(code)
    name = await display_name(state, str(user.id), "Operator")
    return hub.join(code, user_id=str(user.id), name=name, rejoin=True)


def _relay_ticket_user(code: str, request: Request) -> str:
    ticket = (request.headers.get("x-bo1-relay-ticket") or "").strip()
    claims = verify_bo1_relay_ticket(ticket)
    if claims is None or claims["room"] != code:
        raise HTTPException(401, "Valid BO1 relay ticket required.")
    return str(claims["user_id"])


@router.get("/rooms/{code}/state")
async def get_bo1_room_state(
    code: str,
    request: Request,
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    checked = _checked_code(code)
    uid = _relay_ticket_user(checked, request)
    return JSONResponse(
        hub.room_state_for_member(checked, user_id=uid),
        headers={"Cache-Control": "private, no-store"},
    )


@router.patch("/rooms/{code}/state")
async def patch_bo1_room_state(
    code: str,
    payload: UpdateBo1RoomRequest,
    request: Request,
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    checked = _checked_code(code)
    uid = _relay_ticket_user(checked, request)
    hub.update_settings(checked, user_id=uid, changes=payload.changes())
    return JSONResponse(
        hub.room_state_for_member(checked, user_id=uid),
        headers={"Cache-Control": "private, no-store"},
    )


@router.get("/rooms/{code}/peers")
async def get_bo1_room_peers(
    code: str,
    user=Depends(current_user),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    return hub.peer_summary(_checked_code(code), viewer_user_id=str(user.id))


@router.patch("/rooms/{code}")
async def update_bo1_room(
    code: str,
    payload: UpdateBo1RoomRequest,
    user=Depends(current_user),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    return hub.update_settings(_checked_code(code), user_id=str(user.id), changes=payload.changes())


@router.post("/rooms/{code}/ready")
async def ready_bo1_room(
    code: str,
    payload: Bo1ReadyRequest,
    user=Depends(current_user),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    return hub.set_ready(
        _checked_code(code),
        user_id=str(user.id),
        ready=payload.ready,
        local_players=payload.local_players,
    )


@router.post("/rooms/{code}/files")
async def bo1_room_files(
    code: str,
    payload: Bo1FilesRequest,
    user=Depends(current_user),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    return hub.set_files(_checked_code(code), user_id=str(user.id), map_name=payload.map, percent=payload.percent)


@router.post("/rooms/{code}/launch")
async def launch_bo1_room(code: str, user=Depends(current_user), hub: Bo1RoomHub = Depends(bo1_hub)):
    return hub.launch(_checked_code(code), user_id=str(user.id))


@router.post("/rooms/{code}/kick")
async def kick_bo1_member(
    code: str,
    payload: KickRequest,
    user=Depends(current_user),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    return hub.kick(_checked_code(code), user_id=str(user.id), target_user_id=payload.user_id, ban=payload.ban)


@router.post("/rooms/{code}/start")
async def start_bo1_room(
    code: str,
    alone: bool = False,
    user=Depends(current_user),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    return hub.start(_checked_code(code), user_id=str(user.id), alone=alone)


@router.post("/rooms/{code}/leave")
async def leave_bo1_room(code: str, user=Depends(current_user), hub: Bo1RoomHub = Depends(bo1_hub)):
    return hub.leave(_checked_code(code), user_id=str(user.id))


@router.post("/rooms/{code}/close")
async def close_bo1_room(code: str, user=Depends(current_user), hub: Bo1RoomHub = Depends(bo1_hub)):
    return hub.close(_checked_code(code), user_id=str(user.id))
