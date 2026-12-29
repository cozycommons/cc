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


def test_coop_ice_defaults_to_cloudflare_stun_without_turn(monkeypatch) -> None:
    monkeypatch.delenv("ARCADE_COOP_TURN_URLS", raising=False)
    monkeypatch.delenv("ARCADE_COOP_TURN_SECRET", raising=False)
    monkeypatch.delenv("ARCADE_COOP_TURN_TTL_SECONDS", raising=False)
    client = _client()

    host_poll = client.get(SIGNAL, params={"room": "zombies1", "for": "host", "ice": "1"})
    assert host_poll.status_code == 200
    assert host_poll.headers["Cache-Control"] == "private, no-store"
    assert host_poll.json()["ice_servers"] == [{"urls": ["stun:stun.cloudflare.com:3478"]}]

    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    guest_poll = client.get(SIGNAL, params={"room": "zombies1", "for": "guest", "ice": "1"})
    assert guest_poll.status_code == 200
    assert guest_poll.json()["ice_servers"] == [{"urls": ["stun:stun.cloudflare.com:3478"]}]

    # Partial TURN config stays off when either URLs or secret is missing.
    monkeypatch.setenv("ARCADE_COOP_TURN_URLS", "turn:turn.example.test:3478?transport=udp")
    partial = client.get(SIGNAL, params={"room": "zombies1", "for": "guest", "ice": "1"})
    assert partial.json()["ice_servers"] == [{"urls": ["stun:stun.cloudflare.com:3478"]}]


def test_coop_turn_short_lived_credentials_only_for_room_members(monkeypatch) -> None:
    import base64
    import hashlib
    import hmac
    import time

    secret = "test-turn-shared-secret-value"
    monkeypatch.setenv(
        "ARCADE_COOP_TURN_URLS",
        "turn:turn.example.test:3478?transport=udp, turns:turn.example.test:5349?transport=tcp",
    )
    monkeypatch.setenv("ARCADE_COOP_TURN_SECRET", secret)
    monkeypatch.setenv("ARCADE_COOP_TURN_TTL_SECONDS", "300")
    client = _client()

    # Public room listing must never expose ICE/TURN credentials or hostnames.
    public_rooms = client.get(ROOMS)
    assert public_rooms.status_code == 200
    assert "ice_servers" not in public_rooms.text
    assert "turn.example.test" not in public_rooms.text
    assert secret not in public_rooms.text

    # Unauthenticated callers are rejected before any credentials are minted.
    client.app.dependency_overrides.pop(current_user, None)
    unauth = client.get(SIGNAL, params={"room": "zombies1", "for": "guest", "ice": "1"})
    assert unauth.status_code == 401
    assert secret not in unauth.text

    # Host and bound guest each receive valid short-lived HMAC-SHA1 TURN credentials.
    now = int(time.time())
    for uid, role in (("alice", "host"), ("bob", "guest")):
        client.app.dependency_overrides[current_user] = lambda u=uid: SimpleNamespace(id=u)
        res = client.get(SIGNAL, params={"room": "zombies1", "for": role, "ice": "1"})
        assert res.status_code == 200
        assert res.headers["Cache-Control"] == "private, no-store"
        assert secret not in res.text
        servers = res.json()["ice_servers"]
        assert servers[0] == {"urls": ["stun:stun.cloudflare.com:3478"]}
        turn = servers[1]
        assert turn["urls"] == [
            "turn:turn.example.test:3478?transport=udp",
            "turns:turn.example.test:5349?transport=tcp",
        ]
        expiry_str, tag = turn["username"].split(":", 1)
        assert tag.startswith("coop-")
        assert now + 290 <= int(expiry_str) <= now + 310
        expected = base64.b64encode(
            hmac.new(secret.encode("utf-8"), turn["username"].encode("utf-8"), hashlib.sha1).digest()
        ).decode("ascii")
        assert turn["credential"] == expected

    # Anyone outside the room is refused TURN credentials for either role.
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="eve")
    for role in ("host", "guest"):
        denied = client.get(SIGNAL, params={"room": "zombies1", "for": role, "ice": "1"})
        assert denied.status_code == 403
        assert "ice_servers" not in denied.text
        assert "credential" not in denied.text
        assert secret not in denied.text

    # Missing room also returns 404 without credentials.
    missing = client.get(SIGNAL, params={"room": "no-such-room", "for": "host", "ice": "1"})
    assert missing.status_code == 404
    assert "credential" not in missing.text
