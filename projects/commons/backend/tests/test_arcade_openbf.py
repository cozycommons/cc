import asyncio
import base64
import hashlib
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, suppress
from http.server import BaseHTTPRequestHandler, HTTPServer
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from arcade import room_base
from arcade.bo1_relay import Bo1Peer, Bo1RelayLimits
from arcade.bo1_rooms import Bo1RelaySeat
from arcade.mw3_rooms import Mw3RoomHub, Mw3Settings
from arcade.openbf_relay import OpenbfRelay, Peer, RelayLimits
from arcade.openbf_relay import router as relay_router
from arcade.openbf_rooms import (
    MAPS,
    ROOM_CODE_RE,
    OpenbfRoomHub,
    RelaySeat,
    issue_relay_ticket,
    room_store,
    verify_relay_ticket,
)
from arcade.openbf_rooms import router as rooms_router
from arcade.origin import PLAYER_PATH, PlayerOriginGuard
from arcade.package_store import PackageStore
from arcade.routes import RelayAuthorizeRequest, current_user, internal_relay_authorize, router as arcade_router
from arcade.web_profiles import ProfileConflict, TooManySaves, WebProfileStore, issue_launch_ticket, issue_profile_token, user_key
from tests.routed_app import routed_app
from tests.test_arcade_agent_tools import Client
from tests.test_arcade_web_shares import API, PLAYER, _make_app, web_bundle_package_bytes


WASM = b"\x00asm\x01\x00\x00\x00"


class Names:
    def display_name(self, user_id):
        return {"alice": "Alice", "bob": "Bob", "cara": "Cara"}.get(user_id, "Trooper")


@pytest.fixture
def openbf():
    clients = []

    def make(hub: OpenbfRoomHub | None = None):
        hub = hub or OpenbfRoomHub(max_rooms=4, max_players=8)
        app = routed_app((rooms_router, "/arcade"), (relay_router, "/arcade"))
        app.state.arcade_openbf_rooms = hub
        active = {"user": SimpleNamespace(id="alice")}
        app.dependency_overrides[current_user] = lambda: active["user"]
        app.dependency_overrides[room_store] = Names
        client = TestClient(app)
        client.__enter__()
        client.sockets = []
        clients.append(client)

        def as_user(user_id):
            active["user"] = SimpleNamespace(id=user_id)
            return client

        return SimpleNamespace(hub=hub, client=client, as_user=as_user)

    yield make
    for client in clients:
        for ws in client.sockets:
            with suppress(Exception):
                ws.__exit__(None, None, None)
        client.__exit__(None, None, None)


def connect(env, ticket):
    ws = env.client.websocket_connect("/arcade/relay/" + verify_relay_ticket(ticket)["room"])
    socket = ws.__enter__()
    env.client.sockets.append(ws)
    socket.send_json({"t": "hello", "ticket": ticket})
    return socket


def expect(socket, kind):
    while True:
        message = socket.receive_json()
        if message["t"] == kind:
            return message


def frame(peer_id: int, payload: bytes) -> bytes:
    return peer_id.to_bytes(2, "big") + payload


def test_web_profile_rev_conflict_and_user_key():
    profiles = WebProfileStore(None)
    save = base64.b64encode(b"bf-career").decode()
    first = profiles.put("alice", "openbf", {"files": {"save/career.bin": save}})
    assert first["rev"] == 1
    assert first["user_key"] == user_key("alice")
    assert len(first["user_key"]) == 24 and first["user_key"] != user_key("bob")

    second = profiles.put("alice", "openbf", {"base_rev": 1, "preset": "crisp"})
    assert second["rev"] == 2

    from arcade.web_profiles import ProfileConflict
    with pytest.raises(ProfileConflict) as stale:
        profiles.put("alice", "openbf", {"base_rev": 1})
    assert stale.value.body() == {"error": "conflict", "current_rev": 2, "updated_at": second["updated_at"]}

    assert profiles.put("alice", "openbf", {"preset": "smooth"})["rev"] == 3
    with pytest.raises(ValueError):
        profiles.put("alice", "openbf", {"base_rev": True})
    assert profiles.get("alice", "openbf")["rev"] == 3


def test_web_profile_rows_without_rev_read_as_rev_one():
    profiles = WebProfileStore(None)
    profiles.put("alice", "halo-ce", {})
    key = profiles._key("alice", "halo-ce")
    import gzip
    import json
    doc = json.loads(gzip.decompress(profiles._mem[key]))
    del doc["rev"]
    profiles._mem[key] = gzip.compress(json.dumps(doc).encode())
    assert profiles.get("alice", "halo-ce")["rev"] == 1
    assert profiles.put("alice", "halo-ce", {"base_rev": 1})["rev"] == 2


def test_web_profile_keeps_one_earlier_copy_per_day_played(monkeypatch):
    from arcade import web_profiles

    day = web_profiles.DAY_SECONDS
    clock = {"now": 20_000 * day}
    monkeypatch.setattr(web_profiles.time, "time", lambda: clock["now"])
    profiles = WebProfileStore(None)
    earlier = f"{web_profiles.PROFILE_PREFIX}/alice/bo1/earlier/"

    def save(text):
        profiles.put("alice", "bo1", {"config_toml": text})

    def kept():
        return {key.removeprefix(earlier): profiles._decode(blob)["config_toml"]
                for key, blob in profiles._mem.items() if key.startswith(earlier)}

    save("monday 1")
    clock["now"] += 3600
    save("monday 2")
    assert kept() == {}

    clock["now"] += day
    save("tuesday 1")
    save("tuesday 2")
    monday = f"{20_000 % 14}.json.gz"
    assert kept() == {monday: "monday 2"}

    for i in range(40):
        clock["now"] += day
        save(f"later {i}")
    assert len(kept()) == web_profiles.EARLIER_DAYS
    assert set(kept().values()) == {f"later {i}" for i in range(25, 39)}
    assert profiles.get("alice", "bo1")["config_toml"] == "later 39"


def test_web_profile_keeps_an_unreadable_save_before_replacing_it():
    profiles = WebProfileStore(None)
    key = profiles._key("alice", "bo1")
    profiles._mem[key] = b"\x1f\x8bbroken"
    profiles.put("alice", "bo1", {})
    assert profiles._mem["web-profiles/alice/bo1/earlier/unreadable.json.gz"] == b"\x1f\x8bbroken"


