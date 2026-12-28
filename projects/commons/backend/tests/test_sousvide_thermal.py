from contextlib import ExitStack

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from chefs import roast
from chefs import routes as chefs_routes
from sousvide import model, routes, thermal
from sousvide.experiments import validate
from sousvide.experiments.common import meat_section
from sousvide.model import Body, Finish, Steak
from tests.workers import Ahead


def test_event_clock_and_sealed_boundary():
    assert list(thermal.intervals(2.25, 1)) == [1, 1, 0.25]
    assert list(thermal.intervals(0, 1)) == []
    with pytest.raises(ValueError):
        list(thermal.intervals(1, 0))
    water = thermal.inventory(0.01)
    assert thermal.Stage('bath', 55, 400).flux(20, water, 10) == (22000, water)


def test_flux_conserves_latent_heat_and_respects_vapour_gradient():
    stage = thermal.air(22, 10)
    water = thermal.inventory(0.01)
    dry = thermal.air(22, 10, evaporate=False)
    assert stage.flux(0, water, 1) == dry.flux(0, water, 1)
    losses = []
    for c in (30, 60, 90):
        source, remaining = stage.flux(c, water, 5)
        loss = sum(water) - sum(remaining)
        heat = dry.flux(c, water, 5)[0] - source
        assert loss * thermal.LATENT == pytest.approx(heat * 5)
        assert source - stage.h * c < stage.h * (22 - c)
        losses.append(loss)
    assert 0 < losses[0] < losses[1] < losses[2]
    assert stage.flux(90, (0, 0), 5) == dry.flux(90, (0, 0), 5)
    hot = thermal.oven(200, 35)
    source, _ = hot.flux(20, (0, 0), 1)
    assert source > hot.h * hot.outside_c


def test_thick_v2_finish_agrees_with_fine_rest(monkeypatch):
    steak = Steak(100, width_mm=200, length_mm=300)
    finish = Finish(45, 'v2')
    cook = model.hot_and_pull(steak, 54.5, 10, finish)
    fine = cook.pulled.copy()
    monkeypatch.setattr(model, 'LATE_REST_STEP_S', 5)
    assert finish.run(fine) == pytest.approx(cook.core_peak_c, abs=0.1)
    assert fine.true_peak_after_min > 20
    assert fine.true_peak_after_min == pytest.approx(cook.finished.true_peak_after_min, abs=1)


def test_rest_splits_convection_and_radiation():
    assert thermal.air(22, 10).exchange(22) == pytest.approx(10, abs=0.6)


def test_constant_sealed_stage_respects_maximum_principle():
    body = Body(Steak(51, width_mm=95, length_mm=124))
    bath = thermal.Stage('bath', 57, 400)
    for _ in range(3600):
        body.advance(bath, 10)
        assert max(map(max, body.lines)) <= 57
        assert min(map(min, body.lines)) >= 5 - 1e-9
    assert body.core == pytest.approx(57, abs=1e-6)


def replay_peak(section, oven, minutes, reverse=False):
    stage = thermal.oven(oven.oven_c, oven.h)
    for dt in thermal.intervals(minutes * 60, roast.OVEN_STEP_S):
        section.advance(stage, dt)
    if reverse:
        for face in ('a', 'b'):
            for dt in thermal.intervals(roast.SEAR_S, roast.SEAR_STEP_S):
                section.advance(thermal.pan(400), dt, face, thermal.air(22, 10))
    centre = section.nz // 2
    peak = section.T[0][centre]
    for dt in thermal.intervals(roast.REST_MAX_S, roast.REST_STEP_S):
        section.advance(thermal.air(22, 10), dt)
        if section.T[0][centre] < peak:
            return peak
        peak = section.T[0][centre]
    raise AssertionError('2D reference did not converge')


ROASTS = [(51, 95, 121), (51, 95, 163), (76, 90, 163), (51, 140, 121)]
METHODS = ['roast', 'reverse_sear']


def roast_peaks(thickness, width, c, method):
    """The 2D reference peak and the planner's."""
    oven = roast.Oven(c, 35)
    cook = roast.cook(Steak(thickness, start_c=4, width_mm=width), method, oven, 54.5, 'v2')
    section = meat_section(thickness, width, 4, nx=20, nz=79, full=True)
    return replay_peak(section, oven, cook.minutes, method == 'reverse_sear'), cook.peak_c


