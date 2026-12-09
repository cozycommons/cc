"""Lineup resilience: each scenario checks the OUTCOME, not a job status (docs/resilience.md).

A timeline replays one Saturday on the installed auto-lineup calendar (read from the launchd template)
against a fake ESPN roster: injury news, adds and failures land at fixed minutes before a tip, every
scheduled run executes the real `cli.run_auto`, and the test asserts who is in a starting slot at the
tip. Where no lineup move can save the start, the scenario asserts the page that names the fix instead.
Everything is offline: fake clients, frozen clocks, an in-memory store and a stubbed ntfy.
"""
import copy
import json
import plistlib
import sqlite3
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from courtside import autopilot, autopilot_push, bench_audit, cli, out_starter
from espn.espn_client import EspnAuthError, EspnError
from test_autopilot import account, store  # noqa: F401 (fixtures for the autopilot scenarios)
from test_espn_lineup import (ACCOUNT, BE, C, F, G, IR, PERIOD, PF, PG, SF, SG, UTIL, LocalStore,
                              StatefulClient, _entry, _payload, _player)

PT = ZoneInfo("America/Los_Angeles")
DAY = date(2026, 11, 14)  # a Saturday
ROOT = Path(__file__).resolve().parents[1]
STARTING = {PG, SG, SF, PF, C, G, F, UTIL}
STAR, SUB, OFF, ADDED, PARKED = 1, 11, 12, 20, 14


@pytest.fixture(autouse=True)
def offline(tmp_path, monkeypatch):
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))

    def no_network(*args, **kwargs):
        raise AssertionError("Scenario tests must use fakes")

    monkeypatch.setattr("urllib.request.urlopen", no_network)


def at(hour, minute=0):
    return datetime(DAY.year, DAY.month, DAY.day, hour, minute, tzinfo=PT).astimezone(timezone.utc)


def auto_slots():
    """The template's calendar; launchd reads it in the Mac mini's Pacific time."""
    plist = plistlib.loads((ROOT / "deploy/launchd/local.fantasy-lab-auto-lineup.plist").read_bytes())
    return sorted(at(slot["Hour"], slot["Minute"]) for slot in plist["StartCalendarInterval"])


def roster(*, ir_out=False, star_status="ACTIVE"):
    """Ten starters with games, STAR at PG; SUB (PG/G) waits on the bench, OFF has no game.

    Eleven scheduled players for ten starts: SUB sits until a starter cannot play."""
    entries = [_entry(STAR, PG, _player(STAR, 1, [PG, G, UTIL, BE, IR], 40, status=star_status))]
    for pid, slot in zip(range(2, 11), [SG, SF, PF, C, G, F, UTIL, UTIL, UTIL]):
        entries.append(_entry(pid, slot, _player(pid, 5, sorted({slot, UTIL, BE}), 30)))
    entries.append(_entry(SUB, BE, _player(SUB, 2, [PG, G, UTIL, BE], 20)))
    entries.append(_entry(OFF, BE, _player(OFF, 9, [SF, F, UTIL, BE], 15)))
    if ir_out:
        entries.append(_entry(PARKED, IR, _player(PARKED, 9, [C, UTIL, BE, IR], 10, status="OUT")))
    return entries


def dated(tips):
    return [{"homeProTeamId": team, "date": int(tip.timestamp() * 1000)} for team, tip in tips.items()]


def scoreboard(tips, clock):
    def games_for_day(day):
        return {team: {"start": tip.isoformat(), "state": "pre" if clock[0] < tip else "in"}
                for team, tip in tips.items()}
    return games_for_day


def entry(client, pid):
    return next(e for e in client.payload["teams"][0]["roster"]["entries"] if e["playerId"] == pid)


def starting(client):
    return {e["playerId"] for e in client.payload["teams"][0]["roster"]["entries"] if e["lineupSlotId"] in STARTING}


def simulate(client, tips, events=(), *, until, missed=(), extra=(), store=None, games_for_day=None):
    """Run every scheduled auto-lineup slot before `until` as launchd does (`lineup --auto`: run_auto and its
    tip burst), applying events in time order. The burst's sleeps advance the frozen clock."""
    store = store or LocalStore()
    clock = [None]
    games_for_day = games_for_day or scoreboard(tips, clock)
    pending = sorted(events, key=lambda event: event[0])

    def sleep(seconds):
        clock[0] += timedelta(seconds=seconds)
        while pending and pending[0][0] <= clock[0]:
            pending.pop(0)[1](client, store, pending)

    # Runs before the first event change nothing; start a slot earlier to keep the suite quick.
    since = min([event[0] for event in pending] + [until - timedelta(hours=3)]) - timedelta(minutes=5)
    runs = []
    for when in sorted({s for s in auto_slots() if s not in missed} | set(extra)):
        if when < since:
            continue
        if when >= until:
            break
        while pending and pending[0][0] <= when:
            pending.pop(0)[1](client, store, pending)
        clock[0] = when
        runs.append(cli.run_auto_burst(store, dict(ACCOUNT), client=client, scoreboard=object(),
                                       games_for_day=games_for_day, clock=lambda: clock[0], sleep=sleep))
    while pending and pending[0][0] < until:
        pending.pop(0)[1](client, store, pending)
    return runs


def ruled_out(pid):
    def apply(client, store, pending):
        entry(client, pid)["playerPoolEntry"]["player"]["injuryStatus"] = "OUT"
    return apply


def espn_add(pid=ADDED, team=3):
    """An add made on ESPN (by the owner, or by any job): the app sees it on its next read."""
    def apply(client, store, pending):
        entries = client.payload["teams"][0]["roster"]["entries"]
        entries.remove(entry(client, OFF))
        entries.append(_entry(pid, BE, _player(pid, team, [PG, G, UTIL, BE], 25)))
    return apply


