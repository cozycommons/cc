from dataclasses import replace
from datetime import date, datetime, timedelta
import json
import math

import duckdb
import pytest

from bikes import calibration
from bikes.features import NEW_YORK, advance, calendar_group, holiday, interpolate, multiplier, recency, snow_history
from bikes.forecast import availability, chance, coupled, propagate, rate, refill
from bikes.gbfs import SnapshotHistory
from bikes.model import adjusted_exposure, build, explore
from bikes.plan import plan, plan_message
from bikes.wait import Dock, decide, load_model, nearby, options_at

NOW = datetime(2026, 7, 15, 12, tzinfo=NEW_YORK)
HERE = Dock('a', 'A', 40.75, -73.99, 4, True)
END = Dock('b', 'B', 40.777, -73.97, 1, True, bikes=4)
EMPTY = {'ride_mps': 3, 'month_factor': [1] * 12, 'stations': {}, 'arrivals': {}}
MODEL = {**EMPTY, 'ebike_share': 0.5, 'stations': {'a': [600] * 48}, 'arrivals': {'a': [600] * 48}}


@pytest.mark.parametrize('need', ['bike', 'dock', 'ebike'])
def test_no_refill_estimate(need):
    dock = replace(HERE, docks=0, bikes=3) if need == 'dock' else HERE
    for response in (nearby(EMPTY, [dock], dock.lat, dock.lng, NOW, need),
                     options_at(EMPTY, [dock], dock, NOW, need)):
        assert response['best']['wait_min'] is None
        assert response['message'] and 'None' not in response['message']


def test_low_odds_and_silent_docks():
    leg = {'need': 'bike', 'station': 'a', 'walk_min': 1, 'chance': 0.2}
    text = plan_message({'start': leg, 'end': leg, 'ride_min': 1, 'expected_min': 10}, 30)
    assert text.count('about 2 in 10') == 2
    silent = replace(HERE, reported=int(NOW.timestamp()) - 901)
    fresh = replace(END, lat=HERE.lat + 0.002, lng=HERE.lng)
    assert decide(MODEL, [silent], HERE.lat, HERE.lng, NOW)['decision'] == 'unknown'
    assert decide(MODEL, [silent, fresh], HERE.lat, HERE.lng, NOW)['decision'] == 'ride'
    assert decide(MODEL, [silent, replace(fresh, docks=0)], fresh.lat, fresh.lng, NOW)['alternative'] is None
    assert not replace(silent, reported=silent.reported + 1).stale(NOW)


def test_delay_can_move_destination_past_horizon():
    depart = NOW + timedelta(minutes=40)
    result = plan(MODEL, [HERE, END], (HERE.lat, HERE.lng), (END.lat, END.lng), NOW, depart, True)
    best = result['best']
    assert best['ride_min'] < 20
    assert best['end']['chance'] is None
    assert best['expected_min'] >= best['minutes'] + 30


def test_cyclic_time_and_elapsed_snow():
    assert holiday(date(2021, 12, 31)) == 'New Year’s Day'
    assert [calendar_group(date(2026, 7, d)) for d in (9, 10, 11, 3)] == [0, 1, 2, 2]
    assert recency(90) == 0.5
    midnight = NOW.replace(hour=0)
    slots = list(range(72))
    assert interpolate(slots, midnight) == 0
    assert abs(interpolate(slots, midnight) - interpolate(slots, midnight - timedelta(seconds=1))) < 0.1
    for hour in range(24):
        values = [interpolate(slots, advance(midnight, 60 * hour + m)) for m in (0, 30, 60)]
        assert min(values) >= 0
        assert (values[0] + 4 * values[1] + values[2]) / 6 == pytest.approx(slots[hour])
    spring = datetime(2026, 3, 8, 1, 45, tzinfo=NEW_YORK)
    assert advance(spring, 30).hour == 3
    hours = {'2026-03-07T01': (0, 0, 4), '2026-03-10T02': (5, 0, 0), '2026-03-10T03': (5, 0, 0)}
    assert list(dict(snow_history(hours)).values()) == [0, 4, 0]