def test_web_profile_still_saves_when_the_earlier_copy_fails(monkeypatch):
    profiles = WebProfileStore(None)
    upload = profiles._upload

    def fail_earlier(key, blob):
        if "/earlier/" in key:
            raise RuntimeError("storage is down")
        upload(key, blob)

    monkeypatch.setattr(profiles, "_upload", fail_earlier)
    profiles._mem[profiles._key("alice", "bo1")] = b"broken"
    assert profiles.put("alice", "bo1", {})["ok"]


def test_web_profile_http_conflict_returns_409_on_player_and_api_routes(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_web_profiles = WebProfileStore(None)
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "Alice")
    api = TestClient(env.app, base_url=API)
    player = TestClient(env.app, base_url=PLAYER)

    empty = api.get("/arcade/web-profiles/halo-ce").json()
    assert empty["rev"] == 0 and empty["user_key"] == user_key(env.admin.id)
    assert api.put("/arcade/web-profiles/halo-ce", json={"preset": "crisp"}).json()["rev"] == 1
    assert api.put("/arcade/web-profiles/halo-ce", json={"preset": "crisp"}).json()["rev"] == 2
    conflict = api.put("/arcade/web-profiles/halo-ce", json={"base_rev": 1})
    assert conflict.status_code == 409
    assert conflict.json()["error"] == "conflict" and conflict.json()["current_rev"] == 2

    ticket = issue_launch_ticket(env.admin.id, "halo-ce", env.digest)["ticket"]
    token = {"x-profile-token": issue_profile_token(env.admin.id, "halo-ce")["token"]}
    synced = player.get(f"/arcade/w/{ticket}/profile", headers=token).json()
    assert synced["rev"] == 2 and synced["user_key"] == user_key(env.admin.id)
    stale = player.put(f"/arcade/w/{ticket}/profile", headers=token, json={"base_rev": 0})
    assert stale.status_code == 409
    assert stale.headers["cross-origin-embedder-policy"] == "require-corp"
    fresh = player.put(f"/arcade/w/{ticket}/profile", headers=token, json={"base_rev": 2})
    assert fresh.status_code == 200 and fresh.json()["rev"] == 3


def test_openbf_bundle_assets_serve_with_isolation_headers_and_relay_csp(monkeypatch):
    monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", PLAYER)
    client = Client()
    packages = PackageStore(client)
    raw = web_bundle_package_bytes(game_id="openbf", extra_assets={
        "web/openbf/pkg/game.js": (b"export default function init() {}", "application/octet-stream"),
        "web/openbf/pkg/game_bg.wasm": (WASM, "application/octet-stream"),
        "web/openbf/openbf-audio-worklet.js": (b"registerProcessor('x', class {})", "text/javascript"),
        "web/openbf/cozy-openbf.js": (b"import('./pkg/game.js')", "application/octet-stream"),
    })
    digest = packages.publish(raw, "admin")["version"]
    app = routed_app((arcade_router, "/arcade"))
    app.state.mcp_supabase = client
    app.state.arcade_packages = packages
    app.add_middleware(PlayerOriginGuard, origin=PLAYER)
    player = TestClient(app, base_url=PLAYER)
    base = f"/arcade/w/{issue_launch_ticket('alice', 'openbf', digest)['ticket']}/"

    page = player.get(base)
    assert "wss://play.example.test" in page.headers["content-security-policy"]
    for path, ctype in (("pkg/game.js", "text/javascript"), ("cozy-openbf.js", "text/javascript"), ("openbf-audio-worklet.js", "text/javascript")):
        asset = player.get(base + path)
        assert asset.status_code == 200
        assert asset.headers["content-type"].startswith(ctype)
        assert asset.headers["cross-origin-embedder-policy"] == "require-corp"
        assert asset.headers["cross-origin-resource-policy"] == "same-origin"
    moved = player.get(base + "pkg/game_bg.wasm", follow_redirects=False)
    assert moved.status_code == 307
    assert moved.headers["location"] == f"/arcade/b/{hashlib.sha256(WASM).hexdigest()}.wasm"
    wasm = player.get(moved.headers["location"])
    assert wasm.headers["content-type"] == "application/wasm"
    assert wasm.headers["cross-origin-opener-policy"] == "same-origin"
    assert PLAYER_PATH.match("/arcade/relay/tat2-a1b2c3")
    assert not PLAYER_PATH.match("/arcade/openbf/rooms")


def test_openbf_room_lifecycle_rejects_campaign_and_xl_and_bans(openbf):
    env = openbf()
    alice = env.as_user("alice")
    assert alice.post("/arcade/openbf/rooms", json={"mode": "campaign"}).status_code == 400
    xl = alice.post("/arcade/openbf/rooms", json={"mode": "xl"})
    assert xl.status_code == 400 and "single-player" in xl.json()["detail"]
    assert alice.post("/arcade/openbf/rooms", json={"map": "bf2_hot1", "era": "cw"}).status_code == 400

    created = alice.post("/arcade/openbf/rooms", json={"map": "tat2", "era": "gcw", "mode": "con", "bots": 12, "build_id": "web-0.4.1"})
    assert created.status_code == 200
    code = created.json()["code"]
    assert created.json()["compatible"] is True
    assert alice.post("/arcade/openbf/rooms", json={}).status_code == 409
    assert alice.patch(f"/arcade/openbf/rooms/{code}", json={"mode": "xl"}).status_code == 400

    bob = env.as_user("bob").get(f"/arcade/openbf/rooms/{code}").json()
    assert bob["is_host"] is False and bob["relay"]["peer_id"] == 1
    assert bob["relay"]["url"].endswith(f"/arcade/relay/{code}")
    assert verify_relay_ticket(bob["relay"]["ticket"])["user_id"] == "bob"
    assert env.as_user("bob").patch(f"/arcade/openbf/rooms/{code}", json={"map": "bf2_end1"}).status_code == 403
    assert env.as_user("bob").post(f"/arcade/openbf/rooms/{code}/ready", json={"ready": True}).json()["members"][1]["ready"]

    env.as_user("cara").get(f"/arcade/openbf/rooms/{code}")
    banned = env.as_user("alice").post(f"/arcade/openbf/rooms/{code}/kick", json={"user_id": "cara", "ban": True})
    assert banned.json()["member_count"] == 2
    assert env.as_user("cara").get(f"/arcade/openbf/rooms/{code}").status_code == 403

    started = env.as_user("alice").post(f"/arcade/openbf/rooms/{code}/start").json()
    assert started["status"] == "in_progress" and started["match_seq"] == 1
    assert env.as_user("bob").post(f"/arcade/openbf/rooms/{code}/close").status_code == 403
    assert env.as_user("alice").post(f"/arcade/openbf/rooms/{code}/close").json() == {"closed": True}
    assert env.as_user("bob").get(f"/arcade/openbf/rooms/{code}").status_code == 404


