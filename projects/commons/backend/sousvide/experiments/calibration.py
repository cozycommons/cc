"""How well does a probe log recover alpha and h?

Synthetic logs from the canonical ribeye with known "true" constants, read every
5 minutes with probe noise, then fitted by calibrate.fit starting from the
planner's defaults.

Run from projects/commons/backend/: python -m sousvide.experiments.calibration
"""
from __future__ import annotations

import argparse
import json
import math
import random
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from statistics import mean, pstdev
from time import perf_counter
from typing import NamedTuple

from sousvide import calibrate, model
from sousvide.model import BATH_STEP_S, Body, Steak

from .common import PHYSICS, section, table

RIBEYE = Steak(51, width_mm=140, length_mm=180, bone='middle')
TRUE_ALPHA, TRUE_H = 1.35e-7, 130.0
BATH_C = 57.5
SEEDS = 12


def log(steak: Steak, minutes: list[float], noise_c: float, seed: int, off_centre_mm: float = 0.0) -> calibrate.Readings:
    """What a probe would read in the true steak: Gaussian noise, tip possibly off the mid-plane."""
    rng = random.Random(seed)
    body = Body(steak)
    node = round(off_centre_mm / 1000 / body.dr)
    out, t = [], 0.0
    for minute in minutes:
        while t < minute * 60:
            body.step(BATH_C, steak.physics.h_bath, BATH_STEP_S)
            t += BATH_STEP_S
        out.append((minute, body.T[node] + rng.gauss(0, noise_c)))
    return out


def recovery() -> None:
    truth = replace(RIBEYE, physics=replace(PHYSICS, diffusivity=TRUE_ALPHA, h_bath=TRUE_H))
    rows = []
    cases = [('every 5 min to 100 min', list(range(0, 101, 5)), 0.0, RIBEYE),
             ('every 5 min to 60 min (pulled early)', list(range(0, 61, 5)), 0.0, RIBEYE),
             ('every 10 min to 100 min', list(range(0, 101, 10)), 0.0, RIBEYE),
             ('every 1 min to 100 min (logging probe)', list(range(0, 101)), 0.0, RIBEYE),
             ('every 5 min, tip 5 mm off mid-thickness', list(range(0, 101, 5)), 5.0, RIBEYE),
             ('every 5 min, tip 10 mm off mid-thickness', list(range(0, 101, 5)), 10.0, RIBEYE),
             ('every 5 min, thickness entered 2 mm thin (49)', list(range(0, 101, 5)), 0.0, replace(RIBEYE, thickness_mm=49)),
             ('every 5 min, start entered 3 C warm (8 C)', list(range(0, 101, 5)), 0.0, replace(RIBEYE, start_c=8))]
    for label, minutes, off, assumed in cases:
        for noise in (0.1, 0.5):
            alpha_only, both, identified = [], [], 0
            for seed in range(SEEDS):
                readings = log(truth, [float(m) for m in minutes], noise, seed, off)
                alpha_only.append(calibrate.fit(assumed, BATH_C, readings)['alpha'] * 1e7)
                got = calibrate.fit(assumed, BATH_C, readings, fit_h=True)
                if got['h_fitted']:
                    identified += 1
                    both.append((got['alpha'] * 1e7, got['h_bath']))
            rows.append([label, noise, f'{mean(alpha_only):.2f} +/- {pstdev(alpha_only):.2f}', f'{identified} of {SEEDS}',
                         f'{mean(a for a, _ in both):.2f} +/- {pstdev(a for a, _ in both):.2f}' if both else '',
                         f'{mean(h for _, h in both):.0f} +/- {pstdev(h for _, h in both):.0f}' if both else ''])
    section('Recovering alpha and h from a synthetic log',
            table(['log', 'probe noise C', f'alpha, h held at {PHYSICS.h_bath:g}', 'h kept', 'alpha when h kept', 'h when kept'], rows),
            f'Truth: alpha {TRUE_ALPHA * 1e7:.2f}e-7, h {TRUE_H:g}, canonical ribeye from {RIBEYE.start_c:g} C in a {BATH_C:g} C bath. '
            f'Mean and spread over {SEEDS} noise seeds, alpha in 1e-7 m2/s. Fits start from alpha {PHYSICS.diffusivity * 1e7:.2f}, h {PHYSICS.h_bath:g}.')


