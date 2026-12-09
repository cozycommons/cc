"""Unit tests for the Cozy Chat MCP provider (projects/commons/backend/cc_mcp/chat_tools.py)."""
from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken

from cc_mcp.chat_tools import can_access, chat_api_url
from cc_mcp.chat_tools import provider as chat_provider
from cc_mcp.commons_tools import provider as commons_provider
from cc_mcp.server import EDIT_SCOPE, READ_SCOPE, build_server
from tests.test_commons_agent_tools import Database


@pytest.fixture
def db(monkeypatch):
    database = Database()
    database.user.email_confirmed_at = "2026-01-01T00:00:00Z"
    monkeypatch.setenv("CHAT_MEMBER_EMAILS", database.user.email)
    return database


def test_chat_origin_configuration(monkeypatch):
    monkeypatch.delenv("CHAT_ORIGIN", raising=False)
    monkeypatch.delenv("CHAT_BOARD_URL", raising=False)
    assert chat_api_url() == "https://chat.cozycommons.dev/api/chat"

    monkeypatch.setenv("CHAT_BOARD_URL", "https://legacy.example.test/")
    assert chat_api_url() == "https://legacy.example.test/api/chat"
    monkeypatch.setenv("CHAT_ORIGIN", "")
    assert chat_api_url() == "https://legacy.example.test/api/chat"
    monkeypatch.setenv("CHAT_ORIGIN", "https://chat.example.test/")
    assert chat_api_url() == "https://chat.example.test/api/chat"


def test_chat_invites_fall_back_only_if_canonical_setting_is_unset(monkeypatch, db):
    monkeypatch.setattr("cc_mcp.chat_tools.user_role", lambda *_: "member")
    monkeypatch.setenv("BOARD_MEMBER_EMAILS", db.user.email)
    monkeypatch.delenv("CHAT_MEMBER_EMAILS")
    assert can_access(db, db.user)

    monkeypatch.setenv("CHAT_MEMBER_EMAILS", "")
    assert not can_access(db, db.user)
    monkeypatch.setenv("CHAT_MEMBER_EMAILS", "other@example.test")
    assert not can_access(db, db.user)
    monkeypatch.setenv("CHAT_MEMBER_EMAILS", db.user.email)
    assert can_access(db, db.user)


def _make_server(monkeypatch, db, handler, *, enabled=False):
    if enabled:
        db.settings[(db.user.id, "chat")] = {"user_id": db.user.id, "project_id": "chat", "enabled": True}
    monkeypatch.setenv("CHAT_ORIGIN", "https://chat.example.test")
    monkeypatch.setattr(
        "cc_mcp.chat_tools._make_client",
        lambda: httpx.AsyncClient(timeout=20.0, follow_redirects=False, transport=httpx.MockTransport(handler)),
    )
    token = AccessToken(token="synthetic-supabase-jwt", client_id="claude", scopes=[READ_SCOPE, EDIT_SCOPE])
    monkeypatch.setattr("cc_mcp.server.get_access_token", lambda: token)
    return build_server(db, (commons_provider, chat_provider))


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["admin", "member"])
async def test_verified_admin_or_invited_member_can_discover_enable_and_use_chat(monkeypatch, db, role):
    if role == "admin":
        monkeypatch.delenv("CHAT_MEMBER_EMAILS")
    else:
        monkeypatch.setenv("CHAT_MEMBER_EMAILS", "another@example.test,  SYNTHETIC@Example.Test ,")
        db.user.email = " Synthetic@example.test "

    def user_role(client, user_id):
        assert client is db and user_id == db.user.id
        return role

    monkeypatch.setattr("cc_mcp.chat_tools.user_role", user_role)
    mcp = _make_server(monkeypatch, db, lambda _: httpx.Response(200, json={"channels": []}))
    async with Client(mcp) as client:
        listing = (await client.call_tool("list_projects", {})).structured_content
        chat = next(project for project in listing["projects"] if project["id"] == "chat")
        assert chat["enabled"] is False
        result = await client.call_tool("enable_project", {"project_id": "chat"})
        assert result.structured_content["enabled"] is True
        assert db.settings[(db.user.id, "chat")]["enabled"] is True
        assert set(chat_provider.tools) <= {tool.name for tool in await client.list_tools()}
        result = await client.call_tool("chat_list_channels", {})
        assert result.structured_content == {"channels": []}


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["uninvited", "unverified", "anonymous", "missing_email", "role_unavailable"])
async def test_ineligible_user_cannot_discover_enable_or_use_chat(monkeypatch, db, reason):
    if reason in {"uninvited", "role_unavailable"}:
        monkeypatch.delenv("CHAT_MEMBER_EMAILS")
    elif reason == "unverified":
        del db.user.email_confirmed_at
    elif reason == "anonymous":
        db.user.is_anonymous = True
    else:
        db.user.email = " "

    def user_role(_client, _user_id):
        if reason == "role_unavailable":
            raise HTTPException(503)
        return "member" if reason == "uninvited" else "admin"

    def unexpected_request(_request):
        pytest.fail("A denied Chat tool made an outbound request")

    monkeypatch.setattr("cc_mcp.chat_tools.user_role", user_role)
    mcp = _make_server(monkeypatch, db, unexpected_request)
    async with Client(mcp) as client:
        listing = (await client.call_tool("list_projects", {})).structured_content
        assert "chat" not in {project["id"] for project in listing["projects"]}
        with pytest.raises(ToolError, match=r"Cozy Chat is currently invite-only\."):
            await client.call_tool("enable_project", {"project_id": "chat"})
        assert not db.settings

        db.settings[(db.user.id, "chat")] = {"user_id": db.user.id, "project_id": "chat", "enabled": True}
        assert not any(tool.name.startswith("chat_") for tool in await client.list_tools())
        with pytest.raises(ToolError, match=r"Cozy Chat is currently invite-only\."):
            await client.call_tool("chat_list_channels", {})
        with pytest.raises(ToolError, match=r"Cozy Chat is currently invite-only\."):
            await client.call_tool("chat_post_message", {"channel": "general", "text": "hello"})


