"""In-season policy studies on league-sim-v1 (market draft, only the focal policy differs from the opponents).

    python -m research.league_sim.policy_study --study andre --seasons dev       # protocol-andre.json
    python -m research.league_sim.policy_study --study swing --seasons dev       # protocol-swing.json
    python -m research.league_sim.policy_study --study dropscope --seasons dev   # protocol-dropscope.json
    python -m research.league_sim.policy_study --study punish-calibrated --seasons dev   # protocol-dropscope-punish.json
    ... --seasons holdout --reuse    # league-sim:2026 is already opened; each holdout run is logged as a look

Same league, projections, opponents and paired draws as league-sim-v1. Writes rows and a report under
research/league_sim/; reads the research store only. A result here changes nothing in the app.
"""
from __future__ import annotations

import argparse
import gzip
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

from .data import load_seasons
from .league import (ANDRE_POLICIES, AUTOPILOT_POLICIES, AUTOPILOT_V2, DROPSCOPE_POLICIES, HILL_CLIMB, LONGTERM_WEIGHTS,
                     PLANNER_RULES, STREAM_SINCE, STREAM_WORTH, SWING_POLICIES, League, make_draws)
from .projections import build_tables, preseason
from .rules import LeagueRules
from .run import across, season_cells

HERE = Path(__file__).resolve().parent
STUDIES = {'andre': ('protocol-andre.json', ANDRE_POLICIES, 'diff', 'andre-v1'),
           'swing': ('protocol-swing.json', SWING_POLICIES, 'win_rate', 'swing-v1'),
           'dropscope': ('protocol-dropscope.json', DROPSCOPE_POLICIES, 'diff', 'dropscope-v1'),
           # drop-scope-punish-v1: the same candidates with rival pickups of our drops, one run per mode.
           'punish-calibrated': ('protocol-dropscope-punish.json', DROPSCOPE_POLICIES, 'diff', 'punish-calibrated-v1'),
           'punish-harsh': ('protocol-dropscope-punish.json', DROPSCOPE_POLICIES, 'diff', 'punish-harsh-v1'),
           # autopilot-knobs-v1: paired against auto2 (autopilot's live knobs), under calibrated rival pickups.
           'autopilot-knobs': ('protocol-autopilot-knobs.json', tuple(AUTOPILOT_POLICIES), 'diff', 'autopilot-knobs-v1'),
           'autopilot-knobs-v2': ('protocol-autopilot-knobs-v2.json', tuple(AUTOPILOT_V2), 'diff', 'autopilot-knobs-v2'),
           'autopilot-longterm': ('protocol-autopilot-longterm.json', tuple(LONGTERM_WEIGHTS), 'diff', 'autopilot-longterm-v1'),
           # planner-rules-v1: keep-cost soft holds, paired against kc_now; auto3_gain5_cap2 is a reference row.
           'autopilot-planner-rules': ('protocol-planner-rules.json', (*PLANNER_RULES, 'auto3_gain5_cap2'), 'diff',
                                       'planner-rules-v1'),
           # stream-worth-sim-v1: stream-worth-v1's guards in autopilot's live shape, against the shape without them.
           'autopilot-stream-worth': ('protocol-stream-worth.json', ('auto3_gain5_cap2', *STREAM_WORTH), 'diff',
                                      'stream-worth-sim-v1'),
           # stream-since-v1: the health rule counted since the last change, paired against the rule as shipped.
           'autopilot-stream-since': ('protocol-stream-since.json', ('sw_healthy', 'sw_since', 'auto3_gain5_cap2'),
                                      'diff', 'stream-since-v1'),
           # stream-since-v2: returners only once their club has listed them (look 3 on dev).
           'autopilot-stream-since-v2': ('protocol-stream-since-v2.json',
                                         ('sw_healthy', 'sw_since2', 'sw_since', 'auto3_gain5_cap2'), 'diff', 'stream-since-v2'),
           'autopilot-readd': ('protocol-readd-window-v1.json', ('shipped', 'readd_off'), 'diff', 'readd-window-v1'),
           'autopilot-observed': ('protocol-observed-blend-v1.json', ('shipped', 'observed_off'), 'diff',
                                  'observed-blend-v1'),
           # luck-neutral-sim-v1: observed-v1.1 on FPTS against the same rule on luck-neutral FPTS; 'shipped'
           # (observed-v1) is a reference row that must reproduce observed-blend-v1's saved rows.
           'autopilot-luck': ('../luck/protocol-sim.json', ('shipped11', 'neutral11', 'shipped'), 'diff',
                              'luck-neutral-sim-v1')}
