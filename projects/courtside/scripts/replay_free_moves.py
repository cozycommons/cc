"""Read-only evidence audit. Never reconstruct missing historical state as known."""
import json
import sqlite3
from pathlib import Path


def main():
    path = Path.home() / '.local/share/courtside/courtside.sqlite3'
    db = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
    for day, phase in [('2026-11-06','Johnson, IR occupied'), ('2026-11-07','Johnson, IR occupied'),
                       ('2026-11-08','empty starts'), ('2026-11-09','morning empty starts'),
                       ('2026-11-09','Zion, open IR')]:
        counts = {table: db.execute(f'SELECT count(*) FROM {table} WHERE scoring_date=?', (day,)).fetchone()[0]
                  for table in ('add_path_plans','free_agent_snapshots','season_replays')}
        print(json.dumps({'date': day, 'incident': phase, 'archives': counts, 'recovered_starts': None,
                          'recovered_points': None, 'reason': 'Full historical Radar card/lock/corrected-value inputs not retained.'}))
    db.close()


if __name__ == '__main__':
    main()
