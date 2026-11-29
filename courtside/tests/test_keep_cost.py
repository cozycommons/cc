"""Keep costs change planning, never transaction authorization."""
from copy import deepcopy
from datetime import timedelta

import pytest
from courtside import add_path, autopilot
from test_add_path import NOW, card, plan, schedule


def test_low_cost_soft_hold_beats_more_expensive_unheld_and_never_drop():
    roster = [card(1, 10, protected=True, never_drop=False, keep_cost=0),
              card(2, 12, never_drop=False, keep_cost=100),
              card(3, 1, never_drop=True, keep_cost=0)]
    result = plan(roster, [card(4, 40, keep_cost=10)], schedule([1, 2, 3, 4]), budget=1)
    assert 3 not in result['bounds']['drop_ids']
    assert result['plan']['steps'][0]['drop']['id'] == 1
    assert result['plan']['keep_cost_spent'] == 0
    assert result['plan']['keep_cost_retained'] == 10
    assert result['plan']['net'] == result['plan']['gain'] + 10


def test_streamer_residence_nets_zero_and_only_terminal_add_is_credited():
    result = plan([card(1, 1, keep_cost=7)], [card(2, 40, keep_cost=80), card(3, 50, keep_cost=100)],
                  schedule([2], [3]), budget=2)
    assert [s['add']['id'] for s in result['plan']['steps']] == [2, 3]
    assert result['plan']['keep_cost_spent'] == 7
    assert result['plan']['keep_cost_retained'] == 100
    assert result['plan']['net'] == pytest.approx(result['plan']['gain'] - 7 + 100)


def test_same_inputs_same_plan_under_node_budget(monkeypatch):
    monkeypatch.setattr(add_path, 'NODE_BUDGET', 200)
    args = ([card(1), card(2)], [card(i, i*5) for i in range(3, 15)], schedule([1, 3], [2, 4], [5, 6]))
    a, b = plan(*deepcopy(args)), plan(*deepcopy(args))
    a.pop('runtime_ms'); b.pop('runtime_ms')
    assert a == b
    assert not a['truncated']


def test_price_components_and_missing_schedule():
    through = NOW.date().isoformat()
    days = {(NOW.date()+timedelta(days=i)).isoformat(): [1] for i in range(1, 8)}
    p = card(1, keep_value=25, replacement=20, keep_schedule=days)
    priced = add_path.price(p, through)
    assert priced['keep_cost'] == 35
    assert priced['keep_components']['games'] == 7
    days.pop(next(iter(days)))
    assert add_path.price(p, through)['keep_cost'] is None


