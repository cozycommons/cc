"""Defer importing FastMCP, MCP SDK, and MCP tool providers until the first MCP request.

Importing ``fastmcp``, ``mcp``, ``beartype``, ``griffe``, and every project's MCP server
costs ~45 MiB of private dirty RAM and ~700 modules at process startup, even on instances
that serve only REST/Arcade/Fridge traffic. Wrapping each mount in a tiny ASGI proxy keeps
startup fast and lean while preserving full lifespan, OAuth, and error-redaction semantics
the first time any agent route is touched.
"""
from __future__ import annotations

import asyncio
import importlib
import threading
from collections.abc import Callable

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

_AGENT_EXACT_PATHS = frozenset({
    "/mcp",
    "/authorize",
    "/token",
    "/register",
    "/revoke",
    "/consent",
    "/auth/callback",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
})
_AGENT_PREFIXES = (
    "/mcp/",
    "/.well-known/oauth-authorization-server/",
    "/.well-known/oauth-protected-resource/",
)


def is_agent_path(path: str) -> bool:
    """True only for paths actually owned by the shared MCP / OAuth proxy."""
    return path in _AGENT_EXACT_PATHS or path.startswith(_AGENT_PREFIXES)


class LazyStreamableMcpMount:
    """ASGI proxy for a legacy per-project ``<module>.mcp.streamable_http_app()`` mount."""

    def __init__(self, module_name: str, attr: str = "mcp") -> None:
        self._module_name = module_name
        self._attr = attr
        self._app: ASGIApp | None = None
        self._build_lock = threading.Lock()
        self._async_lock: asyncio.Lock | None = None

    def _build(self) -> ASGIApp:
        if self._app is not None:
            return self._app
        with self._build_lock:
            if self._app is None:
                import mcp_validation

                mcp_validation.install_log_filter()
                mod = importlib.import_module(self._module_name)
                self._app = getattr(mod, self._attr).streamable_http_app()
            return self._app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            return
        app = self._app
        if app is None:
            if self._async_lock is None:
                self._async_lock = asyncio.Lock()
            async with self._async_lock:
                app = self._app
                if app is None:
                    app = await asyncio.to_thread(self._build)
        await app(scope, receive, send)


class LazyAgentApp:
    """ASGI proxy for the shared ``cc_mcp`` app with a single owner-task lifespan.

    FastMCP's lifespan binds an anyio cancel scope and ContextVar token to the task that
    enters it, so entry and exit MUST run inside the same asyncio Task. A dedicated
    long-lived owner task owns the lifespan from the first agent request until ``aclose()``.
    """

    def __init__(self, factory: Callable[[], tuple[ASGIApp, tuple]]) -> None:
        self._factory = factory
        self._app: ASGIApp | None = None
        self._providers: tuple = ()
        self._build_lock = threading.Lock()
        self._start_lock: asyncio.Lock | None = None
        self._owner_task: asyncio.Task[None] | None = None
        self._stop_event: asyncio.Event | None = None
        self._started = False

    @property
    def loaded(self) -> bool:
        return self._app is not None

    @property
    def loaded_providers(self) -> tuple:
        return self._providers

    def ensure_loaded(self) -> ASGIApp:
        if self._app is not None:
            return self._app
        with self._build_lock:
            if self._app is None:
                built, providers = self._factory()
                self._providers = providers
                self._app = built
            return self._app

    async def ensure_started(self) -> ASGIApp:
        app = self._app
        if app is None:
            app = await asyncio.to_thread(self.ensure_loaded)
        if self._started:
            return app
        if self._start_lock is None:
            self._start_lock = asyncio.Lock()
        async with self._start_lock:
            if not self._started:
                router = getattr(app, "router", None)
                lifespan_ctx = getattr(router, "lifespan_context", None)
                if lifespan_ctx is not None:
                    ready = asyncio.Event()
                    stop = asyncio.Event()
                    startup_error: list[BaseException] = []

                    async def _owner() -> None:
                        try:
                            async with lifespan_ctx(app):
                                ready.set()
                                await stop.wait()
                        except BaseException as exc:
                            if not ready.is_set():
                                startup_error.append(exc)
                                ready.set()
                            else:
                                raise

                    owner_task = asyncio.create_task(_owner(), name="cc-mcp-lifespan")
                    await ready.wait()
                    if startup_error:
                        await asyncio.gather(owner_task, return_exceptions=True)
                        raise startup_error[0]
                    self._owner_task = owner_task
                    self._stop_event = stop
                self._started = True
        return app

    async def aclose(self) -> None:
        stop = self._stop_event
        owner_task = self._owner_task
        self._stop_event = None
        self._owner_task = None
        self._started = False
        if stop is not None:
            stop.set()
        if owner_task is not None:
            await owner_task

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        scope_type = scope["type"]
        if scope_type == "lifespan":
            return
        path = scope.get("path", "")
        if not is_agent_path(path):
            if scope_type == "http":
                await JSONResponse({"detail": "Not Found"}, status_code=404)(scope, receive, send)
            elif scope_type == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            return
        app = await self.ensure_started()
        await app(scope, receive, send)
