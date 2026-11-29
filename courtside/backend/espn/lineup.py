"""Automatic daily lineup setting for ESPN Fantasy (v2).

The rule (a rival's spec, standing instructions — no per-day approval):
every rostered player who is *scheduled* that day starts. "Scheduled"
means the player's pro team has a game in that scoring period AND the
player is not ruled OUT (questionable / game-time-decision players
count as scheduled). Players with no game and OUT players belong on the
bench; benching them is correct and never a conflict.

A *conflict* is any day where a scheduled player has to sit: more
scheduled players than starting slots (``slot_overflow``), or a
position-eligibility jam (``eligibility_jam``). The best legal lineup
is still submitted — the lowest-value scheduled players sit, where
value is projected fantasy points under the ACCOUNT LEAGUE's own
scoring settings (ESPN's projected stat splits where available,
last-7-days form as fallback) — and every conflict is recorded in the
run log (see :func:`list_runs`) for the user to pull on demand. A caller
may inject its own per-player values instead (``values=``, see
:func:`plan_lineup`); a player it does not value keeps ESPN's.

Moves are lineup slot moves only (plus IR activation / parking when
needed for a legal lineup). Adds, drops, trades and waiver claims are
out of scope and have no code path here.

Every run — live, dry-run, or failed — is persisted to
``espn_lineup_runs`` with its plan, submitted moves, conflicts and
error. An ESPN auth failure (expired cookies) is recorded as an
``auth_error`` run carrying an ``auth`` conflict, and stops the run:
no retries, no hammering ESPN with dead cookies.

Runs target one scoring period (one day). A run with no target gets
the league's current scoring period; adhoc runs may name a ``scoring_period_id`` directly or a calendar ``date``
(YYYY-MM-DD), resolved against the league's scoring periods via the
pro-game schedule — ESPN allows setting future days' lineups in
advance, and runs are idempotent per (account, scoring period).

Schedule sources: the league payload's ``proGamesByScoringPeriod``
block is preferred when present, but it is not always there (in
preseason the payload carries no block at all). When it is absent the
runner falls back to ESPN's public scoreboard (see
``espn/scoreboard.py`` — no auth, canonical pro-team ids): scoring
period 1 anchors on the first regular-season date and periods
advance one per calendar day. Any period or playing set derived from
the fallback must pass the schedule gate (see :func:`_schedule_gate`)
against the candidate period's projected teams before anything
is planned, let alone submitted — on a poor match the run records a
clean error and submits nothing.

The gate's projected teams (P) come from the period-scoped roster
payload when it carries per-period projected splits, and from the
kona player feed filtered to the period when it does not (in
preseason ESPN publishes per-day projections in kona only — inside
roster payloads there are none). One exception, deliberately narrow:
when NO projection data exists anywhere for any candidate — roster
payloads and kona both checked, both empty — the gate has nothing to
check, so the period resolves by the deterministic formula alone
(firstScoringPeriod + days since the first regular-season date) and
the run records ``schedule.gate = "unverifiable_no_projection_data"``.
The gate exists to catch anchor misalignment; with zero published
projections it cannot, and a mislabeled future day self-heals
because every day is re-planned by its own run. The instant any
projection data exists for any candidate, the full gate applies and
this fallback is unreachable.
"""

from __future__ import annotations

import json
from collections import Counter
import math
from datetime import date as _date
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .espn_client import EspnAuthError, EspnError

_ET = ZoneInfo("America/New_York")

BENCH_SLOT = 12
IR_SLOT = 13

# Restrictive slots first: fill the scarcest positions before flex/UTIL.
SLOT_PRIORITY = [4, 0, 1, 2, 3, 5, 6, 11]
STARTING_SLOT_IDS = {0, 1, 2, 3, 4, 5, 6, 11}

# injuryStatus values that mean "ruled out". Anything else (ACTIVE,
# PROBABLE, QUESTIONABLE, DOUBTFUL, missing) counts as scheduled.
OUT_STATUSES = {"OUT", "INJURY_RESERVE"}

DEFAULT_LINEUP_SLOT_COUNTS = {
    0: 1, 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 11: 3, 12: 3, 13: 1,
}


# --- payload extraction --------------------------------------------------------


def _normalize_member_id(value) -> str:
    return str(value or "").strip().strip("{}").upper()


def find_member_team(payload: dict, swid: str) -> dict:
    """The team owned by the account's SWID (payload member id)."""
    wanted = _normalize_member_id(swid)
    for team in payload.get("teams") or []:
        if not isinstance(team, dict):
            continue
        owners = team.get("owners") or []
        if any(_normalize_member_id(o) == wanted and wanted for o in owners):
            return team
    raise ValueError(
        "could not find the account's team in the league payload "
        "(SWID does not own any team in this league)"
    )


def pro_teams_playing(payload: dict, scoring_period_id: int):
    """Set of pro team ids with a game in the scoring period.

    Reads the league payload's ``proGamesByScoringPeriod`` block.
    Returns None when the block is absent entirely — the caller must
    fail the run rather than guess who is scheduled.
    """
    block = payload.get("proGamesByScoringPeriod")
    if not isinstance(block, dict):
        return None
    games = block.get(str(scoring_period_id))
    if games is None:
        games = block.get(scoring_period_id)
    playing = set()
    for game in games or []:
        if not isinstance(game, dict):
            continue
        for key in ("homeProTeamId", "awayProTeamId", "proTeamId"):
            value = game.get(key)
            if isinstance(value, int):
                playing.add(value)
    return playing


def pro_team_tipoffs(payload: dict, scoring_period_id: int):
    """{pro team id: earliest tip-off datetime} for the period.

    Reads the same ``proGamesByScoringPeriod`` block as
    :func:`pro_teams_playing`; each game carries its tip-off as an
    epoch-ms ``date``. Returns None when the block is absent entirely
    (callers fall back to the scoreboard), and an empty dict when the
    block exists but publishes no dates — no lock information, which
    the caller treats as "nothing known to be locked" and leaves to
    the 409 retry safety net.
    """
    block = payload.get("proGamesByScoringPeriod")
    if not isinstance(block, dict):
        return None
    games = block.get(str(scoring_period_id))
    if games is None:
        games = block.get(scoring_period_id)
    tipoffs: dict[int, datetime] = {}
    for game in games or []:
        if not isinstance(game, dict):
            continue
        raw = game.get("date")
        if not isinstance(raw, (int, float)):
            continue
        moment = datetime.fromtimestamp(raw / 1000, tz=timezone.utc)
        for key in ("homeProTeamId", "awayProTeamId", "proTeamId"):
            value = game.get(key)
            if isinstance(value, int) and (
                value not in tipoffs or moment < tipoffs[value]
            ):
                tipoffs[value] = moment
    return tipoffs


def _period_date_map(payload: dict) -> dict:
    """{scoring_period_id: calendar date} from the pro-game schedule.

    A scoring period is one day; its date is the earliest tip-off in
    the period, converted to America/New_York (a 7pm ET game is already
    the next day in UTC, so the conversion matters). Periods with no
    games are absent — scoring periods advance one per calendar day, so
    game-less days resolve by offset from a dated anchor period.
    """
    block = payload.get("proGamesByScoringPeriod")
    mapping: dict[int, _date] = {}
    if not isinstance(block, dict):
        return mapping
    for key, games in block.items():
        try:
            period = int(key)
        except (TypeError, ValueError):
            continue
        dates = []
        for game in games or []:
            if not isinstance(game, dict):
                continue
            raw = game.get("date")
            if isinstance(raw, (int, float)):
                moment = datetime.fromtimestamp(raw / 1000, tz=timezone.utc)
                dates.append(moment.astimezone(_ET).date())
        if dates:
            mapping[period] = min(dates)
    return mapping


