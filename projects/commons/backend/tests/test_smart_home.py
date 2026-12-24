"""Tests for self-contained Cozy Home (/home) routes, layout/pin editing, ingest tokens, and migration."""
from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from gotrue.errors import AuthApiError

import migration_runner
from smart_home.routes import router as smart_home_router


class FakeTable:
    def __init__(self, rows: list[dict]):
        self._rows = rows
        self._op = "select"
        self._filters: list[tuple[str, object]] = []
        self._payload = None
        self._conflict = None

    def select(self, *_cols):
        self._op = "select"
        return self

    def insert(self, payload: dict):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = payload
        return self

    def upsert(self, payload: dict, on_conflict: str | None = None):
        self._op = "upsert"
        self._payload = payload
        self._conflict = on_conflict
        return self

    def eq(self, key: str, value: object):
        self._filters.append((key, value))
        return self

    def _matches(self, row: dict) -> bool:
        return all(str(row.get(k)) == str(v) for k, v in self._filters)

    def execute(self):
        if self._op == "select":
            return SimpleNamespace(data=[dict(r) for r in self._rows if self._matches(r)])
        if self._op == "insert":
            row = {"id": str(uuid4()), **self._payload}
            self._rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        if self._op == "update":
            updated = []
            for r in self._rows:
                if self._matches(r):
                    r.update(self._payload)
                    updated.append(dict(r))
            return SimpleNamespace(data=updated)
        if self._op == "upsert":
            key = self._conflict
            for r in self._rows:
                if key and str(r.get(key)) == str(self._payload.get(key)):
                    r.update(self._payload)
                    return SimpleNamespace(data=[dict(r)])
            row = {"id": str(uuid4()), **self._payload}
            self._rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        raise AssertionError(f"unsupported op {self._op}")


class FakeAuth:
    def __init__(self, tokens: dict[str, SimpleNamespace]):
        self._tokens = tokens

    def get_user(self, jwt: str):
        if jwt not in self._tokens:
            raise AuthApiError("invalid jwt", 401, None)
        return SimpleNamespace(user=self._tokens[jwt])


class FakeSupabase:
    def __init__(self, tokens: dict[str, SimpleNamespace]):
        self.auth = FakeAuth(tokens)
        self.tables = {"smart_home_profiles": [], "smart_home_snapshots": []}

    def table(self, name: str):
        return FakeTable(self.tables[name])


def _make_app():
    alice = SimpleNamespace(id="11111111-1111-1111-1111-111111111111", email="alice@example.com", email_confirmed_at="2026-01-01T00:00:00Z")
    bob = SimpleNamespace(id="22222222-2222-2222-2222-222222222222", email="bob@example.com", email_confirmed_at="2026-01-01T00:00:00Z")
    db = FakeSupabase({"alice-jwt": alice, "bob-jwt": bob})
    app = FastAPI()
    app.state.smart_home_supabase = db
    app.include_router(smart_home_router, prefix="/smart-home")
    return TestClient(app), db


def test_home_migration_renders_and_enforces_rls():
    script = migration_runner.render(["smart_home"])
    assert "Applying 0001_smart_home_telemetry.sql" in script
    assert "smart_home_profiles" in script
    assert "smart_home_snapshots" in script
    sql = (migration_runner.ROOT / "smart_home/migrations/0001_smart_home_telemetry.sql").read_text()
    assert "enable row level security" in sql
    assert "layout jsonb" in sql
    assert "device_pins jsonb" in sql
    assert "revoke all on public.smart_home_profiles from public, anon, authenticated" in sql
    assert "revoke all on public.smart_home_snapshots from public, anon, authenticated" in sql


def test_home_requires_google_auth_and_saves_custom_layout_and_pins():
    client, _db = _make_app()
    assert client.get("/smart-home/state").status_code == 401

    res = client.get("/smart-home/state", headers={"Authorization": "Bearer alice-jwt"})
    assert res.status_code == 200
    body = res.json()
    assert len(body["profile"]["layout"]["rooms"]) == 5

    # Customize room layout + device pin positions
    upd = client.put(
        "/smart-home/profile",
        headers={"Authorization": "Bearer alice-jwt"},
        json={
            "name": "My 1-Bed",
            "layout": {
                "rooms": [
                    {"id": "living_room", "name": "Living Room", "x": 5, "y": 5, "w": 50, "h": 90},
                    {"id": "bedroom", "name": "Bedroom", "x": 55, "y": 5, "w": 40, "h": 90},
                ]
            },
            "device_pins": {"switch.office_light": {"x_pct": 33.5, "y_pct": 44.2}},
        },
    )
    assert upd.status_code == 200
    assert upd.json()["profile"]["name"] == "My 1-Bed"
    assert len(upd.json()["profile"]["layout"]["rooms"]) == 2
    assert upd.json()["profile"]["device_pins"]["switch.office_light"] == {"x_pct": 33.5, "y_pct": 44.2}

    # Bob stays isolated with default layout
    bob = client.get("/smart-home/state", headers={"Authorization": "Bearer bob-jwt"}).json()
    assert bob["profile"]["name"] == "My Home"
    assert len(bob["profile"]["layout"]["rooms"]) == 5


def test_ingest_token_push_applies_pin_overrides_and_revokes_immediately():
    client, db = _make_app()

    # Save custom pin before ingest
    client.put(
        "/smart-home/profile",
        headers={"Authorization": "Bearer alice-jwt"},
        json={"device_pins": {"switch.office_light": {"x_pct": 77.0, "y_pct": 25.0}}},
    )

    mint = client.post("/smart-home/token", headers={"Authorization": "Bearer alice-jwt"})
    assert mint.status_code == 200
    token = mint.json()["token"]
    assert token.startswith("cch_")
    assert token not in str(db.tables["smart_home_profiles"])

    sample = {
        "captured_at": "2026-12-24T08:00:00Z",
        "source_mode": "simulated",
        "summary": {"home_mode": "Home", "living_room_temp_f": 70.1, "co2_ppm": 650},
        "devices": [
            {
                "entity_id": "switch.office_light",
                "name": "Office Light",
                "room": "living_room",
                "category": "plug",
                "state": "on",
                "hardware_status": "live",
                "x_pct": 22,
                "y_pct": 30,
                "attributes": {},
            }
        ],
        "history": [{"ts": "2026-12-24T08:00:00Z", "living_room_temp_f": 70.1}],
        "events": [{"ts": "2026-12-24T08:00:00Z", "title": "Office Light ON"}],
    }

    push = client.post("/smart-home/ingest", headers={"Authorization": f"Bearer {token}"}, json=sample)
    assert push.status_code == 200

    # Saved pin override wins over default ingest coordinates
    alice_state = client.get("/smart-home/state", headers={"Authorization": "Bearer alice-jwt"}).json()
    dev = alice_state["snapshot"]["devices"][0]
    assert dev["x_pct"] == 77.0 and dev["y_pct"] == 25.0
    assert client.get("/smart-home/state", headers={"Authorization": "Bearer bob-jwt"}).json()["snapshot"] is None

    # Private LAN IP payloads are rejected
    leaked = {**sample, "summary": {"note": "192.168.88.12"}}
    assert client.post("/smart-home/ingest", headers={"Authorization": f"Bearer {token}"}, json=leaked).status_code == 422

    # Revoke token -> immediate 401
    assert client.delete("/smart-home/token", headers={"Authorization": "Bearer alice-jwt"}).status_code == 200
    assert client.post("/smart-home/ingest", headers={"Authorization": f"Bearer {token}"}, json=sample).status_code == 401
