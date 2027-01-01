"""Rooms and relay: two clients per room, reliable stream, limits, isolation, resume.

The text socket and the framed byte stream for Flash Sockets share one hub.
"""
import base64
import json
import re
import time
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocket, WebSocketDisconnect

from arcade import coop, wire
from commons_account.routes import current_user
from arcade.rooms import Limits, RoomHub, judge, rooms_enabled, launch_keys, room_socket, router, sessions
from tests.routed_app import routed_app

KEY = b"test-package-key"
VECTORS = json.loads((Path(__file__).parents[3] / "arcade-rooms/tests/vectors.json").read_text(encoding="utf-8"))


def test_coop_http_exchanges_match_the_worker(monkeypatch):
    monkeypatch.delenv("CLOUDFLARE_TURN_TOKEN_ID", raising=False)
    app = routed_app((coop.router, "/arcade"))
    created = {}
    with TestClient(app) as client:
        for step in VECTORS["exchanges"]:
            user, method, path = step["user"], step["method"], step["path"]
            if user is None:
                app.dependency_overrides.pop(current_user, None)
            else:
                app.dependency_overrides[current_user] = lambda uid=user: SimpleNamespace(id=uid)
            body = step.get("body")
            if match := re.fullmatch(r"/coop/rooms/([^/]+)/signal(.*)", path):
                code, query = match.groups()
                path = "/coop/signal" + query
                if method == "GET":
                    path += ("&" if "?" in query else "?") + f"room={code}"
                else:
                    body = {**body, "room": code}
            response = client.request(method, "/arcade" + path, json=body)
            assert response.status_code == step["status"], step
            if response.status_code == 204:
                assert not response.content
            if "expect" in step:
                actual = response.json()
                expected = step["expect"]
                if "room" in expected:
                    created_at = actual.pop("created_at")
                    assert type(created_at) is int and abs(created_at - time.time()) <= 5, step
                    created[expected["room"]] = created_at
                elif "rooms" in expected:
                    expected = {"rooms": [dict(room, created_at=created[room["room"]]) for room in expected["rooms"]]}
                assert actual == expected, step


class Sessions:
    """Launch capabilities: token -> session row, as Store.session returns it."""
    def __init__(self):
        self.rows = {f"token-{name}": {"id": f"launch-{name}", "user_id": f"user-{name}"}
                     for name in ("a", "b", "c", "d")}
        # The same player from a reopened page: a new launch session, the same user.
        self.rows["token-b2"] = {"id": "launch-b2", "user_id": "user-b"}
        self.rows["token-g"] = {"id": "launch-g", "user_id": "g.guest"}

    def session(self, token):
        if token == "token-outage":
            raise ConnectionError("database unavailable")
        return self.rows.get(token)


def b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


@pytest.fixture
def make_client():
    clients = []

    def make(hub: RoomHub | None = None):
        app = routed_app((router, "/arcade"))
        app.dependency_overrides[sessions] = Sessions
        app.dependency_overrides[launch_keys] = lambda: [KEY]
        app.state.arcade_rooms = hub
        client = TestClient(app)
        client.__enter__()  # one event loop for every socket, as in the real server
        client.open_sockets = []
        clients.append(client)
        return client

    yield make
    for client in clients:
        for ws in client.open_sockets:  # the portal cannot exit while a socket task runs
            with suppress(Exception):
                ws.__exit__(None, None, None)
        client.__exit__(None, None, None)


def connect(client, name):
    ws = client.websocket_connect("/arcade/rooms/socket")
    socket = ws.__enter__()
    client.open_sockets.append(ws)
    socket.send_json({"t": "hello", "session": f"token-{name}"})
    assert socket.receive_json()["t"] == "hello"
    return socket


def expect(socket, kind):
    """Skip room.state broadcasts until the wanted message type."""
    while True:
        message = socket.receive_json()
        if message["t"] == kind:
            return message
        assert message["t"] == "room.state", message


