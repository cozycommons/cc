"""Run the registered title studies on replay data only.

    python -m research.league_sim.title_study --seasons dev
    python -m research.league_sim.title_study --seasons holdout --reuse
    python -m research.league_sim.title_study --report

The studies share one common-random-numbers baseline. The season, paired by
replication, is the unit for the dev interval. Paths are relative to this module.
"""
from __future__ import annotations

import argparse
import gzip
import json
import os
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from statistics import mean
from time import monotonic

import numpy as np

from .data import load_seasons
from .league import League, make_draws
from .projections import build_tables, preseason
from .rules import LeagueRules
from .run import across
from .title_policies import TitleLeague

HERE = Path(__file__).resolve().parent
LOOKS = HERE.parent / 'looks.jsonl'
STUDIES = ('title-playoff-aggression-v1', 'title-late-odds-v1', 'title-clinched-schedule-v1')
BASE = 'sw_healthy'
RULES = LeagueRules()
METRICS = ('title', 'playoffs', 'playoff_points', 'win_rate', 'points', 'trigger_days', 'trigger_adds',
           'trailing_days', 'leading_days')
_WORLD: dict = {}
_VARIANTS: dict = {}
_PUNISH: list = []
_SEED = 0


def load_protocols() -> list[dict]:
    return [json.loads((HERE / f'protocol-{study}.json').read_text()) for study in STUDIES]


def _init(world: dict, variants: dict, seed: int) -> None:
    global _WORLD, _VARIANTS, _PUNISH, _SEED
    _WORLD, _VARIANTS, _SEED = world, variants, seed
    _PUNISH = json.loads((HERE / 'protocol-dropscope-punish.json').read_text())['punishment']['modes']['calibrated']


def _replicate(job: tuple[int, int]) -> list[dict]:
    season, rep = job
    tables, pre, positions = _WORLD[season]
    draws = make_draws(np.random.default_rng([_SEED, season, rep]), len(tables.players), len(tables.days), RULES)
    args = (tables, pre, positions, RULES, draws, ('market', BASE))
    rows = []
    for policy, variant in _VARIANTS.items():
        league = TitleLeague(*args, punish=_PUNISH, variant=variant) if variant else League(*args, punish=_PUNISH)
        result = league.run()
        rows.append(dict(season=season, rep=rep, policy=policy, title=result.title, playoffs=result.playoffs,
                         playoff_points=result.playoff_points, win_rate=result.weekly_wins / result.weeks,
                         points=result.regular_points, adds=result.adds,
                         **{metric: getattr(league, metric, 0) for metric in METRICS[5:]}))
    return rows


def simulate(stats: Path, seasons: list[int], protocols: list[dict], workers: int) -> list[dict]:
    world = {}
    for year, data in load_seasons(stats, seasons).items():
        pre = preseason(data)
        world[year] = (build_tables(data, pre, RULES), pre, data.positions)
    protocol = protocols[0]
    variants = {BASE: None}
    for study in protocols:
        variants.update(study['candidates'])
    jobs = [(season, rep) for season in seasons for rep in range(protocol['replications_per_season'])]
    with ProcessPoolExecutor(workers, initializer=_init, initargs=(world, variants, protocol['seed'])) as pool:
        return [row for rows in pool.map(_replicate, jobs, chunksize=4) for row in rows]


def summarize(rows: list[dict], protocol: dict, look: int | None) -> dict:
    by_key = {(r['season'], r['rep'], r['policy']): r for r in rows}
    candidates = tuple(protocol['candidates'])
    years = protocol['seasons_dev']
    holdout = protocol['holdout']
    has_holdout = any(row['season'] == holdout for row in rows)
    reps = range(protocol['replications_per_season'])

    def average(year: int, policy: str, metric: str) -> float:
        return mean(by_key[(year, rep, policy)][metric] for rep in reps)

    def delta(year: int, policy: str, metric: str) -> float:
        return mean(by_key[(year, rep, policy)][metric] - by_key[(year, rep, BASE)][metric] for rep in reps)

    baseline = {metric: mean(average(y, BASE, metric) for y in years) for metric in METRICS[:5]}
    summary = dict(protocol=protocol['id'], dev_seasons=years, holdout=holdout if has_holdout else None,
                   baseline=baseline, replications_per_season=len(reps), candidates={})
    if has_holdout:
        summary.update(look_count=look, reused=True, evidence='reused split: weaker evidence')
    for policy in candidates:
        per = {y: {metric: delta(y, policy, metric) for metric in METRICS} for y in years}
        dev = {metric: across([per[y][metric] for y in years]) for metric in METRICS}
        title, half = dev['title']
        hold = {metric: delta(holdout, policy, metric) for metric in METRICS} if has_holdout else None
        if dev['playoffs'][0] < -0.02:
            verdict = 'fails playoff guard'
        elif abs(title) <= half:
            verdict = 'inconclusive'
        elif hold is None:
            verdict = 'dev better' if title > 0 else 'dev worse'
        elif title * hold['title'] <= 0:
            verdict = 'holdout sign failed'
        else:
            verdict = 'better' if title > 0 else 'worse'
        summary['candidates'][policy] = dict(
            per_season=per, dev=dev, holdout=hold, verdict=verdict,
            positive_seasons=sum(per[y]['title'] > 0 for y in years),
            negative_seasons=sum(per[y]['title'] < 0 for y in years),
            trigger_runs=sum(by_key[(y, rep, policy)]['trigger_days'] > 0 for y in years for rep in reps),
            spent_runs=sum(by_key[(y, rep, policy)]['trigger_adds'] > 0 for y in years for rep in reps))
    return summary


