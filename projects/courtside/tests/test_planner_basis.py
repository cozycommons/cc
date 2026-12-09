"""add-path-v1.2 and schedule-swap-v2.2 on autopilot's corrected basis, hold-list protection and the denylist."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
import sys

import pytest

from courtside import autopilot, autopilot_live, radar
from courtside.roster_policy import get_policy
from courtside.storage import SQLiteStore
from test_add_path import NOW, card, payload, plan, schedule

ACCOUNT = {'id': 'synthetic', 'season': 2027, 'swid': 'owner'}
GREEN, OTHER, EDEY, PICK = 1, 2, 10, 11


@pytest.fixture
def store():
    s = SQLiteStore(':memory:')
    s.set_preference(autopilot.CONFIG_KEY, {'rotating_spots': 0})  # The pre-rotation guard; see test_rotating_spots.
    s.db.execute('INSERT INTO season_schedules VALUES(?,?,?,?)', (2027, NOW.isoformat(), NOW.isoformat(),
        json.dumps({'days': {(NOW.date()+timedelta(days=i)).isoformat(): [] for i in range(30)}})))
    s.db.commit()
    yield s
    s.close()


def corrected(monkeypatch, factors, *, bias=2.0, status='ok'):
    """Prod-shaped corrections: a 2-point FA bias and minutes-trend factors per player."""
    monkeypatch.setattr(autopilot, 'fa_bias', lambda *a: {'version': autopilot.FA_BIAS_VERSION, 'status': 'ok',
                                                          'bias': bias, 'estimate': bias, 'n': 40, 'dates': 5})
    monkeypatch.setattr(autopilot, 'minutes_read', lambda *a, enabled: {
        'version': autopilot.MINUTES_VERSION, 'status': status if enabled else 'off', 'reason': None,
        'players': {pid: {'factor': f} for pid, f in factors.items()} if enabled else {}})


def prod_shaped():
    """Draymond Green plays once; ESPN has Zach Edey at 33.2 but minutes trend has him near 21 min."""
    roster = [card(GREEN, 25, name='Draymond Green', status='ONTEAM', on_team=3, tier='hold'),
              card(OTHER, 15, status='ONTEAM', on_team=3)]
    pool = [card(EDEY, 33.2, name='Zach Edey', tier='stream'), card(PICK, 26, tier='stream'),
            card(12, 18, tier='stream'), card(13, 17, tier='stream')]
    days = schedule([GREEN, OTHER, EDEY, PICK, 12, 13], [OTHER, EDEY, PICK, 12, 13], [OTHER, EDEY, PICK, 12, 13])
    return roster, pool, days, payload(roster, starters=2)


def basis(store, roster, pool):
    return autopilot.planner_basis(store, ACCOUNT, roster, pool, [], 1.0, get_policy(store), [], NOW)


def test_edey_for_green_is_not_planned_on_autopilots_values(store, monkeypatch):
    roster, pool, days, league = prod_shaped()
    raw = plan(roster, pool, days, budget=1, payload=league)
    [step] = raw['plan']['steps']
    assert (step['drop']['id'], step['add']['id']) == (GREEN, EDEY)  # The prod suggestion on ESPN values.
    corrected(monkeypatch, {EDEY: round(20.9 / 31.2, 4)})
    planned = basis(store, roster, pool)
    edey = next(p for p in planned['pool'] if p['id'] == EDEY)
    assert edey['espn_projection'] == 33.2 and edey['projection'] == pytest.approx(20.9, abs=.01)
    result = plan(planned['roster'], planned['pool'], days, budget=1, payload=league, basis=planned['basis'])
    assert result['version'] == 'add-path-v1.5' and result['basis']['source'] == 'autopilot'
    assert result['basis']['fa_bias'] == 'ok' and result['basis']['minutes_trend'] == 'ok'
    # holds-absolute-v1 (owner 2026-11-22): Green holds, so the planner never cuts him, for Edey or anyone.
    assert GREEN in result['basis']['holds'] and GREEN not in result['bounds']['drop_ids']
    assert all(step['drop']['id'] != GREEN and step['add']['id'] != EDEY for step in result['plan']['steps'])


def test_minutes_trend_off_falls_back_to_factor_one(store, monkeypatch):
    roster, pool, *_ = prod_shaped()
    corrected(monkeypatch, {EDEY: .5})
    autopilot.update_config(store, NOW, minutes_trend='off')
    planned = basis(store, roster, pool)
    assert planned['basis']['minutes_trend'] == 'off'
    assert next(p for p in planned['pool'] if p['id'] == EDEY)['projection'] == pytest.approx(31.2)


def test_hold_list_players_are_never_planned_drops(store, monkeypatch):
    roster, pool, days, league = prod_shaped()
    corrected(monkeypatch, {})
    # Green holds on value alone (no pin, no guarded hold, no policy protection).
    planned = basis(store, roster, pool)
    green = next(p for p in planned['roster'] if p['id'] == GREEN)
    assert green['protected'] and green['hold_list']['hold'] and 'clears bar' in green['hold_list']['reason']
    assert planned['basis']['hold_list'] == 'fresh'
    result = plan(planned['roster'], planned['pool'], days, budget=1, payload=league)
    assert GREEN not in result['bounds']['drop_ids']  # holds-absolute-v1, as autopilot's drop_not_held guard.
    # An owner droppable pin lifts the hold, exactly as in autopilot's hold list.
    autopilot.update_config(store, NOW, pin_droppable=GREEN)
    assert not next(p for p in basis(store, roster, pool)['roster'] if p['id'] == GREEN)['protected']


def test_hold_list_falls_back_to_the_latest_saved_list(store, monkeypatch):
    roster, pool, *_ = prod_shaped()
    corrected(monkeypatch, {})
    thin = pool[:1]  # Fewer than three valued free agents: no fresh hold list.
    assert basis(store, roster, thin)['basis']['hold_list'] == 'unavailable'
    full = autopilot.hold_list(roster, pool[1:], shrink=1.0, policy=get_policy(store), cfg=autopilot.config(store), now=NOW)
    autopilot.save_hold_list(store, ACCOUNT, full, 'run-1')
    planned = basis(store, roster, thin)
    assert planned['basis']['hold_list'].startswith('latest saved')
    assert next(p for p in planned['roster'] if p['id'] == GREEN)['protected']


def test_denylist_cli_expiry_and_planner_skip(store, monkeypatch, tmp_path, capsys):
    roster, pool, days, league = prod_shaped()
    corrected(monkeypatch, {})
    with pytest.raises(autopilot.ConfigError):
        autopilot.set_deny(store, NOW, PICK)  # A reason is required.
    with pytest.raises(autopilot.ConfigError):
        autopilot.set_deny(store, NOW, PICK, reason='x', until='2026-10-20')  # Already past (Pacific).
    autopilot.set_deny(store, NOW, PICK, reason='role is fake', until='2026-10-22')
    planned = basis(store, roster, pool)
    assert PICK not in {p['id'] for p in planned['pool']} and planned['basis']['denied'] == [PICK]
    assert planned['denylist'] == [{'id': PICK, 'name': f'P{PICK}', 'reason': 'role is fake', 'until': '2026-10-22',
                                    'source': 'owner', 'added_at': NOW.isoformat()}]
    result = plan(planned['roster'], planned['pool'], days, budget=1, payload=league)
    assert all(s['add']['id'] != PICK for s in result['plan']['steps'])
    # Inclusive Pacific until: still denied late on the 22nd, lapsed on the 23rd.
    assert autopilot.denied_ids(store, datetime(2026, 10, 23, 6, tzinfo=timezone.utc)) == {PICK}
    assert autopilot.denied_ids(store, datetime(2026, 10, 23, 8, tzinfo=timezone.utc)) == set()
    # Autopilot's own planner inputs skip denied adds.
    inputs = {'roster': roster, 'pool': pool}
    _, free = autopilot_live.planner_inputs(inputs, {'holds': []}, {'live_dropped': set(), 'shadow_dropped': set()},
                                            autopilot.config(store), 'live', denied=autopilot.denied_ids(store, NOW))
    assert PICK not in {p['id'] for p in free}
    assert [e['kind'] for e in autopilot.entries(store, None, ('deny',))] == ['deny']

    from courtside import cli
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr(cli, 'EspnClient', lambda *a, **k: pytest.fail('deny must not construct ESPN'))

    def call(*args):
        monkeypatch.setattr(sys, 'argv', ['courtside', 'autopilot', *args])
        cli.main()
        return json.loads(capsys.readouterr().out)
    out = call('--deny', '77', '--reason', 'owner no', '--until', '2099-01-01')
    assert out['espn_write'] is False and [(e['id'], e['until']) for e in out['denylist']] == [(77, '2099-01-01')]
    assert call('--undeny', '77')['denylist'] == []
    with pytest.raises(SystemExit):
        call('--deny', '77')


def test_radar_ranks_both_planners_on_autopilots_basis_and_skips_denied(store, monkeypatch):
    from courtside import incoming, pickup_roles, stream_assessment
    from test_add_path import card as plan_card

    def entry(pid, mean, *, free=False):
        player = {'id': pid, 'fullName': f'Player {pid}', 'eligibleSlots': [0, 12], 'droppable': True,
                  'injuryStatus': 'ACTIVE', 'proTeamId': pid, 'stats': [
                      {'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': mean}]}
        pool = {'player': player, **({'status': 'FREEAGENT', 'onTeamId': 0} if free else {})}
        return {'playerId': pid, 'lineupSlotId': 12, 'playerPoolEntry': pool}
    base = {**payload([plan_card(1), plan_card(5)]), 'status': {'currentMatchupPeriod': 1}, 'seasonId': 2027,
            'scoringPeriodId': 1, 'teams': [{'id': 1, 'owners': ['owner'], 'roster': {'entries': [entry(4, 20), entry(5, 22)]},
                                           'transactionCounter': {'acquisitions': 0, 'matchupAcquisitionTotals': {}}}],
            'proGamesByScoringPeriod': {'1': [{'date': int(NOW.timestamp()*1000)}]}}
    base['settings']['acquisitionSettings'] = {'matchupAcquisitionLimit': 2}

    class Client:
        def get_league(self, *args): return deepcopy(base)
        def get_available_players(self, limit=100): return [entry(2, 50, free=True), entry(3, 40, free=True)]
        def get_activity(self, **kwargs): return []
    monkeypatch.setattr(pickup_roles, 'annotate', lambda *a, **k: None)
    monkeypatch.setattr(incoming, 'refresh', lambda *a, **k: None)
    monkeypatch.setattr(stream_assessment, 'matchup_through', lambda *a: NOW.date())
    corrected(monkeypatch, {2: .5}, bias=4.0)
    autopilot.set_deny(store, NOW, 3, reason='owner no')
    result = radar.collect(store, ACCOUNT, Client(), now=NOW, games_for_day=lambda d: {})
    for planner in (result['add_plan'], result['pickup_assessment']):
        assert planner['basis']['source'] == 'autopilot' and planner['basis']['fa_bias_applied'] == 4.0
        assert planner['basis']['denied'] == [3]
    assert result['add_plan']['version'] == 'add-path-v1.5'
    assert result['pickup_assessment']['version'] == 'schedule-swap-v2.2'
    assert 3 not in result['add_plan']['pool']['candidates'] and 3 not in result['pickup_assessment']['add_pool']
    adds = [a for c in result['pickup_assessment']['candidates'] for a in c['adds']]
    assert not adds  # No game tip verifies today's effective date in this empty-slate fixture.
    [add] = result['add_plan']['replay_inputs']['pool']
    assert add['id'] == 2 and add['projection'] == pytest.approx(23) and add['espn_projection'] == 50
    assert result['denylist'][0]['id'] == 3 and result['denylist'][0]['name'] == 'Player 3'
    # The observed snapshot cards stay on ESPN's values.
    assert {p['id']: p['projection'] for p in result['available']}[2] == 50
    # Moves' shared scale: autopilot's per-game ros_value on the corrected basis; the denied add has none.
    values = result['basis_values']
    assert values['source'] == 'autopilot' and values['values']['2'] == autopilot.ros_value({'projection': 23}, result['model']['shrink']['factor']) and '3' not in values['values']