@pytest.fixture(scope='module')
def peaks(processes):
    return Ahead(processes, roast_peaks, [((*roast, method), {}) for roast in ROASTS for method in METHODS])


@pytest.mark.parametrize('thickness,width,c', ROASTS)
@pytest.mark.parametrize('method', METHODS)
def test_finite_roast_peak_matches_adi(thickness, width, c, method, peaks):
    reference, peak_c = peaks(thickness, width, c, method)
    assert reference == pytest.approx(peak_c, abs=0.5)


def test_pan_buffers_then_drives_a_drying_face_above_boiling():
    body = Body(Steak(19, start_c=20))
    pan, air = thermal.pan(400), thermal.air(25, 10)
    for _ in range(80):
        body.advance(pan, 1, 'a', air)
    assert 90 < body.T[-1] < 100
    before = body.copy()
    for _ in range(100):
        body.advance(pan, 1, 'a', air)
    assert body.T[-1] > 120
    assert 0 <= body.water[-1][0] < before.water[-1][0] < body.water[0][0]
    assert before.T[-1] < 100
    assert body.lines[0][0] > body.lines[0][-1]
    first = body.lines[0][0]
    body.advance(pan, 1, 'b', air)
    assert body.lines[0][0] < first
    assert body.lines[0][-1] > before.lines[0][-1]


def test_full_1d_field_matches_edge_insulated_2d_across_flips():
    body = Body(Steak(25, start_c=4))
    section = meat_section(25, 50, 4, nx=3, nz=79, full=True)
    bath = thermal.Stage('bath', 56, 400)
    for _ in range(100):
        body.step(56, 400, 10)
        section.advance(bath, 10, edge=False)
    pulled = body.copy()
    assert section.T[0][39:] == pytest.approx(body.T)
    air, pan = thermal.air(22, 10), thermal.pan(400)
    for stage, face, seconds in ((pan, 'a', 30.5), (pan, 'b', 40), (pan, 'a', 25), (air, 'both', 60)):
        for dt in thermal.intervals(seconds, 1):
            body.advance(stage, dt, face, air)
            section.advance(stage, dt, face, air, edge=False)
        assert section.T[0] == pytest.approx(body.lines[0], abs=1e-7)
        assert section.water['z', 0, 0] == pytest.approx(body.water[-1])
        assert section.water['z', 0, -1] == pytest.approx(body.water[0])
    assert pulled.core < body.core
    assert not pulled.lines and not pulled.water


@pytest.mark.parametrize('solver', [validate.planner, validate.as_cooked])
def test_moya_development_gate(solver):
    for cut in ('19mm_done', '26mm_done', '19mm_veryrare'):
        data = validate.load(validate.DATA / f'sear_moya2021_{cut}.csv')
        old = validate.finish_score(data, solver(data))
        trace = solver(data, model_version='v2')
        assert trace[-1][0] == pytest.approx(sum(step.minutes for step in data.steps) * 60)
        new = validate.finish_score(data, trace)
        limit = 1.5 if cut.endswith('veryrare') else abs(old['error']) / 2
        assert abs(new['error']) <= limit, cut


@pytest.mark.parametrize('f', [200, 225, 250, 300, 325, 450])
def test_oven_crust_timing_and_evaporative_rest(f):
    steak = model.sized(Steak(140, 'cylinder', 4), 3600)
    oven = roast.Oven((f - 32) / 1.8, 35)
    target = (130 - 32) / 1.8
    cook = roast.cook(steak, 'roast', oven, target, 'v2')
    assert cook.reached and target <= cook.peak_c <= target + 0.5
    assert 0 < (cook.peak_c - cook.pull_c) * 1.8 < (20 if f <= 250 else 25)
    pulled = roast.in_oven(steak, oven, lambda b: b.core >= cook.pull_c, 'v2')[-1]
    dry = roast.rested(pulled.copy(), 0, 'v2', evaporate=False)[0]
    assert dry > cook.peak_c + (0.45 if f == 200 else 0.5)
    assert sum(cook.finished.water[0]) < sum(pulled.water[0]) < sum(thermal.inventory(steak.half_m))
    if f >= 300:
        old = roast.cook(steak, 'roast', oven, target)
        assert cook.minutes < 0.85 * old.minutes
        assert old.finished.peak[-1] < 70
        assert 100 < pulled.T[-1] < oven.oven_c
    if f == 200:
        assert cook.minutes == pytest.approx(254.25, abs=1)
        section = meat_section(steak.length_mm, 140, 4, nx=30, nz=41, axisymmetric=True, full=True)
        assert replay_peak(section, oven, cook.minutes) == pytest.approx(cook.peak_c, abs=0.1)


