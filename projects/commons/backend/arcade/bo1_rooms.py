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
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.requests import HTTPConnection
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user
from .bo1_fridge import issue_bo1_fridge_token
from .origin import public_origin, public_websocket_origin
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

HOST_GRACE_SECONDS = 180.0
MEMBER_STALE_SECONDS = 180.0
LOADING_GRACE_SECONDS = 900.0
ROOM_IDLE_TTL_SECONDS = 30 * 60.0
RELAY_TICKET_PREFIX = "br."
RELAY_TICKET_TTL_SECONDS = 6 * 3600

ROOM_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{3,31}$")
RELAY_TICKET_RE = re.compile(r"^br\.[A-Za-z0-9_-]{16,400}\.[A-Za-z0-9_-]{22}$")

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


MAPS: dict[str, Bo1Map] = {
    "zombie_theater": Bo1Map("Kino der Toten", "zm", ("zclassic",)),
    "zombie_pentagon": Bo1Map("Five", "zm", ("zclassic",)),
    "zombietron": Bo1Map("Dead Ops Arcade", "zm", ("zdoa",)),
    "zombie_cosmodrome": Bo1Map("Ascension", "zm", ("zclassic",)),
    "zombie_coast": Bo1Map("Call of the Dead", "zm", ("zclassic",)),
    "zombie_temple": Bo1Map("Shangri-La", "zm", ("zclassic",)),
    "zombie_moon": Bo1Map("Moon", "zm", ("zclassic",)),
    "zombie_cod5_prototype": Bo1Map("Nacht der Untoten", "zm", ("zclassic",)),
    "zombie_cod5_asylum": Bo1Map("Verruckt", "zm", ("zclassic",)),
    "zombie_cod5_sumpf": Bo1Map("Shi No Numa", "zm", ("zclassic",)),
    "zombie_cod5_factory": Bo1Map("Der Riese", "zm", ("zclassic",)),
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


def _env_int(name: str, default: int, low: int, high: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(low, min(high, int(raw)))
    except ValueError:
        return default


def max_active_rooms() -> int:
    return _env_int("BO1_MAX_ROOMS", 16, 1, 128)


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


def _ticket_key() -> bytes:
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if material:
        return hashlib.sha256(f"cozy-arcade-bo1-relay-v1:{material}".encode("utf-8")).digest()
    return _FALLBACK_TICKET_KEY


_FALLBACK_TICKET_KEY = secrets.token_bytes(32)


def _sign(payload: str) -> str:
    digest = hmac.new(_ticket_key(), payload.encode("ascii"), hashlib.sha256).digest()[:16]
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def issue_bo1_relay_ticket(code: str, user_id: str, *, ttl_seconds: int = RELAY_TICKET_TTL_SECONDS) -> dict[str, Any]:
    if not ROOM_CODE_RE.fullmatch(code):
        raise ValueError("Invalid room code")
    exp = int(time.time()) + max(60, int(ttl_seconds))
    raw = json.dumps({"r": code, "u": str(user_id)[:64], "e": exp}, separators=(",", ":")).encode("utf-8")
    payload = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    return {"ticket": f"{RELAY_TICKET_PREFIX}{payload}.{_sign(payload)}", "expires_at": exp}


def verify_bo1_relay_ticket(ticket: Any) -> dict[str, Any] | None:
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
    ready: bool = False
    relay_connected: bool = False
    peer_ip: int | None = None
    joined_at: float = field(default_factory=time.time)
    last_seen_at: float = field(default_factory=time.time)
    loading_until: float = 0.0


@dataclass
class Bo1Room:
    code: str
    host_user_id: str
    settings: Bo1Settings
    status: str = "waiting"
    alone: bool = False
    match_seq: int = 0
    banned: set[str] = field(default_factory=set)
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


class Bo1RoomHub:
    def __init__(
        self,
        *,
        max_rooms: int | None = None,
        host_grace_s: float = HOST_GRACE_SECONDS,
        member_stale_s: float = MEMBER_STALE_SECONDS,
        room_idle_ttl_s: float = ROOM_IDLE_TTL_SECONDS,
        clock: Callable[[], float] = time.time,
    ):
        self.max_rooms = max_rooms if max_rooms is not None else max_active_rooms()
        self.host_grace_s = host_grace_s
        self.member_stale_s = member_stale_s
        self.room_idle_ttl_s = room_idle_ttl_s
        self.clock = clock
        self.rooms: dict[str, Bo1Room] = {}
        self.relay: Bo1RelayListener | None = None

    def sweep(self) -> None:
        now = self.clock()
        for code in list(self.rooms):
            room = self.rooms[code]
            host = room.members.get(room.host_user_id)
            if host is None or not self._present(host, now, self.host_grace_s):
                self._close(room, "host_left")
                continue
            connected = any(m.relay_connected for m in room.members.values())
            if not connected and room.touched_at < now - self.room_idle_ttl_s:
                self._close(room, "expired")
                continue
            for member in list(room.members.values()):
                if member.user_id != room.host_user_id and not self._present(member, now, self.member_stale_s):
                    self._remove(room, member, "timeout")

    @staticmethod
    def _present(member: Bo1Member, now: float, grace: float) -> bool:
        return member.relay_connected or member.loading_until > now or member.last_seen_at >= now - grace

    def _room(self, code: str) -> Bo1Room:
        self.sweep()
        room = self.rooms.get(code)
        if room is None:
            raise HTTPException(404, "Black Ops 1 room not found or closed.")
        return room

    def _hosted_room(self, code: str, user_id: str) -> Bo1Room:
        room = self._room(code)
        if room.host_user_id != user_id:
            raise HTTPException(403, "Only the room host can do that.")
        return room

    def serialize(self, room: Bo1Room, *, viewer_user_id: str | None = None) -> dict[str, Any]:
        s = room.settings
        members = sorted(
            room.members.values(),
            key=lambda m: (0 if m.user_id == room.host_user_id else 1, m.peer_ip or 0xFFFFFFFF, m.joined_at),
        )
        connected_count = sum(1 for m in members if m.relay_connected)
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
            "max_players": s.max_players,
            "member_count": len(members),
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
                    "is_host": m.user_id == room.host_user_id,
                    "connected": m.relay_connected,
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

    def create(self, *, user_id: str, name: str, settings: Bo1Settings) -> dict[str, Any]:
        validate_settings(settings)
        self.sweep()
        if any(room.host_user_id == user_id for room in self.rooms.values()):
            raise HTTPException(409, "You already host a Black Ops 1 room. Close it first.")
        if len(self.rooms) >= self.max_rooms:
            raise HTTPException(429, "All Black Ops 1 rooms are busy right now. Try again soon.")
        now = self.clock()
        code = f"{settings.mode}-{secrets.token_hex(3)}"
        while code in self.rooms:
            code = f"{settings.mode}-{secrets.token_hex(3)}"
        room = Bo1Room(code=code, host_user_id=user_id, settings=settings, created_at=now, touched_at=now)
        room.members[user_id] = Bo1Member(
            user_id=user_id, name=name, ready=True, joined_at=now, last_seen_at=now,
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
                raise HTTPException(409, "This Black Ops 1 room is full.")
            member = Bo1Member(user_id=user_id, name=name, joined_at=now, last_seen_at=now)
            room.members[user_id] = member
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
        if len(room.members) > merged.max_players:
            raise HTTPException(409, f"Cannot reduce room limit to {merged.max_players} with {len(room.members)} players present.")
        room.settings = merged
        room.touched_at = self.clock()
        return self.serialize(room, viewer_user_id=user_id)

    def set_ready(self, code: str, *, user_id: str, ready: bool) -> dict[str, Any]:
        room = self._room(code)
        member = room.members.get(user_id)
        if member is None:
            raise HTTPException(403, "Join the room first.")
        member.ready = ready
        now = self.clock()
        member.last_seen_at = now
        room.touched_at = now
        return self.serialize(room, viewer_user_id=user_id)

    def launch(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._room(code)
        member = room.members.get(user_id)
        if member is None:
            raise HTTPException(403, "Join the room first.")
        now = self.clock()
        member.loading_until = now + LOADING_GRACE_SECONDS
        room.touched_at = now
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
        room.touched_at = self.clock()
        return self.serialize(room, viewer_user_id=user_id)

    def start(self, code: str, *, user_id: str, alone: bool = False) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        room.status = "in_progress"
        room.alone = alone
        room.match_seq += 1
        room.touched_at = self.clock()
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
            room.touched_at = self.clock()
        return {"left": True, "closed": False}

    def close(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        self._close(room, "closed_by_host")
        return {"closed": True}

    def peer_summary(self, code: str) -> dict[str, Any]:
        room = self._room(code)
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
        else:
            cap = min(room.settings.max_players, MAX_SUBNET_OCTET)
            octet = next((candidate for candidate in range(1, cap + 1) if candidate not in used_octets), None)
            if octet is None:
                return None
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

    def _remove(self, room: Bo1Room, member: Bo1Member, reason: str) -> None:
        room.members.pop(member.user_id, None)
        if self.relay is not None:
            self.relay.member_removed(room.code, member.user_id, reason)

    def _close(self, room: Bo1Room, reason: str) -> None:
        self.rooms.pop(room.code, None)
        if self.relay is not None:
            self.relay.room_closed(room.code, reason)


_SHARED_HUB = Bo1RoomHub()


def bo1_hub(conn: HTTPConnection) -> Bo1RoomHub:
    existing = getattr(conn.app.state, "arcade_bo1_rooms", None)
    return existing if existing is not None else _SHARED_HUB


def _store(conn: HTTPConnection) -> Store:
    return Store(conn.app.state.mcp_supabase)


def relay_base_url(conn: HTTPConnection, code: str) -> str:
    return f"{public_websocket_origin(conn)}/arcade/bo1/relay/{code}"


def relay_url(conn: HTTPConnection, code: str, ticket: str) -> str:
    return f"{relay_base_url(conn, code)}?ticket={ticket}"


async def _display_name(state: Store, user_id: str) -> str:
    return (await run_in_threadpool(state.display_name, user_id)) or "Operator"


def _checked_code(code: str) -> str:
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Black Ops 1 room not found or closed.")
    return code


class CreateBo1RoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: str = "zm"
    map: str | None = None
    gametype: str | None = None
    max_players: int | None = Field(default=None, ge=2, le=18)
    bots: int | None = Field(default=None, ge=0, le=MAX_BOTS)
    bot_difficulty: str | None = None

    def settings(self) -> Bo1Settings:
        return default_settings_for_mode(
            self.mode,
            map_name=self.map,
            gametype=self.gametype,
            max_players=self.max_players,
            bots=self.bots,
            bot_difficulty=self.bot_difficulty,
        )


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


class ReadyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ready: bool


class KickRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=64)
    ban: bool = False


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
    state: Store = Depends(_store),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    name = await _display_name(state, str(user.id))
    return hub.create(user_id=str(user.id), name=name, settings=(payload or CreateBo1RoomRequest()).settings())


@router.get("/rooms/{code}")
async def get_bo1_room(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    _checked_code(code)
    uid = str(user.id)
    name = await _display_name(state, uid)
    room = hub.join(code, user_id=uid, name=name)
    ticket = issue_bo1_relay_ticket(code, uid)
    fridge_tok = issue_bo1_fridge_token(uid)
    fridge_base = f"{public_origin(request)}/arcade/bo1/fridge"
    ws_url = relay_url(request, code, ticket["ticket"])
    mode = room["mode"]
    return {
        **room,
        "relay": {
            "url": ws_url,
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
            "warm_url": f"{fridge_base}/warm",
            "status_url": f"{fridge_base}/status",
        },
        "native_launch": {
            "mode": mode,
            "map": room["settings"]["map"],
            "relay_url": ws_url,
            "fridge_game_url": f"{fridge_base}/game/",
            "fridge_update_url": f"{fridge_base}/update/",
            "fridge_token": fridge_tok["token"],
        },
    }


@router.get("/rooms/{code}/peers")
async def get_bo1_room_peers(
    code: str,
    _user=Depends(current_user),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    return hub.peer_summary(_checked_code(code))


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
    payload: ReadyRequest,
    user=Depends(current_user),
    hub: Bo1RoomHub = Depends(bo1_hub),
):
    return hub.set_ready(_checked_code(code), user_id=str(user.id), ready=payload.ready)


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
