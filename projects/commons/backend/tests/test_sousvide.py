import math

import pytest

from dataclasses import replace

from sousvide import calibrate, model
from sousvide.model import Body, Finish, Physics, Steak
from tests.workers import Ahead

PHYSICS = Physics()


def core_after(steak: Steak, bath_c: float, seconds: float) -> float:
    body = Body(steak)
    for _ in range(round(seconds / model.BATH_STEP_S)):
        body.step(bath_c, PHYSICS.h_bath, model.BATH_STEP_S)
    return body.core


def test_slab_core_matches_the_series_solution():
    # Plane wall with convection, first term of the series (valid for Fourier number > 0.2):
    # (T0 - Tb) / (Ti - Tb) = C1 exp(-z^2 Fo), where z tan z = Bi.
    steak = Steak(38, start_c=5)
    half = steak.half_m
    biot = PHYSICS.h_bath * half / PHYSICS.conductivity
    lo, hi = 1e-6, math.pi / 2 - 1e-9
    for _ in range(100):
        z = (lo + hi) / 2
        lo, hi = (z, hi) if z * math.tan(z) < biot else (lo, z)
    c1 = 4 * math.sin(z) / (2 * z + math.sin(2 * z))
    seconds = 3600
    fourier = PHYSICS.diffusivity * seconds / half ** 2
    expected = 55 + (5 - 55) * c1 * math.exp(-z * z * fourier)
    assert core_after(steak, 55, seconds) == pytest.approx(expected, abs=0.3)


def test_a_steak_already_at_bath_temperature_stays_there():
    assert core_after(Steak(30, start_c=55), 55, 1800) == pytest.approx(55, abs=1e-9)


def test_cook_time_grows_nearly_with_the_square_of_thickness_and_cylinders_are_faster():
    def minutes(steak):
        return model.classic(steak, 55, Finish(0)).minutes
    thin, thick = minutes(Steak(20)), minutes(Steak(40))
    # Baldwin's tables (h 95) put a 1 inch steak from the fridge at 1 to 1.5 h; the measured
    # cooks in experiments/results/validation.md heat faster, and h 400 gives about 50 min.
    assert 40 <= minutes(Steak(25)) <= 65
    # Conduction alone gives 4x; the bag's surface resistance matters more for thin steaks.
    assert 2.7 <= thick / thin < 4
    assert minutes(Steak(40, 'cylinder')) < 0.7 * thick


def test_a_hotter_bath_saves_time_and_a_small_boost_costs_no_doneness():
    steak, target, finish = Steak(38), 54.5, Finish(0)
    base = model.classic(steak, target, finish).summary(target)
    plus2 = model.hot_and_pull(steak, target, 2, finish).summary(target)
    plus10 = model.hot_and_pull(steak, target, 10, finish).summary(target)
    assert base['minutes'] > plus2['minutes'] + 30 > plus10['minutes'] + 30
    assert plus2['overcooked_mm'] == 0
    assert plus10['overcooked_mm'] > 3
    # Pulled at the right moment, the core still lands on target.
    assert plus10['core_peak_c'] == pytest.approx(target - model.READY_WITHIN_C, abs=0.2)


def test_dropping_the_bath_holds_the_core_at_target():
    steak, target = Steak(38), 54.5
    drop = model.hot_then_drop(steak, target, 10, Finish(0))
    assert drop.switch_minutes < drop.minutes
    body = drop.pulled.copy()
    for _ in range(360):  # another hour at the target
        body.step(target, PHYSICS.h_bath, model.BATH_STEP_S)
        assert body.core <= target + model.READY_WITHIN_C


def test_a_sear_carries_the_core_past_a_classic_cook():
    steak, target = Steak(38), 54.5
    seared = model.classic(steak, target, Finish(45))
    assert seared.core_peak_c > target
    assert seared.summary(target)['gray_mm'] > 0


def test_a_finite_steak_follows_the_product_of_the_series_solutions():
    # A box heated on every face: (T - Tb) / (Ti - Tb) is the product of the plane-wall solutions
    # along each axis. Four series terms per axis, so this holds from early on.
    def wall(half_m: float, seconds: float) -> float:
        biot, fourier = PHYSICS.h_bath * half_m / PHYSICS.conductivity, PHYSICS.diffusivity * seconds / half_m ** 2
        total = 0.0
        for n in range(4):
            lo, hi = n * math.pi + 1e-9, n * math.pi + math.pi / 2 - 1e-9
            for _ in range(100):
                z = (lo + hi) / 2
                lo, hi = (z, hi) if z * math.tan(z) < biot else (lo, z)
            total += 4 * math.sin(z) / (2 * z + math.sin(2 * z)) * math.exp(-z * z * fourier)
        return total
    steak, seconds = Steak(38, width_mm=60, length_mm=90), 2400
    expected = 55 + (5 - 55) * wall(0.019, seconds) * wall(0.030, seconds) * wall(0.045, seconds)
    assert core_after(steak, 55, seconds) == pytest.approx(expected, abs=0.3)
    assert core_after(steak, 55, seconds) > core_after(Steak(38), 55, seconds) + 3


