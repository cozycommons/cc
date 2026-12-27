"""Compress JSON API snapshots, Arcade catalogs, and Fridge metadata without buffering binary streams.

Negotiates zstd (level 3) when supported by the client and installed in the runtime,
falling back to gzip (level 5). Never touches binary streams (/fridge/c/...) or credential routes.
"""

from __future__ import annotations

import re

from starlette.datastructures import Headers, MutableHeaders
from starlette.middleware.gzip import GZipMiddleware

from compression import accepted_encodings, compress_zstd, has_zstd

MIN_COMPRESS_BYTES = 1000
ZSTD_DYNAMIC_LEVEL = 3

# Large JSON responses worth dynamic compression.
COMPRESSED_PATHS = frozenset({
    "/espn/public/predictions/latest",
    "/bikes/live",
    "/arcade/package",
    "/arcade/guest/catalog",
    "/arcade/player",
    "/arcade/players",
    "/arcade/performance",
    "/arcade/telemetry/load",
    "/arcade/leaderboards",
    "/arcade/runs",
    "/fridge/library",
    "/fridge/cache",
    "/fridge/metrics",
})
# Cozy Bikes street tiles and Arcade player passport lookups.
COMPRESSED_PREFIXES = ("/bikes/map/", "/arcade/players/")
# Fridge library sidecars and member listings (JSON metadata only; never /fridge/c/... binary streams).
FRIDGE_COMPRESSED_RE = re.compile(r"^/fridge/library/[^/]+/(?:sidecar|members)$")


def _should_compress(scope) -> bool:
    if scope["type"] != "http":
        return False
    if scope.get("method") not in {"GET", "HEAD"}:
        return False
    path = scope["path"]
    if path in COMPRESSED_PATHS or path.startswith(COMPRESSED_PREFIXES):
        return True
    return bool(FRIDGE_COMPRESSED_RE.match(path))


def _dedupe_vary(headers: MutableHeaders) -> None:
    values = headers.getlist("vary")
    if not values:
        return
    seen: set[str] = set()
    ordered: list[str] = []
    for raw in values:
        for token in raw.split(","):
            cleaned = token.strip()
            if not cleaned:
                continue
            key = cleaned.lower()
            if key not in seen:
                seen.add(key)
                ordered.append(cleaned)
    headers["vary"] = ", ".join(ordered)


class _ZstdMiddleware:
    """Fast level-3 zstd responder for buffered JSON routes when client sends Accept-Encoding: zstd."""

    def __init__(self, app, minimum_size: int = MIN_COMPRESS_BYTES, level: int = ZSTD_DYNAMIC_LEVEL):
        self.app = app
        self.minimum_size = minimum_size
        self.level = level

    async def __call__(self, scope, receive, send):
        start_message = None
        body_parts: list[bytes] = []
        passthrough = False

        async def send_buffered(message):
            nonlocal start_message, passthrough
            msg_type = message["type"]
            if msg_type == "http.response.start":
                headers = Headers(raw=message.get("headers", []))
                status = message.get("status", 200)
                if (
                    status in {204, 206, 304}
                    or "content-encoding" in headers
                    or "content-range" in headers
                ):
                    passthrough = True
                    await send(message)
                    return
                start_message = message
                return
            if msg_type == "http.response.body":
                if passthrough or start_message is None:
                    await send(message)
                    return
                body_parts.append(message.get("body", b""))
                if message.get("more_body", False):
                    return
                raw = b"".join(body_parts)
                headers = MutableHeaders(raw=start_message.setdefault("headers", []))
                headers.append("vary", "Accept-Encoding")
                _dedupe_vary(headers)
                if len(raw) >= self.minimum_size:
                    compressed = compress_zstd(raw, level=self.level)
                    if compressed is not None and len(compressed) < len(raw):
                        headers["content-encoding"] = "zstd"
                        headers["content-length"] = str(len(compressed))
                        raw = compressed
                await send(start_message)
                await send({"type": "http.response.body", "body": raw, "more_body": False})
                return
            await send(message)

        await self.app(scope, receive, send_buffered)


class PublicPredictionsCompression:
    def __init__(self, app):
        self.app = app
        self.zstd = _ZstdMiddleware(app, minimum_size=MIN_COMPRESS_BYTES, level=ZSTD_DYNAMIC_LEVEL)
        self.gzip = GZipMiddleware(app, minimum_size=MIN_COMPRESS_BYTES, compresslevel=5)

    async def __call__(self, scope, receive, send):
        if not _should_compress(scope):
            await self.app(scope, receive, send)
            return

        accept = Headers(scope=scope).get("accept-encoding", "")
        encodings = accepted_encodings(accept)
        if has_zstd() and "zstd" in encodings:
            await self.zstd(scope, receive, send)
            return

        async def send_deduped(message):
            if message["type"] == "http.response.start":
                _dedupe_vary(MutableHeaders(raw=message.setdefault("headers", [])))
            await send(message)

        await self.gzip(scope, receive, send_deduped)
