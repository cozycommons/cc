import random
from collections import Counter
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from dice.live_turns import Turn
from dice.throw_odds import (
    GameRules,
    count_throws,
    current_win_probability,
    group_rates,
    player_rates,
    team1_win_probability,
)
from dice.throw_odds_report import GameErrors, build_report, compare_live_odds, score_game
from dice.throw_records import history_before, read_fully_recorded_game, throw_history_for_match

TEAMS = (("a", "b"), ("c", "d"))
ROW_TEAMS = {"team_order": ["blue", "clay"], "teams": {"blue": ["a", "b"], "clay": ["c", "d"]}}
NO_HISTORY = count_throws([])
START = datetime(2026, 12, 1, tzinfo=timezone.utc)


def odds(score, turn, *, target=5, win_by=1, pregame=0.5, history=NO_HISTORY, this_game=NO_HISTORY):
    return team1_win_probability(
        teams=TEAMS, rules=GameRules(target, win_by), history=history,
        this_game=this_game, pregame=pregame, score=score, turn=turn,
    )


def turn(team, throws_made=0, all_scored=True):
    return Turn(team, throws_made, all_scored, TEAMS)


def simulate(score, team, throws_made, all_scored, target, win_by, games=60_000):
    rng = random.Random(7)
    rates = group_rates(NO_HISTORY)
    wins = 0
    for _ in range(games):
        points, side, made, perfect = list(score), team, throws_made, all_scored
        while max(points) < target or abs(points[0] - points[1]) < win_by:
            roll = rng.random()
            hit = roll < rates.hit
            if hit:
                points[side] += 1
            elif roll < rates.hit + rates.self_sink:
                points[1 - side] += 2
            elif roll < rates.hit + rates.self_sink + rates.fifa_conceded:
                points[1 - side] += 1
            perfect, made = perfect and hit, made + 1
            if made == 2:
                side, made, perfect = (side if perfect else 1 - side), 0, True
        wins += points[0] > points[1]
    return wins / games


@pytest.mark.parametrize("score,team,throws_made,all_scored,target,win_by", [
    ((0, 0), 0, 0, True, 5, 1),
    ((4, 4), 0, 1, True, 5, 2),
    ((3, 4), 0, 0, True, 5, 2),
    ((1, 2), 1, 1, False, 5, 1),
    ((9, 10), 1, 0, True, 11, 2),
])
def test_odds_match_playing_the_game_out(score, team, throws_made, all_scored, target, win_by):
    expected = simulate(score, team, throws_made, all_scored, target, win_by)
    actual = odds(score, turn(team, throws_made, all_scored), target=target, win_by=win_by)
    assert actual == pytest.approx(expected, abs=0.01)


@pytest.mark.parametrize("pregame", [0.1, 0.5, 0.73])
def test_a_game_starts_at_the_pregame_odds(pregame):
    assert odds((0, 0), None, pregame=pregame, win_by=2) == pytest.approx(pregame, abs=1e-5)


def test_misses_and_dice_back_move_the_odds_without_a_score_change():
    before = odds((4, 4), turn(0))
    after_miss = odds((4, 4), turn(0, 1, False))
    turn_over = odds((4, 4), turn(1))
    assert before > after_miss > turn_over
    assert odds((3, 4), turn(0, 1, True)) > odds((3, 4), turn(0, 1, False))


def test_finished_and_extra_point_scores():
    assert odds((5, 3), turn(1)) == 1.0
    assert odds((3, 5), turn(1)) == 0.0
    assert odds((10, 10), None) == pytest.approx(0.5)
    assert odds((12, 11), turn(0), win_by=2) == pytest.approx(odds((5, 4), turn(0), win_by=2))


def past_throws(player, **outcomes):
    return [
        {"thrower_id": player, "outcome": outcome, "score_delta": [0, 1] if outcome == "fifa" else [0, 0]}
        for outcome, count in outcomes.items() for _ in range(count)
    ]


def test_a_better_thrower_up_next_is_worth_more():
    history = count_throws([*past_throws("a", point=60, miss=40), *past_throws("b", point=5, miss=95)])
    strong_next = team1_win_probability(
        teams=TEAMS, rules=GameRules(5, 1), history=history, this_game=NO_HISTORY, pregame=0.5, score=(4, 4),
        turn=Turn(0, 1, False, (("b", "a"), ("c", "d"))),
    )
    weak_next = odds((4, 4), turn(0, 1, False), history=history)
    assert strong_next > weak_next


def test_history_trusts_small_samples_less_and_ignores_saved_fifa_kicks():
    saved = {"thrower_id": "a", "outcome": "fifa", "score_delta": [0, 0]}
    history = count_throws([*past_throws("a", sink=1, fifa=1, self_sink=1), saved])
    assert group_rates(history).fifa_conceded == pytest.approx((1 + 3) / 104)
    assert group_rates(history).self_sink == pytest.approx((1 + 1) / 104)
    group = group_rates(NO_HISTORY)
    assert 0.2 < player_rates("a", group, history, NO_HISTORY).hit < 0.25
    always_scores = count_throws(past_throws("a", point=5000))
    assert player_rates("a", group, always_scores, NO_HISTORY).hit <= 0.95


def test_recorded_throws_pull_the_odds_away_from_the_pregame_guess():
    strong_blue = count_throws([
        *past_throws("a", point=40, miss=60), *past_throws("b", point=40, miss=60),
        *past_throws("c", point=10, miss=90), *past_throws("d", point=10, miss=90),
    ])
    assert odds((0, 0), None, pregame=0.5, history=strong_blue) > 0.7
    hot_game = count_throws(past_throws("a", point=8))
    assert odds((2, 2), turn(0), this_game=hot_game) > odds((2, 2), turn(0))