def resolve_scoring_period(
    payload: dict, date: str | None = None, scoring_period_id: int | None = None
) -> int:
    """Resolve a run target to a scoring period id.

    An explicit ``scoring_period_id`` wins. A ``date`` (YYYY-MM-DD) is
    resolved by day-offset from the earliest dated scoring period in
    the pro-game schedule. With neither, the league's current scoring
    period is the target (the no-argument trigger path).
    """
    if scoring_period_id is not None:
        return int(scoring_period_id)
    status = payload.get("status") or {}
    if date is None:
        current = status.get("currentScoringPeriod")
        if current is None:
            raise ValueError(
                "ESPN payload has no currentScoringPeriod; cannot tell "
                "which day to set the lineup for"
            )
        return int(current)
    try:
        target = _date.fromisoformat(date)
    except (TypeError, ValueError):
        raise ValueError(f"date must be YYYY-MM-DD, got {date!r}")
    mapping = _period_date_map(payload)
    if not mapping:
        raise ValueError(
            "ESPN payload has no dated pro games; cannot resolve a date "
            "to a scoring period"
        )
    anchor_period = min(mapping)
    resolved = anchor_period + (target - mapping[anchor_period]).days
    first = status.get("firstScoringPeriod")
    if resolved < 1 or (first is not None and resolved < int(first)):
        raise ValueError(
            f"date {date} falls before the season's first scoring period"
        )
    return resolved


# --- schedule fallback: the public scoreboard ----------------------------------
#
# Used only when the league payload has no proGamesByScoringPeriod
# block. ``scoreboard`` is duck-typed (espn.scoreboard.ScoreboardClient):
# teams_on(date) -> set[int] and first_regular_season_date(start, end)
# -> date | None. Nothing in this section runs when the block is
# present or when no scoreboard was injected. The gate's projected
# teams come from the roster payload, or from the kona player feed
# when the payload publishes no per-period projections (see
# _gate_projected_teams).

# A derived period/slate is trusted only when the intersection covers
# at least this share of BOTH the scoreboard set and the projected set.
GATE_MIN_OVERLAP = 0.8


def _first_scoring_period(payload: dict) -> int:
    first = (payload.get("status") or {}).get("firstScoringPeriod")
    if isinstance(first, int) and first >= 1:
        return first
    return 1


def _scoreboard_window(season) -> tuple[_date, _date]:
    """Fetch window for finding the season's first regular-season date.

    A fantasy ``season`` is the ending year (2027 = the 2026-27
    season), so its games start in the fall of season - 1. Oct 1 to
    Nov 30 covers any plausible NBA opening date, plus room for the
    calibration neighbours around it.
    """
    year = int(season) - 1
    return _date(year, 10, 1), _date(year, 11, 30)


def _entry_player(entry: dict) -> dict:
    """The player dict of a roster or kona entry ({} when absent).

    Roster entries nest it under ``playerPoolEntry.player``; kona
    player-feed entries carry it at top level as ``player``.
    """
    pool = entry.get("playerPoolEntry")
    if isinstance(pool, dict) and isinstance(pool.get("player"), dict):
        return pool["player"]
    player = entry.get("player")
    return player if isinstance(player, dict) else {}


def _projected_teams_from_entries(entries, scoring_period_id: int) -> set:
    """Pro teams with at least one player projected for the period.

    A player counts when his stat splits carry a projected entry
    (statSourceId 1) whose scoringPeriodId is the target period — the
    same test :func:`player_value` uses for its day projection.
    """
    teams = set()
    for entry in entries or []:
        if not isinstance(entry, dict):
            continue
        player = _entry_player(entry)
        pro_team = player.get("proTeamId")
        if not isinstance(pro_team, int):
            continue
        for stat in player.get("stats") or []:
            if (
                isinstance(stat, dict)
                and stat.get("statSourceId") == 1
                and stat.get("scoringPeriodId") == scoring_period_id
            ):
                teams.add(pro_team)
                break
    return teams


def _projected_teams(payload: dict, scoring_period_id: int) -> set:
    """Projected teams from a league payload: every roster counts,
    not just the member's team — the wider the pool, the sharper the
    gate's signal."""
    entries = []
    for team in payload.get("teams") or []:
        if not isinstance(team, dict):
            continue
        entries.extend(((team.get("roster") or {}).get("entries")) or [])
    return _projected_teams_from_entries(entries, scoring_period_id)


def _kona_projected_teams(client, scoring_period_id: int):
    """(teams, note): projected teams from the kona player feed.

    ``note`` is None when the feed answered (the team set may still
    be empty — that is a completed check); a string when the check
    could not be completed (the client has no period fetch, or ESPN
    errored), which callers must NOT treat as "checked, empty".
    Auth failures propagate: dead cookies stop the run.
    """
    getter = getattr(client, "get_league_players_for_period", None)
    if getter is None:
        return set(), "kona_unavailable"
    try:
        entries = getter(scoring_period_id)
    except EspnAuthError:
        raise
    except EspnError as e:
        return set(), f"kona_error: {e}"
    return _projected_teams_from_entries(entries, scoring_period_id), None


def _gate_projected_teams(client, scoped_payload, scoring_period_id, kona_cache):
    """(teams, p_source, kona_note): the gate's P for one period.

    The period-scoped roster payload is the first source. When it
    yields no per-period projected splits for the period — the
    preseason reality, where ESPN publishes per-day projections only
    in the kona feed — P is computed from kona filtered to the
    period instead. ``p_source`` is "roster", "kona", or "none"
    (checked everywhere, nothing published); ``kona_note`` carries
    why a kona check could not be completed, else None. Kona answers
    are memoised in ``kona_cache`` ({period: (teams, note)}) so a
    multi-candidate calibration fetches each period at most once.
    """
    roster_teams = _projected_teams(scoped_payload, scoring_period_id)
    if roster_teams:
        return roster_teams, "roster", None
    if scoring_period_id in kona_cache:
        teams, note = kona_cache[scoring_period_id]
    else:
        teams, note = _kona_projected_teams(client, scoring_period_id)
        kona_cache[scoring_period_id] = (teams, note)
    if teams:
        return teams, "kona", note
    return set(), "none", note


def _schedule_gate(scoreboard_teams, projected_teams):
    """The consistency gate for scoreboard-derived schedule facts.

    Compares S (the pro teams the public scoreboard says play on the
    target date) with P (the pro teams the period-scoped fantasy
    payload projects for the candidate period):

    - both empty: a consistent no-games day — pass;
    - exactly one side empty: fail;
    - otherwise pass iff the intersection covers at least
      GATE_MIN_OVERLAP of BOTH sets. The correct period projects
      (almost) exactly the teams playing that day; a period off by
      one projects a neighbouring slate, which shares only a
      fraction of the teams, so both coverages collapse.

    Returns (passed, detail); the detail is recorded on the run.
    """
    S = set(scoreboard_teams or set())
    P = set(projected_teams or set())
    detail = {
        "scoreboard_teams": sorted(S),
        "projected_teams": sorted(P),
        "overlap": len(S & P),
    }
    if not S and not P:
        detail["verdict"] = "no games and no projections: consistent off day"
        return True, detail
    if not S or not P:
        detail["verdict"] = "exactly one side is empty"
        return False, detail
    inter = len(S & P)
    detail["scoreboard_coverage"] = round(inter / len(S), 3)
    detail["projection_coverage"] = round(inter / len(P), 3)
    passed = (
        inter / len(S) >= GATE_MIN_OVERLAP
        and inter / len(P) >= GATE_MIN_OVERLAP
    )
    detail["verdict"] = "match" if passed else "poor overlap"
    return passed, detail


