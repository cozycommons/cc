"""Start values (owner, 2026-11-14: "We want to optimal based on our projections not espn") and their scoreboard."""
import json
import sqlite3

from courtside import crowded_days, lineup_values, ops_sim
from espn.lineup import STARTING_SLOT_IDS, plan_lineup
from test_espn_lineup import BE, PG, PERIOD, UTIL, _entry, _payload, _player


def _team(payload):
    return payload["teams"][0]


def test_injected_values_rank_starters_and_an_unvalued_player_keeps_espns_labeled():
    payload = _payload([_entry(1, PG, _player(1, 1, [PG, UTIL, BE], 30)),
                        _entry(2, BE, _player(2, 1, [PG, UTIL, BE], 20)),
                        _entry(3, BE, _player(3, 1, [PG, UTIL, BE], 25))], {})
    counts = {"0": 1, "11": 1, "12": 2}
    payload["settings"]["rosterSettings"]["lineupSlotCounts"] = counts
    plan = plan_lineup(_team(payload), payload, PERIOD, {1}, values={1: (10.0, "ours"), 2: (28.0, "ours", {"p": 1})})
    players = {p["player_id"]: p for p in plan["players"]}
    assert {pid for pid, p in players.items() if p["to_slot"] in STARTING_SLOT_IDS} == {2, 3}
    assert players[3]["value_source"] == "espn_fallback:day_projection" and players[3]["value"] == 25
    assert players[1]["espn_value"] == 30 and players[2]["value_detail"] == {"p": 1}
    plain = plan_lineup(_team(payload), payload, PERIOD, {1})
    assert all("espn_value" not in p for p in plain["players"])


def test_the_one_point_gain_rule_is_measured_in_our_values():
    # ESPN's day projections say +2 (20 -> 22); ours say +0.85 (21.6 vs 22.5 at P(play) .945): no move.
    scenario = json.loads((ops_sim.FIXTURES / "start-values-dtd-vs-active.json").read_text())
    scenario["roster"][1:] = [
        {"id": 2, "team": 1, "slot": 11, "eligible": [0, 11, 12], "projection": 21.6, "espn_day": 20},
        {"id": 3, "team": 1, "slot": 12, "eligible": [0, 11, 12], "projection": 22.5, "espn_day": 22}]
    result = ops_sim.run(scenario)
    assert not result["failures"] and not result["transactions"], result
    lineup = [j["result"] for j in result["jobs"] if j["job"] == "auto-lineup"]
    assert lineup[0]["decision"] == "skipped_no_gain" and round(lineup[0]["gain"], 2) == 0.85
    assert {r["decision"] for r in lineup} <= {"skipped_no_gain", "skipped_locked"}


def test_a_failed_value_read_falls_back_to_espn_for_everyone():
    class Broken:
        @property
        def db(self):
            raise sqlite3.OperationalError("database is locked")

    errors = []
    values = lineup_values.valuer(Broken(), {"id": "a", "season": 2027}, "2026-11-14", errors=errors)
    assert values({"roster": {"entries": []}}, {"seasonId": 2027}, 1, set()) == {} and errors == ["OperationalError"]


def _grading_db(chosen_slot_of_sure_starter):
    db = sqlite3.connect(":memory:")
    db.executescript("""CREATE TABLE accounts(id TEXT, season INTEGER);
        CREATE TABLE preferences(key TEXT, payload TEXT);
        CREATE TABLE runs(seq INTEGER PRIMARY KEY, account_id TEXT, payload TEXT);
        CREATE TABLE lineup_days(account_id TEXT, season INTEGER, date TEXT, period INTEGER, captured_at TEXT, payload TEXT);
        CREATE TABLE simulation_replays(account_id TEXT, season INTEGER, matchup_id INTEGER, captured_at TEXT, payload TEXT);""")
    db.execute("INSERT INTO accounts VALUES('a', 2027)")
    db.execute("INSERT INTO preferences VALUES(?,?)", ("radar:a:2027", json.dumps({
        "our_team": 3, "league_settings": {"rosterSettings": {"lineupSlotCounts": {"0": 1, "11": 1, "12": 2}}},
        "roster_review": [{"id": i, "name": f"P{i}"} for i in (1, 2, 3, 4)]})))
    rows = [{"id": 1, "slot": 0, "eligible": [0, 11, 12], "game": True, "points": 40},
            {"id": 2, "slot": 11, "eligible": [0, 11, 12], "game": True, "points": 0},
            {"id": 3, "slot": chosen_slot_of_sure_starter, "eligible": [0, 11, 12], "game": True, "points": 25},
            {"id": 4, "slot": 12, "eligible": [0, 11, 12], "game": False, "points": 0}]
    if chosen_slot_of_sure_starter == 11:
        rows[1]["slot"] = 12
    db.execute("INSERT INTO lineup_days VALUES('a',2027,'2026-11-14',27,'x',?)", (json.dumps({"3": rows}),))
    inputs = [{"id": 1, "date": "2026-11-14", "side": 0, "mean": 40, "p_play": .945},
              {"id": 2, "date": "2026-11-14", "side": 0, "mean": 30, "p_play": .6},
              {"id": 3, "date": "2026-11-14", "side": 0, "mean": 22, "p_play": .945}]
    db.execute("INSERT INTO simulation_replays VALUES('a',2027,4,'2026-11-14T18:00:00+00:00',?)", (json.dumps({
        "days": [{"date": "2026-11-14", "pregame": True}], "inputs": inputs}),))
    return db


