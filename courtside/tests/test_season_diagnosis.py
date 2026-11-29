"""Synthetic fixtures; never open retained historical evidence."""
import copy
import hashlib
import json
import statistics

import pytest

from courtside import season_diagnosis as diagnosis
from test_season_replay import fixture_world


def fixture():
    world = fixture_world()
    calendar = [{'week': 1, 'start': '2024-10-22', 'end': '2024-10-22'},
                {'week': 2, 'start': '2024-10-29', 'end': '2024-10-29'}]
    parameters = {'absence': .2, 'strength_sd': 2., 'noise': {'sd_scale': 1., 'sd_power': .5}, 'correlation': .1}
    inputs, _ = world.inputs([[1, 2]], 1, 'ROS', {'days': {'2024-10-22': [1], '2024-10-29': [1]}})
    return world, inputs, parameters, calendar


def test_trace_does_not_change_native_draws_or_random_stream():
    _, inputs, params, calendar = fixture()
    traced, means = diagnosis.native_v2(inputs, params, calendar, 1, 100, 7, 'ROS', None, trace=True)
    untraced, _ = diagnosis.native_v2(inputs, params, calendar, 1, 100, 7, 'ROS', None)
    assert traced == untraced
    assert all(x in {0., 10., 20.} for week in means for team in week for x in team)
    assert traced != means
    no_return, _ = diagnosis.native_v2(inputs, params, calendar, 1, 100, 7, 'ROS', None, out_later=1.)
    assert traced == no_return


def _rounded(value):
    if isinstance(value, float):
        return round(value, 9)
    if isinstance(value, (list, tuple)):
        return [_rounded(v) for v in value]
    if isinstance(value, dict):
        return {k: _rounded(v) for k, v in value.items()}
    return value


def digest(draws):
    """Hash of the draws rounded to 9 places: libm differs in the last bit across platforms."""
    return hashlib.sha256(json.dumps(_rounded(draws)).encode()).hexdigest()


def test_native_v2_follows_live_out_rule_and_legacy_reproduces_earlier_draws():
    _, inputs, params, calendar = fixture()
    live = diagnosis.shadow.assumptions
    objects = live.SEASON_V2_CURRENT_PLAY, live.availability, diagnosis.shadow._week_draws
    # Frozen from the pre-shared-rule code (re-hashed rounded): all-ACTIVE draws are unchanged by the rule swap.
    active = {'f77d232f84e6fcb15a48e0401b26dde67e7dbfc69c49a561909381c51becfa03'}
    for rule in diagnosis.OUT_RULES:
        assert {digest(diagnosis.native_v2(inputs, params, calendar, 1, 100, 7, 'ROS', None, out_rule=rule)[0])} == active
    inputs['rosters'][0]['players'][0]['injury'] = 'OUT'
    legacy, _ = diagnosis.native_v2(inputs, params, calendar, 1, 100, 7, 'ROS', None, out_rule='legacy_weekly_half', trace=True)
    assert digest(legacy) == '54d9f89ea8a7fbc278a9ef10043ce107d1b117db46a90db9c53b156bf8766e9c'
    shared, _ = diagnosis.native_v2(inputs, params, calendar, 1, 100, 7, 'ROS', None)
    assert shared != legacy
    # Undated OUT: zero at the next game, then the live later value capped by 1-absence.
    benched, _ = diagnosis.native_v2(inputs, params, calendar, 1, 100, 7, 'ROS', None, out_later=0.)
    certain, _ = diagnosis.native_v2(inputs, params, calendar, 1, 100, 7, 'ROS', None, out_later=1.)
    assert benched[0] == shared[0] == certain[0]
    assert statistics.mean(benched[1][0]) < statistics.mean(shared[1][0]) < statistics.mean(certain[1][0])
    assert (live.SEASON_V2_CURRENT_PLAY, live.availability, diagnosis.shadow._week_draws) == objects
    with pytest.raises(ValueError, match='Unknown OUT rule'):
        diagnosis.native_v2(inputs, params, calendar, 1, 100, 7, 'ROS', None, out_rule='weekly')


def test_run_spec_records_selected_out_rule():
    for rule in diagnosis.OUT_RULES:
        spec = diagnosis.run_spec({'trials': 100}, rule)
        assert spec['out_rule'] == rule and 'legacy_weekly_half' in spec['out_rules']
    with pytest.raises(ValueError, match='Unknown OUT rule'):
        diagnosis.run_spec({'trials': 100}, 'weekly')