def test_weather_continuity_and_fallback():
    model = {'schema_version': 2, 'weather': {'by_sky': {'dry': 1, 'rain': 0.4, 'drizzle': 0.8},
                                             'by_sky_heat': {'dry|0-10C': 0.7}}}
    assert multiplier(model, None, 1, 0, 0) == 1
    assert 0.4 < multiplier(model, 12, 0.5, 0, 0) < 0.8
    assert abs(multiplier(model, 9.99, 0, 0, 0) - multiplier(model, 10, 0, 0, 0)) < 0.001


def test_coupled_chain_and_hazard():
    rows, p, _ = coupled(2, 0.7, 2, 0, 14.4)
    p = propagate(p, 80, 0.1, 0.08, 0.7, rows)
    assert sum(p) == pytest.approx(1) and min(p) >= 0 and p[-1] == 0
    totals = propagate([0, 0, 1], 80, 0.1, 0.08, 1, None)
    assert [p[0], sum(p[1:3]), sum(p[3:])] == pytest.approx(totals)
    full = replace(HERE, bikes=2, docks=0)
    no_exits = {**MODEL, 'stations': {}}
    assert chance(no_exits, full, 'ebike', NOW, 60) == 0
    assert refill(no_exits, 'a', 'ebike', NOW, full)['expected'] is None
    assert 0 < chance(MODEL, full, 'ebike', NOW, 60) <= chance(MODEL, full, 'bike', NOW, 60)
    with_e = replace(full, ebikes=1)
    assert chance(MODEL, with_e, 'ebike', NOW, 15) <= chance(MODEL, with_e, 'bike', NOW, 15)
    summary = refill(MODEL, 'a', 'bike', NOW)
    assert summary['expected'] == pytest.approx(10)
    assert summary['p90'] == pytest.approx(math.log(10) * 10)
    assert summary['cdf'][15] > chance(MODEL, HERE, 'bike', NOW, 15)
    rainy = {**MODEL, 'live_factors': {'2026-07-15T13': 0.5}}
    assert refill(rainy, 'a', 'bike', NOW.replace(minute=55))['expected'] == pytest.approx(10 + 10 * math.exp(-0.5))


def test_snapshot_trend_is_bounded():
    history = SnapshotHistory()
    for minute in range(40):
        a, b = history.update(minute * 60, [replace(HERE, bikes=minute, docks=40-minute),
                                            replace(HERE, short_name='b', docks_disabled=1)])
    assert (a.delta_5m, a.delta_15m, a.pressure, b.disabled_share) == (5, 15, -1, 0.2)
    assert len(history.snapshots) == 31
    assert chance(MODEL, b, 'bike', NOW, 5) == 0
    recent = replace(HERE, reported=int(NOW.timestamp()) - 200)
    assert chance(MODEL, recent, 'bike', NOW, 5) > chance(MODEL, HERE, 'bike', NOW, 5)


def test_calibration_ties_and_shrinkage():
    rows = [('bike', 10, 0, p, y) for p, y in [(0.1, 1), (0.1, 0), (0.5, 0), (0.8, 1)]] * 20
    table = json.loads(json.dumps(calibration.fit(rows)))
    assert calibration.fit(rows[:5]) == {}
    assert calibration.calibrate(table, 'dock', 10, 0, 0.1) == 0.1
    assert calibration.calibrate(table, 'bike', 5, 1, 0.1) > 0.1
    values = [calibration.calibrate(table, 'bike', 10, 0, i / 100) for i in range(101)]
    assert values == sorted(values) and 0 <= min(values) <= max(values) <= 1


def test_artifacts_and_cold_start():
    legacy = load_model()
    station = next(iter(legacy['stations']))
    assert len(legacy['stations'][station]) == 48
    assert rate(legacy, 'stations', station, NOW) >= 0
    with duckdb.connect(config={'threads': 2}) as con:
        con.execute("""CREATE TABLE trips AS SELECT i AS ride_id, 'nyc' AS system, 2026 AS year, 7 AS month,
          TIMESTAMP '2026-07-01 12:00' + to_days(i::INTEGER) AS started_at,
          started_at + INTERVAL 4 MINUTE AS ended_at, if(i=30, 'a','b') AS start_station_id,
          start_station_id AS start_station_name, 'b' AS end_station_id, 40.74 AS start_lat,
          -73.98 AS start_lng, 40.75 AS end_lat, -73.97 AS end_lng,
          if(i=30,'classic_bike','electric_bike') AS rideable_type FROM range(31) t(i)""")
        trained, places, monthly = build(con, 1, capacities={'a': 10, 'b': 11})
    trained = json.loads(json.dumps(trained))
    assert trained['schema_version'] == 2 and len(trained['source_digest']) == 64
    a = trained['profiles']['a']
    assert a['fallback'] == 'peers' and a['exposure'] == [0, 1, 0]
    assert 0 < a['ebike_share'] < trained['profiles']['b']['ebike_share']
    assert all(rate(trained, 'stations', s, NOW, hourly_mean=True) > 0 for s in ('a', 'new'))
    assert all(len(row) == 48 for row in explore(trained, places, monthly)['stations']['rates'])


