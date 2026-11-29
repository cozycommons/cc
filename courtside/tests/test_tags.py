"""bench-risk-v1 and the tag store: the tag, append-only runs, and that retired buy/sell tags stay retired.
Synthetic box lines and garbage-v1 rows only; no network or model calls."""
import json
from datetime import timedelta

import pytest

from test_fraud_watch import NOW, box, game, store  # noqa: F401 (store is a fixture)
from courtside import tags


def team_games(q4_blowout=1.0, starter=True):
    """Team '1': eight games, four blowouts. Player 7 plays 9 minutes of a close 4th quarter."""
    blowouts, schedule = {}, {}
    for i in range(8):
        e, blown = f'e{i}', i % 2 == 0
        schedule[e] = {'start': (NOW - timedelta(days=16 - 2 * i)).isoformat(), 'home_id': '1', 'away_id': '2'}
        mine = {'name': 'Ann Able', 'team_id': '1', 'starter': starter, 'box_minutes': 26 if blown else 34,
                'garbage_minutes': 0.0, 'near_minutes': 0.0, 'final_margin': 24 if blown else 4, 'flag': None,
                'period_minutes': [9, 8, 8, q4_blowout if blown else 9]}
        bench = {**mine, 'name': 'Bo Bench', 'starter': False, 'garbage_minutes': 8.0 if blown else 0.0}
        blowouts[e] = {7: mine, 8: bench}
    return {'garbage': blowouts, 'schedule': schedule, 'roles': {}, 'feed': {}}


def recent_games(starter=True):
    return [{**game(i), 'event_id': f'e{i}', 'starter': starter, 'pid': 7} for i in range(3, 8)]


def test_bench_risk_marks_a_starter_who_sits_blowout_fourth_quarters():
    tag = tags.bench_risk(7, recent_games(), team_games())
    ev = tag['evidence']
    assert ev['team_rate'] == .5 and ev['his_blowouts'] == 4 and ev['benched'] == 4 and ev['q4_close'] == 9
    assert ev['minutes'] == {'close': 34, 'blowout': 26} and tag['score'] == 1.0
    assert [g['benched'] for g in ev['games']] == [True] * 4 and ev['measure'] == 'garbage-v1'
    assert tags.bench_risk(7, recent_games(), team_games(q4_blowout=8)) is None   # Plays through blowouts.
    assert tags.bench_risk(7, recent_games(starter=False), team_games()) is None  # Not a starter.


# -- runs and retirement ----------------------------------------------------------------------------

def test_only_bench_risk_is_a_tag_and_runs_stay_append_only(store, tmp_path):
    assert tags.TAGS == {'bench_risk': 'bench-risk-v1'}
    absent = tmp_path / 'absent.sqlite3'
    for i in range(8):
        box(store, 1, i, NOW - timedelta(days=20 - i), pts=16)
    for i in range(5):
        box(store, 1, 8 + i, NOW - timedelta(days=11 - i), pts=7, fga=13)   # Cold shooting: no longer a tag.
    result = tags.run(store, NOW, stats_file=absent)
    assert result['status'] == 'ok' and set(result['tagged']) == {'bench_risk'}
    store.db.execute('INSERT INTO tag_freezes VALUES(?,?,?,?,?)', ('bench_risk', 'x', 9, NOW.isoformat(), '{}'))
    store.db.execute('INSERT INTO tag_outcomes VALUES(?,?,?,?,?)', ('bench_risk', 'x', 9, NOW.isoformat(), '{}'))
    for table in tags.TABLES:
        with pytest.raises(Exception, match='append only'):
            store.db.execute(f'DELETE FROM {table}')


def test_saved_buy_low_and_sell_high_freezes_are_kept_and_never_settled(store, tmp_path):
    tags.init(store.db)
    for tag in ('buy_low', 'sell_high'):
        store.db.execute('INSERT INTO tag_freezes VALUES(?,?,?,?,?)',
                         (tag, '2026-11-01', 1, NOW.isoformat(),
                          json.dumps({'tagged': True, 'recent': {'last_tip': NOW.isoformat()}})))
    assert tags.settle(store.db, NOW + timedelta(days=30), stats_file=tmp_path / 'absent.sqlite3') == 0
    assert store.db.execute('SELECT COUNT(*) FROM tag_freezes').fetchone()[0] == 2
    assert set(tags.scorecard(store.db)) == {'bench_risk'}
