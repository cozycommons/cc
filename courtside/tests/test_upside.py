from courtside import upside
from research.upside.run import anchor_day, build, trend_label


def test_features_need_ten_games_and_fantasy_minutes():
    assert upside.features([20.0]*9, [30.0]*9, 2) is None
    assert upside.features([20.0]*10, [12.0]*10, 2) is None
    x = upside.features([20.0]*5 + [30.0]*5, [25.0]*5 + [31.0]*5, 3, (18.0, 25))
    assert x['base'] == 25.0 and x['trend'] == 6.0 and x['group'] == '3'
    assert x['prior'] == 18.0 and x['gap'] == 7.0
    assert upside.features([20.0]*10, [30.0]*10, 1, (18.0, 19))['prior'] is None


def test_center_blends_last_season_at_ten_games():
    x = upside.features([30.0]*10, [30.0]*10, 5, (20.0, 30))
    assert upside.center(x) == 25.0
    assert upside.center(upside.features([30.0]*10, [30.0]*10, 1)) == 30.0


def _row(base, ros, group='2', prior=None, trend=0.0):
    return {'base': base, 'ros': ros, 'group': group, 'prior': prior, 'gap': None if prior is None else base - prior,
            'trend': trend, 'rate': base/30, 'g': 18}


def test_forecast_uses_same_year_group_residuals_around_the_target_center():
    pool = [_row(20, 24) for _ in range(50)] + [_row(20, 18, group='11+') for _ in range(50)]
    x = _row(22, None)
    f = upside.forecast(x, pool, k=30)
    assert f.n == 30 and f.median == 26.0 and f.p_up == 1.0
    assert upside.forecast(_row(22, None, group='3'), pool) is None


def test_baseline_up_share_comes_from_the_base_bucket():
    pool = [_row(21, 25) for _ in range(3)] + [_row(21, 20)] + [_row(36, 50)]
    assert upside.baseline(_row(22, None), pool)['p_up'] == 0.75


def test_anchor_is_the_day_the_median_team_reaches_18_games():
    days = {1: list(range(100, 140)), 2: list(range(105, 145)), 3: list(range(110, 150))}
    assert anchor_day(days) == 123


def test_trend_buckets():
    assert [trend_label(t) for t in (-4, -3.9, 3.9, 4)] == ['<= -4', '-4 to +4', '-4 to +4', '>= +4']


def test_build_scores_rows_with_ten_games_after_the_anchor():
    rows = []
    for season in (2009, 2010):
        for team in (1, 2, 3):
            for i in range(40):
                d = season*1000 + i
                rows.append({'pid': team, 'game_id': d*10+team, 'team': team, 'season': season, 'd': d,
                             'minutes': 30.0, 'fpts': 20.0 + (i >= 18)*5})
    built, counts = build(rows)
    assert len(built) == 3 and counts['2010:eligible'] == 3
    r = built[0]
    assert r['season'] == 2010 and r['base'] == 20.0 and r['ros'] == 25.0 and r['group'] == '2' and r['prior'] == 22.75


def test_played_scores_league_stats_and_skips_dnp_and_incomplete_lines():
    scoring = [{'stat_id': 0, 'points': 1}, {'stat_id': 6, 'points': 2}]
    lines = [{'dnp': False, 'minutes': 30, 'stats': {0: 20, 6: 5}},
             {'dnp': True, 'minutes': 0, 'stats': {}},
             {'dnp': False, 'minutes': 25, 'stats': {0: 10}}]
    assert upside.played(lines, scoring) == ([30], [30.0])


def test_chance_at_least_counts_analogs_at_or_above_the_level():
    pool = [_row(20, 26) for _ in range(3)] + [_row(20, 20)]
    assert upside.chance_at_least(_row(20, None), pool, 25.0) == 0.75


def test_packaged_pool_loads_with_integer_ids():
    doc = upside.load_pool()
    assert doc['pool'] and all(isinstance(k, int) for k in list(doc['first_season'])[:5])
    assert all(len(v) == 2 for v in list(doc['last_line'].values())[:5])


def test_losing_teams_rank_win_percentage_before_the_anchor():
    from datetime import date
    from research.upside import late_run
    d = date(2019, 11, 1).toordinal()
    results = {t: [(d + i, i < t) for i in range(10)] for t in range(1, 31)}
    assert late_run.losing_teams(results, d + 10, 2020) == set(range(1, 11))
    assert late_run.losing_teams(results, d + 3, 2020) == set(range(1, 4)) | set(range(4, 11))


def test_group_difference_and_its_bootstrap():
    from research.upside import late_run
    rows = [{'pid': i, 'season': 2010 + i % 5, 'gain': 3.0 if i < 50 else 1.0, 'young': i < 50} for i in range(100)]
    d = late_run.difference(rows, lambda r: r['young'], lambda r: not r['young'])
    assert d['diff'] == 2.0 and d['n_a'] == 50 and d['p_one_sided'] < .01
