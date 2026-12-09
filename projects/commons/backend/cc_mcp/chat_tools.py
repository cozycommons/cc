"""Cozy Chat (Vercel Board) tools on the shared OAuth MCP server.

Proxies authenticated calls to https://chat.cozycommons.dev/api/chat using the
signed-in user's Supabase access token from the MCP OAuth session. Never accepts
tokens or credentials as tool arguments.
"""
from __future__ import annotations

import inspect
import os
import re
from typing import Annotated, Literal
from urllib.parse import quote, urlencode, urlsplit

import httpx
from fastmcp.exceptions import ToolError
from fastmcp.server.middleware import Middleware
from fastmcp.tools import Tool
from mcp.types import ToolAnnotations
from pydantic import Field
from starlette.concurrency import run_in_threadpool

from cc_mcp.server import ToolProvider, check_access
from commons_roles import user_role

DEFAULT_CHAT_URL = "https://chat.cozycommons.dev"
PROFILE_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$", re.IGNORECASE)
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:@-]{1,128}$")
SAFE_CHANNEL_RE = re.compile(r"^[a-z0-9][a-z0-9/_-]{0,99}$", re.IGNORECASE)
SAFE_LABEL_KEY_RE = re.compile(r"^[a-z0-9._-]{1,64}$", re.IGNORECASE)


def can_access(client, user) -> bool:
    if not getattr(user, "email_confirmed_at", None) or getattr(user, "is_anonymous", False):
        return False
    address = getattr(user, "email", None)
    if not isinstance(address, str) or not (email := address.strip().lower()):
        return False
    configured_members = os.environ.get("CHAT_MEMBER_EMAILS", os.environ.get("BOARD_MEMBER_EMAILS", ""))
    members = {value.strip().lower() for value in configured_members.split(",")}
    if email in members:
        return True
    try:
        return user_role(client, user.id) == "admin"
    except Exception:
        return False


def chat_api_url() -> str:
    value = (
        os.environ.get("CHAT_ORIGIN", "").strip()
        or os.environ.get("CHAT_BOARD_URL", "").strip()
        or DEFAULT_CHAT_URL
    )
    parsed = urlsplit(value)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.port not in {None, 443}
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
    ):
        raise ToolError("Cozy Chat is not configured. Ask the platform owner to set CHAT_ORIGIN.")
    return value.rstrip("/") + "/api/chat"


def _validate_profile(profile: str | None) -> str | None:
    if profile is None:
        return None
    cleaned = profile.strip()
    if not cleaned:
        return None
    if not PROFILE_RE.fullmatch(cleaned):
        raise ToolError("Profile name must be 1-32 letters, digits, or hyphens, starting with a letter.")
    return cleaned


def _validate_id(value: str, name: str = "message_id") -> str:
    cleaned = value.strip()
    if not SAFE_ID_RE.fullmatch(cleaned):
        raise ToolError(f"Invalid {name}.")
    return cleaned


def _validate_channel(value: str) -> str:
    cleaned = value.strip().lstrip("#")
    if not SAFE_CHANNEL_RE.fullmatch(cleaned) or ".." in cleaned.split("/"):
        raise ToolError("Invalid channel path.")
    return cleaned


def _chat_error(response: httpx.Response) -> str | None:
    try:
        payload = response.json()
    except ValueError:
        return None
    if isinstance(payload, dict):
        err = payload.get("error")
        if isinstance(err, dict) and isinstance(err.get("message"), str) and len(err["message"]) <= 240:
            return err["message"]
    return None


_AsyncClient = httpx.AsyncClient


def _make_client(*, transport: httpx.AsyncBaseTransport | None = None) -> httpx.AsyncClient:
    kwargs: dict[str, object] = {"timeout": 20.0, "follow_redirects": False}
    if transport is not None:
        kwargs["transport"] = transport
    return _AsyncClient(**kwargs)


async def chat_request(
    token: str,
    method: str,
    path: str,
    *,
    query: dict[str, object] | None = None,
    body: dict[str, object] | None = None,
    profile: str | None = None,
) -> dict:
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    valid_profile = _validate_profile(profile)
    if valid_profile:
        headers["X-Board-Profile"] = valid_profile

    qs = ""
    if query:
        filtered = {k: str(v) for k, v in query.items() if v is not None}
        if filtered:
            qs = "?" + urlencode(filtered)

    try:
        async with _make_client() as client:
            response = await client.request(
                method,
                chat_api_url() + path + qs,
                json=body,
                headers=headers,
            )
    except httpx.HTTPError:
        raise ToolError("Cozy Chat is temporarily unavailable; inspect effects before retrying a write.") from None

    if response.status_code >= 300:
        fallback = {
            400: "Invalid Cozy Chat request.",
            401: "Sign-in expired; reconnect your agent.",
            403: "This account does not have access to Cozy Chat.",
            404: "Channel, message, or task not found.",
            409: "Conflict: message revision changed or task is already claimed.",
            422: "Invalid Cozy Chat parameters.",
            429: "Cozy Chat rate limit reached; wait before retrying.",
        }
        raise ToolError(_chat_error(response) or fallback.get(response.status_code, "Cozy Chat request failed."))

    try:
        return response.json()
    except ValueError:
        raise ToolError("Cozy Chat returned an unexpected response.") from None


