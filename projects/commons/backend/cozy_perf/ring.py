"""Slow and failed requests, held in memory until the next upload to PERF_INGEST_URL. Without that URL nothing is held."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
from collections import deque
from contextlib import suppress
from threading import Lock
from urllib.parse import urlsplit

import httpx

logger = logging.getLogger(__name__)

MAX_EVENTS = 5_000
MAX_BYTES = 2 * 1024 * 1024
MAX_EVENT_BYTES = 4096
BATCH_EVENTS = 500
FLUSH_INTERVAL_SECONDS = 60.0
UPLOAD_TIMEOUT_SECONDS = 5.0
LOOPBACK = {"localhost", "127.0.0.1", "::1"}


class PerfRing:
    """When it is full the oldest events go first, and are counted."""

    def __init__(self, max_events: int = MAX_EVENTS, max_bytes: int = MAX_BYTES, enabled: bool = True) -> None:
        self.max_events = max_events
        self.max_bytes = min(max_bytes, MAX_BYTES)
        self.enabled = enabled
        self._lock = Lock()
        self._events: deque[bytes] = deque()
        self._bytes = 0
        self._dropped = 0

    def __len__(self) -> int:
        return len(self._events)

    @property
    def size_bytes(self) -> int:
        return self._bytes

    @property
    def dropped(self) -> int:
        return self._dropped

    def record(self, event: dict) -> None:
        if not self.enabled:
            return
        line = json.dumps(event, separators=(",", ":"), default=str).encode()
        with self._lock:
            if len(line) > MAX_EVENT_BYTES:
                self._dropped += 1
                return
            self._events.append(line)
            self._bytes += len(line)
            self._trim()

    def _trim(self) -> None:
        while len(self._events) > self.max_events or self._bytes > self.max_bytes:
            self._bytes -= len(self._events.popleft())
            self._dropped += 1

    def drain(self, limit: int | None = None) -> tuple[list[bytes], int]:
        """The oldest events as JSON, and how many were dropped since the last drain."""
        with self._lock:
            taken = [self._events.popleft() for _ in range(min(limit or len(self._events), len(self._events)))]
            self._bytes -= sum(map(len, taken))
            dropped, self._dropped = self._dropped, 0
            return taken, dropped

    def restore(self, events: list[bytes], dropped: int) -> None:
        with self._lock:
            self._events.extendleft(reversed(events))
            self._bytes += sum(map(len, events))
            self._dropped += dropped
            self._trim()


def ingest_url(environ=os.environ) -> str | None:
    url = environ.get("PERF_INGEST_URL", "").strip()
    if not url:
        return None
    parts = urlsplit(url)
    if parts.scheme == "https" and parts.hostname or parts.scheme == "http" and parts.hostname in LOOPBACK:
        return url
    logger.warning("PERF_INGEST_URL is ignored: it must use https")
    return None


async def flush(ring: PerfRing, client: httpx.AsyncClient, url: str, secret: str = "") -> bool:
    while True:
        events, dropped = ring.drain(BATCH_EVENTS)
        if not events and not dropped:
            return True
        body = b'{"v":1,"source":"api","dropped":%d,"events":[%s]}' % (dropped, b",".join(events))
        headers = {"Content-Type": "application/json"}
        if secret:
            headers["X-Cozy-Perf-Signature"] = "v1=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
        try:
            (await client.post(url, content=body, headers=headers)).raise_for_status()
        except Exception:
            ring.restore(events, dropped)
            return False
        except asyncio.CancelledError:
            ring.restore(events, dropped)
            raise


async def run_perf_flusher(ring: PerfRing, url: str | None, secret: str = "", interval: float = FLUSH_INTERVAL_SECONDS,
                           transport: httpx.AsyncBaseTransport | None = None) -> None:
    if not url:
        return
    failing = False
    async with httpx.AsyncClient(timeout=UPLOAD_TIMEOUT_SECONDS, transport=transport) as client:
        try:
            while True:
                await asyncio.sleep(interval)
                sent = await flush(ring, client, url, secret)
                if not sent and not failing:
                    logger.warning("Perf events could not be uploaded; they are kept in memory until the next try")
                failing = not sent
        finally:
            with suppress(TimeoutError):
                await asyncio.shield(asyncio.wait_for(flush(ring, client, url, secret), UPLOAD_TIMEOUT_SECONDS))