def test_crowded_day_grades_chosen_starters_against_ours_and_hindsight():
    day = crowded_days.report(_grading_db(12))["days"][0]
    assert day["status"] == "graded" and day["chosen"] == ["P1", "P2"] and day["best_by_ours"] == ["P1", "P3"]
    assert (day["chosen_expected"], day["best_expected"]) == (55.8, 58.6)
    assert (day["chosen_actual"], day["best_by_ours_actual"], day["hindsight_actual"]) == (40, 65, 65)
    graded = crowded_days.report(_grading_db(11))
    assert graded["totals"]["chosen_actual"] == graded["totals"]["best_by_ours_actual"] == 65


def _long_shot_payload(out_slot):
    # Two starts (C, UTIL), team 1 plays; Gafford (2) is OUT with a game, an off-day player (3) sits in UTIL.
    from test_espn_lineup import C
    payload = _payload([_entry(1, C, _player(1, 1, [C, UTIL, BE], 25)),
                        _entry(2, out_slot, _player(2, 1, [C, UTIL, BE], 23, status="OUT")),
                        _entry(3, UTIL if out_slot != UTIL else BE, _player(3, 2, [C, UTIL, BE], 30))], {})
    payload["settings"]["rosterSettings"]["lineupSlotCounts"] = {"4": 1, "11": 1, "12": 2}
    return payload


def test_an_out_player_with_a_game_takes_a_start_no_scheduled_player_can_use():
    # 2026-11-14: Gafford OUT (ESPN return 11-15, P(play) .6) was planned onto the bench for an off-day player.
    from courtside.cli import _auto_gain
    payload = _long_shot_payload(BE)
    values = {1: (24.0, "ours"), 2: (14.0, "ours"), 3: (30.0, "ours")}
    plan = plan_lineup(_team(payload), payload, PERIOD, {1}, values=values)
    players = {p["player_id"]: p for p in plan["players"]}
    assert {players[1]["to_slot"], players[2]["to_slot"]} == {4, UTIL} and players[2]["long_shot"]
    assert players[3]["to_slot"] == BE and round(_auto_gain(plan), 2) == 14.0
    # Already starting: he keeps his slot (no move to the bench).
    payload = _long_shot_payload(UTIL)
    kept = plan_lineup(_team(payload), payload, PERIOD, {1}, values=values)
    assert {p["player_id"]: p["to_slot"] for p in kept["players"]}[2] in STARTING_SLOT_IDS


def test_a_long_shot_never_unseats_a_scheduled_player_and_needs_our_values():
    from test_espn_lineup import C
    payload = _payload([_entry(1, C, _player(1, 1, [C, UTIL, BE], 25)),
                        _entry(2, BE, _player(2, 1, [C, UTIL, BE], 40, status="OUT")),
                        _entry(4, UTIL, _player(4, 1, [C, UTIL, BE], 10))], {})
    payload["settings"]["rosterSettings"]["lineupSlotCounts"] = {"4": 1, "11": 1, "12": 2}
    full = plan_lineup(_team(payload), payload, PERIOD, {1}, values={1: (24.0, "ours"), 2: (38.0, "ours"), 4: (9.0, "ours")})
    assert {p["player_id"]: p["to_slot"] for p in full["players"]}[2] == BE
    spare = _long_shot_payload(BE)
    espn_only = plan_lineup(_team(spare), spare, PERIOD, {1})
    assert {p["player_id"]: p["to_slot"] for p in espn_only["players"]}[2] == BE   # ESPN values ignore P(play)
