import json
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from courtside import cli
from espn import lineup
from test_espn_lineup import (ACCOUNT, BE, G, IR, PERIOD, PG, UTIL, AuthFailClient,
                            LocalStore, StatefulClient, _entry, _games, _ir_hold_payload,
                            _payload, _player)

DAY = date(2026, 10, 25)
NOW = datetime(2026, 10, 25, 18, tzinfo=timezone.utc)
TIP = NOW + timedelta(hours=5)


@pytest.fixture(autouse=True)
def private_offline_data(tmp_path, monkeypatch):
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))

    def no_network(*args, **kwargs):
        raise AssertionError("Auto lineup tests must use fake clients")

    monkeypatch.setattr("urllib.request.urlopen", no_network)


def payload():
    return _payload([_entry(1, BE, _player(1, 1, [PG, G, UTIL, BE], 20)),
                     _entry(2, PG, _player(2, 9, [PG, G, UTIL, BE], 99))],
                    {PERIOD: _games(1, date_ms=int(TIP.timestamp() * 1000))})


def games(day):
    assert day == DAY
    return {1: {"start": TIP.isoformat(), "state": "pre"}}


def auto(client, store=None, **kwargs):
    return cli.run_auto(store or LocalStore(), dict(ACCOUNT), client=client,
                        scoreboard=object(), games_for_day=games, now=NOW, **kwargs)


def test_auto_no_gain_reshuffle_posts_nothing():
    roster = payload()
    roster["teams"][0]["roster"]["entries"] = [
        _entry(1, UTIL, _player(1, 1, [PG, G, UTIL, BE], 20))]
    client = StatefulClient(roster)
    result = auto(client)
    assert result["decision"] == "skipped_no_gain" and result["gain"] == 0
    assert result["moves"] == [{"id": 1, "name": "Player 1", "from": "UTIL", "to": "PG"}]
    assert client.posts == []


def test_auto_positive_gain_submits_and_verifies():
    client, store = StatefulClient(payload()), LocalStore()
    result = auto(client, store)
    assert result["date"] == DAY.isoformat()  # ESPN date, independent of the wall clock.
    assert result["decision"] == result["run_status"] == "ok"
    assert result["gain"] == 20  # The displaced off-day player's 99 does not count.
    assert result["locked"] == []
    assert [r["status"] for r in store._store] == ["dry_run", "ok"]
    assert result["run_id"] == store._store[-1]["id"]
    assert len(client.posts) == 1
    assert client.posts[0]["future"] is False
    assert client.posts[0]["items"] == store._store[0]["moves"]
    assert {e["playerId"]: e["lineupSlotId"] for e in
            client.payload["teams"][0]["roster"]["entries"]} == {1: PG, 2: BE}


@pytest.mark.parametrize("value,decision", [(0.99, "ok"), (1, "ok")])
def test_auto_one_fpts_threshold_never_leaves_a_start_empty(value, decision):
    # Player 1 replaces an off-day starter: a credited start, whatever his projection.
    roster = payload()
    roster["teams"][0]["roster"]["entries"][0]["playerPoolEntry"]["player"]["stats"][0]["appliedTotal"] = value
    client = StatefulClient(roster)
    assert auto(client)["decision"] == decision
    assert len(client.posts) == (1 if decision == "ok" else 0)


@pytest.mark.parametrize("minutes,state", [(-1, "in"), (-1, "pre"), (0, "pre"), (0.5, "pre"), (300, "post")])
def test_auto_started_or_imminent_game_posts_nothing(minutes, state):
    client = StatefulClient(payload())
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {1: {"start": (NOW + timedelta(minutes=minutes)).isoformat(),
                                                       "state": state}})
    assert result["decision"] == "skipped_locked"
    assert result["locked"] == ["Player 1"]
    assert client.posts == []


