"""Isolated synthetic pickup tests: no ESPN, credentials, local data or network."""
from copy import deepcopy
from datetime import timedelta

import pytest
from courtside import market
from courtside.pickup_assessment import assess_pickups, depth_value, ADD_LIMIT, ROW_LIMIT
from espn.lineup import lineup_slot_counts
from test_radar import card, slates, NOW, SETTINGS, ACCOUNT as ACCOUNT_FOR_RADAR


def assess(roster, pool, days=None, payload=None, remaining=2, through='2026-10-21', **kwargs):
    days, payload = days or slates(), payload or SETTINGS
    payload = deepcopy(payload)
    payload['settings']['rosterSettings']['lineupSlotCounts']['12'] = len(roster)-1
    payload['settings']['rosterSettings']['rosterLocktimeType'] = 'FIRSTGAME_SCORINGPERIOD'
    legacy = market.swap_scenarios(roster, pool, days, payload, NOW)
    return assess_pickups(roster, pool, days, payload, NOW,
                          {'remaining_matchup': remaining, 'cap': remaining, 'used_matchup': 0, 'counter_verified': True}, through, legacy,
                          **kwargs)


def two_days():
    game = slates()[0]['games'][1]
    return [{'date': '2026-10-21', 'games': {1: game}},
            {'date': '2026-10-22', 'games': {2: {**game, 'start': (NOW+timedelta(days=1)).isoformat()}}}]


def test_pairs_capture_complementarity_and_choose_the_legal_drop_set():
    roster = [card(1, 10), card(2, 12, team=2), card(99, 1, team=3, protected=True)]
    pool = [card(11, 30), card(12, 31), card(13, 29, team=2)]
    result = assess(roster, pool, two_days())
    pairs = {tuple(p['id'] for p in c['adds']): c for c in result['candidates'] if c['kind'] == 'pair'}
    assert pairs[(11, 13)]['gain'] > pairs[(11, 12)]['gain']
    assert {d['id'] for d in pairs[(11, 13)]['drops']} == {1, 2}
    assert result['status'] == 'shadow' and result['version'] == 'schedule-swap-v2.2'
    assert all(c['depth_value'] == c['depth']['depth_value'] for c in result['candidates'])
    assert result['baseline']['depth_value'] >= 0


def test_time_budget_keeps_rows_ranked_so_far_and_says_where_it_stopped():
    roster = [card(1, 10), card(2, 12, team=2), card(99, 1, team=3, protected=True)]
    pool = [card(11, 30), card(12, 31), card(13, 29, team=2)]
    full = assess(roster, pool, two_days())
    assert full['truncated'] is None and assess(roster, pool, two_days(), budget_seconds=3600)['candidates'] == full['candidates']
    spent = assess(roster, pool, two_days(), budget_seconds=0)
    assert spent['truncated'] == 'Time budget (0s) spent after 0 of 3 adds; no pairs.' and spent['candidates'] == []
    assert spent['status'] == 'shadow'


@pytest.mark.parametrize('remaining', [0, 1, 2, None])
def test_pair_search_stays_within_verified_remaining_acquisitions(remaining):
    result = assess([card(1), card(2)], [card(11, 40), card(12, 50)], remaining=remaining)
    if remaining in (0, None):
        assert result['blocked_reason'] and not result['candidates']
    else:
        assert all(c['acquisitions'] <= remaining for c in result['candidates'])
        assert any(c['kind'] == 'pair' for c in result['candidates']) == (remaining == 2)


def test_expiring_acquisitions_rank_matchup_before_weekly_total_and_split_gains():
    result = assess([card(1, 10)], [card(11, 20), card(12, 80, team=2)], two_days())
    assert result['ranking'] == 'keep_cost_net'
    assert result['candidates'][0]['adds'][0]['id'] == 11
    later = next(c for c in result['candidates'] if c['adds'][0]['id'] == 12)
    assert later['gain'] > result['candidates'][0]['gain']
    assert later['matchup_gain'] == -9.7 and later['after_matchup_gain'] == 77.6
    assert all(round(c['matchup_gain']+c['after_matchup_gain'], 2) == c['gain'] for c in result['candidates'])


@pytest.mark.parametrize('change', [dict(protected=True), dict(patient_hold=True), dict(droppable=False),
                                    dict(roster_locked=True), dict(lineup_locked=True), dict(injury='OUT'),
                                    dict(slot=13)])
def test_pairs_inherit_every_drop_protection(change):
    result = assess([card(1, **change), card(2), card(99, protected=True)], [card(11, 40), card(12, 50)])
    assert all({d['id'] for d in c['drops']} <= {2} for c in result['candidates'])
    assert not any(c['kind'] == 'pair' for c in result['candidates'])