def test_a_bath_change_matches_a_direct_two_dimensional_solve():
    # The model superposes 1-D parts; the experiments' 2-D solver steps temperatures directly.
    from sousvide.experiments.common import everywhere, meat_section
    steak = Steak(30, width_mm=70)
    body, direct = Body(steak), meat_section(30, 70, steak.start_c, nx=21)
    for bath_c in (60.0, 50.0):
        for _ in range(120):
            body.step(bath_c, PHYSICS.h_bath, 10)
        direct.run(everywhere(PHYSICS.h_bath, bath_c), 1200, 10, track_peak=True)
    assert body.core < body.T[-1] < 50 < max(body.peak)  # the outside peaked in the hot bath, then fell back
    assert body.T == pytest.approx(direct.T[0], abs=0.05)
    assert body.peak == pytest.approx(direct.peak[0], abs=0.05)


def test_the_finish_shortcut_matches_stepping_the_sear_and_rest_directly():
    steak, finish = Steak(38, width_mm=80, length_mm=120), Finish(45)
    pulled = Body(steak)
    for _ in range(300):
        pulled.step(57.5, PHYSICS.h_bath, 10)
    direct = pulled.copy()
    fast = finish.run(pulled)
    top = direct.core
    for _, outside_c, h, side_h, dt in finish.steps(PHYSICS):
        before = direct.core
        direct.step(outside_c, h, dt, side_h)
        top = max(top, direct.core)
        if outside_c == PHYSICS.air_c and direct.core < before:
            break
    assert fast == pytest.approx(top, abs=1e-6)


def test_trace_layers_show_the_sear_band_and_the_rest_carrying_heat_inward():
    steak, target = Steak(thickness_mm=50), 54.5
    finish = Finish(45)
    cook = model.hot_and_pull(steak, target, 3.0, finish)
    points = model.trace(steak, target, cook, finish)
    assert all(len(p['layers']) == len(model.LAYER_RHO) for p in points)
    assert all(abs(p['layers'][0] - p['core']) <= 0.06 and abs(p['layers'][-1] - p['surface']) <= 0.06 for p in points)
    bath_end = cook.minutes
    assert [p for p in points if p['phase'] == 'bath'][-1]['min'] == pytest.approx(bath_end, abs=0.01)  # the pull
    sear = [p for p in points if p['phase'] == 'finish' and p['min'] <= bath_end + 0.75 + 1e-6]
    assert len(sear) == 9  # every 5 s through a 45 s sear
    hottest = max(sear, key=lambda p: p['surface'])
    assert hottest['layers'][-1] > 80 and hottest['layers'][-5] < target + 8  # a thin hot band
    assert hottest['layers'][0] == pytest.approx(sear[0]['layers'][0], abs=0.2)  # the center has not felt it
    rest = [p for p in points if p['phase'] == 'finish' and p['min'] > bath_end + 0.75]
    five = next(p for p in rest if p['min'] >= bath_end + 0.75 + 5)
    assert five['core'] > rest[0]['core'] and five['surface'] < rest[0]['surface']


def test_width_shortens_the_cook_and_a_bone_changes_it_by_where_it_sits():
    def minutes(**measured):
        return model.classic(Steak(51, **measured), 54.5, Finish(0)).minutes
    slab, boneless = minutes(), minutes(width_mm=140, length_mm=180)
    middle = minutes(width_mm=140, length_mm=180, bone='middle', bone_mm=28)
    # At h 400: 194 min as a slab, 173 as a box, 155 with the rib through the middle
    # (experiments/ribeye.py found 248, 215 and 192 at the earlier h 95).
    assert slab == pytest.approx(194, abs=2) and boneless == pytest.approx(173, abs=2) and middle == pytest.approx(155, abs=2)
    assert minutes(width_mm=140, length_mm=180, bone='edge') == boneless
    assert minutes(width_mm=100) > minutes(width_mm=100, length_mm=100) > model.classic(
        Steak(51, 'puck', width_mm=100), 54.5, Finish(0)).minutes


