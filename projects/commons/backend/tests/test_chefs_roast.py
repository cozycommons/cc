import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from chefs import roast, routes
from chefs.roast import Oven
from sousvide.model import Steak, sized


def F(f: float) -> float:
    return (f - 32) * 5 / 9


RIB = sized(Steak(140, 'cylinder', 4), 3600)  # a four-rib roast, about 8 lb
STEAK_2IN = sized(Steak(51, 'slab', 4), 600)


def minutes_to(steak: Steak, oven: Oven, core_c: float) -> float:
    return (len(roast.in_oven(steak, oven, lambda b: b.core >= core_c)) - 1) * roast.OVEN_STEP_S / 60


def test_published_low_oven_times():
    still = roast.H_OVEN['still']
    # A four-rib roast at 200 F reaches 120 F in 3.5 to 4 h.
    assert 210 <= minutes_to(RIB, Oven(F(200), still), F(120)) <= 250
    # A 2" steak at 250 F reaches 120 F in 45 to 55 min; the planner runs up to about 20 % long.
    assert 45 <= minutes_to(STEAK_2IN, Oven(F(250), still), F(120)) <= 66


def test_a_fan_and_a_hotter_oven_are_faster():
    still = minutes_to(RIB, Oven(F(325), roast.H_OVEN['still']), F(120))
    assert minutes_to(RIB, Oven(F(325), roast.H_OVEN['fan']), F(120)) < still  # less than 25 %: a big roast is limited by its own conduction
    assert minutes_to(RIB, Oven(F(450), roast.H_OVEN['still']), F(120)) < still


def test_carryover_lands_where_cooks_see_it():
    target = F(130)
    hot = roast.cook(RIB, 'roast', Oven(F(450), roast.H_OVEN['still']), target)
    low = roast.cook(RIB, 'roast', Oven(F(225), roast.H_OVEN['still']), target)
    for cook in (hot, low):
        assert cook.reached and target <= cook.peak_c < target + 0.5
        assert cook.pull_c < target
    # A big roast from a hot oven climbs 10 to 15 F; from a low one, less.
    assert 5 <= (hot.peak_c - hot.pull_c) * 1.8 <= 20
    assert low.peak_c - low.pull_c < hot.peak_c - hot.pull_c


def test_a_lower_oven_takes_longer_and_leaves_a_thinner_band():
    out = roast.plan(STEAK_2IN, 'reverse_sear', Oven(F(250), roast.H_OVEN['still']), F(130))
    sweep = out['sweep']
    assert [row['oven_c'] for row in sweep] == sorted(row['oven_c'] for row in sweep)
    assert sweep[0]['minutes'] > sweep[-1]['minutes']
    assert sweep[0]['overcooked_mm'] <= sweep[-1]['overcooked_mm']
    phases = [p['phase'] for p in out['trace']]
    assert phases[0] == 'oven' and 'sear' in phases and phases[-1] == 'rest'


def test_a_probe_log_fits_the_oven_back():
    true = Oven(F(275), 25.0)
    minutes = [5.0 * i for i in range(1, 13)]
    readings = list(zip(minutes, roast.core_curve(STEAK_2IN, true, minutes)))
    out = roast.fit_oven([roast.OvenLog(STEAK_2IN, true.oven_c, readings)], roast.H_OVEN['still'])
    assert out['h'] == pytest.approx(25.0, rel=0.03)
    assert out['rms_c'] < 0.05 < out['default_rms_c']


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(routes.router, prefix='/chefs')
    return TestClient(app)


def test_plan_route(client):
    out = client.get('/chefs/roast/plan', params={'method': 'roast', 'shape': 'cylinder', 'thickness_mm': 140,
                                                  'weight_g': 3600, 'target_c': 54.5, 'oven_c': 163}).json()
    assert out['method'] == 'roast' and out['pull_c'] < 54.5 <= out['peak_c']
    assert out['steak']['h'] == roast.H_OVEN['still']
    assert client.get('/chefs/roast/plan', params={'target_c': 70}).status_code == 422


def test_tune_route(client):
    oven = Oven(F(250), 22.0)
    minutes = [10.0, 20.0, 30.0, 40.0, 50.0]
    readings = [[m, c] for m, c in zip(minutes, roast.core_curve(STEAK_2IN, oven, minutes))]
    cook = {'thickness_mm': 51, 'start_c': 4, 'weight_g': 600, 'oven_c': oven.oven_c, 'readings': readings}
    out = client.post('/chefs/roast/tune', json={'cooks': [cook]}).json()
    assert out['h'] == pytest.approx(22.0, rel=0.05)
    # A four-hour roast logs a reading a minute.
    long = {**cook, 'readings': [[m, 4 + m / 10] for m in range(240)]}
    assert client.post('/chefs/roast/tune', json={'cooks': [long]}).status_code == 200
    flat = {**cook, 'readings': [[10, 20], [20, 21], [30, 22]]}
    assert client.post('/chefs/roast/tune', json={'cooks': [flat]}).status_code == 422


