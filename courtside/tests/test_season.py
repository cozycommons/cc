from collections import Counter
import copy
import io
import json
import math
import time
from datetime import date, datetime, timedelta, timezone

import pytest

from courtside import season
from courtside.storage import SQLiteStore

FIRST = date(2026, 10, 20)
NOW = datetime(2026, 10, 23, 12, tzinfo=timezone.utc)
ACCOUNT = {'id': 'fixture', 'season': 2027, 'league_id': 1, 'swid': 'owner', 'espn_s2': 'fake'}


def player(pid, value=30, pro=1, slot=11, injury='ACTIVE'):
    return {'playerId': pid, 'lineupSlotId': slot, 'playerPoolEntry': {'player': {
        'id': pid, 'fullName': f'Player {pid}', 'proTeamId': pro, 'injuryStatus': injury,
        'eligibleSlots': [11, 12, 13], 'stats': [
            {'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': value},
            {'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 5, 'scoringPeriodId': 4, 'appliedTotal': 99999}]}}}


def league():
    return {'seasonId': 2027, 'scoringPeriodId': 4,
        'status': {'currentMatchupPeriod': 1, 'firstScoringPeriod': 1},
        'settings': {'scheduleSettings': {'matchupPeriodCount': 19, 'playoffTeamCount': 4,
            'playoffMatchupPeriodLength': 2, 'playoffSeedingRule': 'H2H_RECORD', 'matchupPeriods': {'1': [1]}},
            'scoringSettings': {'matchupTieRule': 'NONE'},
            'rosterSettings': {'lineupSlotCounts': {'11': 10, '12': 3, '13': 1}}},
        'teams': [{'id': i, 'name': f'Team {i}', 'abbrev': f'T{i}', 'owners': ['owner'] if i == 1 else [],
            'record': {'overall': {'wins': 0, 'losses': 0, 'ties': 0, 'pointsFor': i}},
            'roster': {'entries': [player(i)]}} for i in range(1, 13)],
        'schedule': [{'matchupPeriodId': week,
            'home': {'teamId': i, 'totalPoints': 60, 'pointsByScoringPeriod': {str(p): 0 for p in range(1, 8)}},
            'away': {'teamId': i+1, 'totalPoints': 60, 'pointsByScoringPeriod': {str(p): 0 for p in range(1, 8)}}}
            for week in range(1, 20) for i in range(1, 13, 2)]}


def nba_schedule():
    days = (date(2027, 4, 30)-FIRST).days+1
    return {'first': FIRST.isoformat(), 'through': '2027-04-30', 'source': 'fake full season',
            'captured_at': NOW.isoformat(),
            'days': {(FIRST+timedelta(days=i)).isoformat(): [1] for i in range(days)}}


@pytest.fixture(autouse=True)
def offline(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    def forbidden(*args, **kwargs):
        pytest.fail('Season tests must never contact ESPN/NBA')
    monkeypatch.setattr('urllib.request.urlopen', forbidden)


@pytest.fixture
def setup():
    store = SQLiteStore()
    store.save_account(ACCOUNT)
    yield store, league(), nba_schedule()
    store.close()


def run(setup, **kwargs):
    store, payload, schedule = setup
    return season.forecast(store, ACCOUNT, payload, schedule, now=kwargs.pop('now', NOW),
                           trials=kwargs.pop('trials', 200), **kwargs)


def test_calendar_first_sunday_later_weeks_and_two_week_playoff_rounds():
    weeks = season.matchup_calendar(FIRST, 19, 2, 4)
    assert weeks[:2] == [(date(2026, 10, 20), date(2026, 10, 25)),
                         (date(2026, 10, 26), date(2026, 11, 1))]
    assert weeks[18] == (date(2027, 2, 22), date(2027, 2, 28))
    assert weeks[19:] == [(date(2027, 3, 1), date(2027, 3, 7)),
                          (date(2027, 3, 8), date(2027, 3, 14)),
                          (date(2027, 3, 15), date(2027, 3, 21)),
                          (date(2027, 3, 22), date(2027, 3, 28))]
    assert season.matchup_calendar(date(2026, 10, 25), 2, 1, 2)[0] == (date(2026, 10, 25), date(2026, 10, 25))


def test_settings_drive_calendar_and_playoff_field(setup):
    store, payload, schedule = setup
    payload['settings']['scheduleSettings'].update(matchupPeriodCount=3, playoffTeamCount=2, playoffMatchupPeriodLength=1)
    result = run(setup)
    assert result['weeks_remaining'] == 3 and result['playoff_weeks'] == 1
    assert len(result['calendar']) == 4
    assert len(result['modes']['balanced']['teams'][0]['seed_pct']) == 2
    payload['settings']['scoringSettings']['matchupTieRule'] = 'HOME_TEAM_WINS'
    with pytest.raises(ValueError, match='Unsupported'):
        run(setup)


def test_daily_lineup_uses_season_projection_and_restores_out_ir_after_current_week(setup):
    store, payload, schedule = setup
    team = payload['teams'][0]
    team['roster']['entries'] += [player(99, 40, slot=13), player(98, 50, injury='OUT')]
    weeks = season.matchup_calendar(FIRST, 19, 2, 4)
    original = copy.deepcopy(payload)
    expected = season.weekly_expectations(payload, weeks, schedule, 1)
    assert expected[0][0] == 6*30
    assert expected[1][0] == 7*(30+40+50)
    assert payload == original  # No mutation of rosters, daily splits or injury state.
    payload['settings']['rosterSettings']['lineupSlotCounts']['11'] = 1
    assert season.weekly_expectations(payload, weeks, schedule, 1)[1][0] == 7*50


def test_missing_rosters_and_projections_fail_without_saving(setup):
    store, payload, schedule = setup
    payload['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']['stats'] = []
    with pytest.raises(ValueError, match='Season projection missing'):
        run(setup)
    assert store.get_preference('season:fixture') is None
    payload['teams'][0]['roster']['entries'] = []
    with pytest.raises(ValueError, match='Roster unavailable'):
        run(setup)


def test_player_without_season_projection_uses_labeled_recent_average(setup):
    store, payload, schedule = setup
    player_row = payload['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']
    player_row['stats'] = [{'seasonId': payload['seasonId'], 'statSourceId': 0, 'statSplitTypeId': 1,
                            'appliedAverage': 20.0, 'appliedTotal': 20.0, 'stats': {}}]
    result = run(setup, trials=200)
    assert result['estimated'] == [player_row['fullName']]


def test_overwhelming_team_has_near_certain_playoffs_and_title(setup):
    setup[1]['teams'][0]['roster']['entries'][0] = player(1, 30000)
    result = run(setup, trials=600)
    for mode in result['modes'].values():
        assert mode['teams'][0]['playoff_pct'] > 99
        assert mode['teams'][0]['title_pct'] > 99


def test_bracket_place_and_seed_probabilities_conserve_mass(setup):
    result = run(setup, trials=400)
    for mode in result['modes'].values():
        teams = mode['teams']
        for team in teams:
            assert sum(team['place_pct']) == pytest.approx(100)
            assert sum(team['seed_pct']) == pytest.approx(team['playoff_pct'])
        for place in range(12):
            assert sum(t['place_pct'][place] for t in teams) == pytest.approx(100)
        assert sum(t['playoff_pct'] for t in teams) == pytest.approx(400)


def simulation_inputs(payload, current=19, value=0):
    return dict(teams=payload['teams'], expected=[[value]*12 for _ in range(23)],
                pairings={19: [(i, i+1) for i in range(0, 12, 2)]},
                rules=season.league_rules(payload), current=current, ratios=[[] for _ in range(12)],
                k=math.inf, trials=100, seed=71)


def test_already_clinched_and_eliminated_records(setup):
    payload = setup[1]
    for i, team in enumerate(payload['teams']):
        team['record']['overall'].update(wins=18 if i < 4 else 0, losses=0 if i < 4 else 18)
    result = season.simulate_mode(**simulation_inputs(payload, value=30))
    assert [t['playoff_pct'] for t in result] == [100]*4 + [0]*8
    assert result[0]['record_now'] == [18, 0, 0]


def test_ties_count_half_wins_points_for_breaks_seed_ties_and_bracket_order(setup):
    result = season.simulate_mode(**simulation_inputs(setup[1]))
    assert all(t['expected_wins'] == .5 for t in result)
    assert [result[i]['seed_pct'] for i in (11, 10, 9, 8)] == [
        [100, 0, 0, 0], [0, 100, 0, 0], [0, 0, 100, 0], [0, 0, 0, 100]]
    assert [result[i]['place_pct'].index(100) for i in (11, 10, 9, 8)] == [0, 1, 2, 3]


def test_playoff_round_sums_both_weeks(setup):
    inputs = simulation_inputs(setup[1])
    # Team 12 is top seed but gets no points in the final's second week.
    # Team 11's second-week score dominates its opponent's whole round.
    inputs['expected'][22][10] = 100000
    result = season.simulate_mode(**inputs)
    assert result[10]['title_pct'] == 100
    assert result[11]['place_pct'][1] == 100


def test_saved_current_matchup_live_scores_and_projections_are_reused(setup):
    store, payload, schedule = setup
    entries = [{'home': {'id': i}, 'away': {'id': i+1}, 'scores': [100000 if i == 1 else 20, 0],
                'projected_totals': [100000 if i == 1 else 20, 0]}
               for i in range(1, 13, 2)]
    store.set_preference('simulation:fixture', {'season': 2027, 'matchup_id': 1, 'league': entries})
    expected = [[180]*12 for _ in range(23)]
    fixed, remaining = season.current_estimates(payload, store.get_preference('simulation:fixture'), 1, expected[0])
    assert fixed[:2] == [100000, 0] and remaining == [0]*12
    result = run(setup)
    assert result['modes']['projections']['teams'][0]['expected_wins'] >= 1
    # A different matchup or season cannot reuse these totals.
    saved = store.get_preference('simulation:fixture')
    saved['matchup_id'] = 2
    assert season.current_estimates(payload, saved, 1, expected[0])[0][0] == 60
    saved.update(matchup_id=1, season=2028)
    assert season.current_estimates(payload, saved, 1, expected[0])[0][0] == 60


def test_form_modes_use_saved_baselines_and_label_retrospective_fallback(setup):
    store, payload, schedule = setup
    payload['status']['currentMatchupPeriod'] = 2
    payload['scoringPeriodId'] = 7
    with store.db:
        store.db.execute('INSERT INTO season_baselines VALUES(?,?,?,?,?,?)',
                         ('fixture', 2027, 1, 1, '2026-10-19T12:00:00+00:00', 30))
    result = run(setup, now=NOW+timedelta(days=3))
    strengths = [result['modes'][mode]['teams'][0]['strength']['mean'] for mode in ('projections', 'balanced', 'hot')]
    assert strengths == pytest.approx([1, 1.2, 1.5])
    assert result['form_evidence']['1'][0]['source'] == 'saved_pregame_baseline'
    assert result['form_evidence']['2'][0]['source'] == 'retrospective_season_average'
    assert season.form_parameters([2], 4)[1] == pytest.approx(.08*math.sqrt(4/5))
    assert season.form_parameters([100], math.inf) == (1, .08)


def test_future_baselines_freeze_once_week_starts_and_never_backfill(setup):
    store, payload, schedule = setup
    run(setup)
    assert store.db.execute('SELECT COUNT(*) FROM season_baselines WHERE matchup_id=1').fetchone()[0] == 0
    frozen = store.db.execute('SELECT * FROM season_baselines WHERE matchup_id=2').fetchall()
    payload['status']['currentMatchupPeriod'] = 2
    payload['scoringPeriodId'] = 7
    payload['teams'][0]['roster']['entries'][0] = player(1, 300)
    run(setup, now=NOW+timedelta(days=3))
    assert store.db.execute('SELECT * FROM season_baselines WHERE matchup_id=2').fetchall() == frozen


def test_seed_reproduces_all_three_modes(setup):
    first = run(setup)
    assert run(setup)['modes'] == first['modes']
    assert run(setup, seed=72)['modes'] != first['modes']


def test_live_playoff_round_reuses_fixed_scores_across_both_weeks(setup):
    store, payload, schedule = setup
    payload['status']['currentMatchupPeriod'] = 20
    first = date(2027, 3, 1)
    payload['scoringPeriodId'] = (first-FIRST).days+1
    entries = []
    for a, b in ((12, 9), (11, 10)):
        payload['schedule'].append({'matchupPeriodId': 20, 'home': {'teamId': a}, 'away': {'teamId': b}})
        entries.append({'home': {'id': a}, 'away': {'id': b}, 'scores': [100000, 0], 'projected_totals': [100000, 0]})
    store.set_preference('simulation:fixture', {'season': 2027, 'matchup_id': 20, 'league': entries})
    result = run(setup, now=datetime(2027, 3, 1, 12, tzinfo=timezone.utc))
    assert result['weeks_remaining'] == 0
    row = json.loads(store.db.execute('SELECT payload FROM season_replays').fetchone()[0])
    assert row['overrides']
    for mode, k in season.MODES.items():
        replay = season.simulate_mode(payload['teams'], row['expected'],
            {int(w): p for w, p in row['pairings'].items()}, row['rules'], row['matchup_id'], row['ratios'], k,
            trials=row['trials'], seed=row['seed'], fixed=row['fixed'], current_means=row['remaining'],
            overrides={int(w): v for w, v in row['overrides'].items()})
        assert replay == result['modes'][mode]['teams']
        private = row['private']
        replay = season.simulate_mode(payload['teams'], private['expected'], {int(w): p for w, p in row['pairings'].items()},
            row['rules'], row['matchup_id'], private['ratios'], k,
            trials=row['trials'], seed=row['seed'], fixed=private['fixed'], current_means=private['remaining'],
            overrides={int(w): v for w, v in (private['overrides'] or {}).items()})
        assert replay == result['private']['modes'][mode]['teams']
    for mode in result['modes'].values():
        assert mode['teams'][11]['place_pct'][0]+mode['teams'][11]['place_pct'][1] == 100
        assert mode['teams'][10]['place_pct'][0]+mode['teams'][10]['place_pct'][1] == 100
        assert mode['teams'][8]['title_pct'] == mode['teams'][9]['title_pct'] == 0


def test_completed_playoff_round_is_not_resimulated_and_third_place_still_runs(setup):
    store, payload, schedule = setup
    payload['status']['currentMatchupPeriod'] = 21
    first = date(2027, 3, 15)
    period = (first-FIRST).days+1
    payload['scoringPeriodId'] = period
    for a, b in ((12, 9), (11, 10)):
        payload['schedule'].append({'matchupPeriodId': 20,
            'home': {'teamId': a, 'totalPoints': 100}, 'away': {'teamId': b, 'totalPoints': 0}})
    for a, b in ((12, 11), (9, 10)):
        payload['schedule'].append({'matchupPeriodId': 21,
            'home': {'teamId': a, 'totalPoints': 0, 'pointsByScoringPeriod': {str(period): 0}},
            'away': {'teamId': b, 'totalPoints': 0, 'pointsByScoringPeriod': {str(period): 0}}})
    payload['teams'][8]['roster']['entries'][0] = player(9, 100000)
    result = run(setup, now=datetime(2027, 3, 15, 12, tzinfo=timezone.utc))
    for mode in result['modes'].values():
        assert mode['teams'][8]['title_pct'] == 0
        assert mode['teams'][8]['place_pct'][2] > 95
        for place in range(12):
            assert sum(t['place_pct'][place] for t in mode['teams']) == pytest.approx(100)


def test_history_one_latest_set_per_day_and_earlier_dates_are_immutable(setup):
    store, payload, schedule = setup
    first = run(setup)
    run(setup, now=NOW+timedelta(hours=1), seed=72)
    # Public modes plus the prefixed private-basis modes: 2 bases x 3 modes x 12 teams.
    assert store.db.execute('SELECT COUNT(*) FROM season_forecasts').fetchone()[0] == 72
    assert store.db.execute("SELECT COUNT(*) FROM season_forecasts WHERE mode LIKE 'private:%'").fetchone()[0] == 36
    day_one = store.db.execute('SELECT * FROM season_forecasts ORDER BY mode,team_id').fetchall()
    payload['scoringPeriodId'] += 1
    run(setup, now=NOW+timedelta(days=1))
    assert store.db.execute('SELECT COUNT(*) FROM season_forecasts').fetchone()[0] == 144
    assert store.db.execute('SELECT * FROM season_forecasts WHERE scoring_date=? ORDER BY mode,team_id',
                            ('2026-10-23',)).fetchall() == day_one
    latest = store.get_preference('season:fixture')
    assert store.save_season_forecast('fixture', first) == latest
    assert store.get_preference('season:fixture') == latest
    for basis in ('private', 'public'):
        report = season.report(store, now=NOW+timedelta(days=1), basis=basis)
        assert set(report['history']) == set(season.MODES)
        assert [r['date'] for r in report['history']['balanced']['1']] == ['2026-10-23', '2026-10-24']
        assert report['stale'] is False


class FakeScoreboard:
    def __init__(self):
        self.calls = []

    def first_regular_season_date(self, start, end):
        self.calls.append('opener')
        return FIRST

    def get_range(self, start, end):
        self.calls.append((start, end))
        return {FIRST+timedelta(days=i): {'teams': {1}, 'season_types': {2}}
                for i in range((end-FIRST).days+1)}


def test_schedule_cache_refreshes_at_most_daily_and_caches_failure(setup):
    store, payload, _ = setup
    scoreboard = FakeScoreboard()
    first = season.load_schedule(store, payload, 2027, now=NOW, scoreboard=scoreboard)
    assert season.load_schedule(store, payload, 2027, now=NOW+timedelta(hours=10), scoreboard=scoreboard) == first
    assert len(scoreboard.calls) == 2
    season.load_schedule(store, payload, 2027, now=NOW+timedelta(days=1), scoreboard=scoreboard)
    assert len(scoreboard.calls) == 4
    def fail(*args):
        raise RuntimeError('fake failure')
    scoreboard.get_range = fail
    with pytest.raises(RuntimeError):
        season.load_schedule(store, payload, 2027, now=NOW+timedelta(days=2), scoreboard=scoreboard)
    with pytest.raises(ValueError, match='already failed'):
        season.load_schedule(store, payload, 2027, now=NOW+timedelta(days=2, hours=1), scoreboard=scoreboard)


def test_complete_league_schedule_block_avoids_scoreboard_requests(setup):
    store, payload, _ = setup
    payload['proGamesByScoringPeriod'] = {
        str(i+1): [{'date': int(datetime.combine(FIRST+timedelta(days=i), datetime.min.time(), tzinfo=timezone.utc).timestamp()*1000)+18*3600000,
                    'homeProTeamId': 1, 'awayProTeamId': 2}]
        for i in range((date(2027, 4, 30)-FIRST).days+1)}
    result = season.load_schedule(store, payload, 2027, now=NOW, scoreboard=object())
    assert result['source'] == 'proGamesByScoringPeriod'
    assert result['days']['2026-10-20'] == [1, 2]


def test_scoreboard_range_fetches_each_month_once_with_off_days(monkeypatch):
    from espn.scoreboard import ScoreboardClient
    client, calls = ScoreboardClient(), []
    def fetch(params):
        calls.append(params)
        return {FIRST: {'teams': {1, 2}, 'season_types': {2}}}
    monkeypatch.setattr(client, '_fetch', fetch)
    buckets = client.get_range(FIRST, date(2026, 11, 1))
    assert len(calls) == 2 and all(c['limit'] == 1000 for c in calls)
    assert buckets[FIRST]['teams'] == {1, 2}
    assert buckets[date(2026, 10, 21)]['teams'] == set()
    client.get_range(FIRST, date(2026, 11, 1))
    assert len(calls) == 2


def test_capture_uses_one_read_only_league_request_and_fake_schedule(setup):
    class Client:
        def __init__(self): self.calls = []
        def get_league(self, views):
            self.calls.append(views)
            return copy.deepcopy(setup[1])
    client = Client()
    result = season.capture(now=NOW, client=client, scoreboard=FakeScoreboard(), trials=20)
    assert result['trials'] == 20 and result['matchup_id'] == 1
    assert len(client.calls) == 1
    assert set(result['modes']) == {'projections', 'balanced', 'hot'}


def test_api_returns_only_saved_state_and_never_refreshes(setup, monkeypatch):
    from courtside.server import Handler
    run(setup)
    def forbidden(**kwargs): pytest.fail('API must never collect data')
    monkeypatch.setattr(season, 'capture', forbidden)
    monkeypatch.setattr(season, 'run_once', forbidden)
    handler = Handler.__new__(Handler)
    handler.path = '/api/season'
    handler.wfile = io.BytesIO()
    handler.send_response = lambda code: None
    handler.send_header = lambda *args: None
    handler.end_headers = lambda: None
    handler._respond(False)
    result = json.loads(handler.wfile.getvalue())
    assert result['modes']['balanced']['teams'][0]['id'] == 1
    assert len(result['history']['balanced']['1']) == 1


def test_run_once_retains_forecast_records_reason_and_throttles_failures(setup, monkeypatch):
    store = setup[0]
    run(setup)
    calls = []
    def fail(**kwargs):
        calls.append(1)
        raise RuntimeError('do not expose credentials')
    monkeypatch.setattr(season, 'capture', fail)
    assert season.run_once(now=NOW) is None
    assert season.run_once(now=NOW+timedelta(hours=5)) is None
    assert len(calls) == 1
    result = season.report(store, now=NOW)
    assert result['stale'] and result['modes']
    assert result['refresh']['reason'] == 'RuntimeError'
    assert 'credentials' not in json.dumps(result)
    season.run_once(now=NOW+timedelta(hours=6))
    assert len(calls) == 2


def test_worker_survives_exception_and_runs_again(monkeypatch):
    calls, waits = [], []
    def collect():
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError('fake storage failure outside capture')
    def sleep(seconds):
        waits.append(seconds)
        if len(waits) == 2:
            raise StopIteration
    monkeypatch.setattr(season, 'run_once', collect)
    monkeypatch.setattr(season.time, 'sleep', sleep)
    monkeypatch.setattr(season, 'next_delay', lambda: 21600)
    with pytest.raises(StopIteration):
        season.worker()
    assert len(calls) == 2 and waits == [21600, 21600]


def test_cli_prints_compact_summary_without_real_collection(setup, monkeypatch, capsys):
    from courtside.cli import main
    result = run(setup)
    monkeypatch.setattr(season, 'capture', lambda **kwargs: result)
    monkeypatch.setattr('sys.argv', ['courtside', 'season', '--trials', '200', '--seed', '71'])
    main()
    summary = json.loads(capsys.readouterr().out)
    assert summary['trials'] == 200 and 'headline' in summary and 'modes' not in summary


def test_synthetic_twelve_team_nineteen_week_wall_time(setup, capsys):
    store, payload, schedule = setup
    for team in payload['teams']:
        team['roster']['entries'] = [player(team['id']*100+i, 20+i, pro=(team['id']+i)%30+1,
                                           slot=13 if i == 13 else 11 if i < 10 else 12) for i in range(14)]
    for offset, day in enumerate(schedule['days']):
        schedule['days'][day] = [p for p in range(1, 31) if (offset+p)%3 != 0]
    start = time.perf_counter()
    result = run(setup, trials=10000)
    elapsed = time.perf_counter()-start
    with capsys.disabled():
        print(f'\nSeason synthetic: 12 teams, 19 regular weeks, 4 playoff weeks, 3 modes × 10,000 trials: {elapsed:.3f}s')
    assert result['trials'] == 10000
    assert elapsed < 60


@pytest.mark.parametrize('fails', [False, True])
def test_worker_restart_mid_interval_uses_remaining_delay(setup, monkeypatch, fails):
    store = setup[0]
    start = NOW + timedelta(hours=5, minutes=52)
    clock = [start]
    calls, waits = [], []
    store.set_preference('season_status:fixture:2027', {'last_attempt': NOW.isoformat()})

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0]

    def capture(**kwargs):
        calls.append(kwargs['now'])
        if fails:
            raise RuntimeError('fake capture failure')

    def sleep(seconds):
        waits.append(seconds)
        clock[0] += timedelta(seconds=seconds)
        if len(waits) == 2:
            raise StopIteration

    monkeypatch.setattr(season, 'datetime', Clock)
    monkeypatch.setattr(season, 'capture', capture)
    monkeypatch.setattr(season, 'jittered', lambda seconds: seconds)
    monkeypatch.setattr(season.time, 'sleep', sleep)
    with pytest.raises(StopIteration):
        season.worker()
    assert waits == [8*60+30, season.REFRESH_SECONDS+30]
    assert calls == [NOW+timedelta(hours=6, seconds=30)]


def test_next_delay_has_minimum_for_overdue_attempt(setup, monkeypatch):
    setup[0].set_preference('season_status:fixture:2027', {'last_attempt': NOW.isoformat()})
    monkeypatch.setattr(season, 'jittered', lambda seconds: seconds)
    assert season.next_delay(now=NOW+timedelta(hours=7)) == 60


def test_saved_replay_reproduces_seeded_modes_and_failure_preserves_forecast(setup, monkeypatch, caplog):
    from courtside import saved_evidence
    store, payload, schedule = setup
    result = run(setup, seed=83)
    import hashlib
    # Golden output from the pre-archive season v1 implementation, seed 83: the frozen public basis.
    public = {k: v for k, v in result.items() if k != 'private'}
    assert hashlib.sha256(json.dumps(public, sort_keys=True).encode()).hexdigest() == (
        '0568078659a72fb2b63ff0a684c404fab0ddea7e906b20828cefbfab824abef3')
    assert result['private']['status'] == 'ok'
    raw = store.db.execute('SELECT payload FROM season_replays').fetchone()[0]
    row = json.loads(raw)
    teams = [{'id': t['id'], 'name': t['name'], 'abbrev': f"T{t['id']}",
              'record': {'overall': t['record']}} for t in row['teams']]
    for mode, k in row['k'].items():
        replay = season.simulate_mode(teams, row['expected'], {int(w): p for w, p in row['pairings'].items()},
            row['rules'], row['matchup_id'], row['ratios'], math.inf if k == 'infinity' else k,
            trials=row['trials'], seed=row['seed'], fixed=row['fixed'], current_means=row['remaining'],
            overrides={int(w): v for w, v in (row['overrides'] or {}).items()})
        assert replay == result['modes'][mode]['teams']
        private = row['private']
        replay = season.simulate_mode(teams, private['expected'], {int(w): p for w, p in row['pairings'].items()},
            row['rules'], row['matchup_id'], private['ratios'], math.inf if k == 'infinity' else k,
            trials=row['trials'], seed=row['seed'], fixed=private['fixed'], current_means=private['remaining'],
            overrides={int(w): v for w, v in (private['overrides'] or {}).items()})
        assert replay == result['private']['modes'][mode]['teams']
    status = store.get_preference('season_status:fixture:2027')
    def fail(*args, **kwargs): raise OSError('private details')
    monkeypatch.setattr(saved_evidence, 'append', fail)
    assert run(setup, seed=83) == result
    assert store.get_preference('season:fixture') == result
    assert store.get_preference('season_status:fixture:2027') == status
    assert 'Season replay unavailable: OSError' in caplog.text
    assert 'private details' not in caplog.text


def test_unpublished_cup_window_games_are_placed_and_marked_estimated():
    from courtside.season import fill_unscheduled
    # Placeholders on 12-04, 12-05, 12-08 and 12-11 (knockout); open dates 12-06, 12-07, 12-09, 12-10.
    days = {'2026-12-03': [1, 2, 3], '2026-12-04': [-2, -1], '2026-12-05': [-2, -1], '2026-12-06': [],
            '2026-12-07': [], '2026-12-08': [-2, -1], '2026-12-09': [], '2026-12-10': [], '2026-12-11': [-2, -1]}
    for i in range(79):
        days[f'2027-01-{i:03d}'] = [1, 2, 3]
    out = fill_unscheduled({'days': days, 'source': 'x'})
    assert all(t > 0 for ts in out['days'].values() for t in ts)
    assert Counter(t for ts in out['days'].values() for t in ts) == {1: 82, 2: 82, 3: 82}
    # Game one in 12-06/12-07, game two in 12-09/12-10, teams alternating; knockout dates stay empty.
    assert out['estimated'] == {'2026-12-06': [1, 3], '2026-12-09': [1, 3], '2026-12-07': [2], '2026-12-10': [2]}
    assert out['days']['2026-12-04'] == [] and out['days']['2026-12-08'] == []


def test_a_complete_schedule_is_unchanged():
    from courtside.season import fill_unscheduled
    schedule = {'days': {'2026-12-04': [1, 2]}, 'source': 'x'}
    assert fill_unscheduled(schedule) is schedule
