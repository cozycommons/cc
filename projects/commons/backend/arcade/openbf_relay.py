from __future__ import annotations

import asyncio
import json
from collections import deque
from contextlib import suppress
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, Depends, WebSocket
from fastapi.requests import HTTPConnection

from .budget import Budget
from .mw3_rooms import CODE_PREFIX as MW3_CODE_PREFIX, mw3_hub
from .openbf_rooms import (
    HOST_PEER_ID,
    MAX_DATAGRAM_BYTES,
    ROOM_CODE_RE,
    OpenbfRoomHub,
    RelaySeat,
    openbf_hub,
    verify_relay_ticket,
)

PEER_ID_BYTES = 2
CLOSE_WAIT_S = 2.0
CLOSE_CODES = {"host_left": 4410, "closed_by_host": 4410, "kicked": 4403, "banned": 4403, "left": 1000, "timeout": 4408}


@dataclass(frozen=True)
class RelayLimits:
    datagram_bytes: int = MAX_DATAGRAM_BYTES
    queue: int = 128
    control_frame_bytes: int = 4096
    hello_s: float = 5.0
    idle_s: float = 60.0
    grace_slack_s: float = 0.05
    control_queue: int = 64
    controls_per_s: float = 20.0
    control_burst: int = 40
    max_control_drops: int = 100
    # Longer than the 15 s after which a game itself gives up on a silent peer.
    write_timeout_s: float = 25.0


class Peer:
    def __init__(self, websocket: Any, code: str, user_id: str, seat: RelaySeat, limits: RelayLimits):
        self.websocket = websocket
        self.code = code
        self.user_id = user_id
        self.peer_id = seat.peer_id
        self.is_host = seat.is_host
        self.name = seat.name
        self.limits = limits
        self.control: deque[str] = deque()
        self.datagrams: deque[bytes] = deque(maxlen=limits.queue)
        self.dropped = 0
        self.control_budget = Budget(limits.controls_per_s, limits.control_burst)
        self.control_dropped = 0
        self.closing: tuple[int, str] | None = None
        self.warned_peer = False
        self.wake = asyncio.Event()

    def send_control(self, message: dict[str, Any]) -> None:
        if self.closing is not None:
            return
        if len(self.control) >= self.limits.control_queue:
            self.control.clear()
            self.close(4429, "control queue overflow")
            return
        self.control.append(json.dumps(message, separators=(",", ":")))
        self.wake.set()

    def send_datagram(self, frame: bytes) -> None:
        if self.closing is not None:
            return
        if len(self.datagrams) == self.datagrams.maxlen:
            self.dropped += 1
        self.datagrams.append(frame)
        self.wake.set()

    def close(self, code: int, reason: str) -> None:
        if self.closing is not None:
            return
        self.closing = (code, reason)
        self.datagrams.clear()
        self.wake.set()

    async def write(self) -> None:
        while True:
            await self.wake.wait()
            self.wake.clear()
            while self.control or self.datagrams:
                if self.control:
                    sending = self.websocket.send_text(self.control.popleft())
                elif self.closing is None:
                    sending = self.websocket.send_bytes(self.datagrams.popleft())
                else:
                    self.datagrams.clear()
                    continue
                try:
                    await asyncio.wait_for(sending, self.limits.write_timeout_s)
                except asyncio.TimeoutError:
                    self.control.clear()
                    self.close(4408, "write timeout")
            if self.closing is not None:
                with suppress(Exception):
                    await asyncio.wait_for(self.websocket.close(*self.closing), CLOSE_WAIT_S)
                return