def test_weight_fills_in_the_sides_nobody_measured():
    ribeye = model.sized(Steak(51), 1330)
    assert (round(ribeye.width_mm), round(ribeye.length_mm)) == (138, 180)
    assert round(model.sized(Steak(51, width_mm=120), 1330).length_mm) == 207
    assert model.sized(Steak(51, width_mm=120, length_mm=150), 1330) == Steak(51, width_mm=120, length_mm=150)
    assert round(model.sized(Steak(50, 'puck'), 250).width_mm) == 78
    assert model.sized(Steak(51), None) == Steak(51)


def probe_log(steak: Steak, bath_c: float, minutes: list[float]) -> list[tuple[float, float]]:
    return list(zip(minutes, calibrate.core_curve(steak, bath_c, minutes)))


def test_calibration_recovers_alpha_from_a_probe_log():
    measured = Steak(38, width_mm=110, length_mm=160)
    truth = replace(measured, physics=replace(PHYSICS, diffusivity=1.4e-7))
    readings = probe_log(truth, 57.5, [float(m) for m in range(0, 71, 5)])
    fit = calibrate.fit(measured, 57.5, readings)
    assert fit['alpha'] == pytest.approx(1.4e-7, rel=0.01)
    assert fit['rms_c'] < 0.05 < fit['default_rms_c']
    assert not fit['h_fitted'] and fit['h_bath'] == PHYSICS.h_bath


def test_calibration_fits_h_only_when_the_log_pins_it():
    measured = Steak(38)
    truth = replace(measured, physics=replace(PHYSICS, diffusivity=1.3e-7, h_bath=160.0))
    clean = probe_log(truth, 57.5, [float(m) for m in range(0, 91, 2)])
    fit = calibrate.fit(measured, 57.5, clean, fit_h=True)
    assert fit['h_fitted'] and fit['h_bath'] == pytest.approx(160, rel=0.05)
    assert fit['alpha'] == pytest.approx(1.3e-7, rel=0.02)
    # Four readings 0.4 C apart in noise cannot separate h from alpha.
    noisy = [(m, c + bump) for (m, c), bump in zip(clean[10::10], (0.4, -0.4, 0.4, -0.4))]
    vague = calibrate.fit(measured, 57.5, noisy, fit_h=True)
    assert vague['h_identifiable'] is False and vague['h_bath'] == PHYSICS.h_bath


@pytest.fixture
def client():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sousvide import routes
    app = FastAPI()
    app.include_router(routes.router, prefix='/sousvide')
    return TestClient(app)


def test_the_bridge_streams_the_latest_reading_then_each_new_one():
    import asyncio
    from sousvide.bridge import Hub, Reading

    async def run():
        hub = Hub()
        hub.publish(Reading(f=101.5))
        queue = asyncio.Queue(maxsize=2)
        events = hub.events(queue)
        first = await anext(events)
        for f in (110, 111, 112):  # the stalled listener keeps the newest two
            hub.publish(Reading(f=f))
        rest = [await anext(events), await anext(events)]
        await events.aclose()
        return first, rest, hub.listeners

    first, rest, listeners = asyncio.run(run())
    assert first.startswith('data: {"f": 101.5, "probe": "probe"')
    assert ['"f": 111' in rest[0], '"f": 112' in rest[1]] == [True, True]
    assert listeners == set()


def test_self_host_serves_the_page_marked_as_bridged_and_takes_readings(tmp_path):
    from fastapi.testclient import TestClient
    from sousvide import bridge, routes, selfhost
    (tmp_path / 'assets').mkdir()
    (tmp_path / 'assets' / 'app.js').write_text('ok')
    (tmp_path / 'index.html').write_text('<html><head><title>x</title></head><body></body></html>')
    client = TestClient(selfhost.create_app(tmp_path))
    assert selfhost.BRIDGE_META in client.get('/sousvide').text  # the SPA route gets the marked page
    assert client.get('/assets/app.js').text == 'ok'
    assert client.get('/../index.html').status_code in (200, 404)  # never a file outside dist
    assert client.post('/sousvide/probe', json={'f': 118.4}).status_code == 204
    assert bridge.hub.latest['f'] == 118.4
    assert client.post('/sousvide/probe', json={'f': 9000}).status_code == 422
    assert client.get('/sousvide/nope').status_code == 404
    # The public API has no bridge.
    assert all('/probe' not in r.path for r in routes.router.routes)


