"""Offline negative-tail experiment contracts, using synthetic draws only."""
import random
import runpy
from pathlib import Path

import pytest

study = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'scripts/live_spread_study.py'))


def test_shift_preserves_mean_and_allows_negative_live_points_only():
    draw = study['draw']
    pregame = [{'id': 1, 'mean': .1, 'fraction': 1, 'p_play': 1}]
    assert draw(pregame, .5, .5, 0, 100, random.Random(71)) == draw(
        pregame, .5, .5, 0, 100, random.Random(71), shift=7/12)
    live = [{**pregame[0], 'fraction': .1}]
    values = draw(live, .5, .5, 0, 30000, random.Random(71), shift=7/12)
    assert values[0] < 0
    assert sum(values)/len(values) == pytest.approx(.1, abs=.02)
    absent = [{**live[0], 'p_play': 0}]
    assert set(draw(absent, .5, .5, 0, 100, random.Random(71), shift=7/12)) == {0}


def test_negative_tail_fit_and_candidate_budget():
    # Two negative day-sides, one with repeated captures: each side gets equal fit weight.
    rows = [('a', 0, [{'id': 1, 'mean': 1, 'fraction': .1}], -1), ('a', 0, [{'id': 1, 'mean': 1, 'fraction': .1}], -3),
            ('b', 1, [{'id': 1, 'mean': 1, 'fraction': .1}, {'id': 2, 'mean': 1, 'fraction': .2}], -8)]
    result = study['negative_tail_study'](rows, .5, 100)
    assert result['fit_shift'] == 3
    assert result['negative_day_sides'] == 2
    assert [r['shift'] for r in result['results']] == [0, 1.5, 3, 6]
