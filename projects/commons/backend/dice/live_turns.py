from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

TURN_WINNING_OUTCOMES = frozenset({"point", "sink"})


@dataclass(frozen=True, slots=True)
class Turn:
    team: int
    throws_made: int
    all_scored: bool
    throwing_orders: tuple[tuple[str, ...], tuple[str, ...]]
    dice_back: bool = False

    @property
    def thrower_id(self) -> str:
        return self.throwing_orders[self.team][self.throws_made]


def _starting_with(members: Sequence[str], index: int) -> tuple[str, ...]:
    start = index % len(members)
    return (*members[start:], *members[:start])


def without_retossed_throws(active_events: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    retossed_ids = {
        event["target_event_id"] for event in active_events
        if event.get("kind") == "retoss_decision" and event.get("target_event_id")
    }
    return [event for event in active_events if event["id"] not in retossed_ids]


def read_turn(
    team_order: Sequence[str],
    teams: Mapping[str, Sequence[str]],
    counted_events: Sequence[Mapping[str, Any]],
    *,
    scoring_version: int = 1,
) -> Turn | None:
    if len(team_order) != 2 or not all(teams.get(team) for team in team_order):
        return None

    restart = None
    throws: list[Mapping[str, Any]] = []
    for event in counted_events:
        if event.get("kind") == "score_checkpoint":
            throws = []
            restart = event if event.get("extended_target") else None
        elif event.get("kind") == "observation":
            throws.append(event)
    if not throws:
        if restart:
            return Turn(
                team=1 if restart["score"][0] > restart["score"][1] else 0,
                throws_made=0,
                all_scored=True,
                throwing_orders=(tuple(teams[team_order[0]]), tuple(teams[team_order[1]])),
            )
        return None

    rosters = [teams[team] for team in team_order]
    throwing_team = -1
    outcomes: list[str] = []
    next_indexes = [0, 0]
    for throw in throws:
        thrower_id = throw.get("thrower_id")
        team = next((index for index, members in enumerate(rosters) if thrower_id in members), None)
        if team is None:
            return None
        if scoring_version == 2 and team == throwing_team and len(rosters[team]) == 2:
            if len(outcomes) == 1 and rosters[team][next_indexes[team] - 1] == thrower_id:
                continue
            if len(outcomes) == 2 and not all(outcome in TURN_WINNING_OUTCOMES for outcome in outcomes):
                continue
        if team != throwing_team or len(outcomes) == len(rosters[team]):
            outcomes = []
        throwing_team = team
        outcomes.append(throw["outcome"])
        next_indexes[team] = rosters[team].index(thrower_id) + 1

    throws_made = len(outcomes)
    all_scored = all(outcome in TURN_WINNING_OUTCOMES for outcome in outcomes)
    if throws_made < len(rosters[throwing_team]):
        next_indexes[throwing_team] -= throws_made
        team, dice_back = throwing_team, False
    else:
        dice_back = throws_made > 1 and all_scored
        team = throwing_team if dice_back else 1 - throwing_team
        throws_made, all_scored = 0, True
    return Turn(
        team=team,
        throws_made=throws_made,
        all_scored=all_scored,
        throwing_orders=(
            _starting_with(rosters[0], next_indexes[0]),
            _starting_with(rosters[1], next_indexes[1]),
        ),
        dice_back=dice_back,
    )
