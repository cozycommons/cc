"""Explicitly uncalibrated matchup scenarios; no ESPN writes."""
from . import jobs
import json
import hashlib
import copy
import math
import random
import re
import time
import traceback
from datetime import date, datetime, timedelta, timezone

from cryptography.fernet import InvalidToken
from espn.pacing import jittered
from espn.espn_client import EspnClient, EspnError
from espn.lineup import (find_member_team, plan_lineup, player_value, STARTING_SLOT_IDS, _applied_total,
                         scoring_items, _match_scheduled, _starting_instances, lineup_slot_counts, _period_date_map, _scoreboard_window, _normalize_member_id)
from espn.scoreboard import ScoreboardClient
from .storage import SQLiteStore
from .today import fetch_games
from . import roster_versions
from .logos import capture_logo
from .managers import first_name
from .acquisitions import roster_acquisition
from . import learned
from .forecast_model import (SOURCE, season_mean, availability, return_plans, fit_shrink, model_metadata, spread_cv,
                             matchup_forecast_version, recent_missed, out_missed, MATCHUP_V2, MATCHUP_V22,
                             MATCHUP_V22_SPREAD, MATCHUP_V24, OUT_STATUSES, realized_games, realized_mean,
                             realized_mean_enabled, REALIZED_VERSION)
from . import injury_feed
from .analytics_context import cached_schedule

VERSION = 'scenario-v2'
TRIALS = 20000
LEAGUE_TRIALS = 5000
REFRESH_SECONDS = 300
MAX_RETRY_SECONDS = 3600


class RolloverPending(ValueError):
    """ESPN's scoring day has advanced before its current matchup ID."""


def scoring_period_calendar(payload):
    """Some ESPN calendars map matchup IDs to IDs, not scoring days.

    Identity maps cannot establish daily boundaries; use verified saved bounds
    or the current matchup's actual score keys instead.
    """
    calendar = payload.get('settings', {}).get('scheduleSettings', {}).get('matchupPeriods', {})
    first = sorted(calendar, key=int)[:2]
    # ESPN's weekly ID map can contain multi-week playoff groups later.
    if first and all(list(calendar[key]) == [int(key)] for key in first):
        return {}
    return calendar


def chained_weekly_end(payload, season, previous, start, off_day=None):
    """Next weekly matchup end from the saved previous matchup's verified end.

    Only applies when ESPN maps matchups to week IDs (no daily calendar), the
    saved forecast is the immediately previous matchup of this season, it ended
    on a Sunday, and today falls inside the chained window. Merged weeks extend
    the window by their listed week count.
    """
    matchup = payload['status']['currentMatchupPeriod']
    if scoring_period_calendar(payload):
        return None
    weeks = payload.get('settings', {}).get('scheduleSettings', {}).get('matchupPeriods', {}).get(str(matchup))
    if not weeks or previous.get('matchup_id') != matchup-1 or previous.get('season') != season or not previous.get('through'):
        return None
    try:
        previous_end = date.fromisoformat(previous['through'])
    except (TypeError, ValueError):
        return None
    end = previous_end + timedelta(days=7*len(weeks))
    if previous_end.weekday() != 6 or not previous_end < start <= end:
        return None
    # A wrong saved Sunday could shorten a merged matchup; ESPN's current
    # matchup score keys must place this matchup's first day right after it.
    # Missing leading score days need independent confirmation as NBA off days.
    period = payload['scoringPeriodId']
    keys = [int(k) for m in payload.get('schedule', []) if m.get('matchupPeriodId') == matchup
            for side in ('home', 'away') for k in ((m.get(side) or {}).get('pointsByScoringPeriod') or {})
            if str(k).isdigit() and 0 < int(k) <= period]
    first_day = start - timedelta(days=period-min(keys)) if keys else start
    expected = previous_end + timedelta(days=1)
    if first_day < expected or (first_day > expected and
            (off_day is None or not all(off_day(expected+timedelta(days=i))
                                       for i in range((first_day-expected).days)))):
        return None
    return end


def forecast_window(payload, season, previous, through=None, scoreboard=None, off_day=None):
    period, matchup = payload['scoringPeriodId'], payload['status']['currentMatchupPeriod']
    mapping = _period_date_map(payload)
    if mapping:
        anchor = min(mapping)
        start = mapping[anchor] + timedelta(days=period-anchor)
    else:
        first = (scoreboard or ScoreboardClient()).first_regular_season_date(*_scoreboard_window(season))
        if first is None:
            raise ValueError('Cannot date the ESPN scoring period')
        start = first + timedelta(days=period-payload['status'].get('firstScoringPeriod', 1))
    periods = scoring_period_calendar(payload).get(str(matchup), [])
    if through is not None:
        source = 'operator_verified'
    elif period in periods:
        through, source = start + timedelta(days=max(periods)-period), 'espn_calendar'
    elif previous.get('matchup_id') == matchup and previous.get('season') == season and previous.get('through'):
        through, source = date.fromisoformat(previous['through']), 'saved_matchup_boundary'
    elif (chained := chained_weekly_end(payload, season, previous, start, off_day)) is not None:
        through, source = chained, 'chained_weekly_boundary'
    else:
        raise ValueError('Matchup calendar disagrees with ESPN scoring day; verify the end with simulate --through YYYY-MM-DD')
    if through < start and source == 'saved_matchup_boundary':
        raise RolloverPending('ESPN scoring day advanced before the matchup rollover; old scenario retained')
    if not 0 <= (through-start).days <= 13:
        raise ValueError('Matchup end must be within 13 days of the ESPN scoring date')
    return start, through, source


def matchup_boundary(payload, previous=None, ours_id=None, *, chained_start=None):
    """Current calendar wins; unproven legacy bounds cannot override current scores."""
    current = payload['scoringPeriodId']
    matchup = payload['status']['currentMatchupPeriod']
    if matchup == 1:
        return payload['status'].get('firstScoringPeriod', 1), 'first_scoring_period'
    calendar = scoring_period_calendar(payload)
    periods = calendar.get(str(matchup), [])
    if current in periods:
        return min(periods), 'scoring_period_calendar'
    prior = calendar.get(str(matchup-1), [])
    if prior and max(prior) < current:
        return max(prior)+1, 'scoring_period_calendar'
    saved = None
    if (previous and previous.get('matchup_id') == matchup and previous.get('season') == payload['seasonId']
            and previous.get('matchup_start') and isinstance(previous.get('period'), int)):
        saved = previous['period']-(date.fromisoformat(previous['date'])-date.fromisoformat(previous['matchup_start'])).days
        if previous.get('matchup_start_revision') == 2 and previous.get('matchup_start_source') in {'first_scoring_period', 'scoring_period_calendar', 'own_matchup_scores'}:
            return saved, previous['matchup_start_source']
    own = next((m for m in payload.get('schedule', []) if m.get('matchupPeriodId') == matchup
                and any((m.get(side) or {}).get('teamId') == ours_id for side in ('home', 'away'))), {}) if ours_id is not None else {}
    keys = [int(p) for side in ('home', 'away') for p in (own.get(side) or {}).get('pointsByScoringPeriod', {})
            if str(p).isdigit() and 0 < int(p) <= current]
    if chained_start is not None and (not keys or min(keys) >= chained_start):
        return chained_start, 'chained_weekly_boundary'
    if keys:
        return min(keys), 'own_matchup_scores'
    if saved is not None and previous.get('matchup_start_source') == 'chained_weekly_boundary':
        return saved, 'chained_weekly_boundary'
    return saved, 'legacy_saved_boundary' if saved is not None else None


def matchup_start_period(payload, previous=None, ours_id=None):
    return matchup_boundary(payload, previous, ours_id)[0]


def scope_matchup(result):
    """Repair display scope without rewriting historical roster records or forecasts.

    New captures carry the exact ESPN boundary. Legacy reports have no boundary;
    only exclude older rows that also lack both team totals, retaining all actuals.
    """
    result = copy.deepcopy(result)
    if not result.get('through') or not result.get('date'):
        return result
    end = result['through']
    exact = result.get('matchup_start')
    legacy_floor = (date.fromisoformat(end)-timedelta(days=6)).isoformat()
    def keep(row):
        day = row['date']
        if day > end:
            return False
        if exact:
            return day >= exact
        return day >= legacy_floor or any(isinstance(v, (int, float)) for v in (row.get('actual') or []))
    result['performance'] = [d for d in result.get('performance', []) if keep(d)]
    for entry in result.get('league', []):
        entry['history'] = [d for d in entry.get('history', []) if keep(d)]
        entry['days'] = [d for d in entry.get('days', []) if keep(d)]
        entry['player_benchmarks'] = {day: sides for day, sides in entry.get('player_benchmarks', {}).items() if keep({'date': day})}
    for key in ('benchmarks',):
        result[key] = {day: value for day, value in result.get(key, {}).items() if keep({'date': day})}
    return result