PROTOCOL: dict = {}
PAIRINGS: list[tuple[str, str]] = []
PRIMARY = 'diff'
PUNISH: list | None = None
RULES = LeagueRules()
LOOKS = HERE.parent / 'looks.jsonl'
_WORLD: dict = {}


def _use(study: str) -> None:
    global PROTOCOL, PAIRINGS, PRIMARY, PUNISH
    name, policies, PRIMARY, _ = STUDIES[study]
    PROTOCOL = json.loads((HERE / name).read_text())
    PAIRINGS = [('market', p) for p in policies]
    mode = study.split('-', 1)[1] if study.startswith('punish-') else None
    PUNISH = PROTOCOL['punishment']['modes'][mode] if mode else None
    if study.startswith('autopilot-'):   # the calibrated rival pickups, read from their own registered protocol
        PUNISH = json.loads((HERE / 'protocol-dropscope-punish.json').read_text())['punishment']['modes']['calibrated']


def _init(world: dict, study: str) -> None:
    _use(study)
    _WORLD.update(world)


def _replicate(job: tuple[int, int]) -> list[dict]:
    season, rep = job
    tables, pre, positions, realized = _WORLD[season]
    draws = make_draws(np.random.default_rng([PROTOCOL['seed'], season, rep]),
                       len(tables.players), len(tables.days), RULES)
    rows = []
    for draft, policy in PAIRINGS:
        league = League(tables, pre, positions, RULES, draws, (draft, policy), realized, punish=PUNISH)
        r = league.run()
        row = dict(season=season, rep=rep, draft=draft, policy=policy, points=round(r.regular_points, 1),
                   wins=r.weekly_wins, weeks=r.weeks, playoffs=r.playoffs, title=r.title, adds=r.adds,
                   late_behind=r.late_behind, comebacks=r.comebacks, sniped=r.sniped, kept=r.kept,
                   playoff_points=round(r.playoff_points, 1))
        if policy in HILL_CLIMB:
            row['recent_readds'] = league.recent_readds
        rows.append(row)
    return rows


def simulate(stats: Path, seasons: list[int], reps: int, workers: int, study: str) -> list[dict]:
    from concurrent.futures import ProcessPoolExecutor
    world = {}
    for y, season in load_seasons(stats, seasons).items():
        pre = preseason(season)
        tables = build_tables(season, pre, RULES)
        if study == 'autopilot-luck':
            from research.luck.sim import price_tables
            tables.extra_ppg = price_tables(y, tables, stats)
        if study.startswith('autopilot-stream-since'):
            from .since import joined, report_out
            tables.joined, tables.report_out = joined(season, tables), report_out(stats, y, tables)
        last = tables.periods[-1].end
        world[y] = (tables, pre, season.positions,
                    {p: float(tables.fpts[:last + 1, tables.index[p]].sum()) for p in tables.players})
    jobs = [(y, r) for y in seasons for r in range(reps)]
    with ProcessPoolExecutor(workers, initializer=_init, initargs=(world, study)) as pool:
        return [row for rows in pool.map(_replicate, jobs, chunksize=4) for row in rows]


