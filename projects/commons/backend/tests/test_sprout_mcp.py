import json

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
        return httpx.Response(200, json={"ok": True})

    make_client = agent_tools._make_client
    monkeypatch.setattr(agent_tools, "_make_client", lambda: make_client(transport=httpx.MockTransport(upstream)))
    return server.build_server(db, PROVIDERS), db, token, calls


READ_TOOLS = {"sprout_overview", "sprout_phrase_packs", "sprout_search_corpus", "sprout_tutor_brief", "sprout_list_cards"}
DELETE_TOOLS = {"sprout_delete_card", "sprout_delete_corpus_item"}
DESTRUCTIVE_TOOLS = DELETE_TOOLS | {"sprout_save_level_set", "sprout_set_course_progress"}
EDIT_TOOLS = DESTRUCTIVE_TOOLS | {
    "sprout_ingest_corpus", "sprout_review_card", "sprout_create_card", "sprout_save_tutor_session",
}
CARD = {
    "english": "Excuse me", "canto_trad": "唔該借借", "canto_jyutping": "m4 goi1 ze3 ze3", "mando_trad": "借過一下",
    "mando_pinyin": "jiè guò yí xià", "bridge_note": "Same idea", "source_kind": "chat", "source_id": "turn-1", "pack_id": "",
}
LEVEL = {"lane": "mandarin", "ear_band": 2, "tone_score": 72.5, "read_band": 1, "speak_band": 4, "summary": "Steady"}
SESSION = {"lane": "cantonese", "title": "Class 1", "raw_notes": "唔該借借", "ingest_lines": False, "add_to_review": True}
PROGRESS = {"lesson_id": "lesson-1", "course_id": "course-1", "completed": False}


@pytest.mark.asyncio
async def test_sprout_lists_typed_tools_without_raw_sql(sprout):
    mcp, _, _, _ = sprout
    async with Client(mcp) as client:
        tools = {tool.name: tool for tool in await client.list_tools() if tool.name.startswith("sprout_")}
    assert set(tools) == READ_TOOLS | EDIT_TOOLS
    for name, tool in tools.items():
        hints = tool.annotations
        assert (hints.readOnlyHint, hints.destructiveHint, hints.openWorldHint) == (name in READ_TOOLS, name in DESTRUCTIVE_TOOLS, False)
        assert ("dry_run" in tool.inputSchema["properties"]) is (name in DELETE_TOOLS)
        assert tool.inputSchema["additionalProperties"] is False


@pytest.mark.asyncio
async def test_sprout_tools_forward_auth(sprout):
    mcp, _, _, calls = sprout
    async with Client(mcp) as client:
        overview = (await client.call_tool("sprout_overview", {})).data
        assert overview["prefs"]["primary_lane"] == "cantonese"

        ingested = (await client.call_tool("sprout_ingest_corpus", {
            "items": [{"language": "cantonese", "text": "唔該借借", "reading": "m4 goi1 ze3 ze3", "english": "Excuse me"}],
            "add_to_review": True,
        })).data
        assert ingested["inserted"] == 1
        assert [c.url.path for c in calls] == ["/api/sprout/state", "/api/sprout/corpus/ingest"]


@pytest.mark.asyncio
@pytest.mark.parametrize("tool,arguments,path", [
    ("sprout_create_card", CARD, "/cards"),
    ("sprout_save_level_set", LEVEL, "/level-set"),
    ("sprout_save_tutor_session", SESSION, "/tutor"),
    ("sprout_set_course_progress", PROGRESS, "/course-progress"),
])
async def test_sprout_writes_post_their_arguments(sprout, tool, arguments, path):
    mcp, _, _, calls = sprout
    async with Client(mcp) as client:
        await client.call_tool(tool, arguments)
    [call] = calls
    assert (call.method, call.url.path) == ("POST", "/api/sprout" + path)
    assert json.loads(call.content) == arguments


@pytest.mark.asyncio
async def test_sprout_lists_cards_by_page(sprout):
    mcp, _, _, calls = sprout
    async with Client(mcp) as client:
        await client.call_tool("sprout_list_cards", {})
        await client.call_tool("sprout_list_cards", {"after": "a&b=c"})
    assert [(c.method, c.url.path, dict(c.url.params)) for c in calls] == [
        ("GET", "/api/sprout/cards", {}), ("GET", "/api/sprout/cards", {"after": "a&b=c"})]