@pytest.mark.parametrize("start", [None, "bad", "2026-10-25T23:00:00"])
@pytest.mark.parametrize("espn_dated", [False, True])
def test_auto_unknown_or_naive_start_posts_nothing(start, espn_dated):
    roster = payload()
    if not espn_dated:
        roster["proGamesByScoringPeriod"][str(PERIOD)] = _games(3, date_ms=int(TIP.timestamp() * 1000)) + _games(1)
    client = StatefulClient(roster)
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {1: {"start": start, "state": "pre"}})
    if espn_dated:  # ESPN's league payload times the game the scoreboard garbled.
        assert result["decision"] == "ok" and client.posts
        return
    assert result["decision"] == "skipped_unknown_start"
    assert result["locked"] == ["Player 1"]
    assert client.posts == []


def test_auto_missing_scoreboard_uses_espn_tip_times():
    client = StatefulClient(payload())
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {})
    assert result["decision"] == "ok" and client.posts


def _undated_team_2():
    """Team 1 dated, team 2's game undated: ESPN's league payload cannot time team 2 either."""
    return _games(1, date_ms=int(TIP.timestamp() * 1000)) + _games(2)


def test_auto_missing_schedule_everywhere_posts_nothing():
    roster = payload()
    roster["proGamesByScoringPeriod"][str(PERIOD)] = _games(1, date_ms=int(TIP.timestamp() * 1000)) + _games(3)
    roster["teams"][0]["roster"]["entries"][0]["playerPoolEntry"]["player"]["proTeamId"] = 3
    client = StatefulClient(roster)
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {})
    assert result["decision"] == "skipped_unknown_start"
    assert client.posts == []


def test_auto_start_offset_is_respected():
    client = StatefulClient(payload())
    local_start = (NOW + timedelta(seconds=30)).astimezone(timezone(timedelta(hours=-7)))
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {1: {"start": local_start.isoformat()}})
    assert result["decision"] == "skipped_locked"
    assert client.posts == []


def test_auto_still_moves_two_minutes_before_tip():
    client = StatefulClient(payload())
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {1: {"start": (NOW + timedelta(minutes=2)).isoformat()}})
    assert result["decision"] == "ok" and client.posts


def test_auto_still_moves_ten_minutes_before_tip():
    client = StatefulClient(payload())
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {1: {"start": (NOW + timedelta(minutes=10)).isoformat()}})
    assert result["decision"] == "ok" and client.posts


def test_auto_espn_locked_player_posts_nothing():
    roster = payload()
    roster["teams"][0]["roster"]["entries"][0]["playerPoolEntry"]["lineupLocked"] = True
    client = StatefulClient(roster)
    assert auto(client)["decision"] == "skipped_locked"
    assert client.posts == []


def test_auto_healthy_scheduled_ir_hold_lapses():
    roster = _ir_hold_payload()
    roster["teams"][0]["roster"]["entries"].pop(-2)
    roster["proGamesByScoringPeriod"][str(PERIOD)] = _games(1, 2, 3, 4, date_ms=int(TIP.timestamp() * 1000))
    client = StatefulClient(roster)
    store = LocalStore()
    store.set_preference("policy", {"ir_holds": [{"id": 4709138, "until": "2099-12-31"}]})
    result = cli.run_auto(store, ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {t: {"start": TIP.isoformat()} for t in (1, 2, 3, 4)})
    assert result["decision"] == "ok"
    assert any(m["playerId"] == 4709138 for post in client.posts for m in post["items"])


