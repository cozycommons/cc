"""HTTP-level tests for the ESPN Fantasy FastAPI routes.

FastAPI TestClient with every external boundary faked: account resolution,
the ESPN wire client, snapshot storage, and onboarding. Covers auth, error
mapping, the snapshot-based trends endpoint, and that /matchups does not
exist in v1.
"""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from espn import routes
from espn.accounts import AccountError

FAKE_ACCOUNT = {
    "id": "acc-1",
    "label": "warner",
    "league_id": 123456,
    "season": 2027,
    "espn_s2": "s2-secret",
    "swid": "{SWID-1}",
    "lineup_automation_enabled": False,
}

LEAGUE_PAYLOAD = {
    "id": 123456,
    "seasonId": 2027,
    "settings": {"name": "Fantasy Hoops '27", "size": 2,
                 "scoringSettings": {"scoringItems": []}},
    "status": {"currentMatchupPeriod": 1, "currentScoringPeriod": 10,
               "firstScoringPeriod": 1},
    "members": [
        {"id": "m1", "displayName": "Alice"},
        {"id": "m2", "displayName": "Bob"},
    ],
    "teams": [
        {
            "id": 1, "abbrev": "ALP", "name": "Alpha", "owners": ["m1"],
            "record": {"overall": {
                "wins": 3, "losses": 1, "ties": 0,
                "pointsFor": 400.0, "pointsAgainst": 350.0,
                "streak": {"type": "WIN", "length": 1},
            }},
            "roster": {"entries": []},
        },
        {
            "id": 2, "abbrev": "BET", "name": "Beta", "owners": ["m2"],
            "record": {"overall": {
                "wins": 1, "losses": 3, "ties": 0,
                "pointsFor": 300.0, "pointsAgainst": 380.0,
                "streak": {"type": "LOSS", "length": 2},
            }},
            "roster": {"entries": []},
        },
    ],
    "schedule": [],
    "transactions": [],
    "draftDetail": {"drafted": False, "picks": []},
}


class FakeClient:
    """Minimal ESPN wire fake for route tests (no network)."""

    league_id = 123456
    season = 2027

    def get_league(self, views, max_age=0):
        return LEAGUE_PAYLOAD

    def get_players(self, limit=300, max_age=0):
        return []


CURRENT_SNAP = {
    "league_id": 123456,
    "season": 2027,
    "name": "Fantasy Hoops '27",
    "current_scoring_period": 10,
    "current_matchup_period": 1,
    "teams": [],
    "players": [
        {"player_id": 1, "name": "Hot", "team_id": 1,
         "percent_owned": 80.0, "percent_started": 70.0,
         "percent_change": 3.5, "season_fantasy_points": 100.0,
         "recent7_fantasy_points": 105.0},
        {"player_id": 2, "name": "Cold", "team_id": 2,
         "percent_owned": 40.0, "percent_started": 30.0,
         "percent_change": -2.0, "season_fantasy_points": 200.0,
         "recent7_fantasy_points": 70.0},
    ],
}


@pytest.fixture()
def app(monkeypatch):
    application = FastAPI()
    application.include_router(routes.router, prefix="/espn")
    application.state.supabase = object()  # never touched; boundaries faked

    def fake_get_account(supabase, token):
        if token == "good-token":
            return dict(FAKE_ACCOUNT)
        raise AccountError("invalid token")

    def fake_make_client(account):
        return FakeClient()

    def fake_ensure_snapshot(supabase, account, client, max_age_s=3600):
        return {
            "current": CURRENT_SNAP,
            "previous": None,
            "captured_at": "2026-10-12T00:00:00Z",
            "fresh_capture": True,
        }

    def fake_latest_snapshots(supabase, account_id, limit=2):
        return [{"captured_at": "2026-10-12T00:00:00Z"}]

    monkeypatch.setattr(routes.accounts, "get_account_by_token", fake_get_account)
    monkeypatch.setattr(routes.accounts, "make_client_for_account", fake_make_client)
    monkeypatch.setattr(routes.snapshots, "ensure_snapshot", fake_ensure_snapshot)
    monkeypatch.setattr(routes.snapshots, "latest_snapshots", fake_latest_snapshots)
    routes._ONBOARD_ATTEMPTS.clear()
    return application


@pytest.fixture()
def client(app):
    return TestClient(app)


