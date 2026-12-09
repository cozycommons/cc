"""stream-since-v1 inputs (protocol-stream-since.json): when each player joined his current club, and the
official injury report's Out listings, as per-day tables the sim's stream-worth guard can skip games with."""
from __future__ import annotations

from collections import defaultdict
from datetime import date
from pathlib import Path

import numpy as np

from .data import Season, _query, _quote
from .projections import Tables

NEVER = np.iinfo(np.int64).max


def joined(season: Season, t: Tables) -> np.ndarray:
    """[day, player] day index of his first box listing with the club he is on that day (the sim's club: his next
    listing on or after the day, else his last), NEVER when he has none. Callers only trust a listing before today."""
    day_ix = {d: i for i, d in enumerate(t.days)}
    rows = defaultdict(list)
    for r in season.rows:
        rows[r.player].append(r)
    first = np.full((len(t.days), len(t.players)), NEVER, dtype=np.int64)
    for p, mine in rows.items():
        mine.sort(key=lambda r: r.day)
        start: dict[int, int] = {}
        for r in mine:
            start.setdefault(r.team, day_ix[r.day])
        j, k = t.index[p], 0
        for i in range(len(t.days)):
            while k < len(mine) - 1 and day_ix[mine[k].day] < i:
                k += 1
            first[i, j] = start[mine[k].team]
    return first


def report_out(stats: Path, year: int, t: Tables) -> np.ndarray:
    """[day, player]: the official injury report listed him Out for that game date (status Out intervals, ESPN ids
    through the clean layer's exact-name map; unmapped players have no rows)."""
    sql = f"""SELECT m.espn_athlete_id AS player, i.first_game_date AS lo, i.last_game_date AS hi
      FROM read_parquet({_quote(stats / 'clean' / 'injury_intervals' / f'season={year}' / '*.parquet')}) i
      JOIN read_parquet({_quote(stats / 'clean' / 'maps' / 'players.parquet')}) m ON m.nba_person_id = i.person_id
      WHERE i.status = 'Out' AND i.first_game_date IS NOT NULL AND i.last_game_date IS NOT NULL"""
    days = np.array([d.toordinal() for d in t.days])
    out = np.zeros((len(t.days), len(t.players)), dtype=bool)
    for r in _query(sql):
        j = t.index.get(int(r['player']))
        if j is None:
            continue
        lo, hi = date.fromisoformat(r['lo']).toordinal(), date.fromisoformat(r['hi']).toordinal()
        out[(days >= lo) & (days <= hi), j] = True
    return out