def remaining_fraction(game):
    if game['state'] == 'post':
        return 0
    if game['state'] == 'pre':
        return 1
    detail = game.get('detail', '')
    match = re.search(r'(\d+):(\d+)\s*-\s*([1-4])(?:st|nd|rd|th)', detail)
    if match:
        minutes, seconds, quarter = map(int, match.groups())
        return ((4-quarter)*12 + minutes + seconds/60)/48
    seconds_only = re.search(r'([0-9]+(?:\.[0-9]+)?)\s*-\s*([1-4])(?:st|nd|rd|th)', detail)
    if seconds_only:
        seconds, quarter = float(seconds_only[1]), int(seconds_only[2])
        return ((4-quarter)*12 + seconds/60)/48
    if 'Halftime' in detail:
        return .5
    # Quarter breaks and overtime: "End of 1st", "2:00 - OT", "End of 2OT".
    quarter_end = re.search(r'End of ([1-4])', detail)
    if quarter_end:
        return (4-int(quarter_end[1]))*12/48
    overtime = re.search(r'(\d+):(\d+)\s*-\s*\d*OT', detail)
    if overtime:
        return (int(overtime[1]) + int(overtime[2])/60)/48
    # ESPN switches to decimal seconds in overtime's final minute too.
    overtime_seconds = re.fullmatch(r'([0-9]+(?:\.[0-9]+)?)\s*-\s*\d*OT', detail)
    if overtime_seconds:
        return float(overtime_seconds[1])/2880
    if re.search(r'End of \d*OT', detail):
        return 0
    raise ValueError(f'Cannot estimate remaining game time: {detail!r}')


def legacy_simulate(days, scores, cv=.5, bias=.1, trials=TRIALS):
    rng = random.Random(71)
    wins = [0]*len(days)
    margins = []
    for _ in range(trials):
        totals = list(scores)
        scales = [max(.2, rng.gauss(1, bias)) for _ in scores]
        for i, day in enumerate(days):
            for side in range(2):
                for player in day['players'][side]:
                    mean = player['mean']*scales[side]
                    totals[side] += rng.gauss(mean, max(2, cv*mean))
            wins[i] += totals[0] > totals[1]
        margins.append(totals[0]-totals[1])
    margins.sort()
    return {'by_day': [round(w/trials*100, 1) for w in wins],
            'margin_80': [round(margins[int(trials*q)]) for q in (.1, .9)]}


def _stream(seed, *key):
    digest = hashlib.sha256(json.dumps([seed, *key], separators=(',', ':')).encode()).digest()
    return random.Random(int.from_bytes(digest, 'big'))


def player_draws(player, day, *, trials=TRIALS, cv=.5, seed=71, spread=1.0):
    """Independent play/outcome streams; adding/reordering players cannot shift draws.

    spread scales the pregame CV (matchup v2.2); its effect fades with the remaining fraction, so the
    in-game square-root law and shift fit on 2026-11-08 are unchanged near the end of games.
    """
    play = _stream(seed, player['id'], day, 'play')
    outcome = _stream(seed, player['id'], day, 'points')
    cv = player.get('cv', cv)
    fraction = player.get('remaining_fraction', 1)
    if spread != 1:
        cv *= spread ** fraction
    if fraction < 1:
        cv = min(2, cv / math.sqrt(fraction))
    sigma = math.sqrt(math.log1p(cv*cv))
    mean = max(0, player['mean'])
    # Pregame is lognormal; the live shift permits negative points at the same conditional mean.
    # The availability draw owns DNPs. Shift fit: docs/forecast-v2.md, 2026-11-08.
    values = []
    for _ in range(trials):
        factor = math.exp(sigma*outcome.gauss(0, 1)-sigma*sigma/2)
        points = mean * factor
        if fraction < 1:
            shift = 7/12  # 0.5833 points, the smallest passing negative-tail candidate.
            points = (mean + shift) * factor - shift
        values.append(points if play.random() < player.get('p_play', 1) else 0.0)
    return values


def _stream_fills(stream, side, day_key, *, trials, cv, seed, spread, draw_cache=None):
    """Per open start j of one side-day: fill decisions and a replacement streamer's draws.

    Keyed by (side, date, j), so scenarios that differ only in open starts or budget share draws.
    Both are seeded by that key, so draw_cache returns the same lists a fresh draw would (2026-11-23:
    redrawing them was 250 of the Plan build's 407 s, once per lead-guard date and drop).
    """
    out = []
    for j in range(stream['open']):
        key = ('stream', side, day_key, j, stream['mean'], stream['p_play'], trials, cv, seed, spread)
        pair = draw_cache.get(key) if draw_cache is not None else None
        if pair is None:
            fill = _stream(seed, 'stream-fill', side, day_key, j)
            streamer = {'id': f'stream-{side}-{j}', 'mean': stream['mean'], 'p_play': stream['p_play']}
            pair = ([fill.random() for _ in range(trials)],
                    player_draws(streamer, day_key, trials=trials, cv=cv, seed=seed, spread=spread))
            if draw_cache is not None:
                draw_cache[key] = pair
        out.append(pair)
    return out


def _trial_totals(days, scores, *, cv=.5, bias=.1, trials=TRIALS, seed=71, draw_cache=None, streams=None,
                  spread=1.0, stream_points=None):
    """streams (matchup v2.2): per side {'q', 'budget', 'days': [{'date', 'open', 'mean', 'p_play'}]};
    each open start fills with probability q while budget lasts, in date order. stream_points, two
    dicts, collects each side's mean streamed points by date."""
    totals = [[score]*trials for score in scores]
    scales = []
    for side in range(2):
        rng = _stream(seed, 'team', side)
        scales.append([max(.2, rng.gauss(1, bias)) for _ in range(trials)])
    budgets = [[s['budget']]*trials if s else None for s in (streams or (None, None))]
    by_day = []
    for index, day in enumerate(days):
        day_key = day.get('date', str(index))
        for side in range(2):
            for player in day['players'][side]:
                key = (player['id'], day_key, player['mean'], player.get('p_play', 1),
                       player.get('cv', cv), player.get('remaining_fraction', 1), trials, seed, spread)
                values = draw_cache.get(key) if draw_cache is not None else None
                if values is None:
                    values = player_draws(player, day_key, trials=trials, cv=cv, seed=seed, spread=spread)
                    if draw_cache is not None:
                        draw_cache[key] = values
                for trial, value in enumerate(values):
                    totals[side][trial] += value * scales[side][trial]
            stream = streams[side] if streams and streams[side] else None
            today = next((d for d in stream['days'] if d['date'] == day_key), None) if stream else None
            if today and today['open'] and stream['q'] > 0:
                budget, scale, total = budgets[side], scales[side], totals[side]
                added = 0.0
                for fills, values in _stream_fills(today, side, day_key, trials=trials, cv=cv, seed=seed, spread=spread,
                                                    draw_cache=draw_cache):
                    for trial in range(trials):
                        if budget[trial] > 0 and fills[trial] < stream['q']:
                            budget[trial] -= 1
                            total[trial] += values[trial] * scale[trial]
                            added += values[trial] * scale[trial]
                if stream_points is not None:
                    stream_points[side][day_key] = added / trials
        by_day.append([a > b for a, b in zip(*totals)])
    return by_day, [a-b for a, b in zip(*totals)]


def simulate(days, scores, cv=None, bias=.1, trials=TRIALS, seed=71, *, streams=None, spread=1.0):
    cv = learned.value('cv') if cv is None else cv
    streamed = [{}, {}]
    wins, margins = _trial_totals(days, scores, cv=cv, bias=bias, trials=trials, seed=seed, streams=streams,
                                  spread=spread, stream_points=streamed)
    margins.sort()
    result = {'by_day': [round(sum(w)/trials*100) for w in wins],
              'margin_80': [round(margins[min(trials-1, int(trials*q))]) for q in (.1, .9)]}
    if streams:
        result['stream_points'] = [{d: round(v, 2) for d, v in side.items()} for side in streamed]
    return result


def paired_delta(days, changed_days, scores, *, trials=TRIALS, seed=71, cv=.5, bias=.1, draw_cache=None,
                 streams=None, changed_streams=None, spread=1.0):
    """Roster scenarios must include their legal starters; positive delta favors us.

    Matchup v2.2 passes each scenario's own stream inputs; draws are shared by (side, date, open start)."""
    before, margins = _trial_totals(days, scores, trials=trials, seed=seed, cv=cv, bias=bias, draw_cache=draw_cache,
                                    streams=streams, spread=spread)
    after, changed_margins = _trial_totals(changed_days, scores, trials=trials, seed=seed, cv=cv, bias=bias,
                                           draw_cache=draw_cache, streams=changed_streams if changed_streams is not None else streams,
                                           spread=spread)
    delta = [int(a)-int(b) for a, b in zip(after[-1], before[-1])]
    mean = sum(delta)/trials
    se = math.sqrt(sum((v-mean)**2 for v in delta)/(trials*(trials-1))) if trials > 1 else None
    return {'chance_delta_pp': round(100*mean, 3), 'mc_se_pp': round(100*se, 3) if se is not None else None,
            'points_delta': round(sum(a-b for a, b in zip(changed_margins, margins))/trials, 2),
            'trials': trials, 'seed': seed}


def spread_days(days):
    """Copy selected conditional means; never mutate headline or public inputs."""
    varied = copy.deepcopy(days)
    for day in varied:
        for side in day['players']:
            for player in side:
                player['cv'] = spread_cv(player['mean'])
    return varied


def spread_shadow(days, scores, *, trials=TRIALS, seed=71, cv=.5, bias=.1):
    """Replay rows already freeze `days`; a shadow failure must not block the headline."""
    try:
        wins, _ = _trial_totals(spread_days(days), scores, trials=trials, seed=seed, cv=cv, bias=bias)
    except Exception:
        return None
    chances = [100*sum(w)/trials for w in wins]
    return {'label': 'Changed assumptions; not validated', 'by_day': chances, 'chance': chances[-1],
            'trials': trials, 'seed': seed, 'cv': cv, 'bias': bias}


def chance_label(chance):
    strength = max(chance, 100-chance)
    return 'toss-up' if strength < 60 else 'strong' if strength > 80 else 'lean'


