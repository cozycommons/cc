import json
import random
import sqlite3
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

from courtside import opportunity
from courtside.forecast_model import ACTIVE_PLAY, DTD_PLAY
from courtside.lab import collect, init_lab, report, settle
from courtside.opportunity import (CLOSE_VERSION, GATE_DAYS, GATE_ROWS, VERSION, VERSIONS, capture, fit, gate,
                                   paired_gap, predict, ridge)
from courtside.storage import SQLiteStore

ACCOUNT = {'id': 'private-account', 'season': 2027, 'swid': 'private-owner'}
DAY = date(2026, 11, 2)
START = datetime(2026, 11, 3, 2, tzinfo=timezone.utc)
SCORING = [{'stat_id': 0, 'points': 1}, {'stat_id': 11, 'points': -2}]
EMPTY = {'as_of': None, 'availability': {}, 'minutes': {v: {'beta': 0.0} for v in VERSIONS}}


def player(pid=1, status='ACTIVE', team=5, slots=(0, 1)):
    return {'id': pid, 'fullName': f'Player {pid}', 'proTeamId': team, 'injuryStatus': status,
            'eligibleSlots': list(slots), 'stats': [
                {'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': 30,
                 'averageStats': {'28': 30}}]}


def league(*players):
    return {'teams': [{'id': 3, 'name': 'Us', 'roster': {'entries': [
        {'playerId': p['id'], 'lineupSlotId': 13 if p['injuryStatus'] == 'INJURY_RESERVE' else 0,
         'playerPoolEntry': {'player': p}} for p in players]}}]}


def slate(state='pre'):
    return {5: {'start': START.isoformat(), 'state': state, 'event_id': '9'}}


@pytest.fixture
def store():
    result = SQLiteStore(':memory:')
    init_lab(result)
    yield result
    result.close()


def freeze_all(store, payload, *, now=START-timedelta(hours=10), games=None, played_last_night=()):
    capture(store, ACCOUNT, 3, 2, DAY, payload, games or slate(), now, SCORING, lambda day: {t: {} for t in played_last_night})


def rows(store, version=VERSION):
    return {pid: {**json.loads(raw), 'actual': actual, 'source': source, 'played': played, 'minutes': minutes}
            for pid, raw, actual, source, played, minutes in store.db.execute(
                'SELECT player_id,payload,actual,outcome_source,played,minutes FROM lab_forecasts WHERE version=?', (version,))}


def finish(store, payload, outcomes):
    opportunity.settle(store, ACCOUNT, 2, payload, slate('post'), START+timedelta(hours=3),
                       outcomes_for_game=outcomes)


def test_no_data_equals_the_prior_and_the_live_chain():
    result = predict(player(), [], 2027, VERSION, EMPTY, .95, DAY, START, 3, False)
    assert result['p_play'] == result['prior_p'] == ACTIVE_PLAY and result['beta_opened'] == 0
    assert result['minutes_if_play'] == 30 and result['ppm'] == 1
    assert result['mean'] == result['v2_mean'] == pytest.approx(30*ACTIVE_PLAY*.95, abs=.01)
    dtd = predict(player(status='DAY_TO_DAY'), [], 2027, VERSION, EMPTY, 1, DAY, START, 3, False)
    assert dtd['p_play'] == DTD_PLAY
    assert predict({**player(), 'stats': []}, [], 2027, VERSION, EMPTY, 1, DAY, START, 3, False) is None
    zero = player(); zero['stats'][0]['averageStats'] = {'28': 0}
    assert predict(zero, [], 2027, VERSION, EMPTY, 1, DAY, START, 3, False) is None


