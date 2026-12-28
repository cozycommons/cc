from dataclasses import replace
from datetime import date, datetime, timedelta
import json
import math

import duckdb
import pytest

from bikes import calibration, forecast
from bikes.backtest import incumbent
from bikes.features import NEW_YORK, advance, calendar_group, holiday, interpolate, multiplier, recency, snow_history
from bikes.forecast import availability, chance, coupled, propagate, rate, refill
from bikes.gbfs import SnapshotHistory
from bikes.model import adjusted_exposure, build, check_tables, explore
from bikes.plan import dock_time, plan, plan_message
from bikes.wait import Dock, decide, load_model, nearby, options_at

NOW = datetime(2026, 7, 15, 12, tzinfo=NEW_YORK)
HERE = Dock('a', 'A', 40.75, -73.99, 4, True)
END = Dock('b', 'B', 40.777, -73.97, 1, True, bikes=4)
EMPTY = {'ride_mps': 3, 'month_factor': [1] * 12, 'stations': {}, 'arrivals': {}}
MODEL = {**EMPTY, 'ebike_share': 0.5, 'stations': {'a': [600] * 48}, 'arrivals': {'a': [600] * 48}}
V2 = {**MODEL, 'schema_version': 2}
# The first v1 artifact's numbers for a busy, a small and a quiet station, frozen: v1 keeps these answers
# whatever wait_model.json becomes.
LEGACY = {
    'ride_mps': 3.1, 'ebike_share': 0.724,
    'month_factor': [0.469, 0.361, 0.76, 1.029, 1.21, 1.434, 1.289, 1.353, 1.328, 1.314, 0.912, 0.541],
    'stations': {
        '6492.08': [
            255, 118, 65, 32, 26, 230, 994, 1753, 2846, 2201, 1434, 1573, 1989, 2091, 2232, 2587, 4662, 9473,
            4362, 2125, 1243, 856, 713, 498, 454, 267, 142, 96, 63, 56, 134, 248, 486, 789, 1098, 1351, 1667,
            1657, 1678, 1571, 1517, 1536, 1314, 1112, 911, 730, 612, 495],
        '6779.04': [
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 500, 900, 700, 900, 0, 100, 300, 100, 0, 100, 0, 100, 0,
            0, 0, 0, 0, 0, 200, 200, 800, 800, 300, 600, 1100, 400, 300, 200, 300, 400, 500, 400, 500, 300],
        '3148.08': [
            14, 8, 2, 3, 49, 3, 14, 50, 80, 65, 45, 46, 57, 49, 60, 63, 72, 68, 71, 52, 41, 35, 25, 34, 29, 25,
            7, 4, 6, 7, 20, 28, 29, 50, 65, 71, 70, 102, 110, 73, 79, 71, 86, 53, 29, 41, 22, 30],
    },
    'arrivals': {
        '6492.08': [
            201, 88, 42, 42, 107, 269, 865, 2915, 7969, 6130, 2597, 1853, 2000, 1963, 1909, 2287, 2646, 3380,
            2655, 1783, 1160, 811, 667, 477, 369, 248, 166, 124, 108, 133, 273, 529, 573, 958, 1216, 1472, 1530,
            1392, 1531, 1436, 1450, 1478, 1221, 1059, 757, 573, 511, 425],
        '6779.04': [
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 600, 400, 800, 300, 900, 100, 200, 200, 100, 100, 0, 100, 0,
            0, 0, 0, 0, 0, 0, 400, 400, 600, 700, 500, 1100, 400, 200, 300, 400, 600, 400, 300, 500, 100, 300],
        '3148.08': [
            21, 11, 3, 2, 2, 6, 13, 21, 65, 45, 29, 43, 39, 43, 47, 49, 76, 97, 110, 76, 80, 50, 48, 39, 70, 30,
            16, 23, 10, 3, 7, 7, 27, 24, 46, 49, 61, 53, 81, 97, 87, 85, 80, 84, 62, 51, 48, 49],
    },
}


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


