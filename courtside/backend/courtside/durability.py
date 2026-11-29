"""Durability scorer: P(play) by fantasy status and games missed, scored apart from points.

Read-only shadow. The live rule (forecast_model.availability) is the comparator; this module
never changes it. Pooled beta-binomial cells start at the live constants with 20 pseudo-games
and move walk-forward. Design: docs/research/statistical-methods-2026-11.md, method 2.
Only the CLI and the display-only rest-risk shadow may import this module.
"""
import json
import math
from collections import Counter

from .forecast_model import DTD_PLAY, OUT_STATUSES, active_probability
from . import minutes_trend as mt

VERSION = 'durability-v1'
PRIOR_GAMES = 20
MISSED = ('0', '1', '2-4', '5+')
SOURCES = (('lab_forecasts', 'injury_at_capture'), ('breakout_forecasts', 'injury'),
           ('minutes_trend_forecasts', 'injury_at_capture'))


def bucket(status):
    return 'OUT' if status in OUT_STATUSES else 'DAY_TO_DAY' if status == 'DAY_TO_DAY' else 'ACTIVE'


def missed_bucket(n):
    return '0' if n == 0 else '1' if n == 1 else '2-4' if n <= 4 else '5+'


def live_rule(status):
    """The shared rule for a next game within 24 hours: OUT players sit, constants otherwise."""
    return 0.0 if status in OUT_STATUSES else DTD_PLAY if status == 'DAY_TO_DAY' else active_probability('2000-01-01', '2000-01-01')


def rows(db, account_id, season, lines=None):
    """Earliest pregame capture per player-day with a status, joined to that day's box line."""
    lines = mt.box_lines(db, account_id, season) if lines is None else lines
    names = mt.tables(db)
    found = {}
    for table, key in SOURCES:
        if table not in names:
            continue
        for pid, raw, tipoff in db.execute(f'SELECT player_id,payload,tipoff FROM {table} WHERE account_id=? AND season=?',
                                           (account_id, season)):
            row = json.loads(raw)
            status = row.get(key)
            try:
                tip, cap = mt.utc(tipoff), mt.utc(row['captured_at'])
            except (KeyError, TypeError, ValueError, AttributeError):
                continue
            if cap >= tip or not isinstance(status, str):
                continue
            k = (pid, mt.et_day(tip))
            if k not in found or cap < found[k]['captured']:
                found[k] = {'pid': pid, 'day': k[1], 'tip': tip, 'captured': cap, 'status': status}
    out = []
    for (pid, day), r in sorted(found.items(), key=lambda kv: kv[1]['tip']):
        game = next((g for g in lines.get(pid, []) if g['day'] == day), None)
        if game is None:
            continue
        f = mt.features(mt.history(lines.get(pid, []), r['tip'], known_by=r['captured']))
        out.append({**r, 'played': int(not game['dnp'] and game['minutes'] > 0), 'settled': game['observed'],
                    'games_missed': f['games_missed'], 'cell': (bucket(r['status']), missed_bucket(f['games_missed'])),
                    'live': live_rule(r['status'])})
    return out


def fit(panel, as_of=None):
    """Per-cell posterior mean: live prior at PRIOR_GAMES pseudo-games plus settled plays."""
    counts = Counter()
    plays = Counter()
    for r in panel:
        if as_of is None or (r['settled'] <= as_of and r['tip'] < as_of):
            counts[r['cell']] += 1
            plays[r['cell']] += r['played']
    return {cell: {'n': counts[cell], 'plays': plays[cell], 'prior': live_rule(cell[0]),
                   'p': (live_rule(cell[0])*PRIOR_GAMES+plays[cell])/(PRIOR_GAMES+counts[cell])}
            for cell in counts}


def predict(fitted, cell, status):
    return fitted[cell]['p'] if cell in fitted else live_rule(status)


def brier_gap(scored):
    """Mean shadow minus live squared error (negative favours the shadow), day-clustered 95% t interval."""
    from .pundits import clustered
    result = clustered([(r['day'], (r['shadow']-r['played'])**2-(r['live']-r['played'])**2) for r in scored])
    result['days'] = result.pop('players')
    return result


def wilson(plays, n, z=1.96):
    """Wilson score interval: stays inside [0, 1] and does not collapse in tiny cells."""
    if not n:
        return [0.0, 1.0]
    rate, z2 = plays/n, z*z
    centre = (rate+z2/(2*n))/(1+z2/n)
    half = z*math.sqrt(rate*(1-rate)/n+z2/(4*n*n))/(1+z2/n)
    return [round(max(0.0, centre-half), 3), round(min(1.0, centre+half), 3)]


def calibration(scored):
    cells = {}
    for r in scored:
        c = cells.setdefault(r['cell'], {'n': 0, 'played': 0, 'live': r['live'], 'shadow_sum': 0.0})
        c['n'] += 1
        c['played'] += r['played']
        c['shadow_sum'] += r['shadow']
    table = []
    for (status, missed), c in sorted(cells.items()):
        rate, low_high = c['played']/c['n'], wilson(c['played'], c['n'])
        table.append({'status': status, 'games_missed': missed, 'n': c['n'], 'realized': round(rate, 3),
                      'live': c['live'], 'shadow_mean': round(c['shadow_sum']/c['n'], 3),
                      'realized_95': low_high, 'live_outside_95': not (low_high[0] <= c['live'] <= low_high[1])})
    return table


def replay(db, account_id, season):
    """Walk-forward: each row's cell posterior uses only rows settled before its own capture."""
    panel = rows(db, account_id, season)
    fits, scored = {}, []
    for r in panel:
        if r['captured'] not in fits:
            fits[r['captured']] = fit(panel, r['captured'])
        scored.append({**r, 'shadow': round(predict(fits[r['captured']], r['cell'], r['status']), 4)})
    days = sorted({r['day'] for r in scored})
    later = [r for r in scored if days and r['day'] >= days[len(days)//2]]
    return {'version': VERSION, 'rows': len(scored), 'days': len(days), 'dnp_rows': sum(1-r['played'] for r in scored),
            'brier_gap': brier_gap(scored), 'later_half': {'rows': len(later), 'brier_gap': brier_gap(later)},
            'calibration': calibration(scored), 'fit_now': {f'{s}|{m}': v for (s, m), v in fit(panel).items()},
            'basis': 'P(play) scored apart from points: shadow is a pooled beta-binomial per status x games-missed '
                     'cell starting at the live constants (20 pseudo-games), walk-forward; comparator is the live '
                     'rule for a next game within 24 hours. Exploratory, no gate credit; availability() is unchanged.'}


def read_only_report(path=None):
    from .backtest import read_only_db
    db = read_only_db(path)
    try:
        leagues = db.execute('SELECT DISTINCT account_id,season FROM breakout_games').fetchall() if 'breakout_games' in mt.tables(db) else []
        return {'version': VERSION, 'promote': False,
                'leagues': [{'season': season, **replay(db, account_id, season)} for account_id, season in leagues]}
    finally:
        db.close()
