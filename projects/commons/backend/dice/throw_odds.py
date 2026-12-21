from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from functools import lru_cache
from math import exp, log
from typing import Any

from dice.live_projector import effective_event_roots
from dice.live_types import self_sink_points
from dice.live_turns import TURN_WINNING_OUTCOMES, Turn, read_turn, without_retossed_throws

MODEL_ID = "throw-by-throw"
MODEL_VERSION = "1.0.0"
PRIOR_THROWS = 100
PRIOR_HIT_RATE = 0.2
PRIOR_SELF_SINK_RATE = 0.01
PRIOR_FIFA_CONCEDED_RATE = 0.03
PLAYER_PRIOR_THROWS = 40
MAX_TARGET_SCORE = 50
MAX_WIN_BY = 10
MAX_SKILL_SHIFT = 5.0
MINIMUM_MISS_RATE = 0.01

Slot = tuple[int, int, bool]
Table = dict[tuple[int, int, Slot], float]


@dataclass(frozen=True, slots=True)
class ThrowRates:
    hit: float
    self_sink: float
    fifa_conceded: float


@dataclass(frozen=True, slots=True)
class ThrowCounts:
    throws: Counter[str]
    hits: Counter[str]
    self_sinks: int
    fifa_conceded: int


@dataclass(frozen=True, slots=True)
class GameRules:
    target_score: int
    win_by: int
    scoring_version: int = 1

    def won(self, score: int, opponent: int) -> bool:
        return score >= self.target_score and score - opponent >= self.win_by


def count_throws(recorded_throws: Iterable[Mapping[str, Any]]) -> ThrowCounts:
    throws: Counter[str] = Counter()
    hits: Counter[str] = Counter()
    self_sinks = 0
    fifa_conceded = 0
    for throw in recorded_throws:
        throws[throw["thrower_id"]] += 1
        hits[throw["thrower_id"]] += throw["outcome"] in TURN_WINNING_OUTCOMES
        self_sinks += throw["outcome"] == "self_sink"
        fifa_conceded += throw["outcome"] == "fifa" and any(throw["score_delta"])
    return ThrowCounts(throws, hits, self_sinks, fifa_conceded)


def group_rates(history: ThrowCounts) -> ThrowRates:
    total = history.throws.total() + PRIOR_THROWS
    return ThrowRates(
        hit=(history.hits.total() + PRIOR_HIT_RATE * PRIOR_THROWS) / total,
        self_sink=(history.self_sinks + PRIOR_SELF_SINK_RATE * PRIOR_THROWS) / total,
        fifa_conceded=(history.fifa_conceded + PRIOR_FIFA_CONCEDED_RATE * PRIOR_THROWS) / total,
    )


def player_rates(
    player_id: str, starting_rates: ThrowRates, history: ThrowCounts, this_game: ThrowCounts
) -> ThrowRates:
    hits = history.hits[player_id] + this_game.hits[player_id]
    throws = history.throws[player_id] + this_game.throws[player_id]
    available = 1 - starting_rates.self_sink - starting_rates.fifa_conceded
    hit = (hits + PLAYER_PRIOR_THROWS * starting_rates.hit) / (throws + PLAYER_PRIOR_THROWS)
    return replace(starting_rates, hit=min(hit, available - MINIMUM_MISS_RATE))


def _shift_hit_rate(rates: ThrowRates, shift: float) -> ThrowRates:
    available = 1 - rates.self_sink - rates.fifa_conceded
    share = min(max(rates.hit / available, 1e-6), 1 - 1e-6)
    shifted = 1 / (1 + exp(-(log(share / (1 - share)) + shift)))
    return ThrowRates(available * shifted, rates.self_sink, rates.fifa_conceded)


