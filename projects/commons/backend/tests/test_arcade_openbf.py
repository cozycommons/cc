import base64
from contextlib import suppress
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from arcade.openbf_relay import OpenbfRelay, Peer, RelayLimits
from arcade.openbf_relay import router as relay_router
from arcade.openbf_rooms import (
    OpenbfRoomHub,
    RelaySeat,
    _store,
    issue_relay_ticket,
    verify_relay_ticket,
)
from arcade.openbf_rooms import router as rooms_router
from arcade.origin import PLAYER_PATH, PlayerOriginGuard
from arcade.package_store import PackageStore
from arcade.routes import current_user, router as arcade_router
from arcade.web_profiles import WebProfileStore, issue_launch_ticket, issue_profile_token, user_key
from tests.test_arcade_agent_tools import Client
from tests.test_arcade_web_shares import API, PLAYER, _make_app, web_bundle_package_bytes


class Names:
    def display_name(self, user_id):
        return {"alice": "Alice", "bob": "Bob", "cara": "Cara"}.get(user_id, "Trooper")


@pytest.fixture
def openbf():
    clients = []

    def make(hub: OpenbfRoomHub | None = None):
        hub = hub or OpenbfRoomHub(max_rooms=4, max_players=8)
        app = FastAPI()
        app.include_router(rooms_router, prefix="/arcade")
        app.include_router(relay_router, prefix="/arcade")
        app.state.arcade_openbf_rooms = hub
        active = {"user": SimpleNamespace(id="alice")}
        app.dependency_overrides[current_user] = lambda: active["user"]
        app.dependency_overrides[_store] = Names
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
        "web/openbf/pkg/game_bg.wasm": (b"\x00asm\x01\x00\x00\x00", "application/octet-stream"),
        "web/openbf/openbf-audio-worklet.js": (b"registerProcessor('x', class {})", "text/javascript"),
    })
    digest = packages.publish(raw, "admin")["version"]
    app = FastAPI()
    app.state.mcp_supabase = client
    app.state.arcade_packages = packages
    app.include_router(arcade_router, prefix="/arcade")
    app.add_middleware(PlayerOriginGuard, origin=PLAYER)
    player = TestClient(app, base_url=PLAYER)
    base = f"/arcade/w/{issue_launch_ticket('alice', 'openbf', digest)['ticket']}/"

    page = player.get(base)
    assert "wss://play.example.test" in page.headers["content-security-policy"]
    for path, ctype in (("pkg/game.js", "text/javascript"), ("openbf-audio-worklet.js", "text/javascript")):
        asset = player.get(base + path)
        assert asset.status_code == 200
        assert asset.headers["content-type"].startswith(ctype)
        assert asset.headers["cross-origin-embedder-policy"] == "require-corp"
        assert asset.headers["cross-origin-resource-policy"] == "same-origin"
    moved = player.get(base + "pkg/game_bg.wasm", follow_redirects=False)
    assert moved.status_code == 307
    assert moved.headers["location"] == f"/arcade/v/{digest}/assets/web/openbf/pkg/game_bg.wasm"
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
    assert alice.post("/arcade/openbf/rooms", json={"map": "hot1", "era": "cw"}).status_code == 400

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
    assert env.as_user("bob").patch(f"/arcade/openbf/rooms/{code}", json={"map": "end1"}).status_code == 403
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


def test_openbf_room_caps_players_and_rooms_and_closes_after_host_grace():
    now = {"t": 1000.0}
    hub = OpenbfRoomHub(max_rooms=2, max_players=2, host_grace_s=30, clock=lambda: now["t"])
    from arcade.openbf_rooms import OpenbfSettings
    code = hub.create(user_id="alice", name="Alice", settings=OpenbfSettings())["code"]
    hub.create(user_id="bob", name="Bob", settings=OpenbfSettings(map_name="hot1"))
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