def app_add(when, how, tips):
    """A verified add by the app itself: cli.autopilot_run / the manual swap path set the lineup at once."""
    def apply(client, store, pending):
        espn_add()(client, store, pending)
        lineup = lambda s, a, **kw: cli.run_horizon(s, a, start=DAY, today=DAY, future_days=kw["future_days"],
                                                    apply=kw["apply"], client=client, scoreboard=object(), now=when)
        if how == "manual":
            cli.lineup_after_move(store, dict(ACCOUNT), lineup=lineup)
        else:
            status = {"free": {"status": "free_move_ok"}, "autopilot": {"status": "swapped", "verified": True}}[how]
            cli.autopilot_run(store, dict(ACCOUNT), run=lambda s, a: status, lineup=lineup)
    return apply


# -- incidents, replayed -------------------------------------------------------------------------

def test_incident_nov13_free_move_add_starts_before_its_tip():
    """Murray OUT, the free lane adds Turner to the bench at 3:40 PM PT, Turner tips at 4:00 PM PT."""
    tip = at(16)
    tips = {1: tip, 2: at(19), 3: tip, 5: at(19)}
    client = StatefulClient(_payload(roster(star_status="OUT"), {PERIOD: dated(tips)}))
    simulate(client, tips, [(at(15, 40), app_add(at(15, 40), "free", tips))], until=tip)
    assert ADDED in starting(client) and STAR not in starting(client)


def test_incident_nov13_a_failed_post_move_lineup_is_caught_by_the_next_slot():
    tip = at(16)
    tips = {1: tip, 2: at(19), 3: tip, 5: at(19)}
    client = StatefulClient(_payload(roster(star_status="OUT"), {PERIOD: dated(tips)}))

    def add_then_fail(client, store, pending):
        espn_add()(client, store, pending)
        def broken(*a, **kw):
            raise OSError("espn down")
        assert cli.autopilot_run(store, dict(ACCOUNT), run=lambda s, a: {"status": "free_move_ok"},
                                 lineup=broken)["lineup"][0]["status"] == "error"

    simulate(client, tips, [(at(15, 40), add_then_fail)], until=tip)
    assert ADDED in starting(client)


def test_incident_nov13_one_near_tip_player_no_longer_cancels_the_other_moves():
    """At 3:59:40 PM PT the 4:00 PM bench player is excluded; the 7:00 PM bench player still starts."""
    tips = {1: at(19), 2: at(16), 3: at(19), 5: at(19)}
    entries = roster(star_status="OUT")
    entries.append(_entry(ADDED, BE, _player(ADDED, 3, [PG, G, UTIL, BE], 18)))
    client = StatefulClient(_payload(entries, {PERIOD: dated(tips)}))
    now = at(15, 59) + timedelta(seconds=40)
    result = cli.run_auto(LocalStore(), dict(ACCOUNT), client=client, scoreboard=object(), now=now,
                          games_for_day=scoreboard(tips, [now]))
    assert result["decision"] == "ok" and result["locked"] == ["Player 11"]
    assert ADDED in starting(client) and SUB not in starting(client)


def test_a_bench_player_whose_game_started_hands_the_start_to_the_next_one():
    """Staggered tips: SUB's 4 PM game is under way when the 7 PM starter is ruled OUT at 6 PM.
    The best plan wants SUB (locked); the 7 PM bench player must take the start instead."""
    tips = {1: at(19), 2: at(16), 3: at(19), 5: at(19)}
    entries = roster()
    entries.append(_entry(ADDED, BE, _player(ADDED, 3, [PG, G, UTIL, BE], 18)))
    client = StatefulClient(_payload(entries, {PERIOD: dated(tips)}))
    runs = simulate(client, tips, [(at(18), ruled_out(STAR))], until=at(19))
    assert ADDED in starting(client) and STAR not in starting(client) and SUB not in starting(client)
    assert any(r["decision"] == "ok" for r in runs)


def test_incident_oct26_undated_ir_hold_never_keeps_a_healthy_player_in_ir():
    tips = {1: at(16), 2: at(16), 5: at(16)}
    entries = [e for e in roster() if e["playerId"] != OFF]
    entries.append(_entry(PARKED, IR, _player(PARKED, 2, [SF, F, UTIL, BE, IR], 35)))  # Podziemski: ACTIVE
    client = StatefulClient(_payload(entries, {PERIOD: dated(tips)}))
    store = LocalStore()
    store.set_preference("policy", {"ir_holds": [{"id": PARKED}]})  # no "until": ignored
    simulate(client, tips, until=at(16), store=store)
    assert PARKED in starting(client)


def test_incident_nov6_out_starter_page_names_the_free_move(monkeypatch):
    from test_out_starter import NOW, PLAYING, radar
    snapshot = radar()
    snapshot["add_plan"]["free_move"] = {"kind": "ir_add", "gain": 12.0, "steps": [{
        "ir": {"id": 4701230, "name": "Jalen Johnson"}, "add": {"id": 3133628, "name": "Myles Turner"},
        "return_date": "2026-11-08"}]}
    text = out_starter.summary(out_starter.hole(snapshot, NOW, PLAYING), NOW)
    assert "Free move pending: Jalen Johnson → IR, add Myles Turner, no drop" in text
    assert "Roster locks 7:00 PM ET (49 min)" in text


