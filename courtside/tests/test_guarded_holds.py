from datetime import timedelta
"""Owner guarded holds: never a planned drop; Moves warns at +10/+15 corrected points per game."""
import json
import sys

import pytest

from courtside import autopilot, radar
from courtside.learned import value as parameter_value
from courtside.roster_policy import POLICY, get_policy, guarded_ids, set_guarded
from courtside.storage import SQLiteStore
from test_add_path import NOW, payload, card as plan_card

ACCOUNT = {'id': 'synthetic', 'season': 2027, 'swid': 'owner'}

MCCAIN = 4683778


def card(pid, projection, **changes):
    return {'id': pid, 'name': f'P{pid}', 'projection': projection, 'team': 1, 'position': 2, 'eligible': [0, 12],
            'injury': 'ACTIVE', 'droppable': True, 'slot': 12, 'lineup_locked': False, 'roster_locked': False,
            'status': 'FREEAGENT', 'on_team': 0, 'tier': 'stream', **changes}


@pytest.fixture
def store():
    s = SQLiteStore(':memory:')
    yield s
    s.close()


def consider(store, monkeypatch, gap, *, bias=0.0):
    """One free agent whose corrected per-game value beats the guarded player by `gap`."""
    monkeypatch.setattr(autopilot, 'fa_bias', lambda *a: {'status': 'ok', 'bias': bias})
    scale = parameter_value('active_play')  # ros_value's play rate; shrink is 1 here.
    held = card(MCCAIN, 20, status='ONTEAM', on_team=3, name='Jared McCain')
    add = card(2, 20 + gap / scale + bias, name='Free Agent')
    return autopilot.guarded_consider(store, ACCOUNT, {MCCAIN}, [held, card(3, 30, status='ONTEAM', on_team=3)],
                                      [add], [], {}, 1.0, [], NOW)


@pytest.mark.parametrize('gap,level', [(9.9, None), (10.1, 'consider'), (14.9, 'consider'), (15.1, 'strong')])
def test_warning_levels_on_both_sides_of_ten_and_fifteen(store, monkeypatch, gap, level):
    result = consider(store, monkeypatch, gap)
    [row] = result['rows']
    assert row['player']['id'] == MCCAIN and row['add']['id'] == 2
    assert row['gap'] == pytest.approx(gap, abs=.02) and row['level'] == level
    assert result['minutes_trend'] in {'ok', 'unavailable'}  # An empty store scales nothing.


def test_free_agent_bias_is_removed_before_the_comparison(store, monkeypatch):
    # The same +12 raw gap is below the bar once a 5-point FA bias comes off the free agent.
    assert consider(store, monkeypatch, 12)['rows'][0]['level'] == 'consider'
    assert consider(store, monkeypatch, 12 - 5 * parameter_value('active_play'), bias=5)['rows'][0]['level'] is None


def test_policy_guard_is_local_idempotent_and_preserves_other_settings(store):
    store.set_preference('policy', {**POLICY, 'custom': 'keep'})
    assert set_guarded(store, MCCAIN, True) == {'before': [], 'after': [MCCAIN], 'espn_write': False}
    assert set_guarded(store, MCCAIN, True)['after'] == [MCCAIN]
    assert guarded_ids(get_policy(store)) == {MCCAIN} and get_policy(store)['custom'] == 'keep'
    assert set_guarded(store, MCCAIN, False)['after'] == [] and POLICY['guarded_holds'] == []


def test_cli_guard_hold_runs_without_espn(tmp_path, monkeypatch, capsys):
    from courtside import cli
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr(cli, 'EspnClient', lambda *a, **k: pytest.fail('policy must not construct ESPN'))
    monkeypatch.setattr(sys, 'argv', ['courtside', 'policy', '--guard-hold', str(MCCAIN)])
    cli.main()
    assert json.loads(capsys.readouterr().out)['after'] == [MCCAIN]


