"""Arcade rooms and a bounded WebSocket relay for live head-to-head games.

The protocol is documented in docs/cozy-arcade.md ("Rooms and relay"). Rooms are
in-memory and owned by this process: correctness assumes one API process, which
is how the backend runs today. Every hub mutation happens on the event loop
without an await in between, so no locks are needed.
"""
import asyncio
import base64
import binascii
import hmac
import json
import logging
import math
import os
import secrets
import time
from collections import deque
from contextlib import suppress
from collections.abc import Callable
from dataclasses import dataclass, field

from fastapi import APIRouter, Depends, Request, WebSocket
from starlette.requests import HTTPConnection
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user

from . import guest, rooms_worker, wire
from .store import Store

router = APIRouter()
logger = logging.getLogger(__name__)


def rooms_enabled(value: str | None = None) -> bool:
    """Live rooms are on by default on this single API process; ARCADE_ROOMS=off disables them."""
    raw = os.environ.get("ARCADE_ROOMS", "on") if value is None else value
    return raw.strip().lower() not in {"off", "0", "false"}


@dataclass(frozen=True)
class Limits:
    capacity_max: int = 4
    frame_bytes: int = 8192
    payload_bytes: int = 4096
    rate_per_s: float = 60.0
    burst: int = 120
    pending_messages: int = 1024
    outbox: int = 256
    snapshot_keys: int = 8
    grace_s: float = 30.0
    hello_s: float = 5.0
    idle_s: float = 120.0
    rooms: int = 500
    rooms_per_user: int = 4
    sockets_per_user: int = 8


class RoomError(Exception):
    def __init__(self, code: str, **detail):
        super().__init__(code)
        self.code = code
        self.detail = detail


@dataclass(eq=False)
class Member:
    id: str
    session_id: str
    user_id: str
    ready: bool = False
    socket: "Connection | None" = None
    sent: int = 0  # last reliable seq accepted from this member
    # Reliable messages from other members that this member has not acknowledged.
    pending: dict[str, deque] = field(default_factory=dict)
    pending_count: int = 0
    expiry: asyncio.TimerHandle | None = None


@dataclass(eq=False)
class Room:
    id: str
    invite: str
    capacity: int
    members: dict[str, Member] = field(default_factory=dict)
    match: int = 0
    snapshots: dict[tuple[str, str], str] = field(default_factory=dict)
    players: dict[str, str] = field(default_factory=dict)
    ends: dict[str, dict] = field(default_factory=dict)
    decided: bool = True


