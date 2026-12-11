"""Rebuildable clean layer over the raw research store. Research only: no decision path reads it.

Raw parquet and `stats.sqlite3` are only read (SQLite in `?mode=ro`). A build writes
`nba-stats/clean.partial-<pid>/` and then swaps it into `nba-stats/clean/`, so a failed build
leaves the previous layer in place. DuckDB CLI does the work, as in the inventory script.

Rules, applied to every family:

- Season is the end year of the season that contains the row's game date (`season_sql`), never
  the file label. Rows whose label differs are counted as moved.
- Exact duplicate rows (after projecting away file provenance) are dropped. Rows that share a
  family's key but differ in content keep the newest snapshot and are counted as conflicts.
- Canonical ids are NBA person and team ids. ESPN ids map only through SportsDataverse
  crosswalk pairs matched on exact names and unique on the ESPN side; anything else stays
  null and is counted as unmatched, never guessed.
- Shot coordinates are feet from the basket centre: x across the court (NBA's legacy sign),
  y toward half court. NBA legacy values are tenths of feet; ESPN raw values are whole feet
  from the left sideline (x) and from the basket (y).
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

GIB = 1024 ** 3
FREE_RESERVE = 50 * GIB
# Two shot locations for the same attempt further apart than this disagree. ESPN rounds to
# whole feet, so honest pairs differ by up to about 0.7 ft.
DISAGREE_FT = 3.0
# Season end year for a game date. The 2020 bubble restart ran to 2020-10-11; otherwise no
# NBA game is played in August or September, so August starts the next season.
SEASON_CASE = ("(CASE WHEN {d} BETWEEN DATE '2020-08-01' AND DATE '2020-10-31' THEN 2020 "
               "WHEN month({d}) >= 8 THEN year({d}) + 1 ELSE year({d}) END)")
COMPLETED_NBA_TYPES = ('regular-season', 'playoffs', 'play-in', 'nba-cup')


def season_sql(column: str) -> str:
    return SEASON_CASE.format(d=column)


def season_of(day: date) -> int:
    if date(2020, 8, 1) <= day <= date(2020, 10, 31):
        return 2020
    return day.year + 1 if day.month >= 8 else day.year


def quote(value) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def duck(sql: str, *, memory: str = '2GB') -> None:
    """One DuckDB CLI run. Memory stays bounded so the build can share the Mac with other jobs."""
    script = f"SET memory_limit='{memory}'; SET threads=4; SET preserve_insertion_order=false;\n{sql}"
    run = subprocess.run(['duckdb', '-no-agent', '-c', script], capture_output=True, text=True)
    if run.returncode:
        raise RuntimeError(run.stderr.strip()[-2000:])


def rows(sql: str) -> list[dict]:
    run = subprocess.run(['duckdb', '-no-agent', '-json', '-c', sql], capture_output=True, text=True)
    if run.returncode:
        raise RuntimeError(run.stderr.strip()[-2000:])
    return json.loads(run.stdout or '[]')


@dataclass(frozen=True)
class Source:
    path: Path
    label: int | None
    snap: str


def archive_sources(root: Path, tag: str, stem: str) -> list[Source]:
    """Completed archive files only: the collector writes a manifest after each file lands."""
    found = []
    for path in sorted((root / 'archive' / tag).rglob(f'*-{stem}_*.parquet')):
        match = re.fullmatch(rf'\d+-{re.escape(stem)}_(\d{{4}})\.parquet', path.name)
        manifest = path.with_name(path.name + '.manifest.json')
        if match and manifest.exists():
            snap = json.loads(manifest.read_text()).get('updated_at') or ''
            found.append(Source(path, int(match[1]), snap))
    return found


def dataverse_sources(root: Path, stem: str) -> list[Source]:
    found = []
    for path in sorted((root / 'dataverse').glob(f'{stem}_*@*.parquet')):
        match = re.fullmatch(rf'{re.escape(stem)}_(\d{{4}})@(.+)\.parquet', path.name)
        if match:
            found.append(Source(path, int(match[1]), utc_stamp(match[2])))
    return found


def utc_stamp(stamp: str) -> str:
    """'2026-11-08-09-07-26-EST' -> '2026-11-08T14:07:26Z', comparable with manifest `updated_at`."""
    offsets = {'EST': -5, 'EDT': -4, 'UTC': 0, 'GMT': 0}
    match = re.fullmatch(r'(\d{4})-(\d\d)-(\d\d)-(\d\d)-(\d\d)-(\d\d)-([A-Z]+)', stamp)
    if not match or match[7] not in offsets:
        return stamp
    local = datetime(*map(int, match.groups()[:6]), tzinfo=timezone(timedelta(hours=offsets[match[7]])))
    return local.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def in_scope(sources: list[Source], start: int) -> list[Source]:
    # One earlier label too: a file can carry the first rows of the next season.
    return [s for s in sources if s.label is None or s.label >= start - 1]


def files_table(sources: list[Source]) -> str:
    values = ','.join(f'({quote(s.path)},{quote(s.snap)},{s.label if s.label is not None else "NULL"})'
                      for s in sources)
    return f'CREATE TEMP TABLE files(f VARCHAR, snap VARCHAR, label INTEGER); INSERT INTO files VALUES {values};'


def read(sources: list[Source], fmt: str = 'parquet') -> str:
    paths = '[' + ','.join(quote(s.path) for s in sources) + ']'
    reader = (f'read_parquet({paths}, union_by_name=true, filename=true)' if fmt == 'parquet'
              else f'read_json({paths}, format=\'newline_delimited\', filename=true)')
    return f'(SELECT r.*, files.snap AS _snap, files.label AS _label FROM {reader} r JOIN files ON r.filename = files.f)'


def clock_sql(column: str) -> str:
    """Seconds left in the period from '11:32', '45.2' or 'PT11M32.00S'."""
    return (f"(CASE WHEN {column} LIKE 'PT%' THEN "
            f"try_cast(regexp_extract({column}, 'PT(\\d+)M', 1) AS DOUBLE) * 60 + "
            f"try_cast(regexp_extract({column}, 'M([\\d.]+)S', 1) AS DOUBLE) "
            f"WHEN {column} LIKE '%:%' THEN try_cast(split_part({column}, ':', 1) AS DOUBLE) * 60 + "
            f"try_cast(split_part({column}, ':', 2) AS DOUBLE) ELSE try_cast({column} AS DOUBLE) END)")


@dataclass
class Family:
    name: str
    sources: list[Source]
    prep: str                       # SELECT over `src` with game_date, season, _snap, _label
    key: tuple[str, ...] = ()       # content conflicts on this key keep the newest snapshot
    snapshots: bool = False         # season-to-date files: keep each distinct state, first/last seen
    schedule: str | None = None     # 'espn' or 'nba': holes are completed games with no rows
    game_column: str = 'game_id'
    player: tuple[str, str] | None = None   # (canonical, source) columns
    team: tuple[str, str] | None = None
    nulls: tuple[str, ...] = ()
    fmt: str = 'parquet'
    extra: dict = field(default_factory=dict)  # 'after': SQL run on `kept` before writing


class Build:
    def __init__(self, root: Path, start: int):
        self.root = root
        self.start = start
        self.out = root / f'clean.partial-{os.getpid()}'
        self.stage = self.out / '_stage'
        self.quality: list[dict] = []

    def maps(self) -> str:
        p = self.out / 'maps'
        return (f"CREATE TEMP TABLE players AS SELECT * FROM read_parquet({quote(p / 'players.parquet')});"
                f"CREATE TEMP TABLE teams AS SELECT * FROM read_parquet({quote(p / 'teams.parquet')});"
                f"CREATE TEMP TABLE xgames AS SELECT * FROM read_parquet({quote(p / 'games.parquet')});")

    def seasons(self, name: str) -> list[int]:
        directory = self.stage / name
        found = sorted(int(p.name.split('=')[1]) for p in directory.glob('season=*') if p.is_dir())
        return [s for s in found if s >= self.start]

    def stage_family(self, family: Family) -> int:
        """Project, type and season every raw row, partitioned by assigned season."""
        if not family.sources:
            return 0
        target = self.stage / family.name
        duck(f"""SET temp_directory={quote(self.out / '_tmp')};
            {files_table(family.sources)} {self.maps()}
            CREATE TEMP VIEW src AS SELECT * FROM {read(family.sources, family.fmt)};
            COPY (SELECT * REPLACE (coalesce(season, 0) AS season) FROM ({family.prep}))
                TO {quote(target)} (FORMAT parquet, PARTITION_BY (season), COMPRESSION zstd);""")
        return len(family.sources)

    def outside(self, family: Family) -> dict:
        """Rows staged for earlier seasons, and rows with no game date (season 0); neither is written."""
        if not any((self.stage / family.name).glob('season=*')):
            return {'family': family.name, 'season': None, 'earlier_seasons': 0, 'no_date': 0}
        found = rows(f"SELECT count(*) FILTER (WHERE season BETWEEN 1 AND {self.start - 1}) earlier_seasons, "
                     f"count(*) FILTER (WHERE season = 0) no_date FROM read_parquet("
                     f"{quote(self.stage / family.name / '*/*.parquet')}, hive_partitioning=true)")[0]
        return {'family': family.name, 'season': None, **found}

    def finish_season(self, family: Family, season: int) -> None:
        part = self.stage / family.name / f'season={season}'
        dest = self.out / family.name / f'season={season}'
        dest.mkdir(parents=True, exist_ok=True)
        # A season-to-date snapshot family keeps each distinct state with the files it was seen in.
        keep = 'max(_snap) AS _snap' if not family.snapshots else 'min(_snap) AS first_seen, max(_snap) AS last_seen'
        if family.key and not family.snapshots:
            keyed = (f"SELECT * FROM dist QUALIFY row_number() OVER "
                     f"(PARTITION BY {','.join(family.key)} ORDER BY _snap DESC) = 1")
        else:
            keyed = 'SELECT * FROM dist'
        def unmatched(pair):
            return f"(SELECT sum(({pair[0]} IS NULL AND {pair[1]} IS NOT NULL)::INT) FROM kept)" if pair else 'NULL'
        nulls = ','.join(f"'{c}': round(avg(({c} IS NULL)::INT), 4)" for c in family.nulls)
        nulls = f"(SELECT {{{nulls}}} FROM kept)" if nulls else 'NULL'
        holes = "SELECT NULL::BIGINT missing, NULL::VARCHAR[] dates"
        if family.schedule:
            sched = self.out / f'schedule_{family.schedule}' / f'season={season}'
            if sched.exists():
                holes = (f"SELECT count(*) missing, list(DISTINCT strftime(s.game_date, '%Y-%m-%d')) dates FROM "
                         f"read_parquet({quote(sched / '*.parquet')}) s WHERE s.completed AND s.counted AND "
                         f"s.game_id NOT IN (SELECT {family.game_column} FROM kept WHERE {family.game_column} IS NOT NULL)")
        drop = '_label' if family.snapshots else '_snap, _label'
        duck(f"""SET temp_directory={quote(self.out / '_tmp')};
            CREATE TEMP TABLE prep AS SELECT * EXCLUDE (season) FROM read_parquet({quote(part / '*.parquet')});
            CREATE TEMP TABLE dist AS SELECT * EXCLUDE (_snap, _label), {keep}, min(_label) AS _label
                FROM prep GROUP BY ALL;
            CREATE TEMP TABLE kept AS {keyed};
            {family.extra.get('after', '')}
            COPY (SELECT * EXCLUDE ({drop}) FROM kept)
                TO {quote(dest / 'part.parquet')} (FORMAT parquet, COMPRESSION zstd);
            COPY (SELECT {season} AS season,
                    (SELECT count(*) FROM prep) AS rows_in,
                    (SELECT count(*) FROM prep) - (SELECT count(*) FROM dist) AS exact_duplicates,
                    (SELECT count(*) FROM dist) - (SELECT count(*) FROM kept) AS key_conflicts,
                    (SELECT count(*) FROM kept) AS rows_out,
                    (SELECT count(*) FROM kept WHERE _label <> {season}) AS moved_in,
                    {unmatched(family.player)} AS unmatched_player,
                    {unmatched(family.team)} AS unmatched_team,
                    {nulls} AS null_rates,
                    h.missing AS missing_games, h.dates AS missing_dates
                FROM ({holes}) h) TO {quote(dest.parent / f'_q{season}.json')} (FORMAT json);""")
        result = json.loads((dest.parent / f'_q{season}.json').read_text())
        (dest.parent / f'_q{season}.json').unlink()
        result['family'] = family.name
        result['missing_dates'] = date_ranges(result.get('missing_dates') or [])
        self.quality.append(result)


def date_ranges(days: list[str]) -> list[str]:
    """['2024-01-01','2024-01-02','2024-01-05'] -> ['2024-01-01..2024-01-02', '2024-01-05']."""
    parsed = sorted(date.fromisoformat(d) for d in days)
    ranges: list[list[date]] = []
    for day in parsed:
        if ranges and day - ranges[-1][1] <= timedelta(days=1):
            ranges[-1][1] = day
        else:
            ranges.append([day, day])
    return [a.isoformat() if a == b else f'{a.isoformat()}..{b.isoformat()}' for a, b in ranges]


def build_maps(build: Build) -> dict:
    """ESPN -> NBA ids from crosswalk files, kept only where the ESPN side is unambiguous.

    Team ids map per season: ESPN team 3 was Charlotte (CHH) in 2002 and New Orleans after.
    """
    root, out = build.root, build.out / 'maps'
    out.mkdir(parents=True)
    players = archive_sources(root, 'nba_crosswalk', 'nba_player_crosswalk')
    teams = archive_sources(root, 'nba_crosswalk', 'nba_team_crosswalk')
    games = archive_sources(root, 'nba_crosswalk', 'nba_schedule_crosswalk')
    if not (players and teams and games):
        raise ValueError('crosswalk files missing; the clean layer needs them for canonical ids')
    lists = {k: '[' + ','.join(quote(s.path) for s in v) + ']' for k, v in
             (('p', players), ('t', teams), ('g', games))}
    duck(f"""
        COPY (WITH pairs AS (SELECT DISTINCT try_cast(espn_athlete_id AS BIGINT) espn_athlete_id,
                    try_cast(nba_player_id AS BIGINT) nba_person_id FROM read_parquet({lists['p']}, union_by_name=true)
                WHERE match_method = 'exact_name' AND try_cast(nba_player_id AS BIGINT) IS NOT NULL
                  AND try_cast(espn_athlete_id AS BIGINT) IS NOT NULL)
            SELECT * FROM pairs QUALIFY count(*) OVER (PARTITION BY espn_athlete_id) = 1)
            TO {quote(out / 'players.parquet')} (FORMAT parquet);
        COPY (WITH pairs AS (SELECT DISTINCT season::INT season, espn_team_id::BIGINT espn_team_id,
                    try_cast(nba_team_id AS BIGINT) nba_team_id
                FROM read_parquet({lists['t']}, union_by_name=true) WHERE try_cast(nba_team_id AS BIGINT) IS NOT NULL)
            SELECT * FROM pairs QUALIFY count(*) OVER (PARTITION BY season, espn_team_id) = 1)
            TO {quote(out / 'teams.parquet')} (FORMAT parquet);
        COPY (WITH pairs AS (SELECT DISTINCT try_cast(espn_game_id AS BIGINT) espn_game_id, nba_game_id
                FROM read_parquet({lists['g']}, union_by_name=true)
                WHERE try_cast(espn_game_id AS BIGINT) IS NOT NULL AND nba_game_id IS NOT NULL)
            SELECT * FROM pairs QUALIFY count(*) OVER (PARTITION BY espn_game_id) = 1
                AND count(*) OVER (PARTITION BY nba_game_id) = 1)
            TO {quote(out / 'games.parquet')} (FORMAT parquet);""")
    counts = rows(f"""SELECT (SELECT count(*) FROM read_parquet({quote(out / 'players.parquet')})) players,
        (SELECT count(*) FROM read_parquet({quote(out / 'teams.parquet')})) teams,
        (SELECT count(*) FROM read_parquet({quote(out / 'games.parquet')})) games,
        (SELECT count(DISTINCT espn_athlete_id) FROM read_parquet({lists['p']}, union_by_name=true)
            WHERE match_method <> 'exact_name' OR nba_player_id IS NULL) players_not_exact""")[0]
    return counts


# Some ESPN play-by-play seasons lack points_attempted; their play text names three-pointers.
ATTEMPT = ("coalesce(points_attempted::INT, CASE WHEN shooting_play AND type_text NOT ILIKE '%free throw%' "
           "THEN CASE WHEN text ILIKE '%three point%' THEN 3 ELSE 2 END END)")


def families(root: Path, start: int, market_files: dict[str, Path] | None) -> list[Family]:
    espn_sched = in_scope(archive_sources(root, 'espn_nba_schedules', 'nba_schedule'), start)
    nba_sched = in_scope(archive_sources(root, 'nba_stats_schedules', 'nba_schedule'), start)
    box = in_scope(archive_sources(root, 'espn_nba_player_boxscores', 'player_box')
                   + dataverse_sources(root, 'player_box'), start)
    pbp_espn = in_scope(archive_sources(root, 'espn_nba_pbp', 'play_by_play'), start)
    pbp_nba = in_scope(archive_sources(root, 'nba_stats_pbp', 'nba_play_by_play'), start)
    injury = in_scope(archive_sources(root, 'nba_stats_injury_report', 'injury_report')
                      + dataverse_sources(root, 'injury_report'), start)
    team_of = ("(SELECT nba_team_id FROM teams WHERE teams.espn_team_id = {c} "
               f"AND teams.season = {season_sql('game_date::DATE')})")
    person_of = "(SELECT nba_person_id FROM players WHERE players.espn_athlete_id = {c})"
    nba_game_of = "(SELECT nba_game_id FROM xgames WHERE xgames.espn_game_id = {c})"
    found = [
        Family('schedule_espn', espn_sched, f"""SELECT game_id::BIGINT game_id, game_date::DATE game_date,
                game_date_time::TIMESTAMPTZ AS start, season_type::INT season_type, type_id::INT type_id,
                coalesce(status_type_completed, false) completed, season_type IN (2, 3, 5) counted,
                home_id::BIGINT espn_home_id, away_id::BIGINT espn_away_id,
                {team_of.format(c='home_id')} home_team_id, {team_of.format(c='away_id')} away_team_id,
                {nba_game_of.format(c='game_id')} nba_game_id, home_score::INT home_score, away_score::INT away_score,
                {season_sql('game_date::DATE')} season, _snap, _label FROM src""",
               key=('game_id',), team=('home_team_id', 'espn_home_id'), nulls=('game_date', 'start', 'nba_game_id')),
        Family('schedule_nba', nba_sched, f"""SELECT game_id, try_cast(game_date AS DATE) game_date, season_type,
                home_pts IS NOT NULL completed, season_type IN {COMPLETED_NBA_TYPES} counted,
                home_team_id::BIGINT home_team_id, away_team_id::BIGINT away_team_id,
                home_team_abbreviation home_abbr, away_team_abbreviation away_abbr,
                home_pts::INT home_score, away_pts::INT away_score,
                {season_sql('try_cast(game_date AS DATE)')} season, _snap, _label FROM src""",
               key=('game_id',), nulls=('game_date', 'home_score')),
        Family('box', box, f"""SELECT game_id::BIGINT game_id, {nba_game_of.format(c='game_id')} nba_game_id,
                game_date::DATE game_date, game_date_time::TIMESTAMPTZ AS start, season_type::INT season_type,
                athlete_id::BIGINT espn_athlete_id, {person_of.format(c='athlete_id')} person_id,
                athlete_display_name player_name, team_id::BIGINT espn_team_id, {team_of.format(c='team_id')} team_id,
                opponent_team_id::BIGINT espn_opponent_id, {team_of.format(c='opponent_team_id')} opponent_team_id,
                home_away, starter, did_not_play, ejected, reason dnp_reason, minutes::DOUBLE AS minutes,
                field_goals_made::INT fgm, field_goals_attempted::INT fga,
                three_point_field_goals_made::INT fg3m, three_point_field_goals_attempted::INT fg3a,
                free_throws_made::INT ftm, free_throws_attempted::INT fta, offensive_rebounds::INT oreb,
                defensive_rebounds::INT dreb, rebounds::INT reb, assists::INT ast, steals::INT stl,
                blocks::INT blk, turnovers::INT tov, fouls::INT pf, points::INT pts,
                try_cast(replace(plus_minus, '+', '') AS INT) plus_minus,
                {season_sql('game_date::DATE')} season, _snap, _label FROM src""",
               key=('game_id', 'espn_athlete_id'), schedule='espn', player=('person_id', 'espn_athlete_id'),
               team=('team_id', 'espn_team_id'), nulls=('minutes', 'pts', 'person_id', 'team_id')),
        Family('pbp_espn', pbp_espn, f"""SELECT game_id::BIGINT game_id, {nba_game_of.format(c='game_id')} nba_game_id,
                game_date::DATE game_date, season_type::INT season_type, id::BIGINT play_id,
                sequence_number::INT sequence_number, period_number::INT period,
                {clock_sql('clock_display_value')} clock_seconds, try_cast(wallclock AS TIMESTAMPTZ) wallclock,
                type_id::INT type_id, type_text, text, scoring_play, score_value::INT score_value,
                shooting_play, {ATTEMPT} points_attempted, points_attempted IS NULL AND {ATTEMPT} IS NOT NULL
                points_from_text, home_score::INT home_score,
                away_score::INT away_score, team_id::BIGINT espn_team_id, {team_of.format(c='team_id')} team_id,
                athlete_id_1::BIGINT espn_athlete_id_1, {person_of.format(c='athlete_id_1')} person_id_1,
                athlete_id_2::BIGINT espn_athlete_id_2, {person_of.format(c='athlete_id_2')} person_id_2,
                athlete_id_3::BIGINT espn_athlete_id_3, {person_of.format(c='athlete_id_3')} person_id_3,
                CASE WHEN {ATTEMPT} IN (2, 3) THEN coordinate_x_raw - 25 END x_ft,
                CASE WHEN {ATTEMPT} IN (2, 3) THEN coordinate_y_raw END y_ft,
                {season_sql('game_date::DATE')} season, _snap, _label FROM src""",
               key=('game_id', 'play_id'), schedule='espn', player=('person_id_1', 'espn_athlete_id_1'),
               team=('team_id', 'espn_team_id'), nulls=('clock_seconds', 'type_id', 'person_id_1', 'x_ft')),
        Family('pbp_nba', pbp_nba, f"""SELECT src.game_id, x.espn_game_id, s.game_date, s.season_type,
                action_number::BIGINT action_number, period::INT period, {clock_sql('clock')} clock_seconds,
                team_id::BIGINT team_id, person_id::BIGINT person_id, player_name, action_type, sub_type,
                event_type, description, shot_result, shot_value::INT shot_value, is_field_goal::INT is_field_goal,
                x_legacy / 10.0 x_ft, y_legacy / 10.0 y_ft, shot_distance::INT shot_distance_ft,
                try_cast(score_home AS INT) home_score, try_cast(score_away AS INT) away_score,
                possession_number::INT possession_number,
                off_player_1, off_player_2, off_player_3, off_player_4, off_player_5,
                def_player_1, def_player_2, def_player_3, def_player_4, def_player_5,
                {season_sql('s.game_date')} season, _snap, _label FROM src
                LEFT JOIN (SELECT DISTINCT game_id, try_cast(game_date AS DATE) game_date, season_type
                           FROM read_parquet([{','.join(quote(s.path) for s in nba_sched)}], union_by_name=true)
                           QUALIFY count(*) OVER (PARTITION BY game_id) = 1) s USING (game_id)
                LEFT JOIN xgames x ON x.nba_game_id = src.game_id""" if nba_sched else '',
               schedule='nba', nulls=('game_date', 'clock_seconds', 'action_type', 'x_ft')),
        Family('injury_reports', injury, f"""SELECT report_datetime::TIMESTAMP report_datetime, game_date::DATE game_date,
                game_id, team, team_id::BIGINT team_id, report_player_name player_name, person_id::BIGINT person_id,
                current_status status, reason, category, previous_status, match_method,
                {season_sql('game_date::DATE')} season, _snap, _label FROM src""",
               key=('report_datetime', 'game_date', 'team', 'player_name'),
               player=('person_id', 'player_name'), nulls=('person_id', 'status', 'reason', 'team_id'),
               extra={'after': INTERVALS}),
    ]
    for measure in tracking_measures(root):
        sources = in_scope(archive_sources(root, 'nba_stats_leaguedash', f'player_tracking_{measure}')
                           + dataverse_sources(root, f'player_tracking_{measure}'), start)
        found.append(Family(f'tracking_{measure}', sources,
                            "SELECT * EXCLUDE (filename, season, _snap, _label), season::INT season, _snap, _label "
                            "FROM src",
                            snapshots=True, nulls=('player_id', 'team_id', 'gp', 'min')))
    if market_files:
        found += [
            Family('lines', [Source(market_files['lines'], None, 'sqlite')], f"""SELECT
                    event_id::BIGINT game_id, {nba_game_of.format(c='event_id::BIGINT')} nba_game_id,
                    provider_id, provider, phase, captured_at::TIMESTAMPTZ captured_at, start::TIMESTAMPTZ AS start,
                    round(epoch(start::TIMESTAMPTZ - captured_at::TIMESTAMPTZ) / 60, 1) minutes_before_tip,
                    (start::TIMESTAMPTZ AT TIME ZONE 'America/New_York')::DATE game_date, state,
                    spread::DOUBLE spread, total::DOUBLE total, home_ml::INT home_ml, away_ml::INT away_ml,
                    home_spread_odds::INT home_spread_odds, away_spread_odds::INT away_spread_odds,
                    over_odds::INT over_odds, under_odds::INT under_odds, open_spread::DOUBLE open_spread,
                    open_total::DOUBLE open_total, open_home_ml::INT open_home_ml, open_away_ml::INT open_away_ml,
                    {season_sql("(start::TIMESTAMPTZ AT TIME ZONE 'America/New_York')::DATE")} season, _snap, _label
                    FROM src""", key=('game_id', 'provider_id', 'phase', 'captured_at'), schedule='espn',
                   nulls=('spread', 'total', 'home_ml'), fmt='json'),
            Family('props', [Source(market_files['props'], None, 'sqlite')], f"""SELECT
                    src.event_id::BIGINT game_id, {nba_game_of.format(c='src.event_id::BIGINT')} nba_game_id,
                    provider_id, athlete_id::BIGINT espn_athlete_id, {person_of.format(c='athlete_id::BIGINT')} person_id,
                    type_id, type_name, target::DOUBLE target, side_index::INT side_index, odds::INT odds,
                    open_target::DOUBLE open_target, open_odds::INT open_odds,
                    try_cast(last_updated AS TIMESTAMPTZ) last_updated, phase, captured_at::TIMESTAMPTZ captured_at,
                    e.start, round(epoch(e.start - captured_at::TIMESTAMPTZ) / 60, 1) minutes_before_tip,
                    (e.start AT TIME ZONE 'America/New_York')::DATE game_date,
                    {season_sql("(e.start AT TIME ZONE 'America/New_York')::DATE")} season, _snap, _label
                    FROM src LEFT JOIN (SELECT event_id, min(start)::TIMESTAMPTZ AS start
                        FROM read_json({quote(market_files['events'])}, format='newline_delimited') GROUP BY 1) e
                    ON e.event_id = src.event_id""",
                   key=('game_id', 'provider_id', 'espn_athlete_id', 'type_id', 'target', 'side_index', 'captured_at'),
                   schedule='espn', player=('person_id', 'espn_athlete_id'), nulls=('person_id', 'target', 'odds'),
                   fmt='json'),
        ]
    return [f for f in found if f.sources and f.prep]


# Status-change intervals: a new interval starts when status or reason changes, or when the
# player was missing from the previous listing of his team (team, report time, game date).
INTERVALS = """
CREATE TEMP TABLE listed AS SELECT *, coalesce(person_id::VARCHAR, 'name:' || player_name) pkey FROM kept;
CREATE TEMP TABLE team_seq AS SELECT team, report_datetime, game_date,
    lag(report_datetime) OVER w prev_rd, lag(game_date) OVER w prev_gd
    FROM (SELECT DISTINCT team, report_datetime, game_date FROM listed)
    WINDOW w AS (PARTITION BY team ORDER BY report_datetime, game_date);
