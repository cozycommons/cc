"""Live rooms on the cc-arcade-rooms Worker: configuration, tickets, signed calls and match results.

The Worker's own tests check the same vectors, so both sides agree on every byte that is signed.
"""
import asyncio
import base64
import json
import threading
from functools import partial
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

from arcade import rooms, rooms_worker, wire
from arcade.origin import PlayerOriginGuard
from arcade.routes import router
from arcade.store import Store
from commons_account.routes import current_user
from tests.routed_app import routed_app

VECTORS = json.loads((Path(__file__).parents[3] / "arcade-rooms/tests/vectors.json").read_text(encoding="utf-8"))
SECRET = VECTORS["secret"]
URL = "https://rooms.example.test"
PLAYER = "https://play.example.test"
API = "https://api.example.test"
RESULT = "/arcade/rooms/internal/match-result"
KEY = b"test-package-key"
ANN = "7f0c1a52-3b1e-4c56-9d5e-0a1b2c3d4e5f"
BEN = "0d9f8e7d-6c5b-4a39-8271-605f4e3d2c1b"
MATCH = "11111111-2222-4333-8444-55555555abcd"
LAUNCH_KEYS = rooms.launch_keys


class FakeStore:
    """The sessions and matches of a Store, without a database."""
    def __init__(self):
        self.sessions = {"cap-ann": {"id": "launch-1", "user_id": ANN, "game": "battle"},
                         "cap-guest": {"id": "launch-g", "user_id": "g.someone", "game": "battle"}}
        self.matches = []
        self.errors = []
        self.receipts = set()
        # Errors that come only after the match was saved, as a timeout can.
        self.late_errors = []

    def session(self, token):
        return self.sessions.get(token)

    def display_name(self, user_id):
        if user_id != ANN:
            raise ConnectionError("database unavailable")
        return "Zoë"

    def record_room_match(self, match_id, first, second, outcome):
        if self.errors:
            raise self.errors.pop(0)
        recorded = match_id not in self.receipts
        if recorded:
            self.receipts.add(match_id)
            self.matches.append((first, second, outcome))
        if self.late_errors:
            raise self.late_errors.pop(0)
        return recorded


@pytest.fixture
def store(monkeypatch):
    fake = FakeStore()
    monkeypatch.setattr(rooms_worker, "Store", lambda _supabase: fake)
    monkeypatch.setattr(rooms, "launch_keys", lambda _conn: [KEY])
    return fake


@pytest.fixture
def on(monkeypatch):
    monkeypatch.setenv("ARCADE_ROOMS_WORKER_URL", URL)
    monkeypatch.setenv("ARCADE_ROOMS_SECRET", SECRET)


@pytest.fixture(autouse=True)
def off(monkeypatch):
    for name in ("ARCADE_ROOMS_WORKER_URL", "ARCADE_ROOMS_SECRET", "ARCADE_PLAYER_ORIGIN"):
        monkeypatch.delenv(name, raising=False)


def app_with(hub=True, user=None, origin=None):
    app = routed_app((router, "/arcade"))
    app.add_middleware(PlayerOriginGuard, origin=origin)
    app.state.mcp_supabase = None
    app.state.arcade_rooms = rooms.RoomHub() if hub else None
    if user:
        app.dependency_overrides[rooms_worker.coop_user] = lambda: SimpleNamespace(id=user)
        app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=user)
    return app


def client_for(base_url=API, **options):
    return TestClient(app_with(**options), base_url=base_url)


def claims_of(ticket):
    version, payload, _signature = ticket.split(".")
    assert version == "rt1"
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


# Configuration

@pytest.mark.parametrize("value", ["http://rooms.example.test", "rooms.example.test", "wss://rooms.example.test", f"{URL}/v1", f"{URL}?x=1",
                                   "https://user@rooms.example.test", f"{URL}; script-src *", f"{URL} https://evil.test", "https://"])
def test_the_worker_address_must_be_a_bare_https_origin(value):
    with pytest.raises(RuntimeError):
        rooms_worker.worker_url(value)


def test_the_worker_address_is_normalized_and_may_be_loopback():
    assert rooms_worker.worker_url("https://Rooms.Example.test/") == URL
    assert rooms_worker.worker_url("http://127.0.0.1:8787") == "http://127.0.0.1:8787"
    assert rooms_worker.Worker("http://127.0.0.1:8787", SECRET).stream_url == "ws://127.0.0.1:8787/v1/rooms/stream"


