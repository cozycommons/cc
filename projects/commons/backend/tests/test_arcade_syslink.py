"""Tests for Cozy Arcade System Link rooms and full-mesh binary WebSocket relay."""
from __future__ import annotations

from contextlib import suppress
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from arcade.origin import PLAYER_PATH, PlayerOriginGuard
from arcade.routes import current_user
from arcade.syslink_relay import RelayLimits, SyslinkRelay
from arcade.syslink_relay import router as relay_router
from arcade.syslink_rooms import (
    BROADCAST_PEER_ID,
    MAX_DATAGRAM_BYTES,
    SyslinkRoomHub,
    _store,
    issue_relay_ticket,
    verify_relay_ticket,
)
from arcade.syslink_rooms import router as rooms_router


class Names:
    def display_name(self, user_id):
        return {"alice": "Alice", "bob": "Bob", "cara": "Cara"}.get(user_id, "Player")


@pytest.fixture
def syslink():
    clients = []

    def make(hub: SyslinkRoomHub | None = None, limits: RelayLimits | None = None):
        hub = hub or SyslinkRoomHub(max_rooms=4)
        if limits is not None:
            SyslinkRelay(hub, limits=limits)
        app = FastAPI()
        app.include_router(rooms_router, prefix="/arcade")
        app.include_router(relay_router, prefix="/arcade")
        app.state.arcade_syslink_rooms = hub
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


def connect(env, ticket, *, build="v0.5.2", region="usa"):
    code = verify_relay_ticket(ticket)["room"]
    ws = env.client.websocket_connect(f"/arcade/syslink/relay/{code}")
    sock = ws.__enter__()
    env.client.sockets.append(ws)
    sock.send_json({"t": "hello", "ticket": ticket, "build": build, "region": region})
    return sock


def expect(sock, kind):
    while True:
        msg = sock.receive_json()
        if msg["t"] == kind:
            return msg


def frame(peer_id: int, payload: bytes) -> bytes:
    return peer_id.to_bytes(2, "big") + payload


def test_ticket_signing_and_tamper_rejection():
    issued = issue_relay_ticket("ts2-a1b2c3", "alice")
    claims = verify_relay_ticket(issued["ticket"])
    assert claims is not None
    assert claims["room"] == "ts2-a1b2c3"
    assert claims["user_id"] == "alice"

    # Tampered signature or wrong prefix must fail
    tampered = issued["ticket"][:-1] + ("A" if issued["ticket"][-1] != "A" else "B")
    assert verify_relay_ticket(tampered) is None
    assert verify_relay_ticket("or." + issued["ticket"][3:]) is None
    assert verify_relay_ticket("not-a-ticket") is None


def test_player_origin_guard_allows_syslink_relay_on_player_host():
    assert PLAYER_PATH.match("/arcade/syslink/relay/ts2-a1b2c3")
    assert not PLAYER_PATH.match("/arcade/syslink/rooms")
    assert not PLAYER_PATH.match("/arcade/syslink/relay/../etc")

    app = FastAPI()

    @app.get("/arcade/syslink/rooms")
    def rooms():
        return {"ok": True}

    guarded = PlayerOriginGuard(app, "https://player.cozycommons.dev")
    client = TestClient(guarded)
    assert client.get("/arcade/syslink/rooms", headers={"host": "api.cozycommons.dev"}).status_code == 200
    assert client.get("/arcade/syslink/rooms", headers={"host": "player.cozycommons.dev"}).status_code == 404


def test_room_lifecycle_meta_settings_ready_kick_and_close(syslink):
    env = syslink()
    meta = env.as_user("alice").get("/arcade/syslink/meta").json()
    assert meta["max_datagram_bytes"] == MAX_DATAGRAM_BYTES == 1516
    assert meta["broadcast_peer_id"] == BROADCAST_PEER_ID == 0xFFFF
    assert meta["mesh"] is True
    assert any(g["id"] == "timesplitters2" and g["title_id"] == "4553000A" for g in meta["games"])

    # Invalid region rejected
    bad = env.as_user("alice").post("/arcade/syslink/rooms", json={"region": "jpn"})
    assert bad.status_code == 400

    # Create room
    created = env.as_user("alice").post(
        "/arcade/syslink/rooms",
        json={"game": "timesplitters2", "region": "usa", "release": "v0.5.2", "note": "4P bots", "max_players": 4},
    )
    assert created.status_code == 200
    room = created.json()
    code = room["code"]
    assert code.startswith("ts2-")
    assert room["settings"]["region"] == "usa"
    assert room["settings"]["note"] == "4P bots"

    # Host cannot host two rooms at once
    assert env.as_user("alice").post("/arcade/syslink/rooms", json={}).status_code == 409

    # Bob joins and gets peer_id 1 + relay ticket
    joined = env.as_user("bob").get(f"/arcade/syslink/rooms/{code}").json()
    assert joined["relay"]["peer_id"] == 1
    assert joined["relay"]["max_datagram_bytes"] == 1516
    assert joined["relay"]["mesh"] is True
    assert joined["relay"]["url"].endswith(f"/arcade/syslink/relay/{code}")

    # Bob cannot patch settings, Alice can
    assert env.as_user("bob").patch(f"/arcade/syslink/rooms/{code}", json={"region": "pal"}).status_code == 403
    patched = env.as_user("alice").patch(f"/arcade/syslink/rooms/{code}", json={"region": "pal", "note": "PAL night"})
    assert patched.status_code == 200
    assert patched.json()["settings"]["region"] == "pal"

    # Ready toggle
    ready = env.as_user("bob").post(f"/arcade/syslink/rooms/{code}/ready", json={"ready": True}).json()
    bob = next(m for m in ready["members"] if m["user_id"] == "bob")
    assert bob["ready"] is True

    # Ban Bob -> Bob cannot rejoin
    kicked = env.as_user("alice").post(f"/arcade/syslink/rooms/{code}/kick", json={"user_id": "bob", "ban": True})
    assert kicked.status_code == 200
    assert env.as_user("bob").get(f"/arcade/syslink/rooms/{code}").status_code == 403

    # Close room -> 404 on list/get
    assert env.as_user("alice").post(f"/arcade/syslink/rooms/{code}/close").json() == {"closed": True}
    assert env.as_user("alice").get(f"/arcade/syslink/rooms/{code}").status_code == 404


