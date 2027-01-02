from datetime import datetime, timedelta, timezone
import gzip
import threading

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from bikes import conditions, features, gbfs, maplink, places, routes
from bikes.wait import Dock, decide, minutes, nearby

REAL_FETCH = places._fetch
REAL_FORECAST, REAL_CACHED = conditions.forecast, conditions.cached_forecast
REAL_HOLIDAY = features.holiday


@pytest.fixture(autouse=True)
def no_live_providers(monkeypatch):
    monkeypatch.setattr(places, '_fetch', lambda *_: [])
    monkeypatch.setattr(places, 'warm_index', lambda: None)
    monkeypatch.setattr(places, '_cache', places.OrderedDict())
    monkeypatch.setattr(places, '_failures', {})
    maplink.expand_short_url.cache_clear()
    # Tests never call Open-Meteo; a test that wants weather passes its own Forecast.
    monkeypatch.setattr(conditions, 'forecast', lambda: None)
    monkeypatch.setattr(conditions, 'cached_forecast', lambda: None)


# Weekday 17:00 is busy (60 departures/hour, one a minute); 03:00 has one an hour.
SLOTS = [100] * 48
SLOTS[17] = 6000
MODEL = {'window': ['2025-11', '2026-10'], 'ride_mps': 3.0, 'month_factor': [1.0] * 12,
         'stations': {'6230.04': SLOTS}, 'arrivals': {'6230.04': SLOTS}}
PENN = Dock('6230.04', 'W 33 St & 7 Ave', 40.7502, -73.9916, 0, True)
# About 590 m away: a 3-minute ride plus a 10-minute walk back.
OPEN = Dock('6364.07', 'W 37 St & Broadway', 40.7546, -73.9876, 4, True)
WEDNESDAY = datetime(2026, 7, 15)


def test_busy_full_dock_says_wait():
    result = decide(MODEL, [PENN, OPEN], PENN.lat, PENN.lng, WEDNESDAY.replace(hour=17))
    assert result['decision'] == 'wait'
    assert result['wait_min'] == 1.0
    assert result['message'].startswith('Wait. A dock here usually opens in about 1 minute.')


def test_quiet_full_dock_says_ride():
    result = decide(MODEL, [PENN, OPEN], PENN.lat, PENN.lng, WEDNESDAY.replace(hour=3))
    assert result['decision'] == 'ride'
    assert result['alternative']['station'] == 'W 37 St & Broadway'
    assert result['message'] == ('Ride to W 37 St & Broadway: 4 open, a 3-minute ride and a 10-minute walk back. '
                                 'A dock here usually opens in about 60 minutes.')


def test_open_dock_and_dead_end():
    open_here = Dock(**{**PENN.__dict__, 'docks': 2})
    assert decide(MODEL, [open_here], PENN.lat, PENN.lng, WEDNESDAY)['message'] == \
        'Dock now at W 33 St & 7 Ave: 2 open docks.'
    unknown = Dock('9999.99', 'Nowhere', 40.85, -73.88, 0, True)
    assert decide(MODEL, [unknown], 40.85, -73.88, WEDNESDAY)['decision'] == 'unknown'


@pytest.fixture
def client(monkeypatch):
    feeds = {
        'station_information': [{'station_id': 'a', 'short_name': PENN.short_name, 'name': PENN.name,
                                 'lat': PENN.lat, 'lon': PENN.lng}],
        'station_status': [{'station_id': 'a', 'is_installed': 1, 'is_returning': 1, 'num_docks_available': 3}],
        'system_alerts': [],
    }
    gbfs.reset_cache()
    monkeypatch.setattr(gbfs, '_fetch', lambda feed: feeds[feed])
    monkeypatch.setattr(routes, 'load_model', lambda: MODEL)
    monkeypatch.setattr(routes, 'load_days', dict)
    # Routes read the real clock; on a holiday every answer would end with its name.
    monkeypatch.setattr(conditions, 'holiday', lambda day: None)
    monkeypatch.setattr(features, 'holiday', lambda day: None)
    app = FastAPI()
    app.include_router(routes.router, prefix='/bikes')
    yield TestClient(app), feeds
    gbfs.reset_cache()


def test_route_speaks_plain_text_for_siri(client):
    http, _ = client
    response = http.get('/bikes/wait-or-ride', params={'lat': PENN.lat, 'lng': PENN.lng, 'format': 'text'})
    assert response.status_code == 200
    assert response.headers['content-type'].startswith('text/plain')
    assert response.text == 'Dock now at W 33 St & 7 Ave: 3 open docks.'
    assert http.get('/bikes/wait-or-ride', params={'lat': 51.5, 'lng': -0.1}).status_code == 422


def test_route_hides_feed_failures(client, monkeypatch):
    http, _ = client

    def fail(feed):
        raise gbfs.GbfsError(f'{feed}: URLError')
    monkeypatch.setattr(gbfs, '_fetch', fail)
    response = http.get('/bikes/wait-or-ride', params={'lat': PENN.lat, 'lng': PENN.lng})
    assert response.status_code == 503
    assert 'URLError' not in response.text


def test_minute_phrases():
    assert [minutes(v, True) for v in (1, 8, 11, 18, 21, 84)] == [
        'a 1-minute', 'an 8-minute', 'an 11-minute', 'an 18-minute', 'a 21-minute', 'an 84-minute']
    assert (minutes(0.2), minutes(2)) == ('1 minute', '2 minutes')


# Bike returns at PENN: 60 an hour at 17:00, one an hour otherwise. OPEN has no history.
EMPTY_PENN = Dock('6230.04', 'W 33 St & 7 Ave', 40.7502, -73.9916, 10, True, bikes=0)
STOCKED = Dock('6364.07', 'W 37 St & Broadway', 40.7546, -73.9876, 4, True, bikes=5)


def test_empty_nearest_station_loses_to_a_stocked_one_at_a_quiet_hour():
    result = nearby(MODEL, [STOCKED, EMPTY_PENN], PENN.lat, PENN.lng, WEDNESDAY.replace(hour=3))
    nearest, other = result['stations']
    assert (nearest['station'], nearest['status'], nearest['wait_min']) == ('W 33 St & 7 Ave', 'empty', 60.0)
    # STOCKED has no history, so its 5 bikes are certain to last; PENN refills once an hour.
    assert (other['status'], other['chance'], result['best']['station']) == ('available', 1.0, 'W 37 St & Broadway')
    assert result['message'] == ('Walk to W 37 St & Broadway, a 10-minute walk: 5 bikes now. '
                                 'The nearest, W 33 St & 7 Ave, is empty: about 60 minutes expected.')


def test_busy_empty_station_is_worth_waiting_at():
    result = nearby(MODEL, [STOCKED, EMPTY_PENN], PENN.lat, PENN.lng, WEDNESDAY.replace(hour=17))
    assert result['best']['station'] == 'W 33 St & 7 Ave'
    assert result['message'] == ('Walk to W 33 St & 7 Ave, a 1-minute walk. '
                                 'It is empty, but a bike usually comes back in about 1 minute.')
    assert result['best']['expected_min'] == 1.0


def test_need_dock_uses_departures_and_closed_stations_are_out():
    closed = Dock(**{**STOCKED.__dict__, 'returning': False})
    result = nearby(MODEL, [closed, PENN], PENN.lat, PENN.lng, WEDNESDAY.replace(hour=17), need='dock')
    assert [s['status'] for s in result['stations']] == ['full', 'closed']
    assert result['best']['station'] == 'W 33 St & 7 Ave' and result['best']['expected_min'] == 1.0


def test_arbitrary_time_gives_conditional_waits_without_live_counts():
    result = nearby(MODEL, [EMPTY_PENN], PENN.lat, PENN.lng, WEDNESDAY.replace(hour=3), live=False, limit=1)
    station, = result['stations']
    assert result['best'] is None and 'status' not in station
    assert (station['wait_if_empty_min'], station['wait_if_full_min']) == (60.0, 60.0)
    assert result['message'] == ('At 3 AM on a weekday, the nearest station is W 33 St & 7 Ave, a 1-minute walk. '
                                 'If it is empty, a bike usually comes back in about 60 minutes; '
                                 'if it is full, a dock usually opens in about 60 minutes.')


def test_wait_route_reads_at_as_new_york_time(client):
    http, _ = client
    response = http.get('/bikes/wait', params={'lat': PENN.lat, 'lng': PENN.lng, 'at': '2026-07-18T03:00'})
    assert response.status_code == 200
    body = response.json()
    assert (body['at'], body['live'], body['need']) == ('2026-07-18T03:00-04:00', False, 'bike')
    assert body['message'].startswith('At 3 AM on a weekend, the nearest station is W 33 St & 7 Ave')
    live = http.get('/bikes/wait', params={'lat': PENN.lat, 'lng': PENN.lng, 'need': 'dock', 'format': 'text'})
    assert live.text == 'Walk to W 33 St & 7 Ave, a 1-minute walk: 3 open docks now.'
    assert http.get('/bikes/wait', params={'lat': PENN.lat, 'lng': PENN.lng, 'limit': 11}).status_code == 422


def test_durations_switch_to_hours():
    from bikes.wait import duration
    assert [duration(v) for v in (0.4, 12, 89, 90, 150)] == [
        'about 1 minute', 'about 12 minutes', 'about 89 minutes', 'about 2 hours', 'about 2 hours']


def test_stale_feed_is_served_while_one_refresh_runs(monkeypatch):
    gbfs.reset_cache()
    fetched, started = [], []
    monkeypatch.setattr(gbfs, '_fetch', lambda feed: fetched.append(feed) or [{'v': len(fetched)}])
    monkeypatch.setattr(gbfs, 'start_refresh', started.append)
    assert gbfs._feed('station_status') == [{'v': 1}]  # cold: fetched inline

    gbfs._cache['station_status'] = (gbfs.time.monotonic() - 120, [{'v': 'old'}])
    assert gbfs._feed('station_status') == [{'v': 'old'}]  # past TTL: no wait
    assert gbfs._feed('station_status') == [{'v': 'old'}]
    assert started == ['station_status'] and fetched == ['station_status']  # one refresh, not inline

    def fail(feed):
        raise gbfs.GbfsError('timeout')
    monkeypatch.setattr(gbfs, '_fetch', fail)
    gbfs._refresh('station_status')  # what the thread runs
    assert gbfs._feed('station_status') == [{'v': 'old'}] and 'station_status' in started

    gbfs._cache['station_status'] = (gbfs.time.monotonic() - 600, [{'v': 'old'}])
    with pytest.raises(gbfs.GbfsError):  # too stale to serve: fetch inline, and surface the failure
        gbfs._feed('station_status')
    gbfs.reset_cache()


from bikes.forecast import chance, distributions
from bikes.plan import plan
from bikes.recorder import Recorder

# Two departures a minute at 17:00 on weekdays, no arrivals.
DRAIN = {**MODEL, 'stations': {'d': [0] * 17 + [12000] + [0] * 30}, 'arrivals': {'d': [0] * 48}, 'ebike_share': 0.25}


def test_forecast_drains_a_busy_station_and_stops_at_empty():
    five_pm = WEDNESDAY.replace(hour=17)
    p = distributions(DRAIN, 'd', 3, 10, five_pm, [5])[5]
    assert abs(sum(p) - 1) < 1e-9 and p[0] > 0.9  # ten expected departures, three bikes
    one = Dock('d', 'Drain', 40.75, -73.99, 7, True, bikes=3, ebikes=1)
    assert chance(DRAIN, one, 'bike', five_pm, 0) == 1.0
    assert chance(DRAIN, one, 'bike', five_pm, 1) > chance(DRAIN, one, 'bike', five_pm, 3)
    assert chance(DRAIN, one, 'dock', five_pm, 3) == 1.0  # departures only open docks
    assert chance(DRAIN, one, 'ebike', five_pm, 1) > 0.5  # e-bikes leave at a quarter of the rate
    assert chance(DRAIN, one, 'bike', five_pm, 61) is None
    assert chance(DRAIN, Dock(**{**one.__dict__, 'renting': False}), 'bike', five_pm, 1) is None


def test_plan_picks_the_pair_with_the_lowest_expected_time():
    origin, destination = (40.7500, -73.9900), (40.7800, -73.9700)
    near_empty = Dock('a', 'Near but empty', 40.7502, -73.9902, 9, True, bikes=0)
    stocked = Dock('b', 'Stocked', 40.7520, -73.9910, 4, True, bikes=6)
    end = Dock('c', 'Open end', 40.7798, -73.9702, 5, True, bikes=10)
    model = {**MODEL, 'stations': {}, 'arrivals': {'a': [10] * 48}}  # 'a' refills every ~10 hours
    result = plan(model, [near_empty, stocked, end], origin, destination,
                  WEDNESDAY.replace(hour=12), WEDNESDAY.replace(hour=12), live=True)
    assert (result['best']['start']['station'], result['best']['end']['station']) == ('Stocked', 'Open end')
    assert result['best']['start']['chance'] == 1.0
    assert result['walk_only_min'] > result['best']['expected_min']
    assert result['message'].startswith('Walk 4 minutes to Stocked, ride ')
    later = plan(model, [near_empty, stocked, end], origin, destination,
                 WEDNESDAY.replace(hour=12), WEDNESDAY.replace(hour=15), live=False)
    assert later['best']['start']['chance'] is None and later['best']['expected_min'] == later['best']['minutes']


def test_a_start_past_the_live_hour_does_not_beat_an_empty_one_at_the_door():
    origin, destination = (40.7500, -73.9900), (40.7800, -73.9700)
    door = Dock('a', 'Door', 40.7500, -73.9900, 9, True, bikes=0)
    further = Dock('b', 'Further', 40.7516, -73.9900, 9, True, bikes=0)  # a 3-minute walk
    end = Dock('c', 'End', 40.7800, -73.9700, 9, True, bikes=1)
    model = {**MODEL, 'stations': {}, 'arrivals': {'a': [250] * 48, 'b': [250] * 48}}
    noon = WEDNESDAY.replace(hour=12)
    # The page's "1h" drops the seconds, so it asks a little under an hour ahead.
    for lead in (59.4, 61):
        best = plan(model, [door, further, end], origin, destination, noon, noon + timedelta(minutes=lead), True)['best']
        assert best['start']['station'] == 'Door' and best['start']['chance'] is None
        assert best['expected_min'] == best['minutes']
    # With every choice inside the hour, the odds count again.
    near = plan(model, [door, further, end], origin, destination, noon, noon + timedelta(minutes=20), True)['best']
    assert near['start']['chance'] is not None and near['expected_min'] > near['minutes']


