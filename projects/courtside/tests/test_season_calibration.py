"""Synthetic mathematical invariants only; no research or runtime data."""
import ast
import copy
import math
from pathlib import Path
import random

import pytest

from courtside import season_calibration as cal


def row(league='league', origin='2025-01-06', horizon='1w', week=1,
        a=1, b=2, draws=None, actual=1.):
    return {'league_key': league, 'origin': origin, 'horizon': horizon,
            'week': week, 'a': a, 'b': b,
            'margin_draws': [-1., 1., 2., 2.] if draws is None else draws,
            'actual_margin': actual}


def leagues_by_fold(folds=3):
    found = {}
    for i in range(1000):
        name = f'synthetic-league-{i}'
        found.setdefault(cal.league_fold(name, folds=folds), name)
        if len(found) == folds:
            return [found[i] for i in range(folds)]
    raise AssertionError('Missing synthetic fold')


def test_brier_and_ties_are_half_win_squared_errors():
    assert cal.brier_score([0., .5, 1.], [0., .5, 1.]) == 0
    assert cal.brier_score([0., 1., .5], [1., 0., .5]) == pytest.approx(2/3)
    assert cal.brier_score([.5], [1]) == .25


def test_fixed_bins_edges_and_empty_counts():
    bins = cal.reliability_curve([0., .1, .19, .9, 1.], [0., .5, 1., 1., 0.])
    assert len(bins) == 10
    assert [b['count'] for b in bins] == [1, 2, 0, 0, 0, 0, 0, 0, 0, 2]
    assert bins[1]['mean_probability'] == pytest.approx(.145)
    assert bins[1]['outcome_rate'] == .75
    assert bins[2]['outcome_rate'] is None
    assert bins[-1]['upper'] == 1


@pytest.mark.parametrize('bins', [1, 2, 10, 30])
def test_murphy_exact_identity_with_ties_and_within_bin_variation(bins):
    rng = random.Random(42)
    p = [rng.random() for _ in range(300)] + [0, 1]
    y = [rng.choice([0, .5, 1]) for _ in p]
    result = cal.murphy_decomposition(p, y, bins=bins)
    assert result['brier'] == pytest.approx(result['reliability']-result['resolution']+
                                          result['uncertainty']+result['within_bin'], abs=1e-14)
    ybar = sum(y)/len(y)
    assert result['uncertainty'] == pytest.approx(ybar*(1-ybar)-sum(v*(1-v) for v in y)/len(y))


def test_murphy_known_reliability_resolution_and_negative_within():
    result = cal.murphy_decomposition([.25, .25, .75, .75], [0, 0, 1, 1], bins=2)
    assert result['brier'] == .0625
    assert result['reliability'] == .0625
    assert result['resolution'] == result['uncertainty'] == .25
    assert result['within_bin'] == 0
    # Perfect resolution inside ONE coarse bin must not get lost in the sum.
    result = cal.murphy_decomposition([0, 1], [0, 1], bins=1)
    assert result['within_bin'] == -.25
    assert result['brier'] == 0
    assert cal.murphy_decomposition([.5], [.5])['uncertainty'] == 0


def test_log_loss_floor_is_trial_count_dependent_and_leaves_brier_raw():
    assert cal.log_loss([0, 1], [1, 0], trials=99) == pytest.approx(math.log(200))
    assert cal.log_loss([.5], [.5], trials=99) == pytest.approx(math.log(2))
    assert cal.log_loss([0, 0], [1, 1], trials=[9, 99]) == pytest.approx((math.log(20)+math.log(200))/2)
    assert cal.brier_score([0, 1], [0, 1]) == 0
    assert cal.log_loss([0, 1], [0, 1], trials=99) > 0


@pytest.mark.parametrize('probabilities,outcomes', [([], []), ([.1], []),
                         ([float('nan')], [0]), ([float('inf')], [1]),
                         ([-.1], [0]), ([1.1], [0]), ([.5], [.25]), ([True], [1])])
def test_bad_scoring_inputs_rejected(probabilities, outcomes):
    for function in (cal.brier_score, cal.reliability_curve, cal.murphy_decomposition):
        with pytest.raises(ValueError):
            function(probabilities, outcomes)
    with pytest.raises(ValueError):
        cal.log_loss(probabilities, outcomes, trials=10)


@pytest.mark.parametrize('trials', [0, -1, True, 1.5, [], [1, 2]])
def test_invalid_trial_counts_rejected(trials):
    with pytest.raises(ValueError):
        cal.log_loss([.5], [1], trials=trials)


