import asyncio
import logging
import re
from datetime import date, datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import APIRouter, Depends, FastAPI
from fastapi.testclient import TestClient
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route, WebSocketRoute

from admin.query import validate_query
from cc_mcp.server import COMMONS, ToolProvider, build_server
from route_usage import (
    RECORD_FUNCTION, REGISTER_FUNCTION, RegisteredRoute, RouteTemplates, RouteUsage, RouteUsageMiddleware,
    UsageKey, UserKey, mark_verified_user, mcp_inventory, register_routes, run_route_usage,
)
from tests.jwt_helpers import NamedTokenVerifier
from trips.routes import current_user

NOW = datetime(2026, 12, 15, 12, 30, tzinfo=timezone.utc)
TODAY = date(2026, 12, 15)
USER_ID = str(uuid4())
MIGRATION = Path(__file__).resolve().parents[1] / "migrations/0118_analytics_route_usage.sql"


class Rpc:
    def __init__(self, error=None):
        self.calls = []
        self.error = error

    def rpc(self, name, params):
        if self.error:
            raise self.error
        self.calls.append((name, params))
        return SimpleNamespace(execute=lambda: None)


def text(_request):
    return PlainTextResponse("ok")


def build_app():
    usage = RouteUsage(now=lambda: NOW)
    app = FastAPI()
    app.state.supabase_jwt = NamedTokenVerifier({"valid": {"id": USER_ID}}.get)
    app.add_middleware(RouteUsageMiddleware, usage=usage, templates=RouteTemplates(app))
    router = APIRouter()

    @router.get("/items/{item_id}")
    def item(item_id: int):
        return {"item_id": item_id}

    @router.get("/mine")
    def mine(user=Depends(current_user)):
        return {"ok": True}

    @router.get("/boom")
    def boom():
        raise RuntimeError("boom")

    @app.get("/health")
    def health():
        return {"ok": True}

    app.include_router(router, prefix="/trips")
    app.mount("/beli/mcp", Starlette(routes=[Route("/mcp", text, methods=["POST"])]))
    app.mount("/", Starlette(routes=[Route("/token", text, methods=["POST"]), Route("/authorize", text),
                                     WebSocketRoute("/socket", lambda websocket: None)]))
    return app, usage


def http_usage(usage):
    counts, _ = usage.pending()
    return {(key.route, key.method, key.status_class): tally.calls for key, tally in counts.items()}


def test_middleware_counts_route_templates_not_raw_paths():
    app, usage = build_app()
    client = TestClient(app, raise_server_exceptions=False)
    for path in ("/trips/items/1", "/trips/items/2", "/trips/items/nope"):
        client.get(path)
    client.post("/beli/mcp/mcp")
    client.post("/token")
    client.get("/health")
    client.get("/wp-login.php?user=admin")
    client.get("/trips/boom")

    assert http_usage(usage) == {
        ("/trips/items/{item_id}", "GET", 2): 2,
        ("/trips/items/{item_id}", "GET", 4): 1,
        ("/beli/mcp/mcp", "POST", 2): 1,
        ("/token", "POST", 2): 1,
        ("(unmatched)", "*", 4): 1,
        ("/trips/boom", "GET", 5): 1,
    }
    counts, _ = usage.pending()
    assert {key.project for key in counts if key.route.startswith("/trips")} == {"trips"}


def test_users_are_recorded_only_after_a_helper_verifies_them():
    app, usage = build_app()
    client = TestClient(app)
    client.get("/trips/items/1", headers={"Authorization": "Bearer valid"})
    client.get("/trips/mine", headers={"Authorization": "Bearer forged"})
    client.get("/trips/mine", headers={"Authorization": "Bearer valid"})

    _, users = usage.pending()
    assert set(users) == {UserKey(TODAY, "http", "/trips/mine", "GET", USER_ID, "trips")}
    assert http_usage(usage)[("/trips/mine", "GET", 4)] == 1


def test_inventory_lists_http_routes_and_mcp_tools():
    app, _ = build_app()
    inventory = RouteTemplates(app).inventory()
    assert RegisteredRoute("http", "/trips/items/{item_id}", "GET", "trips") in inventory
    assert RegisteredRoute("http", "/beli/mcp/mcp", "POST", "beli") in inventory
    assert RegisteredRoute("http", "/authorize", "GET", "authorize") in inventory
    assert not any(route.route in {"/health", "/socket"} or route.method == "HEAD" for route in inventory)

    provider = ToolProvider("dice", lambda mcp, context: None, {"list_games": "read"})
    assert mcp_inventory([provider]) == [RegisteredRoute("mcp", "list_games", "call", "dice")]

    client = Rpc()
    register_routes(client, lambda: inventory)
    [(name, params)] = client.calls
    assert name == REGISTER_FUNCTION
    assert {"surface": "http", "route": "/trips/items/{item_id}", "method": "GET", "project": "trips"} in params["p_routes"]


