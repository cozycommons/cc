"""pundit-minutes-core gate replay: does the shift improve the core model's own pregame minutes?

Each morning (16:00 UTC) the live rule is rebuilt from what was known then; every minutes-trend-v1 pregame freeze
(minutes_trend_forecasts) for a shifted player captured that day and played is scored: |actual - minutes_pred| vs
|actual - (minutes_pred + shift capped at CORE_CAP)|. Reuses the history split (weaker evidence); recorded as a look.

  .venv/bin/python -m research.pundit_inputs.core_replay --output research/pundit_inputs/results-core-replay-2026-11-22.json
"""
from __future__ import annotations

import argparse
from datetime import timedelta
import json
from pathlib import Path

from research.pundit_inputs import run  # sets the backend path
from research.pundit_inputs.replay import clustered
from courtside import minutes_trend, pundit_minutes as pm, research_looks  # noqa: E402


def snapshot(path):
    db = pm.snapshot(path)
    import sqlite3
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=5)
    try:
        ddl = src.execute("SELECT sql FROM sqlite_master WHERE name='minutes_trend_forecasts'").fetchone()[0]
        rows = src.execute('SELECT * FROM minutes_trend_forecasts').fetchall()
    finally:
        src.close()
    db.execute(ddl)
    db.executemany(f"INSERT INTO minutes_trend_forecasts VALUES({','.join('?'*len(rows[0]))})", rows)
    return db


def rows_for(db, lines, built_by_day):
    out = []
    for pid, event, captured, raw in db.execute('SELECT player_id,event_id,captured_at,payload FROM minutes_trend_forecasts'):
        f = json.loads(raw)
        shifts = built_by_day.get(minutes_trend.utc(captured).date())
        p = (shifts or {}).get(str(pid))
        if not p or not p.get('shift') or f.get('minutes_pred') is None:
            continue
        game = next((g for g in lines.get(pid, []) if g['event_id'] == event), None)
        if not game or game['dnp'] or game['minutes'] <= 0:
            continue
        shift = max(-pm.CORE_CAP, min(pm.CORE_CAP, p['shift']))
        base, actual = f['minutes_pred'], game['minutes']
        out.append({'pid': pid, 'day': f['day'], 'shift': shift, 'signed': actual - base,
                    'gain': abs(actual - base) - abs(actual - base - shift)})
    return out


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--db', type=Path, default=Path.home()/'.local/share/courtside/courtside.sqlite3')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args(argv)
    db = snapshot(args.db)
    try:
        lines = minutes_trend.box_lines(db, *pm._account(db))
        days = sorted({minutes_trend.utc(c).date() for (c,) in db.execute('SELECT captured_at FROM minutes_trend_forecasts')})
        stamp = research_looks.record('pundit-minutes-core replay', 'pundit-inputs:2027-history', reused=True,
                                      note='Shift on minutes-trend pregame minutes_pred, rule rebuilt each morning')
        built = {}
        for d in days:
            at = minutes_trend.utc(f'{d.isoformat()}T16:00:00+00:00')
            built[d] = pm.build(db, at).get('players', {})
        rows = rows_for(db, lines, built)
    finally:
        db.close()
    result = {'id': 'pundit-minutes-core replay', 'look': stamp, 'rows': len(rows), 'players': len({r['pid'] for r in rows}),
              'days': len({r['day'] for r in rows}), 'gain': clustered(rows, 'gain'),
              'actual_minus_core_in_shift_direction': clustered(
                  [{**r, 'signed': r['signed'] * (1 if r['shift'] > 0 else -1)} for r in rows], 'signed'),
              'mean_shift': round(sum(r['shift'] for r in rows)/len(rows), 2) if rows else None}
    text = json.dumps(result, indent=2)
    if args.output:
        args.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
