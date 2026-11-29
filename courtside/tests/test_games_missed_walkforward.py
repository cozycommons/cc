"""Reusable pieces of the offline walk-forward study; not a runtime gate."""
from datetime import date
from pathlib import Path
import sys
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'scripts'))
import games_missed_walkforward as study


def test_brier_is_squared_share_error_plus_outcome_variance():
    row = dict(played=60, games=80)
    assert study.brier(.75, row) == pytest.approx(.75*.25)
    assert study.brier(.5, row)-study.brier(.75, row) == pytest.approx((.5-.75)**2)


def test_window_needs_four_opportunities_and_four_misses():
    start = date(2020, 1, 1)
    days = {f'2020-01-{d:02d}': 7 for d in (1, 3, 5, 7, 9, 11, 13)} | {'2020-01-15': 7, '2020-01-17': 7}
    played = {'2020-01-01', '2020-01-03', '2020-01-15'}
    status = study.window_status(days, played, start, 2)
    assert status[0] == (True, 7)  # 4 of 7 missed
    assert status[1] is None        # only two opportunities in the second window


def test_window_team_is_the_most_frequent_one():
    days = {'2020-01-01': 1, '2020-01-02': 2, '2020-01-03': 2, '2020-01-04': 2}
    assert study.window_status(days, set(days), date(2020, 1, 1), 1) == [(False, 2)]


def test_cluster_interval_resamples_whole_players():
    result = study.cluster_interval([(1, 1.), (1, 1.), (2, 0.)], draws=200)
    assert result['mean'] == pytest.approx(2/3)
    assert result['clusters'] == 2 and result['n'] == 3
    lo, hi = result['interval']
    assert 0 <= lo <= hi <= 1


def test_lift_separates_same_team_from_cross_team_pairs():
    # Two teammates always out together, a third player out on other windows.
    status = {1: [(True, 'A'), (False, 'A'), (True, 'A'), (False, 'A')],
              2: [(True, 'A'), (False, 'A'), (True, 'A'), (False, 'A')],
              3: [(False, 'B'), (True, 'B'), (False, 'B'), (True, 'B')]}
    seasons = {2001: dict(windows=4, status=status, rate={1: .5, 2: .5, 3: .5})}
    out = study.lift(seasons, [2001], draws=50)
    assert out['same']['lift'] == pytest.approx(2.)
    assert out['different']['lift'] == pytest.approx(0.)
    assert out['same']['pair_windows'] == 4 and out['different']['pair_windows'] == 8