def _resolve_period_via_scoreboard(
    client, base, season, target_date, scoreboard
):
    """Resolve a calendar date to a scoring period WITHOUT the block.

    Anchor: scoring period ``first`` (the payload's
    firstScoringPeriod, default 1) falls on the first regular-season
    date D0 from the public scoreboard, and periods advance one per
    calendar day, so the anchor candidate is
    ``first + (target_date - D0).days``. The anchor is then
    calibrated: candidates are tried in the fixed order
    0, -1, +1, -2, +2, -3, +3 around it, and the first whose
    period-scoped payload passes the schedule gate against the
    target date's scoreboard slate wins.

    Formula-only fallback: when every candidate was actually checked
    (roster payload AND kona feed) and no projection data exists for
    any of them — ESPN has published no per-day projections yet, a
    preseason reality — the gate has nothing to verify against, so
    the anchor (the deterministic formula's answer) is used with
    ``gate = "unverifiable_no_projection_data"`` recorded. If any
    candidate produced projections and none passed, or any check
    could not be completed, this is unreachable and the run fails.

    Returns (period, scoped_payload, playing_teams, schedule_info).
    Raises ValueError when no candidate passes — nothing is planned
    or submitted on an unverified period. The error message carries
    the per-candidate gate diagnostics as JSON, so the recorded
    error run shows the actual numbers, not just a summary.
    """
    start, end = _scoreboard_window(season)
    d0 = scoreboard.first_regular_season_date(start, end)
    if d0 is None:
        raise ValueError(
            "ESPN scoreboard has no regular-season games in the "
            "season-start window; cannot resolve a date to a scoring period"
        )
    first = _first_scoring_period(base)
    if target_date < d0:
        raise ValueError("date falls before the season's first scoring period")
    anchor = first + (target_date - d0).days
    playing = scoreboard.teams_on(target_date)
    kona_cache: dict = {}
    tried = []
    anchor_scoped = None
    any_projected = False
    checks_complete = True
    for offset in (0, -1, 1, -2, 2, -3, 3):
        candidate = anchor + offset
        if candidate < first:
            continue
        scoped = (
            client.get_league(
                ["mSettings", "mTeam", "mRoster"],
                scoring_period_id=candidate,
            )
            or {}
        )
        if offset == 0:
            anchor_scoped = scoped
        projected, p_source, kona_note = _gate_projected_teams(
            client, scoped, candidate, kona_cache
        )
        if projected:
            any_projected = True
        if p_source == "none" and kona_note is not None:
            # This candidate's kona check never completed, so "no
            # projections anywhere" is not established for it.
            checks_complete = False
        passed, detail = _schedule_gate(playing, projected)
        detail["p_source"] = p_source
        attempt = {
            "period": candidate,
            "passed": passed,
            "scoreboard_count": len(playing),
            "projected_count": len(projected),
            "overlap": detail["overlap"],
            "p_source": p_source,
        }
        if kona_note is not None:
            attempt["p_note"] = kona_note
        tried.append(attempt)
        if passed:
            info = {
                "source": "scoreboard",
                "target_date": target_date.isoformat(),
                "season_start_date": d0.isoformat(),
                "anchor_period": anchor,
                "candidate_offset": offset,
                "candidates_tried": tried,
                "gate": detail,
            }
            return candidate, scoped, playing, info
    if anchor_scoped is not None and not any_projected and checks_complete:
        # No projection data exists anywhere: the gate cannot verify
        # the anchor, and there is nothing else it could check. The
        # gate exists to catch anchor misalignment; with zero
        # published projections it has no signal, and a mislabeled
        # future day self-heals because every day is re-planned by
        # its own run — so proceed on the formula alone and say so.
        info = {
            "source": "scoreboard",
            "target_date": target_date.isoformat(),
            "season_start_date": d0.isoformat(),
            "anchor_period": anchor,
            "candidate_offset": 0,
            "candidates_tried": tried,
            "gate": "unverifiable_no_projection_data",
            "formula": {
                "first_scoring_period": first,
                "season_start_date": d0.isoformat(),
                "days_since_season_start": (target_date - d0).days,
            },
        }
        return anchor, anchor_scoped, playing, info
    raise ValueError(
        "schedule gate: no scoring period near the anchor "
        f"({anchor}) matched the scoreboard slate for "
        f"{target_date.isoformat()}; refusing to submit; "
        "gate candidates: "
        + json.dumps({"anchor_period": anchor, "candidates": tried})
    )


def _scoreboard_fallback_playing(
    payload, base, season, period, target_date, scoreboard, client=None
):
    """Playing set for a known period when the pro-games block is absent.

    The period is already fixed (explicit, or the league's current
    one); only its calendar date is derived — from the given date,
    from today's ET date offset by the period's distance from the
    current period, or from the season-start anchor (the
    deterministic formula: firstScoringPeriod + days since the first
    regular-season date). The derived slate is gated against the
    period's projected teams (roster payload first, kona feed when
    the payload publishes none) before it is trusted.

    Same narrow exception as the date resolver: when no projection
    data exists for the period anywhere — both sources checked,
    both empty — the slate is accepted with
    ``gate = "unverifiable_no_projection_data"`` recorded, because
    the gate has nothing to check it against.

    Returns (playing_teams, schedule_info); raises ValueError on a
    gate failure — nothing is planned or submitted. The error
    message carries the gate detail as JSON for the recorded run.
    """
    if target_date is None:
        current = (base.get("status") or {}).get("currentScoringPeriod")
        if current is not None:
            today = datetime.now(_ET).date()
            target_date = today + timedelta(days=period - int(current))
        else:
            start, end = _scoreboard_window(season)
            d0 = scoreboard.first_regular_season_date(start, end)
            if d0 is None:
                raise ValueError(
                    "ESPN scoreboard has no regular-season games in the "
                    f"season-start window; cannot date scoring period {period}"
                )
            target_date = d0 + timedelta(
                days=period - _first_scoring_period(base)
            )
    playing = scoreboard.teams_on(target_date)
    if client is not None:
        projected, p_source, kona_note = _gate_projected_teams(
            client, payload, period, {}
        )
    else:
        projected = _projected_teams(payload, period)
        p_source = "roster" if projected else "none"
        kona_note = None if projected else "kona_unavailable"
    passed, detail = _schedule_gate(playing, projected)
    detail["p_source"] = p_source
    if kona_note is not None:
        detail["p_note"] = kona_note
    if passed:
        info = {
            "source": "scoreboard",
            "target_date": target_date.isoformat(),
            "gate": detail,
        }
        return playing, info
    if not projected and playing and kona_note is None:
        # Both sources were checked and neither publishes any
        # projection for this period: unverifiable, not mismatched.
        info = {
            "source": "scoreboard",
            "target_date": target_date.isoformat(),
            "gate": "unverifiable_no_projection_data",
            "gate_detail": detail,
        }
        return playing, info
    raise ValueError(
        f"schedule gate: projected teams for scoring period {period} "
        "do not match the scoreboard slate for "
        f"{target_date.isoformat()}; refusing to submit; "
        f"gate: {json.dumps(detail)}"
    )


def lineup_slot_counts(payload: dict) -> dict:
    """{slot_id: count} from mSettings rosterSettings (defensive)."""
    settings = payload.get("settings") or {}
    raw = (settings.get("rosterSettings") or {}).get("lineupSlotCounts") or {}
    counts = {}
    for key, value in raw.items():
        try:
            counts[int(key)] = int(value)
        except (TypeError, ValueError):
            continue
    return counts or dict(DEFAULT_LINEUP_SLOT_COUNTS)


def scoring_items(payload: dict) -> list:
    """[{stat_id, points}] from the league's own scoring settings."""
    settings = payload.get("settings") or {}
    raw = (settings.get("scoringSettings") or {}).get("scoringItems") or []
    items = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        stat_id = item.get("statId")
        points = item.get("points")
        if stat_id is None or points is None:
            continue
        items.append({"stat_id": stat_id, "points": points})
    return items


def _applied_total(stat_entry: dict, items: list):
    """Fantasy points for one stat split, under the league's scoring.

    Prefers ESPN's own ``appliedTotal`` (already league-scored); falls
    back to applying the league's scoring items to the raw stat line.
    """
    applied = stat_entry.get("appliedTotal")
    if isinstance(applied, (int, float)):
        return float(applied)
    raw_stats = stat_entry.get("stats")
    if isinstance(raw_stats, dict) and items:
        total = 0.0
        for item in items:
            value = raw_stats.get(str(item["stat_id"]))
            if isinstance(value, (int, float)):
                total += float(value) * float(item["points"])
        return total
    return None


