"""WebRTC Tab-to-Tab Co-op room and signaling tests."""
from __future__ import annotations

from types import SimpleNamespace

from fastapi.testclient import TestClient

from arcade.coop import MAX_ROOMS_PER_USER, CoopHub, coop_hub, router
from commons_account.routes import current_user
from tests.routed_app import routed_app


def test_coop_room_and_webrtc_signaling_exchange():
    app = routed_app((router, "/arcade"))
    hub = CoopHub()
    app.dependency_overrides[coop_hub] = lambda: hub
    client = TestClient(app)

    # Creating room requires sign-in
    assert client.post("/arcade/coop/rooms", json={"game_id": "boxhead-2play"}).status_code == 401

    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    created = client.post("/arcade/coop/rooms", json={"game_id": "boxhead-2play", "room": "zombies1"})
    assert created.status_code == 200
    assert created.json()["room"] == "zombies1"
    assert created.json()["game_id"] == "boxhead-2play"

    # Room appears in lobby listing
    rooms = client.get("/arcade/coop/rooms?game_id=boxhead-2play").json()["rooms"]
    assert len(rooms) == 1 and rooms[0]["room"] == "zombies1"

    # Host posts SDP offer + ICE
    r1 = client.post("/arcade/coop/signal", json={"room": "zombies1", "from": "host", "kind": "offer", "payload": {"sdp": "v=0"}})
    r2 = client.post("/arcade/coop/signal", json={"room": "zombies1", "from": "host", "kind": "ice", "payload": {"candidate": "c1"}})
    assert r1.status_code == 200 and r2.status_code == 200

    # Host does not echo its own signals back
    host_poll = client.get("/arcade/coop/signal?room=zombies1&for=host&since=0").json()
    assert host_poll["messages"] == []
    assert host_poll["next"] == 2

    # Guest polls and receives offer + ice
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    guest_poll = client.get("/arcade/coop/signal?room=zombies1&for=guest&since=0").json()
    assert [m["kind"] for m in guest_poll["messages"]] == ["offer", "ice"]
    assert guest_poll["next"] == 2

    # Guest posts SDP answer -> Host polls since cursor=2 and gets only the answer
    r3 = client.post("/arcade/coop/signal", json={"room": "zombies1", "from": "guest", "kind": "answer", "payload": {"sdp": "v=ans"}})
    assert r3.status_code == 200
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    host_poll2 = client.get("/arcade/coop/signal?room=zombies1&for=host&since=2").json()
    assert len(host_poll2["messages"]) == 1
    assert host_poll2["messages"][0]["kind"] == "answer"
    assert host_poll2["next"] == 3


def test_coop_hub_sweeps_idle_rooms():
    hub = CoopHub(idle_ttl_s=60)
    hub.create_room("boxhead-2play", "alice", "Alice", code="oldroom")
    hub._rooms["oldroom"].touched_at -= 61
    assert hub.list_rooms() == []


ROOMS = "/arcade/coop/rooms"
SIGNAL = "/arcade/coop/signal"
ROOM = {"game_id": "boxhead-2play", "room": "zombies1"}


def _client() -> TestClient:
    app = routed_app((router, "/arcade"))
    app.state.arcade_coop = CoopHub()
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    client = TestClient(app)
    assert client.post(ROOMS, json=ROOM).status_code == 200
    return client


def test_coop_first_poll_binds_guest_for_reads_and_writes() -> None:
    client = _client()
    offer = {"room": "zombies1", "from": "host", "kind": "offer", "payload": {"sdp": "offer"}}
    assert client.post(SIGNAL, json=offer).status_code == 200
    assert client.get(SIGNAL, params={"room": "zombies1", "for": "guest"}).status_code == 403

    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    poll = client.get(SIGNAL, params={"room": "zombies1"})
    assert poll.json()["messages"][0]["payload"] == offer["payload"]
    assert poll.headers["Cache-Control"] == "private, no-store"
    assert client.get(ROOMS).json()["rooms"] == []
    assert client.post(SIGNAL, json=offer).status_code == 403

    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="eve")
    for role in ("host", "guest"):
        assert client.get(SIGNAL, params={"room": "zombies1", "for": role}).status_code == 403
        assert client.post(SIGNAL, json={**offer, "from": role, "kind": "ice"}).status_code == 403


def test_coop_first_post_binds_guest_and_duplicate_room_cannot_reset_it() -> None:
    client = _client()
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    answer = {"room": "zombies1", "from": "guest", "kind": "answer", "payload": {"sdp": "answer"}}
    assert client.post(SIGNAL, json=answer).status_code == 200
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="eve")
    assert client.post(ROOMS, json=ROOM).status_code == 409
    assert client.get(SIGNAL, params={"room": "zombies1", "recipient": "guest"}).status_code == 403
    assert client.get(SIGNAL, params={"room": "zombies1", "recipient": "host"}).status_code == 403
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    poll = client.get(SIGNAL, params={"room": "zombies1", "for": "host"})
    assert poll.json()["messages"][0]["payload"] == answer["payload"]


def test_coop_oversize_signal_cannot_claim_guest_or_enter_buffer() -> None:
    client = _client()
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="eve")
    signal = {"room": "zombies1", "from": "guest", "kind": "ice", "payload": {"candidate": "é" * 17000}}
    assert client.post(SIGNAL, json=signal).status_code == 413
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    assert client.get(SIGNAL, params={"room": "zombies1"}).json() == {"messages": [], "next": 0}


def test_coop_room_limit_leaves_capacity_for_others() -> None:
    client = _client()
    for index in range(1, MAX_ROOMS_PER_USER):
        assert client.post(ROOMS, json={**ROOM, "room": f"room{index}"}).status_code == 200
    assert client.post(ROOMS, json={"game_id": "boxhead-2play"}).status_code == 429
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    created = client.post(ROOMS, json={"game_id": "boxhead-2play"})
    assert created.status_code == 200
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    assert client.get(SIGNAL, params={"room": created.json()["room"]}).status_code == 429
    assert client.get(SIGNAL, params={"room": "zombies1", "for": "host"}).status_code == 200


def test_coop_connection_helpers_go_only_to_the_room() -> None:
    client = _client()
    stun = [{"urls": ["stun:stun.cloudflare.com:3478"]}]
    for uid, role in (("alice", "host"), ("bob", "guest")):
        client.app.dependency_overrides[current_user] = lambda u=uid: SimpleNamespace(id=u)
        polled = client.get(SIGNAL, params={"room": "zombies1", "for": role, "ice": "1"})
        assert polled.status_code == 200
        assert polled.json()["ice_servers"] == stun
        assert "ice_servers" not in client.get(SIGNAL, params={"room": "zombies1", "for": role}).json()

    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="eve")
    for role in ("host", "guest"):
        assert client.get(SIGNAL, params={"room": "zombies1", "for": role, "ice": "1"}).status_code == 403
