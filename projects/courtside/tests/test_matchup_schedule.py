import json

from courtside.server import matchup_schedule
from courtside.storage import SQLiteStore


def test_matchup_schedule_lists_cached_team_ids_for_matchup_days_only():
    store = SQLiteStore()
    try:
        days = {'2026-11-01': [1], '2026-11-02': [1, 2], '2026-11-04': [3], '2026-11-09': [4]}
        store.db.execute("INSERT INTO season_schedules VALUES(2027,'t','t',?)", (json.dumps({'days': days}),))
        result = {'season': 2027, 'matchup_start': '2026-11-02', 'through': '2026-11-08'}
        # Days the cache lacks stay absent, so the grid reads them as unknown rather than off days.
        assert matchup_schedule(store, result) == {'2026-11-02': [1, 2], '2026-11-04': [3]}
        assert matchup_schedule(store, {'season': 2027}) == {}
    finally:
        store.close()


def test_back_to_back_names_second_night_teams_and_leaves_unknown_days_out():
    from courtside.server import back_to_back
    store = SQLiteStore()
    try:
        days = {'2026-11-01': [1, 5], '2026-11-02': [1, 2], '2026-11-04': [3], '2026-11-05': [3, 4], '2026-11-06': []}
        store.db.execute("INSERT INTO season_schedules VALUES(2027,'t','t',?)", (json.dumps({'days': days}),))
        result = {'season': 2027, 'matchup_start': '2026-11-02', 'through': '2026-11-08'}
        # 11-03 is not cached, so 11-04 is unknown rather than a rested night; 11-07 has no 11-07 row.
        assert back_to_back(store, result) == {'2026-11-02': [1], '2026-11-05': [3], '2026-11-06': []}
        assert back_to_back(store, {'season': 2027}) == {}
    finally:
        store.close()
