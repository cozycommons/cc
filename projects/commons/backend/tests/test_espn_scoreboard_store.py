"""Tests for the ESPN scoreboard relay store (no network, fake Supabase)."""

import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from espn import scoreboard_store
from espn.scoreboard import parse_espn_scoreboard
from espn.scoreboard_store import SupabaseScoreboardStore


class _Query:
    def __init__(self, db, table):
        self._db = db
        self._table = table
        self._row = None
        self._eq = None
        self._order = None
        self._limit = None

    def upsert(self, row, on_conflict=None):
        assert on_conflict == "request_key"
        self._db[self._table][row["request_key"]] = dict(row)
        self._row = row
        return self

    def select(self, *_cols):
        return self

    def eq(self, col, val):
        self._eq = (col, val)
        return self

    def order(self, col, desc=False):
        self._order = (col, desc)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        if self._row is not None:
            return SimpleNamespace(data=[dict(self._row)])
        if self._order is not None:
            col, desc = self._order
            rows = sorted(
                self._db[self._table].values(),
                key=lambda r: r.get(col) or "",
                reverse=desc,
            )
            if self._limit is not None:
                rows = rows[: self._limit]
            return SimpleNamespace(data=[dict(r) for r in rows])
        col, val = self._eq
        row = self._db[self._table].get(val) if col == "request_key" else None
        return SimpleNamespace(data=[dict(row)] if row else [])


class FakeSupabase:
    def __init__(self):
        self.tables = {}

    def table(self, name):
        self.tables.setdefault(name, {})
        return _Query(self.tables, name)


@pytest.mark.parametrize(
    "key,ok",
    [
        ("20261205", True),
        ("202612", True),
        ("202613", False),   # month 13
        ("20260230", False),  # Feb 30 does not exist
        ("2026125", False),
        ("202612050", False),
        ("abcdef", False),
        ("", False),
        (None, False),
        (20261205, False),
    ],
)
def test_valid_request_key(key, ok):
    assert scoreboard_store.valid_request_key(key) is ok


def _event(utc_iso, season_type, home_id, away_id, **extra):
    event = {
        "date": utc_iso,
        "season": {"year": 2026, "type": season_type},
        "competitions": [
            {
                "competitors": [
                    {"id": str(home_id)},
                    {"id": str(away_id)},
                ]
            }
        ],
    }
    event.update(extra)
    return event


def test_record_and_read_back_roundtrip():
    supabase = FakeSupabase()
    payload = {"events": [_event("2026-12-05T00:00:00Z", 2, 16, 5)]}
    row = scoreboard_store.record_scoreboard_payload(
        supabase, "20261205", payload, "2026-12-05T14:00:00Z"
    )
    assert row["request_key"] == "20261205"
    assert row["fetched_at"] == "2026-12-05T14:00:00+00:00"

    store = SupabaseScoreboardStore(supabase)
    got_payload, fetched_at = store.get_payload("20261205")
    assert got_payload == payload
    assert fetched_at == datetime(2026, 12, 5, 14, 0, tzinfo=timezone.utc)
    assert store.get_payload("20261206") is None


def test_repush_replaces_the_row():
    supabase = FakeSupabase()
    scoreboard_store.record_scoreboard_payload(
        supabase, "202612", {"events": []}, "2026-12-05T08:00:00Z"
    )
    scoreboard_store.record_scoreboard_payload(
        supabase,
        "202612",
        {"events": [_event("2026-12-05T00:00:00Z", 2, 16, 5)]},
        "2026-12-05T14:00:00Z",
    )
    payload, fetched_at = SupabaseScoreboardStore(supabase).get_payload("202612")
    assert payload == {"events": [_event("2026-12-05T00:00:00Z", 2, 16, 5)]}
    assert fetched_at.hour == 14


