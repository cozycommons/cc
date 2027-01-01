"""Bounded in-memory WebRTC signaling hub for zero-mod Tab-to-Tab Co-op rooms.

Allows a host running any local 2-player Flash/WASM game (e.g. Boxhead 2Play
Rooms) to stream their stage canvas over WebRTC and receive Player-2 keyboard
input from a friend's browser over RTCDataChannel.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import re
import secrets
import threading
import time
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from commons_account.routes import current_user
from .controls import GAME_ID
from .ice import DEFAULT_ICE_SERVERS, get_ice_servers
from .store import Store

ROOM_CODE = re.compile(r"^[A-Za-z0-9_-]{3,40}$")
# Default STUN server when optional Cloudflare TURN credentials are not configured.
ICE_SERVERS = DEFAULT_ICE_SERVERS
MAX_ROOMS = 200
MAX_ROOMS_PER_USER = 5
MAX_SIGNAL_BYTES = 32 * 1024
MAX_SIGNALS_PER_ROOM = 256
IDLE_TTL_S = 15 * 60

router = APIRouter()


@dataclass
class CoopRoom:
    code: str
    game_id: str
    host_user_id: str
    host_name: str
    guest_user_id: str | None = None
    created_at: float = field(default_factory=time.time)
    touched_at: float = field(default_factory=time.time)
    signals: list[dict] = field(default_factory=list)
    pending_offer: int | None = None


class CoopHub:
    def __init__(self, *, idle_ttl_s: float = IDLE_TTL_S, max_rooms: int = MAX_ROOMS):
        self._lock = threading.Lock()
        self._rooms: dict[str, CoopRoom] = {}
        self.idle_ttl_s = idle_ttl_s
        self.max_rooms = max_rooms

    def _sweep(self, now: float) -> None:
        cutoff = now - self.idle_ttl_s
        stale = [code for code, room in self._rooms.items() if room.touched_at < cutoff]
        for code in stale:
            del self._rooms[code]

    def _check_room_limit(self, user_id: str) -> None:
        count = sum(user_id in (room.host_user_id, room.guest_user_id) for room in self._rooms.values())
        if count >= MAX_ROOMS_PER_USER:
            raise HTTPException(429, "Co-op room limit reached for this player")

    def _participant_room(self, code: str, role: str, user_id: str) -> CoopRoom:
        room = self._rooms.get(code)
        if room is None:
            raise KeyError("Unknown co-op room")
        if role == "host":
            if room.host_user_id != user_id:
                raise HTTPException(403, "Only the room host can signal as host")
        elif room.host_user_id == user_id or room.guest_user_id not in (None, user_id):
            raise HTTPException(403, "Guest seat unavailable")
        elif room.guest_user_id is None:
            self._check_room_limit(user_id)
            room.guest_user_id = user_id
        return room

    def create_room(self, game_id: str, host_user_id: str, host_name: str, code: str | None = None) -> dict:
        if not GAME_ID.match(game_id):
            raise ValueError("Invalid game_id")
        now = time.time()
        with self._lock:
            self._sweep(now)
            room_code = code or secrets.token_urlsafe(6).replace("-", "").replace("_", "")[:8].lower()
            if not ROOM_CODE.fullmatch(room_code):
                raise ValueError("Invalid room code")
            if room_code in self._rooms:
                raise HTTPException(409, "Co-op room already exists")
            previous = next((r for r in self._rooms.values()
                             if r.host_user_id == host_user_id and r.game_id == game_id), None)
            if previous:
                del self._rooms[previous.code]
            self._check_room_limit(host_user_id)
            if len(self._rooms) >= self.max_rooms:
                raise RuntimeError("Co-op room limit reached")
            room = CoopRoom(code=room_code, game_id=game_id, host_user_id=host_user_id,
                            host_name=host_name or "Player", created_at=now, touched_at=now)
            self._rooms[room_code] = room
            return self._summary(room)

    def close_room(self, code: str, user_id: str) -> None:
        with self._lock:
            room = self._rooms.get(code)
            if room is None:
                return
            if room.host_user_id != user_id:
                raise HTTPException(403, "Only the room host can close it")
            del self._rooms[code]

    def list_rooms(self, game_id: str | None = None) -> list[dict]:
        now = time.time()
        with self._lock:
            self._sweep(now)
            rooms = [r for r in self._rooms.values()
                     if r.guest_user_id is None and (game_id is None or r.game_id == game_id)]
            rooms.sort(key=lambda r: r.created_at, reverse=True)
            return [self._summary(r) for r in rooms]

    def post_signal(self, room_code: str, sender: str, kind: str, payload: dict | None, *, user_id: str) -> int:
        if not ROOM_CODE.fullmatch(room_code or ""):
            raise ValueError("Invalid room code")
        if sender not in ("host", "guest") or kind not in ("offer", "answer", "ice"):
            raise ValueError("Invalid signal sender or kind")
        now = time.time()
        with self._lock:
            self._sweep(now)
            room = self._participant_room(room_code, sender, user_id)
            if len(room.signals) >= MAX_SIGNALS_PER_ROOM:
                raise RuntimeError("Room signaling buffer full")
            room.touched_at = now
            # Keep sequence numbers stable. A new offer supersedes the last one, even before it is answered.
            if sender == "host" and kind == "offer":
                room.pending_offer = len(room.signals)
            elif sender == "guest" and kind == "answer" and room.pending_offer is not None:
                offer = room.signals[room.pending_offer]["payload"] or {}
                if offer.get("attempt") == (payload or {}).get("attempt"):
                    room.pending_offer = None
            room.signals.append({"from": sender, "kind": kind, "payload": payload})
            return len(room.signals)

    def poll_signals(self, room_code: str, recipient: str, since: int = 0, *, user_id: str) -> tuple[list[dict], int]:
        if not ROOM_CODE.fullmatch(room_code or ""):
            raise ValueError("Invalid room code")
        if recipient not in ("host", "guest"):
            raise ValueError("Invalid recipient")
        now = time.time()
        with self._lock:
            self._sweep(now)
            room = self._participant_room(room_code, recipient, user_id)
            room.touched_at = now
            start = max(0, int(since))
            msgs = [m for i, m in enumerate(room.signals[start:], start)
                    if m["from"] != recipient and
                    (recipient != "guest" or m["kind"] != "offer" or i == room.pending_offer)]
            return msgs, len(room.signals)

    @staticmethod
    def _summary(room: CoopRoom) -> dict:
        return {
            "room": room.code,
            "game_id": room.game_id,
            "host_name": room.host_name,
            "created_at": int(room.created_at),
            "signals": len(room.signals),
        }


def coop_hub(request: Request) -> CoopHub:
    hub = getattr(request.app.state, "arcade_coop", None)
    if hub is None:
        hub = CoopHub()
        request.app.state.arcade_coop = hub
    return hub


class CreateCoopRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: str = Field(pattern=GAME_ID.pattern)
    room: str | None = Field(default=None, pattern=ROOM_CODE.pattern)


class CoopSignalRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    room: str = Field(pattern=ROOM_CODE.pattern)
    sender: Literal["host", "guest"] = Field(alias="from")
    kind: Literal["offer", "answer", "ice"]
    payload: dict | None = None


@router.get("/coop/rooms")
def get_coop_rooms(game_id: str | None = None, hub: CoopHub = Depends(coop_hub)):
    if game_id is not None and not GAME_ID.match(game_id):
        raise HTTPException(400, "Invalid game_id")
    return {"rooms": hub.list_rooms(game_id=game_id)}


@router.post("/coop/rooms")
def create_coop_room(payload: CreateCoopRoomRequest, request: Request,
                     user=Depends(current_user), hub: CoopHub = Depends(coop_hub)):
    display = None
    client = getattr(request.app.state, "mcp_supabase", None)
    if client is not None:
        try:
            display = Store(client).display_name(str(user.id))
        except Exception:
            display = None
    try:
        return hub.create_room(payload.game_id, str(user.id), display or "Player", code=payload.room)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except RuntimeError as err:
        raise HTTPException(503, str(err)) from None


@router.delete("/coop/rooms/{code}", status_code=204)
def close_coop_room(code: str, user=Depends(current_user), hub: CoopHub = Depends(coop_hub)):
    hub.close_room(code, str(user.id))


@router.post("/coop/signal")
async def post_coop_signal(request: Request, user=Depends(current_user), hub: CoopHub = Depends(coop_hub)):
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_SIGNAL_BYTES:
            raise HTTPException(413, "Co-op signal exceeds size limit")
        body.extend(chunk)
    try:
        payload = CoopSignalRequest.model_validate_json(body)
    except ValidationError:
        raise HTTPException(422, "Invalid co-op signal") from None
    try:
        seq = hub.post_signal(payload.room, payload.sender, payload.kind, payload.payload, user_id=str(user.id))
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except KeyError:
        raise HTTPException(404, "Unknown co-op room") from None
    except RuntimeError as err:
        raise HTTPException(429, str(err)) from None
    return {"ok": True, "seq": seq}


@router.get("/coop/signal")
def poll_coop_signal(
    room: str,
    request: Request,
    response: Response,
    recipient: Literal["host", "guest"] = "guest",
    since: int = 0,
    ice: bool = False,
    user=Depends(current_user),
    hub: CoopHub = Depends(coop_hub),
):
    # Support `?for=host|guest` (exact sdk/coop/coop.mjs query param name).
    role = request.query_params.get("for", recipient)
    if role not in ("host", "guest"):
        raise HTTPException(400, "Invalid recipient")
    try:
        msgs, nxt = hub.poll_signals(room, role, since, user_id=str(user.id))
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except KeyError:
        raise HTTPException(404, "Unknown co-op room") from None
    response.headers["Cache-Control"] = "private, no-store"
    body: dict = {"messages": msgs, "next": nxt}
    if ice:
        body["ice_servers"] = get_ice_servers()
    return body
