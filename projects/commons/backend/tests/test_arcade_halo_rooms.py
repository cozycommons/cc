"""Tests for Cozy Halo Waiting Room & Dedicated Server orchestrator."""
from types import SimpleNamespace
from uuid import uuid4

from fastapi.testclient import TestClient

from arcade.halo_rooms import DedicatedServerClient, HaloRoomHub
from arcade.routes import current_user
from tests.test_arcade_web_shares import API, PLAYER, _make_app

FAKE_INVITE = "a" * 64


class FakeDedicatedServer:
    def __init__(self):
        self.configured = True
        self.calls = []

    def status(self):
        return {
            "configured": True,
            "online": True,
            "state": "lobby",
            "map": "bloodgulch",
            "gametype": "slayer",
            "players": 0,
            "max_players": 16,
            "tick_ms_avg": 0.65,
            "invite": FAKE_INVITE,
        }

    def start_match(self, *, map_name, gametype, bots_count, bots_skill, bots_teams):
        self.calls.append((map_name, gametype, bots_count, bots_skill, bots_teams))
        return {"invite": FAKE_INVITE, "state": "playing", "tick_ms_avg": 1.2, "players": 1}


def test_halo_waiting_room_lifecycle_start_and_join_in_progress(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    hub = HaloRoomHub()
    srv = FakeDedicatedServer()
    env.app.state.arcade_halo_rooms = hub
    env.app.state.arcade_halo_server = srv

    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    bob = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    names = {alice.id: "Chief", bob.id: "Arbiter"}
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, uid: names.get(uid, "Spartan"))

    active_user = {"u": alice}
    env.app.dependency_overrides[current_user] = lambda: active_user["u"]
    api = TestClient(env.app, base_url=API)

    # Meta returns server telemetry without leaking the raw invite.
    meta = api.get("/arcade/halo/meta").json()
    assert meta["server"]["online"] is True
    assert "invite" not in meta["server"]
    assert any(m["id"] == "bloodgulch" for m in meta["maps"])

    # Alice creates a waiting room.
    created = api.post("/arcade/halo/rooms", json={"map": "bloodgulch", "gametype": "slayer", "bots_count": 6, "bots_skill": "heroic"})
    assert created.status_code == 200
    code = created.json()["code"]
    assert created.json()["is_host"] is True
    assert created.json()["settings"]["bots_count"] == 6

    # Bob joins the waiting room and cannot change host settings.
    active_user["u"] = bob
    joined = api.get(f"/arcade/halo/rooms/{code}").json()
    assert joined["member_count"] == 2
    assert joined["is_host"] is False
    assert joined["launch_url"] is None
    assert api.patch(f"/arcade/halo/rooms/{code}", json={"map": "hangemhigh"}).status_code == 403
    assert api.post(f"/arcade/halo/rooms/{code}/ready", json={"ready": True}).status_code == 200

    # Alice switches map and starts the match -> configures dedicated server and mints personal launch URL.
    active_user["u"] = alice
    assert api.patch(f"/arcade/halo/rooms/{code}", json={"map": "hangemhigh", "gametype": "team_slayer", "bots_count": 8}).status_code == 200
    started = api.post(f"/arcade/halo/rooms/{code}/start")
    assert started.status_code == 200
    sbody = started.json()
    assert sbody["status"] == "in_progress"
    assert sbody["match_seq"] == 1
    assert sbody["launch_url"].startswith(f"{PLAYER}/arcade/w/wl.")
    assert f"?play=1&join={FAKE_INVITE}&lobby={code}#profile=wp." in sbody["launch_url"]
    assert srv.calls == [("hangemhigh", "team_slayer", 8, "heroic", "even")]

    # Bob polls or joins in progress and receives his own personal launch URL with the active invite.
    active_user["u"] = bob
    bstate = api.get(f"/arcade/halo/rooms/{code}").json()
    assert bstate["status"] == "in_progress"
    assert bstate["launch_url"].startswith(f"{PLAYER}/arcade/w/wl.")
    assert f"?play=1&join={FAKE_INVITE}&lobby={code}#profile=wp." in bstate["launch_url"]
    assert bstate["launch_url"] != sbody["launch_url"]

    # Host can return room to waiting for next round.
    active_user["u"] = alice
    ended = api.post(f"/arcade/halo/rooms/{code}/end")
    assert ended.status_code == 200
    assert ended.json()["status"] == "waiting"


def test_dedicated_server_client_sends_origin_csrf_and_line(monkeypatch):
    import json
    import httpx

    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode()) if request.content else None
        seen.append((request.method, request.url.path, request.headers.get("origin"), request.headers.get("x-csrf-token"), body))
        if request.url.path == "/api/login":
            return httpx.Response(200, json={"ok": True, "csrf": "csrf-123", "token": "tok"})
        if request.url.path == "/api/command":
            assert request.headers.get("origin") == "http://cozy-halo-server:8080"
            assert request.headers.get("x-csrf-token") == "csrf-123"
            assert "line" in body
            return httpx.Response(200, json={"ok": True, "lines": ["ok"]})
        if request.url.path == "/api/status":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "state": "playing",
                    "players": 6,
                    "tick_ms_avg": 1.1,
                    "listing": {"invite": f"halo://join/{FAKE_INVITE}"},
                },
            )
        raise AssertionError(f"Unexpected path {request.url.path}")

    client = DedicatedServerClient(base_url="http://cozy-halo-server:8080", password="pw")
    monkeypatch.setattr(
        client,
        "_client",
        lambda: httpx.Client(base_url=client.base_url, transport=httpx.MockTransport(handler)),
    )

    res = client.start_match(
        map_name="bloodgulch",
        gametype="team_slayer",
        bots_count=6,
        bots_skill="heroic",
        bots_teams="even",
    )
    assert res["invite"] == FAKE_INVITE
    cmd_lines = [b["line"] for _m, p, _o, _c, b in seen if p == "/api/command"]
    assert cmd_lines == [
        "sv_set bots.count 6",
        "sv_set bots.skill heroic",
        "sv_set bots.teams even",
        "sv_map bloodgulch:slayer+teams=1",
    ]


def test_dedicated_server_client_wakes_sleeping_container(monkeypatch):
    awake = {"on": False, "woke": 0}
    client = DedicatedServerClient(
        base_url="http://cozy-halo-server:8080",
        password="pw",
        wake_url="http://10.0.1.1:18082/wake",
    )

    def fake_status():
        if not awake["on"]:
            return {"configured": True, "online": False, "standby": True}
        return {"configured": True, "online": True, "invite": FAKE_INVITE}

    def fake_wake():
        awake["woke"] += 1
        awake["on"] = True

    monkeypatch.setattr(client, "status", fake_status)
    monkeypatch.setattr(client, "_wake_container", fake_wake)
    monkeypatch.setattr("arcade.halo_rooms.time.sleep", lambda _s: None)

    assert client.status()["standby"] is True
    client._ensure_awake(max_wait_s=5.0)
    assert awake["woke"] == 1
    assert client.status()["online"] is True