def scenario_band(days, scores, shrink, *, trials=5000, streams=None, spread=1.0):
    """Common assumption grid, not a confidence interval or per-team fitted bias."""
    cases = []
    # Only the default OUT rule's later return varies; a Personal next-game plan is
    # not that rule, and a dated first game back carries DAY_TO_DAY uncertainty.
    def default_return(p):
        return (p.get('status') in {'OUT', 'INJURY_RESERVE'} and p['p_play'] > 0
                and p.get('availability_rule', 'default') == 'default')
    has_return = any(default_return(p) for d in days for side in d['players'] for p in side)
    for shift in (-.08, .08):
        for dtd in (.4, .8):
            for out_return in ((0, .3) if has_return else (0,)):
                for cv, bias in ((.35, 0), (.65, .1)):
                    varied = copy.deepcopy(days)
                    factor = max(.75, min(1, shrink + shift))
                    for day in varied:
                        for side in day['players']:
                            for p in side:
                                p['mean'] *= factor/shrink
                                if (p.get('status') == 'DAY_TO_DAY' and p['p_play'] < 1
                                        or p.get('availability_rule') == 'return_date_first_game'):
                                    p['p_play'] = dtd
                                elif default_return(p):
                                    p['p_play'] = out_return
                    cases.append(simulate(varied, scores, cv=cv, bias=bias, trials=trials, streams=streams,
                                          spread=spread)['by_day'])
    return cases


def public_basis(days, scores, *, trials=TRIALS, sensitivity_trials=5000):
    """Frozen scenario-v1 publishing basis. Never pass private v2 inputs here."""
    central = legacy_simulate(days, scores, trials=trials)
    bands = [legacy_simulate(days, scores, cv=cv, bias=bias, trials=sensitivity_trials)['by_day']
             for cv, bias in ((.35, 0), (.35, .1), (.65, .1))]
    totals = list(scores)
    rows = []
    for i, day in enumerate(days):
        for side in range(2):
            totals[side] += sum(p['mean'] for p in day['players'][side])
        rows.append({**day, 'chance': central['by_day'][i],
                     'low': min(v[i] for v in bands+[central['by_day']]),
                     'high': max(v[i] for v in bands+[central['by_day']]),
                     'ours': round(totals[0]), 'theirs': round(totals[1])})
    return {'days': rows, 'margin_80': central['margin_80']}


def reconcile_expectations(result):
    """Expectations follow counting starters; frozen bench/removed players cannot leak in."""
    for day in result.get('performance', []):
        if day.get('state') == 'projected':
            continue
        if 'players' not in day:
            day['expectation_diagnostic'] = 'Counting-starter records unavailable; legacy aggregate cannot be reconciled.'
            continue
        baseline = result.get('benchmarks', {}).get(day['date'])
        totals, coverage = [], []
        for side, players in enumerate(day.get('players', [[], []])):
            original = {p['id']: p.get('expected') for p in (baseline or {}).get('players', [[], []])[side]}
            missing, substituted, values = [], [], []
            for player in players:
                frozen = player.get('pregame_expected')
                if frozen is None:
                    frozen = original.get(player['id'])
                player['pregame_expected'] = frozen
                player['expectation_basis'] = 'frozen' if frozen is not None else 'retrospective'
                if frozen is None:
                    missing.append(player['id'])
                    if baseline and player['id'] not in original:
                        substituted.append(player['id'])
                values.append(frozen if frozen is not None else player.get('expected'))
            known_empty = (not players and day.get('average', [None,None])[side] == 0
                           and day.get('games', [None,None])[side] == 0)
            totals.append(round(sum(values), 1) if (players or known_empty) and all(isinstance(v, (int, float)) for v in values) else None)
            coverage.append({'counting': len(players), 'frozen': len(players)-len(missing),
                             'missing_frozen': missing, 'substitutions': substituted})
        day['counting_expected'] = totals
        day['expectation_coverage'] = coverage
        day['baseline'] = totals if all(v is not None for v in totals) and all(c['counting'] == c['frozen'] for c in coverage) else None
        day['delta'] = [round(a-b, 1) if a is not None and b is not None else None
                        for a,b in zip(day.get('actual', [None,None]), totals)]
    for entry in result.get('league', []):
        for day in entry.get('history', []):
            frozen_sides = entry.get('player_benchmarks', {}).get(day['date'])
            if frozen_sides is None or 'players' not in day:
                continue  # An unrelated day's captures cannot overwrite this day's saved aggregate.
            expected, counts = [], []
            for side, players in enumerate(day['players']):
                frozen = {p['id']: p.get('expected') for p in frozen_sides[side]}
                missing = []
                for player in players:
                    known = frozen.get(player['id']) is not None
                    player['pregame'] = known
                    player['expectation_basis'] = 'frozen' if known else 'retrospective'
                    if known:
                        player['expected'] = frozen[player['id']]
                    else:
                        missing.append(player['id'])
                expected.append(round(sum(p['expected'] for p in players), 1)
                    if players and all(isinstance(p.get('expected'), (int,float)) for p in players) else None)
                counts.append({'counting': len(players), 'frozen': len(players)-len(missing), 'missing_frozen': missing})
            day['expected'] = expected
            day['expectation_coverage'] = counts
            day['expectation_basis'] = 'frozen_counting_starters' if all(c['counting'] and c['counting']==c['frozen'] for c in counts) else 'mixed_counting_starters'
    return result


def save(store, account_id, result):
    key = f'simulation:{account_id}'
    previous = store.get_preference(key, {})
    history = previous.get('history', []) if previous.get('matchup_id') == result['matchup_id'] else []
    history = [h for h in history if h['date'] != result['date']]
    history.append({'date': result['date'], 'captured_at': result['captured_at'],
                    'chance': result['days'][-1]['chance'], 'version': VERSION,
                    'projected_totals': [result['days'][-1].get('ours'), result['days'][-1].get('theirs')]})
    result['history'] = sorted(history, key=lambda h: h['date'])
    benchmarks = previous.get('benchmarks', {}) if previous.get('matchup_id') == result['matchup_id'] else {}
    for day in result['days']:
        if day.get('pregame'):
            performance = next((p for p in result.get('performance', []) if p['date'] == day['date']), {})
            benchmarks[day['date']] = {'expected': day['expected'], 'captured_at': result['captured_at'],
                                       'players': performance.get('players', [[], []])}
    result['benchmarks'] = benchmarks
    for day in result.get('performance', []):
        baseline = benchmarks.get(day['date'])
        day['baseline'] = baseline['expected'] if baseline else None
        day['baseline_captured_at'] = baseline['captured_at'] if baseline else None
        day['projection'] = baseline['expected'] if baseline else None
        for side, players in enumerate(day.get('players', [])):
            frozen = {p['id']: p.get('expected') for p in baseline.get('players', [[], []])[side]} if baseline else {}
            for player in players:
                player['pregame_expected'] = frozen.get(player['id'])
        day['delta'] = [round(a-b, 1) if a is not None else None
                        for a, b in zip(day['actual'], baseline['expected'])] if baseline else None
    previous_league = {(e['home']['id'], e['away']['id']): e for e in previous.get('league', [])
                      if previous.get('matchup_id') == result['matchup_id']}
    for entry in result.get('league', []):
        prior = previous_league.get((entry['home']['id'], entry['away']['id']), {})
        player_benchmarks = prior.get('player_benchmarks', {})
        for day, sides in entry.get('player_benchmarks', {}).items():
            saved = player_benchmarks.setdefault(day, [[], []])
            for side, players in enumerate(sides):
                merged = {p['id']: p for p in saved[side]}
                merged.update({p['id']: p for p in players if p['expected'] is not None})
                saved[side] = list(merged.values())
        entry['player_benchmarks'] = player_benchmarks
        if entry.get('ours') and result.get('team_ids'):
            for day in result.get('performance', []):
                frozen = player_benchmarks.get(day['date'], [[], []])
                for side, team in enumerate(('home', 'away')):
                    index = result['team_ids'].index(entry[team]['id'])
                    expected = {p['id']: p['expected'] for p in frozen[side]}
                    for player in day['players'][index]:
                        if player['id'] in expected:
                            player['pregame_expected'] = expected[player['id']]

        # Keep both model bases through failed captures and throughout the matchup.
        saved = copy.deepcopy(prior.get('daily_projections', {'v1': {}, 'v2': {}}))
        for basis, rows in (('v1', prior.get('days', [])), ('v2', prior.get('v2', {}).get('days', [])),
                            ('v1', entry.get('days', [])), ('v2', entry.get('v2', {}).get('days', []))):
            forecasts = saved.setdefault(basis, {})
            for forecast in rows:
                if forecast.get('state') == 'projected' and forecast.get('expected') is not None:
                    forecasts[forecast['date']] = forecast['expected']
        entry['daily_projections'] = saved
        for day in entry.get('history', []):
            for side, players in enumerate(day.get('players', [])):
                frozen = {p['id']: p['expected'] for p in player_benchmarks.get(day['date'], [[], []])[side]}
                for player in players:
                    player['pregame'] = frozen.get(player['id']) is not None
                    if player['pregame']:
                        player['expected'] = frozen[player['id']]
            day['projection'] = saved['v1'].get(day['date'])
            day['projection_v2'] = saved['v2'].get(day['date'])
    result = scope_matchup(result)
    reconcile_expectations(result)
    for day in result['days']:
        observed = next((p for p in result.get('performance', []) if p['date'] == day['date']), {})
        if observed.get('state') in {'live', 'final'}:
            # Finished players no longer have remaining draws; retain counting results separately.
            day['results'] = [[{**{k: p.get(k) for k in ('id', 'actual', 'pregame_expected')},
                                'finished': p.get('game', {}).get('state') == 'post'}
                               for p in side] for side in observed.get('players', [[], []])]
    if hasattr(store, 'append_simulation_capture'):
        store.append_simulation_capture(account_id, result)
    if hasattr(store, 'append_simulation_league_captures'):
        store.append_simulation_league_captures(account_id, result)
    if hasattr(store, 'append_simulation_league_v2_captures'):
        store.append_simulation_league_v2_captures(account_id, result)
    from . import stream_audit
    stream_audit.capture(store, {'id': account_id, 'season': result.get('season')}, result)
    store.set_preference(key, result)
    return result