def test_plan_needs_a_station_at_each_end(client):
    http, _ = client
    response = http.get('/bikes/plan', params={'from_lat': PENN.lat, 'from_lng': PENN.lng,
                                              'to_lat': PENN.lat + 0.0005, 'to_lng': PENN.lng, 'format': 'text'})
    assert response.status_code == 200 and response.text == 'No Citi Bike stations near both ends of this trip.'


def test_live_route_is_columnar(client):
    http, _ = client
    body = http.get('/bikes/live').json()
    assert body['stations']['id'] == [PENN.short_name] and body['stations']['flags'] == [2]  # returning, not renting


def test_recorder_writes_only_changed_reports(tmp_path, monkeypatch):
    import csv, gzip
    feeds = {
        'station_information': [{'station_id': 'u1', 'short_name': '6230.04'}, {'station_id': 'u2', 'short_name': '1.01'}],
        'station_status': [
            {'station_id': 'u1', 'is_installed': 1, 'is_renting': 1, 'is_returning': 1, 'last_reported': 100,
             'num_bikes_available': 3, 'num_ebikes_available': 1, 'num_docks_available': 7},
            {'station_id': 'u2', 'is_installed': 1, 'is_renting': 1, 'is_returning': 1, 'last_reported': 100,
             'num_bikes_available': 0, 'num_docks_available': 9}],
    }
    monkeypatch.setattr(gbfs, '_fetch', lambda feed: feeds[feed])
    recorder = Recorder(tmp_path)
    assert recorder.poll(now=1_783_000_000) == 2
    feeds['station_status'][0] = {**feeds['station_status'][0], 'last_reported': 160, 'num_bikes_available': 2}
    assert recorder.poll(now=1_783_000_060) == 1
    path, = tmp_path.iterdir()
    with gzip.open(path, 'rt') as f:
        rows = list(csv.DictReader(f))
    assert [(r['station_id'], r['bikes']) for r in rows] == [('6230.04', '3'), ('1.01', '0'), ('6230.04', '2')]


def test_low_odds_are_spelled_out_and_a_rarely_refilled_station_still_counts():
    five_pm = WEDNESDAY.replace(hour=17)
    one_left = Dock('d', 'Drain', 40.7500, -73.9900, 9, True, bikes=1)
    far = Dock('f', 'Far', 40.7590, -73.9900, 9, True, bikes=8)
    # Two departures a minute and no returns: its one bike rarely survives the walk, so walk on.
    result = nearby(DRAIN, [one_left, far], 40.7495, -73.9900, five_pm)
    assert result['stations'][0]['chance'] < 0.2 and result['best']['station'] == 'Far'
    assert result['message'].endswith('The nearest, Drain, has 1, with about 1 in 10 odds a bike is there when you arrive.')
    quiet = nearby(DRAIN, [one_left, far], 40.7495, -73.9900, WEDNESDAY.replace(hour=3))
    assert quiet['best']['station'] == 'Drain' and quiet['message'] == 'Walk to Drain, a 1-minute walk: 1 bike now.'


def test_plan_accepts_the_depart_format_the_page_sends(client):
    http, _ = client
    soon = (datetime.now(timezone.utc) + timedelta(minutes=30)).strftime('%Y-%m-%dT%H:%MZ')
    later = (datetime.now(timezone.utc) + timedelta(hours=3)).strftime('%Y-%m-%dT%H:%MZ')
    trip = {'from_lat': PENN.lat, 'from_lng': PENN.lng, 'to_lat': 40.7295, 'to_lng': -73.9965}
    assert http.get('/bikes/plan', params={**trip, 'depart': soon}).json()['live'] is True
    assert http.get('/bikes/plan', params={**trip, 'depart': later}).json()['live'] is False


def test_agents_can_search_look_up_and_use_station_ids(client):
    http, feeds = client
    feeds['station_information'].append({'station_id': 'b', 'short_name': '5492.05', 'name': 'Washington Pl & Greene St',
                                         'lat': 40.7295, 'lon': -73.9965})
    feeds['station_status'].append({'station_id': 'b', 'is_installed': 1, 'is_renting': 1, 'is_returning': 1,
                                    'num_bikes_available': 4, 'num_ebikes_available': 1, 'num_docks_available': 9})
    gbfs.reset_cache()
    found = http.get('/bikes/stations', params={'q': 'greene wash'}).json()['stations']
    assert [(s['station_id'], s['classic_bikes'], s['open_docks']) for s in found] == [('5492.05', 3, 9)]
    near = http.get('/bikes/stations', params={'lat': 40.73, 'lng': -73.997}).json()['stations']
    assert [s['station_id'] for s in near] == ['5492.05', '6230.04']

    one = http.get('/bikes/stations/5492.05').json()
    assert one['bikes'] == 4 and set(one['chance']) == {'bike', 'ebike', 'dock'}
    assert one['chance']['bike'] == {'15_min': 1.0, '30_min': 1.0, '60_min': 1.0}  # no history: nothing moves
    assert http.get('/bikes/stations/9999.99').status_code == 404

    waited = http.get('/bikes/wait', params={'station': '5492.05', 'limit': 1}).json()
    assert waited['stations'][0]['station_id'] == '5492.05' and waited['stations'][0]['walk_min'] == 0.0
    trip = http.get('/bikes/plan', params={'from_station': '6230.04', 'to_station': '5492.05'})
    assert trip.status_code == 200
    assert http.get('/bikes/plan', params={'from_station': '6230.04', 'from_lat': 40.75, 'to_station': '5492.05'}).status_code == 422
    assert http.get('/bikes/wait').status_code == 422


def test_agents_txt_lists_every_route():
    from bikes.routes import AGENTS_TXT, router
    for route in router.routes:
        path = route.path
        # /map/{name} serves the page's street tiles; /wait-or-ride is the older Siri route.
        if path not in ('/agents.txt', '/wait-or-ride', '/map/{name}'):
            assert f'GET {path}' in AGENTS_TXT, path


def test_search_folds_street_words_and_matches_numbers_whole():
    from bikes.routes import matches, search_words
    assert search_words('West 31st Street & 7th Avenue') == ['w', '31', 'st', '&', '7', 'ave']
    assert matches('W 31 St & 7 Ave', search_words('west 31st 7th avenue'))
    assert not matches('Henry Hudson Pkwy E & W 231 St', search_words('31'))
    assert matches('Broadway & E 14 St', search_words('broad e 14'))


def test_a_silent_station_is_unknown_and_never_recommended():
    noon = WEDNESDAY.replace(hour=12).astimezone()
    silent = Dock('s', 'Silent', 40.7500, -73.9900, 9, True, bikes=8, reported=int(noon.timestamp()) - 3600)
    fresh = Dock('f', 'Fresh', 40.7530, -73.9900, 9, True, bikes=2, reported=int(noon.timestamp()) - 120, docks_disabled=3)
    result = nearby(MODEL, [silent, fresh], 40.7499, -73.9900, noon)
    first, second = result['stations']
    assert (first['status'], first['chance'], first['reported_s']) == ('unknown', None, 3600)
    assert (second['status'], second['reported_s'], second['docks_disabled']) == ('available', 120, 3)
    assert result['best']['station'] == 'Fresh'
    assert result['message'].endswith('The nearest, Silent, has not reported for 60 minutes.')
    from bikes.wait import since
    assert [since(s) for s in (120, 3 * 3600, 1_783_000_000)] == ['2 minutes', '3 hours', 'over a day']
    trip = plan(MODEL, [silent, fresh, Dock('e', 'End', 40.7800, -73.9700, 5, True, reported=int(noon.timestamp()))],
                (40.7499, -73.9900), (40.7800, -73.9700), noon, noon, live=True)
    assert trip['best']['start']['station'] == 'Fresh'


def test_live_feed_flags_stale_stations(client):
    import time as clock
    http, feeds = client
    feeds['station_status'][0]['last_reported'] = int(clock.time()) - 7200
    gbfs.reset_cache()
    body = http.get('/bikes/live').json()['stations']
    assert body['flags'] == [2 | 4] and body['reported_s'][0] >= 7200
    one = http.get('/bikes/stations/6230.04').json()
    assert one['stale'] is True and one['chance']['dock'] == {'15_min': None, '30_min': None, '60_min': None}



def test_review_fixes_fail_fast_skip_bad_stations_and_bound_times(client, monkeypatch):
    http, feeds = client
    # A provider outage costs one inline timeout per cooldown, not one per request.
    calls = []

    def down(feed):
        calls.append(feed)
        raise gbfs.GbfsError(f'{feed}: timeout')
    monkeypatch.setattr(gbfs, '_fetch', down)
    gbfs.reset_cache()
    assert [http.get('/bikes/live').status_code for _ in range(5)] == [503] * 5
    assert calls == ['station_information']

    # One malformed station is skipped; the rest still answer.
    monkeypatch.setattr(gbfs, '_fetch', lambda feed: feeds[feed])
    gbfs.reset_cache()
    feeds['station_information'].append({'station_id': 'x', 'name': 'No short name', 'lat': None, 'lon': -73.9})
    feeds['station_status'].append({'station_id': 'x', 'is_installed': 1, 'num_docks_available': None})
    assert http.get('/bikes/live').json()['stations']['id'] == [PENN.short_name]

    # Times far outside a year are rejected, not a 500.
    for at in ('9999-12-31T23:59:59', '0001-01-01T00:00:00+14:00', '2000-01-01T00:00'):
        assert http.get('/bikes/wait', params={'lat': PENN.lat, 'lng': PENN.lng, 'at': at}).status_code == 422
    trip = {'from_lat': PENN.lat, 'from_lng': PENN.lng, 'to_lat': 40.7295, 'to_lng': -73.9965}
    assert http.get('/bikes/plan', params={**trip, 'depart': '9999-12-31T23:59:59'}).status_code == 422

    # The 404 does not echo the caller's input.
    missing = http.get('/bikes/stations/%3Cb%3Ex')
    assert missing.status_code == 404 and '<b>' not in missing.text



def test_responses_carry_citi_bikes_own_feed_time(monkeypatch):
    import io
    import json as js
    feeds = {
        'station_information': [{'station_id': 'a', 'short_name': PENN.short_name, 'name': PENN.name,
                                 'lat': PENN.lat, 'lon': PENN.lng}],
        'station_status': [{'station_id': 'a', 'is_installed': 1, 'is_renting': 1, 'is_returning': 1,
                            'num_bikes_available': 2, 'num_docks_available': 3}],
        'system_alerts': [],
    }

    def urlopen(url, timeout):  # the real _fetch parses this body
        feed = url.rsplit('/', 1)[1].removesuffix('.json')
        key = 'alerts' if feed == 'system_alerts' else 'stations'
        return io.BytesIO(js.dumps({'last_updated': 1_783_000_000, 'data': {key: feeds[feed]}}).encode())
    monkeypatch.setattr(gbfs.urllib.request, 'urlopen', urlopen)
    monkeypatch.setattr(routes, 'load_model', lambda: MODEL)
    gbfs.reset_cache()
    app = FastAPI()
    app.include_router(routes.router, prefix='/bikes')
    http = TestClient(app)
    expected = datetime.fromtimestamp(1_783_000_000, routes.NEW_YORK).isoformat(timespec='seconds')
    for path, params in [('/bikes/live', {}), ('/bikes/stations', {}), ('/bikes/stations/6230.04', {}),
                         ('/bikes/wait', {'lat': PENN.lat, 'lng': PENN.lng}),
                         ('/bikes/plan', {'from_lat': PENN.lat, 'from_lng': PENN.lng, 'to_lat': 40.7295, 'to_lng': -73.9965})]:
        body = http.get(path, params=params).json()
        assert body['feed_updated_at'] == expected and isinstance(body['age_s'], int), path
    gbfs.reset_cache()


def test_map_tiles_are_served_by_name_only(client):
    http, _ = client
    ok = http.get('/bikes/map/index.json')
    assert ok.status_code == 200 and ok.headers['cache-control'] == 'public, max-age=86400'
    assert 'tiles' in ok.json()
    for bad in ('wait_model.json', '..%2Fwait_model.json', 'index.js', '1_2.json.bak', '9999_1.json'):
        assert http.get(f'/bikes/map/{bad}').status_code == 404, bad


def test_answers_link_an_interactive_map_and_a_png(client):
    http, _ = client
    waited = http.get('/bikes/wait', params={'lat': PENN.lat, 'lng': PENN.lng, 'need': 'dock'}).json()
    assert waited['map_url'] == ('https://cozycommons.dev/bikes?lat=40.75020&lng=-73.99160&need=dock&radius=600'
                                 '&station=6230.04')
    assert waited['map_image'].startswith('https://api.cozycommons.dev/bikes/map.png?lat=40.75020&lng=-73.99160')
    assert waited['map_image'].endswith('&station=6230.04&you=1')
    assert http.get('/bikes/stations/6230.04').json()['map_url'].endswith('&radius=500&station=6230.04')


def test_map_png_draws_the_view(client):
    from io import BytesIO
    from PIL import Image
    http, _ = client
    response = http.get('/bikes/map.png', params={'station': '6230.04', 'radius': 400, 'need': 'dock'})
    assert response.status_code == 200 and response.headers['content-type'] == 'image/png'
    image = Image.open(BytesIO(response.content)).convert('RGB')
    assert image.size == (640, 640)
    # The marked station is at the center (no lat/lng given), in its status color: 3 docks, green.
    greens = sum(1 for x in range(308, 333) for y in range(308, 333)
                 if (lambda p: p[1] > 120 and p[0] < 80 and p[2] < 80)(image.getpixel((x, y))))
    assert greens > 100
    assert http.get('/bikes/map.png').status_code == 422
    assert http.get('/bikes/map.png', params={'lat': PENN.lat, 'lng': PENN.lng, 'radius': 5000}).status_code == 422


