import urllib.parse
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from commons_account import routes as account_routes
from spotify import accounts, logic, poller, routes
from spotify.spotify_client import MockSpotifyClient
from tests.spotify_fakes import TEST_CREDENTIALS_KEY, FakeSupabase


@pytest.fixture()
def db(monkeypatch):
    monkeypatch.setenv("SPOTIFY_CREDENTIALS_KEY", TEST_CREDENTIALS_KEY)
    monkeypatch.delenv("SPOTIFY_CLIENT_ID", raising=False)
    monkeypatch.delenv("SPOTIFY_CLIENT_SECRET", raising=False)
    monkeypatch.setenv("SPOTIFY_USE_MOCK", "1")
    monkeypatch.delenv("SPOTIFY_REDIRECT_URI", raising=False)
    monkeypatch.setenv("SITE_URL", "https://cozycommons.dev")
    return FakeSupabase()


def fake_current_user(request: Request):
    # Stands in for the Supabase session check: the X-User header names
    # the signed-in Commons user, and no header means signed out.
    user_id = request.headers.get("x-user")
    if not user_id:
        raise HTTPException(status_code=401, detail="sign in")
    return SimpleNamespace(id=user_id)


@pytest.fixture()
def client(db):
    app = FastAPI()
    app.state.spotify_supabase = db
    app.state.mcp_supabase = db
    app.include_router(routes.router, prefix="/spotify")
    app.include_router(account_routes.router, prefix="/account")
    account_routes._CONNECT_ATTEMPTS.clear()
    app.dependency_overrides[account_routes.current_user_live] = fake_current_user
    routes._OAUTH_STATES.clear()
    return TestClient(app, base_url="https://api.test")


def seed_account(db: FakeSupabase, user: str = "user-1") -> dict:
    return accounts.create_account(db, user, "warner", "fixture-user", MockSpotifyClient.REFRESH_TOKEN)


def reconnect(client: TestClient, db: FakeSupabase) -> dict:
    start = client.post("/account/linked-accounts/spotify", headers={"x-user": "user-1"})
    callback = client.get(start.json()["authorize_url"], follow_redirects=False)
    assert callback.headers["location"] == "https://cozycommons.dev/account?spotify=connected#spotify"
    return db.stores["spotify_accounts"][0]


def auth(token):
    return {"Authorization": f"Bearer {token}"}


def test_connect_requires_a_commons_user(client, db):
    assert client.post("/account/linked-accounts/spotify").status_code == 401
    assert db.stores["spotify_accounts"] == []


def test_reconnecting_replaces_the_token_and_keeps_history(client, db):
    first = seed_account(db)
    account = accounts.get_account_by_token(db, first["token"])
    poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")
    second = reconnect(client, db)
    assert len(db.stores["spotify_accounts"]) == 1
    assert second["id"] == first["id"]
    assert client.get("/spotify/me", headers=auth(first["token"])).status_code == 401
    assert logic.summary(db, second["id"], days=3660)["total_plays"] == 9


def test_reconnecting_a_different_spotify_login_drops_the_old_history(
    client, db, monkeypatch
):
    first = seed_account(db)
    account = accounts.get_account_by_token(db, first["token"])
    poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")
    # The same Commons user now completes the flow with another Spotify login.
    monkeypatch.setattr(
        MockSpotifyClient, "me", lambda self, access_token: {"id": "someone-else"}
    )
    second = reconnect(client, db)
    assert second["id"] != first["id"]
    assert [r["spotify_user_id"] for r in db.stores["spotify_accounts"]] == ["someone-else"]
    assert client.get("/spotify/me", headers=auth(first["token"])).status_code == 401
    assert logic.summary(db, second["id"], days=3660)["total_plays"] == 0


def test_connect_without_spotify_credentials_is_503(client, monkeypatch):
    monkeypatch.delenv("SPOTIFY_USE_MOCK")
    r = client.post("/account/linked-accounts/spotify", headers={"x-user": "user-1"})
    assert r.status_code == 503