def pair(client, a="a", b="b"):
    first = connect(client, a)
    first.send_json({"t": "room.create", "id": "op1"})
    created = expect(first, "room.joined")
    second = connect(client, b)
    second.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    joined = expect(second, "room.joined")
    return first, second, created, joined


def quiet(socket):
    """Prove nothing else is queued: the pong must be next after any state broadcasts."""
    socket.send_json({"t": "ping"})
    expect(socket, "pong")


def test_disabled_relay_refuses_handshake(make_client):
    client = make_client(None)
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/arcade/rooms/socket") as socket:
            socket.receive_json()


def test_launch_session_required(make_client):
    client = make_client(RoomHub())
    with client.websocket_connect("/arcade/rooms/socket") as socket:
        socket.send_json({"t": "hello", "session": "commons-bearer"})
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_json()
    assert closed.value.code == 4401


@pytest.mark.asyncio
async def test_session_lookup_failure_closes_as_server_error():
    app = FastAPI()
    app.state.arcade_rooms = RoomHub()
    incoming = iter([
        {"type": "websocket.connect"},
        {"type": "websocket.receive", "text": '{"t":"hello","session":"token-outage"}'},
    ])
    sent = []

    async def receive():
        return next(incoming)

    async def send(message):
        sent.append(message)

    # Observe the close before the app raises. TestClient can close its own streams
    # when the handler fails, before the test thread reads the queued close frame.
    socket = WebSocket({"type": "websocket", "app": app}, receive, send)
    with pytest.raises(ConnectionError, match="database unavailable"):
        await room_socket(socket, Sessions())
    assert [message["type"] for message in sent] == ["websocket.accept", "websocket.close"]
    assert sent[-1]["code"] == 1011


def test_two_clients_play_a_match_and_exchange_a_reliable_stream(make_client):
    client = make_client(RoomHub())
    a, b, created, joined = pair(client)
    assert created["you"] != joined["you"] and joined["sent"] == 0

    a.send_json({"t": "room.ready"})
    b.send_json({"t": "room.ready"})
    start_a, start_b = expect(a, "room.start"), expect(b, "room.start")
    assert start_a == start_b and start_a["match"] == 1
    state = expect(a, "room.state")
    assert [m["ready"] for m in state["members"]] == [False, False]  # ready resets per match

    a.send_json({"t": "room.send", "seq": 1, "data": b64(b"\x01bag-seed")})
    assert expect(a, "ack") == {"t": "ack", "seq": 1}
    message = expect(b, "room.message")
    assert message == {"t": "room.message", "from": created["you"], "seq": 1, "data": b64(b"\x01bag-seed")}

    a.send_json({"t": "room.send", "seq": 1, "data": b64(b"retry")})  # retransmit after a lost ack
    assert expect(a, "ack") == {"t": "ack", "seq": 1}
    a.send_json({"t": "room.send", "seq": 3, "data": b64(b"skipped")})
    assert expect(a, "error")["expected"] == 2
    a.send_json({"t": "room.send", "seq": 2, "data": b64(b"\x02lockdown")})
    expect(a, "ack")
    assert expect(b, "room.message")["seq"] == 2  # the duplicate was never relayed

    b.send_json({"t": "room.send", "snapshot": "board", "data": b64(b"old")})
    b.send_json({"t": "room.send", "snapshot": "board", "data": b64(b"new")})
    assert expect(a, "room.message")["snapshot"] == "board"
    assert expect(a, "room.message")["data"] == b64(b"new")
    quiet(b)


