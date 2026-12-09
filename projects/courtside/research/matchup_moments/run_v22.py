"""matchup v2 vs v2.2 on league-sim moments: python -m research.matchup_moments.run_v22 --fit-spread | --split dev|holdout

Protocol: protocol-v22.json (registered before scoring). Reads the research store only; writes rows and
results under research/matchup_moments/ and appends to research/backtest/ledger.jsonl (and, for the
holdout, research/looks.jsonl). Scoring refuses to run unless the protocol and code are committed.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import time
from concurrent.futures import ProcessPoolExecutor
from datetime import date
from pathlib import Path

import subprocess

import numpy as np

from .run import BUCKETS, ROOT, RULES, STATS, _clean, _write_rows  # first: puts backend/ on sys.path

from courtside import moments  # noqa: E402
from courtside.forecast_model import MATCHUP_V22_SPREAD  # noqa: E402
from research.backtest import ledger  # noqa: E402
from research.league_sim.data import load_seasons  # noqa: E402
from research.league_sim.league import League, make_draws  # noqa: E402
from research.league_sim.projections import build_tables, preseason  # noqa: E402

from . import replay_v22  # noqa: E402

HERE = Path(__file__).resolve().parent
CODE = ['research/matchup_moments/protocol-v22.json', 'research/matchup_moments/replay_v22.py',
        'research/matchup_moments/run_v22.py', 'research/matchup_moments/replay.py', 'backend/courtside/moments.py',
        'backend/courtside/simulation.py', 'backend/courtside/forecast_model.py', 'backend/courtside/streaming_credit.py',
        'research/league_sim/league.py', 'research/league_sim/projections.py']


def _commit_clean() -> str:
    dirty = subprocess.run(['git', 'status', '--porcelain', '--', *CODE], cwd=ROOT, capture_output=True, text=True).stdout
    if dirty.strip():
        raise SystemExit(f'Refusing to score: commit these first:\n{dirty}')
    return subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, capture_output=True, text=True).stdout.strip()
PROTOCOL_PATH = HERE / 'protocol-v22.json'
PROTOCOL = json.loads(PROTOCOL_PATH.read_text())
SPLIT = 'matchup-moments:2026'
_WORLD: dict = {}


def _init(world: dict) -> None:
    _WORLD.update(world)


def _job(job):
    season, rep, trials, spreads = job
    tables, pre, positions = _WORLD[season]
    draws = make_draws(np.random.default_rng([PROTOCOL['seed'], season, rep]), len(tables.players), len(tables.days), RULES)
    league = League(tables, pre, positions, RULES, draws, ('market', 'stream'))
    rows = replay_v22.replay(league, trials, spreads)
    for r in rows:
        r.update(season=season, rep=rep)
    return rows


def simulate(seasons, reps, trials, spreads, workers):
    loaded = load_seasons(STATS, seasons)
    world = {}
    for y, season in loaded.items():
        pre = preseason(season)
        world[y] = (build_tables(season, pre, RULES), pre, season.positions)
    jobs = [(y, r, trials, tuple(spreads)) for y in seasons for r in reps]
    with ProcessPoolExecutor(workers, initializer=_init, initargs=(world,)) as pool:
        return [row for rows in pool.map(_job, jobs) for row in rows]


def events(rows, spread):
    out = []
    for r in rows:
        out.append({'cluster': f"{r['season']}-w{r['week']}",
                    'matchup': f"{r['season']}-{r['rep']}-{r['week']}-{r['pair'][0]}-{r['pair'][1]}",
                    'stamp': r['i'], 'bucket': moments.label(r['days_left'], 'pre'),
                    'p': {'v2': r['v2'], 'v22': r[f'v22@{spread}'], 'coin': .5}, 'y': r['y'], 'row': r})
    return out


def z_sd(evs, key):
    z = [(e['row']['margin'] - e['row'][key]['mean']) / e['row'][key]['sd'] for e in evs if e['row'][key]['sd'] > 0]
    return float(np.std(z)) if z else None


def fit_spread(rows, grid):
    first = moments.first_per_bucket(events(rows, grid[0]))
    by = {s: z_sd([{**e, 'row': e['row']} for e in first], f'v22_margin@{s}') for s in grid}
    chosen = min(grid, key=lambda s: abs(by[s] - 1))
    ordered = sorted(grid)
    for lo, hi in zip(ordered, ordered[1:]):
        if (by[lo] - 1) * (by[hi] - 1) <= 0 and by[lo] != by[hi]:
            chosen = lo + (1 - by[lo]) * (hi - lo) / (by[hi] - by[lo])
            break
    return {'z_sd': by, 'v2_z_sd': z_sd(first, 'v2_margin'), 'spread': round(chosen, 2), 'events': len(first)}


def _gap(evs, a, b):
    brier = lambda e, m: (e['p'][m] - e['y']) ** 2
    gap = lambda e: brier(e, a) - brier(e, b)
    return {'mean': sum(gap(e) for e in evs) / len(evs), 'ci95': moments.mean_interval(evs, gap)}


def score(rows, spread):
    evs = moments.first_per_bucket(events(rows, spread))
    out = {}
    groups = {'all pre': evs, **{b: [e for e in evs if e['bucket'] == b] for b in BUCKETS}}
    for name, cell in groups.items():
        if not cell:
            continue
        v2 = moments.summarize(cell, ('v2', 'coin'), reference='v2')
        v22 = moments.summarize(cell, ('v22', 'coin'), reference='v22')
        out[name] = {'n': len(cell), 'clusters': len({e['cluster'] for e in cell}),
                     'brier': {'v2': v2['v2']['brier'], 'v22': v22['v22']['brier']},
                     'v22_minus_v2': _gap(cell, 'v22', 'v2'),
                     'slope': {'v2': (v2['slope'] or {}).get('slope'), 'v22': (v22['slope'] or {}).get('slope')},
                     'reliability': {'v2': v2['reliability'], 'v22': v22['reliability']},
                     'z_sd': {'v2': z_sd(cell, 'v2_margin'), 'v22': z_sd(cell, f'v22_margin@{spread}')},
                     'mean_q': float(np.mean([q for e in cell for q in e['row']['q']])),
                     'stream_points_per_side': float(np.mean([p for e in cell for p in e['row']['stream_points']])),
                     'margin_beta': _beta(cell)}
    return out


def _beta(cell):
    """Slope of the realized margin on each model's expected margin (1 = right-sized)."""
    out = {}
    realized = np.array([e['row']['margin'] for e in cell])
    for key in ('expected_v2', 'expected'):
        x = np.array([e['row'][key][0] - e['row'][key][1] for e in cell])
        out['v2' if key == 'expected_v2' else 'v22'] = float(np.cov(realized, x, bias=True)[0, 1] / x.var()) if x.var() else None
    return out


