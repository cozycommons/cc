"""late-riser-v1: do young players, losing teams' players, or both score more by March?

Run once from the repo root: .venv/bin/python -m research.upside.late_run --output research/upside/results-late-2026-11-27
Pre-registered in research/upside/protocol-late.json. Refuses to score unless the protocol and code are committed
and clean, and records its looks before any outcome is computed. Read-only parquet; never opens application SQLite.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import csv
from datetime import date
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys

import numpy as np

from research.backtest import asof
from research.backtest.harness import _weights, adjust, p_above
from research.backtest.run import require_committed
from research.upside.run import FIRST, LOAD_FIRST, build

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import research_looks  # noqa: E402

PROTOCOL = Path(__file__).with_name('protocol-late.json')
CODE = [PROTOCOL, Path(__file__), Path(__file__).with_name('run.py'), ROOT/'backend/courtside/upside.py']
LAST, MIN_MARCH, LOSING, BAR = 2026, 5, 10, 1.0
SLICES = {'pooled 2010-2025': (2010, 2025), 'recent 2020-2025': (2020, 2025), 'holdout 2026 (exposed)': (2026, 2026)}
GATED = ('pooled 2010-2025', 'recent 2020-2025')
YOUNG = ('1', '2', '3')


def team_results(files: list[Path]) -> dict[int, list[tuple[int, bool]]]:
    """{team: [(game day ordinal, won)]} for regular-season games, oldest first."""
    listing = ','.join("'" + str(p).replace("'", "''") + "'" for p in files)
    sql = f"""SELECT DISTINCT team_id team, game_id, cast(game_date AS varchar) "day", team_winner won
      FROM read_parquet([{listing}]) WHERE season_type=2 AND team_id BETWEEN 1 AND 30 AND team_winner IS NOT NULL"""
    out = subprocess.run(['duckdb', '-no-agent', '-csv', '-c', sql], check=True, capture_output=True, text=True).stdout
    games: dict = defaultdict(dict)
    for r in csv.DictReader(io.StringIO(out)):
        games[int(r['team'])][int(r['game_id'])] = (date.fromisoformat(r['day']).toordinal(), r['won'] == 'true')
    return {t: sorted(g.values()) for t, g in games.items()}


def losing_teams(results: dict, day: int, season: int) -> set[int]:
    """Bottom LOSING teams by win percentage over this season's games before day; ties by team id."""
    pct = {}
    for team, games in results.items():
        played = [w for d, w in games if d < day and asof.season_of(date.fromordinal(d)) == season]
        if played:
            pct[team] = sum(played)/len(played)
    return set(sorted(pct, key=lambda t: (pct[t], t))[:LOSING])


def rows_with_march(rows: list[dict], built: list[dict], results: dict) -> tuple[list[dict], dict]:
    games: dict = defaultdict(list)
    for r in rows:
        games[r['season'], r['pid']].append(r)
    losing_by_season, out, counts = {}, [], defaultdict(int)
    for x in built:
        season, day = x['season'], x['day']
        if season not in losing_by_season:
            losing_by_season[season] = losing_teams(results, day, season)
        gs = sorted(games[season, x['pid']], key=lambda g: g['d'])
        team = [g for g in gs if g['d'] < day][-1]['team']
        march = [g for g in gs if date.fromordinal(g['d']).month == 3 and date.fromordinal(g['d']).year == season]
        counts[f'{season}:rows'] += 1
        if len(march) < MIN_MARCH:
            counts[f'{season}:short_march'] += 1
            continue
        out.append({**x, 'young': x['group'] in YOUNG, 'losing': team in losing_by_season[season],
                    'gain': float(np.mean([g['fpts'] for g in march])) - x['base'],
                    'min_gain': float(np.mean([g['minutes'] for g in march])) - x['mpg']})
    return out, dict(counts)


