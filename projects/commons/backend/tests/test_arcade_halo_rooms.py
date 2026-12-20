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
        self.prewarms = 0

    def prewarm_async(self):
        self.prewarms += 1
        return True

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
    assert api.post(f"/arcade/halo/rooms/{code}/ready", json={"ready": True, "local_players": 2}).status_code == 200

    # Alice switches map and starts the match -> configures dedicated server and mints personal launch URL.
    active_user["u"] = alice
    assert api.patch(f"/arcade/halo/rooms/{code}", json={"map": "hangemhigh", "gametype": "team_slayer", "bots_count": 8}).status_code == 200
    started = api.post(f"/arcade/halo/rooms/{code}/start")
    assert started.status_code == 200
    sbody = started.json()
    assert sbody["status"] == "in_progress"
    assert sbody["match_seq"] == 1
    assert sbody["launch_url"].startswith(f"{PLAYER}/arcade/w/wl.")
    assert f"?play=1&join={FAKE_INVITE}&lobby={code}&map=hangemhigh#profile=wp." in sbody["launch_url"]
    assert srv.calls == [("hangemhigh", "team_slayer", 8, "heroic", "even")]

    # Bob polls or joins in progress and receives his own personal launch URL with the active invite.
    active_user["u"] = bob
    bstate = api.get(f"/arcade/halo/rooms/{code}").json()
    assert bstate["status"] == "in_progress"
    assert bstate["launch_url"].startswith(f"{PLAYER}/arcade/w/wl.")
    assert f"?play=1&join={FAKE_INVITE}&lobby={code}&map=hangemhigh&couch=2#profile=wp." in bstate["launch_url"]
    assert bstate["launch_url"] != sbody["launch_url"]

    assert bstate["settings"]["phone_aim_help"] is True
    assert api.patch(f"/arcade/halo/rooms/{code}", json={"phone_aim_help": False}).status_code == 403
    active_user["u"] = alice
    assert api.patch(f"/arcade/halo/rooms/{code}", json={"phone_aim_help": False}).status_code == 200
    active_user["u"] = bob
    assert "&couch=2&aimhelp=off#profile=" in api.get(f"/arcade/halo/rooms/{code}").json()["launch_url"]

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