def test_record_stores_only_the_slate_projection():
    # A raw month payload is ~5 MB of odds/broadcast/records bulk
    # the slate layer never reads; storing it verbatim made the
    # ingest upsert take ~12 s and intermittently 500. The stored
    # row must keep exactly the fields parse_espn_scoreboard reads
    # — and parse to exactly the same slate.
    events = []
    for i in range(215):
        day = 1 + i % 28
        events.append(
            _event(
                f"2026-11-{day:02d}T00:00:00Z",
                2,
                1 + i % 30,
                1 + (i + 7) % 30,
                odds=[{"details": "x" * 5000}],
                links=[{"href": "y" * 2000}],
                status={"type": {"state": "pre", "detail": "z" * 1000}},
            )
        )
        # Competitor bulk: team objects carry logos/links/records.
        for competitor in events[-1]["competitions"][0]["competitors"]:
            competitor["team"] = {"id": competitor["id"], "links": ["w" * 3000]}
            competitor["records"] = [{"summary": "r" * 1000}]
    payload = {"events": events, "leagues": [{"name": "NBA", "slug": "nba"}]}
    raw_size = len(json.dumps(payload))
    assert raw_size > 1_000_000  # the fixture really is month-sized

    supabase = FakeSupabase()
    scoreboard_store.record_scoreboard_payload(
        supabase, "202611", payload, "2026-12-05T14:00:00Z"
    )
    stored, _ = SupabaseScoreboardStore(supabase).get_payload("202611")
    assert len(json.dumps(stored)) < raw_size // 20
    assert parse_espn_scoreboard(stored) == parse_espn_scoreboard(payload)
    # Slimming is idempotent: re-pushing an already-slim row (or an
    # old full row read back) stores the same projection.
    assert scoreboard_store.slim_scoreboard_payload(stored) == stored


def test_slim_keeps_events_that_only_carry_a_season_type():
    # An event with a date and season but no competitions still
    # marks its day with that season type in the parsed slate.
    payload = {"events": [{"date": "2026-10-14T23:00:00Z",
                           "season": {"type": 1}}]}
    slim = scoreboard_store.slim_scoreboard_payload(payload)
    assert parse_espn_scoreboard(slim) == parse_espn_scoreboard(payload)


def test_latest_scoreboard_payload_returns_the_newest_row():
    supabase = FakeSupabase()
    scoreboard_store.record_scoreboard_payload(
        supabase, "20261205", {"events": []}, "2026-12-05T08:00:00Z"
    )
    scoreboard_store.record_scoreboard_payload(
        supabase, "202612", {"events": []}, "2026-12-05T14:00:00Z"
    )
    scoreboard_store.record_scoreboard_payload(
        supabase, "20261204", {"events": []}, "2026-12-04T14:00:00Z"
    )
    row = scoreboard_store.latest_scoreboard_payload(supabase)
    assert row["request_key"] == "202612"
    assert row["fetched_at"] == "2026-12-05T14:00:00+00:00"


def test_latest_scoreboard_payload_none_when_never_pushed():
    assert scoreboard_store.latest_scoreboard_payload(FakeSupabase()) is None


def test_store_latest_fetched_at():
    supabase = FakeSupabase()
    store = SupabaseScoreboardStore(supabase)
    assert store.latest_fetched_at() is None  # the relay never pushed
    scoreboard_store.record_scoreboard_payload(
        supabase, "20261205", {"events": []}, "2026-12-05T08:00:00Z"
    )
    scoreboard_store.record_scoreboard_payload(
        supabase, "202612", {"events": []}, "2026-12-05T14:00:00Z"
    )
    assert store.latest_fetched_at() == datetime(
        2026, 12, 5, 14, 0, tzinfo=timezone.utc
    )


def test_relay_configured_reflects_the_token_env(monkeypatch):
    monkeypatch.delenv(scoreboard_store.RELAY_TOKEN_ENV, raising=False)
    assert scoreboard_store.relay_configured() is False
    monkeypatch.setenv(scoreboard_store.RELAY_TOKEN_ENV, "relay-secret")
    assert scoreboard_store.relay_configured() is True
    monkeypatch.setenv(scoreboard_store.RELAY_TOKEN_ENV, "")
    assert scoreboard_store.relay_configured() is False


def test_record_rejects_a_bad_fetched_at():
    with pytest.raises(ValueError):
        scoreboard_store.record_scoreboard_payload(
            FakeSupabase(), "20261205", {"events": []}, "not-a-time"
        )


def test_record_rejects_a_future_fetched_at():
    # A future fetch time would never go stale, pinning a forged slate.
    now = datetime(2026, 12, 5, 14, 0, tzinfo=timezone.utc)
    with pytest.raises(ValueError):
        scoreboard_store.record_scoreboard_payload(
            FakeSupabase(), "20261205", {"events": []},
            "2099-01-01T00:00:00Z", now=now,
        )
    scoreboard_store.record_scoreboard_payload(
        FakeSupabase(), "20261205", {"events": []},
        (now + timedelta(minutes=2)).isoformat(), now=now,
    )