def gate(dev, hold=None):
    seven = dev['7d pre']
    result = {
        'D1': .90 <= seven['slope']['v22'] <= 1.10,
        'D2': seven['v22_minus_v2']['ci95'][1] < 0,
        'D3': all(dev[b]['v22_minus_v2']['ci95'][1] < .002 for b in BUCKETS[1:] if b in dev),
        'D4': all(abs(band['gap']) <= .05 for band in seven['reliability']['v22'] if band['n'] >= 200),
    }
    if hold is not None:
        result['H1'] = all(hold[b]['v22_minus_v2']['ci95'][1] < .002 for b in BUCKETS if b in hold)
        result['H2'] = hold['all pre']['v22_minus_v2']['mean'] <= 0
        result['promote'] = all(result.values())
    return result


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--fit-spread', action='store_true')
    parser.add_argument('--split', choices=('dev', 'holdout'))
    parser.add_argument('--reuse', action='store_true')
    parser.add_argument('--workers', type=int, default=max(1, (os.cpu_count() or 2) - 1))
    parser.add_argument('--stamp', default=date.today().isoformat())
    args = parser.parse_args()
    sha = hashlib.sha256(PROTOCOL_PATH.read_bytes()).hexdigest()
    start = time.time()
    if args.fit_spread:
        grid = PROTOCOL['spread_fit']['grid']
        rows = simulate(PROTOCOL['seasons_dev'], (8, 9), 1000, grid, args.workers)
        result = {'protocol_sha256': sha, **fit_spread(rows, grid), 'seconds': round(time.time() - start)}
        (HERE / f'spread-fit-v22-{args.stamp}.json').write_text(json.dumps(_clean(result), indent=1, sort_keys=True))
        print(json.dumps(result, indent=1))
        return
    commit = _commit_clean()
    spread = MATCHUP_V22_SPREAD
    if args.split == 'dev':
        rows = simulate(PROTOCOL['seasons_dev'], range(8), 2000, (spread,), args.workers)
        _write_rows(HERE / f'rows-v22-dev-{args.stamp}.jsonl.gz', rows)
        scored = score(rows, spread)
        result = {'protocol_sha256': sha, 'commit': commit, 'split': 'dev', 'spread': spread, 'scores': scored,
                  'gate': gate(scored), 'seconds': round(time.time() - start)}
        (HERE / f'results-v22-dev-{args.stamp}.json').write_text(json.dumps(_clean(result), indent=1, sort_keys=True))
        ledger.append(ledger.LEDGER, {'date': args.stamp, 'event': 'scored', 'experiment': 'matchup-moments-v22 dev',
                                      'protocol': 'research/matchup_moments/protocol-v22.json', 'protocol_sha256': sha,
                                      'commit': commit, 'candidates': 1, 'verdicts': result['gate']})
        print(json.dumps(result['gate'], indent=1))
        return
    dev = json.loads(sorted(HERE.glob('results-v22-dev-*.json'))[-1].read_text())
    if dev['protocol_sha256'] != sha:
        raise SystemExit('protocol-v22.json changed since the dev run')
    opened = ledger.holdout_opened(ledger.LEDGER, sha, PROTOCOL['holdout'])
    if opened and not args.reuse:
        raise SystemExit('Holdout already scored under this protocol; --reuse labels a weaker look')
    from courtside.research_looks import record
    stamp = record('matchup-moments-v22', SPLIT, reused=True,
                   note=f'protocol {sha[:12]}; look 1 was matchup-moments-v1; shares NBA outcomes with league-sim:2026 and box-form:2026')
    ledger.append(ledger.LEDGER, {'date': args.stamp, 'event': 'holdout_opened', 'experiment': 'matchup-moments-v22',
                                  'protocol_sha256': sha, 'holdout': PROTOCOL['holdout'], 'commit': commit,
                                  'look_count': stamp['look_count']})
    rows = simulate([PROTOCOL['holdout']], range(8), 2000, (spread,), args.workers)
    _write_rows(HERE / f'rows-v22-holdout-{args.stamp}.jsonl.gz', rows)
    scored = score(rows, spread)
    result = {'protocol_sha256': sha, 'commit': commit, 'split': 'holdout', 'look': stamp, 'spread': spread,
              'scores': scored, 'gate': gate(dev['scores'], scored), 'seconds': round(time.time() - start)}
    (HERE / f'results-v22-holdout-{args.stamp}.json').write_text(json.dumps(_clean(result), indent=1, sort_keys=True))
    ledger.append(ledger.LEDGER, {'date': args.stamp, 'event': 'scored', 'experiment': 'matchup-moments-v22',
                                  'protocol': 'research/matchup_moments/protocol-v22.json', 'protocol_sha256': sha,
                                  'commit': commit, 'holdout': PROTOCOL['holdout'], 'look_count': stamp['look_count'],
                                  'reused': True, 'candidates': 1, 'verdicts': result['gate']})
    print(json.dumps(result['gate'], indent=1))


if __name__ == '__main__':
    main()
