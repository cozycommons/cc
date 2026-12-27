"""Dry heat: a steak or roast in the oven, then a sear and a rest, or just a rest.

The meat is sousvide.model's Steak and Body. Only the outside changes: hot air
at the oven's setpoint instead of water. Air carries heat to the surface badly,
so the coefficient is tens of W/(m^2 K), not the bath's hundreds, and the core
lags the surface by tens of degrees. Two things follow that a bath never shows:

- The meat goes on rising after it leaves the oven (carryover), because the
  outer layers are hotter than the core. A thick roast from a hot oven climbs
  the most, so the plan says when to pull, not just the target.
- The outside is overcooked to a depth that depends on the oven: a low oven
  leaves a thin gray band, a hot one a thick one. sweep() puts the oven
  temperatures side by side.

Two methods:

- reverse_sear: a low oven until the core is short of the target, then a hard
  sear (the planner's sear model) and a rest.
- roast: the oven until the pull, then a rest. Any browning comes from the oven.

Evaporation sets the pace as much as the air does: a wet surface sits at the
air's wet-bulb temperature (Oven.boundary). Both constants for it come from
published recipe times, not measurements. A probe log from the cook's own oven
fits the coefficient (fit_oven), which is the number that makes the next plan
in that oven land.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, replace
from typing import Literal

from sousvide import calibrate, thermal
from sousvide.thermal import ModelVersion
from sousvide.calibrate import FitError, _least_squares, check_sensitivity, check_times
from sousvide.model import GRAY_C, OVERCOOKED_BY_C, Body, Steak

Method = Literal['reverse_sear', 'roast']

H_OVEN = {'still': 35.0, 'fan': 50.0}
"""Effective coefficient from oven air to the meat's surface, W/(m^2 K), with the fan off
or on, for a surface driven toward WET_SURFACE_C (Oven.boundary). Higher than the 15 to 25
that free convection and radiation carry, because evaporation moves heat too. Chosen
against published times, which disagree with each other (tests/test_chefs_roast.py):
a four-rib roast at 200 F reaching 120 F in 3.5 to 4 h lands, a 2" steak at 250 F
reaching 120 F in 45 to 55 min comes out about 15 % long, and a 1.5" steak said to reach
115 F in 25 to 30 min comes out near 45. The fan value assumes the usual "a fan cooks
about a quarter faster". Recipes, not measurements: fit_oven replaces it for the cook's
oven."""

H_RANGE = (4.0, 60.0)
"""Bounds on a fitted oven coefficient, W/(m^2 K): a slow oven with a wet roast, to a
fan oven at full speed."""

WET_SURFACE_C = 70.0
"""Where evaporation holds a wet meat surface in a dry oven, C: the air's wet-bulb
temperature, the same plateau that stalls a brisket at 150 to 170 F. A surface at boiling
(100) would let the outer layers bank heat and the planner quote 25 F of carryover for a
roast where cooks see 10 to 15 F. The crust, which dries and runs hotter, is not modelled,
and neither is a surface that dries out: so targets stay below MAX_TARGET_C.

