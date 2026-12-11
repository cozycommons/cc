"""Research store contracts: fixtures, fake fetchers and frozen clocks, never the network."""
import copy
import json
import zlib
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

from espn.espn_client import EspnError
from espn.read_gateway import BudgetExceeded, CircuitOpen, GatewayError, ReadGateway
from nbastats import dataverse, parse, pull
from nbastats.store import StatsStore

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = json.loads((ROOT / 'tests/fixtures/nba-stats-espn.json').read_text())
NOW = datetime(2026, 11, 3, 14, tzinfo=timezone.utc)
DAY = date(2026, 11, 2)


def result_set(name, headers, rows):
    # Synthetic stats.nba.com shape; no real response is checked in.
    return {'resultSets': [{'name': name, 'headers': headers, 'rowSet': rows}]}


GAME_LOG = result_set('LeagueGameLog', ['SEASON_ID', 'PLAYER_ID', 'PLAYER_NAME', 'TEAM_ID', 'TEAM_ABBREVIATION',
                                        'GAME_ID', 'GAME_DATE', 'MATCHUP', 'WL', 'MIN', 'FGM', 'FGA', 'PTS', 'VIDEO_AVAILABLE'],
                      [['22026', 1, 'A', 10, 'CLE', '0022600100', '2026-11-02', 'CLE vs. OKC', 'L', 34, 8, 15, 21, 1],
                       ['22026', 2, 'B', 20, 'OKC', '0022600100', '2026-11-02', 'OKC @ CLE', 'W', 30, 5, 9, 12, 1]])
SHOT_CHART = result_set('Shot_Chart_Detail', ['GRID_TYPE', 'GAME_ID', 'GAME_EVENT_ID', 'PLAYER_ID', 'TEAM_ID', 'PERIOD',
                                              'ACTION_TYPE', 'SHOT_TYPE', 'LOC_X', 'LOC_Y', 'SHOT_MADE_FLAG'],
                        [['Shot Chart Detail', '0022600100', 7, 1, 10, 1, 'Driving Layup Shot', '2PT Field Goal', 0, 10, 1]])
DASHBOARD = {'resultSet': {'name': 'LeagueDashPtStats', 'headers': ['PLAYER_ID', 'TEAM_ID', 'DRIVES', 'TOUCHES'],
                           'rowSet': [[1, 10, 12, 60], [2, 20, 3, 41]]}}


def prop(athlete, kind, target, odds, open_target=None):
    item = {'type': {'id': kind[0], 'name': kind[1]}, 'odds': {'american': {'value': odds, 'open': '-110'}},
            'current': {'target': {'value': target}}, 'open': {'target': {'value': open_target or target}},
            'provider': {'$ref': 'http://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/casinos/100?lang=en'},
            'lastUpdated': '2026-11-03T02:56Z'}
    if athlete:
        item['athlete'] = {'$ref': f'http://sports.core.api.espn.com/v2/.../seasons/2027/athletes/{athlete}?lang=en'}
    return item


POINTS = ('1', 'Total Points')
PROPS = {'items': [prop('3992', POINTS, 17.5, '-121', 18.5), prop('3992', POINTS, 17.5, '-106', 18.5),
                   prop('3992', ('218', 'Points Milestones'), 18.0, '-123'), prop(None, ('9', 'Team Total'), 110.5, '-110')]}


def nba_payload(endpoint):
    return {'leaguegamelog': GAME_LOG, 'shotchartdetail': SHOT_CHART}.get(endpoint, DASHBOARD)


class Fetchers:
    def __init__(self, nba_fail_at=None):
        self.espn_calls, self.nba_calls, self.nba_fail_at = [], [], nba_fail_at

    def espn(self, url, endpoint):
        self.espn_calls.append(endpoint)
        if endpoint == 'scoreboard':
            return {'events': [copy.deepcopy(FIXTURE['final_event'])]}
        if endpoint == 'stats-props':
            return copy.deepcopy(PROPS)
        return copy.deepcopy(FIXTURE['summary'])

    def nba(self, endpoint, params):
        self.nba_calls.append(params.get('PtMeasureType') or params.get('MeasureType') or endpoint)
        if len(self.nba_calls) == self.nba_fail_at:
            raise GatewayError('Read network error')
        assert params['DateFrom'] == params['DateTo'] == '11/02/2026' and params['Season'] == '2026-27'
        assert params.get('PlayerID', 0) == 0
        return nba_payload(endpoint)


