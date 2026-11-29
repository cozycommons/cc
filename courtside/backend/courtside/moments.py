"""Moment scoring: every saved matchup v2 forecast against the final, by time left.

`courtside backtest --moments` (read-only, no ESPN). A moment is one capture: "Saturday,
up 76, 2 days left, said 80%". Captures are bucketed by calendar days left in the matchup
(today included until its games finish) and phase: `pre` before today's first tip, `live`
while games run. A capture after today's games are final counts as the next day's `pre`;
on the final day it is bucket `0d`, the outcome all but known.

One matchup (an account/season/matchup/team pair) is one cluster. Each cluster contributes
at most one forecast per bucket, the first in it, so five-minute repeats cannot pile up.
Intervals resample whole clusters (docs/backtesting.md#rows-are-not-independent-evidence).
Pairings in the same week share NBA nights; that dependence is not modeled here.

The scoring helpers are shared with research/matchup_moments (historical replay).
"""
import json
import math
import random
from datetime import date

from .backtest import normal_baseline, read_only_db

BANDS = ((.5, .6), (.6, .7), (.7, .8), (.8, .9), (.9, 1.0001))
CLIP = 1e-6


def bucket(row):
    """(days_left, phase) from a frozen replay row; nothing later than the capture is read."""
    today = row['days'][0] if row.get('days') else {}
    left = (date.fromisoformat(row['through']) - date.fromisoformat(row['date'])).days + 1
    if today.get('state') == 'final':
        return left - 1, 'pre'
    live = today.get('state') == 'live' or any(
        p.get('remaining_fraction', 1) < 1 for side in today.get('players', []) for p in side)
    return left, 'live' if live else 'pre'


def label(days_left, phase):
    return '0d' if days_left <= 0 else f'{days_left}d {phase}'


def order(labels):
    """7d pre, 7d live, 6d pre ... 1d live, 0d."""
    def key(text):
        if text == '0d':
            return (0, 0)
        days, phase = text.split()
        return (-int(days[:-1]), phase != 'pre')
    return sorted(labels, key=key)


def first_per_bucket(events):
    """Earliest event per (matchup, bucket). An event's matchup defaults to its cluster;
    events carry 'stamp' and an optional tie-break 'rank'."""
    kept = {}
    for event in sorted(events, key=lambda e: (e['stamp'], e.get('rank', 0))):
        kept.setdefault((event.get('matchup', event['cluster']), event['bucket']), event)
    return list(kept.values())


def _clip(p):
    return max(CLIP, min(1-CLIP, p))


def _brier(p, y):
    return (p-y)**2


def _log_loss(p, y):
    return -math.log(_clip(p) if y else _clip(1-p))


def mean_interval(events, value, *, draws=2000, seed=71):
    """95% percentile interval of mean(value(e)), resampling whole clusters."""
    sums = {}
    for event in events:
        total, count = sums.get(event['cluster'], (0.0, 0))
        sums[event['cluster']] = (total + value(event), count + 1)
    cells = [sums[k] for k in sorted(sums, key=str)]
    if len(cells) < 2:
        return None
    rng = random.Random(seed)
    values = []
    for _ in range(draws):
        sample = rng.choices(cells, k=len(cells))
        values.append(sum(t for t, _ in sample)/sum(c for _, c in sample))
    values.sort()
    return [values[int(.025*draws)], values[min(draws-1, int(.975*draws))]]


def reliability(events, method='v2', *, draws=2000, seed=71):
    """Favorite's probability against how often the favorite won, by band, with cluster intervals."""
    rows = []
    for low, high in BANDS:
        cell = [e for e in events if low <= max(e['p'][method], 1-e['p'][method]) < high]
        def fav(e):
            p = e['p'][method]
            return (max(p, 1-p), e['y'] if p >= .5 else 1-e['y'])
        forecast = sum(fav(e)[0] for e in cell)/len(cell) if cell else None
        won = sum(fav(e)[1] for e in cell)/len(cell) if cell else None
        rows.append({'band': f'{round(low*100)}-{min(100, round(high*100))}', 'n': len(cell),
                     'forecast': forecast, 'won': won, 'gap': None if not cell else won - forecast,
                     'gap_95': mean_interval(cell, lambda e: fav(e)[1] - fav(e)[0], draws=draws, seed=seed)})
    return rows


