"""luck-neutral-sim-v1 price tables for the league sim (protocol-sim.json).

Row i holds what is known before day i's games, like research.league_sim.projections.Tables.observed_ppg:
'v11' is observed-v1.1 on FPTS (the shipped rule), 'neutral' the same rule on luck-neutral FPTS, 'v1' the
halfway blend without the cold rule (must equal Tables.observed_ppg; checked by the runner). NaN where
observed-v1 falls back to the sim's shrunk value.
"""
from __future__ import annotations

from bisect import bisect_left
from datetime import timedelta

import numpy as np

from . import core


def price_tables(year: int, tables, stats=core.STATS) -> dict[str, np.ndarray]:
    games, _, history, league = core.load(year, stats)
    shape = (len(tables.days), len(tables.players))
    out = {name: np.full(shape, np.nan, dtype=np.float32) for name in ('v1', 'v11', 'neutral')}
    for player, played in games.items():
        j = tables.index.get(player)
        if j is None:
            continue
        days = [g[0] for g in played]
        fp = [g[3] for g in played]
        seen = None
        for i, d in enumerate(tables.days):
            n = bisect_left(days, d)
            if n < core.OBSERVED_MIN:
                continue
            asof = d - timedelta(days=1)
            key = (n, sum(x > asof - timedelta(days=core.OBSERVED_DAYS) for x in days[max(0, n - core.OBSERVED_GAMES):n]))
            if key != seen:
                seen = key
                got = core.read(played[:n], history.get(player), league, asof)
                plain = core.observed(days[:n], fp[:n], asof, cold=False) if got else None
            if got is None:
                continue
            out['v11'][i, j], out['neutral'][i, j], out['v1'][i, j] = got['observed'], got['neutral'], plain
    return out
