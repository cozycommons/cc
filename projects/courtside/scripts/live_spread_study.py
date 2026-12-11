"""How wide matchup v2's in-game spread should be (offline, read-only; owner 2026-11-08).

Each saved live capture of our matchup forecasts the rest of that day's points per side; the day's final
capture says what came. Every candidate spread redraws that forecast and is scored against the realized
rest-of-day points: CRPS (lower is better), PIT coverage of the central 80% interval (0.80 is calibrated)
and the share below the 5th/above the 95th percentile.

A live player's remaining fraction is not in captures before 2026-11-08 (166e509 saves it since): it is
recovered as his remaining mean over his largest mean that day, his pregame mean. Candidates scale the
base CV by fraction^-alpha (alpha 0 is the old spread, 0.5 the shipped one), capped at CAP. Captures carry
game ids from 2026-11-09 on; before that a shared same-game factor (--game-shares) groups nothing. Captures are thinned to one per STEP minutes and every (day, side) weighs the
same, since captures five minutes apart are nearly the same forecast. No network, no writes.

--negative-tail runs a bounded three-candidate experiment against shipped alpha 0.5. A shifted
lognormal preserves each in-progress player's mean but permits negative points: (mean + shift) * L
- shift, with E[L]=1. The single shift parameter is fit from negative rest-of-day totals per live
player, averaged equally within day-sides, then tested at half/full/double magnitude. This is an
in-sample diagnostic, not independent validation. Pregame draws are untouched.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import sqlite3
from collections import defaultdict
from datetime import datetime
from pathlib import Path

VERSION = 'live-spread-study-v1'
CAP = 2.0
BIAS = .1  # matchup v2's shared team scale.
BUCKETS = ((0, .25), (.25, .5), (.5, .75), (.75, 1.0001))


def captures(db, step):
    """[(date, side, players, realized, actual_now)] for live captures, thinned to one per `step` minutes."""
    rows, last, finals, full = [], {}, {}, defaultdict(float)
    for stamp, raw in db.execute('SELECT captured_at,payload FROM simulation_replays ORDER BY captured_at'):
        p = json.loads(raw)
        day = p['days'][0]
        for side in (0, 1):
            for pl in day['players'][side]:
                full[(day['date'], pl['id'])] = max(full[(day['date'], pl['id'])], pl['mean'])
        if day['state'] == 'final':
            finals[day['date']] = day['actual']
        elif day['state'] == 'live':
            at = datetime.fromisoformat(stamp)
            if day['date'] in last and (at - last[day['date']]).total_seconds() < step * 60:
                continue
            last[day['date']] = at
            rows.append((day['date'], day))
    out = []
    for date, day in rows:
        if date not in finals:
            continue
        for side in (0, 1):
            players = [{**pl, 'fraction': pl.get('remaining_fraction', min(1.0, pl['mean'] / full[(date, pl['id'])]) if full[(date, pl['id'])] else 1.0)}
                       for pl in day['players'][side] if pl['mean'] > 0]
            out.append((date, side, players, finals[date][side] - day['actual'][side]))
    return out


def draw(players, cv, alpha, game_share, trials, rng, shift=0.0):
    """Remaining-points samples: lognormal per player at CV x fraction^-alpha, a shared team scale and,
    with game_share > 0, part of each in-progress player's log-deviation shared by his game's teammates."""
    games = defaultdict(list)
    for pl in players:
        games[(pl.get('game_id') or pl['id']) if pl['fraction'] < 1 else pl['id']].append(pl)
    samples = []
    for _ in range(trials):
        total = 0.0
        for group in games.values():
            shared = rng.gauss(0, 1)
            for pl in group:
                c = cv if pl['fraction'] >= 1 else min(CAP, cv / pl['fraction'] ** alpha)
                sigma = math.sqrt(math.log1p(c * c))
                rho = game_share if pl['fraction'] < 1 and len(group) > 1 else 0.0
                z = math.sqrt(rho) * shared + math.sqrt(1 - rho) * rng.gauss(0, 1)
                if rng.random() < pl.get('p_play', 1):
                    offset = shift if pl['fraction'] < 1 else 0.0
                    total += (pl['mean'] + offset) * math.exp(sigma * z - sigma * sigma / 2) - offset
        samples.append(total * max(.2, rng.gauss(1, BIAS)))
    samples.sort()
    return samples


def crps(samples, x):
    n = len(samples)
    first = sum(abs(s - x) for s in samples) / n
    spread = sum((2 * i - n + 1) * s for i, s in enumerate(samples)) / (n * n)  # E|S-S'|/2 for sorted samples.
    return first - spread


def score(rows, cv, alpha, game_share, trials, seed, shift=0.0):
    per = defaultdict(lambda: defaultdict(list))
    rng = random.Random(seed)
    for date, side, players, realized in rows:
        live = [pl for pl in players if pl['fraction'] < 1]
        if not live:
            continue  # Nothing in progress: the in-game spread does not apply.
        f = sum(pl['mean'] for pl in live) / sum(pl['mean'] / pl['fraction'] for pl in live)
        s = draw(players, cv, alpha, game_share, trials, rng, shift)
        pit = sum(v <= realized for v in s) / len(s)
        bucket = next(b for b in BUCKETS if b[0] <= f < b[1])
        for key in ('all', bucket):
            per[key][(date, side)].append((crps(s, realized), .1 <= pit <= .9, pit < .05, pit > .95))
    out = {}
    for key, groups in per.items():
        means = [[sum(v[i] for v in g) / len(g) for i in range(4)] for g in groups.values()]
        out[key] = {'n': sum(len(g) for g in groups.values()), 'groups': len(groups),
                    **{name: sum(m[i] for m in means) / len(means) for i, name in
                       enumerate(('crps', 'cover80', 'below5', 'above95'))}}
    return out


def negative_tail_study(rows, cv, trials, seed=71):
    """Fit one points parameter from this sample; spend exactly three candidate trials."""
    negative = defaultdict(list)
    for date, side, players, realized in rows:
        live = [p for p in players if p['fraction'] < 1]
        if realized < 0 and live:
            negative[(date, side)].append(-realized / len(live))
    shift = (sum(sum(v) / len(v) for v in negative.values()) / len(negative)) if negative else 0.0
    baseline = score(rows, cv, .5, 0, trials, seed)
    results = [{'candidate': 'shipped', 'shift': 0.0, 'scores': baseline, 'accepted': False}]
    for multiplier in (.5, 1, 2):
        value = shift * multiplier
        scores = score(rows, cv, .5, 0, trials, seed, shift=value)
        late = (0, .25)
        accepted = (late in scores and late in baseline and
                    scores[late]['cover80'] - baseline[late]['cover80'] >= .05 and
                    scores['all']['crps'] <= baseline['all']['crps'] + .05)
        results.append({'candidate': f'shift x{multiplier:g}', 'shift': value,
                        'scores': scores, 'accepted': accepted})
    return {'fit_shift': shift, 'negative_day_sides': len(negative), 'results': results}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--db', type=Path, default=Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside'))
                        / 'courtside.sqlite3')
    parser.add_argument('--step', type=int, default=15, help='minutes between kept captures')
    parser.add_argument('--trials', type=int, default=800)
    parser.add_argument('--cv', type=float, default=.5)
    parser.add_argument('--alphas', default='0,0.25,0.5,0.75,1')
    parser.add_argument('--game-shares', default='0')
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--negative-tail', action='store_true', help='shipped baseline plus three mean-preserving shifted-lognormal candidates')
    args = parser.parse_args()
    db = sqlite3.connect(f'file:{args.db}?mode=ro', uri=True)
    rows = captures(db, args.step)
    if args.negative_tail:
        experiment = negative_tail_study(rows, args.cv, args.trials)
        print(f"Fit shift {experiment['fit_shift']:.4f} points from {experiment['negative_day_sides']} negative day-sides; in-sample.")
        for r in experiment['results']:
            for key in ('all', (0, .25)):
                v = r['scores'].get(key)
                if v:
                    print(f"{r['candidate']:<12} shift {r['shift']:.4f} {str(key):<10} "
                          f"CRPS {v['crps']:.4f} cover80 {v['cover80']:.4f} below5 {v['below5']:.4f} "
                          f"above95 {v['above95']:.4f} n {v['n']} groups {v['groups']} accepted {r['accepted']}")
        return
    results = []
    for g in map(float, args.game_shares.split(',')):
        for a in map(float, args.alphas.split(',')):
            results.append({'alpha': a, 'game_share': g, 'scores': score(rows, args.cv, a, g, args.trials, seed=71)})
    if args.json:
        print(json.dumps(results, default=str, indent=1))
        return
    days = sorted({r[0] for r in rows})
    print(f'{VERSION}: {len(rows)} capture-sides, {len(days)} days ({days[0]}..{days[-1]}), cv {args.cv}, step {args.step} min')
    print('cover80 should read 0.80; below5 and above95 0.05 each; crps lower is better. Equal weight per day-side.')
    for key in ('all', *BUCKETS):
        label = 'all live' if key == 'all' else f'game left {key[0]:.2f}-{min(1, key[1]):.2f}'
        print(f'\n{label}')
        for r in results:
            s = r['scores'].get(key)
            if s:
                print(f"  alpha {r['alpha']:<4} game {r['game_share']:<3}  crps {s['crps']:6.2f}  cover80 {s['cover80']:.2f}  "
                      f"below5 {s['below5']:.2f}  above95 {s['above95']:.2f}  (n {s['n']}, day-sides {s['groups']})")


if __name__ == '__main__':
    main()