@pytest.fixture
def store(tmp_path):
    stats = StatsStore(tmp_path / 'stats.sqlite3')
    yield stats
    stats.close()


def test_shots_keep_shooter_assist_block_and_coordinates():
    rows = {r['play_id']: r for r in parse.shots('401909907', FIXTURE['summary'])}
    assert len(rows) == 4  # The non-shooting play is dropped.
    layup = rows['4019099077']
    assert (layup['made'], layup['shooter_id'], layup['assist_id'], layup['x'], layup['y']) == (True, '4432158', '3992', 26, 1)
    blocked = rows['40190990736']
    assert (blocked['made'], blocked['shooter_id'], blocked['blocker_id'], blocked['assist_id']) == (False, '5041951', '4900671', None)
    free_throw = rows['40190990713']
    assert free_throw['free_throw'] and free_throw['x'] is None and free_throw['y'] is None
    assert rows['40190990721']['points_attempted'] == 3


def test_line_phase_needs_capture_before_tip():
    start = '2026-11-05T00:00Z'
    before, after = datetime(2026, 11, 4, 23, 59, tzinfo=timezone.utc), datetime(2026, 11, 5, 0, 1, tzinfo=timezone.utc)
    assert parse.line_phase('pre', start, before) == 'pregame'
    assert parse.line_phase('pre', start, after) == 'in_game'  # Late tip: not proof of a pregame number.
    assert parse.line_phase('in', start, after) == 'in_game'
    assert parse.line_phase('post', start, after) == 'closing'


def test_pregame_and_closing_lines_parse_current_and_open_numbers():
    pre = FIXTURE['pregame_event']
    [line] = parse.lines(pre['competitions'][0]['odds'], event_id=pre['id'], state='pre', start=pre['date'], captured_at=NOW)
    assert line['phase'] == 'pregame' and line['provider'] == 'DraftKings'
    assert (line['spread'], line['total'], line['home_ml'], line['away_ml']) == (-2.5, 217.5, -125, 105)
    assert (line['open_spread'], line['open_total'], line['open_home_ml']) == (-1.5, 219.5, -119)
    [close] = parse.lines(FIXTURE['summary']['pickcenter'], event_id='401909907', state='post',
                          start=FIXTURE['final_event']['date'], captured_at=NOW)
    assert close['phase'] == 'closing' and (close['spread'], close['total'], close['home_ml']) == (-4.5, 229.5, -173)
    assert parse.american('EVEN') == 100 and parse.american(None) is None


def test_stats_nba_result_sets():
    log = parse.game_log(GAME_LOG)
    assert [(r['GAME_ID'], r['PLAYER_ID'], r['PTS']) for r in log] == [('0022600100', 1, 21), ('0022600100', 2, 12)]
    assert 'VIDEO_AVAILABLE' not in log[0]
    [shot] = parse.shot_chart(SHOT_CHART)
    assert (shot['GAME_EVENT_ID'], shot['SHOT_MADE_FLAG'], shot['LOC_Y']) == (7, 1, 10)
    assert [r['DRIVES'] for r in parse.dashboard(DASHBOARD)] == [12, 3]
    with pytest.raises(ValueError):
        parse.game_log(DASHBOARD)


def test_pull_is_idempotent_and_skips_stored_games(store):
    fetch = Fetchers()
    first = pull.pull(DAY, store, espn=fetch.espn, nba=fetch.nba, now=lambda: NOW)
    assert first['complete'] and first['espn']['stored'] == 1 and first['nba_stats']['stored'] == 9
    assert fetch.nba_calls == ['leaguegamelog', 'shotchartdetail', 'Advanced', *pull.PT_MEASURES]
    counts = store.counts()
    assert {k: counts[k] for k in ('games', 'espn_shots', 'lines', 'nba_player_games', 'nba_shots')} == {
        'games': 1, 'espn_shots': 4, 'lines': 1, 'nba_player_games': 2, 'nba_shots': 1}
    assert counts['nba_player_day'] == 2 * 7 and counts['raw'] == 11 and counts['props'] == 3
    again = pull.pull(DAY, store, espn=fetch.espn, nba=fetch.nba, now=lambda: NOW + timedelta(hours=1))
    assert again['espn']['skipped'] == 1 and again['nba_stats']['skipped'] == 9 and again['complete']
    assert fetch.espn_calls == ['scoreboard', 'stats-summary', 'stats-props', 'scoreboard'] and len(fetch.nba_calls) == 9
    assert store.counts() == counts
    [(phase, captured)] = store.db.execute('SELECT phase,captured_at FROM lines').fetchall()
    assert phase == 'closing' and captured == NOW.isoformat()


