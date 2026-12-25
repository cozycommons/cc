"""Cozy Chat (Vercel Board) tools on the shared OAuth MCP server.

Proxies authenticated calls to https://chat.cozycommons.dev/api/chat using the
signed-in user's Supabase access token from the MCP OAuth session. Never accepts
tokens or credentials as tool arguments.
"""
from __future__ import annotations

import base64
import binascii
import inspect
import re
from typing import Annotated, Literal
from urllib.parse import quote, urlencode

import httpx
from fastapi import HTTPException
from fastmcp.exceptions import ToolError
from fastmcp.server.middleware import Middleware
from fastmcp.tools import Tool
from mcp.types import ToolAnnotations
from pydantic import Field
from starlette.concurrency import run_in_threadpool

from cc_mcp.server import ToolProvider, check_access
from project_access import DEFAULT_CHAT_URL, chat_public_url, check_project_access

PROFILE_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$", re.IGNORECASE)
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:@-]{1,128}$")
SAFE_CHANNEL_RE = re.compile(r"^[a-z0-9][a-z0-9/_-]{0,99}$", re.IGNORECASE)
SAFE_LABEL_KEY_RE = re.compile(r"^[a-z0-9._-]{1,64}$", re.IGNORECASE)
ATTACHMENT_ID_RE = re.compile(r"(?:[A-Za-z0-9_-]{22}|att_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})")
MEDIA_TYPE_RE = re.compile(r"[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*", re.ASCII)
ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024
ATTACHMENT_MAX_COUNT = 10


def can_access(client, user) -> bool:
    try:
        return check_project_access(client, "chat", user) is not None
    except HTTPException:
        return False


def chat_api_url() -> str:
    try:
        return chat_public_url() + "/api/chat"
    except ValueError as exc:
        raise ToolError("Cozy Chat is not configured. Ask the platform owner to set CHAT_ORIGIN.") from exc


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


def _validate_attachment_id(value: str) -> str:
    if not ATTACHMENT_ID_RE.fullmatch(value):
        raise ToolError("Invalid attachment ID.")
    return value


def _attachment_bytes(content_base64: str) -> bytes:
    size_error = "Attachments must be between 1 byte and 4 MiB."
    if not 0 < len(content_base64) <= 4 * ((ATTACHMENT_MAX_BYTES + 2) // 3):
        raise ToolError(size_error)
    try:
        data = base64.b64decode(content_base64, validate=True)
    except (binascii.Error, ValueError):
        raise ToolError("Provide standard base64-encoded file bytes, not a URL, path, or data URI.") from None
    if not 0 < len(data) <= ATTACHMENT_MAX_BYTES:
        raise ToolError(size_error)
    return data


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


class ChatUnavailable(ToolError):
    """Transport failure or a temporary Board error."""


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
    upload: tuple[bytes, str, str] | None = None,
) -> dict:
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    content = None
    if upload is not None:
        content, filename, media_type = upload
        headers.update({"Content-Type": media_type, "X-Board-Filename": quote(filename, safe="")})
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
                content=content,
                headers=headers,
            )
    except httpx.HTTPError:
        raise ChatUnavailable("Cozy Chat is temporarily unavailable; inspect effects before retrying a write.") from None

    _check_chat_status(response)
    try:
        return response.json()
    except ValueError:
        raise ToolError("Cozy Chat returned an unexpected response.") from None


def _check_chat_status(response: httpx.Response, *, use_upstream_message: bool = True) -> None:
    if response.status_code >= 300:
        fallback = {
            400: "Invalid Cozy Chat request.",
            401: "Sign-in expired; reconnect your agent.",
            403: "This account does not have access to Cozy Chat.",
            404: "Channel, message, task, or attachment not found.",
            409: "Conflict: message revision changed or task is already claimed.",
            413: "Attachment exceeds the size limit.",
            422: "Invalid Cozy Chat parameters.",
            429: "Cozy Chat rate limit reached; wait before retrying.",
        }
        error = ChatUnavailable if response.status_code == 429 or response.status_code >= 500 else ToolError
        message = _chat_error(response) if use_upstream_message else None
        raise error(message or fallback.get(response.status_code, "Cozy Chat request failed."))


