"""Private scenario-v2 assumptions, shared by matchup and market forecasts."""
import json
import math
import os
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo
from espn.lineup import _applied_total, player_value
from .learned import value as parameter_value

SOURCE = 'espn_season_projection_average'
ACTIVE_PLAY = .97
DTD_PLAY = .60  # Provisional estimate: only nine settled DTD games in the Oct 29 audit.
OUT_RETURN = .15
OUT_WAIT_DAYS = 2
# DAY_TO_DAY is a next-game designation, and dtd_play is fit on next-game rows only.
# It applies to the next game and to games within this many days of as_of; later
# games use ACTIVE play. Set 2026-11-06 (owner bug fix); unvalidated beyond the window.
DTD_WINDOW_DAYS = 3
SHRINK_PRIOR = 50
# ESPN 2025-26 league-scored played games: 430 players (25+ games), 24,972 games.
SPREAD_SD_SCALE = 4.32
SPREAD_SD_POWER = .34
SPREAD_CV_MIN = .30
SPREAD_CV_MAX = 1.00


# Owner promotion 2026-11-11: "Act on it man". Evidence: docs/availability-horizon.md.
ACTIVE_NEXT_PLAY = .945  # 1,958 saved ACTIVE, zero-missed next-game outcomes.
ACTIVE_LONG_PLAY = .7727372342756959  # 890 rotation seasons, 73,008 opportunities.
ACTIVE_DECAY_DAYS = 14  # Fixed grid fit on 593,764 origin-target pairs in 2022.


def availability_version():
    version = os.environ.get('COURTSIDE_ACTIVE_AVAILABILITY', 'horizon-v1')
    if version not in {'horizon-v1', 'flat-0.97'}:
        raise ValueError('COURTSIDE_ACTIVE_AVAILABILITY must be horizon-v1 or flat-0.97')
    return version


def active_probability(day, as_of):
    """Pooled ACTIVE horizon law; explicit rollback preserves the old learned rate."""
    if availability_version() == 'flat-0.97':
        return ACTIVE_PLAY
    ahead = max(0, (date.fromisoformat(str(day)) - date.fromisoformat(str(as_of))).days - 1)
    return ACTIVE_LONG_PLAY + (ACTIVE_NEXT_PLAY - ACTIVE_LONG_PLAY) * math.exp(-ahead / ACTIVE_DECAY_DAYS)


# Matchup forecast version (owner, 2026-11-14: "Fix all ... let's fix forward"). matchup v2.2 adds
# streaming credit, the recent-missed availability rule and a narrower pregame spread. It passed its dev
# bar but missed the holdout's no-worse bound at 6d (protocol-v22). Owner-promoted early, 2026-11-14:
# "yes switch to 2.2". v2.2 leads; every capture saves v2 beside it as the prospective tripwire;
# COURTSIDE_MATCHUP_FORECAST=v2 is the exact rollback. docs/forecast-v2.md#matchup-v22.
MATCHUP_V2 = 'matchup-v2'
MATCHUP_V22 = 'matchup-v2.2'
# Pregame player CV multiplier, fit on the dev 2020-2025 league-sim replay under v2.2's other changes
# (protocol-v22: margin z SD to 1 over grid .80-1.00; replications 8-9, 8,693 forecasts). z SD was .84 at
# 1.00 and .93 at .80, never 1, so the rule took the grid floor: research/matchup_moments/spread-fit-v22-2026-11-14.json.
MATCHUP_V22_SPREAD = .80


# realized-mean-v1 (owner 2026-11-17 after rostered-realized-v1 passed, docs/forecast-v2.md#realized-mean):
# a per-game mean shrinks toward the player's realized FPTS per played game this season at K games' weight.
REALIZED_VERSION = 'realized-mean-v1'
REALIZED_K = 10


def realized_mean_enabled():
    """COURTSIDE_REALIZED_MEAN=off restores the projection-only means of matchup v2.2, the lineup's start
    values and the trade lens exactly. Autopilot has its own switches (--fa-realized, --roster-realized)."""
    value = os.environ.get('COURTSIDE_REALIZED_MEAN', 'on')
    if value not in {'on', 'off'}:
        raise ValueError('COURTSIDE_REALIZED_MEAN must be on or off')
    return value == 'on'


