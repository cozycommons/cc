"""Synthetic captured inputs only; no credentials, live data or transactions."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json

import pytest

from courtside import add_path, market
from courtside.add_path import build

NOW = datetime(2026, 10, 21, 12, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    import socket
    def refuse(*args, **kwargs):
        raise AssertionError('Synthetic planner tests cannot access network')
    monkeypatch.setattr(socket.socket, 'connect', refuse)


def card(pid, mean=20, **kw):
    return {'id': pid, 'name': f'P{pid}', 'team': pid, 'position': 1,
            'eligible': [0, 12], 'projection': mean, 'injury': 'ACTIVE',
            'droppable': True, 'slot': 12, 'lineup_locked': False,
            'roster_locked': False, 'status': 'FREEAGENT', 'on_team': 0, **kw}


def schedule(*teams):
    return [{'date': (NOW+timedelta(days=i)).date().isoformat(),
             'games': {team: {'state': 'pre', 'start': (NOW+timedelta(days=i, hours=8)).isoformat()}
                       for team in playing}} for i, playing in enumerate(teams)]


def payload(roster, starters=1, **kw):
    return {'settings': {'rosterSettings': {'lineupSlotCounts': {'0': starters, '12': len(roster)-starters},
                                           'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD', **kw}}}


def rules(budget=2, **kw):
    return {'cap': budget, 'used_matchup': 0, 'remaining_matchup': budget,
            'counter_verified': True, 'source': 'synthetic verified counter', **kw}


def plan(roster, pool, days, budget=2, **kw):
    return build(roster, pool, days, kw.pop('payload', payload(roster)), kw.pop('now', NOW),
                 kw.pop('rules', rules(budget)), kw.pop('through', days[-1]['date']), **kw)


def steps(result):
    assert result['blocked_reason'] is None
    return result['plan']['steps']


def test_open_day_lower_mean_off_day_beats_saturated_raw_games():
    roster = [card(1, 50, protected=True), card(2, 10)]
    result = plan(roster, [card(3, 40), card(4, 25)], schedule([1, 3], [4]), budget=1)
    assert [s['add']['id'] for s in steps(result)] == [4]
    assert result['plan']['gain'] == 24.25
    assert result['today_action']['kind'] == 'add'
    assert result['plan']['steps'][0]['requires_trade_review']
    assert result['plan']['steps'][0]['requires_owner_yes']


def test_budget_one_back_to_back_holder_beats_one_day_singles():
    roster = [card(1, 1)]
    result = plan(roster, [card(2, 20), card(3, 30), card(4, 30)], schedule([2, 3], [2, 4]), budget=1)
    assert [s['add']['id'] for s in steps(result)] == [2]
    assert result['plan']['gain'] == 38.8
    assert result['plan']['steps'][0]['credited_games'] == ['2026-10-21', '2026-10-22']


def test_two_slots_share_one_actual_budget():
    roster = [card(1, 1), card(2, 2)]
    result = plan(roster, [card(3, 40), card(4, 30)], schedule([3, 4]), budget=1,
                  payload=payload(roster, starters=2))
    assert len(steps(result)) == 1
    assert all(row['adds_used'] <= 1 for row in result['curve'])
    assert result['budget']['remaining'] == 1
    assert result['plan']['gain'] == 38.8


@pytest.mark.parametrize('changes', [dict(remaining_matchup=None), dict(used_matchup=None),
    dict(counter_verified=False), dict(remaining_matchup=-1), dict(remaining_matchup=1.5),
    dict(cap=3, used_matchup=1, remaining_matchup=3), dict(cap=True), dict(cap=float('nan'))])
def test_missing_or_invalid_counter_blocks(changes):
    result = plan([card(1)], [card(2, 50)], schedule([1, 2]), rules=rules(**changes))
    assert 'counter' in result['blocked_reason'] and not result['plan']['steps']
    assert result['status'] == 'blocked'
    assert result['today_action'] == {'kind': 'blocked', 'reason': result['blocked_reason']}


def test_reconciled_zero_unblocks_radar_pickups_and_add_path():
    from courtside.radar import acquisition_rules
    from courtside.pickup_assessment import assess_pickups
    from courtside.storage import SQLiteStore
    roster, pool, days = [card(1, 1)], [card(2, 50)], schedule([1, 2])
    base = payload(roster)
    base.update(status={'currentMatchupPeriod': 3})
    base['settings']['acquisitionSettings'] = {'matchupAcquisitionLimit': 7}
    team = {'transactionCounter': {'acquisitions': 9, 'matchupAcquisitionTotals': {'1': 2, '2': 7}}}
    store = SQLiteStore(':memory:')
    verified = acquisition_rules(store, {'id': 'synthetic', 'season': 2027}, base, team)
    store.close()
    assert verified['used_matchup'] == 0 and verified['counter_verified'] is True
    assert verified['remaining_matchup'] == 7 and 'season totals reconcile' in verified['counter_basis']
    result = build(roster, pool, days, base, NOW, verified, days[-1]['date'])
    assert result['status'] == 'shadow' and result['pool']['candidates'] == [2]
    assert steps(result)[0]['requires_owner_yes']
    legacy = market.swap_scenarios(roster, pool, days, base, NOW)
    pickups = assess_pickups(roster, pool, days, base, NOW, verified, days[-1]['date'], legacy)
    assert pickups['blocked_reason'] is None and len(pickups['candidates']) == 1


def test_zero_budget_blocks_and_large_budget_never_forces_seven_adds():
    roster = [card(1, 30)]
    assert plan(roster, [card(2, 10)], schedule([1, 2]), budget=0)['blocked_reason'] == 'No adds remaining.'
    result = plan(roster, [card(2, 10)], schedule([1, 2]), budget=7)
    assert steps(result) == [] and result['plan']['gain'] == 0


def test_one_holder_per_slot_per_day_and_no_readd():
    roster = [card(1, 1)]
    result = plan(roster, [card(2, 20), card(3, 30)], schedule([2], [3], [2]), budget=3)
    path = steps(result)
    assert len({s['effective_date'] for s in path}) == len(path)
    dropped = set()
    for step in path:
        assert step['add']['id'] not in dropped
        dropped.add(step['drop']['id'])
    assert len(path) == 2  # B2B re-add of P2 would be valuable, but is forbidden.
    assert path[0]['requires_trade_review'] and not path[1]['requires_trade_review']


@pytest.mark.parametrize('mode', ['after_tip', 'roster', 'lineup', 'unverified'])
def test_locked_or_unknown_timing_defers_until_tomorrow(mode):
    roster, pool = [card(1, 1)], [card(2, 30)]
    days = schedule([1, 2], [1, 2])
    config = payload(roster)
    now = NOW
    if mode == 'after_tip':
        now = NOW+timedelta(hours=9)
    elif mode == 'roster':
        roster[0]['roster_locked'] = True
        pool[0]['roster_locked'] = True
    elif mode == 'lineup':
        roster[0]['lineup_locked'] = True
        pool[0]['lineup_locked'] = True
    else:
        config['settings']['rosterSettings']['rosterLocktimeType'] = 'UNKNOWN'
    result = plan(roster, pool, days, budget=1, payload=config, now=now)
    assert steps(result)[0]['effective_date'] == '2026-10-22'
    assert steps(result)[0]['conditional'] is True
    assert result['today_action']['kind'] == 'hold'
    assert steps(result)[0]['add']['roster_locked'] is False


def test_started_candidate_not_available_today_even_with_open_global_deadline(monkeypatch):
    roster = [card(1)]
    days = schedule([1, 2], [2])
    days[0]['games'][2]['state'] = 'in'
    monkeypatch.setattr(add_path.analytics_context, 'deadline', lambda *a: {'state': 'open', 'deadline': 'synthetic'})
    result = plan(roster, [card(2, 50)], days, budget=1)
    assert steps(result)[0]['effective_date'] == '2026-10-22'


def test_waivers_owned_protected_patient_and_injured_excluded():
    roster = [card(1, 1, protected=True), card(2, 2, patient_hold=True), card(3, 3, injury='OUT')]
    pool = [card(4, 90, status='WAIVERS'), card(5, 90, on_team=2), card(6, 90, injury='OUT'), card(7, 90)]
    result = plan(roster, pool, schedule([4, 5, 6, 7]), payload=payload(roster, starters=3))
    assert steps(result) == []
    assert result['pool']['candidates'] == [7]
    assert result['bounds']['drop_ids'] == []


def test_only_three_lowest_practical_drops():
    roster = [card(1, 10), card(2, 11), card(3, 12), card(4, 50)]
    result = plan(roster, [card(5, 60)], schedule([5]), payload=payload(roster, starters=4))
    assert result['bounds']['drop_ids'] == [1, 2, 3]
    assert all(s['drop']['id'] != 4 for s in steps(result))


def test_intermediate_center_cap_and_sequential_two_slot_swaps():
    roster = [card(1, 1, position=5), card(2, 2, position=1)]
    pool = [card(3, 50, position=1), card(4, 60, position=5)]
    config = payload(roster, starters=2, positionLimits={'5': 1})
    result = plan(roster, pool, schedule([3, 4]), payload=config)
    path = steps(result)
    assert len(path) == 2
    current = roster[:]
    for step in path:
        current = [p for p in current if p['id'] != step['drop']['id']]+[step['add']]
        assert market.positions_legal(current, config)
    assert result['plan']['gain'] == 106.7


def test_decline_second_flex_when_it_adds_no_credited_points():
    roster = [card(1, 50), card(2, 1)]
    result = plan(roster, [card(3, 30), card(4, 20)], schedule([1, 3, 4], [3, 4]))
    assert len(steps(result)) == 1
    assert result['plan']['gain'] == 29.1
    best = max(result['curve'], key=lambda row: row['gain'])
    assert best['flex_slots'] == 1


def test_reserve_and_release_last_add_separate_from_curve():
    roster = [card(1, 20)]
    days = schedule([1, 2], [1, 2], [1, 2])
    reserved = plan(roster, [card(2, 23)], days, budget=1)
    assert steps(reserved) == []
    assert reserved['today_action']['kind'] == 'reserve'
    assert reserved['budget']['reserve_adds'] == 1
    assert max(c['gain'] for c in reserved['curve']) == 8.73
    released = plan(roster, [card(2, 30)], days, budget=1)
    assert len(steps(released)) == 1 and released['budget']['reserve_adds'] == 0
    expiry = plan(roster, [card(2, 21)], days[:2], budget=1)
    assert len(steps(expiry)) == 1


@pytest.mark.parametrize('kind', ['missing', 'hole', 'malformed', 'too_long', 'bad_tip'])
def test_incomplete_or_malformed_calendar_and_schedule_block(kind):
    days = schedule([1], [1], [1])
    through = days[-1]['date']
    if kind == 'missing': through = None
    if kind == 'hole': days.pop(1)
    if kind == 'malformed': days[1]['games'] = None
    if kind == 'too_long': through = '2026-10-28'
    if kind == 'bad_tip': days[1]['games'][1]['start'] = 'unknown'
    result = plan([card(1)], [card(2, 50)], days, through=through)
    assert result['blocked_reason'] and not result['plan']['steps']


def test_hold_baseline_exact_no_mutation_and_deterministic():
    roster, pool = [card(1, 40), card(2, 20)], [card(3, 10)]
    days = schedule([1, 2, 3], [1, 2, 3])
    config = payload(roster)
    inputs = deepcopy((roster, pool, days, config))
    first = plan(roster, pool, days, payload=config)
    second = plan(roster, pool, days, payload=config)
    first.pop('runtime_ms'); second.pop('runtime_ms')
    assert first == second and (roster, pool, days, config) == inputs
    expected = market.evaluate(roster, days, {0: 1, 12: 1}, NOW)
    assert first['baseline']['points'] == expected['points']
    assert first['plan']['gain'] == 0 and not steps(first)
    assert first['baseline']['benched_games'] == 2
    assert first['baseline']['credited_starts'] == 2


def test_out_probabilities_keep_capture_date_and_full_next_game_schedule(monkeypatch):
    roster = [card(1, 100, injury='OUT', protected=True), card(2, 1)]
    days = schedule([], [], [], [1, 3], [1, 3])
    observed = []
    real = market.day_lineup
    def wrapped(players, slates, counts, now, index, **kw):
        assert len(slates) == 5 and kw['as_of'] == '2026-10-21'
        value = real(players, slates, counts, now, index, **kw)
        if any(p['id'] == 3 for p in players): observed.append(value)
        return value
    monkeypatch.setattr(market, 'day_lineup', wrapped)
    result = plan(roster, [card(3, 10)], days, budget=1)
    assert result['baseline']['days'][3]['points'] == 0  # OUT's actual next game.
    assert result['baseline']['days'][4]['points'] == 15
    assert observed
    assert result['plan']['gain'] == 9.7  # Two usable scoring dates: reserve is released.
    assert result['reserve_decision']['dates_left'] == 2


def test_local_pool_sensitivity_does_not_double_shrink_or_shrink_roster():
    result = plan([card(1, 20)], [card(2, 40)], schedule([1, 2]), shrink=.5, budget=1)
    assert result['plan']['gain'] == 9.7
    assert result['plan']['pool_x08_gain'] == 5.82  # (40*.8-20)*.5*.97
    assert result['plan']['without_top_target_gain'] is None
    assert result['sensitivity_reasons']['without_top_target_gain'] == 'No conditional target.'


def test_conditional_target_removal_reruns_and_does_not_invent_zero():
    roster = [card(1, 1, roster_locked=True)]
    result = plan(roster, [card(2, 40), card(3, 30)], schedule([2, 3], [2, 3]), budget=1)
    assert steps(result)[0]['conditional']
    assert result['plan']['without_top_target_gain'] == 29.1


def test_truncated_main_still_completes_selected_path_sensitivity(monkeypatch):
    monkeypatch.setattr(add_path, 'NODE_BUDGET', 1)
    roster = [card(1, 1), card(2, 2)]
    pool = [card(i, i) for i in range(3, 103)]
    result = plan(roster, pool, schedule(range(1, 103), range(1, 103)), payload=payload(roster, starters=2), budget=4)
    assert result['truncated'] and result['curve']
    assert result['plan']['gain'] >= 0
    assert result['plan']['pool_x08_gain'] == 0
    assert result['sensitivity_truncated']['pool_x08_gain'] is False
    assert 'pool_x08_gain' not in result['sensitivity_reasons']
    assert result['runtime_ms'] < 500  # No unbounded tail evaluation after timeout.


def test_category_and_ir_conflicts_block():
    roster = [card(1)]
    config = payload(roster)
    config['settings']['scoringSettings'] = {'scoringType': 'H2H_CATEGORIES'}
    assert plan(roster, [], schedule([1]), payload=config)['blocked_reason'] == 'Category review needed.'
    roster[0]['slot'] = 13
    assert 'IR conflict' in plan(roster, [], schedule([1]))['blocked_reason']


def test_radar_shadow_failure_and_archive_failure_are_independent(monkeypatch, caplog):
    from courtside import radar, pickup_roles, incoming, saved_evidence, stream_assessment
    from courtside.storage import SQLiteStore
    store = SQLiteStore(':memory:')
    account = {'id': 'synthetic', 'season': 2027, 'swid': 'owner'}
    player = {'id': 1, 'fullName': 'Synthetic', 'eligibleSlots': [0], 'droppable': True,
              'injuryStatus': 'ACTIVE', 'proTeamId': 1, 'stats': [
                  {'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': 20}]}
    entry = {'playerId': 1, 'lineupSlotId': 0, 'playerPoolEntry': {'player': player}}
    base = {**payload([card(1)]), 'status': {'currentMatchupPeriod': 1}, 'seasonId': 2027,
            'scoringPeriodId': 1, 'teams': [{'id': 1, 'owners': ['owner'], 'roster': {'entries': [entry]},
                                           'transactionCounter': {'acquisitions': 0, 'matchupAcquisitionTotals': {}}}],
            'proGamesByScoringPeriod': {'1': [{'date': int(NOW.timestamp()*1000)}]}}
    base['settings']['acquisitionSettings'] = {'matchupAcquisitionLimit': 1}
    class Client:
        def get_league(self, *args): return deepcopy(base)
        def get_available_players(self, limit=100): return []
        def get_activity(self, **kwargs): return []
    monkeypatch.setattr(pickup_roles, 'annotate', lambda *a, **k: None)
    monkeypatch.setattr(incoming, 'refresh', lambda *a, **k: None)
    monkeypatch.setattr(stream_assessment, 'matchup_through', lambda *a: NOW.date())
    real = add_path.build
    def fail(*args, **kwargs): raise RuntimeError('private sensitive text')
    monkeypatch.setattr(add_path, 'build', fail)
    first = radar.collect(store, account, Client(), now=NOW, games_for_day=lambda d: {})
    assert 'add_plan' not in first and 'pickup_assessment' in first and 'market' in first
    assert 'Shadow add path unavailable: RuntimeError' in caplog.text
    assert 'private sensitive text' not in caplog.text
    monkeypatch.setattr(add_path, 'build', real)
    second = radar.collect(store, account, Client(), now=NOW+timedelta(seconds=1), games_for_day=lambda d: {})
    assert second['add_plan']['version'] == 'add-path-v1.5'
    assert store.db.execute('SELECT COUNT(*) FROM add_path_plans').fetchone()[0] == 1
    third = radar.collect(store, account, Client(), now=NOW+timedelta(seconds=2), games_for_day=lambda d: {})
    assert third['add_plan']['status'] == 'blocked'  # Missing replacement/horizon fails closed.
    assert store.db.execute('SELECT COUNT(*) FROM add_path_plans').fetchone()[0] == 1
    raw = json.loads(store.db.execute('SELECT payload FROM add_path_plans').fetchone()[0])
    assert 'runtime_ms' not in raw and 'as_of' not in raw
    assert raw['our_team_id'] == 1
    assert 'replay_inputs' not in raw and saved_evidence.replay_inputs(store.db, raw) == second['add_plan']['replay_inputs']
    monkeypatch.setattr(saved_evidence, 'append', fail)
    fourth = radar.collect(store, account, Client(), now=NOW+timedelta(seconds=3), games_for_day=lambda d: {})
    assert fourth['add_plan']['version'] == 'add-path-v1.5'
    for value in (first, fourth):
        value['market']['shrink_fit'].pop('as_of')
    assert fourth['market'] == first['market']
    assert 'Shadow add path archive unavailable: RuntimeError' in caplog.text
    assert 'private sensitive text' not in caplog.text
    store.close()


def test_wait_path_survives_larger_budgets_without_losing_incumbent_starts(monkeypatch):
    monkeypatch.setattr(add_path,'NODE_BUDGET',60000)
    roster=[card(1,30,team=1)]
    pool=[card(100+i,25,team=50) for i in range(30)]
    days=schedule([1],[1],[1],[50],[50],[50],[50])
    gains=[]
    for budget in (1,2,3):
        result=plan(roster,pool,days,budget=budget)
        assert not result['truncated']
        assert result['today_action']['kind']=='hold'
        assert steps(result)[0]['effective_date']=='2026-10-24'
        assert result['plan']['gain']==97
        gains.append(result['plan']['gain'])
    assert gains==sorted(gains)


def test_late_specialist_shortlist_prices_only_its_best_residence(monkeypatch):
    monkeypatch.setattr(add_path,'NODE_BUDGET',60000)
    roster=[card(1,30,team=1)]
    fillers=[card(100+i,31,team=50) for i in range(30)]
    specialist=card(900,45,team=60)
    days=schedule([1,50],[1,50],[1,50],[1,50],[1,50],[60],[60])
    result=plan(roster,fillers+[specialist],days,budget=1)
    assert not result['truncated']
    assert [s['add']['id'] for s in steps(result)]==[900]
    assert steps(result)[0]['effective_date']=='2026-10-26'
    assert result['plan']['gain']==87.3
    assert result['today_action']['kind']=='hold'


def test_reserve_counts_usable_scoring_dates_not_locked_or_no_game_dates():
    roster=[card(1,20)]
    days=schedule([1,2],[],[1,2],[1,2])
    result=plan(roster,[card(2,21)],days,budget=1,now=NOW+timedelta(hours=9))
    assert result['reserve_decision']['dates_left']==2
    assert result['budget']['reserve_adds']==0
    assert result['plan']['gain']>0 and len(steps(result))==1


def test_sensitivity_timeout_does_not_relabel_completed_main_search(monkeypatch):
    from time import perf_counter
    interrupted={'yes':False}
    monkeypatch.setattr(add_path,'perf_counter',lambda:perf_counter()+(100 if interrupted['yes'] else 0))
    real=market.day_lineup
    def wrapped(players,*args,**kwargs):
        result=real(players,*args,**kwargs)
        if any(p['id']==2 and p['projection']==32 for p in players):
            interrupted['yes']=True
        return result
    monkeypatch.setattr(market,'day_lineup',wrapped)
    result=plan([card(1,20)],[card(2,40)],schedule([1,2]),budget=1)
    assert not result['truncated']
    assert result['sensitivity_truncated']['pool_x08_gain'] is False
    assert result['plan']['pool_x08_gain'] is not None


def test_pool_sensitivity_replays_selected_residence_without_scaling_incumbent():
    result = plan([card(1, 10)], [card(2, 40)], schedule([1, 2], [1, 2]), budget=1)
    assert result['plan']['gain'] == 58.2
    assert result['plan']['pool_x08_gain'] == 42.68
    assert result['sensitivity_truncated']['pool_x08_gain'] is False


def test_first_constraints_force_negative_pair_and_include_drop_outside_practical_three():
    roster = [card(i, i, keep_cost=i) for i in range(1, 5)]
    pool = [card(9, 1)]
    days = schedule([1, 2, 3, 4, 9])
    forced = plan(roster, pool, days, budget=1,
                  first={'add_id': 9, 'drop_id': 4, 'effective_date': days[0]['date']})
    assert steps(forced)[0]['drop']['id'] == 4
    assert forced['plan']['net'] < 0
    forbidden = plan([card(1, never_drop=True)], pool, days, budget=1, first={'drop_id': 1})
    assert forbidden['blocked_reason']


def test_first_drop_only_and_future_date_and_impossible_constraint():
    days = schedule([1, 2], [1, 3])
    result = plan([card(1)], [card(2, 40), card(3, 60)], budget=1, days=days,
                  first={'drop_id': 1, 'effective_date': days[1]['date']})
    assert steps(result)[0]['add']['id'] == 3
    assert steps(result)[0]['effective_date'] == days[1]['date']
    assert plan([card(1)], [card(2)], days, first={'add_id': 999})['blocked_reason']


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")


def test_suffix_bound_completes_old_truncated_search_with_better_path(monkeypatch):
    # The old 200-node beam truncated this fixture before reaching the best path.
    monkeypatch.setattr(add_path, 'NODE_BUDGET', 200)
    roster = [card(1, 10), card(2, 11)]
    pool = [card(i, 20+i) for i in range(3, 9)]
    days = schedule([1, 3, 4], [2, 5, 6], [1, 7, 8], [2, 3, 5], [4, 6, 8])
    result = plan(roster, pool, days, budget=4, payload=payload(roster, starters=2))
    assert not result['truncated']
    assert result['plan']['gain'] == 107.67
    ids = [s['add']['id'] for s in steps(result)]
    assert len(ids) == len(set(ids))
    monkeypatch.setattr(add_path, 'NODE_BUDGET', 1)
    incomplete = plan(roster, pool, days, budget=4, payload=payload(roster, starters=2))
    assert incomplete['truncated']
    assert incomplete['plan']['gain'] < result['plan']['gain']


def test_relaxed_suffix_never_returns_a_readd_path():
    # The relaxation could alternate P2/P3/P2 for 87.3; a legal path cannot.
    result = plan([card(1, 0)], [card(2, 30), card(3, 30)],
                  schedule([2], [3], [2]), budget=3)
    assert not result['truncated']
    assert result['plan']['gain'] == 58.2
    ids = [s['add']['id'] for s in steps(result)]
    assert len(ids) == len(set(ids))
