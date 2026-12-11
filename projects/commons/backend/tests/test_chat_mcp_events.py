import asyncio
import base64
import hmac
import json
from contextlib import asynccontextmanager
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest
from fastmcp.server.auth.oauth_proxy.models import JTIMapping, UpstreamTokenSet
from key_value.aio.stores.memory import MemoryStore

from cc_mcp import chat_events
from cc_mcp.chat_events import NAME
from cc_mcp.chat_tools import provider
from cc_mcp.server import READ_SCOPE, create_agent_app
from tests.test_cc_mcp import FixedTokenVerifier, OAUTH_CLIENT_ID, settings_environment
from tests.test_commons_agent_tools import Database

URL = "https://receiver.example.test/chat"
KEY = b"k" * 32
DELIVERY = {"mode": "webhook", "url": URL, "secret": "whsec_" + base64.b64encode(KEY).decode()}
ARGS = {"channel": "chat", "threadId": "11"}
POST = {
    "type": "message.posted",
    "cursor": "13",
    "createdAt": "2026-12-11T00:00:00Z",
    "message": {"channel": "chat", "id": "13", "re": "11", "text": "private", "attachments": ["private"]},
}


@asynccontextmanager
async def session(monkeypatch, urls=URL):
    monkeypatch.setattr("cc_mcp.connections.touch", lambda *args, **kwargs: None)
    db = Database()
    db.user.email_confirmed_at = "2026-01-01"
    monkeypatch.setenv("CHAT_MEMBER_EMAILS", db.user.email)
    db.settings[(db.user.id, "chat")] = {"user_id": db.user.id, "project_id": "chat", "enabled": True}
    app = create_agent_app(
        db,
        providers=(provider,),
        storage=MemoryStore(),
        token_verifier=FixedTokenVerifier(),
        environment=settings_environment(CHAT_MCP_WEBHOOK_URLS=urls),
    )
    oauth = app.state.cc_mcp_oauth
    jti, uid = uuid4().hex, uuid4().hex
    await oauth._upstream_token_store.put(
        key=uid,
        value=UpstreamTokenSet(
            upstream_token_id=uid,
            access_token="upstream-test-access-token",
            refresh_token=None,
            refresh_token_expires_at=None,
            expires_at=4_000_000_000,
            token_type="Bearer",
            scope="openid email",
            client_id=OAUTH_CLIENT_ID,
            created_at=1,
        ),
        ttl=3600,
    )
    await oauth._jti_mapping_store.put(
        key=jti, value=JTIMapping(jti=jti, upstream_token_id=uid, created_at=1), ttl=3600
    )
    token = oauth.jwt_issuer.issue_access_token("test", [READ_SCOPE], jti, 3600)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8000") as client,
    ):

        async def call(method, params=None, *, auth=True):
            headers = {
                "Mcp-Method": method,
                "Mcp-Protocol-Version": "2026-07-28",
                "Accept": "application/json, text/event-stream",
            }
            if auth:
                headers["Authorization"] = "Bearer " + token
            if params:
                headers["Mcp-Name"] = params["name"]
            return await client.post(
                "/mcp",
                headers=headers,
                json={
                    "jsonrpc": "2.0",
                    "id": 7,
                    "method": method,
                    "params": {
                        **(params or {}),
                        "_meta": {
                            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                            "io.modelcontextprotocol/clientCapabilities": {},
                        },
                    },
                },
            )

        yield call, db, oauth, jti


@pytest.mark.asyncio
async def test_events_respect_oauth_and_project(monkeypatch):
    async with session(monkeypatch) as active:
        call, db, _, _ = active
        assert (await call("events/list", auth=False)).status_code == 401
        assert (
            "io.modelcontextprotocol/events"
            in (await call("server/discover")).json()["result"]["capabilities"]["extensions"]
        )
        listing = (await call("events/list")).json()["result"]["events"]
        assert listing[0]["delivery"] == ["push", "webhook"]
        assert listing[0]["name"] == NAME
        assert (await call("ping")).status_code == 200
        db.settings.clear()
        assert (await call("events/list")).json()["result"]["events"] == []
        assert (await call("events/stream", {"name": NAME})).json()["error"]["code"] == -32024


@pytest.mark.asyncio
async def test_stream_redacts_content_and_stops_on_revocation(monkeypatch):
    async with session(monkeypatch) as active:
        call, _, oauth, jti = active

        async def board(token, method, path, *, query):
            assert token == "upstream-test-access-token"
            assert path == "/events" and query["re"] == "11" and query["channel"] == "chat"
            if query["after"] == "11":
                return {"events": [{"type": "reaction.added"}, POST], "cursor": "14"}
            assert query["after"] == "14"
            await oauth._jti_mapping_store.delete(key=jti)
            return {"events": [POST], "cursor": "15"}

        monkeypatch.setattr(chat_events, "chat_request", board)
        response = await call("events/stream", {"name": NAME, "arguments": ARGS, "cursor": "11"})
        frames = [json.loads(line[6:]) for line in response.text.splitlines() if line]
        assert [f["method"].split("/")[-1] for f in frames[:-1]] == ["active", "event", "heartbeat", "terminated"]
        assert frames[1]["params"]["data"] == {"messageId": "13", "threadId": "11", "channel": "chat"}
        assert "private" not in response.text
        assert frames[-1]["id"] == 7