def realized_games(db, account_id, season, now, scoring=None):
    """{player_id: (FPTS sum, played games)} over settled played box lines known at `now`: dnp False, tip
    before `now`, observed by `now`, every scoring stat present, one line per event. DNPs are left out
    because availability is modelled separately. Scoring defaults to the league items breakouts saved.
    Missing tables or scoring give {}."""
    from .breakouts import score
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if scoring is None and 'breakout_forecasts' in tables:
        row = db.execute('SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=? '
                         'ORDER BY tipoff DESC LIMIT 1', (account_id, season)).fetchone()
        scoring = (json.loads(row[0]).get('scoring') or None) if row else None
    if not scoring or 'breakout_games' not in tables:
        return {}
    stamp = lambda value: datetime.fromisoformat(value.replace('Z', '+00:00'))
    seen, players = set(), {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account_id, season)):
        try:
            game = json.loads(raw)
            tip, observed = stamp(game['tipoff']), stamp(game['observed_at'])
            stats = {int(k): v for k, v in game['stats'].items()}
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        key = (pid, game.get('event_id'))
        if (game.get('dnp') is not False or not tip < now or not observed <= now or key in seen
                or not all(w['stat_id'] in stats for w in scoring)):
            continue
        seen.add(key)
        total, n = players.get(int(pid), (0.0, 0))
        players[int(pid)] = (total + score(stats, scoring), n + 1)
    return players


def realized_mean(mean, played, *, scale=1.0, k=REALIZED_K):
    """(realized sum + k x mean x scale) / (n + k) / scale: the shrink is taken in the post-shrink space
    the test scored (scale = the shared shrink a caller applies afterwards), so realized points are never
    shrunk twice. No played games returns `mean`."""
    if not played or not played[1] or not isinstance(mean, (int, float)) or not math.isfinite(mean):
        return mean
    scale = scale if isinstance(scale, (int, float)) and scale > 0 else 1.0
    total, n = played
    return max(0.0, (total + k * mean * scale) / (n + k) / scale)


def matchup_forecast_version():
    version = os.environ.get('COURTSIDE_MATCHUP_FORECAST', 'v2.2')
    if version not in {'v2.2', 'v2'}:
        raise ValueError('COURTSIDE_MATCHUP_FORECAST must be v2.2 or v2')
    return MATCHUP_V22 if version == 'v2.2' else MATCHUP_V2


# recent-missed-v1: an ESPN-ACTIVE player who missed his team's last game(s) plays his next one far
# less often than the ACTIVE curve says. Live durability-v1 panel, next game, 2026-11-14 (box lines,
# so inactive games are missing and these rates run high): missed 1 played 82/145 (.566), missed 2+
# 51/123 (.415); missed 0 played .944 of 2,327 (the curve's .945). The gap closes by RECOVERY per later
# team game: pooled fit .753 on the dev 2020-2025 league-sim replay (missed 1-3, games 0-3 ahead).
# Opt-in by `missed=`: only matchup v2.2 passes it. docs/forecast-v2.md#availability-recent-missed.
RECENT_MISSED_NEXT = {1: 82/145, 2: 51/123}
RECENT_MISSED_RECOVERY = .75
RECENT_MISSED_VERSION = 'recent-missed-v1'


def recent_missed_play(p, missed, game_index):
    """ACTIVE play probability after `missed` straight team games without minutes; game_index 0 = next game."""
    if not missed or missed < 1:
        return p
    floor = RECENT_MISSED_NEXT[min(int(missed), 2)]
    if floor >= p:
        return p
    return p - (p - floor) * RECENT_MISSED_RECOVERY ** max(0, game_index)