def test_holidays_ride_like_weekends():
    from datetime import date
    from bikes.conditions import day_type, holiday
    assert holiday(date(2026, 11, 26)) == 'Thanksgiving'
    assert holiday(date(2026, 7, 3)) == 'Independence Day'  # July 4 2026 is a Saturday
    assert holiday(date(2026, 1, 19)) == 'Martin Luther King Jr. Day'
    assert holiday(date(2026, 5, 25)) == 'Memorial Day'
    assert holiday(date(2026, 11, 25)) is None
    assert day_type(datetime(2026, 11, 26, 9)) == 1 and day_type(datetime(2026, 11, 25, 9)) == 0


WEATHER = {'by_sky': {'dry': 1.07, 'rain': 0.63, 'heavy rain': 0.42, 'snow': 0.40},
           'by_sky_heat': {'rain|25-30C': 0.97}, 'after_snow': 0.61}


def test_weather_multiplier_buckets():
    from bikes.conditions import multiplier
    model = {'weather': WEATHER}
    assert multiplier(model, 12, 0, 0, 0) == 1.07
    assert multiplier(model, 12, 5.0, 0, 0) == 0.42
    assert multiplier(model, 27, 1.0, 0, 0) == 0.97  # summer showers barely matter
    assert multiplier(model, -3, 0, 0, 6.0) == 0.61  # snow on the ground, dry now
    assert multiplier({}, 12, 5.0, 0, 0) == 1.0


def test_heavy_rain_slows_refills_and_says_so():
    from bikes.conditions import Forecast, describe, with_conditions
    five_pm = WEDNESDAY.replace(hour=17)
    model = {**MODEL, 'weather': WEATHER}
    wet = Forecast({five_pm.strftime('%Y-%m-%dT%H'): (12.0, 6.0, 0.0)})
    rainy, about = with_conditions(model, five_pm, source=lambda: wet)
    dry_wait = nearby(model, [EMPTY_PENN], PENN.lat, PENN.lng, five_pm)['stations'][0]['wait_min']
    wet_wait = nearby(rainy, [EMPTY_PENN], PENN.lat, PENN.lng, five_pm)['stations'][0]['wait_min']
    assert wet_wait == round(dry_wait / 0.42, 1)
    assert describe(about) == 'Heavy rain, 12°C: about 58% fewer trips than usual, so refills are slower.'
    assert describe({'weather': None, 'holiday': 'Thanksgiving', 'factor': 1.0}) == 'Thanksgiving.'


def test_answers_carry_conditions_and_citi_bike_alerts(client, monkeypatch):
    from bikes.conditions import Forecast
    import time as clock
    http, feeds = client
    feeds['system_alerts'] = [{'type': 'SYSTEM_CLOSURE', 'summary': 'Service paused for the storm.',
                               'times': [{'start': int(clock.time()) - 60}]},
                              {'type': 'STATION_CLOSURE', 'summary': 'Old alert.', 'times': [{'start': 1, 'end': 2}]}]
    gbfs.reset_cache()
    now = datetime.now(routes.NEW_YORK)
    monkeypatch.setattr(conditions, 'forecast', lambda: Forecast({now.strftime('%Y-%m-%dT%H'): (-2.0, 0.0, 1.5)}))
    monkeypatch.setattr(routes, 'load_model', lambda: {**MODEL, 'weather': WEATHER})
    body = http.get('/bikes/wait', params={'lat': PENN.lat, 'lng': PENN.lng, 'need': 'dock'}).json()
    assert body['conditions']['weather']['sky'] == 'snow' and body['conditions']['factor'] == 0.4
    assert [a['summary'] for a in body['conditions']['alerts']] == ['Service paused for the storm.']
    assert body['message'].endswith('Snow, -2°C: about 60% fewer trips than usual, so refills are slower. '
                                    'Service paused for the storm.')


def test_each_station_gets_a_verdict_and_a_picked_station_is_answered_from_the_same_place():
    from bikes.wait import odds, verdict
    stocked = Dock('6364.07', 'W 37 St & Broadway', 40.7546, -73.9876, 4, True, bikes=8)
    far = Dock('5492.05', 'Washington Pl & Greene St', 40.7295, -73.9965, 9, True, bikes=5)
    result = nearby(MODEL, [PENN, stocked, far], PENN.lat, PENN.lng, WEDNESDAY.replace(hour=3), limit=2, include=far)
    assert [s['station_id'] for s in result['stations']] == ['6230.04', '6364.07']
    assert result['stations'][1]['verdict'] == {'tone': 'go', 'text': 'Go: it will be there'}
    assert result['stations'][0]['verdict']['tone'] == 'skip'  # empty, and bikes rarely come back at 3 AM
    picked = result['selected']
    assert (picked['station_id'], round(picked['walk_min'])) == ('5492.05', 39)  # 2.3 km at 1 m/s crow-flies
    assert result['best']['station_id'] == '6364.07'  # picking a station does not change the recommendation
    assert verdict({'status': 'available', 'chance': 0.55, 'wait_min': 3}, 'bike')['text'] == 'Toss-up: have a backup'
    assert verdict({'status': 'full', 'chance': 0.1, 'wait_min': 4}, 'dock') == \
        {'tone': 'risky', 'text': 'Full: an open dock in about 4 minutes'}
    assert verdict({'status': 'empty', 'chance': 0, 'wait_min': 418}, 'bike')['text'] == 'Empty: a bike in about 7 hours'
    assert [odds(p) for p in (0.99, 0.71, 0.04)] == ['very likely', 'about 7 in 10', 'very unlikely']


def test_wait_route_answers_an_included_station(client):
    http, _ = client
    body = http.get('/bikes/wait', params={'lat': 40.7546, 'lng': -73.9876, 'include': PENN.short_name}).json()
    assert body['selected']['station_id'] == PENN.short_name and 'verdict' in body['selected']
    assert http.get('/bikes/wait', params={'lat': 40.7546, 'lng': -73.9876, 'include': 'nope'}).status_code == 404


@pytest.fixture
def place_index(tmp_path, monkeypatch):
    from bikes import places
    streets = {
        ('w 14 st', 'Manhattan'): {'labels': {'West 14th Street': 3}, 'houses': {
            '120': (40.7385, -73.9990), '125': (40.7381, -73.9993), '133': (40.7383, -73.9997)}},
        ('broadway', 'Manhattan'): {'labels': {'Broadway': 1}, 'houses': {'100': (40.7084, -74.0110)}},
        ('broadway', 'Brooklyn'): {'labels': {'Broadway': 1}, 'houses': {'100': (40.7101, -73.9637)}},
        ('30 st', 'Queens'): {'labels': {'30th Street': 1}, 'houses': {'37-10': (40.7547, -73.9330), '37-05': (40.7550, -73.9327)}},
    }
    named = {('empire state bank', 'Brooklyn'): ('Empire State Bank', 'bank', 40.69, -73.99),
             ('empire state building', 'Manhattan'): ('Empire State Building', 'attraction', 40.7484, -73.9857)}
    for i, (name, kind) in enumerate([('Target', 'shop'), ('Target Community Garden', 'garden'),
                                      ('UPS', 'office'), ('The UPS Store', 'shop'), ('The Upside', 'park'),
                                      ('Upstate', 'garden')]):
        named[' '.join(places.words(name)), 'Manhattan'] = name, kind, 40.74 + i / 1000, -73.99
    path = tmp_path / 'places.tsv.gz'
    places.write(streets, named, path)
    monkeypatch.setattr(places, 'PLACES_PATH', path)
    places.index.cache_clear()
    yield places
    places.index.cache_clear()


def test_place_index_matches_whole_words_then_a_prefix(place_index):
    entries = place_index.index()
    names = lambda *query: sorted({entries.entry(i)[2] for i in entries.matching(list(query))})
    assert names('empire', 'state', 'b') == ['Empire State Bank', 'Empire State Building']
    assert names('empir', 'state') == []
    assert names('zzzz') == []
    assert names('msg') == ['Madison Square Garden']
    street = next(entries.entry(i) for i in entries.matching(['w', '14', 'st']))
    assert street[:4] == ('A', ['w', '14', 'st'], 'West 14th Street', 'Manhattan')
    assert [number for number, _, _ in place_index.houses(*street[4:])] == ['120', '125', '133']


def test_places_find_addresses_streets_and_landmarks(place_index):
    search = lambda q: [(r['label'], r['area']) for r in place_index.search(q)]
    assert search('125 west 14th street')[0] == ('125 West 14th Street', 'Manhattan')
    # No 123: the nearest on the same side of the street (odd numbers), not 120.
    assert search('123 w 14 st')[0] == ('125 West 14th Street', 'Manhattan')
    assert search('100 broadway brooklyn') == [('100 Broadway', 'Brooklyn')]
    assert search('37-10 30th st')[0] == ('37-10 30th Street', 'Queens')
    # Typing: the last word may be partial; landmarks outrank businesses.
    assert search('empire sta')[0] == ('Empire State Building', 'Manhattan')
    assert search('w 14')[0] == ('West 14th Street', 'Manhattan')
    assert place_index.search('nowhere at all') == []
    # Neighborhoods and iconic NYC shorthands resolve cleanly.
    assert search('williamsburg')[0] == ('Williamsburg', 'Brooklyn')
    assert search('fidi')[0] == ('Financial District', 'Manhattan')
    assert search('msg')[0] == ('Madison Square Garden', 'Manhattan')
    assert search('wash sq')[0] == ('Washington Square Park', 'Manhattan')
    assert search('barclays')[0] == ('Barclays Center', 'Brooklyn')
    assert search('vital brooklyn')[0] == ('VITAL Climbing Gym', 'Brooklyn')
    assert search('lindustrie')[0][0].startswith("L'Industrie Pizzeria")


def test_places_route(client, place_index):
    http, _ = client
    body = http.get('/bikes/places', params={'q': 'empire state building'}).json()
    assert body['places'][0] == {'label': 'Empire State Building', 'area': 'Manhattan', 'kind': 'attraction',
                                 'lat': 40.7484, 'lng': -73.9857}
    assert http.get('/bikes/places', params={'q': 'x'}).status_code == 422


def test_resolve_map_link_parses_google_apple_and_blocks_unsafe_hosts(client, monkeypatch):
    from bikes import maplink
    http, _ = client

    # Direct Google Maps route with !1d/!2d waypoints
    dir_url = (
        'https://www.google.com/maps/dir/6+Ave+%26+W+34+St/Union+Square/'
        '@40.742,-73.989,14z/data=!4m14!4m13!1m5!1m1!1s0x0!2m2!1d-73.98805!2d40.74964'
        '!1m5!1m1!1s0x0!2m2!1d-73.99036!2d40.73460!3e1'
    )
    res = http.get('/bikes/resolve-map-link', params={'url': f'Shared route {dir_url}'}).json()
    assert res == {
        'kind': 'route',
        'from': {'name': '6 Ave & W 34 St', 'lat': 40.74964, 'lng': -73.98805},
        'to': {'name': 'Union Square', 'lat': 40.7346, 'lng': -73.99036},
    }

    # Direct Google Maps place pin (!3d/!4d overrides viewport @)
    place_url = (
        "https://www.google.com/maps/place/L'Industrie+Pizzeria/@40.71,-73.95,17z/"
        'data=!3m1!4b1!4m6!3m5!1s0x0!8m2!3d40.71160!4d-73.95780'
    )
    res_place = http.get('/bikes/resolve-map-link', params={'url': place_url}).json()
    assert res_place == {
        'kind': 'place',
        'destination': {'name': "L'Industrie Pizzeria", 'lat': 40.7116, 'lng': -73.9578},
    }

    # Apple Maps directions
    apple_url = 'https://maps.apple.com/?saddr=40.74964,-73.98805&daddr=40.73460,-73.99036'
    res_apple = http.get('/bikes/resolve-map-link', params={'url': apple_url}).json()
    assert res_apple['kind'] == 'route'
    assert res_apple['from']['lat'] == 40.74964 and res_apple['to']['lat'] == 40.7346

    # Short maps.app.goo.gl link expands via Location header
    monkeypatch.setattr(maplink, 'expand_short_url', lambda u: place_url)
    res_short = http.get('/bikes/resolve-map-link', params={'url': 'https://maps.app.goo.gl/abc123XYZ'}).json()
    assert res_short['destination']['name'] == "L'Industrie Pizzeria"

    # Rejects arbitrary hosts, non-web schemes, non-/maps goo.gl paths, and out-of-area pins
    for bad in [
        'https://evil.example.com/maps/place/foo/@40.75,-73.99,15z',
        'ftp://www.google.com/maps/place/foo/@40.75,-73.99,15z',
        'https://goo.gl/not-maps',
        'https://www.google.com/maps/place/Eiffel+Tower/@48.8584,2.2945,17z',
    ]:
        assert http.get('/bikes/resolve-map-link', params={'url': bad}).status_code == 422


def test_at_an_empty_station_walk_on_when_it_beats_waiting():
    from bikes.wait import options_at
    empty = Dock('6230.04', 'W 33 St & 7 Ave', 40.7502, -73.9916, 10, True, bikes=0)
    stocked = Dock('6364.07', 'W 37 St & Broadway', 40.7546, -73.9876, 4, True, bikes=8)
    # 03:00: bikes come back here about once an hour, so walking 10 minutes wins.
    result = options_at(MODEL, [empty, stocked], empty, WEDNESDAY.replace(hour=3), 'bike')
    assert [o['how'] for o in result['options']] == ['here', 'walk']
    assert result['best']['station_id'] == '6364.07'
    assert result['message'].startswith('Walk 10 minutes to W 37 St & Broadway: 8 bikes there now, very likely one is left.')
    # 17:00: one a minute, so wait.
    busy = options_at(MODEL, [empty, stocked], empty, WEDNESDAY.replace(hour=17), 'bike')
    assert busy['best']['how'] == 'here' and busy['message'].startswith('Wait here: a bike usually comes back in about 1 minute')


