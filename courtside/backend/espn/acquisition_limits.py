"""Shared acquisition arithmetic from verified inclusive matchup dates."""
from datetime import date, timedelta
import math


def valid_count(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def matchup_counter(counter, current_matchup):
    """Normalize ESPN's current-matchup count, retaining evidence for zero.

    ESPN omits zero-add matchup keys. Only a complete, reconciling season
    breakdown proves that an absent current key is zero; missing data does not.
    Callers pass the league's current matchup, or the next one only at a matchup boundary
    (roster_swap.next_matchup_room).
    """
    def count(value):
        return valid_count(value) and int(value) == value

    unknown = {'used': None, 'verified': False, 'basis': 'Matchup acquisition counter unverified'}
    if not isinstance(counter, dict) or not count(current_matchup) or current_matchup < 1:
        return unknown
    totals = counter.get('matchupAcquisitionTotals')
    if not isinstance(totals, dict):
        return unknown
    key = str(int(current_matchup))
    if key in totals:
        used = totals[key]
        return ({'used': used, 'verified': True, 'basis': 'ESPN current matchup key'}
                if count(used) else unknown)
    season = counter.get('acquisitions')
    if count(season) and all(count(v) for v in totals.values()) and sum(totals.values()) == season:
        return {'used': 0, 'verified': True,
                'basis': 'inferred zero: matchup key absent, season totals reconcile'}
    return unknown


def scaled_allowance(rate, matchup, calendar):
    """ESPN's per-scoring-period rate times the matchup's game days.

    ESPN counts only scoring periods with at least one NBA game, so the
    calendar must carry ``game_days``: a flag for every period (or date) in
    the span. Partial or missing game-day evidence leaves the cap unverified.
    """
    if not valid_count(rate) or not calendar or calendar.get("matchup_id") != matchup:
        return None, None
    periods = calendar.get("scoring_periods")
    if periods is not None:
        if (not periods or not all(type(p) is int for p in periods)
                or sorted(periods) != list(range(min(periods), max(periods)+1))):
            return None, None
        keys = periods
        span = f"scoring periods {min(periods)}–{max(periods)}"
    else:
        try:
            start, end = date.fromisoformat(calendar["matchup_start"]), date.fromisoformat(calendar["through"])
        except (KeyError, TypeError, ValueError):
            return None, None
        keys = [(start + timedelta(days=i)).isoformat() for i in range((end - start).days + 1)]
        span = f"{start.isoformat()}–{end.isoformat()}"
    flags = calendar.get("game_days")
    if (not 1 <= len(keys) <= 14 or not isinstance(flags, dict) or set(flags) != set(keys)
            or not all(type(v) is bool for v in flags.values())):
        return None, None
    days = sum(flags.values())
    if not days:
        return None, None
    cap = rate * days
    cap = int(cap) if float(cap).is_integer() else cap
    return cap, f"ESPN rate {rate:g}/game day × {days} game days ({span}, {len(keys)} days)"
