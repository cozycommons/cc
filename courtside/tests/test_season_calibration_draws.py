"""Synthetic draws only; never open retained research evidence."""
import random
import stat

import pytest

from courtside import season_calibration_draws as draws
from courtside import season_replay as replay


def fixture(trials=50, teams=4, weeks=5, seed=3):
    rng = random.Random(seed)
    arms = ['v1', 'v2']
    simulated = {arm: [[[rng.gauss(100+10*side, 15) for _ in range(trials)] for side in range(teams)]
                       for _ in range(weeks)] for arm in arms}
    simulated['v2'][2][0][:5] = simulated['v2'][2][1][:5]  # exact ties
    actual = [[100.+week+side for side in range(teams)] for week in range(weeks)]
    actual[3][2] = None
    actual[1][0] = actual[1][1]
    pairs = {w: [(0, 1), (2, 3)] if w % 2 else [(0, 2), (1, 3)] for w in range(1, weeks+1)}
    return simulated, actual, pairs, arms


def test_stored_draws_rescore_exactly_like_replay(tmp_path):
    simulated, actual, pairs, arms = fixture()
    for current in (2, 4):
        record = draws.origin_record(simulated, actual, pairs, current, league_key='L', arms=arms)
        path = tmp_path/f'L-origin-{current}.draws.gz'
        draws.write(path, record)
        stored = draws.read(path)
        for arm in arms:
            for stop in {current, min(5, current+3), 5}:
                expected = replay.score_horizon(simulated[arm], actual, pairs, current, stop, coverage=stop == 5)
                assert draws.score(stored, arm, stop, coverage=stop == 5) == expected
        assert stored['margins'] == record['margins'] and stored['ros_wins'] == record['ros_wins']
    assert [r['origin'] for r in draws.load_run(tmp_path)] == [2, 4]


def test_record_content_errors_and_ros_validity():
    simulated, actual, pairs, arms = fixture()
    record = draws.origin_record(simulated, actual, pairs, 3, league_key='L', arms=arms)
    assert [m['week'] for m in record['matchups']] == [3, 3, 4, 4, 5, 5]
    assert record['matchups'][2]['actual_margin'] is None  # week 4 pair (0, 2) includes unknown side 2
    row = next(r for r in record['team_weeks'] if r['week'] == 3 and r['team'] == 1)
    assert row['error']['v1'] == pytest.approx(sum(simulated['v1'][2][1])/50-actual[2][1])
    assert [r['valid'] for r in record['ros']] == [False, True, False, True]
    assert record['ros'][0]['actual_wins'] is None


def test_write_is_private_exclusive_and_verified(tmp_path):
    simulated, actual, pairs, arms = fixture()
    record = draws.origin_record(simulated, actual, pairs, 2, league_key='L', arms=arms)
    path = tmp_path/'L-origin-2.draws.gz'
    draws.write(path, record)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    with pytest.raises(FileExistsError):
        draws.write(path, record)
    assert draws.verified(path)
    corrupt = tmp_path/'L-origin-3.draws.gz'
    corrupt.write_bytes(path.read_bytes()[:-40])
    assert not draws.verified(corrupt)
    assert not list(tmp_path.glob('.*.tmp'))
