from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from typing import Any

from supabase import Client

from dice.live_projector import effective_event_roots
from dice.live_turns import TURN_WINNING_OUTCOMES, read_turn, without_retossed_throws
from dice.throw_odds import ThrowCounts, count_throws

PAGE_SIZE = 1000
MATCHES_PER_EVENT_QUERY = 50
MINIMUM_TURN_ORDER_AGREEMENT = 0.85


@dataclass(frozen=True, slots=True)
class FullyRecordedGame:
    match: Mapping[str, Any]
    throws: tuple[dict[str, Any], ...]
    started_at: datetime
    finished_at: datetime


def _time(value: str | datetime) -> datetime:
    return value if isinstance(value, datetime) else datetime.fromisoformat(value.replace("Z", "+00:00"))


def _turn_order_agreement(match: Mapping[str, Any], throws: Sequence[dict[str, Any]]) -> float:
    if len(throws) < 2:
        return 0.0
    expected = [
        read_turn(match["team_order"], match["teams"], throws[:count], scoring_version=match.get("rules_snapshot", {}).get("scoring_version", 1))
        for count in range(1, len(throws))
    ]
    matching = sum(
        turn is not None and throw["thrower_id"] in turn.throwing_orders[turn.team][turn.throws_made:]
        for turn, throw in zip(expected, throws[1:], strict=True)
    )
    return matching / len(expected)


def read_fully_recorded_game(
    match: Mapping[str, Any], events: Sequence[dict[str, Any]]
) -> FullyRecordedGame | None:
    if match["status"] != "completed" or match["projection"].get("termination_reason") != "target_reached":
        return None
    active_events = [active for _root, active in effective_event_roots(events)]
    if any(event.get("extended_target") for event in active_events):
        return None
    throws = [event for event in without_retossed_throws(active_events) if event["kind"] == "observation"]
    recorded_score = [sum(points) for points in zip(*(throw["score_delta"] for throw in throws), strict=True)]
    if recorded_score != list(match["score"]):
        return None
    if all(throw["outcome"] in TURN_WINNING_OUTCOMES for throw in throws):
        return None
    if _turn_order_agreement(match, throws) < MINIMUM_TURN_ORDER_AGREEMENT:
        return None
    return FullyRecordedGame(
        match=match,
        throws=tuple(throws),
        started_at=_time(match["created_at"]),
        finished_at=max(_time(event["recorded_at"]) for event in events),
    )


def load_finished_matches(client: Client, created_before: str | None = None) -> list[dict[str, Any]]:
    query = client.table("dice_live_matches").select("*").eq("status", "completed").is_("deleted_at", "null")
    if created_before is not None:
        query = query.lt("created_at", created_before)
    return query.order("created_at", desc=True).limit(PAGE_SIZE).execute().data or []


def load_events(client: Client, match_ids: Sequence[str]) -> dict[str, list[dict[str, Any]]]:
    events: dict[str, list[dict[str, Any]]] = {match_id: [] for match_id in match_ids}
    for first in range(0, len(match_ids), MATCHES_PER_EVENT_QUERY):
        chunk = list(match_ids[first:first + MATCHES_PER_EVENT_QUERY])
        offset = 0
        while True:
            page = (
                client.table("dice_live_events").select("match_id, event").in_("match_id", chunk)
                .order("match_id").order("sequence").range(offset, offset + PAGE_SIZE - 1)
                .execute().data or []
            )
            for item in page:
                events[item["match_id"]].append(item["event"])
            if len(page) < PAGE_SIZE:
                break
            offset += PAGE_SIZE
    return events


def fully_recorded_games(client: Client, matches: Sequence[dict[str, Any]]) -> list[FullyRecordedGame]:
    events = load_events(client, [match["id"] for match in matches])
    games = [read_fully_recorded_game(match, events[match["id"]]) for match in matches]
    return [game for game in games if game]


def history_before(games: Sequence[FullyRecordedGame], started_at: datetime) -> ThrowCounts:
    return count_throws(
        throw for game in games if game.finished_at < started_at for throw in game.throws
    )


@lru_cache(maxsize=128)
def throw_history_for_match(client: Client, match_id: str, created_at: str) -> ThrowCounts:
    earlier = fully_recorded_games(client, load_finished_matches(client, created_at))
    return history_before(earlier, _time(created_at))
