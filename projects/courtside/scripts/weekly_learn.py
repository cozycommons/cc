#!/usr/bin/env python3
"""Monday private fit, after locally archived finals for Sunday's matchup.

No network, source DB mode=ro, no automatic promotion. A completion heartbeat
is the only write to the main store, performed through the existing CLI.
"""
import json
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

# Same isolated-script bootstrapping as the existing nightly report.
REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO/'backend'))
from courtside import learned
from courtside.backtest import read_only_db


def ended_matchup(source, sunday):
    for aid, season, mid, raw in source.execute('SELECT account_id,season,matchup_id,payload FROM simulation_replays'):
        r = json.loads(raw)
        if r.get('through') != sunday:
            continue
        if source.execute('SELECT 1 FROM simulation_outcomes WHERE account_id=? AND season=? AND matchup_id=?', (aid, season, mid)).fetchone():
            return True
    return False


def main():
    stamp = datetime.now(timezone.utc)
    pacific = stamp.astimezone(ZoneInfo('America/Los_Angeles')).date()
    sunday = (pacific-timedelta(days=pacific.weekday()+1)).isoformat()
    with read_only_db() as source:
        if not ended_matchup(source, sunday):
            print('Skipped: Sunday matchup finals not archived locally')
            return 1
    result = subprocess.run([sys.executable, '-m', 'courtside', 'learn', '--save'],
                            cwd=REPO, capture_output=True, text=True)
    if result.returncode:
        print('Private learning failed; no completion heartbeat')
        return result.returncode
    report = json.loads(result.stdout)
    destination = learned.root()/'reports'/'learned'
    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = destination/(report['version']+'.json')
    with path.open('x') as handle:
        handle.write(json.dumps(report, indent=2)+'\n')
    path.chmod(0o600)
    completed = subprocess.run([sys.executable, '-m', 'courtside', 'heartbeat', 'weekly-learn'], cwd=REPO)
    print('Saved private challenger: '+report['version'])
    return completed.returncode


if __name__ == '__main__':
    raise SystemExit(main())