def test_the_worker_needs_both_settings_and_a_strong_secret(monkeypatch):
    assert rooms_worker.worker() is None
    monkeypatch.setenv("ARCADE_ROOMS_WORKER_URL", URL)
    assert rooms_worker.worker() is None
    monkeypatch.setenv("ARCADE_ROOMS_SECRET", "x" * 31)
    with pytest.raises(RuntimeError):
        rooms_worker.worker()
    monkeypatch.setenv("ARCADE_ROOMS_SECRET", SECRET)
    assert rooms_worker.worker() == rooms_worker.Worker(URL, SECRET)
    monkeypatch.delenv("ARCADE_ROOMS_WORKER_URL")
    assert rooms_worker.worker() is None


def test_an_address_without_a_secret_is_reported_once(monkeypatch, caplog):
    rooms_worker.warn_no_secret.cache_clear()
    assert rooms_worker.worker() is None
    assert caplog.records == []
    monkeypatch.setenv("ARCADE_ROOMS_WORKER_URL", URL)
    assert [rooms_worker.worker() for _ in range(3)] == [None] * 3
    assert [record.levelname for record in caplog.records] == ["WARNING"]
    assert "ARCADE_ROOMS_SECRET" in caplog.text


# What both sides sign

@pytest.mark.parametrize("vector", [VECTORS, VECTORS["coop"]], ids=["room", "coop"])
def test_tickets_match_what_the_worker_checks(vector):
    claims = vector["claims"]
    ticket, expires_at = rooms_worker.mint_ticket(SECRET, kind=claims["kind"], user_id=claims["sub"], session_id=claims["sid"],
                                                  game=claims["game"], name=claims["name"], is_guest=claims["guest"], now=VECTORS["now"])
    assert (ticket, expires_at) == (vector["ticket"], claims["exp"])
    assert claims_of(ticket) == {"v": 1, **claims}


def test_signatures_match_what_the_worker_checks():
    for call in VECTORS["signed"]:
        body = call["body"].encode()
        assert rooms_worker.sign_request(SECRET, call["method"], call["target"], body, VECTORS["now"]) == call["header"]
        assert rooms_worker.verify_signature(SECRET, call["header"], call["method"], call["target"], body, VECTORS["now"])


def test_a_signature_is_good_for_one_call_and_five_minutes():
    header = rooms_worker.sign_request(SECRET, "POST", RESULT, b"{}", 1000)
    good = {"method": "POST", "target": RESULT, "body": b"{}", "now": 1000}
    assert rooms_worker.verify_signature(SECRET, header, **good)
    for change in ({"now": 1301}, {"now": 699}, {"method": "GET"}, {"target": "/elsewhere"}, {"body": b"{ }"}):
        assert not rooms_worker.verify_signature(SECRET, header, **{**good, **change}), change
    assert not rooms_worker.verify_signature("y" * 40, header, **good)
    for bad in (None, "", "v1=" + "0" * 64, header.upper(), header + "0", "t=1000,v1=é"):
        assert not rooms_worker.verify_signature(SECRET, bad, **good), bad


# Tickets

@pytest.mark.parametrize("capability", ["cap-ann", wire.encrypt("cap-ann", KEY)])
def test_a_launch_capability_becomes_a_room_ticket(on, store, capability):
    response = client_for().post("/arcade/rooms/ticket", json={"session": capability})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    body = response.json()
    claims = claims_of(body["ticket"])
    assert claims == {"v": 1, "kind": "room", "sub": ANN, "sid": "launch-1", "game": "battle", "name": "Zoë", "guest": False, "exp": body["expires_at"]}
    assert {key: body[key] for key in ("mode", "worker_url", "stream_url", "socket_url", "coop_url")} == {
        "mode": "worker", "worker_url": URL, "stream_url": "wss://rooms.example.test/v1/rooms/stream",
        "socket_url": "wss://rooms.example.test/v1/rooms/socket", "coop_url": f"{URL}/v1/coop/rooms"}
    for private in (KEY.decode(), SECRET, "cap-ann"):
        assert private not in response.text and private not in json.dumps(claims)


def package(digest, key):
    return SimpleNamespace(digest=digest * 64, manifest={"wire_key": key})