def payoff() -> None:
    """Does the alpha fitted with the wrong h still predict the next cook?"""
    truth = replace(RIBEYE, physics=replace(PHYSICS, diffusivity=TRUE_ALPHA, h_bath=TRUE_H))
    readings = log(truth, [float(m) for m in range(0, 101, 5)], 0.3, 1)
    got = calibrate.fit(RIBEYE, BATH_C, readings)
    fitted = replace(PHYSICS, diffusivity=got['alpha'])
    from sousvide import model
    rows = []
    for label, steak in (('same ribeye, classic 54.5 C', RIBEYE), ('same ribeye, +3 C pulled', RIBEYE),
                         ('38 mm boneless, 110 x 160, classic', Steak(38, width_mm=110, length_mm=160)),
                         ('25 mm strip, classic', Steak(25, width_mm=70, length_mm=180))):
        def minutes(physics):
            s = replace(steak, physics=physics)
            if 'pulled' in label:
                return model.hot_and_pull(s, 54.5, 3.0, model.Finish(45)).minutes
            return model.classic(s, 54.5, model.Finish(0)).minutes
        real, default, calibrated = minutes(truth.physics), minutes(PHYSICS), minutes(fitted)
        rows.append([label, round(real), round(default), round(100 * (default - real) / real, 1),
                     round(calibrated), round(100 * (calibrated - real) / real, 1)])
    section('What one calibration buys on the next cook',
            table(['next cook', 'true min', 'default constants', '% off', f'fitted alpha, h still {PHYSICS.h_bath:g}', '% off'], rows),
            f'One log (5 min readings, 0.3 C noise) fitted alpha {got["alpha"] * 1e7:.2f}e-7 with h held at {PHYSICS.h_bath:g}. '
            f'The truth is alpha {TRUE_ALPHA * 1e7:.2f}e-7 with h {TRUE_H:g}.')


def synthetic(seed, thickness):
    """Independent convective slab series, including off-axis readings. No planner in the truth model."""
    rng = random.Random(seed)
    radius = thickness / 2000
    alpha = rng.uniform(0.95, 1.5) * 1e-7
    bi = rng.uniform(170, 800) * radius / PHYSICS.conductivity
    offset = min(0.35, abs(rng.gauss(0, 0.0025)) / radius)
    modes = []
    for j in range(18):
        lo, hi = j * math.pi, (j + 0.5) * math.pi
        for _ in range(45):
            z = (lo + hi) / 2
            if z * math.tan(z) < bi:
                lo = z
            else:
                hi = z
        modes.append((z, 4 * math.sin(z) / (2 * z + math.sin(2 * z)), alpha * z ** 2 * 60 / radius ** 2))

    def core(t, x):
        return BATH_C - (BATH_C - 5) * sum(a * math.cos(z * x) * math.exp(-k * t) for z, a, k in modes)

    lo, hi = 0, 1440
    for _ in range(40):
        mid = (lo + hi) / 2
        if core(mid, 0) < BATH_C - model.READY_WITHIN_C:
            lo = mid
        else:
            hi = mid
    readings = [(0, 5)] + [(m, core(m, offset) + rng.gauss(0, 0.3)) for m in range(1, math.ceil(hi))]
    return Steak(thickness), BATH_C, BATH_C - model.READY_WITHIN_C, hi, readings


def measured():
    from .validate import DATA, first_minute, load
    for path in sorted(DATA.glob('bath_*.csv')):
        data = load(path)
        readings = [(r.minute, r.core_c) for r in data.of('bath')]
        level = 58 if data.slug == 'bath_ishiwatari_round' else data.bath_c - model.READY_WITHIN_C
        yield data.steak, data.bath_c, level, first_minute(readings, level), readings


def replay(case):
    steak, bath, level, truth, readings = case
    states = model.bath(Body(steak), bath, lambda body: body.core >= level)
    minutes = (len(states) - 1) * BATH_STEP_S / 60
    curve = [(round(i * BATH_STEP_S / 60, 2), round(body.core, 2)) for i, body in enumerate(states)
             if i % 6 == 0 or i == len(states) - 1]
    for fraction in (25, 50, 75):
        elapsed = truth * fraction / 100
        prefix = [(m, c) for m, c in readings if m <= elapsed]
        start = perf_counter()
        out = calibrate.forecast(curve, prefix, minutes=round(minutes, 1), peak_c=level, carryover_c=0,
                                 thickness_mm=steak.thickness_mm, shape=steak.shape)
        latency = (perf_counter() - start) * 1000
        age = elapsed - (prefix[-1][0] if prefix else 0)
        low, high = out['prediction_interval']['remaining_minutes']
        remaining = truth - elapsed
        yield dict(mm=steak.thickness_mm, fraction=fraction, latency=latency, fallback=out['fallback'],
                   static=abs(max(0, round(minutes, 1) - elapsed) - remaining),
                   updated=abs(max(0, out['pull_minutes'] - elapsed) - remaining),
                   covered=low <= remaining + age <= high)