def difference(rows: list[dict], a, b, draws: int = 499, seed: int = 1126) -> dict:
    """Mean gain in group a minus group b; player and season bootstrap variances summed."""
    rs = [r for r in rows if a(r) or b(r)]
    g = np.array([r['gain'] for r in rs])
    in_a = np.array([bool(a(r)) for r in rs])
    if in_a.all() or not in_a.any():
        return {'n_a': int(in_a.sum()), 'n_b': int((~in_a).sum()), 'diff': None, 'se': None, 'p_one_sided': 1.}
    diff = float(g[in_a].mean() - g[~in_a].mean())
    rng, var = np.random.default_rng(seed), 0.
    for keys in ([r['pid'] for r in rs], [r['season'] for r in rs]):
        inv, w, k = _weights(keys, draws, rng)
        per = w[:, inv]
        da = (per*in_a*g).sum(1)/np.maximum((per*in_a).sum(1), 1e-9)
        db = (per*~in_a*g).sum(1)/np.maximum((per*~in_a).sum(1), 1e-9)
        var += float(np.var(da - db, ddof=1))
    se = var**.5
    return {'n_a': int(in_a.sum()), 'n_b': int((~in_a).sum()), 'diff': diff, 'se': se,
            'ci': [diff - 1.96*se, diff + 1.96*se], 'p_one_sided': p_above(diff, se, 0.)}


HYPOTHESES = {
    'L1': (lambda r: r['young'], lambda r: not r['young']),
    'L2': (lambda r: r['losing'], lambda r: not r['losing']),
    'L3': (lambda r: r['young'] and r['losing'], lambda r: r['young'] and not r['losing']),
}


def describe(rows: list[dict]) -> list[dict]:
    table = []
    for era, (lo, hi) in (('2010-2025', (2010, 2025)), ('2026 (exposed)', (2026, 2026))):
        era_rows = [r for r in rows if lo <= r['season'] <= hi]
        for group in ('1', '2', '3', '4-6', '7-10', '11+'):
            for tier in ('losing', 'other'):
                rs = [r for r in era_rows if r['group'] == group and (r['losing'] == (tier == 'losing'))]
                if rs:
                    gain = np.array([r['gain'] for r in rs])
                    table.append({'era': era, 'year': group, 'team': tier, 'n': len(rs),
                                  'mean_gain': float(gain.mean()), 'median_gain': float(np.median(gain)),
                                  'up3': float(np.mean(gain >= 3)),
                                  'min_gain': float(np.mean([r['min_gain'] for r in rs]))})
    return table


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    head = require_committed(CODE)
    looks = [research_looks.record('late-riser-v1', 'box-history:2010-2025', reused=True, note='One scoring pass per protocol-late.json.'),
             research_looks.record('late-riser-v1', 'box-form:2026', reused=True, note='One scoring pass per protocol-late.json.')]
    files = asof.source_files(asof.DEFAULT_ROOT, LOAD_FIRST, LAST)
    rows, sources = asof.load(first=LOAD_FIRST, last=LAST)
    built, _ = build(rows)
    scored, counts = rows_with_march(rows, [b for b in built if b['season'] >= FIRST], team_results(files))
    slices = {name: {key: difference([r for r in scored if lo <= r['season'] <= hi], *fns)
                     for key, fns in HYPOTHESES.items()} for name, (lo, hi) in SLICES.items()}
    ps = {k: max(slices[s][k]['p_one_sided'] for s in GATED) for k in HYPOTHESES}
    holm = adjust(ps, list(HYPOTHESES))
    family = {k: {'p': ps[k], 'holm': holm[k], 'pass': holm[k] < .05,
                  'useful': holm[k] < .05 and (slices['pooled 2010-2025'][k]['diff'] or 0) >= BAR} for k in ps}
    payload = {'protocol': 'late-riser-v1', 'protocol_sha256': hashlib.sha256(PROTOCOL.read_bytes()).hexdigest(),
               'commit': head, 'looks': looks, 'sources': sources, 'counts': counts, 'family': family,
               'slices': slices, 'describe': describe(scored)}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.with_suffix('.json').open('x') as f:
        json.dump(payload, f, indent=2, allow_nan=False, default=lambda v: None)
    print(json.dumps({'family': family, 'slices': slices}, indent=1, default=lambda v: None))


if __name__ == '__main__':
    main()
