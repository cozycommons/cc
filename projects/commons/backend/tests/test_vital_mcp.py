import json

import httpx
import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken
from gotrue.errors import AuthApiError, AuthRetryableError

from cc_mcp import server
from cc_mcp.registry import PROVIDERS
from tests.test_commons_agent_tools import Database
from vital_mcp import agent_tools

TOKEN = "synthetic-vital-bearer"
SECRET = "v" * 64
NOW = {"people": 0, "at": "2026-12-10T07:00:00-05:00", "typical": None}
WEEK = {"from": "2025-11-06", "to": "2026-11-06", "samples": 13542, "hours": [[None, 0] * 12 for _ in range(7)]}


@pytest.fixture
def vital(monkeypatch):
    db = Database()
    db.settings[(db.user.id, "vital")] = {"user_id": db.user.id, "project_id": "vital", "enabled": True}
    token = AccessToken(token=TOKEN, client_id="test", scopes=[server.READ_SCOPE])
    monkeypatch.setattr(server, "get_access_token", lambda: token)
    monkeypatch.setenv("APPS_MANAGER_CALLER_SECRET", SECRET)
    calls = []
    responses = {
        "/api/vital/now": httpx.Response(200, json={**NOW, "debug": SECRET}),
        "/api/vital/week": httpx.Response(200, json=WEEK),
    }

    def upstream(request):
        calls.append(request)
        assert request.url == "https://vital.cozycommons.dev" + request.url.path
        assert request.method == "GET"
        assert request.headers["authorization"] == "Bearer " + TOKEN
        assert request.headers["x-commons-apps-caller"] == SECRET
        assert "x-commons-app-user" not in request.headers
        assert "x-commons-app-caller" not in request.headers
        response = responses[request.url.path]
        if isinstance(response, httpx.HTTPError):
            raise response
        return response

    make_client = agent_tools._make_client
    monkeypatch.setattr(agent_tools, "_make_client", lambda: make_client(transport=httpx.MockTransport(upstream)))
    return server.build_server(db, PROVIDERS), db, token, calls, responses


@pytest.mark.asyncio
async def test_vital_tools_are_read_only_and_forward_the_verified_bearer(vital):
    mcp, db, _, calls, _ = vital
    verifications = []
    get_user = db.auth.get_user

    def verify_user(token):
        verifications.append(token)
        return get_user(token)

    db.auth.get_user = verify_user
    async with Client(mcp) as client:
        tools = {tool.name: tool for tool in await client.list_tools() if tool.name.startswith("vital_")}
        assert set(tools) == {"vital_now", "vital_week"}
        for tool in tools.values():
            assert tool.inputSchema["properties"] == {}
            assert tool.inputSchema["additionalProperties"] is False
            assert tool.annotations.readOnlyHint is True
            assert tool.annotations.destructiveHint is False

        assert (await client.call_tool("vital_now", {})).data == NOW
        assert (await client.call_tool("vital_week", {})).data == WEEK

    assert verifications and set(verifications) == {TOKEN}
    assert [request.url.path for request in calls] == ["/api/vital/now", "/api/vital/week"]


@pytest.mark.asyncio
@pytest.mark.parametrize(("denial", "message"), [
    ("anonymous", "Sign in to Cozy Commons"),
    ("scope", "Missing permission"),
    ("legacy", "approved before VITAL Brooklyn"),
    ("disabled", "VITAL Brooklyn is not enabled"),
    ("expired", "sign-in expired"),
    ("outage", "sign-in could not be checked"),
    ("no_secret", "Apps hosting is not configured"),
    ("arguments", "Unexpected VITAL tool arguments"),
])
async def test_vital_rejects_unauthorized_or_invalid_calls_before_egress(vital, monkeypatch, denial, message):
    mcp, db, token, calls, _ = vital
    arguments = {}
    if denial == "anonymous":
        monkeypatch.setattr(server, "get_access_token", lambda: None)
    elif denial == "scope":
        token.scopes.clear()
    elif denial == "legacy":
        token.claims = {"_legacy_grants": {"workout": ["read"]}}
    elif denial == "disabled":
        db.settings[(db.user.id, "vital")]["enabled"] = False
    elif denial in {"expired", "outage"}:
        def verify_user(_token):
            if denial == "expired":
                raise AuthApiError("Invalid bearer", 403, "session_not_found")
            raise AuthRetryableError("ConnectionTerminated", 0)

        db.auth.get_user = verify_user
    elif denial == "no_secret":
        monkeypatch.delenv("APPS_MANAGER_CALLER_SECRET")
    elif denial == "arguments":
        arguments = {"user_id": "foreign", "url": "https://other.example.test"}

    async with Client(mcp) as client:
        with pytest.raises(ToolError, match=message):
            await client.call_tool("vital_now", arguments)
    assert not calls


@pytest.mark.asyncio
@pytest.mark.parametrize(("response", "message"), [
    (httpx.Response(503, text=SECRET), "VITAL is temporarily unavailable."),
    (httpx.ReadTimeout(SECRET), agent_tools.REQUEST_FAILED),
    (httpx.Response(200, text=SECRET), agent_tools.REQUEST_FAILED),
    (httpx.Response(200, text=" " * agent_tools.MAX_RESPONSE_BYTES + json.dumps(NOW)), agent_tools.REQUEST_FAILED),
    (httpx.Response(302, headers={"Location": "https://other.example.test"}, text=SECRET), agent_tools.REQUEST_FAILED),
])
async def test_vital_sanitizes_upstream_failures(vital, response, message):
    mcp, _, _, calls, responses = vital
    responses["/api/vital/now"] = response
    async with Client(mcp) as client:
        with pytest.raises(ToolError) as error:
            await client.call_tool("vital_now", {})
    assert str(error.value) == message
    assert len(calls) == 1