@pytest.mark.parametrize('model', [MODEL, V2])
def test_delay_keeps_destination_within_horizon(model):
    # No refills at all: the likely wait at the start is an hour, but the end keeps its odds.
    model = {**model, 'arrivals': {}}
    full = replace(END, docks=0, bikes=5)
    for lead in (0, 40):
        result = plan(model, [HERE, full], (HERE.lat, HERE.lng), (END.lat, END.lng), NOW,
                      NOW + timedelta(minutes=lead), True)
        best = result['best']
        assert best['ride_min'] < 20 and best['start']['chance'] == 0
        assert best['end']['chance'] == 0
        assert best['expected_min'] == best['minutes'] + 120
    assert [dock_time(*pair) for pair in ((10, 400), (50, 400), (70, 400), (20, 5))] == [40, 60, 70, 25]


@pytest.mark.parametrize('model', [MODEL, V2])
def test_overnight_trip_past_the_live_hour_is_planned_on_timing(model):
    # One bike back every 20 hours at 3 AM: v1 waits run to hundreds of minutes.
    quiet = {**model, 'stations': {s: [5] * 48 for s in 'ab'}, 'arrivals': {s: [5] * 48 for s in 'ab'}}
    now = NOW.replace(hour=2)
    for lead in (61, 90, 360):
        best = plan(quiet, [HERE, END], (HERE.lat, HERE.lng), (END.lat, END.lng), now,
                    now + timedelta(minutes=lead), True)['best']
        assert best['start']['chance'] is None and best['end']['chance'] is None
        assert best['expected_min'] == best['minutes'] < 30
    # Within the hour at the start but not at the end: only the end is unknown.
    stocked = replace(HERE, bikes=4)
    best = plan(quiet, [stocked, END], (HERE.lat, HERE.lng), (END.lat, END.lng), now,
                now + timedelta(minutes=55), True)['best']
    assert best['start']['chance'] > 0.9 and best['end']['chance'] is None
    assert best['expected_min'] < best['minutes'] + 20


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
    rows, p, _ = coupled(2, 0.7, 2, 0, 8, 6.4)
    p = propagate(p, 80, 0.1, 0.08, 0.7, rows)
    assert sum(p) == pytest.approx(1) and min(p) >= 0 and p[-1] == 0
    totals = propagate([0, 0, 1], 80, 0.1, 0.08, 1, None)
    assert [p[0], sum(p[1:3]), sum(p[3:])] == pytest.approx(totals)
    full = replace(HERE, bikes=2, docks=0)
    no_exits = {**V2, 'stations': {}}
    assert chance(no_exits, full, 'ebike', NOW, 60) == 0
    assert refill(no_exits, 'a', 'ebike', NOW, full)['expected'] is None
    assert 0 < chance(V2, full, 'ebike', NOW, 60) <= chance(V2, full, 'bike', NOW, 60)
    with_e = replace(full, ebikes=1)
    assert chance(V2, with_e, 'ebike', NOW, 15) <= chance(V2, with_e, 'bike', NOW, 15)
    summary = refill(MODEL, 'a', 'bike', NOW)
    assert summary['expected'] == pytest.approx(10)
    assert summary['p90'] == pytest.approx(math.log(10) * 10)
    assert summary['cdf'][15] > chance(MODEL, HERE, 'bike', NOW, 15)
    rainy = {**V2, 'live_factors': {'2026-07-15T13': 0.5}}
    # Half the returns from 13:00; past the hour, at the hour's average of 3.25 returns.
    expected = 10 + 10 * math.exp(-0.5) + (60 / 3.25 - 20) * math.exp(-3.25)
    assert refill(rainy, 'a', 'bike', NOW.replace(minute=55))['expected'] == pytest.approx(expected)


def test_snapshot_trend_is_bounded():
    history = SnapshotHistory()
    for minute in range(40):
        a, b = history.update(minute * 60, [replace(HERE, bikes=minute, docks=40-minute),
                                            replace(HERE, short_name='b', docks_disabled=1)])
    assert (a.delta_5m, a.delta_15m, a.pressure, b.disabled_share) == (5, 15, -1, 0.2)
    assert len(history.snapshots) == 31
    assert chance(MODEL, b, 'bike', NOW, 5) == 0
    recent = replace(HERE, reported=int(NOW.timestamp()) - 200)
    assert chance(V2, recent, 'bike', NOW, 5) > chance(V2, HERE, 'bike', NOW, 5)


