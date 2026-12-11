"""Market normalization, missing observations and bounded perceived production."""
import copy
import math
from statistics import fmean, pstdev

import pytest

from courtside import market_heat


def market_fixture(changes, *, projections=None, rankings=None):
    projections = projections or [20]*len(changes)
    entries, lenses = [], {}
    for pid, (change, projection) in enumerate(zip(changes, projections), 1):
        entries.append({'playerId': pid, 'playerPoolEntry': {'player': {
            'id': pid, 'defaultPositionId': 1,
            'stats': [{'statSourceId': 0, 'statSplitTypeId': 0, 'seasonId': 2027, 'stats': {'42': 10}}],
            'ownership': {
                'percentOwned': 64.16, 'percentStarted': 51.29, 'percentChange': change}},
            'ratings': {'0': {'positionalRanking': rankings[pid-1]}} if rankings else {}}})
        lenses[pid] = {'public_ppg': projection, 'private_ppg': projection}
    return {'teams': [{'roster': {'entries': entries}}]}, lenses


def test_heat_averages_standardized_components_and_rank_gap_has_correct_sign():
    payload, lenses = market_fixture([-2, -1, 1, 2], projections=[40, 30, 20, 10],
                                     rankings=[100, 50, 5, 3])
    original = copy.deepcopy(payload)
    result = market_heat.build_lenses(payload, lenses)
    heats = [p['heat_score'] for p in result.values()]
    assert fmean(heats) == pytest.approx(0, abs=1e-12)
    assert .99 < pstdev(heats) <= 1
    assert heats == sorted(heats)
    assert result[4]['projection_rank'] == 4 and result[4]['market_rank'] == 1
    assert result[4]['rank_heat_gap'] == 1
    assert result[1]['rank_heat_gap'] == -1
    assert result[4]['market_inputs']['positional_ranking'] == 3
    assert result[4]['market_evidence'] == 'owned 64% · +2.0 this week · #3 at position'
    assert payload == original


def test_constant_tied_and_missing_observations_stay_neutral():
    payload, lenses = market_fixture([0]*3, rankings=[3]*3)
    result = market_heat.build_lenses(payload, lenses)
    assert all(p['heat_score'] == 0 and p['rank_heat_gap'] == 0 for p in result.values())
    assert all(p['projection_rank'] == p['market_rank'] == 2 for p in result.values())
    entries = payload['teams'][0]['roster']['entries']
    entries[0]['playerPoolEntry']['player']['ownership'] = {
        'percentOwned': math.inf, 'percentChange': math.nan, 'percentStarted': True}
    for entry in entries:
        entry['playerPoolEntry']['ratings'] = {'0': {'positionalRanking': 0, 'totalRanking': -1}}
    entries[1]['playerPoolEntry']['player'].pop('ownership')
    result = market_heat.build_lenses(payload, lenses)
    assert all(p['heat_score'] == 0 for p in result.values())
    assert all(value is None for key, value in result[1]['market_inputs'].items() if key != 'games_played')
    assert result[1]['market_evidence'] == 'No public market observations'
    assert all(p['perceived_ppg'] == p['public_ppg'] for p in result.values())


def test_position_cohorts_and_total_rank_fallback_use_comparable_universes():
    payload, lenses = market_fixture([0]*4, projections=[40, 20, 30, 10], rankings=[8, 2, 1, 99])
    entries = payload['teams'][0]['roster']['entries']
    for entry in entries[2:]:
        entry['playerPoolEntry']['player']['defaultPositionId'] = 5
    entries[3]['playerPoolEntry']['ratings']['0'].pop('positionalRanking')
    for entry, rank in zip(entries, [40, 10, 30, 1]):
        entry['playerPoolEntry']['ratings']['0']['totalRanking'] = rank
    result = market_heat.build_lenses(payload, lenses)
    assert result[1]['rank_basis'] == 'position' and result[1]['rank_cohort_size'] == 2
    assert result[1]['rank_heat_gap'] == -1
    assert result[3]['rank_basis'] is None  # one positional observation cannot imply disagreement
    assert result[4]['rank_basis'] == 'overall' and result[4]['rank_cohort_size'] == 4
    assert result[4]['projection_rank'] == 4 and result[4]['market_rank'] == 1