@lru_cache(maxsize=256)
def _solve(lineups: tuple[tuple[ThrowRates, ...], tuple[ThrowRates, ...]], rules: GameRules) -> Table:
    penalty = self_sink_points(rules.scoring_version)
    level_point = rules.target_score - 1
    sizes = [len(lineup) for lineup in lineups]
    miss_cycle: list[Slot] = [
        (team, made, made == 0) for team in (0, 1) for made in range(sizes[team])
    ]
    unbroken_slots: list[Slot] = [
        (team, made, True) for team in (0, 1) for made in reversed(range(1, sizes[team]))
    ]
    table: Table = {}

    def after(slot: Slot, hit: bool) -> Slot:
        team, made, all_scored = slot
        if made + 1 < sizes[team]:
            return team, made + 1, all_scored and hit
        dice_back = hit and all_scored and sizes[team] > 1
        return (team if dice_back else 1 - team), 0, True

    def value(left: int, right: int, slot: Slot) -> float:
        if rules.won(left, right):
            return 1.0
        if rules.won(right, left):
            return 0.0
        return table.get((*_past_target(left, right, rules), slot), 0.5)

    def scoring_value(left: int, right: int, slot: Slot) -> tuple[float, float]:
        rates = lineups[slot[0]][slot[1]]
        gain = (1, 0) if slot[0] == 0 else (0, 1)
        miss = after(slot, False)
        expected = (
            rates.hit * value(left + gain[0], right + gain[1], after(slot, True))
            + rates.self_sink * value(left + penalty * gain[1], right + penalty * gain[0], miss)
            + rates.fifa_conceded * value(left + gain[1], right + gain[0], miss)
        )
        return expected, 1 - rates.hit - rates.self_sink - rates.fifa_conceded

    def solve_score(left: int, right: int) -> float:
        steps = [scoring_value(left, right, slot) for slot in miss_cycle]
        constant, carry = 0.0, 1.0
        for expected, missed in steps:
            constant += carry * expected
            carry *= missed
        following = constant / (1 - carry)
        change = abs(following - value(left, right, miss_cycle[0]))
        for slot, (expected, missed) in zip(reversed(miss_cycle), reversed(steps), strict=True):
            following = expected + missed * following
            table[left, right, slot] = following
        for slot in unbroken_slots:
            expected, missed = scoring_value(left, right, slot)
            table[left, right, slot] = expected + missed * value(left, right, after(slot, False))
        return change

    deuce = [
        (level_point + max(lead, 0), level_point + max(-lead, 0))
        for lead in range(1 - rules.win_by, rules.win_by)
    ]
    while max([solve_score(left, right) for left, right in deuce]) > 1e-10:
        pass

    reachable = range(rules.target_score + rules.win_by)
    below_deuce = [
        (left, right) for left in reachable for right in reachable
        if min(left, right) < level_point
        and not rules.won(left, right) and not rules.won(right, left)
    ]
    for left, right in sorted(below_deuce, key=sum, reverse=True):
        solve_score(left, right)
    return table


def _past_target(left: int, right: int, rules: GameRules) -> tuple[int, int]:
    excess = max(0, min(left, right) - (rules.target_score - 1))
    return left - excess, right - excess


def _fresh_turn_probability(table: Table, rules: GameRules, left: int, right: int) -> float:
    score = _past_target(left, right, rules)
    return (table[(*score, (0, 0, True))] + table[(*score, (1, 0, True))]) / 2


@lru_cache(maxsize=256)
def _starting_rates(
    group: ThrowRates, team_sizes: tuple[int, int], rules: GameRules, pregame: float
) -> tuple[ThrowRates, ThrowRates]:
    low, high = -MAX_SKILL_SHIFT, MAX_SKILL_SHIFT
    for _ in range(24):
        middle = (low + high) / 2
        table = _solve((
            (_shift_hit_rate(group, middle),) * team_sizes[0],
            (_shift_hit_rate(group, -middle),) * team_sizes[1],
        ), rules)
        if _fresh_turn_probability(table, rules, 0, 0) < pregame:
            low = middle
        else:
            high = middle
    shift = (low + high) / 2
    return _shift_hit_rate(group, shift), _shift_hit_rate(group, -shift)


def team1_win_probability(
    *,
    teams: tuple[Sequence[str], Sequence[str]],
    rules: GameRules,
    history: ThrowCounts,
    this_game: ThrowCounts,
    pregame: float,
    score: Sequence[int],
    turn: Turn | None,
) -> float | None:
    if rules.target_score > MAX_TARGET_SCORE or rules.win_by > MAX_WIN_BY:
        return None
    left, right = score
    if rules.won(left, right):
        return 1.0
    if rules.won(right, left):
        return 0.0
    starting_rates = _starting_rates(
        group_rates(history), (len(teams[0]), len(teams[1])), rules, pregame
    )
    orders = turn.throwing_orders if turn else teams
    table = _solve(tuple(
        tuple(player_rates(player, team_rates, history, this_game) for player in order)
        for order, team_rates in zip(orders, starting_rates, strict=True)
    ), rules)
    if turn is None:
        return _fresh_turn_probability(table, rules, left, right)
    slot = (turn.team, turn.throws_made, turn.all_scored)
    return table[(*_past_target(left, right, rules), slot)]


def current_win_probability(
    row: Mapping[str, Any], events: Sequence[dict[str, Any]], history: ThrowCounts, pregame: float
) -> float | None:
    if row.get("status") == "completed":
        return None
    counted_events = without_retossed_throws([active for _root, active in effective_event_roots(events)])
    throws = [event for event in counted_events if event["kind"] == "observation"]
    rules = row["rules_snapshot"]
    target = next(
        (event["extended_target"] for event in reversed(counted_events) if event.get("extended_target")),
        rules["target_score"],
    )
    return team1_win_probability(
        teams=tuple(row["teams"][team] for team in row["team_order"]),
        rules=GameRules(target, rules["win_by"], rules.get("scoring_version", 1)),
        history=history,
        this_game=count_throws(throws),
        pregame=pregame,
        score=row["score"],
        turn=read_turn(row["team_order"], row["teams"], counted_events, scoring_version=row.get("rules_snapshot", {}).get("scoring_version", 1)),
    )