@pytest.mark.asyncio
async def test_chat_tool_rechecks_admission_before_forwarding(monkeypatch, db):
    monkeypatch.delenv("CHAT_MEMBER_EMAILS")
    roles = iter(("admin", "member"))
    monkeypatch.setattr("cc_mcp.chat_tools.user_role", lambda _client, _user_id: next(roles))

    def unexpected_request(_request):
        pytest.fail("A denied Chat tool made an outbound request")

    mcp = _make_server(monkeypatch, db, unexpected_request, enabled=True)
    async with Client(mcp) as client:
        with pytest.raises(ToolError, match=r"Cozy Chat is currently invite-only\."):
            await client.call_tool("chat_list_channels", {})


@pytest.mark.asyncio
async def test_chat_read_and_write_tools_forward_token_and_profile(monkeypatch, db):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode()) if request.content else None
        seen.append((request.method, str(request.url), request.headers.get("authorization"), request.headers.get("x-board-profile"), body))
        if request.url.path == "/api/chat/channels" and request.method == "GET":
            return httpx.Response(200, json={"channels": [{"path": "general"}], "next": None})
        if request.url.path == "/api/chat/messages" and request.method == "POST":
            return httpx.Response(200, json={"message": {"id": "msg-42", "channel": "general", "text": body["text"]}})
        if request.url.path == "/api/chat/tasks" and request.method == "POST":
            return httpx.Response(200, json={"message": {"id": "task-1", "task": {"state": "ready"}}})
        if request.url.path == "/api/chat/tasks/task-1/complete" and request.method == "POST":
            return httpx.Response(200, json={"ok": True})
        if request.url.path == "/api/chat/messages/msg-42/reactions":
            return httpx.Response(200, json={"ok": True})
        if request.url.path == "/api/chat/messages/msg-42/labels":
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404, json={"error": {"message": "Not found"}})

    mcp = _make_server(monkeypatch, db, handler, enabled=True)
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

    assert seen[0][:4] == ("GET", "https://chat.example.test/api/chat/channels", "Bearer synthetic-supabase-jwt", None)
    assert seen[1] == (
        "POST",
        "https://chat.example.test/api/chat/messages",
        "Bearer synthetic-supabase-jwt",
        "claude",
        {"text": "hello from mcp", "channel": "general", "id": "req-1"},
    )
    assert seen[2][1] == "https://chat.example.test/api/chat/tasks"
    assert seen[3][4] == {"epoch": 1, "token": "lease-abc", "result": "deployed"}


@pytest.mark.asyncio
async def test_chat_validation_and_error_sanitization(monkeypatch, db):
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, text="internal secret stack trace https://internal-host")

    mcp = _make_server(monkeypatch, db, handler, enabled=True)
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
async def test_chat_rejects_non_https_origin(monkeypatch, db):
    mcp = _make_server(monkeypatch, db, lambda _: httpx.Response(200, json={}), enabled=True)
    monkeypatch.setenv("CHAT_ORIGIN", "http://chat.example.test")
    async with Client(mcp) as client:
        with pytest.raises(ToolError, match="Cozy Chat is not configured"):
            await client.call_tool("chat_list_channels", {})