def test_incident_nov13_truncated_free_lane_is_journaled_and_paged_by_name():
    """The refusal stays a guard; the autopilot push says owner review and out-starter names the move."""
    title, text, priority = autopilot_push.message({"status": "free_move_blocked", "mode": "shadow",
                                                    "started_at": at(14, 10).isoformat(),
                                                    "refusal": "Whole-matchup path search incomplete"})
    assert "Free move needs owner review" in text and "incomplete" not in text and priority == "high"


# -- injury news and adds at 60, 20, 6 and 3 minutes before the tip -------------------------------

@pytest.mark.parametrize("ir_out", [False, True], ids=["ir_empty", "ir_occupied"])
@pytest.mark.parametrize("minutes,saved", [(60, True), (20, True), (6, True), (3, True)])
def test_starter_ruled_out_before_his_tip(minutes, saved, ir_out):
    """A 4:00 PM tip: the last scheduled run before it is 3:55; its tip burst re-checks at 3:56 and 3:57
    (decision 5), so news at 3:57 is still acted on before NEAR_TIP."""
    tip = at(16)
    tips = {1: tip, 2: tip, 5: at(19)}
    client = StatefulClient(_payload(roster(ir_out=ir_out), {PERIOD: dated(tips)}))
    simulate(client, tips, [(tip - timedelta(minutes=minutes), ruled_out(STAR))], until=tip)
    assert (SUB in starting(client)) is saved
    assert (STAR not in starting(client)) is saved
    if saved:
        assert entry(client, STAR)["lineupSlotId"] == (BE if ir_out else IR)


@pytest.mark.parametrize("how", ["free", "autopilot", "manual"])
@pytest.mark.parametrize("minutes", [60, 20, 6, 3])
def test_app_add_starts_at_once(how, minutes):
    tip = at(16)
    tips = {1: tip, 2: tip, 3: tip, 5: at(19)}
    client = StatefulClient(_payload(roster(star_status="OUT"), {PERIOD: dated(tips)}))
    when = tip - timedelta(minutes=minutes)
    simulate(client, tips, [(when, app_add(when, how, tips))], until=tip)
    assert ADDED in starting(client)


@pytest.mark.parametrize("minutes,saved", [(60, True), (20, True), (6, True), (3, True)])
def test_owner_add_on_espn_is_started_by_the_next_slot(minutes, saved):
    tip = at(16)
    tips = {1: tip, 2: tip, 3: tip, 5: at(19)}
    entries = roster(star_status="OUT")
    entries.remove(next(e for e in entries if e["playerId"] == SUB))  # nobody on the bench plays
    client = StatefulClient(_payload(entries, {PERIOD: dated(tips)}))
    simulate(client, tips, [(tip - timedelta(minutes=minutes), espn_add())], until=tip)
    assert (ADDED in starting(client)) is saved


# -- the calendar --------------------------------------------------------------------------------

@pytest.mark.parametrize("tip,news", [(at(10), at(6, 30)), (at(12, 30), at(12, 10)), (at(19, 30), at(19, 20))],
                         ids=["10am_tip_news_overnight", "1230pm_tip", "730pm_tip"])
def test_early_and_late_tips_inside_the_calendar(tip, news):
    tips = {1: tip, 2: tip, 5: at(19, 30)}
    client = StatefulClient(_payload(roster(), {PERIOD: dated(tips)}))
    simulate(client, tips, [(news, ruled_out(STAR))], until=tip)
    assert SUB in starting(client)


def test_a_tip_before_the_first_slot_is_not_covered():
    """The calendar starts at 07:00 PT; a 6:30 AM PT tip (none on the saved schedule) gets no run."""
    tip = at(6, 30)
    tips = {1: tip, 2: tip, 5: at(19)}
    client = StatefulClient(_payload(roster(), {PERIOD: dated(tips)}))
    simulate(client, tips, [(at(6), ruled_out(STAR))], until=tip)
    assert SUB not in starting(client)


def test_mac_asleep_through_slots_then_one_coalesced_run_on_wake():
    """launchd coalesces missed calendar slots into one run on wake (man launchd.plist)."""
    tip = at(16)
    tips = {1: tip, 2: tip, 5: at(19)}
    client = StatefulClient(_payload(roster(), {PERIOD: dated(tips)}))
    missed = {s for s in auto_slots() if at(14) <= s <= at(15, 55)}
    simulate(client, tips, [(at(14, 30), ruled_out(STAR))], until=tip, missed=missed, extra={at(15, 57)})
    assert SUB in starting(client)


# -- ESPN and local failures ---------------------------------------------------------------------

class Flaky(StatefulClient):
    """Fails the first `fail` calls of one kind, then behaves."""

    def __init__(self, payload, *, reads=(), posts=()):
        super().__init__(payload)
        self.read_errors, self.post_errors = list(reads), list(posts)

    def get_league(self, views, scoring_period_id=None):
        if self.read_errors:
            raise self.read_errors.pop(0)
        return super().get_league(views, scoring_period_id)

    def post_lineup_transaction(self, **kwargs):
        if self.post_errors:
            raise self.post_errors.pop(0)
        return super().post_lineup_transaction(**kwargs)


def out_star_client(cls=StatefulClient, **kwargs):
    tips = {1: at(16), 2: at(16), 5: at(19)}
    return cls(_payload(roster(star_status="OUT"), {PERIOD: dated(tips)}), **kwargs), tips


def run_once(client, tips, now=None, store=None, games_for_day=None, **kwargs):
    now = now or at(15, 30)
    return cli.run_auto(store or LocalStore(), dict(ACCOUNT), client=client, scoreboard=object(), now=now,
                        games_for_day=games_for_day or scoreboard(tips, [now]), **kwargs)