def test_reverse_sear_uses_the_oven_inventory_and_real_clock():
    steak = model.sized(Steak(51, start_c=4), 600)
    oven = roast.Oven(121, 35)
    cook = roast.cook(steak, 'reverse_sear', oven, 54.5, 'v2')
    trace = roast.trace(steak, cook, model_version='v2')
    assert [p['min'] - cook.minutes for p in trace if p['phase'] == 'sear'] == [1, 2]
    assert trace[-1]['min'] == pytest.approx(cook.minutes + cook.peak_after_min + 5, abs=0.01)
    pulled = roast.in_oven(steak, oven, lambda b: b.core >= cook.pull_c, 'v2')[-1]
    seared = pulled.copy()
    assert sum(seared.sear(60)) == 120
    assert seared.T[-1] == pytest.approx([p for p in trace if p['phase'] == 'sear'][-1]['surface'], abs=0.01)
    assert seared.core > pulled.core
    for i in (0, -1):
        assert sum(cook.finished.water[i]) < sum(seared.water[i]) < sum(pulled.water[0])


def test_sousvide_v2_replays_all_baths_and_both_contacts():
    steak = Steak(25, width_mm=65, length_mm=90)
    legacy = model.plan(steak, 55, 3, Finish(45))
    out = model.plan(steak, 55, 3, Finish(45), model_version='v2')
    assert legacy['classic']['minutes'] == out['classic']['minutes']
    assert legacy['layer_rho'] == out['layer_rho']
    for name, points in out['trace'].items():
        assert all(len(p['layers']) == 9 for p in points)
        assert len(out['profile'][name]) == model.NODES
        pulled = [p for p in points if p['phase'] == 'bath'][-1]
        assert pulled['core'] == pytest.approx(out[name]['pull_core_c'], abs=0.06)
        assert any(p['min'] == pytest.approx(pulled['min'] + 1.5) for p in points)
        assert max(p['surface'] for p in points) == pytest.approx(out['profile'][name][0]['peak_c'], abs=0.1)


@pytest.mark.parametrize('path,router', [('/sousvide/plan', routes.router), ('/chefs/roast/plan', chefs_routes.router)])
def test_route_version_validation_and_cache_isolation(path, router):
    app = FastAPI()
    app.include_router(router, prefix='/' + path.split('/')[1])
    client = TestClient(app)
    args = {'thickness_mm': 25}
    default = client.get(path, params=args).json()
    assert default['model_version'] == 'v1'
    changed = client.get(path, params=dict(args, model_version='v2')).json()
    assert changed['model_version'] == 'v2'
    assert default['trace'] != changed['trace']
    assert client.get(path, params=dict(args, model_version='v1')).json() == default
    assert client.get(path, params=dict(args, model_version='v3')).status_code == 422
    with ExitStack() as stack:
        for _ in range(4):
            stack.enter_context(routes.plan_slot())
        assert client.get(path, params=args).json() == default
        busy = client.get(path, params=dict(args, thickness_mm=27, start_c=13.5))
        assert busy.status_code == 503 and busy.headers['retry-after'] == '5'


def test_turning_cylinder_has_partial_pan_contact():
    steak = Steak(10, 'cylinder', start_c=4, length_mm=20)
    body = Body(steak)
    assert sum(body.sear(60)) == 120
    assert 4 < body.core < body.T[-1] < 100
    assert sum(body.water[0]) < sum(thermal.inventory(steak.half_m))