def test_flush_sends_aggregated_increments_once():
    usage = RouteUsage(now=lambda: NOW)
    for _ in range(3):
        usage.record("http", "/trips/items/{item_id}", "GET", 200, USER_ID, "trips")
    usage.record("http", "/trips/items/{item_id}", "GET", 404)
    client = Rpc()
    usage.flush(client)
    usage.flush(client)

    [(name, params)] = client.calls
    assert name == RECORD_FUNCTION
    assert params["p_usage"] == [
        {"day": "2026-12-15", "surface": "http", "route": "/trips/items/{item_id}", "method": "GET",
         "status_class": 2, "project": "trips", "calls": 3, "last_called_at": NOW.isoformat()},
        {"day": "2026-12-15", "surface": "http", "route": "/trips/items/{item_id}", "method": "GET",
         "status_class": 4, "project": None, "calls": 1, "last_called_at": NOW.isoformat()},
    ]
    assert params["p_users"] == [
        {"day": "2026-12-15", "surface": "http", "route": "/trips/items/{item_id}", "method": "GET",
         "user_id": USER_ID, "project": "trips", "calls": 3, "last_called_at": NOW.isoformat()},
    ]


def test_flush_survives_a_failing_database_and_keeps_counts(caplog):
    usage = RouteUsage(now=lambda: NOW)
    usage.record("mcp", "list_games", "call", 200, USER_ID, "dice")
    broken = Rpc(error=RuntimeError("connection refused"))
    with caplog.at_level(logging.WARNING, logger="route_usage"):
        usage.flush(broken)
        usage.record("mcp", "list_games", "call", 200, USER_ID, "dice")
        usage.flush(broken)
    assert len([r for r in caplog.records if "flush failed" in r.message]) == 1
    assert "connection refused" not in caplog.text

    client = Rpc()
    usage.flush(client)
    [(_, params)] = client.calls
    assert params["p_usage"][0]["calls"] == 2
    assert params["p_users"][0]["calls"] == 2


@pytest.mark.asyncio
async def test_background_task_registers_inventory_and_flushes_on_shutdown():
    usage = RouteUsage(now=lambda: NOW)
    client = Rpc()
    task = asyncio.create_task(run_route_usage(usage, client, lambda: [], interval=3600))
    await asyncio.sleep(0.05)
    usage.record("http", "/trips/items/{item_id}", "GET", 200)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    assert [name for name, _ in client.calls] == [REGISTER_FUNCTION, RECORD_FUNCTION]
    assert usage.pending() == ({}, {})


class FlakyRpc(Rpc):
    def __init__(self):
        super().__init__()
        self.failures = 1

    def rpc(self, name, params):
        if name == REGISTER_FUNCTION and self.failures:
            self.failures -= 1
            raise ConnectionError("blip")
        return super().rpc(name, params)


@pytest.mark.asyncio
async def test_inventory_registration_retries_after_a_startup_failure():
    usage = RouteUsage(now=lambda: NOW)
    client = FlakyRpc()
    task = asyncio.create_task(run_route_usage(usage, client, lambda: [], interval=0.01))
    await asyncio.sleep(0.1)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    assert [name for name, _ in client.calls].count(REGISTER_FUNCTION) == 1


def test_anonymous_users_are_not_attributed():
    request = SimpleNamespace(state=SimpleNamespace())
    mark_verified_user(request, SimpleNamespace(id=USER_ID, is_anonymous=True))
    assert not hasattr(request.state, "route_usage_user_id")
    mark_verified_user(request, SimpleNamespace(id=USER_ID, is_anonymous=False))
    assert request.state.route_usage_user_id == USER_ID


def test_memory_is_bounded():
    usage = RouteUsage(now=lambda: NOW, max_usage_keys=2, max_user_keys=1)
    for index in range(5):
        usage.record("http", f"/r/{index}", "GET", 200, str(uuid4()), "r")
    counts, users = usage.pending()
    assert len(counts) == 2 and len(users) == 1
    assert counts[UsageKey(TODAY, "http", "/r/0", "GET", 2, "r")].calls == 1


@pytest.mark.asyncio
async def test_mcp_tool_calls_are_counted_with_outcome_and_verified_user(monkeypatch):
    def register(mcp, context):
        mcp.tool(name="ping")(lambda: "pong")

        @mcp.tool(name="refuse")
        def refuse() -> str:
            raise ToolError("no")

        @mcp.tool(name="crash")
        def crash() -> str:
            raise RuntimeError("db down")

    provider = ToolProvider(COMMONS, register, {"ping": "signin", "refuse": "signin", "crash": "signin"})
    usage = RouteUsage(now=lambda: NOW)
    server = build_server(None, (provider,), route_usage=usage)
    signed_in = {"token": AccessToken(token="t", client_id="c", scopes=[], claims={"sub": USER_ID})}
    monkeypatch.setattr("cc_mcp.server.get_access_token", lambda: signed_in["token"])

    async with Client(server) as client:
        assert (await client.call_tool("ping", {})).content[0].text == "pong"
        with pytest.raises(ToolError):
            await client.call_tool("refuse", {})
        with pytest.raises(ToolError):
            await client.call_tool("crash", {})
        signed_in["token"] = None
        with pytest.raises(ToolError):
            await client.call_tool("ping", {})

    counts, users = usage.pending()
    assert {(k.surface, k.route, k.method, k.status_class, k.project): t.calls for k, t in counts.items()} == {
        ("mcp", "ping", "call", 2, COMMONS): 1,
        ("mcp", "refuse", "call", 4, COMMONS): 1,
        ("mcp", "crash", "call", 5, COMMONS): 1,
        ("mcp", "ping", "call", 4, COMMONS): 1,
    }
    assert {(k.route, k.user_id) for k in users} == {("ping", USER_ID)}