@pytest.mark.parametrize("status", ["ACTIVE", "DAY_TO_DAY", "INJURY_RESERVE", "OUT"])
def test_auto_ir_placement_requires_exact_out_status(monkeypatch, status):
    original = lineup.plan_lineup

    def policy_plan(*args, **kwargs):
        plan = original(*args, **kwargs)
        plan["players"][1].update(injury_status=status)
        move = next((m for m in plan["moves"] if m["playerId"] == 2), None)
        if move:  # Frozen in place (a refused IR move), he has no move to rewrite.
            plan["players"][1].update(to_slot=IR)
            move["toLineupSlotId"] = IR
        return plan

    monkeypatch.setattr(lineup, "plan_lineup", policy_plan)
    client = StatefulClient(payload())
    result = auto(client)
    if status == "OUT":
        assert result["decision"] == "ok" and "refused" not in result
        assert [[(m["playerId"], m["toLineupSlotId"]) for m in post["items"]]
                for post in client.posts] == [[(2, IR)], [(1, PG)]]
    else:
        # Owner, 2026-11-13 ("Agreed with all"): the IR move is refused by name and never submitted; the
        # replan around player 2 (kept at PG) still starts player 1, at G.
        assert result["decision"] == "ok" and result["locked"] == []
        assert [[(m["playerId"], m["toLineupSlotId"]) for m in post["items"]] for post in client.posts] == [[(1, G)]]
        assert result["refused"] == [{"name": "Player 2", "reason": f"{status} is not OUT; IR is for OUT only"}]


def test_auto_blocks_ir_hold_violation_even_if_planner_regresses(monkeypatch):
    roster = payload()
    roster["teams"][0]["roster"]["entries"].append(
        _entry(4709138, IR, _player(4709138, 9, [PG, BE, IR], 100, status="DAY_TO_DAY")))
    original = lineup.plan_lineup

    def bad_hold(*args, **kwargs):
        plan = original(*args, **kwargs)
        plan["players"][-1]["to_slot"] = BE
        plan["moves"].append({"playerId": 4709138, "fromLineupSlotId": IR, "toLineupSlotId": BE})
        return plan

    monkeypatch.setattr(lineup, "plan_lineup", bad_hold)
    client = StatefulClient(roster)
    store = LocalStore()
    store.set_preference("policy", {"ir_holds": [{"id": 4709138, "until": "2099-12-31"}]})
    result = auto(client, store)
    # The held player's move out of IR is refused by name and never submitted; the legal moves still go in.
    assert 4709138 not in {m["playerId"] for post in client.posts for m in post["items"]}
    assert result["refused"] == [{"name": _player(4709138, 9, [PG], 0)["fullName"], "reason": "IR hold stands"}]
    assert result["decision"] == ("ok" if client.posts else "blocked_policy")


def test_auto_checks_actual_transaction_ir_destination(monkeypatch):
    original = lineup.plan_lineup

    def bad_moves(*args, **kwargs):
        plan = original(*args, **kwargs)
        plan["moves"][-1]["toLineupSlotId"] = IR
        return plan

    monkeypatch.setattr(lineup, "plan_lineup", bad_moves)
    client = StatefulClient(payload())
    assert auto(client)["decision"] == "blocked_policy"
    assert client.posts == []


def test_auto_changed_live_plan_is_rejected_before_post(monkeypatch):
    original, calls = lineup.plan_lineup, []

    def changed(*args, **kwargs):
        plan = original(*args, **kwargs)
        calls.append(plan)
        if len(calls) == 2:
            plan["moves"] = plan["moves"][:1]
        return plan

    monkeypatch.setattr(lineup, "plan_lineup", changed)
    client = StatefulClient(payload())
    result = auto(client)
    # The changed plan is never posted; the immediate retry previews and applies a fresh one.
    assert len(calls) == 4 and len(client.posts) == 1
    assert result["decision"] == "ok" and result["retried_after"] == "verify_mismatch"


def test_auto_rechecks_locks_before_post():
    calls, client = [], StatefulClient(payload())

    def changing_games(day):
        calls.append(day)
        return {1: {"start": (TIP if len(calls) == 1 else NOW).isoformat()}}

    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=changing_games)
    assert result["decision"] == result["run_status"] == "skipped_locked"
    assert len(calls) == 2 and client.posts == []