def recent_missed(db, account_id, season, as_of):
    """{player id: straight team games without minutes before as_of}, from box lines observed by then.

    Players without a saved box line are absent: the rule then leaves them on the ACTIVE curve.
    """
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='breakout_games'").fetchone():
        return {}
    cutoff = datetime.fromisoformat(str(as_of).replace('Z', '+00:00'))
    lines = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account_id, season)):
        try:
            g = json.loads(raw)
            tip = datetime.fromisoformat(g['tipoff'].replace('Z', '+00:00'))
            observed = datetime.fromisoformat(g['observed_at'].replace('Z', '+00:00'))
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        if g.get('unreadable') or not (tip < cutoff and observed <= cutoff):
            continue
        if not g.get('dnp') and g.get('minutes') is None:
            continue
        lines.setdefault(pid, []).append((tip, bool(g.get('dnp')) or not (g.get('minutes') or 0) > 0))
    out = {}
    for pid, games in lines.items():
        missed = 0
        for _, sat in sorted(games, reverse=True):
            if not sat:
                break
            missed += 1
        out[pid] = missed
    return out


# out-missed-v1 (matchup v2.4 SHADOW, protocol matchup-moments-v24, 2026-11-15): an OUT player without a
# return date plays his games after OUT_WAIT_DAYS at a rate that falls with straight team games missed,
# instead of the flat out_return. Rates fit on league-sim seasons 2011-2019 (OUT = missed the team's last two
# games, as-of ppg >= 15, games 3-6 days out): research/matchup_moments/curve-v24-2026-11-15.json. It passed
# dev 2020-2025 and the reused 2026 holdout (look 3) against v2.2. Below 2 missed is outside the fit: flat.
# Opt-in by `out_missed=`: only the saved v2.4 shadow passes it. docs/forecast-v2.md#matchup-v24.
MATCHUP_V24 = 'matchup-v2.4'
OUT_MISSED_VERSION = 'out-missed-v1'
OUT_MISSED_BINS = ((2, 2), (3, 5), (6, 10), (11, None))
OUT_MISSED_RATES = (.468, .334, .216, .105)


def out_missed_return(missed):
    """Later-game play rate for an OUT player after `missed` straight team games; None below the fit (< 2)."""
    if missed is None or missed < 2:
        return None
    for (lo, hi), rate in zip(OUT_MISSED_BINS, OUT_MISSED_RATES):
        if hi is None or missed <= hi:
            return rate


def out_missed(db, account_id, season, as_of, teams, season_days):
    """{player id: team games since his last game with minutes}, before as_of's Pacific date.

    teams: {player id: pro team id}; season_days: the cached NBA schedule ({ISO date: [team ids]}). Box lines
    skip inactive games, so the count comes from the team schedule after the last played line. A player with
    no played line observed by as_of is unknown and left out (the flat rule applies).
    """
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='breakout_games'").fetchone() or not season_days:
        return {}
    cutoff = datetime.fromisoformat(str(as_of).replace('Z', '+00:00'))
    if cutoff.tzinfo is None:
        cutoff = cutoff.replace(tzinfo=timezone.utc)
    today = cutoff.astimezone(ZoneInfo('America/Los_Angeles')).date().isoformat()
    last = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account_id, season)):
        if pid not in teams:
            continue
        try:
            g = json.loads(raw)
            tip = datetime.fromisoformat(g['tipoff'].replace('Z', '+00:00'))
            observed = datetime.fromisoformat(g['observed_at'].replace('Z', '+00:00'))
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        if g.get('unreadable') or g.get('dnp') or not (g.get('minutes') or 0) > 0:
            continue
        if not (tip < cutoff and observed <= cutoff):
            continue
        played = tip.astimezone(ZoneInfo('America/Los_Angeles')).date().isoformat()
        last[pid] = max(last.get(pid, played), played)
    return {pid: sum(1 for d, ts in season_days.items() if teams[pid] in ts and played < d < today)
            for pid, played in last.items()}


def spread_cv(mean):
    """Average-based spread only; own early-season volatility did not persist."""
    if mean <= 0:
        return SPREAD_CV_MAX
    return max(SPREAD_CV_MIN, min(SPREAD_CV_MAX, SPREAD_SD_SCALE * mean**SPREAD_SD_POWER / mean))


def season_mean(player, season):
    value = next((s.get('appliedAverage') for s in player.get('stats', [])
                  if s.get('seasonId') == season and s.get('statSourceId') == 1
                  and s.get('statSplitTypeId') == 0), None)
    return value if isinstance(value, (int, float)) and math.isfinite(value) else None


PROJECTION_SOURCE = 'season_projection_average'


