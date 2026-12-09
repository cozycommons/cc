"""Read-only box-score loading and the as-of view the simulator decides from.

`AsOf` has the same contract as the as-of loader planned for research/backtest: a decision at
time t sees only rows whose game date is strictly before t. The two should be merged once that
loader lands; this copy exists so the two studies could be built at the same time.

The DuckDB CLI reads parquet (as research/backtest and nbastats.clean do). Nothing here writes
under the stats directory.
"""
from __future__ import annotations

import csv
import io
import subprocess
from bisect import bisect_left
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Iterable, Sequence

from .rules import SCORING

CLEAN_FIRST_SEASON = 2020  # clean/box covers 2020 onward ("No completed game missing")


@dataclass(frozen=True, slots=True)
class BoxRow:
    day: date
    player: int
    team: int
    played: bool   # minutes > 0 and complete scoring fields
    fpts: float    # 0 when not played
    minutes: float = 0.0   # 0 when not played (andre-policies-v1 reads it; league-sim-v1 never does)


class AsOf:
    """Rows strictly before a decision time."""

    def __init__(self, rows: Iterable[BoxRow]):
        self._rows = sorted(rows, key=lambda r: (r.day, r.player))
        self._days = [r.day for r in self._rows]

    def before(self, t: date) -> Sequence[BoxRow]:
        return self._rows[:bisect_left(self._days, t)]

    def between(self, start: date | None, t: date) -> Sequence[BoxRow]:
        """Rows with start <= day < t; still never at or after t."""
        lo = 0 if start is None else bisect_left(self._days, start)
        return self._rows[lo:bisect_left(self._days, t)]


@dataclass
class Season:
    year: int                                   # end year: 2026 is 2025-26
    rows: list[BoxRow]                          # regular season, DNP rows included
    history: dict[int, list[BoxRow]]            # earlier seasons by end year
    positions: dict[int, str] = field(default_factory=dict)
    ages: dict[int, float] = field(default_factory=dict)   # age during this season, if known
    names: dict[int, str] = field(default_factory=dict)

    @property
    def pool(self) -> frozenset[int]:
        """Players on an NBA roster this season (they appear in a box score, played or not).

        This is the simulator's one deliberate read of the season ahead of the clock: it uses
        roster membership, never production. See docs/league-sim.md, "Known limits"."""
        return frozenset(r.player for r in self.rows)


def _season_sql(day: str) -> str:
    """End year of the season containing the date; the 2020 bubble (Aug-Oct 2020) stays 2020."""
    return (f"CASE WHEN {day} BETWEEN DATE '2020-08-01' AND DATE '2020-10-31' THEN 2020 "
            f"WHEN month({day}) >= 8 THEN year({day}) + 1 ELSE year({day}) END")


def _query(sql: str) -> list[dict[str, str]]:
    run = subprocess.run(['duckdb', '-no-agent', '-csv', '-c', sql], capture_output=True, text=True)
    if run.returncode:
        raise RuntimeError(run.stderr.strip())
    return list(csv.DictReader(io.StringIO(run.stdout)))


def _quote(path: Path | str) -> str:
    return "'" + str(path).replace("'", "''") + "'"


def _latest_raw(stats: Path, stem: str, labels: Iterable[int]) -> list[Path]:
    paths = []
    for label in labels:
        found = sorted((stats / 'dataverse').glob(f'{stem}_{label}@*.parquet'))
        if found:
            paths.append(found[-1])
    return paths


def _fpts_sql(prefix: str, names: dict[str, str]) -> tuple[str, str]:
    score = ' + '.join(f'({w} * {prefix}{names[k]})' for k, w in SCORING.items())
    complete = ' AND '.join(f'{prefix}{names[k]} IS NOT NULL' for k in SCORING)
    return score, complete


CLEAN_NAMES = {k: k for k in SCORING}
RAW_NAMES = {'pts': 'points', 'reb': 'rebounds', 'ast': 'assists', 'stl': 'steals', 'blk': 'blocks',
             'tov': 'turnovers', 'fgm': 'field_goals_made', 'fga': 'field_goals_attempted',
             'ftm': 'free_throws_made', 'fta': 'free_throws_attempted',
             'fg3m': 'three_point_field_goals_made'}


