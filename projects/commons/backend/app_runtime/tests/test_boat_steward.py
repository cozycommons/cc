"""Hosted ingress and mailbox with a real local sandbox workspace."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import os
import shutil
import sqlite3
import tarfile
import threading
from types import SimpleNamespace
import time

import pytest
from starlette.websockets import WebSocketDisconnect

from app_runtime.boat_client import BoatError
from app_runtime.hosted_auth import SESSION
from app_runtime.tests.test_hosted import OTHER, VIEWER, bearer, hosted, hosted_api


def wait_history(client, request_id, status):
    for _ in range(250):
        response = client.get("/api/apps/trip/status", headers=bearer())
        row = next(item for item in response.json()["history"] if item["id"] == request_id)
        if row["status"] not in {"queued", "running"} or row["status"] == status:
            assert row["status"] == status, row
            return row
        time.sleep(0.02)
    raise AssertionError(f"Request {request_id} did not reach {status}")


def ask(client, instruction, key, headers=None):
    return client.post("/api/apps/trip/steward", json={"instruction": instruction, "idempotency_key": key},
                       headers=headers if headers is not None else bearer())


def app_headers(api, token="owner-token"):
    host = "trip.example.test"
    key = api.hosted_auth.new_session(host, token)
    return {"Host": host, "Cookie": f"{SESSION}={key}"}


def test_auth_before_wake_and_maintenance(hosted, monkeypatch):
    client, api = hosted
    headers = app_headers(api)
    assert client.post("/api/apps/trip/lifecycle/stop", headers=bearer()).status_code == 200
    calls = []

    async def state(app):
        calls.append(app["name"])
        return "stopped"

    monkeypatch.setattr(api.boat, "state", state)
    assert client.get("/api/apps", headers={"Host": "trip.example.test"}).status_code == 303
    assert client.post("/api/apps", headers={**headers, "Origin": "https://evil.example.test"}).status_code == 403
    assert client.get("/api/apps", headers=app_headers(api, "other-token")).status_code == 404
    assert client.get("/api/apps", headers={"Host": "unknown.example.test", "X-Forwarded-Host": "trip.example.test"}).status_code == 404
    record = api.store.get("trip")
    record["status"] = "maintenance"
    api.store.put(record)
    response = client.get("/api/apps", headers=headers)
    assert response.status_code == 503 and "maintenance" in response.text
    assert ask(client, "Update app", "during-maintenance").status_code == 409
    assert calls == []


def test_timed_out_requests_share_wake_and_retry(hosted, monkeypatch):
    client, api = hosted
    headers = {**app_headers(api), "Accept": "text/html"}
    assert client.post("/api/apps/trip/lifecycle/stop", headers=bearer()).status_code == 200
    original = api.boat.resume
    entered, release = threading.Event(), threading.Event()

    async def slow_resume(record):
        entered.set()
        assert await asyncio.to_thread(release.wait, 3)
        await original(record)

    monkeypatch.setattr(api.boat, "resume", slow_resume)
    monkeypatch.setattr(api.wake_proxy, "deadline", 0.1)
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(client.get, "/app", headers=headers) for _ in range(8)]
        assert entered.wait(1)
        for future in futures:
            result = future.result(timeout=2)
            assert result.status_code == 503 and result.headers["retry-after"] == "2"
            assert "http-equiv=refresh" in result.text
    release.set()
    monkeypatch.setattr(api.wake_proxy, "deadline", 2)
    assert client.get("/app", headers=headers).status_code == 200
    assert api.boat.resume_calls["trip"] == 1


@pytest.mark.parametrize("websocket", [False, True])
def test_access_withdrawn_during_wake(hosted, monkeypatch, websocket):
    client, api = hosted
    headers = app_headers(api, "viewer-token")
    assert client.post("/api/apps/trip/lifecycle/stop", headers=bearer()).status_code == 200
    resume = api.boat.resume

    async def revoke_and_resume(app):
        record = api.store.get("trip")
        del record["members"][VIEWER]
        api.store.put(record)
        await resume(app)

    monkeypatch.setattr(api.boat, "resume", revoke_and_resume)
    if websocket:
        with pytest.raises(WebSocketDisconnect) as error, client.websocket_connect("/socket", headers=headers):
            pytest.fail("WebSocket unexpectedly connected")
        assert error.value.code == 1008
    else:
        assert client.get("/app", headers=headers).status_code == 404


def test_serialized_mailbox_idempotency_and_checkpoint_undo(hosted):
    client, api = hosted
    workspace = api.boat.workspace(api.store.get("trip"))
    (workspace / "message.txt").write_text("Edited before Steward\n")
    (workspace / "data/upload.bin").write_bytes(b"untouched")
    status = "/api/apps/trip/status"
    assert "history" not in client.get(status, headers=bearer("viewer-token")).json()
    assert ask(client, "Viewer", "never", bearer("viewer-token")).status_code == 403
    assert ask(client, "Anonymous", "never", {"Authorization": "Bearer owner-token"}).status_code == 401
    first = ask(client, "First", "same")
    assert first.status_code == 202
    first_id = first.json()["id"]
    assert ask(client, "First", "same").json()["id"] == first_id
    assert ask(client, "Different", "same").status_code == 409
    protected = ("uploads/a.bin", "nested/uploads/b.bin", "nested/app.sqlite3", "nested/app.sqlite3-wal")
    for filename in protected:
        path = workspace / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"runtime")
    second_id = ask(client, "Second", "two").json()["id"]
    assert wait_history(client, second_id, "succeeded")["commit_sha"]
    app = api.store.get("trip")
    assert client.portal.call(api.boat.exec, app, "git ls-files -- " + " ".join(protected)) == ""
    checkpoint = wait_history(client, first_id, "succeeded")["checkpoint_id"]
    assert api.boat.overlap_peak["trip"] == 1
    assert client.get("/app", headers=app_headers(api)).text == "Second\n"

    def data():
        with sqlite3.connect(workspace / "data/app.db") as db:
            return [row[0] for row in db.execute("SELECT text FROM notes ORDER BY rowid")]

    assert data() == ["First", "Second"]
    (workspace / "new-upload.bin").write_bytes(b"new")
    response = client.post(f"/api/apps/trip/undo-code/{checkpoint}", headers=bearer())
    assert response.status_code == 202
    wait_history(client, response.json()["id"], "succeeded")
    assert client.get("/app", headers=app_headers(api)).text == "Edited before Steward\n"
    assert data() == ["First", "Second"]
    assert (workspace / "new-upload.bin").read_bytes() == b"new"
    for filename in protected:
        assert (workspace / filename).read_bytes() == b"runtime"

    restore = f"/api/apps/trip/restore-data/{checkpoint}"
    assert client.put(f"/api/apps/trip/members/{OTHER}", json={"role": "contributor"}, headers=bearer()).status_code == 200
    assert client.post(restore, headers=bearer("other-token"),
                       json={"confirm_replace_data": True, "idempotency_key": "owner-only"}).status_code == 403
    assert client.post(restore, headers=bearer(),
                       json={"confirm_replace_data": 1, "idempotency_key": "numeric"}).status_code == 422
    body = {"confirm_replace_data": True, "idempotency_key": "restore-once"}
    response = client.post(restore, headers=bearer(), json=body)
    restore_id = response.json()["id"]
    assert response.status_code == 202
    wait_history(client, restore_id, "succeeded")
    assert client.post(restore, headers=bearer(), json=body).json()["id"] == restore_id
    assert data() == []
    with sqlite3.connect(workspace / ".git/commons-steward" / str(restore_id) / "app.db") as backup:
        assert backup.execute("SELECT text FROM notes ORDER BY rowid").fetchall() == [("First",), ("Second",)]

    disposable = ("home/.cache", ".cache", ".venv", "migrated/.venv", "node_modules",
                  "migrated/frontend/node_modules", ".undo", "logs")
    for prefix in (workspace, workspace / "data"):
        for directory in disposable:
            path = prefix / directory / "keep.txt"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("test")
    assert client.post("/api/apps/trip/lifecycle/stop", headers=bearer()).json()["status"] == "stopped"
    with tarfile.open(api.state / "backups/trip/workspace.tar.gz") as archive:
        assert archive.extractfile("./data/upload.bin").read() == b"untouched"
        for directory in disposable:
            assert archive.extractfile(f"./data/{directory}/keep.txt").read() == b"test"
            assert f"./{directory}/keep.txt" not in archive.getnames()


def test_revocation_cancels_queued_request_before_dispatch(hosted, monkeypatch):
    client, api = hosted
    api.boat.turn_delay = 2.0
    client.put(f"/api/apps/trip/members/{OTHER}", json={"role": "contributor"}, headers=bearer())
    original = api.boat.dispatch_prompt
    began, dispatched = threading.Event(), []

    async def dispatch(app, instruction, request_id):
        dispatched.append(instruction)
        began.set()
        return await original(app, instruction, request_id)

    monkeypatch.setattr(api.boat, "dispatch_prompt", dispatch)
    current = ask(client, "Active", "first").json()["id"]
    assert began.wait(2)
    queued = ask(client, "Revoked", "queued", bearer("other-token")).json()["id"]
    client.put(f"/api/apps/trip/members/{OTHER}", json={"role": "none"}, headers=bearer())
    assert client.get("/api/apps/trip/status", headers=bearer("other-token")).status_code == 404
    assert ask(client, "Revoked", "queued", bearer("other-token")).status_code == 404
    assert client.post(f"/api/apps/trip/steward/{current}/cancel", headers=bearer()).status_code == 202
    wait_history(client, current, "cancelled")
    wait_history(client, queued, "cancelled")
    assert dispatched == ["Active"]


def test_lost_dispatch_holds_mailbox_until_cancel(hosted, monkeypatch):
    client, api = hosted
    original = api.boat.dispatch_prompt
    api.boat.turn_delay = 4
    began = threading.Event()

    async def dispatch(app, instruction, request_id):
        result = await original(app, instruction, request_id)
        if instruction == "Lost":
            began.set()
            raise BoatError("Synthetic lost response")
        return result

    monkeypatch.setattr(api.boat, "dispatch_prompt", dispatch)
    first = ask(client, "Lost", "first").json()["id"]
    assert began.wait(2)
    second = ask(client, "Second", "second").json()["id"]
    wait_history(client, second, "queued")
    assert client.post(f"/api/apps/trip/steward/{first}/cancel", headers=bearer()).status_code == 202
    api.boat.turn_delay = 0.05
    wait_history(client, first, "cancelled")
    wait_history(client, second, "succeeded")
    assert api.boat.overlap_peak["trip"] == 1


def test_missing_turn_after_cancel_releases_mailbox(hosted, monkeypatch):
    client, api = hosted
    entered, release = threading.Event(), threading.Event()
    turn_status = api.boat.turn_status
    missing = None

    async def status(app, run_id):
        nonlocal missing
        if missing is None:
            missing = run_id
            entered.set()
            assert await asyncio.to_thread(release.wait, 3)
        if run_id == missing:
            raise BoatError("Missing turn", 404)
        return await turn_status(app, run_id)

    monkeypatch.setattr(api.boat, "turn_status", status)
    first = ask(client, "Missing", "missing").json()["id"]
    assert entered.wait(2)
    second = ask(client, "Next", "next").json()["id"]
    assert client.post(f"/api/apps/trip/steward/{first}/cancel", headers=bearer()).status_code == 202
    release.set()
    wait_history(client, first, "cancelled")
    wait_history(client, second, "succeeded")
    assert api.boat.resume_calls["trip"] == 1


def test_restore_with_low_disk_space_keeps_service_running(hosted, monkeypatch):
    client, api = hosted
    first = ask(client, "First", "first").json()["id"]
    checkpoint = wait_history(client, first, "succeeded")["checkpoint_id"]
    stopped = []

    async def stop_service(app):
        stopped.append(app["name"])

    with monkeypatch.context() as patch:
        patch.setattr(api.boat, "stop_service", stop_service)
        patch.setattr(shutil, "disk_usage", lambda path: SimpleNamespace(free=0))
        response = client.post(f"/api/apps/trip/restore-data/{checkpoint}", headers=bearer(),
                               json={"confirm_replace_data": True, "idempotency_key": "low-space"})
        assert response.status_code == 202
        wait_history(client, response.json()["id"], "failed")
    assert stopped == []
    assert client.get("/app", headers=app_headers(api)).text == "First\n"


def test_workspace_export_prunes_only_old_managed_archives(hosted):
    client, api = hosted
    directory = api.state / "backups/trip"
    directory.mkdir(parents=True, exist_ok=True)
    for index in range(7):
        archive = directory / f"before-data-restore-{index}.tar.gz"
        archive.write_bytes(b"old")
        os.utime(archive, (index, index))
    (directory / "manual.tar.gz").write_bytes(b"manual")
    assert client.post("/api/apps/trip/lifecycle/stop", headers=bearer()).status_code == 200
    assert {path.name for path in directory.iterdir()} == {
        "workspace.tar.gz", "manual.tar.gz", *(f"before-data-restore-{index}.tar.gz" for index in range(3, 7)),
    }


def test_manager_restart_recovers_running_and_queued_mailbox(tmp_path):
    from app_runtime.boat_client import LocalMockBoatClient
    from app_runtime.core import Store
    from app_runtime.proxy import WakeProxy
    from app_runtime.steward import Steward

    async def verify():
        boat = LocalMockBoatClient(tmp_path / "mock", turn_delay=0.25)
        registry = tmp_path / "registry.sqlite3"
        store = Store(registry)
        app = {"name": "trip", "status": "running", "members": {"owner": "owner"},
               "routes": {"default": {"port": 8080, "public": False}},
               "sandbox_id": await boat.create_sandbox("trip"), "next_backup_at": time.time() + 600}
        store.put(app)
        wake = WakeProxy(store, boat, secure=False)
        old = Steward(store, boat, wake, tmp_path / "backups")
        first = old.submit(app, "owner", "prompt", "first", instruction="First")
        second = old.submit(app, "owner", "prompt", "second", instruction="Second")
        async with asyncio.timeout(2):
            while not old.one("SELECT run_id FROM steward_requests WHERE id = ?", first)["run_id"]:
                await asyncio.sleep(0.01)
        await old.close()
        await wake.close()
        store.db.close()

        store = Store(registry)
        wake = WakeProxy(store, boat, secure=False)
        recovered = Steward(store, boat, wake, tmp_path / "backups")
        recovered.start()
        try:
            await asyncio.wait_for(recovered.workers["trip"], 4)
            assert [(row["id"], row["status"]) for row in recovered.history("trip")] == [
                (second, "succeeded"), (first, "succeeded")
            ]
            assert boat.overlap_peak["trip"] == 1
        finally:
            await recovered.close()
            await wake.close()
            await boat.close()
            store.db.close()

    asyncio.run(verify())


def test_authorized_websocket_relays_text_and_binary(hosted, monkeypatch):
    import httpx
    from websockets.asyncio.server import serve

    client, api = hosted

    async def start_echo():
        async def echo(socket):
            async for message in socket:
                await socket.send(message)

        return await serve(echo, "127.0.0.1", 0)

    upstream = client.portal.call(start_echo)
    port = upstream.sockets[0].getsockname()[1]

    async def url(app, route_port):
        return httpx.URL(f"http://127.0.0.1:{port}")

    monkeypatch.setattr(api.boat, "url", url)
    try:
        headers = {**app_headers(api), "Origin": "https://trip.example.test"}
        with client.websocket_connect("/socket", headers=headers) as socket:
            socket.send_text("hello")
            assert socket.receive_text() == "hello"
            socket.send_bytes(b"\x00\xff")
            assert socket.receive_bytes() == b"\x00\xff"
    finally:
        client.portal.call(upstream.close)
        client.portal.call(upstream.wait_closed)