def assert_error_redirect(response):
    assert response.status_code == 303
    assert response.headers["location"] == "https://cozycommons.dev/account?spotify=error#spotify"
    assert response.headers["cache-control"] == "no-store"


def test_callback_rejects_unknown_state(client):
    response = client.get("/spotify/onboard/callback?code=x&state=bogus", follow_redirects=False)
    assert_error_redirect(response)


def test_no_token_is_401(client):
    assert client.get("/spotify/me").status_code == 401
    assert client.get("/spotify/stats/summary").status_code == 401


def test_bad_token_is_401(client, db):
    seed_account(db)
    assert client.get("/spotify/me", headers=auth("ccs_" + "x" * 43)).status_code == 401
    assert client.get("/spotify/me", headers=auth("not-a-token")).status_code == 401


def test_me_and_stats_after_poll(client, db):
    created = seed_account(db)
    account = accounts.get_account_by_token(db, created["token"])
    poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")

    me = client.get("/spotify/me", headers=auth(created["token"]))
    assert me.status_code == 200
    assert me.json()["spotify_user_id"] == "fixture-user"
    assert me.json()["last_polled_at"] is not None

    tracks = client.get("/spotify/stats/top-tracks", headers=auth(created["token"]))
    assert tracks.status_code == 200
    assert [i["name"] for i in tracks.json()["items"]] == [
        "Forbidden Voices", "SATA", "Choosin' Texas", "Poison", "DON'T BELIEVE IT",
    ]

    artists = client.get("/spotify/stats/top-artists", headers=auth(created["token"]))
    assert [i["name"] for i in artists.json()["items"]][0] == "John Summit"

    podcasts = client.get(
        "/spotify/stats/top-podcasts",
        params={"days": 3660},
        headers=auth(created["token"]),
    )
    assert podcasts.json()["shows"][0]["show_name"] == "Huberman Lab"
    assert podcasts.json()["shows"][0]["plays"] == 2

    summary = client.get(
        "/spotify/stats/summary", params={"days": 3660}, headers=auth(created["token"])
    )
    assert summary.json()["total_plays"] == 9


def test_stats_are_empty_before_first_poll(client, db):
    created = seed_account(db)
    tracks = client.get("/spotify/stats/top-tracks", headers=auth(created["token"]))
    assert tracks.json()["items"] == []
    summary = client.get("/spotify/stats/summary", headers=auth(created["token"]))
    assert summary.json()["total_plays"] == 0


def test_accounts_are_isolated(client, db):
    first = seed_account(db)
    account = accounts.get_account_by_token(db, first["token"])
    poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")
    second = seed_account(db, user="user-2")
    summary = client.get(
        "/spotify/stats/summary", params={"days": 3660}, headers=auth(second["token"])
    )
    assert summary.json()["total_plays"] == 0


def test_delete_account_retires_token(client, db):
    created = seed_account(db)
    r = client.delete("/spotify/account", headers=auth(created["token"]))
    assert r.status_code == 200
    assert client.get("/spotify/me", headers=auth(created["token"])).status_code == 401
    assert db.stores["spotify_accounts"] == []


@pytest.mark.parametrize("wrong_cookie", [False, True], ids=["missing", "mismatched"])
def test_account_callback_requires_starting_browser(client, db, monkeypatch, wrong_cookie):
    start = client.post("/account/linked-accounts/spotify", headers={"x-user": "user-42"})
    callback = start.json()["authorize_url"]
    other = TestClient(client.app, base_url="https://api.test", follow_redirects=False)
    if wrong_cookie:
        (name,) = start.cookies
        other.cookies.set(name, "wrong-nonce")

    def unexpected_exchange(self, code: str, redirect_uri: str, code_verifier: str) -> dict:
        pytest.fail("exchanged a code from another browser")

    monkeypatch.setattr(MockSpotifyClient, "exchange_code", unexpected_exchange)
    assert_error_redirect(other.get(callback))
    assert_error_redirect(client.get(callback, follow_redirects=False))
    assert db.stores["spotify_accounts"] == []