def player_value(player: dict, items: list, scoring_period_id: int, season=None):
    """(projected points per day, source) for ranking who sits.

    Order: target-day projection, current-season projected per-game
    average, then legacy recent/season fallback rates. Empty opening
    week totals must not outrank ESPN's available season projection.
    """
    day_projection = None
    last7 = None
    season_actual = None
    season_projection = None
    season_average = None
    for stat in player.get("stats") or []:
        if not isinstance(stat, dict):
            continue
        if season is not None and stat.get("seasonId", season) != season:
            continue
        average = stat.get("appliedAverage")
        if (stat.get("statSourceId") == 1 and stat.get("statSplitTypeId") == 0 and
                isinstance(average, (int, float)) and math.isfinite(average)):
            season_average = average
        total = _applied_total(stat, items)
        if total is None:
            continue
        split = stat.get("statSplitTypeId")
        source = stat.get("statSourceId")
        period = stat.get("scoringPeriodId")
        if source == 1 and period == scoring_period_id:
            day_projection = total
        elif split == 2 and source != 1:
            last7 = total
        elif split == 1 and source == 1:
            season_projection = total
        elif split == 1:
            season_actual = total
    if day_projection is not None:
        return day_projection, "day_projection"
    if season_average is not None:
        return float(season_average), "season_projection_average"
    if last7 is not None:
        return last7 / 7.0, "recent7"
    denominator = max(1, scoring_period_id or 1)
    if season_actual is not None:
        return season_actual / denominator, "season"
    if season_projection is not None:
        return season_projection / denominator, "projection"
    return 0.0, "none"


def _is_out(player: dict) -> bool:
    status = str(player.get("injuryStatus") or "").strip().upper()
    return status in OUT_STATUSES


def _parse_roster(team: dict) -> list:
    players = []
    entries = ((team.get("roster") or {}).get("entries")) or []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        player = ((entry.get("playerPoolEntry") or {}).get("player")) or {}
        if not isinstance(player, dict):
            player = {}
        player_id = entry.get("playerId")
        if player_id is None:
            player_id = player.get("id")
        if player_id is None:
            continue
        eligible = player.get("eligibleSlots")
        if not isinstance(eligible, list) or not eligible:
            default_pos = player.get("defaultPositionId")
            eligible = [default_pos] if default_pos is not None else []
        players.append(
            {
                "player_id": player_id,
                "name": player.get("fullName"),
                "pro_team_id": player.get("proTeamId"),
                "injury_status": player.get("injuryStatus"),
                "locked": bool((entry.get("playerPoolEntry") or {}).get("lineupLocked")),
                "out": _is_out(player),
                "current_slot": entry.get("lineupSlotId"),
                "eligible_slots": [s for s in eligible if isinstance(s, int)],
                "player": player,
            }
        )
    return players


# --- the planner (pure) ----------------------------------------------------------


def _starting_instances(counts: dict) -> list:
    """Expanded starting slot ids, scarcest first (UTIL appears per count)."""
    instances = []
    for slot_id in SLOT_PRIORITY:
        instances.extend([slot_id] * max(0, counts.get(slot_id, 0)))
    return instances


def _match_scheduled(scheduled: list, instances: list) -> dict:
    """Maximum bipartite matching scheduled players -> slot instances.

    Players are processed highest-value first (Kuhn's augmenting paths),
    so when not everyone fits, the players left unmatched are the
    lowest-value ones that could not be placed. Returns
    {player_id: slot_id}.
    """
    slot_owner: list = [None] * len(instances)
    assignment: dict = {}

    def try_assign(player, visited) -> bool:
        eligible = set(player["eligible_slots"]) & STARTING_SLOT_IDS
        for idx, slot_id in enumerate(instances):
            if slot_id not in eligible or idx in visited:
                continue
            visited.add(idx)
            owner = slot_owner[idx]
            if owner is None or try_assign(owner, visited):
                slot_owner[idx] = player
                assignment[player["player_id"]] = slot_id
                return True
        return False

    for player in scheduled:
        try_assign(player, set())
    return assignment


def active_ir_holds(holds, day):
    """Undated, malformed and expired holds never constrain a lineup."""
    result = set()
    for hold in holds or []:
        try:
            until = _date.fromisoformat(hold["until"])
            if until >= day:
                result.add(hold["id"])
        except (KeyError, TypeError, ValueError):
            continue
    return result


