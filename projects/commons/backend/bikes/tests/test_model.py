import datetime as dt
import json
import math

import duckdb
import pytest

from bikes import forecast
from bikes import model as model_module
from bikes.model import build, explore, main, month_window


def trips(con, rows):
    con.execute("""CREATE TABLE trips (ride_id VARCHAR, started_at TIMESTAMP, ended_at TIMESTAMP,
        start_station_id VARCHAR, start_station_name VARCHAR, end_station_id VARCHAR, start_lat DOUBLE, start_lng DOUBLE,
        end_lat DOUBLE, end_lng DOUBLE, member_casual VARCHAR, system VARCHAR, year INTEGER, month INTEGER)""")
    con.executemany('INSERT INTO trips VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', rows)
    # Every third trip is on an e-bike.
    con.execute("ALTER TABLE trips ADD COLUMN rideable_type VARCHAR")
    con.execute("UPDATE trips SET rideable_type = CASE WHEN hash(started_at, start_station_id) % 3 = 0 THEN 'electric_bike' ELSE 'classic_bike' END")


def test_rates_count_only_days_a_station_existed():
    con = duckdb.connect()
    rows = []
    # Every trip rides 0.0162 degrees of latitude (1.8 km) in 10 minutes: 3 m/s.
    # July 2026 has 23 weekdays and 8 weekend days. A: two 17:00 weekday departures a day.
    for day in range(1, 32):
        if dt.date(2026, 7, day).weekday() < 5:
            rows += [('a', f'2026-07-{day:02d} 17:{m:02d}:00') for m in (5, 35)]
    # B opens Monday July 20: 10 weekdays and 2 weekend days remain; one 08:00 departure each weekday.
    rows += [('b', f'2026-07-{day:02d} 08:00:00') for day in (20, 21, 22, 23, 24, 27, 28, 29, 30, 31)]
    trips(con, [('r', start, None, station, station.upper(), 'end', 40.70, -74.0, 40.7162, -74.0, 'member', 'nyc',
                 2026, 7) for station, start in rows])
    # A Lyft test station in Los Angeles appears in the NYC files.
    con.execute("INSERT INTO trips SELECT 'r', TIMESTAMP '2026-07-01 12:00', TIMESTAMP '2026-07-01 12:10', 'LA Metro Demo 2', "
                "'LA Metro Demo 2', 'end', 34.026, -118.25, 34.04, -118.25, 'member', 'nyc', 2026, 7, 'classic_bike'")
    con.execute("UPDATE trips SET ended_at = started_at + INTERVAL 10 MINUTE, rideable_type = coalesce(rideable_type, 'classic_bike')")

    model, places, monthly = build(con, months=1)
    assert model['window'] == ['2026-07', '2026-07']
    assert model['stations']['a'][17] == 200  # 46 departures / 23 weekdays
    assert model['stations']['a'][24 + 17] == 0
    assert model['stations']['b'][8] == 100  # 10 / 10 weekdays since opening, not / 23
    assert model['ride_mps'] == 3.0
    assert model['month_factor'][6] == 1.0
    assert 'LA Metro Demo 2' not in model['stations']
    assert 0.2 < model['ebike_share'] < 0.5
    # Every trip ends at 'end', which has no departures, so no place: only a and b keep arrival rows.
    assert set(model['arrivals']) == {'a', 'b'} and model['arrivals']['a'] == [0] * 48
    assert monthly == {'month': ['2026-07'], 'nyc': [57], 'jc': [0]}
    stations = explore(model, places, monthly)['stations']
    assert (stations['id'], stations['name'], stations['lat']) == (['a', 'b'], ['A', 'B'], [40.7, 40.7])


def test_month_window_crosses_years():
    assert month_window(202602, 4) == [202511, 202512, 202601, 202602]


def test_arrivals_count_trip_ends_by_end_hour():
    con = duckdb.connect()
    days = [day for day in range(1, 32) if dt.date(2026, 7, day).weekday() < 5]
    # a -> b at 08:50 every weekday, arriving 09:00; b -> a once a day so b has a place.
    rows = [('r', f'2026-07-{d:02d} 08:50:00', f'2026-07-{d:02d} 09:00:00', 'a', 'A', 'b', 40.70, -74.0, 40.7162, -74.0,
             'member', 'nyc', 2026, 7) for d in days]
    rows += [('r', f'2026-07-{d:02d} 18:00:00', f'2026-07-{d:02d} 18:10:00', 'b', 'B', 'a', 40.7162, -74.0, 40.70, -74.0,
              'member', 'nyc', 2026, 7) for d in days]
    trips(con, rows)
    model, _, _ = build(con, months=1)
    assert model['arrivals']['b'][9] == 100 and model['arrivals']['b'][8] == 0
    assert model['stations']['b'][18] == 100