def restrict_to_projection(player, season, *, fallback):
    """Keep only ESPN season-projection splits on `player`, in place.

    With `fallback`, a player without one keeps every stat so player_value can
    reach its legacy recent/season rates (season v1's "Recent-average fallback").
    """
    stats = [s for s in player.get('stats', []) if s.get('statSourceId') == 1
             and s.get('statSplitTypeId') == 0 and s.get('seasonId', season) == season]
    if stats or not fallback:
        player['stats'] = stats


GP_STAT = '42'
# ESPN actual splits by statSplitTypeId: 0 season, 1 last 7 days, 2 last 15, 3 last 30
# (verified on the live league payload by games played). player_value calls 2 "recent7".
PER_GAME_SPLITS = ((2, 'recent15_per_game'), (0, 'season_per_game'))


def per_game_fallback(player, items, season):
    """(points per game played, source) from the last-15-day split, else the season split.

    None when neither has games played. player_value's legacy rates divide by
    calendar days, so they undervalue anyone who missed games or had off days.
    """
    for split, source in PER_GAME_SPLITS:
        stat = next((s for s in player.get('stats', []) if s.get('seasonId', season) == season
                     and s.get('statSourceId') != 1 and s.get('statSplitTypeId') == split), None)
        games = (stat or {}).get('stats', {}).get(GP_STAT)
        total = _applied_total(stat, items) if stat else None
        if isinstance(games, (int, float)) and games > 0 and total is not None:
            return total / games, source
    return None


def season_prior(player, items, season):
    """(per-game value, source) for private season forecasts: projection, else fallback.

    The fallback is per_game_fallback, else player_value's legacy rate when no
    split has games played. Season v1's public basis keeps the legacy rate only;
    it never calls this. Source 'none' returns no value; callers must fail closed.
    """
    player = dict(player)
    restrict_to_projection(player, season, fallback=True)
    value, source = player_value(player, items, -1, season)
    # Also when player_value finds nothing: it ignores a season-only actual split.
    if source != PROJECTION_SOURCE:
        value, source = per_game_fallback(player, items, season) or (value, source)
    return (value, source) if source != 'none' else (None, source)


# Provisional ESPN injury-feed rules (2026-11-03); unvalidated, see injury_feed.score.
# OUT/IR with a valid returnDate: 0 before it, DAY_TO_DAY play at the first scheduled
# game on/after it, ACTIVE play afterwards. A returnDate that has passed still uses
# this plan: with the full NBA schedule its first game back may already be behind
# us (every remaining game ACTIVE); with remaining games only, the first remaining
# game is conservatively the first game back. Never the .15 default for that reason.
# OUT/IR Personal without a usable date misses only the next game, then ACTIVE.
# Any other OUT/IR keeps the default rule. Fantasy status always gates the feed:
# a DAY_TO_DAY player stays DAY_TO_DAY even when the feed lists a returnDate.
OUT_STATUSES = frozenset({'OUT', 'INJURY_RESERVE'})
RETURN_DATE_SOURCE = 'espn_return_date'
DEFAULT_SOURCE = 'default'
PERSONAL_TYPE = 'Personal'
# availability_rule: which branch set p_play. Only 'default' is the fallback rule;
# a Personal next-game miss is labelled default-sourced but is not the .15 OUT rule.
DEFAULT_RULE = 'default'
RULES = ('return_date_before', 'return_date_first_game', 'return_date_after', 'recent_missed',
         'personal_next_game', 'personal_after', DEFAULT_RULE)


def return_plan(status, report, as_of, game_dates, *, full_schedule=False):
    """As-of injury-feed inputs for one player, or None for the default rule.

    game_dates are the player's known scheduled dates (ISO). full_schedule says
    they include the season's completed dates too, so a passed returnDate can find
    its actual first game back. A first game back beyond them stays unknown, so
    every known date on/after the return date is DAY_TO_DAY and earlier ones 0.
    """
    if status not in OUT_STATUSES or not isinstance(report, dict):
        return None
    as_of = str(as_of)
    try:
        returns = date.fromisoformat(report.get('return_date') or '').isoformat()
    except (TypeError, ValueError):
        returns = None
    dates = sorted(set(game_dates))
    base = {'injury_type': report.get('type'), 'reported_at': report.get('date'), 'feed_status': report.get('status'),
            'schedule_basis': 'season' if full_schedule else 'remaining'}
    if returns is not None:
        return {**base, 'availability_source': RETURN_DATE_SOURCE, 'rule': 'return_date', 'return_date': returns,
                'return_date_passed': returns < as_of, 'first_back': next((d for d in dates if d >= returns), None)}
    if report.get('type') == PERSONAL_TYPE:
        return {**base, 'availability_source': DEFAULT_SOURCE, 'rule': 'personal_undated', 'return_date': None,
                'missed_game': next((d for d in dates if d >= as_of), None)}
    return None


