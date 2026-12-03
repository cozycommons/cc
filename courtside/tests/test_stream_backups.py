"""Contested inventory must produce legal, bounded alternatives, never an order."""
from copy import deepcopy

from courtside import stream_backups
from test_add_path import NOW, card, payload, plan, rules, schedule


def example():
    roster = [card(1, 5)]
    pool = [card(2, 40), card(3, 30), card(4, 25)]
    days = schedule([1], [2, 3, 4])
    ctx = {'roster': roster, 'pool': pool, 'slates': days, 'payload': payload(roster),
           'now': NOW, 'rules': rules(1), 'through': days[-1]['date'], 'shrink': 1}
    saved = {'as_of': NOW.isoformat(), 'date': days[0]['date'], 'our_team': 7,
             'available': [{'id': 2, 'market_inputs': {'percent_change': 3}}]}
    path = plan(roster, pool, days, budget=1)
    return saved, ctx, path


def test_two_backups_preserve_the_cut_date_budget_and_do_not_change_the_selected_plan():
    saved, ctx, path = example()
    before = deepcopy((ctx, path))
    result = stream_backups.report(saved, ctx, path, {})
    assert [r['add_id'] for r in result['rows']] == [3, 4]
    assert [r['without_ids'] for r in result['rows']] == [[2], [2, 3]]
    assert all(r['drop_id'] == 1 and r['date'] == path['plan']['steps'][0]['effective_date']
               and r['requires_owner_yes'] and len(r['steps']) == 1 for r in result['rows'])
    assert result['interest']['label'] == 'rising'
    assert (ctx, path) == before


def test_pins_denials_fraud_and_waivers_are_not_bypassed_for_a_backup():
    saved, ctx, path = example()
    ctx['pool'][1]['fraud_blocked'] = True
    ctx['pool'][2].update(status='WAIVERS', waivers=True)
    result = stream_backups.report(saved, ctx, path, {})
    assert result['rows'] == [] and result['status'] == 'unavailable'
    saved, ctx, path = example()
    result = stream_backups.report(saved, ctx, path, {'denied': {3, 4}})
    assert result['rows'] == []
    result = stream_backups.report(saved, ctx, path, {'pins_hold': {1}})
    assert result['rows'] == []


def test_negative_backups_do_not_become_recommendations():
    saved, ctx, path = example()
    ctx['pool'][1]['projection'] = ctx['pool'][2]['projection'] = 0.1
    # The cut costs more than either incoming player can produce.
    ctx['roster'][0]['keep_cost'] = 100
    result = stream_backups.report(saved, ctx, path, {})
    assert result['status'] == 'hold' and result['rows'] == []


def test_incomplete_search_is_unknown_not_a_hold_verdict(monkeypatch):
    saved, ctx, path = example()
    monkeypatch.setattr(stream_backups.add_path, 'build', lambda *a, **k: {
        'blocked_reason': 'Required first-step search incomplete within node budget.',
        'truncated': True, 'plan': {'steps': []}})
    result = stream_backups.report(saved, ctx, path, {})
    assert result['status'] == 'partial' and result['rows'] == []
    assert 'incomplete' in result['reason']


def test_no_planned_cut_or_blocked_primary_does_not_start_a_search(monkeypatch):
    saved, ctx, path = example()
    def unexpected(*args, **kwargs):
        raise AssertionError('No backup search is needed')
    monkeypatch.setattr(stream_backups.add_path, 'build', unexpected)
    assert stream_backups.report(saved, ctx, {'plan': {'steps': []}}, {})['status'] == 'not_needed'
    assert stream_backups.report(saved, ctx, {**path, 'blocked_reason': 'No adds remaining.'}, {})['reason'] == 'No adds remaining.'