def test_at_a_full_station_ride_on_and_count_the_walk_back(client):
    from bikes.wait import options_at
    full = Dock('6230.04', 'W 33 St & 7 Ave', 40.7502, -73.9916, 0, True, bikes=20)
    result = options_at(MODEL, [full, OPEN], full, WEDNESDAY.replace(hour=3), 'dock')
    ride = result['options'][1]
    assert (ride['how'], ride['travel_min'], ride['walk_back_min']) == ('ride', 3.3, 9.9)
    assert ride['expected_min'] == 13.2  # ride, plus the walk back: the dock is there
    assert result['message'].startswith('Ride 3 minutes to W 37 St & Broadway, then walk 10 minutes back')
    http, _ = client
    body = http.get('/bikes/options', params={'station': PENN.short_name, 'need': 'dock'}).json()
    assert body['station']['station_id'] == PENN.short_name and body['message'].startswith('Dock here: 3 open docks now.')


def test_map_png_refuses_when_every_render_slot_is_taken(client, monkeypatch):
    from bikes import render
    http, _ = client
    monkeypatch.setattr(render, '_renders', render.threading.BoundedSemaphore(1))
    render._renders.acquire()
    response = http.get('/bikes/map.png', params={'lat': PENN.lat, 'lng': PENN.lng, 'radius': 2999})
    assert response.status_code == 503 and response.headers['retry-after'] == '2'
    render._renders.release()
    assert http.get('/bikes/map.png', params={'lat': PENN.lat, 'lng': PENN.lng, 'radius': 2999}).status_code == 200


def test_history_uses_the_feeds_own_time_and_ignores_repeats(monkeypatch):
    import io
    import json as js
    base = int(datetime.now().timestamp()) - 1200
    info = [{'station_id': 'a', 'short_name': 'a', 'name': 'A', 'lat': 40.75, 'lon': -73.99}]
    sent = {}

    def urlopen(url, timeout):
        stations = info if 'station_information' in url else [
            {'station_id': 'a', 'is_installed': 1, 'is_returning': 1, 'is_renting': 1, 'num_docks_available': 20,
             'num_bikes_available': sent['bikes'], 'last_reported': sent['at']}]
        return io.BytesIO(js.dumps({'last_updated': sent['at'], 'data': {'stations': stations}}).encode())

    def poll(minute, bikes):
        sent.update(at=base + 60 * minute, bikes=bikes)
        if gbfs._cache:
            gbfs._store('station_status')
        return gbfs.docks()[0]

    monkeypatch.setattr(gbfs.urllib.request, 'urlopen', urlopen)
    gbfs.reset_cache()
    assert poll(0, 10).delta_5m is None
    assert poll(5, 7).delta_5m == -3
    # The same copy again, then an older one from a lagging node: neither is new.
    assert (poll(5, 7).bikes, len(gbfs._history.snapshots)) == (7, 2)
    assert (poll(4, 9).bikes, gbfs.feed_updated_at(gbfs.docks())) == (7, base + 300)
    assert [stamp for stamp, _ in gbfs._history.snapshots] == [base, base + 300]
    assert poll(10, 12).delta_5m == 5
    # One copy from far back, even repeated, or with a good copy in between, changes nothing.
    for minute in (-60, -60):
        assert (poll(minute, 3).bikes, gbfs.feed_updated_at(gbfs.docks())) == (12, base + 600)
    assert poll(11, 13).bikes == 13 and poll(-59, 3).bikes == 13
    assert len(gbfs._history.snapshots) == 4
    # A second one that moved on from it is a clock reset, which starts the history over.
    assert (poll(-58, 2).bikes, gbfs.feed_updated_at(gbfs.docks())) == (2, base - 58 * 60)
    assert len(gbfs._history.snapshots) == 1
    gbfs.reset_cache()


def test_an_unstamped_copy_does_not_let_an_older_one_in(monkeypatch):
    base = 1_783_000_000
    copies = iter([(10000, 1), (9900, 2), (None, 3), (9800, 4), (None, 5), (10000, 6), (10060, 7)])

    def fetch(feed):
        stamp, bikes = next(copies)
        return gbfs.Feed([{'bikes': bikes}], None if stamp is None else base + stamp)
    monkeypatch.setattr(gbfs, '_fetch', fetch)
    gbfs.reset_cache()
    assert [gbfs._store('station_status')[0]['bikes'] for _ in range(7)] == [1, 1, 3, 3, 5, 5, 7]
    assert gbfs.feed_updated_at(gbfs._feed('station_status')) == base + 10060
    gbfs.reset_cache()


def test_counts_keep_the_time_of_the_copy_they_came_from():
    rows = {'station_information': [{'station_id': 'a', 'short_name': 'a', 'name': 'A', 'lat': 40.75, 'lon': -73.99}],
            'station_status': [{'station_id': 'a', 'is_installed': 1, 'num_bikes_available': 5}]}
    gbfs.reset_cache()
    for feed, stations in rows.items():
        gbfs._cache[feed] = (gbfs.time.monotonic(), gbfs.Feed(stations, 1_783_000_000))
    held = gbfs.docks()
    # A refresh lands while a request still holds the earlier docks.
    gbfs._cache['station_status'] = (gbfs.time.monotonic(), gbfs.Feed(rows['station_status'], 1_783_000_060))
    assert datetime.fromisoformat(routes.freshness(held)['feed_updated_at']).timestamp() == 1_783_000_000
    assert (held.updated, gbfs.docks().updated) == (1_783_000_000, 1_783_000_060)
    gbfs.reset_cache()


def test_station_hours_give_both_directions_without_live_data(client, monkeypatch):
    http, _ = client

    def down():
        raise AssertionError('typical hours must not need the live feed')
    monkeypatch.setattr(gbfs, 'docks', down)
    body = http.get('/bikes/stations/6230.04/hours').json()
    assert (body['departures'][17], body['arrivals'][3], len(body['departures']), len(body['arrivals'])) == (60, 1, 48, 48)
    assert http.get('/bikes/stations/nope/hours').status_code == 404


def hours_model(**extra):
    return {**MODEL, 'month_factor': [round(0.5 + m / 12, 3) for m in range(12)], 'weather': WEATHER, **extra}


def test_station_hours_split_days_only_as_far_as_the_model_does(client, monkeypatch):
    http, _ = client

    def hours(model):
        monkeypatch.setattr(routes, 'load_model', lambda: model)
        return http.get('/bikes/stations/6230.04/hours').json()

    v1 = hours(hours_model())
    assert v1['granularity'] == 'weekday_weekend'
    assert [d['short'] for d in v1['days']] == ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    assert [d['group'] for d in v1['days']] == ['Mon–Fri'] * 5 + ['Sat–Sun'] * 2
    assert v1['days'][0]['departures'] == v1['days'][4]['departures'] == v1['departures'][:24]
    assert v1['days'][6]['arrivals'] == v1['arrivals'][24:]

    slots = [1.0] * 24 + [2.0] * 24 + [3.0] * 24
    profiles = {'6230.04': {'stations': slots, 'arrivals': slots[::-1]}}
    split = hours(hours_model(schema_version=2, profiles=profiles))
    assert split['granularity'] == 'fri_split'
    assert [d['departures'][8] for d in split['days']] == [1, 1, 1, 1, 2, 3, 3]
    assert [d['arrivals'][8] for d in split['days']] == [3, 3, 3, 3, 2, 1, 1]
    assert [d['group'] for d in split['days']][3:6] == ['Mon–Thu', 'Friday', 'Sat–Sun']
    assert split['departures'] == v1['departures']

    week = [100 * day + hour for day in range(7) for hour in range(24)]
    dow = {'stations': {'6230.04': week}, 'arrivals': {'6230.04': week[::-1]}}
    daily = hours(hours_model(schema_version=2, profiles=profiles, dow=dow))
    assert daily['granularity'] == 'dow'
    assert [d['departures'][18] for d in daily['days']] == [0.18, 1.18, 2.18, 3.18, 4.18, 5.18, 6.18]
    assert daily['days'][0]['group'] == 'Monday' and daily['days'][4]['group'] == 'Friday'

    # The page's own rates come first, but only for the window the model was fitted on.
    ours = {'window': MODEL['window'], 'stations': {'6230.04': [200] * 168}, 'arrivals': {'6230.04': [100] * 168}}
    monkeypatch.setattr(routes, 'load_days', lambda: ours)
    assert hours(hours_model())['granularity'] == 'dow'
    assert hours(hours_model(dow=dow))['days'][4]['departures'] == [2.0] * 24
    assert hours(hours_model(dow=dow, window=['2026-01', '2026-12']))['days'][4]['departures'][18] == 4.18
    assert hours(hours_model(window=['2026-01', '2026-12']))['granularity'] == 'weekday_weekend'
    # Too new for seven days: its own season-adjusted weekday and weekend.
    ours.update(stations={'6230.04': [300] * 24 + [500] * 24}, arrivals={'6230.04': [100] * 48})
    new = hours(hours_model())
    assert new['granularity'] == 'weekday_weekend' and [d['departures'][8] for d in new['days']] == [3] * 5 + [5] * 2
    assert hours(hours_model(profiles=profiles))['granularity'] == 'fri_split'
    monkeypatch.setattr(routes, 'load_days', dict)

    # A station too new for its own days still answers from the coarser profile.
    assert hours(hours_model(profiles=profiles, dow={'stations': {}, 'arrivals': {}}))['granularity'] == 'fri_split'


def test_station_hours_give_new_yorks_day_hour_month_and_holiday(client, monkeypatch):
    http, _ = client
    monkeypatch.setattr(routes, 'load_model', hours_model)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 9, 8, 3, 30, tzinfo=timezone.utc).astimezone(tz)
    monkeypatch.setattr(routes, 'datetime', Clock)
    monkeypatch.setattr(conditions, 'holiday', REAL_HOLIDAY)
    monkeypatch.setattr(features, 'holiday', REAL_HOLIDAY)
    body = http.get('/bikes/stations/6230.04/hours').json()
    assert body['now'] == {'day': 0, 'hour': 23, 'holiday': 'Labor Day'}
    assert body['season'] == {'month': 'September', 'factor': 1.167}


def test_station_hours_say_what_weather_does(client, monkeypatch):
    http, _ = client
    table = {'by_sky': {'dry': 1.067, 'drizzle': 0.785, 'rain': 0.426, 'heavy rain': 0.26, 'snow': 0.361},
             'by_sky_heat': {'dry|below 0C': 0.817, 'snow|below 0C': 0.17, 'snow|0-10C': 0.634}, 'after_snow': 0.585}
    model = hours_model(weather=table)
    monkeypatch.setattr(routes, 'load_model', lambda: model)
    weather = http.get('/bikes/stations/6230.04/hours').json()['weather']
    assert weather['live'] is None  # no forecast: neutral, never a guess
    assert [(s['key'], s['pct']) for s in weather['scenarios']] == [
        ('clear', 107), ('drizzle', 79), ('rain', 43), ('heavy_rain', 26), ('freezing', 82), ('snow', 63),
        ('freezing_snow', 17), ('after_snow', 59)]
    assert weather['scenarios'][2] == {'key': 'rain', 'label': 'Rain', 'factor': 0.426, 'pct': 43, 'wait_multiplier': 2.35}

    now = datetime.now(routes.NEW_YORK)

    def live(*hour):
        # Hours either side too, so the test may cross one.
        sky = conditions.Forecast({(now + timedelta(hours=h)).strftime('%Y-%m-%dT%H'): hour for h in (0, 1)})
        for source in ('forecast', 'cached_forecast'):
            monkeypatch.setattr(conditions, source, lambda: sky)
        return http.get('/bikes/stations/6230.04/hours').json()
    rain = live(12.0, 1.0, 0.0)
    assert rain['weather']['live'] == {
        'label': 'Rain', 'factor': 0.426, 'sky': 'rain', 'temp_c': 12, 'precip_mm': 1.0, 'snow_cm': 0.0, 'unusual': True,
        'note': 'Rain, 12°C: about 57% fewer trips than usual, so refills are slower.'}
    # This hour's rate, by season and live weather, is the wait the station's own answer gives.
    # Holidays ride on the weekend schedule, regardless of weekday.
    rate_day = 6 if rain['now']['holiday'] else rain['now']['day']
    today = rain['days'][rate_day]['arrivals'][rain['now']['hour']]
    wait = 60 / (today * rain['season']['factor'] * rain['weather']['live']['factor'])
    assert http.get('/bikes/stations/6230.04').json()['wait_if_empty_min'] == pytest.approx(wait, abs=0.06)
    clear = live(18.0, 0.0, 0.0)['weather']['live']
    assert (clear['label'], clear['unusual'], clear['note']) == ('Clear', False, None)

    def now_is(*hour):
        weather = live(*hour)['weather']
        return weather['live']['label'], weather['live']['factor']
    # Every live label is a pill, at that pill's factor; the temperature is read before rounding.
    pills = {s['label']: s['factor'] for s in weather['scenarios']}
    for hour, label in (((-4.0, 0.0, 0.0), 'Below 32°F'), ((-0.4, 0.0, 0.0), 'Below 32°F'), ((0.0, 0.0, 0.0), 'Clear'),
                        ((2.0, 0.0, 1.0), 'Snow, above 32°F'), ((-0.4, 0.0, 1.0), 'Snow, below 32°F'),
                        ((9.0, 0.2, 0.0), 'Drizzle'), ((9.0, 6.0, 0.0), 'Heavy rain')):
        assert now_is(*hour) == (label, pills[label])
    # Snow still on the ground outweighs drizzle, as in the factor, but not rain.
    monkeypatch.setattr(conditions.Forecast, 'snow_72h', lambda self, when: 6.0)
    monkeypatch.setattr(conditions, 'snow_history', lambda hours: ((key, 6.0) for key in hours))
    assert now_is(3.0, 0.2, 0.0) == ('Snow on ground', 0.585)
    assert live(3.0, 0.2, 0.0)['weather']['live']['note'].startswith('Snow on the ground, 3°C')
    assert now_is(3.0, 1.0, 0.0) == ('Rain', 0.426)
    # An empty profile table falls back to the averages' one, for pills and live alike.
    model['profile_weather'] = {}
    assert now_is(3.0, 1.0, 0.0) == ('Rain', 0.426)

    # A model fitted without weather offers no scenarios.
    monkeypatch.setattr(routes, 'load_model', lambda: MODEL)
    assert http.get('/bikes/stations/6230.04/hours').json()['weather']['scenarios'] == []


