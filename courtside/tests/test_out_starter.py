from datetime import datetime, timedelta, timezone

import pytest

from courtside import cli, out_starter
from courtside.storage import SQLiteStore

DAY = "2026-11-04"
NOW = datetime(2026, 11, 4, 23, 11, tzinfo=timezone.utc)  # 15:11 PT, lock at 16:00 PT
F, UTIL, BE, IR = 6, 11, 12, 13
PLAYING = {1, 2, 4}  # ATL, Lillard's team, MIL


def player(pid, name, team, eligible, slot, injury="ACTIVE", **extra):
    return {"id": pid, "name": name, "team": team, "eligible": eligible, "slot": slot, "injury": injury, **extra}


def radar(add_eligible=(F, UTIL), **changes):
    """Nov 4, 15:11 PT in miniature: one F and one UTIL start, Johnson OUT, nobody else plays."""
    snapshot = {
        "date": DAY, "as_of": (NOW - timedelta(minutes=3)).isoformat(),
        "roster_deadline": {"state": "open", "deadline": "2026-11-05T00:00:00+00:00"},
        "league_settings": {"rosterSettings": {"lineupSlotCounts": {"6": 1, "11": 1, "12": 2, "13": 1}}},
        "roster_review": [
            player(4701230, "Jalen Johnson", 1, [F, UTIL, BE, IR], F, "OUT"),  # no injury report, no season_dates
            player(3133, "Keegan Murray", 1, [F, UTIL, BE, IR], IR, "OUT"),
            player(4066436, "De'Anthony Melton", 9, [UTIL, BE], BE),
            player(6606, "Damian Lillard", 2, [UTIL, BE], UTIL)],
        "add_plan": {"today_action": {"kind": "add", "steps": [{
            "effective_date": DAY, "gain": 24.92, "gain_basis": "Marginal credited points on effective date",
            "add": player(3133628, "Myles Turner", 4, list(add_eligible), None),
            "drop": {"id": 4066436, "name": "De'Anthony Melton"}, "credited_games": [DAY, "2026-11-05"]}]}},
        # Autopilot's corrected values, which the push review (swap_display) requires of every add.
        "basis_values": {"source": "autopilot", "values": {"3133628": 30.0, "1": 30.0, "2": 30.0}}}
    snapshot.update(changes)
    return snapshot


def test_out_starter_without_bench_cover_names_the_hole_and_the_fill():
    found = out_starter.hole(radar(), NOW, PLAYING)
    assert [p["name"] for p in found["out"]] == ["Jalen Johnson"]  # IR's OUT player costs no start
    assert found["empty_starts"] == 1
    assert found["step"]["add"]["name"] == "Myles Turner"
    assert found["command"] == "courtside swap --add 'Myles Turner' --drop 'De'\"'\"'Anthony Melton'"
    text = out_starter.summary(found, NOW)
    assert "Jalen Johnson is OUT today and no bench player can cover the start" in text
    assert "add Myles Turner, drop De'Anthony Melton" in text and "7:00 PM ET (49 min)" in text
    assert "24.9" not in text  # model values stay off the push


def test_a_step_that_cannot_take_the_open_slot_is_not_called_a_fill():
    found = out_starter.hole(radar(add_eligible=[UTIL]), NOW, PLAYING)  # UTIL is Lillard's
    assert found["out"] and found["step"] is None and found["command"] is None
    assert "Free move blocked" in out_starter.summary(found, NOW)


def test_a_bench_player_with_a_game_covers_the_start():
    snapshot = radar()
    snapshot["roster_review"].append(player(5, "Bench Forward", 2, [F, BE], BE))
    assert out_starter.hole(snapshot, NOW, PLAYING) is None


def test_feed_out_counts_even_on_the_bench():
    snapshot = radar()
    snapshot["roster_review"][0].update(injury="DAY_TO_DAY", slot=BE, injury_report={"status": "Out"})
    assert out_starter.hole(snapshot, NOW, PLAYING)["out"][0]["name"] == "Jalen Johnson"


