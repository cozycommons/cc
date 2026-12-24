import httpx
import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken

from cc_mcp import server
from cc_mcp.registry import PROVIDERS
from sprout_mcp import agent_tools
from tests.test_commons_agent_tools import Database

TOKEN = "synthetic-sprout-bearer"
SECRET = "s" * 64


@pytest.fixture
def sprout(monkeypatch):
    db = Database()
    db.settings[(db.user.id, "sprout")] = {"user_id": db.user.id, "project_id": "sprout", "enabled": True}
    token = AccessToken(token=TOKEN, client_id="test", scopes=[server.READ_SCOPE, server.EDIT_SCOPE])
    monkeypatch.setattr(server, "get_access_token", lambda: token)
    monkeypatch.setenv("APPS_MANAGER_CALLER_SECRET", SECRET)
    calls = []

    def upstream(request):
        calls.append(request)
        assert request.url.host == "sprout.cozycommons.dev"
        assert request.headers["authorization"] == "Bearer " + TOKEN
        assert request.headers["x-commons-apps-caller"] == SECRET
        assert "x-commons-app-user" not in request.headers
        assert "x-commons-app-caller" not in request.headers
        if request.url.path == "/api/sprout/state":
            return httpx.Response(200, json={"prefs": {"primary_lane": "cantonese"}, "stats": {"due_cards": 2}})
        if request.url.path == "/api/sprout/corpus/ingest":
            return httpx.Response(200, json={"inserted": 1, "duplicates": 0, "cards_added": 1})
        if request.url.path == "/api/sprout/sql":
            return httpx.Response(200, json={"mode": "write", "bookmark": "bm-1", "rows_written": 1})
        return httpx.Response(200, json={"ok": True})

    make_client = agent_tools._make_client
    monkeypatch.setattr(agent_tools, "_make_client", lambda: make_client(transport=httpx.MockTransport(upstream)))
    return server.build_server(db, PROVIDERS), db, token, calls


@pytest.mark.asyncio
async def test_sprout_tools_forward_auth_and_enforce_sql_dry_run(sprout):
    mcp, _, _, calls = sprout
    async with Client(mcp) as client:
        tools = {tool.name: tool for tool in await client.list_tools() if tool.name.startswith("sprout_")}
        assert set(tools) == {
            "sprout_overview",
            "sprout_phrase_packs",
            "sprout_search_corpus",
            "sprout_tutor_brief",
            "sprout_ingest_corpus",
            "sprout_review_card",
            "sprout_sql",
        }
        assert tools["sprout_overview"].annotations.readOnlyHint is True
        assert tools["sprout_sql"].annotations.destructiveHint is True

        overview = (await client.call_tool("sprout_overview", {})).data
        assert overview["prefs"]["primary_lane"] == "cantonese"

        ingested = (await client.call_tool("sprout_ingest_corpus", {
            "items": [{"language": "cantonese", "text": "唔該借借", "reading": "m4 goi1 ze3 ze3", "english": "Excuse me"}],
            "add_to_review": True,
        })).data
        assert ingested["inserted"] == 1

        preview = (await client.call_tool("sprout_sql", {
            "sql": "DELETE FROM user_corpus WHERE id = ?",
            "params": ["c-1"],
            "mode": "write",
        })).data
        assert preview["dry_run"] is True
        assert [c.url.path for c in calls] == ["/api/sprout/state", "/api/sprout/corpus/ingest"]

        executed = (await client.call_tool("sprout_sql", {
            "sql": "DELETE FROM user_corpus WHERE id = ?",
            "params": ["c-1"],
            "mode": "write",
            "dry_run": False,
        })).data
        assert executed["bookmark"] == "bm-1"
        assert calls[-1].url.path == "/api/sprout/sql"


@pytest.mark.asyncio
async def test_sprout_rejects_unexpected_arguments(sprout):
    mcp, _, _, _ = sprout
    async with Client(mcp) as client:
        with pytest.raises(ToolError, match="Unexpected Sprout tool arguments"):
            await client.call_tool("sprout_overview", {"extra": True})
