import io
import json
import sqlite3
from datetime import datetime, timezone

from courtside import autopilot, autopilot_review

NOW = datetime(2026, 11, 10, 12, tzinfo=timezone.utc)
SCORING = [{'stat_id': 0, 'points': 1.0}]


def test_what_if_bar_applies_the_estimate_before_shrink_and_play_rate():
    latest = {'computed_at': 'x', 'bar': 21.0, 'margin': 0.05, 'shrink': 0.9, 'active_play': 1.0,
              'fa_bias': {'status': 'thin', 'bias': 0.0, 'estimate': 5.0, 'n': 10, 'dates': 2},
              'replacement': {'level': 20.0, 'count': 2, 'players': [{'value': 21.0}, {'value': 19.0}]},
              'players': [{'id': 1, 'name': 'Held', 'value': 30.0, 'hold': True, 'reason': 'value'},
                          {'id': 2, 'name': 'Close', 'value': 16.0, 'hold': False, 'reason': 'below'},
                          {'id': 3, 'name': 'Far', 'value': 12.0, 'hold': False, 'reason': 'below'}]}
    view = autopilot_review.hold_bar(latest)
    assert view['what_if'] == {'estimate': 5.0, 'bar': 16.28, 'held': []}  # (20 - 4.5) x 1.05
    latest['players'][1]['value'] = 16.3
    assert autopilot_review.hold_bar(latest)['what_if']['held'] == [2]
    latest['fa_bias']['status'] = 'ok'  # Already applied: no what-if.
    assert autopilot_review.hold_bar(latest)['what_if'] is None


def game(event, tipoff, points, dnp=False):
    return json.dumps({'event_id': event, 'tipoff': tipoff, 'observed_at': tipoff[:10] + 'T23:59:00+00:00',
                       'dnp': dnp, 'stats': {'0': points}})


def test_hindsight_grades_only_full_coverage_after_the_matchup_end():
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE breakout_games(account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT)')
    db.execute('CREATE TABLE season_schedules(season INTEGER, attempted_at TEXT, captured_at TEXT, payload TEXT)')
    days = {'2026-11-03': [20], '2026-11-04': [10], '2026-11-05': [20], '2026-11-06': [10, 30], '2026-11-12': [10]}
    db.execute('INSERT INTO season_schedules VALUES(2027,?,?,?)', ('x', 'x', json.dumps({'days': days})))
    rows = [(1, 'a', '2026-11-04T23:00Z', 20), (1, 'b', '2026-11-06T23:00Z', 10), (1, 'late', '2026-11-12T23:00Z', 99),
            (2, 'c', '2026-11-03T23:00Z', 99), (2, 'd', '2026-11-05T23:00Z', 12), (3, 'e', '2026-11-06T23:00Z', 8)]
    db.executemany('INSERT INTO breakout_games VALUES(?,?,?,?,?)',
                   [('acct', 2027, pid, event, game(event, tip, pts)) for pid, event, tip, pts in rows])
    step = {'add': {'id': 1, 'name': 'Add', 'team': 10}, 'drop': {'id': 2, 'name': 'Drop', 'team': 20},
            'effective_date': '2026-11-04'}
    decision = {'recorded_at': 'r', 'status': 'shadow_swap', 'blocked_by': None, 'matchup': 3, 'step': step,
                'gain': {'step': 18.0}}
    partial = {**decision, 'step': {**step, 'drop': {'id': 3, 'name': 'Partial', 'team': 30}}}
    partial['step']['drop']['team'] = 20  # Team 20 also played Nov 5; player 3 has no line for it.
    unseen = {**decision, 'step': {**step, 'drop': {'id': 9, 'name': 'Unseen', 'team': 20}}}
    [scored, short, missing] = autopilot_review.hindsight(db, 'acct', 2027, [decision, decision, partial, unseen],
                                                          {3: '2026-11-08'}, SCORING, NOW)
    assert (scored['add_points'], scored['add_games'], scored['drop_points'], scored['drop_games']) == (30, 2, 12, 1)
    assert scored['delta'] == 18 and scored['settled'] and scored['expected'] == 18.0
    assert short['delta'] == 22 and not short['settled'] and not short['complete']
    assert missing['drop_points'] is None and missing['delta'] is None and not missing['settled']


def test_unknown_values_stay_held_and_sort_last():
    latest = {'computed_at': 'x', 'bar': 21.0, 'margin': 0.05, 'shrink': 1.0, 'active_play': 1.0,
              'fa_bias': {'status': 'thin', 'estimate': 2.0},
              'replacement': {'level': 20.0, 'count': 1, 'players': [{'value': 20.0}]},
              'players': [{'id': 1, 'name': 'Unknown', 'value': None, 'hold': True, 'reason': 'no projection'},
                          {'id': 2, 'name': 'Known', 'value': 19.0, 'hold': False, 'reason': 'below'}]}
    view = autopilot_review.hold_bar(latest)
    assert [p['id'] for p in view['players']] == [2, 1] and view['what_if']['held'] == [2]


def test_bias_memo_recomputes_when_rows_or_scoring_change(monkeypatch):
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE breakout_games(account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT)')
    db.execute('CREATE TABLE free_agent_snapshots(account_id TEXT, season INTEGER, scoring_date TEXT)')
    db.execute("INSERT INTO free_agent_snapshots VALUES('acct',2027,'2026-11-08')")
    calls = []
    monkeypatch.setattr(autopilot, 'fa_bias', lambda db, a, s, cut, scoring: calls.append(cut) or
                        {'status': 'thin', 'bias': 0.0, 'estimate': None, 'n': 0, 'dates': 0})
    autopilot_review._BIAS.clear()
    autopilot_review.bias_history(db, 'acct', 2027, NOW, SCORING)
    first = len(calls)
    autopilot_review.bias_history(db, 'acct', 2027, NOW, SCORING)
    assert len(calls) == first + 1  # Only "now" recomputes.
    db.execute("INSERT INTO breakout_games VALUES('acct',2027,1,'late','{}')")
    autopilot_review.bias_history(db, 'acct', 2027, NOW, SCORING)
    assert len(calls) == 2 * first + 1
    autopilot_review.bias_history(db, 'acct', 2027, NOW, [{'stat_id': 0, 'points': 2.0}])
    assert len(calls) == 3 * first + 1


def test_api_route_is_read_only_on_an_empty_store():
    from courtside.server import Handler
    handler = object.__new__(Handler)
    handler.path = '/api/autopilot'
    handler.wfile = io.BytesIO()
    handler.send_response = lambda code: None
    handler.send_header = lambda *args: None
    handler.end_headers = lambda: None
    handler._respond(False)
    payload = json.loads(handler.wfile.getvalue())
    assert payload['version'] == 'autopilot-review-v1' and payload['read_only'] and payload['owner_only']
    assert payload['mode'] == 'shadow' and payload['runs'] == [] and payload['hindsight'] == []
    assert not payload['readiness']['ready']