def performance_day(payload, team_ids, period, day, games, actual, state, starters=None, *, draft_picks=()):
    """Actual lineup results with an explicitly retrospective season-average comparison."""
    players, average, lineup = [], [], []
    weights = scoring_items(payload)
    for side, tid in enumerate(team_ids):
        team = next(t for t in payload['teams'] if t['id'] == tid)
        rows, left_out = [], []
        for entry in team['roster']['entries']:
            player = entry['playerPoolEntry']['player']
            selected = entry['playerId'] in starters[side] if starters is not None else entry['lineupSlotId'] in STARTING_SLOT_IDS
            if player.get('proTeamId') not in games:
                continue
            stats = player.get('stats', [])
            expected = next((s.get('appliedAverage') for s in stats if s.get('seasonId') == payload.get('seasonId')
                             and s.get('statSourceId') == 1 and s.get('statSplitTypeId') == 0), None)
            daily = [s for s in stats if s.get('statSourceId') == 0 and s.get('statSplitTypeId') == 5
                     and s.get('scoringPeriodId') == period and s.get('seasonId') == payload.get('seasonId')]
            values = [_applied_total(s, weights) if isinstance(s.get('appliedTotal'), (int, float)) or any(
                isinstance((s.get('stats') or {}).get(str(i['stat_id'])), (int, float)) for i in weights)
                else None for s in daily]
            points = sum(values) if values and all(v is not None for v in values) else None
            if not selected:
                reason = 'ir' if entry['lineupSlotId'] == 13 else 'out' if player.get('injuryStatus') == 'OUT' else 'bench'
                left_out.append({'id': player['id'], 'name': player['fullName'], 'reason': reason,
                                 'injury': player.get('injuryStatus', 'UNKNOWN'),
                                 'expected': expected, 'actual': points if state != 'projected' else None,
                                 'game': games[player['proTeamId']]})
                continue
            raw = [s.get('stats', {}) for s in daily]
            box = {name: sum(s[str(sid)] for s in raw) if raw and all(
                       isinstance(s.get(str(sid)), (int, float)) and math.isfinite(s[str(sid)]) for s in raw) else None
                   for name, sid in {'min':28, 'pts':0, 'reb':6, 'ast':3, 'stl':2, 'blk':1, 'to':11,
                                     'fgm':13, 'fga':14, 'tpm':17, 'tpa':18, 'ftm':15, 'fta':16}.items()}
            rows.append({'id': player['id'], 'name': player['fullName'], 'expected': expected, 'actual': points,
                         'acquired': roster_acquisition(entry, tid, draft_picks),
                         'box': box, 'game': games.get(player.get('proTeamId')),
                         'slot': entry['lineupSlotId'], 'injury': player.get('injuryStatus', 'UNKNOWN')})
        players.append(rows)
        lineup.append({'started': len(rows), 'left_out': left_out})
        known = bool(games) and bool(team['roster']['entries'])
        average.append(round(sum(p['expected'] for p in rows), 1)
                       if known and all(p['expected'] is not None for p in rows) else None)
    return {'date': day.isoformat(), 'actual': actual, 'average': average, 'state': state,
            'games': [len(rows) for rows in players], 'players': players, 'lineup': lineup}


def join_lab_forecasts(store, account, start, period, performance):
    forecasts = {}
    if store.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lab_forecasts'").fetchone():
        periods = [period + (date.fromisoformat(day['date'])-start).days for day in performance]
        forecasts = {(p, pid): (tipoff, json.loads(raw)) for p, pid, tipoff, raw in store.db.execute(
            """SELECT period,player_id,tipoff,payload FROM lab_forecasts
               WHERE account_id=? AND season=? AND period BETWEEN ? AND ? AND version='minutes-v1'""",
            (account['id'], account['season'], min(periods), max(periods)))}
    for day in performance:
        target = period + (date.fromisoformat(day['date'])-start).days
        day['lab_coverage'] = []
        for players in day['players']:
            for player in players:
                player.update(lab_expected=None, lab_captured_at=None)
                forecast = forecasts.get((target, player['id']))
                if forecast:
                    tipoff, saved = forecast
                    try:
                        captured = datetime.fromisoformat(saved['captured_at'].replace('Z', '+00:00'))
                        starts = [datetime.fromisoformat(value.replace('Z', '+00:00'))
                                  for value in (tipoff, player['game']['start'])]
                        if saved.get('opportunity') is not None and all(captured < value for value in starts):
                            player.update(lab_expected=saved['opportunity'], lab_captured_at=saved['captured_at'])
                    except (KeyError, TypeError, ValueError):
                        pass
            day['lab_coverage'].append([sum(p['lab_expected'] is not None for p in players), len(players)])


def legacy_projected_lineup(payload, team_ids, period, games, future, fallback=None):
    """fallback: a set collecting names valued without a season projection; None means strict."""
    players, expected, starters = [], [], []
    for tid in team_ids:
        team = json.loads(json.dumps(next(t for t in payload['teams'] if t['id'] == tid)))
        team['roster']['entries'] = [e for e in team['roster']['entries'] if e['lineupSlotId'] != 13]
        entries = {e['playerId']: e for e in team['roster']['entries']}
        plan = plan_lineup(team, payload, period, set(games))
        rows, selected, full_mean = [], [], 0
        for p in plan['players']:
            entry = entries[p['player_id']]
            slot = p['to_slot'] if future else entry['lineupSlotId']
            if not p['scheduled'] or p['out'] or slot not in STARTING_SLOT_IDS:
                continue
            if p['value_source'] != 'season_projection_average':
                if fallback is None or p['value_source'] == 'none':
                    raise ValueError('Season projection missing; scenario withheld')
                fallback.add(p['name'])
            game = games[entry['playerPoolEntry']['player']['proTeamId']]
            full_mean += p['value']
            selected.append(p['player_id'])
            fraction = 1 if future else remaining_fraction(game)
            if fraction:
                rows.append({'id': p['player_id'], 'name': p['name'], 'mean': round(p['value']*fraction, 3)})
        players.append(rows)
        starters.append(selected)
        expected.append(round(full_mean, 1))
    return players, expected, starters


def projected_lineup(payload, team_ids, period, games, future, fallback=None, *,
                     day=None, as_of=None, shrink=1.0, next_games=None, returns=None, recent=None, realized=None):
    """Current ESPN slots today; future legal slots ranked by expected available points.

    returns: as-of injury-feed plans by player id (forecast_model.return_plans).
    recent: matchup v2.2's {'missed': {id: games}, 'index': {id: team games ahead}}; None is matchup v2.
    realized: realized-mean-v1's {id: (FPTS sum, played games)}; None keeps the projection-only mean.
    """
    day = day or '2000-01-01'
    as_of = as_of or day
    players, expected, starters = [], [], []
    for tid in team_ids:
        team = next(t for t in payload['teams'] if t['id'] == tid)
        rows = []
        for entry in team['roster']['entries']:
            p = entry['playerPoolEntry']['player']
            game = games.get(p.get('proTeamId'))
            if entry['lineupSlotId'] == 13 or not game:
                continue
            mean = season_mean(p, payload.get('seasonId'))
            if mean is None:
                if fallback is None:
                    raise ValueError('Season projection missing; scenario withheld')
                mean = player_value(p, scoring_items(payload), period, payload.get('seasonId'))[0]
                fallback.add(p['fullName'])
            status = p.get('injuryStatus', 'UNKNOWN')
            chance = availability(status, day, as_of, next_game=(next_games or {}).get(p['id'], day) == day,
                                  plan=(returns or {}).get(p['id']), **recent_inputs(recent, p['id']))
            probability = chance['p_play']
            # A live game's participant has already passed the availability gate.
            if not future and game['state'] == 'in' and status not in {'OUT', 'INJURY_RESERVE'}:
                probability = 1.0
            if probability == 0:
                continue
            rows.append({'id': p['id'], 'name': p['fullName'],
                         'mean': realized_mean(max(0, mean)*learned.production_factor(p, payload.get('seasonId'), shrink),
                                               (realized or {}).get(p['id'])),
                         'p_play': probability, 'status': status, 'source': SOURCE,
                         'availability_source': chance['availability_source'],
                         'availability_rule': chance['availability_rule'],
                         'date': day, 'eligible_slots': p.get('eligibleSlots', []),
                         'slot': entry['lineupSlotId'], 'game': game})
        if future:
            ranked = sorted((dict(p, player_id=p['id'], value=p['mean']*p['p_play']) for p in rows),
                            key=lambda p: (-p['value'], p['id']))
            chosen = _match_scheduled(ranked, _starting_instances(lineup_slot_counts(payload)))
        else:
            chosen = {p['id'] for p in rows if p['slot'] in STARTING_SLOT_IDS}
        rows = [p for p in rows if p['id'] in chosen]
        expected.append(round(sum(p['mean']*p['p_play'] for p in rows), 1))
        starters.append(list(chosen))
        remaining = []
        for p in rows:
            fraction = 1 if future else remaining_fraction(p['game'])
            if fraction:
                remaining.append({k: v for k, v in p.items() if k not in {'game', 'eligible_slots', 'slot'}})
                remaining[-1]['mean'] *= fraction
                if fraction < 1:
                    # Saved for scripts/live_spread_study.py: time left and the game, for a same-game factor.
                    remaining[-1]['remaining_fraction'] = fraction
                    remaining[-1]['game_id'] = p['game'].get('id') or p['game'].get('event_id')
        players.append(remaining)
    return players, expected, starters