def test_relay_3player_full_mesh_broadcast_max_frame_and_oversize(syslink):
    env = syslink()
    code = env.as_user("alice").post("/arcade/syslink/rooms", json={"region": "usa"}).json()["code"]
    t_alice = env.as_user("alice").get(f"/arcade/syslink/rooms/{code}").json()["relay"]["ticket"]
    t_bob = env.as_user("bob").get(f"/arcade/syslink/rooms/{code}").json()["relay"]["ticket"]
    t_cara = env.as_user("cara").get(f"/arcade/syslink/rooms/{code}").json()["relay"]["ticket"]

    ws_a = connect(env, t_alice, build="v0.5.2", region="usa")
    h_a = expect(ws_a, "hello")
    assert h_a["peer_id"] == 0 and h_a["mesh"] is True and h_a["broadcast_peer_id"] == 0xFFFF

    ws_b = connect(env, t_bob, build="v0.5.2", region="usa")
    h_b = expect(ws_b, "hello")
    assert h_b["peer_id"] == 1
    assert expect(ws_a, "joined")["peer_id"] == 1

    # Cara connects with a PAL build into a USA room -> non-fatal region_mismatch warning
    ws_c = connect(env, t_cara, build="v0.5.2", region="pal")
    h_c = expect(ws_c, "hello")
    assert h_c["peer_id"] == 2
    warn = expect(ws_c, "warning")
    assert warn["code"] == "region_mismatch"
    assert expect(ws_a, "joined")["peer_id"] == 2
    assert expect(ws_b, "joined")["peer_id"] == 2

    # Room state reports Cara's region mismatch
    state = env.as_user("alice").get(f"/arcade/syslink/rooms/{code}").json()
    assert state["status"] == "live"
    assert state["connected_count"] == 3
    cara_row = next(m for m in state["members"] if m["user_id"] == "cara")
    assert cara_row["region_mismatch"] is True

    # Broadcast from NON-HOST (Bob, peer 1) fans out to BOTH Alice (0) and Cara (2)
    bcast_payload = b"\xff\xff\xff\xff\xff\xff" + b"\x00\x50\xf2\x00\x00\x01" + b"\x08\x00TS2_DISCOVERY"
    ws_b.send_bytes(frame(BROADCAST_PEER_ID, bcast_payload))
    assert ws_a.receive_bytes() == frame(1, bcast_payload)
    assert ws_c.receive_bytes() == frame(1, bcast_payload)

    # Full-mesh guest-to-guest unicast: Cara (2) -> Bob (1), Alice (0) does NOT get it
    guest_payload = b"\x00\x50\xf2\x00\x00\x01" + b"\x00\x50\xf2\x00\x00\x02" + b"\x08\x00JOIN_GAME"
    ws_c.send_bytes(frame(1, guest_payload))
    assert ws_b.receive_bytes() == frame(2, guest_payload)

    # Ping/pong preserves client timestamp for RTT measurement and proves Alice's queue had no leaked frame
    ws_a.send_json({"t": "ping", "ts": 123.45})
    pong = ws_a.receive_json()
    assert pong == {"t": "pong", "ts": 123.45}

    # Max Xbox Ethernet frame (1,514 B) passes cleanly
    max_eth = b"E" * 1514
    ws_a.send_bytes(frame(2, max_eth))
    assert ws_c.receive_bytes() == frame(0, max_eth)

    # Oversized frame (> 1,516 B) closes sender with 4413
    ws_c.send_bytes(frame(0, b"Z" * (MAX_DATAGRAM_BYTES + 1)))
    with pytest.raises(WebSocketDisconnect) as exc:
        ws_c.receive_bytes()
    assert exc.value.code == 4413
    assert expect(ws_a, "left")["peer_id"] == 2
    assert expect(ws_b, "left")["peer_id"] == 2


