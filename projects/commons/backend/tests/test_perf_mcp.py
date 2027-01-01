import httpx
import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken

from cc_mcp import server
from cc_mcp.registry import PROVIDERS
from perf_mcp import agent_tools
from tests.test_commons_agent_tools import Database

TOKEN = "synthetic-perf-bearer"
SECRET = "p" * 64
ISSUES = [{"id": f"PERF-{n}", "severity": severity} for n, severity in enumerate(("critical", "high", "medium", "low"), 1)]
SNAPSHOT = {
    "built_at": "2026-12-20T10:30:00Z", "slo_ms": 10_000, "today": {"row_writes": 10}, "issues": ISSUES, "partial": False,
    "api": {"slow_request": 1}, "fridge": {"thaws": 0}, "builds": [],
    "apps": [{"app": "commons"}],
    "surfaces": [{"app": "commons", "surface": "kids"}, {"app": "commons", "surface": "arcade"}],
    "last_day": [{"app": "commons", "surface": "kids", "name": "bath-time"}, {"app": "commons", "surface": "kids", "name": "_shelf"},
                 {"app": "commons", "surface": "arcade", "name": "halo-ce"}],
}
TOOLS = {"perf_inbox", "perf_issue", "perf_code", "perf_slo"}


@pytest.fixture
def perf(monkeypatch):
    db = Database()
    db.settings[(db.user.id, "perf")] = {"user_id": db.user.id, "project_id": "perf", "enabled": True}
    token = AccessToken(token=TOKEN, client_id="test", scopes=[server.READ_SCOPE])
    monkeypatch.setattr(server, "get_access_token", lambda: token)
    monkeypatch.setenv("APPS_MANAGER_CALLER_SECRET", SECRET)
    calls = []
    responses = {
        "/api/perf/inbox": httpx.Response(200, json={"issues": ISSUES}),
        "/api/perf/issues/PERF-1": httpx.Response(200, json={"issue": {"id": "PERF-1"}}),
        "/api/perf/code/CZ-CJF7-A8W5": httpx.Response(200, json={"photo_code": "CZ-CJF7-A8W5", "events": []}),
        "/api/perf/snapshot": httpx.Response(200, json=SNAPSHOT),
    }

    def upstream(request):
        calls.append(request)
        assert request.method == "GET"
        assert request.url.host == "perf.cozycommons.dev"
        assert request.headers["authorization"] == "Bearer " + TOKEN
        assert request.headers["x-commons-apps-caller"] == SECRET
        assert not [name for name in request.headers if name.startswith("x-commons-app-")]
        response = responses[request.url.path]
        if isinstance(response, httpx.HTTPError):
            raise response
        return response

    make_client = agent_tools._make_client
    monkeypatch.setattr(agent_tools, "_make_client", lambda: make_client(transport=httpx.MockTransport(upstream)))
    return server.build_server(db, PROVIDERS), db, token, calls, responses


@pytest.mark.asyncio
async def test_perf_tools_are_read_only_and_answer(perf):
    mcp, _, _, calls, _ = perf
    async with Client(mcp) as client:
        tools = {tool.name: tool for tool in await client.list_tools() if tool.name.startswith("perf_")}
        assert set(tools) == TOOLS
        for tool in tools.values():
            assert tool.inputSchema["additionalProperties"] is False
            assert tool.annotations.readOnlyHint is True and tool.annotations.destructiveHint is False

        assert (await client.call_tool("perf_inbox", {})).data == {"issues": ISSUES, "matching": 4}
        assert (await client.call_tool("perf_inbox", {"severity": "high", "limit": 1})).data == {"issues": ISSUES[:1], "matching": 2}
        assert (await client.call_tool("perf_issue", {"issue_id": "PERF-1"})).data == {"issue": {"id": "PERF-1"}}
        assert (await client.call_tool("perf_code", {"code": "CZ-CJF7-A8W5"})).data["events"] == []
        everything = (await client.call_tool("perf_slo", {})).data
        assert [len(everything[key]) for key in ("apps", "surfaces", "games")] == [1, 2, 3]
        assert "issues" not in everything and everything["today"] == {"row_writes": 10}
        one = (await client.call_tool("perf_slo", {"surface": "kids", "game": "bath-time"})).data
        assert one["games"] == [SNAPSHOT["last_day"][0]] and one["surfaces"] == [SNAPSHOT["surfaces"][0]]
    assert {request.method for request in calls} == {"GET"}


@pytest.mark.asyncio
@pytest.mark.parametrize(("denial", "message"), [
    ("anonymous", "Sign in to Cozy Commons"),
    ("scope", "Missing permission"),
    ("legacy", "approved before Perf"),
    ("disabled", "Perf is not enabled"),
    ("no_secret", "Apps hosting is not configured"),
])
async def test_perf_rejects_unauthorized_calls_before_egress(perf, monkeypatch, denial, message):
    mcp, db, token, calls, _ = perf
    if denial == "anonymous":
        monkeypatch.setattr(server, "get_access_token", lambda: None)
    elif denial == "scope":
        token.scopes.clear()
    elif denial == "legacy":
        token.claims = {"_legacy_grants": {"workout": ["read"]}}
    elif denial == "disabled":
        db.settings[(db.user.id, "perf")]["enabled"] = False
    elif denial == "no_secret":
        monkeypatch.delenv("APPS_MANAGER_CALLER_SECRET")
    async with Client(mcp) as client:
        with pytest.raises(ToolError, match=message):
            await client.call_tool("perf_inbox", {})
    assert not calls


@pytest.mark.asyncio
@pytest.mark.parametrize(("tool", "arguments"), [
    ("perf_inbox", {"url": "https://other.example.test"}), ("perf_inbox", {"limit": 1000}), ("perf_inbox", {"severity": "worst"}),
    ("perf_issue", {"issue_id": "PERF-1/status"}), ("perf_issue", {"issue_id": "../inbox"}), ("perf_code", {"code": "../snapshot"}),
    ("perf_slo", {"game": "../../etc"}),
])
async def test_perf_refuses_arguments_outside_the_schema_before_egress(perf, tool, arguments):
    mcp, _, _, calls, _ = perf
    async with Client(mcp) as client:
        with pytest.raises(ToolError):
            await client.call_tool(tool, arguments)
    assert not calls


@pytest.mark.asyncio
@pytest.mark.parametrize(("response", "message"), [
    (httpx.Response(403, text=SECRET), agent_tools.MESSAGES[403]),
    (httpx.Response(503, text=SECRET), agent_tools.MESSAGES[503]),
    (httpx.Response(302, headers={"Location": "https://other.example.test"}, text=SECRET), agent_tools.REQUEST_FAILED),
    (httpx.Response(200, text=SECRET), agent_tools.REQUEST_FAILED),
    (httpx.Response(200, json=[1]), agent_tools.REQUEST_FAILED),
    (httpx.Response(200, text=" " * agent_tools.MAX_RESPONSE_BYTES + "{}"), agent_tools.REQUEST_FAILED),
    (httpx.ReadTimeout(SECRET), agent_tools.REQUEST_FAILED),
])
async def test_perf_sanitizes_upstream_failures(perf, response, message):
    mcp, _, _, calls, responses = perf
    responses["/api/perf/inbox"] = response
    async with Client(mcp) as client:
        with pytest.raises(ToolError) as error:
            await client.call_tool("perf_inbox", {})
    assert str(error.value) == message
    assert len(calls) == 1