def test_auto_reread_mismatch_is_reported():
    client = StatefulClient(payload(), apply_posts=False)
    result = auto(client)
    assert result["decision"] == result["run_status"] == "verify_mismatch"
    assert result["retried_after"] == "verify_mismatch" and len(client.posts) == 2


def test_auto_dates_current_period_from_season_anchor():
    roster = payload()
    del roster["proGamesByScoringPeriod"]
    roster["teams"][0]["roster"]["entries"][1]["playerPoolEntry"]["player"]["stats"] = []
    scoreboard = SimpleNamespace(first_regular_season_date=lambda *args: date(2026, 10, 21),
                                 teams_on=lambda day: {1})
    result = cli.run_auto(LocalStore(), ACCOUNT, client=StatefulClient(roster), scoreboard=scoreboard,
                         games_for_day=games, now=NOW)
    assert result["date"] == DAY.isoformat() and result["decision"] == "ok"


def test_auto_uses_payload_period_when_current_period_is_missing():
    roster = payload()
    del roster["proGamesByScoringPeriod"]
    roster["teams"][0]["roster"]["entries"][1]["playerPoolEntry"]["player"]["stats"] = []
    roster["scoringPeriodId"] = roster["status"].pop("currentScoringPeriod")
    roster["status"]["latestScoringPeriod"] = roster["scoringPeriodId"]
    scoreboard = SimpleNamespace(first_regular_season_date=lambda *args: date(2026, 10, 21),
                                 teams_on=lambda day: {1})
    result = cli.run_auto(LocalStore(), ACCOUNT, client=StatefulClient(roster), scoreboard=scoreboard,
                         games_for_day=games, now=NOW)
    assert result["date"] == DAY.isoformat() and result["decision"] == "ok"


def test_auto_auth_failure_is_reported():
    assert auto(AuthFailClient())["decision"] == "auth_error"


@pytest.mark.parametrize("decision,code", [("ok", 0), ("skipped_no_gain", 0), ("skipped_locked", 0),
                                         ("skipped_unknown_start", 0), ("auth_error", 1),
                                         ("verify_mismatch", 1), ("error", 1), ("blocked_policy", 1)])
def test_auto_cli_json_and_exit_codes(monkeypatch, capsys, decision, code):
    store = LocalStore()
    store.get_account = lambda account: ACCOUNT
    monkeypatch.setattr(cli, "SQLiteStore", lambda: store)
    calls = []
    result = {"date": DAY.isoformat(), "decision": decision, "gain": 20, "moves": [],
              "locked": [], "run_status": decision, "run_id": "test-run"}

    def fake_auto(*args, **kwargs):
        calls.append(kwargs)
        return result

    monkeypatch.setattr(cli, "run_auto_burst", fake_auto)  # The scheduled path: run_auto plus the tip burst.
    monkeypatch.setattr("sys.argv", ["courtside", "lineup", "--auto", "--date", DAY.isoformat(), "--future-days", "7"])
    assert cli.main() == code
    assert json.loads(capsys.readouterr().out) == result
    assert calls == [{"start": DAY}]


@pytest.mark.parametrize("flag", ["--apply-lineup", "--dry-run"])
def test_auto_cli_modes_are_mutually_exclusive(monkeypatch, flag):
    monkeypatch.setattr("sys.argv", ["courtside", "lineup", "--auto", flag])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 2


def test_auto_no_gain_records_live_observation_without_moves():
    roster = payload()
    roster['teams'][0]['roster']['entries'] = [_entry(1, PG, _player(1, 1, [PG, BE], 20))]
    store = LocalStore()
    client = StatefulClient(roster)
    result = auto(client, store)
    observed = store.list_runs(ACCOUNT['id'])['runs'][0]
    assert result['decision'] == 'skipped_no_gain'
    assert observed['mode'] == 'live' and observed['status'] == 'skipped_no_gain'
    assert observed['plan']['players'] and observed['moves'] == []
    assert client.posts == []


