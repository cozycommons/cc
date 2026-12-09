"""Unit tests for the Cozy Chat MCP provider (projects/commons/backend/cc_mcp/chat_tools.py)."""
from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken

from cc_mcp.chat_tools import provider as chat_provider
from cc_mcp.commons_tools import provider as commons_provider
from cc_mcp.server import EDIT_SCOPE, READ_SCOPE, build_server
from tests.test_commons_agent_tools import Database


def _make_server(monkeypatch, handler, *, scopes=(READ_SCOPE, EDIT_SCOPE), enabled=True):
    db = Database()
    db.settings[(db.user.id, "chat")] = {"user_id": db.user.id, "project_id": "chat", "enabled": enabled}
    monkeypatch.setenv("CHAT_BOARD_URL", "https://chat.example.test")
    monkeypatch.setattr(
        "cc_mcp.chat_tools._make_client",
        lambda: httpx.AsyncClient(timeout=20.0, follow_redirects=False, transport=httpx.MockTransport(handler)),
    )
    token = AccessToken(token="synthetic-supabase-jwt", client_id="claude", scopes=list(scopes))
    monkeypatch.setattr("cc_mcp.server.get_access_token", lambda: token)
    return build_server(db, (commons_provider, chat_provider))


@pytest.mark.asyncio
async def test_chat_read_and_write_tools_forward_token_and_profile(monkeypatch):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode()) if request.content else None
        seen.append((request.method, str(request.url), request.headers.get("authorization"), request.headers.get("x-board-profile"), body))
        if request.url.path == "/api/board/channels" and request.method == "GET":
            return httpx.Response(200, json={"channels": [{"path": "general"}], "next": None})
        if request.url.path == "/api/board/messages" and request.method == "POST":
            return httpx.Response(200, json={"message": {"id": "msg-42", "channel": "general", "text": body["text"]}})
        if request.url.path == "/api/board/tasks" and request.method == "POST":
            return httpx.Response(200, json={"message": {"id": "task-1", "task": {"state": "ready"}}})
        if request.url.path == "/api/board/tasks/task-1/complete" and request.method == "POST":
            return httpx.Response(200, json={"ok": True})
        if request.url.path == "/api/board/messages/msg-42/reactions":
            return httpx.Response(200, json={"ok": True})
        if request.url.path == "/api/board/messages/msg-42/labels":
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404, json={"error": {"message": "Not found"}})

    mcp = _make_server(monkeypatch, handler)
    async with Client(mcp) as client:
        channels = await client.call_tool("chat_list_channels", {})
        assert channels.structured_content == {"channels": [{"path": "general"}], "next": None}

        posted = await client.call_tool(
            "chat_post_message",
            {"channel": "#general", "text": "hello from mcp", "profile": "claude", "idempotency_key": "req-1"},
        )
        assert posted.structured_content["message"]["id"] == "msg-42"

        task = await client.call_tool("chat_post_message", {"channel": "deploys", "text": "ship it", "as_task": True})
        assert task.structured_content["message"]["id"] == "task-1"

        done = await client.call_tool(
            "chat_update_task",
            {"task_id": "task-1", "action": "complete", "epoch": 1, "lease_id": "lease-abc", "result": "deployed"},
        )
        assert done.structured_content == {"ok": True}

        reacted = await client.call_tool(
            "chat_react_or_label",
            {"message_id": "msg-42", "emoji": "thumbs_up", "label_key": "status", "label_value": "done", "profile": "claude"},
        )
        assert reacted.structured_content == {"reaction": {"ok": True}, "label": {"ok": True}}

    assert seen[0][:4] == ("GET", "https://chat.example.test/api/board/channels", "Bearer synthetic-supabase-jwt", None)
    assert seen[1] == (
        "POST",
        "https://chat.example.test/api/board/messages",
        "Bearer synthetic-supabase-jwt",
        "claude",
        {"text": "hello from mcp", "channel": "general", "id": "req-1"},
    )
    assert seen[2][1] == "https://chat.example.test/api/board/tasks"
    assert seen[3][4] == {"epoch": 1, "token": "lease-abc", "result": "deployed"}


@pytest.mark.asyncio
async def test_chat_validation_and_error_sanitization(monkeypatch):
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, text="internal secret stack trace https://internal-host")

    mcp = _make_server(monkeypatch, handler)
    async with Client(mcp) as client:
        with pytest.raises(ToolError, match="exactly one of channel or reply_to"):
            await client.call_tool("chat_post_message", {"text": "missing target"})

        with pytest.raises(ToolError, match="Tasks must be posted to a channel"):
            await client.call_tool("chat_post_message", {"reply_to": "msg-1", "text": "bad", "as_task": True})

        with pytest.raises(ToolError, match="Profile name must be"):
            await client.call_tool("chat_post_message", {"channel": "general", "text": "hi", "profile": "../bad"})

        with pytest.raises(ToolError, match="Cozy Chat request failed"):
            await client.call_tool("chat_list_channels", {})

        with pytest.raises(ToolError, match="Unexpected Cozy Chat tool arguments"):
            await client.call_tool("chat_list_channels", {"extra": "nope"})


@pytest.mark.asyncio
async def test_chat_rejects_non_https_board_url(monkeypatch):
    mcp = _make_server(monkeypatch, lambda _r: httpx.Response(200, json={}))
    monkeypatch.setenv("CHAT_BOARD_URL", "http://chat.example.test")
    async with Client(mcp) as client:
        with pytest.raises(ToolError, match="Cozy Chat is not configured"):
            await client.call_tool("chat_list_channels", {})