def availability(status, day, as_of, *, next_game=False, plan=None, dtd=None, out_return=None, active=None,
                 missed=None, game_index=None, out_missed=None):
    """Shared per-game play probability, source and rule for every live forecast.

    missed/game_index: recent-missed-v1, passed only by matchup v2.2; None keeps the prior rule.
    out_missed: out-missed-v1, passed only by the matchup v2.4 shadow; None keeps the flat out_return.
    """
    dtd = parameter_value('dtd_play') if dtd is None else dtd
    explicit_active = active
    active = parameter_value('active_play') if active is None else active
    day = str(day)
    if status in OUT_STATUSES and plan:
        if plan['rule'] == 'return_date':
            first = plan.get('first_back')
            rule = ('return_date_before' if day < plan['return_date'] else
                    'return_date_first_game' if first is None or day <= first else 'return_date_after')
            p = {'return_date_before': 0.0, 'return_date_first_game': dtd, 'return_date_after': active}[rule]
            return {'p_play': p, 'availability_source': RETURN_DATE_SOURCE, 'availability_rule': rule}
        if plan['rule'] == 'personal_undated':
            missed = plan.get('missed_game')
            out = next_game or missed is None or day <= missed
            return {'p_play': 0.0 if out else active, 'availability_source': DEFAULT_SOURCE,
                    'availability_rule': 'personal_next_game' if out else 'personal_after'}
    if status in OUT_STATUSES:
        out_return = parameter_value('out_return') if out_return is None else out_return
        offset = (date.fromisoformat(day) - date.fromisoformat(str(as_of))).days
        rate = out_missed_return(out_missed)
        if rate is not None and not (next_game or offset <= OUT_WAIT_DAYS):
            return {'p_play': rate, 'availability_source': DEFAULT_SOURCE, 'availability_rule': 'out_missed',
                    'missed': int(out_missed)}
        p = 0.0 if next_game or offset <= OUT_WAIT_DAYS else out_return
    elif status == 'DAY_TO_DAY':
        offset = (date.fromisoformat(day) - date.fromisoformat(str(as_of))).days
        p = dtd if next_game or offset <= DTD_WINDOW_DAYS else active
    else:
        horizon = status == 'ACTIVE' and explicit_active is None and active == ACTIVE_PLAY
        p = active_probability(day, as_of) if horizon else active
        if horizon and missed:
            index = 0 if next_game else game_index if game_index is not None else 1
            adjusted = recent_missed_play(p, missed, index)
            if adjusted < p:
                return {'p_play': adjusted, 'availability_source': DEFAULT_SOURCE,
                        'availability_rule': 'recent_missed', 'missed': int(missed)}
    return {'p_play': p, 'availability_source': DEFAULT_SOURCE, 'availability_rule': DEFAULT_RULE}


def play_probability(status, day, as_of, *, next_game=False, dtd=None, out_return=None, plan=None):
    return availability(status, day, as_of, next_game=next_game, plan=plan, dtd=dtd, out_return=out_return)['p_play']


def team_dates(season_days, team):
    """A pro team's dates in the cached full NBA schedule ({ISO date: [team ids]})."""
    return [d for d, teams in (season_days or {}).items() if team in teams]


def return_plans(players, reports, as_of, schedule, season_days=None):
    """players: (id, pro team, status); schedule: {ISO date: {pro team: game}}.

    season_days: the cached full NBA schedule, when available, so a passed
    returnDate is judged from its actual first scheduled game back.
    """
    plans = {}
    for pid, team, status in players:
        dates = [d for d, games in schedule.items() if team in games
                 and (games[team] or {}).get('state') not in {'post', 'final'}]
        if season_days:
            dates += team_dates(season_days, team)
        plan = return_plan(status, (reports or {}).get(pid), as_of, dates, full_schedule=bool(season_days))
        if plan:
            plans[pid] = plan
    return plans