def test_nba_failure_stops_the_run_and_the_next_run_resumes(store):
    fetch = Fetchers(nba_fail_at=2)
    result = pull.pull(DAY, store, espn=fetch.espn, nba=fetch.nba, now=lambda: NOW)
    assert result['nba_stats']['status'] == 'stopped' and not result['complete']
    assert fetch.nba_calls == ['leaguegamelog', 'shotchartdetail']  # No retry, no further endpoints.
    assert store.db.execute("SELECT endpoint FROM errors").fetchall() == [('shotchartdetail',)]
    resumed = Fetchers()
    result = pull.pull(DAY, store, espn=resumed.espn, nba=resumed.nba, now=lambda: NOW)
    assert result['complete'] and resumed.nba_calls[0] == 'shotchartdetail' and len(resumed.nba_calls) == 8


def test_unfinished_games_and_espn_errors_stay_open(store):
    fetch = Fetchers()
    live = copy.deepcopy(FIXTURE['final_event'])
    live['status']['type'].update(state='in', completed=False)
    result = pull.pull(DAY, store, espn=lambda url, endpoint: {'events': [live]}, nba=fetch.nba, now=lambda: NOW)
    assert result['espn']['pending'] == 1 and not result['complete'] and fetch.nba_calls == []

    def failing(url, endpoint):
        if endpoint == 'scoreboard':
            return {'events': [copy.deepcopy(FIXTURE['final_event'])]}
        raise EspnError('ESPN public read: HTTP 503', status=503)
    result = pull.pull(DAY, store, espn=failing, nba=fetch.nba, now=lambda: NOW)
    assert result['espn']['errors'] == 1 and not result['complete'] and not store.done('espn', '401909907', 'summary')
    assert result['espn']['props_errors'] == 1 and not store.done('espn', '401909907', 'props')


def test_props_gaps_never_block_completion(store):
    def no_props(url, endpoint):
        if endpoint == 'stats-props':
            raise EspnError('ESPN public read: HTTP 404', status=404)
        return {'events': [copy.deepcopy(FIXTURE['final_event'])]} if endpoint == 'scoreboard' else copy.deepcopy(FIXTURE['summary'])
    result = pull.pull(DAY, store, espn=no_props, now=lambda: NOW)
    assert result['complete'] and result['espn']['props_missing'] == 1 and store.done('espn', '401909907', 'props')
    early = datetime(2026, 11, 4, 18, tzinfo=timezone.utc)
    board = {'events': [copy.deepcopy(FIXTURE['pregame_event'])]}
    lines = pull.capture_lines(date(2026, 11, 4), store, espn=lambda url, endpoint: board if endpoint == 'scoreboard'
                               else no_props(url, endpoint), now=lambda: early)
    assert lines['props'] == {'snapshots': 0, 'unchanged': 0, 'not_posted': 1, 'errors': 0}
    assert store.db.execute("SELECT count(*) FROM errors").fetchone() == (0,)


def test_backfill_is_current_season_through_yesterday(store):
    fetch = Fetchers(nba_fail_at=1)
    with pytest.raises(ValueError):
        pull.backfill(date(2026, 9, 30), DAY, store, espn=fetch.espn, nba=fetch.nba, today=date(2026, 11, 3))
    with pytest.raises(ValueError):
        pull.backfill(DAY, date(2026, 11, 3), store, espn=fetch.espn, nba=fetch.nba, today=date(2026, 11, 3))
    result = pull.backfill(date(2026, 11, 1), DAY, store, espn=fetch.espn, nba=fetch.nba, today=date(2026, 11, 3),
                           now=lambda: NOW)
    # The first stats.nba.com failure disables that host for the remaining dates of the run.
    assert [d['nba_stats']['status'] for d in result['days']] == ['stopped', 'skipped_this_run']
    assert len(fetch.nba_calls) == 1 and not result['complete']


