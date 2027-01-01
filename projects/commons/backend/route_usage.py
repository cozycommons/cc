from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from datetime import date, datetime, timezone
from functools import cached_property
from threading import Lock
from time import perf_counter, time
from typing import Any, Literal

from fastapi.routing import APIRoute, iter_route_contexts
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers, MutableHeaders
from starlette.routing import Mount, WebSocketRoute
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from cozy_perf.ring import PerfRing

logger = logging.getLogger(__name__)
SLOW_REQUEST_MS = 1000.0
_SAFE_REQUEST_ID = re.compile(r"^[A-Za-z0-9._-]{4,64}$")

Surface = Literal["http", "mcp"]
UNMATCHED_ROUTE = "(unmatched)"
ANY_METHOD = "*"
MCP_METHOD = "call"
SKIPPED_ROUTES = frozenset({"/health", "/ready"})
# Intentional long-poll routes that hold connections open waiting for work; still record 5xx server_error.
LONG_POLL_ROUTES = frozenset({"/fridge/node/tasks/claim"})
HTTP_METHODS = frozenset({"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"})
MAX_USAGE_KEYS = 5_000
MAX_USER_KEYS = 20_000
FLUSH_INTERVAL_SECONDS = 60.0
RECORD_FUNCTION = "analytics_record_route_usage"
REGISTER_FUNCTION = "analytics_register_routes"


@dataclass(frozen=True, order=True)
class RegisteredRoute:
    surface: Surface
    route: str
    method: str
    project: str | None


@dataclass(frozen=True, order=True)
class UsageKey:
    day: date
    surface: Surface
    route: str
    method: str
    status_class: int
    project: str | None


@dataclass(frozen=True, order=True)
class UserKey:
    day: date
    surface: Surface
    route: str
    method: str
    user_id: str
    project: str | None


@dataclass
class Tally:
    calls: int
    last_called_at: datetime

    def add(self, calls: int, at: datetime) -> None:
        self.calls += calls
        self.last_called_at = max(self.last_called_at, at)


def http_project(route: str) -> str | None:
    first = route.split("/", 2)[1] if route.startswith("/") else ""
    return first or None