def _rows_sql(stats: Path, year: int) -> str:
    if year >= CLEAN_FIRST_SEASON:
        score, complete = _fpts_sql('', CLEAN_NAMES)
        return f"""SELECT {year} AS season, game_date AS day, espn_athlete_id AS player,
            espn_team_id AS team, player_name AS name,
            (NOT coalesce(did_not_play, false) AND coalesce(minutes, 0) > 0 AND {complete}) AS played,
            coalesce({score}, 0) AS fpts, coalesce(minutes, 0) AS minutes
          FROM read_parquet({_quote(stats / 'clean' / 'box' / f'season={year}' / '*.parquet')})
          WHERE season_type = 2 AND team_id IS NOT NULL AND espn_athlete_id IS NOT NULL"""
    # Raw files mix seasons: assign season by game date and keep one row per player and game.
    paths = _latest_raw(stats, 'player_box', range(year - 1, year + 2))
    score, complete = _fpts_sql('', RAW_NAMES)
    files = '[' + ', '.join(_quote(p) for p in paths) + ']'
    return f"""SELECT {year} AS season, day, player, team, name, played, fpts, minutes FROM (
          SELECT game_date AS day, athlete_id AS player, team_id AS team,
            athlete_display_name AS name,
            (NOT coalesce(did_not_play, false) AND coalesce(minutes, 0) > 0 AND {complete}) AS played,
            coalesce({score}, 0) AS fpts, coalesce(try_cast(minutes AS DOUBLE), 0) AS minutes,
            row_number() OVER (PARTITION BY athlete_id, game_id ORDER BY filename DESC) AS k
          FROM read_parquet({files}, union_by_name = true, filename = true)
          WHERE season_type = 2 AND team_id BETWEEN 1 AND 30 AND athlete_id IS NOT NULL
            AND {_season_sql('game_date')} = {year}) WHERE k = 1"""


def load_rows(stats: Path, years: Iterable[int]) -> tuple[dict[int, list[BoxRow]], dict[int, str]]:
    years = sorted(set(years))
    sql = ' UNION ALL '.join(_rows_sql(stats, y) for y in years)
    by_season: dict[int, list[BoxRow]] = defaultdict(list)
    names: dict[int, str] = {}
    for r in _query(sql):
        played = r['played'] == 'true'
        player = int(r['player'])
        by_season[int(r['season'])].append(BoxRow(date.fromisoformat(r['day']), player, int(r['team']),
                                                  played, float(r['fpts']) if played else 0.0,
                                                  float(r['minutes'] or 0) if played else 0.0))
        names[player] = r['name']
    return dict(by_season), names


def load_positions(stats: Path, years: Iterable[int]) -> dict[int, dict[int, str]]:
    """Most common listed position per player and season (raw box scores; clean has none)."""
    years = sorted(set(years))
    files = '[' + ', '.join(_quote(p) for p in _latest_raw(stats, 'player_box', range(years[0] - 1, years[-1] + 2))) + ']'
    sql = f"""SELECT athlete_id AS player, {_season_sql('game_date')} AS season,
        athlete_position_abbreviation AS pos, count(*) AS n
      FROM read_parquet({files}, union_by_name = true)
      WHERE season_type = 2 AND athlete_id IS NOT NULL AND athlete_position_abbreviation IS NOT NULL
      GROUP BY ALL"""
    counts: dict[int, dict[int, Counter]] = defaultdict(lambda: defaultdict(Counter))
    for r in _query(sql):
        counts[int(r['season'])][int(r['player'])][r['pos']] += int(r['n'])
    return {s: {p: c.most_common(1)[0][0] for p, c in players.items()} for s, players in counts.items()}


def load_ages(stats: Path) -> dict[int, dict[int, float]]:
    """Age per season keyed by ESPN athlete id, through the clean layer's exact-name id map."""
    files = '[' + ', '.join(_quote(p) for p in sorted((stats / 'dataverse').glob('player_stats_advanced_*@*.parquet'))) + ']'
    sql = f"""SELECT m.espn_athlete_id AS player, a.season AS season, max(a.age) AS age
      FROM read_parquet({files}, union_by_name = true) a
      JOIN read_parquet({_quote(stats / 'clean' / 'maps' / 'players.parquet')}) m
        ON m.nba_person_id = try_cast(a.player_id AS BIGINT)
      WHERE a.season_type = 'Regular Season' AND a.age IS NOT NULL GROUP BY ALL"""
    ages: dict[int, dict[int, float]] = defaultdict(dict)
    for r in _query(sql):
        ages[int(r['season'])][int(r['player'])] = float(r['age'])
    return dict(ages)


def as_of_position(positions: dict[int, dict[int, str]], year: int, player: int) -> str | None:
    """Latest earlier season's listed position; a newcomer uses this season's listing
    (roster knowledge a drafter has before the opener)."""
    for s in range(year - 1, year - 4, -1):
        if player in positions.get(s, {}):
            return positions[s][player]
    return positions.get(year, {}).get(player)


def as_of_age(ages: dict[int, dict[int, float]], year: int, player: int) -> float | None:
    for back in range(0, 3):
        if player in ages.get(year - back, {}):
            return ages[year - back][player] + back
    return None


def load_seasons(stats: Path, years: Sequence[int], history: int = 3) -> dict[int, Season]:
    """Each simulated season with its `history` earlier seasons. Reads only; writes nothing."""
    needed = {y - k for y in years for k in range(history + 1)}
    rows, names = load_rows(stats, needed)
    positions = load_positions(stats, needed)
    ages = load_ages(stats)
    seasons = {}
    for y in years:
        season = Season(y, rows[y], {y - k: rows.get(y - k, []) for k in range(1, history + 1)}, names=names)
        players = season.pool | {r.player for h in season.history.values() for r in h}
        season.positions = {p: pos for p in players if (pos := as_of_position(positions, y, p))}
        season.ages = {p: a for p in players if (a := as_of_age(ages, y, p)) is not None}
        seasons[y] = season
    return seasons