def test_openbf_rooms_play_a_conquest_or_the_story(openbf):
    alice = openbf().as_user("alice")
    room = alice.post("/arcade/openbf/rooms", json={"kind": "galactic", "scenario": "imp"}).json()
    assert ROOM_CODE_RE.fullmatch(room["code"]) and room["code"].startswith("conquest-")
    assert (room["settings"]["kind"], room["settings"]["scenario"]) == ("galactic", "imp")
    url = f"/arcade/openbf/rooms/{room['code']}"
    story = alice.patch(url, json={"kind": "story", "mission": 17}).json()["settings"]
    assert (story["kind"], story["mission"], story["scenario"]) == ("story", 17, "imp")
    for wrong in ({"kind": "tournament"}, {"scenario": "hutts"}):
        assert alice.patch(url, json=wrong).status_code == 400
    assert alice.patch(url, json={"mission": 34}).status_code == 422
    assert alice.patch(url, json={"mission": 33}).json()["settings"]["mission"] == 33


BF1_MAPS = {
    "tat1", "bf1_tat2", "bf1_bes1", "bf1_bes2", "bf1_end1", "bf1_geo1", "bf1_hot1", "bf1_kam1",
    "bf1_kas1", "bf1_kas2", "bf1_nab1", "bf1_nab2", "bf1_rhn1", "bf1_rhn2", "bf1_yav1", "bf1_yav2",
}
BF2_MAPS = {
    "tat2", "bf2_cor1", "bf2_dag1", "bf2_dea1", "bf2_end1", "bf2_fel1", "bf2_geo1", "bf2_hot1",
    "bf2_kam1", "bf2_kas2", "bf2_mus1", "bf2_myg1", "bf2_nab2", "bf2_pol1", "bf2_spa1", "bf2_spa3",
    "bf2_spa6", "bf2_spa7", "bf2_spa8", "bf2_spa9", "bf2_tan1", "bf2_tat3", "bf2_uta1", "bf2_yav1",
}


def test_openbf_meta_lists_every_stock_bf1_and_bf2_map_with_valid_modes(openbf):
    meta = openbf().client.get("/arcade/openbf/meta").json()
    by_id = {m["id"]: m for m in meta["maps"]}
    assert len(meta["maps"]) == 40
    assert {k for k, m in by_id.items() if m["game"] == "bf1"} == BF1_MAPS
    assert {k for k, m in by_id.items() if m["game"] == "bf2"} == BF2_MAPS
    assert by_id["bf2_spa1"]["modes"] == ["ass", "1flag"]
    assert by_id["tat2"]["mode_eras"]["eli"] == ["gcw"]
    assert by_id["tat2"]["mode_eras"]["con"] == ["gcw", "cw"]
    assert by_id["tat2"]["modes"][0] == "con"
    assert by_id["bf1_bes2"]["modes"] == ["con", "eli", "survival"] and by_id["bf1_bes2"]["eras"] == ["cw", "gcw"]
    heroes = {key for key, entry in by_id.items() if "eli" in entry["modes"]}
    assert heroes == {key for key, entry in by_id.items() if "con" in entry["modes"]}
    assert all(by_id[key]["mode_eras"]["eli"] == ["gcw"] for key in heroes)
    assert by_id["bf2_kas2"]["mode_eras"]["hunt"] == ["cw"]
    assert by_id["bf1_geo1"]["mode_eras"] == {"con": ["cw"], "hunt": ["cw"], "eli": ["gcw"], "survival": ["cw"]}
    assert [g["id"] for g in meta["games"]] == ["bf2", "bf1"]


@pytest.mark.parametrize("map_name", ["bf2_kas2", "bf1_bes2", "bf2_spa1", "tat1", "tat2"])
def test_openbf_room_on_underscored_map_gets_hyphenated_code_and_relay_ticket(openbf, map_name):
    env = openbf()
    entry = MAPS[map_name]
    mode = next(iter(entry.mode_eras))
    era = entry.mode_eras[mode][0]
    created = env.as_user("alice").post("/arcade/openbf/rooms", json={"map": map_name, "mode": mode, "era": era})
    assert created.status_code == 200, created.text
    room = created.json()
    assert ROOM_CODE_RE.fullmatch(room["code"])
    assert room["code"].startswith(map_name.replace("_", "-") + "-")
    assert room["settings"]["map"] == map_name and room["settings"]["game"] == entry.game

    joined = env.as_user("bob").get(f"/arcade/openbf/rooms/{room['code']}")
    assert joined.status_code == 200
    assert verify_relay_ticket(joined.json()["relay"]["ticket"])["room"] == room["code"]


@pytest.mark.parametrize("body", [
    {"map": "bf2_spa1", "mode": "con", "era": "gcw"},
    {"map": "bf2_spa1", "mode": "ass", "era": "cw"},
    {"map": "bf2_spa1", "mode": "eli", "era": "gcw"},
    {"map": "bf2_spa1", "mode": "survival", "era": "gcw"},
    {"map": "bf1_geo1", "mode": "con", "era": "gcw"},
    {"map": "tat2", "mode": "eli", "era": "cw"},
    {"map": "bf2_kas2", "mode": "hunt", "era": "gcw"},
    {"map": "bf1_hot1", "mode": "con", "era": "cw"},
    {"map": "kas2", "mode": "con", "era": "gcw"},
])
def test_openbf_rejects_impossible_map_mode_era_combos(openbf, body):
    env = openbf()
    alice = env.as_user("alice")
    assert alice.post("/arcade/openbf/rooms", json=body).status_code == 400
    code = alice.post("/arcade/openbf/rooms", json={}).json()["code"]
    assert alice.patch(f"/arcade/openbf/rooms/{code}", json=body).status_code == 400