def test_cooks_with_one_reading_each_tune_alpha_once_they_agree(client):
    from dataclasses import replace
    from sousvide.calibrate import CookLog, core_curve, fit_cooks
    slow = model.Physics(diffusivity=1.0e-7)  # the kitchen: 17% slower than the default 1.2
    steaks = [model.sized(model.Steak(mm, 'slab', 5, None, None, model.Physics(), 'none', model.BONE_MM), g)
              for mm, g in ((38, 450), (45, 550), (51, 700), (32, 400), (41, 500))]
    # The center read when the bag came out of a 136°F bath at 40 to 60 minutes, still climbing.
    def cook(steak, minute):
        read = core_curve(replace(steak, physics=slow), 57.5, [minute])[0]
        return CookLog(steak, 57.5, [(minute, round(read, 1))])
    cooks = [cook(s, m) for s, m in zip(steaks, (40, 50, 60, 35, 45))]

    # A reading while the center still climbs is worth a lot: one cook nearly finds it.
    assert fit_cooks(cooks[:1])['alpha'] == pytest.approx(1.0e-7, rel=0.05)
    # Readings 1°C off either way, as an instant-read might be, still agree within a few percent.
    noisy = [CookLog(c.steak, c.bath_c, [(m, r + e)]) for c, ((m, r),), e in
             zip(cooks, (c.readings for c in cooks), (1, -1, 0.5, -0.5, 1))]
    five = fit_cooks(noisy)
    assert five['alpha'] == pytest.approx(1.0e-7, rel=0.05)
    assert five['rms_c'] < five['default_rms_c'] and len(five['misses_c']) == 5

    # A classic cook read at its end barely moves anything: the center sits at the bath.
    near_bath = CookLog(steaks[2], 54.5, [(240, 54.4)])
    assert fit_cooks([near_bath])['alpha'] == pytest.approx(1.2e-7, rel=0.05)

    body = client.post('/sousvide/tune', json={'cooks': [
        {'thickness_mm': 38, 'start_c': 5, 'weight_g': 450, 'bath_c': 57.5, 'readings': [[40, cooks[0].readings[0][1]]]},
        {'thickness_mm': 51, 'start_c': 5, 'bath_c': 57.5, 'drop': [30, 54.5], 'readings': [[70, 54.0]]},
    ]}).json()
    assert body['cooks'] == 2 and 0.6 <= body['alpha'] <= 2.5
    assert client.post('/sousvide/tune', json={'cooks': []}).status_code == 422


def test_alarm_rings_before_and_at_each_moment_a_cook_must_act(client):
    res = client.get('/sousvide/alarm.ics', params={'start': 1_795_800_000, 'at': [76.5], 'what': ['Out at 123°F, sear; now']})
    assert res.headers['content-type'].startswith('text/calendar')
    body = res.text.split('\r\n')
    assert 'DTSTART:20261127T183630Z' in body  # 17:20 UTC plus 76.5 min
    assert 'SUMMARY:Out at 123°F\\, sear\\; now' in body
    assert [line for line in body if line.startswith('TRIGGER')] == ['TRIGGER:-PT10M', 'TRIGGER:PT0M']
    assert client.get('/sousvide/alarm.ics', params={'start': 1_795_800_000, 'at': [1, 2], 'what': ['x']}).status_code == 422
    short = client.get('/sousvide/alarm.ics', params={'start': 1_795_800_000, 'at': [13], 'what': ['Check'], 'early': 0})
    assert [line for line in short.text.split('\r\n') if line.startswith('TRIGGER')] == ['TRIGGER:PT0M']


def test_plan_compares_classic_with_both_shortcuts(client):
    body = client.get('/sousvide/plan', params={'thickness_mm': 20, 'target_c': 57, 'boost_c': 4}).json()
    assert body['classic']['bath_c'] == 57
    assert body['hot_and_pull']['bath_c'] == body['hot_then_drop']['bath_c'] == 61
    assert body['hot_and_pull']['saved_minutes'] > 0
    assert [row['bath_c'] for row in body['sweep']] == [57, 58, 59, 60, 61, 62, 65, 67]
    assert set(body['trace']) == set(body['profile']) == {'classic', 'hot_and_pull', 'hot_then_drop'}
    assert body['trace']['classic'][0] == {'min': 0, 'phase': 'bath', 'core': 5, 'mid': 5, 'surface': 5, 'layers': [5] * 9}
    assert body['layer_rho'][0] == 0 and body['layer_rho'][-1] == 1
    assert body['warnings'] == []
    assert body['steak'] == {'width_mm': None, 'length_mm': None, 'heated_width_mm': None, 'bone': 'none', 'sized_by': 'thickness'}
    assert body['thickness_only_minutes'] == body['classic']['minutes']


