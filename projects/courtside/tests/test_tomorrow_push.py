from datetime import datetime, timedelta, timezone

import pytest

from courtside import out_starter, tomorrow_push
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 6, 5, 30, tzinfo=timezone.utc)  # 21:30 PT Nov 5, after the 16:00 lock
TURNER = {"id": 3133628, "name": "Myles Turner", "team": 4, "status": "FREEAGENT"}
MELTON = {"id": 4066436, "name": "De'Anthony Melton", "team": 9}


class Response:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): return False


def radar(**changes):
    snapshot = {"date": "2026-11-05", "as_of": (NOW - timedelta(minutes=4)).isoformat(), "our_team": 3,
                "roster_deadline": {"state": "locked", "date": "2026-11-05", "deadline": "2026-11-06T00:00:00+00:00"},
                "roster_review": [MELTON], "available": [TURNER],
                "add_plan": {"lock": {"state": "locked", "earliest_effective_date": "2026-11-06"},
                             "today_action": {"kind": "hold"},
                             "plan": {"steps": [{"effective_date": "2026-11-06", "gain": 24.92, "add": TURNER,
                                                 "drop": MELTON, "gain_basis": "Marginal credited points",
                                                 "credited_games": ["2026-11-06", "2026-11-07"]}]}},
                "basis_values": {"source": "autopilot", "values": {"3133628": 30.0}}}
    snapshot.update(changes)
    return snapshot


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))
    s = SQLiteStore(tmp_path / "db.sqlite3")
    s.db.execute("INSERT INTO accounts VALUES('acct','ESPN',100001,2027,x'00')")
    return s


def test_after_the_lock_names_tomorrows_step_and_no_value():
    step = tomorrow_push.tomorrow_step(radar(), NOW)
    assert step["add"]["name"] == "Myles Turner" and step["date"] == "2026-11-06"
    title, text = tomorrow_push.message(step)
    assert text.startswith("Tomorrow: add Myles Turner, drop De'Anthony Melton.")
    assert "before Friday's first tip" in text and "--next-day" in text and "--apply" not in text
    assert "24.9" not in text and "Marginal" not in text


@pytest.mark.parametrize("changes", [
    {"roster_deadline": {"state": "open", "deadline": "2026-11-06T00:00:00+00:00"}},  # before the lock: today's step
    {"add_plan": {**radar()["add_plan"], "lock": {"state": "open"}}},  # planned before the lock
    {"as_of": (NOW - timedelta(hours=2)).isoformat()},  # stale capture
    {"date": "2026-11-04"},  # Pacific midnight passed: snapshot's tomorrow is today
    {"available": []},  # gone from the pool
    {"roster_review": [MELTON, TURNER]},  # already ours
])
def test_no_push_before_the_lock_on_stale_plans_or_a_gone_add(changes):
    assert tomorrow_push.tomorrow_step(radar(**changes), NOW) is None


def approve(store, status="pending"):
    store.set_preference("approved_plan:acct", {"steps": [{"date": "2026-11-06", "add_id": TURNER["id"],
                                                           "drop_id": MELTON["id"], "status": status}]})


def test_one_push_per_day_links_espn_and_a_failed_send_retries(store, monkeypatch):
    approve(store)
    monkeypatch.setattr(out_starter, "load", lambda _store: radar())
    assert tomorrow_push.run(store, NOW, opener=lambda *a, **k: pytest.fail("no topic, no send"))["push"] == "failed"
    out_starter.setup()
    headers = []

    def opener(request, timeout):
        headers.append({k.lower(): v for k, v in request.header_items()})
        return Response()

    assert tomorrow_push.run(store, NOW, opener=opener)["push"] == "sent"
    assert tomorrow_push.run(store, NOW + timedelta(minutes=5), opener=opener)["push"] == "already_sent"
    assert len(headers) == 1
    assert headers[0]["click"] == ("https://fantasy.espn.com/basketball/rosterfix?leagueId=100001&seasonId=2027"
                                   "&teamId=3&players=3133628&type=add&outgoingPlayers=4066436")


def test_the_out_starter_job_reports_a_failed_tomorrow_push(store, monkeypatch):
    from courtside import autopilot_push, cli
    monkeypatch.setattr(out_starter, "run", lambda _store: {"hole": None})
    monkeypatch.setattr(autopilot_push, "run", lambda _store: {"push": "none", "pushed": []})
    monkeypatch.setattr(tomorrow_push, "run", lambda _store: {"push": "failed"})
    monkeypatch.setattr("sys.argv", ["courtside", "out-starter"])
    assert cli.main() == 1


def test_silent_when_tonights_next_day_swap_is_made_or_the_drop_is_already_gone(store):
    other = {"id": 1, "name": "Cameron Johnson"}
    made = {"add": other, "drop": MELTON, "effective_date": "2026-11-06"}
    assert tomorrow_push.tomorrow_step(radar(pending_next_day=[made]), NOW) is None
    # Radar's overlay already dropped him from tomorrow's roster.
    assert tomorrow_push.tomorrow_step(radar(roster_review=[other]), NOW) is None
    def event(status):
        return {"attempt_id": status, "status": status, "add": other, "drop": {"id": 9, "name": "Oso Ighodaro"},
                "effective": {"mode": "next_day", "scoring_period_id": 9, "date": "2026-11-06"}}
    assert tomorrow_push.tomorrow_step(radar(), NOW, [event("ok")]) is None  # one paid move a night
    for status in ("unknown", "failed", "verify_mismatch", "submitting"):
        assert tomorrow_push.tomorrow_step(radar(), NOW, [event(status)])["add"]["name"] == "Myles Turner"


def test_only_the_owners_approved_step_is_paged(store, monkeypatch):
    """Autopilot runs no swap tonight; the push names tomorrow's step only when it is the approved plan step
    autopilot itself will run (owner 2026-11-22: notifications never disagree with autopilot)."""
    store.set_preference("approved_plan:acct", None)
    monkeypatch.setattr(out_starter, "load", lambda _store: radar())
    out_starter.setup()
    result = tomorrow_push.run(store, NOW, opener=lambda *a, **k: pytest.fail("an unapproved step never pages"))
    assert result == {"checked_at": NOW.isoformat(), "step": None, "unapproved": True}
