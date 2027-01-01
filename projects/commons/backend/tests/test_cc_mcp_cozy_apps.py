import json
from pathlib import Path

import httpx
import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken

from cc_mcp import cozy_apps, server
from cc_mcp.commons_tools import CATALOG as UNCONNECTED
from tests.test_commons_agent_tools import Database

SCHEMA = {"type": "object", "properties": {"title": {"type": "string", "minLength": 1}}, "required": ["title"]}
BOOK = {"title": "Synthetic"}
SPEC = {"description": "Add a book", "inputSchema": SCHEMA, "example": BOOK}
NAME = "my_books_addBook"


def test_sdk_catalog_uses_only_registered_app_hosts():
    root = Path(__file__).resolve().parents[4]
    manifest = json.loads((root / "infra/apps/edge/apps.json").read_text())
    hosts = {entry["slug"]: entry["host"] for entry in manifest["apps"]}
    allowed = (root / "infra/api-egress/hosts.txt").read_text().splitlines()
    for app in cozy_apps.CATALOG:
        assert hosts[app] == f"{app}.cozycommons.dev"
        assert hosts[app] in allowed
        assert app not in {project.id for project in UNCONNECTED}


@pytest.mark.parametrize(("app", "action"), [
    ("api", "addBook"), ("cc-app-edge", "addBook"), ("books/alt", "addBook"),
    ("books", "../secret"), ("books", "a" * 64),
])
def test_sdk_rejects_bad_declarations(app, action):
    with pytest.raises(ValueError):
        cozy_apps.app_provider(app, {action: SPEC})


@pytest.fixture
def books(monkeypatch):
    db = Database()
    db.settings[(db.user.id, "my-books")] = {"user_id": db.user.id, "project_id": "my-books", "enabled": True}
    token = AccessToken(token="synthetic", client_id="test", scopes=[server.READ_SCOPE, server.EDIT_SCOPE])
    monkeypatch.setattr(server, "get_access_token", lambda: token)
    monkeypatch.setenv("APPS_MANAGER_CALLER_SECRET", "fixture" * 8)
    calls = []
    responses = []

    def upstream(request):
        calls.append(request)
        assert request.url == "https://my-books.cozycommons.dev/api/actions/addBook"
        assert request.method == "POST"
        assert request.headers["authorization"] == "Bearer synthetic"
        assert request.headers["x-commons-apps-caller"] == "fixture" * 8
        assert "x-commons-app-user" not in request.headers
        assert json.loads(request.content) == BOOK
        return responses.pop()

    make_client = cozy_apps._make_client
    monkeypatch.setattr(cozy_apps, "_make_client", lambda: make_client(transport=httpx.MockTransport(upstream)))
    provider = cozy_apps.app_provider("my-books", {"addBook": SPEC, "other": SPEC})
    return server.build_server(db, (provider,)), db, token, calls, responses


@pytest.mark.asyncio
async def test_sdk_schema_and_session(books):
    mcp, _, token, calls, responses = books
    async with Client(mcp) as client:
        tools = {tool.name: tool for tool in await client.list_tools()}
        assert tools[NAME].inputSchema == {**SCHEMA, "additionalProperties": False}
        assert tools[NAME].annotations.destructiveHint
        responses.append(httpx.Response(200, json=BOOK))
        assert (await client.call_tool(NAME, BOOK)).data == BOOK
        responses.append(httpx.Response(200, json=[BOOK]))
        assert (await client.call_tool(NAME, BOOK)).data == {"result": [BOOK]}
        token.scopes.remove(server.EDIT_SCOPE)
        with pytest.raises(ToolError, match="Missing permission"):
            await client.call_tool(NAME, BOOK)
        assert len(calls) == 2


@pytest.mark.asyncio
async def test_sdk_denies_disabled_project_and_malformed_input_before_egress(books):
    mcp, db, _, calls, _ = books
    async with Client(mcp) as client:
        for arguments in [{}, {"title": ""}, {**BOOK, "user_id": "foreign"}, {"title": 42}]:
            with pytest.raises(ToolError, match=cozy_apps.INVALID):
                await client.call_tool(NAME, arguments)
        db.settings[(db.user.id, "my-books")]["enabled"] = False
        with pytest.raises(ToolError, match="not enabled"):
            await client.call_tool(NAME, BOOK)
        assert not calls


@pytest.mark.asyncio
@pytest.mark.parametrize("response", [
    httpx.Response(302, headers={"Location": "https://other.example.test"}, text="private"),
    httpx.Response(500, text="private"),
    httpx.Response(200, text="private"),
    httpx.Response(200, json={"private": "a" * cozy_apps.MAX_BYTES}),
])
async def test_sdk_sanitizes_errors_and_limits_responses(books, response):
    mcp, _, _, calls, responses = books
    responses.append(response)
    async with Client(mcp) as client:
        with pytest.raises(ToolError) as error:
            await client.call_tool(NAME, BOOK)
        assert str(error.value) == cozy_apps.FAILED
        assert len(calls) == 1
