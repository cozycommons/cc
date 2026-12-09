"""matchup v2.2 vs OUT return credit by games missed (+ team-scale refit) on league-sim moments (protocol-v24.json).

    python -m research.matchup_moments.run_v24 --all      # curve, fit, dev, then holdout only if a candidate passes dev
    python -m research.matchup_moments.run_v24 --check    # recompute every saved result; assert identical, no new look

Reads the research store only; writes rows and results under research/matchup_moments/ and appends to
research/backtest/ledger.jsonl (and, for the holdout, research/looks.jsonl). Refuses to run unless the
protocol and code are committed.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import time
from concurrent.futures import ProcessPoolExecutor
from datetime import date
from pathlib import Path

import numpy as np

from .run import BUCKETS, ROOT, RULES, STATS, _clean, _write_rows  # first: puts backend/ on sys.path

from courtside import moments  # noqa: E402
from courtside.forecast_model import MATCHUP_V22_SPREAD  # noqa: E402
from research.backtest import ledger  # noqa: E402
from research.league_sim.data import load_seasons  # noqa: E402
from research.league_sim.league import League, make_draws  # noqa: E402
from research.league_sim.projections import build_tables, preseason  # noqa: E402

from . import replay_v24  # noqa: E402
from .replay import BIAS  # noqa: E402

HERE = Path(__file__).resolve().parent
PROTOCOL_PATH = HERE / 'protocol-v24.json'
PROTOCOL = json.loads(PROTOCOL_PATH.read_text())
SPLIT = 'matchup-moments:2026'
V22 = ('flat', BIAS, MATCHUP_V22_SPREAD)  # matchup v2.2 as live: flat out_return, sigma .10, CV x.80
CURVE_SEASONS = range(2011, 2020)
CODE = ['research/matchup_moments/protocol-v24.json', 'research/matchup_moments/replay_v24.py',
        'research/matchup_moments/run_v24.py', 'research/matchup_moments/replay_v22.py',
        'research/matchup_moments/replay.py', 'backend/courtside/moments.py', 'backend/courtside/simulation.py',
        'backend/courtside/forecast_model.py', 'backend/courtside/streaming_credit.py',
        'research/league_sim/league.py', 'research/league_sim/projections.py']
_WORLD: dict = {}


def _commit_clean() -> str:
    dirty = subprocess.run(['git', 'status', '--porcelain', '--', *CODE], cwd=ROOT, capture_output=True, text=True).stdout
    if dirty.strip():
        raise SystemExit(f'Refusing to score: commit these first:\n{dirty}')
    return subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, capture_output=True, text=True).stdout.strip()


def _init(world: dict) -> None:
    _WORLD.update(world)


def _job(job):
    season, rep, trials, configs, rates = job
    tables, pre, positions = _WORLD[season]
    draws = make_draws(np.random.default_rng([PROTOCOL['seed'], season, rep]), len(tables.players), len(tables.days), RULES)
    league = League(tables, pre, positions, RULES, draws, ('market', 'stream'))
    rows = replay_v24.replay(league, trials, configs, rates)
    for r in rows:
        r.update(season=season, rep=rep)
    return rows


def simulate(seasons, reps, trials, configs, workers, rates):
    loaded = load_seasons(STATS, seasons)
    world = {}
    for y, season in loaded.items():
        pre = preseason(season)
        world[y] = (build_tables(season, pre, RULES), pre, season.positions)
    jobs = [(y, r, trials, tuple(configs), tuple(rates)) for y in seasons for r in reps]
    with ProcessPoolExecutor(workers, initializer=_init, initargs=(world,)) as pool:
        return [row for rows in pool.map(_job, jobs) for row in rows]


def first_events(rows, configs):
    """First forecast per matchup and bucket; p holds every config by key."""
    out = []
    for r in rows:
        out.append({'cluster': f"{r['season']}-w{r['week']}",
                    'matchup': f"{r['season']}-{r['rep']}-{r['week']}-{r['pair'][0]}-{r['pair'][1]}",
                    'stamp': r['i'], 'bucket': moments.label(r['days_left'], 'pre'),
                    'p': {replay_v24.key(*c): r[f'p@{replay_v24.key(*c)}'] for c in configs}, 'y': r['y'], 'row': r})
    return moments.first_per_bucket(out)


def z_sd(evs, k):
    z = [(e['row']['margin'] - e['row'][f'margin@{k}']['mean']) / e['row'][f'margin@{k}']['sd']
         for e in evs if e['row'][f'margin@{k}']['sd'] > 0]
    return float(np.std(z)) if z else None


def brier(evs, k):
    return float(np.mean([(e['p'][k] - e['y']) ** 2 for e in evs]))


def fit(rows):
    grid = [('missed', s, m) for s in PROTOCOL['fit']['grid']['sigma'] for m in PROTOCOL['fit']['grid']['spread']]
    evs = first_events(rows, grid)
    table = {}
    for c in grid:
        k = replay_v24.key(*c)
        by = {b: z_sd([e for e in evs if e['bucket'] == b], k) for b in BUCKETS}
        table[k] = {'sigma': c[1], 'spread': c[2], 'z_sd': by, 'J': float(np.mean([(v - 1) ** 2 for v in by.values()])),
                    'brier': brier(evs, k)}
    rank = lambda c: (table[replay_v24.key(*c)]['J'], table[replay_v24.key(*c)]['brier'])
    a = ('missed', BIAS, MATCHUP_V22_SPREAD)
    b = min(grid, key=rank)
    return {'events': len(evs), 'grid': table, 'candidates': {'a': list(a), 'b': list(b)}}


def _gap(evs, a, b):
    gap = lambda e: (e['p'][a] - e['y']) ** 2 - (e['p'][b] - e['y']) ** 2
    return {'mean': sum(gap(e) for e in evs) / len(evs), 'ci95': moments.mean_interval(evs, gap)}


def score(rows, candidates):
    configs = [V22, *candidates.values()]
    evs = first_events(rows, configs)
    base = replay_v24.key(*V22)
    out = {}
    for name, cell in {'all pre': evs, **{b: [e for e in evs if e['bucket'] == b] for b in BUCKETS}}.items():
        if not cell:
            continue
        entry = {'n': len(cell), 'clusters': len({e['cluster'] for e in cell}),
                 'brier': {'v22': brier(cell, base)}, 'z_sd': {'v22': z_sd(cell, base)}, 'minus_v22': {}, 'slope': {}}
        for model, k in [('v22', base), *((n, replay_v24.key(*c)) for n, c in candidates.items())]:
            renamed = [{**e, 'p': {model: e['p'][k], 'coin': .5}} for e in cell]
            entry['slope'][model] = (moments.summarize(renamed, (model, 'coin'), reference=model)['slope'] or {}).get('slope')
            if model != 'v22':
                entry['brier'][model] = brier(cell, k)
                entry['z_sd'][model] = z_sd(cell, k)
                entry['minus_v22'][model] = _gap(cell, k, base)
        out[name] = entry
    return out


def dev_gate(dev):
    result = {}
    for name in dev['all pre']['minus_v22']:
        d1 = dev['all pre']['minus_v22'][name]['ci95'][1] < 0
        d2 = all(dev[b]['minus_v22'][name]['ci95'][1] < .002 for b in BUCKETS if b in dev)
        result[name] = {'D1': d1, 'D2': d2, 'pass': d1 and d2}
    passing = [n for n, r in result.items() if r['pass']]
    result['selected'] = min(passing, key=lambda n: dev['all pre']['brier'][n]) if passing else None
    return result


def holdout_gate(hold, name):
    h1 = all(hold[b]['minus_v22'][name]['ci95'][1] < .002 for b in BUCKETS if b in hold)
    h2 = hold['all pre']['minus_v22'][name]['mean'] <= 0
    return {'H1': h1, 'H2': h2, 'pass': h1 and h2}


def run_curve():
    loaded = load_seasons(STATS, list(CURVE_SEASONS))
    return replay_v24.fit_curve([build_tables(s, preseason(s), RULES) for s in loaded.values()])


def run_fit(workers, rates):
    grid = [('missed', s, m) for s in PROTOCOL['fit']['grid']['sigma'] for m in PROTOCOL['fit']['grid']['spread']]
    rows = simulate(PROTOCOL['seasons_dev'], (8, 9), 1000, grid, workers, rates)
    return rows, fit(rows)


def unique(candidates):
    """(b) equal to (a) is one candidate."""
    return {n: tuple(c) for n, c in candidates.items() if n == 'a' or tuple(c) != tuple(candidates['a'])}


def run_dev(candidates, workers, rates):
    rows = simulate(PROTOCOL['seasons_dev'], range(8), 2000, [V22, *candidates.values()], workers, rates)
    scored = score(rows, candidates)
    return rows, scored, dev_gate(scored)


def run_holdout(name, config, workers, rates):
    rows = simulate([PROTOCOL['holdout']], range(8), 2000, [V22, config], workers, rates)
    scored = score(rows, {name: config})
    return rows, scored, holdout_gate(scored, name)


def _save(path, value):
    path.write_text(json.dumps(_clean(value), indent=1, sort_keys=True))


def main() -> None:
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--all', action='store_true')
    mode.add_argument('--check', action='store_true')
    parser.add_argument('--workers', type=int, default=max(1, (os.cpu_count() or 2) // 2))
    parser.add_argument('--stamp', default=date.today().isoformat())
    args = parser.parse_args()
    sha = hashlib.sha256(PROTOCOL_PATH.read_bytes()).hexdigest()
    commit = _commit_clean()
    if args.check:
        return check(sha, args.workers)
    start = time.time()
    if ledger.holdout_opened(ledger.LEDGER, sha, PROTOCOL['holdout']):
        raise SystemExit('Holdout already scored under this protocol; use --check to confirm the saved results')
    curve = run_curve()
    _save(HERE / f'curve-v24-{args.stamp}.json', {'protocol_sha256': sha, 'commit': commit, **curve})
    print(json.dumps(curve))
    rates = curve['rate']
    rows, fitted = run_fit(args.workers, rates)
    _write_rows(HERE / f'rows-v24-fit-{args.stamp}.jsonl.gz', rows)
    _save(HERE / f'fit-v24-{args.stamp}.json', {'protocol_sha256': sha, 'commit': commit, **fitted,
                                                  'seconds': round(time.time() - start)})
    print(json.dumps(fitted['candidates']))
    start = time.time()
    candidates = unique(fitted['candidates'])
    rows, scored, gate = run_dev(candidates, args.workers, rates)
    _write_rows(HERE / f'rows-v24-dev-{args.stamp}.jsonl.gz', rows)
    _save(HERE / f'results-v24-dev-{args.stamp}.json', {'protocol_sha256': sha, 'commit': commit, 'split': 'dev',
          'candidates': candidates, 'scores': scored, 'gate': gate, 'seconds': round(time.time() - start)})
    ledger.append(ledger.LEDGER, {'date': args.stamp, 'event': 'scored', 'experiment': 'matchup-moments-v24 dev',
                                  'protocol': 'research/matchup_moments/protocol-v24.json', 'protocol_sha256': sha,
                                  'commit': commit, 'candidates': len(candidates), 'verdicts': gate})
    print(json.dumps(gate))
    if gate['selected'] is None:
        print('No candidate passed dev: fail, holdout not opened.')
        return
    name = gate['selected']
    from courtside.research_looks import record
    stamp = record('matchup-moments-v24', SPLIT, reused=True,
                   note=f'protocol {sha[:12]}; looks 1-2 were matchup-moments-v1 and -v22 (v23 never opened it); shares NBA outcomes with league-sim:2026 and box-form:2026')
    ledger.append(ledger.LEDGER, {'date': args.stamp, 'event': 'holdout_opened', 'experiment': 'matchup-moments-v24',
                                  'protocol_sha256': sha, 'holdout': PROTOCOL['holdout'], 'commit': commit,
                                  'look_count': stamp['look_count']})
    start = time.time()
    rows, scored, hgate = run_holdout(name, candidates[name], args.workers, rates)
    _write_rows(HERE / f'rows-v24-holdout-{args.stamp}.jsonl.gz', rows)
    _save(HERE / f'results-v24-holdout-{args.stamp}.json', {'protocol_sha256': sha, 'commit': commit, 'split': 'holdout',
          'look': stamp, 'candidate': name, 'config': candidates[name], 'scores': scored, 'gate': hgate,
          'seconds': round(time.time() - start)})
    ledger.append(ledger.LEDGER, {'date': args.stamp, 'event': 'scored', 'experiment': 'matchup-moments-v24',
                                  'protocol': 'research/matchup_moments/protocol-v24.json', 'protocol_sha256': sha,
                                  'commit': commit, 'holdout': PROTOCOL['holdout'], 'look_count': stamp['look_count'],
                                  'reused': True, 'candidates': len(candidates), 'verdicts': hgate})
    print(json.dumps(hgate))


def check(sha, workers):
    """Recompute every saved stage from scratch and compare; records no look and appends nothing."""
    latest = lambda pattern: json.loads(sorted(HERE.glob(pattern))[-1].read_text())
    same = lambda a, b: json.dumps(_clean(a), sort_keys=True) == json.dumps(_clean(b), sort_keys=True)
    saved = latest('fit-v24-*.json')
    if saved['protocol_sha256'] != sha:
        raise SystemExit('protocol-v24.json changed since the saved run')
    curve = run_curve()
    rates = curve['rate']
    report = {'curve': same(curve, {k: latest('curve-v24-*.json')[k] for k in curve})}
    _, fitted = run_fit(workers, rates)
    report['fit'] = all(same(fitted[k], saved[k]) for k in fitted)
    dev = latest('results-v24-dev-*.json')
    candidates = unique(fitted['candidates'])
    _, scored, gate = run_dev(candidates, workers, rates)
    report['dev'] = same(scored, dev['scores']) and same(gate, dev['gate'])
    found = sorted(HERE.glob('results-v24-holdout-*.json'))
    if found:
        hold = json.loads(found[-1].read_text())
        _, scored, hgate = run_holdout(hold['candidate'], tuple(hold['config']), workers, rates)
        report['holdout'] = same(scored, hold['scores']) and same(hgate, hold['gate'])
    print(json.dumps(report))
    if not all(report.values()):
        raise SystemExit('Rerun differs from the saved results')


if __name__ == '__main__':
    main()