def test_station_hours_answer_from_the_committed_model(client, monkeypatch):
    from bikes.wait import load_model
    http, _ = client
    monkeypatch.setattr(routes, 'load_model', load_model)
    station = next(iter(load_model()['stations']))
    body = http.get(f'/bikes/stations/{station}/hours').json()
    assert len(body['days']) == 7 and all(len(d[k]) == 24 for d in body['days'] for k in ('departures', 'arrivals'))
    assert len(body['weather']['scenarios']) == 8


@pytest.fixture
def cold_weather(monkeypatch):
    """The real forecast cache, empty, with every fetch held until `release` is set."""
    fetches, release, entered = [], threading.Event(), threading.Event()

    def fetch():
        fetches.append(threading.current_thread())
        entered.set()
        assert release.wait(10)
        hour = datetime.now(routes.NEW_YORK).replace(minute=0)
        return conditions.Forecast({(hour + timedelta(hours=h)).strftime('%Y-%m-%dT%H'): (12.0, 1.0, 0.0) for h in (0, 1)})
    monkeypatch.setattr(conditions, 'forecast', REAL_FORECAST)
    monkeypatch.setattr(conditions, 'cached_forecast', REAL_CACHED)
    monkeypatch.setattr(conditions, '_fetch', fetch)
    conditions.reset_cache()
    yield fetches, release, entered
    release.set()
    for thread in fetches:
        thread.join(10)
    conditions.reset_cache()


def test_station_hours_never_wait_for_the_weather(client, monkeypatch, cold_weather):
    http, _ = client
    fetches, release, entered = cold_weather
    monkeypatch.setattr(routes, 'load_model', hours_model)
    # The forecast is still being fetched when all three answers are back.
    for _ in range(3):
        body = http.get('/bikes/stations/6230.04/hours').json()
        assert body['weather']['live'] is None and body['weather']['scenarios'] and len(body['days']) == 7
    assert entered.wait(10) and len(fetches) == 1 and fetches[0].name == 'bikes-weather'
    release.set()
    fetches[0].join(10)
    assert http.get('/bikes/stations/6230.04/hours').json()['weather']['live']['label'] == 'Rain'
    assert len(fetches) == 1


def test_a_failed_forecast_is_not_asked_for_again_at_once(monkeypatch, cold_weather):
    calls = []

    def fail():
        calls.append(1)
        raise OSError('down')
    monkeypatch.setattr(conditions, '_fetch', fail)
    assert conditions.forecast() is None
    assert conditions.cached_forecast() is None and calls == [1]
    assert not any(t.name == 'bikes-weather' for t in threading.enumerate())


def test_unreadable_day_profiles_leave_the_models_own_averages(tmp_path, monkeypatch):
    from bikes import model
    from bikes.wait import load_days
    for body in (None, b'not gzip', gzip.compress(b'{"window": 1}'), gzip.compress(b'{}' * 999)[:20]):
        path = tmp_path / 'days.json.gz'
        if body is not None:
            path.write_bytes(body)
        monkeypatch.setattr(model, 'DAYS_PATH', path)
        load_days.cache_clear()
        assert load_days() == {}
    load_days.cache_clear()


def test_the_committed_day_profiles_tell_monday_from_friday(client, monkeypatch):
    from bikes import model
    from bikes.wait import load_days, load_model
    http, _ = client
    served, days = load_model(), model.read_days()
    # Right shape, for these stations and this window, with no NaN and nothing below zero.
    model.check_days({'stations': served['stations'], 'dow': days})
    assert days['window'] == served['window']
    lengths = [len(slots) for slots in days['stations'].values()]
    assert lengths.count(168) >= 0.97 * len(served['stations']) and len(lengths) >= 0.99 * len(served['stations'])
    assert model.DAYS_PATH.stat().st_size < 1_100_000

    monkeypatch.setattr(routes, 'load_model', load_model)
    monkeypatch.setattr(routes, 'load_days', load_days)
    # 8 Ave & W 31 St, by Penn Station and Midtown's offices.
    body = http.get('/bikes/stations/6450.05/hours').json()
    assert body['granularity'] == 'dow' and [d['group'] for d in body['days']] == list(model.DAY_GROUPS['dow'])
    assert len({tuple(d[key]) for d in body['days'] for key in ('departures', 'arrivals')}) == 14
    monday, wednesday, friday, saturday = (body['days'][d]['departures'] for d in (0, 2, 4, 5))
    # The evening rush home is much smaller on Fridays, and Wednesdays outdo Mondays.
    assert monday[18] > 1.4 * friday[18] and wednesday[18] > 1.15 * monday[18] and saturday[8] < 0.3 * monday[8]
    # The seven days average out to the model's own weekday and weekend, whose season they share.
    for key in ('departures', 'arrivals'):
        for part, group in ((body[key][:24], range(5)), (body[key][24:], range(5, 7))):
            assert sum(sum(body['days'][d][key]) for d in group) / len(group) == pytest.approx(sum(part), rel=0.1)


WEATHER_NOW = WEDNESDAY.replace(hour=16, minute=20)