@pytest.mark.parametrize('heat,ratio', [(-100, .9), (-2, .9), (-1, .95), (0, 1),
                                       (1, 1.05), (2, 1.1), (100, 1.1)])
def test_perceived_values_are_bounded_at_ten_percent(heat, ratio):
    assert market_heat.perceived_value(20, heat) == pytest.approx(20*ratio)
    assert market_heat.perceived_value(0, heat) == 0
    assert market_heat.perceived_value(None, heat) is None


def test_market_tags_require_role_market_disagreement():
    payload, lenses = market_fixture([-2, -1, 0, 0, 1, 3])
    lenses[3]['private_ppg'] = 21
    lenses[6]['private_ppg'] = 22
    result = market_heat.build_lenses(payload, lenses)
    assert result[3]['market'] == 'unnoticed'
    assert result[5]['market'] == 'heating'
    assert result[6]['market'] == 'priced_in'
    assert result[1]['market'] == 'neutral'


@pytest.mark.parametrize('owned', [90, 99, 100])
def test_star_ownership_changes_are_neutral_and_early_rank_noise_is_damped(owned):
    payload, lenses = market_fixture([-2, -1, 1, 2], projections=[67, 40, 30, 20],
                                     rankings=[6, 3, 2, 1])
    star = payload['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']
    star['ownership'].update(percentOwned=owned, percentChange=99)
    star['stats'][0]['stats']['42'] = 2
    lenses[1]['private_ppg'] = 67.68  # Jokic-like marginal role increase is not an opportunity.
    result = market_heat.build_lenses(payload, lenses)[1]
    assert result['ownership_change_z'] == 0
    assert result['rank_weight'] == .2
    assert abs(result['heat_score']) < .3
    assert abs(result['market_adjustment']) < .002
    assert result['market'] == 'neutral'
    star['ownership']['percentChange'] = -99
    changed = market_heat.build_lenses(payload, lenses)[1]
    for field in ('heat_score', 'market_adjustment', 'perceived_ppg', 'market'):
        assert changed[field] == result[field]


def test_rank_confidence_and_perceived_bound_use_actual_current_season_games():
    payload, lenses = market_fixture([0]*4, projections=[40, 30, 20, 10], rankings=[4, 3, 2, 1])
    payload['seasonId'] = 2027
    entries = payload['teams'][0]['roster']['entries']
    for entry in entries:
        p = entry['playerPoolEntry']['player']
        p['ownership']['percentOwned'] = 100
        p['stats'][0]['stats']['42'] = 2
        p['stats'].insert(0, {'statSourceId': 0, 'statSplitTypeId': 0,
                              'seasonId': 2026, 'stats': {'42': 82}})
    early = market_heat.build_lenses(payload, lenses)
    for entry in entries:
        entry['playerPoolEntry']['player']['stats'][1]['stats']['42'] = 10
    full = market_heat.build_lenses(payload, lenses)
    assert early[4]['heat_score'] == pytest.approx(full[4]['heat_score']*.2)
    assert early[4]['market_support'] == .1
    assert abs(early[4]['market_adjustment']) <= .01
    assert early[4]['market'] == 'neutral'  # no rank-only heating after two games
    assert full[4]['market'] == 'heating'
    entries[3]['playerPoolEntry']['player']['stats'] = []
    missing = market_heat.build_lenses(payload, lenses)[4]
    assert missing['heat_score'] == missing['market_adjustment'] == 0


def test_cold_rank_and_tiny_private_gap_do_not_mean_unnoticed_or_heating():
    payload, lenses = market_fixture([-1, 0, 1, 2])
    lenses[1]['private_ppg'] += .99
    assert market_heat.build_lenses(payload, lenses)[1]['market'] == 'neutral'
    # Positive relative z-score without positive raw ownership momentum is not heating.
    payload, lenses = market_fixture([-4, -3, -2, -1])
    assert market_heat.build_lenses(payload, lenses)[4]['market'] == 'neutral'


def test_real_ownership_momentum_remains_priced_in_with_three_game_rank_sample():
    payload, lenses = market_fixture([-2, -1, 0, 0, 1, 6],
                                     projections=[60, 50, 40, 30, 20, 10],
                                     rankings=[6, 5, 4, 3, 2, 1])
    for entry in payload['teams'][0]['roster']['entries']:
        entry['playerPoolEntry']['player']['stats'][0]['stats']['42'] = 3
    hot = market_heat.build_lenses(payload, lenses)[6]
    assert hot['rank_weight'] == .3
    assert hot['market'] == 'priced_in'
    assert hot['heat_score'] > market_heat.PRICED_IN_SD


