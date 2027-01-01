from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from functools import lru_cache
from math import sqrt
from statistics import mean, stdev
from typing import Any

from supabase import Client

from dice.live_pregame import pregame_probability
from dice.live_probability import LiveProbabilityInput, project_live_probability
from dice.live_turns import read_turn
from dice.throw_odds import GameRules, ThrowCounts, count_throws, team1_win_probability
from dice.throw_records import FullyRecordedGame, fully_recorded_games, history_before, load_finished_matches

MINIMUM_GAMES = 40

_score_only_probability = lru_cache(maxsize=4096)(project_live_probability)


@dataclass(frozen=True, slots=True)
class GameErrors:
    throws: int
    score_only: float
    throw_by_throw: float


def score_game(game: FullyRecordedGame, history: ThrowCounts) -> GameErrors | None:
    match = game.match
    rules = GameRules(match["rules_snapshot"]["target_score"], match["rules_snapshot"]["win_by"], match["rules_snapshot"].get("scoring_version", 1))
    pregame = pregame_probability(dict(match))[0]
    team1_won = match["score"][0] > match["score"][1]
    score = [0, 0]
    score_only: list[float] = []
    throw_by_throw: list[float] = []
    for count, throw in enumerate(game.throws, start=1):
        score = [total + gained for total, gained in zip(score, throw["score_delta"], strict=True)]
        if rules.won(*score) or rules.won(*reversed(score)):
            break
        by_throw = team1_win_probability(
            teams=tuple(match["teams"][team] for team in match["team_order"]),
            rules=rules,
            history=history,
            this_game=count_throws(game.throws[:count]),
            pregame=pregame,
            score=score,
            turn=read_turn(match["team_order"], match["teams"], game.throws[:count], scoring_version=match.get("rules_snapshot", {}).get("scoring_version", 1)),
        )
        if by_throw is None:
            return None
        by_score = _score_only_probability(LiveProbabilityInput(
            match_version=1, team1_score=score[0], team2_score=score[1],
            target_score=rules.target_score, win_by=rules.win_by,
            pregame_team1_probability=pregame,
        )).team1
        score_only.append((by_score - team1_won) ** 2)
        throw_by_throw.append((by_throw - team1_won) ** 2)
    if not throw_by_throw:
        return None
    return GameErrors(len(throw_by_throw), mean(score_only), mean(throw_by_throw))


def build_report(finished_games: int, scored: Sequence[GameErrors]) -> dict[str, Any]:
    improvements = [game.score_only - game.throw_by_throw for game in scored]
    improvement = mean(improvements) if improvements else None
    margin = 2 * stdev(improvements) / sqrt(len(improvements)) if len(improvements) > 1 else None
    if len(scored) < MINIMUM_GAMES:
        verdict = "insufficient_data"
    elif abs(improvement) <= margin:
        verdict = "too_close"
    else:
        verdict = "better" if improvement > 0 else "worse"
    return {
        "verdict": verdict,
        "finished_games": finished_games,
        "games": len(scored),
        "minimum_games": MINIMUM_GAMES,
        "throws": sum(game.throws for game in scored),
        "score_only_error": mean(game.score_only for game in scored) if scored else None,
        "throw_by_throw_error": mean(game.throw_by_throw for game in scored) if scored else None,
        "improvement": improvement,
        "improvement_margin": margin,
    }


def compare_live_odds(client: Client) -> dict[str, Any]:
    matches = load_finished_matches(client)
    games = fully_recorded_games(client, matches)
    errors = [score_game(game, history_before(games, game.started_at)) for game in games]
    return build_report(len(matches), [error for error in errors if error])
