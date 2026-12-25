"""Compress public snapshots and Fridge JSON metadata without buffering binary streams."""

import re

from starlette.datastructures import MutableHeaders
from starlette.middleware.gzip import GZipMiddleware


# Large public JSON bodies worth gzip; Cozy Bikes' live map payload is ~200 KB raw.
COMPRESSED_PATHS = frozenset({"/espn/public/predictions/latest", "/bikes/live"})
# Cozy Bikes street tiles: JSON that compresses about 3x.
COMPRESSED_PREFIXES = ("/bikes/map/",)
# Fridge library sidecars and member listings (JSON metadata only; never /fridge/c/... binary streams).
FRIDGE_COMPRESSED_RE = re.compile(r"^/fridge/library/[^/]+/(?:sidecar|members)$")


def _should_compress(scope) -> bool:
    if scope["type"] != "http":
        return False
    path = scope["path"]
    if path in COMPRESSED_PATHS or path.startswith(COMPRESSED_PREFIXES):
        return True
    return scope.get("method") == "GET" and bool(FRIDGE_COMPRESSED_RE.match(path))


def _dedupe_vary(message) -> None:
    if message["type"] != "http.response.start":
        return
    headers = MutableHeaders(raw=message.setdefault("headers", []))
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


class PublicPredictionsCompression:
    def __init__(self, app):
        self.app = app
        self.compressed = GZipMiddleware(app, minimum_size=1000, compresslevel=5)

    async def __call__(self, scope, receive, send):
        if not _should_compress(scope):
            await self.app(scope, receive, send)
            return

        async def send_deduped(message):
            _dedupe_vary(message)
            await send(message)

        await self.compressed(scope, receive, send_deduped)