class Connection:
    """One authenticated socket. Its member survives the socket for the grace period."""

    def __init__(self, hub: "RoomHub", websocket: WebSocket):
        self.hub = hub
        self.websocket = websocket
        self.session: dict | None = None
        self.room: Room | None = None
        self.member: Member | None = None
        self.outbox: asyncio.Queue = asyncio.Queue()
        self.replayed = 0  # queued on rejoin, on top of what a live socket may queue
        self.closed = False
        self.gone = False  # the peer disconnected; no close frame to send
        self.counted = False
        self.tokens = float(hub.limits.burst)
        self.refilled = time.monotonic()

    def send(self, message: dict):
        if self.closed:
            return
        if self.outbox.qsize() >= self.hub.limits.outbox + self.replayed:
            # A slow reader loses its socket, not its messages: they stay pending for resume.
            self.close(4503, "slow consumer")
            return
        self.outbox.put_nowait(json.dumps(message, separators=(",", ":")))

    def close(self, code: int, reason: str):
        if self.closed:
            return
        self.closed = True
        while not self.outbox.empty():
            self.outbox.get_nowait()
        self.outbox.put_nowait((code, reason))

    def take_token(self) -> bool:
        now = time.monotonic()
        limits = self.hub.limits
        self.tokens = min(limits.burst, self.tokens + (now - self.refilled) * limits.rate_per_s)
        self.refilled = now
        if self.tokens < 1:
            return False
        self.tokens -= 1
        return True

    async def write(self):
        while True:
            item = await self.outbox.get()
            if isinstance(item, tuple):
                with suppress(Exception):
                    await self.websocket.close(*item)
                return
            await self.transmit(item)

    async def transmit(self, text: str):
        await self.websocket.send_text(text)

    def admit_frame(self, text: str) -> str | None:
        """Apply the per-frame limits shared by both transports."""
        if len(text.encode()) > self.hub.limits.frame_bytes:
            self.close(4413, "frame too large")
            return None
        if not self.take_token():
            self.close(4429, "rate limit")
            return None
        return text

    async def receive_text(self, timeout: float) -> str | None:
        """The next text frame, or None after a disconnect or a protocol close."""
        try:
            message = await asyncio.wait_for(self.websocket.receive(), timeout)
        except asyncio.TimeoutError:
            self.close(4408, "idle")
            return None
        if message["type"] == "websocket.disconnect":
            self.closed = self.gone = True
            return None
        text = message.get("text")
        if text is None:
            self.close(4400, "text frames only")
            return None
        return self.admit_frame(text)

    async def read(self, authenticate):
        limits = self.hub.limits
        hello = parse(await self.receive_text(limits.hello_s))
        token = hello.get("session") if hello and hello.get("t") == "hello" else None
        session = await authenticate(token) if isinstance(token, str) and len(token) <= 256 else None
        if self.closed:
            return
        if not session:
            self.close(4401, "launch session required")
            return
        self.session = {"id": str(session["id"]), "user_id": str(session["user_id"])}
        if not self.hub.add_socket(self):
            self.close(4429, "too many sockets")
            return
        self.send({"t": "hello", "limits": {
            "payload_bytes": limits.payload_bytes, "rate_per_s": limits.rate_per_s, "burst": limits.burst,
            "idle_s": limits.idle_s, "grace_s": limits.grace_s, "capacity_max": limits.capacity_max}})
        while not self.closed:
            text = await self.receive_text(limits.idle_s)
            if text is None:
                return
            message = parse(text)
            if message is None:
                self.close(4400, "invalid envelope")
                return
            self.hub.handle(self, message)

    async def run(self, authenticate):
        writer = asyncio.create_task(self.write())
        reader = asyncio.create_task(self.read(authenticate))
        failed = False
        try:
            await asyncio.wait({reader, writer}, return_when=asyncio.FIRST_COMPLETED)
            failed = reader.done() and not reader.cancelled() and reader.exception() is not None
            if not self.gone and not writer.done():
                # No-op when a protocol close is already queued.
                if failed:
                    self.close(1011, "server error")
                else:
                    self.close(1000, "")
                # Give the close frame a moment; a stalled peer must not hold the task.
                await asyncio.wait({writer}, timeout=2)
        finally:
            for task in (reader, writer):
                task.cancel()
            self.closed = True
            self.hub.detach(self)
        if failed:
            reader.result()  # re-raise so the server logs it, e.g. a failed session lookup


class StreamConnection(Connection):
    """The same protocol over a byte stream, for a Flash Socket behind Ruffle's socketProxy.

    Ruffle delivers each flush as one binary WebSocket message and hands the movie
    each message as it arrives, so boundaries mean nothing in either direction.
    Every envelope is a frame: a uint32 big-endian length N, then N bytes of UTF-8
    JSON. Limits count frames exactly as the text socket counts text messages.
    """

    def __init__(self, hub: "RoomHub", websocket: WebSocket):
        super().__init__(hub, websocket)
        self.buffer = bytearray()

    async def transmit(self, text: str):
        body = text.encode()
        await self.websocket.send_bytes(len(body).to_bytes(4, "big") + body)

    def close(self, code: int, reason: str):
        # AS3 sees a close but never its code, so the last frame says why.
        if self.closed:
            return
        super().close(code, reason)  # empties the outbox and queues the close itself
        close = self.outbox.get_nowait()
        self.outbox.put_nowait(json.dumps({"t": "close", "code": code, "reason": reason}, separators=(",", ":")))
        self.outbox.put_nowait(close)

    async def receive_text(self, timeout: float) -> str | None:
        """The next complete frame. The timeout covers the whole frame, so a client
        cannot hold a partial frame open by trickling bytes."""
        deadline = time.monotonic() + timeout
        while True:
            if len(self.buffer) >= 4:
                size = int.from_bytes(self.buffer[:4], "big")
                if size == 0 or size > self.hub.limits.frame_bytes:
                    self.close(4413 if size else 4400, "frame too large" if size else "empty frame")
                    return None
                if len(self.buffer) >= 4 + size:
                    body = bytes(self.buffer[4:4 + size])
                    del self.buffer[:4 + size]
                    try:
                        text = body.decode()
                    except UnicodeDecodeError:
                        self.close(4400, "invalid envelope")
                        return None
                    return self.admit_frame(text)
            try:
                message = await asyncio.wait_for(self.websocket.receive(), max(0.0, deadline - time.monotonic()))
            except asyncio.TimeoutError:
                self.close(4408, "idle")
                return None
            if message["type"] == "websocket.disconnect":
                self.closed = self.gone = True
                return None
            data = message.get("bytes")
            if data is None:
                self.close(4400, "binary frames only")
                return None
            self.buffer += data
            if not self._complete() and not self.take_token():
                # A message that completes no frame still costs a token, so fragments cannot flood.
                self.close(4429, "rate limit")
                return None

    def _complete(self) -> bool:
        return len(self.buffer) >= 4 and len(self.buffer) >= 4 + int.from_bytes(self.buffer[:4], "big")


