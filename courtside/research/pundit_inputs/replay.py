"""pundit-minutes-v1 replay: the live rule rebuilt as of each past morning, scored like its daily scorecard.

Each day at 16:00 UTC (08:00 Pacific) build() sees only calls published and box lines observed by then, learns
its weights from those, and freezes shifts; each non-zero shift is scored on the next SCORE_DAYS days' played
minutes: errors of last 5, the matched baseline and baseline + shift. Reuses the history split (weaker evidence); recorded as a look.

  .venv/bin/python -m research.pundit_inputs.replay --output research/pundit_inputs/results-replay-2026-11-22.json
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

import numpy as np

from research.pundit_inputs import run  # sets the backend path
from courtside import minutes_trend, pundit_minutes as pm, research_looks  # noqa: E402

FIRST = datetime(2026, 10, 28, 16, tzinfo=timezone.utc)


def replay(db, last):
    account = pm._account(db)
    lines = minutes_trend.box_lines(db, *account)
    rows, day = [], FIRST
    while day + timedelta(days=pm.SCORE_DAYS + 1) <= last:
        built = pm.build(db, day)
        rows += pm.score_rows(day.date().isoformat(), day, built.get('players', {}), lines)
        day += timedelta(days=1)
    return rows


def clustered(rows, key, draws=10_000, seed=20261122):
    by = defaultdict(list)
    for r in rows:
        by[r['pid']].append(r[key])
    sums, counts = np.array([sum(v) for v in by.values()]), np.array([len(v) for v in by.values()])
    idx = np.random.default_rng(seed).integers(0, len(by), (draws, len(by)))
    means = sums[idx].sum(1)/counts[idx].sum(1)
    return {'mean': round(float(sums.sum()/counts.sum()), 2),
            'ci95': [round(float(np.percentile(means, q)), 2) for q in (2.5, 97.5)]}


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--db', type=Path, default=Path.home()/'.local/share/courtside/courtside.sqlite3')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args(argv)
    db = pm.snapshot(args.db)
    try:
        last = max(g['observed'] for games in minutes_trend.box_lines(db, *pm._account(db)).values() for g in games)
        stamp = research_looks.record('pundit-minutes-v1 replay', 'pundit-inputs:2027-history', reused=True,
                                      note='Live rule rebuilt as of each past morning; next 4 days of minutes')
        rows = replay(db, last)
    finally:
        db.close()
    for r in rows:
        r['gain'] = r['base'] - r['shifted']
        r['gain_vs_last5'] = r['last5'] - r['shifted']
    result = {'id': 'pundit-minutes-v1 replay', 'look': stamp, 'cutoff': last.isoformat(), **pm.score_summary(rows),
              'gain_ci': clustered(rows, 'gain'), 'gain_vs_last5': clustered(rows, 'gain_vs_last5'),
              'up': {'rows': sum(r['shift'] > 0 for r in rows), **clustered([r for r in rows if r['shift'] > 0], 'gain')},
              'mean_shift': round(sum(r['shift'] for r in rows)/len(rows), 2)}
    text = json.dumps(result, indent=2)
    if args.output:
        args.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
