import hmac
import json
import time

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from cozy_perf import pager

SECRET = "s" * 32
PAGE = dict(topic="sample", message="Game did not open", title="Arcade", priority=4, tags=["game"])


def test_relay(monkeypatch):
    app = FastAPI()
    app.include_router(pager.router)
    client = TestClient(app)
    calls = []

    async def send(self, request, **kwargs):
        calls.append((str(request.url), json.loads(request.content)))
        return httpx.Response(200, request=request, json=dict(event="message", topic="sample" if len(calls) == 1 else "wrong"))

    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    key = hmac.digest(SECRET.encode(), b"cozy-pager-v1", "sha256").hex()

    def post(age=0, tamper=False):
        raw = json.dumps(dict(sent=int(time.time()) - age, page=PAGE), separators=(",", ":")).encode()
        signature = hmac.digest(key.encode(), raw, "sha256").hex()
        return client.post("/internal/perf/page", content=raw + (b" " if tamper else b""), headers={"X-Cozy-Page": signature})

    monkeypatch.delenv("PERF_INGEST_SECRET", raising=False)
    assert post().status_code == 503
    monkeypatch.setenv("PERF_INGEST_SECRET", SECRET)
    assert post(120).status_code == 403
    assert post(-120).status_code == 403
    assert post(tamper=True).status_code == 403
    assert client.post("/internal/perf/page", content=b"a" * 8193).status_code == 413
    assert not calls
    assert post().status_code == 204
    assert calls == [("https://ntfy.sh/", PAGE)]
    assert post().status_code == 502


@pytest.mark.parametrize(("upstream", "expected"), [
    (429, 429), (503, 503), (599, 599), (403, 502), (302, 502), (200, 502), ("timeout", 504), ("network", 502),
])
def test_relay_safe_failure(monkeypatch, upstream, expected):
    app = FastAPI()
    app.include_router(pager.router)
    monkeypatch.setenv("PERF_INGEST_SECRET", SECRET)

    async def send(self, request, **kwargs):
        assert request.headers["User-Agent"] == "cozy-perf-relay/1"
        assert "authorization" not in request.headers
        assert self.timeout.read == 6 and not self.follow_redirects
        assert json.loads(request.content)["message"] == "Snow ×2 · page 3"
        if upstream == "timeout":
            raise httpx.ReadTimeout("private")
        if upstream == "network":
            raise httpx.ConnectError("private")
        return httpx.Response(upstream, request=request, text="private")

    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    key = hmac.digest(SECRET.encode(), b"cozy-pager-v1", "sha256").hex()
    envelope = dict(sent=int(time.time()), page={**PAGE, "message": "Snow ×2 · page 3"})
    raw = json.dumps(envelope, ensure_ascii=False, separators=(",", ":")).encode()
    signature = hmac.digest(key.encode(), raw, "sha256").hex()
    response = TestClient(app).post("/internal/perf/page", content=raw, headers={"X-Cozy-Page": signature})
    assert response.status_code == expected
    assert "private" not in response.text and PAGE["topic"] not in response.text
