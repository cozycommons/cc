"""Tests for self-contained Cozy Home (/home) routes, layout/pin editing, ingest tokens, and migration."""
from __future__ import annotations

import time
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from gotrue.errors import AuthApiError
import pytest

import migration_runner
from smart_home import logic
from smart_home.routes import router as smart_home_router


@pytest.fixture(autouse=True)
def _reset_smart_home_rate_limits():
    logic.reset_rate_limits()
    yield
    logic.reset_rate_limits()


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
    assert "revoke all on public.smart_home_profiles from public, anon, authenticated, service_role;" in sql
    assert "revoke all on public.smart_home_snapshots from public, anon, authenticated, service_role;" in sql
    contract = (migration_runner.ROOT / "smart_home/migrations/smart_home_schema_contract.sql").read_text()
    assert "TRUNCATE,TRIGGER" in contract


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


def test_profile_accepts_v2_layout_with_windows_and_furniture():
    client, _db = _make_app()
    alice_hdr = {"Authorization": "Bearer alice-jwt"}
    v2_layout = {
        "version": 2,
        "rooms": [
            {"id": "bedroom", "name": "Bedroom", "x": 0, "y": 0, "w": 45, "h": 70, "windows": ["north"]},
            {"id": "living_room", "name": "Living Room", "x": 45, "y": 0, "w": 55, "h": 70, "windows": ["north", "east"]},
        ],
        "furniture": [
            {"id": "bed-1", "type": "bed", "room": "bedroom", "x": 8, "y": 10, "w": 22, "h": 30, "rotation": 0, "label": "Bed"},
            {"id": "sofa-1", "type": "sofa", "room": "living_room", "x": 54, "y": 14, "w": 26, "h": 12, "rotation": 90},
        ],
    }
    res = client.put("/smart-home/profile", headers=alice_hdr, json={"layout": v2_layout})
    assert res.status_code == 200
    saved = res.json()["profile"]["layout"]
    assert saved["version"] == 2
    assert saved["rooms"][0]["windows"] == ["north"]
    assert len(saved["furniture"]) == 2
    assert saved["furniture"][1]["rotation"] == 90

    bad_furn = client.put(
        "/smart-home/profile",
        headers=alice_hdr,
        json={"layout": {**v2_layout, "furniture": [{"id": "x", "type": "spaceship", "x": 10, "y": 10, "w": 10, "h": 10}]}},
    )
    assert bad_furn.status_code == 422

    bad_window = client.put(
        "/smart-home/profile",
        headers=alice_hdr,
        json={"layout": {"rooms": [{"id": "a", "name": "A", "x": 0, "y": 0, "w": 50, "h": 50, "windows": ["ceiling"]}]}},
    )
    assert bad_window.status_code == 422


def test_revocable_cch_key_authorizes_cli_state_profile_and_ops_but_not_token_management():
    client, _db = _make_app()
    alice_jwt = {"Authorization": "Bearer alice-jwt"}
    bob_jwt = {"Authorization": "Bearer bob-jwt"}

    key = client.post("/smart-home/token", headers=alice_jwt).json()["token"]
    cli_hdr = {"Authorization": f"Bearer {key}"}

    assert client.get("/smart-home/state", headers=cli_hdr).status_code == 200

    ops_res = client.post(
        "/smart-home/profile/ops",
        headers=cli_hdr,
        json={
            "operations": [
                {"op": "upsert_room", "room": {"id": "living_room", "name": "Main Living", "windows": ["north"]}},
                {"op": "upsert_furniture", "furniture": {"id": "island-1", "type": "island", "x": 46, "y": 72}},
                {"op": "set_pin", "entity_id": "switch.office_light", "x_pct": 38, "y_pct": 42},
            ]
        },
    )
    assert ops_res.status_code == 200
    profile = ops_res.json()["profile"]
    assert profile["layout"]["furniture"][0]["id"] == "island-1"
    assert profile["device_pins"]["switch.office_light"] == {"x_pct": 38.0, "y_pct": 42.0}

    bob_profile = client.get("/smart-home/state", headers=bob_jwt).json()["profile"]
    assert bob_profile["device_pins"] == {}

    assert client.post("/smart-home/token", headers=cli_hdr).status_code == 401
    assert client.delete("/smart-home/token", headers=cli_hdr).status_code == 401

    assert client.delete("/smart-home/token", headers=alice_jwt).status_code == 200
    assert client.get("/smart-home/state", headers=cli_hdr).status_code == 401
    assert client.post("/smart-home/profile/ops", headers=cli_hdr, json={"operations": []}).status_code == 401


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


