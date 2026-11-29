from datetime import datetime, timedelta, timezone

import pytest

from courtside import autopilot, autopilot_push, out_starter
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 4, 23, 20, tzinfo=timezone.utc)  # 15:20 PT
TURNER = {"id": 3133628, "name": "Myles Turner", "team": 15, "projection": 28.41}
MELTON = {"id": 4066436, "name": "De'Anthony Melton", "team": 9, "projection": 24.0}


def guard(name, ok=True, blocks=True, detail="detail 32.67 below bar 25.82"):
    return {"name": name, "ok": ok, "detail": detail, "blocks": blocks}


def run_row(run_id, started, status, **fields):
    return {"run_id": run_id, "mode": "shadow", "started_at": started.isoformat(), "status": status,
            "reason": "Add Myles Turner: +32.7 expected credited pts (80% pool +17.7). value 21.06 below bar 25.82.",
            "gain": {"incremental": 32.67, "pool_x08_step": 17.7}, **fields}


class Response:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): return False


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))
    return SQLiteStore(tmp_path / "db.sqlite3")


def test_messages_name_the_decision_and_people_and_never_a_value():
    swap = run_row("a", NOW - timedelta(minutes=9), "shadow_swap", step={"add": TURNER, "drop": MELTON},
                   guards=[guard("min_gain"), guard("fa_bias", ok=False, blocks=False)])
    title, text, priority = autopilot_push.message(swap)
    assert text == "Shadow 6:11 PM ET: would add Myles Turner, drop De'Anthony Melton. Live would refuse: FA bias history thin."
    assert (title, priority) == ("Courtside autopilot", "default")
    blocked = run_row("b", datetime(2026, 11, 4, 15, 40, tzinfo=timezone.utc), "skip",
                      step={"add": TURNER, "drop": MELTON},
                      guards=[guard("min_gain"), guard("pool_x08", ok=False), guard("fa_bias", ok=False, blocks=False)])
    assert autopilot_push.message(blocked)[1] == (
        "Shadow 10:40 AM ET: no swap. Rejected add Myles Turner, drop De'Anthony Melton: fails the 80% pool check; "
        "don't make it by hand.")
    capped = run_row("d", datetime(2026, 11, 4, 15, 40, tzinfo=timezone.utc), "skip",
                     step={"add": TURNER, "drop": MELTON}, guards=[guard("daily_cap", ok=False)])
    assert autopilot_push.message(capped)[1] == (
        "Shadow 10:40 AM ET: no swap (add Myles Turner, drop De'Anthony Melton). Blocked by the daily cap guard.")
    # Only a skip on an unattended-action limit taps through to ESPN (2026-11-22, Oubre for Turner, two-starts).
    assert autopilot_push.actionable(capped) and not autopilot_push.actionable(blocked)
    live = {**run_row("c", NOW, "swapped", step={"add": TURNER, "drop": MELTON}), "mode": "live"}
    assert autopilot_push.message(live)[1:] == (
        "Live 6:20 PM ET: added Myles Turner, dropped De'Anthony Melton. ESPN reread confirmed it.", "high")
    others = [autopilot_push.message(run_row(s, NOW, s, step=None, guards=[]))[1]
              for s in ("hold", "halted", "error", "killed", "busy", "blocked", "no_hold_list", "off")]
    others.append(autopilot_push.message(run_row("p", NOW, "skip", would_halt=True, step={"add": TURNER, "drop": MELTON},
                                                 guards=[guard("min_gain")]))[1])
    assert others[0] == "Shadow 6:20 PM ET: no swap. Planner says hold."
    for text in [autopilot_push.message(swap)[1], autopilot_push.message(blocked)[1], *others]:
        assert not any(number in text for number in ("32.7", "17.7", "21.06", "25.82", "28.4", "24.0"))


def test_each_run_pushes_once_oldest_first_and_a_failed_send_retries(store):
    for run_id, minutes, status in (("old", 13 * 60, "busy"), ("morning", 7 * 60, "hold"), ("noon", 4 * 60, "busy")):
        started = NOW - timedelta(minutes=minutes)
        autopilot.journal(store, "acct", "run", run_row(run_id, started, status, step=None, guards=[]), started)
    autopilot.journal(store, "acct", "halt", {"reason": "not a run"}, NOW)

    # No topic yet: nothing is marked sent.
    assert autopilot_push.run(store, NOW, opener=lambda *a, **k: pytest.fail("no topic, no send"))["push"] == "failed"
    out_starter.setup()
    sent = []

    def flaky(request, timeout):
        if sent:
            raise OSError("ntfy down")
        sent.append(request.data.decode())
        return Response()

    result = autopilot_push.run(store, NOW, opener=flaky)
    assert (result["pushed"], result["push"]) == (["morning"], "failed")  # the 13-hour-old run never pushes
    assert sent == ["Shadow 11:20 AM ET: no swap. Planner says hold."]

    def ok(request, timeout):
        sent.append(request.data.decode())
        return Response()

    assert autopilot_push.run(store, NOW + timedelta(minutes=5), opener=ok)["pushed"] == ["noon"]
    assert autopilot_push.run(store, NOW + timedelta(minutes=10), opener=ok) == {
        "checked_at": (NOW + timedelta(minutes=10)).isoformat(), "pushed": [], "push": "none"}
    assert len(sent) == 2
    assert store.get_preference(autopilot_push.SENT_KEY)["run_ids"] == ["morning", "noon"]