@pytest.mark.parametrize('share', [0.0, 0.4, 1.0])
def test_electric_capacity_and_departure_mix(share):
    model = {**MODEL, 'schema_version': 2, 'ebike_share': share}
    for initial in (HERE, replace(HERE, docks=0, bikes=4, ebikes=2)):
        odds = availability(model, initial, 'ebike', NOW, [5, 15, 30, 60])
        for h, p in odds.items():
            assert 0 <= p <= chance(model, initial, 'bike', NOW, h) + 1e-9
            assert p == pytest.approx(chance(model, initial, 'ebike', NOW, h), abs=1e-8)
    one = replace(HERE, docks=0, bikes=1, ebikes=1)
    # For one space, any departure empties it. A return is electric with probability share.
    expected = share * (1 - math.exp(-2)) / 2 + (1 - share) * math.exp(-1)
    expected += share * math.exp(-2)
    assert chance(model, one, 'ebike', NOW, 10) == pytest.approx(expected)
    assert len(coupled(10000, share, 5000, 2, 1)[0]) < 2000


def test_pooled_calibration_validation_guard():
    rows = [('bike', 10, 0, 0.1, i % 2) for i in range(200)]
    assert calibration.fit(rows, validation=rows)
    assert calibration.fit(rows, validation=[('bike', 5, 0, 0.1, i % 10 == 0) for i in range(200)]) == {}
    assert calibration.fit(rows, validation=[]) == {}


def test_new_station_borrows_shape_without_inheriting_volume():
    with duckdb.connect(config={'threads': 2}) as con:
        con.execute("""CREATE TABLE trips AS SELECT i AS ride_id, 'nyc' AS system, 2026 AS year, 7 AS month,
          TIMESTAMP '2026-07-01 12:00' + to_days(d::INTEGER) AS started_at,
          started_at + INTERVAL 4 MINUTE AS ended_at, if(i=0, 'a','b') AS start_station_id,
          start_station_id AS start_station_name, start_station_id AS end_station_id, 40.74 AS start_lat,
          -73.98 AS start_lng, 40.75 AS end_lat, -73.97 AS end_lng,
          'classic_bike' AS rideable_type FROM range(31) t(d), range(21) u(i) WHERE i>0 OR d>=29""")
        trained, _, _ = build(con, 1)
    a = trained['profiles']['a']
    assert a['peers'] == ['b'] and a['trips'] == 2
    assert 0 < a['stations'][60] < 2


def test_hourly_exposure_tracks_weather_month_and_station_age():
    model = {**MODEL, 'schema_version': 2, 'month_factor': [2] * 12,
             'weather': {'by_sky': {'rain': 0.25}, 'by_sky_heat': {}}}
    yesterday = NOW.date() - timedelta(days=1)
    days = [(NOW.date(), 1), (yesterday, 0.5)]
    result = adjusted_exposure(model, days, [('2026-07-15T12', 20, 1, 0)])
    assert result[NOW.date()][12:14] == [0.5, 2]
    assert result[yesterday][12:14] == [1.5, 3]


def test_closed_reverse_flow_cannot_refill():
    empty = replace(HERE, returning=False)
    full = replace(HERE, renting=False, bikes=4, docks=0)
    for dock, need in [(empty, 'bike'), (empty, 'ebike'), (full, 'dock')]:
        assert refill(MODEL, 'a', need, NOW, dock)['expected'] is None
        assert chance(MODEL, dock, need, NOW, 10) == 0
    assert decide(MODEL, [full], HERE.lat, HERE.lng, NOW)['decision'] == 'unknown'