def test_calibration_ties_and_shrinkage():
    rows = [('bike', 10, 0, p, y) for p, y in [(0.1, 1), (0.1, 0), (0.5, 0), (0.8, 1)]] * 20
    table = json.loads(json.dumps(calibration.fit(rows)))
    assert calibration.fit(rows[:5]) == {}
    assert calibration.calibrate(table, 'dock', 10, 0, 0.1) == 0.1
    assert calibration.calibrate(table, 'bike', 5, 1, 0.1) > 0.1
    values = [calibration.calibrate(table, 'bike', 10, 0, i / 100) for i in range(101)]
    assert values == sorted(values) and 0 <= min(values) <= max(values) <= 1


def test_artifacts_and_cold_start():
    served = load_model()
    station = next(iter(served['stations']))
    assert len(served['stations'][station]) == 48
    assert rate(served, 'stations', station, NOW) >= 0
    with duckdb.connect(config={'threads': 2}) as con:
        con.execute("""CREATE TABLE trips AS SELECT i AS ride_id, 'nyc' AS system, 2026 AS year, 7 AS month,
          TIMESTAMP '2026-07-01 12:00' + to_days(i::INTEGER) AS started_at,
          started_at + INTERVAL 4 MINUTE AS ended_at, if(i=30, 'a','b') AS start_station_id,
          start_station_id AS start_station_name, 'b' AS end_station_id, 40.74 AS start_lat,
          -73.98 AS start_lng, 40.75 AS end_lat, -73.97 AS end_lng,
          if(i=30,'classic_bike','electric_bike') AS rideable_type FROM range(31) t(i)""")
        trained, places, monthly = build(con, 1, capacities={'a': 10, 'b': 11})
    trained = json.loads(json.dumps(trained))
    check_tables(trained)
    assert trained['schema_version'] == 2 and len(trained['source_digest']) == 64
    a = trained['profiles']['a']
    assert a['fallback'] == 'peers' and a['exposure'] == [0, 1, 0]
    assert 0 < a['ebike_share'] < trained['profiles']['b']['ebike_share']
    assert all(rate(trained, 'stations', s, NOW, hourly_mean=True) > 0 for s in ('a', 'new'))
    assert all(len(row) == 48 for row in explore(trained, places, monthly)['stations']['rates'])


@pytest.mark.parametrize('share', [0.0, 0.4, 1.0])
def test_electric_capacity_and_departure_mix(share):
    model = {**V2, 'ebike_share': share}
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
    assert len(coupled(10000, share, 5000, 2, 0.5, 0.5)[0]) < 2000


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


LIVE = replace(HERE, bikes=5, docks=9, ebikes=2, delta_5m=4, delta_15m=-9, pressure=1.0, reported=int(NOW.timestamp()) - 200)


def test_v1_artifact_keeps_its_original_odds():
    legacy = LEGACY
    for station in ('6492.08', '3148.08'):
        for minute in (0, 40):
            now = NOW.replace(hour=17, minute=minute)
            dock = replace(LIVE, short_name=station, reported=int(now.timestamp()) - 200)
            for need in ('bike', 'ebike', 'dock'):
                expected = incumbent(legacy, dock, need, now)
                assert availability(legacy, dock, need, now, list(expected)) == pytest.approx(expected, abs=1e-6)
    # Neither the live trend nor weights smuggled into a v1 artifact move it.
    calm = replace(LIVE, delta_5m=None, delta_15m=None, pressure=0.0)
    for model in (MODEL, {**MODEL, 'trend_weights': {'pressure': 0.3}}):
        for need in ('bike', 'ebike', 'dock'):
            assert chance(model, LIVE, need, NOW, 15) == chance(model, calm, need, NOW, 15)
            assert refill(model, 'a', need, NOW, LIVE) == refill(model, 'a', need, NOW, calm)