@pytest.mark.parametrize("change,teams", [
    ({"roster_deadline": {"state": "locked", "deadline": "2026-11-05T00:00:00+00:00"}}, PLAYING),
    ({"roster_deadline": {"state": "open", "deadline": "2026-11-04T23:00:00+00:00"}}, PLAYING),
    ({"as_of": (NOW - timedelta(minutes=45)).isoformat()}, PLAYING),
    ({"league_settings": {}}, PLAYING),
    ({}, None),
    ({"rules": {"remaining_matchup": 0}}, {2, 4}),  # ATL off today: an empty start, but no add left
])
def test_quiet_after_the_lock_on_stale_or_missing_inputs_or_without_a_game(change, teams):
    assert out_starter.hole(radar(**change), NOW, teams) is None


def test_an_empty_start_with_nobody_out_still_pushes_while_an_add_remains():
    found = out_starter.hole(radar(rules={"remaining_matchup": 1}), NOW, {2, 4})   # ATL off: F sits empty
    assert found["out"] == [] and found["empty_starts"] == 1
    text = out_starter.summary(found, NOW)
    assert text.startswith("1 start empty today: nobody on the bench has a game (1 add left this matchup).")


def test_starts_the_week_plan_leaves_empty_page_once_without_reminders_or_closure(store, monkeypatch):
    # 2026-11-10: three starts sat empty by plan and the pager sent seven pages, then "start lost".
    out_starter.setup()
    sent = []
    step = {"effective_date": "2026-11-05", "add": {"id": 9, "name": "Oso Ighodaro"}, "drop": {"id": 8, "name": "Scoot Henderson"}}
    snapshot = radar(rules={"remaining_matchup": 4}, add_plan={"today_action": {"kind": "hold"}, "plan": {"steps": [step]}})
    snapshot["roster_review"][0]["injury"] = "ACTIVE"
    monkeypatch.setattr(out_starter, "load", lambda _store: snapshot)
    monkeypatch.setattr(out_starter, "teams_today", lambda _store, day: {2, 4})   # ATL off: F sits empty
    says(monkeypatch, autopilot_run("hold"))
    opener = lambda request, timeout: sent.append(request.data.decode()) or Response()
    pushes = [out_starter.run(store, NOW + timedelta(minutes=m), opener=opener)["push"] for m in (0, 5, 10)]
    assert pushes == ["hold", "already_sent", "already_sent"]
    assert sent == ["1 start empty today. Autopilot: no swap. Planner says hold. Nothing to do."]
    snapshot["roster_deadline"]["state"] = "locked"
    assert out_starter.run(store, NOW + timedelta(minutes=60), opener=opener)["hole"] is None
    assert len(sent) == 1   # no "start lost" for a start the plan gave up


def test_an_ir_player_listed_back_tomorrow_or_cleared_is_named_once(store, monkeypatch):
    snapshot = radar()
    murray = snapshot["roster_review"][1]
    murray["injury_report"] = {"status": "Out", "return_date": "2026-11-06"}
    assert out_starter.ir_returns(snapshot, NOW) == []                       # Two days out: not yet.
    murray["injury_report"]["return_date"] = "2026-11-05"
    assert out_starter.ir_returns(snapshot, NOW)[0]["back"] == "2026-11-05"
    murray.update(injury="ACTIVE", injury_report=None)
    cleared = out_starter.ir_returns(snapshot, NOW)
    assert cleared[0]["cleared"] and "Keegan Murray is cleared and sits in IR" in out_starter.ir_summary(cleared[0])
    assert "--activate 'Keegan Murray'" in out_starter.ir_summary(cleared[0])
    lock = datetime(2026, 11, 5, 20, 0, tzinfo=timezone.utc)
    assert "drop him before 12:00 PM today, when rosters lock" in out_starter.ir_summary(cleared[0], lock)
    out_starter.setup()
    monkeypatch.setattr(out_starter, "load", lambda _store: snapshot)
    first = out_starter.run(store, NOW, opener=lambda *a, **k: Response())["ir"]
    again = out_starter.run(store, NOW, opener=lambda *a, **k: Response())["ir"]
    assert [r["push"] for r in first + again] == ["sent", "already_sent"]