def test_tune_waits_its_turn_behind_another_fit(client):
    from sousvide import routes as sousvide_routes
    cook = {'shape': 'cylinder', 'thickness_mm': 110, 'start_c': 4, 'oven_c': 120,
            'readings': [[0, 4], [30, 20], [60, 35]]}
    assert sousvide_routes._fits.acquire(blocking=False)  # a fit already running
    try:
        r = client.post('/chefs/roast/tune', json={'cooks': [cook]})
        assert r.status_code == 503 and r.headers['retry-after'] == '5'
    finally:
        sousvide_routes._fits.release()


def test_reverse_sear_trace_ends_five_minutes_after_serving():
    cook = roast.cook(STEAK_2IN, 'reverse_sear', Oven(121, 35), 54.5)
    trace = roast.trace(STEAK_2IN, cook)
    assert trace[-1]['min'] == pytest.approx(cook.minutes + cook.peak_after_min + 5, abs=0.01)
    assert [p['min'] for p in trace if p['phase'] == 'sear'] == [cook.minutes + roast.SEAR_S / 60]
    assert 1 <= cook.peak_after_min < cook.true_peak_after_min
    assert cook.summary(54.5)['true_peak_after_min'] == round(cook.true_peak_after_min, 1)


def test_large_roast_converges_after_an_hour_and_flags_a_short_cap(monkeypatch):
    steak = Steak(200, 'cylinder', 0)
    cook = roast.cook(steak, 'roast', Oven(80, 4), 63)
    assert cook.true_peak_after_min > 60
    assert cook.finished.core < cook.peak_c
    assert cook.summary(63)['rest_truncated'] is False
    monkeypatch.setattr(roast, 'REST_MAX_S', 3600)
    capped = roast.cook(steak, 'roast', Oven(80, 4), 63)
    assert capped.true_peak_after_min == 60
    assert capped.summary(63)['rest_truncated'] is True


@pytest.mark.parametrize('minutes', [[30, 30, 30], [30, 30.001, 30.002], [0, 0.5, 1], [0, 1, 2]])
def test_oven_tune_rejects_uninformative_readings(client, minutes):
    log = {'thickness_mm': 200, 'start_c': 4, 'oven_c': 121, 'readings': list(zip(minutes, [4, 10, 20]))}
    response = client.post('/chefs/roast/tune', json={'cooks': [log]})
    assert response.status_code == 422
    assert 'readings' in response.json()['detail']


def test_oven_rejects_large_uncertainty_despite_distinct_times(client):
    log = {'thickness_mm': 51, 'start_c': 4, 'oven_c': 121, 'readings': [[0, 4], [5, 50], [10, 90]]}
    response = client.post('/chefs/roast/tune', json={'cooks': [log]})
    assert response.status_code == 422
    assert 'uncertain' in response.json()['detail']


@pytest.mark.parametrize('version', ['v1', 'v2'])
def test_roast_forecast_uses_only_oven_trace_and_preserves_plan(client, version):
    from sousvide.routes import fit_slot

    query = dict(model_version=version, thickness_mm=38, h=32)
    plan = client.get('/chefs/roast/plan', params=query).json()
    curve = [(p['min'], p['core']) for p in plan['trace'] if p['phase'] == 'oven']
    payload = dict(curve=curve, thickness_mm=38, readings=[(t / 0.8, c) for t, c in curve[:len(curve) // 2]],
                   **{key: plan[key] for key in ('minutes', 'carryover_c', 'peak_c', 'model_version')})
    out = client.post('/chefs/roast/forecast', json=payload).json()
    assert out['model_version'] == version and not out['fallback']
    assert 0.55 <= out['fit_quality']['rate_multiplier'] < 0.9
    assert out['pull_minutes'] > plan['minutes'] and out['carryover_c'] < plan['carryover_c']
    assert out['prediction_interval']['level'] == 0.9
    assert client.get('/chefs/roast/plan', params=query).json() == plan
    for change in [{'readings': []}, {'reached': False}, {'readings': [(0, 4), (1, 5), (2, 8)]}]:
        prior = client.post('/chefs/roast/forecast', json={**payload, **change}).json()
        assert prior['fallback'] and prior['pull_minutes'] == plan['minutes']
        assert prior['peak_c'] == plan['peak_c'] and prior['carryover_c'] == plan['carryover_c']
    for invalid in [{'readings': [[721, 5]]}, {'readings': [[1, 4]] * 721}, {'shape': 'puck'}]:
        assert client.post('/chefs/roast/forecast', json={**payload, **invalid}).status_code == 422
    with fit_slot():
        assert client.post('/chefs/roast/forecast', json=payload).json() == out
    for slope in (0, -1):
        readings = [(i, 5 + min(i, 25) + slope * max(0, i - 25)) for i in range(36)]
        failed = client.post('/chefs/roast/forecast', json={**payload, 'readings': readings}).json()
        assert failed['fallback'] and failed['fit_quality']['status'] == 'off_track'


def test_v1_standard_reverse_sear():
    result = roast.cook(Steak(38, start_c=4), 'reverse_sear', Oven(121, 35), 54.5).summary(54.5)
    assert (result['minutes'], result['pull_c'], result['peak_c'], result['gray_mm']) == (49, 48.1, 54.6, 4.1)
    assert (result['peak_after_min'], result['true_peak_after_min']) == (10.2, 13.2)
