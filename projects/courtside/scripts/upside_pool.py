"""Build upside-v1's packaged analog pool from public box scores.

  .venv/bin/python scripts/upside_pool.py

Reads the SportsDataverse player_box parquet (labels 1999-2026) through research/backtest/asof, runs the
study's own anchor and eligibility rules (research/upside/run.build) and writes backend/courtside/upside_pool.json:
the scored player-season rows, each athlete's first season, and each athlete's last-season line. The live module
(courtside/upside.py) only reads that file; runtime never opens parquet.
"""
from __future__ import annotations

import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT/'backend')]
from research.backtest import asof  # noqa: E402
from research.upside.run import LAST, LOAD_FIRST, build  # noqa: E402
from courtside import upside  # noqa: E402

OUT = ROOT/'backend/courtside/upside_pool.json'
KEEP = ('season', 'g', 'base', 'trend', 'rate', 'year', 'group', 'prior', 'gap', 'ros')


def _round(v):
    return round(v, 3) if isinstance(v, float) else v


def main() -> None:
    rows, sources = asof.load(first=LOAD_FIRST, last=LAST)
    pool, _ = build(rows)
    first: dict[int, int] = {}
    last: dict[int, list[float]] = {}
    for r in rows:
        first[r['pid']] = min(first.get(r['pid'], r['season']), r['season'])
        if r['season'] == LAST:
            last.setdefault(r['pid'], []).append(r['fpts'])
    doc = {'version': 'upside-v1', 'last_season': LAST, 'sources': sources,
           'pool': [{k: _round(r[k]) for k in KEEP} for r in pool],
           'first_season': {str(pid): s for pid, s in sorted(first.items())},
           'last_line': {str(pid): [round(m, 3), n] for pid, fp in sorted(last.items())
                         for m, n in [upside.season_line(fp)]}}
    OUT.write_text(json.dumps(doc, separators=(',', ':')) + '\n')
    print(f"{OUT.name}: {len(doc['pool'])} pool rows, {len(first)} athletes, {OUT.stat().st_size//1024} KB")


if __name__ == '__main__':
    main()