@pytest.mark.asyncio
@pytest.mark.parametrize("tool,key,collection", [
    ("sprout_delete_card", "card_id", "cards"),
    ("sprout_delete_corpus_item", "item_id", "corpus"),
])
async def test_sprout_deletes_preview_first_and_escape_the_id(sprout, tool, key, collection):
    mcp, _, _, calls = sprout
    async with Client(mcp) as client:
        preview = (await client.call_tool(tool, {key: "id-1"})).data
        assert preview["dry_run"] is True and preview["id"] == "id-1"
        assert "has not been checked against Sprout" in preview["message"]
        for dots in (".", ".."):
            with pytest.raises(ToolError, match="Use an exact ID"):
                await client.call_tool(tool, {key: dots, "dry_run": False})
        assert calls == []

        await client.call_tool(tool, {key: "../state?x=1#y%2F語", "dry_run": False})
    [call] = calls
    assert call.method == "DELETE"
    assert call.url.raw_path == f"/api/sprout/{collection}/..%2Fstate%3Fx%3D1%23y%252F%E8%AA%9E".encode()


@pytest.mark.asyncio
async def test_sprout_says_when_the_item_to_delete_is_not_there(sprout, monkeypatch):
    mcp, _, _, _ = sprout
    missing = httpx.MockTransport(lambda _: httpx.Response(404, json={"detail": "Not Found"}))
    monkeypatch.setattr(agent_tools, "_make_client", lambda: httpx.AsyncClient(transport=missing))
    async with Client(mcp) as client:
        for tool, key in (("sprout_delete_card", "card_id"), ("sprout_delete_corpus_item", "item_id")):
            with pytest.raises(ToolError, match="No item with that ID; it may already be deleted"):
                await client.call_tool(tool, {key: "gone", "dry_run": False})
        with pytest.raises(ToolError, match="The Sprout resource is unavailable"):
            await client.call_tool("sprout_overview", {})


@pytest.mark.asyncio
@pytest.mark.parametrize("source_kind", ["phrase-pack", "watch", "corpus", "tutor", " watch "])
async def test_sprout_keeps_its_own_source_kinds_for_itself(sprout, source_kind):
    mcp, _, _, calls = sprout
    async with Client(mcp) as client:
        with pytest.raises(ToolError, match="source_kind is reserved"):
            await client.call_tool("sprout_create_card", {**CARD, "source_kind": source_kind})
    assert calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("tool,arguments", [
    ("sprout_list_cards", {"after": "x" * 129}),
    ("sprout_create_card", {**CARD, "english": ""}),
    ("sprout_create_card", {**CARD, "canto_trad": " ", "mando_trad": ""}),
    ("sprout_delete_card", {"card_id": "", "dry_run": False}),
    ("sprout_delete_card", {"card_id": "card-1", "dry_run": "false"}),
    ("sprout_delete_corpus_item", {"item_id": "x" * 129, "dry_run": False}),
    ("sprout_save_level_set", {**LEVEL, "lane": "klingon"}),
    ("sprout_save_level_set", {**LEVEL, "ear_band": 5}),
    ("sprout_save_level_set", {**LEVEL, "ear_band": "2"}),
    ("sprout_save_level_set", {**LEVEL, "tone_score": "70"}),
    ("sprout_save_level_set", {**LEVEL, "tone_score": 100.5}),
    ("sprout_save_tutor_session", {**SESSION, "raw_notes": "x" * 12001}),
    ("sprout_save_tutor_session", {**SESSION, "ingest_lines": 1}),
    ("sprout_set_course_progress", {**PROGRESS, "lesson_id": "lesson\n1"}),
    ("sprout_set_course_progress", {**PROGRESS, "completed": "yes"}),
])
async def test_sprout_refuses_invalid_arguments_before_calling_the_app(sprout, tool, arguments):
    mcp, _, _, calls = sprout
    async with Client(mcp) as client:
        with pytest.raises(ToolError):
            await client.call_tool(tool, arguments)
    assert calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("tool,arguments", [
    ("sprout_overview", {}),
    ("sprout_delete_card", {"card_id": "card-1"}),
    ("sprout_create_card", CARD),
])
async def test_sprout_rejects_unexpected_arguments(sprout, tool, arguments):
    mcp, _, _, calls = sprout
    async with Client(mcp) as client:
        with pytest.raises(ToolError, match="Unexpected Sprout tool arguments"):
            await client.call_tool(tool, {**arguments, "extra": True})
    assert calls == []
