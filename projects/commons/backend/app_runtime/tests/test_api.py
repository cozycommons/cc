import importlib
import json
import os
import sqlite3
import sys

import pytest
from fastapi.testclient import TestClient

OWNER = "10000000-0000-4000-8000-000000000001"
CONTRIBUTOR = "10000000-0000-4000-8000-000000000002"
ADMIN = "10000000-0000-4000-8000-000000000003"
CALLER = "c" * 64
EDGE = "e" * 64


def headers(token="owner"):
    return {"Authorization": f"Bearer {token}", "X-Commons-Apps-Caller": CALLER}


@pytest.fixture
def manager(tmp_path, monkeypatch):
    def start(legacy_row=None):
        for key, value in {
            "APPS_MODE": "hosted",
            "APPS_EDGE_MANIFEST": "",
            "APPS_DOMAIN": "cozycommons.dev",
            "APPS_SUPABASE_URL": "https://project.supabase.co",
            "APPS_SUPABASE_PUBLISHABLE_KEY": "sb_publishable_test",
            "APPS_MCP_OAUTH_CLIENT_ID": "20000000-0000-4000-8000-000000000001",
            "APPS_MANAGER_CALLER_SECRET": CALLER,
            "APPS_EDGE_AUTH_SECRET": EDGE,
            "APPS_STATE": str(tmp_path),
        }.items():
            monkeypatch.setenv(key, value)
        if legacy_row:
            with sqlite3.connect(tmp_path / "registry.sqlite3") as db:
                db.execute("CREATE TABLE apps (name TEXT PRIMARY KEY, body TEXT NOT NULL)")
                db.execute("INSERT INTO apps VALUES (?, ?)", ("workout", json.dumps(legacy_row)))
        sys.modules.pop("app_runtime.api", None)
        api = importlib.import_module("app_runtime.api")
        monkeypatch.setattr(api.hosted_auth, "user", {"owner": OWNER, "contributor": CONTRIBUTOR, "admin": ADMIN}.get)
        monkeypatch.setattr(api.hosted_auth, "is_admin", lambda token, user: token == "admin" and user == ADMIN)
        return TestClient(api.app, base_url="https://apps.cozycommons.dev"), api

    yield start
    api = sys.modules.pop("app_runtime.api", None)
    if api is not None:
        api.store.db.close()


@pytest.mark.parametrize("stale", [False, True])
def test_hosted_startup_ignores_retired_environment(manager, monkeypatch, tmp_path, stale):
    retired = {
        "APPS_RUNTIME": "boat",
        "BOAT_API_KEY": "synthetic",
        "BOAT_API_URL": "invalid",
        "APPS_BOAT_INBOUND": "invalid",
        "APPS_BOAT_BINDINGS": "invalid",
        "APPS_BACKUP_BUCKET": "invalid",
        "APPS_PROXY_CONFIG": str(tmp_path / "unexpected-config"),
        "APPS_RUNTIME_IMAGE": "invalid",
    }
    for key in set(os.environ) | retired.keys():
        if key in retired or key.startswith(("BOAT_", "APPS_BOAT_", "APPS_BACKUP_")):
            monkeypatch.delenv(key, raising=False)
    if stale:
        for key, value in retired.items():
            monkeypatch.setenv(key, value)
    client, _ = manager()
    with client:
        response = client.get("/health")
        assert response.json() == {"ok": True, "status": "ok", "mode": "hosted"}
        assert response.headers["Cache-Control"] == "no-store"
        assert client.get("/health", headers={"Host": "127.0.0.1:9000"}).status_code == 404
        assert client.get("/api/apps", headers=headers()).json() == []
    assert not (tmp_path / "unexpected-config").exists()


@pytest.mark.parametrize("runtime", [None, "boat", "worker", "cloudflare"])
def test_legacy_rows_preserve_data_and_authorize_workout(manager, runtime):
    original = {
        "name": "workout",
        "members": {OWNER: "owner"},
        "routes": {"default": {"port": 3000, "public": False, "viewers": False, "custom": "keep"}},
        "status": "running",
        "service_command": "start",
        "allocation_key": "existing",
        "port": 3001,
    }
    if runtime:
        original["runtime"] = runtime
        original["sandbox_id"] = "existing"
    c, api = manager(original)
    assert api.store.get("workout") == original
    assert api.store.all() == [original]
    assert c.get("/api/apps", headers=headers()).json()[0]["status"] == "running"
    edge_request = {"host": "workout.cozycommons.dev", "method": "GET", "path": "/api/workout",
                    "authorization": "Bearer owner", "apps_caller": CALLER}

    def authorize():
        return c.post("/api/internal/edge/authorize", headers={"X-Commons-Edge-Auth": EDGE}, json=edge_request)

    assert authorize().json() == {
        "action": "allow", "role": "owner", "user_id": OWNER, "public_route": False, "caller": "mcp",
    }
    assert c.put(f"/api/apps/workout/members/{CONTRIBUTOR}", headers=headers(), json={"role": "member"}).status_code == 200
    assert c.put("/api/apps/workout/routes/default", headers=headers(), json={"viewers": True}).status_code == 200
    assert c.patch("/api/apps/workout", headers=headers(), json={"maintenance": True}).status_code == 200
    assert authorize().status_code == 503
    assert c.patch("/api/apps/workout", headers=headers(), json={"maintenance": False}).status_code == 200
    assert authorize().json()["action"] == "allow"
    assert api.store.get("workout") == {
        **original,
        "members": {OWNER: "owner", CONTRIBUTOR: "member"},
        "confirmed_members": [OWNER],
        "routes": {"default": {**original["routes"]["default"], "viewers": True}},
        "maintenance": False,
    }


