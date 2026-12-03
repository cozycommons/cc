import json
import sqlite3
from datetime import datetime, timedelta, timezone

from courtside import gap_board

SCORING = [{'stat_id': 0, 'points': 1}]
NOW = datetime(2026, 11, 23, 20, tzinfo=timezone.utc)


def test_board_keeps_big_gaps_on_active_players_and_reads_the_cause():
    found = {1: {'name': 'Riser', 'owner': 'free agent', 'team_id': 0, 'espn': 12.0, 'injury': 'ACTIVE'},
             2: {'name': 'Faller', 'owner': 'Rival', 'team_id': 5, 'espn': 30.0, 'injury': 'ACTIVE'},
             3: {'name': 'Close', 'owner': 'free agent', 'team_id': 0, 'espn': 20.0, 'injury': 'ACTIVE'},
             4: {'name': 'Hurt', 'owner': 'free agent', 'team_id': 0, 'espn': 10.0, 'injury': 'OUT'},
             5: {'name': 'Thin', 'owner': 'free agent', 'team_id': 0, 'espn': 10.0, 'injury': 'ACTIVE'}}
    form = {1: {'games': 5, 'fpts': 27.0}, 2: {'games': 5, 'fpts': 15.0}, 3: {'games': 5, 'fpts': 25.0},
            4: {'games': 5, 'fpts': 30.0}, 5: {'games': 2, 'fpts': 30.0}}
    roles = {1: {'minutes': 29, 'prior_minutes': 17, 'cause': 'rotation', 'covering': []},
             2: {'minutes': 31, 'prior_minutes': 32, 'cause': None, 'covering': []}}
    takes = {1: [{'creator': 'Locked On', 'stance': 'add', 'reason': 'new starter'}]}
    rows = gap_board.board(found, form, roles, takes)
    by = {r['name']: r for r in rows}
    assert sorted(by) == ['Faller', 'Riser']
    faller, riser = by['Faller'], by['Riser']
    assert riser['gap'] == 15.0 and riser['read'] == 'minutes up'
    assert riser['cause']['minutes_backed'] and riser['cause']['pundit_explained']
    # A fall on steady minutes is not minutes-backed: the evidence does not side with the form number.
    assert faller['cause']['minutes_backed'] is False and faller['read'] == 'same minutes, cold'


def test_borrowed_role_reads_before_minutes():
    row = {'gap': 10.0, 'cause': gap_board.cause(10.0, {'minutes': 30, 'prior_minutes': 19, 'covering': ['Star'],
                                                         'returns': {'Star': '2026-12-13'}}, [])}
    assert gap_board.label(row) == 'borrowed role'
    assert row['cause']['returns'] == {'Star': '2026-12-13'}


def test_retention_is_share_of_gap_kept_and_clipped():
    assert gap_board.retention(10, 20, 15) == 0.5
    assert gap_board.retention(30, 20, 30) == 0.0
    assert gap_board.retention(10, 20, 60) == 2.0
    assert gap_board.retention(10, 20, -40) == -1.0


def _db():
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE accounts (id TEXT, season INTEGER)')
    db.execute("INSERT INTO accounts VALUES ('a', 2027)")
    db.execute('CREATE TABLE breakout_forecasts (account_id TEXT, season INTEGER, tipoff TEXT, payload TEXT)')
    db.execute('INSERT INTO breakout_forecasts VALUES (?,?,?,?)', ('a', 2027, NOW.isoformat(),
                                                                   json.dumps({'scoring': SCORING})))
    db.execute('CREATE TABLE breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, payload TEXT)')
    db.execute('CREATE TABLE preferences (key TEXT, payload TEXT)')
    bench = {'our_team_id': 3, 'captured_at': NOW.isoformat(), 'teams': [{'id': 3, 'name': 'Us'}],
             'players': []}
    radar = {'as_of': NOW.isoformat(), 'available': [
        {'id': 7, 'name': 'Caleb', 'on_team': 0, 'status': 'FREEAGENT', 'public_ppg': 12.0, 'injury': 'ACTIVE'}]}
    db.executemany('INSERT INTO preferences VALUES (?,?)', [('workbench:a:2027', json.dumps(bench)),
                                                           ('radar:a:2027', json.dumps(radar))])
    return db


def _game(db, pid, tip, points):
    db.execute('INSERT INTO breakout_games VALUES (?,?,?,?)', ('a', 2027, pid, json.dumps(
        {'tipoff': tip.isoformat(), 'observed_at': (tip + timedelta(hours=3)).isoformat(),
         'minutes': 28, 'stats': {'0': points}})))


class Store:
    def __init__(self, db):
        self.db = db


def test_freeze_once_a_day_then_score_after_fourteen_days():
    db = _db()
    for i in range(5):
        _game(db, 7, NOW - timedelta(days=i + 1), 27)
    store = Store(db)
    first = gap_board.run(store, NOW)
    assert first['status'] == 'ok' and first['frozen'] == 1
    assert gap_board.run(store, NOW + timedelta(hours=1))['status'] == 'already frozen'
    assert gap_board.scorecard(db, NOW + timedelta(days=3))['scored_days'] == 0
    for i in range(4):  # He keeps 6 of the 15-point gap: 18 a game afterwards.
        _game(db, 7, NOW + timedelta(days=i + 2), 18)
    card = gap_board.scorecard(db, NOW + timedelta(days=16))
    assert card['scored_days'] == 1 and card['rows'] == 1
    assert card['groups']['free_agent']['retention'] == 0.4
    assert card['groups']['unexplained']['players'] == 1
    assert card['followed_form'] == 0.0
    assert card['tests']['H1_pundit'] == {'status': 'too few players (need 20 each)'}


def test_players_espn_cannot_rank_get_their_own_unscored_list():
    found = {8: {'name': 'Bamba', 'owner': 'free agent', 'team_id': 0, 'espn': None, 'injury': 'ACTIVE'},
             9: {'name': 'Deep', 'owner': 'free agent', 'team_id': 0, 'espn': None, 'injury': 'ACTIVE'}}
    form = {8: {'games': 4, 'fpts': 33.0}, 9: {'games': 4, 'fpts': 12.0}}
    assert gap_board.board(found, form, {}, {}) == []
    assert [r['name'] for r in gap_board.unprojected(found, form, {}, {})] == ['Bamba']


def test_recent_games_fallback_is_not_an_espn_projection():
    radar = {'available': [{'id': 1, 'name': 'Spencer', 'on_team': 0, 'status': 'WAIVERS', 'public_ppg': 35.6,
                            'public_source': 'recent7', 'injury': 'ACTIVE'},
                           {'id': 2, 'name': 'Braun', 'on_team': 0, 'status': 'WAIVERS', 'public_ppg': 23.1,
                            'public_source': 'season_projection_average', 'injury': 'ACTIVE'}]}
    found = gap_board.players(radar, {})
    assert found[1]['espn'] is None and found[2]['espn'] == 23.1