def parse(text: str | None) -> dict | None:
    if text is None:
        return None
    try:
        message = json.loads(text)
    except ValueError:
        return None
    return message if isinstance(message, dict) and isinstance(message.get("t"), str) else None


LOSSES = frozenset({"topout", "ko", "quit"})
QUIT = {"k": "end", "reason": "quit"}
WON = {"k": "end", "reason": "won"}


def whole(end: dict, key: str) -> int:
    value = end.get(key)
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (int, float)) and math.isfinite(value):
        return int(value)
    return 0


def judge(mine: dict, theirs: dict) -> str:
    mine_lost, theirs_lost = mine.get("reason") in LOSSES, theirs.get("reason") in LOSSES
    if mine_lost and theirs_lost:
        fell, they_fell = whole(mine, "t"), whole(theirs, "t")
        return "draw" if fell == they_fell else "lose" if fell < they_fell else "win"
    if mine_lost:
        return "lose"
    if theirs_lost:
        return "win"
    for key, higher_wins in (("kod", False), ("sent", True), ("height", False)):
        ours, others = whole(mine, key), whole(theirs, key)
        if ours != others:
            return "win" if (ours > others) == higher_wins else "lose"
    return "draw"


def recordable(user_id: str, opponent_id: str) -> bool:
    return user_id != opponent_id and not any(user.startswith(guest.PREFIX) for user in (user_id, opponent_id))


MatchResult = Callable[[str, str, str], None]


