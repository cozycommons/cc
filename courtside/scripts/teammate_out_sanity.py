"""Reproduce descriptive look 1. All source DBs are read-only; no collection."""
import argparse
import json
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside import teammate_out as signal


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-data', type=Path, required=True)
    args = parser.parse_args()
    with sqlite3.connect(f'file:{args.source_data}/courtside.sqlite3?mode=ro', uri=True, timeout=30) as db:
        account = signal.fw._account(db)
        if not account:
            raise SystemExit('Exactly one account required')
        history = signal.historical(signal.fw.league_scoring(db, *account),
                                    datetime(2026, 11, 12, tzinfo=timezone.utc), args.source_data)
    result = {'look_count': 1, 'evidence': 'Descriptive, reused outcomes; no promotion', 'eras': {}}
    for name, seasons in [('COVID 2019-20', [2020]), ('COVID 2020-21', [2021]),
                          ('2021-22 onward', range(2022, 2028))]:
        rows = [r for r in history if r['season'] in seasons]
        stars = {(r['star'], r['team'], r['season']): (r['vac_min'], r['vac_fga']) for r in rows}
        result['eras'][name] = {'pairs': len(rows), 'star_team_seasons': len(stars),
            'net_minutes_share': sum(r['dm'] for r in rows)/sum(x[0] for x in stars.values()) if stars else None,
            'net_fga_share': sum(r['ds'] for r in rows)/sum(x[1] for x in stars.values()) if stars else None}
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