def test_plan_uses_the_measured_steak(client):
    ribeye = {'thickness_mm': 51, 'weight_g': 1330, 'bone': 'middle', 'target_c': 54.5, 'boost_c': 3}
    body = client.get('/sousvide/plan', params=ribeye).json()
    assert body['steak'] == {'width_mm': 138, 'length_mm': 180, 'heated_width_mm': 96, 'bone': 'middle', 'sized_by': 'weight'}
    assert body['thickness_only_minutes'] > 1.25 * body['classic']['minutes']
    pull = body['hot_and_pull']
    assert pull['pull_core_c'] < pull['core_peak_c'] == pytest.approx(54, abs=0.1)
    low, high = pull['core_peak_range_c']
    assert low < pull['core_peak_c'] < high
    measured = client.get('/sousvide/plan', params={**ribeye, 'width_mm': 140, 'length_mm': 180}).json()
    assert measured['steak']['sized_by'] == 'measured'
    assert measured['classic']['minutes'] == pytest.approx(body['classic']['minutes'], rel=0.02)
    faster = client.get('/sousvide/plan', params={**ribeye, 'alpha': 1.44, 'h_bath': 1000}).json()
    assert faster['classic']['minutes'] < 0.85 * body['classic']['minutes']
    assert client.get('/sousvide/plan', params={**ribeye, 'width_mm': 25, 'length_mm': 180}).status_code == 422


def test_calibrate_fits_a_probe_log_and_rejects_a_flat_one(client):
    steak = {'thickness_mm': 38, 'width_mm': 110, 'length_mm': 160, 'start_c': 5}
    truth = Steak(38, width_mm=110, length_mm=160, physics=replace(PHYSICS, diffusivity=1.4e-7))
    readings = probe_log(truth, 57.5, [float(m) for m in range(0, 71, 5)])
    body = client.post('/sousvide/calibrate', json={**steak, 'bath_c': 57.5, 'readings': readings}).json()
    assert body['alpha'] == pytest.approx(1.4, rel=0.01)
    assert body['readings'] == 15 and len(body['curve']) == 15
    flat = [[0, 5], [5, 5.5], [10, 6]]
    assert client.post('/sousvide/calibrate', json={**steak, 'bath_c': 57.5, 'readings': flat}).status_code == 422


def test_a_second_fit_while_one_runs_is_refused(client):
    from sousvide import routes

    assert routes._fits.acquire(blocking=False)  # a fit already running
    try:
        cook = {'thickness_mm': 38, 'start_c': 5, 'bath_c': 57.5, 'readings': [[60, 50]]}
        r = client.post('/sousvide/tune', json={'cooks': [cook]})
        assert r.status_code == 503 and r.headers['retry-after'] == '5'
    finally:
        routes._fits.release()


def test_plan_warns_about_long_cooks_below_pasteurizing_temperature(client):
    body = client.get('/sousvide/plan', params={'thickness_mm': 90, 'target_c': 50, 'boost_c': 0}).json()
    assert 'below 54.4 C' in body['warnings'][0]


def test_plan_rejects_a_steak_too_thick_to_model(client):
    assert client.get('/sousvide/plan', params={'thickness_mm': 200}).status_code == 422


def test_validation_loader_reads_assumed_values_and_rejects_a_bad_phase(tmp_path):
    from sousvide.experiments import validate

    good = tmp_path / 'sear_example.csv'
    good.write_text('# source: example\n'
                    '# cut: ribeye   thickness_mm: 20 ("about 2 cm")   weight_g: unknown (150 assumed)   width_mm: unknown   bone: none\n'
                    '# start_c: unknown (5 assumed, fridge)   bath_c: 52\n'
                    '# schedule: bath 120 52; sear 1 a; sear 1 b; rest 3\n'
                    'min,phase,core_c,bath_c\n'
                    '0,bath,5,52.5\n'
                    '120,bath,51.8,\n'
                    '122.5,rest,60\n')
    data = validate.load(good)
    assert (data.steak.thickness_mm, data.steak.start_c, data.bath_c) == (20, 5, 52)
    assert data.steak.width_mm and data.steak.length_mm  # filled in from the assumed weight
    assert data.assumed == ['start_c', 'weight_g']
    assert [(s.phase, s.minutes, s.bath_c, s.face) for s in data.steps] == [
        ('bath', 120, 52, 'both'), ('sear', 1, None, 'a'), ('sear', 1, None, 'b'), ('rest', 3, None, 'both')]
    assert [(r.phase, r.core_c, r.bath_c) for r in data.rows] == [('bath', 5, 52.5), ('bath', 51.8, None), ('rest', 60, None)]
    # The logged bath column drives the model, not the header's nominal 52.
    assert validate.at(validate.planner(data), 120) == pytest.approx(52.5, abs=0.05)

    bad = tmp_path / 'bath_bad.csv'
    bad.write_text('# thickness_mm: 25   start_c: 5   bath_c: 55\nmin,phase,core_c\n0,bath,5\n10,oven,30\n')
    with pytest.raises(ValueError, match='bath_bad.csv.*phase'):
        validate.load(bad)


