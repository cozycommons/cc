"""upside-v1: do historical analogs forecast rest-of-season FPTS per game better than the blended average?

Run once from the repo root: .venv/bin/python -m research.upside.run --output research/upside/results-2026-11-27
Pre-registered in research/upside/protocol.json. Refuses to score unless the protocol, this runner and
backend/courtside/upside.py are committed and clean, and records its looks before any outcome is
computed. Read-only parquet through the DuckDB CLI; never opens application SQLite.
"""
from __future__ import annotations

import argparse
from bisect import bisect_left
from collections import defaultdict
import hashlib
import json
from pathlib import Path
import sys

import numpy as np

from research.backtest import asof
from research.backtest.harness import adjust, clustered, p_above
from research.backtest.run import require_committed

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import research_looks, upside  # noqa: E402

PROTOCOL = Path(__file__).with_name('protocol.json')
CODE = [PROTOCOL, Path(__file__), ROOT/'backend/courtside/upside.py']
LOAD_FIRST, FIRST, SCORE_FIRST, LAST, HOLDOUT = 1999, 2010, 2013, 2026, 2026
ANCHOR_GAMES, ACTIVE_DAYS, MIN_ROS = 18, 14, 10
SLICES = {'pooled 2013-2025': (2013, 2025), 'recent 2020-2025': (2020, 2025), '2013-2019': (2013, 2019),
          'holdout 2026 (exposed)': (2026, 2026)}
GATED = ('pooled 2013-2025', 'recent 2020-2025')
TRENDS = ('<= -4', '-4 to +4', '>= +4')


def trend_label(trend: float) -> str:
    return TRENDS[0] if trend <= -4 else TRENDS[2] if trend >= 4 else TRENDS[1]


def anchor_day(team_days: dict[int, list[int]]) -> int:
    """First game date on which the median team has played ANCHOR_GAMES games strictly before it."""
    for day in sorted({d for ds in team_days.values() for d in ds}):
        if np.median([bisect_left(ds, day) for ds in team_days.values()]) >= ANCHOR_GAMES:
            return day
    raise ValueError('season too short for an anchor')


def build(rows: list[dict]) -> tuple[list[dict], dict]:
    games: dict = defaultdict(list)
    team_days: dict = defaultdict(lambda: defaultdict(set))
    first: dict[int, int] = {}
    for r in sorted(rows, key=lambda r: (r['d'], r['game_id'])):
        games[r['season'], r['pid']].append(r)
        team_days[r['season']][r['team']].add(r['d'])
        first[r['pid']] = min(first.get(r['pid'], r['season']), r['season'])
    out, counts = [], defaultdict(int)
    for season in range(FIRST, LAST+1):
        if not team_days[season]:
            continue
        days = {t: sorted(ds) for t, ds in team_days[season].items()}
        day = anchor_day(days)
        for (s, pid), gs in games.items():
            if s != season:
                continue
            before = [g for g in gs if g['d'] < day]
            if not before or before[-1]['d'] < day - ACTIVE_DAYS:
                continue
            last = upside.season_line([g['fpts'] for g in games.get((season-1, pid), [])])
            x = upside.features([g['fpts'] for g in before], [g['minutes'] for g in before],
                                season - first[pid] + 1, last)
            if x is None:
                continue
            after = [g for g in gs if g['d'] >= day]
            counts[season, 'eligible'] += 1
            if len(after) < MIN_ROS:
                counts[season, 'short_ros'] += 1
                continue
            team = before[-1]['team']
            left = len([d for d in days[team] if d >= day])
            out.append({**x, 'pid': pid, 'season': season, 'day': day, 'ros': float(np.mean([g['fpts'] for g in after])),
                        'share': min(1., len(after)/left) if left else None})
    return out, {f'{s}:{k}': v for (s, k), v in sorted(counts.items())}


def score(rows: list[dict], k: int) -> list[dict]:
    scored = []
    for x in rows:
        if x['season'] < SCORE_FIRST:
            continue
        pool = [r for r in rows if FIRST <= r['season'] < x['season']]
        a, b = upside.forecast(x, pool, k), upside.baseline(x, pool)
        if a is None:
            continue
        up = float(x['ros'] >= x['base'] + upside.UP)
        scored.append({**x, 'a_med': a.median, 'a_p10': a.p10, 'a_p90': a.p90, 'a_up': a.p_up,
                       'b_center': b['center'], 'b_up': b['p_up'], 'up': up,
                       'd_abs': abs(x['ros'] - a.median) - abs(x['ros'] - b['center']),
                       'd_brier': (a.p_up - up)**2 - (b['p_up'] - up)**2,
                       'covered': float(a.p10 <= x['ros'] <= a.p90)})
    return scored


