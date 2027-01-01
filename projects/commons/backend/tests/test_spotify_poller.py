"""Poller tests: a full tick against the mock client stores the play
log and the daily snapshots, is idempotent within the day, refreshes an
expired access token (persisting the rotation), and isolates a broken
account from the rest of the fan-out.
"""

from datetime import datetime, timedelta, timezone

import pytest

from spotify import accounts, poller
from spotify.spotify_client import MockSpotifyClient
from tests.spotify_fakes import TEST_CREDENTIALS_KEY, FakeSupabase


@pytest.fixture()
def db(monkeypatch):
    monkeypatch.setenv("SPOTIFY_CREDENTIALS_KEY", TEST_CREDENTIALS_KEY)
    return FakeSupabase()


def _account(db, label="warner", **overrides):
    kwargs = {
        "owner_user_id": "user-1",
        "label": label,
        "spotify_user_id": "fixture-user",
        "refresh_token": MockSpotifyClient.REFRESH_TOKEN,
        "access_token": MockSpotifyClient.ACCESS_TOKEN,
        "expires_in": 3600,
        "scopes": "user-read-recently-played user-top-read",
    }
    kwargs.update(overrides)
    return accounts.create_account(db, **kwargs)


def test_poll_account_stores_plays_and_snapshots(db):
    created = _account(db)
    account = accounts.get_account_by_token(db, created["token"])
    result = poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")
    assert result["seen"] == 9
    assert result["stored"] == 9
    assert result["snapshots"] == 6  # tracks+artists x 3 time ranges
    assert len(db.stores["spotify_plays"]) == 9
    assert len(db.stores["spotify_top_snapshots"]) == 6
    assert db.stores["spotify_accounts"][0]["last_polled_at"] is not None


def test_second_poll_same_day_is_a_noop(db):
    created = _account(db)
    client = MockSpotifyClient()
    account = accounts.get_account_by_token(db, created["token"])
    poller.poll_account(db, account, client, today="2026-12-04")
    again = poller.poll_account(db, account, client, today="2026-12-04")
    assert again["stored"] == 0
    assert again["snapshots"] == 0
    assert len(db.stores["spotify_plays"]) == 9


def test_expired_access_token_is_refreshed_and_persisted(db):
    created = _account(db)
    # Force the stored access token to look expired and foreign.
    past = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    db.stores["spotify_accounts"][0]["access_expires_at"] = past
    db.stores["spotify_accounts"][0]["access_token_enc"] = accounts.encrypt_secret("stale")
    account = accounts.get_account_by_token(db, created["token"])
    assert account["access_token"] == "stale"
    result = poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")
    assert result["stored"] == 9
    refreshed = accounts.get_account_by_token(db, created["token"])
    assert refreshed["access_token"] == MockSpotifyClient.ACCESS_TOKEN


def test_run_tick_isolates_auth_failure(db):
    good = _account(db, label="good")
    bad = _account(db, label="bad", owner_user_id="user-2", refresh_token="revoked-token",
                   access_token=None, expires_in=None)
    summary = poller.run_tick(db, MockSpotifyClient())
    assert summary["accounts"] == 2
    assert summary["polled"] == 1
    assert summary["auth_failed"] == 1
    assert summary["stored"] == 9
    assert good["id"] != bad["id"]


def test_run_tick_skips_unowned_accounts(db):
    # Rows from before onboarding required a Commons user are not polled.
    _account(db, label="owned")
    db.stores["spotify_accounts"].append(
        {**db.stores["spotify_accounts"][0], "id": "legacy", "owner_user_id": None,
         "token_hash": "x" * 64}
    )
    summary = poller.run_tick(db, MockSpotifyClient())
    assert summary["accounts"] == 1
