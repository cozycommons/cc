from datetime import date

from courtside import returner, stash_board


def test_an_injury_exit_game_keeps_counting_at_the_season_rate():
    # Curry 2026-11-11: nine games of 21-36 minutes, then a 6-minute exit.
    games = [(21, 32), (30, 33), (27, 46), (32, 69), (31, 58), (33, 53), (28, 47), (36, 65), (21, 38), (6, 1)]
    v = returner.value(games, 14)
    rate = sum(f for _, f in games)/sum(m for m, _ in games)
    assert v['exit_game'] is True
    assert v['value'] == round(rate * (33+28+36+21+6)/5, 2)


def test_without_an_exit_the_season_average_takes_the_return_ratio_for_the_absence():
    games = [(30, 40)] * 12
    assert returner.value(games, 4)['value'] == round(40*0.972, 2)
    assert returner.value(games, 25)['value'] == round(40*0.859, 2)
    assert returner.value(games, None)['value'] == round(40*0.929, 2)
    assert returner.value(games[:9], 4) is None   # under the study's 10 played games


def test_the_ir_route_charges_a_bench_spot_only_until_ir_opens_and_after_his_return():
    today, horizon, g, r, after = date(2026, 11, 15), 100, 0.5, 20.0, 40.0
    row = {'kind': 'injury', 'reported_return': '2026-12-15'}
    path = stash_board.ir_path(row, {'opens': '2026-11-20', 'holder': 'Murray'}, today, horizon, after, g, r, 0.0)
    after_days = horizon - 30 + 1
    keep = after_days*after*g
    assert path['edge_now'] == round(keep - (5 + after_days)*r*g, 1)
    assert path['edge_when_open'] == round(keep - after_days*r*g, 1)
    # Back before IR opens, an away player, or no date: no IR route.
    assert stash_board.ir_path({**row, 'reported_return': '2026-11-18'}, {'opens': '2026-11-20'}, today, horizon, after, g, r, 0) is None
    assert stash_board.ir_path({**row, 'kind': 'limbo'}, {'opens': '2026-11-20'}, today, horizon, after, g, r, 0) is None
    assert stash_board.ir_path(row, {'opens': None}, today, horizon, after, g, r, 0) is None