def test_pregame_capture_skips_started_games_and_unchanged_lines(store):
    pre = FIXTURE['pregame_event']
    board = {'events': [copy.deepcopy(pre), copy.deepcopy(FIXTURE['final_event'])]}
    props = copy.deepcopy(PROPS)
    espn = lambda url, endpoint: props if endpoint == 'stats-props' else board
    early = datetime(2026, 11, 4, 18, tzinfo=timezone.utc)
    result = pull.capture_lines(date(2026, 11, 4), store, espn=espn, now=lambda: early)
    assert (result['pregame_events'], result['events_with_odds'], result['lines_added']) == (1, 1, 1)
    assert result['props'] == {'snapshots': 1, 'unchanged': 0, 'not_posted': 0, 'errors': 0}
    second = pull.capture_lines(date(2026, 11, 4), store, espn=espn, now=lambda: early + timedelta(hours=1))
    assert second['lines_added'] == 0 and second['props']['unchanged'] == 1
    board['events'][0]['competitions'][0]['odds'][0]['spread'] = -3.5
    props['items'][0]['odds']['american']['value'] = '-130'
    third = pull.capture_lines(date(2026, 11, 4), store, espn=espn, now=lambda: early + timedelta(hours=2))
    assert third['lines_added'] == 1 and third['props']['snapshots'] == 1
    assert store.db.execute("SELECT count(DISTINCT captured_at), min(phase) FROM props").fetchone() == (2, 'pregame')
    after_tip = pull.capture_lines(date(2026, 11, 4), store, espn=espn, now=lambda: datetime(2026, 11, 5, 0, 5, tzinfo=timezone.utc))
    assert after_tip['pregame_events'] == 0 and after_tip['lines_added'] == 0
    assert store.db.execute("SELECT phase,spread FROM lines ORDER BY captured_at").fetchall() == [
        ('pregame', -2.5), ('pregame', -3.5)]


class Clock:
    def __init__(self):
        self.now, self.waits = 1800000000.0, []

    def __call__(self):
        return self.now

    def sleep(self, duration):
        self.waits.append(duration)
        self.now += duration


class Response:
    headers = {}

    def read(self, size=-1):
        return b'{"ok": 1}'

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass


def nba_gateway(tmp_path, budget=3, **policy):
    clock = Clock()
    gateway = ReadGateway(tmp_path, limits={'nba-stats': (1 / 1.75, 1), 'public': (1, 1)}, daily_budget=100,
                          clock=clock, sleep=clock.sleep, jitter=lambda low, high: high,
                          host_policies={'nba-stats': {'budget': budget, 'jitter': 0.5, **policy}})
    return gateway, clock


def test_nba_stats_pacing_jitter_and_own_budget(tmp_path):
    gateway, clock = nba_gateway(tmp_path)
    for n in range(3):
        gateway.get(f'https://stats.test/x?n={n}', host='nba-stats', endpoint='nba-stats-x', opener=lambda r, **k: Response())
    assert [round(w, 3) for w in clock.waits] == [2.25, 2.25]  # 1.75s pacing plus 0.5s jitter.
    with pytest.raises(BudgetExceeded):
        gateway.get('https://stats.test/x?n=9', host='nba-stats', endpoint='nba-stats-x', opener=lambda r, **k: Response())
    gateway.get('https://public.test/y', host='public', endpoint='public-y', opener=lambda r, **k: Response())
    stats = gateway.stats()
    assert stats['hosts'] == {'nba-stats': {'requests': 3, 'budget': 3}}
    # stats.nba.com is its own bucket: only the ESPN public read counts as shared.
    assert stats['requests'] == 1 and stats['endpoints']['nba-stats-x']['network'] == 3