def test_discrete_pit_formula_atoms_and_outside_support():
    samples = [0., 1., 1., 2.]
    assert cal.randomized_pit(samples, 1, u=.25) == .375
    assert cal.randomized_pit(samples, .5, u=.9) == .25
    assert cal.randomized_pit(samples, 3, u=.1) == 1
    assert cal.randomized_pit([1, 1], 0, u=.1) == 0
    assert cal.randomized_pit([2]*10, 2, u=.37) == .37
    assert samples == [0, 1, 1, 2]


def test_fractional_coverage_corrects_degenerate_inclusive_overcoverage():
    result = cal.central_interval_coverage([2]*10, 2)
    assert result['coverage'] == pytest.approx(.8)
    assert result['inclusive_coverage'] == 1
    assert result['lower'] == result['upper'] == 2
    assert cal.central_interval_coverage([2]*10, 1)['coverage'] == 0


@pytest.mark.parametrize('samples', [[0, 0, 0, 1], [0, .5, 1, 1, 1, 2], [5]*7])
@pytest.mark.parametrize('level', [.5, .8, .95])
def test_empirical_predictive_expected_fractional_coverage_is_nominal(samples, level):
    covered = [cal.central_interval_coverage(samples, actual, level=level)['coverage'] for actual in samples]
    assert sum(covered)/len(covered) == pytest.approx(level)


def test_coverage_matches_integrated_randomized_pit():
    samples = [0, 0, .5, 1, 1]
    for actual in set(samples):
        pits = [cal.randomized_pit(samples, actual, u=(i+.5)/1000) for i in range(1000)]
        simulated = sum(.1 <= p <= .9 for p in pits)/len(pits)
        assert simulated == pytest.approx(cal.central_interval_coverage(samples, actual)['coverage'])


@pytest.mark.parametrize('samples,actual,u', [([], 0, .5), ([0], -.5, .5),
                         ([.1], 0, .5), ([0], .1, .5), ([0], 0, 1),
                         ([0], 0, -.1), ([float('nan')], 0, .5)])
def test_bad_pit_inputs_rejected(samples, actual, u):
    with pytest.raises(ValueError):
        cal.randomized_pit(samples, actual, u=u)


def test_scaling_preserves_mean_trial_order_and_covariance():
    weeks = [[-4, 1, 3], [-8, 2, 6]]
    original = copy.deepcopy(weeks)
    scaled = cal.scale_margins(weeks, 2)
    assert scaled == [[-8, 2, 6], [-16, 4, 12]]
    assert [sum(w) for w in scaled] == [sum(w) for w in weeks]
    assert sum(a*b for a, b in zip(*scaled)) == 4*sum(a*b for a, b in zip(*weeks))
    assert weeks == original
    assert cal.win_count_samples(weeks, scale=2) == [0, 2, 2]
    assert cal.win_count_samples([weeks[0], [-m for m in weeks[0]]]) == [1, 1, 1]


def test_scaling_centered_at_each_mean_with_ties_and_complementarity():
    draws = [-1, 1, 2, 2]
    assert cal.scale_margins([draws], 0) == [[1, 1, 1, 1]]
    assert cal.scale_margins([draws], .5) == [[0, 1, 1.5, 1.5]]
    assert cal.win_probability(draws, scale=.5) == .875
    assert cal.win_probability([-m for m in draws], scale=.5) == .125
    assert cal.win_count_samples([draws, draws], scale=.5) == [1, 2, 2, 2]
    assert cal.win_probability([-1, 0, 1]) == .5
    assert cal.win_probability([-1e20, 0, 1], scale=1) == .5


@pytest.mark.parametrize('weeks,scale', [([], 1), ([[]], 1), ([[1], [1, 2]], 1),
                         ([[1]], -1), ([[float('inf')]], 1), ([[1]], float('nan'))])
def test_bad_draws_rejected(weeks, scale):
    with pytest.raises(ValueError):
        cal.scale_margins(weeks, scale)


def test_fast_grid_counts_match_explicit_transform_even_at_ties():
    rng = random.Random(5)
    for draws in ([-1, 1, 2, 2], [-1e20, 0, 1], [0]*10,
                  [rng.gauss(3, 10) for _ in range(101)]):
        scales = [0, .25, .5, 1, 1.7, 4]
        assert cal._grid_probabilities(draws, scales) == [cal.win_probability(draws, scale=s) for s in scales]