def test_dedicated_server_client_reuses_session_and_caches_status(monkeypatch):
    import httpx

    counts = {"login": 0, "status": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/login":
            counts["login"] += 1
            return httpx.Response(200, json={"ok": True, "csrf": "csrf-tok"})
        if request.url.path == "/api/status":
            counts["status"] += 1
            return httpx.Response(
                200,
                json={"ok": True, "state": "lobby", "players": 2, "max_players": 16, "tick_ms_avg": 0.9, "listing": {"invite": f"halo://join/{FAKE_INVITE}"}},
            )
        raise AssertionError(f"Unexpected {request.url.path}")

    client = DedicatedServerClient(base_url="http://cozy-halo-server:8080", password="pw")
    monkeypatch.setattr(
        client,
        "_client",
        lambda: httpx.Client(base_url=client.base_url, transport=httpx.MockTransport(handler)),
    )

    # 10 rapid status polls should only login ONCE and hit /api/status ONCE inside the cache window.
    for _ in range(10):
        st = client.status()
        assert st["online"] is True
        assert st["invite"] == FAKE_INVITE
    assert counts["login"] == 1
    assert counts["status"] == 1

    # Forced status poll reuses the existing login session without logging in again.
    client.status(force=True)
    assert counts["login"] == 1
    assert counts["status"] == 2


def test_single_active_match_lock_and_join_wakes_stale_invite(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    hub = HaloRoomHub()
    srv = FakeDedicatedServer()
    srv_state = {"online": True, "invite": FAKE_INVITE}
    srv.status = lambda: {
        "configured": True,
        "online": srv_state["online"],
        "state": "playing" if srv_state["online"] else None,
        "map": "bloodgulch",
        "gametype": "slayer",
        "players": 2 if srv_state["online"] else 0,
        "max_players": 16,
        "tick_ms_avg": 1.0,
        "invite": srv_state["invite"] if srv_state["online"] else None,
    }
    new_invite = "b" * 64

    def fake_start(**kwargs):
        srv.calls.append(kwargs)
        srv_state["online"] = True
        srv_state["invite"] = new_invite if len(srv.calls) > 1 else FAKE_INVITE
        return {"invite": srv_state["invite"], "state": "playing", "tick_ms_avg": 1.1, "players": 1}

    srv.start_match = fake_start
    env.app.state.arcade_halo_rooms = hub
    env.app.state.arcade_halo_server = srv

    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    bob = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "Spartan")

    active_user = {"u": alice}
    env.app.dependency_overrides[current_user] = lambda: active_user["u"]
    api = TestClient(env.app, base_url=API)

    r1 = api.post("/arcade/halo/rooms", json={"map": "bloodgulch", "gametype": "slayer", "bots_count": 6}).json()["code"]
    assert api.post(f"/arcade/halo/rooms/{r1}/start").status_code == 200

    # Bob creates a second room -> sees server_busy_room and cannot hijack the live match.
    active_user["u"] = bob
    r2_body = api.post("/arcade/halo/rooms", json={"map": "wizard", "gametype": "slayer", "bots_count": 4}).json()
    assert r2_body["server_busy_room"] == r1
    conflict = api.post(f"/arcade/halo/rooms/{r2_body['code']}/start")
    assert conflict.status_code == 409

    # If the server idled out while r1 was in_progress, GET reports needs_relaunch and POST /join wakes & restarts it.
    active_user["u"] = alice
    srv_state["online"] = False
    stale_view = api.get(f"/arcade/halo/rooms/{r1}").json()
    assert stale_view["needs_relaunch"] is True
    assert stale_view["launch_url"] is None

    rejoined = api.post(f"/arcade/halo/rooms/{r1}/join")
    assert rejoined.status_code == 200
    assert rejoined.json()["needs_relaunch"] is False
    assert f"&join={new_invite}&lobby={r1}&map=bloodgulch#profile=wp." in rejoined.json()["launch_url"]


def test_bot_slots_scale_down_for_large_human_squads():
    hub = HaloRoomHub()
    host = "u-0"
    code = hub.create_room(user_id=host, name="Host", bots_count=12)["code"]
    for i in range(1, 8):
        hub.join_or_heartbeat(code, user_id=f"u-{i}", name=f"P{i}")
    # 8 humans + 2 reserved split-screen/late slots = 10 reserved -> max 6 bots on 16-player server.
    cfg = hub.get_for_start(code, user_id=host, server_status={"online": True, "max_players": 16})
    assert cfg["bots_count"] == 6


def test_big_team_bots_expand_max_players_and_prewarm_runs_on_lobby_create(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    hub = HaloRoomHub()
    srv = FakeDedicatedServer()
    env.app.state.arcade_halo_rooms = hub
    env.app.state.arcade_halo_server = srv
    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "Chief")
    env.app.dependency_overrides[current_user] = lambda: alice
    api = TestClient(env.app, base_url=API)

    created = api.post("/arcade/halo/rooms", json={"map": "bloodgulch", "gametype": "ctf", "bots_count": 20, "bots_skill": "heroic"})
    assert created.status_code == 200
    assert srv.prewarms >= 1
    code = created.json()["code"]
    cfg = hub.get_for_start(code, user_id=alice.id, server_status={"online": True, "max_players": 16})
    assert cfg["bots_count"] == 20
    assert cfg["max_players"] == 24


def test_send_file_prefers_brotli_sidecar_when_accepted(tmp_path):
    from arcade.routes import send_file

    raw = tmp_path / "halo.wasm"
    raw.write_bytes(b"raw-wasm")
    (tmp_path / "halo.wasm.gz").write_bytes(b"gz-wasm")
    (tmp_path / "halo.wasm.br").write_bytes(b"br-wasm")

    br_resp = send_file(raw, "application/wasm", "gzip, deflate, br", {"Cache-Control": "immutable"})
    assert br_resp.headers.get("content-encoding") == "br"
    assert br_resp.headers.get("vary") == "Accept-Encoding"

    gz_resp = send_file(raw, "application/wasm", "gzip, deflate", {"Cache-Control": "immutable"})
    assert gz_resp.headers.get("content-encoding") == "gzip"

    raw_resp = send_file(raw, "application/wasm", "", {"Cache-Control": "immutable"})
    assert "content-encoding" not in raw_resp.headers


def test_couch_splitscreen_local_players_reserve_human_slots():
    hub = HaloRoomHub()
    host = "couch-host"
    created = hub.create_room(user_id=host, name="LivingRoomPC", bots_count=12, local_players=4)
    assert created["total_human_players"] == 4
    assert created["members"][0]["local_players"] == 4

    # A second friend joins on a 4-player couch too -> 8 total humans + 2 reserved = 10 -> 6 bots on 16p server.
    code = created["code"]
    hub.join_or_heartbeat(code, user_id="couch-2", name="FriendCouch")
    updated = hub.set_ready(code, user_id="couch-2", ready=True, local_players=4)
    assert updated["total_human_players"] == 8
    cfg = hub.get_for_start(code, user_id=host, server_status={"online": True, "max_players": 16})
    assert cfg["bots_count"] == 6

    # Big-team couch (8 humans + 16 bots) expands server max_players above 16 so everyone fits.
    hub.update_settings(code, user_id=host, bots_count=16)
    big_cfg = hub.get_for_start(code, user_id=host, server_status={"online": True, "max_players": 16})
    assert big_cfg["bots_count"] == 16
    assert big_cfg["max_players"] == 26