def throw(number, thrower, outcome, delta, at=START):
    return {
        "id": f"e{number}", "kind": "observation", "sequence": number, "thrower_id": thrower,
        "outcome": outcome, "score_delta": delta, "recorded_at": (at + timedelta(minutes=number)).isoformat(),
    }


def finished_match(match_id="m1", created_at=START, **changes):
    return {
        **ROW_TEAMS, "id": match_id, "created_at": created_at.isoformat(), "status": "completed",
        "score": [2, 0], "rules_snapshot": {"target_score": 2, "win_by": 1},
        "projection": {"termination_reason": "target_reached"}, **changes,
    }


def game_events(at=START):
    return [
        throw(1, "a", "miss", [0, 0], at), throw(2, "b", "point", [1, 0], at),
        throw(3, "c", "miss", [0, 0], at), throw(4, "d", "miss", [0, 0], at), throw(5, "a", "sink", [1, 0], at),
    ]


class FakeDatabase:
    def __init__(self, matches, events):
        self.tables = {
            "dice_live_matches": matches,
            "dice_live_events": [
                {"match_id": match_id, "event": event} for match_id, items in events.items() for event in items
            ],
        }
        self.reads = 0

    def table(self, name):
        self.rows = self.tables[name]
        return self

    def lt(self, column, value):
        self.rows = [row for row in self.rows if row[column] < value]
        return self

    def in_(self, column, values):
        self.rows = [row for row in self.rows if row[column] in values]
        return self

    def range(self, first, last):
        self.rows = self.rows[first:last + 1]
        return self

    def select(self, *_args, **_kwargs):
        return self

    eq = is_ = order = limit = select

    def execute(self):
        self.reads += 1
        return SimpleNamespace(data=self.rows)


def test_live_odds_follow_the_recorded_turn_and_stop_when_the_game_is_over():
    row = finished_match(status="active", score=[1, 0])
    probability = current_win_probability(row, game_events()[:3], NO_HISTORY, 0.5)
    assert probability == pytest.approx(
        odds((1, 0), turn(1, 1, False), target=2, this_game=count_throws(game_events()[:3]))
    )
    assert current_win_probability({**row, "status": "completed"}, game_events(), NO_HISTORY, 0.5) is None


def test_a_game_is_scored_on_every_throw_before_it_was_decided():
    errors = score_game(read_fully_recorded_game(finished_match(), game_events()), NO_HISTORY)
    assert errors.throws == 4
    assert 0 < errors.score_only < 0.25
    assert 0 < errors.throw_by_throw < 0.25


def test_games_with_missing_throws_are_left_out():
    only_points = [throw(index, "ab"[index % 2], "point", [1, 0]) for index in range(1, 6)]
    assert read_fully_recorded_game(finished_match(score=[5, 0]), only_points) is None
    skipped_misses = [
        throw(1, "a", "point", [1, 0]), throw(2, "c", "miss", [0, 0]), throw(3, "a", "point", [1, 0]),
        throw(4, "a", "point", [1, 0]), throw(5, "c", "point", [0, 1]), throw(6, "b", "point", [1, 0]),
    ]
    assert read_fully_recorded_game(finished_match(score=[4, 1]), skipped_misses) is None
    assert read_fully_recorded_game(finished_match(score=[2, 1]), game_events()) is None
    assert read_fully_recorded_game(finished_match(projection={"termination_reason": "off_roof"}), game_events()) is None
    assert read_fully_recorded_game(finished_match(score=[0, 0]), []) is None


def test_player_rates_only_use_games_that_finished_before_this_one_started():
    next_day = START + timedelta(days=1)
    earlier = read_fully_recorded_game(finished_match(), game_events())
    assert "a" in history_before([earlier], next_day).throws
    assert history_before([earlier], START + timedelta(minutes=3)).throws == Counter()


def test_live_player_rates_are_read_once_per_game():
    database = FakeDatabase([finished_match()], {"m1": game_events()})
    next_day = (START + timedelta(days=1)).isoformat()
    history = throw_history_for_match(database, "m2", next_day)
    reads = database.reads
    assert set(history.throws) == {"a", "b", "c", "d"}
    assert throw_history_for_match(database, "m2", next_day) is history
    assert database.reads == reads


def test_report_covers_every_fully_recorded_game():
    next_day = START + timedelta(days=1)
    matches = [finished_match("m2", next_day), finished_match("m1"), finished_match("m3", score=[2, 1])]
    events = {"m1": game_events(), "m2": game_events(next_day), "m3": game_events()}
    report = compare_live_odds(FakeDatabase(matches, events))
    assert (report["finished_games"], report["games"], report["throws"]) == (3, 2, 8)
    assert report["verdict"] == "insufficient_data"


def test_the_new_odds_need_enough_games_and_a_clear_lead():
    clear_lead = [GameErrors(10, 0.22 + index % 2 / 100, 0.18) for index in range(40)]
    noisy_lead = [GameErrors(10, 0.2, 0.0 if index % 2 else 0.39) for index in range(40)]
    assert build_report(39, clear_lead[:39])["verdict"] == "insufficient_data"
    assert build_report(40, clear_lead)["verdict"] == "better"
    assert build_report(40, noisy_lead)["verdict"] == "too_close"
    clear_loss = [GameErrors(10, 0.18, 0.22 + index % 2 / 100) for index in range(40)]
    assert build_report(40, clear_loss)["verdict"] == "worse"
    assert build_report(0, [])["games"] == 0
