import json
from datetime import timedelta

import minutes_fixtures as tmc
from courtside import durability


def test_cells_start_at_the_live_rule_and_move_with_settled_plays_only():
    s = tmc.store()
    for d in range(1, 11):  # Ten DAY_TO_DAY listings, all played: the cell climbs from .60.
        tmc.line(s, 1, d, 30.0)
        tmc.status(s, 1, d, 'DAY_TO_DAY')
    tmc.line(s, 1, 0, 30.0)
    tmc.status(s, 1, 0, 'DAY_TO_DAY')
    tmc.line(s, 2, 0, 0, dnp=True)  # An OUT player sits: the live rule already says 0.
    tmc.status(s, 2, 0, 'OUT')
    panel = durability.rows(s.db, tmc.ACCOUNT, tmc.SEASON)
    today = [r for r in panel if r['day'] == tmc.minutes_trend.et_day(tmc.TIP)]
    assert {r['status'] for r in today} == {'DAY_TO_DAY', 'OUT'} and all(r['live'] in (0.0, durability.DTD_PLAY) for r in today)
    fitted = durability.fit(panel, today[0]['captured'])
    cell = fitted[('DAY_TO_DAY', '0')]
    assert cell['n'] == 10 and cell['plays'] == 10 and abs(cell['p'] - (.6 * 20 + 10) / 30) < 1e-9
    assert ('OUT', '0') not in fitted  # Today's rows are not settled yet.
    report = durability.replay(s.db, tmc.ACCOUNT, tmc.SEASON)
    assert report['rows'] == 12 and report['dnp_rows'] == 1 and report['brier_gap']['n'] == 12
    out = next(c for c in report['calibration'] if c['status'] == 'OUT')
    assert out == {'status': 'OUT', 'games_missed': '0', 'n': 1, 'realized': 0.0, 'live': 0.0, 'shadow_mean': 0.0,
                   'realized_95': [0.0, 0.793], 'live_outside_95': False}  # Wilson: one row cannot pin a rate.
    assert durability.wilson(1, 1) == [0.207, 1.0] and durability.wilson(50, 100) == [0.404, 0.596]
    s.close()


def test_games_missed_buckets():
    assert [durability.missed_bucket(n) for n in (0, 1, 3, 9)] == list(durability.MISSED)
