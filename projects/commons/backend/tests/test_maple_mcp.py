"""Smoke tests for the Maple telemetry MCP tools (in-memory client)."""

import json
from types import SimpleNamespace

import httpx
import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError

from maple import accounts, logic, mcp_server
from tests.maple_fakes import FakeSupabase
from tests.test_maple_logic import ENTRY


@pytest.fixture()
def db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setenv("SUPABASE_URL", "http://localhost:54321")
    monkeypatch.setenv("SUPABASE_SERVICE_KEY", "test-service-key")
    monkeypatch.setattr(mcp_server, "shared_service_client", lambda: fake)
    return fake


@pytest.fixture()
def token(db):
    created = accounts.create_account(db, "warner")
    logic.ingest_runs(db, created["id"], [dict(ENTRY)])
    return created["token"]


async def call(tool, **arguments):
    async with Client(mcp_server.mcp) as client:
        result = await client.call_tool(tool, arguments)
    return json.loads(result.content[0].text)


@pytest.mark.asyncio
async def test_get_me(db, token):
    assert (await call("get_me", api_token=token))["label"] == "warner"


@pytest.mark.asyncio
async def test_get_recent_exp_runs(db, token):
    body = await call("get_recent_exp_runs", api_token=token)
    assert len(body["runs"]) == 1
    assert body["runs"][0]["map"] == "Cave of Evil Eye III"
    assert body["runs"][0]["exp_per_hour"] == 109994.0


@pytest.mark.asyncio
async def test_get_exp_runs_by_map(db, token):
    body = await call("get_exp_runs_by_map", api_token=token, map="Cave of Evil Eye III")
    assert len(body["runs"]) == 1
    body = await call("get_exp_runs_by_map", api_token=token, map="Nowhere")
    assert body["runs"] == []


@pytest.mark.asyncio
async def test_get_best_exp_rates(db, token):
    body = await call("get_best_exp_rates", api_token=token)
    assert body["maps"][0]["map"] == "Cave of Evil Eye III"
    assert body["maps"][0]["best_exp_per_hour"] == 109994.0


@pytest.mark.asyncio
async def test_bad_token_rejected(db):
    with pytest.raises(ToolError):
        await call("get_recent_exp_runs", api_token="ccm_" + "x" * 43)


APP_TOKEN = "ccm_" + "a" * 43
SIGN_IN = "Bearer synthetic-session"
CALLS = {
    "get_me": {}, "get_recent_exp_runs": {}, "get_exp_runs_by_map": {"map": "Cave & Co"}, "get_best_exp_rates": {"level": 37},
}


@pytest.fixture()
def app(db, monkeypatch):
    """The Maple app stands in for Postgres, which nothing may touch."""
    monkeypatch.setenv("MAPLE_APP_URL", mcp_server.APP_URL)
    monkeypatch.setenv("APPS_MANAGER_CALLER_SECRET", "fixture" * 8)

    def forbidden():
        raise AssertionError("Postgres was read")

    monkeypatch.setattr(mcp_server, "shared_service_client", forbidden)
    state = SimpleNamespace(requests=[], reply=httpx.Response(200, json={}), headers={"Authorization": SIGN_IN})
    monkeypatch.setattr(mcp_server.mcp, "get_context", lambda: SimpleNamespace(
        request_context=SimpleNamespace(request=state.headers is not None and SimpleNamespace(headers=state.headers))))

    def upstream(request):
        state.requests.append(request)
        if isinstance(state.reply, Exception):
            raise state.reply
        return state.reply

    real = mcp_server._make_client

    def client():
        made = real()
        assert made.follow_redirects is False
        made._transport = httpx.MockTransport(upstream)
        made._mounts = {}
        return made

    monkeypatch.setattr(mcp_server, "_make_client", client)
    return state