def recent_inputs(recent, player_id):
    """availability() keywords for recent-missed-v1; empty for matchup v2."""
    if not recent:
        return {}
    out = {'missed': recent['missed'].get(player_id), 'game_index': recent['index'].get(player_id)}
    if 'out_missed' in recent:   # the matchup v2.4 shadow only
        out['out_missed'] = recent['out_missed'].get(player_id)
    return out


def side_streams(days, team_ids, payload, matchup_id, fitted, replacement):
    """Both sides' streaming-credit inputs for one pairing (same model for us and them)."""
    from . import streaming_credit
    slots_n = len(_starting_instances(lineup_slot_counts(payload)))
    teams = {t['id']: t for t in payload['teams']}
    return [streaming_credit.side([{'date': d['date'], 'players': d['players'][s]} for d in days],
                                  q=streaming_credit.propensity(fitted, tid),
                                  adds_left=streaming_credit.adds_left(teams[tid], matchup_id),
                                  fills_per_add=fitted['fills_per_add'], replacement=replacement, slots_n=slots_n)
            for s, tid in enumerate(team_ids)]


def _pregame_players(players, captured_at):
    captured = datetime.fromisoformat(captured_at.replace('Z', '+00:00'))
    sides = []
    for side in players:
        rows = []
        for player in side:
            game = player.get('game') or {}
            if game.get('state') == 'pre' and game.get('start'):
                tipoff = datetime.fromisoformat(game['start'].replace('Z', '+00:00'))
                if captured < tipoff:
                    rows.append({'id': player['id'], 'expected': player['expected']})
        sides.append(rows)
    return sides


def league_forecasts(base, ours_id, result, periods, observed=()):
    draft_picks = (base.get('draftDetail') or {}).get('picks')
    members = {_normalize_member_id(m.get('id')): first_name(m.get('firstName'))
               for m in base.get('members') or [] if isinstance(m, dict) and m.get('id')}
    def manager(team):
        owner = team.get('primaryOwner')
        if not owner:
            owners = team.get('owners') or []
            owner = owners[0] if isinstance(owners, list) and owners else None
        return members.get(_normalize_member_id(owner)) if owner else None
    teams = {t['id']: {'id': t['id'], 'name': t.get('name', 'Team'), 'abbrev': t.get('abbrev', ''),
                     'logo': t.get('logo'), 'manager_first': manager(t)}
             for t in base['teams']}
    league = []
    for matchup in base['schedule']:
        if matchup['matchupPeriodId'] != result['matchup_id'] or not all(matchup.get(s) for s in ('home', 'away')):
            continue
        ids = [matchup[s]['teamId'] for s in ('home', 'away')]
        ours = ours_id in ids
        entry = {s: teams.get(tid, {'id': tid, 'name': 'Team', 'abbrev': ''})
                 for s, tid in zip(('home', 'away'), ids)}
        entry.update(ours=ours, trials=result['trials'] if ours else LEAGUE_TRIALS, player_benchmarks={})
        points = [matchup[s].get('pointsByScoringPeriod') or {} for s in ('home', 'away')]
        entry['history'] = [{'date': (date.fromisoformat(result['date']) + timedelta(
            days=int(p)-base['scoringPeriodId'])).isoformat(), 'actual': [side.get(p) for side in points]}
            for p in sorted(set().union(*points), key=int) if int(p) < base['scoringPeriodId'] and (date.fromisoformat(result['date']) + timedelta(days=int(p)-base['scoringPeriodId'])).isoformat() >= (result.get('matchup_start', '0001-01-01') or result['date'])]
        if ours:
            order = [0, 1] if ids[0] == ours_id else [1, 0]
            last = result['days'][-1]
            performance = {d['date']: d for d in result['performance']}
            entry['player_benchmarks'] = {d['date']: _pregame_players(
                [d.get('players', [[], []])[i] for i in order], result['captured_at'])
                for d in result['performance']}
            entry.update(scores=[result['scores'][i] for i in order],
                projected_totals=[[last['ours'], last['theirs']][i] for i in order],
                chance=last['chance'] if order[0] == 0 else round(100-last['chance'], 1),
                low=last['low'] if order[0] == 0 else round(100-last['high'], 1),
                high=last['high'] if order[0] == 0 else round(100-last['low'], 1),
                margin_80=result['margin_80'] if order[0] == 0 else [-v for v in reversed(result['margin_80'])],
                days=[{'date': d['date'], 'expected': [d['expected'][i] for i in order],
                       'state': d['state'],
                       'games': [performance[d['date']]['games'][i] for i in order]} for d in result['days']])
        else:
            try:
                scores = [matchup[s].get('totalPointsLive', matchup[s].get('totalPoints')) for s in ('home', 'away')]
                if any(not isinstance(v, (int, float)) or not math.isfinite(v) for v in scores):
                    raise ValueError('Live scores unavailable')
                days, estimated = [], set()
                for offset, (day, period, payload, games) in enumerate(periods):
                    players, expected, starters = legacy_projected_lineup(payload, ids, period, games, bool(offset), estimated)
                    comparison = performance_day(payload, ids, period, day, games, [None, None],
                                                 'projected', starters if offset else None, draft_picks=draft_picks)
                    entry['player_benchmarks'][day.isoformat()] = _pregame_players(
                        comparison['players'], result['captured_at'])
                    days.append({'date': day.isoformat(), 'players': players, 'expected': expected,
                                 'state': result['days'][offset]['state'],
                                 'games': [len(s) for s in starters]})
                basis = public_basis(days, scores, trials=LEAGUE_TRIALS, sensitivity_trials=2000)
                last = basis['days'][-1]
                entry.update(scores=scores, chance=last['chance'], low=last['low'], high=last['high'],
                    projected_totals=[last['ours'], last['theirs']], margin_80=basis['margin_80'],
                    days=[{k: v for k, v in d.items() if k != 'players'} for d in days], estimated=sorted(estimated))
                for day, period, payload, games in observed:
                    actual = [side.get(str(period)) for side in points]
                    row = performance_day(payload, ids, period, day, games, actual, 'live', draft_picks=draft_picks)
                    entry['history'] = [h for h in entry['history'] if h['date'] != row['date']]
                    entry['history'].append({'date': row['date'], 'actual': actual,
                        'games': row['games'],
                        'players': [[{'id': p['id'], 'name': p['name'], 'points': p['actual'],
                                      'expected': p['expected'], 'acquired': p['acquired']}
                                     for p in side] for side in row['players']]})
            except Exception as exc:
                entry.update(error=str(exc)[:120] or 'Team roster unavailable', scores=[None, None],
                    projected_totals=[None, None], chance=None, low=None, high=None, margin_80=[None, None], days=[])
        if ours:
            entry['history'] = [{'date': d['date'], 'actual': [d['actual'][i] for i in order],
                'games': [d['games'][i] for i in order],
                'players': [[{'id': p['id'], 'name': p['name'], 'points': p['actual'],
                              'expected': p['expected'], 'acquired': p['acquired']}
                             for p in d['players'][i]] for i in order]}
                for d in result['performance'] if d['state'] != 'projected']
        for history in entry['history']:
            history.setdefault('expected', [None, None])
        entry['history'].sort(key=lambda d: d['date'])
        league.append(entry)
    return league