@pytest.mark.parametrize("failure", [OSError("timed out"), EspnError("ESPN 503", status=503)])
def test_a_transient_read_failure_is_retried_at_once(failure):
    client, tips = out_star_client(Flaky, reads=[failure])
    result = run_once(client, tips)
    assert result["decision"] == "ok" and result["retried_after"] == "error" and SUB in starting(client)


def test_a_non_lock_409_on_the_lineup_post_is_retried_at_once():
    client, tips = out_star_client(Flaky, posts=[EspnError("ESPN 409 conflict", status=409)])
    result = run_once(client, tips)
    assert result["decision"] == "ok" and result["retried_after"] == "error" and SUB in starting(client)


def test_an_auth_failure_is_not_retried_and_stays_a_failed_run():
    result = run_once(*out_star_client(Flaky, reads=[EspnAuthError("401")]))
    assert result["decision"] == "auth_error" and "retried_after" not in result


def test_a_verify_mismatch_is_retried_at_once():
    client, tips = out_star_client()
    original = client.post_lineup_transaction

    def lands_second_time(**kwargs):
        client.apply_posts = len(client.posts) >= 2  # the first run's IR batch and start batch are lost
        return original(**kwargs)

    client.post_lineup_transaction = lands_second_time
    result = run_once(client, tips)
    assert result["decision"] == "ok" and result["retried_after"] == "verify_mismatch" and SUB in starting(client)


def test_scoreboard_down_uses_espn_tip_times():
    client, tips = out_star_client()

    def down(day):
        raise OSError("scoreboard unavailable")

    assert run_once(client, tips, games_for_day=down)["decision"] == "ok" and SUB in starting(client)


def test_unknown_start_everywhere_skips_and_the_bench_audit_pages():
    entries = roster(star_status="OUT")
    games = dated({3: at(16)}) + [{"homeProTeamId": team} for team in (1, 2, 5)]  # ours undated
    client = StatefulClient(_payload(entries, {PERIOD: games}))
    result = run_once(client, {}, games_for_day=lambda day: {})
    assert result["decision"] == "skipped_unknown_start" and not client.posts
    # The outcome check still sees the bench player with a game and an open start: it pages now.
    found = bench_audit.audit(snapshot(NOV13), {14: {"start": None}, 15: {"start": None}}, NOV13)
    assert [p["name"] for p in found["start"]] == ["Myles Turner"] and found["deadline"] is None
    assert bench_audit.message(found, NOV13)[2] == "urgent"


def test_database_locked_is_retried_and_never_crashes():
    client, tips = out_star_client()
    store = LocalStore()
    original, calls = store.append_run, []

    def locked_once(run):
        calls.append(run["status"])
        if len(calls) == 1:
            raise sqlite3.OperationalError("database is locked")
        return original(run)

    store.append_run = locked_once
    result = run_once(client, tips, store=store)
    assert result["decision"] == "ok" and result["retried_after"] == "error" and SUB in starting(client)


def test_a_store_that_stays_locked_reports_instead_of_crashing():
    client, tips = out_star_client()
    store = LocalStore()

    def locked(run):
        raise sqlite3.OperationalError("database is locked")

    store.append_run = locked
    result = run_once(client, tips, store=store)
    assert result["decision"] == "error" and result["record_error"] == "OperationalError"


def test_the_shared_transaction_lock_never_blocks_a_lineup_move():
    from espn.roster_swap import transaction_lock
    client, tips = out_star_client()
    with transaction_lock():
        assert run_once(client, tips)["decision"] == "ok"
    assert SUB in starting(client)


def test_an_add_landing_mid_run_is_picked_up_by_the_retry():
    """Overlap: autopilot adds between the lineup preview and its live read."""
    client, tips = out_star_client()
    tips[3] = at(16)
    client.payload["proGamesByScoringPeriod"][str(PERIOD)] = dated(tips)
    reads = []
    original = client.get_league

    def read(views, scoring_period_id=None):
        reads.append(1)
        if len(reads) == 3:  # period read, preview read, then the live read sees the add
            espn_add()(client, None, None)
            entry(client, ADDED)["playerPoolEntry"]["player"]["stats"][0]["appliedTotal"] = 50.0
        return original(views, scoring_period_id)

    client.get_league = read
    result = run_once(client, tips)
    # Eleven players with games for ten starts: SUB (lowest) now sits as a plain overflow conflict.
    assert result["retried_after"] == "verify_mismatch" and result["run_status"] == "conflict"
    assert ADDED in starting(client) and STAR not in starting(client)


# -- injury states -------------------------------------------------------------------------------

def test_day_to_day_starter_keeps_his_start():
    client, tips = StatefulClient(_payload(roster(star_status="DAY_TO_DAY"),
                                           {PERIOD: dated({1: at(16), 2: at(16), 5: at(19)})})), None
    simulate(client, {1: at(16), 2: at(16), 5: at(19)}, until=at(16))
    assert STAR in starting(client) and SUB not in starting(client)


def season_average(client, pid, average):
    """ESPN's season projection average: the mean our start values (lineup_values) are built on."""
    entry(client, pid)["playerPoolEntry"]["player"]["stats"].append(
        {"seasonId": 2027, "statSourceId": 1, "statSplitTypeId": 0, "appliedAverage": average})


def ruled_active(pid):
    def apply(client, store, pending):
        entry(client, pid)["playerPoolEntry"]["player"]["injuryStatus"] = "ACTIVE"
    return apply


