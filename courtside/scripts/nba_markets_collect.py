#!/usr/bin/env python3
"""Bounded historical ESPN lines collection, using downloaded schedule parquet files.

Research store only. Run repeatedly to resume; 404 is recorded as absent, any other
source error stops. Lines only: ESPN's props endpoint returned 404 for all 57 finished
games tried on 2026-11-12, so asking for props spends an ESPN read per game for nothing.
Live pregame props come from `stats lines`. Requires DuckDB CLI. No credentials, no application DB.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from espn.espn_client import EspnError
from espn.reads import public_json
from nbastats import parse
from nbastats.pull import ESPN
from nbastats.store import StatsStore, path


def collect(events, store, *, fetch, now, pause, limit):
    result = {'events': 0, 'lines': 0, 'absent': 0}
    endpoint = 'historical-lines'
    for event in events:
        eid = str(event['id'])
        if store.done('espn', eid, endpoint):
            continue
        if result['events'] >= limit:
            break
        result['events'] += 1
        pause(1)
        captured = now().isoformat()
        try:
            payload = fetch(ESPN + 'summary?event=' + eid, endpoint='stats-summary')
        except EspnError as error:
            if error.status != 404:
                store.error('espn', eid, endpoint, captured, str(error))
                return {**result, 'status': 'stopped', 'reason': str(error)}
            store.save('espn', eid, endpoint, {'status': 404}, captured, {})
            result['absent'] += 1
            continue
        stamp = now()
        rows = parse.lines(payload.get('pickcenter'), event_id=eid, state='post',
                           start=event['date'], captured_at=stamp)
        store.save('espn', eid, endpoint, payload, stamp.isoformat(), {'lines': rows})
        result['lines'] += len(rows)
    return {**result, 'status': 'bounded_batch'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--max-events', type=int, default=100)
    parser.add_argument('--season', type=int, required=True, help='season end year')
    args = parser.parse_args()
    root = path().parent
    files = list((root / 'archive/espn_nba_schedules').rglob(f'*-nba_schedule_{args.season}.parquet'))
    if not files:
        raise ValueError('download that schedule season with nba_archive_collect.py first')
    # Source path is supplied to SQL as a string literal, never shell code.
    literal = str(files[-1]).replace("'", "''")
    query = f"SELECT DISTINCT id,date FROM read_parquet('{literal}') WHERE status_type_completed ORDER BY date,id"
    events = json.loads(subprocess.check_output(['duckdb', '-json', '-c', query]))
    store = StatsStore()
    try:
        print(json.dumps(collect(events, store, fetch=public_json, now=lambda: datetime.now(timezone.utc),
                                 pause=time.sleep, limit=args.max_events)))
    finally:
        store.close()


if __name__ == '__main__':
    main()
