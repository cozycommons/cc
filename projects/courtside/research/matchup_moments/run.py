"""Historical moment replay: python -m research.matchup_moments.run --split dev|holdout

Reads the research store only (DuckDB CLI through research/league_sim); writes rows and results
under research/matchup_moments/ and appends to research/backtest/ledger.jsonl (and, for the
holdout, research/looks.jsonl). Refuses to score unless protocol.json and the replay code are
committed and clean; refuses a second holdout pass under the same protocol hash without --reuse.
`--mechanics SEASON` runs one replication and prints counts and timing only, no outcome.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import os
import subprocess
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from datetime import date
from pathlib import Path

import numpy as np
from scipy.optimize import minimize_scalar
from scipy.stats import norm

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'backend'))

from courtside import moments  # noqa: E402
from courtside.forecast_model import availability_version  # noqa: E402
from research.backtest import ledger  # noqa: E402
from research.league_sim.data import load_seasons  # noqa: E402
from research.league_sim.league import League, make_draws  # noqa: E402
from research.league_sim.projections import build_tables, preseason  # noqa: E402
from research.league_sim.rules import LeagueRules  # noqa: E402

from .replay import replay  # noqa: E402

HERE = Path(__file__).resolve().parent
PROTOCOL_PATH = HERE / 'protocol.json'
PROTOCOL = json.loads(PROTOCOL_PATH.read_text())
RULES = LeagueRules()
STATS = Path(os.environ.get('COURTSIDE_STATS_DIR', Path.home() / '.local/share/courtside/nba-stats'))
CODE = ['research/matchup_moments/protocol.json', 'research/matchup_moments/replay.py',
        'research/matchup_moments/run.py', 'backend/courtside/moments.py', 'backend/courtside/simulation.py',
        'backend/courtside/forecast_model.py', 'research/league_sim/league.py', 'research/league_sim/projections.py']
BUCKETS = [f'{d}d pre' for d in range(7, 0, -1)]
SPLIT = 'matchup-moments:2026'

_WORLD: dict = {}


def _init(world: dict) -> None:
    _WORLD.update(world)


def _job(job: tuple[int, int, int]) -> list[dict]:
    season, rep, trials = job
    tables, pre, positions = _WORLD[season]
    draws = make_draws(np.random.default_rng([PROTOCOL['seed'], season, rep]),
                       len(tables.players), len(tables.days), RULES)
    league = League(tables, pre, positions, RULES, draws, ('market', 'stream'))
    rows = replay(league, trials)
    for r in rows:
        r.update(season=season, rep=rep)
    return rows


def simulate(seasons: list[int], reps: int, trials: int, workers: int) -> list[dict]:
    loaded = load_seasons(STATS, seasons)
    world = {}
    for y, season in loaded.items():
        pre = preseason(season)
        world[y] = (build_tables(season, pre, RULES), pre, season.positions)
    jobs = [(y, r, trials) for y in seasons for r in range(reps)]
    with ProcessPoolExecutor(workers, initializer=_init, initargs=(world,)) as pool:
        return [row for rows in pool.map(_job, jobs) for row in rows]


def events(rows: list[dict], recal: dict[str, float] | None = None) -> list[dict]:
    out = []
    for r in rows:
        bucket = moments.label(r['days_left'], 'pre')
        p = {'v2': r['v2'], 'normal': r['normal'], 'coin': .5}
        if recal is not None and bucket in recal:
            p['v2_recal'] = probit_scale(r['v2'], recal[bucket])
        out.append({'cluster': f"{r['season']}-w{r['week']}",
                    'matchup': f"{r['season']}-{r['rep']}-{r['week']}-{r['pair'][0]}-{r['pair'][1]}",
                    'stamp': r['i'], 'bucket': bucket, 'p': p, 'y': r['y'], 'row': r})
    return out


def probit_scale(p: float, c: float) -> float:
    p = min(1 - 1e-6, max(1e-6, p))
    return float(norm.cdf(c * norm.ppf(p)))


def fit_recal(rows: list[dict]) -> dict[str, float]:
    """Per bucket c minimizing log loss of Phi(c * Phi^-1(p)) on these rows (dev only)."""
    fitted = {}
    for bucket in BUCKETS:
        cell = [(r['v2'], r['y']) for r in rows if moments.label(r['days_left'], 'pre') == bucket]
        if not cell:
            continue
        z = norm.ppf(np.clip([p for p, _ in cell], 1e-6, 1 - 1e-6))
        y = np.array([y for _, y in cell])

        def loss(c: float) -> float:
            q = np.clip(norm.cdf(c * z), 1e-6, 1 - 1e-6)
            return float(-np.mean(y * np.log(q) + (1 - y) * np.log(1 - q)))
        fitted[bucket] = float(minimize_scalar(loss, bounds=(.2, 3), method='bounded').x)
    return fitted


def diagnostics(evs: list[dict]) -> dict:
    """Spread, coverage and the per-side error split for one bucket's events."""
    rows = [e['row'] for e in evs]
    if not rows:
        return {}
    z = np.array([(r['margin'] - r['margin_mean']) / r['margin_sd'] for r in rows if r['margin_sd'] > 0])
    q = np.array([r['margin_q'] for r in rows])
    m = np.array([r['margin'] for r in rows])
    sides = [(r, s) for r in rows for s in range(2)]
    err = np.array([r['final'][s] - r['expected'][s] for r, s in sides])
    parts = {k: np.array([r['parts'][s][k] for r, s in sides]) for k in ('availability', 'mean', 'roster')}
    margin_parts = {k: np.array([r['parts'][0][k] - r['parts'][1][k] for r in rows]) for k in parts}
    margin_err = m - np.array([r['margin_mean'] for r in rows])
    return {
        'n': len(rows),
        'margin_z_sd': float(z.std()), 'margin_z_mean_abs': float(np.mean(np.abs(z))),
        'cover80': float(np.mean((m >= q[:, 1]) & (m <= q[:, 5]))),
        'cover90': float(np.mean((m >= q[:, 0]) & (m <= q[:, 6]))),
        'side_bias': float(err.mean()), 'side_error_sd': float(err.std()),
        'side_parts_mean': {k: float(v.mean()) for k, v in parts.items()},
        'margin_error_var': float(margin_err.var()), 'model_margin_var': float(np.mean([r['margin_sd'] ** 2 for r in rows])),
        'margin_parts_var': {k: float(v.var()) for k, v in margin_parts.items()},
        'starts_per_side': {k: float(np.mean([r['parts'][s][k] for r, s in sides]))
                            for k in ('starts_expected', 'starts_selected_played', 'starts_actual')},
        'shrink_mean': float(np.mean([r['shrink'] for r in rows])),
    }


