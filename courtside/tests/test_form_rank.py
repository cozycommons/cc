"""Prospective shadow ranking and zero-for-missed-team-game outcomes, offline."""
import json
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest
from courtside import form_rank, saved_evidence, board_verdict

AT = datetime(2026, 11, 13, 18, tzinfo=timezone.utc)


def inputs():
    cards = [{'id': i, 'name': f'P{i}', 'team': 1, 'status': 'FREEAGENT', 'injury': 'ACTIVE'} for i in range(1, 6)]
    saved = {'available': cards, 'basis_values': {'source': 'autopilot', 'values': {str(i): 30-i for i in range(1, 6)}}}
    days = {f'2026-11-{d}': [1] if d in (14, 16) else [] for d in range(14, 21)}
    played = {i: [(AT-timedelta(days=d), float(i*5)) for d in range(5, 0, -1)] for i in range(1, 6)}
    return saved, days, played


def test_fixed_heat5_common_pool_and_deterministic_ranks():
    saved, days, played = inputs()
    saved['available'][4]['price_label'] = 'fallback, unproven'
    result = form_rank.rankings(saved, days, played, AT)
    assert [p['id'] for p in result['baseline']] == [1, 2, 3]
    assert [p['id'] for p in result['heat5']] == [5, 4, 3]
    assert result['heat5'][0]['price_label'] == 'fallback, unproven'
    assert result['start'] == '2026-11-14' and result['end'] == '2026-11-20'
    played[5] = played[5][-4:]
    del saved['basis_values']['values']['4']
    result = form_rank.rankings(saved, days, played, AT)
    assert result['pool_n'] == 3 and len(result['excluded']) == 2
    saved['available'][0]['status'] = 'WAIVERS'
    assert form_rank.rankings(saved, days, played, AT)['status'] == 'blocked'
    del days['2026-11-20']
    assert 'calendar' in form_rank.rankings(saved, days, played, AT)['reason']


def test_team_game_denominator_counts_missed_games_and_rival_takes():
    saved, days, played = inputs()
    freeze = form_rank.rankings(saved, days, played, AT)
    freeze['frozen_at'] = AT.isoformat()
    def game(day, pts):
        return {'tip': AT.replace(day=day), 'observed': AT.replace(day=day)+timedelta(hours=5), 'dnp': False, 'stats': {0: pts}}
    lines = {i: [game(14, i*10)] for i in range(1, 6)}
    teams = {1: [game(14, 1), game(16, 1)]}
    adds = [{'id': 5, 'team_id': 7, 'at': AT+timedelta(days=2)}]
    now = AT+timedelta(days=10)
    points = lambda stats, _: stats[0]
    row = form_rank.score_freeze(freeze, lines, points, [], now, adds, teams)
    assert row['complete'] and row['difference'] == 10
    assert row['heat5'][0]['realized'] == 25  # 50 points / two team games, one missed.
    assert len(row['heat5'][0]['rival_adds']) == 1
    assert not form_rank.score_freeze(freeze, lines, points, [], AT+timedelta(days=7), adds, teams)['complete']
    assert not form_rank.score_freeze(freeze, lines, points, [], now, adds, {1: teams[1][:1]})['complete']


def test_daily_freezes_are_immutable_and_outcomes_withheld_before_judge():
    db = sqlite3.connect(':memory:')
    form_rank.init(db)
    saved, days, played = inputs()
    freeze = form_rank.rankings(saved, days, played, AT)
    freeze['frozen_at'] = AT.isoformat()
    saved_evidence.append(db, form_rank.TABLE, {'id': 'a', 'season': 2027}, AT.isoformat(), '2026-11-13', 0, freeze)
    with pytest.raises(sqlite3.IntegrityError, match='append only'):
        db.execute(f'UPDATE {form_rank.TABLE} SET payload=?', ('{}',))
    report = form_rank.report(db, 'a', 2027, AT+timedelta(days=20), {}, lambda *_: 99, [], [], {})
    assert report['status'] == 'pending' and report['days'] == [] and report['mean_difference'] is None


