"""role-price-v1 (owner 2026-11-15): borrowed-role price, the stream margin, the off switch and step whys.

Synthetic cards only; no network, credentials or transactions.
"""
from datetime import timedelta
import json

import pytest

from courtside import add_path, autopilot, market, next_week
from test_add_path import NOW, card, plan, schedule


@pytest.fixture(autouse=True)
def flat_availability(monkeypatch):
    monkeypatch.setenv('COURTSIDE_ACTIVE_AVAILABILITY', 'flat-0.97')


def strip(result):
    """Everything a consumer reads, minus timing and the echoed basis."""
    out = {k: v for k, v in result.items() if k not in ('runtime_ms', 'basis')}
    out['replay_inputs'] = {k: v for k, v in result['replay_inputs'].items() if k != 'basis'}
    return json.dumps(out, sort_keys=True, default=str)


def decision(result):
    return [(s['add']['id'], s['drop']['id'], s['effective_date'], s['gain']) for s in result['plan']['steps']], \
        {k: result['plan'][k] for k in ('gain', 'net', 'pool_x08_gain', 'keep_cost_spent')}


def test_stream_must_beat_the_incumbent_beyond_the_pool_margin():
    one_day = schedule([1, 2])
    # 23 vs 20: a +2.9 stream at full value, but at 80% (18.4) it loses to holding.
    assert [s['add']['id'] for s in plan([card(1, 20)], [card(2, 23)], one_day, budget=1)['plan']['steps']] == [2]
    held = plan([card(1, 20)], [card(2, 23)], one_day, budget=1, margin=.8)
    assert held['blocked_reason'] is None and held['plan']['steps'] == []
    # 30 vs 20 survives the margin; the step and plan are reported at full value.
    kept = plan([card(1, 20)], [card(2, 30)], one_day, budget=1, margin=.8)
    step = kept['plan']['steps'][0]
    assert step['add']['id'] == 2 and step['add']['projection'] == 30
    assert step['gain'] == 9.7 and step['gain_at_margin'] == 3.88
    assert kept['plan']['gain'] == 9.7 and kept['plan']['margin']['net'] == 3.88
    assert kept['plan']['pool_x08_gain'] == 3.88


def test_margin_comes_from_the_basis_and_off_reproduces_the_prior_plan():
    roster = [card(1, 12), card(2, 14)]
    pool = [card(3, 25), card(4, 24), card(5, 19)]
    days = schedule([1, 3, 5], [2, 4], [1, 2, 3], [4, 5])
    prior = plan(roster, pool, days, budget=3)
    off = plan(roster, pool, days, budget=3, basis={'stream_margin': None})
    tagged = plan(roster, [dict(p, role={'label': 'steady', 'source': 'role-v1'}) for p in pool], days, budget=3)
    assert prior['plan']['steps'] and strip(prior) == strip(off)
    assert decision(prior) == decision(tagged)  # Role tags alone are display: no price, no change.
    on = plan(roster, pool, days, budget=3, basis={'stream_margin': .8})
    assert on['plan']['margin']['pool'] == .8 and 'margin' not in prior['plan']


def test_borrowed_role_prices_lower_from_the_teammates_return():
    days = schedule([1, 2, 3], [1, 2, 3])
    back = days[1]['date']
    borrowed = card(2, 30, role_price={'from': back, 'factor': .5, 'why': 'borrowed'})
    # Full value: 30+30 beats 23+23. Borrowed: 30+15 loses to a steady 23+23.
    assert plan([card(1, 5)], [card(2, 30), card(3, 23)], days, budget=1)['plan']['steps'][0]['add']['id'] == 2
    assert plan([card(1, 5)], [borrowed, card(3, 23)], days, budget=1)['plan']['steps'][0]['add']['id'] == 3
    available, _ = market.scheduled_day([borrowed], days, {0: 1}, NOW, 1, as_of=days[0]['date'])
    assert available[0]['mean'] == 15.0


def test_keep_credit_counts_borrowed_games_at_the_factor():
    through = schedule([1])[0]['date']
    later = {(NOW.date() + timedelta(days=i)).isoformat(): [7] for i in range(1, 8)}
    base = card(7, 30, keep_schedule=later, keep_value=30, replacement=20)
    plain = add_path.price(base, through)
    back = (NOW.date() + timedelta(days=4)).isoformat()
    priced = add_path.price(dict(base, role_price={'from': back, 'factor': .5}), through)
    assert plain['keep_cost'] == 70 and plain['keep_components']['games'] == 7
    assert priced['keep_components']['games'] == 5.0  # 3 full games, then 4 at half.
    assert priced['keep_cost'] == 50 and priced['keep_components']['role']['factor'] == .5