def test_capture_covers_every_status_and_opened_minutes_need_position_overlap(store):
    guard, center = player(1), player(2, slots=(4,))
    out = player(3, 'OUT', slots=(1, 2))
    injured = player(4, 'INJURY_RESERVE', slots=(4,))
    elsewhere = player(5, 'OUT', team=6)
    freeze_all(store, league(guard, center, out, injured, elsewhere), played_last_night=[5])
    saved = rows(store)
    assert set(saved) == {1, 2, 3, 4}  # Player 5's team has no game.
    assert saved[1]['opened_minutes'] == 30 and saved[1]['out_teammates'] == ['Player 3']
    assert saved[2]['opened_minutes'] == 30 and saved[2]['out_teammates'] == ['Player 4']
    assert saved[3]['injury_at_capture'] == 'OUT' and saved[3]['v2_mean'] == 0 and saved[3]['mean'] > 0
    assert saved[1]['back_to_back'] is True
    assert report(store, ACCOUNT)['rows'] == []  # minutes-v1 is untouched.


def test_slate_lookup_is_cached_between_runs(store):
    calls = []
    def games(day):
        calls.append(day)
        return {}
    for _ in range(3):
        capture(store, ACCOUNT, 3, 2, DAY, league(player()), slate(), START-timedelta(hours=10), SCORING, games)
    assert calls == [DAY-timedelta(days=1)]


def test_horizons_freeze_separately_and_rows_cannot_change(store):
    freeze_all(store, league(player()), now=START-timedelta(hours=10))
    assert rows(store, CLOSE_VERSION) == {}
    original = rows(store)
    late = player(1, 'OUT')
    freeze_all(store, league(late), now=START-timedelta(hours=1))
    assert rows(store) == original
    assert rows(store, CLOSE_VERSION)[1]['injury_at_capture'] == 'OUT'
    assert original[1]['injury_at_capture'] == 'ACTIVE'


@pytest.mark.parametrize('box,played,minutes,actual,source', [
    ({2: {'dnp': False, 'stats': {}}}, 0, 0, 0, 'confirmed_dnp'),  # Absent from a completed box.
    ({1: {'dnp': True, 'stats': {}, 'minutes': 0}}, 0, 0, 0, 'confirmed_dnp'),
    ({1: {'dnp': False, 'stats': {0: 34, 11: 2}, 'minutes': 28.5}}, 1, 28.5, 30, 'public_boxscore'),
])
def test_box_score_settles_play_minutes_and_points(store, box, played, minutes, actual, source):
    payload = league(player())
    freeze_all(store, payload)
    finish(store, payload, lambda event: box)
    row = rows(store)[1]
    assert (row['played'], row['minutes'], row['actual'], row['source']) == (played, minutes, actual, source)


def test_an_empty_or_failed_box_leaves_the_row_pending(store):
    payload = league(player())
    freeze_all(store, payload)
    finish(store, payload, lambda event: {})
    def broken(event):
        raise OSError('offline')
    finish(store, payload, broken)
    assert rows(store)[1]['actual'] is None and rows(store)[1]['source'] is None
    finish(store, payload, lambda event: {1: {'dnp': True, 'stats': {}}})
    assert rows(store)[1]['played'] == 0


def test_traded_player_is_voided_not_a_dnp(store):
    freeze_all(store, league(player()))
    finish(store, league(player(team=6)), lambda event: {2: {'dnp': False, 'stats': {}}})
    row = rows(store)[1]
    assert row['actual'] is None and row['played'] is None and row['source'] == 'voided_traded'
    assert fit(store.db, ACCOUNT['id'], 2027)['availability'] == {}


def test_a_failed_shadow_never_stops_minutes_collection(store):
    def explode(*args, **kwargs):
        raise KeyError('bad')
    games = {5: {'start': 'not-a-date', 'state': 'pre'}}
    opportunity.collect(store, ACCOUNT, 3, 2, DAY, league(player()), games, START, SCORING, live=True,
                        games_for_day=explode, outcomes_for_game=explode)
    assert 'error' in store.get_preference('opportunity_status')


def test_minutes_settlement_ignores_shadow_rows(store):
    freeze_all(store, league(player()))
    settle(store, ACCOUNT, 2, {'teams': []}, slate('post'), START+timedelta(hours=3),
           outcomes_for_game=lambda event: {1: {'dnp': True, 'stats': {}}})
    assert rows(store)[1]['actual'] is None


