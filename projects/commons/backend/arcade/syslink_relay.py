"""Full-mesh + broadcast binary WebSocket relay for Xbox System Link titles.

Wire format matches Cozy Commons' binary relay convention:
  - Client opens with JSON hello: {"t": "hello", "ticket": "sl....", "build": "...", "region": "..."}
  - Binary frames: [2-byte big-endian destination peer_id][raw Ethernet frame (<= 1516 B)]
  - Relay rewrites the 2-byte prefix to sender peer_id on delivery:
      - 0xFFFF fans out to every other connected peer in the room (broadcast/discovery)
      - Any other peer_id unicasts directly to that peer (full mesh, any console may host)
"""
from __future__ import annotations

import asyncio
import json
import math
from collections import deque
from contextlib import suppress
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, Depends, WebSocket

from .syslink_rooms import (
    BROADCAST_PEER_ID,
    HOST_PEER_ID,
    MAX_DATAGRAM_BYTES,
    ROOM_CODE_RE,
    RelaySeat,
    SyslinkRoomHub,
    syslink_hub,
    verify_relay_ticket,
)

PEER_ID_BYTES = 2
CLOSE_CODES = {
    "host_left": 4410,
    "closed_by_host": 4410,
    "kicked": 4403,
    "banned": 4403,
    "left": 1000,
    "timeout": 4408,
}


@dataclass(frozen=True)
class RelayLimits:
    datagram_bytes: int = MAX_DATAGRAM_BYTES
    queue: int = 128
    control_frame_bytes: int = 4096
    hello_s: float = 5.0
    idle_s: float = 60.0
    grace_slack_s: float = 0.05


class SyslinkPeer:
    def __init__(
        self,
        websocket: Any,
        code: str,
        user_id: str,
        seat: RelaySeat,
        limits: RelayLimits,
        *,
        reported_build: str | None = None,
        reported_region: str | None = None,
    ):
        self.websocket = websocket
        self.code = code
        self.user_id = user_id
        self.peer_id = seat.peer_id
        self.is_host = seat.is_host
        self.name = seat.name
        self.room_region = seat.region
        self.room_release = seat.release
        self.reported_build = reported_build
        self.reported_region = reported_region
        self.control: deque[str] = deque()
        self.datagrams: deque[bytes] = deque(maxlen=limits.queue)
        self.dropped = 0
        self.closing: tuple[int, str] | None = None
        self.wake = asyncio.Event()

    def send_control(self, message: dict[str, Any]) -> None:
        if self.closing is not None:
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
                    await self.websocket.send_text(self.control.popleft())
                elif self.closing is None:
                    await self.websocket.send_bytes(self.datagrams.popleft())
                else:
                    self.datagrams.clear()
            if self.closing is not None:
                with suppress(Exception):
                    await self.websocket.close(*self.closing)
                return