def test_rooms_are_isolated_and_membership_is_checked(make_client):
    client = make_client(RoomHub())
    a, b, first, _ = pair(client, "a", "b")
    c, d, second, _ = pair(client, "c", "d")

    a.send_json({"t": "room.send", "seq": 1, "data": b64(b"for b only")})
    expect(a, "ack")
    assert expect(b, "room.message")["data"] == b64(b"for b only")
    quiet(c)
    quiet(d)

    c.send_json({"t": "room.join", "room": first["room"], "invite": first["invite"]})
    assert expect(c, "error")["code"] == "already_in_room"
    outsider = connect(client, "a")  # a second launch is not yet a member of anything
    outsider.send_json({"t": "room.send", "seq": 1, "data": b64(b"x")})
    assert expect(outsider, "error")["code"] == "not_member"
    outsider.send_json({"t": "room.join", "room": first["room"], "invite": second["invite"]})
    assert expect(outsider, "error")["code"] == "not_found"


def test_room_full_and_payload_and_rate_limits(make_client):
    client = make_client(RoomHub(Limits(payload_bytes=8, burst=20, rate_per_s=0.001)))
    a, b, created, _ = pair(client)
    c = connect(client, "c")
    c.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    assert expect(c, "error")["code"] == "room_full"

    a.send_json({"t": "room.send", "seq": 1, "data": b64(b"123456789")})
    assert expect(a, "error") == {"t": "error", "id": None, "code": "payload_too_large", "limit": 8}
    a.send_json({"t": "room.send", "seq": 1, "data": "not base64!"})
    assert expect(a, "error")["code"] == "bad_request"

    with pytest.raises(WebSocketDisconnect) as closed:
        for _ in range(30):
            a.send_json({"t": "ping"})
        while True:
            a.receive_json()
    assert closed.value.code == 4429


def test_oversized_frame_closes_socket(make_client):
    client = make_client(RoomHub(Limits(frame_bytes=64)))
    socket = connect(client, "a")
    socket.send_text('{"t":"ping","pad":"' + "x" * 100 + '"}')
    with pytest.raises(WebSocketDisconnect) as closed:
        socket.receive_json()
    assert closed.value.code == 4413


def test_reconnect_replays_unacknowledged_messages(make_client):
    client = make_client(RoomHub())
    a, b, created, joined = pair(client)
    a.send_json({"t": "room.send", "seq": 1, "data": b64(b"one")})
    expect(a, "ack")
    expect(b, "room.message")
    b.send_json({"t": "ack", "from": created["you"], "seq": 1})
    b.close()
    assert expect(a, "room.state")["members"][1]["connected"] is False

    a.send_json({"t": "room.send", "seq": 2, "data": b64(b"two")})
    expect(a, "ack")
    a.send_json({"t": "room.send", "snapshot": "board", "data": b64(b"latest")})

    again = connect(client, "b")
    again.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    resumed = expect(again, "room.joined")
    assert resumed["you"] == joined["you"]
    replay = expect(again, "room.message")
    assert (replay["seq"], replay["data"]) == (2, b64(b"two"))  # acknowledged seq 1 is not replayed
    assert expect(again, "room.message")["snapshot"] == "board"
    assert expect(a, "room.state")["members"][1]["connected"] is True


def test_a_long_drop_replays_more_messages_than_a_live_socket_may_queue(make_client):
    client = make_client(RoomHub(Limits(outbox=8, pending_messages=64)))
    a, b, created, joined = pair(client)
    b.close()
    expect(a, "room.state")
    for seq in range(1, 41):
        a.send_json({"t": "room.send", "seq": seq, "data": b64(b"move")})
        expect(a, "ack")
    again = connect(client, "b")
    again.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    assert expect(again, "room.joined")["you"] == joined["you"]
    assert [expect(again, "room.message")["seq"] for _ in range(40)] == list(range(1, 41))
    quiet(again)


