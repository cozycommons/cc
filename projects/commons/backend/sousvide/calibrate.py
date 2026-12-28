"""Fit the model's constants to one cook's probe log.

The cook logs (minute, core temperature) with the probe tip at the coldest
point, in a bath held at one temperature. The fit finds the diffusivity alpha
that makes model.Body reproduce the log, by least squares, and optionally the
bath coefficient h as well.

With k and h fixed, alpha rescales time. The log must capture the rise. h is
weaker. It shows only in the shape of the core's approach, which probe noise
and a tip a few millimetres off-centre bend just as much. On synthetic logs
(experiments/calibration.py) a two-parameter fit recovers h from readings
0.1 C clean, and with 0.5 C noise or a tip 5 mm off it settles confidently
on a wrong pair such as alpha 2.2e-7 with h 32. So a fitted h is kept only
when its standard error is under H_SE_LIMIT and it lies inside H_PLAUSIBLE;
otherwise the fit keeps the given h and says so.

The fitted alpha is an effective value. It absorbs whatever the model gets
wrong about this steak's shape, bone and probe position, which is what makes
the next plan for a similar steak land.

fit_cooks does the same across many cooks with as little as one reading each: the
center when the bag is opened to sear, for a cook who will not pierce the bag.
One reading near the end says little (a classic cook's center sits near the bath
whatever alpha is), so the fit leans on a weak prior at the starting alpha, worth
about one reading, and moves away from it only as the cooks agree.
"""
from __future__ import annotations

import math
from bisect import bisect_left, bisect_right
from dataclasses import dataclass, replace

from .model import BATH_STEP_S, Body, Steak

ALPHA_RANGE = (0.6e-7, 2.5e-7)
"""Bounds on a fitted alpha, m^2/s: about half to double the sourced range for beef
(model.Physics.diffusivity). A fit that stops on a bound means the log and the steak's
measurements disagree, not that the meat is unusual."""

H_RANGE = (20.0, 2000.0)
"""Bounds on a fitted bath h, W/(m^2 K): still water to a surface effectively at bath temperature."""

H_SE_LIMIT = 0.15
"""h counts as identified when its standard error is under this fraction of its value."""

H_PLAUSIBLE = (100.0, 1500.0)
"""What a bagged steak in a circulating bath can plausibly see, W/(m^2 K), around the planner's
400: the measured bath cooks in experiments/results/validation.md fit 400 to 1000. An assumption,
not a measurement. A two-parameter fit that leaves it is bending h to absorb
something else, usually the probe's position."""

Readings = list[tuple[float, float]]  # (minutes since the steak went in, core C)


class FitError(ValueError):
    pass


def check_times(readings: Readings) -> None:
    if not readings or readings[-1][0] - readings[0][0] < 1 / 60:
        raise FitError('Use readings at least one second apart across the cook.')


def check_sensitivity(normal: float, variance: float) -> None:
    # Require relative standard error below 50%, even with 0.1 C probe resolution.
    if not math.isfinite(normal) or normal <= 4 * max(variance, 0.1 ** 2):
        raise FitError('The fit is too uncertain. Log more readings while the core is warming.')