def test_openbf_room_caps_players_and_rooms_and_closes_after_host_grace():
    now = {"t": 1000.0}
    hub = OpenbfRoomHub(max_rooms=2, max_players=2, host_grace_s=30, clock=lambda: now["t"])
    from arcade.openbf_rooms import OpenbfSettings
    code = hub.create(user_id="alice", name="Alice", settings=OpenbfSettings())["code"]
    hub.create(user_id="bob", name="Bob", settings=OpenbfSettings(map_name="bf2_hot1"))
    with pytest.raises(Exception) as busy:
        hub.create(user_id="cara", name="Cara", settings=OpenbfSettings())
    assert busy.value.status_code == 429
    hub.join(code, user_id="dan", name="Dan")
    with pytest.raises(Exception) as full:
        hub.join(code, user_id="eve", name="Eve")
    assert full.value.status_code == 409

    hub.relay_attach(code, "alice")
    now["t"] += 120
    hub.join(code, user_id="dan", name="Dan")
    assert code in hub.rooms
    hub.relay_detach(code, "alice")
    now["t"] += 29
    hub.sweep()
    assert code in hub.rooms
    now["t"] += 2
    hub.sweep()
    assert code not in hub.rooms


def test_relay_requires_ticket_in_first_message(openbf):
    env = openbf()
    code = env.as_user("alice").post("/arcade/openbf/rooms", json={}).json()["code"]
    for hello in ({"t": "hello"}, {"t": "hello", "ticket": "or.bogus"}, {"t": "hello", "ticket": issue_relay_ticket("tat2-ffffff", "alice")["ticket"]}):
        with env.client.websocket_connect(f"/arcade/relay/{code}") as socket:
            socket.send_json(hello)
            with pytest.raises(WebSocketDisconnect) as closed:
                socket.receive_json()
            assert closed.value.code == 4401
    with env.client.websocket_connect(f"/arcade/relay/{code}") as socket:
        socket.send_json({"t": "hello", "ticket": issue_relay_ticket(code, "mallory")["ticket"]})
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_json()
        assert closed.value.code == 4404


def test_relay_routes_binary_through_host_and_isolates_guests(openbf):
    env = openbf()
    code = env.as_user("alice").post("/arcade/openbf/rooms", json={}).json()["code"]
    tickets = {name: env.as_user(name).get(f"/arcade/openbf/rooms/{code}").json()["relay"]["ticket"] for name in ("alice", "bob", "cara")}

    host = connect(env, tickets["alice"])
    assert expect(host, "hello")["peer_id"] == 0
    bob = connect(env, tickets["bob"])
    assert expect(bob, "hello")["peer_id"] == 1
    assert expect(host, "joined")["peer_id"] == 1
    cara = connect(env, tickets["cara"])
    assert expect(cara, "hello")["peer_id"] == 2
    assert expect(host, "joined")["peer_id"] == 2

    bob.send_bytes(frame(0, b"bob-input"))
    assert host.receive_bytes() == frame(1, b"bob-input")
    host.send_bytes(frame(2, b"snapshot-for-cara"))
    assert cara.receive_bytes() == frame(0, b"snapshot-for-cara")

    bob.send_bytes(frame(2, b"sneaky"))
    assert expect(bob, "error")["code"] == "guest_to_guest"
    cara.send_bytes(frame(0, b"cara-input"))
    assert host.receive_bytes() == frame(2, b"cara-input")

    env.as_user("alice").post(f"/arcade/openbf/rooms/{code}/start")
    assert expect(bob, "start")["match_seq"] == 1

    env.as_user("alice").post(f"/arcade/openbf/rooms/{code}/kick", json={"user_id": "cara"})
    assert expect(cara, "closed")["reason"] == "kicked"
    assert expect(host, "left")["peer_id"] == 2

    bob.send_bytes(frame(0, b"x" * 1201))
    with pytest.raises(WebSocketDisconnect) as closed:
        expect(bob, "never")
    assert closed.value.code == 4413


def test_relay_closes_room_for_guests_after_host_grace(openbf):
    env = openbf(OpenbfRoomHub(max_rooms=4, max_players=8, host_grace_s=0.2))
    code = env.as_user("alice").post("/arcade/openbf/rooms", json={}).json()["code"]
    tickets = {name: env.as_user(name).get(f"/arcade/openbf/rooms/{code}").json()["relay"]["ticket"] for name in ("alice", "bob")}
    host_ws = env.client.websocket_connect(f"/arcade/relay/{code}")
    host = host_ws.__enter__()
    host.send_json({"t": "hello", "ticket": tickets["alice"]})
    expect(host, "hello")
    bob = connect(env, tickets["bob"])
    expect(bob, "hello")
    host_ws.__exit__(None, None, None)
    assert expect(bob, "left")["peer_id"] == 0
    assert expect(bob, "closed")["reason"] == "host_left"
    assert code not in env.hub.rooms


def test_peer_queue_drops_oldest_datagrams_without_disconnecting():
    peer = Peer(websocket=None, code="tat2-abcdef", user_id="bob", seat=RelaySeat(peer_id=1, is_host=False, name="Bob"), limits=RelayLimits(queue=128))
    for index in range(130):
        peer.send_datagram(frame(0, index.to_bytes(2, "big")))
    assert len(peer.datagrams) == 128
    assert peer.dropped == 2
    assert peer.datagrams[0] == frame(0, (2).to_bytes(2, "big"))
    assert peer.closing is None


def test_relay_attaches_to_hub_once():
    hub = OpenbfRoomHub()
    relay = OpenbfRelay(hub)
    assert hub.relay is relay


