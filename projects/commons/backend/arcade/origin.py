"""The player origin: a credential-free host that serves only the movie frame.

With ``ARCADE_PLAYER_ORIGIN`` unset, the frame stays on the API origin as before.
With it set, player routes answer only on that host, every other route is absent
there, and requests on it carry no cookies or bearer tokens in either direction.
A movie running in the frame therefore acts with no Commons standing.
"""
import os
import re
from urllib.parse import urlsplit

from starlette.requests import HTTPConnection

# Everything the frame document loads, plus the trusted compatibility API, the
# rooms byte stream, secret short links (`/arcade/s/{code}/...`), and signed-in
# member web_bundle launch routes (`/arcade/w/{ticket}/...`), plus Battlefront's own
# scripts and the page that preloads its maps, all served without Commons cookies or
# bearer tokens.
PLAYER_PATH = re.compile(
    r"^/arcade/(frame|frame\.js|frame\.css|rooms/stream"
    r"|relay/[a-z0-9][a-z0-9-]{3,31}"
    r"|bo1/relay/[a-z0-9][a-z0-9-]{3,31}"
    r"|mw2/relay/[a-z0-9][a-z0-9-]{3,31}"
    r"|s/[A-Za-z0-9_-]{8,32}(/.*)?"
    r"|w/wl\.[A-Za-z0-9_-]{24,360}\.[A-Za-z0-9_-]{22}(/.*)?"
    r"|w/kids-warm"
    r"|openbf/web/(preload|[0-9a-f]{64}/[A-Za-z0-9_./-]+)"
    r"|(v/[0-9a-f]{64}/)?(compat/(api|state)|player/[^/]+|assets/.+|b/[0-9a-f]{64}\.[a-z0-9]+|cozy-kids-(boost\.js|voices\.json|active)))$"
)

# The frame asks here for its rooms ticket with the launch capability, and a Commons page for a co-op
# ticket with its bearer. On the player host the bearer is stripped, so only a capability works there.
SHARED_PATH = re.compile(r"^/arcade/rooms/ticket$")


def player_origin(value: str | None = None) -> str | None:
    """The configured player origin, or None. Invalid configuration fails loudly."""
    value = (os.environ.get("ARCADE_PLAYER_ORIGIN", "") if value is None else value).strip()
    if not value:
        return None
    parts = urlsplit(value)
    if (parts.scheme not in {"https", "http"} or (parts.scheme == "http" and parts.hostname not in {"localhost", "127.0.0.1", "::1"})
            or not parts.hostname or parts.username or parts.password or parts.path.strip("/") or parts.query or parts.fragment):
        raise RuntimeError("ARCADE_PLAYER_ORIGIN must be an HTTPS origin (HTTP only on loopback) with no path")
    return f"{parts.scheme}://{parts.netloc.lower()}"



def request_origin(conn: HTTPConnection) -> str:
    host = conn.url.hostname or ""
    behind_tls_proxy = "." in host and not host.replace(".", "").isdigit()
    secure = behind_tls_proxy or conn.url.scheme in {"https", "wss"}
    return f"{'https' if secure else 'http'}://{conn.url.netloc}"


def public_origin(conn: HTTPConnection) -> str:
    return player_origin() or request_origin(conn)


def frame_parents(conn: HTTPConnection) -> list[str]:
    """Commons pages allowed to embed the frame and exchange messages with it."""
    origins = ["http://localhost:8080", "http://127.0.0.1:8080"]
    origins += [value.strip().rstrip("/") for value in os.environ.get("CORS_EXTRA_ORIGINS", "").split(",") if value.strip()]
    # On the API origin the frame is embedded by itself in legacy setups; the
    # player origin is never its own parent.
    return origins if player_origin() else [public_origin(conn), *origins]


def public_websocket_origin(conn: HTTPConnection) -> str:
    return "ws" + public_origin(conn).removeprefix("http")


class PlayerOriginGuard:
    """ASGI middleware separating the player host from the Commons API host."""

    def __init__(self, app, origin: str | None):
        self.app = app
        self.host = urlsplit(origin).netloc if origin else None

    async def __call__(self, scope, receive, send):
        if self.host is None or scope["type"] not in {"http", "websocket"}:
            return await self.app(scope, receive, send)
        headers = scope.get("headers", [])
        host = next((value.decode("latin-1").lower() for name, value in headers if name == b"host"), "")
        on_player = host == self.host
        path = scope.get("path", "")
        if on_player != bool(PLAYER_PATH.match(path)) and not SHARED_PATH.match(path):
            # Commons routes do not exist on the player host, and player routes do
            # not exist on the API host, so a movie never runs with API-origin standing.
            if scope["type"] == "websocket":
                return await send({"type": "websocket.close", "code": 1008})
            await send({"type": "http.response.start", "status": 404,
                        "headers": [(b"content-type", b"text/plain"), (b"cache-control", b"no-store")]})
            return await send({"type": "http.response.body", "body": b"Not found"})
        if not on_player:
            return await self.app(scope, receive, send)
        scope = {**scope, "headers": [(name, value) for name, value in headers if name not in {b"cookie", b"authorization"}]}

        async def without_cookies(message):
            if message["type"] == "http.response.start":
                message = {**message, "headers": [(name, value) for name, value in message.get("headers", [])
                                                  if name.lower() != b"set-cookie"]}
            await send(message)
        return await self.app(scope, receive, without_cookies)