class Response:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): return False


TURNER_FOR_MELTON = {"add": {"id": 3133628, "name": "Myles Turner"}, "drop": {"id": 4066436, "name": "De'Anthony Melton"}}


def autopilot_run(status, step=None, guards=()):
    return {"run_id": status, "started_at": (NOW - timedelta(minutes=5)).isoformat(), "mode": "shadow",
            "status": status, "step": step, "guards": list(guards)}


def says(monkeypatch, run):
    """Autopilot's latest run today, the pager's only source for a paid swap."""
    from courtside import autopilot_push
    monkeypatch.setattr(autopilot_push, "latest_today", lambda _store, _now: run)


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(out_starter, "teams_today", lambda _store, day: PLAYING)
    says(monkeypatch, autopilot_run("shadow_swap", TURNER_FOR_MELTON))
    return SQLiteStore(tmp_path / "db.sqlite3")


def test_changed_action_pushes_immediately_even_when_step_oscillates(store, monkeypatch):
    out_starter.setup()
    sent = []

    def opener(request, timeout):
        sent.append(request.data.decode())
        return Response()

    def step(name, pid):
        monkeypatch.setattr(out_starter, "load", lambda _store: radar())
        says(monkeypatch, autopilot_run("shadow_swap", {**TURNER_FOR_MELTON, "add": {"id": pid, "name": name}}))

    pushes = []
    for minute, (name, pid) in enumerate([("Myles Turner", 1), ("Myles Turner", 1), ("Quentin Grimes", 2), ("Myles Turner", 1)]):
        step(name, pid)
        pushes.append(out_starter.run(store, NOW + timedelta(minutes=5 * minute), opener=opener)["push"])
    assert pushes == ["sent", "already_sent", "sent", "sent"]
    assert sent[0].startswith("Jalen Johnson is OUT") and "Quentin Grimes" in sent[1]
    store.set_preference(out_starter.SENT_KEY, {})
    assert out_starter.run(store, NOW, opener=opener)["push"] == "sent"  # a new day starts fresh


def test_a_failed_send_retries_on_the_next_run(store, monkeypatch):
    monkeypatch.setattr(out_starter, "load", lambda _store: radar())
    assert out_starter.run(store, NOW, opener=lambda *a, **k: pytest.fail("no topic, no send"))["push"] == "failed"
    out_starter.setup()
    assert out_starter.run(store, NOW, opener=lambda *a, **k: Response())["push"] == "sent"


def test_lineup_auto_names_empty_starts_no_move_can_fill():
    plan = {"slot_counts": {"6": 1, "11": 1, "12": 2, "13": 1}, "players": [
        {"name": "Jalen Johnson", "scheduled": True, "has_game": True, "out": True, "from_slot": 6, "to_slot": 12},
        {"name": "Podziemski", "scheduled": False, "has_game": False, "out": False, "from_slot": 12, "to_slot": 6},
        {"name": "Lillard", "scheduled": True, "has_game": True, "out": False, "from_slot": 11, "to_slot": 11},
        {"name": "Keegan Murray", "scheduled": True, "has_game": True, "out": True, "from_slot": 13, "to_slot": 13}]}
    assert cli._empty_starts(plan) == (1, ["Jalen Johnson"])


def test_closure_once_when_hole_filled(store, monkeypatch):
    out_starter.setup()
    snapshot = radar()
    monkeypatch.setattr(out_starter, 'load', lambda _: snapshot)
    sent = []
    def opener(request, timeout):
        sent.append(request.data.decode())
        return Response()
    assert out_starter.run(store, NOW, opener=opener)['push'] == 'sent'
    snapshot['roster_review'].append(player(5,'Bench Forward',2,[F,BE],BE))
    assert out_starter.run(store, NOW+timedelta(minutes=5), opener=opener)['push'] == 'closed'
    out_starter.run(store, NOW+timedelta(minutes=10), opener=opener)
    assert len(sent) == 2 and sent[-1].startswith('Done:')