def test_cross_fit_excludes_heldout_outcomes_and_freezes_whole_leagues():
    leagues = leagues_by_fold()
    rows = [row(league=l, origin=d, actual=-1 if j == 0 else 1)
            for j, l in enumerate(leagues) for d in ('2025-01-06', '2025-01-13')]
    original = copy.deepcopy(rows)
    result = cal.cross_fit_scale(rows, folds=3, bounds=(.25, 2), grid_size=8)
    changed = copy.deepcopy(rows)
    for r in changed:
        if r['league_key'] == leagues[0]:
            r['actual_margin'] = 1
    again = cal.cross_fit_scale(changed, folds=3, bounds=(.25, 2), grid_size=8)
    fit = lambda result: next(f for f in result['folds'] if f['fold'] == 0)
    assert fit(result)['scale'] == fit(again)['scale']
    assert fit(result)['train_brier'] == fit(again)['train_brier']
    assert result['predictions'][0]['probability'] == again['predictions'][0]['probability']
    assert result['predictions'][0]['brier'] != again['predictions'][0]['brier']
    assert rows == original
    assert result['observed_count'] == 6
    for i, p in enumerate(result['predictions']):
        assert p['fold'] == cal.league_fold(rows[i]['league_key'], folds=3)
    # Independently enumerate each fold's OTHER-fold objective.
    for fitted in result['folds']:
        train = [r for r in rows if cal.league_fold(r['league_key'], folds=3) != fitted['fold']]
        best = min(result['candidate_scales'], key=lambda s: (
            cal.brier_score([cal.win_probability(r['margin_draws'], scale=s) for r in train],
                            [float(r['actual_margin'] > 0) for r in train]), abs(s-1), s))
        assert fitted['scale'] == best


def test_crossfit_bands_horizons_missingness_and_row_weighted_scores():
    rows = []
    for league in leagues_by_fold():
        rows.extend([row(league=league, draws=[1, 1], horizon='1w'),
                     row(league=league, draws=[1, 1], horizon='4w'),
                     row(league=league, draws=[1, 1], horizon='ROS', week=1),
                     row(league=league, draws=[1, 1], horizon='ROS', week=2, actual=None),
                     row(league=league, origin='2025-01-13', horizon='ROS', draws=[1, 1])])
    result = cal.cross_fit_scale(rows, folds=3, grid_size=7)
    assert all(f['scale'] == 1 for f in result['folds'])
    assert result['unknown_count'] == 3
    assert result['scores_by_band']['1w']['count'] == 6
    assert result['scores_by_band']['2w+']['count'] == 6
    assert result['scores_by_horizon']['ROS']['count'] == 6
    assert result['predictions'][3] is None
    assert result['predictions'][2]['band'] == '2w+'
    assert result['predictions'][4]['band'] == '1w'
    for h, scores in result['scores_by_horizon'].items():
        predicted = [p for r, p in zip(rows, result['predictions']) if r['horizon'] == h and p is not None]
        assert scores['brier'] == sum(p['brier'] for p in predicted)/len(predicted)
        assert scores['log_loss'] == pytest.approx(sum(p['log_loss'] for p in predicted)/len(predicted))


def test_crossfit_is_input_permutation_invariant():
    rows = [row(league=l, actual=(-1)**i) for i, l in enumerate(leagues_by_fold())]
    result = cal.cross_fit_scale(rows, folds=3)
    reversed_result = cal.cross_fit_scale(rows[::-1], folds=3)
    assert result['folds'] == reversed_result['folds']
    assert result['predictions'] == reversed_result['predictions'][::-1]


def test_empty_training_band_unknown_only_and_misaligned_draws_fail():
    with pytest.raises(ValueError, match='training'):
        cal.cross_fit_scale([row()], folds=3)
    with pytest.raises(ValueError, match='No observed'):
        cal.cross_fit_scale([row(actual=None)])
    with pytest.raises(ValueError, match='Trials must align'):
        cal.cross_fit_scale([row(horizon='ROS', draws=[1, 2]), row(horizon='ROS', week=2, draws=[1])])


@pytest.mark.parametrize('change', [{'origin': '20250106'}, {'horizon': '0w'},
                                  {'league_key': ''}, {'a': 2}, {'week': []}])
def test_invalid_row_identity_rejected(change):
    r = row()
    r.update(change)
    with pytest.raises(ValueError):
        cal.cross_fit_scale([r])


def test_duplicate_and_reversed_matchups_rejected():
    for second in (row(), row(a=2, b=1)):
        with pytest.raises(ValueError, match='Duplicate'):
            cal.cross_fit_scale([row(), second])


def bootstrap_rows():
    return [row(league=l, origin=f'2025-01-{d:02d}')
            for l in ('a', 'b', 'c') for d in (6, 13, 20, 27)]