def test_a_reopened_page_reclaims_the_players_seat_within_grace(make_client):
    client = make_client(RoomHub(Limits(grace_s=5)))
    a, b, created, joined = pair(client)
    a.send_json({"t": "room.send", "seq": 1, "data": b64(b"att")})
    expect(a, "ack")
    b.close()  # the page closed before acknowledging
    assert expect(a, "room.state")["members"][1]["connected"] is False

    c = connect(client, "c")  # someone else still finds the room full
    c.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    assert expect(c, "error")["code"] == "room_full"

    reopened = connect(client, "b2")
    reopened.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    resumed = expect(reopened, "room.joined")
    assert resumed["you"] == joined["you"]
    replay = expect(reopened, "room.message")
    assert (replay["seq"], replay["data"]) == (1, b64(b"att"))
    members = expect(a, "room.state")["members"]
    assert [m["connected"] for m in members] == [True, True] and len(members) == 2


def test_a_reloaded_page_learns_the_seat_held_for_it_until_grace_ends(make_client):
    client = make_client(RoomHub(Limits(grace_s=0.5)))
    as_user = lambda name: client.app.dependency_overrides.__setitem__(
        current_user, lambda: SimpleNamespace(id=f"user-{name}"))
    a, b, created, _ = pair(client)
    as_user("b")
    assert client.get("/arcade/rooms/held").json() == {"room": None}

    b.close()
    expect(a, "room.state")
    for step in VECTORS["heldAfterDisconnect"]:
        as_user({"host": "a", "guest": "b"}[step["user"]])
        room = f"{created['room']}.{created['invite']}" if step["held"] else None
        response = client.get("/arcade/rooms/held")
        assert response.status_code == 200
        assert response.json() == {"room": room}

    as_user("b")
    time.sleep(0.8)
    assert client.get("/arcade/rooms/held").json() == {"room": None}


def test_a_reopened_page_replaces_a_socket_not_yet_seen_closing(make_client):
    client = make_client(RoomHub())
    a, b, created, joined = pair(client)
    reopened = connect(client, "b2")
    reopened.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    assert expect(reopened, "room.joined")["you"] == joined["you"]
    with pytest.raises(WebSocketDisconnect) as closed:
        while True:
            b.receive_json()
    assert closed.value.code == 4409


def test_newer_connection_replaces_older(make_client):
    client = make_client(RoomHub())
    a, b, created, _ = pair(client)
    again = connect(client, "b")
    again.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    expect(again, "room.joined")
    with pytest.raises(WebSocketDisconnect) as closed:
        while True:
            b.receive_json()
    assert closed.value.code == 4409


def test_grace_expiry_and_lagging_member_leave_the_room(make_client):
    client = make_client(RoomHub(Limits(grace_s=0.2, pending_messages=3)))
    a, b, created, _ = pair(client)
    b.close()
    expect(a, "room.state")
    for seq in range(1, 5):  # b is offline and cannot acknowledge
        a.send_json({"t": "room.send", "seq": seq, "data": b64(b"x")})
        expect(a, "ack")
    a.send_json({"t": "room.state", "id": "dropped"})
    assert len(expect_reply(a, "dropped")["members"]) == 1

    c = connect(client, "c")
    c.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    expect(c, "room.joined")
    c.close()
    expect(a, "room.state")
    time.sleep(0.4)
    a.send_json({"t": "room.state", "id": "s"})
    assert len(expect_reply(a, "s")["members"]) == 1


def expect_reply(socket, op):
    while True:
        message = socket.receive_json()
        if message.get("id") == op:
            return message


def test_leave_removes_member_and_empty_room(make_client):
    hub = RoomHub()
    client = make_client(hub)
    a, b, created, _ = pair(client)
    b.send_json({"t": "room.leave", "id": "bye"})
    assert expect(b, "room.left")["id"] == "bye"
    assert len(expect(a, "room.state")["members"]) == 1
    a.send_json({"t": "room.leave"})
    expect(a, "room.left")
    assert hub.rooms == {}


def end(match, reason, **fields):
    return b64(json.dumps({"k": "end", "m": match, "reason": reason, **fields}).encode())


def start(a, b):
    a.send_json({"t": "room.ready"})
    b.send_json({"t": "room.ready"})
    match = until(a, "room.start")["match"]
    assert until(b, "room.start")["match"] == match
    return match


