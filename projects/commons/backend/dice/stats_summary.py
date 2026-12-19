"""Server-derived Dice statistics summary and live referee UI hints.

Keeps streak/recorded-stats aggregation and live event-chain traversal on the
server so clients do not download full game histories or duplicate projector
logic.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from dice.live_projector import effective_event_roots
from dice.schemas import DiceGame


def _game_order_key(game: DiceGame) -> tuple[str, str, str]:
    played = game.played_at.isoformat() if game.played_at else ""
    created = game.created_at.isoformat() if game.created_at else ""
    return (played, created, str(game.id))


def compute_stats_summary(games: Sequence[DiceGame]) -> dict[str, Any]:
    ordered = sorted(games, key=_game_order_key)

    streak_state: dict[str, dict[str, Any]] = {}
    for game in ordered:
        if not game.ranked:
            continue
        for player in game.players:
            entry = streak_state.setdefault(
                player.user_id,
                {
                    "user_id": player.user_id,
                    "display_name": player.display_name,
                    "avatar_url": player.avatar_url,
                    "current_streak": 0,
                    "best_streak": 0,
                    "current_game_ids": [],
                    "best_game_ids": [],
                },
            )
            entry["display_name"] = player.display_name or entry["display_name"]
            if player.avatar_url:
                entry["avatar_url"] = player.avatar_url
            if player.team == game.winner_team:
                entry["current_streak"] += 1
                entry["current_game_ids"].append(game.id)
                if entry["current_streak"] > entry["best_streak"]:
                    entry["best_streak"] = entry["current_streak"]
                    entry["best_game_ids"] = list(entry["current_game_ids"])
            else:
                entry["current_streak"] = 0
                entry["current_game_ids"] = []

    active_streaks = [
        {
            "user_id": row["user_id"],
            "display_name": row["display_name"],
            "avatar_url": row["avatar_url"],
            "current_streak": row["current_streak"],
            "best_streak": row["best_streak"],
            "game_ids": row["current_game_ids"],
        }
        for row in streak_state.values()
        if row["current_streak"] >= 2
    ]
    active_streaks.sort(key=lambda item: (-item["current_streak"], -item["best_streak"], item["display_name"].lower()))

    best_streaks = [
        {
            "user_id": row["user_id"],
            "display_name": row["display_name"],
            "avatar_url": row["avatar_url"],
            "current_streak": row["current_streak"],
            "best_streak": row["best_streak"],
            "game_ids": row["best_game_ids"],
        }
        for row in streak_state.values()
        if row["best_streak"] >= 2
    ]
    best_streaks.sort(key=lambda item: (-item["best_streak"], -item["current_streak"], item["display_name"].lower()))

    recorded_totals: dict[str, dict[str, Any]] = {}
    for game in ordered:
        snapshot = game.recorded_stats
        if not isinstance(snapshot, dict):
            continue
        players_map = snapshot.get("players")
        if not isinstance(players_map, dict):
            continue
        roster = {p.user_id: p for p in game.players}
        for user_id, stats in players_map.items():
            if not isinstance(stats, dict):
                continue
            profile = roster.get(user_id)
            row = recorded_totals.setdefault(
                user_id,
                {
                    "user_id": user_id,
                    "display_name": profile.display_name if profile else "Player",
                    "avatar_url": profile.avatar_url if profile else None,
                    "games": 0,
                    "throws": 0,
                    "table_hits": 0,
                    "points": 0,
                    "sinks": 0,
                    "self_sinks": 0,
                    "catches": 0,
                    "fifa_goals": 0,
                    "fifa_saves": 0,
                },
            )
            if profile:
                row["display_name"] = profile.display_name
                if profile.avatar_url:
                    row["avatar_url"] = profile.avatar_url
            row["games"] += 1
            outcomes = stats.get("outcomes") if isinstance(stats.get("outcomes"), dict) else {}
            points = int(outcomes.get("point", 0) or 0)
            sinks = int(outcomes.get("sink", 0) or 0)
            self_sinks = int(outcomes.get("self_sink", 0) or 0)
            caught = int(outcomes.get("caught", 0) or 0)
            misses = int(outcomes.get("miss", 0) or 0)
            fifa = int(outcomes.get("fifa", 0) or 0)
            invalids = int(outcomes.get("invalid", 0) or 0)
            throws = int(stats.get("throws", 0) or 0) or (
                points + sinks + self_sinks + caught + misses + fifa + invalids
            )
            row["throws"] += throws
            row["points"] += points
            row["sinks"] += sinks
            row["self_sinks"] += self_sinks
            row["table_hits"] += points + sinks + caught
            row["catches"] += int(stats.get("table_catches", stats.get("catches", 0)) or 0)
            row["fifa_goals"] += int(stats.get("fifa_goals", 0) or 0)
            row["fifa_saves"] += int(stats.get("fifa_saves", 0) or 0)

    recorded_leaders = []
    for row in recorded_totals.values():
        throws = row["throws"]
        row["table_hit_rate"] = round((row["table_hits"] / throws) * 100, 1) if throws > 0 else 0.0
        recorded_leaders.append(row)
    recorded_leaders.sort(key=lambda item: (-item["points"], -item["table_hits"], -item["throws"], item["display_name"].lower()))

    return {
        "total_games": len(ordered),
        "active_streaks": active_streaks,
        "best_streaks": best_streaks,
        "recorded_leaders": recorded_leaders,
    }


def _team_for_player(teams: dict[str, list[str]], player_id: str | None) -> str | None:
    if not player_id:
        return None
    for team_id, members in teams.items():
        if player_id in members:
            return team_id
    return None


def _next_turn(
    team_order: list[str],
    teams: dict[str, list[str]],
    active_events: Sequence[dict[str, Any]],
    retossed_event_ids: set[str],
) -> dict[str, Any]:
    unknown = {"thrower_id": None, "dice_back": False}
    if len(team_order) != 2 or not all(teams.get(team) for team in team_order):
        return unknown

    throws: list[dict[str, Any]] = []
    score_was_set = False
    for event in active_events:
        if event.get("kind") == "score_checkpoint":
            throws = []
            score_was_set = True
        elif event.get("kind") == "observation" and event.get("id") not in retossed_event_ids:
            throws.append(event)
    if not throws:
        return unknown if score_was_set else {"thrower_id": teams[team_order[0]][0], "dice_back": False}

    throwing_team = None
    turn_outcomes: list[str] = []
    last_thrower_by_team: dict[str, str] = {}
    for throw in throws:
        team = _team_for_player(teams, throw.get("thrower_id"))
        if team not in team_order:
            return unknown
        if team != throwing_team or len(turn_outcomes) == len(teams[team]):
            turn_outcomes = []
        throwing_team = team
        turn_outcomes.append(throw["outcome"])
        last_thrower_by_team[team] = throw["thrower_id"]

    turn_is_over = len(turn_outcomes) == len(teams[throwing_team])
    dice_back = turn_is_over and len(turn_outcomes) > 1 and all(
        outcome in {"point", "sink"} for outcome in turn_outcomes
    )
    next_team = throwing_team
    if turn_is_over and not dice_back:
        next_team = next(team for team in team_order if team != throwing_team)
    members = teams[next_team]
    last_thrower = last_thrower_by_team.get(next_team)
    next_index = (members.index(last_thrower) + 1) % len(members) if last_thrower else 0
    return {"thrower_id": members[next_index], "dice_back": dice_back}


def _score_by_event_id(
    active_events: Sequence[dict[str, Any]], retossed_event_ids: set[str]
) -> dict[str, list[int]]:
    score = [0, 0]
    scores: dict[str, list[int]] = {}
    for event in active_events:
        if event.get("kind") in {"score_checkpoint", "completion"}:
            score = list(event["score"])
        elif event.get("kind") == "observation" and event["id"] not in retossed_event_ids:
            score = [total + gained for total, gained in zip(score, event["score_delta"], strict=True)]
        else:
            continue
        scores[event["id"]] = score
    return scores


def compute_live_ui_hints(row: dict[str, Any], events: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Derive UI hints (turn suggestion, pending retoss, active log) from canonical events."""
    team_order: list[str] = list(row.get("team_order") or [])
    teams: dict[str, list[str]] = row.get("teams") or {}

    corrected_event_ids = sorted({
        event["target_event_id"]
        for event in events
        if event.get("kind") == "correction" and event.get("target_event_id")
    })
    effective_pairs = effective_event_roots(events)
    active_events = [active for _root, active in effective_pairs]

    retossed_event_ids = sorted({
        event["target_event_id"]
        for event in active_events
        if event.get("kind") == "retoss_decision" and event.get("target_event_id")
    })
    replayed_decision_ids = {
        event["replay_of"]
        for event in active_events
        if event.get("replay_of")
    }

    pending_retoss = None
    for event in reversed(active_events):
        if event.get("kind") == "retoss_decision" and event["id"] not in replayed_decision_ids:
            target = next((item for item in events if item.get("id") == event.get("target_event_id")), None)
            thrower_id = target.get("thrower_id") if target else None
            pending_retoss = {
                "event_id": event["id"],
                "sequence": event.get("sequence"),
                "target_event_id": event.get("target_event_id"),
                "thrower_id": thrower_id,
                "team_id": _team_for_player(teams, thrower_id),
            }
            break

    latest_score_checkpoint_sequence = None
    for event in reversed(active_events):
        if event.get("kind") == "score_checkpoint":
            latest_score_checkpoint_sequence = event.get("sequence")
            break

    latest_active_event_id = active_events[-1]["id"] if active_events else None

    turn = _next_turn(team_order, teams, active_events, set(retossed_event_ids))
    suggested_thrower_id = (pending_retoss or {}).get("thrower_id") or turn["thrower_id"]

    return {
        "suggested_thrower_id": suggested_thrower_id,
        "dice_back": turn["dice_back"] and not pending_retoss,
        "score_by_event_id": _score_by_event_id(active_events, set(retossed_event_ids)),
        "pending_retoss": pending_retoss,
        "corrected_event_ids": corrected_event_ids,
        "retossed_event_ids": retossed_event_ids,
        "latest_active_event_id": latest_active_event_id,
        "latest_score_checkpoint_sequence": latest_score_checkpoint_sequence,
        "active_events": active_events,
    }