def test_relay_kick_and_host_close_disconnect_sockets(syslink):
    env = syslink()
    code = env.as_user("alice").post("/arcade/syslink/rooms", json={}).json()["code"]
    t_alice = env.as_user("alice").get(f"/arcade/syslink/rooms/{code}").json()["relay"]["ticket"]
    t_bob = env.as_user("bob").get(f"/arcade/syslink/rooms/{code}").json()["relay"]["ticket"]

    ws_a = connect(env, t_alice)
    expect(ws_a, "hello")
    ws_b = connect(env, t_bob)
    expect(ws_b, "hello")
    expect(ws_a, "joined")

    # Kick Bob -> Bob receives closed + 4403
    env.as_user("alice").post(f"/arcade/syslink/rooms/{code}/kick", json={"user_id": "bob", "ban": False})
    assert expect(ws_b, "closed")["reason"] == "kicked"
    with pytest.raises(WebSocketDisconnect) as kicked_exc:
        ws_b.receive_json()
    assert kicked_exc.value.code == 4403

    # Host closes room -> Alice receives closed + 4410
    env.as_user("alice").post(f"/arcade/syslink/rooms/{code}/close")
    assert expect(ws_a, "closed")["reason"] == "closed_by_host"
    with pytest.raises(WebSocketDisconnect) as closed_exc:
        ws_a.receive_json()
    assert closed_exc.value.code == 4410


def test_relay_rejects_bad_ticket_and_cross_room_ticket(syslink):
    env = syslink()
    code = env.as_user("alice").post("/arcade/syslink/rooms", json={}).json()["code"]
    wrong_ticket = issue_relay_ticket("ts2-other99", "alice")["ticket"]

    with env.client.websocket_connect(f"/arcade/syslink/relay/{code}") as ws:
        ws.send_json({"t": "hello", "ticket": wrong_ticket})
        with pytest.raises(WebSocketDisconnect) as exc:
            ws.receive_json()
        assert exc.value.code == 4401


def test_host_grace_sweep_closes_abandoned_room(syslink):
    now = [1000.0]
    hub = SyslinkRoomHub(max_rooms=4, host_grace_s=10.0, member_stale_s=20.0, clock=lambda: now[0])
    env = syslink(hub=hub)
    code = env.as_user("alice").post("/arcade/syslink/rooms", json={}).json()["code"]
    assert len(env.as_user("alice").get("/arcade/syslink/rooms").json()["rooms"]) == 1
    now[0] += 15.0
    assert env.as_user("alice").get("/arcade/syslink/rooms").json()["rooms"] == []
    assert env.as_user("alice").get(f"/arcade/syslink/rooms/{code}").status_code == 404


def test_relay_records_cozy_link_telemetry_and_flags_release_mismatch(syslink):
    env = syslink()
    code = env.as_user("alice").post("/arcade/syslink/rooms", json={"region": "usa"}).json()["code"]
    t_alice = env.as_user("alice").get(f"/arcade/syslink/rooms/{code}").json()["relay"]["ticket"]
    t_bob = env.as_user("bob").get(f"/arcade/syslink/rooms/{code}").json()["relay"]["ticket"]

    ws_a = connect(env, t_alice)
    expect(ws_a, "hello")
    ws_b = connect(env, t_bob, build="v0.5.1")
    expect(ws_b, "hello")
    assert expect(ws_b, "warning")["code"] == "release_mismatch"

    ws_a.send_json({"t": "telemetry", "rtt_ms": 42.34, "max_frame_bytes": 9999, "tx_frames": 10, "rx_frames": 7, "mac_count": 1})
    ws_a.send_json({"t": "telemetry", "rtt_ms": float("nan")})
    assert expect(ws_a, "error")["code"] == "invalid_telemetry"
    ws_a.send_json({"t": "ping", "ts": 1.0})
    expect(ws_a, "pong")

    members = {m["user_id"]: m for m in env.as_user("alice").get(f"/arcade/syslink/rooms/{code}").json()["members"]}
    assert members["alice"]["rtt_ms"] == 42.3
    assert members["alice"]["max_frame_bytes"] == MAX_DATAGRAM_BYTES
    assert (members["alice"]["tx_frames"], members["alice"]["rx_frames"], members["alice"]["mac_count"]) == (10, 7, 1)
    assert members["alice"]["release_mismatch"] is False
    assert members["bob"]["release_mismatch"] is True
    assert members["bob"]["rtt_ms"] is None


def test_private_room_is_unlisted_but_joinable_by_code(syslink):
    env = syslink()
    code = env.as_user("alice").post("/arcade/syslink/rooms", json={"is_private": True}).json()["code"]

    assert [r["code"] for r in env.as_user("alice").get("/arcade/syslink/rooms").json()["rooms"]] == [code]
    assert env.as_user("bob").get("/arcade/syslink/rooms").json()["rooms"] == []

    joined = env.as_user("bob").get(f"/arcade/syslink/rooms/{code}")
    assert joined.status_code == 200
    assert joined.json()["is_private"] is True
    assert [r["code"] for r in env.as_user("bob").get("/arcade/syslink/rooms").json()["rooms"]] == [code]
    assert env.as_user("cara").get("/arcade/syslink/rooms").json()["rooms"] == []