def gate(scored: dict) -> dict:
    out = {}
    for bucket in BUCKETS:
        s = scored.get(bucket) or {}
        if not s.get('n'):
            out[bucket] = {'G1': None, 'G2': None}
            continue
        bands = [b for b in s['reliability'] if b['n'] >= 200]
        g1 = all(abs(b['gap']) <= .05 for b in bands)
        g2 = s['normal']['v2_minus_this_95'][1] < .005
        out[bucket] = {'G1': g1, 'G2': g2, 'worst_band_gap': max((abs(b['gap']) for b in bands), default=None)}
    return out


def verdict(dev_gate: dict, hold_gate: dict) -> dict:
    out = {}
    for b in BUCKETS:
        d, h = dev_gate[b], hold_gate[b]
        if d['G1'] and d['G2'] and h['G1'] and h['G2']:
            out[b] = 'about right'
        elif d['G1'] is False and h['G1'] is False:
            out[b] = 'miscalibrated'
        else:
            out[b] = 'mixed'
    out['overall'] = 'about right' if all(out[b] == 'about right' for b in BUCKETS) else 'not about right'
    return out


def score_split(rows: list[dict], recal: dict | None = None) -> dict:
    evs = events(rows, recal)
    methods = ('v2', 'normal', 'coin') + (('v2_recal',) if recal else ())
    scored = moments.score(evs, methods)
    by_bucket = {b: diagnostics([e for e in moments.first_per_bucket(evs) if e['bucket'] == b]) for b in BUCKETS}
    seasons = sorted({r['season'] for r in rows})
    per_season = {y: {b: moments.summarize([e for e in evs if e['row']['season'] == y and e['bucket'] == b],
                                           ('v2', 'normal'), draws=200) for b in BUCKETS} for y in seasons}
    for cells in per_season.values():
        for cell in cells.values():
            cell.pop('reliability', None)
    return {'scores': scored, 'diagnostics': by_bucket, 'gate': gate(scored),
            'per_season_brier': {y: {b: (c['v2']['brier'], c['normal']['brier'], c['n']) if c.get('n') else None
                                     for b, c in cells.items()} for y, cells in per_season.items()},
            'matchups': len({e['matchup'] for e in evs}), 'forecasts': len(evs),
            'clusters': len({e['cluster'] for e in evs})}


def _protocol_hash() -> str:
    return hashlib.sha256(PROTOCOL_PATH.read_bytes()).hexdigest()


def _commit_clean() -> str:
    dirty = subprocess.run(['git', 'status', '--porcelain', '--', *CODE], cwd=ROOT, capture_output=True, text=True).stdout
    if dirty.strip():
        raise SystemExit(f'Refusing to score: commit these first:\n{dirty}')
    return subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=ROOT, capture_output=True, text=True).stdout.strip()


