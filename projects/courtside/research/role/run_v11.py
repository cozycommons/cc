"""role-trajectory-v1.1: do small-sample trajectories predict next-two-week minutes better than the season average?

Run once from the repo root: .venv/bin/python -m research.role.run_v11 --output research/role/results-v1.1-2026-11-15
Pre-registered in research/role/protocol-v1.1.json. Refuses to score unless the protocol, this runner and
backend/courtside/role.py are committed and clean, and records its looks before any outcome is computed.
Read-only parquet through the DuckDB CLI; never opens application SQLite.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import date
import hashlib
import json
from pathlib import Path
import sys

import numpy as np

from research.backtest import asof
from research.backtest.harness import clustered, p_above
from research.backtest.run import require_committed
from research.role.run import ACTIVE_DAYS, Seasons, lines_for, read

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import research_looks, role  # noqa: E402

PROTOCOL = Path(__file__).with_name('protocol-v1.1.json')
CODE = [Path(__file__), ROOT/'backend/courtside/role.py', ROOT/'research/role/run.py']
FIRST, LAST = 2003, 2026
MAX_PLAYED = role.RECENT + role.MIN_PRIOR - 1  # 9: role-v1 calls these 'too few for a trend'.
HORIZON = 14
SLICES = {'dev 2003-2023': (2003, 2023), 'dev recent 2018-2023': (2018, 2023), 'holdout 2024-2025': (2024, 2025),
          'exposed 2026': (2026, 2026)}


def priors(rows: list[dict]) -> dict:
    """(season, pid) -> {'minutes', 'games'}: regular-season minutes per played game, any team."""
    sums = defaultdict(lambda: [0., 0])
    for r in rows:
        s = sums[r['season'], r['pid']]
        s[0] += r['minutes']
        s[1] += 1
    return {k: {'minutes': m/g, 'games': g} for k, (m, g) in sums.items()}


def anchors(rows: list[dict]) -> list[dict]:
    s, out, last_season = Seasons(rows), asof.Outcomes(rows), priors(rows)
    first, last, players = {}, {}, defaultdict(set)
    for r in rows:
        first[r['season']] = min(first.get(r['season'], r['d']), r['d'])
        last[r['season']] = max(last.get(r['season'], r['d']), r['d'])
        players[r['season']].add(r['pid'])
    found, collapsed = [], 0
    for season in range(FIRST, LAST+1):
        if season not in first:
            continue
        monday = first[season] + (7 - date.fromordinal(first[season]).weekday()) % 7
        for day in range(monday, last[season]+1, 7):
            if day + HORIZON - 1 > last[season]:
                break
            for pid in sorted(players[season]):
                games = s.before(season, pid, day)
                if not games or games[-1]['d'] < day - ACTIVE_DAYS:
                    continue
                team = games[-1]['team']
                with_team = [g for g in games if g['team'] == team]
                if not role.MIN_TRAJECTORY <= len(with_team) <= MAX_PLAYED:
                    continue
                ahead = out.games(pid, day, day + HORIZON - 1)
                if not ahead:
                    continue
                lines = lines_for(with_team, s.team_before(season, team, with_team[0]['d'], day))
                t = role.trajectory(lines, last_season.get((season-1, pid)))
                if 'predicted' not in t:
                    collapsed += 1  # Same-date duplicate rows left under 3 played lines (protocol amendment).
                    continue
                found.append({'pid': pid, 'day': day, 'season': season, 'played': len(with_team),
                              'has_prior': t.get('prior_minutes') is not None, 'label': t['label'],
                              'outcome': float(np.mean([g['minutes'] for g in ahead])),
                              'baseline': float(np.mean([g['minutes'] for g in with_team])),
                              'candidate': float(t['predicted'])})
        print(season, len(found), flush=True)
    print('collapsed', collapsed, flush=True)
    return found


def in_slice(r: dict, name: str) -> bool:
    lo, hi = SLICES[name]
    return lo <= r['season'] <= hi


def summary(rows: list[dict], value) -> dict:
    if len(rows) < 2:
        return {'n': len(rows), 'mean': None, 'p': 1.}
    c = clustered([value(r) for r in rows], [r['pid'] for r in rows], [r['day'] for r in rows])
    return {'n': c['n'], 'players': c['players'], 'date_blocks': c['date_blocks'], 'mean': c['mean'], 'se': c['se'],
            'ci': c['ci'], 'p': p_above(c['mean'], c['se'], 0.)}


def abs_gain(r):
    return abs(r['baseline'] - r['outcome']) - abs(r['candidate'] - r['outcome'])


def sq_gain(r):
    return (r['baseline'] - r['outcome'])**2 - (r['candidate'] - r['outcome'])**2


def score(rows: list[dict]) -> dict:
    by = {name: [r for r in rows if in_slice(r, name)] for name in SLICES}
    gate = {'D1': summary(by['dev 2003-2023'], abs_gain), 'D2': summary(by['dev recent 2018-2023'], abs_gain)}
    dev = all(g['mean'] is not None and g['mean'] > 0 and g['p'] < .05 for g in gate.values())
    gate['H'] = summary(by['holdout 2024-2025'], abs_gain)
    holdout = gate['H']['mean'] is not None and gate['H']['mean'] > 0 and gate['H']['p'] < .05
    descriptive = []
    for name, sel in by.items():
        descriptive.append({'slice': name, 'cut': 'all', 'abs': summary(sel, abs_gain), 'sq': summary(sel, sq_gain),
                            'mae_baseline': float(np.mean([abs(r['baseline'] - r['outcome']) for r in sel])) if sel else None,
                            'mae_candidate': float(np.mean([abs(r['candidate'] - r['outcome']) for r in sel])) if sel else None})
        for cut, pick in (('played 3-5', lambda r: r['played'] <= 5), ('played 6-9', lambda r: r['played'] >= 6),
                          ('with prior', lambda r: r['has_prior']), ('no prior', lambda r: not r['has_prior'])):
            descriptive.append({'slice': name, 'cut': cut, 'abs': summary([r for r in sel if pick(r)], abs_gain)})
        for label in ('growing', 'steady', 'shrinking', 'unclear'):
            part = [r for r in sel if r['label'] == label]
            descriptive.append({'slice': name, 'cut': f'label {label}', 'n': len(part),
                                'outcome_minus_season': float(np.mean([r['outcome'] - r['baseline'] for r in part])) if part else None,
                                'outcome_minus_candidate': float(np.mean([r['outcome'] - r['candidate'] for r in part])) if part else None})
    return {'gate': gate, 'dev_pass': dev, 'verdict': 'pass' if dev and holdout else 'fail', 'descriptive': descriptive,
            'counts': {name: len(sel) for name, sel in by.items()}}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('--root', type=Path, default=asof.DEFAULT_ROOT)
    p.add_argument('--output', type=Path, required=True)
    args = p.parse_args()
    out = args.output.with_suffix('.json')
    if out.exists():
        raise SystemExit('Result exists; a scoring pass is never repeated')
    commit = require_committed([PROTOCOL, *CODE])
    protocol_sha = hashlib.sha256(PROTOCOL.read_bytes()).hexdigest()
    files = asof.source_files(args.root, FIRST-1, LAST)
    # Looks are recorded before any outcome is computed: a crash after this still spends them.
    looks = [research_looks.record('role-trajectory-v1.1', split, reused=True, note=f'protocol {protocol_sha[:12]}')
             for split in ('box-history:2003-2023', 'box-history:2024-2025', 'box-form:2026')]
    rows = anchors([r for r in read(files) if r['season'] >= FIRST-1])
    result = score(rows)
    payload = {'protocol': json.loads(PROTOCOL.read_text()), 'protocol_sha256': protocol_sha, 'commit': commit,
               'sources': [{'source': f.name, 'sha256': asof.sha256(f)} for f in files], 'looks': looks, **result}
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open('x') as f:
        json.dump(payload, f, indent=2, allow_nan=False, default=float)
    print(json.dumps({'verdict': result['verdict'], 'dev_pass': result['dev_pass'],
                      'gate': {k: {'mean': v['mean'], 'p': v['p'], 'n': v['n']} for k, v in result['gate'].items()},
                      'counts': result['counts']}, indent=2, default=float))


if __name__ == '__main__':
    main()