def saved_queries():
    return re.findall(r"\$query\$(.*?)\$query\$", MIGRATION.read_text(), re.S)


def test_saved_queries_pass_the_admin_sql_validator():
    queries = saved_queries()
    assert len(queries) == 3
    for query in queries:
        validate_query(query)


def test_migration_keeps_telemetry_tables_server_only():
    sql = MIGRATION.read_text()
    tables = ("analytics_route_inventory", "analytics_route_usage_daily", "analytics_route_users_daily")
    for table in tables:
        assert f"ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY;" in sql
    assert "FROM PUBLIC, anon, authenticated;\nGRANT SELECT, INSERT, UPDATE ON" in sql
    for function in ("analytics_register_routes(jsonb)", "analytics_record_route_usage(jsonb, jsonb)",
                     "analytics_route_usage_readiness()"):
        assert f"REVOKE ALL ON FUNCTION public.{function} FROM PUBLIC, anon, authenticated;" in sql
        assert f"GRANT EXECUTE ON FUNCTION public.{function} TO service_role;" in sql
    assert sql.count("SECURITY INVOKER SET search_path = ''") == 4
    assert "SECURITY DEFINER" not in sql
    assert "GRANT SELECT ON analytics.route_inventory, analytics.route_usage, analytics.route_users TO commons_analytics_reader;" in sql
    views = re.findall(r"CREATE VIEW analytics\.\w+.*?;", sql, re.S)
    sources = {name for view in views for name in re.findall(r"(?:FROM|JOIN) ([\w.]+)", view)}
    assert sources == {f"public.{table}" for table in tables} | {"analytics.users"}


def test_middleware_adds_request_id_server_timing_and_logs_5xx(caplog):
    app, _ = build_app()
    client = TestClient(app, raise_server_exceptions=False)
    ok = client.get("/trips/items/7")
    assert ok.status_code == 200
    assert ok.headers["x-request-id"]
    assert ok.headers["server-timing"].startswith("app;dur=")

    echoed = client.get("/trips/items/7", headers={"X-Request-ID": "trace-abc_123"})
    assert echoed.headers["x-request-id"] == "trace-abc_123"

    with caplog.at_level(logging.WARNING, logger="route_usage"):
        boom = client.get("/trips/boom?secret=should-not-log")
    assert boom.status_code == 500
    assert any('"event":"server_error"' in rec.message and "should-not-log" not in rec.message for rec in caplog.records)


def test_launch_trace_links_session_frame_and_probe_without_logging_tickets(caplog):
    import json

    from cozy_perf.ring import PerfRing

    app = FastAPI()
    ring = PerfRing()
    app.add_middleware(RouteUsageMiddleware, usage=RouteUsage(), templates=RouteTemplates(app), perf_ring=ring)

    @app.post("/arcade/sessions")
    def session():
        return {}

    @app.get("/arcade/w/{ticket}/{asset_path:path}")
    def frame(ticket: str, asset_path: str):
        return PlainTextResponse("game", status_code=404 if ticket == "expired" else 200)

    client = TestClient(app)
    trace = "4f3a91c07be2d568"
    with caplog.at_level(logging.INFO, logger="route_usage"):
        client.post("/arcade/sessions", headers={"X-Request-ID": f"cz-{trace}-1"})
        first = client.get(f"/arcade/w/private-ticket/?cz_frame={trace}")
        probe = client.get(f"/arcade/w/expired/?cz_probe={trace}")
        client.get(f"/arcade/w/private-ticket/game.js?cz_frame={trace}")
        client.get("/arcade/w/private-ticket/?cz_frame=not-a-trace")
    assert first.headers["x-request-id"] == f"cz-{trace}-900001"
    assert probe.headers["x-request-id"] == f"cz-{trace}-900002"
    events = [json.loads(line) for line in ring.drain()[0]]
    assert [(e["launch_step"], e["status"]) for e in events] == [("session", 200), ("frame", 200), ("probe", 404)]
    assert all(e["request_id"].startswith(f"cz-{trace}-") and "first_byte_ms" in e for e in events)
    logs = [r.message for r in caplog.records if r.name == "route_usage"]
    assert len(logs) == 3
    assert "private-ticket" not in str(logs + events)
    assert "cz_frame=" not in str(logs + events)