def test_a_day_to_day_star_sits_for_a_sure_starter_and_starts_again_once_ruled_active():
    """Owner, 2026-11-14: "We want to optimal based on our projections not espn". ESPN ranks STAR 40 to SUB 20;
    ours ranks him 30 x .60 = 18.0 to SUB's 22 x .945 = 20.8 while he is day-to-day, 28.4 once ruled ACTIVE."""
    tips = {1: at(16), 2: at(16), 5: at(19)}
    client = StatefulClient(_payload(roster(star_status="DAY_TO_DAY"), {PERIOD: dated(tips)}))
    for pid in range(2, 11):
        season_average(client, pid, 30)
    season_average(client, STAR, 30)
    season_average(client, SUB, 22)
    season_average(client, OFF, 15)
    simulate(client, tips, until=at(15, 20))
    assert SUB in starting(client) and STAR not in starting(client)
    simulate(client, tips, [(at(15, 22), ruled_active(STAR))], until=at(16))
    assert STAR in starting(client) and SUB not in starting(client)


def test_a_start_is_filled_even_when_the_projection_rounds_under_one_point():
    """A fresh add with no ESPN projection used to read as "no gain" and sit."""
    tips = {1: at(16), 2: at(16), 5: at(19)}
    client = StatefulClient(_payload(roster(star_status="OUT"), {PERIOD: dated(tips)}))
    entry(client, SUB)["playerPoolEntry"]["player"]["stats"] = []
    assert run_once(client, tips)["decision"] == "ok" and SUB in starting(client)


# -- the bench audit -----------------------------------------------------------------------------

COUNTS = {"4": 1, "11": 1, "12": 2, "13": 1}


def card(pid, name, team, eligible, slot, injury="ACTIVE", **extra):
    return {"id": pid, "name": name, "team": team, "eligible": eligible, "slot": slot, "injury": injury, **extra}


def snapshot(now, *extra):
    """Nov 13 at 3:45 PM PT in miniature: Turner on the bench, an idle UTIL, Murray in IR."""
    return {"date": "2026-11-13", "as_of": (now - timedelta(minutes=2)).isoformat(),
            "league_settings": {"rosterSettings": {"lineupSlotCounts": COUNTS}},
            "roster_review": [card(1, "Bam Adebayo", 14, [C, UTIL, BE, IR], C),
                              card(2, "Kevin Durant", 10, [SF, UTIL, BE, IR], UTIL),
                              card(3, "Myles Turner", 15, [C, UTIL, BE, IR], BE),
                              card(4, "Dejounte Murray", 3, [PG, UTIL, BE, IR], IR, "OUT"), *extra]}


NOV13 = datetime(2026, 11, 13, 23, 45, tzinfo=timezone.utc)  # 3:45 PM PT
NOV13_GAMES = {14: {"start": "2026-11-14T00:30:00Z"}, 15: {"start": "2026-11-14T00:00:00Z"}}


@pytest.fixture
def pages(monkeypatch):
    sent = []
    monkeypatch.setattr(out_starter, "push", lambda title, text, **kw: sent.append((title, text, kw)) or True)
    return sent


def audit_run(store, radar, now, fix=None, games=NOV13_GAMES, monkeypatch=None):
    monkeypatch.setattr(out_starter, "load", lambda s: radar)
    return bench_audit.run(store, now, games_for_day=lambda day: games, fix=fix)


def test_bench_audit_names_the_exact_move():
    found = bench_audit.audit(snapshot(NOV13), NOV13_GAMES, NOV13)
    assert [p["name"] for p in found["start"]] == ["Myles Turner"] and found["start"][0]["slot"] == "UTIL"
    assert found["sit"] == [{"id": 2, "name": "Kevin Durant", "why": "no game"}]
    assert found["deadline"] == "2026-11-14T00:00:00+00:00" and found["empty"] == 1


def test_bench_audit_waits_for_the_window_and_ignores_full_lineups():
    assert bench_audit.audit(snapshot(NOV13), NOV13_GAMES, NOV13 - timedelta(hours=2)) is None
    full = snapshot(NOV13)
    full["roster_review"][1]["team"] = 15  # Durant plays too: no idle start to fill
    assert bench_audit.audit(full, {**NOV13_GAMES, 15: NOV13_GAMES[15]}, NOV13) is None


def test_bench_audit_runs_the_lineup_fix_and_reports_it(monkeypatch, pages):
    store = LocalStore()
    fix = lambda: {"decision": "ok", "moves": [{"name": "Myles Turner", "from": "BENCH", "to": "UTIL"}]}
    result = audit_run(store, snapshot(NOV13), NOV13, fix, monkeypatch=monkeypatch)
    assert result["push"] == "sent" and result["fix"]["started"] == ["Myles Turner"]
    assert pages[0][1].startswith("Bench audit started Myles Turner")


def test_bench_audit_pages_and_escalates_when_the_fix_does_not_land(monkeypatch, pages):
    store = LocalStore()
    fix = lambda: {"decision": "skipped_locked", "moves": []}
    first = audit_run(store, snapshot(NOV13), NOV13, fix, monkeypatch=monkeypatch)
    assert first["push"] == "sent"
    title, text, kw = pages[-1]
    assert title == "Courtside: start about to be lost" and kw["priority"] == "urgent"
    assert ("Lineup: start Myles Turner (UTIL, tip 7:00 PM ET), bench Kevin Durant (no game). "
            "Auto lineup did not (skipped_locked); set it in ESPN. 15 min to tip.") == text
    later = NOV13 + timedelta(minutes=1)
    assert audit_run(store, snapshot(later), later, fix, monkeypatch=monkeypatch)["push"] == "already_sent"
    last = NOV13 + timedelta(minutes=6)
    assert audit_run(store, snapshot(last), last, fix, monkeypatch=monkeypatch)["push"] == "sent"
    assert pages[-1][1].startswith("Last call: ")
    # The tip passes with Turner benched: the check closes with the loss named.
    after = NOV13 + timedelta(minutes=16)
    assert audit_run(store, snapshot(after), after, fix, monkeypatch=monkeypatch)["hole"] is None
    assert pages[-1][1] == "Tip passed: Myles Turner stayed out of the lineup; start lost."