def test_nba_stats_breaker_trips_after_repeated_timeouts(tmp_path):
    gateway, clock = nba_gateway(tmp_path, budget=50, trip_after=3, trip_seconds=6 * 3600)
    attempts = []

    def timeout(request, **kwargs):
        attempts.append(request.full_url)
        raise TimeoutError('The read operation timed out')
    for n in range(3):
        with pytest.raises(GatewayError):
            gateway.get(f'https://stats.test/x?n={n}', host='nba-stats', endpoint='nba-stats-x', opener=timeout)
        if n < 2:
            clock.now += 600  # Past the short cooldown.
    with pytest.raises(CircuitOpen):
        gateway.get('https://stats.test/x?n=3', host='nba-stats', endpoint='nba-stats-x', opener=timeout)
    clock.now += 5 * 3600
    with pytest.raises(CircuitOpen):
        gateway.get('https://stats.test/x?n=4', host='nba-stats', endpoint='nba-stats-x', opener=timeout)
    assert len(attempts) == 3
    assert gateway.stats()['circuits'][0]['host'] == 'nba-stats'


@pytest.mark.parametrize('command', ['daily', 'pull'])
def test_espn_success_records_heartbeat_when_another_source_fails(tmp_path, monkeypatch, capsys, command):
    # daily never calls stats.nba.com; its SportsDataverse step fails here. pull opts in to stats.nba.com.
    import sys
    from courtside import cli
    from courtside.storage import SQLiteStore
    from espn import reads
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    fetch = Fetchers()
    monkeypatch.setattr(reads, 'public_json', fetch.espn)
    monkeypatch.setattr(cli, 'fresh_public_json', fetch.espn)

    def timeout(*args):
        fetch.nba_calls.append(args[0])
        raise GatewayError('Read network error')
    monkeypatch.setattr(reads, 'nba_stats_json', timeout)
    monkeypatch.setattr(reads, 'dataverse_bytes', timeout)
    yesterday = datetime.now(timezone.utc).astimezone(pull.PACIFIC).date() - timedelta(days=1)
    argv = ['stats', 'daily'] if command == 'daily' else ['stats', 'pull', '--date', yesterday.isoformat(), '--nba-stats']
    monkeypatch.setattr(sys, 'argv', ['courtside', *argv])
    assert cli.main() == 1  # The failed source stays visible in the exit status.
    out = json.loads(capsys.readouterr().out)
    result = out.get('pull', out)
    assert result['espn_complete'] and out['heartbeat']['name'] == 'nba-stats-pull'
    if command == 'daily':
        assert result['complete'] and result['nba_stats'] == {'status': 'off'}
        assert out['dataverse']['status'] == 'stopped' and fetch.nba_calls[0].endswith('/timestamp.json')
    else:
        assert not result['complete'] and result['nba_stats']['status'] == 'stopped'
        assert fetch.nba_calls == ['leaguegamelog']
    store = SQLiteStore()
    assert [h['name'] for h in store.list_heartbeats()] == ['nba-stats-pull']
    store.close()


def test_manual_pull_of_an_older_date_records_no_heartbeat(tmp_path, monkeypatch, capsys):
    import sys
    from courtside import cli
    from courtside.storage import SQLiteStore
    from espn import reads
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    fetch = Fetchers()
    monkeypatch.setattr(reads, 'public_json', lambda url, endpoint: fetch.espn(url, endpoint))
    monkeypatch.setattr(reads, 'nba_stats_json', lambda endpoint, params: nba_payload(endpoint))
    older = datetime.now(timezone.utc).astimezone(pull.PACIFIC).date() - timedelta(days=2)
    monkeypatch.setattr(sys, 'argv', ['courtside', 'stats', 'pull', '--date', older.isoformat()])
    assert cli.main() == 0 and 'heartbeat' not in json.loads(capsys.readouterr().out)
    store = SQLiteStore()
    assert store.list_heartbeats() == []
    store.close()


def test_prop_phase_uses_each_rows_own_last_update_after_tip():
    tip = '2026-11-03T00:00Z'
    before, after = datetime(2026, 11, 2, 23, tzinfo=timezone.utc), datetime(2026, 11, 3, 5, tzinfo=timezone.utc)
    assert parse.prop_phase(tip, before, '2026-11-02T22:00Z') == 'pregame'
    assert parse.prop_phase(tip, after, '2026-11-02T23:55Z') == 'closing'
    assert parse.prop_phase(tip, after, '2026-11-03T01:10Z') == 'in_game'  # ESPN updates props live.