def test_role_tags_price_only_a_borrowed_role_with_a_return_date():
    rows = {
        1: {'id': 1, 'status': 'ok', 'trend': 'growing', 'cause': 'teammate out', 'minutes': 30.0, 'prior_minutes': 20.0,
            'covering': ['Jalen Duren'], 'returns': {'Jalen Duren': '2026-11-24'}},
        2: {'id': 2, 'status': 'ok', 'trend': 'shrinking', 'cause': None, 'minutes': 20.0, 'prior_minutes': 28.0},
        3: {'id': 3, 'status': 'thin', 'trend': None, 'returns': {'Star': '2026-11-18'},
            'trajectory': {'label': 'growing', 'cause': 'teammate out', 'established': 18.0, 'now': 30.0}},
        4: {'id': 4, 'status': 'thin', 'trajectory': {'label': 'unclear', 'cause': None, 'established': 26, 'now': 21}},
        5: {'id': 5, 'status': 'ok', 'trend': 'growing', 'cause': 'teammate out', 'minutes': 30.0, 'prior_minutes': 20.0,
            'covering': ['No Date'], 'returns': {'No Date': None}},
    }
    role = {'status': 'ok', 'players': rows}
    cards = {c['id']: c for c in autopilot.apply_role([{'id': i} for i in range(1, 7)], role, price=True)}
    assert cards[1]['role_price'] == {'from': '2026-11-24', 'factor': .667, 'why': 'borrowed: Jalen Duren back 11-24'}
    assert cards[3]['role_price']['factor'] == .6 and cards[3]['role']['source'] == 'role-v1.1'
    assert 'role_price' not in cards[2] and cards[2]['role']['label'] == 'shrinking'
    assert 'role_price' not in cards[4] and cards[4]['role']['label'] == 'unclear'
    assert 'role_price' not in cards[5]  # Unknown return: no price.
    assert 'role' not in cards[6]
    ours = autopilot.apply_role([{'id': 1}], role, price=False)[0]
    assert ours['role']['borrowed'] and 'role_price' not in ours  # Rostered players are never discounted.
    off = autopilot.apply_role([{'id': 1, 'role_price': {'stale': True}}], {'status': 'off', 'players': {}}, price=False)
    assert off == [{'id': 1}]


def test_switch_defaults_on_and_rejects_other_values():
    assert autopilot.parse({})['role_trajectory'] == 'on'
    assert autopilot.parse({'role_trajectory': 'off'})['role_trajectory'] == 'off'
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'role_trajectory': 'maybe'})


def test_role_read_is_sql_only_fresh_and_off_when_switched_off(tmp_path):
    import sqlite3
    db = sqlite3.connect(tmp_path/'t.sqlite3')
    assert autopilot.role_read(db, NOW)['status'] == 'unavailable'
    db.execute('CREATE TABLE role_runs (day TEXT PRIMARY KEY, captured_at TEXT, payload TEXT)')
    db.execute('INSERT INTO role_runs VALUES (?,?,?)', ('2026-10-20', (NOW - timedelta(hours=40)).isoformat(),
                                                       json.dumps({'players': [{'id': 9, 'status': 'ok'}]})))
    assert autopilot.role_read(db, NOW)['status'] == 'stale'
    db.execute('INSERT INTO role_runs VALUES (?,?,?)', ('2026-10-21', (NOW - timedelta(hours=2)).isoformat(),
                                                       json.dumps({'players': [{'id': 9, 'status': 'ok'}]})))
    fresh = autopilot.role_read(db, NOW)
    assert fresh['status'] == 'ok' and 9 in fresh['players']
    assert autopilot.role_read(db, NOW, enabled=False) == {**fresh, 'status': 'off', 'as_of': None, 'players': {}}


def test_step_why_names_days_roles_and_flags():
    path = [{'effective_date': '2026-11-16', 'credited_games': ['2026-11-16', '2026-11-18'],
             'add': {'id': 2, 'waivers': True, 'fragility': .3, 'role': {'label': 'steady'},
                     'role_price': {'why': 'borrowed: Duren back 11-24'}},
             'drop': {'id': 1, 'keep_cost': 5.3, 'role': {'label': 'steady'}}},
            {'effective_date': '2026-11-20', 'credited_games': ['2026-11-20'],
             'add': {'id': 3, 'role': {'label': 'growing', 'cause': 'rotation'}}, 'drop': {'id': 2}}]
    first = next_week.why(path[0], path, '2026-11-22')
    assert first['held_days'] == 4 and first['why'].startswith('holds 4d · starts 2 · add steady · drop steady (keep 5)')
    assert 'off waivers: only if no team claims him' in first['flags'] and 'fragile 0.30' in first['flags']
    assert 'borrowed: Duren back 11-24' in first['why']
    last = next_week.why(path[1], path, '2026-11-22')
    assert last['held_days'] == 3 and 'to end' in last['why'] and 'drop role unknown' in last['why']