def test_thick_finish_converges_against_three_hours_of_direct_rest(monkeypatch):
    steak = Steak(100, width_mm=200, length_mm=300)
    finish = Finish(45)
    cook = model.hot_and_pull(steak, 54.5, 10, finish)
    direct = cook.pulled.copy()
    peak, at, elapsed = direct.core, 0, 0
    monkeypatch.setattr(model, 'LATE_REST_STEP_S', 5)
    for _, outside, h, side_h, dt in finish.steps(PHYSICS, 3 * 3600):
        direct.step(outside, h, dt, side_h)
        elapsed += dt
        if direct.core > peak:
            peak, at = direct.core, elapsed / 60
    assert at > 20 + finish.sear_s / 60
    assert cook.core_peak_c == pytest.approx(peak, abs=0.1)
    assert cook.finished.true_peak_after_min == pytest.approx(at, abs=1)
    assert cook.finished.core < cook.core_peak_c
    assert cook.summary(54.5)['rest_truncated'] is False
    monkeypatch.setattr(model, 'REST_MAX_S', 20 * 60)
    capped = cook.pulled.copy()
    assert finish.run(capped) < peak
    assert capped.rest_truncated


@pytest.mark.parametrize('count, switch', [(120, 37.5), (360, 42), (600, 65)])
def test_tune_long_log_preserves_transition_and_endpoints(client, count, switch):
    steak = Steak(51)
    truth = replace(steak, physics=replace(PHYSICS, diffusivity=1.35e-7))
    times = list(range(count))
    drop = (switch, 54.5)
    readings = list(zip(times, calibrate.core_curve(truth, 60, times, drop)))
    sampled = calibrate.downsample_readings(readings, drop)
    assert len(sampled) == 60
    assert sampled == calibrate.downsample_readings(readings[::-1], drop)
    assert sampled[0] == readings[0] and sampled[-1] == readings[-1]
    assert readings[math.ceil(switch) - 1] in sampled and readings[math.floor(switch) + 1] in sampled
    if switch in times:
        assert readings[switch] in sampled
    cook = {'thickness_mm': 51, 'start_c': 5, 'bath_c': 60, 'drop': drop, 'readings': readings}
    response = client.post('/sousvide/tune', json={'cooks': [cook]})
    assert response.status_code == 200
    assert response.json()['readings'] == 60
    assert response.json()['alpha'] == pytest.approx(1.35, abs=0.01)
    readings[1] = (1, 101)
    assert client.post('/sousvide/tune', json={'cooks': [cook]}).status_code == 422


@pytest.mark.parametrize('minutes', [[15, 15, 15], [15, 15.001, 15.002], [0, 0.1, 0.2], [0, 0.5, 1]])
def test_insufficient_bath_information_returns_422(client, minutes):
    log = {'thickness_mm': 100, 'start_c': 5, 'bath_c': 57.5, 'readings': list(zip(minutes, [5, 10, 20]))}
    response = client.post('/sousvide/calibrate', json=log)
    assert response.status_code == 422
    assert 'readings' in response.json()['detail']


@pytest.mark.parametrize('end', [75, 75.01])
def test_history_merges_near_duplicate_finish_readings(client, end):
    log = dict(thickness_mm=38, start_c=5, bath_c=57.5)
    good = [dict(log, readings=probe_log(Steak(38), 57.5, [10, 25, 40])) for _ in range(3)]

    def tune(readings):
        return client.post('/sousvide/tune', json={'cooks': [*good, dict(log, readings=readings)]}).json()

    result = tune([[75, 54], [end, 54.1]])
    assert result == tune([[end, 54.1]])
    assert result['cooks'] == 4 and result['readings'] == 10
    assert result['fit_quality']['status'] == 'calibrated'


