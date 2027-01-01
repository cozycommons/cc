"""MCP Events beta adapter inside the shared transport's OAuth boundary."""

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import secrets
import time
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from contextvars import Context
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal
from urllib.parse import urlsplit

import httpx
from fastmcp.exceptions import ToolError
from mcp.server.transport_security import RequestBodyLimitMiddleware
from pydantic import BaseModel, ConfigDict, Field, SecretStr
from starlette.requests import Request
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import request_response

from .chat_tools import ChatUnavailable, chat_request
from .server import check_access

NAME = "messageboard.message.posted"
DISCOVER = "server/discover"
METHODS = {DISCOVER, "events/list", "events/stream", "events/subscribe", "events/unsubscribe"}
logger = logging.getLogger(__name__)
FORBIDDEN = {"code": -32024, "message": "Chat access ended. Reconnect or enable Chat."}
VERSION = "2026-07-28"


class Arguments(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    channel: str | None = Field(
        default=None,
        pattern=r"^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,99}$",
        description="Exact channel or subtree ending in /",
    )
    threadId: str | None = Field(default=None, pattern=r"^[0-9]{1,20}$", description="Root message ID")


class Pointer(BaseModel):
    messageId: str
    threadId: str
    channel: str


class Subscription(BaseModel):
    model_config = ConfigDict(strict=True)
    name: str
    arguments: Arguments = Field(default_factory=Arguments)
    cursor: str | None = Field(default=None, pattern=r"^[0-9]{1,20}$")
    maxAgeMs: int | None = Field(default=None, ge=0)
    ttlMs: int | None = Field(default=None, gt=0)


class Callback(BaseModel):
    model_config = ConfigDict(strict=True)
    url: str
    mode: Literal["webhook"]
    secret: SecretStr = Field(max_length=96)

    def signing_key(self):
        value = self.secret.get_secret_value()
        if not value.startswith("whsec_"):
            raise ValueError("Invalid signing secret")
        key = base64.b64decode(value[6:], validate=True)
        if not 24 <= len(key) <= 64:
            raise ValueError("Invalid signing secret")
        return key


@dataclass
class Feed:
    params: Subscription
    cursor: str
    authorize: Callable[[], Awaitable[str]]
    since: float

    async def updates(self):
        filters = {"channel": self.params.arguments.channel, "re": self.params.arguments.threadId}
        while True:
            token = await self.authorize()
            try:
                page = await chat_request(
                    token, "GET", "/events", query={**filters, "after": self.cursor, "wait": 12}
                )
            except ChatUnavailable:
                yield None
                await asyncio.sleep(3)
                continue
            if page["events"]:
                await self.authorize()
            for item in page["events"]:
                message = item.get("message")
                if item["type"] != "message.posted" or not message or message.get("deleted"):
                    continue
                if datetime.fromisoformat(item["createdAt"]).timestamp() < self.since:
                    continue
                pointer = Pointer(
                    messageId=message["id"],
                    threadId=message.get("re") or message["id"],
                    channel=message["channel"],
                )
                yield {
                    "name": NAME,
                    "eventId": "chat_" + item["cursor"],
                    "timestamp": item["createdAt"],
                    "cursor": item["cursor"],
                    "data": pointer.model_dump(),
                }
                self.cursor = item["cursor"]
            self.cursor = page["cursor"]
            yield None


async def stream(feed, request_id):
    meta = {"io.modelcontextprotocol/subscriptionId": request_id}

    def frame(method, params):
        message = {
            "jsonrpc": "2.0",
            "method": "notifications/events/" + method,
            "params": {**params, "_meta": meta},
        }
        return f"data: {json.dumps(message)}\n\n"

    yield frame("active", {"cursor": feed.cursor, "truncated": False, "heartbeatMs": 20000})
    try:
        async for event in feed.updates():
            yield frame("event", event) if event else frame("heartbeat", {"cursor": feed.cursor})
    except ToolError:
        yield frame("terminated", {"error": FORBIDDEN})
    yield f"data: {json.dumps({'jsonrpc': '2.0', 'id': request_id, 'result': {'resultType': 'complete', '_meta': meta}})}\n\n"


async def deliver(client, url, key, subscription_id, event, authorize=None):
    body = json.dumps(event, separators=(",", ":")).encode()
    message_id = ("msg_" if authorize else "msg_terminated_") + secrets.token_urlsafe(24)
    delay = 1
    while True:
        if authorize:
            token = await authorize()
            try:
                message = await chat_request(token, "GET", "/messages/" + event["data"]["messageId"])
            except ChatUnavailable:
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30)
                continue
            if message["message"].get("deleted"):
                return
        timestamp = str(int(time.time()))
        signature = hmac.digest(key, f"{message_id}.{timestamp}.".encode() + body, "sha256")
        headers = {
            "content-type": "application/json",
            "webhook-id": message_id,
            "webhook-timestamp": timestamp,
            "webhook-signature": "v1," + base64.b64encode(signature).decode(),
            "X-MCP-Subscription-Id": subscription_id,
        }
        try:
            async with client.stream("POST", url, headers=headers, content=body) as response:
                if response.is_success:
                    return
        except httpx.HTTPError:
            pass
        if not authorize:
            return
        await asyncio.sleep(delay)
        delay = min(delay * 2, 30)


