import asyncio
import json
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from arcade.bo1_relay import (
    Bo1Peer,
    Bo1Relay,
    Bo1RelayLimits,
    decode_frame,
    encode_frame,
    router as relay_router,
)
from arcade.bo1_rooms import (
    BROADCAST_IP,
    FRAME_HEADER_BYTES,
    MAPS,
    MAX_DATAGRAM_BYTES,
    MP_GAMETYPES,
    ROOM_CODE_RE,
    SUBNET_BROADCAST_IP,
    Bo1RelaySeat,
    Bo1RoomHub,
    Bo1Settings,
    _store,
    ip_from_octet,
    ip_text,
    issue_bo1_relay_ticket,
    verify_bo1_relay_ticket,
)
from arcade.bo1_rooms import router as rooms_router
from arcade.origin import PLAYER_PATH
from arcade.routes import current_user
from tests.routed_app import routed_app


class Names:
    def display_name(self, user_id):
        known = {
            "alice": "Mason",
            "bob": "Woods",
            "cara": "Bowman",
            "dan": "Hudson",
            "eve": "Reznov",
        }
        return known.get(user_id, f"Operator-{user_id}")


@pytest.fixture
def bo1():
    clients = []

    def make(hub: Bo1RoomHub | None = None, limits: Bo1RelayLimits | None = None):
        hub = hub or Bo1RoomHub(max_rooms=8)
        relay = Bo1Relay(hub, limits=limits)
        app = routed_app((rooms_router, "/arcade"), (relay_router, "/arcade"))
        app.state.arcade_bo1_rooms = hub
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

        return SimpleNamespace(hub=hub, relay=relay, client=client, as_user=as_user)

    yield make
    for client in clients:
        for ws in client.sockets:
            with suppress(Exception):
                ws.__exit__(None, None, None)
        client.__exit__(None, None, None)


def connect_bo1(env, code: str, ticket: str):
    ctx = env.client.websocket_connect(f"/arcade/bo1/relay/{code}?ticket={ticket}")
    socket = ctx.__enter__()
    env.client.sockets.append(ctx)
    hello = socket.receive_json()
    return ctx, socket, hello


def test_bo1_meta_and_player_origin_guard(bo1, monkeypatch):
    monkeypatch.setenv("BO1_CLIENT_URL", "https://bo1.cozycommons.dev/")
    monkeypatch.setenv("BO1_MP_CLIENT_URL", "https://bo1.cozycommons.dev/mp/")
    env = bo1()
    meta = env.as_user("alice").get("/arcade/bo1/meta").json()
    assert meta["game"] == "bo1"
    assert meta["subnet"] == "10.36.0.0/24"
    assert meta["frame_header_bytes"] == 12
    assert meta["max_datagram_bytes"] == MAX_DATAGRAM_BYTES
    modes = {m["id"]: m for m in meta["modes"]}
    assert [m["id"] for m in meta["maps"] if m["mode"] == "zm"] == ["zombie_theater", "zombie_pentagon", "zombietron"]
    assert modes["zm"]["max_players"] == 4
    assert modes["mp"]["max_players"] == 18
    assert meta["client_url"] == "https://bo1.cozycommons.dev/"
    assert meta["prestige"] is True
    assert meta["client_urls"] == {
        "zm": "https://bo1.cozycommons.dev/",
        "mp": "https://bo1.cozycommons.dev/mp/",
    }
    assert PLAYER_PATH.match("/arcade/bo1/relay/zm-a1b2c3")
    assert PLAYER_PATH.match("/arcade/bo1/relay/mp-123456")
    assert not PLAYER_PATH.match("/arcade/bo1/rooms")


def test_bo1_zm_room_lifecycle_and_4_player_cap(bo1):
    env = bo1()
    alice = env.as_user("alice")

    # Rejects invalid mode, cross-mode map, a map the library lacks, or max_players above 4 for Zombies.
    assert alice.post("/arcade/bo1/rooms", json={"mode": "campaign"}).status_code == 400
    assert alice.post("/arcade/bo1/rooms", json={"mode": "zm", "map": "mp_nuked"}).status_code == 400
    assert alice.post("/arcade/bo1/rooms", json={"mode": "zm", "map": "zombie_moon"}).status_code == 400
    assert alice.post("/arcade/bo1/rooms", json={"mode": "zm", "max_players": 5}).status_code == 400

    created = alice.post("/arcade/bo1/rooms", json={"mode": "zm"})
    assert created.status_code == 200
    room = created.json()
    code = room["code"]
    assert ROOM_CODE_RE.fullmatch(code)
    assert code.startswith("zm-")
    assert room["mode"] == "zm"
    assert room["max_players"] == 4
    assert room["settings"]["map"] == "zombie_theater"
    assert room["settings"]["gametype"] == "zclassic"
    assert room["member_count"] == 1 and room["peer_count"] == 0

    # Same user cannot host two BO1 rooms at once.
    assert alice.post("/arcade/bo1/rooms", json={"mode": "mp"}).status_code == 409

    # Up to 4 players total (alice + bob + cara + dan) can join.
    for uid in ("bob", "cara", "dan"):
        joined = env.as_user(uid).get(f"/arcade/bo1/rooms/{code}")
        assert joined.status_code == 200
        payload = joined.json()
        assert payload["relay"]["base_url"].endswith(f"/arcade/bo1/relay/{code}")
        assert f"/arcade/bo1/relay/{code}?ticket=" in payload["relay"]["url"]
        assert verify_bo1_relay_ticket(payload["relay"]["ticket"])["user_id"] == uid

    # 5th player is rejected with 409 (room full at 4).
    assert env.as_user("eve").get(f"/arcade/bo1/rooms/{code}").status_code == 409

    # Ready, kick, ban, leave, start, close controls.
    assert env.as_user("bob").post(f"/arcade/bo1/rooms/{code}/ready", json={"ready": True}).json()["members"][1]["ready"]
    assert env.as_user("bob").patch(f"/arcade/bo1/rooms/{code}", json={"map": "zombie_pentagon"}).status_code == 403
    assert env.as_user("alice").patch(f"/arcade/bo1/rooms/{code}", json={"map": "zombie_pentagon"}).json()["settings"]["map"] == "zombie_pentagon"

    kicked = env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/kick", json={"user_id": "dan", "ban": True})
    assert kicked.status_code == 200 and kicked.json()["member_count"] == 3
    assert env.as_user("dan").get(f"/arcade/bo1/rooms/{code}").status_code == 403
    # Eve can now take the 4th seat.
    assert env.as_user("eve").get(f"/arcade/bo1/rooms/{code}").status_code == 200

    assert env.as_user("eve").post(f"/arcade/bo1/rooms/{code}/leave").json() == {"left": True, "closed": False}
    started = env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/start").json()
    assert started["status"] == "in_progress" and started["match_seq"] == 1

    assert env.as_user("bob").post(f"/arcade/bo1/rooms/{code}/close").status_code == 403
    assert env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/close").json() == {"closed": True}
    assert env.as_user("bob").get(f"/arcade/bo1/rooms/{code}").status_code == 404


