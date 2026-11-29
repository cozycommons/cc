"""Recalculate today's free-agent fraud blocks with the shadow attribution."""
from argparse import ArgumentParser
from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import signal
import sqlite3

from courtside import fraud_watch, tags, vacated
from courtside.autopilot import FRAUD_BLOCK


def severity(row: vacated.Attribution, day, old: float) -> float:
    """Keep the old flag where coverage is missing. Apply the existing timing curve to borrowed minutes."""
    if row.state == 'unknown':
        return old if row.gain is None or row.gain >= vacated.GAIN else 0
    if row.state in ('rotation', 'ended') or not row.sources:
        return 0
    if row.state == 'spot':
        returns = {s.id: vacated.End(s.return_date, 'played') for s in row.sources if s.return_date}
        if vacated.majority_end(row.sources, returns).date:
            return 0
        timing = 1.0
    else:
        days = (row.ends.date - day).days if row.ends.date else None
        timing = .6 if days is None else 1.0 if days <= 3 else .7 if days <= 7 else .4
    borrowed = row.gain * (1 - row.rotation_share)
    return round(timing * min(1.0, borrowed / 8), 3)


def report(db, now):
    aid, season = fraud_watch._account(db)
    saved = tags._preference(db, f'radar:{aid}:{season}') or {}
    pool = {p['id']: p for p in saved.get('available', [])}
    results = fraud_watch.compute(db, aid, season, now)['players']
    shadow = vacated.Live(db, season, now)
    rows = []
    for pid, p in pool.items():
        if pid not in results:
            continue
        observed = results[pid]
        flags = observed['flags'].copy()
        old = flags.pop('borrowed_role', {}).get('severity', 0)
        row = shadow.evaluate(pid)
        new = severity(row, shadow.day, old)
        if new:
            flags['borrowed_role'] = {'severity': new}
        before, after = observed['fragility'], fraud_watch.fragility(flags)
        rows.append({'name': p['name'], 'status': p.get('injury'), 'state': row.state,
                     'borrowed_before': old, 'borrowed_after': new,
                     'fragility_before': before, 'fragility_after': after,
                     'blocked_before': before >= FRAUD_BLOCK, 'blocked_after': after >= FRAUD_BLOCK})
    return {'as_of': now.isoformat(), 'pool_as_of': saved.get('as_of'), 'pool_size': len(pool),
            'evaluated': len(rows), 'rows': rows}


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--db', type=Path, default=Path.home()/'.local/share/courtside/courtside.sqlite3')
    args = parser.parse_args()
    signal.alarm(25)
    with closing(sqlite3.connect(args.db.resolve().as_uri() + '?mode=ro', uri=True, timeout=2)) as db:
        result = report(db, datetime.now(timezone.utc))
    signal.alarm(0)
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