def _rounded(value):
    if isinstance(value, float):
        return round(value, 4)
    if isinstance(value, dict):
        return {k: _rounded(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_rounded(v) for v in value]
    return value


def _write_rows(path: Path, rows: list[dict]) -> None:
    with gzip.open(path, 'wt') as f:
        for r in rows:
            f.write(json.dumps(_rounded(r), separators=(',', ':')) + '\n')


def _read_rows(path: Path) -> list[dict]:
    with gzip.open(path, 'rt') as f:
        return [json.loads(line) for line in f]


def _clean(obj):
    if isinstance(obj, float) and not math.isfinite(obj):
        return None
    if isinstance(obj, dict):
        return {str(k): _clean(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_clean(v) for v in obj]
    return obj


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--split', choices=('dev', 'holdout'))
    parser.add_argument('--mechanics', type=int, metavar='SEASON')
    parser.add_argument('--reuse', action='store_true', help='score an opened holdout again (weaker evidence)')
    parser.add_argument('--workers', type=int, default=max(1, (os.cpu_count() or 2) - 1))
    parser.add_argument('--stamp', default=date.today().isoformat())
    args = parser.parse_args()
    reps, trials = PROTOCOL['replications_per_season'], PROTOCOL['trials_per_forecast']
    if args.mechanics:
        start = time.time()
        rows = simulate([args.mechanics], 1, trials, 1)
        print(json.dumps({'season': args.mechanics, 'forecasts': len(rows), 'seconds': round(time.time() - start, 1),
                          'days_left': {b: sum(moments.label(r['days_left'], 'pre') == b for r in rows) for b in BUCKETS}}))
        return
    commit = _commit_clean()
    sha = _protocol_hash()
    dev_rows_path = HERE / f'rows-dev-{args.stamp}.jsonl.gz'
    if args.split == 'dev':
        start = time.time()
        rows = simulate(PROTOCOL['seasons_dev'], reps, trials, args.workers)
        _write_rows(dev_rows_path, rows)
        result = {'protocol_sha256': sha, 'commit': commit, 'split': 'dev', 'seasons': PROTOCOL['seasons_dev'],
                  'availability_version': availability_version(), 'seconds': round(time.time() - start),
                  **score_split(rows), 'recalibration_fit': fit_recal(rows)}
        (HERE / f'results-dev-{args.stamp}.json').write_text(json.dumps(_clean(result), indent=1, sort_keys=True))
        ledger.append(ledger.LEDGER, {'date': args.stamp, 'event': 'scored', 'experiment': 'matchup-moments-v1 dev',
                                      'protocol': 'research/matchup_moments/protocol.json', 'protocol_sha256': sha,
                                      'commit': commit, 'candidates': 0, 'descriptive': True,
                                      'artifact': f'research/matchup_moments/results-dev-{args.stamp}.json',
                                      'verdicts': {b: result['gate'][b] for b in BUCKETS}})
        print(json.dumps({'gate': result['gate'], 'seconds': result['seconds']}, indent=1))
        return
    dev_results = sorted(HERE.glob('results-dev-*.json'))
    if not dev_results:
        raise SystemExit('Run the dev split first')
    dev = json.loads(dev_results[-1].read_text())
    if dev['protocol_sha256'] != sha:
        raise SystemExit('protocol.json changed since the dev run')
    opened = ledger.holdout_opened(ledger.LEDGER, sha, PROTOCOL['holdout'])
    if opened and not args.reuse:
        raise SystemExit('Holdout already scored under this protocol; --reuse labels a weaker look')
    from courtside.research_looks import record
    stamp = record('matchup-moments-v1', SPLIT, reused=opened,
                   note=f'protocol {sha[:12]}; shares NBA outcomes with league-sim:2026 and box-form:2026')
    ledger.append(ledger.LEDGER, {'date': args.stamp, 'event': 'holdout_opened', 'experiment': 'matchup-moments-v1',
                                  'protocol_sha256': sha, 'holdout': PROTOCOL['holdout'], 'commit': commit,
                                  'look_count': stamp['look_count']})
    start = time.time()
    rows = simulate([PROTOCOL['holdout']], reps, trials, args.workers)
    _write_rows(HERE / f'rows-holdout-{args.stamp}.jsonl.gz', rows)
    recal = dev['recalibration_fit']
    result = {'protocol_sha256': sha, 'commit': commit, 'split': 'holdout', 'season': PROTOCOL['holdout'],
              'look': stamp, 'availability_version': availability_version(), 'seconds': round(time.time() - start),
              **score_split(rows, recal), 'recalibration_applied': recal}
    result['verdict'] = verdict(dev['gate'], result['gate'])
    (HERE / f'results-holdout-{args.stamp}.json').write_text(json.dumps(_clean(result), indent=1, sort_keys=True))
    ledger.append(ledger.LEDGER, {'date': args.stamp, 'event': 'scored', 'experiment': 'matchup-moments-v1',
                                  'protocol': 'research/matchup_moments/protocol.json', 'protocol_sha256': sha,
                                  'commit': commit, 'holdout': PROTOCOL['holdout'], 'look_count': stamp['look_count'],
                                  'reused': stamp['reused'], 'candidates': PROTOCOL['candidates_counted'],
                                  'artifact': f'research/matchup_moments/results-holdout-{args.stamp}.json',
                                  'verdicts': result['verdict']})
    print(json.dumps({'verdict': result['verdict'], 'gate': result['gate']}, indent=1))


if __name__ == '__main__':
    main()
