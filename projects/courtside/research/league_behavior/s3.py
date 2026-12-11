"""star-calibration-v1: ESPN projections vs autopilot's corrected values for stars, per played game.

Protocol: research/league_behavior/protocol.json#s3. Read-only SQLite (mode=ro), no network.
Run: .venv/bin/python -m research.league_behavior.s3  (from the repo root)
"""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import sys

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import fraud_watch, minutes_trend, research_looks  # noqa: E402

DB = Path.home()/'.local/share/courtside/courtside.sqlite3'
OUT = Path(__file__).with_name('s3-results.json')
STAR, DRAWS, SEED = 30.0, 2000, 20261112
NAMED = {6606: 'Damian Lillard', 4432158: 'Evan Mobley'}


def connect():
    db = sqlite3.connect(f'file:{DB}?mode=ro', uri=True, timeout=10)
    db.execute('PRAGMA query_only=1')
    return db


def boot(rows, fn, rng):
    pids = sorted({r['pid'] for r in rows})
    by = defaultdict(list)
    for r in rows:
        by[r['pid']].append(r)
    point = fn(rows)
    draws = [fn([r for p in rng.choice(pids, len(pids)) for r in by[p]]) for _ in range(DRAWS)]
    lo, hi = np.percentile(draws, [2.5, 97.5])
    return {'est': round(float(point), 3), 'lo': round(float(lo), 3), 'hi': round(float(hi), 3)}


def main():
    db = connect()
    aid, season = db.execute('SELECT id,season FROM accounts').fetchone()
    lines = minutes_trend.box_lines(db, aid, season)
    fallback = fraud_watch.league_scoring(db, aid, season)
    played = {}
    for pid, gs in lines.items():
        for g in gs:
            if not g['dnp'] and g['minutes'] > 0:
                played[(pid, g['day'])] = g
    mt = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM minutes_trend_forecasts WHERE account_id=? AND season=?', (aid, season)):
        r = json.loads(raw)
        if r.get('captured_at', '') < r.get('tipoff', '') and isinstance(r.get('mean_if_play'), (int, float)):
            key = (pid, r['day'])
            if key not in mt or r['captured_at'] < mt[key]['captured_at']:
                mt[key] = r
    rows = []
    for (pid, day), c in minutes_trend.captures(db, aid, season).items():
        g = played.get((pid, day))
        if g is None or c['baseline'] < STAR:
            continue
        actual = minutes_trend.points(g['stats'], c['scoring'] or fallback)
        if actual is None:
            continue
        m = mt.get((pid, str(day)))
        rows.append({'pid': pid, 'day': str(day), 'espn': c['baseline'], 'actual': actual, 'fa': c['fa'],
                     'auto': m['mean_if_play'] if m else None, 'espn_shrunk': m['baseline_if_play'] if m else None,
                     'shrink': m.get('shrink') if m else None})
    rng = np.random.default_rng(SEED)
    paired = [r for r in rows if r['auto'] is not None]
    bias = lambda k: (lambda rs: np.mean([r[k]-r['actual'] for r in rs]))  # noqa: E731
    mae = lambda k: (lambda rs: np.mean([abs(r[k]-r['actual']) for r in rs]))  # noqa: E731
    gap = lambda a, b: (lambda rs: np.mean([abs(r[a]-r['actual'])-abs(r[b]-r['actual']) for r in rs]))  # noqa: E731
    result = {'id': 'star-calibration-v1', 'protocol': 'research/league_behavior/protocol.json#s3',
              'run_at': datetime.now(timezone.utc).isoformat(),
              'all_espn': {'rows': len(rows), 'players': len({r['pid'] for r in rows}),
                           'first_day': min(r['day'] for r in rows), 'last_day': max(r['day'] for r in rows),
                           'mean_actual': round(float(np.mean([r['actual'] for r in rows])), 2),
                           'bias_espn': boot(rows, bias('espn'), rng), 'mae_espn': boot(rows, mae('espn'), rng)},
              'paired': {'rows': len(paired), 'players': len({r['pid'] for r in paired}),
                         'first_day': min(r['day'] for r in paired), 'last_day': max(r['day'] for r in paired),
                         'mean_actual': round(float(np.mean([r['actual'] for r in paired])), 2),
                         'mean_shrink': round(float(np.mean([r['shrink'] for r in paired])), 3),
                         **{f'bias_{k}': boot(paired, bias(k), rng) for k in ('espn', 'espn_shrunk', 'auto')},
                         **{f'mae_{k}': boot(paired, mae(k), rng) for k in ('espn', 'espn_shrunk', 'auto')},
                         'mae_auto_minus_espn': boot(paired, gap('auto', 'espn'), rng),
                         'mae_auto_minus_espn_shrunk': boot(paired, gap('auto', 'espn_shrunk'), rng)},
              'named': {}}
    for pid, name in NAMED.items():
        mine = [r for r in rows if r['pid'] == pid]
        result['named'][name] = {'games': len(mine), 'rows': [{k: (round(v, 2) if isinstance(v, float) else v) for k, v in r.items()
                                                               if k in ('day', 'espn', 'auto', 'actual')} for r in mine]}
    result['look'] = research_looks.record('star-calibration-v1', 'star-calibration:2027-pregame-captures', reused=True,
                                           note='S3; outcomes shared with the minutes-trend-v1 gate and trade-value-v1 final split')
    OUT.write_text(json.dumps(result, indent=1)+'\n')
    print(json.dumps({k: v for k, v in result.items() if k != 'named'}, indent=1))
    for name, v in result['named'].items():
        print(name, v['games'], [(r['day'], r['espn'], r['auto'], r['actual']) for r in v['rows']])


if __name__ == '__main__':
    main()