def summarize(rows: list[dict]) -> dict:
    baseline = PAIRINGS[0][1]    # 'stream' for most studies, 'auto2' for autopilot-knobs-v1
    cells = season_cells(rows, ('market', baseline))
    for (season, draft, policy), c in cells.items():
        base = cells[(season, 'market', baseline)]
        c['win_diff'] = c['win_rate'] - base['win_rate']   # same replications on both sides
        mine = [r for r in rows if (r['season'], r['policy']) == (season, policy) and 'late_behind' in r]
        c['comeback_rate'] = (sum(r['comebacks'] for r in mine) / max(1, sum(r['late_behind'] for r in mine))
                              if mine else float('nan'))
        c['sniped'] = float(np.mean([r.get('sniped', 0) for r in mine])) if mine else float('nan')
        c['kept'] = float(np.mean([r['kept'] for r in mine])) if mine and 'kept' in mine[0] else float('nan')
        c['playoff_points'] = (float(np.mean([r['playoff_points'] for r in mine]))
                               if mine and 'playoff_points' in mine[0] else float('nan'))
        if policy in HILL_CLIMB:
            c['recent_readds'] = float(np.mean([r['recent_readds'] for r in mine]))
    dev = [s for s in PROTOCOL['seasons_dev'] if any(k[0] == s for k in cells)]
    hold = PROTOCOL['holdout'] if any(k[0] == PROTOCOL['holdout'] for k in cells) else None
    out = {'protocol': PROTOCOL['id'], 'dev_seasons': dev, 'holdout': hold, 'candidates': {}}
    for draft, policy in PAIRINGS:
        per = {s: cells[(s, draft, policy)] for s in dev}
        entry = {'per_season': {str(s): c for s, c in per.items()}}
        if dev:
            for metric in ('diff', 'title', 'playoff', 'win_rate', 'win_diff', 'adds', 'comeback_rate', 'sniped', 'kept', 'playoff_points'):
                entry[metric] = across([c[metric] for c in per.values()])
            if policy in HILL_CLIMB:
                secondary = ('playoff', 'title', 'playoff_points')
                for metric in secondary:
                    entry[f'{metric}_diff'] = across([c[metric] - cells[(s, draft, baseline)][metric]
                                                      for s, c in per.items()])
                entry['recent_readds'] = across([c['recent_readds'] for c in per.values()])
            key = 'win_diff' if PRIMARY == 'win_rate' else 'diff'
            signs = {int(np.sign(c[key])) for c in per.values()}
            mean, half = entry[key]
            entry['stable'] = policy != baseline and len(signs) == 1 and 0 not in signs
            clear = bool(entry['stable'] and (mean - half > 0 or mean + half < 0))
            entry['dev_verdict'] = 'better' if clear and mean > 0 else 'worse' if clear else 'unclear'
        if hold:
            h = cells[(hold, draft, policy)]
            entry['holdout_cell'] = h
            key = 'win_diff' if PRIMARY == 'win_rate' else 'diff'
            entry['holdout_same_sign'] = bool(dev and np.sign(h[key]) == np.sign(entry[key][0]))
        out['candidates'][policy] = entry
    return out


def report(summary: dict, meta: str) -> str:
    dev, hold = summary['dev_seasons'], summary['holdout']
    lines = [f"# {PROTOCOL['id']}", '', PROTOCOL['question'], '', meta, '',
             f'Primary metric: {"weekly win rate" if PRIMARY == "win_rate" else "regular-season points"} vs {PAIRINGS[0][1]}.', '',
             f'| Policy | Δ points/season vs {PAIRINGS[0][1]} (dev, 95% t) | per dev season | Δ weekly win rate (95% t) | Title | Playoffs '
             '| Adds/season | Drops rivals took/season | Comebacks (won / trailed at day 4) | Kept finds | Playoff-period pts | Dev bar |'
             + (f' {hold} (reused) Δ pts · Δ win |' if hold else ''),
             '|---|---|---|---|---|---|---|---|---|---|---|---|' + ('---|' if hold else '')]
    for policy, e in summary['candidates'].items():
        if not dev:
            continue
        (d, dh), (t, _), (p, _), (a, _) = e['diff'], e['title'], e['playoff'], e['adds']
        (w, wh), (cb, _), (sn, _) = e['win_diff'], e['comeback_rate'], e['sniped']
        seasons = ' '.join(f"{c['diff']:+.0f}" for c in e['per_season'].values())
        bar = '—' if policy == PAIRINGS[0][1] else {'better': '**better**', 'worse': 'worse', 'unclear': 'unclear'}[e['dev_verdict']]
        kept, po = (e.get('kept') or (float('nan'), 0))[0], (e.get('playoff_points') or (float('nan'), 0))[0]
        row = (f"| {policy} | {d:+.0f} ± {dh:.0f} | {seasons} | {100 * w:+.1f} ± {100 * wh:.1f} pp | {100 * t:.1f}% "
               f"| {100 * p:.1f}% | {a:.0f} | {sn:.1f} | {'—' if cb != cb else f'{100 * cb:.0f}%'} "
               f"| {'—' if kept != kept else f'{kept:.1f}'} | {'—' if po != po else f'{po:.0f}'} | {bar} |")
        if hold:
            h = e['holdout_cell']
            row += f" {h['diff']:+.0f} ± {h['diff_half']:.0f} · {100 * h['win_diff']:+.1f} pp |"
        lines.append(row)
    baseline_note = ('Baseline: shipped-setting proxy. ' if PAIRINGS[0][1] in HILL_CLIMB else
                     'Baseline title rate is about 1 in 12 (the focal team equals its opponents). ')
    lines += ['', baseline_note + 'Seasons are the independent units; replications share draws across policies '
              '(common random numbers). '
              '"better"/"worse": the primary metric has one sign in all 6 dev seasons and its 95% interval excludes 0.']
    return '\n'.join(lines) + '\n'