def plan_lineup(team: dict, payload: dict, scoring_period_id: int, playing,
                *, ir_holds=(), scoring_date=None, fixed=frozenset(), values=None) -> dict:
    """Compute the target lineup for one team / scoring period (pure).

    Returns the plan dict persisted on the run row: per-player target
    slots, the LINEUP moves to submit, and any conflicts.
    Unexpired holds apply only until a healthy occupant has a game.
    ``fixed`` players (locked, or held by a caller's tip safeguard) keep
    their slot and everyone else is planned around them, so a start the
    ideal plan gave a frozen bench player goes to the next one who can
    fill it instead of staying empty.

    ``values`` ({player_id: (value, source[, detail])}) replaces ESPN's
    ranking value with the caller's own. A player missing from it keeps
    ESPN's value, its source prefixed ``espn_fallback:`` so runs show the
    mix; every player then also records ``espn_value`` for comparison.
    """
    counts = lineup_slot_counts(payload)
    items = scoring_items(payload)
    players = _parse_roster(team)
    mapping = _period_date_map(payload)
    if scoring_date is None and mapping:
        anchor = min(mapping)
        scoring_date = mapping[anchor] + timedelta(days=scoring_period_id - anchor)
    valid_holds = active_ir_holds(ir_holds, scoring_date or _date.today())
    held = {p["player_id"] for p in players
            if p["current_slot"] == IR_SLOT and p["player_id"] in valid_holds
            and not (p["injury_status"] in {"ACTIVE", "DAY_TO_DAY"}
                     and playing is not None and p["pro_team_id"] in playing)}
    for p in players:
        value, source = player_value(p["player"], items, scoring_period_id, payload.get("seasonId"))
        given = None if values is None else values.get(p["player_id"])
        if values is not None:
            p["espn_value"] = round(value, 2)
        if given is not None:
            value, source = given[0], given[1]
            if len(given) > 2:
                p["value_detail"] = given[2]
        elif values is not None:
            source = f"espn_fallback:{source}"
        p["value"] = round(value, 2)
        p["value_source"] = source
        p["scheduled"] = (
            p["pro_team_id"] in playing if playing is not None else False
        ) and not p["out"] and p["player_id"] not in held

    instances = _starting_instances(counts)
    active_capacity = len(instances) + max(0, counts.get(BENCH_SLOT, 0))
    frozen = [p for p in players if p["player_id"] in fixed]
    for p in frozen:
        if p["current_slot"] in instances:
            instances.remove(p["current_slot"])
    # OUT alone does not make a player eligible for IR. Keep enough actual
    # IR-capable occupants there to respect the active roster maximum.
    min_on_ir = max(0, len(players) - active_capacity)
    ir_capable = [p for p in players if p["current_slot"] == IR_SLOT
                  or (p["out"] and IR_SLOT in p["eligible_slots"])]
    frozen_ir = sum(p["current_slot"] == IR_SLOT for p in frozen)
    releasable = max(0, len(ir_capable) - frozen_ir - max(0, min_on_ir - frozen_ir))
    activations = sorted((p for p in players if p["current_slot"] == IR_SLOT
                          and not p["out"] and p["player_id"] not in held
                          and p["player_id"] not in fixed),
                         key=lambda p: (not p["scheduled"], -p["value"], p["player_id"]))
    ir_pinned = {p["player_id"] for p in activations[releasable:]}
    scheduled = sorted(
        (p for p in players if p["scheduled"]),
        key=lambda p: (-p["value"], p["player_id"]),
    )
    candidates = [p for p in scheduled if p["player_id"] not in ir_pinned and p["player_id"] not in fixed]
    # Long shots: with caller values (P(play)-weighted), an OUT player with a game may take a start that
    # no scheduled player can use. Matched after every scheduled player, so augmenting paths never unseat
    # one; never from IR, and only while the active roster already fits without parking him there.
    # 2026-11-14: Gafford OUT with ESPN's return date 11-15 was benched for an off-day player.
    fits = sum(p["current_slot"] != IR_SLOT for p in players) <= active_capacity
    long_shots = sorted(
        (p for p in players if values is not None and fits and p["out"] and playing is not None
         and p["pro_team_id"] in playing and p["current_slot"] != IR_SLOT and p["player_id"] not in held
         and p["player_id"] not in fixed and p["value"] > 0
         and not str(p["value_source"]).startswith("espn_fallback")),
        key=lambda p: (-p["value"], p["player_id"]))
    assignment = _match_scheduled(candidates + long_shots, instances)
    for p in long_shots:
        p["long_shot"] = p["player_id"] in assignment
    sitters = [p for p in scheduled if p["player_id"] not in assignment and p["player_id"] not in fixed]

    conflicts = [{"kind": "ir_hold", "scoring_period_id": scoring_period_id,
                  "player_id": p["player_id"], "player_name": p["name"],
                  "reason": "held in IR by user preference"}
                 for p in players if p["player_id"] in held]
    if sitters:
        kind = (
            "slot_overflow"
            if len(scheduled) > len(instances)
            else "eligibility_jam"
        )
        for p in sitters:
            conflicts.append(
                {
                    "kind": kind,
                    "scoring_period_id": scoring_period_id,
                    "player_id": p["player_id"],
                    "player_name": p["name"],
                    "reason": (
                        f"scheduled player must sit: {len(scheduled)} scheduled "
                        f"for {len(instances)} starting slots"
                        if kind == "slot_overflow"
                        else "scheduled player must sit: no starting slot he "
                        "is eligible for is available (eligibility jam)"
                    ),
                    "detail": {
                        "value": p["value"],
                        "value_source": p["value_source"],
                        "eligible_slots": sorted(
                            set(p["eligible_slots"]) & STARTING_SLOT_IDS
                        ),
                        "scheduled_count": len(scheduled),
                        "starting_slots": len(instances),
                        "on_ir": p["current_slot"] == IR_SLOT,
                    },
                }
            )

    # Target slot for every player. Starters come from the matching;
    # everyone else keeps a bench/IR placement that respects capacities.
    # Placement order matters when bench+IR cannot hold everyone (an
    # eligibility jam leaves a starting slot empty): current IR
    # OUT occupants stay parked, OUT players take IR, active players
    # currently stranded on IR get the first bench seats, current bench
    # players keep the remaining seats, sitters take what's left, and
    # unscheduled starters are last — they can legally stay in a
    # leftover slot. An ACTIVE / day-to-day player is never targeted to
    # IR even when ESPN still advertises IR in eligibleSlots.
    def _placement_group(p):
        if p["current_slot"] == IR_SLOT and p["out"]:
            return 0
        if p["out"]:
            return 1
        if p["current_slot"] == IR_SLOT:
            return 0 if p["player_id"] in ir_pinned else 2
        if p["current_slot"] == BENCH_SLOT and (p["scheduled"] or not fixed):
            return 3
        if p["scheduled"]:
            return 4
        # Around frozen players, a scheduled sitter needs a bench seat more than an off-day bench
        # player, who can wait in an open starting slot.
        return 4.5 if p["current_slot"] == BENCH_SLOT else 5

    target: dict = dict(assignment)
    target.update({pid: IR_SLOT for pid in held})
    target.update({p["player_id"]: p["current_slot"] for p in frozen})
    # Reserve legal off-day starter placements before bench occupants can take
    # those slots. Otherwise a full bench can manufacture a pointless swap/jam.
    for p in players:
        slot = p["current_slot"]
        if (p["player_id"] not in target and not p["scheduled"] and not p["out"]
                and slot in STARTING_SLOT_IDS and slot in p["eligible_slots"]
                and list(target.values()).count(slot) < counts.get(slot, 0)):
            target[p["player_id"]] = slot
    # ESPN keeps a bench already over its count (2026-11-14: four on a three-seat BE, PG empty, and it
    # accepted Durant SF->BE for Cameron Johnson BE->SF). Planning to its count instead parked off-day
    # bench players in open starts (McCain BE->PG, zero gain) or flagged a false eligibility_jam.
    # There is no evidence ESPN lets a move grow the bench past what it holds, so that stays a jam.
    bench = max(counts.get(BENCH_SLOT, 0), sum(p["current_slot"] == BENCH_SLOT for p in players))
    bench_left = max(0, bench - sum(p["current_slot"] == BENCH_SLOT for p in frozen))
    ir_left = max(0, counts.get(IR_SLOT, 0) - len(held)
                  - sum(p["current_slot"] == IR_SLOT and p["player_id"] not in held for p in frozen))
    others = [p for p in players if p["player_id"] not in target]
    others.sort(key=lambda p: (_placement_group(p), p["player_id"]))
    for p in others:
        pid = p["player_id"]
        eligible = set(p["eligible_slots"])
        if p["current_slot"] == IR_SLOT and p["out"] and ir_left > 0:
            target[pid] = IR_SLOT
            ir_left -= 1
        elif pid in ir_pinned:
            target[pid] = IR_SLOT
        elif p["out"] and IR_SLOT in eligible and ir_left > 0:
            target[pid] = IR_SLOT
            ir_left -= 1
        elif bench_left > 0:
            target[pid] = BENCH_SLOT
            bench_left -= 1
        elif (
            p["current_slot"] in STARTING_SLOT_IDS
            and list(target.values()).count(p["current_slot"])
            < counts.get(p["current_slot"], 0)
        ):
            # Nowhere legal to move him: he keeps the (otherwise empty)
            # starting slot and scores nothing today. Not a conflict —
            # he is not scheduled.
            target[pid] = p["current_slot"]
        elif any(s in eligible and list(target.values()).count(s) < counts.get(s, 0)
                 for s in SLOT_PRIORITY):
            # An off-day player's old slot may have been taken by a
            # scheduled player. Use another eligible empty slot, not
            # a fourth bench seat or an illegal healthy IR placement.
            target[pid] = next(s for s in SLOT_PRIORITY if s in eligible and
                               list(target.values()).count(s) < counts.get(s, 0))
        elif p["current_slot"] == IR_SLOT:
            # A full roster can make activation impossible without an
            # add/drop. Never manufacture an illegal move or move a
            # healthy player *into* IR; leave an existing occupant in
            # place and rely on the scheduled-player conflict above (or
            # this explicit conflict on an off day) to surface it.
            target[pid] = IR_SLOT
            if not p["scheduled"]:
                conflicts.append(
                    {
                        "kind": "ir_activation_blocked",
                        "scoring_period_id": scoring_period_id,
                        "player_id": pid,
                        "player_name": p["name"],
                        "reason": "active player remains on IR because no legal "
                        "bench or starting slot is available",
                        "detail": {"placement": "no_legal_activation_slot"},
                    }
                )
        else:
            target[pid] = BENCH_SLOT
            conflicts.append(
                {
                    "kind": "eligibility_jam",
                    "scoring_period_id": scoring_period_id,
                    "player_id": pid,
                    "player_name": p["name"],
                    "reason": "no legal bench/IR slot available in the plan; "
                    "player left in place",
                    "detail": {"placement": "no_legal_slot"},
                }
            )

    conflicts.extend({"kind": "healthy_in_ir", "scoring_period_id": scoring_period_id,
                      "player_id": p["player_id"], "player_name": p["name"],
                      "reason": "healthy player has a game but remains in IR; review activation in ESPN (a drop may be needed)"}
                     for p in players if p["current_slot"] == IR_SLOT
                     and target.get(p["player_id"]) == IR_SLOT
                     and p["injury_status"] in {"ACTIVE", "DAY_TO_DAY"}
                     and playing is not None and p["pro_team_id"] in playing)
    moves = []
    plan_players = []
    for p in sorted(players, key=lambda p: p["player_id"]):
        to_slot = target.get(p["player_id"], p["current_slot"])
        plan_players.append(
            {
                "player_id": p["player_id"],
                "name": p["name"],
                "pro_team_id": p["pro_team_id"],
                "injury_status": p["injury_status"],
                "locked": p["locked"],
                "has_game": p["pro_team_id"] in playing if playing is not None else None,
                "scheduled": p["scheduled"],
                "out": p["out"],
                "value": p["value"],
                "value_source": p["value_source"],
                **{k: p[k] for k in ("espn_value", "value_detail", "long_shot") if k in p},
                "from_slot": p["current_slot"],
                "to_slot": to_slot,
            }
        )
        if to_slot is not None and to_slot != p["current_slot"]:
            moves.append(
                {
                    "playerId": p["player_id"],
                    "fromLineupSlotId": p["current_slot"],
                    "toLineupSlotId": to_slot,
                }
            )

    return {
        "team_id": team.get("id"),
        "scoring_period_id": scoring_period_id,
        "slot_counts": {str(k): v for k, v in counts.items()},
        "players": plan_players,
        "moves": moves,
        "scheduled_player_ids": [p["player_id"] for p in scheduled],
        "sitting_player_ids": [p["player_id"] for p in sitters],
        "conflicts": conflicts,
    }