The known cost: a hot oven (300 F and up) comes out too slow, because a real surface
dries and climbs toward boiling there. A four-rib roast at 325 F takes about 2 h 10 by
the usual 16 min/lb and nearly 3 h here, and 450 F saves the planner only minutes more.
A plateau that rises toward boiling in a hot oven fixes those times but puts carryover
back at 25 to 35 F (tried, November 2026), so the rest likely needs evaporative cooling
too. Until then the page calls hot-oven times rough, and the pull temperature, which
is what the cook acts on, keeps the carryover cooks see."""

MAX_TARGET_C = 63.0  # 145 F: medium well. Past that the surface plateau would cap the core.

OVEN_STEP_S = 15.0
SEAR_STEP_S = 1.0
REST_STEP_S = 10.0
SETTLED_C = 0.3  # half a degree F: as close to the peak as a thermometer tells apart
REST_MAX_S = 4 * 3600
SEAR_S = 60.0  # per side, both at once: a reverse-seared steak is dry and browns fast
# The ovens a plan sets side by side, in C: 200 to 300 F, and 325 to 450 F.
OVENS_C = {'reverse_sear': tuple(round((f - 32) * 5 / 9, 1) for f in (200, 225, 250, 275, 300)),
           'roast': tuple(round((f - 32) * 5 / 9, 1) for f in (325, 350, 375, 400, 425, 450))}
OVEN_LIMIT_S = 12 * 3600


@dataclass(frozen=True)
class Oven:
    oven_c: float
    h: float  # air to surface, W/(m^2 K): H_OVEN or a fitted value

    def boundary(self, start_c: float) -> tuple[float, float]:
        """(outside C, coefficient) the meat's surface actually sees.

        A wet surface levels off at WET_SURFACE_C: heat beyond what holds it there
        leaves as steam. So the oven drives the surface toward WET_SURFACE_C, with
        the coefficient raised to keep the oven's heat flow into cold meat. A hotter
        oven then cooks faster, as it does, without the surface banking heat no
        real roast holds.
        """
        if self.oven_c <= WET_SURFACE_C or start_c >= WET_SURFACE_C:
            return self.oven_c, self.h
        return WET_SURFACE_C, self.h * (self.oven_c - start_c) / (WET_SURFACE_C - start_c)


def rested(body: Body, sear_s: float, model_version: ModelVersion = 'v1', *, evaporate: bool = True) -> tuple[float, float, Body]:
    """Sear (if any), then rest until the core stops rising.

    Returns the core's highest temperature, the minutes from the pull until the
    core is within SETTLED_C of it (a big roast creeps the last fraction of a
    degree for half an hour, which is no reason to keep it waiting), and the
    body at the end, whose peak field says how far each layer cooked. The body
    is consumed.
    """
    physics = body.steak.physics
    top, top_at = body.core, 0.0
    t = 0.0
    if model_version == 'v2':
        for dt in body.sear(sear_s):
            t += dt
            if body.core > top:
                top, top_at = body.core, t
    else:
        for i in range(round(sear_s / SEAR_STEP_S)):
            body.step(physics.sear_surface_c, physics.h_sear, SEAR_STEP_S, side_h=0.0)
            if body.core > top:
                top, top_at = body.core, (i + 1) * SEAR_STEP_S
        t = sear_s
    rest_end = t + REST_MAX_S
    air = thermal.air(physics.air_c, physics.h_air, evaporate)
    cores = [(t, body.core)]
    while t < rest_end:
        if model_version == 'v2':
            body.advance(air, REST_STEP_S)
        else:
            body.step(physics.air_c, physics.h_air, REST_STEP_S)
        t += REST_STEP_S
        cores.append((t, body.core))
        if body.core > top:
            top, top_at = body.core, t
        elif t - top_at > 120:  # falling for two minutes: carryover is over
            break
    body.true_peak_after_min = top_at / 60
    body.rest_truncated = t >= rest_end and cores[-1][1] > cores[-2][1]
    settled = next((at for at, core in cores if core >= top - SETTLED_C), top_at)
    return top, settled / 60, body


def in_oven(steak: Steak, oven: Oven, until, model_version: ModelVersion = 'v1') -> list[Body]:
    """The oven, a snapshot per step, until until(body) or OVEN_LIMIT_S."""
    body, t = Body(steak), 0.0
    outside, h = oven.boundary(steak.start_c)
    stage = thermal.oven(oven.oven_c, oven.h)
    states = [body.copy()]
    while not until(body) and t < OVEN_LIMIT_S:
        if model_version == 'v2':
            body.advance(stage, OVEN_STEP_S)
        else:
            body.step(outside, h, OVEN_STEP_S)
        t += OVEN_STEP_S
        states.append(body.copy())
    return states


@dataclass(frozen=True)
class Cook:
    method: Method
    oven: Oven
    minutes: float  # in the oven
    pull_c: float
    peak_c: float
    peak_after_min: float  # from the pull: sear and rest
    finished: Body
    reached: bool  # False when OVEN_LIMIT_S ran out first

    model_version: ModelVersion = 'v1'

    @property
    def true_peak_after_min(self) -> float:
        return self.finished.true_peak_after_min

    @property
    def rest_truncated(self) -> bool:
        return self.finished.rest_truncated

    def summary(self, target_c: float) -> dict:
        return {
            'method': self.method, 'oven_c': self.oven.oven_c, 'minutes': round(self.minutes, 1),
            'pull_c': round(self.pull_c, 1), 'peak_c': round(self.peak_c, 1),
            'carryover_c': round(self.peak_c - self.pull_c, 1), 'peak_after_min': round(self.peak_after_min, 1),
            'true_peak_after_min': round(self.true_peak_after_min, 1), 'rest_truncated': self.rest_truncated,
            'overcooked_mm': round(self.finished.depth_over_mm(target_c + OVERCOOKED_BY_C), 1),
            'gray_mm': round(self.finished.depth_over_mm(GRAY_C), 1), 'reached': self.reached,
        }


def cook(steak: Steak, method: Method, oven: Oven, target_c: float, model_version: ModelVersion = 'v1') -> Cook:
    """The earliest pull whose sear and rest carry the core to target_c."""
    sear_s = SEAR_S if method == 'reverse_sear' else 0.0
    states = in_oven(steak, oven, lambda b: b.core >= target_c, model_version)

    def finish(i: int) -> tuple[float, float, Body]:
        return rested(states[i].copy(), sear_s, model_version)
    lo, hi = 0, len(states) - 1
    reached = finish(hi)[0] >= target_c
    while reached and lo < hi:  # the peak rises with the pull time
        mid = (lo + hi) // 2
        if finish(mid)[0] >= target_c:
            hi = mid
        else:
            lo = mid + 1
    peak, after, body = finish(hi)
    return Cook(method, oven, hi * OVEN_STEP_S / 60, states[hi].core, peak, after, body, reached, model_version)


def plan(steak: Steak, method: Method, oven: Oven, target_c: float, model_version: ModelVersion = 'v1') -> dict:
    """The cook at the chosen oven, every standard oven for the method beside it, and a trace."""
    chosen = cook(steak, method, oven, target_c, model_version)
    sweep = [(chosen if c == oven.oven_c else cook(steak, method, replace(oven, oven_c=c), target_c, model_version)).summary(target_c)
             for c in sorted([c for c in OVENS_C[method] if abs(c - oven.oven_c) >= 1] + [oven.oven_c])]
    return {'model_version': model_version, **chosen.summary(target_c), 'sweep': sweep, 'trace': trace(steak, chosen),
            'profile': [{'depth_mm': round((steak.half_m - r) * 1000, 2), 'peak_c': round(p, 2)}
                        for r, p in sorted(zip(chosen.finished.r, chosen.finished.peak), key=lambda x: -x[0])]}


def trace(steak: Steak, chosen: Cook, every_s: float = 60.0, model_version: ModelVersion | None = None) -> list[dict]:
    """Core and surface each minute through the oven, sear and rest, for the chart."""
    model_version = model_version or chosen.model_version
    body = Body(steak)
    points = [{'min': 0.0, 'phase': 'oven', 'core': round(body.core, 2), 'surface': round(body.T[-1], 2)}]
    t, last = 0.0, 0.0

    def record(phase: str, force: bool = False) -> None:
        nonlocal last
        if force or t - last >= every_s - 1e-9:
            last = t
            points.append({'min': round(t / 60, 2), 'phase': phase,
                           'core': round(body.core, 2), 'surface': round(body.T[-1], 2)})
    end = chosen.minutes * 60
    outside, h = chosen.oven.boundary(steak.start_c)
    stage = thermal.oven(chosen.oven.oven_c, chosen.oven.h)
    while t < end - 1e-9:
        if model_version == 'v2':
            body.advance(stage, OVEN_STEP_S)
        else:
            body.step(outside, h, OVEN_STEP_S)
        t += OVEN_STEP_S
        record('oven', force=t >= end - 1e-9)
    physics = steak.physics
    if chosen.method == 'reverse_sear':
        if model_version == 'v2':
            for dt in body.sear(SEAR_S):
                t += dt
                record('sear', force=t == end + SEAR_S * 2)
        else:
            for _ in range(round(SEAR_S / SEAR_STEP_S)):
                body.step(physics.sear_surface_c, physics.h_sear, SEAR_STEP_S, side_h=0.0)
                t += SEAR_STEP_S
            record('sear', force=True)
    stop = end + round(chosen.peak_after_min * 60) + 300
    air = thermal.air(physics.air_c, physics.h_air)
    while t < stop:
        if model_version == 'v2':
            body.advance(air, REST_STEP_S)
        else:
            body.step(physics.air_c, physics.h_air, REST_STEP_S)
        t += REST_STEP_S
        record('rest', force=t >= stop)
    return points


def core_curve(steak: Steak, oven: Oven, minutes: list[float]) -> list[float]:
    """The model's core at each of the ascending minutes in the oven."""
    body, out, t, before = Body(steak), [], 0.0, steak.start_c
    outside, h = oven.boundary(steak.start_c)
    for minute in minutes:
        while t < minute * 60:
            before = body.core
            body.step(outside, h, OVEN_STEP_S)
            t += OVEN_STEP_S
        over = (t - minute * 60) / OVEN_STEP_S
        out.append(body.core - over * (body.core - before))
    return out