def test_props_keep_player_pairs_in_api_order_and_drop_team_props():
    rows = parse.props('401', PROPS, start='2026-11-03T00:00Z', captured_at=NOW)
    assert [(r['athlete_id'], r['type_id'], r['target'], r['side_index'], r['odds']) for r in rows] == [
        ('3992', '1', 17.5, 0, -121), ('3992', '1', 17.5, 1, -106), ('3992', '218', 18.0, 0, -123)]
    assert rows[0]['open_target'] == 18.5 and rows[0]['provider_id'] == '100'


def test_pull_without_nba_stats_makes_no_nba_reads(store):
    fetch = Fetchers()
    result = pull.pull(DAY, store, espn=fetch.espn, now=lambda: NOW)
    assert result['complete'] and result['nba_stats'] == {'status': 'off'} and fetch.nba_calls == []


PARQUET = b'PAR1 fake parquet body PAR1'


class Release:
    """Fake SportsDataverse: one stamp per release tag; files are tagged parquet-like bytes."""
    def __init__(self, stamp='2026-11-03 10:19:41 EST', fail=None):
        self.stamp, self.fail, self.urls = stamp, fail, []

    def fetch(self, url):
        self.urls.append(url)
        if self.fail and self.fail in url:
            raise GatewayError('Read network error')
        if url.endswith('/timestamp.json'):
            return json.dumps({'last_updated': self.stamp}).encode()
        return PARQUET


def test_dataverse_saves_each_new_release_stamp_as_its_own_file(store):
    release = Release()
    first = dataverse.pull(store, fetch=release.fetch, season=2027, history=False, now=lambda: NOW)
    assert first['status'] == 'ok' and first['stored'] == 8  # Box lines only for history seasons.
    assert sum(u.endswith('/timestamp.json') for u in release.urls) == 2  # One stamp per release tag.
    again = dataverse.pull(store, fetch=release.fetch, season=2027, history=False, now=lambda: NOW)
    assert again['skipped'] == 8 and again['stored'] == 0 and len(release.urls) == 10 + 2
    release.stamp = '2026-11-04 10:20:00 EST'
    later = dataverse.pull(store, fetch=release.fetch, season=2027, history=False, now=lambda: NOW)
    assert later['stored'] == 8
    root = store.path.parent / 'dataverse'
    drives = sorted(p.name for p in root.glob('player_tracking_drives_2027@*.parquet'))
    assert drives == ['player_tracking_drives_2027@2026-11-03-10-19-41-EST.parquet',
                      'player_tracking_drives_2027@2026-11-04-10-20-00-EST.parquet']
    assert oct(root.stat().st_mode & 0o777) == '0o700' and oct((root / drives[0]).stat().st_mode & 0o777) == '0o600'
    meta = json.loads(zlib.decompress(store.db.execute("SELECT body FROM raw WHERE source='dataverse'").fetchone()[0]))
    assert set(meta) == {'url', 'stamp', 'file', 'sha256', 'bytes'}
    history = dataverse.pull(store, fetch=release.fetch, season=2026, history=True, now=lambda: NOW)
    assert history['stored'] == 9


def test_dataverse_failure_or_non_parquet_stops_the_run_and_logs_it(store):
    release = Release(fail='player_tracking_drives')
    result = dataverse.pull(store, fetch=release.fetch, season=2027, history=False, now=lambda: NOW)
    assert result['status'] == 'stopped' and result['stored'] == 2  # Injury report, possessions.
    assert store.db.execute("SELECT key,endpoint FROM errors").fetchall() == [
        ('player_tracking_drives_2027', 'nba_stats_leaguedash')]
    html = Release()
    html.fetch = lambda url: json.dumps({'last_updated': 'x'}).encode() if url.endswith('.json') else b'<html>'
    assert dataverse.pull(store, fetch=html.fetch, season=2027, history=False, now=lambda: NOW)['status'] == 'stopped'


