"""Ages come from ESPN's public team rosters, so the age-32+ rest rule can fire."""
from datetime import datetime, timedelta, timezone

import pytest

from courtside import birthdates, decision_policy
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 6, 20, tzinfo=timezone.utc)
ROSTER = {'athletes': [{'id': '3975', 'displayName': 'Stephen Curry', 'dateOfBirth': '1988-03-14T08:00Z'},
                       {'id': '6430', 'dateOfBirth': None}, {'displayName': 'no id'}]}


@pytest.fixture
def store():
    s = SQLiteStore(':memory:')
    yield s
    s.close()


def test_refresh_saves_birth_dates_weekly_and_ages_follow(store, monkeypatch):
    calls = []
    monkeypatch.setattr(birthdates, 'fetch_roster', lambda team: calls.append(team) or ROSTER)
    assert birthdates.refresh(store, NOW) == 1 and len(calls) == 30
    assert decision_policy.saved_birthdates(store.db) == {3975: '1988-03-14'}
    assert birthdates.refresh(store, NOW + timedelta(days=6)) == 0 and len(calls) == 30
    assert decision_policy.player_age({'id': 3975}, NOW, decision_policy.saved_birthdates(store.db)[3975]) == 38
    assert decision_policy.player_age({'id': 1}, NOW) == 0


def test_offline_refresh_keeps_saved_dates_and_retries(store, monkeypatch):
    monkeypatch.setattr(birthdates, 'fetch_roster', lambda team: ROSTER)
    birthdates.refresh(store, NOW)
    store.set_preference(birthdates.REFRESHED_KEY, (NOW - timedelta(days=8)).isoformat())
    assert birthdates.refresh(store, NOW) == 1  # Stale: re-read.
    store.set_preference(birthdates.REFRESHED_KEY, (NOW - timedelta(days=8)).isoformat())
    from espn.espn_client import EspnError
    monkeypatch.setattr(birthdates, 'fetch_roster', lambda team: (_ for _ in ()).throw(EspnError('down')))
    assert birthdates.refresh(store, NOW) == 0 and decision_policy.saved_birthdates(store.db) == {3975: '1988-03-14'}
    assert store.get_preference(birthdates.REFRESHED_KEY) == (NOW - timedelta(days=8)).isoformat()


def test_rest_risk_fires_for_an_older_player_on_a_back_to_back():
    card = {'id': 3975, 'team': 'GS', 'age': 38, 'injury': 'ACTIVE', 'eligible': [0], 'slot': 0}
    slates = [{'date': '2026-11-07', 'games': {'GS': {}}}, {'date': '2026-11-08', 'games': {'GS': {}}}]
    [annotated] = decision_policy.annotate([card], roster_ids=set(), slates=slates, payload={})
    assert annotated['rest_risk']
