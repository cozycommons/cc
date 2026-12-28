"""Forbids storing any response that belongs to one person or to an admin."""
import re

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

_PRIVATE_PATHS = frozenset({
    "/admin", "/floor-planner", "/smart-home", "/account",
    "/mcp", "/authorize", "/token", "/register", "/revoke", "/consent", "/auth/callback",
})
_PRIVATE_PREFIXES = ("/admin/", "/floor-planner/", "/smart-home/", "/account/", "/cli/")
_ARCADE_IMMUTABLE_ASSET_RE = re.compile(r"^/arcade/(?:b/|v/[0-9a-f]{64}/(?:assets/|player/|b/|cozy-kids-(?:boost\.js|voices\.json)$))")
_ARCADE_PUBLIC_PATHS = frozenset({"/arcade/guest/catalog"})


def is_private(path: str) -> bool:
    if path.startswith("/arcade/"):
        return path not in _ARCADE_PUBLIC_PATHS and not _ARCADE_IMMUTABLE_ASSET_RE.match(path)
    if path.startswith("/coach/"):
        return not path.startswith("/coach/assets/v/")
    return path in _PRIVATE_PATHS or path.startswith(_PRIVATE_PREFIXES)


class PrivateResponses:
    """Plain ASGI: Starlette's function middleware would pass every streamed chunk through a queue and a task."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not is_private(scope["path"]):
            await self.app(scope, receive, send)
            return

        async def private_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["Cache-Control"] = "private, no-store"
            await send(message)

        await self.app(scope, receive, private_send)