def league_v2(league, ours_id, result, periods, next_games, context=None):
    """Attach private v2 odds to each pairing in home/away order; returns frozen replay inputs.

    Publishing is allowlisted and never reads the v2 key. A failed pairing keeps public v1.
    context: the capture's matchup v2.2 inputs. The headline version leads; the other is saved
    beside it as the shadow ('shadow'), and a failed shadow never blocks the headline.
    """
    replays = []
    as_of = periods[0][0].isoformat()
    v22 = result.get('forecast_version') == MATCHUP_V22
    for entry in league:
        if entry.get('error'):
            continue
        ids = [entry['home']['id'], entry['away']['id']]
        try:
            estimated = set()
            streams, shadow = None, None
            if entry['ours']:
                flip = ids[0] != ours_id
                order = [1, 0] if flip else [0, 1]
                last = result['days'][-1]
                pick = lambda rows: [{'date': d['date'], 'players': [d['players'][i] for i in order],
                                      'expected': [d['expected'][i] for i in order]} for d in rows]
                days = pick(result['days'])
                chance = 100-last['chance'] if flip else last['chance']
                margin = [-v for v in reversed(result['margin_80'])] if flip else result['margin_80']
                totals = [[last['ours'], last['theirs']][i] for i in order]
                trials = result['trials']
                streams = [result['streams'][i] for i in order] if result.get('streams') else None
                if result.get('shadow'):
                    other = result['shadow']
                    shadow = {'version': other['version'], 'chance': 100-other['chance'] if flip else other['chance'],
                              'days': pick(other['days'])}
                    if other.get('streams'):
                        shadow.update(streams=[other['streams'][i] for i in order], spread=other['spread'])
            else:
                days, other_days = [], []
                for offset, (day, period, payload, games) in enumerate(periods):
                    recent = ({'missed': context['missed'], 'index': context['indexes'].get(day.isoformat(), {})}
                              if context else None)
                    kwargs = dict(day=day.isoformat(), as_of=as_of, shrink=result['shrink']['factor'],
                                  next_games=next_games, returns=saved_returns(result))
                    players, expected, _ = projected_lineup(payload, ids, period, games, bool(offset), estimated,
                                                            recent=recent if v22 else None,
                                                            realized=(context or {}).get('realized') if v22 else None,
                                                            **kwargs)
                    days.append({'date': day.isoformat(), 'players': players, 'expected': expected})
                    if context:
                        players, expected, _ = projected_lineup(payload, ids, period, games, bool(offset), set(),
                                                                recent=None if v22 else recent, **kwargs)
                        other_days.append({'date': day.isoformat(), 'players': players, 'expected': expected})
                if v22:
                    streams = side_streams(days, ids, context['base'], context['matchup_id'], context['fit'],
                                           context['replacement'])
                v22_kwargs = dict(streams=streams, spread=result['spread']) if streams else {}
                central = simulate(days, entry['scores'], trials=LEAGUE_TRIALS, **v22_kwargs)
                chance, margin, trials = central['by_day'][-1], central['margin_80'], LEAGUE_TRIALS
                streamed = central.get('stream_points') or [{}, {}]
                totals = [round(score+sum(p['mean']*p['p_play'] for d in days for p in d['players'][side])
                                + sum(streamed[side].values()))
                          for side, score in enumerate(entry['scores'])]
                if context:
                    shadow = _league_shadow(other_days, entry['scores'], ids, context, v22)
        except Exception as exc:  # v1 stays on screen; one odd roster cannot block the others
            entry['v2_error'] = str(exc)[:120] or 'v2 forecast unavailable'
            continue
        spread = spread_shadow(days, entry['scores'], trials=trials, seed=result['seed'],
                               cv=result['cv'], bias=result['bias'])
        games = {d['date']: d for d in entry['days']}
        version = result.get('forecast_version', MATCHUP_V2)
        entry['v2'] = {'spread_shadow': spread, 'version': VERSION, 'forecast_version': version,
            'chance': chance, 'label': chance_label(chance), 'projected_totals': totals,
            'margin_80': margin, 'trials': trials, 'estimated': sorted(estimated),
            'days': [{'date': d['date'], 'expected': d['expected'], 'state': games[d['date']]['state'],
                      'games': games[d['date']]['games']} for d in days]}
        if shadow:
            entry['v2']['shadow'] = {'version': shadow['version'], 'chance': shadow['chance']}
        replays.append({'version': VERSION, 'captured_at': result['captured_at'], 'date': result['date'],
            'through': result['through'], 'matchup_start': result['matchup_start'], 'team_ids': ids,
            'scores': entry['scores'], 'days': days, 'shrink': result['shrink'], 'trials': trials, 'seed': result['seed'],
            'cv': result['cv'], 'bias': result['bias'], 'model_chance': chance, 'public_chance': entry['chance'], 'spread_shadow': spread,
            'forecast_version': version})
        if streams:
            replays[-1].update(streams=streams, spread=result['spread'])
        if shadow:
            replays[-1]['shadow'] = shadow
    return replays


def _league_shadow(days, scores, ids, context, v22):
    """The other version for one league pairing; None when it cannot be built."""
    try:
        if v22:
            return {'version': MATCHUP_V2, 'chance': simulate(days, scores, trials=LEAGUE_TRIALS)['by_day'][-1], 'days': days}
        streams = side_streams(days, ids, context['base'], context['matchup_id'], context['fit'], context['replacement'])
        chance = simulate(days, scores, trials=LEAGUE_TRIALS, streams=streams, spread=MATCHUP_V22_SPREAD)['by_day'][-1]
        return {'version': MATCHUP_V22, 'chance': chance, 'days': days, 'streams': streams, 'spread': MATCHUP_V22_SPREAD}
    except Exception:
        return None


def saved_returns(result):
    return {int(pid): plan for pid, plan in (result.get('injury_returns') or {}).items()}


def confirmed_off_day(store, season, day):
    """An empty live slate is an NBA off day only if the cached season schedule agrees."""
    from .analytics_context import cached_schedule
    cached = cached_schedule(store, season)
    days = cached.get('days') or {}
    try:
        covered = date.fromisoformat(cached['first']) <= day <= date.fromisoformat(cached['through'])
    except (KeyError, TypeError, ValueError):
        return False
    return covered and days.get(day.isoformat()) == []


def matchup_game_days(schedule_days, slates, matchup_start, through):
    """{date: has an NBA game} for every matchup date, or None if any date is unverified.

    ESPN's per-scoring-period add rate counts only days with games. This capture's
    live slates decide the days they cover; the cached season schedule decides the rest.
    """
    try:
        first, last = date.fromisoformat(matchup_start), date.fromisoformat(through)
    except (TypeError, ValueError):
        return None
    flags = {}
    for offset in range((last-first).days+1):
        day = first+timedelta(days=offset)
        if day in slates:
            flags[day.isoformat()] = bool(slates[day])
        elif isinstance((schedule_days or {}).get(day.isoformat()), list):
            flags[day.isoformat()] = bool(schedule_days[day.isoformat()])
        else:
            return None
    return flags or None