def test_openbf_room_survives_a_background_tab_and_a_slow_first_launch():
    from arcade.openbf_rooms import OpenbfSettings

    now = {"t": 2000.0}
    hub = OpenbfRoomHub(clock=lambda: now["t"])
    code = hub.create(user_id="alice", name="Alice", settings=OpenbfSettings())["code"]
    hub.join(code, user_id="dan", name="Dan")
    now["t"] += 120
    hub.sweep()
    assert set(hub.rooms[code].members) == {"alice", "dan"}
    now["t"] += 120
    hub.sweep()
    assert code not in hub.rooms


def test_a_kicked_player_comes_back_only_by_asking_after_a_cooldown(openbf):
    now = {"t": 1000.0}
    env = openbf(OpenbfRoomHub(clock=lambda: now["t"]))
    code = env.as_user("alice").post("/arcade/openbf/rooms", json={}).json()["code"]
    path = f"/arcade/openbf/rooms/{code}"
    env.as_user("bob").get(path)
    env.as_user("alice").post(f"{path}/kick", json={"user_id": "bob"})

    opened = env.as_user("bob").get(path)
    assert opened.status_code == 403 and opened.json()["detail"]["code"] == "arcade_room.kicked"
    early = env.client.post(f"{path}/join")
    assert early.status_code == 429 and early.json()["detail"].endswith("Try again in 60 s.")
    assert set(env.hub.rooms[code].members) == {"alice"}

    now["t"] += 61
    assert env.client.get(path).status_code == 403
    assert env.client.post(f"{path}/join").json()["member_count"] == 2
    assert env.client.get(path).json()["relay"]["ticket"]

    env.as_user("alice").post(f"{path}/kick", json={"user_id": "bob", "ban": True})
    now["t"] += 61
    for refused in (env.as_user("bob").get(path), env.client.post(f"{path}/join")):
        assert refused.status_code == 403 and refused.json()["detail"] == "The host removed you from this room."


def test_rooms_on_another_engine_are_marked_until_their_host_relaunches(openbf):
    def activate(wasm, note=b"1"):
        packages.publish(web_bundle_package_bytes(game_id="openbf", extra_assets={
            "web/openbf/pkg/game_bg.wasm": (b"\x00asm" + wasm, "application/wasm"),
            "web/openbf/notes.txt": (note, "text/plain"),
        }), "admin")

    def compatible(code):
        room = env.as_user("bob").get(f"/arcade/openbf/rooms/{code}").json()
        listed = {r["code"]: r["compatible"] for r in env.client.get("/arcade/openbf/rooms").json()["rooms"]}
        assert listed[code] == room["compatible"]
        return room["compatible"]

    env = openbf()
    packages = env.client.app.state.arcade_packages = PackageStore(Client())
    activate(b"old")
    played = env.as_user("alice").post("/arcade/openbf/rooms", json={}).json()["code"]
    unplayed = env.as_user("cara").post("/arcade/openbf/rooms", json={}).json()["code"]
    env.as_user("bob").get(f"/arcade/openbf/rooms/{played}")
    env.as_user("alice").post(f"/arcade/openbf/rooms/{played}/start")
    env.client.post(f"/arcade/openbf/rooms/{played}/launch")
    assert compatible(played) and compatible(unplayed)

    activate(b"old", note=b"2")
    assert compatible(played)
    activate(b"new")
    env.as_user("bob").post(f"/arcade/openbf/rooms/{played}/launch")
    assert not compatible(played)
    assert compatible(unplayed)

    env.as_user("alice").post(f"/arcade/openbf/rooms/{played}/launch")
    assert compatible(played)


def test_room_requests_never_wait_for_the_package_store(openbf, monkeypatch):
    env = openbf()
    packages = env.client.app.state.arcade_packages = PackageStore(Client())
    packages.publish(web_bundle_package_bytes(game_id="openbf", extra_assets={
        "web/openbf/pkg/game_bg.wasm": (b"\x00asm", "application/wasm"),
    }), "admin")
    code = env.as_user("alice").post("/arcade/openbf/rooms", json={}).json()["code"]
    path = f"/arcade/openbf/rooms/{code}"
    assert env.client.post(f"{path}/launch").json()["compatible"] is True
    engine = env.hub.rooms[code].engine
    assert engine

    waits = []
    for slow in ("active_digest", "version", "current"):
        monkeypatch.setattr(packages, slow, lambda *_: waits.append(1))
    packages.active = "f" * 64
    assert env.as_user("bob").get(path).json()["compatible"] is True
    assert env.client.post(f"{path}/ready", json={"ready": True}).status_code == 200
    assert env.client.post(f"{path}/leave").json()["left"] is True
    assert env.as_user("alice").post(f"{path}/launch").status_code == 200
    assert env.hub.rooms[code].engine == engine
    assert waits == []


