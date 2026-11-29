"""slump-tails-v1: do star slumps regress, and do they warn of absences?

Protocol: research/league_behavior/protocol.json#s2. Offline parquet via research/backtest/asof.py,
no SQLite or network. Run: .venv/bin/python -m research.league_behavior.s2  (from the repo root)
"""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
import sys

import numpy as np

from research.backtest import asof

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import research_looks  # noqa: E402

OUT = Path(__file__).with_name('s2-results.json')
FIRST, LAST = 2004, 2025
SETS = {'dev': range(2004, 2015), 'confirm': range(2015, 2026),
        'confirm_ex_2020_2021': [s for s in range(2015, 2026) if s not in (2020, 2021)]}
DRAWS, SEED = 2000, 20261112
STAR, WINDOW, TRAIL, MIN_K, GAP = 30.0, 5, 15, 20, 10


def tier(r):
    return 0 if r < 40 else 1 if r < 50 else 2


def stage(n):
    return 0 if n <= 30 else 1 if n <= 50 else 2


def events(rows):
    by = defaultdict(list)
    team_days = defaultdict(set)
    for r in rows:
        by[(r['pid'], r['season'])].append(r)
        team_days[(r['team'], r['season'])].add(r['d'])
    team_days = {k: np.array(sorted(v)) for k, v in team_days.items()}
    out = []
    for (pid, season), gs in by.items():
        gs.sort(key=lambda g: g['d'])
        f = np.array([g['fpts'] for g in gs])
        m = np.array([g['minutes'] for g in gs])
        last_taken = {}
        for k in range(MIN_K, len(gs)+1):          # k played games so far; window = games k-5..k-1 (0-based)
            trail = slice(0, k-WINDOW)
            if k-WINDOW < TRAIL:
                continue
            R, M = f[trail].mean(), m[trail].mean()
            if R < STAR:
                continue
            w = f[k-WINDOW:k].mean()/R
            wm = m[k-WINDOW:k].mean()/M
            cls = 'slump' if w <= 0.8 else 'hot' if w >= 1.2 else 'control' if 0.9 <= w <= 1.1 else None
            if cls is None or k-last_taken.get(cls, -10**6) < GAP:
                continue
            last_taken[cls] = k
            mins = 'normal' if 0.9 <= wm <= 1.1 else 'down' if wm < 0.9 else 'up'
            nxt10 = f[k:k+10].mean()/R if len(gs)-k >= 10 else None
            nxt30 = f[k:k+30].mean()/R if len(gs)-k >= 30 else None
            # absence: >=3 consecutive team games missed, the run starting at a team game within 14 days
            end_day, team = gs[k-1]['d'], gs[k-1]['team']
            later = gs[k:]
            absence = None
            if not any(g['team'] != team and g['d'] <= end_day+14 for g in later):
                tdays = team_days[(team, season)]
                after = tdays[tdays > end_day]
                if len(after) >= 3:
                    played = {g['d'] for g in later if g['team'] == team}
                    absence = False
                    run = 0
                    for d in after:
                        if d in played:
                            run = 0
                            if d > end_day+14:
                                break
                            continue
                        if run == 0 and d > end_day+14:
                            break
                        run += 1
                        if run >= 3:
                            absence = True
                            break
            out.append({'pid': pid, 'season': season, 'cls': cls, 'mins': mins, 'R': R, 'w': w,
                        'tier': tier(R), 'stage': stage(k-WINDOW), 'next10': nxt10, 'next30': nxt30, 'absence': absence})
    return out


def _arrays(events, key, pix):
    keep = [e for e in events if e[key] is not None]
    return (np.array([pix[e['pid']] for e in keep], int), np.array([e['tier']*3+e['stage'] for e in keep], int),
            np.array([float(e[key]) for e in keep]), np.array([e['w'] for e in keep]))