def fit_shrink(db, account_id, season, *, as_of=None, prior=None):
    """Only frozen, pregame ACTIVE starters settled by the capture timestamp."""
    prior = parameter_value('shrink_prior') if prior is None else prior
    cutoff = as_of or datetime.now(timezone.utc).isoformat()
    result = {'factor': 1.0, 'n': 0, 'ratio': None, 'prior_n': prior, 'excluded_dnp': 0,
              'as_of': cutoff, 'source': 'settled minutes-v1 ACTIVE starters who played'}
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='lab_forecasts'").fetchone():
        return result
    actual_sum = baseline_sum = 0.0
    columns = {c[1] for c in db.execute('PRAGMA table_info(lab_forecasts)')}
    extras = ','.join(c if c in columns else 'NULL' for c in ('outcome_source', 'played'))
    for raw, actual, settled, tipoff, source, appeared in db.execute(
            f"""SELECT payload,actual,settled_at,tipoff,{extras} FROM lab_forecasts
               WHERE account_id=? AND season=? AND version='minutes-v1' AND actual IS NOT NULL""",
            (account_id, season)):
        row = json.loads(raw)
        try:
            utc = lambda v: datetime.fromisoformat(v.replace('Z', '+00:00'))
            baseline = row.get('baseline')
            eligible = (row.get('starter_at_capture') is True and row.get('injury_at_capture') == 'ACTIVE'
                        and utc(row['captured_at']) < utc(tipoff) <= utc(settled) <= utc(cutoff)
                        and isinstance(baseline, (int, float)) and math.isfinite(baseline) and baseline > 0
                        and math.isfinite(actual))
        except (KeyError, TypeError, ValueError):
            eligible = False
        # Availability is modelled separately. ESPN settles a DNP as an ordinary zero.
        if eligible and (not appeared if appeared is not None else source == 'confirmed_dnp' or actual == 0):
            result['excluded_dnp'] += 1
        elif eligible:
            result['n'] += 1
            actual_sum += actual
            baseline_sum += baseline
    if result['n']:
        result['ratio'] = actual_sum / baseline_sum
        weight = result['n'] / (result['n'] + prior)
        result['factor'] = max(.75, min(1.0, 1 + weight * (result['ratio'] - 1)))
    return result


def model_metadata(shrink=None, *, basis='private_v2'):
    """Display contract; probabilities and fit come from the actual shared model."""
    if basis == 'public_v1':
        return {'version': 'scenario-v1', 'basis': basis, 'label': 'public v1 basis',
                'description': 'Frozen ESPN projection and variance scenario; no private health/shrink fit.'}
    return {'version': 'scenario-v2', 'basis': basis, 'label': 'Courtside v2: health-adjusted',
            'availability': {'version': availability_version(),
                             'ACTIVE': active_probability('2000-01-01', '2000-01-01'),
                             'ACTIVE_long_run': ACTIVE_LONG_PLAY, 'ACTIVE_decay_days': ACTIVE_DECAY_DAYS, 'DAY_TO_DAY': parameter_value('dtd_play'),
                             'DAY_TO_DAY_window_days': DTD_WINDOW_DAYS, 'DAY_TO_DAY_later': 'ACTIVE', 'OUT_next_game': 0,
                             'OUT_later': parameter_value('out_return'), 'OUT_wait_days': OUT_WAIT_DAYS,
                             'OUT_return_date': {'before': 0, 'first_game': 'DAY_TO_DAY', 'later': 'ACTIVE',
                                                 'passed_date': 'kept; first game back from the known schedule',
                                                 'source': RETURN_DATE_SOURCE, 'status': 'provisional; not validated'},
                             'OUT_personal_undated': {'next_game': 0, 'later': 'ACTIVE'}},
            'shrink': shrink or {'factor': 1.0, 'n': 0},
            'description': 'Provisional availability assumptions, fitted mean shrink and scenario variance; not calibrated odds.'}


