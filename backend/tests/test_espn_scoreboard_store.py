"""Tests for the ESPN scoreboard relay store (no network, fake Supabase)."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from espn import scoreboard_store
from espn.scoreboard_store import SupabaseScoreboardStore


class _Query:
    def __init__(self, db, table):
        self._db = db
        self._table = table
        self._row = None
        self._eq = None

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

    def limit(self, _n):
        return self

    def execute(self):
        if self._row is not None:
            return SimpleNamespace(data=[dict(self._row)])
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


def test_record_and_read_back_roundtrip():
    supabase = FakeSupabase()
    payload = {"events": [{"id": "1"}]}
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
        supabase, "202612", {"events": [{"id": "9"}]}, "2026-12-05T14:00:00Z"
    )
    payload, fetched_at = SupabaseScoreboardStore(supabase).get_payload("202612")
    assert payload == {"events": [{"id": "9"}]}
    assert fetched_at.hour == 14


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
