"""A tiny synthetic season for tests: known true per-game values, no files read."""
from __future__ import annotations

from datetime import date, timedelta

import numpy as np

from .data import BoxRow, Season

POSITIONS = ('PG', 'SG', 'SF', 'PF', 'C', 'G', 'F')


def synthetic_season(seed: int = 0, nba_teams: int = 20, per_team: int = 14, weeks: int = 10,
                     year: int = 2030) -> Season:
    rng = np.random.default_rng(seed)
    players = list(range(1, nba_teams * per_team + 1))
    true = {p: float(rng.gamma(4.0, 6.0)) for p in players}
    avail = {p: float(rng.uniform(0.55, 0.98)) for p in players}
    team = {p: (p - 1) % nba_teams + 1 for p in players}

    def season_rows(y: int, start: date, n_weeks: int, drift: float) -> list[BoxRow]:
        rows = []
        for i in range(n_weeks * 7):
            d = start + timedelta(days=i)
            if d.weekday() == 3:   # one rest day a week
                continue
            order = rng.permutation(nba_teams) + 1
            playing = set(int(x) for x in order[: nba_teams // 2]) if i % 2 else set(int(x) for x in order[nba_teams // 2:])
            for p in players:
                if team[p] not in playing:
                    continue
                played = bool(rng.random() < avail[p])
                mean = true[p] * drift
                fpts = float(rng.normal(mean, 0.4 * mean)) if played else 0.0
                # Minutes follow the night's production (no extra draw, so earlier tests' draws are unchanged).
                rows.append(BoxRow(d, p, team[p], played, fpts, min(48.0, max(1.0, 0.8 * fpts)) if played else 0.0))
        return rows

    history = {year - k: season_rows(year - k, date(year - k - 1, 10, 20), 20, float(rng.uniform(0.85, 1.15)))
               for k in (1, 2, 3)}
    current = season_rows(year, date(year - 1, 10, 22), weeks, 1.0)
    positions = {p: POSITIONS[p % len(POSITIONS)] for p in players}
    ages = {p: float(rng.uniform(20, 35)) for p in players}
    return Season(year, current, history, positions, ages, {p: f'P{p}' for p in players})