def test_callback_rejects_another_states_nonce(client, db):
    first = client.post("/account/linked-accounts/spotify", headers={"x-user": "user-1"})
    second = client.post("/account/linked-accounts/spotify", headers={"x-user": "user-1"})
    (first_nonce,) = first.cookies.values()
    (second_name,) = second.cookies
    client.cookies.set(second_name, first_nonce, domain="api.test", path="/")
    assert_error_redirect(client.get(second.json()["authorize_url"], follow_redirects=False))
    assert second_name not in client.cookies
    assert db.stores["spotify_accounts"] == []
    valid = client.get(first.json()["authorize_url"], follow_redirects=False)
    assert valid.headers["location"] == "https://cozycommons.dev/account?spotify=connected#spotify"


def test_account_page_oauth_flow_redirects_without_exposing_token(client, db):
    start = client.post("/account/linked-accounts/spotify", headers={"x-user": "user-42"}, json={})
    assert start.status_code == 200
    (name,) = start.cookies
    assert name.startswith("__Host-")
    assert "Path=/" in start.headers["set-cookie"].split("; ")
    cookie = start.headers["set-cookie"].lower()
    assert all(flag in cookie for flag in ("httponly", "secure", "samesite=lax", "max-age=600"))
    assert "domain=" not in cookie
    (nonce,) = start.cookies.values()
    assert nonce and nonce not in start.json()["authorize_url"]
    cb = client.get(start.json()["authorize_url"], follow_redirects=False)
    assert cb.status_code == 303
    assert not client.cookies
    assert_error_redirect(client.get(start.json()["authorize_url"], follow_redirects=False))
    assert cb.headers["location"] == "https://cozycommons.dev/account?spotify=connected#spotify"
    assert cb.headers["cache-control"] == "no-store"
    assert "ccs_" not in cb.headers["location"]
    stored = db.stores["spotify_accounts"][0]
    assert stored["owner_user_id"] == "user-42"
    assert stored["spotify_user_id"] == "fixture-user"
    assert stored["refresh_token_enc"] != MockSpotifyClient.REFRESH_TOKEN

    # Missing code redirects cleanly to the error state instead of raw JSON.
    start2 = client.post("/account/linked-accounts/spotify", headers={"x-user": "user-42"}, json={})
    state2 = urllib.parse.parse_qs(urllib.parse.urlparse(start2.json()["authorize_url"]).query)["state"][0]
    cb_err = client.get("/spotify/onboard/callback", params={"state": state2}, follow_redirects=False)
    assert_error_redirect(cb_err)
    assert not client.cookies

    # Self-service disconnect from /account deletes the user's Spotify row.
    disc = client.delete("/account/linked-accounts/spotify", headers={"x-user": "user-42"})
    assert disc.status_code == 204
    assert db.stores["spotify_accounts"] == []


def test_code_from_a_refused_callback_cannot_be_redeemed_under_another_state(client, db):
    victim_link = client.post("/account/linked-accounts/spotify", headers={"x-user": "attacker"}).json()["authorize_url"]
    victim = TestClient(client.app, base_url="https://api.test", follow_redirects=False)
    assert_error_redirect(victim.get(victim_link))
    leaked_code = urllib.parse.parse_qs(urllib.parse.urlparse(victim_link).query)["code"][0]

    fresh = client.post("/account/linked-accounts/spotify", headers={"x-user": "attacker"}).json()["authorize_url"]
    fresh_state = urllib.parse.parse_qs(urllib.parse.urlparse(fresh).query)["state"][0]
    injected = client.get(
        "/spotify/onboard/callback", params={"code": leaked_code, "state": fresh_state}, follow_redirects=False
    )
    assert_error_redirect(injected)
    assert db.stores["spotify_accounts"] == []