def capture(through=None, *, now=None, games_for_day=fetch_games, scoreboard=None):
    now = now or datetime.now(timezone.utc)
    store = SQLiteStore()
    parameter_token = None
    try:
        account = store.get_account()
        client = EspnClient(account['espn_s2'], account['swid'], account['league_id'], account['season'])
        base = client.get_league(['mSettings', 'mTeam', 'mRoster', 'mMatchupScore', 'mScoreboard', 'mDraftDetail'])
        draft_picks = (base.get('draftDetail') or {}).get('picks')
        ours = find_member_team(base, account['swid'])
        matchup_id = base['status']['currentMatchupPeriod']
        chosen_parameters = learned.bind(account['id'], account['season'], matchup_id, now.isoformat())
        parameter_token = learned.CURRENT.set(chosen_parameters)
        matchup = next(m for m in base['schedule'] if m['matchupPeriodId'] == matchup_id and
                       any(m.get(z, {}).get('teamId') == ours['id'] for z in ('home', 'away')))
        sides = sorted([matchup['home'], matchup['away']], key=lambda s: s['teamId'] != ours['id'])
        previous = store.get_preference(f"simulation:{account['id']}", {})
        start, through, calendar_source = forecast_window(base, account['season'], previous, through, scoreboard,
            off_day=lambda day: confirmed_off_day(store, account['season'], day))
        chained_start = (base['scoringPeriodId']-((start-date.fromisoformat(previous['through'])).days-1)
                         if calendar_source == 'chained_weekly_boundary' else None)
        scores = [s.get('totalPointsLive', s.get('totalPoints')) for s in sides]
        if any(not isinstance(v, (float, int)) for v in scores):
            raise ValueError('Live scores unavailable')
        # Validate the whole window before fetching any future/historical rosters
        # or logos. An off day needs independent cached schedule confirmation.
        slates = {}
        for offset in range((through-start).days+1):
            day = start+timedelta(days=offset)
            games = games_for_day(day)
            if not games and not confirmed_off_day(store, account['season'], day):
                raise ValueError(f'Schedule unavailable or empty for {day}; no scenario saved')
            slates[day] = games
        roster_version = roster_versions.observe(store, account, base, now)
        for team in base['teams']:
            team['logo'] = capture_logo(store, client, team.get('logo'), now)
        shrink = fit_shrink(store.db, account['id'], account['season'], as_of=now.isoformat())
        learned.CURRENT.set(learned.with_cluster_factors(chosen_parameters, store.db, account['id'], account['season'], now.isoformat(), shrink['factor']))
        forecast_version = matchup_forecast_version()
        v22 = forecast_version == MATCHUP_V22
        # recent-missed-v1 inputs: straight team games without minutes, from box lines observed by now.
        missed = recent_missed(store.db, account['id'], account['season'], now.isoformat())
        # realized-mean-v1: v2.2's (and v2.4's) per-game means shrink toward realized per-game; the v2 shadow
        # keeps the projection-only mean. COURTSIDE_REALIZED_MEAN=off restores it everywhere.
        realized = (realized_games(store.db, account['id'], account['season'], now, scoring_items(base) or None)
                    if v22 and realized_mean_enabled() else None)
        # matchup v2.4 shadow (out-missed-v1): OUT players' team games missed since their last played line.
        out_counts = out_missed(store.db, account['id'], account['season'], now.isoformat(),
                                {e['playerPoolEntry']['player']['id']: e['playerPoolEntry']['player'].get('proTeamId')
                                 for t in base['teams'] for e in t['roster']['entries']},
                                cached_schedule(store, account['season']).get('days')) if v22 else {}
        v24_days = []
        games_seen, day_indexes = {}, {}
        # One as-of injury feed per capture; every private v2 lineup below shares it.
        feed = injury_feed.capture(store.db, now)
        returns = return_plans(((e['playerPoolEntry']['player']['id'], e['playerPoolEntry']['player'].get('proTeamId'),
                                 e['playerPoolEntry']['player'].get('injuryStatus', 'UNKNOWN'))
                                for t in base['teams'] for e in t['roster']['entries']),
                               injury_feed.reports(feed), start.isoformat(),
                               {d.isoformat(): games for d, games in slates.items()},
                               cached_schedule(store, account['season']).get('days'))
        days = []
        shadow_days = []  # the other matchup version, saved beside the headline for the prospective comparison
        legacy_days = []
        player_inputs = []
        next_games = {}
        periods = []
        observed = []
        performance = []
        team_ids = [s['teamId'] for s in sides]
        for offset in range((through-start).days+1):
            day = start+timedelta(days=offset)
            period = base['scoringPeriodId']+offset
            payload = base if not offset else client.get_league(['mSettings', 'mTeam', 'mRoster'], scoring_period_id=period)
            if payload.get('scoringPeriodId') != period or payload.get('seasonId') != account['season']:
                raise ValueError('ESPN returned the wrong scoring period or season; old scenario retained')
            games = slates[day]
            periods.append((day, period, payload, games))
            game_index = {}
            for team in payload['teams']:
                for entry in team['roster']['entries']:
                    p = entry['playerPoolEntry']['player']
                    if p.get('proTeamId') in games and games[p['proTeamId']]['state'] != 'post':
                        next_games.setdefault(p['id'], day.isoformat())
                        game_index.setdefault(p['id'], games_seen.get(p['id'], 0))
            for pid, index in game_index.items():
                games_seen[pid] = index + 1
            day_indexes[day.isoformat()] = game_index
            recent_all = {'missed': missed, 'index': game_index}
            recent = recent_all if v22 else None
            players, expected, starters = projected_lineup(payload, team_ids, period, games, bool(offset),
                day=day.isoformat(), as_of=start.isoformat(), shrink=shrink['factor'], next_games=next_games,
                returns=returns, recent=recent, realized=realized)
            other, other_expected, _ = projected_lineup(payload, team_ids, period, games, bool(offset),
                day=day.isoformat(), as_of=start.isoformat(), shrink=shrink['factor'], next_games=next_games,
                returns=returns, recent=None if v22 else recent_all)
            shadow_days.append({'date': day.isoformat(), 'players': other, 'expected': other_expected})
            if v22:
                v24, v24_expected, _ = projected_lineup(payload, team_ids, period, games, bool(offset),
                    day=day.isoformat(), as_of=start.isoformat(), shrink=shrink['factor'], next_games=next_games,
                    returns=returns, recent={**recent_all, 'out_missed': out_counts}, realized=realized)
                v24_days.append({'date': day.isoformat(), 'players': v24, 'expected': v24_expected})
            for side, tid in enumerate(team_ids):
                team = next(t for t in payload['teams'] if t['id'] == tid)
                selected = {p['id']: p for p in players[side]}
                for entry in team['roster']['entries']:
                    p = entry['playerPoolEntry']['player']
                    if p.get('proTeamId') not in games:
                        continue
                    status = p.get('injuryStatus', 'UNKNOWN')
                    mean = season_mean(p, account['season'])
                    next_game = next_games.get(p['id']) == day.isoformat()
                    chance = availability(status, day.isoformat(), start.isoformat(), next_game=next_game,
                                          plan=returns.get(p['id']), **recent_inputs(recent, p['id']))
                    player_inputs.append({'id': p['id'], 'date': day.isoformat(), 'side': side,
                        'mean': realized_mean(max(0, mean)*learned.production_factor(p, account['season'], shrink['factor']),
                                              (realized or {}).get(p['id'])) if mean is not None else None,
                        'p_play': chance['p_play'], 'availability_source': chance['availability_source'],
                        'availability_rule': chance['availability_rule'], 'status': status, 'source': SOURCE, 'slot': entry['lineupSlotId'],
                        'game_state': games[p['proTeamId']]['state'],
                        'selected': p['id'] in selected})
                    if v22 and missed.get(p['id']):
                        player_inputs[-1].update(missed=missed[p['id']], game_index=game_index.get(p['id']))
                    if p['id'] in returns:
                        # The default rule's pregame value, retained for a future paired evaluation.
                        player_inputs[-1]['p_play_default'] = availability(
                            status, day.isoformat(), start.isoformat(), next_game=next_game)['p_play']
                    if p['id'] in selected:
                        player_inputs[-1].update(mean=selected[p['id']]['mean'], p_play=selected[p['id']]['p_play'])
            old_players, old_expected, _ = legacy_projected_lineup(payload, team_ids, period, games, bool(offset))
            legacy_days.append({'date': day.isoformat(), 'players': old_players, 'expected': old_expected})
            actual = [side.get('pointsByScoringPeriod', {}).get(str(period)) if not offset else None for side in sides]
            pregame = all(g['state'] == 'pre' and datetime.fromisoformat(g['start'].replace('Z', '+00:00')) > now
                          for g in games.values())
            state = 'projected' if offset or pregame else 'final' if all(g['state'] == 'post' for g in games.values()) else 'live'
            days.append({'date': day.isoformat(), 'players': players, 'expected': expected,
                         'pregame': pregame,
                         'actual': actual, 'state': state})
            performance.append(performance_day(payload, team_ids, period, day, games, actual, state,
                                               starters if offset else None, draft_picks=draft_picks))
            if not offset and state != 'projected':
                observed.append((day, period, payload, games))
        # Historical actuals are ESPN results, not reconstructed forecasts.
        # Reuse each all-team payload. Other pairings can need past periods absent
        # from our score map; each missing period is fetched only once per capture.
        first_period, boundary_source = matchup_boundary(base, previous, ours['id'], chained_start=chained_start)
        past_periods = {int(p) for m in base['schedule'] if m['matchupPeriodId'] == matchup_id
                        for side in (m.get('home') or {}, m.get('away') or {})
                        for p in side.get('pointsByScoringPeriod', {})}
        for period in sorted(past_periods):
            if first_period is None or not first_period <= period < base['scoringPeriodId']:
                continue
            day = start-timedelta(days=base['scoringPeriodId']-period)
            games = games_for_day(day)
            # Permanence requires explicit final game states, never just an old date.
            finalized = bool(games) and all(g.get('state') == 'post' for g in games.values())
            if finalized:
                try:
                    # Let overnight fantasy stat corrections settle before permanence.
                    last_tip = max(datetime.fromisoformat(g['start'].replace('Z', '+00:00')) for g in games.values())
                    finalized = now >= last_tip + timedelta(hours=12)
                except (KeyError, ValueError, TypeError):
                    finalized = False
            if hasattr(client, 'get_final_league') and finalized:
                historical = client.get_final_league(['mSettings', 'mTeam', 'mRoster'], scoring_period_id=period)
            else:
                historical = client.get_league(['mSettings', 'mTeam', 'mRoster'], scoring_period_id=period)
            if historical.get('scoringPeriodId') != period or historical.get('seasonId') != account['season']:
                raise ValueError('ESPN returned the wrong historical scoring period or season')
            observed.append((day, period, historical, games))
            performance.append(performance_day(historical, team_ids, period, day, games,
                               [side.get('pointsByScoringPeriod', {}).get(str(period)) for side in sides], 'final',
                               draft_picks=draft_picks))
        performance.sort(key=lambda d: d['date'])
        join_lab_forecasts(store, account, start, base['scoringPeriodId'], performance)
        streams, spread, stream_fit, replacement, shadow = None, 1.0, None, None, None
        try:
            from . import streaming_credit
            stream_fit = streaming_credit.live_fit(store.db, account['id'], account['season'], now.isoformat())
            replacement = streaming_credit.replacement(
                store.db, account['id'], account['season'], now.isoformat(),
                {d['date']: set(slates[date.fromisoformat(d['date'])]) for d in days}, shrink['factor'])
            v22_streams = side_streams(days if v22 else shadow_days, team_ids, base, matchup_id, stream_fit, replacement)
        except Exception:
            if v22:
                raise
            v22_streams = None  # a failed v2.2 shadow never blocks the v2 headline
        if v22:
            streams, spread = v22_streams, MATCHUP_V22_SPREAD
            other = simulate(shadow_days, scores)
            shadow = {'version': MATCHUP_V2, 'by_day': other['by_day'], 'chance': other['by_day'][-1],
                      'margin_80': other['margin_80'], 'days': shadow_days}
        elif v22_streams is not None:
            other = simulate(shadow_days, scores, streams=v22_streams, spread=MATCHUP_V22_SPREAD)
            shadow = {'version': MATCHUP_V22, 'by_day': other['by_day'], 'chance': other['by_day'][-1],
                      'margin_80': other['margin_80'], 'days': shadow_days, 'streams': v22_streams,
                      'spread': MATCHUP_V22_SPREAD}
        v22_kwargs = dict(streams=streams, spread=spread) if v22 else {}
        central = simulate(days, scores, **v22_kwargs)
        shadow_v24 = None
        if v22 and stream_fit:
            try:   # a failed v2.4 shadow never blocks the v2.2 headline
                v24_streams = side_streams(v24_days, team_ids, base, matchup_id, stream_fit, replacement)
                other = simulate(v24_days, scores, streams=v24_streams, spread=MATCHUP_V22_SPREAD)
                shadow_v24 = {'version': MATCHUP_V24, 'by_day': other['by_day'], 'chance': other['by_day'][-1],
                              'margin_80': other['margin_80'],
                              'out_missed': {str(k): v for k, v in sorted(out_counts.items())
                                             if any(i['id'] == k and i['status'] in OUT_STATUSES for i in player_inputs)}}
            except Exception:
                shadow_v24 = None
        sensitivity = scenario_band(days, scores, shrink['factor'], **v22_kwargs)
        streamed = central.get('stream_points') or [{}, {}]
        totals = list(scores)
        for i, day in enumerate(days):
            for side in range(2):
                totals[side] += sum(p['mean']*p['p_play'] for p in day['players'][side]) + streamed[side].get(day['date'], 0)
            day.update(chance=central['by_day'][i], low=min(v[i] for v in sensitivity+[central['by_day']]),
                       high=max(v[i] for v in sensitivity+[central['by_day']]),
                       label=chance_label(central['by_day'][i]), ours=round(totals[0]), theirs=round(totals[1]))
        names = {t['id']: t.get('name', 'Team') for t in base['teams']}
        result = {'version': VERSION, 'season': account['season'], 'matchup_id': matchup_id,
            'roster_version': roster_version, 'period': base['scoringPeriodId'], 'matchup_start': (start-timedelta(days=base['scoringPeriodId']-first_period)).isoformat() if first_period is not None else None, 'calendar_source': calendar_source, 'matchup_start_source': boundary_source, 'matchup_start_revision': 2,
            'lineup_basis': 'ESPN starters today; future legal non-IR slots ranked by available expected points. ESPN season averages with fitted shrink, per-game availability and provisional injury returns (ESPN injury-feed return dates when reported). IR occupants stay excluded.',
            'captured_at': now.isoformat(), 'date': start.isoformat(), 'through': through.isoformat(),
            'teams': [names[s['teamId']] for s in sides], 'team_ids': team_ids,
            'scores': scores, 'days': days, 'performance': performance,
            'margin_80': central['margin_80'], 'trials': TRIALS, 'cv': learned.value('cv'), 'bias': .1, 'seed': 71,
            'model': model_metadata(shrink), 'public_model': model_metadata(basis='public_v1'), 'shrink': shrink, 'inputs': player_inputs, 'mean_source': SOURCE, 'realized_mean': REALIZED_VERSION if realized is not None else 'off', 'public_basis_version': 'scenario-v1',
            'injury_feed': injury_feed.reference(feed), 'injury_returns': {str(k): v for k, v in sorted(returns.items())}, 'band_basis': 'means, availability, OUT return and variance scenarios; not a confidence interval'}
        result['game_days'] = matchup_game_days(cached_schedule(store, account['season']).get('days'), slates,
                                                result['matchup_start'], result['through'])
        result['spread_shadow'] = spread_shadow(days, scores)
        result['forecast_version'] = forecast_version
        if shadow:
            result['shadow'] = shadow
        if shadow_v24:
            result['shadow_v24'] = shadow_v24
        if stream_fit:
            names_by = {t: stream_fit.get('names', {}).get(t) for t in team_ids}
            result['stream_fit'] = {k: stream_fit.get(k) for k in ('version', 'league', 'k', 'fills_per_add', 'opens',
                                                                     'fills', 'freezes', 'by_horizon', 'as_of')} | {
                'teams': {str(t): {**stream_fit['teams'].get(t, {'q': stream_fit['league']}), 'name': names_by[t]}
                          for t in team_ids}}
        if v22:
            result.update(streams=streams, spread=spread, stream_points=streamed,
                          lineup_basis=result['lineup_basis'] + ' matchup v2.2: ACTIVE players who missed recent games '
                          'play less (recent-missed-v1); each open start fills at the manager\'s fitted streaming rate '
                          'while adds last (streaming-credit-v1); pregame spread narrowed.')
        # Public league estimates remain scenario-v1, including our pairing.
        public_result = copy.deepcopy(result)
        public_result.update(public_basis(legacy_days, scores))
        public_result['performance'] = []
        for day, period, payload, games in observed + periods:
            if any(d['date'] == day.isoformat() for d in public_result['performance']):
                continue
            offset = (day-start).days
            state = result['days'][offset]['state'] if offset >= 0 else 'final'
            starters = legacy_projected_lineup(payload, team_ids, period, games, True)[2] if offset > 0 else None
            actual = [side.get('pointsByScoringPeriod', {}).get(str(period)) for side in sides] if offset <= 0 else [None, None]
            public_result['performance'].append(performance_day(payload, team_ids, period, day, games,
                actual, state, starters if offset > 0 else None, draft_picks=draft_picks))
        for day, original in zip(public_result['days'], result['days']):
            day['state'] = original['state']
        result['league'] = league_forecasts(base, ours['id'], public_result, periods, observed)
        v22_context = {'missed': missed, 'indexes': day_indexes, 'fit': stream_fit, 'replacement': replacement,
                       'base': base, 'matchup_id': matchup_id, 'realized': realized} if stream_fit and replacement is not None else None
        replays = league_v2(result['league'], ours['id'], result, periods, next_games, v22_context)
        from .backtest import archive_league, record_outcomes
        record_outcomes(store.db, account['id'], base, now.isoformat())
        archive_league(store.db, account['id'], result, replays)
        try:
            learned.capture_matchups(store, account, result, replays, periods, next_games)
        except Exception:
            store.set_preference('learned_capture_status', {'error': 'Matchup shadow skipped', 'at': now.isoformat()})
        # Display-only shadow, after every headline/public/decision calculation above.
        from . import live_rotation
        result['live_rotation'] = live_rotation.capture(result)
        result = save(store, account['id'], result)
        store.set_preference(f"simulation_status:{account['id']}:{account['season']}",
                             {'last_success': result['captured_at'], 'error': None})
        return result
    finally:
        if parameter_token is not None:
            learned.CURRENT.reset(parameter_token)
        store.close()