def test_bench_audit_trusts_a_fresh_read_over_a_stale_snapshot(monkeypatch, pages):
    fix = lambda: {"decision": "skipped_no_gain", "moves": []}
    result = audit_run(LocalStore(), snapshot(NOV13), NOV13, fix, monkeypatch=monkeypatch)
    assert result["push"] == "resolved_on_read" and pages == []


def test_bench_audit_pages_a_healthy_ir_player_with_a_game(monkeypatch, pages):
    radar = snapshot(NOV13)
    radar["roster_review"][2]["slot"] = IR  # Turner healthy in IR, Murray OUT on the bench
    radar["roster_review"][3]["slot"] = BE
    called = []
    result = audit_run(LocalStore(), radar, NOV13, lambda: called.append(1), monkeypatch=monkeypatch)
    assert result["push"] == "sent" and not called  # activation needs a drop: page only
    assert "Myles Turner is healthy in IR with a game at 7:00 PM ET; activating him needs a drop" in pages[0][1]


def test_bench_audit_skips_a_stale_snapshot(monkeypatch, pages):
    radar = snapshot(NOV13 - timedelta(hours=1))
    assert audit_run(LocalStore(), radar, NOV13, monkeypatch=monkeypatch)["status"] == "stale"


def test_bench_audit_ignores_players_whose_game_started():
    radar = snapshot(NOV13)
    radar["roster_review"][2]["lineup_locked"] = True
    assert bench_audit.audit(radar, NOV13_GAMES, NOV13) is None


def test_out_starter_cli_runs_the_bench_audit_with_the_lineup_fix(monkeypatch, capsys):
    store = LocalStore()
    store.get_account = lambda account=None: dict(ACCOUNT)
    monkeypatch.setattr(cli, "SQLiteStore", lambda: store)
    calls = []
    monkeypatch.setattr(cli, "run_auto", lambda s, a, **kw: calls.append(a) or {"decision": "ok", "moves": []})

    def audit(store, fix=None, **kw):
        return {"fix": fix()}

    monkeypatch.setattr(bench_audit, "run", audit)
    monkeypatch.setattr(out_starter, "run", lambda s: {"hole": None})
    for name in ("autopilot_push", "tomorrow_push", "playbook", "form_rank", "next_week", "rival_spots",
                 "trade_watch", "wire_watch"):
        module = __import__(f"courtside.{name}", fromlist=["x"])
        for attr in ("run", "capture", "capture_board"):
            if hasattr(module, attr):
                monkeypatch.setattr(module, attr, lambda *a, **k: {})
    monkeypatch.setattr("sys.argv", ["courtside", "out-starter"])
    cli.main()
    assert calls == [dict(ACCOUNT)]


# -- owner decisions, 2026-11-13: "Agreed with all" -----------------------------------------------

def week_case():
    """A 7-day, 7-add week with an OUT starter and an empty IR slot (docs/add-path-search.md's shape)."""
    from test_add_path import card as plan_card, payload as plan_payload, rules as plan_rules, schedule
    roster = [plan_card(1, 40, name="Out", injury="OUT", eligible=[0, 12, 13],
                        injury_report={"return_date": "2026-10-30"})]
    roster += [plan_card(pid, 15 + pid, team=pid) for pid in range(2, 6)]
    pool = [plan_card(100 + i, 18 + (i * 7) % 13, team=50 + i % 9) for i in range(30)]
    base = plan_payload(roster, starters=3)
    base["settings"]["rosterSettings"]["lineupSlotCounts"]["13"] = 1
    days = schedule(*[[2, 3, 4, 5][d % 3::3] + [50 + (d * 2 + k) % 9 for k in range(4)] + [1] for d in range(7)])
    return roster, pool, days, base, plan_rules(7)


def test_free_lane_budget_finishes_the_week_the_default_budget_truncates():
    """Decision 1: the 7-day, 7-add week is truncated at add-path's default and complete at the lane's."""
    from courtside import add_path, autopilot_live
    from test_add_path import NOW as PLAN_NOW
    roster, pool, days, base, rules = week_case()
    short = add_path.build(roster, pool, days, base, PLAN_NOW, rules, days[-1]["date"])
    full = add_path.build(roster, pool, days, base, PLAN_NOW, rules, days[-1]["date"],
                          node_budget=autopilot_live.FREE_LANE_NODE_BUDGET)
    assert short["truncated"] and short["bounds"]["node_budget"] == add_path.NODE_BUDGET
    assert not full["truncated"] and full["free_move"]["kind"] == "ir_add"


