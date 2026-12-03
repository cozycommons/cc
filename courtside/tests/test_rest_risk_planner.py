"""Saved rest probabilities price only the named planner dates, with a reversible switch."""
import json
import sqlite3
from datetime import timedelta

import pytest

from courtside import autopilot, market
from test_add_path import NOW, card, schedule, plan, steps, payload


def test_date_discount_identity_and_hold_values():
    days = schedule([1], [1])
    p = card(1, 40)
    counts = {0: 1}
    before = [market.day_lineup([p], days, counts, NOW, i)['points'] for i in range(2)]
    adjusted = {**p, 'rest_factor': {days[1]['date']: .5}}
    after = [market.day_lineup([adjusted], days, counts, NOW, i)['points'] for i in range(2)]
    assert before == [38.8, 38.8]
    assert after == [38.8, 19.4]
    assert autopilot.ros_value(p, 1) == autopilot.ros_value(adjusted, 1)
    for invalid in (0, -1, 2, float('nan')):
        adjusted['rest_factor'][days[1]['date']] = invalid
        assert market.day_lineup([adjusted], days, counts, NOW, 1)['points'] == before[1]


def test_half_second_night_changes_the_selected_add():
    roster = [card(1, 1)]
    days = schedule([2, 3], [2, 4])
    pool = [card(2, 20), card(3, 30), card(4, 30)]
    assert steps(plan(roster, pool, days, budget=1))[0]['add']['id'] == 2
    pool[0]['rest_factor'] = {days[1]['date']: .5}
    assert steps(plan(roster, pool, days, budget=1))[0]['add']['id'] == 3


def test_saved_run_freshness_account_scope_and_switch():
    db = sqlite3.connect(':memory:')
    assert autopilot.rest_read(db, 'a', 2027, NOW)['factors'] == {}
    db.execute('CREATE TABLE rest_risk_runs(seq INTEGER PRIMARY KEY, computed_at, payload)')
    rows = [{'id': 1, 'date': '2026-10-22', 'night': 'second', 'p_sit': .5},
            {'id': 2, 'date': '2026-10-21', 'night': 'first', 'p_sit': .2},
            {'id': 3, 'date': '2026-10-21', 'night': 'other', 'p_sit': .9}]
    db.execute('INSERT INTO rest_risk_runs VALUES(1,?,?)',
               (NOW.isoformat(), json.dumps({'account_id': 'a', 'season': 2027, 'players': rows})))
    rest = autopilot.rest_read(db, 'a', 2027, NOW)
    assert rest['factors'] == {'1': {'2026-10-22': .5}, '2': {'2026-10-21': .8}}
    assert 'rest_factor' not in autopilot.apply_rest([card(9)], rest)[0]
    for account, at, enabled in [('b', NOW, True), ('a', NOW+timedelta(hours=37), True),
                                  ('a', NOW-timedelta(seconds=1), True), ('a', NOW, False)]:
        read = autopilot.rest_read(db, account, 2027, at, enabled=enabled)
        assert read['factors'] == {}
        assert autopilot.apply_rest(autopilot.apply_rest([card(1)], rest), read) == [card(1)]
    assert autopilot.parse({})['rest_risk'] == 'on'
    assert autopilot.config_fingerprint(autopilot.parse({})) != autopilot.config_fingerprint(autopilot.parse({'rest_risk': 'off'}))
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'rest_risk': 'invalid'})


def test_snapshot_baseline_is_validated_before_current_switch_reprices(tmp_path):
    from courtside import whatif, rest_risk
    from courtside.storage import SQLiteStore
    from test_whatif import snapshot, roster, DAYS, DATES, NOW as CAPTURE, AP
    store = SQLiteStore(tmp_path/'db.sqlite3')
    store.db.execute("INSERT INTO accounts(id,label,league_id,season,cookies) VALUES('a','test',1,2027,X'00')")
    saved = snapshot(roster(), [])
    saved['add_plan']['basis']['rest_risk'] = {'factors': {'3': {DATES[1]: .5}}}
    ctx = whatif.context(saved, DAYS, active_play=AP)
    saved['add_plan']['baseline'] = {'points': sum(whatif.day(ctx, ctx['roster'], i)['points'] for i in range(3))}
    rest_risk.save(store.db, {'account_id': 'a', 'season': 2027, 'computed_at': CAPTURE.isoformat(),
                             'players': [{'id': 3, 'date': DATES[1], 'night': 'second', 'p_sit': .5}]})
    on = whatif.planning_context(store, saved, DAYS, active_play=AP, now=CAPTURE)
    autopilot.update_config(store, CAPTURE, rest_risk='off')
    off = whatif.planning_context(store, saved, DAYS, active_play=AP, now=CAPTURE)
    assert whatif.day(off, off['roster'], 1)['points'] - whatif.day(on, on['roster'], 1)['points'] == pytest.approx(10*AP)
    store.close()


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")
