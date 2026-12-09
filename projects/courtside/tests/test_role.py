"""role-v1: the role rule, its cause label and the offline growth backtest on synthetic boxes."""
from datetime import date
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'backend'))
from courtside import role  # noqa: E402


def game(minutes, starter=False, fga=8, fta=2, tov=1):
    return {'dnp': False, 'minutes': minutes, 'starter': starter, 'fga': fga, 'fta': fta, 'tov': tov}


DNP = {'dnp': True, 'minutes': 0}


def test_bench_player_promoted_to_starter_is_growing_rotation():
    lines = [game(18) for _ in range(10)] + [game(31, starter=True, fga=20) for _ in range(5)]
    row = role.classify(lines)
    assert row['status'] == 'ok' and row['trend'] == 'growing' and row['minutes_gain'] == 13.0
    assert row['role'] == 'starter, core'
    assert row['before']['start_share'] == 0 and row['now']['start_share'] == 1
    assert row['now']['usage36'] > row['before']['usage36']
    assert role.cause(row, teammates_out=[]) == 'rotation'
    assert role.cause(row, teammates_out=[{'name': 'Star'}]) == 'teammate out'


def test_ramp_after_own_absence_is_return_and_trailing_absence_is_out_now():
    lines = [game(30, True)] * 5 + [DNP] * 4 + [game(16, True)] * 5 + [game(29, True)] * 5
    row = role.classify(lines)
    assert row['trend'] == 'growing' and row['returning'] and row['missed_run'] == 4
    assert role.cause(row, teammates_out=[{'name': 'Star'}]) == 'return'
    later = role.classify(lines + [DNP, DNP])
    assert later['out_now'] == 2 and later['trend'] == 'growing'


def test_shrinking_steady_and_thin():
    assert role.classify([game(30, True)] * 10 + [game(22)] * 5)['trend'] == 'shrinking'
    assert role.classify([game(12)] * 10 + [game(14.5)] * 5)['trend'] == 'steady'  # under the floor
    assert role.classify([game(8)] * 10 + [game(14)] * 5)['trend'] == 'steady'     # gain lands below 15 minutes
    thin = role.classify([game(25, True)] * 6)
    assert thin['status'] == 'thin' and thin['role'] == 'starter, rotation'
    assert role.cause(thin, []) is None


def test_line_names_role_trend_and_cause():
    row = {**role.classify([game(18)] * 10 + [game(31, True)] * 5), 'cause': 'teammate out',
           'covering': [{'name': 'Coby White', 'return_date': '2026-11-20'}]}
    text = role.line('Cam Johnson', row)
    assert text.startswith('Cam Johnson: starter, core · 18→31 min · starts 0%→100%')
    assert 'growing (teammate out: Coby White back 2026-11-20)' in text
    assert role.line('Nobody', None) == 'Nobody: role unknown (no box lines)'


# -- offline backtest pipeline on synthetic boxes -----------------------------------------------------

def _rows(seed=5):
    """Two seasons, 8 teams x 6 players; player 0 of each team jumps to starter minutes mid-season."""
    rng = np.random.default_rng(seed)
    rows, gid = [], 0
    for season, start in ((2020, date(2019, 11, 1).toordinal()), (2026, date(2025, 11, 1).toordinal())):
        for team in range(1, 9):
            for d in range(start + team % 2, start + 120, 2):
                for k in range(6):
                    pid = season * 100 + team * 10 + k
                    if rng.random() < .1:
                        continue
                    jumped = k == 0 and d > start + 50
                    minutes = (32. if jumped else 18.) if k == 0 else float(rng.integers(16, 34))
                    gid += 1
                    rows.append({'pid': pid, 'game_id': gid, 'team': team, 'season': season, 'd': d,
                                 'minutes': minutes, 'fpts': minutes * .9 + float(rng.normal(0, 3)),
                                 'starter': jumped or k in (1, 2, 3), 'fga': minutes / 3, 'fta': 2., 'tov': 1.})
    return rows


