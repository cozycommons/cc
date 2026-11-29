"""Display-only hold pricing, using the real planner and saved synthetic inputs."""
from copy import deepcopy
from courtside import add_path, hold_costs, whatif
from test_whatif import AP, DATES, DAYS, LIVE, PG, C, card, snapshot


def fixture():
    roster = [card(i, v, 1, [PG, C], status='ONTEAM', on_team=1, protected=True,
                   hold_list={'hold': True, 'reason': 'pundit: add (until 2026-11-08)'})
              for i, v in enumerate([3, 8, 20, 25, 30, 35], 1)]
    saved = snapshot(roster, [card(9, 40, 1, [PG, C])])
    saved['rules'] = {'cap': 1, 'used_matchup': 0, 'remaining_matchup': 1, 'counter_verified': True}
    saved['add_plan']['plan'] = {'gain': 0}
    live = {**LIVE, 'holds': {p['id'] for p in roster}, 'pins_hold': {1, 2, 3, 4, 5, 6}}
    ctx = whatif.context(saved, DAYS, active_play=AP)
    return saved, ctx, live


def test_real_release_prices_gain_and_names_step_without_mutating_snapshot():
    saved, ctx, live = fixture()
    before = deepcopy((saved, ctx, live))
    result = hold_costs.compute(saved, ctx, live)
    low = result['rows'][0]
    assert low['tier'] == 'pin' and low['expiry'] == DATES[2]
    assert low['cost'] > 0 and low['adds_used'] == 1
    assert low['steps'][0]['drop_id'] == 1 and low['steps'][0]['add_id'] == 9
    assert (saved, ctx, live) == before


def test_guarded_never_priced_and_unused_release_costs_zero(monkeypatch):
    saved, ctx, live = fixture()
    live['guarded'] = {1}
    calls = []
    def unused(roster, *args, **kwargs):
        calls.append(roster)
        assert next(p for p in roster if p['id'] == 1)['protected']
        return {'blocked_reason': None, 'plan': {'gain': 99, 'steps': []}, 'truncated': False}
    monkeypatch.setattr(add_path, 'build', unused)
    result = hold_costs.compute(saved, ctx, live)
    assert result['rows'][0]['cost'] is None and result['rows'][0]['tier'] == 'guarded'
    assert len(calls) == 5
    assert all(r['cost'] == 0 for r in result['rows'][1:])


def test_lazy_page_has_separate_key_and_completes_without_a_store(monkeypatch):
    import threading
    saved, ctx, live = fixture()
    entered, release = threading.Event(), threading.Event()
    calls = []
    def compute(*args):
        calls.append(args[0]['as_of'])
        entered.set()
        assert release.wait(2)
        return {'rows': [{'cost': 3}]}
    monkeypatch.setattr(hold_costs, 'compute', compute)
    monkeypatch.setattr(hold_costs, '_LAZY', {})
    first = hold_costs.page(('fixture', saved['as_of']), saved, ctx, live)
    assert first == {'hold_costs': [], 'hold_costs_status': 'pending'}
    assert entered.wait(2)
    assert hold_costs.page(('fixture', saved['as_of']), saved, ctx, live) == first
    # Join this module's one bounded test worker instead of polling its status.
    worker = next(t for t in threading.enumerate() if t.name == 'hold-cost-display')
    release.set()
    worker.join(2)
    assert hold_costs.page(('fixture', saved['as_of']), saved, ctx, live) == {
        'hold_costs': [{'cost': 3}], 'hold_costs_status': 'ready'}
    assert len(calls) == 1


def test_current_cooldown_without_saved_protection_is_a_zero_cost_noop():
    saved, ctx, live = fixture()
    live['same_day'] = {1}
    live['pins_hold'] = set()
    live['holds'] -= {1}
    ctx['roster'][0].update(protected=False, hold_list=None)
    row = hold_costs.compute(saved, ctx, live)['rows'][0]
    assert row['tier'] == 'cooldown' and row['cost'] is None
    assert row['released_gain'] is None  # Only owner pins have release costs.
