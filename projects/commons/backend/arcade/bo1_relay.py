from __future__ import annotations

import asyncio
import json
import struct
import time
from collections import deque
from contextlib import suppress
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, Depends, WebSocket

from .bo1_rooms import (
    FRAME_HEADER_BYTES,
    MAX_DATAGRAM_BYTES,
    ROOM_CODE_RE,
    Bo1RelaySeat,
    Bo1RoomHub,
    bo1_hub,
    is_broadcast_ip,
    verify_bo1_relay_ticket,
)
from .budget import Budget

HEADER_STRUCT = struct.Struct("!IIHH")
CLOSE_WAIT_S = 2.0
CLOSE_CODES = {
    "host_left": 4410,
    "closed_by_host": 4410,
    "expired": 4410,
    "kicked": 4403,
    "banned": 4403,
    "left": 1000,
    "timeout": 4408,
}


def encode_frame(src_ip: int, dst_ip: int, src_port: int, dst_port: int, payload: bytes = b"") -> bytes:
    """Encode a 12-byte big-endian Cozy System Link datagram frame."""
    return HEADER_STRUCT.pack(src_ip, dst_ip, src_port, dst_port) + payload


def decode_frame(frame: bytes) -> tuple[int, int, int, int, bytes] | None:
    """Decode a 12-byte big-endian Cozy System Link datagram frame."""
    if len(frame) < FRAME_HEADER_BYTES:
        return None
    src_ip, dst_ip, src_port, dst_port = HEADER_STRUCT.unpack_from(frame, 0)
    return src_ip, dst_ip, src_port, dst_port, frame[FRAME_HEADER_BYTES:]


@dataclass(frozen=True)
class Bo1RelayLimits:
    datagram_bytes: int = MAX_DATAGRAM_BYTES
    queue: int = 256
    control_frame_bytes: int = 4096
    grace_slack_s: float = 0.05
    max_datagrams_per_sec: float = 500.0
    datagram_burst: float = 1000.0
    max_rate_limit_drops: int = 2000
    control_queue: int = 64
    controls_per_s: float = 20.0
    control_burst: int = 40
    max_control_drops: int = 100
    # Per-peer idle read timeout; live clients stay connected via datagrams or {"type":"ping"} keepalives.
    idle_s: float = 60.0
    # Longer than the 15 s after which a game itself gives up on a silent peer.
    write_timeout_s: float = 25.0


class Bo1Peer:
    def __init__(self, websocket: Any, code: str, seat: Bo1RelaySeat, limits: Bo1RelayLimits):
        self.websocket = websocket
        self.code = code
        self.user_id = seat.user_id
        self.ip = seat.ip
        self.ip_bytes = struct.pack("!I", seat.ip)
        self.ip_text = seat.ip_text
        self.is_host = seat.is_host
        self.name = seat.name
        self.limits = limits
        self.control: deque[str] = deque()
        self.datagrams: deque[bytes] = deque(maxlen=limits.queue)
        self.dropped = 0
        self.rate_limited = 0
        self.control_budget = Budget(limits.controls_per_s, limits.control_burst)
        self.control_dropped = 0
        self._tokens = limits.datagram_burst
        self._last_refill = time.monotonic()
        self.closing: tuple[int, str] | None = None
        self.wake = asyncio.Event()

    def allow_datagram(self, now: float | None = None) -> bool:
        t = time.monotonic() if now is None else now
        elapsed = max(0.0, t - self._last_refill)
        self._last_refill = t
        self._tokens = min(
            self.limits.datagram_burst,
            self._tokens + elapsed * self.limits.max_datagrams_per_sec,
        )
        if self._tokens >= 1.0:
            self._tokens -= 1.0
            return True
        self.rate_limited += 1
        return False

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


