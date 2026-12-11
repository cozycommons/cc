"""Build luck-neutral-v1's packaged skill history: each player's makes and attempts by shot kind.

  .venv/bin/python -I scripts/luck_prior.py [--season 2027]

Reads the research store's regular-season boxes for the two seasons before `--season` (end-year label,
2027 = 2026-27) through research.luck.core.load, the loader luck-neutral-v1 was scored with, and writes
backend/courtside/luck_prior.json: {season, league: {two, three, ft} (the previous season's league rates),
players: {ESPN athlete id: [2PM, 2PA, 3PM, 3PA, FTM, FTA]}}. The live module (courtside/luck.py) only reads
that file; runtime never opens parquet.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from research.luck import core  # noqa: E402

OUT = ROOT/'backend/courtside/luck_prior.json'


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--season', type=int, default=2027)
    args = parser.parse_args()
    _, _, history, league = core.load(args.season)
    players = {str(pid): [int(v) for v in totals] for pid, totals in sorted(history.items()) if totals[1] + totals[3] + totals[5]}
    OUT.write_text(json.dumps({'version': 'luck-neutral-v1', 'season': args.season, 'seasons': core.HISTORY_SEASONS,
                               'league': {k: round(v, 5) for k, v in league.items()}, 'players': players},
                              separators=(',', ':')) + '\n')
    print(f'{len(players)} players, league {league} -> {OUT}')


if __name__ == '__main__':
    main()
