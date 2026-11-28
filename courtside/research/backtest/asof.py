"""As-of box-score loader shared by every backtest and the league simulator.

Contract: a decision at timestamp ``ts`` sees only rows whose game date is strictly
before ``ts``'s calendar date. Same-day games are excluded even when they tipped before
``ts`` because the box files carry dates, not reliable final times; this is the
conservative reading. Outcomes after a decision are read through ``Outcomes``, which
is a separate object so a feature path cannot reach them by accident.

Season is the end year of the season containing the game date (August onward is the
next season, except the 2020 bubble restart, August to October 2020, which is 2019-20),
the clean layer's rule in docs/data-inventory.md. The source ``season`` column must agree.
Read-only: parquet through the DuckDB CLI, no database or network access.
"""
from __future__ import annotations

from bisect import bisect_left, bisect_right
import csv
from dataclasses import dataclass
from datetime import date, datetime
import hashlib
import io
from pathlib import Path
import re
import subprocess
from typing import Iterator

import numpy as np

from .harness import SCORING

DEFAULT_ROOT = Path.home()/'.local/share/courtside/nba-stats/dataverse'


def season_of(day: date) -> int:
    if day.year == 2020 and 8 <= day.month <= 10:
        return 2020
    return day.year + (day.month >= 8)


def _snapshot_date(path: Path) -> str:
    """Snapshot label after '@' ('study-2026-11-12', '2026-11-08-07-32-32-EST') as a sortable date."""
    found = re.search(r'(\d{4}-\d{2}-\d{2})', path.name.split('@', 1)[-1])
    if not found:
        raise ValueError(f'Unparseable snapshot label: {path.name}')
    return found.group(1)


def source_files(root: Path, first: int, last: int) -> list[Path]:
    """Newest snapshot per file label by its parsed date, never by lexical name order."""
    chosen = []
    for label in range(first, last+2):  # A label can hold the previous season's rows.
        files = sorted(root.glob(f'player_box_{label}@*.parquet'), key=lambda p: (_snapshot_date(p), p.name))
        if files:
            if len(files) > 1 and _snapshot_date(files[-1]) == _snapshot_date(files[-2]):
                raise ValueError(f'Two snapshots share a date for label {label}')
            chosen.append(files[-1])
    return chosen


def read_boxes(files: list[Path], first: int, last: int) -> list[dict]:
    """Played regular-season rows, exact duplicates across files removed, season by game date."""
    listing = ','.join("'" + str(p).replace("'", "''") + "'" for p in files)
    score = '+'.join(f'({w}*{k})' for k, w in SCORING.items())
    complete = ' AND '.join(f'{k} IS NOT NULL' for k in SCORING)
    sql = f"""SELECT DISTINCT athlete_id pid, game_id, team_id team, season src_season,
      cast(game_date AS varchar) "day", minutes, ({score}) fpts
      FROM read_parquet([{listing}]) WHERE season_type=2 AND team_id BETWEEN 1 AND 30
      AND athlete_id IS NOT NULL AND minutes>0 AND {complete}
      ORDER BY pid, "day", game_id"""
    out = subprocess.run(['duckdb', '-no-agent', '-csv', '-c', sql], check=True, capture_output=True, text=True).stdout
    rows, seen = [], set()
    for r in csv.DictReader(io.StringIO(out)):
        day = date.fromisoformat(r['day'])
        season = season_of(day)
        if season != int(r['src_season']):
            raise ValueError(f'Season label disagrees with game date: {r}')
        if not first <= season <= last:
            continue
        key = int(r['pid']), int(r['game_id'])
        if key in seen:
            raise ValueError(f'Conflicting duplicate player/game {key}')
        seen.add(key)
        rows.append({'pid': key[0], 'game_id': key[1], 'team': int(r['team']), 'season': season,
                     'd': day.toordinal(), 'minutes': float(r['minutes']), 'fpts': float(r['fpts'])})
    return rows


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _ordinal(ts: date | datetime | int) -> int:
    if isinstance(ts, int):
        return ts
    if isinstance(ts, datetime):
        ts = ts.date()
    return ts.toordinal()


