"""Boat HTTP v1 request shapes and transport privacy."""
import asyncio
import json
import sqlite3

import httpx
import pytest

from app_runtime.boat_client import BoatError, LocalMockBoatClient, RealBoatClient
from app_runtime.core import Store, reload_caddy


def test_boat_api_contract_and_port_cache(tmp_path, monkeypatch):
    monkeypatch.setenv("BOAT_API_KEY", "synthetic-boat-key")
    seen = []
    stopped = False
    app = {"name": "trip", "sandbox_id": "bx_23456789"}

    def send(request):
        nonlocal stopped
        assert request.headers["authorization"] == "Bearer synthetic-boat-key"
        method, path = request.method, request.url.path.removeprefix("/api/v1")
        body = json.loads(request.content) if request.content else None
        seen.append((method, path, body))
        if path == "/sandboxes":
            assert request.headers["idempotency-key"]
            return httpx.Response(200, json={"sandbox": {"id": app["sandbox_id"]}})
        if path.endswith("/host"):
            return httpx.Response(200, json={"url": f"https://demo-{body['port']}.on.boat.dev?_token=private"})
        if path.endswith("/commands"):
            value = "1" if "split -b" in body["command"] else "ok"
            return httpx.Response(200, json={"exitCode": 0, "stdout": value})
        if path.endswith("/prompt"):
            return httpx.Response(200, json={"promptId": "prompt_123"})
        if path.endswith("/prompts/prompt_123"):
            return httpx.Response(200, json={"promptRun": {"status": "finished"}})
        if path.endswith("/artifacts"):
            assert request.url.params["path"].endswith("/part-00000")
            return httpx.Response(200, content=b"archive")
        if path.endswith("/snapshots/latest"):
            return httpx.Response(200, json={"snapshot": {"sandboxId": app["sandbox_id"], "id": "test-snapshot"}})
        if path == "/snapshots/test-snapshot/files":
            assert request.url.params["path"] == "workspace"
            return httpx.Response(200, content=b"snapshot", headers={"X-Snapshot-Entry-Kind": "dir"})
        if path.endswith("/stop"):
            stopped = True
        if path.endswith(app["sandbox_id"]):
            return httpx.Response(200, json={"sandbox": {"state": "archived" if stopped else "ready"}})
        return httpx.Response(200, json={"ok": True})

    async def verify():
        http = httpx.AsyncClient(base_url="https://boat.dev/api/v1", transport=httpx.MockTransport(send))
        boat = RealBoatClient(http)
        assert await boat.create_sandbox("trip", seed_demo=False) == app["sandbox_id"]
        seed = next(body["command"] for _, path, body in seen if path.endswith("/commands"))
        assert "install -d" in seed
        assert "service.py" not in seed and "git init" not in seed
        await boat.resume(app)
        first = await boat.url(app, 8080)
        assert await boat.url(app, 8080) == first
        assert await boat.url(app, 8081) != first
        await boat.url({**app, "sandbox_id": "bx_3456789a"}, 8080)
        boat.invalidate(app, 8080)
        await boat.url(app, 8080)
        prompt_id = await boat.dispatch_prompt(app, "Change greeting", 42)
        assert await boat.turn_status(app, prompt_id) == "finished"
        await boat.interrupt(app)
        await boat.export_workspace_archive(app, tmp_path / "workspace.tar.gz")
        await boat.stop(app)
        await boat.export_stopped_workspace_archive(app, tmp_path / "workspace.tar")
        await boat.close()

    asyncio.run(verify())
    assert seen[0] == ("POST", "/sandboxes",
                       {"name": "trip", "type": "small", "ttlSeconds": 3600, "network": {"inbound": "boat-only"}})
    assert ("POST", "/sandboxes/bx_23456789/resume", {"ttlSeconds": 3600}) in seen
    assert [body for _, path, body in seen if path.endswith("/host")] == [
        {"port": port, "public": False} for port in [8080, 8081, 8080, 8080]
    ]
    prompt = next(body for _, path, body in seen if path.endswith("/prompt"))
    assert prompt["new"] is True and "/workspace" in prompt["prompt"] and "Change greeting" in prompt["prompt"]
    assert ("POST", "/sandboxes/bx_23456789/interrupt", None) in seen
    assert ("POST", "/sandboxes/bx_23456789/stop", None) in seen
    for cache in [".cache", ".venv", "node_modules"]:
        assert any(cache in body.get("command", "") for _, path, body in seen if path.endswith("/commands"))
    assert (tmp_path / "workspace.tar.gz").read_bytes() == b"archive"
    assert (tmp_path / "workspace.tar").read_bytes() == b"snapshot"


def test_boat_error_keeps_upstream_details_private(monkeypatch):
    monkeypatch.setenv("BOAT_API_KEY", "token-hidden")

    async def run():
        http = httpx.AsyncClient(base_url="https://boat.dev/api/v1", transport=httpx.MockTransport(
            lambda request: httpx.Response(403, text="provider-secret")))
        boat = RealBoatClient(http)
        try:
            await boat.state({"name": "trip", "sandbox_id": "bx_23456789"})
        finally:
            await boat.close()

    with pytest.raises(BoatError) as error:
        asyncio.run(run())
    assert error.value.status == 403
    assert "secret" not in str(error.value) and "token" not in str(error.value)


def test_empty_mock_workspace_and_additive_registry_upgrade(tmp_path):
    record = {"name": "jason-health", "status": "running", "members": {"member": "owner"},
              "routes": {"default": {"port": 8765, "public": False}}}
    path = tmp_path / "registry.sqlite3"
    with sqlite3.connect(path) as old:
        old.execute("CREATE TABLE apps(name TEXT PRIMARY KEY, body TEXT NOT NULL)")
        old.execute("INSERT INTO apps VALUES (?, ?)", (record["name"], json.dumps(record)))
    store = Store(path)
    assert store.get(record["name"]) == record
    assert store.db.execute("SELECT COUNT(*) FROM steward_requests").fetchone()[0] == 0
    assert store.db.execute("SELECT COUNT(*) FROM steward_checkpoints").fetchone()[0] == 0

    async def create():
        boat = LocalMockBoatClient(tmp_path / "mock")
        sandbox_id = await boat.create_sandbox(record["name"], seed_demo=False)
        assert list(boat.workspace({"sandbox_id": sandbox_id}).iterdir()) == []
        await boat.close()

    asyncio.run(create())


def test_caddy_uses_only_unix_socket(monkeypatch):
    expected = "admin unix//proxy-admin/caddy.sock"

    def request(req):
        assert req.method == "POST" and req.url.path == "/load"
        assert req.headers["content-type"] == "text/caddyfile"
        assert req.content == expected.encode()
        return httpx.Response(200)

    def transport(*, uds):
        assert uds == "/proxy-admin/caddy.sock"
        return httpx.MockTransport(request)

    monkeypatch.setattr(httpx, "HTTPTransport", transport)
    reload_caddy(expected)