class RoomHub:
    def __init__(self, limits: Limits | None = None, on_result: MatchResult | None = None):
        self.limits = limits or Limits()
        self.on_result = on_result
        self.rooms: dict[str, Room] = {}
        self.sockets: dict[str, int] = {}

    # Socket lifecycle

    def add_socket(self, conn: Connection) -> bool:
        user = conn.session["user_id"]
        if self.sockets.get(user, 0) >= self.limits.sockets_per_user:
            return False
        self.sockets[user] = self.sockets.get(user, 0) + 1
        conn.counted = True
        return True

    def detach(self, conn: Connection):
        if conn.counted:
            conn.counted = False
            user = conn.session["user_id"]
            self.sockets[user] -= 1
            if not self.sockets[user]:
                del self.sockets[user]
        member, room = conn.member, conn.room
        conn.member = conn.room = None
        if not member or member.socket is not conn:
            return
        member.socket = None
        member.ready = False
        member.expiry = asyncio.get_running_loop().call_later(
            self.limits.grace_s, self._expire, room, member)
        self._broadcast_state(room)

    def held(self, user_id: str) -> str | None:
        seats = [(member.expiry.when(), room) for room in self.rooms.values() for member in room.members.values()
                 if member.user_id == user_id and member.socket is None and member.expiry]
        if not seats:
            return None
        _, room = max(seats, key=lambda seat: seat[0])
        return f"{room.id}.{room.invite}"

    def _expire(self, room: Room, member: Member):
        if member.socket is None and room.members.get(member.id) is member:
            self._remove(room, member)

    # Dispatch

    def handle(self, conn: Connection, message: dict):
        if message["t"] == "ping":
            conn.send({"t": "pong"})
            return
        handler = {
            "room.create": self._create, "room.join": self._join, "room.ready": self._ready,
            "room.leave": self._leave, "room.state": self._state, "room.send": self._send,
            "ack": self._ack,
        }.get(message["t"])
        if handler is None:
            conn.close(4400, "unknown message type")
            return
        op = message.get("id")
        op = op if isinstance(op, str) and len(op) <= 64 else None
        try:
            handler(conn, message, op)
        except RoomError as error:
            conn.send({"t": "error", "id": op, "code": error.code, **error.detail})

    def _member(self, conn: Connection) -> tuple[Room, Member]:
        if not conn.member:
            raise RoomError("not_member")
        return conn.room, conn.member

    def _check_user_rooms(self, user_id: str):
        count = sum(1 for room in self.rooms.values()
                    for member in room.members.values() if member.user_id == user_id)
        if count >= self.limits.rooms_per_user:
            raise RoomError("too_many_rooms")

    def _create(self, conn: Connection, message: dict, op: str | None):
        if conn.member:
            raise RoomError("already_in_room")
        capacity = message.get("capacity", 2)
        if type(capacity) is not int or not 2 <= capacity <= self.limits.capacity_max:
            raise RoomError("bad_request")
        if len(self.rooms) >= self.limits.rooms:
            raise RoomError("busy")
        self._check_user_rooms(conn.session["user_id"])
        room = Room(id=secrets.token_urlsafe(9), invite=secrets.token_urlsafe(18), capacity=capacity)
        self.rooms[room.id] = room
        self._admit(conn, room, op)

    def _join(self, conn: Connection, message: dict, op: str | None):
        room = self.rooms.get(message.get("room")) if isinstance(message.get("room"), str) else None
        invite = message.get("invite")
        # One error for a missing room and a wrong invite, so room ids reveal nothing.
        if not room or not isinstance(invite, str) or not hmac.compare_digest(invite.encode(), room.invite.encode()):
            raise RoomError("not_found")
        existing = self._seat_for(room, conn.session)
        if conn.member and conn.member is not existing:
            raise RoomError("already_in_room")
        if existing:
            self._attach(conn, room, existing, op)
            return
        if len(room.members) >= room.capacity:
            raise RoomError("room_full")
        self._check_user_rooms(conn.session["user_id"])
        self._admit(conn, room, op)

    @staticmethod
    def _seat_for(room: Room, session: dict) -> Member | None:
        """The seat this launch, or this player from a reopened page, already holds.

        A reload or a new tab is a new launch session, so a seat is also the user's:
        first one whose socket dropped (held for the grace period), then, in a full
        room, one still open, whose older socket was not yet seen to close."""
        members = list(room.members.values())
        mine = [m for m in members if m.user_id == session["user_id"]]
        seat = (next((m for m in members if m.session_id == session["id"]), None)
                or next((m for m in mine if m.socket is None), None)
                or (mine[0] if mine and len(members) >= room.capacity else None))
        if seat:
            seat.session_id = session["id"]
        return seat

    def _admit(self, conn: Connection, room: Room, op: str | None):
        member = Member(id=secrets.token_urlsafe(6), session_id=conn.session["id"],
                        user_id=conn.session["user_id"])
        room.members[member.id] = member
        self._attach(conn, room, member, op)

    def _attach(self, conn: Connection, room: Room, member: Member, op: str | None):
        if member.expiry:
            member.expiry.cancel()
            member.expiry = None
        previous = member.socket
        if previous and previous is not conn:
            previous.member = previous.room = None
            previous.close(4409, "replaced by a newer connection")
        member.socket = conn
        conn.room, conn.member = room, member
        conn.replayed = sum(map(len, member.pending.values())) + len(room.snapshots)
        conn.send({"t": "room.joined", "id": op, "room": room.id, "invite": room.invite,
                   "you": member.id, "sent": member.sent})
        # Resume: everything unacknowledged, then the latest snapshot of each sender.
        for sender, queued in member.pending.items():
            for seq, data in queued:
                conn.send({"t": "room.message", "from": sender, "seq": seq, "data": data})
        for (sender, key), data in room.snapshots.items():
            if sender != member.id:
                conn.send({"t": "room.message", "from": sender, "snapshot": key, "data": data})
        self._broadcast_state(room)

    def _ready(self, conn: Connection, message: dict, op: str | None):
        room, member = self._member(conn)
        member.ready = message.get("ready", True) is True
        if member.ready:
            self._end(room, member.id, QUIT)
        self._broadcast_state(room)
        members = room.members.values()
        if len(room.members) == room.capacity and all(m.ready and m.socket for m in members):
            room.match += 1
            room.players = {m.id: m.user_id for m in members} if room.capacity == 2 else {}
            room.ends = {}
            room.decided = not room.players
            seed = secrets.randbits(31)
            for each in members:
                each.ready = False
                each.socket.send({"t": "room.start", "match": room.match, "seed": seed})
            self._broadcast_state(room)

    def _leave(self, conn: Connection, message: dict, op: str | None):
        room, member = self._member(conn)
        conn.room = conn.member = None
        member.socket = None
        self._remove(room, member)
        conn.send({"t": "room.left", "id": op, "room": room.id})

    def _state(self, conn: Connection, message: dict, op: str | None):
        room, member = self._member(conn)
        conn.send({**self._state_for(room, member), "id": op})

    def _send(self, conn: Connection, message: dict, op: str | None):
        room, member = self._member(conn)
        data = message.get("data")
        if not isinstance(data, str):
            raise RoomError("bad_request")
        try:
            size = len(base64.b64decode(data, validate=True))
        except (binascii.Error, ValueError):
            raise RoomError("bad_request") from None
        if size > self.limits.payload_bytes:
            raise RoomError("payload_too_large", limit=self.limits.payload_bytes)
        others = [m for m in room.members.values() if m is not member]
        if "snapshot" in message:
            key = message["snapshot"]
            if not isinstance(key, str) or not 0 < len(key) <= 32:
                raise RoomError("bad_request")
            mine = sum(1 for sender, _ in room.snapshots if sender == member.id)
            if (member.id, key) not in room.snapshots and mine >= self.limits.snapshot_keys:
                raise RoomError("too_many_snapshots")
            room.snapshots[(member.id, key)] = data
            for other in others:
                if other.socket:
                    other.socket.send({"t": "room.message", "from": member.id, "snapshot": key, "data": data})
            return
        seq = message.get("seq")
        if type(seq) is not int or seq < 1:
            raise RoomError("bad_request")
        if seq <= member.sent:
            conn.send({"t": "ack", "seq": member.sent})  # duplicate: acknowledge, never relay twice
            return
        if seq != member.sent + 1:
            raise RoomError("seq_gap", expected=member.sent + 1)
        member.sent = seq
        for other in others:
            other.pending.setdefault(member.id, deque()).append((seq, data))
            other.pending_count += 1
            if other.pending_count > self.limits.pending_messages:
                self._drop(room, other)
            elif other.socket:
                other.socket.send({"t": "room.message", "from": member.id, "seq": seq, "data": data})
        conn.send({"t": "ack", "seq": seq})
        self._observe(room, member, data)

    def _ack(self, conn: Connection, message: dict, op: str | None):
        _, member = self._member(conn)
        seq = message.get("seq")
        queued = member.pending.get(message.get("from")) if isinstance(message.get("from"), str) else None
        if type(seq) is not int or queued is None:
            return
        while queued and queued[0][0] <= seq:
            queued.popleft()
            member.pending_count -= 1

    def _observe(self, room: Room, member: Member, data: str):
        if room.decided or member.id not in room.players or member.id in room.ends:
            return
        try:
            message = json.loads(base64.b64decode(data))
        except (ValueError, RecursionError):
            return
        if (isinstance(message, dict) and message.get("k") == "end"
                and not isinstance(message.get("m"), bool) and message.get("m") == room.match):
            self._end(room, member.id, message)

    def _end(self, room: Room, member_id: str, end: dict):
        if room.decided or member_id not in room.players or member_id in room.ends:
            return
        room.ends[member_id] = end
        if len(room.ends) == len(room.players):
            self._decide(room)

    def _forfeit(self, room: Room, member: Member):
        if room.decided or member.id not in room.players:
            return
        room.ends.setdefault(member.id, QUIT)
        for other in room.players:
            room.ends.setdefault(other, WON)
        self._decide(room)

    def _decide(self, room: Room):
        room.decided = True
        (first, first_user), (second, second_user) = room.players.items()
        outcome = judge(room.ends[first], room.ends[second])
        if self.on_result and recordable(first_user, second_user):
            self.on_result(first_user, second_user, outcome)

    # Membership changes

    def _drop(self, room: Room, member: Member):
        """A member that cannot keep up would break the reliable stream; remove it."""
        socket = member.socket
        member.socket = None
        self._remove(room, member)
        if socket:
            socket.room = socket.member = None
            socket.close(4503, "too far behind")

    def _remove(self, room: Room, member: Member):
        self._forfeit(room, member)
        if member.expiry:
            member.expiry.cancel()
        room.members.pop(member.id, None)
        for key in [key for key in room.snapshots if key[0] == member.id]:
            del room.snapshots[key]
        if not room.members:
            self.rooms.pop(room.id, None)
        else:
            self._broadcast_state(room)

    def _state_for(self, room: Room, member: Member) -> dict:
        return {"t": "room.state", "room": room.id, "capacity": room.capacity, "match": room.match,
                "you": member.id, "members": [
                    {"id": m.id, "ready": m.ready, "connected": m.socket is not None}
                    for m in room.members.values()]}

    def _broadcast_state(self, room: Room):
        for member in room.members.values():
            if member.socket:
                member.socket.send(self._state_for(room, member))