def test_lock_closure_once(store, monkeypatch):
    out_starter.setup()
    monkeypatch.setattr(out_starter, 'load', lambda _: radar())
    sent = []
    def opener(request, timeout):
        sent.append(request.data.decode())
        return Response()
    out_starter.run(store,NOW,opener=opener)
    after = NOW+timedelta(minutes=50)
    assert out_starter.run(store,after,opener=opener)['push'] == 'closed'
    out_starter.run(store,after+timedelta(minutes=5),opener=opener)
    assert sent[-1] == 'Lock passed, start lost.' and len(sent) == 2


def test_the_pager_names_only_the_swap_autopilot_would_make(store, monkeypatch):
    """Owner 2026-11-22: "I don't want notifications to ever disagree with the auto pilot". The pager named add
    Oubre, drop Lillard (the week planner's pick) while autopilot refused every swap that day."""
    out_starter.setup()
    sent = []
    snapshot = radar(rules={"remaining_matchup": 4})
    monkeypatch.setattr(out_starter, "load", lambda _store: snapshot)
    opener = lambda request, timeout: sent.append((request.headers, request.data.decode())) or Response()
    refused = autopilot_run("skip", TURNER_FOR_MELTON, [{"name": "stream_starts", "ok": False}])
    says(monkeypatch, refused)
    pushes = []
    for m in (0, 20, 30, 42, 46):
        snapshot["as_of"] = (NOW + timedelta(minutes=m - 1)).isoformat()   # Radar keeps capturing
        pushes.append(out_starter.run(store, NOW + timedelta(minutes=m), opener=opener)["push"])
    assert pushes == ["sent"] + ["already_sent"] * 4   # nothing to do by the lock: no reminders
    (headers, text), = sent
    assert text.startswith("Jalen Johnson is OUT today and no bench player can cover the start. Autopilot: no swap. "
                           "Rejected add Myles Turner, drop De'Anthony Melton: fails the two-starts check; "
                           "don't make it by hand.")
    assert "Preview" not in text and text.endswith("No reminders.")
    assert headers["Priority"] == "default" and headers["Click"] == out_starter.HOME_URL   # no ESPN tap
    snapshot["roster_deadline"]["state"] = "locked"
    out_starter.run(store, NOW + timedelta(minutes=60), opener=opener)
    assert len(sent) == 1   # no "start lost" closure either

    # A daily-cap skip is still the owner's to make by hand: named, with the preview and the ESPN tap.
    store.set_preference(out_starter.SENT_KEY, {})
    snapshot["roster_deadline"]["state"] = "open"
    says(monkeypatch, autopilot_run("skip", TURNER_FOR_MELTON, [{"name": "daily_cap", "ok": False}]))
    snapshot["as_of"] = (NOW - timedelta(minutes=1)).isoformat()
    result = out_starter.run(store, NOW, opener=opener)
    assert result["push"] == "sent" and result["hole"]["step"]["add"]["name"] == "Myles Turner"  # the ESPN tap's step
    headers, text = sent[-1]
    assert "Blocked by the daily cap guard" in text and "Preview: courtside swap --add 'Myles Turner'" in text


def test_an_empty_start_waits_for_autopilots_first_run(store, monkeypatch):
    snapshot = radar(rules={"remaining_matchup": 3})
    snapshot["roster_review"][0]["injury"] = "ACTIVE"
    monkeypatch.setattr(out_starter, "load", lambda _store: snapshot)
    monkeypatch.setattr(out_starter, "teams_today", lambda _store, day: {2, 4})   # ATL off: F sits empty
    says(monkeypatch, None)
    out_starter.setup()
    assert out_starter.run(store, NOW, opener=lambda *a, **k: pytest.fail("no page before autopilot decides"))[
        "push"] == "waiting_autopilot"