@pytest.mark.parametrize("enough", [True, False], ids=["completes_and_executes", "still_truncated_refused"])
def test_free_lane_executes_a_week_only_its_own_budget_completes(store, account, monkeypatch, enough):
    """The lane's fresh check uses FREE_LANE_NODE_BUDGET; a search still truncated there is still refused."""
    from courtside import add_path, analytics_context, autopilot, autopilot_live
    from courtside.market import player_card
    from espn.roster_swap import SwapRefused
    from test_autopilot import SEASON, FakeClient, card as pilot_card
    moment = datetime(2026, 11, 10, 18, tzinfo=timezone.utc)
    client = FakeClient()
    client.roster.pop(3)
    client.roster[5] = (client.roster[5][0], 12)

    def gather(*args, **kwargs):
        base = client.get_league([])
        return {"base": base, "roster": [player_card(e, SEASON) for e in base["teams"][0]["roster"]["entries"]],
                "roster_entries": base["teams"][0]["roster"]["entries"], "policy": {}, "pool": [],
                "slates": [{"date": moment.astimezone(autopilot.PT).date().isoformat()}],
                "rules": {}, "through": None, "shrink": 1, "matchup": 2, "fraud": autopilot.fraud_read(store.db, moment)}

    monkeypatch.setattr(autopilot_live, "gather", gather)
    monkeypatch.setattr(analytics_context, "deadline", lambda *a: {"state": "open"})
    with client.fresh_reads():
        inputs = gather()
    route = {"kind": "ir_add", "steps": [{"ir": next(p for p in inputs["roster"] if p["id"] == 5),
                                          "add": pilot_card(10, 24, name="Streamer")}]}
    needed = autopilot_live.FREE_LANE_NODE_BUDGET if enough else autopilot_live.FREE_LANE_NODE_BUDGET + 1
    searched = []

    def build(*args, node_budget=None, **kwargs):
        searched.append(node_budget or add_path.NODE_BUDGET)
        return {"free_move": route, "budget": {"reserve_adds": 1}, "truncated": searched[-1] < needed}

    monkeypatch.setattr(add_path, "build", build)

    def lineup(member, team, period, items):
        for item in items:
            client.roster[item["playerId"]] = client.roster[item["playerId"]][0], item["toLineupSlotId"]

    def add(member, team, period, add_id, drop_id):
        client.roster[add_id] = client.pool.pop(add_id)[0], 12
        client.used += 1
        return {"status": "ok"}

    client.post_lineup_transaction, client.post_free_agent_swap = lineup, add

    def execute():
        return autopilot_live.execute_free_move(
            client, inputs, route, store=store, account=account, cfg=autopilot.config(store),
            hold_row={"holds": [], "players": []}, reserve=1, clock=lambda: moment,
            games_for_day=lambda day: {5: {}}, notifier=[].append)

    if enough:
        assert execute()["status"] == "free_move_ok" and 10 in client.roster and client.roster[5][1] == 13
    else:
        with pytest.raises(SwapRefused, match="Whole-matchup path search incomplete"):
            execute()
        assert 10 not in client.roster and client.roster[5][1] == 12
    assert searched == [autopilot_live.FREE_LANE_NODE_BUDGET]


@pytest.mark.parametrize("clears", [True, False], ids=["lock_clears", "lock_stays"])
def test_a_busy_transaction_lock_is_retried_once_after_60_seconds(store, account, clears):
    """Decision 3: a manual swap in flight costs one 60 s wait, then a fully fresh second decision."""
    from contextlib import ExitStack
    from courtside import autopilot_live
    from espn.roster_swap import transaction_lock
    from test_autopilot import NOW as PILOT_NOW, SWID, FakeClient, games, live
    live(store)
    client, waits = FakeClient(), []
    held = ExitStack()
    held.enter_context(transaction_lock())

    def sleep(seconds):
        waits.append(seconds)
        reads[0] = client.reads
        if clears:
            held.close()

    reads = [None]
    try:
        result = autopilot_live.run(store, account, client=client, now=PILOT_NOW, clock=lambda: PILOT_NOW,
                                    games_for_day=games, notifier=[].append, alert=[].append, sleep=sleep)
    finally:
        held.close()
    assert waits == [autopilot_live.BUSY_RETRY_SECONDS] and result["busy_retried"]
    assert client.reads > reads[0]  # The retry read ESPN again rather than reuse the first decision.
    if clears:
        assert result["status"] == "swapped" and client.posts == [(SWID, 3, 12, 10, 3)]
    else:
        assert result["status"] == "busy" and client.posts == [] and store.list_swaps("acct") == []
    assert len(autopilot.entries(store, "acct", ("run",))) == 1  # One journaled run per scheduled run, retry included.


def test_a_busy_free_lane_is_retried_once_with_a_fresh_decision(store, account, monkeypatch):
    from courtside import add_path, autopilot_live
    from espn.roster_swap import TransactionBusy
    from test_autopilot import FakeClient, run as pilot_run, seed_fa_history
    seed_fa_history(store)
    original, gather, reads = add_path.build, autopilot_live.gather, []

    def free_first(*args, **kwargs):
        plan = original(*args, **kwargs)
        plan["free_move"] = {"kind": "ir_add"}
        return plan

    outcomes = [TransactionBusy("in flight"), {"status": "free_move_ok", "reason": "Verified fill"}]

    def lane(*args, **kwargs):
        outcome = outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(add_path, "build", free_first)
    monkeypatch.setattr(autopilot_live, "execute_free_move", lane)
    monkeypatch.setattr(autopilot_live, "gather", lambda *a, **k: reads.append(1) or gather(*a, **k))
    result = pilot_run(store, account, FakeClient())
    assert result["status"] == "free_move_ok" and result["busy_retried"] and len(reads) == 2