def test_long_hold_returns_prior(client):
    log = dict(thickness_mm=25, start_c=5, bath_c=54.5, readings=[[240, 54.4]])
    result = client.post('/sousvide/tune', json={'cooks': [log]}).json()
    assert result['fit_quality']['status'] == 'prior'
    assert result['alpha'] == 1.2 and result['alpha_se_pct'] == 30
    assert result['misses_c'] == [0.1]


def test_v1_boneless_pull_and_thin_middle_rib():
    plain = model.hot_and_pull(Steak(51), 54.5, 3, Finish()).summary(54.5)
    assert (plain['minutes'], plain['pull_core_c'], plain['core_peak_c'], plain['gray_mm']) == (94.8, 51.2, 54, 3.6)
    rib = Steak(25, width_mm=200, length_mm=200, bone='middle')
    for boost in (0, 3):
        cook = model.hot_and_pull(rib, 54.5, boost, Finish())
        assert 54 <= cook.core_peak_c <= 54.2


def test_measured_bath_baselines_at_shipped_physics():
    from sousvide.experiments import validate
    expected = {
        'bath_akmal_brisket': (5.91, 38.0),
        'bath_devane_striploin': (7.13, 47.3),
        'bath_fareh_eye_round': (4.49, 16.7),
        'bath_ishiwatari_round': (7.68, 17.7),
        'bath_logsdon_steak': (0.54, 14.0),
    }
    assert model.PHYSICS.h_bath == 400
    baths = {d.slug: d for d in validate.load_all() if len(d.of('bath')) >= 3}
    assert baths.keys() == expected.keys()
    for slug, (rmse, time_error) in expected.items():
        score = validate.bath_score(baths[slug])
        assert score['rms'] == pytest.approx(rmse, abs=0.02), slug
        assert score['time_pct'] == pytest.approx(time_error, abs=0.2), slug
        assert abs(score['bias']) <= score['mae'] <= score['rms']


def test_bath_fit_rejects_large_uncertainty_despite_distinct_times(client):
    readings = [[0, 5], [2, 40], [4, 55]]
    log = {'thickness_mm': 51, 'start_c': 5, 'bath_c': 57.5, 'readings': readings}
    response = client.post('/sousvide/calibrate', json=log)
    assert response.status_code == 422
    assert 'uncertain' in response.json()['detail']


def test_validation_refits_without_each_scored_constant_bath(monkeypatch, capsys, processes):
    from sousvide.experiments import validate
    baths = [d for d in validate.load_all() if len(d.of('bath')) >= 3]
    constant = {d.slug for d in baths if not d.bath_varies}
    names = {d.steak: d.slug for d in baths}
    logs = {d.slug: calibrate.CookLog(d.steak, d.bath_c, [(r.minute, r.core_c) for r in d.of('bath')])
            for d in baths if not d.bath_varies}
    fits = Ahead(processes, calibrate.fit, [((log.steak, log.bath_c, log.readings), {'fit_h': True}) for log in logs.values()])
    others = {d.slug: [log for slug, log in logs.items() if slug != d.slug] for d in baths}
    original = Ahead(processes, calibrate.fit_cooks, [((cooks,), {}) for cooks in others.values()])
    single = {slug: fits(log.steak, log.bath_c, log.readings, fit_h=True) for slug, log in logs.items()}
    scores = Ahead(processes, validate.bath_score, [
        *(((d, replace(PHYSICS, diffusivity=fit['alpha'], h_bath=fit['h_bath'])), {})
          for slug, fit in single.items() for d in baths if d.slug != slug),
        *(((d, replace(PHYSICS, diffusivity=original(others[d.slug])['alpha'])), {}) for d in baths)])
    training = []

    def capture(logs):
        training.append({names[log.steak] for log in logs})
        return original(logs)

    monkeypatch.setattr(calibrate, 'fit', fits)
    monkeypatch.setattr(calibrate, 'fit_cooks', capture)
    monkeypatch.setattr(validate, 'bath_score', scores)
    validate.report_fits(baths)
    assert training == [constant - {d.slug} for d in baths]
    output = capsys.readouterr().out
    assert 'Single-source transfer' in output and 'Leave-one-source-out' in output


def bath_snapshot():
    return dict(curve=[(i, 5 + i * 0.8) for i in range(61)], thickness_mm=38, minutes=60,
                peak_c=54.5, carryover_c=1.5, model_version='v2')


