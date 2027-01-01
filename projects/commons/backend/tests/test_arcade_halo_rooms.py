"""Tests for Cozy Halo Waiting Room & Dedicated Server orchestrator."""
import asyncio
import threading
from types import SimpleNamespace
from uuid import uuid4

from fastapi import HTTPException, Request
from fastapi.testclient import TestClient
import httpx
import pytest

from arcade.halo_rooms import DedicatedServerClient, HaloRoomHub, dedicated_servers
from arcade.routes import current_user
from tests.test_arcade_web_shares import API, PLAYER, _make_app

FAKE_INVITE = "a" * 64


class FakeDedicatedServer:
    def __init__(self):
        self.configured = True
        self.calls = []
        self.detailed_calls = []
        self.prewarms = 0
        self.ended = 0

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

    def end_match(self):
        self.ended += 1

    def start_match(self, *, map_name, gametype, bots_count, bots_skill, bots_teams, clear_players, difficulty="normal"):
        self.calls.append((map_name, gametype, bots_count, bots_skill, bots_teams))
        self.detailed_calls.append({
            "map_name": map_name,
            "gametype": gametype,
            "bots_count": bots_count,
            "bots_skill": bots_skill,
            "bots_teams": bots_teams,
            "difficulty": difficulty,
            "clear_players": clear_players,
        })
        return {"invite": FAKE_INVITE, "state": "playing", "tick_ms_avg": 1.2, "players": 1}