def test_an_unchanged_hold_run_is_journaled_compactly_and_a_change_in_full(store):
    """Decision 2's journal cost: 48 runs a day. A repeat hold keeps its decision fields, not its audit blobs."""
    from test_autopilot import NOW as PILOT_NOW
    blob = {"players": {str(i): {"takes": ["x" * 200]} for i in range(50)}}
    run = {"run_id": "a", "status": "hold", "mode": "shadow", "code": "c", "config": "k", "step": None,
           "guards": [{"name": "min_gain", "ok": False}], "pundit": blob, "fraud_watch": blob, "minutes_trend": blob}
    first = autopilot.compact_run(store, "acct", run, PILOT_NOW)
    assert first is run  # The day's first run stays full.
    autopilot.journal(store, "acct", "run", first, PILOT_NOW)
    later = PILOT_NOW + timedelta(minutes=15)
    repeat = autopilot.compact_run(store, "acct", {**run, "run_id": "b"}, later)
    assert repeat["pundit"]["compact"] and repeat["guards"] == run["guards"] and repeat["run_id"] == "b"
    assert len(json.dumps(repeat)) < len(json.dumps(run)) / 10
    changed = {**run, "run_id": "c", "guards": [{"name": "min_gain", "ok": True}]}
    assert autopilot.compact_run(store, "acct", changed, later) is changed
    assert autopilot.compact_run(store, "acct", {**run, "status": "shadow_swap"}, later)["pundit"] == blob
    assert autopilot.compact_run(store, "acct", {**run, "run_id": "d"}, PILOT_NOW + timedelta(days=1))["pundit"] == blob


def test_an_illegal_ir_move_is_refused_by_name_and_the_independent_move_still_goes_in():
    """Decision 4: a bench player ESPN lists INJURY_RESERVE (not OUT) would be planned into IR. That move is
    refused; an idle G starter is still replaced by the bench player with a game."""
    held = 15
    entries = roster()
    entry_of = {e["playerId"]: e for e in entries}
    entry_of[6]["playerPoolEntry"]["player"]["proTeamId"] = 7  # the G starter's team is off today
    entries.remove(entry_of[OFF])
    entries.append(_entry(held, BE, _player(held, 9, [C, UTIL, BE, IR], 10, status="INJURY_RESERVE")))
    tips = {1: at(16), 2: at(16), 5: at(19)}
    client = StatefulClient(_payload(entries, {PERIOD: dated(tips)}))
    result = run_once(client, tips)
    assert result["decision"] == "ok"
    assert held not in {m["playerId"] for post in client.posts for m in post["items"]}  # never the IR move
    assert SUB in starting(client) and 6 not in starting(client) and entry(client, held)["lineupSlotId"] == BE
    assert result["refused"] == [{"name": entry(client, held)["playerPoolEntry"]["player"]["fullName"],
                                  "reason": "INJURY_RESERVE is not OUT; IR is for OUT only"}]


def test_tip_burst_replaces_a_starter_ruled_out_3_minutes_before_a_00_tip():
    """Decision 5, frozen clock: the 3:55 slot sees a 4:00 tip and re-checks each minute until 3:59:30 (NEAR_TIP).
    STAR is ruled OUT at 3:57; the 3:57 re-check finds the move and the real run makes it."""
    tip = at(16)
    tips = {1: tip, 2: tip, 5: at(19)}
    client = StatefulClient(_payload(roster(), {PERIOD: dated(tips)}))
    store, clock, events = LocalStore(), [at(15, 55)], [(at(15, 57), ruled_out(STAR))]
    slept = []

    def sleep(seconds):
        slept.append(seconds)
        clock[0] += timedelta(seconds=seconds)
        while events and events[0][0] <= clock[0]:
            events.pop(0)[1](client, store, events)

    result = cli.run_auto_burst(store, dict(ACCOUNT), client=client, scoreboard=object(),
                                games_for_day=scoreboard(tips, clock), clock=lambda: clock[0], sleep=sleep)
    assert SUB in starting(client) and STAR not in starting(client)
    assert result["tip_burst"]["runs"] == [{"at": at(15, 57).isoformat(), "decision": "ok"}]
    assert result["tip_burst"]["until"] == (tip - cli.NEAR_TIP).isoformat() and clock[0] < tip - cli.NEAR_TIP
    assert slept == [60, 60, 60, 60]  # re-checks at 3:56-3:59, until 3:59:30


def test_tip_burst_no_op_rechecks_leave_no_run_rows_and_end_before_the_next_slot():
    tip = at(16)
    tips = {1: tip, 2: tip, 5: at(19)}
    client = StatefulClient(_payload(roster(), {PERIOD: dated(tips)}))
    store, clock = LocalStore(), [at(15, 55)]

    def sleep(seconds):
        clock[0] += timedelta(seconds=seconds)

    reads = []
    get_league = client.get_league
    client.get_league = lambda *a, **k: reads.append(1) or get_league(*a, **k)
    plain = len(store.list_runs(ACCOUNT["id"], limit=200)["runs"])
    cli.run_auto(store, dict(ACCOUNT), client=client, scoreboard=object(), games_for_day=scoreboard(tips, clock),
                 now=clock[0])
    one_run = len(store.list_runs(ACCOUNT["id"], limit=200)["runs"]) - plain
    slot_reads, reads[:] = len(reads), []
    result = cli.run_auto_burst(store, dict(ACCOUNT), client=client, scoreboard=object(),
                                games_for_day=scoreboard(tips, clock), clock=lambda: clock[0], sleep=sleep)
    assert result["tip_burst"]["checks"] == 4 and result["tip_burst"]["runs"] == []
    assert len(store.list_runs(ACCOUNT["id"], limit=200)["runs"]) - plain == 2 * one_run  # the slot's rows only
    assert len(reads) == slot_reads + 4  # one league read per re-check
    assert clock[0] < at(16) and clock[0] - at(15, 55) <= cli.TIP_BURST_LIMIT
    # A tip more than 6 minutes out: no burst at all.
    clock[0] = at(15, 50)
    assert "tip_burst" not in cli.run_auto_burst(store, dict(ACCOUNT), client=client, scoreboard=object(),
                                                 games_for_day=scoreboard(tips, clock), clock=lambda: clock[0],
                                                 sleep=sleep)
