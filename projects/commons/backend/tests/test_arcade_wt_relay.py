"""Tests for opt-in WebTransport relay tickets (wt2.), CSP wiring, stable BO1 seats, and loopback admin bridge."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
import threading

from starlette.requests import Request

from arcade.bo1_rooms import Bo1RoomHub, Bo1Settings
from arcade.room_base import (
    WT_TICKET_KEY_DOMAIN,
    WT_TICKET_PREFIX,
    issue_wt_relay_ticket,
    truncate_utf8,
    wt_relay_active_peers,
    wt_relay_admin_config,
    wt_relay_base_url,
    wt_relay_csp_origins,
    wt_relay_descriptor,
)
from arcade.routes import web_bundle_csp


def _fake_request() -> Request:
    return Request(
        {
            "type": "http",
            "scheme": "https",
            "method": "GET",
            "path": "/arcade/s/test/",
            "headers": [(b"host", b"api.cozycommons.dev")],
            "query_string": b"",
            "client": ("127.0.0.1", 12345),
            "server": ("api.cozycommons.dev", 443),
        }
    )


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
    assert "https://relay.cozycommons.dev" not in connect_src
    assert "wss://relay.cozycommons.dev" not in connect_src


def test_wt_relay_ticket_format_utf8_name_and_csp_when_configured(monkeypatch):
    secret = "dedicated-wt-relay-secret-0123456789"
    monkeypatch.setenv("ARCADE_WT_RELAY_URL", "https://relay.cozycommons.dev/")
    monkeypatch.setenv("ARCADE_RELAY_TICKET_SECRET", secret)

    long_cjk_name = "猫" * 30  # 90 UTF-8 bytes
    desc = wt_relay_descriptor(
        code="bo1-zm01",
        user_id="user-42",
        profile="ipv4_12",
        seat_id=1,
        is_host=True,
        name=long_cjk_name,
        max_players=4,
    )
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
    assert claims["e"] > claims["i"]
    assert claims["p"] == "ipv4_12"
    assert claims["id"] == 1
    assert claims["h"] is True
    assert len(claims["n"].encode("utf-8")) <= 64
    assert claims["n"] == truncate_utf8(long_cjk_name, 64)
    assert claims["m"] == 4

    connect_src = _csp_directive_tokens(web_bundle_csp(_fake_request()), "connect-src")
    assert "https://relay.cozycommons.dev" in connect_src
    assert "wss://relay.cozycommons.dev" in connect_src


def test_wt_relay_rejects_non_https_or_malformed_url(monkeypatch):
    monkeypatch.setenv("ARCADE_RELAY_TICKET_SECRET", "dedicated-wt-relay-secret-0123456789")
    for bad in ("http://relay.cozycommons.dev", "https://bad host/x", "javascript:alert(1)"):
        monkeypatch.setenv("ARCADE_WT_RELAY_URL", bad)
        assert wt_relay_base_url() is None
        assert wt_relay_csp_origins() == []


def test_bo1_stable_seat_octets_do_not_collide_after_leave_and_rejoin():
    hub = Bo1RoomHub()
    created = hub.create(user_id="host", name="Host", settings=Bo1Settings())
    code = created["code"]
    hub.join(code, user_id="p2", name="P2")
    hub.join(code, user_id="p3", name="P3")
    room = hub.rooms[code]
    assert room.members["host"].seat_octet == 1
    assert room.members["p2"].seat_octet == 2
    assert room.members["p3"].seat_octet == 3

    # p2 leaves and p4 joins: p3 MUST keep seat 3, and p4 takes the free seat 2 (never collides with p3).
    hub.leave(code, user_id="p2")
    hub.join(code, user_id="p4", name="P4")
    assert room.members["host"].seat_octet == 1
    assert room.members["p3"].seat_octet == 3
    assert room.members["p4"].seat_octet == 2
    assert len({m.seat_octet for m in room.members.values()}) == 3


def test_wt_admin_bridge_is_loopback_only_and_syncs_sweep_kick_close_start(monkeypatch):
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_SECRET", "admin-bridge-secret-0123456789")
    monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", "http://example.com:9443")
    assert wt_relay_admin_config() is None

    events: list[tuple[str, str, dict]] = []
    event_cv = threading.Condition()
    live_peers = ["host", "guest"]

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # noqa: A002
            pass

        def do_GET(self):
            if self.headers.get("Authorization") != "Bearer admin-bridge-secret-0123456789":
                self.send_response(401)
                self.end_headers()
                return
            body = json.dumps({"ok": True, "user_ids": live_peers}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if self.headers.get("Authorization") != "Bearer admin-bridge-secret-0123456789":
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
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        monkeypatch.setenv("ARCADE_RELAY_ADMIN_URL", f"http://127.0.0.1:{port}")
        now = [1000.0]
        hub = Bo1RoomHub(host_grace_s=180.0, member_stale_s=180.0, clock=lambda: now[0])
        code = hub.create(user_id="host", name="Host", settings=Bo1Settings())["code"]
        hub.join(code, user_id="guest", name="Guest")

        assert wt_relay_active_peers(code) == {"host", "guest"}

        # Advance past 180s grace: because both peers are live on the Go relay, sweep() keeps them!
        now[0] += 300.0
        hub.sweep()
        assert code in hub.rooms
        assert set(hub.rooms[code].members) == {"host", "guest"}

        # Start, kick, and close all notify the Go relay over loopback.
        hub.start(code, user_id="host")
        hub.kick(code, user_id="host", target_user_id="guest", ban=True)
        hub.close(code, user_id="host")

        with event_cv:
            event_cv.wait_for(lambda: len(events) >= 3, timeout=3.0)
        paths = {p for _, p, _ in events}
        assert f"/internal/rooms/{code}/start" in paths
        assert f"/internal/rooms/{code}/kick" in paths
        assert f"/internal/rooms/{code}/close" in paths
    finally:
        server.shutdown()
        server.server_close()