def test_an_open_launch_keeps_its_tickets_after_another_package_is_activated(on, store, monkeypatch):
    monkeypatch.setattr(rooms, "launch_keys", LAUNCH_KEYS)
    monkeypatch.delenv("ARCADE_PACKAGE_PATH", raising=False)
    old, new = package("a", "old-key"), package("b", "new-key")
    versions = {old.digest: old, new.digest: new}
    app = app_with()
    client = TestClient(app, base_url=API)
    capability = wire.encrypt("cap-ann", b"old-key")

    def ask(**extra):
        return client.post("/arcade/rooms/ticket", json={"session": capability, **extra}).status_code

    app.state.arcade_packages = SimpleNamespace(current=lambda: old, loaded={old.digest: old}, version=versions.get)
    assert ask() == 200
    app.state.arcade_packages = SimpleNamespace(current=lambda: new, loaded={old.digest: old, new.digest: new}, version=versions.get)
    assert ask() == 200
    # After a restart only the active version is in memory, and the launch names its own.
    app.state.arcade_packages = SimpleNamespace(current=lambda: new, loaded={new.digest: new}, version=versions.get)
    assert ask() == 401
    assert ask(version=old.digest) == 200
    assert ask(version="c" * 64) == 401
    assert ask(version="../a") == 422


def test_a_wrong_key_that_gives_text_does_not_hide_the_right_one(store, monkeypatch):
    texts = {b"first": "cap-ann", b"second": "nonsense"}
    monkeypatch.setattr(rooms.wire, "decrypt", lambda _token, key: texts[key])
    for keys in ([b"first", b"second"], [b"second", b"first"]):
        assert rooms.launch_session(store, keys, "sealed")["id"] == "launch-1"


def test_a_guest_ticket_says_so_and_a_missing_name_stops_nothing(on, store):
    claims = claims_of(client_for().post("/arcade/rooms/ticket", json={"session": "cap-guest"}).json()["ticket"])
    assert (claims["sub"], claims["guest"], claims["name"]) == ("g.someone", True, "")


def test_a_ticket_needs_a_real_launch_or_a_signed_in_player(on, store):
    client = client_for()
    for session in ("", "nobody", "x" * 5000):
        response = client.post("/arcade/rooms/ticket", json={"session": session})
        assert response.status_code == 401
        assert not session or session not in response.text
    assert client.post("/arcade/rooms/ticket", json={"game": "boxhead-2play"}).status_code == 401
    assert client.post("/arcade/rooms/ticket", json={"session": "cap-ann", "user_id": BEN}).status_code == 422


def test_a_signed_in_player_gets_a_co_op_ticket_for_one_game(on, store):
    client = client_for(user=ANN, hub=False)
    body = client.post("/arcade/rooms/ticket", json={"game": "boxhead-2play"}).json()
    claims = claims_of(body["ticket"])
    assert (claims["kind"], claims["sub"], claims["game"], claims["guest"]) == ("coop", ANN, "boxhead-2play", False)
    assert body["ice_servers"] == [{"urls": ["stun:stun.cloudflare.com:3478"]}]
    assert client.post("/arcade/rooms/ticket", json={}).status_code == 422
    assert client.post("/arcade/rooms/ticket", json={"game": "NOT A GAME"}).status_code == 422
    # ARCADE_ROOMS=off turns live rooms off wherever they run.
    assert client.post("/arcade/rooms/ticket", json={"session": "cap-ann"}).json() == {"mode": "local"}


def test_coop_ticket_includes_minted_turn_ice_servers_when_configured(on, store, monkeypatch):
    from arcade import ice

    ice.clear_ice_cache()
    monkeypatch.setenv("CLOUDFLARE_TURN_TOKEN_ID", "turn-key-id-123456")
    monkeypatch.setenv("CLOUDFLARE_TURN_API_TOKEN", "turn-api-secret")
    minted = [{
        "urls": ["stun:stun.cloudflare.com:3478", "turns:turn.cloudflare.com:5349?transport=tcp"],
        "username": "u1",
        "credential": "p1",
    }]
    monkeypatch.setattr(ice.httpx, "Client", partial(
        httpx.Client,
        transport=httpx.MockTransport(lambda _req: httpx.Response(201, json={"iceServers": minted})),
    ))
    body = client_for(user=ANN, hub=False).post("/arcade/rooms/ticket", json={"game": "boxhead-2play"}).json()
    assert body["mode"] == "worker"
    assert body["ice_servers"] == minted
    ice.clear_ice_cache()


def test_without_the_worker_tickets_say_local(store):
    client = client_for(user=ANN)
    for payload in ({"session": "cap-ann"}, {"game": "boxhead-2play"}):
        assert client.post("/arcade/rooms/ticket", json=payload).json() == {"mode": "local"}


