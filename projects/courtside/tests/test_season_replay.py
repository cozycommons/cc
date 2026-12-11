"""Synthetic fixtures only: no retained artifacts or runtime data."""
import pytest

from courtside import season_replay as replay


def test_round_robin_and_greedy_draft_orders_are_relabelings():
    pairs = replay.round_robin(6, 8)
    seen = set()
    for week in range(1, 6):
        assert sorted(x for p in pairs[week] for x in p) == list(range(6))
        for a, b in pairs[week]:
            assert tuple(sorted((a, b))) not in seen
            seen.add(tuple(sorted((a, b))))
    assert len(seen) == 15
    base = replay.snake_draft(list(range(18)), 6, 3, list(range(6)))
    order = [3, 5, 1, 0, 2, 4]
    other = replay.snake_draft(list(range(18)), 6, 3, order)
    assert base[0] == [0, 11, 12]
    assert all(other[order[i]] == base[i] for i in range(6))
    with pytest.raises(ValueError):
        replay.round_robin(5, 2)


def test_features_use_strict_prefix_and_disjoint_training_history():
    rows = [{'period': 1, 'points': 100.}, {'period': 29, 'points': 10.},
            {'period': 35, 'points': 999999.}]
    f = replay.before_feature(rows, 20., 35, floor=28)
    assert f == {'prior': 20., 'trailing': 10., 'n': 1}
    rows[-1]['points'] = -999999.
    assert replay.before_feature(rows, 20., 35, floor=28) == f


def test_metrics_are_pairwise_and_missing_outcomes_never_become_zero():
    draws = [[[8., 12., 10., 10.], [5., 5., 5., 5.]],
             [[0., 0., 0., 0.], [5., 5., 5., 5.]]]
    actual = [[10., 5.], [None, 5.]]
    pairs = {1: [(0, 1)], 2: [(0, 1)]}
    result = replay.score_horizon(draws, actual, pairs, 1, 1, coverage=True)
    assert result['win_brier'] == [0., 1]
    assert result['expected_wins_mae'] == [0., 2]
    assert result['team_week_points_mae'] == [0., 2]
    assert result['ros_80_coverage'] == [2., 2]
    missing = replay.score_horizon(draws, actual, pairs, 1, 2, coverage=True)
    assert missing['win_brier'][1] == 1
    assert missing['expected_wins_mae'][1] == 0
    assert missing['team_week_points_mae'][1] == 3


def test_bootstrap_pairs_weeks_and_keeps_draft_replicates_dependent():
    rows = [{m: [float(i+2), 1] for m in replay.SPEC['metrics']} for i in range(8)]
    better = [{m: [r[m][0]-1., 1] for m in replay.SPEC['metrics']} for r in rows]
    report = replay.paired_report({'v1': rows, 'v2': better}, resamples=50)
    assert report['label'] == replay.LABEL
    for value in report['differences_vs_v1']['v2'].values():
        assert value['estimate'] == -1
        assert value['week_block_90'] == [-1, -1]
    # Multiplying identical draft assignments changes neither intervals nor means.
    pooled = {arm: [{m: [r[m][0]*5, r[m][1]*5] for m in r} for r in values]
              for arm, values in {'v1': rows, 'v2': better}.items()}
    assert replay.paired_report(pooled, resamples=50)['differences_vs_v1'] == report['differences_vs_v1']


def fixture_world():
    prior_rows = [{'player': 1, 'period': 1, 'points': 20., 'team': 1},
                  {'player': 2, 'period': 1, 'points': 10., 'team': 1}]
    target_rows = [{'player': 1, 'period': 2, 'points': 12., 'team': 1},
                   {'player': 2, 'period': 1, 'points': 8., 'team': 1}]
    prior = {'rows': prior_rows, 'slots': {'1': [11], '2': [11]}}
    target = {'rows': target_rows, 'slots': prior['slots'], 'opener': '2024-10-22',
              'team_games': {1: [(1, 'a', True), (2, 'b', True)]}, 'ambiguous': []}
    parameters = {'form': {h: {'k': 20} for h in ('1w', '4w', 'ROS')}}
    return replay.World(prior, target, {11: 1, 12: 1}, parameters)


def test_absent_starter_zero_and_unknown_starter_voids_truth():
    world = fixture_world()
    calendar = [{'week': 1, 'start': '2024-10-22', 'end': '2024-10-23'}]
    # Player 1 wins the pre-day projection priority; a missing played row is an
    # absence only on a verified complete team-game, never hindsight benching.
    actual, audit = world.truth([[1, 2]], calendar)
    assert actual == [[12.]] and audit == []
    world.unknown.add((1, 1))
    actual, audit = world.truth([[1, 2]], calendar)
    assert actual == [[None]] and len(audit) == 1


def test_shared_mean_freeze_is_identical_and_future_points_cannot_change_it():
    world = fixture_world()
    frozen, table = world.inputs([[1, 2]], 2, '1w', {'days': {}})
    assert table[0]['games_played'] is None
    assert all(p['prior'] == p['mean'] for p in frozen['rosters'][0]['players'])
    digest = replay.history.digest(table)
    world.groups[1][0]['points'] = 1234567.
    assert replay.history.digest(world.inputs([[1, 2]], 2, '1w', {'days': {}})[1]) == digest