def scoring_date(now):
    return now.astimezone(ZoneInfo('America/Los_Angeles')).date().isoformat()


# Private season-v2 forecasts and prospective checks only; public season-v1 is frozen.
SEASON_V2_VERSION = 'season-v2'
SEASON_V2_LABEL = 'Season v2'
SEASON_V2_RANGE_LABEL = '80% range of final wins (10th–90th percentile of simulated seasons)'
SEASON_V2_ABSENCE_LABEL = 'historical inferred-absence rate (lower bound; not injury evidence)'
SEASON_V2_ESTIMATED_LABEL = ('Players without an ESPN season projection use a per-game recent-actuals '
                             'fallback (last 15 days, else season; listed in estimated); none at all fails closed.')
SEASON_V2_TRANSFER_LABEL = 'Assumption: E1 actuals-prior blend transferred to ESPN projection prior.'
SEASON_V2_STRENGTH_LABEL = 'player-mean uncertainty omitted; 80% wins range likely too narrow'
SEASON_V2_CHAMPION = 'handset-2026-11-01'
SEASON_V2_CURRENT_AVAILABILITY = 'shared forecast_model.availability for every date (matchup rule, ESPN return dates when reported)'
SEASON_V2_CURRENT_PLAY = {'ACTIVE': ACTIVE_PLAY, 'DAY_TO_DAY': DTD_PLAY, 'OUT_later': OUT_RETURN}  # Hand-set; never promoted.
SEASON_V2_OUT_LATER_SENSITIVITY = (0.0, .3)  # The matchup v2 scenario band's default-OUT return grid.
SEASON_V2_OUT_LATER_LABEL = 'shared default OUT rule for every later date; hand-set, unvalidated at season horizons'
SEASON_V2_SEASON_ENDING = ()  # Require id, added, source URL, inclusive until; no sourced entries.
SEASON_V2_ADD_CAP = 7
SEASON_V2_REPLACEMENT_RANKS = (8, 12)
SEASON_V2_REPLACEMENT_LABEL = 'Assumption: mean projection of pregame free agents ranked 8–12; common position eligibility; same level for every team; absence vacancies only, no streaming.'
SEASON_V2_EVIDENCE_DIRECTORY = 'season-v2-backtest-look2-7b47b549-20261102'
SEASON_V2_EVIDENCE_SEASONS = ('2024', '2025', '2026')
SEASON_V2_CENTRAL_ABSENCE_SEASON = '2026'
SEASON_V2_QUANTILES = (.1, .9)
SEASON_V2_STRENGTH_ADDENDUM = 'strength-2025.json'
SEASON_V2_STRENGTH_SD = 0.0  # Retained fit lacks ROS mean-error/noise terms for the approved MoM split.
SEASON_V2_SENSITIVITY_TRIALS = 1000
SEASON_V2_MIN_COMPLETED_SPELLS = 30
SEASON_V2_MIN_MATCHUPS = 60
SEASON_V2_1W_BRIER_TOLERANCE = .005
SEASON_V2_ROS_COVERAGE_MIN = .70
SEASON_V2_ROS_COVERAGE_MAX = .90
SEASON_V2_HORIZONS = ('1w', '4w', 'ROS')
SEASON_V2_WEEKS = {'1w': 1, '4w': 4, 'ROS': None}
SEASON_V2_CORRELATION_DEFAULT = 0.0
SEASON_V2_GP_STAT = GP_STAT
SEASON_V2_PREGAME_ZONE = 'America/Los_Angeles'
SEASON_V2_WALL_SECONDS = 150  # Real lineups cost about 71 s at idle; the minutes shadow adds one simulation (about 90 s).
# Private frozen TUNE dispersion candidate beside the evidence files; never in git.
SEASON_V2_DISPERSION_FILE = 'dispersion-tune-2025.json'
SEASON_V2_DISPERSION_ARM = 'v2_no_replacement_crossfit'
SEASON_V2_DISPERSION_LABEL = ('season-v2.1: season-v2 without the replacement pool, matchup margins widened about '
                              'their weekly mean by the frozen TUNE cross-fitted scale (1w band for one-week windows, '
                              '2w+ otherwise). Sealed TEST look 1 passed 2026-11-03. Playoff odds use scaled wins with raw '
                              'points tiebreaks and playoff rounds, and are unvalidated.')