def calibration_slope(pairs, iterations=25):
    """Logistic fit y ~ a + b*logit(p). b < 1: overconfident; b > 1: underconfident."""
    xs = [math.log(_clip(p)/(1-_clip(p))) for p, _ in pairs]
    ys = [y for _, y in pairs]
    if len(set(ys)) < 2 or len(pairs) < 30:
        return None
    a, b = 0.0, 1.0
    for _ in range(iterations):
        g0 = g1 = h00 = h01 = h11 = 0.0
        for x, y in zip(xs, ys):
            mu = 1/(1+math.exp(-max(-30, min(30, a + b*x))))
            w = mu*(1-mu)
            g0 += y - mu
            g1 += (y - mu)*x
            h00 += w
            h01 += w*x
            h11 += w*x*x
        det = h00*h11 - h01*h01
        if det <= 1e-12:
            return None
        a += (h11*g0 - h01*g1)/det
        b += (h00*g1 - h01*g0)/det
    return {'intercept': a, 'slope': b}


def summarize(events, methods, *, reference='v2', draws=2000, seed=71):
    """Brier, log loss and paired gaps on identical events (every method present)."""
    events = [e for e in events if all(e['p'].get(m) is not None for m in methods)]
    out = {'n': len(events), 'clusters': len({e['cluster'] for e in events})}
    if not events:
        return out
    for m in methods:
        out[m] = {'brier': sum(_brier(e['p'][m], e['y']) for e in events)/len(events),
                  'log_loss': sum(_log_loss(e['p'][m], e['y']) for e in events)/len(events),
                  'brier_95': mean_interval(events, lambda e, m=m: _brier(e['p'][m], e['y']), draws=draws, seed=seed)}
        if m != reference:
            gap = lambda e, m=m: _brier(e['p'][reference], e['y']) - _brier(e['p'][m], e['y'])
            out[m]['v2_minus_this'] = sum(gap(e) for e in events)/len(events)
            out[m]['v2_minus_this_95'] = mean_interval(events, gap, draws=draws, seed=seed)
    out['reliability'] = reliability(events, reference, draws=draws, seed=seed)
    out['slope'] = calibration_slope([(e['p'][reference], e['y']) for e in events])
    return out


def score(events, methods, *, draws=2000, seed=71, reference='v2'):
    """Every bucket, plus pregame and in-game buckets pooled; 0d (outcome all but known) is apart."""
    events = first_per_bucket(events)
    labels = order({e['bucket'] for e in events})
    groups = {'all pre': [e for e in events if e['bucket'].endswith('pre')],
              'all live': [e for e in events if e['bucket'].endswith('live')]}
    groups.update({b: [e for e in events if e['bucket'] == b] for b in labels})
    return {name: summarize(rows, methods, draws=draws, seed=seed, reference=reference) for name, rows in groups.items()}