def match_recorder(client) -> MatchResult:
    def record(user_id: str, opponent_id: str, outcome: str):
        work = asyncio.get_running_loop().run_in_executor(
            None, Store(client).record_match, user_id, opponent_id, outcome)
        work.add_done_callback(report_record_failure)
    return record


def report_record_failure(work: asyncio.Future):
    if not work.cancelled() and (error := work.exception()):
        logger.error("Arcade room match was not recorded", exc_info=error)


def sessions(websocket: WebSocket) -> Store:
    return Store(websocket.app.state.mcp_supabase)


def launch_keys(conn: HTTPConnection) -> list[bytes]:
    """The wire keys of the active package and of each other version in memory, since a launch keeps the version it
    started with. A movie's hello carries its launch capability encrypted, exactly as it sends it to the game API."""
    from .routes import local_package  # routes imports this module
    packages = getattr(conn.app.state, "arcade_packages", None)
    if local := local_package():
        bundles = [local]
    else:
        bundles = [packages.current(), *reversed(list(getattr(packages, "loaded", {}).values()))] if packages else []
    return list(dict.fromkeys(bundle.manifest["wire_key"].encode() for bundle in bundles if bundle))


def pinned_keys(conn: HTTPConnection, version: str | None) -> list[bytes]:
    """The wire key of the version a launch names, which this process may not have loaded since it started."""
    packages = getattr(conn.app.state, "arcade_packages", None)
    bundle = packages.version(version) if packages and version else None
    return [bundle.manifest["wire_key"].encode()] if bundle else []


