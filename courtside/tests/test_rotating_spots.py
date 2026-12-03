"""rotating-spots-v1: the lowest-valued eligible players are droppable for streaming."""
import json
import sys
from datetime import datetime, timedelta, timezone

import pytest

from courtside import autopilot
from courtside.pickup_assessment import assess_pickups
from courtside.roster_policy import get_policy
from courtside.storage import SQLiteStore
from test_add_path import NOW, card, payload, plan, rules, schedule
from test_planner_basis import ACCOUNT, corrected

CFG = {**autopilot.DEFAULTS, 'rotating_spots': 2, 'pins': {'hold': [], 'droppable': []}}  # Two spots, as these cases are written.
POOL = [card(20, 22), card(21, 18), card(22, 17)]  # Bar 19.6 at shrink 1.
GRIMES, BROWN = 1, 20


@pytest.fixture
def store():
    s = SQLiteStore(':memory:')
    s.db.execute('INSERT INTO season_schedules VALUES(?,?,?,?)', (2027, NOW.isoformat(), NOW.isoformat(),
        json.dumps({'days': {(NOW.date()+timedelta(days=i)).isoformat(): [] for i in range(30)}})))
    s.db.commit()
    yield s
    s.close()


def held(pid, mean, **kw):
    return card(pid, mean, status='ONTEAM', on_team=3, **kw)


def holds(roster, *, cfg=CFG, policy=None, **kw):
    return autopilot.hold_list(roster, POOL, shrink=1.0, cfg=cfg, policy=policy or {}, now=NOW, **kw)


def test_rotation_takes_the_lowest_eligible_values_with_ties_by_id():
    roster = [held(1, 40), held(2, 25), held(3, 25), held(4, 30), held(5, 21), held(6, 60)]
    result = holds(roster)
    assert result['rotating']['players'] == [5, 2]  # 21, then 25 with the lower id.
    assert result['droppable'] == [2, 5] and 3 in result['holds']
    reasons = {p['id']: p['reason'] for p in result['players']}
    assert reasons[5].startswith('Rotating spot 1 of 2') and 'droppable for streaming' in reasons[5]
    assert {p['id']: p['rotating'] for p in result['players']} == {1: None, 2: 2, 3: None, 4: None, 5: 1, 6: None}


def test_owner_protections_ir_and_todays_adds_never_rotate():
    roster = [held(1, 21), held(2, 22), held(3, 23), held(4, 24), held(5, 25, slot=13),
              held(6, 26, injury='DAY_TO_DAY'), held(7, 27, protected=True), held(8, 28), held(9, 29), held(10, 30)]
    policy = {'protected_players': [{'id': 1}], 'guarded_holds': [{'id': 2}]}
    cfg = {**CFG, 'pins': {'hold': [3], 'droppable': []}}
    result = holds(roster, cfg=cfg, policy=policy, cooldown={4})
    # Policy protection, guarded hold, pin, today's add and IR fill the bottom five (spots 2 + 3), and
    # non-ACTIVE and protected cards are skipped too, so v1.2 rotates no one rather than reach 28 and 29.
    assert result['rotating']['players'] == []
    assert {1, 2, 3, 4, 5, 6, 7, 8, 9, 10} <= set(result['holds']) and result['droppable'] == []


def test_pundit_shop_and_patience_holds_keep_protection_and_pass_the_spot_down():
    # Values sit within ROTATING_BAR_SLACK of the 19.6 bar, so the passed-down spots stay legal under v1.3.
    roster = [held(1, 20), held(2, 20.5), held(3, 21, patient_hold=True), held(4, 21.5), held(5, 22), held(6, 40)]
    tips = {1: {'reason': 'pundit: Small Guy hold 2026-11-05', 'hold_until': '2026-11-09T08:00:00+00:00'}}
    _, _, players = autopilot._holds(roster, POOL, 1.0, CFG, set(), {}, tips, {2: 'shop: 40 FPTS'})
    by_id = {p['id']: p for p in players}
    # Off the rotation they clear the bar, so the bar holds them; a below-bar one keeps its own reason.
    assert by_id[1]['rotating'] is None and by_id[1]['hold']
    assert by_id[2]['rotating'] is None and by_id[2]['hold']
    assert by_id[3]['rotating'] is None and by_id[3]['hold'] and by_id[3]['reason'].startswith('Draft patience')
    assert (by_id[4]['rotating'], by_id[5]['rotating']) == (1, 2) and not by_id[4]['hold'] and not by_id[5]['hold']


def test_pundit_held_lowest_passes_his_spot_through_both_passes():
    # Player 1 is lowest and pundit-held: the spot passes to 2 and 3, and the without-pundit pass agrees.
    roster = [held(1, 21, projection_pre_pundit=21, pundit_adjustment=0.5), held(2, 22), held(3, 23), held(4, 40)]
    evidence = {'version': 'x', 'status': 'ok', 'players': {1: {
        'hold_until': '2026-11-09T08:00:00+00:00', 'adjustment': 0.5,
        'takes': [{'stance': 'hold', 'creator': 'small_guy', 'published_at': '2026-11-05T18:00:00+00:00'}]}}}
    result = holds(roster, pundit=evidence)
    assert result['rotating']['version'] == 'rotating-spots-v1.3'
    assert result['rotating']['players'] == [2, 3] and result['droppable'] == [2, 3]
    assert 1 in result['holds']