def test_halo_waiting_room_lifecycle_start_and_join_in_progress(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    hub = HaloRoomHub()
    srv = FakeDedicatedServer()
    env.app.state.arcade_halo_rooms = hub
    env.app.state.arcade_halo_servers = [srv]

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
    assert srv.ended == 1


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
        "sv_set server.min_players 1",
        "sv_set server.lobby_seconds 3",
        "sv_set server.postgame_seconds 10",
        "sv_rotation_set bloodgulch:slayer+teams=1",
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
    env.app.state.arcade_halo_servers = [srv]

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
    cfg = hub.get_for_start(code, user_id=host, statuses=[{"online": True, "max_players": 16}])
    assert cfg["bots_count"] == 6


def test_big_team_bots_expand_max_players_and_prewarm_runs_on_lobby_create(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    hub = HaloRoomHub()
    srv = FakeDedicatedServer()
    env.app.state.arcade_halo_rooms = hub
    env.app.state.arcade_halo_servers = [srv]
    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "Chief")
    env.app.dependency_overrides[current_user] = lambda: alice
    api = TestClient(env.app, base_url=API)

    created = api.post("/arcade/halo/rooms", json={"map": "bloodgulch", "gametype": "ctf", "bots_count": 20, "bots_skill": "heroic"})
    assert created.status_code == 200
    assert srv.prewarms >= 1
    code = created.json()["code"]
    cfg = hub.get_for_start(code, user_id=alice.id, statuses=[{"online": True, "max_players": 16}])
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
    cfg = hub.get_for_start(code, user_id=host, statuses=[{"online": True, "max_players": 16}])
    assert cfg["bots_count"] == 6

    # Big-team couch (8 humans + 16 bots) expands server max_players above 16 so everyone fits.
    hub.update_settings(code, user_id=host, bots_count=16)
    big_cfg = hub.get_for_start(code, user_id=host, statuses=[{"online": True, "max_players": 16}])
    assert big_cfg["bots_count"] == 16
    assert big_cfg["max_players"] == 26


def _room_in_match(hub, user_id, *, statuses, invite, started_ago=0.0):
    code = hub.create_room(user_id=user_id, name=user_id)["code"]
    cfg = hub.get_for_start(code, user_id=user_id, statuses=statuses)
    hub.mark_started(code, user_id=user_id, invite=invite)
    hub._rooms[code].started_at -= started_ago
    return code, cfg


def test_two_servers_run_two_matches_and_refuse_a_third():
    hub = HaloRoomHub()
    hub.server_count = 2
    statuses = [{"online": True, "invite": "a" * 64, "machines": 1}, {"online": True, "invite": "b" * 64, "machines": 1}]
    first, first_cfg = _room_in_match(hub, "u-1", statuses=statuses, invite="a" * 64)
    second = hub.create_room(user_id="u-2", name="Two")
    assert second["server_busy_room"] is None
    second_cfg = hub.get_for_start(second["code"], user_id="u-2", statuses=statuses)
    assert (first_cfg["server"], second_cfg["server"]) == (0, 1)

    # The second room is still starting, and its server is already taken.
    third = hub.create_room(user_id="u-3", name="Three")
    assert third["server_busy_room"] in (first, second["code"])
    with pytest.raises(HTTPException) as busy:
        hub.get_for_start(third["code"], user_id="u-3", statuses=statuses)
    assert busy.value.status_code == 409

    hub.start_failed(second["code"])
    assert hub.get_for_start(third["code"], user_id="u-3", statuses=statuses)["server"] == 1


def test_a_free_server_that_is_awake_is_used_first():
    hub = HaloRoomHub()
    hub.server_count = 2
    code = hub.create_room(user_id="u-1", name="One")["code"]
    assert hub.get_for_start(code, user_id="u-1", statuses=[{"online": False}, {"online": True}])["server"] == 1


def test_a_match_everyone_left_frees_its_server(monkeypatch):
    clock = {"now": 1_000_000.0}
    monkeypatch.setattr("arcade.halo_rooms.time.time", lambda: clock["now"])
    hub = HaloRoomHub()
    playing = {"online": True, "invite": "a" * 64, "machines": 2, "players": 8}
    empty = {**playing, "machines": 0, "players": 6}
    code, _ = _room_in_match(hub, "u-1", statuses=[playing], invite="a" * 64)
    waiting = hub.create_room(user_id="u-2", name="Two")["code"]
    busy = lambda: hub.join_or_heartbeat(waiting, user_id="u-2", name="Two")[0]["server_busy_room"]

    # Nobody has joined yet: the players may still be downloading the map.
    clock["now"] += 100
    hub.sync_server_liveness([empty])
    assert busy() == code

    # Somebody back within the minute keeps it, bots alone do not.
    for seconds, status in ((100, empty), (30, playing), (10, empty), (50, empty)):
        clock["now"] += seconds
        hub.sync_server_liveness([status])
        assert busy() == code
    clock["now"] += 20
    hub.sync_server_liveness([empty])
    assert busy() is None
    assert hub.join_or_heartbeat(code, user_id="u-1", name="One")[0]["status"] == "waiting"


def test_a_restarted_server_frees_other_rooms_at_once_and_a_sleeping_one_after_a_minute(monkeypatch):
    clock = {"now": 1_000_000.0}
    monkeypatch.setattr("arcade.halo_rooms.time.time", lambda: clock["now"])
    live = {"online": True, "invite": "a" * 64, "machines": 1}
    restarted = {"online": True, "invite": "b" * 64, "machines": 0}

    hub = HaloRoomHub()
    old, _ = _room_in_match(hub, "u-1", statuses=[live], invite="a" * 64, started_ago=1800)
    hub.sync_server_liveness([restarted], viewed_code=old)
    assert hub.join_or_heartbeat(old, user_id="u-1", name="One")[0]["status"] == "in_progress"
    new = hub.create_room(user_id="u-2", name="Two")["code"]
    hub.sync_server_liveness([restarted], viewed_code=new)
    assert hub.join_or_heartbeat(new, user_id="u-2", name="Two")[0]["server_busy_room"] is None

    hub = HaloRoomHub()
    old, _ = _room_in_match(hub, "u-1", statuses=[live], invite="a" * 64, started_ago=1800)
    for seconds, status, expected in ((0, {"online": False}, "in_progress"), (30, live, "in_progress"), (40, {"online": False}, "in_progress"), (61, {"online": False}, "waiting")):
        clock["now"] += seconds
        hub.sync_server_liveness([status])
        assert hub.list_rooms(viewer_user_id="u-1")[0]["status"] == expected


def test_players_who_load_slowly_get_their_match_back_unless_another_room_took_the_server(monkeypatch):
    clock = {"now": 1_000_000.0}
    monkeypatch.setattr("arcade.halo_rooms.time.time", lambda: clock["now"])
    playing = {"online": True, "invite": "a" * 64, "machines": 1}
    empty = {**playing, "machines": 0}
    hub = HaloRoomHub()
    code, _ = _room_in_match(hub, "u-1", statuses=[playing], invite="a" * 64)
    status = lambda: next(room["status"] for room in hub.list_rooms(viewer_user_id="u-1") if room["code"] == code)

    def release():
        for seconds in (200, 61):
            clock["now"] += seconds
            hub.sync_server_liveness([empty])
        assert status() == "waiting"

    release()
    hub.sync_server_liveness([playing])
    assert status() == "in_progress"

    release()
    other = hub.create_room(user_id="u-2", name="Two")["code"]
    hub.get_for_start(other, user_id="u-2", statuses=[empty])
    hub.sync_server_liveness([playing])
    assert status() == "waiting"
    hub.mark_started(other, user_id="u-2", invite="a" * 64)
    hub.sync_server_liveness([playing])
    assert status() == "waiting"


def test_one_unanswered_status_does_not_end_a_match_while_another_server_is_free():
    hub = HaloRoomHub()
    hub.server_count = 2
    statuses = [{"online": True, "invite": "a" * 64, "machines": 1}, {"online": True, "invite": "b" * 64, "machines": 0}]
    first, _ = _room_in_match(hub, "u-1", statuses=statuses, invite="a" * 64)
    second = hub.create_room(user_id="u-2", name="Two")["code"]
    assert hub.get_for_start(second, user_id="u-2", statuses=[{"online": False}, statuses[1]])["server"] == 1
    assert hub.server_to_end(first, user_id="u-1") == 0


def test_starting_a_match_tells_an_awake_server_it_is_needed(monkeypatch):
    import httpx

    wakes = []
    client = DedicatedServerClient(base_url="http://halo:8080", password="pw", wake_url="http://wake/wake")
    monkeypatch.setattr(client, "status", lambda **_: {"online": True, "invite": FAKE_INVITE})

    def wake():
        wakes.append(1)
        raise httpx.ConnectError("no wake service")

    monkeypatch.setattr(client, "_wake_container", wake)
    client._ensure_awake()
    assert wakes == [1]


def test_players_left_over_from_another_room_are_cleared_but_a_rematch_keeps_everyone():
    hub = HaloRoomHub()
    status = [{"online": True, "invite": "a" * 64, "machines": 1}]
    code, cfg = _room_in_match(hub, "u-1", statuses=status, invite="a" * 64)
    assert cfg["clear_players"] is True
    hub.mark_waiting(code, user_id="u-1")
    assert hub.get_for_start(code, user_id="u-1", statuses=status)["clear_players"] is False
    hub.mark_started(code, user_id="u-1", invite="a" * 64)
    hub.mark_waiting(code, user_id="u-1")
    other = hub.create_room(user_id="u-2", name="Two")["code"]
    assert hub.get_for_start(other, user_id="u-2", statuses=status)["clear_players"] is True


def test_server_client_kicks_players_not_bots_and_ends_without_a_next_round(monkeypatch):
    import json
    import httpx

    lines = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/login":
            return httpx.Response(200, json={"ok": True, "csrf": "c"})
        if request.url.path == "/api/players":
            return httpx.Response(200, json={"players": [{"slot": 0, "machine": 1}, {"slot": 1, "machine": 97}, {"slot": 4, "machine": 2}]})
        if request.url.path == "/api/command":
            lines.append(json.loads(request.content)["line"])
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(200, json={"ok": True, "listing": {"invite": FAKE_INVITE}})

    client = DedicatedServerClient(base_url="http://halo:8080", password="pw", wake_url="")
    monkeypatch.setattr(client, "_client", lambda: httpx.Client(base_url=client.base_url, transport=httpx.MockTransport(handler)))
    client.start_match(map_name="wizard", gametype="ctf", bots_count=0, bots_skill="easy", bots_teams="even", clear_players=True)
    assert lines[:2] == ["sv_kick 0", "sv_kick 4"]
    lines.clear()
    client.end_match()
    assert lines == ["sv_set server.min_players 16", "sv_end_game"]


def test_servers_come_from_comma_separated_settings(monkeypatch):
    monkeypatch.setenv("HALO_DEDICATED_URL", "http://one:8080, http://two:8080")
    monkeypatch.setenv("HALO_DEDICATED_WAKE_URL", "http://wake:1/wake")
    monkeypatch.setenv("HALO_DEDICATED_PASSWORD", "pw")
    assert [(s.base_url, s.wake_url, s.configured) for s in dedicated_servers()] == [
        ("http://one:8080", "http://wake:1/wake", True), ("http://two:8080", "", True),
    ]
    monkeypatch.delenv("HALO_DEDICATED_URL")
    assert [s.configured for s in dedicated_servers()] == [False]


def test_a_match_that_is_starting_is_started_once_and_can_be_ended(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    hub = env.app.state.arcade_halo_rooms = HaloRoomHub()
    asleep = {"yes": False}
    waking, awake = threading.Event(), threading.Event()

    class SlowServer(FakeDedicatedServer):
        def status(self):
            return {**super().status(), "online": not asleep["yes"]}

        def start_match(self, **cfg):
            started = super().start_match(**cfg)
            if asleep["yes"]:
                waking.set()
                assert awake.wait(10)
                asleep["yes"] = False
            return started

    srv = SlowServer()
    env.app.state.arcade_halo_servers = [srv]
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "Spartan")
    users = {name: SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z") for name in ("alice", "bob", "carol")}

    def player(request: Request):
        return users[request.headers["x-player"]]

    env.app.dependency_overrides[current_user] = player

    async def play():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=env.app), base_url=API) as api:
            def post(player, path, **more):
                return api.post(f"/arcade/halo/rooms{path}", headers={"x-player": player}, **more)

            code = (await post("alice", "", json={"map": "bloodgulch"})).json()["code"]
            await api.get(f"/arcade/halo/rooms/{code}", headers={"x-player": "bob"})
            assert (await post("alice", f"/{code}/start")).json()["match_seq"] == 1

            asleep["yes"] = True
            first = asyncio.create_task(post("bob", f"/{code}/join"))
            assert await asyncio.to_thread(waking.wait, 10)
            others = [asyncio.create_task(post("carol", f"/{code}/join")), asyncio.create_task(post("alice", f"/{code}/start"))]
            assert (await post("bob", f"/{code}/start")).status_code == 403
            assert (await post("bob", f"/{code}/end")).status_code == 403
            await asyncio.sleep(0.2)
            end = asyncio.create_task(post("alice", f"/{code}/end"))
            await asyncio.sleep(0.2)
            assert not end.done()
            awake.set()
            joined = [await first, *[await other for other in others]]
            assert [answer.status_code for answer in joined] == [200, 200, 200]
            assert [answer.json()["is_host"] for answer in joined] == [False, False, True]
            assert len({answer.json()["launch_url"] for answer in joined}) == 3
            assert all("map_name" not in answer.json()["server"] for answer in joined)
            assert len(srv.calls) == 2
            assert (await end).json()["status"] == "waiting"
            assert srv.ended == 1
            assert not hub.starts
            assert (await post("alice", f"/{code}/start")).json()["match_seq"] == 2

    asyncio.run(play())


