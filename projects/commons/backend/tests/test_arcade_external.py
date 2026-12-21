"""Tests for config-driven external Arcade services and HMAC-SHA256 SSO launch."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import external_services, routes


class FakeStore:
    def profile(self, user_id: str) -> dict:
        return {"settings": {"nickname": "ChefMat"}, "legacy_settings": "", "avatar": "1.gif"}


def _app_with_user(monkeypatch, *, role: str = "member") -> TestClient:
    app = FastAPI()
    app.state.mcp_supabase = object()
    app.include_router(routes.router, prefix="/arcade")
    user = SimpleNamespace(
        id="user-1234",
        email="chef@example.test",
        app_metadata={"commons_role": role},
        user_metadata={"full_name": "Matthew Chef"},
    )
    monkeypatch.setattr(routes, "user_role", lambda _supa, _uid: role)
    app.dependency_overrides[routes.current_user] = lambda: user
    app.dependency_overrides[routes.store] = lambda: FakeStore()
    return TestClient(app)


def test_load_services_rejects_disallowed_secret_env_and_bad_schemes(monkeypatch):
    cfg = [
        {
            "id": "good-svc",
            "title": "Good World",
            "group": "Social Classics",
            "description": "Self-hosted world.",
            "url": "https://world.example.test",
            "sso_path": "/auth/cozy",
            "sso_secret_env": "RC_COZY_SSO_SECRET",
        },
        {
            "id": "bad-secret",
            "title": "Exfil Attempt",
            "url": "https://evil.example.test",
            "sso_secret_env": "SUPABASE_SERVICE_KEY",
        },
        {
            "id": "bad-scheme",
            "title": "JS Scheme",
            "url": "javascript:alert(1)",
        },
        {
            "id": "bad-path",
            "title": "Traversal",
            "url": "https://world.example.test",
            "sso_path": "/../admin",
        },
    ]
    monkeypatch.setenv("ARCADE_EXTERNAL_GAMES_JSON", json.dumps(cfg))
    loaded = external_services.load_services()
    assert [s.id for s in loaded] == ["good-svc"]


def test_external_routes_list_and_mint_verified_sso_ticket(monkeypatch):
    secret = "test-shared-sso-secret-0123456789"
    cfg = [
        {
            "id": "alpha-world",
            "title": "Alpha World",
            "group": "Social Classics",
            "description": "Persistent social world.",
            "url": "https://alpha.example.test",
            "sso_path": "/auth/cozy",
            "sso_secret_env": "ARCADE_EXT_ALPHA_SECRET",
            "thumb_url": "https://alpha.example.test/assets/cover.png",
        }
    ]
    monkeypatch.setenv("ARCADE_EXTERNAL_GAMES_JSON", json.dumps(cfg))
    monkeypatch.setenv("ARCADE_EXT_ALPHA_SECRET", secret)

    client = _app_with_user(monkeypatch, role="admin")
    listing = client.get("/arcade/external")
    assert listing.status_code == 200
    body = listing.json()
    assert body["services"] == [
        {
            "id": "alpha-world",
            "title": "Alpha World",
            "group": "Social Classics",
            "description": "Persistent social world.",
            "sso_enabled": True,
            "thumb_url": "https://alpha.example.test/assets/cover.png",
        }
    ]

    launch = client.post("/arcade/external/alpha-world/launch")
    assert launch.status_code == 200
    assert launch.headers.get("cache-control") == "no-store"
    launch_url = launch.json()["url"]
    parsed = urlsplit(launch_url)
    assert parsed.scheme == "https"
    assert parsed.netloc == "alpha.example.test"
    assert parsed.path == "/auth/cozy"

    ticket = parse_qs(parsed.query)["ticket"][0]
    encoded_payload, provided_sig = ticket.split(".", 1)
    expected_sig = base64.urlsafe_b64encode(
        hmac.new(secret.encode("utf-8"), encoded_payload.encode("ascii"), hashlib.sha256).digest()
    ).rstrip(b"=").decode("ascii")
    assert hmac.compare_digest(provided_sig, expected_sig)

    pad = "=" * (-len(encoded_payload) % 4)
    claims = json.loads(base64.urlsafe_b64decode(encoded_payload + pad).decode("utf-8"))
    assert claims["sub"] == "user-1234"
    assert claims["username"] == "ChefMat"
    assert claims["firstName"] == "Matthew"
    assert claims["lastName"] == "Chef"
    assert claims["isAdmin"] is True
    assert claims["exp"] > 0


def test_external_launch_returns_404_and_503_cleanly(monkeypatch):
    cfg = [
        {
            "id": "missing-secret",
            "title": "Unconfigured",
            "url": "https://beta.example.test",
            "sso_secret_env": "FV_COZY_SSO_SECRET",
        }
    ]
    monkeypatch.setenv("ARCADE_EXTERNAL_GAMES_JSON", json.dumps(cfg))
    monkeypatch.delenv("FV_COZY_SSO_SECRET", raising=False)

    client = _app_with_user(monkeypatch)
    assert client.post("/arcade/external/unknown/launch").status_code == 404
    assert client.post("/arcade/external/missing-secret/launch").status_code == 503