def test_native_v1_active_exact_reproduction_and_out_current_only():
    world, inputs, params, calendar = fixture()
    active = diagnosis.native_v1(world, inputs, calendar, 1, 100, 7)
    assert active == diagnosis.replay.v1_scores(world, inputs, calendar, 1, 100, 7)
    inputs['rosters'][0]['players'][0]['injury'] = 'OUT'
    out = diagnosis.native_v1(world, inputs, calendar, 1, 100, 7)
    assert statistics.mean(out[0][0]) < statistics.mean(active[0][0])
    assert out[1] == active[1]


def test_inferred_out_is_trailing_causal_and_unknown_breaks():
    world = fixture_world()
    world.target['team_games'] = {1: [(i, str(i), True) for i in range(1, 8)]}
    world.groups[1] = [{'player': 1, 'period': 1, 'points': 10., 'team': 1},
                       {'player': 1, 'period': 6, 'points': 1000000., 'team': 1}]
    assert not diagnosis.infer_out(world, 1, 4)  # Only two missed games.
    assert diagnosis.infer_out(world, 1, 5)
    assert diagnosis.infer_out(world, 1, 6)  # Same-day played row cannot clear yet.
    assert not diagnosis.infer_out(world, 1, 7)
    world.unknown.add((1, 3))
    assert not diagnosis.infer_out(world, 1, 5)
    world.unknown.clear()
    world.target['team_games'][1][2] = (3, '3', False)
    assert not diagnosis.infer_out(world, 1, 5)


def test_variance_scale_uses_only_authorized_training_weeks():
    rows = [{'origin': week, 'week': week, 'horizon': '1w', 'mean': 0., 'variance': 1.,
             'actual_margin': 2., 'probability': .9, 'outcome': 0.}
            for week in range(2, 10)]
    scale = diagnosis.fit_scale(rows, resamples=20)
    assert scale['variance_scale'] == 4.
    assert scale['training_scale_90'] == [4., 4.]
    assert scale['overconfidence_evidence']
    for changed in ({'origin': 10}, {'week': 10}, {'horizon': 'ROS'}):
        bad = copy.deepcopy(rows)
        bad[0].update(changed)
        with pytest.raises(ValueError, match='only one-week'):
            diagnosis.fit_scale(bad, resamples=20)


def test_rescale_preserves_means_and_scales_margin_variance():
    draws = [[[1., 2., 3., 4.], [8., 3., 4., 9.]], [[2., 4., 6., 8.], [3., 8., 1., 4.]]]
    scaled = diagnosis.rescale(draws, 4.)
    for a, b in zip(draws, scaled):
        assert [statistics.mean(x) for x in a] == [statistics.mean(x) for x in b]
        before = [x-y for x, y in zip(*a)]
        after = [x-y for x, y in zip(*b)]
        assert statistics.pvariance(after) == pytest.approx(4*statistics.pvariance(before))
    with pytest.raises(ValueError):
        diagnosis.rescale(draws, 0)


def test_reliability_deciles_include_zero_one_and_ties():
    rows = [{'probability': p, 'outcome': y, 'mean': 0., 'variance': 1., 'actual_margin': 0.}
            for p, y in [(0., 0.), (.1, 1.), (.5, .5), (1., 1.)]]
    table = diagnosis.reliability(rows)
    assert [r['count'] for r in table['bins']] == [1, 1, 0, 0, 0, 1, 0, 0, 0, 1]
    assert table['bins'][5]['observed'] == .5
    assert table['count'] == 4


def test_no_E2_availability_means_are_exactly_shared_and_native_noise_is_seeded():
    _, inputs, parameters, calendar = fixture()
    _, means = diagnosis.native_v2(inputs, parameters, calendar, 1, 100, 7, 'ROS', None, trace=True)
    first = diagnosis.native_uncertainty(means, 1, 7)
    assert first == diagnosis.native_uncertainty(means, 1, 7)
    assert first != means


def test_reliability_aligns_native_and_scaled_scoring_windows():
    rows = [{'origin': origin, 'week': origin, 'order': 1, 'pair': [0, 1],
             'probability': .9, 'outcome': 1., 'mean': 1., 'variance': 1., 'actual_margin': 1.}
            for origin in (3, 10)]
    arms = {'v1': rows, 'v2': rows, 'v2_scaled': rows[1:]}
    report = diagnosis.aligned_reliability({'ACTIVE': {'1w': arms}})['ACTIVE']['1w']
    assert set(report['full_native']) == {'v1', 'v2'}
    assert report['full_native']['v1']['count'] == 2
    assert all(r['count'] == 1 for r in report['heldout'].values())
    bad = copy.deepcopy(arms)
    bad['v2_scaled'] = copy.deepcopy(bad['v2_scaled'])
    bad['v2_scaled'][0]['pair'] = [0, 2]
    with pytest.raises(ValueError, match='identical scoring cohort'):
        diagnosis.aligned_reliability({'ACTIVE': {'1w': bad}})