def test_bo1_solo_game_is_not_offered_to_others(bo1):
    env = bo1()
    code = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "zm"}).json()["code"]

    def listed(user):
        return [room["code"] for room in env.as_user(user).get("/arcade/bo1/rooms").json()["rooms"]]

    assert listed("bob") == [code]
    env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/start?alone=1")
    assert env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/launch").json()["alone"] is True
    assert listed("alice") == [code] and listed("bob") == []
    assert env.as_user("bob").get(f"/arcade/bo1/rooms/{code}").json()["alone"] is True

    # Alice goes back to the lobby while the game still loads, and opens the room to friends.
    assert env.as_user("alice").patch(f"/arcade/bo1/rooms/{code}", json={"map": "zombie_theater"}).json()["alone"] is False
    assert listed("bob") == [code]

    env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/start?alone=1")
    env.hub.relay_attach(code, "alice")
    assert env.as_user("alice").patch(f"/arcade/bo1/rooms/{code}", json={"map": "zombie_pentagon"}).json()["alone"] is True
    env.hub.relay_detach(code, "alice")
    assert env.as_user("bob").get(f"/arcade/bo1/rooms/{code}").json()["alone"] is False
    assert listed("carol") == [code]

    env.hub.relay_attach(code, "alice")
    assert env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/start").json()["alone"] is False
    assert listed("carol") == [code]


def test_bo1_solo_game_the_host_left_before_it_connected_opens_when_they_change_the_match(bo1):
    env = bo1()
    code = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "zm"}).json()["code"]
    env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/start?alone=1")
    assert env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/launch").json()["alone"] is True

    changed = env.as_user("alice").patch(f"/arcade/bo1/rooms/{code}", json={"mode": "zm", "map": "zombie_theater"})

    assert changed.json()["alone"] is False
    assert [room["code"] for room in env.as_user("bob").get("/arcade/bo1/rooms").json()["rooms"]] == [code]


def test_bo1_kicked_player_comes_back_only_by_asking_after_a_cooldown(bo1):
    now = [1000.0]
    env = bo1(Bo1RoomHub(max_rooms=8, clock=lambda: now[0]))
    path = f"/arcade/bo1/rooms/{env.as_user('alice').post('/arcade/bo1/rooms', json={'mode': 'mp'}).json()['code']}"
    env.as_user("bob").get(path)
    env.as_user("alice").post(f"{path}/kick", json={"user_id": "bob"})

    polled = env.as_user("bob").get(path)
    assert polled.status_code == 403 and polled.json()["detail"]["code"] == "arcade_room.kicked"
    assert env.as_user("bob").post(f"{path}/join").status_code == 429
    assert env.as_user("alice").get(path).json()["member_count"] == 1

    now[0] += 61
    assert env.as_user("bob").get(path).status_code == 403
    assert env.as_user("bob").post(f"{path}/join").status_code == 200
    assert env.as_user("bob").get(path).json()["member_count"] == 2

    env.as_user("alice").post(f"{path}/kick", json={"user_id": "bob", "ban": True})
    now[0] += 61
    assert env.as_user("bob").post(f"{path}/join").status_code == 403