def test_state_etag_returns_304_and_invalidates_on_ingest_and_layout_update():
    client, _db = _make_app()
    alice_hdr = {"Authorization": "Bearer alice-jwt"}

    first = client.get("/smart-home/state", headers=alice_hdr)
    assert first.status_code == 200
    etag_initial = first.headers.get("etag")
    assert etag_initial and etag_initial.startswith('W/"')
    assert first.headers.get("cache-control") == "private, no-store"

    # Matching If-None-Match returns 304 with empty body
    cached = client.get("/smart-home/state", headers={**alice_hdr, "If-None-Match": etag_initial})
    assert cached.status_code == 304
    assert cached.content == b""
    assert cached.headers.get("etag") == etag_initial
    assert cached.headers.get("cache-control") == "private, no-store"

    # Comma-separated If-None-Match list also matches
    cached_multi = client.get(
        "/smart-home/state",
        headers={**alice_hdr, "If-None-Match": f'"other-etag", {etag_initial}'},
    )
    assert cached_multi.status_code == 304

    # New ingest invalidates ETag immediately
    token = client.post("/smart-home/token", headers=alice_hdr).json()["token"]
    push = client.post(
        "/smart-home/ingest",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "captured_at": "2026-12-25T01:00:00Z",
            "source_mode": "hybrid",
            "summary": {"home_mode": "Home"},
            "devices": [],
            "history": [],
            "events": [],
        },
    )
    assert push.status_code == 200

    after_ingest = client.get("/smart-home/state", headers={**alice_hdr, "If-None-Match": etag_initial})
    assert after_ingest.status_code == 200
    etag_after_ingest = after_ingest.headers.get("etag")
    assert etag_after_ingest and etag_after_ingest != etag_initial

    cached_after_ingest = client.get("/smart-home/state", headers={**alice_hdr, "If-None-Match": etag_after_ingest})
    assert cached_after_ingest.status_code == 304

    # Layout update invalidates ETag immediately
    upd = client.put(
        "/smart-home/profile",
        headers={**alice_hdr, "If-None-Match": etag_after_ingest},
        json={
            "layout": {
                "rooms": [
                    {"id": "living_room", "name": "Main", "x": 5, "y": 5, "w": 90, "h": 90},
                ]
            }
        },
    )
    assert upd.status_code == 200
    etag_after_layout = upd.headers.get("etag")
    assert etag_after_layout and etag_after_layout != etag_after_ingest

    after_layout = client.get("/smart-home/state", headers={**alice_hdr, "If-None-Match": etag_after_ingest})
    assert after_layout.status_code == 200
    assert after_layout.headers.get("etag") == etag_after_layout

    cached_after_layout = client.get("/smart-home/state", headers={**alice_hdr, "If-None-Match": etag_after_layout})
    assert cached_after_layout.status_code == 304


def test_ingest_rate_limit_enforces_per_home_sliding_window():
    client, _db = _make_app()
    alice_token = client.post("/smart-home/token", headers={"Authorization": "Bearer alice-jwt"}).json()["token"]
    bob_token = client.post("/smart-home/token", headers={"Authorization": "Bearer bob-jwt"}).json()["token"]
    payload = {
        "captured_at": "2026-12-25T02:00:00Z",
        "source_mode": "simulated",
        "summary": {"home_mode": "Home"},
        "devices": [],
        "history": [],
        "events": [],
    }

    for _ in range(logic.INGEST_RATE_LIMIT_MAX):
        res = client.post("/smart-home/ingest", headers={"Authorization": f"Bearer {alice_token}"}, json=payload)
        assert res.status_code == 200

    throttled = client.post("/smart-home/ingest", headers={"Authorization": f"Bearer {alice_token}"}, json=payload)
    assert throttled.status_code == 429
    assert int(throttled.headers["retry-after"]) >= 1

    # Bob's home has an independent bucket and is unaffected by Alice's burst
    bob_res = client.post("/smart-home/ingest", headers={"Authorization": f"Bearer {bob_token}"}, json=payload)
    assert bob_res.status_code == 200

    # Sliding window releases capacity once timestamps expire
    logic.reset_rate_limits()
    for i in range(3):
        allowed, retry_after = logic.check_ingest_rate_limit("home-clock", now=1000.0 + i, limit=3, window_seconds=60.0)
        assert (allowed, retry_after) == (True, 0)
    allowed, retry_after = logic.check_ingest_rate_limit("home-clock", now=1010.0, limit=3, window_seconds=60.0)
    assert allowed is False and retry_after == 50
    allowed, retry_after = logic.check_ingest_rate_limit("home-clock", now=1060.5, limit=3, window_seconds=60.0)
    assert (allowed, retry_after) == (True, 0)