@pytest.mark.asyncio
async def test_webhook_delivery_and_cleanup(monkeypatch):
    async with session(monkeypatch) as active:
        call, _, _, _ = active
        received = asyncio.Queue()
        pending = asyncio.Event()

        async def board(token, method, path, *, query=None):
            if path == "/messages/13":
                return {"message": POST["message"]}
            if "after" not in query:
                return {"cursor": "12", "events": []}
            if query["after"] == "12":
                return {"cursor": "13", "events": [POST]}
            pending.set()
            await asyncio.Future()

        attempts = []

        async def receiver(request):
            assert "authorization" not in request.headers
            attempts.append(request.headers["webhook-id"])
            if len(attempts) == 1:
                return httpx.Response(503)
            await received.put(request)
            return httpx.Response(204)

        monkeypatch.setattr(chat_events, "chat_request", board)
        original = httpx.AsyncClient
        monkeypatch.setattr(
            chat_events.httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(receiver), **kw)
        )
        params = {"name": NAME, "arguments": ARGS, "delivery": DELIVERY}
        for bad in [{"url": URL + "/other"}, {"secret": "whsec_AAAA"}]:
            result = await call("events/subscribe", {**params, "delivery": {**DELIVERY, **bad}})
            assert result.json()["error"]["code"] == -32602
        sub = (await call("events/subscribe", params)).json()["result"]
        req = await asyncio.wait_for(received.get(), 4)
        assert attempts == [req.headers["webhook-id"]] * 2
        assert req.headers["x-mcp-subscription-id"] == sub["id"]
        prefix = f"{req.headers['webhook-id']}.{req.headers['webhook-timestamp']}.".encode()
        signature = hmac.digest(KEY, prefix + req.content, "sha256")
        assert req.headers["webhook-signature"] == "v1," + base64.b64encode(signature).decode()
        assert json.loads(req.content)["data"]["messageId"] == "13"
        assert b"private" not in req.content
        await asyncio.wait_for(pending.wait(), 2)
        renewed = (await call("events/subscribe", params)).json()["result"]
        assert renewed["id"] == sub["id"] and renewed["cursor"] == "13"
        cancel = {**params, "delivery": {"url": URL}}
        assert "result" in (await call("events/unsubscribe", cancel)).json()
        assert (await call("events/unsubscribe", cancel)).json()["error"]["code"] == -32023


@pytest.mark.asyncio
async def test_events_client_can_read_the_thread_without_callback_setup(monkeypatch):
    async with session(monkeypatch, urls="") as active:
        call, _, _, _ = active
        listing = (await call("events/list")).json()["result"]["events"]
        assert listing[0]["delivery"] == ["push"]

        async def board(token, method, path, **kwargs):
            assert token == "upstream-test-access-token"
            assert path == "/messages/11"
            return {"message": {"id": "11", "text": "thread content"}, "replies": []}

        monkeypatch.setattr("cc_mcp.chat_tools.chat_request", board)
        response = await call("tools/call", {"name": "chat_read_thread", "arguments": {"message_id": "11"}})
        assert response.status_code == 200 and "thread content" in response.text, response.text


@pytest.mark.asyncio
async def test_webhook_expires_while_waiting_for_chat(monkeypatch):
    async with session(monkeypatch) as active:
        call, _, _, _ = active
        stopped = asyncio.Event()
        deadline = asyncio.timeout(None)
        clock = Mock(wraps=asyncio)
        clock.timeout.return_value = deadline
        monkeypatch.setattr(chat_events, "asyncio", clock)

        async def board(*args, **kwargs):
            deadline.reschedule(asyncio.get_running_loop().time())
            try:
                await asyncio.Future()
            finally:
                stopped.set()

        monkeypatch.setattr(chat_events, "chat_request", board)
        params = {"name": NAME, "delivery": DELIVERY, "ttlMs": 150, "cursor": "12"}
        assert "result" in (await call("events/subscribe", params)).json()
        await asyncio.wait_for(stopped.wait(), 2)
        clock.timeout.assert_called_once_with(0.15)
        assert deadline.expired()
        assert (await call("events/unsubscribe", {"name": NAME, "delivery": {"url": URL}})).json()["error"][
            "code"
        ] == -32023
