import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from courtside import eye_test, minutes_trend
from courtside.storage import SQLiteStore
from nbastats import garbage
from nbastats.store import StatsStore

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import garbage_time_study as study  # noqa: E402


def sub(seq, period, clock, team, enters, leaves, home, away):
    return {'sequenceNumber': str(seq), 'type': {'text': 'Substitution'}, 'period': {'number': period},
            'clock': {'displayValue': clock}, 'team': {'id': team}, 'homeScore': home, 'awayScore': away,
            'participants': [{'athlete': {'id': enters}}, {'athlete': {'id': leaves}}]}


def play(seq, period, clock, who, home, away):
    return {'sequenceNumber': str(seq), 'type': {'text': 'Jump Shot'}, 'period': {'number': period},
            'clock': {'displayValue': clock}, 'homeScore': home, 'awayScore': away,
            'participants': [{'athlete': {'id': who}}] if who else []}


def summary():
    """Home 1-5 start, bench 6; away 11-15. Home leads by 22 through the 4th; 6 checks in for 5 at 6:00."""
    home = [{'athlete': {'id': str(i)}, 'starter': True, 'stats': ['48' if i <= 4 else '42', '0']} for i in range(1, 6)]
    home.append({'athlete': {'id': '6'}, 'starter': False, 'stats': ['6', '0']})
    away = [{'athlete': {'id': str(i)}, 'starter': True, 'stats': ['48', '0']} for i in range(11, 16)]
    plays = [play(1, 1, '11:00', '1', 2, 0), play(2, 2, '6:00', '5', 30, 20), play(3, 3, '6:00', '11', 60, 45),
             play(4, 4, '11:00', '1', 80, 58), sub(5, 4, '6:00', 'h', '6', '5', 90, 70),
             play(6, 4, '0:30', '12', 100, 78), play(7, 4, '0.0', None, 100, 78)]
    box = {'keys': ['minutes', 'points']}
    return {'header': {'competitions': [{'status': {'type': {'completed': True}},
                                         'competitors': [{'id': 'h', 'homeAway': 'home'}, {'id': 'a', 'homeAway': 'away'}]}]},
            'boxscore': {'players': [{'team': {'id': 'h'}, 'statistics': [{**box, 'athletes': home}]},
                                     {'team': {'id': 'a'}, 'statistics': [{**box, 'athletes': away}]}]},
            'plays': plays}


def test_play_by_play_measures_fourth_quarter_blowout_minutes():
    rows = garbage.player_games(summary())
    rows = {int(k): v for k, v in rows.items()}
    # The margin after each play holds until the next: 15 at the start of the 4th, 22 from 11:00.
    assert rows[6]['pbp_minutes'] == 6.0 and rows[6]['garbage_minutes'] == 6.0
    assert rows[6]['flag'] == 'garbage' and rows[6]['final_margin'] == 22
    assert rows[5]['pbp_minutes'] == 42.0 and rows[5]['garbage_minutes'] == 5.0 and rows[5]['near_minutes'] == 1.0
    assert rows[5]['flag'] is None  # 6 of 42 minutes: a starter's blowout tail is not ambiguous.
    assert rows[11]['garbage_minutes'] == 11.0 and rows[11]['final_margin'] == -22


def test_flag_thresholds():
    assert garbage.flag(10, 5, 0) == 'garbage'
    assert garbage.flag(20, 2, 2) == 'ambiguous'
    assert garbage.flag(30, 1, 1) is None  # Under three minutes never earns a question.
    assert garbage.flag(0, 0, 0) is None


def test_games_reads_only_completed_stored_summaries(tmp_path):
    stats = StatsStore(tmp_path/'stats.sqlite3')
    stats.save('espn', 'e1', 'summary', summary(), '2026-11-01T10:00:00+00:00', {})
    live = summary()
    live['header']['competitions'][0]['status']['type']['completed'] = False
    stats.save('espn', 'e2', 'summary', live, '2026-11-01T10:00:00+00:00', {})
    stats.close()
    found = garbage.games(file=tmp_path/'stats.sqlite3')
    assert set(found) == {'e1'}
    assert garbage.games(file=tmp_path/'absent.sqlite3') == {}


def line(event, tip, minutes):
    return {'event_id': event, 'tip': tip, 'observed': tip+timedelta(hours=3), 'day': minutes_trend.et_day(tip),
            'dnp': False, 'minutes': minutes, 'starter': False, 'stats': {}, 'fga': 0, 'three_pa': 0, 'fta': 0}


def test_study_variants_change_history_only():
    t = datetime(2026, 11, 1, 0, tzinfo=timezone.utc)
    lines = {7: [line('e1', t, 20.0), line('e2', t+timedelta(days=1), 10.0)]}
    games = {'e1': {7: {'garbage_minutes': 8.0, 'flag': 'ambiguous'}}, 'e2': {7: {'garbage_minutes': 10.0, 'flag': 'garbage'}}}
    assert study.adjusted(lines, games, 'v1') is lines
    assert [g['minutes'] for g in study.adjusted(lines, games, 'exclude')[7]] == [12.0, 0.01]  # still a played game
    assert [g['minutes'] for g in study.adjusted(lines, games, 'half')[7]] == [16.0, 5.0]
    assert [g['event_id'] for g in study.adjusted(lines, games, 'drop_games')[7]] == ['e1']
    assert lines[7][0]['minutes'] == 20.0  # The panel's targets are untouched.


def test_study_verdict_needs_a_clear_win_over_v1():
    win = {'vs_v1': {'exclude': {'high': -.01}}, 'later_half_vs_v1': {'exclude': {'mean': -.05}}}
    lose = {'vs_v1': {'exclude': {'high': .08}}, 'later_half_vs_v1': {'exclude': {'mean': -.03}}}
    assert study.verdict(win)['promote'] and not study.verdict(lose)['promote']


def test_eye_test_marks_blowout_box_lines(tmp_path):
    store = SQLiteStore(':memory:')
    import test_pundits as tp
    tp.breakouts.init(store)
    store.db.execute("INSERT INTO accounts VALUES('a','ESPN',1,2027,x'00')")
    tip = datetime(2026, 11, 1, 0, tzinfo=timezone.utc)
    scoring = [{'stat_id': 0, 'points': 1}]
    store.db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?,?,?,?,?,?)',
                     ('a', 2027, 1, 'x', 'v', tip.isoformat(), json.dumps({'scoring': scoring}), None, None))
    for event, pid in (('e1', 6), ('e1', 1)):
        store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', (
            'a', 2027, pid, event, json.dumps({'event_id': event, 'tipoff': tip.isoformat(), 'minutes': 6.0,
                                               'observed_at': (tip+timedelta(hours=3)).isoformat(), 'stats': {'0': 4}})))
    stats = StatsStore(tmp_path/'stats.sqlite3')
    stats.save('espn', 'e1', 'summary', summary(), tip.isoformat(), {})
    stats.close()
    rows = eye_test.recent_fpts(store.db, 'a', 2027, tip+timedelta(days=1), stats_file=tmp_path/'stats.sqlite3')
    store.close()
    assert rows['6'][0]['garbage'] == {'version': 'garbage-v1', 'minutes': 6.0, 'near': 0.0, 'flag': 'garbage',
                                       'final_margin': 22}
    assert rows['1'][0]['garbage']['flag'] == 'ambiguous'  # 12 of 48 blowout minutes: the judge's question.