def test_the_ticket_route_is_on_both_hosts_but_a_bearer_counts_only_on_the_api(on, store, monkeypatch):
    seen = []
    monkeypatch.setattr(rooms_worker, "current_user", lambda _request, credentials: seen.append(credentials.credentials) or SimpleNamespace(id=ANN))
    headers = {"Authorization": "Bearer commons-token"}
    play, api = (client_for(base, origin=PLAYER) for base in (PLAYER, API))
    assert play.post("/arcade/rooms/ticket", json={"session": "cap-ann"}).status_code == 200
    assert play.post("/arcade/rooms/ticket", json={"game": "battle"}, headers=headers).status_code == 401
    assert seen == []
    assert api.post("/arcade/rooms/ticket", json={"game": "battle"}, headers=headers).status_code == 200
    assert seen == ["commons-token"]
    for path in (RESULT, "/arcade/rooms/ticket/x", "/arcade/rooms/held"):
        assert play.post(path, json={}).status_code == 404, path


# Match results

def report(client, body=None, secret=SECRET, header=None, **changes):
    raw = json.dumps({"v": 1, "match_id": MATCH, "first_user": ANN, "second_user": BEN, "outcome": "win", **changes}).encode() if body is None else body
    header = rooms_worker.sign_request(secret, "POST", RESULT, raw) if header is None else header
    return client.post(RESULT, content=raw, headers={rooms_worker.SIGNATURE_HEADER: header})


def test_a_match_is_recorded_once_however_often_it_is_sent(on, store):
    client = client_for()
    assert report(client).json() == {"ok": True, "duplicate": False}
    assert report(client).json() == {"ok": True, "duplicate": True}
    assert report(client, match_id=MATCH.replace("1", "2"), outcome="draw").json()["duplicate"] is False
    assert store.matches == [(ANN, BEN, "win"), (ANN, BEN, "draw")]


def test_a_match_is_counted_once_across_restarts_of_the_api(on, store):
    assert report(client_for()).json() == {"ok": True, "duplicate": False}
    for _ in range(2):  # a new app has an empty ledger
        assert report(client_for()).json() == {"ok": True, "duplicate": True}
    assert report(client_for(), match_id=MATCH.upper()).json()["duplicate"] is True
    assert store.matches == [(ANN, BEN, "win")]


def test_a_match_saved_behind_a_timeout_is_not_counted_again(on, store):
    client = client_for()
    store.late_errors = [httpx.ReadTimeout("the answer was lost"), httpx.RemoteProtocolError("and again")]
    assert [report(client).status_code for _ in range(2)] == [503, 503]
    assert report(client).json() == {"ok": True, "duplicate": True}
    assert store.matches == [(ANN, BEN, "win")]


def test_the_store_asks_the_database_to_count_the_match_once():
    calls = []

    class Client:
        def rpc(self, name, arguments):
            calls.append((name, arguments))
            return SimpleNamespace(execute=lambda: SimpleNamespace(data=len(calls) == 1))

    state = Store(Client())
    assert [state.record_room_match(MATCH, ANN, BEN, "win") for _ in range(2)] == [True, False]
    assert calls[0] == ("arcade_record_room_match", {"p_match_id": MATCH, "p_first_user": ANN, "p_second_user": BEN, "p_outcome": "win"})


def test_only_the_worker_may_report_a_match(on, store):
    client = client_for()
    for header in ("", "nonsense", rooms_worker.sign_request(SECRET, "GET", RESULT, b""), rooms_worker.sign_request(SECRET, "POST", RESULT, b"{}", 1)):
        assert report(client, header=header).status_code == 401
    assert report(client, secret="y" * 40).status_code == 401
    assert client.post(RESULT, json={}).status_code == 401
    assert store.matches == []


def test_a_result_that_can_never_be_recorded_is_refused_for_good(on, store):
    client = client_for()
    for changes in ({"v": 2}, {"match_id": "x"}, {"first_user": "g.someone"}, {"outcome": "won"}, {"extra": 1}, {"second_user": ANN.upper()}):
        assert report(client, **changes).status_code == 422, changes
    assert report(client, body=b"not json").status_code == 422
    assert report(client, body=b"x" * 5000).status_code == 413
    store.errors = [APIError({"code": "23503", "message": "gone"})]
    assert report(client).status_code == 422
    assert store.matches == []


