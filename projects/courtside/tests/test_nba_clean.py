"""Clean layer rules on tiny synthetic stores. Needs the DuckDB CLI, like the backtest's parquet test."""
import json
import shutil
import sqlite3
import subprocess
from datetime import date

import pytest

from nbastats import clean
from nbastats.store import StatsStore

pytestmark = pytest.mark.skipif(not shutil.which('duckdb'), reason='clean layer needs the DuckDB CLI')


def parquet(path, select):
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(['duckdb', '-no-agent', '-c', f"COPY ({select}) TO '{path}' (FORMAT parquet)"],
                   check=True, capture_output=True)


def archived(root, tag, name, select, updated_at='2026-11-01T00:00:00Z', manifest=True):
    path = root / 'archive' / tag / f'1-{name}.parquet'
    parquet(path, select)
    if manifest:
        path.with_name(path.name + '.manifest.json').write_text(json.dumps({'updated_at': updated_at}))
    return path


def box_row(game, athlete, day, pts, team=1):
    return (f"SELECT {game}::INT game_id, 2::INT season, 2::INT season_type, DATE '{day}' game_date, "
            f"TIMESTAMPTZ '{day} 19:00:00-05' game_date_time, {athlete}::INT athlete_id, 'P{athlete}' athlete_display_name, "
            f"{team}::INT team_id, 3::INT opponent_team_id, 'home' home_away, true starter, false did_not_play, "
            f"false ejected, NULL::VARCHAR reason, 30.0 AS minutes, 5 field_goals_made, 10 field_goals_attempted, "
            f"1 three_point_field_goals_made, 3 three_point_field_goals_attempted, 2 free_throws_made, "
            f"2 free_throws_attempted, 1 offensive_rebounds, 4 defensive_rebounds, 5 rebounds, 3 assists, 1 steals, "
            f"0 blocks, 2 turnovers, 2 fouls, '+4' plus_minus, {pts}::INT points")