CREATE TEMP TABLE player_seq AS SELECT l.*, t.prev_rd team_prev_rd, t.prev_gd team_prev_gd,
    lag(l.report_datetime) OVER w prev_rd, lag(l.game_date) OVER w prev_gd,
    lag(l.status) OVER w prev_status, lag(l.reason) OVER w prev_reason
    FROM listed l JOIN team_seq t USING (team, report_datetime, game_date)
    WINDOW w AS (PARTITION BY l.team, l.pkey ORDER BY l.report_datetime, l.game_date);
CREATE TEMP TABLE marked AS SELECT *, sum(CASE WHEN prev_rd IS NULL
        OR prev_rd IS DISTINCT FROM team_prev_rd OR prev_gd IS DISTINCT FROM team_prev_gd
        OR status IS DISTINCT FROM prev_status OR reason IS DISTINCT FROM prev_reason THEN 1 ELSE 0 END)
    OVER (PARTITION BY team, pkey ORDER BY report_datetime, game_date) interval_no FROM player_seq;
COPY (SELECT any_value(season_of) season, team, any_value(team_id) team_id, pkey, any_value(person_id) person_id,
        any_value(player_name) player_name, any_value(status) status, any_value(reason) reason,
        any_value(category) category, min(report_datetime) first_seen, max(report_datetime) last_seen,
        min(game_date) first_game_date, max(game_date) last_game_date,
        count(DISTINCT report_datetime) reports, count(*) listings, count(DISTINCT game_date) games
      FROM (SELECT *, {season} season_of FROM marked) GROUP BY team, pkey, interval_no)
  TO {intervals} (FORMAT parquet, COMPRESSION zstd);