def test_bo1_peers_are_listed_only_to_room_members(bo1):
    env = bo1()
    code = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "mp"}).json()["code"]
    path = f"/arcade/bo1/rooms/{code}"
    for guest in ("bob", "cara"):
        env.as_user(guest).get(path)
    for member in ("alice", "bob", "cara"):
        env.hub.relay_attach(code, member)

    for member in ("alice", "bob", "cara"):
        listed = env.as_user(member).get(f"{path}/peers")
        assert listed.status_code == 200
        assert [peer["user_id"] for peer in listed.json()["peers"]] == ["alice", "bob", "cara"]

    env.as_user("alice").post(f"{path}/kick", json={"user_id": "bob"})
    env.as_user("alice").post(f"{path}/kick", json={"user_id": "cara", "ban": True})
    room = env.hub.rooms[code]
    assert "bob" in room.kicked and "cara" in room.banned

    unused = "mp-000000" if code != "mp-000000" else "mp-000001"
    missing = env.as_user("alice").get(f"/arcade/bo1/rooms/{unused}/peers")
    assert missing.status_code == 404
    assert missing.json() == {"detail": "Black Ops 1 room not found or closed."}
    for user in ("dan", "bob", "cara"):
        refused = env.as_user(user).get(f"{path}/peers")
        assert (refused.status_code, refused.content, refused.headers) == (404, missing.content, missing.headers)

    assert list(room.members) == ["alice"]
    remaining = env.as_user("alice").get(f"{path}/peers")
    assert [peer["user_id"] for peer in remaining.json()["peers"]] == ["alice"]


def test_bo1_mp_room_18_player_cap_and_mode_filtering(bo1):
    env = bo1()
    zm = env.as_user("host-zm").post("/arcade/bo1/rooms", json={"mode": "zm"}).json()
    mp = env.as_user("host-mp").post("/arcade/bo1/rooms", json={"mode": "mp", "map": "mp_firingrange", "gametype": "dom"}).json()
    assert mp["max_players"] == 18
    assert mp["settings"]["map"] == "mp_firingrange"
    assert mp["settings"]["gametype"] == "dom"

    # Filter list by mode.
    all_rooms = env.as_user("alice").get("/arcade/bo1/rooms").json()["rooms"]
    assert {r["code"] for r in all_rooms} == {zm["code"], mp["code"]}
    assert [r["code"] for r in env.as_user("alice").get("/arcade/bo1/rooms?mode=zm").json()["rooms"]] == [zm["code"]]
    assert [r["code"] for r in env.as_user("alice").get("/arcade/bo1/rooms?mode=mp").json()["rooms"]] == [mp["code"]]

    # Join 17 more players to hit the 18-player cap.
    for idx in range(1, 18):
        resp = env.as_user(f"mp-p{idx}").get(f"/arcade/bo1/rooms/{mp['code']}")
        assert resp.status_code == 200
        assert resp.json()["member_count"] == idx + 1

    # 19th player is rejected with 409.
    assert env.as_user("mp-overflow").get(f"/arcade/bo1/rooms/{mp['code']}").status_code == 409

    # Cannot switch an 18-player MP room down to 4-player ZM while players are present.
    assert env.as_user("host-mp").patch(f"/arcade/bo1/rooms/{mp['code']}", json={"mode": "zm"}).status_code == 409


def test_bo1_bots_are_a_multiplayer_setting(bo1):
    env = bo1()
    host = env.as_user("host")
    room = host.post("/arcade/bo1/rooms", json={"mode": "mp", "bots": 0, "bot_difficulty": "hard"}).json()
    path = f"/arcade/bo1/rooms/{room['code']}"
    assert (room["settings"]["bots"], room["settings"]["bot_difficulty_label"]) == (0, "Hardened")

    assert host.patch(path, json={"bots": 9}).json()["settings"]["bots"] == 9
    assert host.patch(path, json={"map": "mp_villa", "gametype": "koth"}).json()["settings"]["bots"] == 9
    assert host.patch(path, json={"bots": 0}).json()["settings"]["bots"] == 0
    assert host.patch(path, json={"bot_difficulty": "impossible"}).status_code == 400
    assert host.patch(path, json={"bots": 18}).status_code == 422
    assert host.patch(path, json={"mode": "zm"}).json()["settings"]["bots"] == 0
    assert host.patch(path, json={"bots": 3}).status_code == 400
    assert host.post("/arcade/bo1/rooms", json={"mode": "zm", "bots": 2}).status_code == 400


def test_bo1_room_state_follows_host_updates_via_relay_ticket(bo1):
    env = bo1()
    created = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "mp", "map": "mp_nuked", "gametype": "tdm", "bots": 6}).json()
    code = created["code"]
    assert created["settings_seq"] == 0

    alice_ticket = env.as_user("alice").get(f"/arcade/bo1/rooms/{code}").json()["relay"]["ticket"]
    bob_ticket = env.as_user("bob").get(f"/arcade/bo1/rooms/{code}").json()["relay"]["ticket"]
    wrong_ticket = issue_bo1_relay_ticket("mp-000000", "alice")["ticket"]
    outsider_ticket = issue_bo1_relay_ticket(code, "dan")["ticket"]

    # Missing, malformed, or wrong-room tickets fail with 401; non-members get 404.
    assert env.client.get(f"/arcade/bo1/rooms/{code}/state").status_code == 401
    assert env.client.get(f"/arcade/bo1/rooms/{code}/state", headers={"X-Bo1-Relay-Ticket": wrong_ticket}).status_code == 401
    assert env.client.get(f"/arcade/bo1/rooms/{code}/state", headers={"X-Bo1-Relay-Ticket": outsider_ticket}).status_code == 404

    # Both host and guest can read live room state.
    bob_state = env.client.get(f"/arcade/bo1/rooms/{code}/state", headers={"X-Bo1-Relay-Ticket": bob_ticket})
    assert bob_state.status_code == 200
    assert bob_state.headers["cache-control"] == "private, no-store"
    assert bob_state.json()["settings"]["map"] == "mp_nuked"
    assert bob_state.json()["is_host"] is False
    assert bob_state.json()["settings_seq"] == 0

    # Guests cannot patch room state; host can update map/gametype/bots via ticket or lobby PATCH.
    assert env.client.patch(
        f"/arcade/bo1/rooms/{code}/state",
        headers={"X-Bo1-Relay-Ticket": bob_ticket},
        json={"map": "mp_firingrange"},
    ).status_code == 403

    patched = env.client.patch(
        f"/arcade/bo1/rooms/{code}/state",
        headers={"X-Bo1-Relay-Ticket": alice_ticket},
        json={"map": "mp_firingrange", "gametype": "dom", "bots": 0},
    )
    assert patched.status_code == 200
    assert patched.json()["settings_seq"] == 1
    assert patched.json()["settings"]["map"] == "mp_firingrange"
    assert patched.json()["settings"]["gametype"] == "dom"
    assert patched.json()["settings"]["bots"] == 0

    # Guest poll immediately sees the host's updated map/mode.
    bob_next = env.client.get(f"/arcade/bo1/rooms/{code}/state", headers={"X-Bo1-Relay-Ticket": bob_ticket}).json()
    assert bob_next["settings_seq"] == 1
    assert bob_next["settings"]["map"] == "mp_firingrange"
    assert bob_next["settings"]["gametype"] == "dom"
    assert bob_next["settings"]["bots"] == 0