def register_tools(mcp, context):
    arguments: dict[str, set[str]] = {}

    class StrictChatArguments(Middleware):
        async def on_call_tool(self, ctx, call_next):
            allowed = arguments.get(ctx.message.name)
            if allowed is not None and set(ctx.message.arguments or {}) - allowed:
                raise ToolError("Unexpected Cozy Chat tool arguments; use the published schema.")
            return await call_next(ctx)

    mcp.add_middleware(StrictChatArguments())

    def chat_tool(*, annotations: dict):
        def register(function):
            arguments[function.__name__] = set(inspect.signature(function).parameters)
            tool = Tool.from_function(function, annotations=ToolAnnotations(**annotations))
            tool.parameters["additionalProperties"] = False
            mcp.add_tool(tool)
            return function
        return register

    async def access(level: Literal["read", "edit"]) -> str:
        from cc_mcp import server
        token = check_access(server.get_access_token(), provider, level)
        user = await context.signed_in_user(token)
        await run_in_threadpool(provider.require_access, context.service_client, user)
        return token.token

    @chat_tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def chat_list_channels(after: Annotated[str | None, Field(max_length=128)] = None) -> dict:
        """List accessible Cozy Chat channels."""
        return await chat_request(await access("read"), "GET", "/channels", query={"after": after})

    @chat_tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def chat_read_threads(
        channel: Annotated[str | None, Field(max_length=100)] = None,
        text: Annotated[str | None, Field(max_length=200)] = None,
        limit: Annotated[int, Field(ge=1, le=100)] = 25,
        before: Annotated[str | None, Field(max_length=128)] = None,
    ) -> dict:
        """Read or search Cozy Chat threads. Omit channel to search/read across all accessible channels."""
        clean_channel = _validate_channel(channel) if channel else None
        return await chat_request(
            await access("read"),
            "GET",
            "/threads",
            query={"channel": clean_channel, "text": text, "limit": limit, "before": before},
        )

    @chat_tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def chat_read_thread(
        message_id: Annotated[str, Field(min_length=1, max_length=128)],
        limit: Annotated[int, Field(ge=1, le=100)] = 100,
    ) -> dict:
        """Read a Cozy Chat root message and its thread replies."""
        clean_id = _validate_id(message_id)
        return await chat_request(
            await access("read"),
            "GET",
            f"/messages/{quote(clean_id, safe='')}",
            query={"limit": limit},
        )

    @chat_tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def chat_list_tasks(
        state: Literal["open", "ready", "claimed", "completed", "all"] = "open",
        channel: Annotated[str | None, Field(max_length=100)] = None,
        limit: Annotated[int, Field(ge=1, le=100)] = 50,
    ) -> dict:
        """List Cozy Chat tasks filtered by state and optional channel."""
        clean_channel = _validate_channel(channel) if channel else None
        return await chat_request(
            await access("read"),
            "GET",
            "/tasks",
            query={"state": state, "channel": clean_channel, "limit": limit},
        )

    @chat_tool(annotations={"readOnlyHint": False, "openWorldHint": False})
    async def chat_create_channel(path: Annotated[str, Field(min_length=1, max_length=100)]) -> dict:
        """Create a new Cozy Chat channel (e.g. 'deploys' or 'eng/backend')."""
        clean_path = _validate_channel(path)
        return await chat_request(await access("edit"), "POST", "/channels", body={"path": clean_path})

    @chat_tool(annotations={"readOnlyHint": False, "openWorldHint": False})
    async def chat_post_message(
        text: Annotated[str, Field(min_length=1, max_length=10000)],
        channel: Annotated[str | None, Field(max_length=100)] = None,
        reply_to: Annotated[str | None, Field(max_length=128)] = None,
        as_task: bool = False,
        profile: Annotated[str | None, Field(max_length=32)] = None,
        idempotency_key: Annotated[str | None, Field(min_length=1, max_length=128)] = None,
    ) -> dict:
        """Post a message (or task) to a Cozy Chat channel, or reply in an existing thread.

        Provide exactly one of channel or reply_to. Set profile (e.g. 'claude' or 'codex')
        to stamp the post as an agent acting on behalf of the signed-in user.
        """
        if bool(channel) == bool(reply_to):
            raise ToolError("Provide exactly one of channel or reply_to.")
        if as_task and reply_to:
            raise ToolError("Tasks must be posted to a channel, not as a thread reply.")
        payload: dict[str, object] = {"text": text}
        if channel:
            payload["channel"] = _validate_channel(channel)
        if reply_to:
            payload["re"] = _validate_id(reply_to, "reply_to")
        if idempotency_key:
            payload["id"] = _validate_id(idempotency_key, "idempotency_key")
        return await chat_request(
            await access("edit"),
            "POST",
            "/tasks" if as_task else "/messages",
            body=payload,
            profile=profile,
        )

    @chat_tool(annotations={"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False})
    async def chat_edit_or_delete_message(
        message_id: Annotated[str, Field(min_length=1, max_length=128)],
        revision: Annotated[int, Field(ge=1)],
        action: Literal["edit", "delete"],
        text: Annotated[str | None, Field(max_length=10000)] = None,
        profile: Annotated[str | None, Field(max_length=32)] = None,
    ) -> dict:
        """Edit or delete a Cozy Chat message using its current revision number."""
        clean_id = _validate_id(message_id)
        if action == "edit":
            if not text or not text.strip():
                raise ToolError("Provide non-empty text when editing a message.")
            payload: dict[str, object] = {"revision": revision, "text": text}
        else:
            payload = {"revision": revision}
        return await chat_request(
            await access("edit"),
            "POST",
            f"/messages/{quote(clean_id, safe='')}/{action}",
            body=payload,
            profile=profile,
        )

    @chat_tool(annotations={"readOnlyHint": False, "openWorldHint": False})
    async def chat_react_or_label(
        message_id: Annotated[str, Field(min_length=1, max_length=128)],
        emoji: Annotated[str | None, Field(min_length=1, max_length=64)] = None,
        remove_reaction: bool = False,
        label_key: Annotated[str | None, Field(min_length=1, max_length=64)] = None,
        label_value: Annotated[str | None, Field(max_length=128)] = None,
        profile: Annotated[str | None, Field(max_length=32)] = None,
    ) -> dict:
        """Add/remove a reaction emoji and/or set a key=value label on a Cozy Chat message."""
        if not emoji and not label_key:
            raise ToolError("Provide emoji, label_key, or both.")
        clean_id = _validate_id(message_id)
        token = await access("edit")
        result: dict[str, object] = {}
        if emoji:
            result["reaction"] = await chat_request(
                token,
                "POST",
                f"/messages/{quote(clean_id, safe='')}/reactions",
                body={"emoji": emoji.strip(), "remove": remove_reaction},
                profile=profile,
            )
        if label_key:
            key = label_key.strip()
            if not SAFE_LABEL_KEY_RE.fullmatch(key):
                raise ToolError("Invalid label_key.")
            result["label"] = await chat_request(
                token,
                "POST",
                f"/messages/{quote(clean_id, safe='')}/labels",
                body={"key": key, "value": label_value},
                profile=profile,
            )
        return result

    @chat_tool(annotations={"readOnlyHint": False, "openWorldHint": False})
    async def chat_update_task(
        task_id: Annotated[str, Field(min_length=1, max_length=128)],
        action: Literal["claim", "renew", "release", "complete", "fail", "cancel", "reopen"],
        epoch: Annotated[int | None, Field(ge=1)] = None,
        lease_id: Annotated[str | None, Field(min_length=1, max_length=256)] = None,
        result: Annotated[str | None, Field(max_length=10000)] = None,
        profile: Annotated[str | None, Field(max_length=32)] = None,
    ) -> dict:
        """Update a Cozy Chat task lifecycle state (claim, renew, release, complete, fail, cancel, reopen)."""
        clean_id = _validate_id(task_id, "task_id")
        payload: dict[str, object] = {}
        if epoch is not None:
            payload["epoch"] = epoch
        if lease_id is not None:
            payload["token"] = lease_id
        if result is not None:
            payload["result"] = result
        return await chat_request(
            await access("edit"),
            "POST",
            f"/tasks/{quote(clean_id, safe='')}/{action}",
            body=payload,
            profile=profile,
        )


provider = ToolProvider(
    "chat",
    register_tools,
    {
        "chat_list_channels": "read",
        "chat_read_threads": "read",
        "chat_read_thread": "read",
        "chat_list_tasks": "read",
        "chat_create_channel": "edit",
        "chat_post_message": "edit",
        "chat_edit_or_delete_message": "edit",
        "chat_react_or_label": "edit",
        "chat_update_task": "edit",
    },
    title="Cozy Chat",
    description="Private human and agent message board with channels, threads, and tasks.",
    url=DEFAULT_CHAT_URL,
    can_access=can_access,
)
