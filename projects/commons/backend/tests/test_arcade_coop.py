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
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    refreshed = client.get("/arcade/coop/signal?room=zombies1&for=guest&since=0").json()
    assert not any(msg["kind"] == "offer" for msg in refreshed["messages"])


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
        assert client.post(ROOMS, json={"game_id": f"game-{index}", "room": f"room{index}"}).status_code == 200
    assert client.post(ROOMS, json={"game_id": "another-game"}).status_code == 429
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


def test_reopening_replaces_only_the_hosts_room_for_that_game() -> None:
    client = _client()
    assert client.post(ROOMS, json={"game_id": "other", "room": "keep"}).status_code == 200
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    assert client.post(ROOMS, json={**ROOM, "room": "bobs"}).status_code == 200
    assert client.get(SIGNAL, params={"room": "zombies1"}).status_code == 200
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    for index in range(MAX_ROOMS_PER_USER + 1):
        assert client.post(ROOMS, json={**ROOM, "room": f"new{index}"}).status_code == 200
    assert client.get(SIGNAL, params={"room": "zombies1", "for": "host"}).status_code == 404
    assert {r["room"] for r in client.get(ROOMS).json()["rooms"]} == {"keep", "bobs", f"new{MAX_ROOMS_PER_USER}"}


def test_a_new_invite_frees_the_guest_seat_for_someone_else_at_the_room_limit() -> None:
    client = _client()

    def join(uid: str, room: str) -> int:
        client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=uid)
        return client.get(SIGNAL, params={"room": room}).status_code

    for index in range(1, MAX_ROOMS_PER_USER):
        assert client.post(ROOMS, json={"game_id": f"game-{index}"}).status_code == 200
    assert join("bob", "zombies1") == 200
    assert join("charlie", "zombies1") == 403

    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    created = client.post(ROOMS, json={"game_id": "boxhead-2play"})
    assert created.status_code == 200
    fresh = created.json()["room"]
    assert join("charlie", fresh) == 200
    assert join("bob", fresh) == 403
    assert join("bob", "zombies1") == 404


def test_only_the_host_can_close_a_room() -> None:
    client = _client()
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    assert client.delete(f"{ROOMS}/zombies1").status_code == 403
    assert client.get(SIGNAL, params={"room": "zombies1"}).status_code == 200
    client.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    assert client.delete(f"{ROOMS}/zombies1").status_code == 204
    assert client.get(SIGNAL, params={"room": "zombies1", "for": "host"}).status_code == 404


def test_refresh_waits_for_a_fresh_offer_without_rewinding_the_signal_cursor() -> None:
    hub = CoopHub()
    hub.create_room("boxhead-2play", "alice", "Alice", code="room")
    hub.post_signal("room", "host", "offer", {"attempt": "first"}, user_id="alice")
    hub.post_signal("room", "host", "offer", {"attempt": "second"}, user_id="alice")
    hub.post_signal("room", "guest", "answer", {"attempt": "first"}, user_id="bob")
    offers, cursor = hub.poll_signals("room", "guest", user_id="bob")
    assert [m["payload"]["attempt"] for m in offers] == ["second"]
    assert cursor == 3
    hub.post_signal("room", "guest", "answer", {"attempt": "second"}, user_id="bob")
    assert hub.poll_signals("room", "guest", user_id="bob") == ([], 4)
    assert hub.poll_signals("room", "host", since=cursor, user_id="alice")[0][0]["kind"] == "answer"
    hub.post_signal("room", "host", "offer", {"attempt": "fresh"}, user_id="alice")
    offers, cursor = hub.poll_signals("room", "guest", since=4, user_id="bob")
    assert [m["payload"]["attempt"] for m in offers] == ["fresh"]
    assert cursor == 5


def test_turn_ice_servers_minted_when_configured_and_cached(monkeypatch) -> None:
    from functools import partial
    import httpx
    from arcade import ice

    ice.clear_ice_cache()
    monkeypatch.setenv("CLOUDFLARE_TURN_TOKEN_ID", "turn-key-id-123456")
    monkeypatch.setenv("CLOUDFLARE_TURN_API_TOKEN", "super-secret-turn-token")

    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, str(request.url), request.headers.get("authorization"), request.read()))
        return httpx.Response(201, json={
            "iceServers": [{
                "urls": [
                    "stun:stun.cloudflare.com:3478",
                    "turn:turn.cloudflare.com:3478?transport=udp",
                    "turns:turn.cloudflare.com:5349?transport=tcp",
                ],
                "username": "u-short-lived",
                "credential": "c-short-lived",
            }]
        })

    monkeypatch.setattr(ice.httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(handler)))

    client = _client()
    first = client.get(SIGNAL, params={"room": "zombies1", "for": "host", "ice": "1"})
    second = client.get(SIGNAL, params={"room": "zombies1", "for": "host", "ice": "1"})
    assert first.status_code == 200 and second.status_code == 200
    assert len(calls) == 1
    assert calls[0][0] == "POST"
    assert calls[0][1] == "https://rtc.live.cloudflare.com/v1/turn/keys/turn-key-id-123456/credentials/generate-ice-servers"
    assert calls[0][2] == "Bearer super-secret-turn-token"
    assert b'"ttl":3600' in calls[0][3] or b'"ttl": 3600' in calls[0][3]
    assert first.json()["ice_servers"][0]["username"] == "u-short-lived"
    assert any(u.startswith("turn:") for u in first.json()["ice_servers"][0]["urls"])
    assert second.json()["ice_servers"] == first.json()["ice_servers"]
    ice.clear_ice_cache()


def test_turn_ice_servers_fall_back_to_stun_on_upstream_error_without_leaking_secrets(monkeypatch, caplog) -> None:
    from functools import partial
    import httpx
    from arcade import ice

    ice.clear_ice_cache()
    secret = "turn-secret-never-log-me"
    monkeypatch.setenv("CLOUDFLARE_TURN_TOKEN_ID", "turn-key-id-123456")
    monkeypatch.setenv("CLOUDFLARE_TURN_API_TOKEN", secret)

    def failing(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, text=f"upstream boom {secret}")

    monkeypatch.setattr(ice.httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(failing)))

    client = _client()
    resp = client.get(SIGNAL, params={"room": "zombies1", "for": "host", "ice": "1"})
    assert resp.status_code == 200
    assert resp.json()["ice_servers"] == [{"urls": ["stun:stun.cloudflare.com:3478"]}]
    assert secret not in caplog.text
    assert "turn-key-id-123456" not in caplog.text
    ice.clear_ice_cache()
