"""The auto lineup's start values: our expected points for the day's game, not ESPN's projection.

Owner, 2026-11-14: "We want to optimal based on our projections not espn". A start goes to the
player with the most expected points, mean × P(play), where both come from the headline matchup
forecast's own inputs (forecast_model, simulation.projected_lineup): ESPN's season projection
average × fitted shrink (and cluster factor), and `availability()` with its DTD/OUT/return-date
branches and, under matchup v2.2, recent-missed-v1. Saved rest-risk-v2 scales P(play) on its dates,
as lead guard and whatif apply it (`courtside autopilot --rest-risk off` removes it here too).

Everything is read from the roster payload the lineup run already fetched and from saved local
data (injury feed snapshot, cached schedule, rest-risk run, learned parameters): no network call.
A player without a season projection is left out, so espn.lineup ranks him on ESPN's value and
marks the source `espn_fallback:...`. docs/resilience.md#start-values.
"""
import json
import logging
import sqlite3
from datetime import datetime, timezone

from . import learned
from .analytics_context import cached_schedule
from .forecast_model import (MATCHUP_V22, availability, fit_shrink, matchup_forecast_version, realized_games,
                             realized_mean, realized_mean_enabled, recent_missed, return_plans, scoring_date,
                             season_mean, team_dates)
from .injury_feed import TABLE as FEED_TABLE, reports
from espn.lineup import scoring_items

log = logging.getLogger(__name__)


def _feed(db, now):
    """The newest saved injury-feed reports observed by now; {} when none are saved."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name=?", (FEED_TABLE,)).fetchone():
        return {}
    row = db.execute(f'SELECT payload FROM {FEED_TABLE} WHERE observed_at<=? ORDER BY observed_at DESC LIMIT 1',
                     (now.astimezone(timezone.utc).isoformat(),)).fetchone()
    return reports(json.loads(row[0])) if row else {}


def _rest(store, account, season, now):
    from . import autopilot
    try:
        enabled = autopilot.config(store)['rest_risk'] == 'on'
    except autopilot.ConfigError:
        enabled = True
    return autopilot.rest_read(store.db, account['id'], season, now, enabled=enabled)


def expected(store, account, team, payload, playing, day, now):
    """{player_id: (mean × P(play), source, detail)} for one roster on one scoring day."""
    season = payload.get('seasonId') or account['season']
    as_of = scoring_date(now)
    day = str(day)
    matchup = (payload.get('status') or {}).get('currentMatchupPeriod')
    params = learned.connect()
    try:
        chosen = learned.champion(params, account['id'], season, matchup)
    finally:
        if params is not None:
            params.close()
    shrink = fit_shrink(store.db, account['id'], season, as_of=now.isoformat())['factor']
    chosen = learned.with_cluster_factors(chosen, store.db, account['id'], season, now.isoformat(), shrink)
    version = matchup_forecast_version()
    missed = recent_missed(store.db, account['id'], season, now.isoformat()) if version == MATCHUP_V22 else {}
    season_days = cached_schedule(store, season).get('days') or {}
    rest = _rest(store, account, season, now)
    # realized-mean-v1: start values shrink toward each player's realized per-game, like matchup v2.2's mean.
    realized = (realized_games(store.db, account['id'], season, now, scoring_items(payload) or None)
                if realized_mean_enabled() else {})
    roster = [e['playerPoolEntry']['player'] for e in (team.get('roster') or {}).get('entries', [])
              if (e.get('playerPoolEntry') or {}).get('player')]
    playing = set(playing or ())
    plans = return_plans(((p['id'], p.get('proTeamId'), p.get('injuryStatus', 'UNKNOWN')) for p in roster),
                         _feed(store.db, now), as_of, {day: {t: {} for t in playing}}, season_days)
    token = learned.CURRENT.set(chosen)
    try:
        values = {}
        for p in roster:
            mean = season_mean(p, season)
            if mean is None:
                continue
            team_id = p.get('proTeamId')
            # Team games between today and this day: 0 means this is his next game, as the capture counts it.
            before = sum(as_of <= d < day for d in team_dates(season_days, team_id))
            chance = availability(p.get('injuryStatus', 'UNKNOWN'), day, as_of, next_game=before == 0,
                                  plan=plans.get(p['id']),
                                  **({'missed': missed.get(p['id']), 'game_index': before} if version == MATCHUP_V22 else {}))
            factor = rest.get('factors', {}).get(str(p['id']), {}).get(day, 1.0)
            per_game = realized_mean(max(0, mean) * learned.production_factor(p, season, shrink), realized.get(p['id']))
            values[p['id']] = (per_game * chance['p_play'] * factor, version, {
                'mean': round(per_game, 2), 'p_play': round(chance['p_play'], 3),
                'rule': chance['availability_rule'], **({'rest': round(factor, 3)} if factor != 1.0 else {})})
        return values
    finally:
        learned.CURRENT.reset(token)


def valuer(store, account, day, now=None, errors=None):
    """run_lineup's `values` hook for `day`. A failed read values nobody, so every player falls back to
    ESPN by name in the run (and `errors` gets the reason): a lineup is never skipped for want of a value."""
    def values(team, payload, period, playing):
        try:
            return expected(store, account, team, payload, playing, day, now or datetime.now(timezone.utc))
        except (sqlite3.Error, ValueError, KeyError, TypeError) as error:
            log.warning('Lineup values unavailable; ESPN values used: %s', type(error).__name__)
            if errors is not None:
                errors.append(type(error).__name__)
            return {}
    return values