def test_zero_spots_restores_the_old_guard(store, monkeypatch, tmp_path, capsys):
    roster = [held(1, 40), held(2, 25), held(5, 21)]
    old = holds(roster, cfg={**CFG, 'rotating_spots': 0})
    assert old['holds'] == [1, 2, 5] and old['droppable'] == [] and old['rotating']['players'] == []
    assert all(p['reason'] == f"value {p['value']} clears bar {old['bar']}." for p in old['players'])
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'rotating_spots': -1})

    from courtside import cli
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr(cli, 'EspnClient', lambda *a, **k: pytest.fail('config must not construct ESPN'))
    monkeypatch.setattr(sys, 'argv', ['courtside', 'autopilot', '--rotating-spots', '0'])
    cli.main()
    assert json.loads(capsys.readouterr().out)['rotating_spots'] == 0


def grimes_shaped():
    """Saturday then Sunday. Grimes plays only Sunday; Mikel Brown Jr. plays both. Everyone clears the bar."""
    roster = [held(GRIMES, 21, name='Quentin Grimes'), held(2, 40), held(3, 35), held(4, 30)]
    pool = [card(BROWN, 22, name='Mikel Brown Jr.'), card(21, 18), card(22, 17)]
    days = schedule([2, 3, 4, BROWN, 21], [GRIMES, 2, 3, 4, BROWN, 21, 22])
    return roster, pool, days, payload(roster, starters=4)


def test_grimes_for_brown_is_planned_with_two_rotating_spots(store, monkeypatch):
    roster, pool, days, league = grimes_shaped()
    corrected(monkeypatch, {}, bias=0.0)
    autopilot.update_config(store, NOW, rotating_spots=0)
    off = autopilot.planner_basis(store, ACCOUNT, roster, pool, [], 1.0, get_policy(store), [], NOW)
    assert all(c['protected'] for c in off['roster'])  # The old guard: all clear the bar, nobody droppable.
    assert all(p['never_drop_reasons'] == ['hold list'] for p in off['roster'])

    autopilot.update_config(store, NOW, rotating_spots=2)
    planned = autopilot.planner_basis(store, ACCOUNT, roster, pool, [], 1.0, get_policy(store), [], NOW)
    assert planned['basis']['rotating']['players'] == [GRIMES, 4]
    result = plan(planned['roster'], planned['pool'], days, budget=1, payload=league, basis=planned['basis'])
    assert result['version'] == 'add-path-v1.5' and GRIMES in result['bounds']['drop_ids']
    [step] = result['plan']['steps']
    assert (step['drop']['id'], step['add']['id'], step['drop']['rotating']) == (GRIMES, BROWN, 1)
    assert step['effective_date'] == days[0]['date'] and result['plan']['gain'] > 15

    pickups = assess_pickups(planned['roster'], planned['pool'], days, league, NOW, rules(1), days[-1]['date'],
                             {'baseline': None, 'missing_projections': []}, basis=planned['basis'])
    top = pickups['candidates'][0]
    assert pickups['version'] == 'schedule-swap-v2.2' and top['drops'][0]['id'] == GRIMES
    assert ([a['id'] for a in top['adds']], [d['id'] for d in top['drops']]) == ([BROWN], [GRIMES])


def test_same_day_acquisition_never_rotates_in_radars_basis(store, monkeypatch):
    roster, pool, *_ = grimes_shaped()
    corrected(monkeypatch, {}, bias=0.0)
    autopilot.update_config(store, NOW, rotating_spots=2)
    today = int(datetime(2026, 10, 21, 10, tzinfo=timezone.utc).timestamp() * 1000)  # 03:00 PT Oct 21.
    planned = autopilot.planner_basis(store, ACCOUNT, roster, pool, [], 1.0, get_policy(store), [], NOW,
                                      roster_entries=[{'playerId': GRIMES, 'acquisitionDate': today}])
    # Player 4 (30) is in the bottom two himself and keeps his spot; v1.3 stops Grimes's spot passing down
    # to 35, a core starter far above the bar (the Podziemski case, 2026-11-09).
    assert planned['basis']['rotating']['players'] == [4]
    assert next(c for c in planned['roster'] if c['id'] == GRIMES)['protected']
    # After today's lock every drop is next-day, so the same-day add rotates again.
    tonight = autopilot.planner_basis(store, ACCOUNT, roster, pool, [], 1.0, get_policy(store), [], NOW,
                                      roster_entries=[{'playerId': GRIMES, 'acquisitionDate': today}],
                                      drops_today=False)
    assert tonight['basis']['rotating']['players'] == [GRIMES, 4]
    assert not next(c for c in tonight['roster'] if c['id'] == GRIMES)['protected']


def test_a_spot_passes_down_only_within_the_bottom_of_the_roster():
    # Bottom five (spots 2 + 3) are 21, 22, 23, 24, 25; all excluded, so the spot never reaches 30 or 40.
    roster = [held(1, 21), held(2, 22), held(3, 23), held(4, 24), held(5, 25), held(6, 30), held(7, 40)]
    excluded = {1, 2, 3, 4, 5}
    assert autopilot.rotating(roster, 1.0, CFG, excluded) == {}
    assert autopilot.rotating(roster, 1.0, CFG, {1, 2, 3}) == {4: 1, 5: 2}


def test_a_spot_never_passes_to_a_core_starter_far_above_the_bar():
    # Nov 9: the cheap players were all protected and the spot slid to a 29.5/g starter over a 22.9 bar.
    roster = [held(1, 20), held(2, 21), held(3, 24), held(4, 29.5), held(5, 30)]
    assert autopilot.rotating(roster, 1.0, CFG, {1, 2, 3}, 22.9) == {}
    assert autopilot.rotating(roster, 1.0, CFG, {1, 2}, 22.9) == {3: 1}  # 24 is within 3 of the bar.
    assert autopilot.rotating(roster, 1.0, CFG, {1, 2, 3}) == {4: 1, 5: 2}  # No bar: v1.2's bound only.