def test_worker_registration_and_role_changes(manager):
    c, _ = manager()
    path = "/api/apps/workout"
    assert c.post("/api/apps", headers=headers(), json={"name": "workout"}).status_code == 403
    registered = c.post("/api/apps", headers=headers("admin"), json={"name": "workout", "viewers": True})
    assert registered.status_code == 201
    assert registered.json() == {
        "name": "workout",
        "repository": None,
        "runtime": "cloudflare",
        "status": "active",
        "maintenance": False,
        "role": "owner",
        "routes": {"default": {"public": False, "viewers": True, "url": "https://workout.cozycommons.dev"}},
    }
    assert c.post("/api/apps", headers=headers("admin"), json={"name": "workout"}).status_code == 409
    assert c.get("/api/apps", headers=headers("contributor")).json() == []
    member_path = f"{path}/members/{CONTRIBUTOR}"
    assert c.put(member_path, headers=headers("admin"), json={"role": "contributor"}).status_code == 200
    assert c.get("/api/apps", headers=headers("contributor")).json()[0]["role"] == "contributor"
    assert c.put(member_path, headers=headers("contributor"), json={"role": "member"}).status_code == 403
    assert c.delete(member_path, headers=headers("contributor")).status_code == 403
    assert c.put(f"{path}/members/AAAAAAAA-0000-4000-8000-000000000002", headers=headers("admin"), json={"role": "member"}).status_code == 422
    assert c.delete(f"{path}/members/{CONTRIBUTOR.replace('-', '')}", headers=headers("admin")).status_code == 422
    assert c.put(member_path, headers=headers("admin"), json={"role": "bogus"}).status_code == 422
    assert c.put(f"{path}/members/{ADMIN}", headers=headers("admin"), json={"role": "member"}).status_code == 400
    assert c.delete(f"{path}/members/{ADMIN}", headers=headers("admin")).status_code == 400

    route_path = f"{path}/routes/default"
    assert c.put(route_path, headers=headers("contributor"), json={"public": True}).status_code == 403
    assert c.delete(route_path, headers=headers("contributor")).status_code == 403
    assert c.put(route_path, headers=headers("admin"), json={"public": True}).json()["routes"]["default"]["public"]
    assert c.delete(route_path, headers=headers("admin")).json()["routes"] == {}
    assert c.delete(member_path, headers=headers("admin")).json() == {"members": {ADMIN: "owner"}}
    assert c.get("/api/apps", headers=headers("contributor")).json() == []


def test_worker_maintenance_requires_owner_or_current_commons_admin(manager):
    record = {"name": "workout", "members": {OWNER: "owner", CONTRIBUTOR: "contributor"}, "routes": {},
              "status": "maintenance"}
    c, _ = manager(record)
    path = "/api/apps/workout"
    assert c.patch(path, headers=headers("contributor"), json={"maintenance": True}).status_code == 403
    assert c.patch(path, headers=headers(), json={"maintenance": "true"}).status_code == 422
    assert c.patch(path, headers=headers("admin"), json={"maintenance": True}).json()["status"] == "maintenance"
    assert c.patch(path, headers=headers(), json={"maintenance": False}).json()["status"] == "active"


def test_portal_manifest_owner_is_locked_and_default_route_is_editable(manager, monkeypatch):
    from app_runtime.hosted_auth import SESSION

    client, api = manager()
    api.store.put({
        "name": "workout", "runtime": "edge", "owner": OWNER, "status": "active",
        "members": {OWNER: "owner", CONTRIBUTOR: "contributor"},
        "routes": {"default": {"public": True}, "tools": {"public": False}},
    })
    monkeypatch.setattr(api.hosted_auth, "member_profiles",
                        lambda *_: {"caller_is_admin": False, "profiles": {}})
    key = api.hosted_auth.new_session(api.settings.portal, "owner")
    csrf = api.hosted_auth.sessions.get(key)["csrf"]
    origin = api.settings.url(api.settings.portal)
    browser = {"Cookie": f"{SESSION}={key}", "Origin": origin}
    page = client.get("/manage?app=workout", headers=browser)
    assert 'id="app-workout"' in page.text
    assert "Owner (manifest)" in page.text
    assert "Default: Public" in page.text
    assert 'Open Workout</a><span class="badge">Public</span>' in page.text
    assert 'Open tools</a><span class="badge">Private</span>' in page.text
    assert "infra/apps/edge/apps.json" in page.text
    assert 'name="service" value="default"' in page.text
    assert 'name="service" value="tools"' in page.text
    response = client.post("/apps/workout/routes", headers=browser, follow_redirects=False,
                           data={"csrf": csrf, "service": "default", "action": "save"})
    assert response.headers["location"] == "/manage?app=workout&notice=route_saved#app-workout"
    assert api.store.get("workout")["routes"]["default"]["public"] is False