class OpenbfRelay:
    def __init__(self, hub: OpenbfRoomHub, limits: RelayLimits | None = None):
        self.hub = hub
        self.limits = limits or RelayLimits()
        self.rooms: dict[str, dict[int, Peer]] = {}
        hub.relay = self

    def room_closed(self, code: str, reason: str) -> None:
        for peer in self.rooms.pop(code, {}).values():
            peer.send_control({"t": "closed", "reason": reason})
            peer.close(CLOSE_CODES.get(reason, 4410), reason)

    def member_removed(self, code: str, peer_id: int, reason: str) -> None:
        peers = self.rooms.get(code, {})
        peer = peers.pop(peer_id, None)
        if peer is None:
            return
        peer.send_control({"t": "closed", "reason": reason})
        peer.close(CLOSE_CODES.get(reason, 4403), reason)
        self._broadcast(code, {"t": "left", "peer_id": peer_id, "reason": reason})

    def match_started(self, code: str, message: dict[str, Any]) -> None:
        self._broadcast(code, message)

    def _broadcast(self, code: str, message: dict[str, Any], *, skip: Peer | None = None) -> None:
        for peer in list(self.rooms.get(code, {}).values()):
            if peer is not skip:
                peer.send_control(message)

    def route(self, sender: Peer, data: bytes) -> None:
        if len(data) < PEER_ID_BYTES:
            sender.close(4400, "datagram missing peer id")
            return
        if len(data) - PEER_ID_BYTES > self.limits.datagram_bytes:
            sender.close(4413, "datagram too large")
            return
        destination = int.from_bytes(data[:PEER_ID_BYTES], "big")
        if not sender.is_host and destination != HOST_PEER_ID:
            if not sender.warned_peer:
                sender.warned_peer = True
                sender.send_control({"t": "error", "code": "guest_to_guest", "detail": "Guests may only send to the host (peer 0)."})
            return
        if sender.is_host and destination == HOST_PEER_ID:
            return
        target = self.rooms.get(sender.code, {}).get(destination)
        if target is not None:
            target.send_datagram(sender.peer_id.to_bytes(PEER_ID_BYTES, "big") + data[PEER_ID_BYTES:])

    async def _hello(self, websocket: WebSocket, code: str) -> Peer | None:
        try:
            message = await asyncio.wait_for(websocket.receive(), self.limits.hello_s)
        except asyncio.TimeoutError:
            await websocket.close(4408, "hello timeout")
            return None
        if message["type"] == "websocket.disconnect":
            return None
        text = message.get("text")
        hello = _parse(text) if isinstance(text, str) and len(text) <= self.limits.control_frame_bytes else None
        claims = verify_relay_ticket(hello.get("ticket")) if hello and hello.get("t") == "hello" else None
        if claims is None or claims["room"] != code:
            await websocket.close(4401, "relay ticket required")
            return None
        room = self.hub.rooms.get(code)
        if room is not None and self.hub.on_wt_relay(room):
            await websocket.close(4401, "Reload the page to join")
            return None
        seat = self.hub.relay_attach(code, claims["user_id"])
        if seat is None:
            await websocket.close(4404, "not a member of this room")
            return None
        return Peer(websocket, code, claims["user_id"], seat, self.limits)

    def _register(self, peer: Peer) -> None:
        peers = self.rooms.setdefault(peer.code, {})
        previous = peers.get(peer.peer_id)
        if previous is not None:
            previous.send_control({"t": "closed", "reason": "replaced"})
            previous.close(4409, "replaced by a newer connection")
        peers[peer.peer_id] = peer
        peer.send_control({
            "t": "hello",
            "room": peer.code,
            "peer_id": peer.peer_id,
            "host": peer.is_host,
            "host_peer_id": HOST_PEER_ID,
            "peers": [
                {"peer_id": seat.peer_id, "name": seat.name, "host": seat.is_host}
                for seat in self.hub.peers(peer.code)
                if seat.peer_id != peer.peer_id
            ],
            "limits": {"datagram_bytes": self.limits.datagram_bytes, "queue": self.limits.queue, "idle_s": self.limits.idle_s},
        })
        self._broadcast(peer.code, {"t": "joined", "peer_id": peer.peer_id, "name": peer.name, "host": peer.is_host}, skip=peer)

    def _unregister(self, peer: Peer) -> None:
        peers = self.rooms.get(peer.code)
        if peers is None or peers.get(peer.peer_id) is not peer:
            return
        del peers[peer.peer_id]
        if not peers:
            del self.rooms[peer.code]
        self.hub.relay_detach(peer.code, peer.user_id)
        self._broadcast(peer.code, {"t": "left", "peer_id": peer.peer_id, "reason": "disconnected"})
        if peer.is_host:
            asyncio.get_running_loop().call_later(self.hub.host_grace_s + self.limits.grace_slack_s, self.hub.sweep)

    async def _read(self, peer: Peer) -> None:
        while peer.closing is None:
            try:
                message = await asyncio.wait_for(peer.websocket.receive(), self.limits.idle_s)
            except asyncio.TimeoutError:
                peer.close(4408, "idle")
                return
            if message["type"] == "websocket.disconnect":
                return
            data = message.get("bytes")
            if data is not None:
                self.route(peer, data)
                continue
            if not peer.control_budget.take():
                peer.control_dropped += 1
                if peer.control_dropped > self.limits.max_control_drops:
                    peer.close(4429, "control rate limit exceeded")
                continue
            text = message.get("text")
            control = _parse(text) if isinstance(text, str) and len(text) <= self.limits.control_frame_bytes else None
            if control is None:
                peer.close(4400, "invalid control frame")
                return
            self._control(peer, control)

    def _control(self, peer: Peer, message: dict[str, Any]) -> None:
        kind = message["t"]
        if kind == "ping":
            peer.send_control({"t": "pong"})
        elif kind == "start" and peer.is_host:
            self.hub.start(peer.code, user_id=peer.user_id)
        else:
            peer.send_control({"t": "error", "code": "unknown_message", "detail": kind[:32]})

    async def serve(self, websocket: WebSocket, code: str) -> None:
        peer = await self._hello(websocket, code)
        if peer is None:
            return
        self._register(peer)
        writer = asyncio.create_task(peer.write())
        reader = asyncio.create_task(self._read(peer))
        try:
            await asyncio.wait({reader, writer}, return_when=asyncio.FIRST_COMPLETED)
            if not writer.done():
                peer.close(1000, "")
                await asyncio.wait({writer}, timeout=2)
        finally:
            for task in (reader, writer):
                task.cancel()
                if task.done() and not task.cancelled():
                    task.exception()
            self._unregister(peer)


def _parse(text: str | None) -> dict[str, Any] | None:
    if text is None:
        return None
    try:
        message = json.loads(text)
    except ValueError:
        return None
    return message if isinstance(message, dict) and isinstance(message.get("t"), str) else None


def openbf_relay(conn: HTTPConnection, code: str) -> OpenbfRelay:
    hub = (mw3_hub if code.startswith(MW3_CODE_PREFIX) else openbf_hub)(conn)
    return hub.relay if isinstance(hub.relay, OpenbfRelay) else OpenbfRelay(hub)


router = APIRouter()


@router.websocket("/relay/{code}")
async def relay_socket(websocket: WebSocket, code: str, relay: OpenbfRelay = Depends(openbf_relay)):
    if not ROOM_CODE_RE.fullmatch(code):
        await websocket.close(4404)
        return
    await websocket.accept()
    await relay.serve(websocket, code)