def settled_row(store, pid, *, status='ACTIVE', played=1, minutes=30.0, adjusted=30.0, opened=0.0, actual=30.0,
                day='2026-11-02', settled='2026-11-03T06:00:00+00:00', version=VERSION, mean=30.0, v2=30.0):
    store.db.execute('''INSERT INTO lab_forecasts(account_id,season,period,player_id,version,day,tipoff,payload,actual,settled_at,outcome_source,played,minutes)
                        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                     (ACCOUNT['id'], 2027, 2, pid, version, day, '2026-11-03T02:00:00+00:00', json.dumps({
                         'injury_at_capture': status, 'back_to_back': False, 'version': version, 'day': day,
                         'opened_minutes': opened, 'adjusted_minutes': adjusted, 'minutes_if_play': adjusted,
                         'p_play': .9, 'prior_p': .97, 'mean': mean, 'v2_mean': v2, 'baseline': 30}),
                      actual, settled, 'public_boxscore', played, minutes))


def test_fit_is_walk_forward_and_uses_the_prior_strength(store):
    for pid in range(10):
        settled_row(store, pid, status='DAY_TO_DAY', played=int(pid < 2), minutes=30 if pid < 2 else 0)
    settled_row(store, 99, status='DAY_TO_DAY', played=0, minutes=0, settled='2026-11-05T06:00:00+00:00')
    cell = f'DAY_TO_DAY|0|{VERSION}'
    early = fit(store.db, ACCOUNT['id'], 2027, '2026-11-04T00:00:00+00:00')['availability'][cell]
    assert early['n'] == 10 and early['mean'] == pytest.approx((.6*20+2)/30, abs=1e-4)
    assert early['low'] < early['mean'] < early['high']
    assert fit(store.db, ACCOUNT['id'], 2027, '2026-11-06T00:00:00+00:00')['availability'][cell]['n'] == 11


def test_ridge_recovers_a_teammate_effect_and_ignores_general_bias():
    rng = random.Random(7)
    pairs = [(x, .3*x-4+rng.gauss(0, 3)) for x in [0, 15, 30, 45]*200]
    result = ridge(pairs)
    assert result['beta'] == pytest.approx(.3, abs=.02) and result['se'] < .02
    assert ridge([])['beta'] == ridge([(30, 9)])['beta'] == 0
    assert abs(ridge([(0, -4)]*300+[(30, -4)]*2)['beta']) < 1e-9
    assert 0 < ridge([(0, 0), (30, 9)])['beta'] < .3  # Two games must not reach the raw slope.


def test_gate_refuses_small_or_short_samples_and_needs_a_clear_later_win(store):
    row = lambda i, day, mean: {'day': (DAY+timedelta(days=day)).isoformat(), 'mean': mean+(i % 3)*.1, 'v2_mean': 30, 'actual': 20}
    span = GATE_DAYS+5
    assert gate([])['promote'] is False
    small = gate([row(i, i % span, 22) for i in range(50)])
    assert small['promote'] is False and any('settled rows' in r for r in small['reasons'])
    short = gate([row(i, i % 5, 22) for i in range(GATE_ROWS)])
    assert short['promote'] is False and any('calendar days' in r for r in short['reasons'])
    tied = gate([row(i, i % span, 40) for i in range(GATE_ROWS)])
    assert tied['promote'] is False
    winning = gate([row(i, i % span, 22) for i in range(GATE_ROWS)])
    assert winning['promote'] is False and 'v2 proxy' in winning['reasons'][0]
    assert winning['later_half_gap']['high'] < 0


def test_clustered_gap_is_wider_than_naive_when_a_day_moves_together():
    rows_ = [{'day': d, 'mean': 20 if d == 'a' else 40, 'v2_mean': 30, 'actual': 20} for d in 'ab' for _ in range(20)]
    gap = paired_gap(rows_)
    assert gap['mean'] == 0 and gap['days'] == 2 and gap['se'] > 1
    assert paired_gap(rows_[:20])['se'] is None


def test_calibrate_is_read_only_and_reports_no_identity(tmp_path):
    store = SQLiteStore(tmp_path/'courtside.sqlite3')
    init_lab(store)
    settled_row(store, 1)
    store.db.commit()
    store.close()
    result = opportunity.read_only_report(tmp_path/'courtside.sqlite3')
    assert result['promote'] is False and result['leagues'][0]['horizons'][VERSION]['rows'] == 1
    assert 'private-account' not in json.dumps(result)
    db = opportunity.read_only_db(tmp_path/'courtside.sqlite3')
    with pytest.raises(sqlite3.OperationalError):
        db.execute('DELETE FROM lab_forecasts')
    db.close()


def test_calibrate_handles_a_database_that_predates_the_shadow():
    assert opportunity.report(sqlite3.connect(':memory:'))['leagues'] == []


def test_collector_reaches_the_whole_league_and_settles_earlier_days():
    base = {'scoringPeriodId': 2, 'status': {'currentMatchupPeriod': 1}, 'seasonId': 2027,
            'proGamesByScoringPeriod': {'2': [{'date': int(START.timestamp()*1000)}]},
            'settings': {'scoringSettings': {'scoringItems': [{'statId': 0, 'points': 1}]}},
            'teams': [{'id': 3, 'name': 'Us', 'owners': ['private-owner'], 'roster': {'entries': [
                          {'playerId': 1, 'lineupSlotId': 0, 'playerPoolEntry': {'player': player(1)}}]}},
                      {'id': 8, 'name': 'Other', 'owners': ['other'], 'roster': {'entries': [
                          {'playerId': 2, 'lineupSlotId': 13, 'playerPoolEntry': {'player': player(2, 'OUT')}}]}}],
            'schedule': []}
    class Client:
        def get_league(self, views, scoring_period_id=None):
            return {**base, 'scoringPeriodId': scoring_period_id or 2}
    day = datetime.fromtimestamp(START.timestamp(), timezone.utc).date()
    store = SQLiteStore(':memory:')
    games = lambda d: slate() if d == day else {}
    collect(store, ACCOUNT, Client(), now=START-timedelta(hours=2), games_for_day=games)
    assert set(rows(store)) == {1, 2} and report(store, ACCOUNT)['rows'][0]['player_id'] == 1
    collect(store, ACCOUNT, Client(), now=START+timedelta(hours=3), games_for_day=lambda d: slate('post') if d == day else {},
            outcomes_for_game=lambda event: {1: {'dnp': False, 'stats': {0: 25, 11: 0}, 'minutes': 31}})
    saved = rows(store)
    assert saved[1]['played'] == 1 and saved[1]['minutes'] == 31 and saved[2]['played'] == 0
    store.close()


def test_no_live_or_public_module_reads_the_shadow():
    root = Path(__file__).resolve().parent.parent/'backend/courtside'
    for name in ('simulation', 'radar', 'market', 'trades', 'breakouts', 'stream_assessment', 'publish', 'server', 'season'):
        source = (root/f'{name}.py').read_text()
        assert 'opportunity-v1' not in source and 'import opportunity' not in source and '.opportunity' not in source.replace("['opportunity']", '')
    publish = (root/'publish.py').read_text()
    assert 'lab_forecasts' not in publish and 'v2_mean' not in publish and 'p_play' not in publish


def test_malformed_box_row_cannot_become_a_dnp(store):
    from courtside.outcomes import parse_outcomes
    payload = league(player())
    freeze_all(store, payload)
    box = parse_outcomes({'header': {'competitions': [{'status': {'type': {'completed': True}}}]},
                          'boxscore': {'players': [{'statistics': [{'labels': ['PTS'], 'athletes': [
                              {'athlete': {'id': '1'}, 'stats': ['broken']},
                              {'athlete': {'id': '2'}, 'didNotPlay': True}]}]}]}})
    finish(store, payload, lambda event: box)
    assert rows(store)[1]['actual'] is None and rows(store)[1]['source'] is None


def test_old_shadow_retry_does_not_stop_current_collection():
    base = {'scoringPeriodId': 20, 'status': {'currentMatchupPeriod': 1}, 'seasonId': 2027,
            'proGamesByScoringPeriod': {'20': [{'date': int(START.timestamp()*1000)}]},
            'settings': {'scoringSettings': {'scoringItems': [{'statId': 0, 'points': 1}]}},
            **league(player()), 'schedule': []}
    base['teams'][0]['owners'] = ['private-owner']
    class Client:
        def get_league(self, views, scoring_period_id=None):
            if scoring_period_id == 2:
                raise OSError('old period unavailable')
            return {**base, 'scoringPeriodId': scoring_period_id or 20}
    store = SQLiteStore(':memory:'); init_lab(store)
    freeze_all(store, league(player()))
    collect(store, ACCOUNT, Client(), now=START-timedelta(hours=2), games_for_day=lambda day: slate())
    assert store.db.execute("SELECT count(*) FROM lab_forecasts WHERE period=20 AND version='minutes-v1'").fetchone()[0] == 1
    assert store.db.execute("SELECT actual FROM lab_forecasts WHERE period=2 AND version=?", (VERSION,)).fetchone()[0] is None
    store.close()


def test_a_stuck_shadow_row_stops_costing_espn_reads_after_a_week():
    base = {'scoringPeriodId': 20, 'status': {'currentMatchupPeriod': 1}, 'seasonId': 2027,
            'proGamesByScoringPeriod': {'20': [{'date': int(START.timestamp()*1000)}]},
            'settings': {'scoringSettings': {'scoringItems': [{'statId': 0, 'points': 1}]}},
            **league(player()), 'schedule': []}
    base['teams'][0]['owners'] = ['private-owner']
    periods = []
    class Client:
        def get_league(self, views, scoring_period_id=None):
            periods.append(scoring_period_id)
            return {**base, 'scoringPeriodId': scoring_period_id or 20}
    store = SQLiteStore(':memory:'); init_lab(store)
    freeze_all(store, league(player()))
    store.db.execute("UPDATE lab_forecasts SET day='2026-10-20'")
    store.db.commit()
    collect(store, ACCOUNT, Client(), now=START-timedelta(hours=2), games_for_day=lambda day: slate())
    assert 2 not in periods
    store.close()


def test_gate_splits_by_calendar_date_not_row_count():
    rows_ = [{'day': (DAY+timedelta(days=d)).isoformat(), 'mean': 30, 'v2_mean': 30, 'actual': 20}
             for d in [0]*300+[20, 21]]
    assert gate(rows_)['later_half_gap']['n'] == 2


def test_ridge_standard_error_accounts_for_penalty():
    pairs = [(0, 0), (0, 3), (30, 5), (30, 9)]
    result = ridge(pairs)
    xbar = 15
    ybar = 4.25
    sxx = sum((x-xbar)**2 for x, _ in pairs)
    beta = sum((x-xbar)*(y-ybar) for x, y in pairs)/(sxx+opportunity.MINUTES_PRIOR)
    rss = sum((y-ybar-beta*(x-xbar))**2 for x, y in pairs)
    h = sxx/(sxx+opportunity.MINUTES_PRIOR)
    expected = (rss/(len(pairs)-1-2*h+h*h)*sxx)**.5/(sxx+opportunity.MINUTES_PRIOR)
    assert result['se'] == pytest.approx(expected, abs=.00005)


def test_incomplete_team_box_cannot_make_absent_player_a_dnp(store):
    from courtside.outcomes import parse_outcomes
    payload = league(player())
    freeze_all(store, payload)
    box = parse_outcomes({'header': {'competitions': [{'status': {'type': {'completed': True}}}]},
                          'boxscore': {'players': [{'statistics': [{'athletes': [
                              {'athlete': {'id': '2'}, 'didNotPlay': True}]}]}]}})
    finish(store, payload, lambda event: box)
    assert rows(store)[1]['actual'] is None and rows(store)[1]['source'] is None


def test_capture_checks_tip_again_after_scoreboard_lookup(store):
    capture(store, ACCOUNT, 3, 2, DAY, league(player()), slate(), START-timedelta(seconds=1), SCORING,
            lambda day: {}, clock=lambda: START+timedelta(seconds=1))
    assert rows(store) == {} and rows(store, CLOSE_VERSION) == {}


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")
