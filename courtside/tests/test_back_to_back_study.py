"""Synthetic box lines and schedules. No ESPN, credentials or production database."""
import importlib.util
import json
from pathlib import Path
import sqlite3
import subprocess
import sys

import pytest

SPEC = importlib.util.spec_from_file_location('b2b_study', Path(__file__).resolve().parents[1]/'scripts/back_to_back_study.py')
study = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(study)
SCORING = [{'stat_id': 0, 'points': 1.0}]


def line(day, event, minutes=30, dnp=False, pts=20):
    # 19:00 PT tip on `day`, stored in UTC like breakout_games.
    return {'event_id': event, 'tipoff': f'2026-11-{day + 1:02d}T03:00Z', 'dnp': dnp,
            'minutes': 0 if dnp else minutes, 'stats': {} if dnp else {'0': pts}}


TEAMS = {f'e{d}': (1, 10 + d) for d in range(1, 9)}
DAYS = {f'2026-11-{d:02d}': [1, 10 + d] for d in (1, 2, 4, 6, 7)} | {'2026-11-03': [], '2026-11-05': []}


def test_second_nights_count_only_after_a_played_game_and_unknown_days_drop():
    lines = {7: [line(1, 'e1'), line(2, 'e2', dnp=True), line(4, 'e4', minutes=34), line(6, 'e6'), line(7, 'e7', minutes=24)],
             8: [line(1, 'e1'), line(2, 'e2', minutes=26), line(4, 'e4', dnp=True), line(6, 'e6')]}
    rows, skipped = study.rows(lines, TEAMS, DAYS, SCORING, {7: 33.0})
    b2b = [(r['player_id'], r['date'], r['dnp']) for r in rows if r['b2b']]
    # Nov 2 and Nov 7 follow a team game the day before; Nov 4 after a DNP is skipped for player 7.
    assert b2b == [(7, '2026-11-02', True), (7, '2026-11-07', False), (8, '2026-11-02', False)]
    assert skipped['after_dnp'] == 2
    seven = next(r for r in rows if r['player_id'] == 7 and r['date'] == '2026-11-07')
    assert seven['minutes_delta'] == pytest.approx(24 - (30 + 34 + 30) / 3)
    assert seven['age'] == '32+' and seven['role'] == 'rotation 20-30'  # role from all played games, 29.5


def test_team_is_the_one_shared_by_every_event_and_ambiguous_players_drop():
    assert study.team_of(['e1', 'e2'], TEAMS) == 1
    assert study.team_of(['e1'], TEAMS) is None  # one game cannot tell which side he played for
    rows, skipped = study.rows({9: [line(1, 'e1'), line(2, 'e2')], 10: [line(1, 'e1')]}, TEAMS, DAYS, SCORING, {})
    assert skipped['team_unknown'] == 1 and len(rows) == 1


def test_report_compares_with_a_player_bootstrap_and_cli_reads_mode_ro(tmp_path):
    sample = ([{'player_id': p, 'date': '2026-11-02', 'b2b': True, 'dnp': p % 2 == 0, 'minutes_delta': -1.0,
                'age': 'unknown', 'role': 'rotation 20-30', 'star': 'mid 20-35'} for p in range(10)] +
              [{'player_id': p, 'date': '2026-11-04', 'b2b': False, 'dnp': False, 'minutes_delta': 0.5,
                'age': 'unknown', 'role': 'rotation 20-30', 'star': 'mid 20-35'} for p in range(10)])
    result = study.report(sample, study.Counter(), draws=200)
    assert result['overall']['dnp_diff']['point'] == .5 and result['overall']['minutes_diff']['point'] == -1.5
    low, high = result['overall']['dnp_diff']['ci95']
    assert low <= .5 <= high and result['by']['role']['rotation 20-30']['b2b']['games'] == 10

    db = sqlite3.connect(tmp_path/'c.sqlite3')
    db.executescript('CREATE TABLE breakout_games(account_id,season,player_id,event_id,payload);'
                     'CREATE TABLE season_schedules(season,first,through,payload);'
                     'CREATE TABLE breakout_forecasts(account_id,season,player_id,event_id,version,tipoff,payload,a,b);')
    for pid, games in {7: [line(1, 'e1'), line(2, 'e2'), line(4, 'e4')]}.items():
        db.executemany('INSERT INTO breakout_games VALUES(?,?,?,?,?)', [('a', 2027, pid, g['event_id'], json.dumps(g)) for g in games])
    db.execute('INSERT INTO season_schedules VALUES(2027,1,1,?)', (json.dumps({'days': DAYS}),))
    db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?,?,?,?,NULL,NULL)',
               ('a', 2027, 7, 'e9', 'v', 't', json.dumps({'name': 'Old Guard', 'scoring': SCORING})))
    db.commit(); db.close()
    stats = sqlite3.connect(tmp_path/'s.sqlite3')
    stats.execute('CREATE TABLE games(event_id,home_id,away_id)')
    stats.executemany('INSERT INTO games VALUES(?,?,?)', [(e, h, a) for e, (h, a) in TEAMS.items()])
    stats.commit(); stats.close()
    (tmp_path/'ages.csv').write_text('name,age\n"Old Guard",34.0\n')
    out = subprocess.run([sys.executable, '-I', str(Path(SPEC.origin)), '--db', str(tmp_path/'c.sqlite3'),
                          '--stats-db', str(tmp_path/'s.sqlite3'), '--ages', str(tmp_path/'ages.csv'), '--bootstrap', '50'],
                         capture_output=True, text=True, check=True).stdout
    result = json.loads(out)
    assert result['overall']['b2b']['games'] == 1 and list(result['by']['age']) == ['32+']
