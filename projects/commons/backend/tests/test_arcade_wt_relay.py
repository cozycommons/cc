"""Tests for opt-in WebTransport relay tickets (wt2.), CSP wiring, stable BO1 seats, and non-blocking admin bridge."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
import threading
import time

from starlette.requests import Request

from arcade import openbf_rooms, room_base
from arcade.bo1_rooms import Bo1RoomHub, Bo1Settings
from arcade.room_base import (
    WT_TICKET_KEY_DOMAIN,
    WT_TICKET_MAX_TTL_SECONDS,
    WT_TICKET_PREFIX,
    _wt_peers_backoff_until,
    _wt_peers_cache,
    _wt_peers_failures,
    _wt_peers_inflight,
    _wt_peers_lock,
    issue_wt_relay_ticket,
    truncate_utf8,
    wt_relay_admin_config,
    wt_relay_base_url,
    wt_relay_cached_peers,
    wt_relay_csp_origins,
    wt_relay_descriptor,
)
from arcade.routes import RelayAuthorizeRequest, internal_relay_authorize, web_bundle_csp


def _fake_request(headers: list[tuple[bytes, bytes]] | None = None, app_state: object | None = None) -> Request:
    scope: dict = {
        "type": "http",
        "scheme": "https",
        "method": "GET",
        "path": "/arcade/s/test/",
        "headers": headers if headers is not None else [(b"host", b"api.cozycommons.dev")],
        "query_string": b"",
        "client": ("127.0.0.1", 12345),
        "server": ("api.cozycommons.dev", 443),
    }
    if app_state is not None:
        class _App:
            state = app_state
        scope["app"] = _App()
    return Request(scope)


def _csp_directive_tokens(policy: str, directive: str) -> set[str]:
    for part in policy.split(";"):
        tokens = part.strip().split()
        if tokens and tokens[0] == directive:
            return set(tokens[1:])
    return set()


def test_wt_relay_is_disabled_by_default_and_never_uses_supabase_key(monkeypatch):
    monkeypatch.delenv("ARCADE_WT_RELAY_URL", raising=False)
    monkeypatch.delenv("ARCADE_RELAY_TICKET_SECRET", raising=False)
    monkeypatch.setenv("SUPABASE_SERVICE_KEY", "super-secret-supabase-service-role-key")
    monkeypatch.setenv("ARCADE_PROFILE_TOKEN_SECRET", "super-secret-profile-token-key")

    assert wt_relay_base_url() is None
    assert wt_relay_csp_origins() == []
    assert issue_wt_relay_ticket(
        code="mw3-alpha",
        user_id="u1",
        profile="peer16",
        seat_id=0,
        is_host=True,
        name="Host",
        max_players=8,
    ) is None
    assert wt_relay_descriptor(
        code="mw3-alpha",
        user_id="u1",
        profile="peer16",
        seat_id=0,
        is_host=True,
        name="Host",
        max_players=8,
    ) is None
    connect_src = _csp_directive_tokens(web_bundle_csp(_fake_request()), "connect-src")
    assert {"https://relay.cozycommons.dev", "wss://relay.cozycommons.dev"}.isdisjoint(connect_src)


def test_wt_relay_ticket_format_short_ttl_utf8_name_and_csp(monkeypatch):
    secret = "dedicated-wt-relay-secret-0123456789"
    monkeypatch.setenv("ARCADE_WT_RELAY_URL", "https://relay.cozycommons.dev/")
    monkeypatch.setenv("ARCADE_RELAY_TICKET_SECRET", secret)

    long_cjk_name = "猫" * 30  # 90 UTF-8 bytes
    asked = dict(
        code="bo1-zm01",
        user_id="user-42",
        profile="ipv4_12",
        seat_id=1,
        is_host=True,
        name=long_cjk_name,
        max_players=4,
        membership_seq=5,
    )
    assert wt_relay_descriptor(**asked) is None, "without the admin bridge a kick would never reach the relay"
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", "http://cozy-arcade-relay:8081")
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_SECRET", "a" * 24)
    desc = wt_relay_descriptor(**asked)
    assert desc is not None
    assert desc["profile"] == "ipv4_12"
    assert desc["wt_url"] == "https://relay.cozycommons.dev/wt/ipv4_12/bo1-zm01"
    assert desc["ws_url"] == "wss://relay.cozycommons.dev/ws/ipv4_12/bo1-zm01"

    ticket = desc["ticket"]
    assert ticket.startswith(WT_TICKET_PREFIX)
    payload, sig = ticket.removeprefix(WT_TICKET_PREFIX).split(".", 1)
    key = hashlib.sha256(f"{WT_TICKET_KEY_DOMAIN}:{secret}".encode("utf-8")).digest()
    expected_sig = base64.urlsafe_b64encode(
        hmac.new(key, payload.encode("ascii"), hashlib.sha256).digest()[:16]
    ).decode("ascii").rstrip("=")
    assert hmac.compare_digest(sig, expected_sig)

    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)).decode("utf-8"))
    assert claims["r"] == "bo1-zm01"
    assert claims["u"] == "user-42"
    assert isinstance(claims["i"], int) and claims["i"] > 0
    assert 30 <= claims["e"] - claims["i"] <= WT_TICKET_MAX_TTL_SECONDS
    assert claims["p"] == "ipv4_12"
    assert claims["id"] == 1
    assert claims["h"] is True
    assert claims["s"] == 5
    assert len(claims["n"].encode("utf-8")) <= 64
    assert claims["n"] == truncate_utf8(long_cjk_name, 64)
    assert claims["m"] == 4

    connect_src = _csp_directive_tokens(web_bundle_csp(_fake_request()), "connect-src")
    assert {"https://relay.cozycommons.dev", "wss://relay.cozycommons.dev"} <= connect_src


def test_only_a_page_with_the_loading_screen_may_reach_the_perf_ingest(monkeypatch):
    ingest = "https://perf-ingest.example.test/v1/events"
    monkeypatch.delenv("PERF_INGEST_URL", raising=False)
    before = web_bundle_csp(_fake_request(), reports=True)
    monkeypatch.setenv("PERF_INGEST_URL", ingest)
    assert web_bundle_csp(_fake_request()) == before
    assert web_bundle_csp(_fake_request(), reports=True) == before.replace("; object-src", f" {ingest}; object-src")
    monkeypatch.setenv("PERF_INGEST_URL", f"{ingest}; script-src *")
    assert web_bundle_csp(_fake_request(), reports=True) == before


def test_wt_relay_rejects_non_https_or_malformed_url(monkeypatch):
    monkeypatch.setenv("ARCADE_RELAY_TICKET_SECRET", "dedicated-wt-relay-secret-0123456789")
    for bad in ("http://relay.cozycommons.dev", "https://bad host/x", "javascript:alert(1)"):
        monkeypatch.setenv("ARCADE_WT_RELAY_URL", bad)
        assert wt_relay_base_url() is None
        assert wt_relay_csp_origins() == []


def test_bo1_stable_seat_octets_and_membership_seq_after_leave_and_rejoin():
    hub = Bo1RoomHub()
    created = hub.create(user_id="host", name="Host", settings=Bo1Settings())
    code = created["code"]
    hub.join(code, user_id="p2", name="P2")
    hub.join(code, user_id="p3", name="P3")
    room = hub.rooms[code]
    assert room.members["host"].seat_octet == 1
    assert room.members["p2"].seat_octet == 2
    assert room.members["p3"].seat_octet == 3
    first_seq = room.members["p2"].membership_seq

    # p2 leaves and rejoins; p3 keeps seat 3 and p2's rejoin gets a strictly higher membership_seq.
    hub.leave(code, user_id="p2")
    hub.join(code, user_id="p2", name="P2")
    assert room.members["p3"].seat_octet == 3
    assert room.members["p2"].seat_octet == 2
    assert room.members["p2"].membership_seq > first_seq


def test_black_ops_rooms_never_wait_for_the_webtransport_relay(monkeypatch):
    secret = "admin-bridge-secret-0123456789"
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", "http://127.0.0.1:1")
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_SECRET", secret)
    now = [1000.0]
    hub = Bo1RoomHub(host_grace_s=180.0, member_stale_s=180.0, clock=lambda: now[0])
    code = hub.create(user_id="host", name="Host", settings=Bo1Settings())["code"]

    class _State:
        arcade_bo1_rooms = hub

    answer = internal_relay_authorize(
        RelayAuthorizeRequest(room=code, user_id="host", profile="ipv4_12", seat_id=1),
        _fake_request([(b"authorization", f"Bearer {secret}".encode("ascii"))], app_state=_State()),
    )
    assert answer["allow"] is False and answer["code"] == 4401

    now[0] += 181.0
    hub.sweep()
    assert code not in hub.rooms


def test_wt_admin_config_allows_private_docker_hosts_and_refuses_public_hosts(monkeypatch):
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_SECRET", "admin-bridge-secret-0123456789")
    for bad in ("http://example.com:9443", "http://8.8.8.8:9443", "ftp://127.0.0.1:9443"):
        monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", bad)
        assert wt_relay_admin_config() is None
    for good in ("http://127.0.0.1:9443", "http://cozy-arcade-relay:9443", "http://172.18.0.5:9443", "http://10.0.0.2:9443"):
        monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", good)
        assert wt_relay_admin_config() == (good, "admin-bridge-secret-0123456789")


def test_wt_admin_bridge_nonblocking_cache_and_authorize_endpoint(monkeypatch):
    secret = "admin-bridge-secret-0123456789"
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_SECRET", secret)

    events: list[tuple[str, str, dict]] = []
    event_cv = threading.Condition()
    live_peers = ["host", "guest"]

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # noqa: A002
            pass

        def do_GET(self):
            if self.headers.get("Authorization") != f"Bearer {secret}":
                self.send_response(401)
                self.end_headers()
                return
            body = json.dumps({"ok": True, "user_ids": live_peers}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if self.headers.get("Authorization") != f"Bearer {secret}":
                self.send_response(401)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length") or 0)
            data = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            with event_cv:
                events.append(("POST", self.path, data))
                event_cv.notify_all()
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')

    server = HTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
    thread.start()
    try:
        monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", f"http://127.0.0.1:{port}")
        with _wt_peers_lock:
            _wt_peers_cache.clear()
            _wt_peers_backoff_until.clear()
            _wt_peers_inflight.clear()
            _wt_peers_failures.clear()

        now = [1000.0]
        hub = openbf_rooms.OpenbfRoomHub(host_grace_s=180.0, member_stale_s=180.0, clock=lambda: now[0])
        code = hub.create(user_id="host", name="Host", settings=openbf_rooms.OpenbfSettings(), wt_relay=True)["code"]
        hub.join(code, user_id="guest", name="Guest")
        guest_seq = hub.rooms[code].members["guest"].membership_seq

        # First non-blocking read triggers background refresh; wait briefly for cache population.
        wt_relay_cached_peers(code)
        deadline = time.monotonic() + 2.0
        while wt_relay_cached_peers(code) != {"host", "guest"} and time.monotonic() < deadline:
            time.sleep(0.02)
        assert wt_relay_cached_peers(code) == {"host", "guest"}

        # Advance past 180s grace: cached live peers keep both members in the room without blocking sweep().
        now[0] += 300.0
        hub.sweep()
        assert code in hub.rooms
        assert set(hub.rooms[code].members) == {"host", "guest"}

        # Authoritative /internal/relay/authorize checks active membership, ban, and closed rooms.
        class _State:
            arcade_openbf_rooms = hub

        auth_req = _fake_request([(b"authorization", f"Bearer {secret}".encode("ascii"))], app_state=_State())
        res_ok = internal_relay_authorize(
            RelayAuthorizeRequest(room=code, user_id="guest", profile="peer16", seat_id=2, membership_seq=guest_seq),
            auth_req,
        )
        assert res_ok["allow"] is True

        hub.start(code, user_id="host")
        hub.kick(code, user_id="host", target_user_id="guest", ban=True)
        res_banned = internal_relay_authorize(
            RelayAuthorizeRequest(room=code, user_id="guest", profile="peer16", seat_id=2, membership_seq=guest_seq),
            auth_req,
        )
        assert res_banned["allow"] is False and res_banned["code"] == 4403

        hub.close(code, user_id="host")
        res_closed = internal_relay_authorize(
            RelayAuthorizeRequest(room=code, user_id="host", profile="peer16", seat_id=1, membership_seq=1),
            auth_req,
        )
        assert res_closed["allow"] is False and res_closed["code"] == 4410

        with event_cv:
            event_cv.wait_for(lambda: len(events) >= 3, timeout=3.0)
        paths = {p for _, p, _ in events}
        assert f"/internal/rooms/{code}/start" in paths
        assert f"/internal/rooms/{code}/kick" in paths
        assert f"/internal/rooms/{code}/close" in paths
        kick_bodies = [d for _, p, d in events if p == f"/internal/rooms/{code}/kick"]
        assert kick_bodies[0].get("membership_seq") == guest_seq
    finally:
        server.shutdown()
        server.server_close()


def test_quiet_match_survives_sweep_closes_when_empty_and_closes_after_unreachable_bound(monkeypatch):
    secret = "third-review-secret-0123"
    live_peers: list[str] = ["host", "guest"]
    calls: list[str] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # noqa: A002
            pass

        def do_GET(self):
            calls.append(self.path)
            body = json.dumps({"ok": True, "user_ids": live_peers}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                self.rfile.read(length)
            calls.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')

    server = HTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
    try:
        monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", f"http://127.0.0.1:{port}")
        monkeypatch.setenv("ARCADE_RELAY_ADMIN_SECRET", secret)

        # Case 1 & 2: quiet match survives both when cache was empty and when cache went stale.
        real_monotonic = time.monotonic
        for asked_before in (False, True):
            with _wt_peers_lock:
                _wt_peers_cache.clear()
                _wt_peers_inflight.clear()
                _wt_peers_backoff_until.clear()
                _wt_peers_failures.clear()
            calls.clear()
            live_peers[:] = ["host", "guest"]
            now = [1000.0]
            mono = [real_monotonic()]
            monkeypatch.setattr(room_base.time, "monotonic", lambda: mono[0])

            hub = openbf_rooms.OpenbfRoomHub(clock=lambda: now[0])
            code = hub.create(user_id="host", name="Host", settings=openbf_rooms.OpenbfSettings(), wt_relay=True)["code"]
            hub.join(code, user_id="guest", name="Guest")
            if asked_before:
                hub.sweep()
                deadline = real_monotonic() + 2.0
                while code not in _wt_peers_cache and real_monotonic() < deadline:
                    time.sleep(0.02)
                assert code in _wt_peers_cache

            now[0] += 600.0
            mono[0] += 600.0
            hub.sweep()
            assert code in hub.rooms, f"quiet match closed prematurely (asked_before={asked_before})"
            deadline = real_monotonic() + 2.0
            while (_wt_peers_cache.get(code) or (0.0, set()))[0] < mono[0] and real_monotonic() < deadline:
                time.sleep(0.02)
            # Subsequent sweep with fresh live peers refreshes last_seen_at and keeps the room open.
            hub.sweep()
            assert code in hub.rooms
            assert not any(path.endswith("/close") for path in calls)

        # Case 3: relay explicitly answers nobody is connected -> room closes once the host had its grace to come back.
        live_peers[:] = []
        for wait_s, kept in ((600.0, True), (200.0, False)):
            now[0] += wait_s
            mono[0] += wait_s
            hub.sweep()  # stale -> triggers refresh and holds off once
            assert code in hub.rooms
            deadline = real_monotonic() + 2.0
            while (_wt_peers_cache.get(code) or (0.0, set()))[0] < mono[0] and real_monotonic() < deadline:
                time.sleep(0.02)
            assert _wt_peers_cache[code][1] == set()
            hub.sweep()
            assert (code in hub.rooms) is kept
    finally:
        server.shutdown()
        server.server_close()

    # Case 4: relay is completely unreachable -> holds off across continued failures, then closes once bound elapses.
    with _wt_peers_lock:
        _wt_peers_cache.clear()
        _wt_peers_inflight.clear()
        _wt_peers_backoff_until.clear()
        _wt_peers_failures.clear()
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", "http://127.0.0.1:1")
    now2 = [2000.0]
    mono2 = [5000.0]
    monkeypatch.setattr(room_base.time, "monotonic", lambda: mono2[0])
    hub2 = openbf_rooms.OpenbfRoomHub(clock=lambda: now2[0])
    code2 = hub2.create(user_id="host", name="Host", settings=openbf_rooms.OpenbfSettings(), wt_relay=True)["code"]
    now2[0] += 600.0
    mono2[0] += 600.0
    hub2.sweep()
    assert code2 in hub2.rooms  # check 1 holds off
    for step in (50.0, 50.0):
        now2[0] += step
        mono2[0] += step
        hub2.sweep()
        assert code2 in hub2.rooms  # checks 2-3 still within 150s unreachable bound
    now2[0] += 60.0
    mono2[0] += 60.0
    hub2.sweep()
    assert code2 not in hub2.rooms  # check 4 (>=3 checks & >=150s continued failures) closes cleanly


def test_one_failed_check_then_a_gap_does_not_close_match(monkeypatch):
    with _wt_peers_lock:
        _wt_peers_cache.clear()
        _wt_peers_inflight.clear()
        _wt_peers_backoff_until.clear()
        _wt_peers_failures.clear()
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", "http://127.0.0.1:1")
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_SECRET", "x" * 20)
    asked: list[str] = []
    monkeypatch.setattr(room_base, "wt_relay_refresh_peers_async", asked.append)
    now, mono = [1000.0], [5000.0]
    monkeypatch.setattr(room_base.time, "monotonic", lambda: mono[0])
    hub = openbf_rooms.OpenbfRoomHub(clock=lambda: now[0])
    code = hub.create(user_id="host", name="Host", settings=openbf_rooms.OpenbfSettings(), wt_relay=True)["code"]
    hub.join(code, user_id="b", name="B")
    now[0] += 1000.0
    mono[0] += 1000.0
    hub.sweep()
    now[0] += 200.0
    mono[0] += 200.0
    hub.sweep()
    assert code in hub.rooms, "closed without a second answer after one failed check and a quiet gap"
    assert asked.count(code) >= 2