def downsample_readings(readings: Readings, drop: tuple[float, float] | None = None) -> Readings:
    ordered = sorted(readings, key=lambda pair: pair[0])
    if len(ordered) <= 60:
        return ordered
    keep = {0, len(ordered) - 1}
    if drop:
        times = [minute for minute, _ in ordered]
        left, right = bisect_left(times, drop[0]), bisect_right(times, drop[0])
        keep.update((max(0, left - 1), min(right, len(times) - 1)))
        if left < right:
            keep.add(left)
    remaining = [i for i in range(len(ordered)) if i not in keep]
    count = 60 - len(keep)
    keep.update(remaining[(2 * j + 1) * len(remaining) // (2 * count)] for j in range(count))
    return [ordered[i] for i in sorted(keep)]


def core_curve(steak: Steak, bath_c: float, minutes: list[float],
               drop: tuple[float, float] | None = None) -> list[float]:
    """The model's core temperature at each of the minutes, which must be ascending.

    drop is (minute, bath C after): a hot-then-cool cook, the bath cut at once (iced)."""
    body, h = Body(steak), steak.physics.h_bath
    out, t, before = [], 0.0, body.core
    for minute in minutes:
        while t < minute * 60:
            before = body.core
            water = drop[1] if drop and t >= drop[0] * 60 else bath_c
            body.step(water, h, BATH_STEP_S)
            t += BATH_STEP_S
        over = (t - minute * 60) / BATH_STEP_S  # fraction of the last step past the reading
        out.append(body.core - over * (body.core - before))
    return out


def _least_squares(residuals, start: list[float], bounds: list[tuple[float, float]]):
    """Levenberg-Marquardt on a handful of parameters. Returns (params, residuals, J^T J)."""
    x, r = list(start), residuals(start)
    sse, damping = sum(v * v for v in r), 1e-3
    normal = [[0.0] * len(x) for _ in x]
    for _ in range(25):
        columns = []
        for i in range(len(x)):
            nudged = list(x)
            nudged[i] += 0.01
            columns.append([(a - b) / 0.01 for a, b in zip(residuals(nudged), r)])
        normal = [[sum(a * b for a, b in zip(ci, cj)) for cj in columns] for ci in columns]
        if any(normal[i][i] <= 1e-12 for i in range(len(x))):
            break
        gradient = [sum(a * b for a, b in zip(c, r)) for c in columns]
        while True:
            damped = [[v * (1 + damping) if i == j else v for j, v in enumerate(row)] for i, row in enumerate(normal)]
            move = _solve(damped, [-g for g in gradient])
            trial = [min(hi, max(lo, v + d)) for v, d, (lo, hi) in zip(x, move, bounds)]
            trial_r = residuals(trial)
            trial_sse = sum(v * v for v in trial_r)
            if trial_sse <= sse or damping > 1e6:
                break
            damping *= 4
        moved = max(abs(a - b) for a, b in zip(trial, x))
        if trial_sse <= sse:
            x, r, sse, damping = trial, trial_r, trial_sse, damping / 3
        if moved < 1e-4 or damping > 1e6:
            break
    return x, r, normal


def _solve(a: list[list[float]], b: list[float]) -> list[float]:
    """Solve the 1x1 or 2x2 system a x = b."""
    if len(b) == 1:
        return [b[0] / a[0][0]]
    det = a[0][0] * a[1][1] - a[0][1] * a[1][0]
    return [(b[0] * a[1][1] - b[1] * a[0][1]) / det, (a[0][0] * b[1] - a[1][0] * b[0]) / det]


def fit(steak: Steak, bath_c: float, readings: Readings, fit_h: bool = False) -> dict:
    """Least-squares alpha (and h when the log identifies it) for this steak and probe log.

    steak carries the measured shape and start temperature, and the constants the
    fit starts from. Uncertainties are one standard error from the fit's own scatter,
    so they are too small when the misfit is systematic (a misplaced probe).
    """
    readings = sorted(readings)
    check_times(readings)
    minutes, measured = [m for m, _ in readings], [c for _, c in readings]
    base = steak.physics

    def run(log_params: list[float]) -> list[float]:
        physics = replace(base, diffusivity=math.exp(log_params[0]),
                          h_bath=math.exp(log_params[1]) if len(log_params) > 1 else base.h_bath)
        return [a - b for a, b in zip(core_curve(replace(steak, physics=physics), bath_c, minutes), measured)]

    def rms(r: list[float]) -> float:
        return math.sqrt(sum(v * v for v in r) / len(r))

    def errors(r: list[float], normal: list[list[float]]) -> list[float]:
        """Standard error of each log-parameter: sqrt of the diagonal of sigma^2 (J^T J)^-1."""
        n = len(normal)
        if len(r) <= n or normal[0][0] <= 1e-12:
            return [math.inf] * n
        variance = sum(v * v for v in r) / (len(r) - n)
        if n == 1:
            return [math.sqrt(variance / normal[0][0])]
        det = normal[0][0] * normal[1][1] - normal[0][1] * normal[1][0]
        if det <= 1e-10 * normal[0][0] * normal[1][1]:
            return [math.inf, math.inf]
        return [math.sqrt(variance * normal[1][1] / det), math.sqrt(variance * normal[0][0] / det)]

    log_alpha = [(math.log(ALPHA_RANGE[0]), math.log(ALPHA_RANGE[1]))]
    log_h = [(math.log(H_RANGE[0]), math.log(H_RANGE[1]))]
    start = [math.log(base.diffusivity)]
    default_rms = rms(run(start))
    params, r, normal = _least_squares(run, start, log_alpha)
    check_sensitivity(normal[0][0], sum(v * v for v in r) / max(1, len(r) - 1))
    se = errors(r, normal)
    h_fitted, h_identifiable = False, None
    if fit_h:
        both, r2, normal2 = _least_squares(run, [params[0], math.log(base.h_bath)], log_alpha + log_h)
        se2 = errors(r2, normal2)
        h_identifiable = se2[1] < H_SE_LIMIT and H_PLAUSIBLE[0] <= math.exp(both[1]) <= H_PLAUSIBLE[1]
        if h_identifiable:
            params, r, se, h_fitted = both, r2, se2, True
    alpha = math.exp(params[0])
    h = math.exp(params[1]) if h_fitted else base.h_bath
    fitted = replace(steak, physics=replace(base, diffusivity=alpha, h_bath=h))
    return {
        'fit_quality': {'status': 'calibrated', 'residual_rms_c': round(rms(r), 2)},
        'alpha': alpha, 'alpha_se_pct': round(100 * se[0], 1) if math.isfinite(se[0]) else None,
        'alpha_on_bound': any(abs(params[0] - edge) < 1e-6 for edge in log_alpha[0]),
        'h_bath': round(h, 1), 'h_fitted': h_fitted, 'h_identifiable': h_identifiable,
        'h_se_pct': round(100 * se[1], 1) if h_fitted else None,
        'rms_c': round(rms(r), 2), 'default_rms_c': round(default_rms, 2), 'readings': len(readings),
        'curve': [{'min': m, 'core': round(c, 2)} for m, c in zip(minutes, core_curve(fitted, bath_c, minutes))],
    }


PRIOR_SPREAD = 0.3
"""How far, as a fraction, the cooks must agree to move alpha before the prior gives way."""

PRIOR_WEIGHT_C = 0.5
"""The prior counts as one reading this far off (an instant-read's error) per PRIOR_SPREAD."""


@dataclass(frozen=True)
class CookLog:
    """One finished cook: the steak as measured, its bath and what the center read."""
    steak: Steak
    bath_c: float
    readings: Readings
    drop: tuple[float, float] | None = None


def fit_cooks(cooks: list[CookLog]) -> dict:
    """Alpha from every saved cook at once, held near the starting alpha until they agree.

    h stays fixed: end-of-cook readings cannot separate it from alpha. Each cook's
    steak carries the starting constants (the planner's defaults).
    """
    if not cooks:
        raise FitError('Provide a cook with at least one reading.')
    base = cooks[0].steak.physics
    start = math.log(base.diffusivity)
    logs = []
    for cook in cooks:
        readings: Readings = []
        for pair in sorted(cook.readings, key=lambda p: p[0]):
            if readings and pair[0] - readings[-1][0] < 1 / 60:
                readings[-1] = pair
            else:
                readings.append(pair)
        if not readings:
            raise FitError('Provide a cook with at least one reading.')
        logs.append((cook, readings))

    def misses(log_alpha: float) -> list[list[float]]:
        alpha = math.exp(log_alpha)
        out = []
        for cook, readings in logs:
            steak = replace(cook.steak, physics=replace(cook.steak.physics, diffusivity=alpha))
            curve = core_curve(steak, cook.bath_c, [m for m, _ in readings], cook.drop)
            out.append([model - c for model, (_, c) in zip(curve, readings)])
        return out

    def residuals(params: list[float]) -> list[float]:
        prior = PRIOR_WEIGHT_C * (params[0] - start) / PRIOR_SPREAD
        return [v for cook in misses(params[0]) for v in cook] + [prior]

    bounds = [(math.log(ALPHA_RANGE[0]), math.log(ALPHA_RANGE[1]))]
    params, r, normal = _least_squares(residuals, [start], bounds)
    n = len(r) - 1
    information = normal[0][0] - (PRIOR_WEIGHT_C / PRIOR_SPREAD) ** 2
    prior_only = information <= 4 * 0.1 ** 2
    if not prior_only and any(len(readings) > 1 for _, readings in logs):
        check_sensitivity(information, sum(v * v for v in r[:-1]) / max(1, n - 1))
    defaults = misses(start)
    default = [v for cook in defaults for v in cook]
    fitted = defaults if prior_only else misses(params[0])
    variance = max(sum(v * v for v in r) / max(1, len(r) - 1), PRIOR_WEIGHT_C ** 2)
    return {
        'fit_quality': {'status': 'prior' if prior_only else 'calibrated',
                        'residual_rms_c': round(_rms(default if prior_only else r[:-1]), 2)},
        'alpha': base.diffusivity if prior_only else math.exp(params[0]),
        'alpha_se_pct': 100 * PRIOR_SPREAD if prior_only else round(100 * math.sqrt(variance / normal[0][0]), 1),
        'alpha_on_bound': not prior_only and any(abs(params[0] - edge) < 1e-6 for edge in bounds[0]),
        'rms_c': round(_rms([v for cook in fitted for v in cook]), 2), 'default_rms_c': round(_rms(default), 2),
        'cooks': len(cooks), 'readings': n,
        # Each cook's mean miss after the fit, model minus measured, C: positive ran ahead of the steak.
        'misses_c': [round(sum(m) / len(m), 2) for m in fitted],
    }


def _rms(values: list[float]) -> float:
    return math.sqrt(sum(v * v for v in values) / len(values))


def forecast(curve: Readings, readings: Readings, *, minutes: float, peak_c: float, carryover_c: float,
             thickness_mm: float, shape: str = 'slab', alpha: float = 1.2, model_version: str = 'v1',
             oven: bool = False, switch_minutes: float | None = None, reached: bool = True) -> dict:
    """Replay the prefix against the original heating trace. Nothing in the plan or equipment fit changes."""
    if len(curve) < 2:
        raise FitError('Provide at least two points on the heating trace.')
    times = [t for t, _ in curve]
    if times[0] != 0 or any(y <= x for x, y in zip(times, times[1:])) or abs(times[-1] - minutes) > 0.06:
        raise FitError('Use the heating trace from zero through the planned pull.')
    ordered = sorted(dict(readings).items())
    samples = downsample_readings(ordered)
    elapsed = samples[-1][0] if samples else 0
    radius = thickness_mm / 2
    prior = 0.16 + min(0.12, 1.2 / radius)
    noise = 0.8 if oven else 0.3
    start = curve[0][1]

    def at(t):
        i = max(1, min(len(times) - 1, bisect_left(times, t)))
        a, x = curve[i - 1]
        b, y = curve[i]
        return x + (y - x) * (min(t, b) - a) / (b - a)

    def member(offset):
        # Near the symmetric centre the heat equation gives a time lead x²/(2 d alpha).
        lead = offset ** 2 / (12 * alpha * (2 if shape == 'cylinder' else 1))
        rate = 1.0
        for iteration in range(7):
            normal, gradient, loss, scatter = 0.0, 0.0, 0.0, 0.0
            for minute, measured in samples:
                t = minute * rate + min(lead, minute * 0.35)
                err = measured - at(t)
                slope = (at(t + 0.02 * minute) - at(t - 0.02 * minute)) / 0.04
                weight = min(1.0, 1.5 * noise / max(1e-9, abs(err)))
                normal += weight * slope ** 2
                gradient += weight * slope * err
                scatter += weight * err ** 2
                loss += weight * err ** 2 * (2 - weight)
            penalty = (noise / prior) ** 2 * max(1, len(samples) / 8)
            step = (gradient - penalty * (rate - 1)) / (normal + penalty)
            if abs(step) < 0.00001 or iteration == 6:
                break
            rate = max(0.55, min(1.8, rate + max(-0.25, min(0.25, step))))
        rms = math.sqrt(scatter / max(1, len(samples)))
        precision = normal / max(noise, rms) ** 2 / max(1, len(samples) / 32)
        return rate, 1 / (1 / prior ** 2 + precision), rms, loss / max(1, len(samples))

    width = min(4.5, radius * 0.32)
    fits = [member(depth) for depth in (0, width / 2, width)]
    best = min(f[3] for f in fits)
    weights = [math.exp(-2 * (f[3] - best) / max(noise ** 2, best)) for f in fits]

    def average(fn):
        return sum(w * fn(*f) for w, f in zip(weights, fits)) / sum(weights)

    rate = average(lambda r, *_: r)
    variance = average(lambda r, v, *_: v + (r - rate) ** 2)
    rms = average(lambda r, v, s, loss: s)
    gain = max(0, 1 - variance / prior ** 2)
    errors = [at(m * rate) - c for m, c in ordered]
    residual = _rms(errors) if errors else None
    off_track = False
    if len(ordered) >= 3 and elapsed >= 3 and elapsed - ordered[0][0] >= 2:
        first = min(len(ordered) - 3, bisect_left(ordered, (elapsed - 10,)))
        since, initial = ordered[first]
        rise = ordered[-1][1] - initial
        expected = at(elapsed * rate) - at(since * rate)
        stalled = elapsed - since >= 2 and (rise <= -2 or (expected >= 2 and rise <= 0.5))
        off_track = residual > 5 or _rms(errors[first:]) > 5 or stalled
    informative = (not off_track and len(samples) >= 3 and elapsed >= 3 and samples[-1][0] - samples[0][0] >= 2
                   and sum(c >= start + 2 for _, c in samples) >= 2 and samples[-1][1] - samples[0][1] >= 2
                   and gain >= 0.5 and reached and switch_minutes is None)
    if not informative:
        rate, variance, gain = 1.0, prior ** 2, 0.0
    pull = minutes / rate
    # Beyond the prior or probe repeatability, allow for systematic model error.
    discrepancy = max(0, rms - noise) / 18 if informative else 0
    if informative:
        discrepancy += max(0, rms - 1.5 * noise) / 4 + max(0, abs(rate - 1) - 2 * prior)
    spread = 1.645 * math.sqrt(variance + (0.035 if oven else 0.002) ** 2 + discrepancy ** 2)
    carry = carryover_c * (1 + 0.5 * (rate - 1))
    peak = peak_c + carry - carryover_c
    carry_band = math.hypot(carryover_c * spread / 2, 1.645 * max(noise, rms if informative else 0))
    slope = (at(times[-1]) - at(times[-1] * 0.95)) / 0.05
    peak_band = math.hypot(carry_band, slope * spread / rate)
    # Simulated finish residuals, calibration.py seed 4200. Keep the full prior on fallback.
    if informative:
        peak_band *= 0.45 if oven else 0.65
        carry_band *= 0.45 if oven else 1.0

    def rounded(x, scale=10):
        return math.floor(x * scale + 0.5) / scale

    def remaining(t):
        return rounded(max(0, t - elapsed))

    return {
        'model_version': model_version, 'fallback': not informative,
        'pull_minutes': rounded(pull), 'remaining_minutes': remaining(pull),
        'peak_c': rounded(peak), 'carryover_c': rounded(carry),
        'prediction_interval': {
            'level': 0.9,
            'remaining_minutes': [remaining(minutes / (rate + spread)), remaining(minutes / max(0.25, rate - spread))],
            'peak_c': [rounded(peak - peak_band), rounded(peak + peak_band)],
            'carryover_c': [rounded(max(0, carry - carry_band)), rounded(carry + carry_band)],
        },
        'fit_quality': {
            'status': 'off_track' if off_track else 'updated' if informative else 'static', 'fallback': not informative,
            'information_gain': rounded(gain, 1000), 'rate_multiplier': rounded(rate, 10000),
            'residual_rms_c': rounded(residual, 100) if residual is not None else None,
        },
    }