def launch_session(state: Store, keys: list[bytes], token: str) -> dict | None:
    """The session of a launch capability, plain or as a movie sends it."""
    if session := state.session(token):
        return session
    for key in keys:
        try:
            plain = wire.decrypt(token, key)
        except (ValueError, UnicodeError):
            continue
        # A wrong key can still give text by chance, so the next one gets its turn.
        if session := state.session(plain):
            return session
    return None


async def serve(websocket: WebSocket, kind: type[Connection], authenticate):
    hub = getattr(websocket.app.state, "arcade_rooms", None)
    if hub is None:
        await websocket.close(4404)  # before accept: the handshake is refused
        return
    await websocket.accept()
    await kind(hub, websocket).run(authenticate)


@router.get("/rooms/held")
async def held_room(request: Request, user=Depends(current_user)):
    if live := rooms_worker.live_worker(request.app):
        return {"room": await rooms_worker.held_seat(live, str(user.id))}
    hub = getattr(request.app.state, "arcade_rooms", None)
    return {"room": hub.held(str(user.id)) if hub else None}


@router.websocket("/rooms/socket")
async def room_socket(websocket: WebSocket, state=Depends(sessions)):
    async def authenticate(token: str):
        # The launch capability, never the Commons bearer, identifies the member.
        return await run_in_threadpool(state.session, token)

    await serve(websocket, Connection, authenticate)


@router.websocket("/rooms/stream")
async def room_stream(websocket: WebSocket, state=Depends(sessions), keys=Depends(launch_keys)):
    """Length-prefixed frames for a Flash Socket; the same hub, rooms and limits."""
    async def authenticate(token: str):
        return await run_in_threadpool(launch_session, state, keys, token)

    await serve(websocket, StreamConnection, authenticate)