def test_full_roster_healthy_ir_stays_a_conflict_without_activation_or_drop():
    roster = _ir_hold_payload()
    roster['proGamesByScoringPeriod'][str(PERIOD)] = _games(1, 2, 3, 4, date_ms=int(TIP.timestamp() * 1000))
    store = LocalStore()
    store.set_preference('policy', {'ir_holds': [{'id': 4709138, 'until': '2099-12-31'}]})
    client = StatefulClient(roster)
    result = cli.run_auto(store, ACCOUNT, client=client, scoreboard=object(), now=NOW,
                          games_for_day=lambda day: {t: {'start': TIP.isoformat()} for t in (1, 2, 3, 4)})
    observed = store.list_runs(ACCOUNT['id'])['runs'][0]
    assert result['run_status'] == 'conflict'
    assert any(c['kind'] == 'healthy_in_ir' for c in observed['conflicts'])
    assert all(m['playerId'] != 4709138 for post in client.posts for m in post['items'])
    assert sum(p['to_slot'] == BE for p in observed['plan']['players']) <= 3


def test_auto_cli_does_not_hide_a_healthy_ir_conflict_behind_no_gain(monkeypatch):
    store = LocalStore()
    store.get_account = lambda account: ACCOUNT
    monkeypatch.setattr(cli, 'SQLiteStore', lambda: store)
    monkeypatch.setattr(cli, 'run_auto', lambda *a, **k: {'decision': 'skipped_no_gain', 'run_status': 'conflict'})
    monkeypatch.setattr('sys.argv', ['courtside', 'lineup', '--auto'])
    assert cli.main() == 1


@pytest.mark.parametrize("kind", ["near_tip", "locked", "unknown"])
def test_auto_applies_unrelated_starts_when_one_mover_is_excluded(kind):
    from test_lineup_correctness import StrictClient, cycle_payload
    roster = cycle_payload()
    # The ideal C -> F -> UTIL -> C cycle depends on Player 1. Player 4's
    # bench -> PG start is independent and must survive the exclusion.
    # "unknown": neither the scoreboard nor ESPN's league payload dates the game.
    roster["proGamesByScoringPeriod"][str(PERIOD)] = (
        _undated_team_2() if kind == "unknown" else _games(1, 2, date_ms=int(TIP.timestamp() * 1000)))
    if kind == "locked":
        roster["teams"][0]["roster"]["entries"][0]["playerPoolEntry"]["lineupLocked"] = True
    client = StrictClient(roster)
    board_games = {1: {"start": TIP.isoformat(), "state": "pre"}}
    if kind != "unknown":
        board_games[2] = {"start": (NOW + timedelta(seconds=20) if kind == "near_tip" else TIP).isoformat()}
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: board_games)
    assert result["decision"] == result["run_status"] == "ok"
    assert result["gain"] == 8 and result["locked"] == ["Player 1"]
    assert result["moves"] == [{"id": 4, "name": "Player 4", "from": "BENCH", "to": "PG"}]
    assert [m["playerId"] for post in client.posts for m in post["items"]] == [4]


def test_auto_409_retry_reports_actual_moves_and_gain():
    from test_lineup_correctness import StrictClient, cycle_payload
    roster = cycle_payload()
    roster["proGamesByScoringPeriod"][str(PERIOD)] = _games(1, 2, date_ms=int(TIP.timestamp() * 1000))
    client = StrictClient(roster, locks=[1])
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {t: {"start": TIP.isoformat()} for t in (1, 2)})
    assert result["decision"] == "ok" and result["gain"] == 8
    assert result["locked"] == ["Player 1"]
    assert result["moves"] == [{"id": 4, "name": "Player 4", "from": "BENCH", "to": "PG"}]
    assert len(client.attempts) == 2