def test_weather_table_finds_fewer_trips_in_rain(monkeypatch):
    monkeypatch.setattr(model_module, 'WEATHER_MIN_EXPECTED', 0)
    monkeypatch.setattr(model_module, 'WEATHER_MIN_HOURS', 1)
    con = duckdb.connect()
    weekdays = [d for d in range(1, 32) if dt.date(2026, 7, d).weekday() < 5]
    rainy = set(weekdays[:8])
    # Four 17:00 departures on dry weekdays, two when it rains.
    rows = [('r', f'2026-07-{d:02d} 17:{m:02d}:00', None, 'a', 'A', 'b', 40.70, -74.0, 40.7162, -74.0, 'member', 'nyc', 2026, 7)
            for d in weekdays for m in ((5, 35) if d in rainy else (5, 20, 35, 50))]
    trips(con, rows)
    con.execute("UPDATE trips SET ended_at = started_at + INTERVAL 10 MINUTE")

    def weather(first, last):
        return [(f'2026-07-{d:02d}T{h:02d}:00', 22.0, 3.0 if d in rainy and h == 17 else 0.0, 0.0)
                for d in range(1, 32) for h in range(24)]
    model, _, _ = build(con, months=1, weather=weather)
    table = model['weather']
    assert table['by_sky']['heavy rain'] < table['by_sky']['dry']
    assert abs(table['by_sky']['heavy rain'] / table['by_sky']['dry'] - 0.5) < 0.01


def test_a_build_never_replaces_the_served_model(tmp_path, monkeypatch, capsys):
    served, candidate, page = (tmp_path / name for name in ('wait_model.json', 'wait_model.v2.json', 'explore.json'))
    served.write_text('"v1"')
    page.write_text('"page"')
    monkeypatch.setattr(model_module, 'MODEL_PATH', served)
    monkeypatch.setattr(model_module, 'EXPLORE_PATH', page)
    monkeypatch.setattr(model_module, 'CANDIDATE_PATH', candidate)
    built = {'schema_version': 2, 'window': ['2026-07', '2026-07'], 'ride_mps': 3, 'month_factor': [1] * 12,
             'stations': {}, 'arrivals': {}, 'eval_summary': {}}
    monkeypatch.setattr(model_module, 'build', lambda *args, **kwargs: (built, {}, None))
    duckdb.connect(str(tmp_path / 'bikes.duckdb')).close()

    main(['--data-dir', str(tmp_path)])
    assert json.loads(candidate.read_text()) == built
    assert (served.read_text(), page.read_text()) == ('"v1"', '"page"')

    for argv, reason in ((['--out', str(served)], 'not evaluated'),
                         (['--explore-out', str(served)], 'cannot replace a wait model'),
                         (['--explore-out', str(candidate)], 'cannot replace a wait model')):
        with pytest.raises(SystemExit):
            main(['--data-dir', str(tmp_path), *argv])
        assert reason in capsys.readouterr().err and served.read_text() == '"v1"'


def scored(**calibrated):
    support = {'n': 900, 'recommendations': 120, 'go': 80}
    deployed = {**support, 'brier': 0.05, 'false_go': 0.04, 'failed_arrival': 0.1}
    return {'models': {'v1_deployed': {'overall': deployed},
                       'calibrated': {'overall': {**deployed, 'brier': 0.04, **calibrated}}}}


CANDIDATE = {
    'schema_version': 2, 'window': ['2025-11', '2026-10'], 'ride_mps': 2.9, 'month_factor': [1.0] * 12,
    'ebike_share': 0.7, 'stations': {'a': [120] * 48, 'b': [0] * 47 + [60]},
    'arrivals': {'a': [110] * 48, 'b': [0] * 48}, 'calibration': {},
    'profiles': {'a': {'stations': [1.2] * 72, 'arrivals': [1.1] * 72, 'ebike_share': 0.6}},
    'priors': {'system': {'stations': [1.0] * 72, 'arrivals': [0.9] * 72}},
    'eval_summary': scored(),
}
WEATHER = {'by_sky': {'dry': 1.07, 'rain': 0.43, 'snow': 0.36}, 'by_sky_heat': {'dry|below 0C': 0.8}, 'after_snow': 0.6}


def system(**change):
    return {'priors': {'system': {**CANDIDATE['priors']['system'], **change}}}


def curve(**change):
    return {'calibration': {'pooled': {'a': 0.9, 'b': -0.1, 'n': 500, 'needs': ['bike', 'dock'], **change}}}