@pytest.mark.asyncio
async def test_app_reads_carry_the_sign_in_caller_and_account(app):
    run, best = {"run_id": "r", "map": "Cave & Co"}, [{"map": "A"}, {"map": "B"}]
    for tool, arguments, path, query, reply, expected in (
        ("get_me", {}, "me", {}, {"id": "a", "label": "x", "extra": 1}, {"id": "a", "label": "x"}),
        ("get_recent_exp_runs", {"limit": 999}, "runs", {"limit": "200"}, {"runs": [run]}, {"runs": [run]}),
        ("get_exp_runs_by_map", {"map": "Cave & Co", "limit": 0}, "runs", {"limit": "1", "map": "Cave & Co"}, {"runs": []}, {"runs": []}),
        ("get_best_exp_rates", {"level": 37, "limit": 1}, "summary", {"level": "37"}, {"maps": best}, {"maps": best[:1]}),
        ("get_best_exp_rates", {}, "summary", {}, {"maps": best}, {"maps": best}),
    ):
        app.reply = httpx.Response(200, json=reply)
        assert await call(tool, api_token=APP_TOKEN, **arguments) == expected
        request = app.requests[-1]
        assert request.method == "GET"
        assert str(request.url.copy_with(query=None)) == f"{mcp_server.APP_URL}/api/maple/{path}"
        assert dict(request.url.params) == query
        assert request.headers["Authorization"] == SIGN_IN
        assert request.headers["X-Commons-Apps-Caller"] == "fixture" * 8
        assert request.headers["X-Cozy-Bridge-Token"] == APP_TOKEN


@pytest.mark.asyncio
@pytest.mark.parametrize("reply", [
    *(httpx.Response(status, text="synthetic-private") for status in (400, 401, 403, 404, 422, 429, 500, 503)),
    httpx.Response(302, headers={"Location": "https://example.invalid/synthetic-private"}),
    httpx.Response(200, text="synthetic-private"), httpx.Response(200, json=["synthetic-private"]),
    httpx.Response(200, json={"runs": "synthetic-private"}), httpx.Response(200, content=b" " * (2 * 1024 * 1024 + 1)),
    httpx.ConnectError("synthetic-private"), httpx.ReadTimeout("synthetic-private"),
])
async def test_app_failures_are_sanitized(app, reply):
    app.reply = reply
    with pytest.raises(ToolError) as error:
        await call("get_recent_exp_runs", api_token=APP_TOKEN)
    for private in ("synthetic", APP_TOKEN, "fixture", "http"):
        assert private not in str(error.value)
    assert len(app.requests) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("tool", CALLS)
async def test_app_mode_sends_nothing_without_a_sign_in_token_and_address(app, monkeypatch, tool):
    async def refused(message, api_token=APP_TOKEN):
        with pytest.raises(ToolError, match=message) as error:
            await call(tool, api_token=api_token, **CALLS[tool])
        assert APP_TOKEN not in str(error.value)

    for token in ("", "ccm_short", APP_TOKEN + "\r\nX-Evil: 1", "cce_" + "a" * 43):
        await refused("invalid api_token", token)
    for headers in (None, {}, {"Authorization": "Basic x"}, {"Authorization": "Bearer "}, {"Authorization": f"Bearer {APP_TOKEN}"}):
        app.headers = headers
        await refused("Commons sign-in")
    app.headers = {"Authorization": SIGN_IN}
    monkeypatch.setenv("APPS_MANAGER_CALLER_SECRET", "short")
    await refused("not configured")
    for url in (mcp_server.APP_URL + "/", "http://maple.cozycommons.dev", mcp_server.APP_URL + ".example.invalid", " "):
        monkeypatch.setenv("MAPLE_APP_URL", url)
        await refused("not configured")
    assert not app.requests


@pytest.mark.asyncio
async def test_blank_app_address_keeps_postgres(db, token, monkeypatch):
    monkeypatch.setenv("MAPLE_APP_URL", "")
    assert (await call("get_me", api_token=token))["label"] == "warner"


def test_sign_in_comes_from_the_real_http_request(app, monkeypatch):
    """The fixture above fakes the MCP context, so check that a mounted server really fills it."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from mcp.server.transport_security import TransportSecuritySettings

    from mcp_validation import FastMCP

    server = FastMCP("maple-http", stateless_http=True, json_response=True,
                     transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False))
    server.tool()(mcp_server.get_me)
    monkeypatch.setattr(mcp_server, "mcp", server)
    web = FastAPI(lifespan=lambda _app: server.session_manager.run())
    web.mount("/telemetry/mcp", server.streamable_http_app())
    app.reply = httpx.Response(200, json={"id": "a", "label": "x"})
    with TestClient(web) as client:
        response = client.post("/telemetry/mcp/mcp", headers={"Authorization": SIGN_IN, "Accept": "application/json, text/event-stream"}, json={
            "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "get_me", "arguments": {"api_token": APP_TOKEN}}})
    assert response.json()["result"]["isError"] is False
    assert app.requests[0].headers["Authorization"] == SIGN_IN