@pytest.mark.parametrize('change', [dict(status='WAIVERS'), dict(injury='DAY_TO_DAY'), dict(on_team=2),
                                    dict(roster_locked=True), dict(projection=None), dict(eligible=[12]), dict(tier='drop')])
def test_pairs_inherit_every_free_agent_filter(change):
    result = assess([card(1), card(2)], [card(11, 40, **change), card(12, 50)])
    assert all(11 not in {p['id'] for p in c['adds']} for c in result['candidates'])


def test_position_caps_and_started_games_still_block_pair_search():
    payload = deepcopy(SETTINGS)
    payload['settings']['rosterSettings']['positionLimits'] = {'5': 1}
    result = assess([card(1), card(2)], [card(11, 40, position=5), card(12, 50, position=5)], payload=payload)
    assert not any(c['kind'] == 'pair' for c in result['candidates'])
    days = slates(); days[0]['games'][1]['state'] = 'in'
    assert not assess([card(1), card(2)], [card(11, 40), card(12, 50)], days)['candidates']


def test_depth_reuses_shared_probabilities_and_common_random_numbers(monkeypatch):
    monkeypatch.setattr(market, 'availability', lambda *args, **kwargs: {'p_play': .5, 'availability_source': 'default'})
    roster = [card(1, 20), card(2, 10)]
    counts = lineup_slot_counts(SETTINGS)
    result = depth_value(roster, slates(), counts, NOW, trials=20000)
    # E[bench recovery] = P(starter out, bench in) * bench mean = .5*.5*10.
    assert result['depth_value'] == pytest.approx(2.5, abs=.15)
    assert result == depth_value(list(reversed(roster)), slates(), counts, NOW, trials=20000)
    assert result == depth_value(roster+[card(3, 900, eligible=[12])], slates(), counts, NOW, trials=20000)
    monkeypatch.setattr(market, 'availability', lambda *args, **kwargs: {'p_play': 1, 'availability_source': 'default'})
    assert depth_value(roster, slates(), counts, NOW)['depth_value'] == 0


def test_depth_respects_ir_and_locked_slots_and_shrink():
    counts = lineup_slot_counts(SETTINGS)
    roster = [card(1, 20, slot=0, lineup_locked=True), card(2, 10)]
    assert depth_value(roster, slates(), counts, NOW)['adaptive_points'] == 0
    roster = [card(1, 20), card(2, 10, slot=13)]
    assert depth_value(roster, slates(), counts, NOW)['depth_value'] == 0
    roster = [card(1, 20), card(2, 10)]
    full = depth_value(roster, slates(), counts, NOW)
    half = depth_value(roster, slates(), counts, NOW, shrink=.5)
    assert half['adaptive_points'] == pytest.approx(full['adaptive_points']*.5, abs=.01)


def test_search_is_deterministic_bounded_and_does_not_mutate_inputs():
    roster = [card(i, 10+i) for i in range(4)]
    pool = [card(i, 20+i) for i in range(20, 120)]
    before = deepcopy((roster, pool))
    a = assess(roster, pool)
    b = assess(list(reversed(roster)), list(reversed(pool)))
    assert len(a['add_pool']) <= ADD_LIMIT and len(a['candidates']) <= ROW_LIMIT
    assert a['evaluated_rosters'] <= 100*3+28*3
    assert a['candidates'] == b['candidates']
    assert (roster, pool) == before


def test_missing_calendar_schedule_projection_and_category_fail_closed():
    roster, pool = [card(1)], [card(11, 40)]
    assert assess(roster, pool, through=None)['blocked_reason']
    days = slates(); days[0]['schedule_error'] = True
    assert assess(roster, pool, days)['blocked_reason']
    result = assess([card(1, projection=None)], pool)
    assert result['missing_projections'] and not result['candidates']
    settings = deepcopy(SETTINGS); settings['settings']['scoringSettings'] = {'scoringType': 'H2H_CATEGORY'}
    assert assess(roster, pool, payload=settings)['blocked_reason']