@pytest.mark.parametrize('readings', [
    [], [(0, 5), (1, 9), (2, 11)], [(0, 5), (10, 5), (20, 5.2)],
    [(10, 5), (10, 10), (10, 20)], [(0, 5), (1, 5), (15, 66)],
])
def test_static_forecast_retains_plan_and_prior(client, readings):
    out = client.post('/sousvide/forecast', json=dict(bath_snapshot(), readings=readings)).json()
    assert out['model_version'] == 'v2'
    assert out['fallback'] and out['fit_quality']['fallback'] and out['fit_quality']['rate_multiplier'] == 1
    assert out['fit_quality']['information_gain'] == 0
    assert (out['pull_minutes'], out['peak_c'], out['carryover_c']) == (60, 54.5, 1.5)
    low, high = out['prediction_interval']['remaining_minutes']
    assert low < out['remaining_minutes'] < high


def test_online_rate_is_bounded_robust_and_does_not_change_the_plan(client):
    from sousvide import routes

    readings = [(i, 5 + i) for i in range(35)]
    payload = dict(bath_snapshot(), readings=readings)
    before = routes.cached_plan.cache_info()
    out = client.post('/sousvide/forecast', json=payload).json()
    assert not out['fallback'] and out['fit_quality']['information_gain'] > 0.5
    assert out['fit_quality']['rate_multiplier'] == pytest.approx(1.25, abs=0.05)
    assert out['remaining_minutes'] == pytest.approx(14, abs=2)
    interval = out['prediction_interval']
    assert interval['level'] == 0.9
    for key in ('peak_c', 'carryover_c', 'remaining_minutes'):
        assert interval[key][0] <= out[key] <= interval[key][1]
    readings[15] = (15, 90)
    noisy = client.post('/sousvide/forecast', json=payload).json()
    assert noisy['fallback'] and noisy['fit_quality']['status'] == 'off_track'
    assert noisy['fit_quality']['residual_rms_c'] > out['fit_quality']['residual_rms_c']
    assert client.post('/sousvide/forecast', json={**payload, 'switch_minutes': 30}).json()['fallback']
    assert routes.cached_plan.cache_info() == before
    with routes.fit_slot():
        response = client.post('/sousvide/forecast', json=payload)
        assert response.status_code == 200


@pytest.mark.parametrize('slope', [0, -1])
def test_recent_stall_or_cooling_overrides_good_early_fit(client, slope):
    readings = [(i, 5 + 0.8 * min(i, 40) + slope * max(0, i - 40)) for i in range(51)]
    out = client.post('/sousvide/forecast', json=dict(bath_snapshot(), readings=readings)).json()
    assert out['fallback'] and out['fit_quality']['status'] == 'off_track'
    assert out['pull_minutes'] == 60 and out['fit_quality']['information_gain'] == 0


def test_recent_large_errors_override_low_full_rms(client):
    readings = [(i, 5 + 0.8 * i + (7 if i >= 40 else 0)) for i in range(51)]
    result = client.post('/sousvide/forecast', json=dict(bath_snapshot(), readings=readings)).json()
    assert result['fit_quality']['residual_rms_c'] < 5
    assert result['fallback'] and result['fit_quality']['status'] == 'off_track'


def test_forecast_validates_heating_curve_and_probe_bounds(client):
    payload = dict(bath_snapshot(), readings=[])
    for bad in [{'curve': []}, {'curve': [[0, 4], [0, 5]]}, {'minutes': 70}, {'readings': [[-1, 5]]},
                {'readings': [[0, 101]]}, {'alpha': 0}, {'model_version': 'v3'}]:
        assert client.post('/sousvide/forecast', json={**payload, **bad}).status_code == 422
    flat = [(0, 5), (55, 5), (60, 53)]
    out = calibrate.forecast(**{**payload, 'curve': flat, 'readings': [(0, 5), (10, 11), (20, 16)]})
    assert out['fallback']


def test_partial_log_replay_gates(monkeypatch, processes):
    from sousvide.experiments import calibration
    from sousvide.experiments.calibration import replay_sets, score

    cases = [*calibration.measured(), *(calibration.synthetic(8000 + i, 20 + 55 * i / 119) for i in range(120))]
    monkeypatch.setattr(calibration, 'replay', Ahead(processes, calibration.replay, [((case,), {}) for case in cases]))
    real, sim = replay_sets()
    assert len(real) == 15 and len(sim) == 360
    for rows in [real, sim]:
        assert score([r for r in rows if r['fraction'] == 50]).reduction >= 20
    for fraction in (25, 50, 75):
        rows = [r for r in sim if r['fraction'] == fraction]
        assert 80 <= score(rows).coverage <= 95
        for lo, hi in [(20, 35), (35, 55), (55, 76)]:
            assert score([r for r in rows if lo <= r['mm'] < hi]).reduction >= 0