def injury_row(rd, day, name, person, status, reason='Injury/Illness - Ankle'):
    person = 'NULL::BIGINT' if person is None else f'{person}::BIGINT'
    return (f"SELECT 2022::BIGINT season, TIMESTAMP '{rd}' report_datetime, DATE '{day}' game_date, '07:30 (ET)' game_time, "
            f"'ATL@NOP' report_matchup, 'ATL' away_team_abbr, 'NOP' home_team_abbr, 'Atlanta Hawks' team, "
            f"'{name}' report_player_name, '{status}' current_status, '{reason}' reason, 'Injury' category, "
            f"NULL::VARCHAR previous_status, '0022100001' game_id, 1610612737::BIGINT team_id, {person} person_id, "
            f"'exact' match_method")


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(clean, 'FREE_RESERVE', 0)
    root = tmp_path / 'nba-stats'
    xw = 'nba_crosswalk'
    archived(root, xw, 'nba_player_crosswalk_2022', " UNION ALL ".join([
        "SELECT 2022 season, '101' espn_athlete_id, '1001' nba_player_id, 'exact_name' match_method",
        "SELECT 2022, '102', '1002', 'fuzzy_jw'",           # a fuzzy upstream match is a guess: unmatched
        "SELECT 2022, '103', '1003', 'exact_name'",
        "SELECT 2022, '103', '1004', 'exact_name'"]))       # one ESPN id, two NBA ids: ambiguous
    archived(root, xw, 'nba_team_crosswalk_2022', " UNION ALL ".join([
        "SELECT 2022 season, 1 espn_team_id, '1610612737' nba_team_id",
        "SELECT 2021, 3, '1610612766'",                       # ESPN 3 was Charlotte before New Orleans
        "SELECT 2022, 3, '1610612740'"]))
    archived(root, xw, 'nba_schedule_crosswalk_2022', " UNION ALL ".join(
        f"SELECT '{e}' espn_game_id, '00221000{e - 500:02d}' nba_game_id" for e in (501, 502, 503)))
    archived(root, 'espn_nba_schedules', 'nba_schedule_2022', " UNION ALL ".join(
        f"SELECT {g}::INT game_id, DATE '{d}' game_date, TIMESTAMPTZ '{d} 19:00:00-05' game_date_time, 2::INT season_type, "
        f"1::INT type_id, true status_type_completed, 1::INT home_id, 3::INT away_id, 100 home_score, 99 away_score"
        for g, d in ((501, '2021-10-20'), (502, '2021-10-21'), (503, '2021-10-22'))))
    archived(root, 'espn_nba_player_boxscores', 'player_box_2022', " UNION ALL ".join([
        box_row(501, 101, '2021-10-20', 10), box_row(501, 102, '2021-10-20', 8), box_row(501, 103, '2021-10-20', 4),
        box_row(502, 101, '2021-10-21', 12, team=3),
        box_row(601, 101, '2022-10-25', 20)]),              # labelled 2022, played in 2022-23
        updated_at='2026-08-26T06:16:57Z')
    # An older dataverse copy: one identical row and one corrected later in the archive file.
    parquet(root / 'dataverse' / 'player_box_2022@2026-08-01-09-00-00-EST.parquet',
            box_row(501, 101, '2021-10-20', 10) + ' UNION ALL ' + box_row(502, 101, '2021-10-21', 99, team=3))
    # A file still downloading has no manifest and is never read.
    archived(root, 'espn_nba_player_boxscores', 'player_box_2023', box_row(701, 101, '2022-11-01', 1), manifest=False)
    archived(root, 'nba_stats_injury_report', 'injury_report_2022', " UNION ALL ".join([
        injury_row('2021-10-19 17:30', '2021-10-20', 'A', 101, 'Out'),
        injury_row('2021-10-19 17:30', '2021-10-20', 'A', 101, 'Out'),          # exact duplicate
        injury_row('2021-10-20 17:30', '2021-10-21', 'A', 101, 'Out'),          # same status: same interval
        injury_row('2021-10-21 17:30', '2021-10-22', 'A', 101, 'Questionable'),  # status change: new interval
        injury_row('2021-10-21 17:30', '2021-10-22', 'B', None, 'Out'),
        injury_row('2021-10-22 17:30', '2021-10-23', 'C', 1003, 'Out'),         # team listed, A absent
        injury_row('2021-10-23 17:30', '2021-10-24', 'A', 101, 'Questionable'),  # back after a gap: new interval
    ]))
    for stamp, gp in (('2026-11-01-06-00-00-EST', 1), ('2026-11-02-06-00-00-EST', 1), ('2026-11-03-06-00-00-EST', 2)):
        parquet(root / 'dataverse' / f'player_tracking_drives_2022@{stamp}.parquet',
                f"SELECT 1001::BIGINT player_id, 1610612737::BIGINT team_id, {gp}::BIGINT gp, 30.0 min, "
                f"{gp * 5}::BIGINT drives, 2022::INT season")
    # ESPN raw: whole feet from the left sideline and from the basket. NBA legacy: tenths of feet.
    archived(root, 'espn_nba_pbp', 'play_by_play_2022', " UNION ALL ".join(
        f"SELECT 501::INT game_id, {i}::BIGINT id, {i}::INT sequence_number, 1::INT period_number, '{clock}' clock_display_value, "
        f"'2021-10-21T00:10:00Z' wallclock, 92::INT type_id, 'Jump Shot' type_text, '{text}' text, false scoring_play, "
        f"0::INT score_value, true shooting_play, NULL::INT points_attempted, 0 home_score, 0 away_score, 1::INT team_id, "
        f"101::INT athlete_id_1, NULL::INT athlete_id_2, NULL::INT athlete_id_3, {x}::DOUBLE coordinate_x_raw, "
        f"{y}::DOUBLE coordinate_y_raw, DATE '2021-10-20' game_date, 2::INT season_type"
        for i, clock, text, x, y in ((1, '11:30', 'misses 23-foot three point jumper', 2, 3),
                                     (2, '10:00', 'misses 12-foot jumper', 30, 10),
                                     (3, '9:00', 'misses 25-foot three point jumper', 25, 25))))
    archived(root, 'nba_stats_schedules', 'nba_schedule_2022',
             "SELECT '0022100001' game_id, '2021-10-20' game_date, 'regular-season' season_type, 1610612737 home_team_id, "
             "1610612740 away_team_id, 'ATL' home_team_abbreviation, 'NOP' away_team_abbreviation, 100 home_pts, 99 away_pts")
    archived(root, 'nba_stats_pbp', 'nba_play_by_play_2022', " UNION ALL ".join(
        f"SELECT '0022100001' game_id, {i}::BIGINT order_index, {i}::BIGINT action_number, 'PT{clock}S' clock, 1::BIGINT period, "
        f"1610612737::BIGINT team_id, 1001::BIGINT person_id, 'A' player_name, 'Missed Shot' action_type, 'Jump Shot' sub_type, "
        f"'Missed Shot' event_type, 'MISS' description, 'Missed' shot_result, {v}::BIGINT shot_value, 1::BIGINT is_field_goal, "
        f"{x}::BIGINT x_legacy, {y}::BIGINT y_legacy, 20::BIGINT shot_distance, '0' score_home, '0' score_away, "
        f"1::BIGINT possession_number, " + ', '.join(f'NULL::BIGINT {side}_player_{n}' for side in ('off', 'def')
                                                     for n in range(1, 6))
        for i, clock, v, x, y in ((1, '11M30.00', 3, -228, 32), (2, '10M00.00', 2, 150, 100), (3, '09M00.00', 3, 0, 250))))
    stats = StatsStore(root / 'stats.sqlite3')
    stats.insert('games', [{'event_id': '501', 'start': '2021-10-20T23:30:00Z'}])
    stats.insert('lines', [{'event_id': '501', 'provider_id': '100', 'provider': 'DK', 'phase': 'pregame',
                            'captured_at': '2021-10-20T22:30:00+00:00', 'start': '2021-10-20T23:30:00Z',
                            'state': 'pre', 'spread': -3.5, 'total': 220.5}])
    stats.insert('props', [{'event_id': '501', 'provider_id': '100', 'athlete_id': '101', 'type_id': '1',
                            'type_name': 'Total Points', 'target': 20.5, 'side_index': 0, 'odds': -110,
                            'phase': 'pregame', 'captured_at': '2021-10-20T23:20:00+00:00'}])
    stats.db.commit()
    stats.close()
    return root