def _estimate(g, c, gw_ev, cw_ev):
    """Group mean minus control mean reweighted to the group's tier x stage strata, and persistence rho."""
    gs, cs = np.bincount(g[1], weights=gw_ev, minlength=9), np.bincount(c[1], weights=cw_ev, minlength=9)
    if gw_ev.sum() == 0:
        return None
    ratio = np.divide(gs, cs, out=np.zeros(9), where=cs > 0)
    wc = cw_ev*ratio[c[1]]
    if wc.sum() == 0:
        return None
    gv, cv = np.average(g[2], weights=gw_ev), np.average(c[2], weights=wc)
    gw, cw = np.average(g[3], weights=gw_ev), np.average(c[3], weights=wc)
    return gv, cv, gv-cv, (gv-cv)/(gw-cw)


def boot(group, control, key, rng):
    pids = sorted({e['pid'] for e in group} | {e['pid'] for e in control})
    pix = {p: i for i, p in enumerate(pids)}
    g, c = _arrays(group, key, pix), _arrays(control, key, pix)
    if not len(g[0]) or not len(c[0]):
        return None
    point = _estimate(g, c, np.ones(len(g[0])), np.ones(len(c[0])))
    if point is None:
        return None
    draws = []
    for _ in range(DRAWS):
        mult = np.bincount(rng.integers(0, len(pids), len(pids)), minlength=len(pids)).astype(float)
        est = _estimate(g, c, mult[g[0]], mult[c[0]])
        if est is not None:
            draws.append(est[2:])
    d = np.array(draws)
    return {'group': round(float(point[0]), 4), 'control': round(float(point[1]), 4), 'gap': round(float(point[2]), 4),
            'rho': round(float(point[3]), 4), 'n': int(len(g[0])), 'n_control': int(len(c[0])),
            'gap_ci': [round(float(x), 4) for x in np.percentile(d[:, 0], [2.5, 97.5])],
            'rho_ci': [round(float(x), 4) for x in np.percentile(d[:, 1], [2.5, 97.5])]}


def main():
    files = asof.source_files(asof.DEFAULT_ROOT, FIRST, LAST)
    rows = asof.read_boxes(files, FIRST, LAST)
    ev = events(rows)
    rng = np.random.default_rng(SEED)
    result = {'id': 'slump-tails-v1', 'protocol': 'research/league_behavior/protocol.json#s2',
              'run_at': datetime.now(timezone.utc).isoformat(), 'rows': len(rows),
              'sources': [p.name for p in files], 'sets': {}}
    for name, seasons in SETS.items():
        s = set(seasons)
        e = [x for x in ev if x['season'] in s]
        control = [x for x in e if x['cls'] == 'control']
        groups = {'slump_normal_minutes': [x for x in e if x['cls'] == 'slump' and x['mins'] == 'normal'],
                  'slump_down_minutes': [x for x in e if x['cls'] == 'slump' and x['mins'] == 'down'],
                  'slump_all': [x for x in e if x['cls'] == 'slump'],
                  'hot_normal_minutes': [x for x in e if x['cls'] == 'hot' and x['mins'] == 'normal'],
                  'hot_all': [x for x in e if x['cls'] == 'hot']}
        out = {'events': {k: len(v) for k, v in groups.items()} | {'control': len(control)},
               'players': len({x['pid'] for x in e})}
        for gname, g in groups.items():
            out[gname] = {key: boot(g, control, key, rng) for key in ('next10', 'next30', 'absence')}
        out['control_absence_rate'] = round(float(np.mean([x['absence'] for x in control if x['absence'] is not None])), 4)
        result['sets'][name] = out
    result['look'] = research_looks.record('slump-tails-v1', 'box-history:2004-2025', reused=True,
                                           note='S2 slump tails; every season was a box-form v1/v2 walk-forward input; 2026 excluded')
    OUT.write_text(json.dumps(result, indent=1)+'\n')
    print(json.dumps(result['sets'], indent=1))


if __name__ == '__main__':
    main()