def live_events(db):
    """Every saved v2 forecast of a finished, untied matchup, aligned to team_ids[0]."""
    from .backtest import _forecasts
    from .simulation import _trial_totals
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'simulation_outcomes' not in tables:
        return [], {'pending': 0, 'ties': 0}
    outcomes = {(a, s, m, frozenset((home, away))): (home, json.loads(scores))
                for a, s, m, home, away, scores, _ in db.execute('SELECT * FROM simulation_outcomes')}
    events, skipped, recomputed = [], {'pending': 0, 'ties': 0}, {}
    rows = [r for r in _forecasts(db, tables) if not r[5].get('backfilled')]
    for stamp, rank, aid, season, matchup, row in rows:
        cluster = (aid, season, matchup, frozenset(row['team_ids']))
        outcome = outcomes.get(cluster)
        if not outcome or row['date'] > row['through']:
            skipped['pending'] += 1
            continue
        home, scores = outcome
        if scores[0] == scores[1]:
            skipped['ties'] += 1
            continue
        ours = scores[0] if row['team_ids'][0] == home else scores[1]
        theirs = scores[1] if row['team_ids'][0] == home else scores[0]
        days_left, phase = bucket(row)
        events.append({'cluster': cluster, 'stamp': stamp, 'rank': rank, 'bucket': label(days_left, phase),
                       'row': row, 'y': int(ours > theirs),
                       'p': {'v1': row['public_chance']/100 if row.get('public_chance') is not None else None,
                             'normal': normal_baseline(row), 'coin': .5}})
    # Recompute v2 only for the events that survive first-per-bucket; league rows carry it.
    kept = first_per_bucket(events)
    cache = {}
    for event in kept:
        row = event.pop('row')
        event['p']['v22'] = v22_chance(db, event['cluster'], row, cache)
        if (row.get('shadow_v24') or {}).get('version') == 'matchup-v2.4':
            event['p']['v24'] = row['shadow_v24']['chance']/100   # saved beside the v2.2 headline only
        if row.get('forecast_version') == 'matchup-v2.2':
            # A v2.2 headline saved matchup v2 beside it.
            event['p']['v2'] = (row.get('shadow') or {}).get('chance', math.nan)/100
        elif 'model_chance' in row:
            event['p']['v2'] = row['model_chance']/100
        else:
            wins, _ = _trial_totals(row['days'], row['scores'], cv=row['cv'], bias=row['bias'],
                                    trials=row['trials'], seed=row['seed'], streams=row.get('streams'),
                                    spread=row.get('spread', 1.0))
            event['p']['v2'] = sum(wins[-1])/row['trials']
            recomputed[event['cluster']] = recomputed.get(event['cluster'], 0) + 1
        event['cluster'] = '/'.join(str(x) for x in (*event['cluster'][:3], *sorted(event['cluster'][3])))
    return kept, skipped


def v22_chance(db, cluster, row, cache):
    """matchup v2.2's chance for one saved capture: its own headline or shadow when it saved one,
    otherwise rebuilt from the capture's frozen inputs as of its timestamp (retro_v22)."""
    if row.get('forecast_version') == 'matchup-v2.2' and 'model_chance' in row:
        return row['model_chance']/100
    shadow = row.get('shadow') or {}
    if shadow.get('version') == 'matchup-v2.2':
        return shadow['chance']/100
    try:
        days, streams, trials = retro_v22(db, cluster[0], cluster[1], row, cache)
    except (KeyError, TypeError, ValueError):
        return None
    from .simulation import _trial_totals
    from .forecast_model import MATCHUP_V22_SPREAD
    wins, _ = _trial_totals(days, row['scores'], cv=row['cv'], bias=row['bias'], trials=trials, seed=row['seed'],
                            streams=streams, spread=MATCHUP_V22_SPREAD)
    return sum(wins[-1])/trials


RETRO_TRIALS = 5000