def weather_body(start=WEATHER_NOW, hours=None, quarters=None, count=15):
    """An Open-Meteo answer from `start`'s hour: dry, 10°C and breezy, except `hours` (offset -> changes)
    and `quarters` (slot -> mm, or (mm, cm)); slot 0 is the 15 minutes under way. As Open-Meteo stamps
    them, an hour's rain is what fell in the hour before it: offset 1 is the hour under way."""
    top = start.replace(minute=0)
    rows = [{'temperature_2m': 10.0, 'apparent_temperature': 6.0, 'precipitation': 0.0, 'snowfall': 0.0,
             'precipitation_probability': 5, 'wind_speed_10m': 20.0, 'weather_code': 0, 'is_day': 1, **(hours or {}).get(h, {})}
            for h in range(count)]
    slot = start.replace(minute=start.minute // 15 * 15)
    body = {
        'hourly': {'time': [(top + timedelta(hours=h)).strftime('%Y-%m-%dT%H:%M') for h in range(count)],
                   **{name: [row[name] for row in rows] for name in rows[0]}},
        'daily': {'time': [start.date().isoformat()], 'temperature_2m_max': [14.4], 'temperature_2m_min': [5.0]},
    }
    if quarters is not None:
        slots = [quarters.get(i, 0.0) for i in range(12)]
        slots = [s if isinstance(s, tuple) else (s, 0.0) for s in slots]
        # Stamped with the time each ends, as Open-Meteo does.
        body['minutely_15'] = {'time': [(slot + timedelta(minutes=15 * (i + 1))).strftime('%Y-%m-%dT%H:%M') for i in range(12)],
                               'precipitation': [mm for mm, _ in slots], 'snowfall': [cm for _, cm in slots]}
    return body


def rider(now=WEATHER_NOW, **body):
    parsed = conditions.Forecast.parse(weather_body(now, **body))
    return conditions.with_conditions({**MODEL, 'weather': WEATHER}, now, source=lambda: parsed)[1]['weather']


def test_riding_weather_reads_the_enriched_forecast():
    body = weather_body(hours={1: {'temperature_2m': 9.0, 'precipitation_probability': 12},
                               2: {'weather_code': 61, 'precipitation': 1.0, 'precipitation_probability': 70}})
    body['current'] = {'time': '2026-07-15T16:15', 'interval': 900, 'temperature_2m': 11.2, 'apparent_temperature': 7.8,
                       'precipitation': 0.0, 'snowfall': 0.0, 'wind_speed_10m': 25.0, 'weather_code': 2, 'is_day': 1}
    parsed = conditions.Forecast.parse(body)
    model = {**MODEL, 'weather': WEATHER}

    def at(now):
        return conditions.with_conditions(model, now, source=lambda: parsed)[1]['weather']
    now = at(WEATHER_NOW)
    assert (now['temp_f'], now['feels_like_f'], now['wind_mph'], now['summary']) == (52, 46, 16, 'Partly cloudy')
    assert (now['high_f'], now['low_f'], now['precip_prob'], now['location']) == (58, 41, 12, 'Central Park, NYC')
    # The older keys, which the rates and the note use, are still the hour's.
    assert (now['temp_c'], now['sky'], now['condition']) == (10, 'dry', 'clear')
    # 5 PM's own temperature and wind, and the rain of 5 to 6 PM, which Open-Meteo stamps 6 PM.
    assert now['next_hours'][0] == {'time': '2026-07-15T17:00-04:00', 'hour': 17, 'label': '5 PM', 'temp_f': 48, 'precip_prob': 70, 'precip_mm': 1.0, 'snow_cm': 0.0,
                                    'sky': 'rain', 'summary': 'Rain', 'wind_mph': 12, 'is_day': True}
    # Next hour the "current" reading is old, so that hour's own forecast answers.
    later = at(WEATHER_NOW + timedelta(hours=1))
    assert (later['temp_f'], later['feels_like_f'], later['wind_mph'], later['summary']) == (48, 43, 12, 'Rain')


def test_a_forecast_of_only_temperature_rain_and_snow_still_works():
    full = weather_body(hours={0: {'precipitation': 1.0}, 1: {'precipitation': 1.0}})
    bare = {'hourly': {k: full['hourly'][k] for k in ('time', 'temperature_2m', 'precipitation', 'snowfall')}}
    model = {**MODEL, 'weather': WEATHER}
    old, new = (conditions.Forecast.parse(body) for body in (bare, full))
    assert old.hours == new.hours and old.factors(model) == new.factors(model)
    summary = conditions.with_conditions(model, WEATHER_NOW, source=lambda: old)[1]
    weather = summary['weather']
    assert (weather['temp_f'], weather['summary']) == (50, 'Rain')
    assert [weather[k] for k in ('feels_like_f', 'wind_mph', 'weather_code', 'precip_prob', 'high_f', 'low_f')] == [None] * 6
    assert set(routes.weather_now(summary)) == {'label', 'factor', 'note', 'sky', 'temp_c', 'precip_mm', 'snow_cm', 'unusual'}
    one_hour = conditions.Forecast({WEATHER_NOW.strftime('%Y-%m-%dT%H'): (12.0, 0.0, 0.0)})
    alone = conditions.with_conditions(model, WEATHER_NOW, source=lambda: one_hour)[1]['weather']
    assert alone['next_precip'] is None and alone['next_hours'] == []
    # Blocks that arrive empty or null are as good as missing.
    odd = conditions.Forecast.parse({**bare, 'current': None, 'minutely_15': None, 'daily': {'time': None}})
    assert conditions.riding_weather(odd, WEATHER_NOW)['temp_f'] == 50


RAIN = {'precipitation': 1.0, 'precipitation_probability': 80}
SNOW = {'precipitation': 0.5, 'snowfall': 0.4, 'temperature_2m': -1.0, 'precipitation_probability': 60}


def soon(kind, in_min, at, prob, text):
    return {'state': 'soon', 'kind': kind, 'in_min': in_min, 'at': at, 'prob': prob, 'text': text}


def possible(at, prob, text, kind='rain'):
    return {'state': 'possible', 'kind': kind, 'at': at, 'prob': prob, 'text': text}


def active(kind, until_hour, until, text):
    return {'state': 'active', 'kind': kind, 'until_hour': until_hour, 'until': until, 'text': text}


DRY = {'state': 'dry', 'text': 'Dry next 12h'}


@pytest.mark.parametrize('body, expected', [
    ({}, DRY),
    ({'quarters': {}}, DRY),
    ({'count': 6}, None),  # too short to promise 12 dry hours
    # Dry now: the 15-minute forecast is exact, the hourly one says "around".
    ({'quarters': {3: 0.3}, 'hours': {2: RAIN}}, soon('rain', 40, '5 PM', 80, 'Rain in ~40 min')),
    ({'quarters': {7: 0.3}, 'hours': {3: RAIN}}, soon('rain', 100, '6 PM', 80, 'Rain around 6 PM')),
    # A 4:30 shower takes its chance from 4 to 5 PM, stamped 5 PM.
    ({'quarters': {1: 0.3}, 'hours': {0: {'precipitation_probability': 0}, 1: RAIN}}, soon('rain', 10, '4:30 PM', 80, 'Rain in ~10 min')),
    # Light steady rain is announced when it starts, not when it is heavier.
    ({'quarters': {2: 0.05, 3: 0.05, 4: 0.3}, 'hours': {1: RAIN, 2: RAIN}}, soon('rain', 25, '4:45 PM', 80, 'Rain in ~25 min')),
    ({'hours': {4: RAIN}}, soon('rain', 160, '7 PM', 80, 'Rain around 7 PM')),
    ({'hours': {4: SNOW}}, soon('snow', 160, '7 PM', 60, 'Snow around 7 PM')),
    ({'hours': {4: {'precipitation': 0.2, 'precipitation_probability': 45}}}, soon('rain', 160, '7 PM', 45, 'Rain around 7 PM')),
    # Without a chance to go by, the amount alone decides.
    ({'hours': {4: {'precipitation': 0.2, 'precipitation_probability': None}}}, soon('rain', 160, '7 PM', None, 'Rain around 7 PM')),
    # Not likely enough to announce, or too likely to call dry.
    ({'hours': {7: {'precipitation': 0.5, 'precipitation_probability': 12}}}, possible('10 PM', 12, 'Slight chance of rain around 10 PM (12%)')),
    ({'quarters': {3: 0.3}, 'hours': {2: {'precipitation': 0.3, 'precipitation_probability': 12}}},
     possible('5 PM', 12, 'Slight chance of rain around 5 PM (12%)')),
    ({'hours': {3: {'precipitation_probability': 70}}}, possible('6 PM', 70, '70% chance of rain around 6 PM')),
    ({'quarters': {}, 'hours': {3: {'precipitation_probability': 80}}}, possible('6 PM', 80, '80% chance of rain around 6 PM')),
    ({'hours': {1: {'precipitation_probability': 70}}}, possible('5 PM', 70, '70% chance of rain before 5 PM')),
    ({'hours': {3: {'precipitation_probability': 70, 'temperature_2m': -3.0}, 2: {'temperature_2m': -3.0}}},
     possible('6 PM', 70, '70% chance of snow around 6 PM', 'snow')),
    ({'hours': {2: {'precipitation_probability': 32}, 5: {'precipitation_probability': 75}}}, possible('8 PM', 75, '75% chance of rain around 8 PM')),
    ({'hours': {4: {'precipitation': 0.1, 'precipitation_probability': 29}}}, DRY),
    ({'hours': {4: {'precipitation': 0.1, 'precipitation_probability': 29, 'weather_code': 51}}}, possible('7 PM', 29, 'Slight chance of rain around 7 PM (29%)')),
    # Conflicting hourly rain in a covered dry-quarter hour stays possible, never dry.
    ({'quarters': {}, 'hours': {2: {'precipitation': 0.5, 'precipitation_probability': 12}}},
     possible('5 PM', 12, 'Slight chance of rain around 5 PM (12%)')),
    ({'quarters': {}, 'hours': {2: RAIN}}, possible('5 PM', 80, '80% chance of rain around 5 PM')),
    # A slight chance does not hide the real thing behind it.
    ({'hours': {2: {'precipitation': 0.3, 'precipitation_probability': 15}, 6: RAIN}}, soon('rain', 280, '9 PM', 80, 'Rain around 9 PM')),
    ({'hours': {14: RAIN}}, DRY),
    # Falling now. Rows stamped 5 and 6 PM are rain from 4 to 6.
    ({'hours': {1: RAIN, 2: RAIN}}, active('rain', 18, '6 PM', 'Rain until ~6 PM')),
    ({'hours': {1: SNOW}}, active('snow', 17, '5 PM', 'Snow until ~5 PM')),
    ({'hours': {h: RAIN for h in range(15)}}, active('rain', None, None, 'Rain for 12+ hrs')),
    ({'hours': {0: RAIN, 1: RAIN}, 'count': 2}, active('rain', None, None, 'Rain now')),
    ({'hours': {1: RAIN, 2: RAIN}, 'quarters': {0: 0.4, 1: 0.4}}, active('rain', 16, '4:45 PM', 'Rain until ~4:45 PM')),
    ({'hours': {1: SNOW}, 'quarters': {0: (0.1, 0.1)}}, active('snow', 16, '4:30 PM', 'Snow until ~4:30 PM')),
    # Rain through the whole 15-minute forecast cannot end before it does.
    ({'hours': {1: RAIN, 2: RAIN, 3: RAIN}, 'quarters': {i: 0.4 for i in range(12)}}, active('rain', 19, '7 PM', 'Rain until ~7 PM')),
    # It rained earlier in this hour, or in the one before, but has stopped.
    ({'hours': {1: RAIN}, 'quarters': {}}, DRY),
    ({'hours': {0: RAIN}}, DRY),
])
def test_next_precip_says_when_rain_or_snow_starts_or_stops(body, expected):
    assert rider(**body)['next_precip'] == expected


def test_hourly_and_15_minute_rows_tell_the_same_shower():
    # Rain from 6 to 7 PM: the hourly row stamped 7 PM, and four quarters stamped 6:15 to 7.
    hours, quarters = {3: RAIN}, {7: 0.25, 8: 0.25, 9: 0.25, 10: 0.25}
    hourly, exact = rider(hours=hours), rider(hours=hours, quarters=quarters)
    assert hourly['next_precip'] == exact['next_precip'] == soon('rain', 100, '6 PM', 80, 'Rain around 6 PM')
    wet = [h['label'] for h in hourly['next_hours'] if h['precip_mm']]
    assert wet == ['6 PM'] and hourly['next_hours'][1]['precip_prob'] == 80
    # Once it is falling, both say it stops at 7.
    six = WEATHER_NOW.replace(hour=18, minute=5)
    hourly, exact = rider(six, hours={1: RAIN}), rider(six, hours={1: RAIN}, quarters=dict.fromkeys(range(4), 0.25))
    assert hourly['next_precip'] == exact['next_precip'] == active('rain', 19, '7 PM', 'Rain until ~7 PM')
    assert hourly['precip_prob'] == exact['precip_prob'] == 80


def with_reading(now=WEATHER_NOW, taken='2026-07-15T16:15', reading=None, **body):
    raw = weather_body(now, **body)
    raw['current'] = {'time': taken, 'interval': 900, 'temperature_2m': 10.0, 'precipitation': 0.0, 'snowfall': 0.0, 'weather_code': 0, **(reading or {})}
    parsed = conditions.Forecast.parse(raw)
    return conditions.with_conditions({**MODEL, 'weather': WEATHER}, now, source=lambda: parsed)[1]


@pytest.mark.parametrize('reading, summary, kind', [
    ({'precipitation': 0.3, 'weather_code': 61}, 'Rain', 'rain'), ({'precipitation': 0.3, 'weather_code': 3}, 'Rain', 'rain'),
    ({'weather_code': 80}, 'Rain', 'rain'), ({'precipitation': 0.1, 'snowfall': 0.07, 'weather_code': 73}, 'Snow', 'snow'),
])
@pytest.mark.parametrize('quarters', [None, {}])
def test_rain_that_just_started_is_never_called_dry(reading, summary, kind, quarters):
    weather = with_reading(reading=reading, quarters=quarters)['weather']
    assert (weather['summary'], weather['next_precip']['state'], weather['next_precip']['kind']) == (summary, 'active', kind)
    assert weather['next_precip']['text'] == f'{kind.capitalize()} ' + ('until ~5 PM' if quarters is None else 'ending soon')


def test_rain_that_just_stopped_is_over_though_the_hour_still_counts_it():
    summary = with_reading(hours={0: RAIN, 1: RAIN}, quarters={})
    weather = summary['weather']
    assert (weather['summary'], weather['next_precip']) == ('Clear', DRY)
    assert weather['condition'] == 'rain' and summary['factor'] < 0.9
    # The rates' own words are unchanged.
    assert conditions.describe(summary).startswith('Rain, 10°C: about')


def test_an_old_reading_gives_way_to_the_15_minute_forecast():
    now = WEATHER_NOW.replace(minute=50)
    old = with_reading(now, reading={'precipitation': 0.3, 'weather_code': 61}, hours={1: RAIN}, quarters={})['weather']
    assert old['next_precip'] == DRY and old['summary'] == 'Clear'


@pytest.mark.parametrize('block, value', [
    ('minutely_15', {'time': ['soon', None, 7, '2026-07-15T16:45'], 'precipitation': ['wet', {}, 1, 'x'], 'snowfall': 3}),
    ('minutely_15', [1, 2]), ('current', {'time': 'now', 'weather_code': 'rain'}), ('current', {'time': '2026-07-15T16:15', 'weather_code': [61]}),
    ('current', 'wet'), ('daily', {'time': 5, 'temperature_2m_max': ['hot']}), ('utc_offset_seconds', 'EST'),
])
def test_malformed_extras_do_not_cost_the_rates_their_weather(block, value):
    good = weather_body(hours={0: RAIN})
    model = {**MODEL, 'weather': WEATHER}
    parsed = conditions.Forecast.parse({**good, block: value})
    assert parsed.factors(model) == conditions.Forecast.parse(good).factors(model)
    served, summary = conditions.with_conditions(model, WEATHER_NOW, source=lambda: parsed)
    assert conditions.hour_factor(served, WEATHER_NOW) == summary['factor'] < 0.9
    assert summary['weather']['temp_f'] == 50 and summary['weather']['next_precip'] == DRY


def test_words_that_fail_leave_the_factor(monkeypatch):
    def broken(*_):
        raise TypeError('odd')
    monkeypatch.setattr(conditions, 'riding_weather', broken)
    summary = with_reading(hours={0: RAIN})
    assert summary['factor'] < 0.9 and summary['weather']['condition'] == 'rain' and 'temp_f' not in summary['weather']
    assert routes.weather_now(summary)['label'] == 'Rain'


@pytest.mark.parametrize('start, offset, labels, first', [
    # 2 AM never comes on March 8, and 1 AM comes twice on November 1.
    (datetime(2026, 3, 8, 0, 20), -5, ['1 AM', '3 AM', '4 AM', '5 AM', '6 AM', '7 AM'], '2026-03-08T01:00-05:00'),
    (datetime(2026, 11, 1, 0, 20), -4, ['1 AM', '1 AM', '2 AM', '3 AM', '4 AM', '5 AM'], '2026-11-01T01:00-04:00'),
])
def test_the_strip_crosses_a_clock_change(start, offset, labels, first):
    # Open-Meteo writes the whole answer in one offset, so its stamps run on without a jump.
    body = {**weather_body(start, hours={h: {'temperature_2m': float(h)} for h in range(15)} | {3: {**RAIN, 'temperature_2m': 3.0}}),
            'utc_offset_seconds': offset * 3600}
    parsed = conditions.Forecast.parse(body)
    weather = conditions.riding_weather(parsed, start.replace(tzinfo=routes.NEW_YORK))
    strip = weather['next_hours']
    assert [h['label'] for h in strip] == labels and strip[0]['time'] == first
    assert len({h['time'] for h in strip}) == 6
    stamps = [datetime.fromisoformat(h['time']).timestamp() for h in strip]
    assert [b - a for a, b in zip(stamps, stamps[1:])] == [3600] * 5
    # One real hour per column, and the rain stamped three hours on falls in the third.
    assert [h['temp_f'] for h in strip] == [round(h * 1.8 + 32) for h in range(1, 7)]
    assert [bool(h['precip_mm']) for h in strip] == [False, True, False, False, False, False]
    assert weather['next_precip']['text'] == f'Rain around {labels[1]}'


def test_the_next_hours_run_past_midnight():
    late = WEDNESDAY.replace(hour=22, minute=40)
    weather = rider(late, hours={4: RAIN})
    assert [(h['hour'], h['label']) for h in weather['next_hours']] == [
        (23, '11 PM'), (0, '12 AM'), (1, '1 AM'), (2, '2 AM'), (3, '3 AM'), (4, '4 AM')]
    assert weather['next_precip']['text'] == 'Rain around 1 AM'


def test_the_forecast_is_one_small_request(monkeypatch):
    calls = []

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self, limit):
            import json
            return json.dumps(weather_body()).encode()[:limit]
    monkeypatch.setattr(conditions.urllib.request, 'urlopen', lambda url, timeout: calls.append(url) or Response())
    conditions.reset_cache()
    try:
        assert all(REAL_FORECAST() is not None and REAL_CACHED() is not None for _ in range(3))
    finally:
        conditions.reset_cache()
    assert len(calls) == 1 and 'latitude=40.7812&longitude=-73.9665' in calls[0]
    assert 'forecast_minutely_15=12' in calls[0] and 'apikey' not in calls[0]


def test_live_never_waits_for_the_weather(client, monkeypatch, cold_weather):
    http, _ = client
    fetches, release, entered = cold_weather
    monkeypatch.setattr(routes, 'load_model', hours_model)
    for _ in range(3):
        body = http.get('/bikes/live').json()
        assert body['weather'] is None and body['stations']['id'] == [PENN.short_name]
    assert entered.wait(10) and len(fetches) == 1
    release.set()
    fetches[0].join(10)
    weather = http.get('/bikes/live').json()['weather']
    assert (weather['temp_f'], weather['summary'], weather['unusual']) == (54, 'Rain', True)
    assert weather['note'].startswith('Rain, 12°C') and len(fetches) == 1


def test_weather_route_and_station_hours_carry_the_riding_weather(client, monkeypatch):
    http, _ = client
    monkeypatch.setattr(routes, 'load_model', hours_model)
    down = http.get('/bikes/weather').json()
    assert (down['weather'], down['factor'], down['note']) == (None, 1.0, None)

    parsed = conditions.Forecast.parse(weather_body(datetime.now(routes.NEW_YORK), hours={0: RAIN, 1: RAIN}))
    for source in ('forecast', 'cached_forecast'):
        monkeypatch.setattr(conditions, source, lambda: parsed)
    body = http.get('/bikes/weather').json()
    assert body['attribution'] == 'Central Park, NYC · Open-Meteo' and body['factor'] == body['weather']['factor'] < 0.9
    assert (body['weather']['temp_f'], body['weather']['wind_mph']) == (50, 12) and len(body['weather']['next_hours']) == 6
    live = http.get('/bikes/stations/6230.04/hours').json()['weather']['live']
    assert live['label'] == 'Rain' and live['unusual'] is True
    assert all(live[key] == body['weather'][key] for key in routes.RIDING)
    answer = http.get('/bikes/wait', params={'lat': PENN.lat, 'lng': PENN.lng}).json()
    assert answer['conditions']['weather']['feels_like_f'] == 43


def test_overlapping_answers_share_one_cold_fetch(client, monkeypatch, cold_weather):
    http, _ = client
    fetches, release, entered = cold_weather
    monkeypatch.setattr(routes, 'load_model', hours_model)
    place, answers = {'lat': PENN.lat, 'lng': PENN.lng}, []
    # The map starts a fetch and does not wait for it.
    assert http.get('/bikes/live').json()['weather'] is None
    assert entered.wait(10)
    asking = [threading.Thread(target=lambda: answers.append(http.get('/bikes/wait', params=place).json())) for _ in range(2)]
    for thread in asking:
        thread.start()
    asking[0].join(0.3)
    assert not answers  # held until that same fetch lands
    assert http.get('/bikes/live').json()['weather'] is None
    release.set()
    for thread in asking:
        thread.join(10)
    assert [a['conditions']['weather']['summary'] for a in answers] == ['Rain', 'Rain']
    assert len(fetches) == 1
    assert http.get('/bikes/live').json()['weather']['fetched_at'][:10] == datetime.now(routes.NEW_YORK).date().isoformat()