def test_out_starter_job_runs_the_autopilot_push(store, monkeypatch):
    from courtside import cli
    monkeypatch.setattr(out_starter, "run", lambda _store: {"hole": None})
    monkeypatch.setattr(autopilot_push, "run", lambda _store: {"push": "failed", "pushed": []})
    monkeypatch.setattr("sys.argv", ["courtside", "out-starter"])
    assert cli.main() == 1


def test_each_accepted_push_is_checkpointed_before_the_next_send(store, monkeypatch):
    for run_id, minutes, status in (("morning", 7 * 60, "hold"), ("noon", 4 * 60, "busy")):
        started = NOW - timedelta(minutes=minutes)
        autopilot.journal(store, "acct", "run", run_row(run_id, started, status, step=None, guards=[]), started)
    out_starter.setup()

    def crash_on_second(request, timeout):
        if store.get_preference(autopilot_push.SENT_KEY, {}).get("run_ids"):
            raise SystemExit("killed mid-batch")
        return Response()

    with pytest.raises(SystemExit):
        autopilot_push.run(store, NOW, opener=crash_on_second)
    assert store.get_preference(autopilot_push.SENT_KEY)["run_ids"] == ["morning"]


def test_an_autopilot_push_error_keeps_the_out_starter_result(store, monkeypatch, capsys):
    from courtside import cli
    monkeypatch.setattr(out_starter, "run", lambda _store: {"hole": None})

    def broken(_store):
        raise ValueError("bad journal row")
    monkeypatch.setattr(autopilot_push, "run", broken)
    monkeypatch.setattr("sys.argv", ["courtside", "out-starter"])
    assert cli.main() == 1
    assert '"hole": null' in capsys.readouterr().out


def test_an_actionable_run_links_espns_add_drop_page_and_others_link_home(store, monkeypatch):
    store.db.execute("INSERT INTO accounts VALUES('acct','ESPN',100001,2027,x'00')")
    monkeypatch.setattr(out_starter, "load", lambda _store: {"our_team": 3})
    for run_id, status in (("swap", "shadow_swap"), ("done", "swapped")):
        started = NOW - timedelta(minutes=30)
        autopilot.journal(store, "acct", "run", run_row(run_id, started, status, step={"add": TURNER, "drop": MELTON},
                                                        guards=[]), started)
    out_starter.setup()
    headers = []

    def opener(request, timeout):
        headers.append({k.lower(): v for k, v in request.header_items()})
        return Response()

    autopilot_push.run(store, NOW, opener=opener)
    url = ("https://fantasy.espn.com/basketball/rosterfix?leagueId=100001&seasonId=2027&teamId=3"
           "&players=3133628&type=add&outgoingPlayers=4066436")
    assert headers[0]["click"] == url and headers[0]["actions"].startswith(f"view, Open in ESPN, {url};")
    assert headers[1]["click"] == out_starter.HOME_URL and "actions" not in headers[1]


def test_a_day_of_15_minute_runs_pushes_only_what_changed(store):
    """Owner, 2026-11-13 ("Agreed with all"): 48 runs a day must not mean 48 pushes. A run pushes when its
    decision differs from the run before; a verified move always pushes; a halt or error pushes when it
    starts or its reason changes, not for every run it stands."""
    day = [("hold", {}), ("hold", {}), ("skip", {"step": {"add": TURNER, "drop": MELTON},
                                                  "guards": [guard("min_gain", ok=False)]}),
           ("skip", {"step": {"add": TURNER, "drop": MELTON}, "guards": [guard("min_gain", ok=False)]}),
           ("error", {"reason": "Fresh ESPN read failed: OSError"}), ("error", {"reason": "Fresh ESPN read failed: OSError"}),
           ("error", {"reason": "ESPN authentication failed; reconnect."}), ("hold", {}),
           ("swapped", {"step": {"add": TURNER, "drop": MELTON}, "verified": True}),
           ("swapped", {"step": {"add": TURNER, "drop": MELTON}, "verified": True}),
           ("halted", {"reason": "verify"}), ("halted", {"reason": "verify"}), ("halted", {"reason": "verify"})]
    for i, (status, fields) in enumerate(day):
        started = NOW - timedelta(minutes=15 * (len(day) - i))
        autopilot.journal(store, "acct", "run", run_row(f"r{i}", started, status, **{"step": None, "guards": [], **fields}),
                          started)
    out_starter.setup()
    sent = []

    def opener(request, timeout):
        sent.append(request.data.decode())
        return Response()

    pushed = autopilot_push.run(store, NOW, opener=opener)["pushed"]
    assert pushed == ["r0", "r2", "r4", "r6", "r7", "r8", "r9", "r10"]
    assert autopilot_push.run(store, NOW + timedelta(minutes=5), opener=opener)["pushed"] == []