def until(socket, kind):
    while (message := socket.receive_json())["t"] != kind:
        assert message["t"] in {"room.state", "room.message"}, message
    return message


def say(socket, seq, data):
    socket.send_json({"t": "room.send", "seq": seq, "data": data})
    assert until(socket, "ack")["seq"] == seq


def test_the_relay_records_each_decided_match_once_from_both_ends(make_client):
    results = []
    client = make_client(RoomHub(on_result=lambda *result: results.append(result)))
    a, b, _, _ = pair(client)
    match = start(a, b)
    say(a, 1, end(match, "topout", t=5000))
    assert results == []
    say(b, 1, b64(b"\x01not json"))
    say(b, 2, end(match, "won", t=5100))
    assert results == [("user-a", "user-b", "lose")]
    say(b, 3, end(match, "topout", t=6000))
    assert len(results) == 1

    match = start(a, b)
    say(a, 2, end(match - 1, "topout", t=1))
    say(a, 3, end(match, "time", t=120000, kod=0, sent=6, height=9))
    say(b, 4, end(match, "time", t=120000, kod=0, sent=4, height=3))
    assert results[1:] == [("user-a", "user-b", "win")]


def test_leaving_or_never_coming_back_forfeits_and_rejoining_counts_as_a_quit(make_client):
    results = []
    client = make_client(RoomHub(Limits(grace_s=0.2), on_result=lambda *result: results.append(result)))
    a, b, _, _ = pair(client, "a", "b")
    start(a, b)
    b.send_json({"t": "room.leave", "id": "bye"})
    until(b, "room.left")
    assert results == [("user-a", "user-b", "win")]

    c, d, _, _ = pair(client, "c", "d")
    start(c, d)
    d.close()
    until(c, "room.state")
    time.sleep(0.4)
    quiet(c)
    assert results[1:] == [("user-c", "user-d", "win")]

    a, b, created, _ = pair(client, "a", "b")
    match = start(a, b)
    b.close()
    until(a, "room.state")
    reopened = connect(client, "b2")
    reopened.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    until(reopened, "room.joined")
    reopened.send_json({"t": "room.ready"})
    say(a, 1, end(match, "won"))
    assert results[2:] == [("user-a", "user-b", "win")]


def test_guest_matches_are_judged_but_never_recorded(make_client):
    results = []
    client = make_client(RoomHub(on_result=lambda *result: results.append(result)))
    a, g, _, _ = pair(client, "a", "g")
    match = start(a, g)
    say(a, 1, end(match, "topout", t=10))
    say(g, 1, end(match, "won", t=10))
    a.send_json({"t": "room.leave"})
    until(a, "room.left")
    assert results == []


@pytest.mark.parametrize("mine, theirs, outcome", [
    ({"reason": "topout", "t": 10}, {"reason": "won"}, "lose"),
    ({"reason": "won"}, {"reason": "ko", "t": 9}, "win"),
    ({"reason": "quit"}, {"reason": "won"}, "lose"),
    ({"reason": "topout", "t": 10}, {"reason": "topout", "t": 20}, "lose"),
    ({"reason": "ko", "t": 20}, {"reason": "topout", "t": 20}, "draw"),
    ({"reason": "time", "kod": 1}, {"reason": "time", "kod": 0}, "lose"),
    ({"reason": "time", "kod": 2, "sent": 5}, {"reason": "time", "kod": 2, "sent": 3}, "win"),
    ({"reason": "time", "sent": 5, "height": 4}, {"reason": "time", "sent": 5, "height": 6}, "win"),
    ({"reason": "time", "sent": "5", "height": None}, {"reason": "time"}, "draw"),
])
def test_judge_matches_the_movie_and_agrees_from_both_sides(mine, theirs, outcome):
    assert judge(mine, theirs) == outcome
    assert judge(theirs, mine) == {"win": "lose", "lose": "win", "draw": "draw"}[outcome]