def auth(token="good-token"):
    return {"Authorization": f"Bearer {token}"}


# --- auth --------------------------------------------------------------------


def test_no_token_is_401(client):
    r = client.get("/espn/me")
    assert r.status_code == 401


def test_bad_token_is_401(client):
    r = client.get("/espn/me", headers=auth("bogus-token"))
    assert r.status_code == 401


def test_me_shape(client):
    r = client.get("/espn/me", headers=auth())
    assert r.status_code == 200
    assert r.json() == {
        "id": "acc-1",
        "label": "warner",
        "league_id": 123456,
        "season": 2027,
        "lineup_automation_enabled": False,
    }


# --- reads ---------------------------------------------------------------------


def test_standings(client):
    r = client.get("/espn/standings", headers=auth())
    assert r.status_code == 200
    body = r.json()
    assert body["count"] == 2
    assert [s["team_id"] for s in body["standings"]] == [1, 2]
    assert body["standings"][0]["rank"] == 1


def test_league(client):
    r = client.get("/espn/league", headers=auth())
    assert r.status_code == 200
    assert r.json()["name"] == "Fantasy Hoops '27"


def test_team_detail(client):
    r = client.get("/espn/teams/1", headers=auth())
    assert r.status_code == 200
    assert r.json()["team"]["name"] == "Alpha"


def test_unknown_team_is_404(client):
    r = client.get("/espn/teams/99", headers=auth())
    assert r.status_code == 404


def test_player_trends_snapshot_shape(client):
    r = client.get("/espn/trends/players", headers=auth())
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"ownership", "performance", "snapshot"}
    # first snapshot (previous=None): ESPN's own fallbacks are the source
    assert body["ownership"]["source"] == "espn_percent_change"
    assert [p["player_id"] for p in body["ownership"]["most_added"]] == [1]
    assert body["performance"]["source"] == "espn_splits"
    assert [p["player_id"] for p in body["performance"]["risers"]] == [1]
    assert body["snapshot"] == {
        "captured_at": "2026-10-12T00:00:00Z",
        "fresh_capture": True,
        "history": False,
    }


def test_matchups_route_does_not_exist(client):
    r = client.get("/espn/matchups", headers=auth())
    assert r.status_code == 404


# --- onboarding ------------------------------------------------------------------


# --- account deletion ------------------------------------------------------


@pytest.fixture()
def deleted_ids(app, monkeypatch):
    calls = []

    def fake_delete(supabase, account_id):
        calls.append(account_id)
        return account_id

    monkeypatch.setattr(routes.accounts, "delete_account", fake_delete)
    return calls


def test_delete_account_no_token_is_401(client, deleted_ids):
    r = client.delete("/espn/account")
    assert r.status_code == 401
    assert deleted_ids == []


def test_delete_account_bad_token_is_401(client, deleted_ids):
    r = client.delete("/espn/account", headers=auth("bogus-token"))
    assert r.status_code == 401
    assert deleted_ids == []


def test_delete_account_deletes_own_account(client, deleted_ids):
    r = client.delete("/espn/account", headers=auth())
    assert r.status_code == 200
    assert r.json() == {"deleted": True, "id": "acc-1"}
    assert deleted_ids == ["acc-1"]


def test_delete_account_cannot_delete_another_account(
    client, monkeypatch, deleted_ids
):
    accounts_by_token = {
        "token-a": dict(FAKE_ACCOUNT, id="acc-a"),
        "token-b": dict(FAKE_ACCOUNT, id="acc-b"),
    }

    def get_account(supabase, token):
        if token in accounts_by_token:
            return accounts_by_token[token]
        raise AccountError("invalid token")

    monkeypatch.setattr(routes.accounts, "get_account_by_token", get_account)
    r = client.delete("/espn/account", headers=auth("token-b"))
    assert r.status_code == 200
    assert r.json() == {"deleted": True, "id": "acc-b"}
    # token-b deleted only its own account; acc-a was never touched
    assert deleted_ids == ["acc-b"]


