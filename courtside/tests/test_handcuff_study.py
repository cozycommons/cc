"""Contracts of the offline handcuff study, not a runtime gate."""
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import handcuff_study as study

SCORING = [{'stat_id': 0, 'points': 1.}, {'stat_id': 6, 'points': 1.}, {'stat_id': 3, 'points': 2.},
           {'stat_id': 2, 'points': 4.}, {'stat_id': 1, 'points': 4.}, {'stat_id': 11, 'points': -2.},
           {'stat_id': 13, 'points': 2.}, {'stat_id': 14, 'points': -1.}, {'stat_id': 15, 'points': 1.},
           {'stat_id': 16, 'points': -1.}, {'stat_id': 17, 'points': 1.}]


def test_league_points_from_a_box_line():
    line = dict(points='10', rebounds='5', assists='3', steals='1', blocks='0', turnovers='2',
                field_goals_made='4', field_goals_attempted='9', free_throws_made='1',
                free_throws_attempted='2', three_point_field_goals_made='1')
    assert study.fpts(line, SCORING) == 10 + 5 + 6 + 4 - 4 + 8 - 9 + 1 - 2 + 1
    with pytest.raises(KeyError):
        study.fpts(line, [{'stat_id': 99, 'points': 1.}])


def test_spells_split_on_played_games_and_keep_the_season_edge():
    dates = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6']
    assert study.missed_spells(dates, ['d1', 'd4']) == [['d2', 'd3'], ['d5', 'd6']]
    assert study.missed_spells(dates, dates) == []


def test_thin_splits_lean_on_the_role_prior():
    assert study.shrunk_uplift(20., 0, 3.) == 3.
    assert study.shrunk_uplift(20., 1, 3.) == pytest.approx((20 + 10 * 3) / 11)
    assert study.shrunk_uplift(20., 90, 3.) == pytest.approx((1800 + 30) / 100)


def test_reacting_after_news_still_wins_most_games():
    # Holding earns a game only when we would have lost the race, plus game one on late news.
    assert study.race_weights(3, .2, .5) == pytest.approx([.6, .2, .2])
    assert study.race_weights(2, 1., 0.) == [1., 1.]
    assert study.race_weights(0, .2, .5) == []


def test_policies_hold_one_backup_per_starter():
    rows = [dict(starter=1, backup=10, uplift=12., p_miss=.2, ev=9., recent_miss=False),
            dict(starter=1, backup=11, uplift=9., p_miss=.2, ev=8., recent_miss=True),
            dict(starter=2, backup=12, uplift=6., p_miss=.4, ev=7., recent_miss=True)]
    assert [r['backup'] for r in study.pick(rows, 'ev', 3)] == [10, 12]
    assert [r['backup'] for r in study.pick(rows, 'ev-min8', 3)] == [10]
    assert [r['backup'] for r in study.pick(rows, 'risk', 1)] == [12]
    assert [r['backup'] for r in study.pick(rows, 'recent-miss', 3)] == [11, 12]