def test_catalog_membership_does_not_filter_draft_and_pool_needs_prior_coverage():
    world = fixture_world()
    assert world.ranked == [1, 2]
    world.target['slots'] = {}
    assert world.ranked == [1, 2]
    assert world.inputs([[1]], 2, '1w', {'days': {}})[0]['pool']['pool'] == []
    world.prior[2]['n'] = 20
    assert world.inputs([[1]], 2, '1w', {'days': {}})[0]['pool']['pool'][0]['id'] == 2


def test_research_availability_controls_current_and_future_and_restores_live_object():
    world = fixture_world()
    calendar = [{'week': 1, 'start': '2024-10-22', 'end': '2024-10-22'},
                {'week': 2, 'start': '2024-10-29', 'end': '2024-10-29'}]
    inputs, _ = world.inputs([[1, 2]], 1, 'ROS', {'days': {'2024-10-22': [1], '2024-10-29': [1]}})
    parameters = {'absence': 1., 'strength_sd': 0., 'noise': {'sd_scale': 1., 'sd_power': 0.}, 'correlation': 0.}
    original = replay.shadow.assumptions.SEASON_V2_CURRENT_PLAY
    draws, metadata = replay.v2_scores(inputs, parameters, calendar, 1, trials=100, seed=7, horizon='ROS', stop_week=None)
    assert all(score == 0 for week in draws for team in week for score in team)
    assert metadata['availability_inputs'][0]['future_play'] == 0
    assert metadata['availability_inputs'][0]['out_later'] == original['OUT_later']
    assert metadata['availability_inputs'][0]['current'] == replay.shadow.assumptions.SEASON_V2_CURRENT_AVAILABILITY
    assert replay.shadow.assumptions.SEASON_V2_CURRENT_PLAY is original


def test_availability_override_restored_after_exception(monkeypatch):
    original = replay.shadow.assumptions.SEASON_V2_CURRENT_PLAY
    def broken(*a, **k):
        assert replay.shadow.assumptions.SEASON_V2_CURRENT_PLAY['ACTIVE'] == .8
        raise RuntimeError('synthetic')
    monkeypatch.setattr(replay.shadow, 'simulate_scores', broken)
    with pytest.raises(RuntimeError):
        replay.v2_scores({'rosters': []}, {'absence': .2}, [{'start': '2024-10-22'}], 1,
                         trials=100, seed=7, horizon='ROS', stop_week=None)
    assert replay.shadow.assumptions.SEASON_V2_CURRENT_PLAY is original


def test_permutation_preserves_scores_and_matches_draft_order():
    draws = [[[1., 2.], [3., 4.], [5., 6.]]]
    assert replay.permute(draws, [2, 0, 1]) == [[[3., 4.], [5., 6.], [1., 2.]]]


def test_unknown_completed_record_cannot_silently_seed_playoffs():
    with pytest.raises(ValueError, match='Unknown'):
        replay.observed_record([[None, 3.]], {1: [(0, 1)]}, 0, 2)
    record = replay.observed_record([[4., 3.], [2., 2.]], {1: [(0, 1)], 2: [(0, 1)]}, 0, 3)
    assert record == {'wins': 1, 'losses': 0, 'ties': 1, 'pointsFor': 6.}


def test_module_has_no_runtime_parameter_or_network_entry_points():
    import ast
    from pathlib import Path
    tree = ast.parse(Path(replay.__file__).read_text())
    calls = [n.func.attr for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)]
    assert not set(calls) & {'load_parameters', 'sources', 'evidence_paths', 'get_league', 'urlopen', 'connect'}
    assert not any(isinstance(n, ast.Name) and n.id == 'SQLiteStore' for n in ast.walk(tree))


def test_refit_uses_only_disjoint_2024_prior_and_expanding_completed_windows(monkeypatch):
    rows = [{'player': 1, 'period': p, 'points': float(p), 'team': 1} for p in range(1, 85)]
    data = {'rows': rows, 'season': 2024, 'opener': '2023-10-24', 'source': {'path': 'synthetic'}}
    selections = []
    real_choose = replay.history.choose
    def choose(candidates):
        for values in candidates.values():
            for row in values:
                assert row['feature']['prior'] == 14.5
                before = [p for p in range(29, 85) if p < row['cutoff']]
                assert row['feature']['n'] == len(before)
                if before:
                    assert row['feature']['trailing'] == sum(before)/len(before)
        selections.append(candidates)
        return real_choose(candidates)
    monkeypatch.setattr(replay.history, 'choose', choose)
    monkeypatch.setattr(replay.history, 'fit_noise', lambda residuals: {
        'sd_scale': 1., 'sd_power': .5, 'within_player_week_correlation': .1})
    monkeypatch.setattr(replay.history, 'absence_diagnostic', lambda *a, **k: {
        'status': 'pass', 'per_game_rate': {'estimate': .1}})
    fitted = replay.fit_2024(data)
    assert fitted['training_season'] == 2024
    assert fitted['heldout_opened'] is False
    assert fitted['strength_sd'] >= 0
    # After three all-training horizon selections, every prefix selection is
    # bounded by its later scoring cutoff, never a partially observed week.
    for candidates, cutoff in zip(selections[3:], replay.history.cutoffs(data)):
        assert all(r['end'] <= cutoff for r in candidates[None])