@pytest.mark.parametrize('extra', [
    {}, {'weather': {}, 'profile_weather': {}}, {'weather': WEATHER, 'profile_weather': {**WEATHER, 'after_snow': None}},
    curve(), system(ebike_share=0.6), {'trend_weights': {'pressure': -0.1}},
])
def test_an_evaluated_candidate_is_promoted(tmp_path, monkeypatch, extra):
    served, candidate = tmp_path / 'wait_model.json', tmp_path / 'candidate.json'
    monkeypatch.setattr(model_module, 'MODEL_PATH', served)
    candidate.write_text(json.dumps({**CANDIDATE, **extra}))
    main(['--promote', str(candidate)])
    assert json.loads(served.read_text()) == {**CANDIDATE, **extra}


def test_the_smoke_check_covers_an_unseen_station_and_live_weather(monkeypatch):
    seen = []

    def availability(model, dock, need, now, horizons):
        seen.append((dock.short_name in model['stations'], len(set(model.get('live_factors', {}).values()))))
        return {}
    monkeypatch.setattr(forecast, 'availability', availability)
    model_module.smoke_check({**CANDIDATE, 'weather': WEATHER})
    assert {known for known, _ in seen} == {True, False}
    assert {known for known, factors in seen if factors > 2} == {True, False}


@pytest.mark.parametrize('change, reason', [
    ({'schema_version': 1}, 'schema_version'),
    ({'stations': {}, 'arrivals': {}}, 'at least one'),
    ({'arrivals': {'a': [1] * 48}}, 'same stations'),
    ({'stations': {'a': [1] * 47, 'b': [1] * 48}}, 'a needs 48'),
    ({'arrivals': {'a': [1] * 48, 'b': [math.nan] * 48}}, 'b needs 48'),
    ({'arrivals': {'a': [1] * 48, 'b': [-1] * 48}}, 'b needs 48'),
    ({'profiles': {'a': {'stations': [math.inf] * 72, 'arrivals': [1] * 72}}}, 'a needs 72'),
    ({'ebike_share': 1.5}, 'ebike_share'),
    ({'ride_mps': 0}, 'ride_mps'),
    ({'ride_mps': math.inf}, 'ride_mps'),
    ({'month_factor': [1.0] * 11}, 'month_factor'),
    ({'month_factor': [1.0] * 11 + [0]}, 'month_factor'),
    ({'eval_summary': {}}, 'no backtest results'),
    ({'eval_summary': {'models': {'calibrated': {'overall': {'brier': 0.01}}}}}, 'no usable'),
    ({'eval_summary': scored(brier=math.nan)}, 'no usable brier'),
    ({'eval_summary': scored(false_go=None)}, 'no usable false_go'),
    ({'eval_summary': scored(n=0)}, 'no usable n'),
    ({'eval_summary': scored(recommendations=0)}, 'no usable recommendations'),
    ({'eval_summary': scored(brier=0.06)}, 'worse than v1 on brier'),
    ({'eval_summary': scored(false_go=0.05)}, 'worse than v1 on false_go'),
    ({'eval_summary': scored(failed_arrival=0.2)}, 'worse than v1 on failed_arrival'),
    ({'schema_version': 3}, 'schema_version'),
    ({'priors': {}}, 'priors.system is missing'),
    (system(stations=[1.0]), 'priors.system stations needs 72'),
    (system(arrivals=[1.0] * 71 + [math.nan]), 'priors.system arrivals needs 72'),
    (system(arrivals=[1.0] * 71 + [-1]), 'priors.system arrivals needs 72'),
    (system(ebike_share=1.2), 'priors.system ebike_share'),
    ({'weather': {'by_sky_heat': {}}}, 'weather by_sky needs'),
    ({'profile_weather': {'by_sky': {}}}, 'profile_weather by_sky_heat needs'),
    ({'weather': {**WEATHER, 'by_sky': {'dry': 1, 'rain': -0.4}}}, 'weather by_sky needs'),
    ({'profile_weather': {**WEATHER, 'by_sky_heat': {'dry|30C+': math.nan}}}, 'profile_weather by_sky_heat needs'),
    ({'weather': {**WEATHER, 'after_snow': 0}}, 'after_snow'),
    (curve(a=-0.9), 'calibration needs a finite slope'),
    (curve(b=math.inf), 'calibration needs a finite slope'),
    (curve(needs=None), 'calibration needs must list'),
    ({'calibration': {'version': 2, 'isotonic': []}}, 'pooled curve'),
    ({'trend_weights': {'pressure': math.nan}}, 'trend_weights'),
])
def test_a_bad_candidate_is_refused(tmp_path, monkeypatch, capsys, change, reason):
    served, candidate = tmp_path / 'wait_model.json', tmp_path / 'candidate.json'
    served.write_text('"v1"')
    monkeypatch.setattr(model_module, 'MODEL_PATH', served)
    candidate.write_text(json.dumps({**CANDIDATE, **change}))
    with pytest.raises(SystemExit):
        main(['--promote', str(candidate)])
    assert reason in capsys.readouterr().err and served.read_text() == '"v1"'