def test_openbf_wt_ticket_sets_host_claim_and_refreshes_on_player_origin(monkeypatch):
    import json
    from arcade import openbf_rooms

    monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", PLAYER)
    monkeypatch.setenv("ARCADE_WT_RELAY_URL", "https://relay.cozycommons.dev:4433")
    monkeypatch.setenv("ARCADE_RELAY_TICKET_SECRET", "openbf-wt-test-secret-0123456789")
    secret = "s" * 24
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", "http://127.0.0.1:9")
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_SECRET", secret)
    monkeypatch.setattr(openbf_rooms, "wt_relay_ready", lambda: True)

    hub = OpenbfRoomHub(max_rooms=4, max_players=8)
    hub.engine_has_wt = True
    app = routed_app((arcade_router, "/arcade"))
    app.state.arcade_openbf_rooms = hub
    app.state.arcade_packages = PackageStore(Client())
    active = {"user": SimpleNamespace(id="alice")}
    app.dependency_overrides[current_user] = lambda: active["user"]
    app.dependency_overrides[room_store] = Names
    app.add_middleware(PlayerOriginGuard, origin=PLAYER)

    api = TestClient(app, base_url=API)
    player = TestClient(app, base_url=PLAYER)

    def decode_wt(ticket: str) -> dict:
        payload = ticket.removeprefix("wt2.").split(".", 1)[0]
        return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)).decode("utf-8"))

    code = api.post("/arcade/openbf/rooms", json={}).json()["code"]
    host_room = api.get(f"/arcade/openbf/rooms/{code}").json()
    host_wt = host_room["relay"]["wt"]
    assert host_wt["wt_url"] == f"https://relay.cozycommons.dev:4433/wt/peer16/{code}"
    assert host_wt["ws_url"] == f"wss://relay.cozycommons.dev:4433/ws/peer16/{code}"
    host_claims = decode_wt(host_wt["ticket"])
    assert host_claims["h"] is True and host_claims["id"] == 0 and host_claims["r"] == code

    active["user"] = SimpleNamespace(id="bob")
    guest_room = api.get(f"/arcade/openbf/rooms/{code}").json()
    guest_claims = decode_wt(guest_room["relay"]["wt"]["ticket"])
    assert guest_claims["h"] is False and guest_claims["id"] == 1 and guest_claims["r"] == code

    # Player-origin refresh endpoint works with launch ticket and keeps seat_id / host stable.
    digest = "a" * 64
    bob_launch = issue_launch_ticket("bob", "openbf", digest)["ticket"]
    refreshed = player.post(f"/arcade/w/{bob_launch}/relay-ticket", json={"room": code})
    assert refreshed.status_code == 200
    assert refreshed.headers["cross-origin-resource-policy"] == "same-origin"
    refreshed_body = refreshed.json()
    assert refreshed_body["wt_url"] == host_wt["wt_url"]
    assert refreshed_body["ws_url"] == host_wt["ws_url"]
    refreshed_claims = decode_wt(refreshed_body["ticket"])
    assert refreshed_claims["id"] == 1 and refreshed_claims["h"] is False and refreshed_claims["u"] == "bob"

    # Wrong game launch ticket is rejected with 404.
    other_game = issue_launch_ticket("bob", "bo1", digest)["ticket"]
    assert player.post(f"/arcade/w/{other_game}/relay-ticket", json={"room": code}).status_code == 404

    # A guest waits on the room page for the host: they see them in as soon as the sidecar lets them in, not a
    # peer snapshot (30 s) later.
    room_base._wt_peers_cache[code] = (time.monotonic(), set())
    active["user"] = SimpleNamespace(id="bob")
    connected = lambda: {m["user_id"]: m["connected"] for m in api.get(f"/arcade/openbf/rooms/{code}").json()["members"]}
    assert connected() == {"alice": False, "bob": False}
    joins = {"room": code, "user_id": "alice", "profile": "peer16", "seat_id": 0}
    assert api.post("/arcade/internal/relay/authorize", json=joins, headers={"Authorization": f"Bearer {secret}"}).json()["allow"] is True
    assert connected() == {"alice": True, "bob": False}

    # Kicked player cannot refresh a wt2 ticket.
    active["user"] = SimpleNamespace(id="alice")
    assert api.post(f"/arcade/openbf/rooms/{code}/kick", json={"user_id": "bob"}).status_code == 200
    assert player.post(f"/arcade/w/{bob_launch}/relay-ticket", json={"room": code}).status_code == 403

    # Closed room returns 404 on refresh.
    alice_launch = issue_launch_ticket("alice", "openbf", digest)["ticket"]
    assert api.post(f"/arcade/openbf/rooms/{code}/close").status_code == 200
    assert player.post(f"/arcade/w/{alice_launch}/relay-ticket", json={"room": code}).status_code == 404


@pytest.fixture
def sidecar(monkeypatch):
    """The Go relay's private side: says who is in a room, and can stop answering."""
    relay = SimpleNamespace(peers={}, asked=[], up=True)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            relay.asked.append(self.path)
            body = json.dumps({"ok": True, "user_ids": relay.peers.get(self.path.split("/")[-2], [])}).encode()
            self.send_response(200 if relay.up else 503)
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            self.send_response(200)
            self.end_headers()

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
    monkeypatch.setenv("ARCADE_WT_RELAY_URL", "https://relay.example.test")
    monkeypatch.setenv("ARCADE_RELAY_TICKET_SECRET", "t" * 24)
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", f"http://127.0.0.1:{server.server_address[1]}")
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_SECRET", "s" * 24)
    relay.clock = 5000.0
    monkeypatch.setattr(room_base.time, "monotonic", lambda: relay.clock)
    monkeypatch.setattr(room_base, "_wt_health", None)

    def let_in(env, code, user_id):
        request = SimpleNamespace(headers={"authorization": "Bearer " + "s" * 24}, app=env.client.app)
        return internal_relay_authorize(RelayAuthorizeRequest(room=code, user_id=user_id, profile="peer16", seat_id=0), request)

    relay.let_in = let_in
    yield relay
    server.shutdown()
    server.server_close()
    for known in (room_base._wt_peers_cache, room_base._wt_peers_inflight, room_base._wt_peers_backoff_until, room_base._wt_peers_failures):
        known.clear()


def test_a_room_stays_on_the_relay_it_was_made_on(openbf, sidecar):
    env = openbf()
    env.hub.engine_has_wt = True
    api = env.as_user("alice")
    code = api.post("/arcade/openbf/rooms", json={}).json()["code"]
    assert api.get(f"/arcade/openbf/rooms/{code}").json()["relay"]["wt"]["wt_url"] == f"https://relay.example.test/wt/peer16/{code}"

    # An older tab or the desktop game would play alone on the relay in this process.
    ticket = env.as_user("bob").get(f"/arcade/openbf/rooms/{code}").json()["relay"]["ticket"]
    with pytest.raises(WebSocketDisconnect) as refused:
        connect(env, ticket).receive_json()
    assert (refused.value.code, refused.value.reason) == (4401, "Reload the page to join")
    assert sidecar.let_in(env, code, "bob")["allow"] is True

    # The Go relay goes away: this room keeps it, and the next one is on the other relay from the start.
    sidecar.up = False
    sidecar.clock += 60
    assert "wt" in env.as_user("alice").get(f"/arcade/openbf/rooms/{code}").json()["relay"]
    api = env.as_user("cara")
    other = api.post("/arcade/openbf/rooms", json={}).json()["code"]
    sidecar.up = True
    sidecar.clock += 60
    relay = api.get(f"/arcade/openbf/rooms/{other}").json()["relay"]
    assert "wt" not in relay
    expect(connect(env, relay["ticket"]), "hello")
    assert sidecar.let_in(env, other, "cara")["allow"] is False