class ChatEvents:
    def __init__(self, app, context, oauth, urls):
        self.app = app
        self.context = context
        self.oauth = oauth
        self.urls = {url.strip() for url in urls.split(",") if url.strip()}
        for url in self.urls:
            parsed = urlsplit(url)
            if (
                parsed.scheme != "https"
                or not parsed.hostname
                or parsed.username is not None
                or parsed.fragment
                or parsed.port not in {None, 443}
                or parsed.query
            ):
                raise ValueError("Invalid CHAT_MCP_WEBHOOK_URLS")
        self.jobs: dict[str, tuple[asyncio.Task, Feed]] = {}
        self.streams = 0
        self.handle = RequestBodyLimitMiddleware(request_response(self.dispatch), max_body_size=16384)

    def lifespan(self, original):
        @asynccontextmanager
        async def managed(app):
            async with original(app) as state:
                try:
                    yield state
                finally:
                    tasks = [task for task, _ in self.jobs.values()]
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)

        return managed

    async def __call__(self, scope, receive, send):
        request = Request(scope)
        if request.method == "POST" and request.headers.get("mcp-method") in METHODS:
            if request.headers["mcp-method"] != "events/stream":
                return await self.handle(scope, receive, send)
            if self.streams >= 64:
                return await JSONResponse({"error": "Too many streams"}, status_code=429)(scope, receive, send)
            self.streams += 1
            try:
                return await self.handle(scope, receive, send)
            finally:
                self.streams -= 1
        # FastMCP's stateless transport predates Events. The tool and resource
        # request shapes are compatible, but its version gate rejects the new header.
        if request.headers.get("mcp-protocol-version") == VERSION and request.headers.get("mcp-method") in {
            "tools/list",
            "tools/call",
            "resources/list",
            "resources/read",
            "ping",
        }:
            scope = dict(
                scope,
                headers=[
                    (key, b"2025-11-25" if key == b"mcp-protocol-version" else value)
                    for key, value in scope["headers"]
                ],
            )
        return await self.app(scope, receive, send)

    async def authorized(self, access):
        provider = self.context.provider("chat")
        access = check_access(access, provider, "read")
        user = await self.context.authorize_project(access, provider)
        return str(user.id), access.claims["_upstream_token_id"]

    async def dispatch(self, request):
        request_id = None

        def error(code, message, status=200):
            return JSONResponse(
                {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}},
                status_code=status,
            )

        def result(**fields):
            return JSONResponse(
                {"jsonrpc": "2.0", "id": request_id, "result": {"resultType": "complete", **fields}}
            )

        try:
            rpc = await request.json()
            if not isinstance(rpc, dict) or rpc.get("jsonrpc") != "2.0" or type(rpc.get("id")) not in (int, str):
                return error(-32600, "Invalid request", 400)
            request_id = rpc["id"]
            method = request.headers["mcp-method"]
            params = rpc.get("params", {})
            if method != rpc.get("method") or not isinstance(params, dict):
                return error(-32020, "Header mismatch", 400)
            meta = params.get("_meta", {})
            version = request.headers.get("mcp-protocol-version")
            if (
                not isinstance(meta, dict)
                or meta.get("io.modelcontextprotocol/protocolVersion", version) != version
            ):
                return error(-32020, "Header mismatch", 400)
            if version and version != VERSION:
                return error(-32021, "Unsupported protocol version", 400)
            if method == DISCOVER:
                return result(
                    supportedVersions=[VERSION],
                    capabilities={
                        "extensions": {"io.modelcontextprotocol/events": {}},
                        "tools": {},
                        "resources": {},
                    },
                )
            access = request.user.access_token
            try:
                owner = await self.authorized(access)
            except ToolError:
                if method == "events/list":
                    return result(events=[])
                raise
            if method == "events/list":
                return result(
                    events=[
                        {
                            "name": NAME,
                            "description": "Cozy Chat posts and replies. Read content with chat_read_thread.",
                            "delivery": ["push", "webhook"] if self.urls else ["push"],
                            "inputSchema": Arguments.model_json_schema(),
                            "payloadSchema": Pointer.model_json_schema(),
                        }
                    ]
                )
            spec = Subscription.model_validate(params)
            if request.headers.get("mcp-name") != spec.name:
                return error(-32020, "Header mismatch", 400)
            if spec.name != NAME:
                return error(-32023, "Unknown event")
            bearer = request.headers["authorization"].split(None, 1)[1]

            async def authorize():
                current = await self.oauth.load_access_token(bearer)
                if await self.authorized(current) != owner:
                    raise ToolError("Chat access changed")
                return current.token

            async def open_feed(cursor):
                if cursor is None:
                    page = await chat_request(
                        access.token,
                        "GET",
                        "/events",
                        query={"channel": spec.arguments.channel, "re": spec.arguments.threadId},
                    )
                    cursor = page["cursor"]
                since = time.time() - spec.maxAgeMs / 1000 if spec.cursor and spec.maxAgeMs is not None else 0
                return Feed(spec, cursor, authorize, since)

            if method == "events/stream":
                feed = await open_feed(spec.cursor)
                return StreamingResponse(
                    stream(feed, request_id),
                    media_type="text/event-stream",
                    headers={"X-Accel-Buffering": "no", "Cache-Control": "no-store"},
                )

            delivery = params.get("delivery")
            url = delivery.get("url") if isinstance(delivery, dict) else None
            if not isinstance(url, str) or url not in self.urls:
                return error(-32602, "Expected an approved HTTPS webhook URL")
            identity = json.dumps([owner, url, NAME, spec.arguments.model_dump()], sort_keys=True)
            sid = "sub_" + hashlib.sha256(identity.encode()).hexdigest()
            if method == "events/unsubscribe":
                job = self.jobs.pop(sid, None)
                if not job:
                    return error(-32023, "Unknown subscription")
                job[0].cancel()
                return result()
            key = Callback.model_validate(delivery).signing_key()
            previous = self.jobs.get(sid)
            feed = await open_feed(previous[1].cursor if previous else spec.cursor)
            if sid not in self.jobs and len(self.jobs) >= 64:
                return error(-32603, "Too many subscriptions", 429)
            return result(**self.subscribe(sid, feed, url, key))
        except (ValueError, OverflowError):
            return error(-32602, "Invalid event parameters")
        except ChatUnavailable:
            return error(-32603, "Chat temporarily unavailable", 503)
        except ToolError:
            return error(-32024, "Check Chat access and enable the project")

    def subscribe(self, sid, feed, url, key):
        previous = self.jobs.get(sid)
        if previous:
            previous[0].cancel()
            feed.cursor = previous[1].cursor
        ttl = min(feed.params.ttlMs or 300000, 300000) / 1000
        expiry = datetime.fromtimestamp(time.time() + ttl, UTC).isoformat()
        task = asyncio.create_task(self.run(sid, feed, url, key, ttl), context=Context())
        self.jobs[sid] = task, feed
        return {"id": sid, "refreshBefore": expiry, "cursor": feed.cursor, "truncated": False}

    async def run(self, sid, feed, url, key, ttl):
        try:
            async with asyncio.timeout(ttl), httpx.AsyncClient(timeout=5, follow_redirects=False) as client:
                try:
                    async for event in feed.updates():
                        if event:
                            await deliver(client, url, key, sid, event, feed.authorize)
                except ToolError:
                    await deliver(client, url, key, sid, {"type": "terminated", "error": FORBIDDEN})
        except TimeoutError:
            pass
        except Exception:
            logger.warning("Chat webhook stopped", extra={"subscription_id": sid})
        finally:
            if self.jobs.get(sid, (None,))[0] is asyncio.current_task():
                del self.jobs[sid]
