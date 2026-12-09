from courtside.league_standings import capture, records, weekly_scores


def test_standings_sort_by_win_rate_then_pf_and_preserve_points_against():
    teams = [
        {'id': 1, 'name': 'First', 'record': {'wins': 2, 'losses': 1, 'pointsFor': 4000, 'pointsAgainst': 3700}},
        {'id': 2, 'name': 'Second', 'record': {'wins': 2, 'losses': 1, 'pointsFor': 3900, 'pointsAgainst': 4100}},
        {'id': 3, 'name': 'Third', 'record': {'wins': 1, 'losses': 1, 'ties': 1, 'pointsFor': 4300}},
    ]
    rows = records(teams[::-1])
    assert [r['id'] for r in rows] == [1, 2, 3]
    assert rows[0]['pa'] == 3700
    assert rows[2]['pa'] is None and rows[2]['win_pct'] == .5


def test_weekly_points_use_settled_totals_and_skip_partial_weeks():
    evidence = {'1': [{'matchup_id': 1, 'actual': 100}, {'matchup_id': 2, 'actual': 150}],
                '2': [{'matchup_id': 1, 'actual': 120}, {'matchup_id': 2, 'actual': 160}],
                '3': [{'matchup_id': 1, 'actual': 100}],
                '4': [{'matchup_id': 1, 'actual': 80}]}
    week, = weekly_scores(evidence, [1, 2, 3, 4], 1, {1: {2}}, 2)
    assert week == {'week': 1, 'pf': 100, 'pa': 120, 'average': 100, 'all_play': [1, 1, 1]}
    assert weekly_scores(evidence, [1, 2, 3, 4], 1, {1: {2, 3}}, 2)[0]['pa'] is None
    assert weekly_scores(evidence, [1, 2, 3, 4], 1, {1: {2}}, 0) == []


def test_radar_standings_use_espn_records_and_stamp_without_a_season_forecast():
    overall = {'wins': 4, 'losses': 1, 'ties': 0, 'pointsFor': 6212, 'pointsAgainst': 5980}
    payload = {'teams': [{'id': 3, 'name': 'Ours', 'record': {'overall': overall}}],
               'settings': {'scheduleSettings': {'matchupPeriodCount': 19, 'playoffTeamCount': 4,
                                                 'playoffMatchupPeriodLength': 2}}}
    result = capture(payload, 3, '2026-11-24T04:30:00Z')
    assert result == {'as_of': '2026-11-24T04:30:00Z', 'our_team_id': 3, 'regular': 19, 'playoffs': 4,
                      'round_length': 2, 'teams': [{'id': 3, 'name': 'Ours', 'record': [4, 1, 0],
                                                    'win_pct': 0.8, 'pf': 6212, 'pa': 5980}]}
    payload['teams'].append({'id': 4, 'name': 'Incomplete'})
    assert capture(payload, 3, '2026-11-24T04:31:00Z') is None