def test_onboard_returns_token_once(client, monkeypatch):
    def fake_create(supabase, label, league_id, season, espn_s2, swid, *, enable_automation):
        assert enable_automation is True
        assert league_id == 123456
        assert season == 2027
        assert espn_s2 == "s2-secret"
        assert swid == "{SWID-1}"
        return {
            "id": "acc-9",
            "label": label,
            "league_id": league_id,
            "season": season,
            "token": "cce_secret_once",
        }

    monkeypatch.setattr(routes.accounts, "create_account", fake_create)
    r = client.post("/espn/onboard", json={
        "label": "espn",
        "league_id": 123456,
        "season": 2027,
        "espn_s2": "s2-secret",
        "swid": "{SWID-1}",
    })
    assert r.status_code == 200
    assert r.json()["token"] == "cce_secret_once"
    assert r.json()["id"] == "acc-9"


# --- scoreboard relay ----------------------------------------------------------


@pytest.fixture()
def relay_app(app, monkeypatch):
    recorded = []

    def fake_record(supabase, request_key, payload, fetched_at):
        recorded.append((request_key, payload, fetched_at))
        return {"fetched_at": "2026-12-05T14:00:00+00:00",
                "received_at": "2026-12-05T14:00:01+00:00"}

    monkeypatch.setattr(routes, "record_scoreboard_payload", fake_record)
    monkeypatch.setenv("ESPN_SCOREBOARD_RELAY_TOKEN", "relay-key")
    app.state.recorded = recorded
    return app


RELAY = {"Authorization": "Bearer relay-key"}


def test_relay_requires_auth(relay_app):
    r = TestClient(relay_app).post(
        "/espn/scoreboard/relay",
        json={"dates": "20261205", "fetched_at": "2026-12-05T14:00:00Z",
              "payload": {"events": []}},
    )
    assert r.status_code == 401


def test_relay_rejects_an_account_token(relay_app):
    # Account tokens cannot write the slate every account's runs read.
    r = TestClient(relay_app).post(
        "/espn/scoreboard/relay",
        headers=auth(),
        json={"dates": "20261205", "fetched_at": "2026-12-05T14:00:00Z",
              "payload": {"events": []}},
    )
    assert r.status_code == 401
    assert relay_app.state.recorded == []


def test_relay_is_disabled_without_its_token(relay_app, monkeypatch):
    monkeypatch.delenv("ESPN_SCOREBOARD_RELAY_TOKEN")
    r = TestClient(relay_app).post(
        "/espn/scoreboard/relay",
        headers=RELAY,
        json={"dates": "20261205", "fetched_at": "2026-12-05T14:00:00Z",
              "payload": {"events": []}},
    )
    assert r.status_code == 503


def test_relay_rejects_an_oversized_body(relay_app, monkeypatch):
    monkeypatch.setattr(routes, "RELAY_MAX_BODY_BYTES", 64)
    r = TestClient(relay_app).post(
        "/espn/scoreboard/relay",
        headers=RELAY,
        json={"dates": "20261205", "fetched_at": "2026-12-05T14:00:00Z",
              "payload": {"events": [{"id": "x" * 100}]}},
    )
    assert r.status_code == 413
    assert relay_app.state.recorded == []


def test_relay_stores_a_day_payload(relay_app):
    client = TestClient(relay_app)
    payload = {"events": [{"id": "401"}]}
    r = client.post(
        "/espn/scoreboard/relay",
        headers=RELAY,
        json={"dates": "20261205", "fetched_at": "2026-12-05T14:00:00Z",
              "payload": payload},
    )
    assert r.status_code == 200
    assert r.json() == {
        "stored": True,
        "dates": "20261205",
        "fetched_at": "2026-12-05T14:00:00+00:00",
        "received_at": "2026-12-05T14:00:01+00:00",
    }
    assert relay_app.state.recorded == [
        ("20261205", payload, "2026-12-05T14:00:00Z")
    ]


def test_relay_rejects_a_bad_dates_key(relay_app):
    r = TestClient(relay_app).post(
        "/espn/scoreboard/relay",
        headers=RELAY,
        json={"dates": "2026-12-05", "fetched_at": "2026-12-05T14:00:00Z",
              "payload": {"events": []}},
    )
    assert r.status_code == 400
    assert relay_app.state.recorded == []


def test_relay_rejects_a_non_scoreboard_payload(relay_app):
    r = TestClient(relay_app).post(
        "/espn/scoreboard/relay",
        headers=RELAY,
        json={"dates": "20261205", "fetched_at": "2026-12-05T14:00:00Z",
              "payload": {"games": []}},
    )
    assert r.status_code == 400
    assert relay_app.state.recorded == []