def test_paired_constant_shift_zero_and_reproducibility():
    rows = bootstrap_rows()
    reference = [i/10 for i in range(len(rows))]
    candidate = [v-1 for v in reference]
    result = cal.paired_difference_interval(rows, candidate, reference, resamples=51)
    assert result == cal.paired_difference_interval(rows, candidate, reference, resamples=51)
    assert result['estimate'] == -1
    for name in ('league_90', 'calendar_week_90', 'joint_90'):
        assert result[name] == [-1, -1]
        assert result['valid_resamples'][name] == 51
    zero = cal.paired_difference_interval(rows, reference, reference, resamples=51)
    assert zero['joint_90'] == [0, 0]


def test_bootstrap_ratio_weights_rows_not_equal_cell_means_and_counts_missing():
    rows = [row(league='a'), row(league='a', a=3, b=4), row(league='b'), row(league='c')]
    result = cal.paired_difference_interval(rows, [0, 0, 3, None], [0, 0, 0, None], resamples=20)
    assert result['estimate'] == 1
    assert result['count'] == 3


def test_shared_calendar_shocks_do_not_shrink_with_duplicated_leagues():
    rows = bootstrap_rows()
    losses = [0, 0, 1, 1]*3
    result = cal.paired_difference_interval(rows, losses, [0]*len(rows), block_weeks=1, resamples=200)
    # With only common shocks, league sampling cannot change any replicate.
    assert result['league_90'] == [.5, .5]
    assert result['joint_90'] == result['calendar_week_90']
    assert result['joint_90'][0] < .5 < result['joint_90'][1]


def test_whole_league_effects_do_not_shrink_with_repeated_weeks():
    rows = bootstrap_rows()
    losses = [0]*4+[1]*4+[2]*4
    result = cal.paired_difference_interval(rows, losses, [0]*len(rows), block_weeks=1, resamples=200)
    assert result['calendar_week_90'] == [1, 1]
    assert result['joint_90'] == result['league_90']
    assert result['joint_90'][0] < 1 < result['joint_90'][1]


def test_calendar_gaps_are_not_compressed_and_empty_replicates_are_reported():
    rows = [row(origin='2025-01-06'), row(origin='2025-02-03')]
    result = cal.paired_difference_interval(rows, [0, 1], [0, 0], block_weeks=1, resamples=200)
    assert result['calendar_week_count'] == 5
    assert result['skipped_empty']['joint_90'] > 0
    assert result['valid_resamples']['joint_90']+result['skipped_empty']['joint_90'] == 200


def test_bootstrap_preserves_within_cell_duplicate_dependence():
    rows = bootstrap_rows()
    losses = [i%3 for i in range(len(rows))]
    result = cal.paired_difference_interval(rows, losses, [0]*len(rows), resamples=50, block_weeks=2)
    doubled = rows+[{**r, 'a': 3, 'b': 4} for r in rows]
    repeat = cal.paired_difference_interval(doubled, losses*2, [0]*len(doubled), resamples=50, block_weeks=2)
    assert result['joint_90'] == repeat['joint_90']
    assert result['estimate'] == repeat['estimate']


def test_bootstrap_rejects_unpaired_mixed_and_off_grid_inputs():
    with pytest.raises(ValueError, match='missingness'):
        cal.paired_difference_interval([row()], [None], [0])
    with pytest.raises(ValueError, match='align'):
        cal.paired_difference_interval([row()], [], [])
    with pytest.raises(ValueError, match='one horizon'):
        cal.paired_difference_interval([row(), row(horizon='4w')], [0, 0], [0, 0])
    with pytest.raises(ValueError, match='calendar grid'):
        cal.paired_difference_interval([row(), row(origin='2025-01-07')], [0, 0], [0, 0])
    with pytest.raises(ValueError, match='No observed'):
        cal.paired_difference_interval([row()], [None], [None])


def test_module_has_only_pure_stdlib_imports_and_no_io_calls():
    source = Path(cal.__file__).read_text()
    tree = ast.parse(source)
    allowed = {'bisect', 'collections', 'datetime', 'hashlib', 'math', 'random'}
    imports = [node for node in ast.walk(tree) if isinstance(node, (ast.Import, ast.ImportFrom))]
    assert all((node.level == 0 and node.module in allowed) if isinstance(node, ast.ImportFrom)
               else all(alias.name in allowed for alias in node.names) for node in imports)
    assert not any(isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and
                   node.func.id in {'open', 'exec', 'eval', '__import__'} for node in ast.walk(tree))