class Bo1Relay:
    """12-byte Cozy System Link WebSocket star relay (10.36.0.0/24)."""

    def __init__(self, hub: Bo1RoomHub, limits: Bo1RelayLimits | None = None):
        self.hub = hub
        self.limits = limits or Bo1RelayLimits()
        self.rooms: dict[str, dict[str, Bo1Peer]] = {}
        self.rooms_by_ip: dict[str, dict[int, Bo1Peer]] = {}
        self.stats: dict[str, int] = {
            "frames": 0,
            "broadcasts": 0,
            "unicasts": 0,
            "rejected_short": 0,
            "rejected_oversized": 0,
            "rate_limited": 0,
        }
        hub.relay = self

    def peer_count(self, code: str) -> int:
        return len(self.rooms.get(code, {}))

    def room_closed(self, code: str, reason: str) -> None:
        self.rooms_by_ip.pop(code, None)
        for peer in self.rooms.pop(code, {}).values():
            peer.send_control({"type": "closed", "reason": reason})
            peer.close(CLOSE_CODES.get(reason, 4410), reason)

    def member_removed(self, code: str, user_id: str, reason: str) -> None:
        peers = self.rooms.get(code)
        if not peers:
            return
        peer = peers.pop(user_id, None)
        if peer is None:
            return
        by_ip = self.rooms_by_ip.get(code)
        if by_ip is not None and by_ip.get(peer.ip) is peer:
            del by_ip[peer.ip]
            if not by_ip:
                self.rooms_by_ip.pop(code, None)
        if not peers:
            self.rooms.pop(code, None)
        peer.send_control({"type": "closed", "reason": reason})
        peer.close(CLOSE_CODES.get(reason, 4403), reason)

    def route(self, sender: Bo1Peer, data: bytes) -> None:
        if len(data) < FRAME_HEADER_BYTES:
            self.stats["rejected_short"] += 1
            sender.close(4400, "frame shorter than 12-byte header")
            return
        if len(data) - FRAME_HEADER_BYTES > self.limits.datagram_bytes:
            self.stats["rejected_oversized"] += 1
            sender.close(4413, "datagram too large")
            return
        if not sender.allow_datagram():
            self.stats["rate_limited"] += 1
            if sender.rate_limited > self.limits.max_rate_limit_drops:
                sender.close(4429, "rate limit exceeded")
            return
        dst_ip = int.from_bytes(data[4:8], "big")
        stamped = sender.ip_bytes + data[4:]
        self.stats["frames"] += 1
        if is_broadcast_ip(dst_ip):
            self.stats["broadcasts"] += 1
            for other in list(self.rooms.get(sender.code, {}).values()):
                if other is not sender:
                    other.send_datagram(stamped)
            return
        if dst_ip == sender.ip:
            return
        self.stats["unicasts"] += 1
        target = self.rooms_by_ip.get(sender.code, {}).get(dst_ip)
        if target is not None and target is not sender:
            target.send_datagram(stamped)

    async def _authenticate(self, websocket: WebSocket, code: str) -> Bo1Peer | None:
        ticket = websocket.query_params.get("ticket")
        claims = verify_bo1_relay_ticket(ticket)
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

    def _register(self, peer: Bo1Peer) -> None:
        peers = self.rooms.setdefault(peer.code, {})
        by_ip = self.rooms_by_ip.setdefault(peer.code, {})
        previous = peers.get(peer.user_id)
        if previous is not None:
            if by_ip.get(previous.ip) is previous:
                del by_ip[previous.ip]
            previous.send_control({"type": "closed", "reason": "replaced"})
            previous.close(4409, "replaced by a newer connection")
        peers[peer.user_id] = peer
        by_ip[peer.ip] = peer
        # Exact handshake format expected by rex::system::cozy::Endpoint::OnText / ParseHelloIp.
        peer.send_control({
            "type": "hello",
            "ip": peer.ip_text,
            "room": peer.code,
            "peers": len(peers),
        })

    def _unregister(self, peer: Bo1Peer) -> None:
        peers = self.rooms.get(peer.code)
        if peers is None or peers.get(peer.user_id) is not peer:
            return
        del peers[peer.user_id]
        by_ip = self.rooms_by_ip.get(peer.code)
        if by_ip is not None and by_ip.get(peer.ip) is peer:
            del by_ip[peer.ip]
            if not by_ip:
                self.rooms_by_ip.pop(peer.code, None)
        if not peers:
            self.rooms.pop(peer.code, None)
        self.hub.relay_detach(peer.code, peer.user_id)
        if peer.is_host:
            asyncio.get_running_loop().call_later(
                self.hub.host_grace_s + self.limits.grace_slack_s,
                self.hub.sweep,
            )

    async def _read(self, peer: Bo1Peer) -> None:
        while peer.closing is None:
            if self.limits.idle_s > 0:
                try:
                    message = await asyncio.wait_for(peer.websocket.receive(), self.limits.idle_s)
                except asyncio.TimeoutError:
                    peer.close(4408, "idle")
                    return
            else:
                message = await peer.websocket.receive()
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

    def _control(self, peer: Bo1Peer, message: dict[str, Any]) -> None:
        kind = message.get("type") or message.get("t")
        if kind == "ping":
            # Never include an "ip" field on non-hello messages (ParseHelloIp parses any text frame with "ip").
            peer.send_control({"type": "pong"})
        else:
            peer.send_control({"type": "error", "code": "unknown_message"})

    async def serve(self, websocket: WebSocket, code: str) -> None:
        peer = await self._authenticate(websocket, code)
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
                    with suppress(Exception):
                        task.exception()
            self._unregister(peer)


def _parse(text: str | None) -> dict[str, Any] | None:
    if text is None:
        return None
    try:
        message = json.loads(text)
    except ValueError:
        return None
    if not isinstance(message, dict):
        return None
    kind = message.get("type") if isinstance(message.get("type"), str) else message.get("t")
    return message if isinstance(kind, str) else None


def bo1_relay(hub: Bo1RoomHub = Depends(bo1_hub)) -> Bo1Relay:
    return hub.relay if isinstance(hub.relay, Bo1Relay) else Bo1Relay(hub)


router = APIRouter()


@router.websocket("/bo1/relay/{code}")
async def bo1_relay_socket(websocket: WebSocket, code: str, relay: Bo1Relay = Depends(bo1_relay)):
    if not ROOM_CODE_RE.fullmatch(code):
        await websocket.close(4404)
        return
    await websocket.accept()
    await relay.serve(websocket, code)