def test_bo1_relay_auth_rejects_missing_invalid_or_foreign_tickets(bo1):
    env = bo1()
    code = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "zm"}).json()["code"]

    # Bad room code format closes with 4404 before accept.
    with pytest.raises(WebSocketDisconnect) as bad_code:
        with env.client.websocket_connect("/arcade/bo1/relay/BAD_CODE!"):
            pass
    assert bad_code.value.code == 4404

    # Missing, malformed, or wrong-room ticket closes with 4401.
    wrong_room_ticket = issue_bo1_relay_ticket("zm-ffffff", "alice")["ticket"]
    for url in (
        f"/arcade/bo1/relay/{code}",
        f"/arcade/bo1/relay/{code}?ticket=br.bogus.sig",
        f"/arcade/bo1/relay/{code}?ticket={wrong_room_ticket}",
    ):
        with env.client.websocket_connect(url) as ws:
            with pytest.raises(WebSocketDisconnect) as closed:
                ws.receive_json()
            assert closed.value.code == 4401

    # Valid ticket for a user not in the room closes with 4404.
    outsider = issue_bo1_relay_ticket(code, "mallory")["ticket"]
    with env.client.websocket_connect(f"/arcade/bo1/relay/{code}?ticket={outsider}") as ws:
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_json()
        assert closed.value.code == 4404