def retro_v22(db, aid, season, row, cache):
    """Approximate v2.2 inputs from a v2 capture, reading only data saved before it.

    Selected players are kept (lineups are not re-ranked); ACTIVE players' play probabilities take
    recent-missed-v1 from box lines observed by the capture hour; streams use the propensity fit,
    adds used, free-agent pool and schedule saved by then. Returns (days, streams, trials).
    """
    import copy
    from datetime import datetime, timezone
    from . import streaming_credit as sc
    from .forecast_model import recent_missed, recent_missed_play
    captured = datetime.fromisoformat(row['captured_at'].replace('Z', '+00:00')).astimezone(timezone.utc)
    cutoff = captured.replace(minute=0, second=0, microsecond=0).isoformat()
    if (aid, season) not in cache:
        # The NBA schedule is known in advance (not an outcome): every saved season-replay schedule, newest wins.
        schedule = {}
        for day, f in sorted(sc._first_captures(db, aid, season, '9999').items()):
            schedule.update(f['schedule'])
        cache[(aid, season)] = schedule
    key = (aid, season, cutoff)
    if key not in cache:
        cache[key] = {'missed': recent_missed(db, aid, season, cutoff), 'fit': sc.live_fit(db, aid, season, cutoff),
                      'adds': sc._adds_by_day(db, aid, season, cutoff), 'schedule': cache[(aid, season)]}
    ctx = cache[key]
    days = copy.deepcopy(row['days'])
    seen = {}
    for day in days:
        for side in day['players']:
            for p in side:
                k = seen.get(p['id'], 0)
                missed = ctx['missed'].get(p['id'])
                if (missed and p.get('status', 'ACTIVE') == 'ACTIVE' and p.get('remaining_fraction', 1) == 1
                        and p.get('availability_rule', 'default') == 'default'):
                    p['p_play'] = recent_missed_play(p['p_play'], missed, k)
                seen[p['id']] = k + 1
    if any(d['date'] not in ctx['schedule'] for d in days):
        raise ValueError('schedule unavailable')
    schedule = {d['date']: set(ctx['schedule'][d['date']] or ()) for d in days}
    replacement = sc.replacement(db, aid, season, cutoff, schedule, row['shrink']['factor'])
    start = row.get('matchup_start') or row['date']
    streams = []
    for side, tid in enumerate(row['team_ids']):
        used = sum(n for (team, day), n in ctx['adds'].items() if team == tid and start <= day <= row['date'])
        streams.append(sc.side([{'date': d['date'], 'players': d['players'][side]} for d in days],
                               q=sc.propensity(ctx['fit'], tid), adds_left=max(0, sc.CAP - used),
                               fills_per_add=ctx['fit']['fills_per_add'], replacement=replacement, slots_n=10))
    return days, streams, min(row.get('trials', RETRO_TRIALS), RETRO_TRIALS)


def report(db, *, draws=2000):
    events, skipped = live_events(db)
    pregame_v1 = [e for e in events if e['p']['v1'] is not None]
    return {
        'version': 'moments-v1',
        'basis': 'Every saved matchup v2 forecast of a finished matchup, first capture per matchup and bucket. '
                 'Buckets: calendar days left including today, pre = before today\'s first tip, live = games '
                 'running. Clusters are matchups (pairings); intervals resample clusters (95%). Normal = same '
                 'expected margin, independent 50% CV. Public v1 exists only on the first pregame capture of '
                 'each scoring day (league rows), so it is compared on that subset.',
        'skipped': skipped,
        'events': len(events), 'clusters': len({e['cluster'] for e in events}),
        'v2_normal_coin': score(events, ('v2', 'normal', 'coin'), draws=draws),
        'v2_v1_normal_coin_pregame': score(pregame_v1, ('v2', 'v1', 'normal', 'coin'), draws=draws),
        # matchup v2.2 against v2 on identical events (reference v2.2: 'v2_minus_this' is v2.2 minus v2).
        'v22_v2': score(events, ('v22', 'v2', 'coin'), draws=draws, reference='v22'),
        # matchup v2.4 shadow against v2.2 on the captures that saved it (reference v2.4).
        'v24_v22': score([e for e in events if e['p'].get('v24') is not None and e['p'].get('v22') is not None],
                         ('v24', 'v22', 'coin'), draws=draws, reference='v24'),
        'v22_basis': 'v2.2 is the saved headline or shadow when the capture has one; older captures are rebuilt '
                     'from their frozen inputs as of the capture hour, lineups not re-ranked, 5,000 trials.',
        'sample_note': 'Descriptive. Few clusters: read intervals, not point estimates. Pairings in one week '
                       'share NBA nights, so cluster intervals are still too narrow.',
    }


def read_only_report(path=None):
    db = read_only_db(path)
    try:
        return report(db)
    finally:
        db.close()