def test_radar_drop_searches_skip_a_guarded_hold_and_warn_instead(store, monkeypatch):
    from copy import deepcopy
    from courtside import incoming, pickup_roles, stream_assessment

    def entry(pid, mean, *, free=False):
        player = {'id': pid, 'fullName': f'Player {pid}', 'eligibleSlots': [0, 12], 'droppable': True,
                  'injuryStatus': 'ACTIVE', 'proTeamId': pid, 'stats': [
                      {'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': mean}]}
        pool = {'player': player, **({'status': 'FREEAGENT', 'onTeamId': 0} if free else {})}
        return {'playerId': pid, 'lineupSlotId': 12, 'playerPoolEntry': pool}
    roster = [entry(MCCAIN, 20), entry(5, 22)]
    base = {**payload([plan_card(1), plan_card(5)]), 'status': {'currentMatchupPeriod': 1}, 'seasonId': 2027,
            'scoringPeriodId': 1, 'teams': [{'id': 1, 'owners': ['owner'], 'roster': {'entries': roster},
                                           'transactionCounter': {'acquisitions': 0, 'matchupAcquisitionTotals': {}}}],
            'proGamesByScoringPeriod': {'1': [{'date': int(NOW.timestamp()*1000)}]}}
    base['settings']['acquisitionSettings'] = {'matchupAcquisitionLimit': 2}

    class Client:
        def get_league(self, *args): return deepcopy(base)
        def get_available_players(self, limit=100): return [entry(2, 50, free=True)]
        def get_activity(self, **kwargs): return []
    monkeypatch.setattr(pickup_roles, 'annotate', lambda *a, **k: None)
    monkeypatch.setattr(incoming, 'refresh', lambda *a, **k: None)
    monkeypatch.setattr(stream_assessment, 'matchup_through', lambda *a: NOW.date())
    from courtside import autopilot
    autopilot.update_config(store, NOW)
    store.set_preference(autopilot.CONFIG_KEY, {'replacement_count': 1})
    store.db.execute('INSERT OR REPLACE INTO season_schedules VALUES(?,?,?,?)', (2027, NOW.isoformat(), NOW.isoformat(),
        json.dumps({'days': {(NOW.date()+timedelta(days=i)).isoformat(): [] for i in range(30)}})))
    store.db.commit()
    plain = radar.collect(store, ACCOUNT, Client(), now=NOW, games_for_day=lambda d: {})
    assert MCCAIN in plain['add_plan']['bounds']['drop_ids']
    assert not plain['pickup_assessment']['candidates']  # Empty slate cannot verify today's acquisition lock.
    assert 'guarded_holds' not in plain
    set_guarded(store, MCCAIN, True)
    result = radar.collect(store, ACCOUNT, Client(), now=NOW, games_for_day=lambda d: {})
    assert result['add_plan']['bounds']['drop_ids'] == [5]
    assert MCCAIN not in result['pickup_assessment'].get('drop_pool', [])
    assert all(d['id'] != MCCAIN for c in result['pickup_assessment']['candidates'] for d in c['drops'])
    assert all(s['drop']['id'] != MCCAIN for s in result['add_plan']['plan']['steps'])
    [row] = result['guarded_holds']['rows']
    assert row['player']['id'] == MCCAIN and row['add']['id'] == 2 and row['level'] == 'strong'


def test_expired_dated_entries_are_listed_then_pruned_and_live_ones_stay():
    from datetime import date
    from courtside.roster_policy import expired, prune_expired

    class Store:
        policy = {**POLICY, 'ir_holds': [{'id': 1, 'until': '2026-10-31'}, {'id': 2, 'until': '2026-11-27'}],
                  'no_timeline': [{'id': 3, 'until': '2026-12-15'}], 'guarded_holds': [{'id': 4}]}
        def get_preference(self, key, default):
            return self.policy
        def set_preference(self, key, value):
            self.policy = value

    store, today = Store(), date(2026, 11, 27)
    assert expired(store.policy, today) == {'ir_holds': [{'id': 1, 'until': '2026-10-31'}], 'no_timeline': []}
    assert prune_expired(store, today)['removed']['ir_holds'] == [{'id': 1, 'until': '2026-10-31'}]
    assert [h['id'] for h in store.policy['ir_holds']] == [2]
    assert store.policy['no_timeline'] == [{'id': 3, 'until': '2026-12-15'}] and store.policy['guarded_holds'] == [{'id': 4}]
