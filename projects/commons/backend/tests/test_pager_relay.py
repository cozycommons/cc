import hmac
import json
import time

import httpx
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
    assert post(tamper=True).status_code == 403
    assert client.post("/internal/perf/page", content=b"a" * 8193).status_code == 413
    assert not calls
    assert post().status_code == 204
    assert calls == [("https://ntfy.sh/", PAGE)]
    assert post().status_code == 502