@dataclass(frozen=True)
class History:
    """One player's played games strictly before a decision, oldest first."""
    days: np.ndarray
    fpts: np.ndarray
    minutes: np.ndarray
    teams: np.ndarray
    seasons: np.ndarray


class AsOf:
    """Feature access only. Every method takes the decision timestamp and cuts before its date."""

    def __init__(self, rows: list[dict]):
        rows = sorted(rows, key=lambda r: (r['d'], r['pid'], r['game_id']))
        self._days = [r['d'] for r in rows]
        self._rows = rows
        by_player: dict[int, list[dict]] = {}
        team_days: dict[int, set[int]] = {}
        for r in rows:
            by_player.setdefault(r['pid'], []).append(r)
            team_days.setdefault(r['team'], set()).add(r['d'])
        self._players = {pid: History(*(np.array([g[k] for g in gs]) for k in ('d', 'fpts', 'minutes', 'team', 'season')))
                         for pid, gs in by_player.items()}
        self._team_days = {t: np.array(sorted(ds)) for t, ds in team_days.items()}
        self._team_rows: dict[int, list[dict]] = {}
        for r in rows:
            self._team_rows.setdefault(r['team'], []).append(r)
        self._team_row_days = {t: [r['d'] for r in rs] for t, rs in self._team_rows.items()}

    def rows_before(self, ts: date | datetime | int) -> list[dict]:
        cut = bisect_left(self._days, _ordinal(ts))
        return [dict(r) for r in self._rows[:cut]]

    def players(self) -> Iterator[int]:
        return iter(self._players)

    def history(self, pid: int, ts: date | datetime | int) -> History:
        h = self._players[pid]
        j = int(np.searchsorted(h.days, _ordinal(ts), side='left'))
        return History(h.days[:j], h.fpts[:j], h.minutes[:j], h.teams[:j], h.seasons[:j])

    def team_rows_before(self, team: int, start: int, ts: date | datetime | int) -> list[dict]:
        """Every player's rows for team dated in [start, ts)."""
        days = self._team_row_days.get(team, [])
        return [dict(r) for r in self._team_rows.get(team, [])[bisect_left(days, start):bisect_left(days, _ordinal(ts))]]

    def team_games_before(self, team: int, start: int, ts: date | datetime | int) -> int:
        """Games team played on dates in [start, ts)."""
        days = self._team_days.get(team, np.array([], dtype=int))
        return int(np.searchsorted(days, _ordinal(ts), side='left') - np.searchsorted(days, start, side='left'))


class Outcomes:
    """Realized results after a decision. Never pass this object to a rule or a ranking."""

    def __init__(self, rows: list[dict]):
        self._by_player: dict[int, list[dict]] = {}
        team_days: dict[int, set[int]] = {}
        for r in sorted(rows, key=lambda r: (r['d'], r['game_id'])):
            self._by_player.setdefault(r['pid'], []).append(r)
            team_days.setdefault(r['team'], set()).add(r['d'])
        self._days = {pid: [g['d'] for g in gs] for pid, gs in self._by_player.items()}
        self._team_days = {t: sorted(ds) for t, ds in team_days.items()}

    def games(self, pid: int, start: int, end: int) -> list[dict]:
        """Player's played games with start <= date <= end."""
        days = self._days.get(pid, [])
        return self._by_player.get(pid, [])[bisect_left(days, start):bisect_right(days, end)]

    def team_days(self, team: int, start: int, end: int) -> list[int]:
        days = self._team_days.get(team, [])
        return days[bisect_left(days, start):bisect_right(days, end)]


def load(root: Path = DEFAULT_ROOT, first: int = 1999, last: int = 2026) -> tuple[list[dict], list[dict]]:
    """Rows plus a source inventory (file name and SHA-256) for the ledger."""
    files = source_files(root, first, last)
    return read_boxes(files, first, last), [{'source': p.name, 'sha256': sha256(p)} for p in files]