def test_bo1_relay_12_byte_wire_protocol_ip_assignment_broadcast_unicast_and_octet_reuse(bo1):
    env = bo1()
    code = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "zm"}).json()["code"]
    tickets = {}
    for uid in ("alice", "bob", "cara", "dan"):
        tickets[uid] = env.as_user(uid).get(f"/arcade/bo1/rooms/{code}").json()["relay"]["ticket"]

    # Connect 4 peers -> verify exact IP assignment 10.36.0.1 .. 10.36.0.4 and hello JSON format.
    ctx1, ws1, h1 = connect_bo1(env, code, tickets["alice"])
    ctx2, ws2, h2 = connect_bo1(env, code, tickets["bob"])
    ctx3, ws3, h3 = connect_bo1(env, code, tickets["cara"])
    ctx4, ws4, h4 = connect_bo1(env, code, tickets["dan"])

    assert h1 == {"type": "hello", "ip": "10.36.0.1", "room": code, "peers": 1}
    assert h2 == {"type": "hello", "ip": "10.36.0.2", "room": code, "peers": 2}
    assert h3 == {"type": "hello", "ip": "10.36.0.3", "room": code, "peers": 3}
    assert h4 == {"type": "hello", "ip": "10.36.0.4", "room": code, "peers": 4}

    # Live room peer count API reflects all 4 connected peers and their 10.36.0.x IPs.
    peers_api = env.as_user("alice").get(f"/arcade/bo1/rooms/{code}/peers").json()
    assert peers_api["peer_count"] == 4
    assert peers_api["member_count"] == 4
    assert [p["ip"] for p in peers_api["peers"]] == ["10.36.0.1", "10.36.0.2", "10.36.0.3", "10.36.0.4"]

    # Broadcast 255.255.255.255:1000 fan-out to all OTHER peers, stamping sender src_ip over spoofed src_ip.
    payload = b"\xff\xff\xff\xffgetinfo bo1-zm-lobby"
    spoofed_bcast = encode_frame(0xDEADBEEF, BROADCAST_IP, 1000, 1000, payload)
    ws1.send_bytes(spoofed_bcast)

    expected_bcast = encode_frame(ip_from_octet(1), BROADCAST_IP, 1000, 1000, payload)
    assert ws2.receive_bytes() == expected_bcast
    assert ws3.receive_bytes() == expected_bcast
    assert ws4.receive_bytes() == expected_bcast

    # Subnet broadcast (10.36.0.255:1000) also fans out to all other peers.
    sub_bcast = encode_frame(0, SUBNET_BROADCAST_IP, 3074, 1000, b"subnet-beacon")
    ws4.send_bytes(sub_bcast)
    expected_sub = encode_frame(ip_from_octet(4), SUBNET_BROADCAST_IP, 3074, 1000, b"subnet-beacon")
    assert ws1.receive_bytes() == expected_sub
    assert ws2.receive_bytes() == expected_sub
    assert ws3.receive_bytes() == expected_sub

    # Unicast routing: peer 2 -> peer 4 on port 3074, with spoofed src_ip rewritten to 10.36.0.2.
    unicast = encode_frame(ip_from_octet(1), ip_from_octet(4), 49152, 3074, b"snapshot-frame")
    ws2.send_bytes(unicast)
    delivered = ws4.receive_bytes()
    assert delivered == encode_frame(ip_from_octet(2), ip_from_octet(4), 49152, 3074, b"snapshot-frame")
    assert decode_frame(delivered) == (ip_from_octet(2), ip_from_octet(4), 49152, 3074, b"snapshot-frame")

    # Zero-byte payload (exact 12-byte frame) is valid and forwarded.
    empty_payload_frame = encode_frame(0, ip_from_octet(1), 3074, 3074, b"")
    assert len(empty_payload_frame) == FRAME_HEADER_BYTES
    ws3.send_bytes(empty_payload_frame)
    assert ws1.receive_bytes() == encode_frame(ip_from_octet(3), ip_from_octet(1), 3074, 3074, b"")

    # Ping text control message returns pong WITHOUT any "ip" key (so cozy_ws_transport.cpp never overwrites own IP).
    ws1.send_json({"type": "ping"})
    pong = ws1.receive_json()
    assert pong == {"type": "pong"}
    assert "ip" not in pong

    # Disconnect peer 2 (10.36.0.2) -> live peer count drops to 3 -> reconnect reuses octet 2 (10.36.0.2)!
    ctx2.__exit__(None, None, None)
    after_drop = env.as_user("alice").get(f"/arcade/bo1/rooms/{code}/peers").json()
    assert after_drop["peer_count"] == 3
    assert [p["ip"] for p in after_drop["peers"]] == ["10.36.0.1", "10.36.0.3", "10.36.0.4"]

    _ctx2b, ws2b, h2b = connect_bo1(env, code, tickets["bob"])
    assert h2b == {"type": "hello", "ip": "10.36.0.2", "room": code, "peers": 4}
    # Verify traffic routes to the reconnected peer on 10.36.0.2.
    ws1.send_bytes(encode_frame(0, ip_from_octet(2), 1000, 1000, b"welcome-back"))
    assert ws2b.receive_bytes() == encode_frame(ip_from_octet(1), ip_from_octet(2), 1000, 1000, b"welcome-back")

    assert env.relay.stats["broadcasts"] == 2
    assert env.relay.stats["unicasts"] == 3


def test_bo1_relay_rejects_malformed_short_and_oversized_frames(bo1):
    env = bo1()
    code = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "zm"}).json()["code"]
    alice_ticket = env.as_user("alice").get(f"/arcade/bo1/rooms/{code}").json()["relay"]["ticket"]
    bob_ticket = env.as_user("bob").get(f"/arcade/bo1/rooms/{code}").json()["relay"]["ticket"]

    # Short frames (0 bytes and 11 bytes) close with 4400.
    for bad_frame in (b"", b"\x00" * 11):
        _ctx, ws, _hello = connect_bo1(env, code, bob_ticket)
        ws.send_bytes(bad_frame)
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_bytes()
        assert closed.value.code == 4400
    assert env.relay.stats["rejected_short"] == 2

    # Oversized datagram (> MAX_DATAGRAM_BYTES payload) closes with 4413.
    _ctx, ws, _hello = connect_bo1(env, code, bob_ticket)
    ws.send_bytes(encode_frame(0, BROADCAST_IP, 1000, 1000, b"x" * (MAX_DATAGRAM_BYTES + 1)))
    with pytest.raises(WebSocketDisconnect) as closed:
        ws.receive_bytes()
    assert closed.value.code == 4413
    assert env.relay.stats["rejected_oversized"] == 1

    # Invalid JSON text frame closes with 4400.
    _ctx, ws, _hello = connect_bo1(env, code, alice_ticket)
    ws.send_text("not-valid-json")
    with pytest.raises(WebSocketDisconnect) as closed:
        ws.receive_text()
    assert closed.value.code == 4400


