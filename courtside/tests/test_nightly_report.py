"""Nightly public ESPN reads share the gateway; local API reads stay local."""
from datetime import date
import importlib.util
import io
import json
from pathlib import Path

import pytest


@pytest.fixture
def nightly():
    path = Path(__file__).parents[1] / 'scripts/nightly_report.py'
    spec = importlib.util.spec_from_file_location('nightly_public_feed', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_slate_uses_public_reader_with_original_day_and_timeout(monkeypatch, nightly):
    calls = []
    def public_json(url, *, timeout):
        calls.append((url, timeout))
        return {'events': [{'id': '123', 'competitions': [{
            'status': {'type': {'detail': 'Final', 'completed': True}},
            'competitors': [{'team': {'abbreviation': 'CLE'}, 'score': '100', 'homeAway': 'home'},
                            {'team': {'abbreviation': 'BOS'}, 'score': '99', 'homeAway': 'away'}]}]}]}
    monkeypatch.setattr('espn.reads.public_json', public_json)
    def unexpected(*args, **kwargs):
        pytest.fail('ESPN bypassed the shared reader')
    monkeypatch.setattr(nightly, 'fetch_json', unexpected)
    assert nightly.slate(date(2026, 11, 2)) == [{
        'id': '123', 'status': 'Final', 'final': True,
        'teams': [{'team': 'CLE', 'score': '100', 'home': True},
                  {'team': 'BOS', 'score': '99', 'home': False}]}]
    assert calls == [(nightly.SCOREBOARD.format(date='20261102'), 20)]


def test_local_api_fetch_preserves_existing_transport(monkeypatch, nightly):
    calls = []
    def public_json(*args, **kwargs):
        pytest.fail('Local API must not use ESPN transport')
    def urlopen(request, *, timeout):
        calls.append((request.full_url, timeout))
        assert request.get_header('User-agent') == 'courtside-nightly-report/1'
        return io.BytesIO(json.dumps({'players': []}).encode())
    monkeypatch.setattr('espn.reads.public_json', public_json)
    monkeypatch.setattr(nightly.urllib.request, 'urlopen', urlopen)
    assert nightly.local('today') == {'players': []}
    assert calls == [(nightly.LOCAL_API.format(name='today'), 10)]


def _review_db(tmp_path):
    import sqlite3
    db = sqlite3.connect(tmp_path / 'review.sqlite3')
    db.executescript('''
        CREATE TABLE breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT);
        CREATE TABLE breakout_forecasts (account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT,
            version TEXT, tipoff TEXT, payload TEXT, actual REAL, settled_at TEXT);
        CREATE TABLE add_path_plans (account_id TEXT, season INTEGER, captured_at TEXT, scoring_date TEXT,
            matchup_id INTEGER, payload TEXT);''')
    db.execute("INSERT INTO breakout_forecasts VALUES ('a',2027,1,'e','v','2026-11-06T00:00Z',?,NULL,NULL)",
               (json.dumps({'scoring': [{'stat_id': 0, 'points': 1.0}]}),))
    def game(pid, tipoff, minutes, points, event='g1'):
        db.execute("INSERT INTO breakout_games VALUES ('a',2027,?,?,?)", (pid, event, json.dumps(
            {'stats': {'0': points}, 'dnp': False, 'minutes': minutes, 'event_id': event, 'tipoff': tipoff})))
    for day in ('01', '02', '03', '04'):
        game(1, f'2026-11-{day}T00:00Z', 34, 30, f'old{day}')  # Our starter: 34 recent minutes
        game(7, f'2026-11-{day}T00:00Z', 20, 15, f'old{day}')
    game(1, '2026-11-06T00:00Z', 18, 12)   # Nov 5 ET: blowout, minutes cut
    game(2, '2026-11-06T00:00Z', 30, 7)    # Our add: 7 vs 25 expected
    game(7, '2026-11-06T00:00Z', 22, 31)   # League add before tip: 31 raw
    game(8, '2026-11-06T00:00Z', 30, 40)   # League add after tip: never graded
    plan = {'lock': {'state': 'open'}, 'today_action': {'kind': 'hold', 'steps': []},
            'plan': {'gain': 12.0, 'days': [{'date': '2026-11-05', 'points': 55.0, 'credited_starts': 2,
                                             'starters': [1, 2]}]},
            'baseline': {'days': [{'date': '2026-11-05', 'points': 50.0, 'credited_starts': 2, 'starters': [1, 3]}]}}
    db.execute("INSERT INTO add_path_plans VALUES ('a',2027,'2026-11-05T22:00:00+00:00','2026-11-05',3,?)",
               (json.dumps(plan),))
    db.commit()
    return db


def test_postgame_review_grades_after_acquisition_and_flags_hypotheses(tmp_path, nightly):
    db = _review_db(tmp_path)
    tip = '2026-11-06T00:00Z'
    ms = lambda stamp: int(nightly._ms(stamp))
    simulation = {'team_ids': [3, 9], 'performance': [{
        'date': '2026-11-05', 'state': 'final', 'actual': [19.0, 40.0], 'counting_expected': [60.0, 45.0],
        'players': [[
            {'id': 1, 'name': 'Starter', 'slot': 0, 'pregame_expected': 30.0, 'actual': 12.0, 'injury': 'ACTIVE',
             'box': {'min': 18.0}, 'game': {'event_id': 'g1', 'start': tip}},
            {'id': 2, 'name': 'Added', 'slot': 1, 'pregame_expected': 25.0, 'actual': 7.0, 'injury': 'DAY_TO_DAY',
             'box': {'min': 30.0}, 'game': {'event_id': 'g1', 'start': tip}}], []],
        'lineup': [{'left_out': [{'id': 3, 'name': 'Benched', 'expected': 20.0, 'actual': 22.0,
                                  'injury': 'ACTIVE', 'game': {'event_id': 'g2', 'start': tip}}]}, {}]}]}
    radar = {'events': [
        {'date': ms('2026-11-05T18:00Z'), 'actions': [{'kind': 'ADD', 'team_id': 3, 'player_id': 2, 'player': 'Added'},
                                                    {'kind': 'DROP', 'team_id': 3, 'player_id': 5, 'player': 'Gone'}]},
        {'date': ms('2026-11-05T19:00Z'), 'actions': [{'kind': 'ADD', 'team_id': 4, 'player_id': 7, 'player': 'Rival'}]},
        {'date': ms('2026-11-06T01:00Z'), 'actions': [{'kind': 'ADD', 'team_id': 5, 'player_id': 8, 'player': 'Late'}]},
        {'date': ms('2026-11-03T18:00Z'), 'actions': [{'kind': 'ADD', 'team_id': 6, 'player_id': 7, 'player': 'Old'}]}]}
    review = {'hindsight': [{'recorded_at': '2026-11-05T16:00:00+00:00', 'status': 'shadow_swap',
                             'add': {'name': 'Added'}, 'drop': {'name': 'Gone'}, 'effective_date': '2026-11-05',
                             'through': '2026-11-08', 'expected': 9.0, 'add_points': 7.0, 'drop_points': None,
                             'delta': None, 'complete': False, 'settled': False}],
              'eye_test': {'steps': [{'recorded_at': '2026-11-05T16:00:00+00:00', 'call': 'caution'}]}}
    games = [{'id': 'g1', 'teams': [{'score': '130'}, {'score': '100'}]},
             {'id': 'g2', 'teams': [{'score': '101'}, {'score': '99'}]}]

    result = nightly.postgame_review(date(2026, 11, 5), games, simulation, radar, review, db)

    assert result['team_points'] == {'ours': 19.0, 'ours_expected': 60.0, 'opponent': 40.0, 'opponent_expected': 45.0}
    moves = {m['player']: m for m in result['our_moves']}
    assert moves['Added']['status'] == 'credited' and moves['Added']['points'] == 7.0
    assert moves['Gone']['points'] is None  # no saved box: unknown, never zero
    assert [(m['player'], m['points'], m['beat_ours']) for m in result['league_moves']] == [('Rival', 31.0, True)]
    assert result['league_moves_without_slate_points'] == 1  # 'Late' was added after tipoff
    assert result['pregame_plan']['plan_day'] == {'forecast_points': 55.0, 'credited_starts': 2,
                                                  'actual_points': 19.0, 'unknown_starters': 0}
    assert result['pregame_plan']['no_move_day']['actual_points'] == 34.0  # benched player's 22 counts as the alternative
    assert result['autopilot_steps'][0]['eye_test'] == 'caution'
    flags = {(f['player'], f['flag']) for f in result['data_flags']}
    assert flags == {('Starter', 'projection miss: 12 vs 30.0 expected'),
                     ('Starter', 'minutes 18 vs 34 recent (low)'),
                     ('Starter', 'blowout by 30: garbage time suspected'),
                     ('Added', 'projection miss: 7 vs 25.0 expected'),
                     ('Added', 'injury status DAY_TO_DAY: temporary absence or minutes limit possible')}


def test_postgame_review_waits_for_a_final_benchmark(tmp_path, nightly):
    db = _review_db(tmp_path)
    simulation = {'performance': [{'date': '2026-11-05', 'state': 'live'}]}
    assert nightly.postgame_review(date(2026, 11, 5), [], simulation, {}, {}, db)['available'] is False


def test_review_reaches_the_model_prompt_without_a_real_call(monkeypatch, tmp_path, nightly):
    calls = []
    class Done:
        returncode, stderr = 0, ''
        stdout = json.dumps({'result': 'Brief.\n\nHypotheses to test\n- x', 'total_cost_usd': 0.7, 'num_turns': 3})
    monkeypatch.setattr(nightly.subprocess, 'run', lambda cmd, **kw: calls.append(cmd) or Done())
    monkeypatch.setattr(nightly, 'REPORT_DIR', tmp_path)
    monkeypatch.setattr(nightly, 'DATA_DIR', tmp_path)
    context = {'date': '2026-11-05', 'generated_at': 'now', 'autopilot': None,
               'postgame_review': {'available': True, 'data_flags': [{'player': 'P', 'flag': 'f'}]}}
    nightly.run_model(context, tmp_path / 'out.md')
    assert '"postgame_review":{"available":true' in calls[0][-1]
    assert 'Hypotheses to test' in nightly.SYSTEM_PROMPT
    assert (tmp_path / 'out.md').read_text().endswith('Hypotheses to test\n- x\n')