class SyslinkRelay:
    def __init__(self, hub: SyslinkRoomHub, limits: RelayLimits | None = None):
        self.hub = hub
        self.limits = limits or RelayLimits()
        self.rooms: dict[str, dict[int, SyslinkPeer]] = {}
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

    def _broadcast(self, code: str, message: dict[str, Any], *, skip: SyslinkPeer | None = None) -> None:
        for peer in list(self.rooms.get(code, {}).values()):
            if peer is not skip:
                peer.send_control(message)

    def route(self, sender: SyslinkPeer, data: bytes) -> None:
        if len(data) < PEER_ID_BYTES:
            sender.close(4400, "datagram missing peer id")
            return
        if len(data) - PEER_ID_BYTES > self.limits.datagram_bytes:
            sender.close(4413, "datagram too large")
            return
        destination = int.from_bytes(data[:PEER_ID_BYTES], "big")
        framed = sender.peer_id.to_bytes(PEER_ID_BYTES, "big") + data[PEER_ID_BYTES:]
        peers = self.rooms.get(sender.code, {})
        if destination == BROADCAST_PEER_ID:
            for peer in list(peers.values()):
                if peer is not sender:
                    peer.send_datagram(framed)
            return
        if destination == sender.peer_id:
            return
        target = peers.get(destination)
        if target is not None:
            target.send_datagram(framed)

    async def _hello(self, websocket: WebSocket, code: str) -> SyslinkPeer | None:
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
        build = hello.get("build") if isinstance(hello.get("build"), str) else None
        region = hello.get("region") if isinstance(hello.get("region"), str) else None
        seat = self.hub.relay_attach(code, claims["user_id"], build=build, region=region)
        if seat is None:
            await websocket.close(4404, "not a member of this room")
            return None
        return SyslinkPeer(
            websocket,
            code,
            claims["user_id"],
            seat,
            self.limits,
            reported_build=build.strip()[:32] if build and build.strip() else None,
            reported_region=region.strip().lower()[:16] if region and region.strip() else None,
        )

    def _register(self, peer: SyslinkPeer) -> None:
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
            "broadcast_peer_id": BROADCAST_PEER_ID,
            "mesh": True,
            "region": peer.room_region,
            "release": peer.room_release,
            "peers": [
                {"peer_id": seat.peer_id, "name": seat.name, "host": seat.is_host}
                for seat in self.hub.peers(peer.code)
                if seat.peer_id != peer.peer_id
            ],
            "limits": {
                "datagram_bytes": self.limits.datagram_bytes,
                "queue": self.limits.queue,
                "idle_s": self.limits.idle_s,
            },
        })
        if peer.reported_region and peer.reported_region != "unknown" and peer.reported_region != peer.room_region:
            peer.send_control({
                "t": "warning",
                "code": "region_mismatch",
                "detail": f"Your build is {peer.reported_region.upper()}, but this room is {peer.room_region.upper()}.",
            })
        if (
            peer.reported_build
            and peer.reported_build.lower() != "unknown"
            and peer.reported_build != peer.room_release
        ):
            peer.send_control({
                "t": "warning",
                "code": "release_mismatch",
                "detail": f"Your build is {peer.reported_build}, but this room expects {peer.room_release}.",
            })
        self._broadcast(
            peer.code,
            {"t": "joined", "peer_id": peer.peer_id, "name": peer.name, "host": peer.is_host},
            skip=peer,
        )

    def _unregister(self, peer: SyslinkPeer) -> None:
        peers = self.rooms.get(peer.code)
        if peers is None or peers.get(peer.peer_id) is not peer:
            return
        del peers[peer.peer_id]
        if not peers:
            del self.rooms[peer.code]
        self.hub.relay_detach(peer.code, peer.user_id)
        self._broadcast(peer.code, {"t": "left", "peer_id": peer.peer_id, "reason": "disconnected"})
        if peer.is_host:
            asyncio.get_running_loop().call_later(
                self.hub.host_grace_s + self.limits.grace_slack_s,
                self.hub.sweep,
            )

    async def _read(self, peer: SyslinkPeer) -> None:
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
            text = message.get("text")
            control = _parse(text) if isinstance(text, str) and len(text) <= self.limits.control_frame_bytes else None
            if control is None:
                peer.close(4400, "invalid control frame")
                return
            self._control(peer, control)

    def _control(self, peer: SyslinkPeer, message: dict[str, Any]) -> None:
        kind = message["t"]
        if kind == "ping":
            reply: dict[str, Any] = {"t": "pong"}
            ts = message.get("ts")
            if isinstance(ts, (int, float)) and not isinstance(ts, bool) and math.isfinite(ts):
                reply["ts"] = ts
            peer.send_control(reply)
        elif kind == "telemetry":
            if not self.hub.record_telemetry(peer.code, peer.user_id, message):
                peer.send_control({"t": "error", "code": "invalid_telemetry", "detail": "invalid telemetry fields"})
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


def syslink_relay(hub: SyslinkRoomHub = Depends(syslink_hub)) -> SyslinkRelay:
    return hub.relay if isinstance(hub.relay, SyslinkRelay) else SyslinkRelay(hub)


router = APIRouter()


@router.websocket("/syslink/relay/{code}")
async def syslink_relay_socket(websocket: WebSocket, code: str, relay: SyslinkRelay = Depends(syslink_relay)):
    if not ROOM_CODE_RE.fullmatch(code):
        await websocket.close(4404)
        return
    await websocket.accept()
    await relay.serve(websocket, code)