def test_halo_online_coop_campaign_room_lifecycle_and_launch_params(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    hub = HaloRoomHub()
    srv = FakeDedicatedServer()
    env.app.state.arcade_halo_rooms = hub
    env.app.state.arcade_halo_servers = [srv]

    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    bob = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    names = {alice.id: "Chief", bob.id: "Arbiter"}
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, uid: names.get(uid, "Spartan"))

    active_user = {"u": alice}
    env.app.dependency_overrides[current_user] = lambda: active_user["u"]
    api = TestClient(env.app, base_url=API)

    meta = api.get("/arcade/halo/meta").json()
    assert [m["id"] for m in meta["missions"]] == ["a10", "a30", "a50", "b30", "b40", "c10", "c20", "c40", "d20", "d40"]
    assert [d["id"] for d in meta["coop_difficulties"]] == ["easy", "normal", "heroic", "legendary"]

    created = api.post("/arcade/halo/rooms", json={"map": "a10", "gametype": "coop", "difficulty": "heroic"})
    assert created.status_code == 200
    body = created.json()
    code = body["code"]
    assert body["settings"]["map"] == "a10"
    assert body["settings"]["map_label"] == "The Pillar of Autumn"
    assert body["settings"]["gametype"] == "coop"
    assert body["settings"]["gametype_label"] == "Campaign Co-op"
    assert body["settings"]["difficulty"] == "heroic"
    assert body["settings"]["difficulty_label"] == "Heroic"
    assert body["settings"]["bots_count"] == 0

    patched = api.patch(f"/arcade/halo/rooms/{code}", json={"map": "b30", "difficulty": "legendary"})
    assert patched.status_code == 200
    assert patched.json()["settings"]["map"] == "b30"
    assert patched.json()["settings"]["map_label"] == "The Silent Cartographer"
    assert patched.json()["settings"]["difficulty"] == "legendary"
    assert patched.json()["settings"]["difficulty_label"] == "Legendary"

    started = api.post(f"/arcade/halo/rooms/{code}/start")
    assert started.status_code == 200
    sbody = started.json()
    assert f"?play=1&join={FAKE_INVITE}&lobby={code}&mode=campaign&mission=b30&difficulty=legendary#profile=wp." in sbody["launch_url"]
    assert srv.detailed_calls[-1]["map_name"] == "b30"
    assert srv.detailed_calls[-1]["gametype"] == "coop"
    assert srv.detailed_calls[-1]["difficulty"] == "legendary"
    assert srv.detailed_calls[-1]["bots_count"] == 0

    active_user["u"] = bob
    assert api.get(f"/arcade/halo/rooms/{code}").status_code == 200
    assert api.post(f"/arcade/halo/rooms/{code}/ready", json={"ready": True, "local_players": 2}).status_code == 200
    bstate = api.get(f"/arcade/halo/rooms/{code}").json()
    assert f"?play=1&join={FAKE_INVITE}&lobby={code}&mode=campaign&mission=b30&difficulty=legendary&couch=2#profile=wp." in bstate["launch_url"]
    joined = api.post(f"/arcade/halo/rooms/{code}/join")
    assert joined.status_code == 200
    assert f"?play=1&join={FAKE_INVITE}&lobby={code}&mode=campaign&mission=b30&difficulty=legendary&couch=2#profile=wp." in joined.json()["launch_url"]