def test_trend_is_off_until_fitted_and_decays_alike_at_every_horizon():
    calm = replace(LIVE, delta_5m=None, delta_15m=None, pressure=0.0)
    assert chance(V2, LIVE, 'bike', NOW, 15) == chance(V2, calm, 'bike', NOW, 15)
    fitted = {**V2, 'trend_weights': {'delta_5m': 0.09, 'pressure': 0.1}}
    assert chance(fitted, LIVE, 'bike', NOW, 15) > chance(V2, LIVE, 'bike', NOW, 15)
    now = NOW.replace(minute=52, second=13)
    dock = replace(LIVE, reported=int(now.timestamp()) - 200)
    for need in ('bike', 'ebike', 'dock'):
        joint = availability(fitted, dock, need, now, [3, 5, 12, 30, 60])
        for minutes, p in joint.items():
            assert p == pytest.approx(chance(fitted, dock, need, now, minutes), abs=1e-6)


BUSY_EBIKES = [(60, bikes, ebikes, share, up, down) for share in (0.2, 0.72)
               for bikes, ebikes, up, down in ((10, 4, 20, 40), (3, 1, 30, 40), (55, 1, 30, 20))]
# Few e-bikes left where riders strongly prefer them, a full crowd draining, and one nobody takes.
BUSY_EBIKES += [(60, 40, 1, 0.9, 20, 80), (60, 20, 1, 0.9, 20, 80), (60, 20, 1, 0.9, 40, 80), (30, 15, 0, 0.97, 60, 41),
                (60, 40, 1, 0.97, 36, 66), (79, 39, 19, 0.9, 39, 73), (60, 15, 7, 0.0, 15, 31)]


@pytest.mark.parametrize('capacity, bikes, ebikes, share, up, down', BUSY_EBIKES)
def test_large_station_shortcut_tracks_the_exact_chain(monkeypatch, capacity, bikes, ebikes, share, up, down):
    model = {**V2, 'ebike_share': share, 'stations': {'a': [down * 100] * 48}, 'arrivals': {'a': [up * 100] * 48}}
    dock = replace(HERE, bikes=bikes, ebikes=ebikes, docks=capacity - bikes)
    horizons = [5, 15, 30, 60]
    odds = availability(model, dock, 'ebike', NOW, horizons)
    for minutes, p in odds.items():
        assert p == pytest.approx(chance(model, dock, 'ebike', NOW, minutes), abs=1e-4)
        assert p <= chance(model, dock, 'bike', NOW, minutes) + 1e-3
    monkeypatch.setattr(forecast, 'MAX_WORK', 0)
    shortcut = availability(model, dock, 'ebike', NOW, horizons)
    monkeypatch.setattr(forecast, 'MAX_WORK', math.inf)
    monkeypatch.setattr(forecast, 'crowded_absence', None)
    exact = availability(model, dock, 'ebike', NOW, horizons)
    assert odds == pytest.approx(exact, abs=0.005) and shortcut == pytest.approx(exact, abs=0.005)


@pytest.mark.parametrize('returning', [True, False])
def test_large_station_shortcut_follows_changing_rates(monkeypatch, returning):
    slots = {'stations': [2000] * 48, 'arrivals': [6000] * 48}
    slots['stations'][13], slots['arrivals'][13] = 7000, 500
    model = {**V2, 'ebike_share': 0.9, **{key: {'a': row} for key, row in slots.items()}}
    dock = replace(HERE, bikes=30, ebikes=2, docks=30, returning=returning)
    now = NOW.replace(minute=25)
    monkeypatch.setattr(forecast, 'MAX_WORK', 0)
    shortcut = availability(model, dock, 'ebike', now, [5, 15, 30, 60])
    monkeypatch.setattr(forecast, 'MAX_WORK', math.inf)
    assert shortcut == pytest.approx(availability(model, dock, 'ebike', now, [5, 15, 30, 60]), abs=0.005)


def legacy_chance(model, dock, need, start, minutes):
    """The forecast that shipped with v1, written out on its own: main's bikes/forecast.py before v2."""
    share = model.get('ebike_share', 0.0) if need == 'ebike' else 1.0
    capacity = dock.bikes + dock.docks
    p = [0.0] * (capacity + 1)
    p[min(dock.ebikes if need == 'ebike' else dock.bikes, capacity)] = 1.0
    for tick in range(round(minutes * 6)):
        when = start + timedelta(seconds=10 * tick)
        up, down = (min(rate(model, key, dock.short_name, when) * share / 360, 0.5) for key in ('arrivals', 'stations'))
        q = [0.0] * (capacity + 1)
        for k, mass in enumerate(p):
            gain, loss = up if k < capacity else 0.0, down if k else 0.0
            q[k] += mass * (1 - gain - loss)
            if gain:
                q[k + 1] += mass * gain
            if loss:
                q[k - 1] += mass * loss
        p = q
    return 1 - p[-1 if need == 'dock' else 0]