def report(summary: dict, protocol: dict) -> str:
    b = summary['baseline']
    lines = [f"# {protocol['id']}", '', protocol['question'], '',
             f"Seed {protocol['seed']}, {summary['replications_per_season']} paired runs per season. "
             f"Dev baseline title {100*b['title']:.2f}%, playoffs {100*b['playoffs']:.2f}%, "
             f"playoff-period points {b['playoff_points']:.0f}, weekly wins {100*b['win_rate']:.2f}%, "
             f"regular-season points {b['points']:.0f}.",
             '', '| Candidate | Title Δ pp ± 95% | 2020–25 signs | Playoff Δ pp | Playoff-period Δ pts | '
             'Weekly win Δ pp | Regular-season Δ pts | 2026 title Δ pp | Verdict |',
             '|---|---:|:---:|---:|---:|---:|---:|---:|---|']
    for policy, result in summary['candidates'].items():
        d = {metric: pair[0] for metric, pair in result['dev'].items()}
        half = result['dev']['title'][1]
        signs = ' '.join('+' if row['title'] > 0 else '−' if row['title'] < 0 else '0'
                         for row in result['per_season'].values())
        hold = result['holdout']
        holdout = f"{100*hold['title']:+.2f}" if hold else 'pending'
        lines.append(f"| {policy} | {100*d['title']:+.2f} ± {100*half:.2f} | {signs} | "
                     f"{100*d['playoffs']:+.2f} | {d['playoff_points']:+.1f} | {100*d['win_rate']:+.2f} | "
                     f"{d['points']:+.1f} | {holdout} | {result['verdict']} |")
    lines.append('')
    for policy, result in summary['candidates'].items():
        lines.append(f"- {policy} triggered in {result['trigger_runs']} dev runs and made at least one add "
                     f"under the variant in {result['spent_runs']}.")
    if summary['holdout']:
        lines += ['', f"2026 is reused (league-sim:2026 look {summary['look_count']})."]
    lines += ['', protocol['fidelity'], '']
    return '\n'.join(lines)


def _read_rows(path: Path) -> list[dict]:
    with gzip.open(path, 'rt') as f:
        return [json.loads(line) for line in f]


def _write_rows(path: Path, rows: list[dict]) -> None:
    # No names, box scores, actual league rosters, or private application data.
    with path.open('wb') as raw, gzip.GzipFile(filename='', fileobj=raw, mode='wb', mtime=0) as f:
        for row in rows:
            f.write((json.dumps(row) + '\n').encode())


def _holdout_looks(protocols: list[dict]) -> dict[str, int]:
    prior = [json.loads(line) for line in LOOKS.read_text().splitlines() if line.strip()]
    split = 'league-sim:2026'
    holds = [row for row in prior if row.get('split') == split]
    seen = {row['study']: row['look_count'] for row in holds}
    study_ids = [p['id'] for p in protocols]
    if any(study in seen for study in study_ids):
        raise SystemExit('This title batch already opened the holdout.')
    at = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    next_count = len(holds) + 1
    with LOOKS.open('a') as f:
        for count, study in enumerate(study_ids, next_count):
            row = dict(at=at, evidence='reused split: weaker evidence, never a clean pass or promotion evidence',
                       look_count=count, note='Fixed title policy holdout after dev; shared paired baseline',
                       reused=True, split=split, study=study)
            f.write(json.dumps(row, sort_keys=True) + '\n')
            seen[study] = count
    return seen


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stats-dir', type=Path, default=Path.home() / '.local/share/courtside/nba-stats')
    parser.add_argument('--seasons', choices=('dev', 'holdout'), default='dev')
    parser.add_argument('--workers', type=int, default=max(1, (os.cpu_count() or 2) // 2))
    parser.add_argument('--reuse', action='store_true')
    parser.add_argument('--report', action='store_true', help='rebuild from saved rows, without opening a split')
    args = parser.parse_args()
    protocols = load_protocols()
    rows_path = HERE / 'rows-title-swing-v1.jsonl.gz'
    saved = _read_rows(rows_path) if rows_path.exists() else []
    looks = {r['study']: r['look_count'] for line in LOOKS.read_text().splitlines() if line.strip()
             if (r := json.loads(line)).get('split') == 'league-sim:2026'}
    start = monotonic()
    if not args.report:
        if args.seasons == 'holdout':
            if not args.reuse or not saved:
                parser.error('score dev first and pass --reuse for the exposed 2026 holdout')
            looks = _holdout_looks(protocols)
            seasons = [protocols[0]['holdout']]
        else:
            if saved:
                parser.error('dev rows already exist')
            seasons = protocols[0]['seasons_dev']
        saved.extend(simulate(args.stats_dir, seasons, protocols, args.workers))
        _write_rows(rows_path, saved)
        print(f'{len(saved)} rows saved in {monotonic() - start:.1f}s', flush=True)
    for protocol in protocols:
        study = protocol['id']
        summary = summarize(saved, protocol, looks.get(study))
        (HERE / f'results-{study}.json').write_text(json.dumps(summary, indent=2) + '\n')
        markdown = report(summary, protocol)
        (HERE / f'results-{study}.md').write_text(markdown)
        print(markdown)


if __name__ == '__main__':
    main()