def test_bo1_room_expiry_and_host_grace_cleanup(bo1):
    # 1. Deterministic clock sweep tests for idle expiry, member timeout, and host grace.
    now = {"t": 2000.0}
    hub = Bo1RoomHub(max_rooms=2, host_grace_s=30.0, member_stale_s=45.0, room_idle_ttl_s=600.0, clock=lambda: now["t"])
    code = hub.create(user_id="alice", name="Mason", settings=Bo1Settings())["code"]
    hub.create(user_id="bob", name="Woods", settings=Bo1Settings(mode="mp", map_name="mp_nuked", gametype="tdm", max_players=18))
    with pytest.raises(Exception) as busy:
        hub.create(user_id="cara", name="Bowman", settings=Bo1Settings())
    assert busy.value.status_code == 429

    hub.join(code, user_id="cara", name="Bowman")
    hub.relay_attach(code, "alice")
    now["t"] += 50.0
    hub.sweep()
    # Non-host member cara timed out after 45s while not connected to relay; host alice stays alive.
    assert "cara" not in hub.rooms[code].members
    assert code in hub.rooms

    hub.relay_detach(code, "alice")
    now["t"] += 29.0
    hub.sweep()
    assert code in hub.rooms
    now["t"] += 2.0
    hub.sweep()
    assert code not in hub.rooms

    # 2. Live WebSocket host grace teardown notifies connected guests and cleans up room state.
    env = bo1(Bo1RoomHub(max_rooms=4))
    room_code = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "zm"}).json()["code"]
    alice_ticket = env.as_user("alice").get(f"/arcade/bo1/rooms/{room_code}").json()["relay"]["ticket"]
    bob_ticket = env.as_user("bob").get(f"/arcade/bo1/rooms/{room_code}").json()["relay"]["ticket"]

    host_ctx, _host_ws, h_host = connect_bo1(env, room_code, alice_ticket)
    assert h_host["ip"] == "10.36.0.1"
    _bob_ctx, bob_ws, h_bob = connect_bo1(env, room_code, bob_ticket)
    assert h_bob["ip"] == "10.36.0.2"

    # Only shorten the disconnect timer once both sockets are attached.
    env.hub.host_grace_s = 0.15
    host_ctx.__exit__(None, None, None)
    closed_msg = bob_ws.receive_json()
    assert closed_msg == {"type": "closed", "reason": "host_left"}
    assert "ip" not in closed_msg
    with pytest.raises(WebSocketDisconnect) as closed:
        bob_ws.receive_bytes()
    assert closed.value.code == 4410
    assert room_code not in env.hub.rooms
    assert room_code not in env.relay.rooms
    assert room_code not in env.relay.rooms_by_ip


@pytest.mark.asyncio
async def test_bo1_relay_keeps_a_host_that_plays_only_bots_alive_with_pings():
    class PingWebSocket:
        def __init__(self):
            self.incoming: asyncio.Queue[dict] = asyncio.Queue()
            self.sent_text: asyncio.Queue[str] = asyncio.Queue()
            self.closed: tuple[int, str] | None = None

        async def receive(self) -> dict:
            return await self.incoming.get()

        async def send_text(self, text: str) -> None:
            await self.sent_text.put(text)

        async def send_bytes(self, data: bytes) -> None:
            pass

        async def close(self, code: int = 1000, reason: str = "") -> None:
            self.closed = (code, reason)

    hub = Bo1RoomHub(max_rooms=1)
    code = hub.create(user_id="host", name="Mason", settings=Bo1Settings())["code"]
    ws = PingWebSocket()
    ws.query_params = {"ticket": issue_bo1_relay_ticket(code, "host")["ticket"]}
    relay = Bo1Relay(hub, limits=Bo1RelayLimits(idle_s=0.12))
    task = asyncio.create_task(relay.serve(ws, code))
    assert json.loads(await asyncio.wait_for(ws.sent_text.get(), timeout=1.0))["type"] == "hello"

    # Periodic keepalive pings keep a silent bot-match host alive past multiple idle_s windows.
    for _ in range(3):
        await asyncio.sleep(0.06)
        await ws.incoming.put({"type": "websocket.receive", "text": '{"type":"ping"}'})
        assert json.loads(await asyncio.wait_for(ws.sent_text.get(), timeout=1.0)) == {"type": "pong"}
    assert ws.closed is None and not task.done()

    await ws.incoming.put({"type": "websocket.disconnect", "code": 1000})
    await asyncio.wait_for(task, timeout=1.0)


@pytest.mark.asyncio
async def test_bo1_relay_async_concurrent_fanout_and_clean_disconnect():
    """Direct async WebSocket integration test verifying concurrent 12-byte relay fan-out & teardown."""

    class FakeAsyncWebSocket:
        def __init__(self, ticket: str):
            self.query_params = {"ticket": ticket}
            self.incoming: asyncio.Queue[dict] = asyncio.Queue()
            self.sent_text: asyncio.Queue[str] = asyncio.Queue()
            self.sent_bytes: asyncio.Queue[bytes] = asyncio.Queue()
            self.closed: tuple[int, str] | None = None

        async def receive(self) -> dict:
            return await self.incoming.get()

        async def send_text(self, text: str) -> None:
            await self.sent_text.put(text)

        async def send_bytes(self, data: bytes) -> None:
            await self.sent_bytes.put(data)

        async def close(self, code: int = 1000, reason: str = "") -> None:
            self.closed = (code, reason)

        async def disconnect(self) -> None:
            await self.incoming.put({"type": "websocket.disconnect", "code": 1000})

    hub = Bo1RoomHub(max_rooms=4)
    relay = Bo1Relay(hub)
    code = hub.create(user_id="p1", name="P1", settings=Bo1Settings(mode="zm"))["code"]
    hub.join(code, user_id="p2", name="P2")
    hub.join(code, user_id="p3", name="P3")

    sockets = {
        uid: FakeAsyncWebSocket(issue_bo1_relay_ticket(code, uid)["ticket"])
        for uid in ("p1", "p2", "p3")
    }
    tasks = {}
    hellos = {}
    for uid, ws in sockets.items():
        tasks[uid] = asyncio.create_task(relay.serve(ws, code))
        hellos[uid] = json.loads(await asyncio.wait_for(ws.sent_text.get(), timeout=2.0))

    assert [hellos["p1"]["ip"], hellos["p2"]["ip"], hellos["p3"]["ip"]] == [
        "10.36.0.1", "10.36.0.2", "10.36.0.3",
    ]
    assert relay.peer_count(code) == 3

    # Broadcast from p1 reaches p2 and p3 concurrently, not p1.
    raw = encode_frame(0, BROADCAST_IP, 1000, 1000, b"async-syslink-ping")
    await sockets["p1"].incoming.put({"type": "websocket.receive", "bytes": raw})
    got_p2 = await asyncio.wait_for(sockets["p2"].sent_bytes.get(), timeout=2.0)
    got_p3 = await asyncio.wait_for(sockets["p3"].sent_bytes.get(), timeout=2.0)
    expected = encode_frame(ip_from_octet(1), BROADCAST_IP, 1000, 1000, b"async-syslink-ping")
    assert got_p2 == expected and got_p3 == expected
    assert sockets["p1"].sent_bytes.empty()

    # Cleanly disconnect p2 and confirm octet 2 is freed immediately.
    await sockets["p2"].disconnect()
    await asyncio.wait_for(tasks["p2"], timeout=2.0)
    assert relay.peer_count(code) == 2

    # Reconnect p2 and confirm it reclaims 10.36.0.2.
    ws_p2_re = FakeAsyncWebSocket(issue_bo1_relay_ticket(code, "p2")["ticket"])
    t_p2_re = asyncio.create_task(relay.serve(ws_p2_re, code))
    re_hello = json.loads(await asyncio.wait_for(ws_p2_re.sent_text.get(), timeout=2.0))
    assert re_hello["ip"] == "10.36.0.2" and re_hello["peers"] == 3

    # Shut down remaining peers cleanly.
    await sockets["p1"].disconnect()
    await ws_p2_re.disconnect()
    await sockets["p3"].disconnect()
    await asyncio.wait_for(asyncio.gather(tasks["p1"], t_p2_re, tasks["p3"]), timeout=2.0)
    assert relay.peer_count(code) == 0
    assert code not in relay.rooms


