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
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from commons_account.routes import current_user
from .controls import GAME_ID

ROOM_CODE = re.compile(r"^[A-Za-z0-9_-]{3,40}$")
MAX_ROOMS = 200
MAX_SIGNALS_PER_ROOM = 256
IDLE_TTL_S = 15 * 60

router = APIRouter()


@dataclass
class CoopRoom:
    code: str
    game_id: str
    host_user_id: str
    host_name: str
    created_at: float = field(default_factory=time.time)
    touched_at: float = field(default_factory=time.time)
    signals: list[dict] = field(default_factory=list)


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

    def create_room(self, game_id: str, host_user_id: str, host_name: str, code: str | None = None) -> dict:
        if not GAME_ID.match(game_id):
            raise ValueError("Invalid game_id")
        now = time.time()
        with self._lock:
            self._sweep(now)
            if len(self._rooms) >= self.max_rooms:
                raise RuntimeError("Co-op room limit reached")
            room_code = code or secrets.token_urlsafe(6).replace("-", "").replace("_", "")[:8].lower()
            if not ROOM_CODE.fullmatch(room_code):
                raise ValueError("Invalid room code")
            room = CoopRoom(code=room_code, game_id=game_id, host_user_id=host_user_id,
                            host_name=host_name or "Player", created_at=now, touched_at=now)
            self._rooms[room_code] = room
            return self._summary(room)

    def list_rooms(self, game_id: str | None = None) -> list[dict]:
        now = time.time()
        with self._lock:
            self._sweep(now)
            rooms = [r for r in self._rooms.values() if game_id is None or r.game_id == game_id]
            rooms.sort(key=lambda r: r.created_at, reverse=True)
            return [self._summary(r) for r in rooms]

    def post_signal(self, room_code: str, sender: str, kind: str, payload: Any) -> int:
        if not ROOM_CODE.fullmatch(room_code or ""):
            raise ValueError("Invalid room code")
        if sender not in ("host", "guest") or kind not in ("offer", "answer", "ice"):
            raise ValueError("Invalid signal sender or kind")
        now = time.time()
        with self._lock:
            self._sweep(now)
            room = self._rooms.get(room_code)
            if room is None:
                raise KeyError("Unknown co-op room")
            if len(room.signals) >= MAX_SIGNALS_PER_ROOM:
                raise RuntimeError("Room signaling buffer full")
            room.touched_at = now
            room.signals.append({"from": sender, "kind": kind, "payload": payload})
            return len(room.signals)

    def poll_signals(self, room_code: str, recipient: str, since: int = 0) -> tuple[list[dict], int]:
        if not ROOM_CODE.fullmatch(room_code or ""):
            raise ValueError("Invalid room code")
        if recipient not in ("host", "guest"):
            raise ValueError("Invalid recipient")
        now = time.time()
        with self._lock:
            self._sweep(now)
            room = self._rooms.get(room_code)
            if room is None:
                raise KeyError("Unknown co-op room")
            room.touched_at = now
            start = max(0, int(since))
            msgs = [m for m in room.signals[start:] if m["from"] != recipient]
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
            rows = (client.table("commons_profiles").select("display_name")
                    .eq("user_id", str(user.id)).limit(1).execute().data or [])
            if rows:
                display = rows[0].get("display_name")
        except Exception:
            display = None
    try:
        return hub.create_room(payload.game_id, str(user.id), display or "Player", code=payload.room)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except RuntimeError as err:
        raise HTTPException(503, str(err)) from None


@router.post("/coop/signal")
def post_coop_signal(payload: CoopSignalRequest, user=Depends(current_user), hub: CoopHub = Depends(coop_hub)):
    try:
        seq = hub.post_signal(payload.room, payload.sender, payload.kind, payload.payload)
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
    recipient: Literal["host", "guest"] = "guest",
    since: int = 0,
    request: Request = None,
    user=Depends(current_user),
    hub: CoopHub = Depends(coop_hub),
):
    # Support `?for=host|guest` (exact sdk/coop/coop.mjs query param name).
    role = request.query_params.get("for", recipient) if request else recipient
    if role not in ("host", "guest"):
        raise HTTPException(400, "Invalid recipient")
    try:
        msgs, nxt = hub.poll_signals(room, role, since)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except KeyError:
        raise HTTPException(404, "Unknown co-op room") from None
    return {"messages": msgs, "next": nxt}
