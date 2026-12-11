"""Build role-v1.1's packaged prior: each player's last-season minutes and start share.

  .venv/bin/python -I scripts/role_prior.py [--season 2026]

Reads the newest SportsDataverse player_box parquet for the season (end-year label, 2026 = 2025-26)
through the DuckDB CLI, regular season, played rows only, and writes backend/courtside/role_prior.json:
{athlete id: [minutes per played game, played games, start share]} for players with 10+ games. The
live module (courtside/role.py) only reads that file; runtime never opens parquet.
"""
from __future__ import annotations

import argparse
import csv
import io
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from research.backtest import asof  # noqa: E402

OUT = ROOT/'backend/courtside/role_prior.json'
MIN_GAMES = 10


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--season', type=int, default=2026)
    args = parser.parse_args()
    files = [p for p in asof.source_files(asof.DEFAULT_ROOT, args.season, args.season)
             if p.name.startswith(f'player_box_{args.season}@')]
    if not files:
        raise SystemExit(f'No player_box parquet for {args.season}')
    listing = "'" + str(files[0]).replace("'", "''") + "'"
    sql = f"""SELECT athlete_id pid, count(DISTINCT game_id) games, avg(minutes) mpg,
      avg(CASE WHEN coalesce(starter, false) THEN 1.0 ELSE 0.0 END) start_share
      FROM read_parquet([{listing}]) WHERE season_type=2 AND team_id BETWEEN 1 AND 30
      AND athlete_id IS NOT NULL AND minutes>0 GROUP BY athlete_id HAVING count(DISTINCT game_id)>={MIN_GAMES}
      ORDER BY athlete_id"""
    out = subprocess.run(['duckdb', '-no-agent', '-csv', '-c', sql], check=True, capture_output=True, text=True).stdout
    players = {r['pid']: [round(float(r["mpg"]), 1), int(r['games']), round(float(r['start_share']), 2)]
               for r in csv.DictReader(io.StringIO(out))}
    OUT.write_text(json.dumps({'version': 'role-prior-v1', 'season': args.season, 'source': files[0].name,
                               'fields': ['minutes', 'games', 'start_share'], 'players': players},
                              separators=(',', ':'), sort_keys=True) + '\n')
    print(f'{len(players)} players -> {OUT.relative_to(ROOT)}')


if __name__ == '__main__':
    main()