def test_bo1_peer_backpressure_and_rate_limit():
    seat = Bo1RelaySeat(user_id="bob", ip=ip_from_octet(2), ip_text=ip_text(ip_from_octet(2)), is_host=False, name="Woods", max_players=4)
    limits = Bo1RelayLimits(queue=4, max_datagrams_per_sec=10.0, datagram_burst=3.0)
    peer = Bo1Peer(websocket=None, code="zm-123456", seat=seat, limits=limits)

    for i in range(6):
        peer.send_datagram(encode_frame(ip_from_octet(1), seat.ip, 1000, 1000, i.to_bytes(2, "big")))
    assert len(peer.datagrams) == 4
    assert peer.dropped == 2
    assert decode_frame(peer.datagrams[0])[4] == (2).to_bytes(2, "big")

    t0 = 100.0
    assert peer.allow_datagram(t0) is True
    assert peer.allow_datagram(t0) is True
    assert peer.allow_datagram(t0) is True
    assert peer.allow_datagram(t0) is False
    assert peer.rate_limited == 1
    assert peer.allow_datagram(t0 + 0.15) is True


def test_bo1_relay_answers_pings_but_closes_a_flood(bo1):
    env = bo1(limits=Bo1RelayLimits(controls_per_s=0.0, control_burst=2, max_control_drops=2))
    code = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "zm"}).json()["code"]
    ticket = env.as_user("alice").get(f"/arcade/bo1/rooms/{code}").json()["relay"]["ticket"]
    _ctx, ws, _hello = connect_bo1(env, code, ticket)
    for _ in range(5):
        ws.send_json({"type": "ping"})
    assert ws.receive_json() == {"type": "pong"}
    assert ws.receive_json() == {"type": "pong"}
    with pytest.raises(WebSocketDisconnect) as closed:
        ws.receive_json()
    assert closed.value.code == 4429


def test_bo1_unread_replies_are_bounded():
    seat = Bo1RelaySeat(user_id="bob", ip=ip_from_octet(2), ip_text=ip_text(ip_from_octet(2)), is_host=False, name="Woods", max_players=4)
    peer = Bo1Peer(websocket=None, code="zm-123456", seat=seat, limits=Bo1RelayLimits(control_queue=3))
    for _ in range(3):
        peer.send_control({"type": "pong"})
    assert peer.closing is None
    peer.send_control({"type": "pong"})
    assert peer.closing == (4429, "control queue overflow")
    assert not peer.control


def test_bo1_room_survives_a_background_tab_and_a_slow_first_launch():
    now = {"t": 2000.0}
    hub = Bo1RoomHub(clock=lambda: now["t"])
    code = hub.create(user_id="alice", name="Mason", settings=Bo1Settings())["code"]
    hub.join(code, user_id="cara", name="Bowman")
    now["t"] += 120.0
    hub.sweep()
    assert set(hub.rooms[code].members) == {"alice", "cara"}
    now["t"] += 120.0
    hub.sweep()
    assert code not in hub.rooms


def test_bo1_page_names_every_multiplayer_map():
    page = (Path(__file__).parent.parent / "arcade/bo1_web/board.mjs").read_text(encoding="utf-8")
    for key, entry in MAPS.items():
        if entry.mode == "mp":
            assert f"{key}: '{entry.label}'" in page


def test_bo1_page_names_every_multiplayer_mode():
    page = (Path(__file__).parent.parent / "arcade/bo1_web/board.mjs").read_text(encoding="utf-8")
    for gametype in MP_GAMETYPES:
        assert f"  {gametype}: {{ label: " in page