def test_board_replays_saved_corrections_and_labels_fallback(monkeypatch):
    cards = [{'id': i, 'status': 'FREEAGENT', 'injury': 'ACTIVE'} for i in range(1, 5)]
    inputs = {'roster': [], 'pool': [{'id': 2, 'projection': 18, 'price_label': 'fallback, unproven'}],
              'slates': [], 'payload': {}, 'rules': {}, 'through': '2026-11-15', 'shrink': .9, 'basis': {}}
    saved = {'as_of': AT.isoformat(), 'basis_values': {'source': 'autopilot', 'values': {'2': 16}},
             'add_plan': {'replay_inputs': inputs, 'basis': {'denied': [4]},
                          'lock': {'earliest_effective_date': '2026-11-13'},
                          'plan': {'steps': [{'add': {'id': 1}}], 'net': 22}}}
    def build(roster, pool, slates, payload, now, rules, through, **kwargs):
        assert pool[0]['projection'] == 18 and kwargs['first']['add_id'] == 2
        return {'blocked_reason': None, 'plan': {'steps': [{'add': {'id': 2}}], 'net': 3}}
    monkeypatch.setattr(board_verdict.add_path, 'build', build)
    result = board_verdict.verdicts(saved, cards)
    assert [result[i]['verdict'] for i in range(1, 5)] == ['planned', 'passed', 'unknown', 'passed']
    assert '+3.0' in result[2]['reason'] and '+22.0' in result[2]['reason']
    assert result[2]['price_label'] == 'fallback, unproven'
    assert inputs['pool'][0]['projection'] == 18


def test_capture_freezes_only_once_per_day(monkeypatch):
    from courtside import analytics_context
    saved, days, played = inputs()
    saved['as_of'] = AT.isoformat()
    class Store:
        db = sqlite3.connect(':memory:')
        def get_preference(self, key, default):
            return saved
    store = Store()
    store.db.execute('CREATE TABLE accounts (id,season)')
    store.db.execute("INSERT INTO accounts VALUES ('a',2027)")
    monkeypatch.setattr(analytics_context, 'cached_schedule', lambda *_: {'days': days})
    monkeypatch.setattr(form_rank.free_agent_form, 'games', lambda *_: played)
    assert form_rank.capture(store, AT)['status'] == 'saved'
    saved['basis_values']['values']['1'] = 99
    assert form_rank.capture(store, AT+timedelta(minutes=5))['status'] == 'current'
    frozen = json.loads(store.db.execute(f'SELECT payload FROM {form_rank.TABLE}').fetchone()[0])
    assert frozen['baseline'][0]['baseline'] == 29


def test_judge_gate_requires_28_scored_pairs_and_keeps_daily_differences():
    db = sqlite3.connect(':memory:')
    form_rank.init(db)
    saved, days, played = inputs()
    freeze = form_rank.rankings(saved, days, played, AT)
    freeze['frozen_at'] = AT.isoformat()
    now = AT.replace(month=12, day=18)
    game = lambda d: {'tip': AT.replace(day=d), 'observed': AT.replace(day=d), 'dnp': False, 'stats': {0: 10}}
    teams = {1: [game(14), game(16)]}
    for i in range(28):
        stamp = (AT+timedelta(minutes=i)).isoformat()
        saved_evidence.append(db, form_rank.TABLE, {'id': 'a', 'season': 2027}, stamp,
                              f'fixture-{i}', 0, freeze)
    blocked = form_rank.report(db, 'a', 2027, now, {}, lambda *_: 10, [], [], {})
    assert blocked['status'] == 'pending' and blocked['days'] == []
    scored = form_rank.report(db, 'a', 2027, now, {}, lambda *_: 10, [], [], teams)
    assert scored['status'] == 'scored' and scored['scored_days'] == 28
    assert scored['mean_difference'] == 0 and scored['meets_bar'] is False
    assert len(scored['days']) == 28