def test_backtest_anchors_flag_the_jumpers_and_score_runs():
    from research.role import run
    rows = _rows()
    found = run.anchors(rows)
    jumped = [r for r in found if r['pid'] % 100 // 10 >= 1 and r['pid'] % 10 == 0 and r['trend'] == 'growing']
    assert jumped and all(r['cause'] in ('rotation', 'teammate out', 'return') for r in jumped)
    # As of the anchor: a player's features never include the anchor day's games.
    assert all(r['base_form'] > 0 for r in found)
    result = run.score(found)
    assert set(result['family']) == {'F1', 'F2', 'F3'}
    assert all(0 <= f['holm_p'] <= 1 for f in result['family'].values())
    assert result['counts']['growing'] == sum(r['trend'] == 'growing' for r in found)


def test_backtest_lines_mark_missed_team_games():
    from research.role import run
    games = [{'d': 1, 'minutes': 20.}, {'d': 5, 'minutes': 25.}]
    lines = run.lines_for(games, [1, 3, 5])
    assert [g['dnp'] for g in lines] == [False, True, False]


# -- live: saved box lines, freeze and display ------------------------------------------------------

import json  # noqa: E402
import sqlite3  # noqa: E402
from datetime import datetime, timedelta, timezone  # noqa: E402
from types import SimpleNamespace  # noqa: E402

import pytest  # noqa: E402

NOW = datetime(2026, 11, 14, 18, tzinfo=timezone.utc)


def store():
    db = sqlite3.connect(':memory:')
    db.executescript('''
        CREATE TABLE accounts(id TEXT, season INT); INSERT INTO accounts VALUES('a', 2027);
        CREATE TABLE preferences(key TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE breakout_games(account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT);
        CREATE TABLE breakout_forecasts(account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT,
            version TEXT, tipoff TEXT, payload TEXT, actual REAL, settled_at TEXT);
        CREATE TABLE fraud_watch_freezes(day TEXT, player_id INTEGER, computed_at TEXT NOT NULL, payload TEXT NOT NULL);''')
    db.execute("INSERT INTO breakout_forecasts VALUES('a',2027,1,'e','v',?,?,NULL,NULL)",
               (NOW.isoformat(), json.dumps({'scoring': [{'stat_id': 0, 'points': 1}]})))
    db.execute('INSERT INTO preferences VALUES(?,?)', ('radar:a:2027', json.dumps(
        {'roster_review': [{'id': 1, 'name': 'Jakob Poeltl'}], 'available': [{'id': 2, 'name': 'Cam Johnson'}]})))
    for pid, minutes in ((1, [20] * 10 + [28] * 5), (2, [31] * 15)):
        for i, m in enumerate(minutes):
            tip = NOW - timedelta(days=len(minutes) - i)
            db.execute("INSERT INTO breakout_games VALUES('a',2027,?,?,?)", (pid, f'{pid}-{i}', json.dumps(
                {'stats': {'0': m, '11': 1}, 'dnp': False, 'minutes': m, 'fga': m / 3, 'three_pa': 1, 'fta': 2,
                 'starter': m > 25, 'event_id': f'{pid}-{i}', 'tipoff': tip.isoformat(),
                 'observed_at': (tip + timedelta(hours=4)).isoformat()})))
    db.execute("INSERT INTO fraud_watch_freezes VALUES('2026-11-14',1,?,?)", (NOW.isoformat(), json.dumps(
        {'flags': {'borrowed_role': {'evidence': {'teammates': [{'id': 9, 'name': 'Scottie Barnes',
                                                                'return_date': '2026-11-15'}]}}}})))
    return SimpleNamespace(db=db)


def test_report_names_role_trend_and_the_teammate_covered_without_writing():
    s = store()
    tables = set(r[0] for r in s.db.execute("SELECT name FROM sqlite_master"))
    result = role.report(s, now=NOW)  # Our roster by default.
    assert [p['name'] for p in result['players']] == ['Jakob Poeltl']
    poeltl = result['players'][0]
    assert poeltl['trend'] == 'growing' and poeltl['cause'] == 'teammate out'
    assert 'growing (teammate out: Scottie Barnes back 2026-11-15)' in role.text(result)
    assert role.report(s, ['Cam'], now=NOW)['players'][0]['trend'] == 'steady'
    assert set(r[0] for r in s.db.execute("SELECT name FROM sqlite_master")) == tables


def test_report_can_find_a_rival_player_without_a_minutes_trend_forecast():
    s = store()
    s.db.execute('CREATE TABLE season_replays (account_id TEXT, season INTEGER, captured_at TEXT, payload TEXT)')
    s.db.execute("INSERT INTO season_replays VALUES('a',2027,?,?)", (NOW.isoformat(), json.dumps(
        {'teams': [{'id': 2, 'players': [{'id': 4277919, 'name': 'Mo Bamba'}]}]})))
    assert role.report(s, ['Mo Bamba'], NOW)['players'][0]['id'] == 4277919
    assert [p['id'] for p in role.report(s, now=NOW)['players']] == [1]


def test_whatif_lines_cover_the_add_and_the_drop():
    lines = role.whatif_lines(store(), {'add': {'id': 1, 'name': 'Jakob Poeltl'}, 'drop': {'id': 2, 'name': 'Cam Johnson'}}, NOW)
    assert lines[0].startswith('role add Jakob Poeltl: starter, rotation · 20→28 min')
    assert 'history +1.9/g vs season avg' in lines[0] and lines[0].endswith('(role-v1, unproven)')
    assert lines[1].startswith('role drop Cam Johnson: starter, core · 31→31 min') and 'steady' in lines[1]


def test_daily_freeze_is_append_only_once_per_day_and_display_reads_it():
    s = store()
    assert role.run(s, NOW)['frozen'] == 2
    assert role.run(s, NOW + timedelta(hours=2))['status'] == 'already frozen'
    with pytest.raises(sqlite3.IntegrityError):
        s.db.execute('DELETE FROM role_runs')
    shown = role.display(s.db, NOW + timedelta(hours=3))
    assert shown[1]['trend'] == 'growing' and shown[1]['covering'] == ['Scottie Barnes']
    assert role.display(s.db, NOW + timedelta(days=2)) == {}  # Stale after 36 hours.


def test_scorecard_waits_for_the_window_and_skips_tracking_gaps(monkeypatch):
    s = store()
    role.run(s, NOW)
    assert role.scorecard(s.db, NOW + timedelta(days=5))['status'] == 'pending'
    card = role.scorecard(s.db, NOW + timedelta(days=20))
    assert card['scored_days'] == 1 and card['groups'] == {}  # No team or lines after the freeze: nothing scored.


# -- role-v1.1: small-sample trajectory with a last-season prior ------------------------------------

def test_trajectory_from_three_games_leans_on_last_season():
    lines = [game(31, True)] * 3
    t = role.trajectory(lines, {'minutes': 20.0, 'games': 60})
    # Established role is last season's 20; three games at 31 are +11 but the band is wide.
    assert t['established'] == 20.0 and t['gain'] == 11.0
    assert t['band'][0] < t['gain'] < t['band'][1]
    assert t['label'] == 'growing' and t['band'][0] > 0
    assert 20 < t['predicted'] < 31  # Shrunk halfway with three games: 20 + 3/6 x 11.
    assert t['predicted'] == 25.5


def test_trajectory_unclear_without_baseline_or_games_and_steady_near_zero():
    assert role.trajectory([game(30)] * 2, {'minutes': 30.0, 'games': 60})['label'] == 'unclear'
    alone = role.trajectory([game(30)] * 4)
    assert alone['label'] == 'unclear' and alone['predicted'] == 30.0  # No earlier games, no last season.
    assert role.trajectory([game(30)] * 4, {'minutes': 5.0, 'games': 4})['label'] == 'unclear'  # Under 10 games.
    steady = role.trajectory([game(26)] * 2 + [game(27)] * 5, {'minutes': 27.0, 'games': 70})
    assert steady['label'] == 'steady' and steady['p_shrink'] < .2


def test_trajectory_shrinking_needs_the_band_below_zero_and_cause_on_rising_rows():
    falling = role.trajectory([game(34, True)] * 4 + [game(18)] * 5, {'minutes': 33.0, 'games': 70})
    assert falling['label'] == 'shrinking' and falling['band'][1] < 0 and falling['p_shrink'] > .9
    small = role.trajectory([game(31)] * 3, {'minutes': 34.0, 'games': 70})
    assert small['label'] == 'steady'
    rising = role.trajectory([game(18)] * 4 + [game(30)] * 5, {'minutes': 18.0, 'games': 70})
    assert rising['label'] == 'growing'
    assert role.trajectory_cause(rising, [{'name': 'Star', 'return_date': '2026-11-24'}]) == 'teammate out'
    assert role.trajectory_cause(rising, []) == 'rotation'
    assert role.trajectory_cause(small, [{'name': 'Star'}]) is None


def test_thin_line_shows_the_trajectory():
    lines = [game(31, True)] * 3
    row = role.classify(lines)
    row['trajectory'] = role.trajectory(lines, {'minutes': 20.0, 'games': 60})
    text = role.line('New Guy', row)
    assert 'too few' not in text and 'growing' in text and 'last season 20' in text and 'role-v1.1' in text