def _rms(r: list[float]) -> float:
    return math.sqrt(sum(v * v for v in r) / len(r))


@dataclass(frozen=True)
class OvenLog:
    steak: Steak
    oven_c: float
    readings: list[tuple[float, float]]  # (minutes in the oven, core C), probe in the whole time


def fit_oven(logs: list[OvenLog], h_start: float) -> dict:
    """The oven coefficient that best explains every log, by least squares on log h.

    The meat's diffusivity stays at the steak's own (the sous vide fit's value, if
    the cook has one): in an oven the surface coefficient, not the meat, sets the
    pace, and a probe left in the whole cook traces the curve that pins it down.
    """
    logs = [replace(log, readings=sorted(log.readings)) for log in logs]
    if not logs:
        raise FitError('Provide a cook with probe readings.')
    for log in logs:
        check_times(log.readings)
    measured = [c for log in logs for _, c in log.readings]

    def run(params: list[float]) -> list[float]:
        h = math.exp(params[0])
        model = [c for log in logs for c in core_curve(log.steak, Oven(log.oven_c, h), [m for m, _ in log.readings])]
        return [a - b for a, b in zip(model, measured)]
    bounds = [(math.log(H_RANGE[0]), math.log(H_RANGE[1]))]
    start = [math.log(h_start)]
    default = _rms(run(start))
    params, r, normal = _least_squares(run, start, bounds)
    n = len(r)
    variance = sum(v * v for v in r) / (n - 1)
    check_sensitivity(normal[0][0], variance)
    se = math.sqrt(variance / normal[0][0])
    return {'fit_quality': {'status': 'calibrated', 'residual_rms_c': round(_rms(r), 2)},
            'h': round(math.exp(params[0]), 2), 'default_h': h_start, 'h_se_pct': round(100 * se, 1),
            'h_on_bound': any(abs(params[0] - edge) < 1e-6 for edge in bounds[0]),
            'rms_c': round(_rms(r), 2), 'default_rms_c': round(default, 2),
            'cooks': len(logs), 'readings': n}


def forecast(curve: calibrate.Readings, readings: calibrate.Readings, **plan) -> dict:
    return calibrate.forecast(curve, readings, oven=True, **plan)
