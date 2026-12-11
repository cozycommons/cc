from datetime import date, timedelta

from research.league_sim.data import BoxRow
from research.team_switch.board import anchors
from research.team_switch.score import season_errors


def test_switch_uses_only_three_new_appearances_and_censors_another_move():
    day = date(2024, 2, 1)
    old = [BoxRow(day + timedelta(i), 1, 10, True, 30, 25) for i in range(10)]
    new = [BoxRow(day + timedelta(i), 1, 20, True, 10, 15) for i in range(10, 17)]
    dnp = BoxRow(day + timedelta(9), 1, 20, False, 0)
    cases = anchors(old + [dnp] + new)
    assert cases == anchors(old + new[:3])
    switch, = cases
    assert switch.new_minutes == 15
    assert switch.candidate == 15 * (330 / 295)
    assert switch.baseline == 27  # recent 18 versus earlier 30, 25% cold persistence
    assert season_errors(old + new + [BoxRow(day + timedelta(17), 1, 30, True, 20, 20)]) == (1, [])
    _, errors = season_errors(old + new + [BoxRow(day + timedelta(17), 1, 20, True, 10, 15)])
    assert errors == [(1, 17, switch.candidate - 10)]