def report(store, *, now=None):
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {}
    account_id, season = accounts[0]
    result = reconcile_expectations(scope_matchup(store.get_preference(f'simulation:{account_id}', {})))
    status = store.get_preference(f'simulation_status:{account_id}:{season}', {})
    now = now or datetime.now(timezone.utc)
    try:
        fresh_until = jobs.fresh_until(store, 'simulation', datetime.fromisoformat(result['captured_at']))
        old = now > fresh_until
    except (KeyError, TypeError, ValueError):
        fresh_until, old = None, True
    captures = store.list_simulation_captures(account_id, season, result.get('matchup_id')) if result.get('season') == season else []
    league_captures = store.list_simulation_league_captures(account_id, season, result.get('matchup_id')) if result.get('season') == season else {}
    league_v2_captures = store.list_simulation_league_v2_captures(account_id, season, result.get('matchup_id')) if result.get('season') == season else {}
    from .swings import list_swings
    swings = list_swings(store.db, account_id, season, result['matchup_id']) if result.get('season') == season and result.get('matchup_id') is not None else []
    return {**result, 'swings': swings, 'model': result.get('model') or model_metadata(result.get('shrink')) if result.get('version') == VERSION else result.get('model'),
            'public_model': model_metadata(basis='public_v1'), 'captures': captures, 'league_captures': league_captures, 'league_v2_captures': league_v2_captures, 'refresh': {**status, 'interval_seconds': status.get('retry_seconds', REFRESH_SECONDS)},
            'stale': old or bool(status.get('error')) or result.get('season') != season,
            'fresh_until': fresh_until.isoformat() if fresh_until else None,
            'error': status.get('error')}


@jobs.tracked('simulation')
def run_once(*, now=None, force=False):
    now = now or datetime.now(timezone.utc)
    store = SQLiteStore()
    try:
        accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
        if len(accounts) != 1:
            return None
        account_id, season = accounts[0]
        key = f'simulation_status:{account_id}:{season}'
        status = store.get_preference(key, {})
        retry_at = jobs.stamp(status.get('next_attempt_at'))
        if not force and retry_at and now < retry_at:
            return None
        try:
            result = capture(now=now)
        except Exception as exc:  # any failure keeps the last forecast and the worker alive
            traceback.print_exc()
            # ESPN/credential errors show only their type; our own messages are safe to show.
            reason = (type(exc).__name__ if isinstance(exc, (EspnError, InvalidToken, OSError))
                      else f'{type(exc).__name__}: {exc}')[:160]
            deterministic = isinstance(exc, (ValueError, InvalidToken)) and not isinstance(exc, (EspnError, RolloverPending))
            failures = 0
            if deterministic:
                failures = min(5, status.get('failure_count', 0)+1) if status.get('reason') == reason else 1
            retry_seconds = min(MAX_RETRY_SECONDS, REFRESH_SECONDS*2**max(0, failures-1))
            store.set_preference(key, {**status,
                'last_attempt': now.isoformat(), 'reason': reason,
                'failure_count': failures, 'retry_seconds': retry_seconds,
                'next_attempt_at': (now+timedelta(seconds=retry_seconds)).isoformat() if deterministic else None,
                'error': f'Forecast refresh failed. Retained forecast is stale. Check ESPN login, schedule and the verified matchup end (simulate --through YYYY-MM-DD). Retrying in {retry_seconds//60} minutes.'})
            return None
        return result
    finally:
        store.close()


def retry_delay(*, now=None):
    """Honor persisted deterministic backoff across worker restarts and job requests."""
    store = SQLiteStore()
    try:
        accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
        if len(accounts) == 1:
            account_id, season = accounts[0]
            status = store.get_preference(f'simulation_status:{account_id}:{season}', {})
            retry_at = jobs.stamp(status.get('next_attempt_at'))
            if retry_at:
                return max(0, (retry_at-(now or datetime.now(timezone.utc))).total_seconds())
        return REFRESH_SECONDS
    finally:
        store.close()


def worker():
    while True:
        run_once()
        from .read_cadence import refresh_seconds
        interval = max(retry_delay(), refresh_seconds())
        delay = min(MAX_RETRY_SECONDS, max(interval, jittered(interval)))
        jobs.next_run('simulation',delay)
        time.sleep(delay)
