"""Tests for opt-in WebTransport relay tickets (wt2.) and CSP wiring."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json

from starlette.requests import Request

from arcade.room_base import (
    WT_TICKET_KEY_DOMAIN,
    WT_TICKET_PREFIX,
    issue_wt_relay_ticket,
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
    csp = web_bundle_csp(_fake_request())
    assert "relay.cozycommons.dev" not in csp


def test_wt_relay_ticket_format_and_csp_when_configured(monkeypatch):
    secret = "dedicated-wt-relay-secret-0123456789"
    monkeypatch.setenv("ARCADE_WT_RELAY_URL", "https://relay.cozycommons.dev/")
    monkeypatch.setenv("ARCADE_RELAY_TICKET_SECRET", secret)

    desc = wt_relay_descriptor(
        code="bo1-zm01",
        user_id="user-42",
        profile="ipv4_12",
        seat_id=1,
        is_host=True,
        name="Operator",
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
    assert claims["p"] == "ipv4_12"
    assert claims["id"] == 1
    assert claims["h"] is True
    assert claims["n"] == "Operator"
    assert claims["m"] == 4

    csp = web_bundle_csp(_fake_request())
    assert "https://relay.cozycommons.dev" in csp
    assert "wss://relay.cozycommons.dev" in csp


def test_wt_relay_rejects_non_https_or_malformed_url(monkeypatch):
    monkeypatch.setenv("ARCADE_RELAY_TICKET_SECRET", "dedicated-wt-relay-secret-0123456789")
    for bad in ("http://relay.cozycommons.dev", "https://bad host/x", "javascript:alert(1)"):
        monkeypatch.setenv("ARCADE_WT_RELAY_URL", bad)
        assert wt_relay_base_url() is None
        assert wt_relay_csp_origins() == []
