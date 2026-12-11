import json
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone

from courtside import reliability
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 22, 18, tzinfo=timezone.utc)
ACCOUNT, SEASON = 'local', 2027


def test_reliability_reads_last_15_settled_played_games(tmp_path):
    path = tmp_path / 'test.sqlite3'
    with closing(SQLiteStore(path)) as store:
        db = store.db
        db.execute('INSERT INTO accounts VALUES(?,?,?,?,?)', (ACCOUNT, 'Test', 1, SEASON, b''))
        db.execute('CREATE TABLE breakout_forecasts(account_id, season, tipoff, payload)')
        db.execute('CREATE TABLE breakout_games(account_id, season, player_id, payload)')
        db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?)',
                   (ACCOUNT, SEASON, NOW.isoformat(), json.dumps({'scoring': [{'stat_id': 1, 'points': 1}]})))
        for i in range(1, 17):
            game = {'tipoff': (NOW - timedelta(days=i)).isoformat(), 'observed_at': NOW.isoformat(),
                    'minutes': 30, 'stats': {'1': i + 17}}
            db.execute('INSERT INTO breakout_games VALUES(?,?,?,?)', (ACCOUNT, SEASON, 1, json.dumps(game)))
        recent = {**game, 'tipoff': (NOW - timedelta(hours=2)).isoformat(), 'stats': {'1': 100}}
        for extra in ({'dnp': True}, {'unreadable': True}, {'stats': {}},
                      {'observed_at': (NOW + timedelta(hours=1)).isoformat()}):
            db.execute('INSERT INTO breakout_games VALUES(?,?,?,?)',
                       (ACCOUNT, SEASON, 1, json.dumps({**recent, **extra})))
        store.set_preference(f'radar:{ACCOUNT}:{SEASON}', {'our_team': 1, 'roster_review': [
            {'id': 2, 'name': 'No Games'}]})
        store.set_preference(f'workbench:{ACCOUNT}:{SEASON}', {'players': [
            {'id': 1, 'name': 'Regular Starter', 'team_id': 4}]})
        db.commit()

    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        league = reliability.report(db, NOW, all_players=True)
        us = reliability.report(db, NOW)
        rival = reliability.report(db, NOW, team_id=4)
        named = reliability.report(db, NOW, names=['Starter'])
        assert db.total_changes == 0
    expected = {1: {'games': 15, 'mean': 25, 'sd': 4.32, 'floor': 20.8, 'hit_rate': .5333}}
    assert league['players'] == expected
    assert named['players'] == rival['players'] == {1: {'name': 'Regular Starter', **expected[1]}}
    assert us['players'][2]['floor'] is None
    assert 'No Games · no settled played games' in reliability.text(us)


def test_reliability_thin_sample_shows_its_size():
    assert reliability.summarize([(NOW, 25)]) == {
        'games': 1, 'mean': 25, 'sd': 0, 'floor': 25, 'hit_rate': 1}