def test_a_later_departure_gets_the_weather_for_then(client, monkeypatch):
    http, _ = client
    monkeypatch.setattr(routes, 'load_model', hours_model)
    now = datetime.now(routes.NEW_YORK)
    raw = weather_body(now, hours={h: RAIN for h in range(4, 15)}, count=30)
    raw['current'] = {'time': now.strftime('%Y-%m-%dT%H:%M'), 'temperature_2m': 30.0, 'weather_code': 95}
    parsed = conditions.Forecast.parse(raw)
    monkeypatch.setattr(conditions, 'forecast', lambda: parsed)
    trip = {'from_lat': PENN.lat, 'from_lng': PENN.lng, 'to_lat': OPEN.lat, 'to_lng': OPEN.lng}

    def leaving(minutes):
        depart = (now + timedelta(minutes=minutes)).astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%MZ')
        return http.get('/bikes/plan', params={**trip, 'depart': depart}).json()['conditions']['weather']
    soon_enough, later = leaving(10), leaving(60)
    assert 'at' not in soon_enough and soon_enough['summary'] == 'Storm'
    then = now + timedelta(minutes=60)
    assert later['at'].startswith(f"At {then.hour % 12 or 12}") and later['at'].split()[2] == f'{then:%p}'
    assert (later['temp_f'], later['summary']) == (50, 'Clear')
    six, body = WEATHER_NOW.replace(hour=18, minute=30), weather_body(WEATHER_NOW, hours={3: RAIN, 4: RAIN}, quarters={7: 0.3})
    text = conditions.riding_weather(conditions.Forecast.parse(body), six - timedelta(minutes=40), ahead=True)['next_precip']['text']
    assert text == 'Rain around 6 PM'


def test_a_missing_quarter_does_not_mark_a_wet_hour_covered_or_dry():
    # Drop the 5:30 PM quarter (index 5) while 5:45 PM stays present: 5–6 PM is not continuously covered.
    raw = weather_body(hours={2: {'precipitation': 0.5, 'precipitation_probability': 12}}, quarters={})
    for key in ('time', 'precipitation', 'snowfall'):
        del raw['minutely_15'][key][5]
    low = conditions.riding_weather(conditions.Forecast.parse(raw), WEATHER_NOW)['next_precip']
    assert low == possible('5 PM', 12, 'Slight chance of rain around 5 PM (12%)')

    raw_likely = weather_body(hours={2: RAIN}, quarters={})
    for key in ('time', 'precipitation', 'snowfall'):
        del raw_likely['minutely_15'][key][5]
    likely = conditions.riding_weather(conditions.Forecast.parse(raw_likely), WEATHER_NOW)['next_precip']
    assert likely == soon('rain', 40, '5 PM', 80, 'Rain around 5 PM')


@pytest.mark.parametrize('rain_hour, expected_text', [
    ({'precipitation': 0.5, 'precipitation_probability': 12}, 'Slight chance of rain before 6 PM (12%)'),
    (RAIN, '80% chance of rain before 6 PM'),
])
def test_hour_boundary_conflict_stays_possible_instead_of_dry(rain_hour, expected_text):
    # At 5:00 PM, none of the 5-6 PM hour's rain could have fallen earlier, so dry quarters stay possible, not dry.
    five = WEATHER_NOW.replace(hour=17, minute=0)
    at_five = rider(five, hours={1: rain_hour}, quarters={})['next_precip']
    assert at_five['state'] == 'possible' and at_five['text'] == expected_text


def test_live_model_uses_real_elapsed_time_across_dst_fall_back(monkeypatch):
    # 1:30 AM EDT (fold=0) -> 1:15 AM EST (fold=1) is 45 real minutes ahead, though wall time looks 15 min behind.
    now_edt = datetime(2026, 11, 1, 1, 30, tzinfo=routes.NEW_YORK, fold=0)
    later_est = datetime(2026, 11, 1, 1, 15, tzinfo=routes.NEW_YORK, fold=1)
    seen = []

    class FakeDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now_edt

    monkeypatch.setattr(routes, 'datetime', FakeDatetime)
    monkeypatch.setattr(routes, 'load_model', hours_model)
    monkeypatch.setattr(routes.gbfs, 'alerts', lambda _: [])
    monkeypatch.setattr(conditions, 'with_conditions', lambda model, when, ahead=False: (seen.append(ahead), (model, {'weather': None, 'factor': 1.0, 'holiday': None}))[1])
    routes.live_model(later_est)
    assert seen == [True]


def test_places_rank_exact_names_then_whole_tokens(place_index):
    labels = lambda q: [p['label'] for p in place_index.search(q)]
    assert labels('target')[:2] == ['Target', 'Target Community Garden']
    assert labels('ups')[:2] == ['UPS', 'The UPS Store']
    assert labels('ups store')[0] == 'The UPS Store'


def feature(lat, **props):
    return {'properties': props, 'geometry': {'coordinates': [-73.99, lat]}}


def test_live_businesses_merge_by_location_and_cache(place_index, monkeypatch, client):
    calls = []
    def fetch(endpoint, params):
        calls.append((endpoint, params))
        return [feature(40.743, name='The UPS Store', housenumber='142', street='W 31 St', district='Manhattan'),
                feature(40.74301, name='UPS Store'), feature(40.748, name='The UPS Store', street='Broadway'),
                feature(40.75, name='Citi Bike 123'), feature(40.71, name='UPS Store', osm_value='bicycle_rental'),
                feature(50, name='The UPS Store'), {}]
    monkeypatch.setattr(places, '_fetch', fetch)
    for _ in range(2):
        rows = client[0].get('/bikes/places', params={'q': 'ups store', 'lat': 40.7481, 'lng': -73.99}).json()['places']
        assert [r['lat'] for r in rows] == [40.748, 40.743]
        assert rows[1]['area'] == '142 W 31 St, Manhattan'
    assert calls == [(places.PHOTON, dict(q='ups store', lat=40.75, lon=-73.99, limit=8,
                                          bbox='-74.30,40.45,-73.70,40.95'))]
    monkeypatch.setattr(places, 'monotonic', lambda: float('inf'))
    places.search('ups store', near=(40.7481, -73.99), allow_external=True)
    assert len(calls) == 2


def test_live_geosearch_only_for_missing_house(place_index, monkeypatch):
    calls = []
    def fetch(endpoint, params):
        calls.append(endpoint)
        if endpoint == places.PHOTON:
            raise TimeoutError()
        return [feature(40.738, name='123 West 14th Street', borough='Manhattan'), feature(0, name='123 W 14 St')]
    monkeypatch.setattr(places, '_fetch', fetch)
    assert places.search('125 w 14 st', allow_external=True)[0]['lat'] == 40.7381
    assert calls == [places.PHOTON]
    assert places.search('123 w 14 st', allow_external=True)[0]['label'] == '123 West 14th Street'
    assert calls.count(places.GEOSEARCH) == 1
    assert places.search('target', allow_external=True) == places.search('target')


@pytest.mark.parametrize('short', ['g.co/kgs', 'g.co/maps', 'maps.apple/p', 'goo.gl/maps', 'maps.app.goo.gl'])
def test_short_links_use_only_https_headers(short, monkeypatch, place_index):
    from urllib.error import HTTPError
    requests = []
    def redirect(req, timeout):
        assert timeout == 4
        requests.append((req.method, req.full_url))
        location = ('http://maps.apple.com/place?name=UPS&coordinate=40.74,-73.99' if short == 'maps.apple/p'
                    else 'https://www.google.com/search?q=UPS+near+me')
        raise HTTPError(req.full_url, 405 if req.method == 'HEAD' else 302, '', {'Location': location}, None)
    monkeypatch.setattr(maplink._OPENER, 'open', redirect)
    res = maplink.resolve_map_link(f'http://{short}/abc-123_?tracking=discard')
    assert res['destination']['name'] == 'UPS'
    assert requests == [(method, f'https://{short}/abc-123_') for method in ('HEAD', 'GET')]


def test_short_links_reject_bad_paths_redirects_and_cycles(monkeypatch):
    requests = []
    def redirect(url):
        requests.append(url)
        return 'https://outside.invalid/maps' if 'exit' in url else url
    monkeypatch.setattr(maplink, '_location', redirect)
    for url in ['maps.apple/xxxx', 'g.co/xyz/xxxx', 'g.co/kgs/xx%2Fxx', 'share.google/a/bcd/',
                'maps.app.goo.gl/foo;123', 'goo.gl/maps/abcd/efgh', 'user@g.co/maps/aaaa', 'g.co:443/maps/abcd']:
        with pytest.raises(maplink.MapLinkError):
            maplink.resolve_map_link('https://' + url)
    assert not requests
    for token, expected in [('exit', 1), ('loop', 4)]:
        requests.clear()
        with pytest.raises(maplink.MapLinkError):
            maplink.resolve_map_link('https://share.google/' + token)
        assert len(requests) == expected


@pytest.mark.parametrize('link', ['m.google.com/maps?q=Park+Cafe', 'google.com/maps/place/Park+Cafe',
                                  'maps.google.com/?query=Park+Cafe', 'www.google.com/maps?cid=42&name=Park+Cafe',
                                  'maps.apple.com/place?address=Park+Cafe', 'maps.apple.com/?name=Park+Cafe'])
def test_name_links_use_live_search(link, monkeypatch, place_index):
    monkeypatch.setattr(places, '_fetch', lambda *_: [feature(40.73, name='Park Cafe')])
    assert maplink.resolve_map_link('http://' + link)['destination']['name'] == 'Park Cafe'


def test_bikes_telemetry_only_has_bounded_aggregates(client, place_index, monkeypatch, caplog):
    import logging
    caplog.set_level(logging.INFO, logger='bikes.telemetry')
    http = client[0]
    before = http.get('/bikes/telemetry').json()
    monkeypatch.setattr(places, '_fetch', lambda *_: (_ for _ in ()).throw(TimeoutError('private')))
    http.get('/bikes/places', params={'q': 'private place'})
    for url in ['https://private.invalid/secret', 'http://maps.apple.com/?ll=40.73333,-73.99',
                'https://google.com/maps?q=48.8584,2.2945', 'https://maps.apple.com/?id=private']:
        http.get('/bikes/resolve-map-link', params={'url': url})
    after = http.get('/bikes/telemetry').json()
    for outcome, host in [('error:unsupported_host', 'other'), ('ok', 'maps.apple.com'),
                          ('error:outside_area', 'google.com'), ('error:no_location', 'maps.apple.com')]:
        assert after['map_link'][outcome][host] == before['map_link'].get(outcome, {}).get(host, 0) + 1
    for outcome in ['zero_results', 'external_error']:
        assert after['place_search'][outcome] == before['place_search'].get(outcome, 0) + 1
    logged = [r.getMessage() for r in caplog.records if r.name == 'bikes.telemetry']
    assert logged
    for private in ['private', 'secret', '40.73333', '48.8584', 'https://']:
        assert private not in str(after) + str(logged)


def test_geocoder_response_limits(monkeypatch):
    from io import BytesIO

    class Oversized(BytesIO):
        def read(self, size):
            assert size == 256 * 1024 + 1
            return b'x' * size

    def open_response(request, timeout):
        assert timeout == 2.5
        return Oversized()

    monkeypatch.setattr(places._opener, 'open', open_response)
    with pytest.raises(ValueError, match='oversized'):
        REAL_FETCH(places.PHOTON, {'q': 'test'})


def test_geocoder_budget_and_cache_bound(monkeypatch, place_index):
    for i in range(513):
        places._lookup(places.PHOTON, {'q': str(i)})
    assert len(places._cache) == 512
    started = threading.Event()
    release = threading.Event()

    def blocked(*_):
        started.set()
        release.wait(2)
        raise TimeoutError()

    monkeypatch.setattr(places, '_fetch', blocked)
    monkeypatch.setattr(places, 'TIMEOUT', 0.1)
    try:
        assert places.search('target', allow_external=True) == places.search('target')
        assert started.is_set() and not release.is_set()
    finally:
        release.set()


def test_pasted_business_address_goes_to_geosearch_without_the_store_name(monkeypatch, place_index):
    def fetch(endpoint, params):
        if endpoint == places.GEOSEARCH and params['text'] == '142 W 31st St, New York':
            return [feature(40.74, name='142 West 31 Street', borough='Manhattan')]
        return []
    monkeypatch.setattr(places, '_fetch', fetch)
    assert places.search('The UPS Store, 142 W 31st St, New York', allow_external=True)[0]['lat'] == 40.74


@pytest.mark.parametrize('destination', ['/maps/place/UPS/@40.74,-73.99,16z', '/search?q=UPS+near+me'])
def test_google_share_uses_get_headers_for_the_intermediate_only(destination, monkeypatch, place_index):
    from urllib.error import HTTPError
    calls = []
    intermediate = 'https://www.google.com/share.google?q=abc-123_'

    def redirect(req, timeout):
        calls.append((req.method, req.full_url))
        if req.full_url == intermediate:
            assert req.method == 'GET'
            raise HTTPError(req.full_url, 301, '', {'Location': destination}, None)
        raise HTTPError(req.full_url, 302, '', {'Location': intermediate}, None)

    monkeypatch.setattr(maplink._OPENER, 'open', redirect)
    url = 'https://share.google/abc-123_'
    assert maplink.resolve_map_link(url + '?tracking=discard')['destination']['name'] == 'UPS'
    assert calls == [('HEAD', url), ('GET', intermediate)]


@pytest.mark.parametrize('suffix', ['mismatch', 'token&next=x', 'token%2Ffoo', 'token#frag'])
def test_google_share_does_not_fetch_untrusted_hops(suffix, monkeypatch):
    calls = []
    def redirect(url):
        calls.append(url)
        return 'https://www.google.com/share.google?q=' + suffix
    monkeypatch.setattr(maplink, '_location', redirect)
    with pytest.raises(maplink.MapLinkError, match='Could not expand that Google share link'):
        maplink.resolve_map_link('https://share.google/token')
    assert calls == ['https://share.google/token']
    with pytest.raises(maplink.MapLinkError):
        maplink.resolve_map_link('https://www.google.com/share.google?q=token')


def test_local_search_switch_and_independent_provider_cooldowns(monkeypatch, place_index, client):
    now = 100
    calls = []
    def fetch(endpoint, params):
        calls.append(endpoint)
        if endpoint == places.PHOTON:
            raise TimeoutError()
        return []
    monkeypatch.setattr(places, '_fetch', fetch)
    monkeypatch.setattr(places, 'monotonic', lambda: now)
    http = client[0]
    assert http.get('/bikes/places?q=target&external=false').json()['places']
    assert not calls
    for n in range(3):
        assert http.get('/bikes/places', params={'q': f'{n+1} main st'}).status_code == 200
    assert calls.count(places.PHOTON) == 2
    assert calls.count(places.GEOSEARCH) == 3
    now += 60
    places.search('target', allow_external=True)
    assert calls.count(places.PHOTON) == 3


