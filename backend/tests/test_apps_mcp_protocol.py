"""Apps MCP contracts on both native dispatchers."""
from types import SimpleNamespace

import httpx
import pytest
from fastmcp import Client, FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken
from mcp.server.fastmcp.exceptions import ToolError as StdioToolError

from app_runtime import agent_tools, mcp_server
from cc_mcp import server
from mcp_validation import ToolArgumentErrors

TOOLS = {"list_apps", "create_app", "set_app_member", "ask_app", "app_status"}


@pytest.fixture
def hosted(monkeypatch):
    holder = SimpleNamespace(token=AccessToken(token="synthetic", client_id="test",
                                               scopes=[server.READ_SCOPE, server.EDIT_SCOPE]))
    monkeypatch.setattr(server, "get_access_token", lambda: holder.token)

    async def signed_in(token):
        assert token is holder.token
        return SimpleNamespace(id="synthetic-owner")

    mcp = FastMCP("Apps Steward protocol test")
    mcp.add_middleware(ToolArgumentErrors())
    agent_tools.register_tools(mcp, SimpleNamespace(signed_in_user=signed_in))
    return mcp, holder


@pytest.mark.asyncio
async def test_catalogs_expose_only_steward_tools(hosted):
    mcp, _ = hosted
    async with Client(mcp) as client:
        tools = {tool.name: tool for tool in await client.list_tools()}
    assert tools.keys() == TOOLS
    assert {tool.name for tool in await mcp_server.mcp.list_tools()} == TOOLS
    assert tools["app_status"].annotations.readOnlyHint
    assert tools["ask_app"].annotations.destructiveHint
    assert agent_tools.provider.tools["ask_app"] == "edit"
    assert agent_tools.provider.tools["app_status"] == "read"
    assert all(t.inputSchema["additionalProperties"] is False for t in tools.values())


@pytest.mark.asyncio
@pytest.mark.parametrize("arguments", [
    {"app": "trip", "instruction": "secret-sentinel"},
    {"app": "trip", "instruction": " ", "idempotency_key": "once"},
    {"app": "trip", "instruction": "update", "idempotency_key": " "},
    {"app": "trip", "instruction": "update", "idempotency_key": "once", "secret-sentinel": 1},
])
async def test_validation_denies_without_manager_call(hosted, monkeypatch, arguments):
    mcp, _ = hosted
    calls = []

    async def request(*args):
        calls.append(args)

    monkeypatch.setattr(agent_tools, "request", request)
    async with Client(mcp) as client:
        result = await client.call_tool("ask_app", arguments, raise_on_error=False)
    assert result.is_error and not calls
    assert "secret-sentinel" not in repr(result.content)


@pytest.mark.asyncio
async def test_scope_and_idempotency_forwarding(hosted, monkeypatch):
    mcp, holder = hosted
    calls = []

    async def request(*args):
        calls.append(args)
        return {"id": 3}

    monkeypatch.setattr(agent_tools, "request", request)
    arguments = {"app": "trip", "instruction": "update", "idempotency_key": "once"}
    async with Client(mcp) as client:
        for _ in range(2):
            assert (await client.call_tool("ask_app", arguments)).structured_content == {"id": 3}
        holder.token.scopes[:] = [server.READ_SCOPE]
        denied = await client.call_tool("ask_app", arguments, raise_on_error=False)
        await client.call_tool("app_status", {"app": "trip"})
    assert "commons:edit" in repr(denied.content)
    assert calls == [
        ("synthetic", "POST", "/api/apps/trip/steward", {"instruction": "update", "idempotency_key": "once"}),
        ("synthetic", "POST", "/api/apps/trip/steward", {"instruction": "update", "idempotency_key": "once"}),
        ("synthetic", "GET", "/api/apps/trip/status"),
    ]


@pytest.mark.asyncio
async def test_manager_bridge_uses_only_canonical_host_and_caller_header(monkeypatch):
    monkeypatch.setenv("APPS_MANAGER_URL", "https://boat.dev")
    with pytest.raises(ToolError, match="not configured"):
        await agent_tools.request("user", "GET", "/api/apps")

    monkeypatch.setenv("APPS_MANAGER_URL", "https://apps.cozycommons.dev")
    monkeypatch.setenv("APPS_MANAGER_CALLER_SECRET", "c" * 64)

    def serve(request):
        assert request.url.host == "apps.cozycommons.dev"
        assert request.headers["authorization"] == "Bearer user"
        assert request.headers["x-commons-apps-caller"] == "c" * 64
        return httpx.Response(502, text="private-sentinel")

    with pytest.MonkeyPatch.context() as patch:
        real_client = httpx.AsyncClient
        patch.setattr(agent_tools.httpx, "AsyncClient",
                      lambda **kwargs: real_client(transport=httpx.MockTransport(serve), **kwargs))
        with pytest.raises(ToolError) as error:
            await agent_tools.request("user", "GET", "/api/apps")
        assert "private-sentinel" not in str(error.value)


@pytest.mark.asyncio
async def test_stdio_rejects_unknown_fields_before_dispatch(monkeypatch):
    calls = []
    monkeypatch.setattr(mcp_server, "call", lambda *args: calls.append(args))
    with pytest.raises(StdioToolError) as error:
        await mcp_server.mcp.call_tool("ask_app", {"app": "trip", "instruction": "update",
            "idempotency_key": "once", "private-sentinel": "secret"})
    assert "private-sentinel" not in str(error.value)
    assert not calls
