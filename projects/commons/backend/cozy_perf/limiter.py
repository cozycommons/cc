"""Keeps bulk Fridge work from taking the threads and the event loop that every other page needs."""
from __future__ import annotations

import asyncio
import functools
import json
import os
import re
import time
from collections.abc import Callable
from typing import Any

import anyio
import anyio.to_thread
from starlette.types import ASGIApp, Receive, Scope, Send

from .ring import PerfRing

FRIDGE_THREADS = 12
MAX_FRIDGE_THREADS = 64
LAG_CHECK_SECONDS = 0.25
RETRY_AFTER_SECONDS = {"bulk": 5, "lag": 2}
PROTECTED = re.compile(r"^/(?:(?:health|ready|account)(?:/|$)|auth/)")
# Reads of library files. A computer's uploads are not here: the readers are waiting for them.
BULK = re.compile(r"^/(?:fridge/c/|arcade/(?:bo1|mw2)/fridge/[^/]+/(?!manifest\.json$)|arcade/w/[^/]+/(?:data/maps/|arcade/[^/]+/fridge/file/))")
SAFE_REQUEST_ID = re.compile(rb"^[A-Za-z0-9._-]{4,64}$")


def env_int(name: str, default: int, lowest: int, highest: int) -> int:
    try:
        return max(lowest, min(highest, int(os.environ.get(name, ""))))
    except ValueError:
        return default


fridge_limiter = anyio.CapacityLimiter(env_int("FRIDGE_THREAD_LIMIT", FRIDGE_THREADS, 1, MAX_FRIDGE_THREADS))


async def in_fridge_thread(work: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    return await anyio.to_thread.run_sync(functools.partial(work, *args, **kwargs), limiter=fridge_limiter)


class LoadGauge:
    """How late the event loop runs, and how many bulk reads are open."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self.clock = clock
        self.bulk = 0
        self._late = 0.0
        self._due: float | None = None

    def lag_ms(self) -> float:
        overdue = self.clock() - self._due if self._due is not None else 0.0
        return max(self._late, overdue, 0.0) * 1000

    async def watch(self) -> None:
        try:
            while True:
                self._due = self.clock() + LAG_CHECK_SECONDS
                await asyncio.sleep(LAG_CHECK_SECONDS)
                self._late = max(0.0, self.clock() - self._due)
        finally:
            self._due, self._late = None, 0.0


class BackpressureMiddleware:
    """Answers 503 before the work starts. A limit of 0 is off. Health checks and sign-in always get through."""

    def __init__(self, app: ASGIApp, gauge: LoadGauge, max_bulk: int = 0, max_lag_ms: int = 0,
                 ring: PerfRing | None = None) -> None:
        self.app = app
        self.gauge = gauge
        self.max_bulk = max_bulk
        self.max_lag_ms = max_lag_ms
        self.ring = ring

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or PROTECTED.match(scope["path"]):
            await self.app(scope, receive, send)
            return
        bulk = scope["method"] in ("GET", "HEAD") and bool(BULK.match(scope["path"]))
        if self.max_lag_ms and self.gauge.lag_ms() > self.max_lag_ms:
            await self.shed(scope, send, "lag")
        elif not bulk:
            await self.app(scope, receive, send)
        elif self.max_bulk and self.gauge.bulk >= self.max_bulk:
            await self.shed(scope, send, "bulk")
        else:
            self.gauge.bulk += 1
            try:
                await self.app(scope, receive, send)
            finally:
                self.gauge.bulk -= 1

    async def shed(self, scope: Scope, send: Send, reason: str) -> None:
        request_id = next((value for name, value in scope["headers"]
                           if name == b"x-request-id" and SAFE_REQUEST_ID.match(value)), None)
        if self.ring is not None:
            # Never the path: a Fridge or launch path holds a ticket.
            self.ring.record({"v": 1, "at": round(time.time() * 1000), "event": "shed_request", "route": "(shed)",
                              "method": scope["method"], "status": 503, "project": scope["path"].split("/")[1] or None,
                              "reason": reason, **({"request_id": request_id.decode()} if request_id else {})})
        body = json.dumps({"detail": "The server is busy. Try again in a few seconds."}).encode()
        await send({"type": "http.response.start", "status": 503, "headers": [
            (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
            (b"retry-after", str(RETRY_AFTER_SECONDS[reason]).encode()), (b"cache-control", b"no-store"),
            *([(b"x-request-id", request_id)] if request_id else [])]})
        await send({"type": "http.response.body", "body": body})
