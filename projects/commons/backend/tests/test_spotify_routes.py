"""HTTP-level tests for the Spotify tracker routes.

FastAPI TestClient with the real accounts/logic code over an in-memory
fake Supabase and the mock Spotify client: the full onboarding flow
(authorize URL -> callback -> token), auth, stats reads after a poll,
per-account isolation and disconnect.
"""

import urllib.parse
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from spotify import accounts, poller, routes
from spotify.spotify_client import MockSpotifyClient
from tests.spotify_fakes import TEST_CREDENTIALS_KEY, FakeSupabase


@pytest.fixture()
def db(monkeypatch):
    monkeypatch.setenv("SPOTIFY_CREDENTIALS_KEY", TEST_CREDENTIALS_KEY)
    monkeypatch.delenv("SPOTIFY_CLIENT_ID", raising=False)
    monkeypatch.delenv("SPOTIFY_CLIENT_SECRET", raising=False)
    monkeypatch.setenv("SPOTIFY_USE_MOCK", "1")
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
    app.include_router(routes.router, prefix="/spotify")
    app.dependency_overrides[routes.current_user_live] = fake_current_user
    routes._ONBOARD_ATTEMPTS.clear()
    routes._OAUTH_STATES.clear()
    return TestClient(app)


def onboard(client, user="user-1"):
    r = client.get(
        "/spotify/onboard", params={"label": "warner"}, headers={"x-user": user}
    )
    assert r.status_code == 200, r.text
    url = r.json()["authorize_url"]
    query = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    r = client.get(
        "/spotify/onboard/callback",
        params={"code": query["code"][0], "state": query["state"][0]},
    )
    assert r.status_code == 200, r.text
    return r.json()


def auth(token):
    return {"Authorization": f"Bearer {token}"}


def test_onboard_flow_mints_token_once(client, db):
    created = onboard(client)
    assert created["token"].startswith("ccs_")
    assert created["label"] == "warner"
    assert created["spotify_user_id"] == "fixture-user"
    stored = db.stores["spotify_accounts"][0]
    assert created["token"] not in str(stored)
    assert stored["refresh_token_enc"] != MockSpotifyClient.REFRESH_TOKEN


def test_onboard_requires_a_commons_user(client, db):
    r = client.get("/spotify/onboard", params={"label": "x"})
    assert r.status_code == 401
    assert db.stores["spotify_accounts"] == []


def test_onboard_stores_the_owner(client, db):
    onboard(client, user="user-7")
    assert db.stores["spotify_accounts"][0]["owner_user_id"] == "user-7"


def test_reconnecting_replaces_the_token_and_keeps_history(client, db):
    first = onboard(client)
    account = accounts.get_account_by_token(db, first["token"])
    poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")
    second = onboard(client)
    assert len(db.stores["spotify_accounts"]) == 1
    assert second["id"] == first["id"]
    assert client.get("/spotify/me", headers=auth(first["token"])).status_code == 401
    summary = client.get(
        "/spotify/stats/summary", params={"days": 3660}, headers=auth(second["token"])
    )
    assert summary.json()["total_plays"] == 9


def test_reconnecting_a_different_spotify_login_drops_the_old_history(
    client, db, monkeypatch
):
    first = onboard(client)
    account = accounts.get_account_by_token(db, first["token"])
    poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")
    # The same Commons user now completes the flow with another Spotify login.
    monkeypatch.setattr(
        MockSpotifyClient, "me", lambda self, access_token: {"id": "someone-else"}
    )
    second = onboard(client)
    assert second["id"] != first["id"]
    assert [r["spotify_user_id"] for r in db.stores["spotify_accounts"]] == ["someone-else"]
    assert client.get("/spotify/me", headers=auth(first["token"])).status_code == 401
    summary = client.get(
        "/spotify/stats/summary", params={"days": 3660}, headers=auth(second["token"])
    )
    assert summary.json()["total_plays"] == 0