def radar_fixture(monkeypatch, failure=None):
    """A two-player league whose radar capture reaches the pickup ranking."""
    from courtside.radar import key
    from courtside import autopilot
    original_basis = autopilot.planner_basis
    def synthetic_basis(*args, **kwargs):
        result = original_basis(*args, **kwargs)
        result['basis']['seed_steps'] = []  # Compare identical search inputs across role-feed runs.
        for p in result['roster'] + result['pool']:
            p['replacement'] = 10
            p['keep_schedule'] = {(NOW+timedelta(days=i)).date().isoformat(): [1] for i in range(1, 8)}
        return result
    monkeypatch.setattr(autopilot, 'planner_basis', synthetic_basis)
    from courtside.storage import SQLiteStore
    from test_stream_assessment import entry
    from test_radar import ACCOUNT
    def roster_entry(pid, mean):
        e = entry(pid, mean)
        e['lineupSlotId'] = 12
        e['playerPoolEntry'].update(status='FREEAGENT', onTeamId=0)
        e['playerPoolEntry']['player'].update(droppable=True, defaultPositionId=1)
        return e
    base = {**deepcopy(SETTINGS), 'seasonId': 2027, 'scoringPeriodId': 2,
            'status': {'currentMatchupPeriod': 2},
            'proGamesByScoringPeriod': {'2': [{'date': int(NOW.timestamp()*1000)}]},
            'teams': [{'id': 1, 'owners': ['owner'], 'transactionCounter': {'acquisitions': 0, 'matchupAcquisitionTotals': {}},
                       'roster': {'entries': [roster_entry(1, 20), roster_entry(2, 10)]}},
                      {'id': 2, 'roster': {'entries': [roster_entry(5, 30)]}}],
            'schedule': [{'matchupPeriodId': 2, 'home': {'teamId': 1, 'totalPointsLive': 0},
                          'away': {'teamId': 2, 'totalPointsLive': 0}}]}
    base['settings']['rosterSettings']['lineupSlotCounts'].update({'0': 2, '12': 0})
    base['settings']['rosterSettings']['rosterLocktimeType'] = 'FIRSTGAME_SCORINGPERIOD'
    base['settings']['acquisitionSettings'] = {'matchupAcquisitionLimit': 2}
    class Client:
        def get_league(self, views): return base
        def get_available_players(self, limit=100): return [roster_entry(3, 40), roster_entry(4, 45)]
        def get_activity(self, **kwargs): return []
    store = SQLiteStore(':memory:')
    store.set_preference('simulation:ours', {'matchup_id': 2, 'season': 2027,
                         'date': '2026-10-21', 'through': '2026-10-21'})
    store.set_preference(key(ACCOUNT), {'pickup_assessment': {'version': 'stale-shadow'}})
    def fail(*args, **kwargs):
        raise RuntimeError('sensitive captured player inputs')
    class RoleClient:
        def depth(self, season, team):
            if failure == 'role_feed':
                fail()
            return {'PG': [{'id': 5, 'rank': 1}, {'id': 3, 'rank': 2}, {'id': 4, 'rank': 3}]}
        def injuries(self, teams):
            if failure == 'role_feed':
                fail()
            return {t: [{'id': 5, 'name': 'Absent starter', 'short_name': 'Starter', 'status': 'Out',
                         'short_comment': 'Starter is out Wednesday.', 'reported_at': NOW.isoformat(),
                         'return_date': '2026-10-22'}] for t in teams}
    return store, Client, RoleClient, fail