# --- run log storage -------------------------------------------------------------


def record_run(store, run: dict) -> dict:
    return store.append_run(run)


def list_runs(store, account_id, limit: int = 25,
              scoring_period_id: int | None = None) -> dict:
    return store.list_runs(account_id, limit, scoring_period_id)


# --- the runner ------------------------------------------------------------------


def _verify(client, account: dict, plan: dict, skipped_ids=frozenset()) -> list:
    """Re-read the roster FOR THE PLAN'S PERIOD and diff actual slots.

    Returns a list of verify_mismatch conflict records (empty = the
    lineup on ESPN matches the plan exactly).
    """
    payload = (
        client.get_league(
            ["mTeam", "mRoster"],
            scoring_period_id=plan.get("scoring_period_id"),
        )
        or {}
    )
    team = find_member_team(payload, account["swid"])
    actual = {
        p["player_id"]: p["current_slot"] for p in _parse_roster(team)
    }
    mismatches = []
    for entry in plan.get("players") or []:
        pid = entry["player_id"]
        expected = entry["from_slot"] if pid in skipped_ids else entry["to_slot"]
        if actual.get(pid) != expected:
            mismatches.append(
                {
                    "kind": "verify_mismatch",
                    "scoring_period_id": plan.get("scoring_period_id"),
                    "player_id": pid,
                    "player_name": entry.get("name"),
                    "reason": "lineup on ESPN does not match the submitted plan",
                    "detail": {
                        "expected_slot": expected,
                        "actual_slot": actual.get(pid),
                    },
                }
            )
    return mismatches


def _team_tipoffs(payload, base, period, schedule_info):
    """{pro team id: tip-off} from the pro-games block, else the scoreboard fallback's record."""
    tipoffs = {**(pro_team_tipoffs(base, period) or {}),
               **(pro_team_tipoffs(payload, period) or {})}
    if not tipoffs and schedule_info:
        for key, value in (schedule_info.get("team_tipoffs") or {}).items():
            try:
                moment = datetime.fromisoformat(value)
                if moment.tzinfo is not None:
                    tipoffs[int(key)] = moment
            except (TypeError, ValueError):
                continue
    return tipoffs


def _locked_players(team, payload, base, period, schedule_info, now):
    """(locked player ids, {player_id: tip-off}) for one run.

    A player is locked when his pro team's game for the target period
    has already tipped (tip-off <= now): ESPN freezes him at tip-off
    and rejects any transaction that tries to move him. Tip-off
    sources, in order: the period's pro-games block (the scoped
    payload, then the base payload), then the scoreboard tip-offs the
    fallback path recorded in ``schedule_info``. With no source at
    all, ESPN's roster lock flag and the named-lock 409 retry still
    guard the write.
    """
    tipoffs = _team_tipoffs(payload, base, period, schedule_info)
    locked_teams = {
        team_id for team_id, moment in tipoffs.items() if moment <= now
    }
    locked = set()
    per_player = {}
    for p in _parse_roster(team):
        if p["locked"] or p["pro_team_id"] in locked_teams:
            locked.add(p["player_id"])
            per_player[p["player_id"]] = tipoffs.get(p["pro_team_id"])
    return locked, per_player


def _locked_skip(plan_entry: dict, source: str, tipoff) -> dict:
    """One locked-move exclusion record (plan["locked_skips"]).

    Deliberately NOT a conflict: the player is not sitting on value
    or eligibility — ESPN froze him when his game tipped, and
    conflicts count only scheduled players who actually sit.
    """
    return {
        "kind": "player_locked",
        "player_id": plan_entry["player_id"],
        "player_name": plan_entry.get("name"),
        "reason": "player_locked: his game has already started, so "
        "ESPN no longer allows moving him",
        "detail": {
            "from_slot": plan_entry["from_slot"],
            "to_slot": plan_entry["to_slot"],
            "tipoff": tipoff.isoformat() if tipoff is not None else None,
            "source": source,
        },
    }


# Sources a caller's freeze() may name. Each is excluded and reconciled like a lock, then planned around:
# a tip about to lock, an unknown start, or a move the caller's policy refuses (an IR rule).
CALLER_FREEZES = ("near_tip", "unknown_start", "blocked_policy")


def _reconcile_lock_exclusions(plan, locked_ids, tipoffs, counts):
    """Exclude locked movers and reconcile their dependent moves to a fixed point.

    Reverting a mover can overfill the slot he keeps, or leave the starting
    slot he was replacing empty. Exclude inbound moves in the first case
    (lowest value first) and preserve outgoing incumbents in the second
    (highest value first). Either exclusion can cascade in either direction.
    Each pass excludes one mover, so retries remain bounded by roster size.
    """
    players = {p["player_id"]: p for p in plan["players"]}
    excluded = {m["playerId"]: _locked_skip(players[m["playerId"]], "schedule",
                                           tipoffs.get(m["playerId"]))
                for m in plan["moves"] if m["playerId"] in locked_ids}
    plan_occ = Counter(p["to_slot"] for p in plan["players"])
    while excluded:
        occupancy = Counter(p["from_slot"] if p["player_id"] in excluded else p["to_slot"]
                            for p in plan["players"])
        remaining = [players[m["playerId"]] for m in plan["moves"]
                     if m["playerId"] not in excluded]
        victim, blockers, underfill = None, [], False
        for slot in sorted(occupancy):
            if occupancy[slot] <= counts.get(slot, 0) or plan_occ[slot] > counts.get(slot, 0):
                continue  # Existing planner conflicts are not caused by locks.
            inbound = [p for p in remaining if p["to_slot"] == slot]
            if inbound:
                victim = min(inbound, key=lambda p: (p["value"], p["player_id"]))
                blockers = [p for p in plan["players"]
                            if p["from_slot"] == slot and p["player_id"] in excluded]
                break
        if victim is None:
            def leads_to_benching(player):
                # Keep harmless starter-to-starter shuffles. Follow the
                # dependency chain only when it ends in a lost credited start.
                pending, seen = [player], set()
                while pending:
                    current = pending.pop()
                    if current["player_id"] in seen:
                        continue
                    seen.add(current["player_id"])
                    if current["to_slot"] not in STARTING_SLOT_IDS:
                        if current.get("scheduled", True):
                            return True
                    else:
                        pending.extend(p for p in remaining
                                       if p["from_slot"] == current["to_slot"])
                return False

            for slot in sorted(STARTING_SLOT_IDS):
                if occupancy[slot] >= min(plan_occ[slot], counts.get(slot, 0)):
                    continue
                outbound = [p for p in remaining if p["from_slot"] == slot
                            and leads_to_benching(p)]
                blockers = [p for p in plan["players"]
                            if p["to_slot"] == slot and p["player_id"] in excluded]
                if outbound and blockers:
                    victim = min(outbound, key=lambda p: (-p["value"], p["player_id"]))
                    underfill = True
                    break
        if victim is None:
            break
        skip = _locked_skip(victim, "blocked_by_lock", tipoffs.get(victim["player_id"]))
        if blockers:
            blocker = min(blockers, key=lambda p: (p["player_id"] not in locked_ids, p["player_id"]))
            skip["detail"].update(blocked_by_player_id=blocker["player_id"],
                                  blocked_by_name=blocker.get("name"))
            if underfill:
                skip["reason"] = (
                    f"player_locked: {blocker.get('name')}'s replacement move was "
                    "lock-excluded, so the incumbent keeps this starting slot")
            elif blocker["player_id"] in locked_ids:
                skip["reason"] = (
                    f"player_locked: {blocker.get('name')} is locked in the slot "
                    "this move targets, so the move cannot be submitted")
            else:
                skip["reason"] = (
                    f"player_locked: {blocker.get('name')} is staying in the slot "
                    "this move targets (his own move was lock-excluded), so the "
                    "move cannot be submitted")
        excluded[victim["player_id"]] = skip
    moves = [m for m in plan["moves"] if m["playerId"] not in excluded]
    skips = [excluded[m["playerId"]] for m in plan["moves"] if m["playerId"] in excluded]
    return moves, skips