def read(path, where='true'):
    out = subprocess.run(['duckdb', '-no-agent', '-json', '-c',
                          f"SELECT * FROM read_parquet('{path}/*/*.parquet', hive_partitioning=true) WHERE {where}"],
                         check=True, capture_output=True, text=True).stdout
    return json.loads(out or '[]')


def quality(summary, family, season):
    return next(q for q in summary['quality'] if q['family'] == family and q['season'] == season)


def test_season_follows_game_date_not_file_label():
    assert clean.season_of(date(2021, 10, 20)) == 2022
    assert clean.season_of(date(2022, 6, 10)) == 2022
    assert clean.season_of(date(2020, 10, 11)) == 2020   # bubble finals
    assert clean.season_of(date(2020, 12, 22)) == 2021
    assert clean.utc_stamp('2026-11-08-09-07-26-EST') == '2026-11-08T14:07:26Z'


def test_clean_build_rules(store):
    summary = clean.build(store, start=2022)
    out = store / 'clean'
    assert not list(store.glob('clean.partial-*'))
    raw_sqlite = sqlite3.connect(store / 'stats.sqlite3').execute('SELECT count(*) FROM props').fetchone()[0]
    assert raw_sqlite == 1  # raw untouched

    box = read(out / 'box', 'season = 2022')
    assert len(box) == 4
    q = quality(summary, 'box', 2022)
    assert (q['rows_in'], q['exact_duplicates'], q['key_conflicts'], q['rows_out']) == (6, 1, 1, 4)
    assert next(r for r in box if r['game_id'] == 502)['pts'] == 12          # newest snapshot wins
    assert {r['espn_athlete_id']: r['person_id'] for r in box if r['game_id'] == 501} == {101: 1001, 102: None, 103: None}
    assert q['unmatched_player'] == 2
    assert {r['game_id']: r['team_id'] for r in box if r['espn_athlete_id'] == 101} == {501: 1610612737, 502: 1610612740}
    assert box[0]['plus_minus'] == 4
    assert q['missing_games'] == 1 and q['missing_dates'] == ['2021-10-22']
    moved = quality(summary, 'box', 2023)
    assert moved['rows_out'] == 1 and moved['moved_in'] == 1                 # file 2022, game 2022-10-25
    assert not read(out / 'box', 'game_id = 701')                            # no manifest yet

    reports = quality(summary, 'injury_reports', 2022)
    assert (reports['rows_in'], reports['rows_out'], reports['intervals']) == (7, 6, 5)
    intervals = read(out / 'injury_intervals')
    a = sorted((r['first_seen'], r['status'], r['reports']) for r in intervals if r['player_name'] == 'A')
    assert [(s, n) for _, s, n in a] == [('Out', 2), ('Questionable', 1), ('Questionable', 1)]
    assert next(r for r in intervals if r['player_name'] == 'B')['person_id'] is None
    assert reports['unmatched_player'] == 1

    drives = read(out / 'tracking_drives')
    assert [(r['gp'], r['first_seen'], r['last_seen']) for r in sorted(drives, key=lambda r: r['gp'])] == [
        (1, '2026-11-01T11:00:00Z', '2026-11-02T11:00:00Z'), (2, '2026-11-03T11:00:00Z', '2026-11-03T11:00:00Z')]

    shots = read(out / 'shots')
    by = {(r['source'], round(r['clock_seconds'])): r for r in shots}
    corner = by[('espn', 690)], by[('nba', 690)]
    assert [(r['x_ft'], r['y_ft'], r['shot_value']) for r in corner] == [(-23.0, 3.0, 3), (-22.8, 3.2, 3)]
    assert not corner[0]['sources_disagree'] and corner[0]['source_gap_ft'] < 1
    assert by[('espn', 600)]['sources_disagree']                             # 10 ft apart: flagged
    checks = quality(summary, 'shots_espn', 2022)['checks']
    assert checks['corner3_in_corner'] == 1 and checks['matched'] == 3 and checks['disagree'] == 1

    lines, props = read(out / 'lines'), read(out / 'props')
    assert lines[0]['minutes_before_tip'] == 60 and lines[0]['nba_game_id'] == '0022100001'
    assert props[0]['minutes_before_tip'] == 10 and props[0]['person_id'] == 1001
    assert quality(summary, 'lines', 2022)['moved_in'] == 0
    assert (out / 'QUALITY.md').read_text().count('| box | 2022 |') == 1


def test_failed_build_keeps_previous_layer(store, monkeypatch):
    clean.build(store, start=2022)
    before = (store / 'clean' / 'quality.json').read_text()
    monkeypatch.setattr(clean, 'shots', lambda job: (_ for _ in ()).throw(RuntimeError('boom')))
    with pytest.raises(RuntimeError):
        clean.build(store, start=2022)
    assert (store / 'clean' / 'quality.json').read_text() == before
    assert not list(store.glob('clean.partial-*'))