@pytest.mark.parametrize('failure', [None, 'assess_pickups', 'assess', 'role_feed', 'role_annotation', 'role_freeze'])
def test_radar_collect_preserves_v1_when_shadow_fails(monkeypatch, caplog, failure):
    from courtside.radar import collect, key
    from courtside import pickup_assessment, stream_assessment, pickup_roles
    store, Client, RoleClient, fail = radar_fixture(monkeypatch, failure)
    ACCOUNT = ACCOUNT_FOR_RADAR
    if failure == 'assess_pickups':
        monkeypatch.setattr(pickup_assessment, 'assess_pickups', fail)
    elif failure == 'assess':
        original = stream_assessment.assess
        def fail_shadow(*args, **kwargs):
            if kwargs.get('ranked'):
                fail()
            return original(*args, **kwargs)
        monkeypatch.setattr(stream_assessment, 'assess', fail_shadow)
    elif failure == 'role_annotation':
        monkeypatch.setattr(pickup_roles, 'annotate', fail)
    elif failure == 'role_freeze':
        monkeypatch.setattr(pickup_roles, 'freeze', fail)
    result = collect(store, ACCOUNT, Client(), now=NOW,
                     games_for_day=lambda d: {1: {'state': 'pre', 'start': d.isoformat()+'T23:00:00Z'}},
                     role_client=RoleClient())
    assert result['error'] is None and result['read_only']
    assert result['market']['version'] == 'schedule-swap-v1'
    assert result['market']['candidates']
    assert result['market']['candidates'][0]['gain'] > 0
    assert result['market']['candidates'][0]['assessment']['trials'] == 2000
    assert store.get_preference(key(ACCOUNT)) == result
    if failure in {'assess_pickups', 'assess'}:
        assert 'pickup_assessment' not in result
        records = [r for r in caplog.records if r.name == 'courtside.radar']
        assert len(records) == 1
        assert records[0].getMessage() == 'Shadow pickup assessment unavailable: RuntimeError'
        assert records[0].exc_info is None
        assert 'sensitive captured player inputs' not in caplog.text
    else:
        shadow = result['pickup_assessment']
        assert shadow['version'] == 'schedule-swap-v2.2' and shadow['remaining_acquisitions'] == 2
        assert any(c['kind'] == 'pair' for c in shadow['candidates'])
        assert [c['net'] for c in shadow['candidates']] == sorted((c['net'] for c in shadow['candidates']), reverse=True)
        assert shadow['candidates'][0]['assessment']['trials'] == 2000
        assert shadow['runtime_ms'] > 0
        if failure in {'role_feed', 'role_annotation', 'role_freeze'}:
            assert all(p['role_context']['status'] == 'unknown' for c in shadow['candidates'] for p in c['adds'])
        else:
            assert result['available'][0]['role_context']['status'] == 'opening'
            frozen = store.db.execute('SELECT payload FROM pickup_role_rows WHERE surface=?', ('pickup_assessment',)).fetchall()
            assert len(frozen) == len(shadow['candidates'])
    # Exact numerical/ranking equality with role collection disabled.
    from copy import deepcopy as copy
    before = copy(result)
    monkeypatch.setattr(pickup_roles, 'annotate', lambda *args, **kwargs: None)
    plain = collect(store, ACCOUNT, Client(), now=NOW,
                    games_for_day=lambda d: {1: {'state': 'pre', 'start': d.isoformat()+'T23:00:00Z'}},
                    role_client=RoleClient())
    def strip(value):
        if isinstance(value, dict):
            return {k: strip(v) for k, v in value.items() if k not in {'role_context', 'runtime_ms'}}
        return [strip(v) for v in value] if isinstance(value, list) else value
    for surface in ('market', 'pickup_assessment', 'future_watch'):
        assert strip(before.get(surface)) == strip(plain.get(surface))
    store.close()


def test_pickup_net_ranking_preserves_immediate_gain_fields():
    result = assess([card(1, 10, keep_cost=0)],
                    [card(11, 20, keep_cost=30), card(12, 30, keep_cost=0)], remaining=1)
    top, second = result['candidates']
    assert top['adds'][0]['id'] == 11 and top['net'] > second['net']
    assert top['gain'] < second['gain'] and top['matchup_gain'] < second['matchup_gain']
    assert top['net'] == top['path']['net']


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")


def test_radar_saves_the_capture_before_ranking_pickups_and_carries_last_rows_meanwhile(monkeypatch):
    """2026-11-18: an 8.5-minute pickup ranking inside the capture aged the saved roster past out-starter's
    30-minute stale bar, and bench audit paged all day. The capture is saved before the ranking runs."""
    from courtside.radar import collect, key, carried_pickups
    from courtside import pickup_assessment
    store, Client, RoleClient, _ = radar_fixture(monkeypatch)
    games = lambda d: {1: {'state': 'pre', 'start': d.isoformat()+'T23:00:00Z'}}
    first = collect(store, ACCOUNT_FOR_RADAR, Client(), now=NOW, games_for_day=games, role_client=RoleClient())
    assert first['pickup_assessment']['as_of'] == NOW.isoformat()
    later, seen = NOW+timedelta(minutes=15), []
    original = pickup_assessment.assess_pickups
    def ranking(*args, **kwargs):
        seen.append(store.get_preference(key(ACCOUNT_FOR_RADAR)))
        return original(*args, **kwargs)
    monkeypatch.setattr(pickup_assessment, 'assess_pickups', ranking)
    second = collect(store, ACCOUNT_FOR_RADAR, Client(), now=later, games_for_day=games, role_client=RoleClient())
    [during] = seen
    assert during['as_of'] == later.isoformat() and during['roster_review']
    assert during['pickup_assessment']['carried_from'] == NOW.isoformat()
    saved = store.get_preference(key(ACCOUNT_FOR_RADAR))
    assert saved == second and saved['pickup_assessment']['as_of'] == later.isoformat()
    assert 'carried_from' not in saved['pickup_assessment']
    # A different roster (or day) gets no carried rows.
    assert carried_pickups(saved, {**saved, 'roster_review': saved['roster_review'][1:]}) is None
    assert carried_pickups(saved, {**saved, 'date': '2026-10-22'}) is None
    store.close()