def status_class(status: int) -> int:
    return min(max(status // 100, 1), 5)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class RouteUsage:
    def __init__(self, now: Callable[[], datetime] = _utc_now,
                 max_usage_keys: int = MAX_USAGE_KEYS, max_user_keys: int = MAX_USER_KEYS):
        self._now = now
        self._max_usage_keys = max_usage_keys
        self._max_user_keys = max_user_keys
        self._lock = Lock()
        self._usage: dict[UsageKey, Tally] = {}
        self._users: dict[UserKey, Tally] = {}
        self._dropped = 0
        self._failing = False

    def record(self, surface: Surface, route: str, method: str, status: int,
               user_id: str | None = None, project: str | None = None) -> None:
        at = self._now()
        day = at.date()
        usage = UsageKey(day, surface, route, method, status_class(status), project)
        with self._lock:
            self._add(self._usage, usage, 1, at, self._max_usage_keys)
            if user_id and usage.status_class < 4:
                self._add(self._users, UserKey(day, surface, route, method, user_id, project), 1, at,
                          self._max_user_keys)

    def _add(self, counts: dict, key, calls: int, at: datetime, limit: int) -> None:
        tally = counts.get(key)
        if tally is not None:
            tally.add(calls, at)
        elif len(counts) < limit:
            counts[key] = Tally(calls, at)
        else:
            self._dropped += calls

    def pending(self) -> tuple[dict[UsageKey, Tally], dict[UserKey, Tally]]:
        with self._lock:
            return dict(self._usage), dict(self._users)

    def _drain(self) -> tuple[dict[UsageKey, Tally], dict[UserKey, Tally], int]:
        with self._lock:
            usage, users, dropped = self._usage, self._users, self._dropped
            self._usage, self._users, self._dropped = {}, {}, 0
            return usage, users, dropped

    def _restore(self, usage: dict[UsageKey, Tally], users: dict[UserKey, Tally], dropped: int) -> None:
        with self._lock:
            self._dropped += dropped
            for key, tally in usage.items():
                self._add(self._usage, key, tally.calls, tally.last_called_at, self._max_usage_keys)
            for key, tally in users.items():
                self._add(self._users, key, tally.calls, tally.last_called_at, self._max_user_keys)

    def flush(self, client: Any) -> None:
        usage, users, dropped = self._drain()
        if not usage and not users and not dropped:
            return
        try:
            client.rpc(RECORD_FUNCTION, {
                "p_usage": [_usage_row(key, tally) for key, tally in sorted(usage.items())],
                "p_users": [_user_row(key, tally) for key, tally in sorted(users.items())],
            }).execute()
        except Exception:
            self._restore(usage, users, dropped)
            if not self._failing:
                logger.warning("Route usage flush failed; counts are kept in memory until the next flush")
            self._failing = True
            return
        if self._failing:
            logger.info("Route usage flush recovered")
        self._failing = False
        if dropped:
            logger.warning("Route usage dropped %d calls over the in-memory key limit", dropped)


def _usage_row(key: UsageKey, tally: Tally) -> dict[str, Any]:
    return {"day": key.day.isoformat(), "surface": key.surface, "route": key.route, "method": key.method,
            "status_class": key.status_class, "project": key.project, "calls": tally.calls,
            "last_called_at": tally.last_called_at.isoformat()}


def _user_row(key: UserKey, tally: Tally) -> dict[str, Any]:
    return {"day": key.day.isoformat(), "surface": key.surface, "route": key.route, "method": key.method,
            "user_id": key.user_id, "project": key.project, "calls": tally.calls,
            "last_called_at": tally.last_called_at.isoformat()}


def mark_verified_user(request: Any, user: Any) -> None:
    if getattr(user, "is_anonymous", False) is True:
        return
    user_id = getattr(user, "id", None) or getattr(user, "user_id", None)
    if user_id:
        request.state.route_usage_user_id = str(user_id)


def _declared_methods(methods: Iterable[str] | None) -> list[str]:
    if not methods:
        return [ANY_METHOD]
    declared = set(methods)
    if "GET" in declared:
        declared.discard("HEAD")
    declared.discard("OPTIONS")
    return sorted(declared)


def _http_routes(routes: Iterable[Any], prefix: str) -> Iterator[tuple[str, list[str]]]:
    for context in iter_route_contexts(list(routes)):
        original = context.original_route
        if isinstance(original, WebSocketRoute):
            continue
        if isinstance(original, Mount):
            yield from _http_routes(getattr(original.app, "routes", ()) or (), prefix + original.path)
            continue
        path_format = context.path_format
        if path_format is None:
            continue
        yield prefix + path_format, _declared_methods(context.methods)


class RouteTemplates:
    def __init__(self, app: Any):
        self._app = app

    @cached_property
    def _api_routes(self) -> dict[int, list[Any]]:
        table: dict[int, list[Any]] = {}
        for context in iter_route_contexts(list(self._app.routes)):
            if isinstance(context.original_route, APIRoute):
                table.setdefault(id(context.original_route), []).append(context)
        return table

    def inventory(self) -> list[RegisteredRoute]:
        found = {
            RegisteredRoute("http", path, method, http_project(path))
            for path, methods in _http_routes(self._app.routes, "")
            if path not in SKIPPED_ROUTES
            for method in methods
        }
        return sorted(found)

    def template(self, scope: Scope, app_root_path: str) -> str:
        route = scope.get("route")
        if route is None:
            return UNMATCHED_ROUTE
        if isinstance(route, APIRoute):
            contexts = self._api_routes.get(id(route), ())
            if len(contexts) == 1:
                return contexts[0].path_format
            path = scope["path"][len(app_root_path):]
            for context in contexts:
                if context.path_regex.match(path):
                    return context.path_format
        path_format = getattr(route, "path_format", None)
        if not path_format:
            return UNMATCHED_ROUTE
        mount_prefix = scope.get("root_path", "")[len(app_root_path):]
        return mount_prefix + path_format


_FRAME_TRACE = re.compile(rb"cz_(frame|probe)=([0-9a-f]{16})(?:&kids=1)?")
_SESSION_ID = re.compile(r"cz-[0-9a-f]{16}-[0-9]{1,6}")


def _frame_request(scope: Scope) -> tuple[str, str] | None:
    # Frame navigations cannot set a request header. Only the ticket root accepts a trace.
    if scope["method"] != "GET" or not re.fullmatch(r"/arcade/w/[^/]+/", scope["path"]):
        return None
    found = _FRAME_TRACE.fullmatch(scope.get("query_string", b""))
    if not found:
        return None
    step, trace = (value.decode("ascii") for value in found.groups())
    return step, f"cz-{trace}-{900001 if step == 'frame' else 900002}"


class RouteUsageMiddleware:
    def __init__(self, app: ASGIApp, usage: RouteUsage, templates: RouteTemplates, perf_ring: PerfRing | None = None):
        self.app = app
        self.usage = usage
        self.templates = templates
        self.perf_ring = perf_ring

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        app_root_path = scope.get("root_path", "")
        state = scope.setdefault("state", {})
        incoming_id = Headers(scope=scope).get("x-request-id", "").strip()
        request_id = incoming_id if _SAFE_REQUEST_ID.fullmatch(incoming_id) else secrets.token_hex(6)
        frame = _frame_request(scope)
        if frame:
            state["launch_step"], request_id = frame
        state["request_id"] = request_id
        started = perf_counter()
        status = 500
        is_event_stream = False
        error_type: str | None = None

        async def send_with_status(message: Message) -> None:
            nonlocal status, is_event_stream
            if message["type"] == "http.response.start":
                status = message["status"]
                elapsed_ms = round((perf_counter() - started) * 1000, 1)
                state["response_start_ms"] = elapsed_ms
                headers = MutableHeaders(raw=message.setdefault("headers", []))
                is_event_stream = headers.get("content-type", "").lower().startswith("text/event-stream")
                if "x-request-id" not in headers:
                    headers["x-request-id"] = request_id
                headers.append("server-timing", f"app;dur={elapsed_ms}")
            await send(message)

        try:
            await self.app(scope, receive, send_with_status)
        except Exception as exc:
            error_type = type(exc).__name__
            raise
        finally:
            duration_ms = round((perf_counter() - started) * 1000, 1)
            self._record(scope, app_root_path, status, duration_ms, request_id, error_type, is_event_stream)

    def _record(
        self,
        scope: Scope,
        app_root_path: str,
        status: int,
        duration_ms: float = 0.0,
        request_id: str | None = None,
        error_type: str | None = None,
        is_event_stream: bool = False,
    ) -> None:
        try:
            route = self.templates.template(scope, app_root_path)
            if route in SKIPPED_ROUTES:
                return
            if route == UNMATCHED_ROUTE:
                self.usage.record("http", UNMATCHED_ROUTE, ANY_METHOD, status)
                return
            method = scope["method"] if scope["method"] in HTTP_METHODS else ANY_METHOD
            project = http_project(route)
            user_id = scope.get("state", {}).get("route_usage_user_id")
            self.usage.record("http", route, method, status, user_id, project)
            is_slow = (
                duration_ms >= SLOW_REQUEST_MS
                and not is_event_stream
                and route not in LONG_POLL_ROUTES
            )
            state = scope.get("state", {})
            step = state.get("launch_step")
            if (
                method == "POST"
                and route in {"/arcade/sessions", "/arcade/guest/sessions"}
                and _SESSION_ID.fullmatch(request_id or "")
            ):
                step = "session"
            if status >= 500 or is_slow or step:
                event = "server_error" if status >= 500 else "slow_request" if is_slow else "launch_request"
                payload: dict[str, Any] = {
                    "event": event,
                    "request_id": request_id,
                    "route": route,
                    "method": method,
                    "status": status,
                    "duration_ms": duration_ms,
                    "project": project,
                }
                if step:
                    payload["launch_step"] = step
                    if "response_start_ms" in state:
                        payload["first_byte_ms"] = state["response_start_ms"]
                if error_type:
                    payload["error_type"] = error_type
                level = logging.WARNING if status >= 400 or is_slow else logging.INFO
                logger.log(level, "%s", json.dumps(payload, separators=(",", ":")))
                if self.perf_ring is not None:
                    self.perf_ring.record({"v": 1, "at": round(time() * 1000), **payload})
        except Exception:
            logger.warning("Route usage could not record a request", exc_info=True)


def mcp_inventory(providers: Iterable[Any]) -> list[RegisteredRoute]:
    return sorted({RegisteredRoute("mcp", tool, MCP_METHOD, provider.name)
                   for provider in providers for tool in provider.tools})


def register_routes(client: Any, inventory: Callable[[], list[RegisteredRoute]]) -> bool:
    try:
        rows = [{"surface": r.surface, "route": r.route, "method": r.method, "project": r.project}
                for r in inventory()]
        client.rpc(REGISTER_FUNCTION, {"p_routes": rows}).execute()
    except Exception:
        logger.warning("Route inventory registration failed; retrying at the next flush")
        return False
    return True


async def run_route_usage(usage: RouteUsage, client: Any, inventory: Callable[[], list[RegisteredRoute]],
                          interval: float = FLUSH_INTERVAL_SECONDS) -> None:
    try:
        registered = await run_in_threadpool(register_routes, client, inventory)
        while True:
            await asyncio.sleep(interval)
            if not registered:
                registered = await run_in_threadpool(register_routes, client, inventory)
            await run_in_threadpool(usage.flush, client)
    finally:
        await asyncio.shield(run_in_threadpool(usage.flush, client))