def _credited_starts(plan) -> int:
    """Players with a game, not OUT, in a starting slot once the submittable moves land."""
    moved = {m["playerId"]: m["toLineupSlotId"] for m in plan["submittable_moves"]}
    return sum(bool(p["scheduled"] and not p["out"] and
                    moved.get(p["player_id"], p["from_slot"]) in STARTING_SLOT_IDS) for p in plan["players"])


def _frozen_skips(plan, frozen, tipoffs, ideal):
    """Audit records for frozen players the unconstrained ``ideal`` plan would have moved.

    The plan itself already routes around them (plan_lineup's ``fixed``), so
    nothing is excluded after the fact and no start is lost to a cascade.
    """
    plan["submittable_moves"] = list(plan["moves"])
    plan["locked_skips"] = []
    if not frozen:
        return
    wanted = {p["player_id"]: p for p in ideal["players"]}
    entries = {p["player_id"]: p for p in plan["players"]}
    # A sitter who starts in the unconstrained plan sits because of the lock, not a roster conflict.
    blocked = {c["player_id"] for c in plan["conflicts"]
               if c["kind"] in {"slot_overflow", "eligibility_jam"} and c["player_id"] not in frozen
               and (wanted.get(c["player_id"]) or {}).get("to_slot") in STARTING_SLOT_IDS}
    plan["conflicts"] = [c for c in plan["conflicts"] if c["player_id"] not in blocked
                         or c.get("detail", {}).get("placement")]
    for pid in sorted(blocked):
        skip = _locked_skip({**entries[pid], "to_slot": wanted[pid]["to_slot"]}, "blocked_by_lock", None)
        skip["reason"] = "player_locked: his start is held by a locked player, so he sits"
        plan["locked_skips"].append(skip)
    for pid in sorted(frozen):
        want = wanted.get(pid)
        if pid in entries and want and want["to_slot"] != want["from_slot"]:
            skip = _locked_skip({**entries[pid], "to_slot": want["to_slot"]}, frozen[pid], tipoffs.get(pid))
            if frozen[pid] in CALLER_FREEZES:
                skip["reason"] = f"player_locked: move excluded by {frozen[pid]} safeguard"
            plan["locked_skips"].append(skip)


def reconcile_plan_locks(plan, locked_ids, tipoffs, *, source="schedule", submitted=None):
    """Refresh executable moves and audit skips, including collateral cascades.

    Successful earlier IR batches are fixed at their new slots during retries.
    The ideal plan stays intact for preview comparison and final verification.
    """
    previous = {s["player_id"]: s for s in plan.get("locked_skips", [])
                if s["detail"]["source"] != "blocked_by_lock"}
    players = {p["player_id"]: p for p in plan["players"]}
    for pid in locked_ids:
        previous[pid] = _locked_skip(players[pid], source, tipoffs.get(pid))
        if source in CALLER_FREEZES:
            previous[pid]["reason"] = f"player_locked: move excluded by {source} safeguard"
    if submitted is None:
        submitted = plan.get("submitted_moves", [])
    applied = {m["playerId"] for m in submitted}
    working = {**plan,
               "players": [{**p, "from_slot": p["to_slot"]} if p["player_id"] in applied else p
                           for p in plan["players"]],
               "moves": [m for m in plan["moves"] if m["playerId"] not in applied]}
    moves, skips = _reconcile_lock_exclusions(working, set(previous) - applied, tipoffs,
                                             {int(k): v for k, v in plan["slot_counts"].items()})
    plan["locked_skips"] = [previous.get(s["player_id"], s) for s in skips]
    plan["submittable_moves"] = list(submitted) + moves
    return moves