class ReplayScore(NamedTuple):
    count: int
    static: float
    updated: float
    reduction: float
    coverage: float
    fallbacks: int


def replay_sets():
    real = [r for case in measured() for r in replay(case)]
    sim = [r for i in range(120) for r in replay(synthetic(8000 + i, 20 + 55 * i / 119))]
    return real, sim


def score(rows):
    static = mean(r['static'] for r in rows)
    updated = mean(r['updated'] for r in rows)
    return ReplayScore(len(rows), round(static, 2), round(updated, 2), round(100 * (1 - updated / static), 1),
                       round(100 * mean(r['covered'] for r in rows), 1), sum(r['fallback'] for r in rows))


def p95(times):
    return round(sorted(times)[math.ceil(0.95 * len(times)) - 1], 2)


def cold_sample(version):
    from chefs import roast
    steak = model.sized(Steak(51, start_c=4), 600)
    times = []
    for plan, args in [(model.plan, (steak, 54.5, 3, model.Finish(45))),
                       (roast.plan, (steak, 'reverse_sear', roast.Oven(121, 35), 54.5))]:
        model.axis.cache_clear()
        model._uniform_finish.cache_clear()
        start = perf_counter()
        plan(*args, model_version=version)
        times.append((perf_counter() - start) * 1000)
    return times


def cold_comparison(baseline):
    # Run this harness against either backend, including a snapshot predating the benchmark.
    import inspect
    command = ('import sys, json\nfrom time import perf_counter\nfrom sousvide import model\n'
               'from sousvide.model import Steak\n' + inspect.getsource(cold_sample)
               + '\nprint(json.dumps(cold_sample(sys.argv[1])))')
    roots = [baseline, Path(__file__).resolve().parents[2]]
    times = [[], []]
    for i in range(40):
        for j in ([0, 1] if i % 4 in (0, 3) else [1, 0]):
            sample = subprocess.check_output([sys.executable, '-E', '-c', command, ('v1', 'v2')[i % 2]],
                                             cwd=roots[j], timeout=30)
            times[j].append(json.loads(sample))
    cold_report(*[[p95(t) for t in zip(*group)] for group in times])


def cold_report(before, after):
    rows = []
    for name, old, new in zip(('Bath', 'Reverse sear'), before, after):
        rows.append([name, old, new, round(100 * (new / old - 1), 2), 'PASS' if new <= old * 1.1 else 'FAIL'])
    section('Cold planner latency', table(['Planner', 'Phase 3 p95 ms', 'Phase 4 p95 ms', 'Change %', '≤10%'], rows),
            '40 paired runs per planner and revision, alternating execution order and balancing v1 and v2. '
            'Each pair uses fresh processes with cleared solver caches, a 51 mm, 600 g steak from 4 C to 54.5 C, '
            'a 3 C boost and 45 s sear or 121 C oven. Times exclude interpreter startup, HTTP and serialization.')


def temperature_replay(seed, oven, count=60):
    """Simulate actual finishes at the updated pull. Only the static plan and first half enter the fit."""
    from chefs import roast
    rng = random.Random(seed)
    for i in range(count):
        mm = (25, 38, 51, 65, 75)[i % 5]
        steak = Steak(mm)
        true = replace(steak, physics=replace(PHYSICS, diffusivity=rng.uniform(0.95, 1.5) * 1e-7,
                       h_bath=rng.uniform(170, 800), h_sear=PHYSICS.h_sear * rng.uniform(0.6, 1.6)))
        if oven:
            planned = roast.cook(steak, 'reverse_sear', roast.Oven(121, 35), 54.5)
            trace = roast.trace(steak, planned)
            peak, pull = planned.peak_c, planned.pull_c
            dt = roast.OVEN_STEP_S
            states = roast.in_oven(true, roast.Oven(121, rng.uniform(23, 50)), lambda b: b.core >= 62)
        else:
            finish = model.Finish(45)
            planned = model.hot_and_pull(steak, 54.5, 3, finish)
            trace = model.trace(steak, 54.5, planned, finish)
            peak, pull = planned.core_peak_c, planned.pulled.core
            dt = BATH_STEP_S
            states = model.bath(Body(true), BATH_C, lambda b: b.core >= 57.4)
        curve = [(pt['min'], pt['core']) for pt in trace if pt['phase'] in ('bath', 'oven')]
        node = round(min(mm * 0.175, abs(rng.gauss(0, 2.5))) / (states[0].dr * 1000))
        prefix = [(j * dt / 60, body.T[node] + rng.gauss(0, 0.3)) for j, body in enumerate(states)
                  if j * dt <= 30 * planned.minutes and j * dt % 60 == 0]
        start = perf_counter()
        out = calibrate.forecast(curve, prefix, minutes=round(planned.minutes, 1), peak_c=round(peak, 1),
                                 carryover_c=round(peak - pull, 1), thickness_mm=mm, oven=oven)
        latency = (perf_counter() - start) * 1000
        body = states[round(out['pull_minutes'] * 60 / dt)].copy()
        core = body.core
        actual = roast.rested(body, roast.SEAR_S)[0] if oven else finish.run(body)
        record = {'latency': latency}
        for key, value in [('peak_c', actual), ('carryover_c', actual - core)]:
            low, high = out['prediction_interval'][key]
            record[key] = low <= value <= high
            record[key + '_error'] = abs(value - out[key])
            record[key + '_width'] = (high - low) / 2
        yield record