def test_recent_form_is_symmetric_and_missing_is_neutral():
    assert market_heat.form_value(40)['perceived_ppg'] == 40
    cold = market_heat.form_value(40, {'games': 5, 'fpts': 20})
    hot = market_heat.form_value(40, {'games': 5, 'fpts': 60})
    assert cold['market_ppg'] == hot['market_ppg'] == 40
    payload, lenses = market_fixture([None], projections=[40])
    built = market_heat.build_lenses(payload, lenses, form={1: {'games': 5, 'fpts': 20}})
    assert built[1]['perceived_ppg'] == 30
    assert built[1]['public_ppg'] == built[1]['private_ppg'] == 40
    assert cold['perceived_ppg'] == 30
    assert hot['perceived_ppg'] == 50
    assert market_heat.form_value(40, {'games': 1, 'fpts': 20})['form_weight'] == pytest.approx(1/6)
    assert market_heat.form_value(40, {'games': 20, 'fpts': 20})['form_weight'] == .5


def test_form_flows_to_partner_gate_and_acceptance():
    from courtside import trade_acceptance, workbench
    from test_workbench import fixture
    saved = fixture()
    # Equal legal slots isolate partner pricing from the fixture's positional upgrade.
    saved['_settings']['rosterSettings']['lineupSlotCounts'] = {'11': 2, '12': 3}
    for e in saved['_entries']:
        e['playerPoolEntry']['player']['eligibleSlots'] = [11]
    partner = lambda r: r['teams'][1]['values']['perceived']['gain']
    # Favorable market price before form, a slump after it.
    for p in saved['players']:
        p['perceived_ppg'] = 50 if p['id'] == 1 else 30
        if p['id'] == 3:
            p['private_ppg'] = 60
    before = workbench.evaluate(saved, 2, [1], [3])
    assert before['acceptance_gate']
    lenses = {p['id']: p for p in saved['players']}
    context = {'replacement': 0, 'value_rank': {}}
    row = {'give': [{'id': 1, 'name': 'Outgoing'}], 'get': [{'id': 3, 'name': 'Incoming'}]}
    old_estimate = trade_acceptance.estimate(row, lenses, context)
    lenses[1].update(market_heat.form_value(50, {'games': 5, 'fpts': 0}))
    cold = workbench.evaluate(saved, 2, [1], [3])
    assert partner(cold) < partner(before) and not cold['acceptance_gate']
    assert trade_acceptance.estimate(row, lenses, context)['ratio'] < old_estimate['ratio']
    lenses[1].update(market_heat.form_value(50))
    lenses[3].update(market_heat.form_value(30, {'games': 5, 'fpts': 80}))
    hot = workbench.evaluate(saved, 2, [1], [3])
    assert partner(hot) < partner(before) and not hot['acceptance_gate']


def test_form_reads_only_recent_played_boxes_known_at_capture():
    import json
    import sqlite3
    from datetime import datetime, timedelta, timezone
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE breakout_games(account_id TEXT, season INTEGER, player_id INTEGER, payload TEXT)')
    now = datetime(2026, 11, 11, tzinfo=timezone.utc)
    def save(days, points=20, **extra):
        game = {'tipoff': (now-timedelta(days=days)).isoformat(),
                'observed_at': now.isoformat(), 'minutes': 30, 'stats': {'0': points}, **extra}
        db.execute('INSERT INTO breakout_games VALUES(?,?,?,?)', ('a', 2027, 1, json.dumps(game)))
    save(16, 100)
    for day in range(1, 7):
        save(day, day)
    save(.5, 100, dnp=True)
    save(.4, 100, unreadable=True)
    save(.3, 100, observed_at=(now+timedelta(hours=1)).isoformat())
    save(.2, stats={})
    result = market_heat.recent_form(db, {'id': 'a', 'season': 2027}, now, [{'stat_id': 0, 'points': 1}])
    assert result == {1: {'games': 5, 'fpts': 3.0}}
    assert market_heat.recent_form(db, {'id': 'other', 'season': 2027}, now, [{'stat_id': 0, 'points': 1}]) == {}
    db.close()