def test_props_are_read_after_every_summary(store):
    # A props 5xx opens the shared public circuit; summaries must already be stored by then.
    second = copy.deepcopy(FIXTURE['final_event'])
    second['id'] = '401909999'
    calls = []

    def espn(url, endpoint):
        calls.append(endpoint)
        if endpoint == 'scoreboard':
            return {'events': [copy.deepcopy(FIXTURE['final_event']), second]}
        if endpoint == 'stats-props':
            raise EspnError('ESPN public read: HTTP 503', status=503)
        return copy.deepcopy(FIXTURE['summary'])
    result = pull.pull(DAY, store, espn=espn, now=lambda: NOW)
    assert calls == ['scoreboard', 'stats-summary', 'stats-summary', 'stats-props', 'stats-props']
    assert result['complete'] and result['espn']['props_errors'] == 2


def test_props_received_after_tip_are_not_pregame(store):
    board = {'events': [copy.deepcopy(FIXTURE['pregame_event'])]}
    tip = parse.instant(FIXTURE['pregame_event']['date'])
    times = iter([tip - timedelta(seconds=1), tip + timedelta(seconds=2)])
    espn = lambda url, endpoint: copy.deepcopy(PROPS) if endpoint == 'stats-props' else board
    result = pull.capture_lines(date(2026, 11, 4), store, espn=espn, now=lambda: next(times))
    assert result['pregame_events'] == 1 and result['props']['unchanged'] == 1
    assert store.counts()['props'] == 0


def test_dataverse_files_appear_only_when_complete(tmp_path, monkeypatch):
    target = tmp_path / 'injury_report_2027@x.parquet'

    def interrupted(source, destination):
        raise OSError('disk full')
    monkeypatch.setattr(dataverse.os, 'link', interrupted)
    with pytest.raises(OSError):
        dataverse.write_new(target, PARQUET)
    assert list(tmp_path.iterdir()) == []  # No partial file under the final name, no temp left.
    monkeypatch.undo()
    dataverse.write_new(target, PARQUET)
    dataverse.write_new(target, PARQUET)  # Identical rerun after a missing completion mark.
    with pytest.raises(ValueError):
        dataverse.write_new(target, PARQUET + b'!')
    assert oct(target.stat().st_mode & 0o777) == '0o600' and [p.name for p in tmp_path.iterdir()] == [target.name]


def test_pregame_market_coverage_keeps_missing_provider_evidence(store):
    board = {'events': [copy.deepcopy(FIXTURE['pregame_event'])]}
    def espn(url, endpoint):
        if endpoint == 'stats-props':
            raise EspnError('not posted', status=404)
        return board
    result = pull.capture_lines(date(2026, 11, 4), store, espn=espn, now=lambda: NOW)
    assert result['coverage'][0]['props'] == 'missing'
    assert result['coverage'][0]['captured_at'] == NOW.isoformat()
    raw = store.db.execute("SELECT body FROM raw WHERE endpoint='market-coverage'").fetchone()[0]
    assert json.loads(zlib.decompress(raw))['events'] == result['coverage']


def test_due_capture_reads_each_slot_once_past_the_cache(store):
    board = {'events': [copy.deepcopy(FIXTURE['pregame_event'])]}
    tip = parse.instant(FIXTURE['pregame_event']['date'])
    cached, fresh = [], []
    def reader(calls):
        def read(url, endpoint):
            calls.append(endpoint)
            return copy.deepcopy(PROPS) if endpoint == 'stats-props' else board
        return read
    taken = []
    for minutes in (300, 100, 60, 55, 10):
        before = len(fresh)
        result = pull.capture_lines(date(2026, 11, 4), store, espn=reader(cached), fresh=reader(fresh),
                                    due_only=True, now=lambda: tip - timedelta(minutes=minutes))
        taken.append((minutes, result['due'], fresh[before:]))
    # Between slots and inside a taken slot, only the cached scoreboard is read.
    assert taken == [(300, 1, ['scoreboard', 'stats-props']), (100, 0, []), (60, 1, ['scoreboard', 'stats-props']),
                     (55, 0, []), (10, 1, ['scoreboard', 'stats-props'])]
    assert cached == ['scoreboard'] * 5
    assert store.db.execute('SELECT slot, lines, props FROM market_captures ORDER BY captured_at').fetchall() == [
        ('early', 1, 'available'), ('hour', 1, 'available'), ('close', 1, 'available')]
