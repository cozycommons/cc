"""Synthetic draws only; never open retained research evidence."""
import random

import pytest

from courtside import season_calibration as calibration
from courtside import season_calibration_draws as draws
from courtside import season_calibration_study as study

ARMS = ['v1', 'v2', 'v2_roster_revised_uncertainty', 'v2_no_replacement', 'v2_scaled']


def records(leagues=3, weeks=6, teams=4, trials=40):
    result = []
    for n in range(leagues):
        rng = random.Random(n)
        simulated = {arm: [[[rng.gauss(100+5*side+k, 20) for _ in range(trials)] for side in range(teams)]
                           for _ in range(weeks)] for k, arm in enumerate(ARMS)}
        actual = [[rng.gauss(100, 20) for _ in range(teams)] for _ in range(weeks)]
        actual[4][3] = None
        pairs = {w: [(0, 1), (2, 3)] if w % 2 else [(0, 2), (1, 3)] for w in range(1, weeks+1)}
        for current in range(2, weeks+1):
            result.append(draws.origin_record(simulated, actual, pairs, current, league_key=f'league-{n}', arms=ARMS))
    return result


def test_stored_ros_wins_match_contract_win_counts():
    record = records(leagues=1)[0]
    for arm in ARMS:
        for team in range(record['teams']):
            expected = calibration.win_count_samples(study.team_margins(record, arm, team))
            assert record['ros_wins'][arm][team] == expected


def test_compact_rows_follow_contract_and_brier_matches_replay_scorer():
    data = records()
    compacts = [study.compact(r, week_one='2025-10-20', seed=1) for r in data]
    first = compacts[0]['matchups'][0]
    assert first['origin'] == '2025-10-27' and first['horizon'] == '1w'
    assert first['probability']['v2'] == calibration.win_probability(data[0]['margins']['v2'][0])
    report = study.phase0(compacts, ARMS, seed=1)
    for horizon in study.HORIZONS:
        for arm in ARMS:
            total = count = 0
            for r in data:
                stop = study.horizon_stop(r, horizon)
                if stop is not None:
                    numerator, n = draws.score(r, arm, stop)['win_brier']
                    total, count = total+numerator, count+n
            murphy = report[horizon]['arms'][arm]['murphy']
            assert murphy['count'] == count == report[horizon]['observed']
            assert murphy['brier'] == pytest.approx(total/count, abs=1e-12)
    ros = report['ROS']['arms']['v2']['ros']
    assert sum(ros['pit_deciles']) == ros['teams'] > 0
    # Unknown week-5 side 3 voids its matchup but not the opponent's other weeks.
    assert report['1w']['matchups'] > report['1w']['observed']


def test_pit_uniforms_are_preassigned_and_shared_across_arms():
    u = study.pit_uniform(7, 'league-0', '2025-10-27', 2)
    assert u == study.pit_uniform(7, 'league-0', '2025-10-27', 2) and 0 <= u < 1
    assert u != study.pit_uniform(7, 'league-0', '2025-10-27', 3)


def test_intervals_effects_and_trigger():
    compacts = [study.compact(r, week_one='2025-10-20', seed=1) for r in records()]
    tasks = study.interval_tasks(compacts, ARMS, seed=3, resamples=30)
    names = {t['comparison'] for t in tasks}
    assert {'scale_interaction', 'v2_minus_v1', 'v2_scaled_minus_v2', 'v2_no_replacement_minus_v1'} <= names
    assert 'v1_minus_v2' not in names and 'v2_minus_v2' not in names
    table = study.phase1([study.run_interval(t) for t in tasks if t['metric'] == 'brier'])
    interaction = table['1w']['brier']['scale_interaction']['estimate']
    parts = [table['1w']['brier'][name]['estimate'] for name in ('scale_on_replacement_off', 'scale_on_replacement_on')]
    assert interaction == pytest.approx(parts[0]-parts[1])
    report = study.phase0(compacts, ARMS, seed=1)
    trigger = study.dispersion_trigger(report, table)
    assert set(trigger['horizons']) == set(study.HORIZONS) and isinstance(trigger['run'], bool)
    assert study.better(table, '1w', 'v2_scaled') in {'better', 'worse_against_a_reference', 'tie_or_inconclusive'}


def test_refit_matches_brute_force_grid_search_per_band():
    data = records(leagues=4, trials=30)
    rows = [r for record in data for r in study.matchup_rows(record, week_one='2025-10-20', arm='v2')]
    fit = study.refit_scale(rows, grid_size=11)
    assert calibration.league_fold('league-0', folds=fit['folds']) != fit['sentinel_fold']
    scales = sorted(set([.25+3.75*j/10 for j in range(11)]+[1.]))
    for band in ('1w', '2w+'):
        chosen = []
        for r in rows:
            if r['actual_margin'] is None:
                continue
            weeks = r['horizon'] == '1w' or (r['horizon'] == 'ROS' and all(
                x['week'] == r['week'] for x in rows if (x['league_key'], x['origin'], x['horizon']) ==
                (r['league_key'], r['origin'], 'ROS')))
            if (band == '1w') == weeks:
                chosen.append(r)
        y = [draws.outcome(r['actual_margin']) for r in chosen]
        objective = [calibration.brier_score([calibration.win_probability(r['margin_draws'], scale=s) for r in chosen], y)
                     for s in scales]
        best = min(range(len(scales)), key=lambda j: (objective[j], abs(scales[j]-1), scales[j]))
        assert fit['scales'][band] == scales[best] and fit['train_counts'][band] == len(chosen)


def test_crossfit_teams_identity_scale_matches_phase0():
    record = records(leagues=1)[0]
    fold = calibration.league_fold(record['league_key'])
    teams = study.crossfit_teams(record, 'v2', {(fold, '1w'): 1., (fold, '2w+'): 1.},
                                 week_one='2025-10-20', seed=1)
    stored = study.compact(record, week_one='2025-10-20', seed=1)['teams']
    assert [t['pit'] for t in teams] == [t['pit']['v2'] for t in stored]
    assert [t['coverage'] for t in teams] == [t['coverage']['v2']['coverage'] for t in stored]