def test_a_database_that_is_away_asks_for_the_result_again(on, store):
    client = client_for()
    store.errors = [httpx.ConnectError("down"), APIError({"code": "PGRST002", "message": "starting"})]
    assert [report(client).status_code for _ in range(3)] == [503, 503, 200]
    assert store.matches == [(ANN, BEN, "win")]


def test_a_second_copy_waits_for_the_first(on, store):
    entered, release = threading.Event(), threading.Event()

    def slow(*match):
        entered.set()
        assert release.wait(5)
        store.matches.append(match)
        return True

    store.record_room_match = slow
    answers = []
    with client_for() as client:
        first = threading.Thread(target=lambda: answers.append(report(client).status_code))
        first.start()
        assert entered.wait(5)
        second = report(client).status_code
        release.set()
        first.join(5)
        assert (answers, second) == ([200], 503)
        assert report(client).json()["duplicate"] is True
    assert len(store.matches) == 1


def test_results_need_the_secret_and_the_ledger_is_bounded(store):
    assert report(client_for()).status_code == 503
    ledger = rooms_worker.MatchLedger(limit=2)
    for match_id in "abc":
        ledger.finish(match_id)
    assert list(ledger.done) == ["b", "c"]


# Held seats

def answer_with(monkeypatch, handler):
    monkeypatch.setattr(rooms_worker.httpx, "AsyncClient", partial(httpx.AsyncClient, transport=httpx.MockTransport(handler)))


def test_held_asks_the_worker_with_a_signed_call(on, store, monkeypatch):
    code = "abcdefghijkl." + "x" * 24

    def handler(request):
        target = request.url.raw_path.decode()
        assert (str(request.url).split("?")[0], target) == (f"{URL}/v1/rooms/held", f"/v1/rooms/held?user_id={ANN}")
        assert rooms_worker.verify_signature(SECRET, request.headers[rooms_worker.SIGNATURE_HEADER], "GET", target)
        return httpx.Response(200, json={"room": code})

    answer_with(monkeypatch, handler)
    assert client_for(user=ANN).get("/arcade/rooms/held").json() == {"room": code}


@pytest.mark.parametrize("response", [httpx.Response(503), httpx.Response(302, headers={"location": "https://evil.test"}), httpx.Response(200, text="<html>"),
                                      httpx.Response(200, json=[]), httpx.Response(200, json={"room": "javascript:x"}), httpx.Response(200, json={"room": 7}),
                                      httpx.ConnectTimeout("slow")])
def test_held_is_none_when_the_worker_does_not_say(monkeypatch, response):
    def handler(_request):
        if isinstance(response, Exception):
            raise response
        return response

    answer_with(monkeypatch, handler)
    assert asyncio.run(rooms_worker.held_seat(rooms_worker.Worker(URL, SECRET), ANN)) is None


# The launch and the frame

def connect_sources(client):
    policy = client.get("/arcade/frame").headers["content-security-policy"]
    return policy.split("connect-src ")[1].split(";")[0].split()


def test_the_frame_may_reach_the_worker_only_when_it_is_set(monkeypatch):
    local = connect_sources(client_for())
    assert local == ["'self'", "wss://api.example.test/arcade/rooms/stream"]
    monkeypatch.setenv("ARCADE_ROOMS_WORKER_URL", URL)
    monkeypatch.setenv("ARCADE_ROOMS_SECRET", SECRET)
    assert connect_sources(client_for()) == [*local, "wss://rooms.example.test/v1/rooms/stream"]
    assert connect_sources(client_for(hub=False)) == ["'self'"]


def test_launch_fields_carry_a_ticket_and_nothing_private():
    payload = {"id": "launch-1", "game": "battle", "player": {"name": "Zoë"}}
    fields = rooms_worker.launch_fields(rooms_worker.Worker(URL, SECRET), payload, ANN)
    assert set(fields) == {"roomsStreamUrl", "roomsTicket"}
    assert fields["roomsStreamUrl"] == "wss://rooms.example.test/v1/rooms/stream"
    claims = claims_of(fields["roomsTicket"])
    assert (claims["kind"], claims["sub"], claims["sid"], claims["name"], claims["guest"]) == ("room", ANN, "launch-1", "Zoë", False)
    assert claims_of(rooms_worker.launch_fields(rooms_worker.Worker(URL, SECRET), {**payload, "player": {}}, "g.x")["roomsTicket"])["guest"] is True
