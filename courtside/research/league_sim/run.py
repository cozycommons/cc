"""Rerun the whole study: python -m research.league_sim.run --seasons all

Reads the research store only (DuckDB CLI); writes replication rows and the report under
research/league_sim/. `--seasons dev` runs 2020-2025; `--seasons holdout` scores 2026, which the
protocol allows once, after the dev result is final. `--report` rebuilds tables from saved rows.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import time
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from scipy.stats import t as student_t

from .data import load_seasons
from .league import DRAFT_STRATEGIES, OPPONENT, ORACLE, POLICIES, League, make_draws
from .projections import build_tables, preseason
from .rules import LeagueRules

HERE = Path(__file__).resolve().parent
PROTOCOL = json.loads((HERE / 'protocol.json').read_text())
BASELINE = OPPONENT
PAIRINGS = [(d, p) for d in DRAFT_STRATEGIES for p in POLICIES] + [(ORACLE, 'stream')]
RULES = LeagueRules()

_WORLD: dict = {}


def _init(world: dict) -> None:
    _WORLD.update(world)


def _replicate(job: tuple[int, int]) -> list[dict]:
    season, rep = job
    tables, pre, positions, realized = _WORLD[season]
    draws = make_draws(np.random.default_rng([PROTOCOL['seed'], season, rep]),
                       len(tables.players), len(tables.days), RULES)
    rows = []
    for draft, policy in PAIRINGS:
        r = League(tables, pre, positions, RULES, draws, (draft, policy), realized).run()
        rows.append(dict(season=season, rep=rep, draft=draft, policy=policy, slot=draws.slot_of_team[0] + 1,
                         points=round(r.regular_points, 1), wins=r.weekly_wins, weeks=r.weeks,
                         playoffs=r.playoffs, title=r.title, adds=r.adds))
    return rows


def simulate(stats: Path, seasons: list[int], reps: int, workers: int) -> list[dict]:
    loaded = load_seasons(stats, seasons)
    world = {}
    for y, season in loaded.items():
        pre = preseason(season)
        tables = build_tables(season, pre, RULES)
        last = tables.periods[-1].end
        realized = {p: float(tables.fpts[:last + 1, tables.index[p]].sum()) for p in tables.players}
        world[y] = (tables, pre, season.positions, realized)
    jobs = [(y, r) for y in seasons for r in range(reps)]
    with ProcessPoolExecutor(workers, initializer=_init, initargs=(world,)) as pool:
        return [row for rows in pool.map(_replicate, jobs, chunksize=4) for row in rows]


# -- report --

def _wilson(k: float, n: int) -> tuple[float, float]:
    if not n:
        return (math.nan, math.nan)
    p, z = k / n, 1.96
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return centre - half, centre + half


def season_cells(rows: list[dict], baseline: tuple[str, str] = BASELINE) -> dict:
    """(season, draft, policy) -> metrics with within-season intervals, paired against `baseline`."""
    by = defaultdict(dict)
    for r in rows:
        by[(r['season'], r['draft'], r['policy'])][r['rep']] = r
    cells = {}
    for (season, draft, policy), reps in by.items():
        base = by[(season, *baseline)]
        keys = sorted(set(reps) & set(base))
        diff = np.array([reps[k]['points'] - base[k]['points'] for k in keys])
        n = len(keys)
        titles = sum(reps[k]['title'] for k in keys)
        playoffs = sum(reps[k]['playoffs'] for k in keys)
        cells[(season, draft, policy)] = dict(
            n=n, points=float(np.mean([reps[k]['points'] for k in keys])),
            diff=float(diff.mean()), diff_half=float(1.96 * diff.std(ddof=1) / math.sqrt(n)) if n > 1 else math.nan,
            title=titles / n, title_ci=_wilson(titles, n), playoff=playoffs / n, playoff_ci=_wilson(playoffs, n),
            win_rate=float(np.mean([reps[k]['wins'] / reps[k]['weeks'] for k in keys])),
            adds=float(np.mean([reps[k]['adds'] for k in keys])))
    return cells


def across(values: list[float]) -> tuple[float, float]:
    """Mean of season values and its t half-width, seasons as the independent units."""
    x = np.array(values, dtype=float)
    if len(x) < 2:
        return float(x.mean()), math.nan
    return float(x.mean()), float(student_t.ppf(0.975, len(x) - 1) * x.std(ddof=1) / math.sqrt(len(x)))


def kendall_w(ranks: list[list[int]]) -> float:
    """Agreement of rankings across seasons: 1 = identical order every season, 0 = none."""
    m, n = len(ranks), len(ranks[0])
    totals = np.sum(ranks, axis=0)
    s = float(np.sum((totals - totals.mean()) ** 2))
    return 12 * s / (m * m * (n ** 3 - n))


def _pct(x: float) -> str:
    return f'{100 * x:.1f}%'


def _ci(lo: float, hi: float) -> str:
    return f'{100 * lo:.0f}–{100 * hi:.0f}'


def summarize(rows: list[dict]) -> dict:
    cells = season_cells(rows)
    dev = [s for s in PROTOCOL['seasons_dev'] if any(k[0] == s for k in cells)]
    hold = PROTOCOL['holdout']
    out = {'protocol': PROTOCOL['id'], 'dev_seasons': dev, 'holdout': hold if any(k[0] == hold for k in cells) else None,
           'pairings': {}}
    for draft, policy in PAIRINGS:
        per = {s: cells[(s, draft, policy)] for s in dev}
        entry = {'per_season': {str(s): c for s, c in per.items()}}
        if dev:
            for metric in ('diff', 'title', 'playoff', 'win_rate', 'points', 'adds'):
                entry[metric] = across([c[metric] for c in per.values()])
            signs = [np.sign(c['diff']) for c in per.values()]
            entry['seasons_positive'] = int(sum(s > 0 for s in signs))
            entry['stable'] = (draft, policy) != BASELINE and len(set(signs)) == 1 and signs[0] != 0
        if out['holdout']:
            h = cells[(hold, draft, policy)]
            entry['holdout_cell'] = h
            lo, hi = h['diff'] - h['diff_half'], h['diff'] + h['diff_half']
            entry['confirmed'] = bool(entry.get('stable') and (lo > 0 or hi < 0)
                                      and np.sign(h['diff']) == np.sign(entry['diff'][0]))
        out['pairings'][f'{draft}+{policy}'] = entry
    for family, members in (('draft', [(d, 'stream') for d in DRAFT_STRATEGIES]),
                            ('policy', [(BASELINE[0], p) for p in POLICIES])):
        ranks = []
        for s in dev:
            order = sorted(members, key=lambda m: -cells[(s, *m)]['diff'])
            ranks.append([order.index(m) + 1 for m in members])
        out[f'{family}_ranks'] = {f'{m[0]}+{m[1]}': [r[k] for r in ranks] for k, m in enumerate(members)}
        out[f'{family}_kendall_w'] = kendall_w(ranks) if len(ranks) > 1 else None
    return out


def _table(summary: dict, members: list[tuple[str, str]], label: str) -> list[str]:
    hold = summary['holdout']
    head = (f'| {label} | Δ points/season vs baseline | Title | Playoffs | Weekly wins | Dev seasons ahead |'
            + (' Holdout Δ points | Holdout title | Holdout playoffs | Confirmed |' if hold else ''))
    lines = [head, '|' + '---|' * (head.count('|') - 1)]
    for m in members:
        e = summary['pairings'][f'{m[0]}+{m[1]}']
        (d, dh), (t, th), (p, ph), (w, _) = e['diff'], e['title'], e['playoff'], e['win_rate']
        name = m[0] if label == 'Draft' else m[1]
        if m == BASELINE:
            name += ' (baseline)'
        if m[0] == ORACLE:
            name += ' (leaky ceiling)'
        row = (f'| {name} | {d:+.0f} ± {dh:.0f} | {_pct(t)} ± {100 * th:.1f} | {_pct(p)} ± {100 * ph:.1f} | '
               f'{_pct(w)} | {e["seasons_positive"]}/{len(summary["dev_seasons"])} |')
        if hold:
            h = e['holdout_cell']
            row += (f' {h["diff"]:+.0f} ± {h["diff_half"]:.0f} | {_pct(h["title"])} ({_ci(*h["title_ci"])}) | '
                    f'{_pct(h["playoff"])} ({_ci(*h["playoff_ci"])}) | {"yes" if e["confirmed"] else "no"} |')
        lines.append(row)
    return lines


def _season_matrix(summary: dict, members, label: str, metric: str) -> list[str]:
    seasons = summary['dev_seasons'] + ([summary['holdout']] if summary['holdout'] else [])
    head = f'| {label} | ' + ' | '.join(str(s) + (' (holdout)' if s == summary['holdout'] else '') for s in seasons) + ' |'
    lines = [head, '|' + '---|' * (len(seasons) + 1)]
    for m in members:
        e = summary['pairings'][f'{m[0]}+{m[1]}']
        cells = []
        for s in seasons:
            c = e['holdout_cell'] if s == summary['holdout'] else e['per_season'][str(s)]
            cells.append(f'{c["diff"]:+.0f} ± {c["diff_half"]:.0f}' if metric == 'diff' else _pct(c[metric]))
        lines.append(f'| {m[0] if label == "Draft" else m[1]} | ' + ' | '.join(cells) + ' |')
    return lines


def write_report(summary: dict, rows: list[dict], path: Path, meta: dict) -> None:
    drafts = [(d, 'stream') for d in DRAFT_STRATEGIES] + [(ORACLE, 'stream')]
    policies = [(BASELINE[0], p) for p in POLICIES]
    n_dev = len(summary['dev_seasons'])
    lines = [f'# League simulation results ({PROTOCOL["id"]})', '',
             f'Generated by `python -m research.league_sim.run`. {meta}', '',
             f'Dev seasons {summary["dev_seasons"]} ({n_dev} independent units, 2020 and 2021 irregular); '
             f'holdout {summary["holdout"] or "not scored"}. {PROTOCOL["replications_per_season"]} replications per '
             'season, shared across pairings. Baseline = market draft + stream, the same as the eleven opponents. '
             'Δ points = focal regular-season points minus the baseline in the same replication. Dev columns: mean of '
             f'season values ± t(0.975, {n_dev - 1}) half-width across seasons. Holdout: ± 1.96 SE over replications; '
             'rates with Wilson 95% intervals.', '',
             '## Draft strategies (in-season policy: stream, like the opponents)', '']
    lines += _table(summary, drafts, 'Draft') + ['', 'Δ points by season (± 1.96 SE over replications):', '']
    lines += _season_matrix(summary, drafts, 'Draft', 'diff') + ['', 'Title rate by season:', '']
    lines += _season_matrix(summary, drafts, 'Draft', 'title') + ['', '## In-season policies (draft: market, like the opponents)', '']
    lines += _table(summary, policies, 'Policy') + ['', 'Δ points by season:', '']
    lines += _season_matrix(summary, policies, 'Policy', 'diff') + ['', 'Title rate by season:', '']
    lines += _season_matrix(summary, policies, 'Policy', 'title') + ['', '## Rank stability across dev seasons', '']
    for family in ('draft', 'policy'):
        w = summary[f'{family}_kendall_w']
        lines.append(f'Kendall W ({family}, rank by Δ points per season) = {w:.2f}' if w is not None else '')
        lines.append('')
        lines.append('| Candidate | Rank per dev season |')
        lines.append('|---|---|')
        for name, ranks in summary[f'{family}_ranks'].items():
            lines.append(f'| {name} | {" ".join(map(str, ranks))} |')
        lines.append('')
    lines += ['## Full grid (exploratory): dev Δ points per season, all 32 pairings', '',
              '| Draft \\ Policy | ' + ' | '.join(POLICIES) + ' |', '|' + '---|' * (len(POLICIES) + 1)]
    for d in DRAFT_STRATEGIES:
        cells = [summary['pairings'][f'{d}+{p}']['diff'] for p in POLICIES]
        lines.append(f'| {d} | ' + ' | '.join(f'{m:+.0f} ± {h:.0f}' for m, h in cells) + ' |')
    lines += ['', 'Mean adds per season (focal, dev): ' + ', '.join(
        f'{p} {summary["pairings"][f"market+{p}"]["adds"][0]:.0f}' for p in POLICIES), '']
    path.write_text('\n'.join(lines))


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--stats-dir', type=Path, default=Path.home() / '.local/share/courtside/nba-stats')
    ap.add_argument('--seasons', choices=('dev', 'holdout', 'all'), default='all')
    ap.add_argument('--reps', type=int, default=PROTOCOL['replications_per_season'])
    ap.add_argument('--workers', type=int, default=max(1, (os.cpu_count() or 2) // 2))
    ap.add_argument('--out', type=Path, default=HERE)
    ap.add_argument('--tag', default='2026-11-12')
    ap.add_argument('--report', action='store_true', help='rebuild the report from saved rows only')
    args = ap.parse_args(argv)
    rows_path = args.out / f'rows-{args.tag}.jsonl.gz'
    saved = []
    if rows_path.exists():
        with gzip.open(rows_path, 'rt') as f:
            saved = [json.loads(line) for line in f]
    start = time.time()
    if not args.report:
        seasons = {'dev': PROTOCOL['seasons_dev'], 'holdout': [PROTOCOL['holdout']],
                   'all': PROTOCOL['seasons_dev'] + [PROTOCOL['holdout']]}[args.seasons]
        fresh = simulate(args.stats_dir, seasons, args.reps, args.workers)
        saved = [r for r in saved if r['season'] not in seasons] + fresh
        with gzip.open(rows_path, 'wt') as f:
            for r in sorted(saved, key=lambda r: (r['season'], r['rep'], r['draft'], r['policy'])):
                f.write(json.dumps(r) + '\n')
    summary = summarize(saved)
    meta = (f'{len(saved)} league runs; this invocation took {time.time() - start:.0f} s with {args.workers} workers.'
            if not args.report else f'{len(saved)} league runs (report rebuilt from saved rows).')
    (args.out / f'results-{args.tag}.json').write_text(json.dumps(summary, indent=1, default=float))
    write_report(summary, saved, args.out / f'results-{args.tag}.md', meta)
    print(meta)


if __name__ == '__main__':
    main()