def test_replay_rebuilds_captured_inputs_and_reports_legacy_unknown(tmp_path):
    import importlib.util
    import json
    from pathlib import Path
    import sqlite3
    spec = importlib.util.spec_from_file_location('keep_cost_replay', Path(__file__).resolve().parents[1]/'scripts/keep_cost_replay.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    path = tmp_path/'backup.sqlite3'
    with sqlite3.connect(path) as db:
        db.execute('CREATE TABLE add_path_plans(account_id,season,captured_at,matchup_id,payload)')
        db.execute('CREATE TABLE autopilot_hold_lists(account_id,computed_at,payload)')
        result = plan([card(1)], [card(2, 40)], schedule([1, 2]), budget=1)
        for stamp, row in [(NOW.isoformat(), result), ((NOW+timedelta(seconds=1)).isoformat(), {'plan': {}})]:
            db.execute('INSERT INTO add_path_plans VALUES(?,?,?,?,?)', ('test',2027,stamp,1,json.dumps(row)))
    with sqlite3.connect(path.as_uri()+'?mode=ro', uri=True) as db:
        rows = module.replay(db)
    assert rows[0]['status'] == 'rebuilt' and rows[0]['changed'] is False
    assert rows[1]['changed'] is None and rows[1]['status'] == 'missing full captured inputs'


def test_free_lane_retained_injured_incumbent_spends_no_keep_cost():
    from test_free_moves import fixture
    roster, pool, days, base = fixture()
    roster[0].update(keep_cost=1000, never_drop=True)
    result = plan(roster, pool, days, payload=base, budget=3)
    assert result['plan']['free_steps'][0]['kind'] == 'ir_add'
    assert result['plan']['keep_cost_spent'] == 0


def test_today_restrictions_expire_but_owner_and_out_protection_do_not():
    cfg = {'pins': {'hold': [3]}}
    roster = [card(1, lineup_locked=True), card(2, injury='DAY_TO_DAY'),
              card(3), card(4, injury='OUT'), card(5)]
    ours, _ = autopilot.keep_cards(roster, [], {'replacement': {'level': 20}},
                                   cfg, {}, {5}, {}, 1)
    assert not ours[0]['never_drop'] and ours[0]['drop_locked_today'] == ['lineup locked today']
    assert not ours[1]['never_drop']
    assert ours[2]['never_drop_reasons'] == ['owner pin']
    assert ours[3]['never_drop_reasons'] == ['OUT']
    assert not ours[4]['never_drop'] and ours[4]['drop_locked_today'] == ['acquired today']
    # Pricing isn't part of this test: give every card a fixed known cost.
    ours = [{**p, 'keep_cost': 0} for p in ours]
    for p in ours:
        p.pop('keep_schedule')
    result = plan(ours[:1], [card(10, 40)], schedule([1, 10], [10]), budget=1)
    assert result['plan']['steps'][0]['effective_date'] == schedule([], [])[1]['date']
    assert result['plan']['steps'][0]['drop']['id'] == 1
    dtd = plan([ours[1]], [card(10, 40)], schedule([10]), budget=1)
    assert dtd['plan']['steps'][0]['drop']['id'] == 2


@pytest.mark.parametrize('keep_cost', [0, 15])
def test_v13_path_is_a_lower_bound_under_keep_objective(monkeypatch, keep_cost):
    import importlib.util
    from pathlib import Path
    spec = importlib.util.spec_from_file_location('replay', Path(__file__).resolve().parents[1]/'scripts/keep_cost_replay.py')
    replay = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(replay)
    roster = [card(1, 5, never_drop=False, keep_cost=keep_cost, drop_locked_today=['acquired today'])]
    pool = [card(2, 35, keep_cost=0), card(3, 45, keep_cost=0), card(4, 50, keep_cost=0)]
    days = schedule([1], [2], [3], [4])
    # The incumbent is useful today; the old engine finds a later multi-stream path.
    from test_add_path import payload, rules
    inputs = dict(roster=roster, pool=pool, slates=days, payload=payload(roster),
                  now=NOW, rules=rules(3), through=days[-1]['date'])
    old = replay.legacy_builder()(**deepcopy(inputs))
    assert len(old['plan']['steps']) == 3
    # Deliberately starve the search: the validated incumbent must still survive.
    monkeypatch.setattr(add_path, 'NODE_BUDGET', 10)
    new = add_path.build(**deepcopy(inputs), basis={'seed_steps': old['plan']['steps']})
    scored = add_path.score_path(roster, pool, old['plan']['steps'], days, inputs['payload'], NOW)
    assert new['plan']['net'] >= scored['objective'] - new['baseline']['points'] - .01
    assert new['seed_accepted']
    again = add_path.build(**deepcopy(inputs), basis={'seed_steps': old['plan']['steps']})
    assert new['plan'] == again['plan']
    # Stale approvals/old paths cannot erase a fresh absolute protection.
    inputs['roster'][0]['never_drop'] = True
    blocked = add_path.build(**inputs, basis={'seed_steps': old['plan']['steps']})
    assert not blocked['seed_accepted']
    assert not blocked['plan']['steps']


def test_holds_text_uses_prices_and_explicit_lock_reasons():
    from courtside import hold_costs
    base = {'keep_components': {'value': 25, 'replacement': 20, 'games': 3, 'horizon': 'next week'},
            'keep_cost': 15, 'cost': None, 'steps': [], 'tiers': [], 'never_drop': False}
    report = {'as_of': NOW.isoformat(), 'saved_gain': 10, 'label': 'Prices',
              'rows': [{**base, 'name': 'Soft hold'},
                       {**base, 'name': 'Locked', 'never_drop': True,
                        'never_drop_reasons': ['ESPN undroppable']}]}
    text = hold_costs.text(report)
    assert 'Soft hold | keep 15 | value 25 | replacement 20 | 3 games | next week' in text
    assert 'LOCKED: ESPN undroppable' in text
    assert 'unknown' not in text and 'not retained' not in text and 'until' not in text


# keep-cost-v2 (owner 2026-11-12): games-missed-v2.1 relative durability scales keep value.
def _week():
    return {(NOW.date()+timedelta(days=i)).isoformat(): [1] for i in range(1, 8)}


def test_fragile_player_keep_cost_drops_below_durable_one_with_same_value():
    through = NOW.date().isoformat()
    base = card(1, keep_value=30, replacement=20, keep_schedule=_week())
    durable = add_path.price({**base, 'keep_durability': {'status': 'ok', 'share': .82, 'factor': 1.06}}, through)
    fragile = add_path.price({**base, 'keep_durability': {'status': 'ok', 'share': .62, 'factor': .80}}, through)
    assert fragile['keep_cost'] == pytest.approx((30*.80-20)*7)
    assert durable['keep_cost'] == pytest.approx((30*1.06-20)*7)
    assert fragile['keep_cost'] < durable['keep_cost']
    assert fragile['keep_components']['durability']['factor'] == .80


def test_missing_history_prices_unscaled_and_flagged_unknown():
    import sqlite3
    risk = autopilot.durability_read(sqlite3.connect(':memory:'), [987654321], NOW)
    assert risk['status'] == 'ok'
    assert risk['players'][987654321] == {'version': 'games-missed-v2.1', 'status': 'unknown', 'factor': 1.0, 'share': None}
    ours, _ = autopilot.keep_cards([card(1, 30)], [], {'replacement': {'level': 20}}, {'pins': {'hold': []}}, {},
                                   set(), _week(), 1, risk['players'])
    # A roster card the read never saw is unknown too, never a block.
    assert ours[0]['keep_durability'] == {'status': 'unknown', 'factor': 1.0, 'share': None}
    v1 = add_path.price({**ours[0], 'keep_durability': None}, NOW.date().isoformat())
    assert add_path.price(ours[0], NOW.date().isoformat())['keep_cost'] == v1['keep_cost'] is not None


def test_durability_off_reproduces_keep_cost_v1():
    import sqlite3
    assert autopilot.durability_read(sqlite3.connect(':memory:'), [1], NOW, enabled=False) == {'status': 'off', 'players': {}}
    ours, _ = autopilot.keep_cards([card(1, 30)], [], {'replacement': {'level': 20}}, {'pins': {'hold': []}}, {},
                                   set(), _week(), 1, None)
    assert 'keep_durability' not in ours[0]
    priced = add_path.price(ours[0], NOW.date().isoformat())
    assert priced['keep_cost'] == round(max(0, ours[0]['keep_value']-20)*7, 2)
    assert 'durability' not in priced['keep_components']


def test_durability_switch_defaults_on_and_rejects_other_values():
    assert autopilot.parse({})['durability'] == 'on'
    assert autopilot.parse({'durability': 'off'})['durability'] == 'off'
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'durability': 'maybe'})