# season-v2.1 is the frozen v2_scaled arm above, promoted by the owner on 2026-11-03
# for the private season view and private trade odds (4w and ROS outputs only).
SEASON_V21_VERSION = 'season-v2.1'
SEASON_V21_LABEL = 'Season v2.1'
# The approved candidate's identity: only this frozen arm and these scales may be labeled season-v2.1.
SEASON_V21_CANDIDATE_SHA256 = '4cb21c6ca7998605af4fdc8c64b87b4091f75bb2be01691e00328478e8c26ada'
SEASON_V21_SCALES = {'1w': 1.325, '2w+': 1.9}
SEASON_V21_PROMOTION = 'owner 2026-11-03 after sealed TEST look test-look-1-225a5a91f41b599e passed'
SEASON_V1_FALLBACK_LABEL = 'Season v1'
# Season v3 private shadow arms: all-TUNE refits frozen in the research shortlist
# (sleeper-nba-2025/tune/v3-candidates-20261104T011217356060000Z). Never promoted:
# they share season-v2.1's no-replacement draws and are scored only by the #71
# prospective gate against season-v1 and season-v2.1. Band key: k = week - current + 1.
SEASON_V3_SHORTLIST_SHA256 = '7ce72b1a701d5e5b580b6b2ffe414a29161dd93cc6224567e69be59736d832f2'
SEASON_V3_X1_ADDENDUM_SHA256 = 'a2f91605151db533461c5220157023b6a31acdd82dc33da3fbcbd96aeb7f85dd'
SEASON_V3_ARMS = {
    'v3_offset_bands': {'scales': {'k1': 1.3, 'k2_4': 1.75, 'k5p': 2.4}, 'gamma': 0,
                        'label': 'season v3 shadow (C3a): season-v2 without the replacement pool, each matchup margin '
                                 'widened about its weekly mean by its week-offset band (k=1 | 2-4 | 5+). Not promoted.'},
    'v3_x1': {'scales': {'k1': 1.4, 'k2_4': 1.8, 'k5p': 2.325}, 'gamma': 25,
              'label': 'season v3 exploratory shadow (X1): the C3a week-offset bands plus a mean shift of 25 points '
                       'per weekly add-rate difference (completed FA/waiver adds per elapsed week before the current '
                       'matchup, league-centred). Registered after results were seen; earns no confirmation credit.'},
    # The season v3 climb's one accepted step (docs/season-v3-climb.md), scored prospectively here
    # after its TEST look failed. Its assumptions and the private slope file live in season_v2.py.
    'v3_minutes': {'scales': SEASON_V21_SCALES, 'gamma': 0,
                   'label': 'season v3 shadow (climb step 1, recent_minutes_means): season-v2.1 with each player\'s '
                            'mean scaled by clamp(m_hat / m_E1, 0.5, 1.5), where m_E1 blends prior-season and '
                            'season-to-date minutes with E1\'s ROS weight and m_hat moves it toward the last five '
                            'games by a slope frozen privately, fitted on 2024-25 only. Five played games required. '
                            'TEST look 2 failed at 4w; not promoted.'},
}


# The minutes shadow's own assumptions (its loader and arm live in season_v2.py). The slope file
# is private, beside the evidence files, never in git; fit_season is the ESPN id of 2024-25.
SEASON_V3_MINUTES_ARM = 'v3_minutes'
SEASON_V3_MINUTES_FILE = 'minutes-slope-2025.json'
SEASON_V3_MINUTES_FIT_SEASON = 2025
SEASON_V3_MINUTES_CLAMP = (.5, 1.5)
SEASON_V3_MINUTES_GAMES = 5  # Played games this season before the adjustment applies; also the recent window.


def season_v3_band(week, current):
    """The frozen week-offset band for a matchup `week` forecast from matchup `current`."""
    k = week-current+1
    if k < 1:
        raise ValueError('Week precedes the forecast origin')
    return 'k1' if k == 1 else 'k2_4' if k <= 4 else 'k5p'
# Owner switch (courtside season --forecast): which private season forecast leads.
SEASON_FORECASTS = (SEASON_V21_VERSION, 'season-v1')