def run_lineup(store, account: dict, client, dry_run: bool = False,
               scoring_period_id: int | None = None,
               date: str | None = None, scoreboard=None, before_submit=None,
               now: datetime | None = None, freeze=None, values=None) -> dict:
    """Plan (and, unless dry_run, submit + verify) one day's lineup.

    The target day comes from ``scoring_period_id``, or ``date``
    (YYYY-MM-DD) resolved against the league's scoring periods, or —
    with neither — the league's current scoring period (one code path
    serves every trigger: endpoint, MCP tool, batch entrypoint).
    ``scoreboard`` (an espn.scoreboard.ScoreboardClient) is consulted
    only when the league payload carries no proGamesByScoringPeriod
    block; without it the no-block case keeps its legacy clean error.

    Always persists and returns the run record — including auth and
    other failures — so conflicts are pullable afterwards.
    An optional before_submit(plan) returns a status to reject a live plan.
    An optional freeze(roster, team_tipoffs) returns {player_id: source} for
    players a caller's safeguard keeps in place (a tip about to lock, an
    unknown start); they are planned around exactly like locked players.
    An optional values(team, payload, scoring_period_id, playing) returns
    plan_lineup's ``values`` map, read once per run.
    """
    if not dry_run and hasattr(client, 'fresh_reads') and not client.read_fresh:
        with client.fresh_reads():
            return run_lineup(store, account, client, dry_run=dry_run,
                scoring_period_id=scoring_period_id, date=date, scoreboard=scoreboard,
                before_submit=before_submit, now=now, freeze=freeze, values=values)
    run = {
        "account_id": account["id"],
        "league_id": account["league_id"],
        "season": account["season"],
        "scoring_period_id": scoring_period_id,
        "mode": "dry_run" if dry_run else "live",
        "status": "error",
        "plan": None,
        "moves": [],
        "conflicts": [],
        "error": None,
    }
    try:
        base = client.get_league(["mSettings", "mTeam", "mRoster"]) or {}
        target_date = None
        if date is not None:
            try:
                target_date = _date.fromisoformat(date)
            except (TypeError, ValueError):
                raise ValueError(f"date must be YYYY-MM-DD, got {date!r}")
        has_block = isinstance(base.get("proGamesByScoringPeriod"), dict)
        period = None
        payload = None
        playing = None
        schedule_info = None
        if scoring_period_id is not None:
            period = int(scoring_period_id)
        elif target_date is not None:
            if has_block:
                period = resolve_scoring_period(base, date=date)
            elif scoreboard is not None:
                # No pro-games block: anchor + calibrate the period
                # against the public scoreboard. This also yields the
                # winning period's scoped payload and playing set,
                # already gate-verified.
                period, payload, playing, schedule_info = (
                    _resolve_period_via_scoreboard(
                        client,
                        base,
                        account["season"],
                        target_date,
                        scoreboard,
                    )
                )
            else:
                # No fallback available: the block-based resolver
                # raises the legacy "no dated pro games" error.
                period = resolve_scoring_period(base, date=date)
        else:
            current = (base.get("status") or {}).get("currentScoringPeriod")
            if current is not None:
                period = int(current)
            else:
                target_date = (now or datetime.now(timezone.utc)).astimezone(_ET).date()
                if _period_date_map(base):
                    period = resolve_scoring_period(base, date=target_date.isoformat())
                elif scoreboard is not None:
                    period, payload, playing, schedule_info = _resolve_period_via_scoreboard(
                        client, base, account["season"], target_date, scoreboard)
                else:
                    period = resolve_scoring_period(base)
        run["scoring_period_id"] = period
        current = (base.get("status") or {}).get("currentScoringPeriod")
        if payload is None:
            payload = base
            if current is None or int(current) != period:
                # Future (or past) day: plan against that period's own
                # roster state, not today's.
                scoped = (
                    client.get_league(
                        ["mSettings", "mTeam", "mRoster"],
                        scoring_period_id=period,
                    )
                    or {}
                )
                if scoped:
                    payload = scoped
        team = find_member_team(payload, account["swid"])
        if playing is None:
            playing = pro_teams_playing(payload, period)
            if playing is None:
                playing = pro_teams_playing(base, period)
            if playing is not None:
                schedule_info = {
                    "source": "pro_games_block",
                    "target_date": (
                        target_date.isoformat() if target_date else None
                    ),
                }
            elif scoreboard is not None:
                playing, schedule_info = _scoreboard_fallback_playing(
                    payload,
                    base,
                    account["season"],
                    period,
                    target_date,
                    scoreboard,
                    client=client,
                )
            else:
                raise ValueError(
                    "ESPN payload has no proGamesByScoringPeriod schedule "
                    "block; refusing to guess who is scheduled"
                )
        from courtside.roster_policy import get_policy
        ir_holds = get_policy(store)["ir_holds"]
        if schedule_info and schedule_info["source"] == "scoreboard":
            day = _date.fromisoformat(schedule_info["target_date"])
            getter = getattr(scoreboard, "team_tipoffs_on", None)
            if getter is not None:
                schedule_info["team_tipoffs"] = {
                    str(k): v.isoformat() for k, v in getter(day).items()}
        locked_ids, tipoffs = _locked_players(
            team, payload, base, period, schedule_info, now or datetime.now(timezone.utc))
        frozen = {pid: "schedule" for pid in locked_ids}
        if freeze is not None:
            roster = [{"player_id": p["player_id"], "name": p["name"], "pro_team_id": p["pro_team_id"],
                       "has_game": playing is not None and p["pro_team_id"] in playing}
                      for p in _parse_roster(team)]
            for pid, source in freeze(roster, _team_tipoffs(payload, base, period, schedule_info)).items():
                frozen.setdefault(pid, source)
        valued = values(team, payload, period, playing) if values is not None else None
        plan = plan_lineup(team, payload, period, playing, ir_holds=ir_holds, scoring_date=target_date, values=valued)
        reconcile_plan_locks(plan, locked_ids, tipoffs)
        for source in CALLER_FREEZES:
            held = {pid for pid, why in frozen.items() if why == source}
            if held:
                reconcile_plan_locks(plan, held, {}, source=source)
        if frozen:
            # Excluding a frozen mover can leave his target start empty while another bench player
            # could fill it (2026-11-13). Replan around the frozen players and keep that plan only
            # when it credits more starts with every player legally placed.
            around = plan_lineup(team, payload, period, playing, ir_holds=ir_holds, scoring_date=target_date,
                                 fixed=frozenset(frozen), values=valued)
            _frozen_skips(around, frozen, tipoffs, plan)
            if (_credited_starts(around) > _credited_starts(plan) and
                    not any(c.get("detail", {}).get("placement") for c in around["conflicts"])):
                around["replanned_around_locks"] = True
                plan = around
        plan["requested"] = {"date": date, "scoring_period_id": scoring_period_id}
        plan["schedule"] = schedule_info
        run["plan"] = plan
        run["conflicts"] = list(plan["conflicts"])
        run["moves"] = plan["submittable_moves"]

        if dry_run:
            run["status"] = "dry_run"
            return record_run(store, run)

        run["moves"] = []
        plan["submitted_moves"] = run["moves"]
        if plan["moves"]:
            if before_submit is not None:
                blocked_status = before_submit(plan)
                if blocked_status:
                    run["moves"] = []
                    run["status"] = blocked_status
                    return record_run(store, run)
            current_period = (base.get("scoringPeriodId") or
                              (base.get("status") or {}).get("currentScoringPeriod") or
                              (base.get("status") or {}).get("latestScoringPeriod"))
            # A missing-current fallback resolved today's period above.
            if current_period is None and target_date == (now or datetime.now(timezone.utc)).astimezone(_ET).date():
                current_period = period
            if current_period is None and plan["submittable_moves"]:
                raise ValueError("Cannot determine current versus future lineup transaction")
            pending = plan["submittable_moves"]
            while pending:
                # Preserve Courtside's IR-first split. Reconcile the entire
                # remaining plan after every lock, not just the failed batch.
                into_ir = [m for m in pending if m["toLineupSlotId"] == IR_SLOT]
                moves = into_ir or pending
                try:
                    response = client.post_lineup_transaction(
                        member_id=account["swid"], team_id=team.get("id"),
                        scoring_period_id=period, items=moves,
                        future=period > int(current_period))
                except EspnAuthError:
                    raise
                except EspnError as error:
                    # Match the longest full roster name first so a shorter
                    # suffix cannot consume another player's lock rejection.
                    culprit = next((p for p in sorted(plan["players"],
                                    key=lambda p: -len(p.get("name") or ""))
                                    if p.get("name") and f"{p['name']} is locked" in str(error)), None)
                    if (error.status != 409 or culprit is None or
                            not any(m["playerId"] == culprit["player_id"] for m in moves)):
                        raise
                    reconcile_plan_locks(plan, {culprit["player_id"]}, {},
                                         source="espn_409", submitted=run["moves"])
                    pending = [m for m in plan["submittable_moves"] if m not in run["moves"]]
                    if before_submit is not None:
                        blocked_status = before_submit(plan)
                        if blocked_status:
                            run["status"] = blocked_status
                            run["conflicts"].extend(_verify(client, account, plan,
                                {m["playerId"] for m in plan["moves"] if m not in run["moves"]}))
                            if any(c["kind"] == "verify_mismatch" for c in run["conflicts"]):
                                run["status"] = "verify_mismatch"
                            return record_run(store, run)
                        pending = [m for m in plan["submittable_moves"] if m not in run["moves"]]
                    continue
                run["moves"].extend(moves)
                txn_status = response.get("status") if isinstance(response, dict) else None
                if txn_status not in (None, "EXECUTED"):
                    run["conflicts"].append({
                        "kind": "verify_mismatch", "scoring_period_id": period,
                        "player_id": None, "player_name": None,
                        "reason": f"ESPN transaction status is {txn_status}",
                        "detail": {"transaction_status": txn_status}})
                    break
                pending = [m for m in pending if m not in moves]
            skipped = {s["player_id"] for s in plan["locked_skips"]}
            mismatches = _verify(client, account, plan, skipped)
            run["conflicts"].extend(mismatches)

        kinds = {c["kind"] for c in run["conflicts"]}
        if "verify_mismatch" in kinds:
            run["status"] = "verify_mismatch"
        elif kinds - {"ir_hold"}:
            run["status"] = "conflict"
        elif run["moves"]:
            run["status"] = "ok"
        else:
            run["status"] = "noop"
        return record_run(store, run)
    except EspnAuthError as e:
        # Conflict-level event: record it and stop — no retries.
        run["status"] = "auth_error"
        run["error"] = str(e)
        run["conflicts"] = [
            {
                "kind": "auth",
                "scoring_period_id": run.get("scoring_period_id"),
                "player_id": None,
                "player_name": None,
                "reason": "ESPN cookies expired or were rejected; "
                "re-onboard with fresh espn_s2/SWID cookies",
                "detail": {"error": str(e)},
            }
        ]
        return record_run(store, run)
    except (EspnError, ValueError) as e:
        run["status"] = "error"
        run["error"] = str(e)
        # An earlier IR batch may already have landed before a later error.
        # Verify those writes and the unchanged remainder before recording it.
        if not dry_run and run["moves"] and run["plan"]:
            submitted_ids = {m["playerId"] for m in run["moves"]}
            skipped_ids = {p["player_id"] for p in run["plan"]["players"]} - submitted_ids
            try:
                run["conflicts"].extend(_verify(client, account, run["plan"], skipped_ids))
            except EspnError as verify_error:
                run["error"] += f"; roster reread failed: {verify_error}"
        return record_run(store, run)