def finish_intervals():
    rows = []
    for oven in (False, True):
        runs = list(temperature_replay(9100, oven))
        for key in ('peak_c', 'carryover_c'):
            rows.append(['Reverse sear' if oven else 'Hot and pull', key, len(runs),
                         round(mean(r[key + '_error'] for r in runs), 2), round(100 * mean(r[key] for r in runs), 1),
                         p95([r['latency'] for r in runs])])
    section('Finish uncertainty',
            table(['v1 method', 'Outcome', 'N', 'MAE C', 'Coverage %', 'Update p95 ms'], rows),
            'Separate simulation check at half of planned time, 25, 38, 51, 65 and 75 mm slabs. '
            'Vary heat transfer (oven h 23–50, pan contact 60–160% of default), diffusivity, probe location and noise. '
            'Finish at the forecast pull and compare the simulated peak and rise with the nominal 90% bands. '
            'Band scales use rounded 90th percentiles of absolute error divided by unscaled half-width on 60 training '
            'runs per method (seed 4200). Reported runs use seed 9100. These use the same v1 solver with perturbed '
            'physics, so they test sensitivity only. Real post-pull coverage and v2 coverage remain unverified.')


def partial_logs():
    real, sim = replay_sets()
    rows = []
    for name, group in [('Measured', real), ('Synthetic', sim)]:
        for fraction in (25, 50, 75):
            rows.append([name, fraction, *score([r for r in group if r['fraction'] == fraction])])
    for label, lo, hi in [('Thin', 20, 35), ('Medium', 35, 55), ('Thick', 55, 76)]:
        for fraction in (25, 50, 75):
            rows.append([label, fraction, *score([r for r in sim if lo <= r['mm'] < hi and r['fraction'] == fraction])])
    section('Partial logs and remaining time',
            table(['Set', 'Elapsed %', 'N', 'Static MAE min', 'Updated MAE min', 'Reduction %', 'Coverage %', 'Static fallbacks'], rows),
            'Only observations through each cutoff enter the forecast. The pull is the first crossing of bath minus '
            '0.5 C (classic), except the reported 58 C pull for Ishiwatari. The measured crossings use linear interpolation. '
            'Logsdon has no early readings. Both estimates use nominal water temperature throughout.\n\n'
            'Independent convective slab series, 120 held-out seeds (8000–8119), 20–75 mm, split at 35 and 55 mm. '
            'Uniform diffusivity 0.95–1.50 × 10⁻⁷ m²/s and h 170–800, normal placement error (2.5 mm SD, '
            'capped at 35% of half thickness), 0.3 C Gaussian noise each minute. Coverage tests remaining time only. '
            'These logs cannot validate post-pull temperature bands.')
    latency = p95([r['latency'] for r in real + sim])
    print(f"Incremental update p95 {latency} ms across {len(real + sim)} prefixes "
          f"({'PASS' if latency <= 100 else 'FAIL'} against 100 ms). Overall synthetic coverage {score(sim).coverage}%.\n")
    print('The small measured set includes uncertain starts, sparse readings and varying bath conditions. '
          'Its coverage falls short of 90%. Use the band as a planning estimate. '
          'The original thermometer threshold and calendar alerts remain unchanged.\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--phase3-backend', type=Path, help='Optional Phase 3 backend directory for paired timings')
    parser.add_argument('--replay-only', action='store_true')
    args = parser.parse_args()
    if not args.replay_only:
        print('# Calibration from a probe log\n')
        recovery()
        payoff()
    partial_logs()
    finish_intervals()
    if args.phase3_backend:
        cold_comparison(args.phase3_backend)
