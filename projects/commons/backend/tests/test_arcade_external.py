"""Tests for config-driven external Arcade services and HMAC-SHA256 SSO launch."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import external_services, routes
from fridge import cache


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


FRIDGE_SECRET = b"fridge-ticket-secret"
SERVICE_SECRET = "test-service-secret-0123456789"
OWNER_ID = "11111111-1111-4111-8111-111111111111"
LIBRARY_ID = "22222222-2222-4222-8222-222222222222"


class FakeFridge:
    def app_library(self, library_id: str, app: str) -> dict | None:
        if (library_id, app) != (LIBRARY_ID, "sample-farm"):
            return None
        return {"id": library_id, "owner_user_id": OWNER_ID, "app": app}


def _service_request(secret: str = SERVICE_SECRET, **claims) -> dict:
    payload = {"purpose": "fridge-ticket", "library_id": LIBRARY_ID, "exp": int(time.time()) + 60, **claims}
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode()).rstrip(b"=").decode()
    digest = hmac.new(secret.encode(), encoded.encode(), hashlib.sha256).digest()
    return {"ticket": f"{encoded}.{base64.urlsafe_b64encode(digest).rstrip(b'=').decode()}"}


def _hosted_game_client(monkeypatch, tmp_path) -> TestClient:
    services = [
        {"id": sid, "title": sid, "url": f"https://{sid}.example.test", "sso_secret_env": "FV_COZY_SSO_SECRET"}
        for sid in ("sample-farm", "other-game")
    ]
    monkeypatch.setenv("ARCADE_EXTERNAL_GAMES_JSON", json.dumps(services))
    monkeypatch.setenv("FV_COZY_SSO_SECRET", SERVICE_SECRET)
    client = _app_with_user(monkeypatch)
    client.app.state.fridge_store = FakeFridge()
    client.app.state.fridge_cache = cache.CacheConfig(tmp_path, 100, 60, FRIDGE_SECRET, "https://content.example")
    return client


def test_hosted_game_server_reads_only_the_library_published_for_it(monkeypatch, tmp_path):
    client = _hosted_game_client(monkeypatch, tmp_path)
    answer = client.post("/arcade/external/sample-farm/fridge-ticket", json=_service_request())
    assert answer.status_code == 200
    assert answer.headers["cache-control"] == "no-store"
    base, _, ticket = answer.json()["base_url"].rstrip("/").rpartition("/")
    assert base == "https://content.example/fridge/c"
    assert cache.open_ticket(FRIDGE_SECRET, ticket)[:2] == (OWNER_ID, LIBRARY_ID)
    assert client.post("/arcade/external/other-game/fridge-ticket", json=_service_request()).status_code == 404


def test_fridge_ticket_refuses_requests_the_service_did_not_sign_for_it(monkeypatch, tmp_path):
    client = _hosted_game_client(monkeypatch, tmp_path)
    launch = external_services.mint_sso_ticket(
        sub="user-1234", username="chef", first_name="A", last_name="B", is_admin=True, secret=SERVICE_SECRET,
    )
    refused = [
        _service_request(secret="another-secret-0123456789"),
        _service_request(exp=int(time.time()) - 1),
        _service_request(exp=int(time.time()) + 3600),
        _service_request(library_id="not-a-uuid"),
        _service_request(library_id=7),
        _service_request(purpose="launch"),
        {"ticket": launch},
        {"ticket": "garbage"},
        {"ticket": "\u00e9.\u00e9"},
    ]
    assert [client.post("/arcade/external/sample-farm/fridge-ticket", json=body).status_code for body in refused] == [403] * len(refused)
    assert client.post("/arcade/external/unknown/fridge-ticket", json=_service_request()).status_code == 403