def test_auto_lock_appearing_on_recheck_preserves_unrelated_start():
    from test_lineup_correctness import StrictClient, cycle_payload
    roster = cycle_payload()
    roster["proGamesByScoringPeriod"][str(PERIOD)] = _games(1, 2, date_ms=int(TIP.timestamp() * 1000))
    client, calls = StrictClient(roster), []

    def changing_games(day):
        calls.append(day)
        return {1: {"start": TIP.isoformat()},
                2: {"start": (TIP if len(calls) == 1 else NOW).isoformat()}}

    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=changing_games)
    assert result["decision"] == "ok" and result["gain"] == 8
    assert [m["playerId"] for post in client.posts for m in post["items"]] == [4]
    assert len(calls) == 2


@pytest.mark.parametrize("dated", [True, False])
def test_auto_derives_current_period_without_any_period_metadata(dated):
    roster = payload()
    del roster["status"]["currentScoringPeriod"]
    if not dated:
        del roster["proGamesByScoringPeriod"]
        roster["teams"][0]["roster"]["entries"][1]["playerPoolEntry"]["player"]["stats"] = []
    board = SimpleNamespace(first_regular_season_date=lambda *a: date(2026, 10, 21),
                            teams_on=lambda day: {1})
    result = cli.run_auto(LocalStore(), ACCOUNT, client=StatefulClient(roster), scoreboard=board,
                         games_for_day=games, now=NOW)
    assert result["date"] == DAY.isoformat() and result["decision"] == "ok"


def test_auto_409_rechecks_gain_before_retry():
    from test_lineup_correctness import StrictClient, cycle_payload
    roster = cycle_payload()
    roster["proGamesByScoringPeriod"][str(PERIOD)] = _games(1, 2, date_ms=int(TIP.timestamp() * 1000))
    client = StrictClient(roster, locks=[4])
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {t: {"start": TIP.isoformat()} for t in (1, 2)})
    assert result["decision"] == "skipped_locked"
    assert len(client.attempts) == 1 and not client.posts
    assert client.reads[-1] == PERIOD


def test_auto_retry_after_successful_ir_batch_keeps_that_move_fixed():
    from test_lineup_correctness import StrictClient, _oct26_ir_swap_payload
    roster = _oct26_ir_swap_payload()
    roster["settings"]["rosterSettings"]["lineupSlotCounts"].update({str(IR): 2, str(PG): 1})
    roster["teams"][0]["roster"]["entries"].append(_entry(6, BE, _player(6, 1, [PG, BE], 8)))
    for entry in roster["teams"][0]["roster"]["entries"]:
        entry["playerPoolEntry"]["player"]["fullName"] = f"Player {entry['playerId']}"
    roster["proGamesByScoringPeriod"][str(PERIOD)] = _games(1, 2, date_ms=int(TIP.timestamp() * 1000))
    client = StrictClient(roster, locks=[None, 3])
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: {1: {"start": TIP.isoformat()}})
    assert result["decision"] == "ok" and result["gain"] == 8
    assert [m["playerId"] for post in client.posts for m in post["items"]] == [2, 6]
    assert result["locked"] == ["Player 3"]


@pytest.mark.parametrize("source", ["near_tip", "unknown", "409"])
def test_auto_excluded_replacement_never_benches_incumbent_with_unrelated_gain(source):
    from test_lineup_correctness import StrictClient, replacement_payload
    roster = replacement_payload()
    roster["proGamesByScoringPeriod"][str(PERIOD)] = (
        _undated_team_2() if source == "unknown" else _games(1, 2, date_ms=int(TIP.timestamp() * 1000)))
    client = StrictClient(roster, locks=[2] if source == "409" else [])
    times = {1: {"start": TIP.isoformat()}}
    if source != "unknown":
        times[2] = {"start": (NOW + timedelta(seconds=20) if source == "near_tip" else TIP).isoformat()}
    result = cli.run_auto(LocalStore(), ACCOUNT, client=client, scoreboard=object(), now=NOW,
                         games_for_day=lambda day: times)
    assert result["gain"] == 40
    assert [m["playerId"] for post in client.posts for m in post["items"]] == [3]
    assert client.payload["teams"][0]["roster"]["entries"][0]["lineupSlotId"] == PG