def test_room_summary_aggregates_devices_per_room():
    client, _db = _make_app()
    alice_hdr = {"Authorization": "Bearer alice-jwt"}

    # Empty room_summary before any snapshot is ingested
    empty_state = client.get("/smart-home/state", headers=alice_hdr).json()
    assert empty_state["room_summary"] == {}

    token = client.post("/smart-home/token", headers=alice_hdr).json()["token"]
    snapshot_payload = {
        "captured_at": "2026-12-25T03:00:00Z",
        "source_mode": "hybrid",
        "summary": {"home_mode": "Home"},
        "devices": [
            {
                "entity_id": "light.living_lamp",
                "name": "Living Lamp",
                "room": "living_room",
                "category": "light",
                "state": "on",
                "hardware_status": "live",
                "x_pct": 15,
                "y_pct": 20,
                "attributes": {"kelvin": 2700},
            },
            {
                "entity_id": "switch.office_desk",
                "name": "Office Desk",
                "room": "living_room",
                "category": "plug",
                "state": "on",
                "hardware_status": "live",
                "x_pct": 20,
                "y_pct": 30,
                "attributes": {},
            },
            {
                "entity_id": "light.living_ceiling",
                "name": "Ceiling",
                "room": "living_room",
                "category": "light",
                "state": "off",
                "hardware_status": "simulated",
                "x_pct": 25,
                "y_pct": 40,
                "attributes": {},
            },
            {
                "entity_id": "climate.living_ptac",
                "name": "Living PTAC",
                "room": "living_room",
                "category": "climate",
                "state": "heating",
                "hardware_status": "simulated",
                "x_pct": 30,
                "y_pct": 12,
                "attributes": {"temp_f": 70.4},
            },
            {
                "entity_id": "sensor.living_air",
                "name": "Air Monitor",
                "room": "living_room",
                "category": "air_quality",
                "state": "good",
                "hardware_status": "live",
                "x_pct": 35,
                "y_pct": 50,
                "attributes": {"co2_ppm": 645},
            },
            {
                "entity_id": "binary_sensor.kitchen_sink_leak",
                "name": "Sink Leak",
                "room": "kitchen",
                "category": "leak",
                "state": "wet",
                "hardware_status": "live",
                "x_pct": 55,
                "y_pct": 20,
                "attributes": {},
            },
            {
                "entity_id": "binary_sensor.bath_leak",
                "name": "Bath Leak",
                "room": "bathroom",
                "category": "leak",
                "state": "dry",
                "hardware_status": "simulated",
                "x_pct": 65,
                "y_pct": 60,
                "attributes": {},
            },
            {
                "entity_id": "climate.bedroom_ptac",
                "name": "Bedroom PTAC",
                "room": "bedroom",
                "category": "climate",
                "state": "idle",
                "hardware_status": "live",
                "x_pct": 80,
                "y_pct": 20,
                "attributes": {"current_temperature": 67.8},
            },
        ],
        "history": [],
        "events": [],
    }
    assert client.post("/smart-home/ingest", headers={"Authorization": f"Bearer {token}"}, json=snapshot_payload).status_code == 200

    state = client.get("/smart-home/state", headers=alice_hdr).json()
    rooms = state["room_summary"]
    assert rooms["living_room"] == {
        "count": 5,
        "live_count": 3,
        "lights_on": 2,
        "active_leaks": 0,
        "temp_f": 70.4,
        "co2_ppm": 645,
    }
    assert rooms["kitchen"] == {
        "count": 1,
        "live_count": 1,
        "lights_on": 0,
        "active_leaks": 1,
    }
    assert rooms["bathroom"] == {
        "count": 1,
        "live_count": 0,
        "lights_on": 0,
        "active_leaks": 0,
    }
    assert rooms["bedroom"] == {
        "count": 1,
        "live_count": 1,
        "lights_on": 0,
        "active_leaks": 0,
        "temp_f": 67.8,
    }


def test_validate_ingest_payload_performance_benchmark():
    rooms = ["living_room", "kitchen", "entry", "bathroom", "bedroom"]
    categories = ["light", "plug", "climate", "leak", "air_quality", "window", "presence"]
    devices = [
        {
            "entity_id": f"{categories[i % len(categories)]}.device_{i:02d}",
            "name": f"Device {i}",
            "room": rooms[i % len(rooms)],
            "category": categories[i % len(categories)],
            "state": "on" if i % 2 == 0 else "off",
            "hardware_status": "live" if i < 6 else "simulated",
            "x_pct": float((i * 7) % 90 + 5),
            "y_pct": float((i * 11) % 85 + 5),
            "attributes": {"temp_f": 70.0, "co2_ppm": 620} if i % 5 == 0 else {"battery_pct": 95},
        }
        for i in range(23)
    ]
    payload = {
        "captured_at": "2026-12-25T04:00:00Z",
        "source_mode": "hybrid",
        "summary": {
            "home_mode": "Home",
            "living_room_temp_f": 70.2,
            "bedroom_temp_f": 68.1,
            "co2_ppm": 640,
            "active_leaks": 0,
        },
        "devices": devices,
        "history": [
            {"ts": f"2026-12-25T0{h % 10}:00:00Z", "living_room_temp_f": 70.0, "co2_ppm": 630}
            for h in range(24)
        ],
        "events": [{"ts": "2026-12-25T04:00:00Z", "title": "Snapshot", "severity": "info"}],
    }

    iterations = 500
    started = time.perf_counter()
    for _ in range(iterations):
        validated = logic.validate_ingest_payload(payload)
        assert len(validated["devices"]) == 23
    elapsed = time.perf_counter() - started
    assert elapsed < 0.5, f"500 validate_ingest_payload calls took {elapsed:.3f}s (limit 0.5s)"