def log_look(note: str) -> None:
    prior = [json.loads(x) for x in LOOKS.read_text().splitlines() if x.strip()]
    count = 1 + sum(1 for x in prior if x.get('split') == 'league-sim:2026')
    LOOKS.open('a').write(json.dumps({
        'at': datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        'evidence': 'reused split: weaker evidence, never a clean pass or promotion evidence',
        'look_count': count, 'note': note, 'reused': True, 'split': 'league-sim:2026',
        'study': PROTOCOL['id']}, sort_keys=True) + '\n')


def rebuild(study: str) -> str:
    """The report from saved rows only (no simulation, no look)."""
    _use(study)
    tag = STUDIES[study][3]
    with gzip.open(HERE / f'rows-{tag}.jsonl.gz', 'rt') as f:
        saved = [json.loads(line) for line in f]
    summary = summarize(saved)
    meta = f'{len(saved)} league runs (report rebuilt from saved rows).'
    (HERE / f'results-{tag}.json').write_text(json.dumps(summary, indent=1, default=float))
    (HERE / f'results-{tag}.md').write_text(report(summary, meta))
    return report(summary, meta)


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--study', choices=sorted(STUDIES), required=True)
    ap.add_argument('--stats-dir', type=Path, default=Path.home() / '.local/share/courtside/nba-stats')
    ap.add_argument('--seasons', choices=('dev', 'holdout'), default='dev')
    ap.add_argument('--reuse', action='store_true', help='required for the already-opened 2026 holdout')
    ap.add_argument('--reps', type=int, default=100, help='replications per season (both protocols register 100)')
    ap.add_argument('--workers', type=int, default=max(1, (os.cpu_count() or 2) // 2))
    ap.add_argument('--report', action='store_true', help='rebuild the report from saved rows only')
    args = ap.parse_args(argv)
    if args.report:
        print(rebuild(args.study))
        return
    _use(args.study)
    tag = STUDIES[args.study][3]
    rows_path = HERE / f'rows-{tag}.jsonl.gz'
    saved = []
    if rows_path.exists():
        with gzip.open(rows_path, 'rt') as f:
            saved = [json.loads(line) for line in f]
    seasons = PROTOCOL['seasons_dev'] if args.seasons == 'dev' else [PROTOCOL['holdout']]
    if PAIRINGS[0][1] in HILL_CLIMB and (args.reps != PROTOCOL['replications_per_season']
                                        or any(r['season'] in seasons for r in saved)):
        raise SystemExit('Run the preregistered replication count once per split.')
    if args.seasons == 'holdout':
        if not args.reuse:
            raise SystemExit('league-sim:2026 is already opened (look 1, league-sim-v1): pass --reuse')
        if not any(r['season'] in PROTOCOL['seasons_dev'] for r in saved):
            raise SystemExit('score dev first; the holdout comes after the dev result is final')
        log_look(f"{PROTOCOL['id']} holdout after dev; protocol unchanged since the dev run")
    start = time.time()
    fresh = simulate(args.stats_dir, seasons, args.reps, args.workers, args.study)
    saved = [r for r in saved if r['season'] not in seasons] + fresh
    with gzip.open(rows_path, 'wt') as f:
        for r in sorted(saved, key=lambda r: (r['season'], r['rep'], r['policy'])):
            f.write(json.dumps(r) + '\n')
    summary = summarize(saved)
    meta = f'{len(saved)} league runs; this invocation took {time.time() - start:.0f} s with {args.workers} workers.'
    (HERE / f'results-{tag}.json').write_text(json.dumps(summary, indent=1, default=float))
    (HERE / f'results-{tag}.md').write_text(report(summary, meta))
    print(report(summary, meta))


if __name__ == '__main__':
    main()