# The framed byte stream, as a Flash Socket sees it through Ruffle's socketProxy.

def framed(message) -> bytes:
    body = (message if isinstance(message, str) else json.dumps(message)).encode()
    return len(body).to_bytes(4, "big") + body


class Stream:
    """A stream client with the text client's send_json/receive_json, so the helpers above apply."""

    def __init__(self, ws):
        self.ws = ws

    def send_json(self, message):
        self.ws.send_bytes(framed(message))

    def send_bytes(self, data: bytes):
        self.ws.send_bytes(data)

    def receive_json(self):
        data = self.ws.receive_bytes()
        assert int.from_bytes(data[:4], "big") == len(data) - 4  # the server sends one frame per message
        return json.loads(data[4:])

    def close(self):
        self.ws.close()


def open_stream(client):
    ws = client.websocket_connect("/arcade/rooms/stream")
    socket = ws.__enter__()
    client.open_sockets.append(ws)
    return Stream(socket)


def stream(client, name, session=None):
    socket = open_stream(client)
    socket.send_json({"t": "hello", "session": session or f"token-{name}"})
    assert socket.receive_json()["t"] == "hello"
    return socket


def closed_with(socket, code):
    """The stream names the close in a last frame, since AS3 never sees close codes."""
    while True:
        try:
            message = socket.receive_json()
        except WebSocketDisconnect as closed:
            assert closed.code == code
            return
        if message["t"] == "close":
            assert message["code"] == code, message
            with pytest.raises(WebSocketDisconnect) as closed:
                socket.receive_json()
            assert closed.value.code == code
            return
        assert message["t"] in {"room.state", "pong"}, message


def test_stream_is_refused_while_rooms_are_off(make_client):
    client = make_client(None)
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/arcade/rooms/stream") as socket:
            socket.receive_bytes()


def test_stream_reassembles_split_frames_and_splits_coalesced_ones(make_client):
    client = make_client(RoomHub())
    socket = open_stream(client)
    hello = framed({"t": "hello", "session": "token-a"})
    for piece in (hello[:2], hello[2:7], hello[7:]):  # length prefix and body both split
        socket.send_bytes(piece)
    assert socket.receive_json()["t"] == "hello"
    socket.send_bytes(framed({"t": "ping"}) + framed({"t": "ping"}) + framed({"t": "ping"})[:3])
    assert [socket.receive_json()["t"] for _ in range(2)] == ["pong", "pong"]
    socket.send_bytes(framed({"t": "ping"})[3:])
    assert socket.receive_json()["t"] == "pong"


def test_stream_hello_accepts_the_movies_encrypted_capability(make_client):
    client = make_client(RoomHub())
    socket = stream(client, "a", session=wire.encrypt("token-a", KEY))
    socket.send_json({"t": "room.create"})
    assert expect(socket, "room.joined")["sent"] == 0


@pytest.mark.parametrize("session", ["commons-bearer", wire.encrypt("token-zz", KEY), "x" * 300])
def test_stream_bad_capability_closes_4401(make_client, session):
    client = make_client(RoomHub())
    socket = open_stream(client)
    socket.send_json({"t": "hello", "session": session})
    closed_with(socket, 4401)


def test_stream_hello_timeout_covers_the_whole_frame(make_client):
    client = make_client(RoomHub(Limits(hello_s=0.3)))
    silent = open_stream(client)
    closed_with(silent, 4408)
    trickle = open_stream(client)  # bytes keep arriving, but the frame never completes
    for byte in framed({"t": "hello", "session": "token-a"})[:4]:
        trickle.send_bytes(bytes([byte]))
        time.sleep(0.1)
    closed_with(trickle, 4408)