def test_halo_coop_validation_rejects_mismatched_maps_and_invalid_difficulty(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_halo_rooms = HaloRoomHub()
    env.app.state.arcade_halo_servers = [FakeDedicatedServer()]

    alice = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "Chief")
    env.app.dependency_overrides[current_user] = lambda: alice
    api = TestClient(env.app, base_url=API)

    assert api.post("/arcade/halo/rooms", json={"map": "a10", "gametype": "slayer"}).status_code == 400
    assert api.post("/arcade/halo/rooms", json={"map": "bloodgulch", "gametype": "coop"}).status_code == 400
    assert api.post("/arcade/halo/rooms", json={"map": "a10", "gametype": "coop", "difficulty": "laso"}).status_code == 400

    default_coop = api.post("/arcade/halo/rooms", json={"gametype": "coop"})
    assert default_coop.status_code == 200
    code = default_coop.json()["code"]
    assert default_coop.json()["settings"]["map"] == "a10"
    assert default_coop.json()["settings"]["difficulty"] == "normal"

    assert api.patch(f"/arcade/halo/rooms/{code}", json={"map": "bloodgulch"}).status_code == 400
    assert api.patch(f"/arcade/halo/rooms/{code}", json={"difficulty": "impossible"}).status_code == 400

    to_mp = api.patch(f"/arcade/halo/rooms/{code}", json={"gametype": "slayer"})
    assert to_mp.status_code == 200
    assert to_mp.json()["settings"]["map"] == "bloodgulch"
    assert to_mp.json()["settings"]["gametype"] == "slayer"

    back_to_coop = api.patch(f"/arcade/halo/rooms/{code}", json={"gametype": "coop"})
    assert back_to_coop.status_code == 200
    assert back_to_coop.json()["settings"]["map"] == "a10"
    assert back_to_coop.json()["settings"]["gametype"] == "coop"


def test_dedicated_server_client_sends_coop_difficulty_and_coop_map_entry(monkeypatch):
    import json

    cmd_lines = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/login":
            return httpx.Response(200, json={"ok": True, "csrf": "csrf-coop"})
        if request.url.path == "/api/command":
            cmd_lines.append(json.loads(request.content.decode())["line"])
            return httpx.Response(200, json={"ok": True, "lines": ["ok"]})
        if request.url.path == "/api/status":
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "state": "playing",
                    "players": 2,
                    "tick_ms_avg": 1.0,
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
        map_name="b30",
        gametype="coop",
        bots_count=0,
        bots_skill="normal",
        bots_teams="even",
        difficulty="legendary",
    )
    assert res["invite"] == FAKE_INVITE
    assert cmd_lines == [
        "sv_set server.min_players 1",
        "sv_set server.lobby_seconds 3",
        "sv_set server.postgame_seconds 10",
        "sv_rotation_set b30:coop",
        "sv_set server.coop_difficulty legendary",
        "sv_set bots.count 0",
        "sv_map b30:coop",
    ]