@pytest.mark.parametrize(('query', 'area', 'code'), [
    ('target queens', 'Queens', '11101'), ('target brooklyn', 'Brooklyn', '11222'),
    ('target bronx', 'Bronx', '10451'), ('target hoboken', 'Hoboken', '07030'),
    ('target jersey city', 'Jersey City', '07302'), ('target 11222', 'Brooklyn', '11222'),
])
def test_live_area_filter_precedes_distance_and_limit(query, area, code, monkeypatch, place_index):
    monkeypatch.setattr(places, '_fetch', lambda *_: [
        feature(40.74, name='Target', district='Manhattan', postcode='10001'),
        feature(40.70, name='Target', city='New York', postcode=code)])
    rows = places.search(query, near=(40.74, -73.99), limit=1, allow_external=True)
    assert [r['area'] for r in rows] == [area]


def test_place_scope_preserves_street_and_business_names():
    assert places.search('900 Manhattan Ave, Brooklyn, NY 11222')[0]['area'] == 'Brooklyn'
    assert places.search('900 Manhattan Ave, Brooklyn, NY')[0]['area'] == 'Brooklyn'
    donut = places.search('Peter Pan Donut, 727 Manhattan Ave, Brooklyn, NY 11222')[0]
    assert (donut['label'], donut['area']) == ('Peter Pan Donut', '727 Manhattan Avenue, Brooklyn')
    bagels = places.search('Brooklyn Bagel & Coffee Company')
    assert {row['area'] for row in bagels} == {'Manhattan', 'Queens'}
    assert places.search('new york')
    assert places.search('The Met: museum')[0]['label'] == 'The Met'


@pytest.mark.parametrize('number', ['99999', '10001'])
def test_five_digit_house_is_not_a_zip(number):
    assert places._scope(f'{number} Broadway')[2:] == ([number, 'broadway'], '', '')


@pytest.mark.parametrize(('code', 'lat'), [('10001', 40.7401), ('10002', 40.715)])
def test_explicit_zip_replaces_unverified_branches_before_dedup(code, lat, monkeypatch, place_index):
    monkeypatch.setattr(places, '_fetch', lambda *_: [
        feature(40.74, name='Target', district='Manhattan'),
        feature(40.7401, name='Target', postcode='10001'),
        feature(40.715, name='Target', postcode='10002')])
    query = f'target {code}'
    assert places.search(query)[0]['lat'] == 40.74
    rows = places.search(query, near=(40.74, -73.99), allow_external=True)
    assert [row['lat'] for row in rows] == [lat]
    assert places.search(query, limit=1, allow_external=True) == rows


def test_wrong_zip_cannot_return_as_a_local_duplicate(monkeypatch, place_index):
    monkeypatch.setattr(places, '_fetch', lambda *_: [
        feature(40.7401, name='Target', postcode='10001'),
        feature(40.72, name='Target', district='Manhattan')])
    assert places.search('target 10002', allow_external=True) == []
    # External failure on a ZIP-scoped place query must not fall back to an unverified local branch.
    monkeypatch.setattr(places, '_fetch', lambda *_: (_ for _ in ()).throw(OSError('offline')))
    assert places.search('target 10001', allow_external=True) == []


@pytest.mark.parametrize(('business', 'street', 'locality', 'borough', 'postcode'), [
    ('The UPS Store', '142 W 31st St', 'New York, NY 10001', 'Manhattan', '10001'),
    ('Whole Foods Market', '250 7th Ave', 'New York, NY 10001', 'Manhattan', '10001'),
    ('1 Hotel Brooklyn Bridge', '60 Furman St', 'Brooklyn, NY 11201', 'Brooklyn', '11201'),
    ('Museum of the Moving Image', '36-01 35th Ave', 'Astoria, NY 11106', 'Queens', '11106'),
    ('MoMA PS1', '22-25 Jackson Ave', 'Long Island City, NY 11101', 'Queens', '11101'),
    ('Empire State Building', '350 5th Ave', 'New York, NY 10118, United States', 'Manhattan', '10118'),
    ('', '22-25 Jackson Ave', 'Long Island City, NY 11101', 'Queens', '11101'),
    ('Peter Pan Donut', '727 Manhattan Ave #2', 'Brooklyn, NY 11222', 'Brooklyn', '11222'),
])
def test_imports_exact_business_address(business, street, locality, borough, postcode, monkeypatch, place_index):
    from urllib.parse import quote_plus
    address = f'{street}, {locality}'
    clean_street = street.split(' #')[0]
    calls = []
    def fetch(endpoint, params):
        calls.append(params.get('text') or params.get('q'))
        if endpoint == places.PHOTON:
            return [feature(40.75, name='71 Broadway', district=borough)]
        return [feature(40.66958, name=clean_street, borough='Brooklyn', postalcode='11215'),
                feature(40.72, name=clean_street, borough=borough, postalcode='10002'),
                feature(40.745314, name=clean_street, borough=borough, postalcode=postcode)]
    monkeypatch.setattr(places, '_fetch', fetch)
    full_query = f'{business}, {address}' if business else address
    link = 'https://www.google.com/search?q=' + quote_plus(full_query)
    point = maplink.resolve_map_link(link)['destination']
    assert places.GEOSEARCH == 'https://geosearch.planninglabs.nyc/v2/autocomplete'
    assert calls == [address, address]
    assert point == {'name': business or clean_street, 'lat': 40.74531, 'lng': -73.99}
    typed = places.search(full_query, allow_external=True)
    assert typed and typed[0]['label'] == (business or clean_street) and typed[0]['lat'] == 40.74531


def test_zipless_neighborhood_addresses_never_pick_wrong_city(monkeypatch):
    from urllib.parse import quote_plus
    # Known neighborhood (Williamsburg -> Brooklyn) resolves in Brooklyn, never Jersey City or Manhattan.
    for query in ('200 Grand St, Williamsburg, NY', '200 Grand St, Brooklyn, New York', '200 Grand St, Williamsburg, New York'):
        hit = places.search(query)
        assert hit and hit[0]['area'] == 'Brooklyn'
    assert all(r['area'].endswith('Brooklyn') for r in places.search('Cafe, 200 Grand St, Williamsburg, NY'))
    # Known neighborhood (Astoria -> Queens) never matches Manhattan Broadway, even with state spelled out.
    for query in ('100 Broadway, Astoria, NY', '100 Broadway, Astoria, New York'):
        assert all(r['area'] == 'Queens' for r in places.search(query))
    # Unit segments between commas never turn New York into an unknown neighborhood.
    for unit in ('Suite 500', 'Suite #500', 'Apt 4B', 'Apt #4B', '20th Floor', '#500', 'PH'):
        hit = places.search(f'350 5th Ave, {unit}, New York, NY')
        assert hit and hit[0]['area'] == 'Manhattan'
    # New York alone still scopes to Manhattan, while Flushing + New York stays unknown.
    assert places._scope('350 5th Ave, New York, New York')[3] == 'Manhattan'
    assert places.search('45 Main St, Flushing, New York') == []
    # Unknown neighborhood (Flushing, no ZIP) skips unverified Brooklyn fallback and asks GeoSearch.
    assert places.search('45 Main St, Flushing, NY') == []
    monkeypatch.setattr(places, '_fetch', lambda endpoint, params: (
        [feature(40.7139, name='200 Grand St', borough='Brooklyn', postalcode='11211')]
        if endpoint == places.GEOSEARCH and 'Grand' in params.get('text', '')
        else [feature(40.6696, name='350 5th Ave', borough='Brooklyn', postalcode='11215'),
              feature(40.7484, name='350 5th Ave', borough='Manhattan', postalcode='10118')]
        if endpoint == places.GEOSEARCH and '350' in params.get('text', '')
        else [feature(40.761, name='45 Main St', borough='Queens', postalcode='11354')]
        if endpoint == places.GEOSEARCH else []
    ))
    for query in ('350 5th Ave, Suite 500, New York, NY', '350 5th Ave, Suite #500, New York, NY'):
        suite_mn = places.search(query, near=(40.672, -73.981), limit=1, allow_external=True, require_house=True)
        assert suite_mn and suite_mn[0]['area'] == 'Manhattan'
    cafe = places.search('Cafe, 200 Grand St, Williamsburg, NY', allow_external=True)
    assert cafe and cafe[0]['label'] == 'Cafe' and cafe[0]['area'].endswith('Brooklyn')
    bk_import = maplink.resolve_map_link('https://www.google.com/search?q=' + quote_plus('200 Grand St, Brooklyn, New York'))['destination']
    assert bk_import['lat'] == 40.7139
    flushing = places.search('45 Main St, Flushing, NY', allow_external=True)
    assert flushing and flushing[0]['area'] == 'Queens' and flushing[0]['lat'] == 40.761
    imported = maplink.resolve_map_link('https://www.google.com/search?q=' + quote_plus('45 Main St, Flushing, NY'))['destination']
    assert imported['lat'] == 40.761


def test_import_never_substitutes_a_nearby_house(monkeypatch, place_index):
    monkeypatch.setattr(places, '_fetch', lambda *_: [feature(40.74, name='71 Broadway')])
    for q in ['123+W+14th+St', 'The+UPS+Store,+142+W+31st+St']:
        with pytest.raises(maplink.MapLinkError):
            maplink.resolve_map_link('https://www.google.com/maps?q=' + q)


@pytest.mark.parametrize(('business', 'street'), [
    ('Pier 17', '89 South St'), ('Studio 54', '254 W 54th St')])
def test_numeric_business_and_house_are_not_coordinates(business, street, monkeypatch, place_index):
    from urllib.parse import quote_plus
    monkeypatch.setattr(places, '_fetch', lambda *_: [feature(40.75, name=street, borough='Manhattan')])
    query = f'{business}, {street}'
    assert places.search(query, allow_external=True)[0]['label'] == business
    point = maplink.resolve_map_link('https://www.google.com/search?q=' + quote_plus(query))['destination']
    assert point == {'name': business, 'lat': 40.75, 'lng': -73.99}


@pytest.mark.parametrize('query', ['Cafe 40.75123 -73.98765', 'Cafe 40.75123,-73.98765. Meet here'])
def test_embedded_decimal_coordinates_stay_local(query, monkeypatch, place_index):
    from urllib.parse import quote_plus
    monkeypatch.setattr(places, '_external', lambda *_: pytest.fail('sent coordinates to a geocoder'))
    assert places.search(query, allow_external=True) == []
    point = maplink.resolve_map_link('https://www.google.com/search?q=' + quote_plus(query))['destination']
    assert (point['lat'], point['lng']) == (40.75123, -73.98765)


def test_private_labels_and_coordinates_never_reach_geocoders(monkeypatch, place_index):
    calls = []
    monkeypatch.setattr(places, '_fetch', lambda *args: calls.append(args) or [])
    link = 'https://www.google.com/search?q='
    for q in ['store+https%3A%2F%2Fexample.org', 'ftp%3A%2F%2Fexample.org', 'geo%3A123', '48.9,2.1+(Paris)',
              'Cafe+91.0,-73.9', 'Cafe+40.7+-181.0']:
        with pytest.raises(maplink.MapLinkError):
            maplink.resolve_map_link(link + q)
    assert maplink.resolve_map_link(link + '40.75123,-73.98765+(Cafe)')['destination'] == {
        'name': 'Cafe', 'lat': 40.75123, 'lng': -73.98765}
    assert not calls


def test_unified_apple_and_google_searches(monkeypatch, place_index):
    apple = 'https://maps.apple.com/'
    route = maplink.resolve_map_link(apple + 'directions?source=40.74,-73.99&destination=40.75,-73.98')
    assert route['from']['lat'] == 40.74 and route['to']['lat'] == 40.75
    assert maplink.resolve_map_link(apple + 'search?query=Target')['destination']['name'] == 'Target'
    monkeypatch.setattr(places, '_fetch', lambda *_: [feature(40.75, name='Cafe'), feature(40.70, name='Cafe')])
    dest = maplink.resolve_map_link('https://www.google.com/maps/search/Cafe/@40.71,-73.99,15z')['destination']
    assert dest == {'name': 'Cafe', 'lat': 40.70, 'lng': -73.99}


def test_chain_dedup_uses_normalized_street_and_distance(monkeypatch, place_index):
    def store(lat, number, street):
        return feature(lat, name='Acme', street=street, housenumber=number, district='Queens')
    monkeypatch.setattr(places, '_fetch', lambda *_: [
        store(40.741, '10', 'W 31 St'), store(40.7414, '10', 'West 31st Street'),
        store(40.7411, '12', 'West 31st Street'), store(40.742, '10', 'W 31 St')])
    assert [r['lat'] for r in places.search('acme', allow_external=True)] == [40.741, 40.7411, 40.742]


def test_brand_prefers_a_store_over_a_post_box(monkeypatch, place_index):
    monkeypatch.setattr(places, '_fetch', lambda *_: [
        feature(40.74, name='UPS', osm_value='post_box'),
        feature(40.72, name='The UPS Store', osm_value='shipping')])
    rows = places.search('ups', near=(40.74, -73.99), allow_external=True)
    assert next(i for i, row in enumerate(rows) if row['kind'] == 'shipping') < next(
        i for i, row in enumerate(rows) if row['kind'] == 'post_box')


def test_google_share_error_closes_get_without_reading_body(monkeypatch):
    from contextlib import contextmanager
    closed = []
    @contextmanager
    def response(req, timeout):
        class HeadersOnly:
            headers = {'Location': ('https://www.google.com/share.google?q=abc123' if req.method == 'HEAD'
                                    else 'https://share.google/error')}
        try:
            yield HeadersOnly()
        finally:
            closed.append(req.method)
    monkeypatch.setattr(maplink._OPENER, 'open', response)
    with pytest.raises(maplink.MapLinkError) as exc:
        maplink.resolve_map_link('https://share.google/abc123')
    assert str(exc.value) == 'Could not expand that Google share link. Try copying the address instead.'
    assert closed == ['HEAD', 'GET']