"""


def tracking_measures(root: Path) -> list[str]:
    names = set()
    for path in list((root / 'dataverse').glob('player_tracking_*.parquet')) + \
            list((root / 'archive' / 'nba_stats_leaguedash').rglob('*player_tracking_*.parquet')):
        match = re.search(r'player_tracking_([a-z]+)_\d{4}', path.name)
        if match:
            names.add(match[1])
    return sorted(names)


def export_markets(root: Path, directory: Path) -> dict[str, Path]:
    """Lines, props and event tips from stats.sqlite3, opened read-only, as NDJSON for DuckDB."""
    db_path = root / 'stats.sqlite3'
    if not db_path.is_file():
        return {}
    db = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True, timeout=30)
    db.row_factory = sqlite3.Row
    files = {}
    try:
        queries = {'lines': 'SELECT * FROM lines', 'props': 'SELECT * FROM props',
                   'events': 'SELECT event_id, start FROM games UNION SELECT DISTINCT event_id, start FROM lines'}
        for name, query in queries.items():
            target = directory / f'{name}.ndjson'
            with target.open('w') as out:
                for row in db.execute(query):
                    out.write(json.dumps(dict(row)) + '\n')
            files[name] = target
    finally:
        db.close()
    return files


def shots(build: Build) -> None:
    """One shot table, both sources, canonical feet; cross-source pairs flag disagreement."""
    espn, nba = build.out / 'pbp_espn', build.out / 'pbp_nba'
    for season in sorted({int(p.name.split('=')[1]) for p in espn.glob('season=*')} |
                         {int(p.name.split('=')[1]) for p in nba.glob('season=*')}):
        dest = build.out / 'shots' / f'season={season}'
        dest.mkdir(parents=True)
        e = espn / f'season={season}' / '*.parquet'
        n = nba / f'season={season}' / '*.parquet'
        parts = []
        if (espn / f'season={season}').exists():
            parts.append(f"""SELECT 'espn' source, game_date, game_id espn_game_id, nba_game_id, period, clock_seconds,
                person_id_1 person_id, espn_athlete_id_1 source_player_id, team_id, points_attempted shot_value,
                score_value > 0 made, x_ft, y_ft FROM read_parquet({quote(e)})
                WHERE shooting_play AND points_attempted IN (2, 3)""")
        if (nba / f'season={season}').exists():
            parts.append(f"""SELECT 'nba' source, game_date, espn_game_id, game_id nba_game_id, period, clock_seconds,
                person_id, person_id source_player_id, team_id, shot_value, shot_result = 'Made' made, x_ft, y_ft
                FROM read_parquet({quote(n)}) WHERE is_field_goal = 1""")
        duck(f"""SET temp_directory={quote(build.out / '_tmp')};
            CREATE TEMP TABLE s AS SELECT *, sqrt(x_ft * x_ft + y_ft * y_ft) distance_ft,
                (abs(x_ft) > 25.5 OR y_ft < -6 OR y_ft > 89) off_court,
                count(*) OVER (PARTITION BY source, nba_game_id, period, round(clock_seconds, 1), person_id) = 1 unique_key
                FROM ({' UNION ALL '.join(parts)});
            CREATE TEMP TABLE pairs AS SELECT e.nba_game_id, e.period, round(e.clock_seconds, 1) c, e.person_id,
                    sqrt(pow(e.x_ft - n.x_ft, 2) + pow(e.y_ft - n.y_ft, 2)) gap_ft
                FROM s e JOIN s n ON e.source = 'espn' AND n.source = 'nba' AND e.unique_key AND n.unique_key
                AND e.nba_game_id = n.nba_game_id AND e.period = n.period AND e.person_id = n.person_id
                AND round(e.clock_seconds, 1) = round(n.clock_seconds, 1);
            COPY (SELECT s.* EXCLUDE (unique_key), p.gap_ft source_gap_ft, p.gap_ft > {DISAGREE_FT} sources_disagree
                FROM s LEFT JOIN pairs p ON s.unique_key AND p.nba_game_id = s.nba_game_id AND p.period = s.period
                AND p.c = round(s.clock_seconds, 1) AND p.person_id = s.person_id)
                TO {quote(dest / 'part.parquet')} (FORMAT parquet, COMPRESSION zstd);""")
        for check in rows(f"""SELECT source,
                count(*) shots, round(avg((x_ft IS NULL)::INT), 4) null_xy, sum(off_court::INT)::BIGINT off_court,
                round(avg(CASE WHEN shot_value = 3 AND y_ft < 8 THEN (abs(x_ft) >= 21.5)::INT END), 4) corner3_in_corner,
                round(avg(CASE WHEN shot_value = 2 AND y_ft < 8 THEN (abs(x_ft) < 22.5)::INT END), 4) corner2_inside,
                round(avg(CASE WHEN shot_value = 3 THEN (distance_ft >= 21.5)::INT END), 4) three_beyond_21_5ft,
                count(source_gap_ft) matched, round(avg(source_gap_ft), 2) mean_gap_ft,
                sum(sources_disagree::INT)::BIGINT disagree
                FROM read_parquet({quote(dest / 'part.parquet')}) GROUP BY source ORDER BY source"""):
            build.quality.append({'family': f"shots_{check.pop('source')}", 'season': season, 'checks': check,
                                  'rows_out': check['shots']})


def build(root: Path, *, start: int = 2020, now=None) -> dict:
    """Rebuild `clean/` from raw; returns the quality summary. Raises before swapping on any failure."""
    if not shutil.which('duckdb'):
        raise ValueError('the clean build needs the DuckDB CLI (brew install duckdb)')
    if shutil.disk_usage(root).free < FREE_RESERVE:
        raise ValueError('less than 50 GiB free; not building')
    job = Build(root, start)
    job.out.mkdir(mode=0o700)
    (job.out / '_tmp').mkdir()
    job.stage.mkdir()
    try:
        maps = build_maps(job)
        markets = export_markets(root, job.out / '_tmp')
        todo = families(root, start, markets)
        sources = {}
        for family in todo:  # schedules first: later families measure holes against them
            sources[family.name] = job.stage_family(family)
            finish(job, family)
        shots(job)
        shutil.rmtree(job.stage)
        shutil.rmtree(job.out / '_tmp')
        size = sum(p.stat().st_size for p in job.out.rglob('*') if p.is_file())
        summary = {'built_at': (now or datetime.now(timezone.utc)).isoformat(), 'from_season': start,
                   'maps': maps, 'source_files': sources, 'bytes': size, 'quality': job.quality}
        (job.out / 'quality.json').write_text(json.dumps(summary, indent=1, default=str))
        (job.out / 'QUALITY.md').write_text(markdown(summary))
    except BaseException:
        shutil.rmtree(job.out, ignore_errors=True)
        raise
    final, old = root / 'clean', root / f'clean.old-{os.getpid()}'
    if final.exists():
        final.rename(old)
    job.out.rename(final)
    shutil.rmtree(old, ignore_errors=True)
    return summary


def finish(job: Build, family: Family) -> None:
    for season in job.seasons(family.name):
        if family.name == 'injury_reports':
            # Intervals are written per season beside the deduplicated reports.
            target = job.out / 'injury_intervals' / f'season={season}'
            target.mkdir(parents=True)
            family.extra['after'] = INTERVALS.format(season=season, intervals=quote(target / 'part.parquet'))
        job.finish_season(family, season)
        if family.name == 'injury_reports':
            job.quality[-1]['intervals'] = rows(
                f"SELECT count(*) n FROM read_parquet({quote(target / 'part.parquet')})")[0]['n']
    job.quality.append(job.outside(family))


def markdown(summary: dict) -> str:
    lines = ['| Family | Season | Rows in | Rows out | Exact dups | Key conflicts | Moved in | '
             'Unmatched player | Unmatched team | Missing games | Holes / checks |',
             '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |']
    for q in summary['quality']:
        if q.get('season') is None:
            continue
        if 'checks' in q:
            c = q['checks']
            lines.append(f"| {q['family']} | {q['season']} | | {c['shots']:,} | | | | | | | "
                         f"corner 3s in corner {c['corner3_in_corner']}, corner 2s inside {c['corner2_inside']}, "
                         f"3s ≥21.5 ft {c['three_beyond_21_5ft']}, off court {c['off_court']}, "
                         f"matched {c['matched']:,}, mean gap {c['mean_gap_ft']} ft, disagree {c['disagree']} |")
            continue
        holes = ', '.join(q.get('missing_dates') or [])
        if len(holes) > 120:
            holes = holes[:117] + '...'
        extra = f"; {q['intervals']:,} intervals" if 'intervals' in q else ''
        cell = lambda v: '' if v is None else f'{v:,}'
        lines.append(f"| {q['family']} | {q['season']} | {cell(q['rows_in'])} | {cell(q['rows_out'])} | "
                     f"{cell(q['exact_duplicates'])} | {cell(q['key_conflicts'])} | {cell(q['moved_in'])} | "
                     f"{cell(q['unmatched_player'])} | {cell(q['unmatched_team'])} | {cell(q.get('missing_games'))} | "
                     f"{holes}{extra} |")
    return '\n'.join(lines) + '\n'