@pytest.mark.parametrize("missing", ["ARCADE_WT_RELAY_URL", "ARCADE_RELAY_TICKET_SECRET", "ARCADE_RELAY_ADMIN_URL", "ARCADE_RELAY_ADMIN_SECRET", "page"])
def test_a_room_needs_all_of_the_go_relay_to_go_there(openbf, sidecar, monkeypatch, missing):
    env = openbf()
    env.hub.engine_has_wt = missing != "page"
    if missing != "page":
        monkeypatch.delenv(missing)
    api = env.as_user("alice")
    code = api.post("/arcade/openbf/rooms", json={}).json()["code"]
    assert "wt" not in api.get(f"/arcade/openbf/rooms/{code}").json()["relay"]
    assert sidecar.asked == []


def test_the_active_package_says_whether_its_page_can_use_the_go_relay(openbf):
    env = openbf()
    packages = env.client.app.state.arcade_packages = PackageStore(Client())
    for page, able in (({}, False), ({"web/openbf/wt-relay.json": (b"{}", "application/json")}, True)):
        raw = web_bundle_package_bytes(game_id="openbf", extra_assets=page, include_flash=False)
        packages.publish(raw, "admin")
        packages.current()
        env.as_user("alice").get("/arcade/openbf/rooms")
        assert env.hub.engine_has_wt is able


def test_the_room_list_asks_who_is_in_and_keeps_the_last_answer_for_a_while(openbf, sidecar):
    env = openbf()
    env.hub.engine_has_wt = True
    code = env.as_user("alice").post("/arcade/openbf/rooms", json={}).json()["code"]
    host_in = lambda: env.as_user("bob").get("/arcade/openbf/rooms").json()["rooms"][0]["members"][0]["connected"]
    assert host_in() is False
    sidecar.peers[code] = ["alice"]
    # Nobody looked for ten minutes: a friend's running battle still shows at the first look.
    for _ in range(20):
        sidecar.clock += 31
        assert host_in() is True
    sidecar.up = False
    sidecar.clock += 31
    assert host_in() is True
    sidecar.clock += 31
    assert host_in() is True
    sidecar.clock += 31
    assert host_in() is False


def test_a_host_who_loaded_and_closed_the_tab_does_not_hold_the_room(openbf, sidecar):
    now = [1000.0]
    env = openbf(OpenbfRoomHub(max_rooms=4, max_players=8, clock=lambda: now[0]))
    env.hub.engine_has_wt = True
    api = env.as_user("alice")
    code = api.post("/arcade/openbf/rooms", json={}).json()["code"]
    api.post(f"/arcade/openbf/rooms/{code}/launch")
    now[0] += 400
    sidecar.clock += 400
    assert code in [r["code"] for r in api.get("/arcade/openbf/rooms").json()["rooms"]], "a long first download"
    assert sidecar.let_in(env, code, "alice")["allow"] is True
    for listed in (True, False):
        now[0] += 200
        sidecar.clock += 200
        assert bool(api.get("/arcade/openbf/rooms").json()["rooms"]) is listed


def test_a_relay_restart_in_a_long_battle_nobody_looked_at_closes_nothing(openbf, sidecar):
    now = [1000.0]
    env = openbf(OpenbfRoomHub(max_rooms=4, max_players=8, clock=lambda: now[0]))
    env.hub.engine_has_wt = True
    code = env.as_user("alice").post("/arcade/openbf/rooms", json={}).json()["code"]
    env.as_user("bob").post(f"/arcade/openbf/rooms/{code}/join")
    for user in ("alice", "bob"):
        assert sidecar.let_in(env, code, user)["allow"] is True
    sidecar.peers[code] = ["alice", "bob"]
    env.as_user("cara").get("/arcade/openbf/rooms")

    def wait(seconds):
        now[0] += seconds
        sidecar.clock += seconds

    # Both players drop at once and ask for new tickets; the relay knows nobody yet.
    wait(3600)
    sidecar.peers[code] = []
    player = TestClient(env.client.app, base_url=PLAYER)
    for user in ("bob", "alice", "bob", "alice"):
        launch = issue_launch_ticket(user, "openbf", "a" * 64)["ticket"]
        assert player.post(f"/arcade/w/{launch}/relay-ticket", json={"room": code}).status_code == 200, user
        wait(0.5)
    for user in ("alice", "bob"):
        assert sidecar.let_in(env, code, user)["allow"] is True

    # Later the friend goes for good: their place is kept for three minutes from the first look without them.
    sidecar.peers[code] = ["alice"]
    members = lambda: [m["user_id"] for m in env.as_user("cara").get("/arcade/openbf/rooms").json()["rooms"][0]["members"]]
    wait(3600)
    assert members() == ["alice", "bob"]
    wait(100)
    assert members() == ["alice", "bob"]
    wait(100)
    assert members() == ["alice"]


def test_games_on_the_relay_in_this_process_never_ask_the_go_relay(sidecar):
    hub = Mw3RoomHub()
    code = hub.create(user_id="alice", name="Alice", settings=Mw3Settings())["code"]
    hub.sweep()
    assert hub.wt_rooms() == []
    assert hub.serialize(hub.rooms[code])["members"][0]["connected"] is False
    assert sidecar.asked == []


def test_relay_answers_pings_but_closes_a_flood(openbf):
    env = openbf()
    OpenbfRelay(env.hub, RelayLimits(controls_per_s=0.0, control_burst=2, max_control_drops=2))
    room = env.as_user("alice").post("/arcade/openbf/rooms", json={"map": "tat2", "era": "gcw", "mode": "con"}).json()
    ws = connect(env, env.as_user("alice").get(f"/arcade/openbf/rooms/{room['code']}").json()["relay"]["ticket"])
    expect(ws, "hello")
    for _ in range(5):
        ws.send_json({"t": "ping"})
    assert ws.receive_json() == {"t": "pong"}
    assert ws.receive_json() == {"t": "pong"}
    with pytest.raises(WebSocketDisconnect) as closed:
        ws.receive_json()
    assert closed.value.code == 4429


def test_unread_replies_are_bounded():
    peer = Peer(websocket=None, code="tat2-abcdef", user_id="bob", seat=RelaySeat(peer_id=1, is_host=False, name="Bob"), limits=RelayLimits(control_queue=3))
    for _ in range(3):
        peer.send_control({"t": "pong"})
    assert peer.closing is None
    peer.send_control({"t": "pong"})
    assert peer.closing == (4429, "control queue overflow")
    assert not peer.control


