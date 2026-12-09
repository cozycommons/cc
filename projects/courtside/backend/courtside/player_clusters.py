"""Private conditional production shadow. Never imported by live forecast models."""
import json
import math
import random
from .forecast_model import fit_shrink
from .lab import utc

VERSION = 'player-cluster-v1'
CLUSTERS = ('unknown_role', 'reserve', 'rotation', 'heavy_big', 'heavy_other')
PRIOR = 50


def classify(minutes, slots):
    if isinstance(minutes, bool) or not isinstance(minutes, (float, int)) or not math.isfinite(minutes) or not 0 < minutes <= 48:
        return 'unknown_role'
    if minutes < 24:
        return 'reserve'
    if minutes < 32:
        return 'rotation'
    return 'heavy_big' if 4 in slots else 'heavy_other'


def eligible(row):
    if row.get('backfilled'):
        return False
    if row.get('actual') is None or row.get('settled_at') is None:
        return False
    try:
        return (row['starter_at_capture'] is True and row['injury_at_capture'] == 'ACTIVE'
                and utc(row['captured_at']) < utc(row['tipoff']) <= utc(row['settled_at'])
                and row['baseline'] > 0 and math.isfinite(row['baseline'])
                and math.isfinite(row['actual'])
                and (bool(row['played']) if row['played'] is not None else row['actual'] != 0))
    except (AttributeError, KeyError, TypeError, ValueError):
        return False


def rows(db, account, season):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='lab_forecasts'").fetchone():
        return []
    return [{**json.loads(raw), 'actual': actual, 'settled_at': stamp, 'played': played}
            for raw, actual, stamp, played in db.execute(
                'SELECT payload,actual,settled_at,played FROM lab_forecasts WHERE account_id=? AND season=? AND version=?',
                (account, season, VERSION))]


def fit(db, account, season, stamp):
    global_fit = fit_shrink(db, account, season, as_of=stamp)
    sample = [r for r in rows(db, account, season) if eligible(r) and utc(r['settled_at']) <= utc(stamp)]
    factors = {}
    for cluster in CLUSTERS:
        group = [r for r in sample if r['cluster'] == cluster]
        n = len(group)
        ratio = sum(r['actual'] for r in group)/sum(r['baseline'] for r in group) if n else None
        factor = (PRIOR*global_fit['factor'] + n*ratio)/(PRIOR+n) if n else global_fit['factor']
        factors[cluster] = {'n': n, 'ratio': ratio, 'factor': max(.75, min(1., factor))}
    return {'as_of': stamp, 'prior_n': PRIOR, 'global': global_fit, 'clusters': factors}


def capture(store, account, period, day, player, game, team, ours, slot, now, scoring, base):
    from .lab import freeze
    if store.db.execute('SELECT 1 FROM lab_forecasts WHERE account_id=? AND season=? AND period=? AND player_id=? AND version=?',
                        (account['id'], account['season'], period, player['id'], VERSION)).fetchone():
        return False
    fitted = fit(store.db, account['id'], account['season'], now.isoformat())
    slots = list(player.get('eligibleSlots', []))
    cluster = classify(base['projected_minutes'], slots)
    baseline = max(0, base['baseline'])
    prediction = {**base, 'cluster': cluster, 'eligible_slots': slots, 'fit': fitted,
                  'flat_mean': baseline*fitted['global']['factor'],
                  'cluster_mean': baseline*fitted['clusters'][cluster]['factor']}
    return freeze(store, account, period, day, player, game, team, ours, slot, now, scoring,
                  version=VERSION, prediction=prediction)


def score(sample):
    n = len(sample)
    metrics = {}
    series = {}
    for key in ('flat', 'cluster'):
        errors = [r[key+'_mean']-r['actual'] for r in sample]
        series[key+'_mae'] = [abs(e) for e in errors]
        series[key+'_bias'] = errors
    series['mae_gap'] = [a-b for a,b in zip(series['cluster_mae'], series['flat_mae'])]
    series['bias_gap'] = [a-b for a,b in zip(series['cluster_bias'], series['flat_bias'])]
    days = sorted({r['day'] for r in sample})
    for key, values in series.items():
        interval = None
        if len(days) >= 2:
            blocks = {d: [v for r,v in zip(sample, values) if r['day'] == d] for d in days}
            rng = random.Random(71)
            draws = []
            for _ in range(2000):
                draw = [v for d in rng.choices(days, k=len(days)) for v in blocks[d]]
                draws.append(sum(draw)/len(draw))
            draws.sort()
            interval = [draws[100], draws[1899]]
        metrics[key] = {'mean': sum(values)/n if n else None, 'range_90': interval}
    return {'n': n, 'days': len(days), **metrics}


def report(db):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='lab_forecasts'").fetchone():
        leagues = []
    else:
        leagues = db.execute('SELECT DISTINCT account_id,season FROM lab_forecasts WHERE version=?', (VERSION,)).fetchall()
    results = []
    for aid, season in leagues:
        saved = rows(db, aid, season)
        sample = [r for r in saved if eligible(r)]
        overall = score(sample)
        upper = (overall['mae_gap']['range_90'] or [None, None])[1]
        results.append({'account_id': aid, 'season': season, 'captured': len(saved),
                        'pending': sum(r['actual'] is None for r in saved),
                        'excluded_settled': sum(r['actual'] is not None and not eligible(r) for r in saved),
                        'overall': overall, 'clusters': {c: score([r for r in sample if r['cluster'] == c]) for c in CLUSTERS},
                        'statistical_gate_met': len(sample) >= 300 and upper is not None and upper < 0})
    return {'version': VERSION, 'promote': False, 'owner_approval_required': True, 'leagues': results,
            'basis': 'Unseen frozen pregame ACTIVE starters who played; conditional production only. Day block bootstrap 90% ranges; negative paired MAE gap favors clusters.'}
