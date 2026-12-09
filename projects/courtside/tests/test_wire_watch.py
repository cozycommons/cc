import json
from datetime import datetime, timedelta, timezone

from courtside import wire_watch
from courtside.storage import SQLiteStore


def player(pid, avg, injury='ACTIVE', slot=0):
    return {'id': pid, 'name': f'P{pid}', 'actual_to_date': avg, 'prior': 30.0, 'games_played': 8,
            'injury': injury, 'slot': slot, 'pro_team': 1}


TEAMS = [{'id': 3, 'name': 'Us', 'players': [player(1, 40), player(2, 20), player(9, 18)]},
         {'id': 5, 'name': 'Rival', 'players': [player(10, 50), player(11, 45), player(12, 15), player(13, 16),
                                                  player(14, 17, injury='OUT'), player(15, 19)]}]
BENCH = {'our_team_id': 3, 'teams': [{'id': 3, 'name': 'Us'}, {'id': 5, 'name': 'Rival'}],
         'players': [{'id': 1, 'private_ppg': 40}, {'id': 2, 'private_ppg': 24}, {'id': 9, 'private_ppg': 20},
                     {'id': 10, 'private_ppg': 50}, {'id': 11, 'private_ppg': 44}, {'id': 12, 'private_ppg': 31},
                     {'id': 13, 'private_ppg': 22}, {'id': 14, 'private_ppg': 35}, {'id': 15, 'private_ppg': 26}]}


def test_wanted_bottom_three_beat_our_weakest_unprotected_player():
    result = wire_watch.compute(TEAMS, BENCH, protected={9})   # 9 is guarded, so Hunter-like 2 is the floor.
    assert result['weakest'] == {'id': 2, 'name': 'P2', 'value': 24}
    # Bottom three healthy by average: 12, 13, 15 (14 is OUT); 13 does not beat 24.
    assert [(r['id'], r['rank'], r['vs']) for r in result['rows']] == [(12, 1, 7), (15, 3, 2)]
    assert result['bottom'] == {'5': [12, 13, 15]}


def test_score_counts_drops_within_the_horizon_of_matured_freezes(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    store = SQLiteStore()
    db = store.db
    wire_watch.init(db)
    frozen = datetime(2026, 11, 1, tzinfo=timezone.utc)
    payload = {'flagged': [{'id': 12, 'team_id': 5}], 'bottom': {'5': [12, 13, 15]}, 'rivals': {'5': [10, 11, 12, 13, 14, 15]}}
    db.execute(f'INSERT INTO {wire_watch.TABLE} VALUES(?,?,?,?,?,?,?)',
               ('a', 2027, frozen.isoformat(), '2026-11-01', 0, 'h', json.dumps(payload)))
    db.execute(f'INSERT INTO {wire_watch.TABLE} VALUES(?,?,?,?,?,?,?)',
               ('a', 2027, (frozen + timedelta(days=9)).isoformat(), '2026-11-10', 0, 'h2', json.dumps(payload)))
    stamp = lambda d: int((frozen + timedelta(days=d)).timestamp() * 1000)
    rows = [(stamp(2), [{'kind': 'DROP', 'team_id': 5, 'player_id': 12}]),
            (stamp(3), [{'kind': 'DROP', 'team_id': 5, 'player_id': 10}]),
            (stamp(8), [{'kind': 'DROP', 'team_id': 5, 'player_id': 13}])]     # After the horizon: no count.
    monkeypatch.setattr(wire_watch, 'drops', lambda *a: [
        (datetime.fromtimestamp(t / 1000, timezone.utc), x['team_id'], x['player_id']) for t, xs in rows for x in xs])
    s = wire_watch.score(db, 'a', 2027, now=frozen + timedelta(days=10))
    assert (s['matured'], s['pending']) == (1, 1)
    assert s['flagged'] == {'dropped': 1, 'of': 1} and s['bottom'] == {'dropped': 0, 'of': 2}
    assert s['rest'] == {'dropped': 1, 'of': 3}