def test_v1_odds_match_the_legacy_tick_grid():
    legacy = LEGACY
    june = datetime(2026, 6, 17, 17, tzinfo=NEW_YORK)
    one = Dock('6492.08', 'A', 40.75, -73.99, 20, True, bikes=1)
    # A 6-second walk rounds up to one whole tick, which is what v1 was validated on.
    assert chance(legacy, one, 'bike', june, 0.1) == pytest.approx(0.623, abs=0.001)
    docks = [one, replace(one, bikes=6, ebikes=2, docks=3), replace(one, short_name='6779.04', bikes=2, ebikes=1, docks=1)]
    walks = [0.05, 0.1, 0.25, 0.42, 1.3, 4.57, 9.99, 33.35, 60]
    for start in (june, june.replace(hour=16, minute=59, second=47), june.replace(hour=22, minute=58, second=3)):
        for dock in docks:
            for need in ('bike', 'ebike', 'dock'):
                batch = availability(legacy, dock, need, start, walks)
                for minutes in walks:
                    expected = legacy_chance(legacy, dock, need, start, minutes)
                    assert batch[minutes] == pytest.approx(expected, abs=1e-12)
                    assert chance(legacy, dock, need, start, minutes) == pytest.approx(expected, abs=1e-12)
    # V1 caps each direction at one trip every other tick.
    flood = {**MODEL, 'stations': {'a': [90000] * 48}, 'arrivals': {'a': [60000] * 48}}
    dock = replace(HERE, bikes=3)
    assert chance(flood, dock, 'bike', NOW, 0.7) == pytest.approx(legacy_chance(flood, dock, 'bike', NOW, 0.7), abs=1e-12)


def test_v1_waits_hold_the_arrival_rate():
    legacy = LEGACY
    late = datetime(2026, 6, 17, 22, 59, tzinfo=NEW_YORK)
    dock = Dock('6779.04', 'A', 40.75, -73.99, 20, True)
    hourly = rate(legacy, 'arrivals', '6779.04', late)
    assert refill(legacy, '6779.04', 'bike', late, dock)['expected'] == 60 / hourly == pytest.approx(41.8, abs=0.05)
    assert refill(legacy, '6779.04', 'ebike', late, dock)['expected'] == pytest.approx(60 / hourly / legacy['ebike_share'])
    # The next hour has no returns, so v2 calls it rare instead of stretching one minute into days.
    v2 = {**legacy, 'schema_version': 2}
    assert refill(v2, '6779.04', 'bike', late, dock)['expected'] is None
    assert refill(v2, '6779.04', 'bike', late.replace(minute=0), dock)['expected'] < 120


@pytest.mark.parametrize('minute', range(0, 60, 7))
@pytest.mark.parametrize('hourly', [5, 100, 400, 6000])
def test_v2_waits_stay_under_half_a_day_before_a_quiet_hour(minute, hourly):
    slots = [0] * 48
    slots[12] = hourly
    model = {**V2, 'stations': {'a': slots}, 'arrivals': {'a': slots}}
    for need in ('bike', 'ebike', 'dock'):
        summary = refill(model, 'a', need, NOW.replace(minute=minute))
        assert summary['expected'] is None or summary['expected'] < 12 * 60
        assert (summary['expected'] is None) == (summary['cdf'][60] < forecast.RARE_REFILL)


def test_huge_rates_finish_with_real_odds():
    # exp(-mean) is zero here, so a running product would never leave it.
    assert 800 < forecast.reach(800) < 1000 and forecast.reach(0) == 0
    flood = {**V2, 'stations': {'a': [2_000_000] * 48}, 'arrivals': {'a': [1_900_000] * 48}}
    dock = replace(HERE, bikes=6, ebikes=3, docks=6)
    for need in ('bike', 'ebike', 'dock'):
        assert 0 <= chance(flood, dock, need, NOW, 15) <= 1
