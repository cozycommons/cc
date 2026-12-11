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