class SlowSocket:
    """A player whose connection takes nothing for the first ``stall`` seconds."""

    def __init__(self, stall):
        self.stall = stall
        self.sent = []
        self.closed = None

    async def send_bytes(self, data):
        await asyncio.sleep(self.stall)
        self.stall = 0
        self.sent.append(data)

    send_text = send_bytes

    async def close(self, code, reason):
        self.closed = (code, reason)


def slow_peer(game, stall, timeout):
    socket = SlowSocket(stall)
    if game == "openbf":
        return socket, Peer(websocket=socket, code="tat2-abcdef", user_id="bob", seat=RelaySeat(peer_id=1, is_host=False, name="Bob"), limits=RelayLimits(write_timeout_s=timeout))
    seat = Bo1RelaySeat(user_id="bob", ip=2, ip_text="10.36.0.2", is_host=False, name="Bob", max_players=4)
    return socket, Bo1Peer(websocket=socket, code="zm-123456", seat=seat, limits=Bo1RelayLimits(write_timeout_s=timeout))


@pytest.mark.parametrize("game", ["openbf", "bo1"])
def test_a_short_dropout_keeps_the_player_and_a_dead_connection_is_closed(game):
    async def play(stall, timeout):
        socket, peer = slow_peer(game, stall, timeout)
        writer = asyncio.create_task(peer.write())
        peer.send_datagram(b"first")
        await asyncio.sleep(0.02)
        peer.send_datagram(b"second")
        await asyncio.wait({writer}, timeout=0.5)
        writer.cancel()
        return socket, peer

    socket, peer = asyncio.run(play(stall=0.1, timeout=5.0))
    assert peer.closing is None and socket.sent == [b"first", b"second"]
    socket, peer = asyncio.run(play(stall=5.0, timeout=0.1))
    assert socket.sent == [] and socket.closed == (4408, "write timeout")
    assert RelayLimits().write_timeout_s > 15 and Bo1RelayLimits().write_timeout_s > 15


class SlowBucket:
    """Storage where one player's downloads wait until they are let through."""

    def __init__(self):
        self.blobs = {}
        self.slow = ""
        self.waiting = threading.Event()
        self.go = threading.Event()

    def from_(self, _bucket):
        return self

    def download(self, key):
        if self.slow and key.startswith(self.slow):
            self.waiting.set()
            assert self.go.wait(5)
        return self.blobs.get(key, b"")

    def upload(self, key, blob, file_options=None):
        self.blobs[key] = blob

    def list(self, folder, options=None):
        return [{"name": key.removeprefix(f"{folder}/")} for key in self.blobs if key.startswith(f"{folder}/")]


def test_one_players_slow_save_does_not_hold_up_another():
    bucket = SlowBucket()
    profiles = WebProfileStore(SimpleNamespace(storage=bucket))
    alice = profiles._key_lock(profiles._key("alice", "bo1"))
    other = next(name for name in (f"bob{i}" for i in range(200)) if profiles._key_lock(profiles._key(name, "bo1")) is not alice)
    bucket.slow = "web-profiles/alice/"
    with ThreadPoolExecutor(2) as pool:
        slow = pool.submit(profiles.put, "alice", "bo1", {"preset": "crisp"})
        assert bucket.waiting.wait(5)
        assert pool.submit(profiles.put, other, "bo1", {}).result(5)["rev"] == 1
        bucket.go.set()
        assert slow.result(5)["rev"] == 1


def test_two_tabs_saving_the_same_game_cannot_overwrite_each_other():
    bucket = SlowBucket()
    profiles = WebProfileStore(SimpleNamespace(storage=bucket))
    assert profiles.put("alice", "bo1", {})["rev"] == 1

    def save(_tab):
        try:
            return profiles.put("alice", "bo1", {"base_rev": 1})["rev"]
        except ProfileConflict:
            return "conflict"

    bucket.slow = "web-profiles/alice/"
    with ThreadPoolExecutor(4) as pool:
        tabs = [pool.submit(save, tab) for tab in range(4)]
        assert bucket.waiting.wait(5)
        bucket.go.set()
        assert sorted(str(tab.result(5)) for tab in tabs) == ["2", "conflict", "conflict", "conflict"]


def test_saves_are_limited_per_player_and_refused_before_the_upload_is_read(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    profiles = env.app.state.arcade_web_profiles = WebProfileStore(None)
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "Alice")
    api = TestClient(env.app, base_url=API)
    assert [api.put("/arcade/web-profiles/bo1", json={}).status_code for _ in range(60)] == [200] * 60
    profiles._budgets[env.admin.id].tokens = 0
    profiles._budgets[env.admin.id].per_second = 0
    assert api.put("/arcade/web-profiles/bo1", content=b"not json").status_code == 429
    assert api.get("/arcade/web-profiles/bo1").json()["rev"] == 60

    with profiles.saving("bob"):
        pass
    with pytest.raises(TooManySaves), ExitStack() as uploads:
        for _ in range(7):
            uploads.enter_context(profiles.saving("bob"))
    assert "bob" not in profiles._open_saves
    with profiles.saving("bob"):
        pass


def test_a_player_can_keep_saves_for_a_bounded_number_of_games(monkeypatch):
    monkeypatch.setattr("arcade.web_profiles.MAX_SAVED_GAMES", 2)
    profiles = WebProfileStore(SimpleNamespace(storage=SlowBucket()))
    profiles.put("alice", "bo1", {})
    profiles.put("alice", "mw2", {})
    with pytest.raises(ValueError):
        profiles.put("alice", "anything", {})
    assert profiles.put("alice", "bo1", {})["rev"] == 2
    assert profiles.put("bob", "anything", {})["rev"] == 1


def test_a_save_still_works_when_saved_games_cannot_be_counted(monkeypatch):
    monkeypatch.setattr("arcade.web_profiles.MAX_SAVED_GAMES", 1)
    bucket = SlowBucket()
    bucket.list = None
    assert WebProfileStore(SimpleNamespace(storage=bucket)).put("alice", "bo1", {})["rev"] == 1