def test_text_and_stream_clients_share_a_room(make_client):
    client = make_client(RoomHub())
    a = connect(client, "a")  # the text socket
    a.send_json({"t": "room.create"})
    created = expect(a, "room.joined")
    b = stream(client, "b")
    b.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    joined = expect(b, "room.joined")

    a.send_json({"t": "room.ready"})
    b.send_json({"t": "room.ready"})
    assert expect(a, "room.start") == expect(b, "room.start")

    a.send_json({"t": "room.send", "seq": 1, "data": b64(b"att:2")})
    expect(a, "ack")
    assert expect(b, "room.message") == {"t": "room.message", "from": created["you"], "seq": 1, "data": b64(b"att:2")}
    b.send_json({"t": "ack", "from": created["you"], "seq": 1})
    b.send_json({"t": "room.send", "seq": 1, "data": b64(b"end")})
    assert expect(b, "ack")["seq"] == 1
    assert expect(a, "room.message")["from"] == joined["you"]
    b.send_json({"t": "room.send", "snapshot": "board", "data": b64(b"well")})
    assert expect(a, "room.message")["snapshot"] == "board"
    quiet(a)
    quiet(b)


def test_stream_client_resumes_with_replay(make_client):
    client = make_client(RoomHub())
    a = connect(client, "a")
    a.send_json({"t": "room.create"})
    created = expect(a, "room.joined")
    b = stream(client, "b")
    b.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    joined = expect(b, "room.joined")
    b.close()
    while [m["connected"] for m in expect(a, "room.state")["members"]] != [True, False]:
        pass
    a.send_json({"t": "room.send", "seq": 1, "data": b64(b"while away")})
    expect(a, "ack")

    again = stream(client, "b", session=wire.encrypt("token-b", KEY))
    again.send_json({"t": "room.join", "room": created["room"], "invite": created["invite"]})
    assert expect(again, "room.joined")["you"] == joined["you"]
    assert expect(again, "room.message")["data"] == b64(b"while away")


@pytest.mark.parametrize("data, code", [
    ((9000).to_bytes(4, "big"), 4413),  # refused from the declared length, before the body arrives
    ((0).to_bytes(4, "big"), 4400),
    (framed("not json"), 4400),
    (framed('{"no":"type"}'), 4400),
    ((3).to_bytes(4, "big") + b"\xff\xfe\xfd", 4400),
])
def test_stream_rejects_malformed_frames(make_client, data, code):
    client = make_client(RoomHub())
    socket = stream(client, "a")
    socket.send_bytes(data)
    closed_with(socket, code)


def test_stream_refuses_text_messages(make_client):
    client = make_client(RoomHub())
    socket = stream(client, "a")
    socket.ws.send_text('{"t":"ping"}')
    closed_with(socket, 4400)


def test_stream_limits_match_the_text_socket(make_client):
    client = make_client(RoomHub(Limits(frame_bytes=64, payload_bytes=8, burst=20, rate_per_s=0.001)))
    socket = stream(client, "a")
    socket.send_json({"t": "room.create"})
    expect(socket, "room.joined")
    socket.send_json({"t": "room.send", "seq": 1, "data": b64(b"123456789")})
    assert expect(socket, "error")["code"] == "payload_too_large"
    socket.send_bytes(framed('{"t":"ping","pad":"' + "x" * 100 + '"}'))
    closed_with(socket, 4413)

    flood = stream(client, "b")  # one byte at a time: fragments that complete no frame cost tokens too
    piece = framed({"t": "ping", "pad": "x" * 30})
    for i in range(len(piece) - 1):
        flood.send_bytes(piece[i:i + 1])
    closed_with(flood, 4429)


def test_rooms_enabled_defaults_on_and_honors_off(monkeypatch):
    monkeypatch.delenv("ARCADE_ROOMS", raising=False)
    assert rooms_enabled() is True
    monkeypatch.setenv("ARCADE_ROOMS", "on")
    assert rooms_enabled() is True
    for off in ("off", "OFF", "0", "false"):
        monkeypatch.setenv("ARCADE_ROOMS", off)
        assert rooms_enabled() is False