class CountingClient(StatefulClient):
    def __init__(self, payload):
        super().__init__(payload)
        self.reads = []

    def get_league(self, views, scoring_period_id=None):
        self.reads.append((tuple(views), scoring_period_id, len(self.posts)))
        return super().get_league(views, scoring_period_id)


def test_auto_reads_each_identical_league_payload_once_per_preview_and_fresh_after():
    # read-efficiency (2026-11-27): the period lookup and the preview share one read; the apply reads fresh.
    client = CountingClient(payload())
    check = cli._run_auto(LocalStore(), dict(ACCOUNT), client=client, scoreboard=object(), games_for_day=games,
                          now=NOW, preview_only=True)
    assert check["decision"] == "pending" and client.posts == []
    assert len(client.reads) == len(set(client.reads))     # No identical read twice in one preview.
    previewed = len(client.reads)
    client = CountingClient(payload())
    assert auto(client)["decision"] == "ok" and len(client.posts) == 1
    assert len(client.reads) > previewed                    # The apply phase reread ESPN itself.


def test_auto_preview_copies_are_independent():
    client = CountingClient(payload())
    reads = cli._PreviewReads(client)
    first = reads.get_league(["mTeam"])
    first["teams"].clear()
    assert reads.get_league(["mTeam"])["teams"] and len(client.reads) == 1


class FeedClient:
    def __init__(self):
        self.calls = 0

    def get_league_players_for_period(self, period, limit=1000):
        self.calls += 1
        return [{"player": {"proTeamId": t, "stats": [{"statSourceId": 1, "scoringPeriodId": period}]}} for t in (5, 9)]


def test_projection_check_is_reused_only_while_no_tip_is_near():
    from espn.lineup import _kona_projected_teams
    store, client = LocalStore(), FeedClient()
    calm = cli._PreviewReads(client, store, NOW, calm=True)
    assert _kona_projected_teams(calm, PERIOD) == ({5, 9}, None) and client.calls == 1
    assert _kona_projected_teams(cli._PreviewReads(client, store, NOW + timedelta(minutes=20), calm=True),
                                 PERIOD) == ({5, 9}, None) and client.calls == 1      # Reused.
    _kona_projected_teams(cli._PreviewReads(client, store, NOW + timedelta(minutes=20), calm=False), PERIOD)
    assert client.calls == 2                                                            # A tip is near: fresh.
    _kona_projected_teams(cli._PreviewReads(client, store, NOW + timedelta(minutes=55), calm=True), PERIOD)
    assert client.calls == 3                                                            # Older than 30 minutes.
    _kona_projected_teams(cli._PreviewReads(client, store, NOW + timedelta(minutes=56), calm=True), PERIOD + 1)
    assert client.calls == 4                                                            # Another period.


def test_an_empty_projection_answer_is_reused_while_calm_and_a_failure_is_not():
    from espn.espn_client import EspnError
    from espn.lineup import _kona_projected_teams

    class Empty(FeedClient):
        def get_league_players_for_period(self, period, limit=1000):
            self.calls += 1
            return []
    store, client = LocalStore(), Empty()
    for minutes in (0, 10):
        assert _kona_projected_teams(cli._PreviewReads(client, store, NOW + timedelta(minutes=minutes), calm=True),
                                     PERIOD) == (set(), None)
    assert client.calls == 1

    class Broken(FeedClient):
        def get_league_players_for_period(self, period, limit=1000):
            self.calls += 1
            raise EspnError("boom")
    store, broken = LocalStore(), Broken()
    for minutes in (0, 10):
        assert _kona_projected_teams(cli._PreviewReads(broken, store, NOW + timedelta(minutes=minutes), calm=True),
                                     PERIOD)[1] == "kona_error: boom"
    assert broken.calls == 2