def summarize(scored: list[dict]) -> dict:
    out = {}
    for name, (lo, hi) in SLICES.items():
        s = [r for r in scored if lo <= r['season'] <= hi]
        if not s:
            continue
        players, blocks = [r['pid'] for r in s], [r['day'] for r in s]
        row = {'n': len(s), 'coverage_p10_p90': float(np.mean([r['covered'] for r in s])),
               'mae_a': float(np.mean([abs(r['ros']-r['a_med']) for r in s])),
               'mae_b': float(np.mean([abs(r['ros']-r['b_center']) for r in s])),
               'brier_a': float(np.mean([(r['a_up']-r['up'])**2 for r in s])),
               'brier_b': float(np.mean([(r['b_up']-r['up'])**2 for r in s])),
               'up_rate': float(np.mean([r['up'] for r in s]))}
        for key, field in (('U1', 'd_abs'), ('U2', 'd_brier')):
            c = clustered([r[field] for r in s], players, blocks)
            row[key] = {**c, 'p_one_sided': p_above(-c['mean'], c['se'], 0.)}
        out[name] = row
    return out


def describe(rows: list[dict]) -> list[dict]:
    """Realized rest of season by career year and minutes trend; no forecast involved."""
    def cell(rs: list[dict]) -> dict:
        diff = np.array([r['ros'] - r['base'] for r in rs])
        shares = [r['share'] for r in rs if r['share'] is not None]
        return {'n': len(rs), 'median_ros_minus_base': float(np.median(diff)), 'up3': float(np.mean(diff >= 3)),
                'down3': float(np.mean(diff <= -3)), 'played_share': float(np.mean(shares)) if shares else None}
    table = []
    for era, (lo, hi) in (('2013-2025', (2013, 2025)), ('2026 (exposed)', (2026, 2026))):
        era_rows = [r for r in rows if lo <= r['season'] <= hi]
        for _, _, group in upside.YEAR_GROUPS:
            for label in TRENDS:
                rs = [r for r in era_rows if r['group'] == group and trend_label(r['trend']) == label]
                if rs:
                    table.append({'era': era, 'year': group, 'trend': label, **cell(rs)})
            rs = [r for r in era_rows if r['group'] == group]
            if rs:
                table.append({'era': era, 'year': group, 'trend': 'all', **cell(rs)})
    return table


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    head = require_committed(CODE)
    protocol_sha = hashlib.sha256(PROTOCOL.read_bytes()).hexdigest()
    looks = [research_looks.record('upside-v1', 'box-history:2010-2025', reused=True, note='One scoring pass per protocol.json.'),
             research_looks.record('upside-v1', 'box-form:2026', reused=True, note='One scoring pass per protocol.json.')]
    rows, sources = asof.load(first=LOAD_FIRST, last=LAST)
    built, counts = build(rows)
    main_scored, sens_scored = score(built, upside.K), score(built, 100)
    summary = summarize(main_scored)
    ps = {key: max(summary[s][key]['p_one_sided'] for s in GATED) for key in ('U1', 'U2')}
    holm = adjust(ps, ['U1', 'U2'])
    calibrated = all(.76 <= summary[s]['coverage_p10_p90'] <= .84 for s in GATED)
    family = {key: {'p': ps[key], 'holm': holm[key], 'pass': holm[key] < .05} for key in ps}
    family['U3_calibration'] = {'pass': calibrated, **{s: summary[s]['coverage_p10_p90'] for s in GATED}}
    payload = {'protocol': 'upside-v1', 'protocol_sha256': protocol_sha, 'commit': head, 'looks': looks,
               'sources': sources, 'counts': counts, 'family': family, 'slices': summary,
               'sensitivity_k100': summarize(sens_scored), 'describe': describe(built)}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.with_suffix('.json').open('x') as f:
        json.dump(payload, f, indent=2, allow_nan=False, default=lambda v: None)
    print(json.dumps({'family': family, 'slices': {k: {kk: vv for kk, vv in v.items() if kk not in ('U1', 'U2')}
                                                   for k, v in summary.items()}}, indent=1))


if __name__ == '__main__':
    main()