def test_bo1_room_shows_how_much_of_the_map_each_player_has(bo1):
    env = bo1()
    created = env.as_user("alice").post("/arcade/bo1/rooms", json={"mode": "mp", "map": "mp_nuked"}).json()
    path = f"/arcade/bo1/rooms/{created['code']}"
    env.as_user("bob").get(path)

    def files():
        return {m["user_id"]: m["files"] for m in env.as_user("alice").get(path).json()["members"]}

    def report(user, map_name, percent):
        return env.as_user(user).post(f"{path}/files", json={"map": map_name, "percent": percent}).status_code

    assert files() == {"alice": None, "bob": None}
    assert report("bob", "mp_nuked", 64) == 200
    assert files() == {"alice": None, "bob": 64}
    listed = env.as_user("cara").get("/arcade/bo1/rooms").json()["rooms"][0]["members"]
    assert [m["files"] for m in listed] == [None, None]
    env.as_user("alice").patch(path, json={"map": "mp_villa"})
    assert files()["bob"] is None
    assert report("bob", "mp_villa", 100) == 200
    assert files()["bob"] == 100
    assert report("bob", "mp_villa", None) == 200
    assert files()["bob"] is None
    assert report("cara", "mp_villa", 1) == 403
    assert [report("bob", "mp_villa", percent) for percent in (-1, 101, "all")] == [422, 422, 422]


@pytest.mark.asyncio
async def test_bo1_relay_closes_half_open_idle_peer_after_idle_timeout():
    class HalfOpenWebSocket:
        def __init__(self, ticket: str):
            self.query_params = {"ticket": ticket}
            self.sent_text: asyncio.Queue[str] = asyncio.Queue()
            self.closed: tuple[int, str] | None = None

        async def receive(self) -> dict:
            await asyncio.Future()

        async def send_text(self, text: str) -> None:
            await self.sent_text.put(text)

        async def send_bytes(self, data: bytes) -> None:
            pass

        async def close(self, code: int = 1000, reason: str = "") -> None:
            self.closed = (code, reason)

    hub = Bo1RoomHub(max_rooms=4)
    relay = Bo1Relay(hub, limits=Bo1RelayLimits(idle_s=0.05))
    code = hub.create(user_id="p1", name="P1", settings=Bo1Settings(mode="zm"))["code"]
    ws = HalfOpenWebSocket(issue_bo1_relay_ticket(code, "p1")["ticket"])
    task = asyncio.create_task(relay.serve(ws, code))
    hello = json.loads(await asyncio.wait_for(ws.sent_text.get(), timeout=1.0))
    assert hello["ip"] == "10.36.0.1"
    await asyncio.wait_for(task, timeout=1.0)
    assert ws.closed == (4408, "idle")
    assert relay.peer_count(code) == 0


def test_bo1_shell_keeps_relay_websocket_alive_with_pings():
    shell = (Path(__file__).parent.parent / "arcade/bo1_web/cozy_bo1_shell.html").read_text(encoding="utf-8")
    assert "/arcade/bo1/relay/" in shell
    assert '{"type":"ping"}' in shell


def test_bo1_room_local_players_splitscreen_validation_and_seat_caps(bo1):
    env = bo1()
    alice = env.as_user("alice")

    # Rejects local_players outside 1..4 or exceeding room max_players.
    assert alice.post("/arcade/bo1/rooms", json={"mode": "zm", "local_players": 0}).status_code == 422
    assert alice.post("/arcade/bo1/rooms", json={"mode": "zm", "local_players": 5}).status_code == 422
    assert alice.post("/arcade/bo1/rooms", json={"mode": "zm", "max_players": 2, "local_players": 3}).status_code == 400

    # Host opens 4-player Zombies room with 3 local split-screen players.
    created = alice.post("/arcade/bo1/rooms", json={"mode": "zm", "local_players": 3})
    assert created.status_code == 200
    room = created.json()
    code = room["code"]
    assert room["total_human_players"] == 3
    assert room["members"][0]["local_players"] == 3

    # 1 friend can join (3 + 1 = 4 seats), 2nd friend is rejected with 409.
    bob_join = env.as_user("bob").get(f"/arcade/bo1/rooms/{code}")
    assert bob_join.status_code == 200
    assert bob_join.json()["total_human_players"] == 4
    assert env.as_user("cara").get(f"/arcade/bo1/rooms/{code}").status_code == 409

    # Bob cannot raise local_players to 2 while Alice holds 3 seats (3 + 2 > 4).
    assert env.as_user("bob").post(f"/arcade/bo1/rooms/{code}/ready", json={"local_players": 2}).status_code == 409

    # Alice lowers to 2 local players -> Bob can now take 2 local players (2 + 2 = 4).
    alice_two = env.as_user("alice").post(f"/arcade/bo1/rooms/{code}/ready", json={"local_players": 2})
    assert alice_two.status_code == 200
    assert alice_two.json()["total_human_players"] == 3
    bob_two = env.as_user("bob").post(f"/arcade/bo1/rooms/{code}/ready", json={"local_players": 2})
    assert bob_two.status_code == 200
    assert bob_two.json()["total_human_players"] == 4
    assert {m["user_id"]: m["local_players"] for m in bob_two.json()["members"]} == {"alice": 2, "bob": 2}

    # Host cannot shrink max_players below total_human_players.
    assert env.as_user("alice").patch(f"/arcade/bo1/rooms/{code}", json={"max_players": 3}).status_code == 409