async def _download_attachment(token: str, attachment_id: str, expected_size: int) -> bytes:
    headers = {"Authorization": f"Bearer {token}", "Accept-Encoding": "identity"}
    try:
        async with _make_client() as client:
            async with client.stream("GET", f"{chat_api_url()}/attachments/{attachment_id}", headers=headers) as response:
                _check_chat_status(response, use_upstream_message=False)
                data = bytearray()
                async for chunk in response.aiter_bytes(64 * 1024):
                    if len(data) + len(chunk) > expected_size:
                        raise ToolError("Cozy Chat returned an unexpected attachment size.")
                    data.extend(chunk)
                if len(data) != expected_size:
                    raise ToolError("Cozy Chat returned an unexpected attachment size.")
                return bytes(data)
    except httpx.HTTPError:
        raise ChatUnavailable("Cozy Chat is temporarily unavailable; retry the download.") from None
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

    @chat_tool(annotations={"readOnlyHint": False, "openWorldHint": False, "destructiveHint": False, "idempotentHint": False})
    async def chat_upload_attachment(
        filename: Annotated[str, Field(min_length=1, max_length=255)],
        content_base64: str,
        media_type: Annotated[str, Field(max_length=255)] = "application/octet-stream",
    ) -> dict:
        """Upload one file (1 byte to 4 MiB) as standard base64. Pass its attachment ID to chat_post_message.

        Only upload files the user wants to share. Tool arguments may appear in the client's history.
        """
        token = await access("edit")
        filename = filename.strip()
        if not filename or filename.startswith(".") or re.search(r"[/\\\x00-\x1f\x7f]", filename):
            raise ToolError("Provide a filename, not a path or a hidden file.")
        media_type = media_type.lower()
        if not MEDIA_TYPE_RE.fullmatch(media_type):
            raise ToolError("Provide a media type like image/png or application/octet-stream.")
        data = _attachment_bytes(content_base64)
        return await chat_request(token, "POST", "/attachments", upload=(data, filename, media_type))

    @chat_tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def chat_read_attachment(
        message_id: Annotated[str, Field(min_length=1, max_length=128)],
        attachment_id: Annotated[str, Field(min_length=22, max_length=40)],
    ) -> dict:
        """Read an attachment from a message or reply you can read. Returns metadata and standard base64 bytes.

        Use the ID of the message or reply carrying the attachment, as returned by chat_read_thread.
        """
        clean_message = _validate_id(message_id)
        clean_attachment = _validate_attachment_id(attachment_id)
        token = await access("read")
        thread = await chat_request(token, "GET", f"/messages/{quote(clean_message, safe='')}")
        for message in [thread.get("message"), *thread.get("replies", [])]:
            if message and message["id"] == clean_message and not message.get("deleted"):
                for file in message.get("attachments") or []:
                    if file["id"] != clean_attachment:
                        continue
                    size = file["size"]
                    if not 0 < size <= ATTACHMENT_MAX_BYTES:
                        raise ToolError("Attachment exceeds the 4 MiB MCP limit.")
                    data = await _download_attachment(token, clean_attachment, size)
                    return {"attachment": file, "content_base64": base64.b64encode(data).decode("ascii")}
        raise ToolError("Attachment not found on that message.")

    @chat_tool(annotations={"readOnlyHint": False, "openWorldHint": False})
    async def chat_post_message(
        text: Annotated[str, Field(max_length=10000)] = "",
        channel: Annotated[str | None, Field(max_length=100)] = None,
        reply_to: Annotated[str | None, Field(max_length=128)] = None,
        as_task: bool = False,
        profile: Annotated[str | None, Field(max_length=32)] = None,
        idempotency_key: Annotated[str | None, Field(min_length=1, max_length=128)] = None,
        attachment_ids: Annotated[list[str] | None, Field(max_length=ATTACHMENT_MAX_COUNT)] = None,
    ) -> dict:
        """Post a message (or task) to a Cozy Chat channel, or reply in an existing thread.

        Provide exactly one of channel or reply_to. Use chat_upload_attachment to get
        attachment IDs; text is optional when attaching files. Set profile (e.g. 'claude'
        or 'codex') to stamp the post as an agent acting on behalf of the signed-in user.
        """
        if bool(channel) == bool(reply_to):
            raise ToolError("Provide exactly one of channel or reply_to.")
        if as_task and reply_to:
            raise ToolError("Tasks must be posted to a channel, not as a thread reply.")
        if not text.strip() and not attachment_ids:
            raise ToolError("Provide message text or at least one attachment.")
        payload: dict[str, object] = {"text": text}
        if attachment_ids:
            payload["attachments"] = [_validate_attachment_id(value) for value in attachment_ids]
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
        "chat_read_attachment": "read",
        "chat_upload_attachment": "edit",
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