def test_planner_never_cuts_a_hold_list_hold_on_autopilots_basis():
    # holds-absolute-v1 (owner 2026-11-22): a hold whose keep cost rounds to 0 (Lillard under durability) was the
    # planner's cheapest cut. On autopilot's basis only non-holds, or holds expiring this week, can go.
    holds = {'replacement': {'level': 20}, 'holds': [1, 3]}
    roster = [card(1, 30), card(2, 22), card(3, 25, drop_after='2026-11-12T00:00:00+00:00')]
    priced, _ = autopilot.keep_cards(roster, [], holds, {'pins': {'hold': []}}, {}, set(), {}, 1)
    ours, _ = autopilot.keep_cards(roster, [], holds, {'pins': {'hold': []}}, {}, set(), {}, 1, holds_absolute=True)
    assert [p['never_drop'] for p in priced] == [False, False, False]
    assert [p['never_drop_reasons'] for p in ours] == [['hold list'], [], []]
    ours = [{**p, 'keep_cost': 0} for p in ours]
    for p in ours:
        p.pop('keep_schedule')
    result = plan(ours[:2], [card(10, 40)], schedule([1, 2, 10]), budget=1)
    assert 1 not in result['bounds']['drop_ids']
    assert result['plan']['steps'][0]['drop']['id'] == 2