def test_onboard_without_spotify_credentials_is_503(client, monkeypatch):
    monkeypatch.delenv("SPOTIFY_USE_MOCK")
    r = client.get("/spotify/onboard", headers={"x-user": "user-1"})
    assert r.status_code == 503


def test_callback_rejects_unknown_state(client):
    r = client.get("/spotify/onboard/callback", params={"code": "x", "state": "bogus"})
    assert r.status_code == 400


def test_no_token_is_401(client):
    assert client.get("/spotify/me").status_code == 401
    assert client.get("/spotify/stats/summary").status_code == 401


def test_bad_token_is_401(client):
    onboard(client)
    assert client.get("/spotify/me", headers=auth("ccs_" + "x" * 43)).status_code == 401
    assert client.get("/spotify/me", headers=auth("not-a-token")).status_code == 401


def test_me_and_stats_after_poll(client, db):
    created = onboard(client)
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


def test_stats_are_empty_before_first_poll(client):
    created = onboard(client)
    tracks = client.get("/spotify/stats/top-tracks", headers=auth(created["token"]))
    assert tracks.json()["items"] == []
    summary = client.get("/spotify/stats/summary", headers=auth(created["token"]))
    assert summary.json()["total_plays"] == 0


def test_accounts_are_isolated(client, db):
    first = onboard(client)
    account = accounts.get_account_by_token(db, first["token"])
    poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")
    second = onboard(client, user="user-2")
    summary = client.get(
        "/spotify/stats/summary", params={"days": 3660}, headers=auth(second["token"])
    )
    assert summary.json()["total_plays"] == 0


def test_delete_account_retires_token(client, db):
    created = onboard(client)
    r = client.delete("/spotify/account", headers=auth(created["token"]))
    assert r.status_code == 200
    assert client.get("/spotify/me", headers=auth(created["token"])).status_code == 401
    assert db.stores["spotify_accounts"] == []


def test_account_page_oauth_flow_redirects_without_exposing_token(db, monkeypatch):
    from commons_account import routes as account_routes

    monkeypatch.setenv("SITE_URL", "https://cozycommons.dev")
    app = FastAPI()
    app.state.spotify_supabase = db
    app.state.mcp_supabase = db
    app.include_router(routes.router, prefix="/spotify")
    app.include_router(account_routes.router, prefix="/account")
    app.dependency_overrides[account_routes.current_user_live] = fake_current_user
    routes._OAUTH_STATES.clear()
    account_routes._CONNECT_ATTEMPTS.clear()
    tc = TestClient(app)

    start = tc.post("/account/linked-accounts/spotify", headers={"x-user": "user-42"}, json={})
    assert start.status_code == 200
    query = urllib.parse.parse_qs(urllib.parse.urlparse(start.json()["authorize_url"]).query)

    cb = tc.get(
        "/spotify/onboard/callback",
        params={"code": query["code"][0], "state": query["state"][0]},
        follow_redirects=False,
    )
    assert cb.status_code == 303
    assert cb.headers["location"] == "https://cozycommons.dev/account?spotify=connected#spotify"
    assert cb.headers["cache-control"] == "private, no-store"
    assert "ccs_" not in cb.headers["location"]
    assert db.stores["spotify_accounts"][0]["owner_user_id"] == "user-42"

    # Missing code redirects cleanly to the error state instead of raw JSON.
    start2 = tc.post("/account/linked-accounts/spotify", headers={"x-user": "user-42"}, json={})
    state2 = urllib.parse.parse_qs(urllib.parse.urlparse(start2.json()["authorize_url"]).query)["state"][0]
    cb_err = tc.get("/spotify/onboard/callback", params={"state": state2}, follow_redirects=False)
    assert cb_err.status_code == 303
    assert cb_err.headers["location"] == "https://cozycommons.dev/account?spotify=error#spotify"

    # Self-service disconnect from /account deletes the user's Spotify row.
    disc = tc.delete("/account/linked-accounts/spotify", headers={"x-user": "user-42"})
    assert disc.status_code == 204
    assert db.stores["spotify_accounts"] == []
