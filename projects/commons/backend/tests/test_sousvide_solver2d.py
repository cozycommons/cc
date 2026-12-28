"""Independent checks for the offline vertex-centered ADI solver."""

import math

import pytest

from sousvide import model
from sousvide.experiments.bone import CORTICAL, FAT, MEAT, Cut
from sousvide.experiments.common import depth_over_mm, everywhere, meat_section
from sousvide.experiments.solver2d import Flux, Sides, Solver2D

P = model.PHYSICS


def test_uniform_slab_transient():
    s = meat_section(30, 60, 5, nx=3, nz=41)
    length, bath, seconds = s.zs[-1], 55, 1200
    bi = P.h_bath * length / P.conductivity
    fo = P.diffusivity * seconds / length**2
    s.run(Sides(z1=(P.h_bath, bath)), seconds, 2)
    expected = [float(bath)] * s.nz
    for n in range(5):
        lo, hi = n * math.pi, (n + 0.5) * math.pi
        for _ in range(60):
            root = (lo + hi) / 2
            if root * math.tan(root) < bi:
                lo = root
            else:
                hi = root
        amplitude = 4 * math.sin(root) / (2 * root + math.sin(2 * root))
        for j, z in enumerate(s.zs):
            expected[j] += (5 - bath) * amplitude * math.exp(-root**2 * fo) * math.cos(root * z / length)
    for row in s.T:
        assert row == pytest.approx(expected, abs=0.04)


def bessel(order, x):
    return math.fsum((-1)**n * (x / 2)**(2 * n + order) /
                     (math.factorial(n) * math.factorial(n + order)) for n in range(16))


def test_axisymmetric_cylinder_robin_eigenmode():
    s = meat_section(20, 40, 0, nx=41, nz=3, axisymmetric=True)
    radius, root, seconds = s.xs[-1], 2, 900
    h = P.conductivity * root * bessel(1, root) / (radius * bessel(0, root))
    initial = [30 * bessel(0, root * r / radius) for r in s.xs]
    s.T = [[v] * s.nz for v in initial]
    assert sum(s.area_z) == pytest.approx(radius**2 / 2)
    assert s.gx[0][1] / s.C[0][1] == pytest.approx(4 * P.diffusivity / s.xs[1]**2)
    s.run(Sides(x0=(1000, 90), x1=(h, 0)), seconds, 1)
    decay = math.exp(-P.diffusivity * seconds * (root / radius)**2)
    for row, value in zip(s.T, initial):
        assert row == pytest.approx([value * decay] * s.nz, abs=0.012)


def heterogeneous(axisymmetric):
    xs, zs = [0, .001, .004, .009, .013], [-.007, -.003, 0, .001, .006]
    layers = [[MEAT if i + j < 4 else FAT for j in range(4)] for i in range(4)]
    return Solver2D(xs, zs, [[m.k for m in col] for col in layers],
                    [[m.rc for m in col] for col in layers], 10, axisymmetric)


def energy(s):
    return math.fsum(c * t for column, row in zip(s.C, s.T) for c, t in zip(column, row))


@pytest.mark.parametrize('radial', [False, True])
def test_insulated_energy(radial):
    s = heterogeneous(radial)
    s.T = [[15 + 4 * i + j**2 for j in range(s.nz)] for i in range(s.nx)]
    before = energy(s)
    s.run(Sides(), 360, 3)
    assert s.T[0][0] > 20
    residual = abs(energy(s) / before - 1)
    print('insulated residual', radial, residual)
    assert residual <= 0.005


@pytest.mark.parametrize('radial', [False, True])
def test_imposed_flux_and_robin_balance(radial):
    s = heterogeneous(radial)
    before = energy(s)
    dt, incoming = 0.25, 0
    sides = Sides(x0=Flux(120), x1=(80, 50), z0=Flux(800), z1=(40, 5))
    radius = s.xs[-1]
    area = radius**2 / 2 if radial else radius
    for _ in range(400):
        s.step(sides, dt)
        edge = sum(dz * 80 * (50 - t) for dz, t in zip(s.area_x, s.T[-1]))
        top = sum(a * 40 * (5 - row[-1]) for a, row in zip(s.area_z, s.T))
        incoming += dt * (area * 800 + top + (radius * edge if radial else edge + 120 * .013))
    residual = abs((energy(s) - before) / incoming - 1)
    print('flux and Robin residual', radial, residual)
    assert residual <= 0.005


def test_short_final_step_and_flux_duration():
    s = meat_section(20, 30, 0, nx=4, nz=6)
    s.run(Sides(z0=Flux(250)), 2.2, 1)
    assert energy(s) == pytest.approx(250 * .015 * 2.2)


def test_composite_wall_temperature_and_interface_flux():
    s = Cut(20, [(6, MEAT), (4, FAT)]).solver
    sides = Sides(x0=(300, 80), x1=(100, 20))
    s.run(sides, 3600, 10)
    flux = 60 / (1 / 300 + .006 / MEAT.k + .004 / FAT.k + 1 / 100)
    assert sum(map(sum, s.C)) == pytest.approx((.006 * MEAT.rc + .004 * FAT.rc) * .01)
    for i, x in enumerate(s.xs):
        resistance = 1 / 300 + min(x, .006) / MEAT.k + max(0, x - .006) / FAT.k
        assert s.T[i] == pytest.approx([80 - flux * resistance] * s.nz, abs=1e-5)
    for i, k in ((5, MEAT.k), (6, FAT.k)):
        assert k * (s.T[i][0] - s.T[i + 1][0]) / .001 == pytest.approx(flux, rel=1e-6)


def test_pan_air_faces_reverse_and_break_symmetry():
    pan, air = (P.h_sear, P.sear_surface_c), (P.h_air, P.air_c)
    a, b = (Cut(30, [(8, MEAT)], start_c=50, full=True) for _ in range(2))
    assert a.sides(pan, air, bottom=None).z0 is None
    assert a.sides(pan, air).z0 == pan
    a.solver.run(a.sides(air, None, bottom=pan), 45, 1)
    b.solver.run(b.sides(pan, None, bottom=air), 45, 1)
    for row, reverse in zip(a.solver.T, b.solver.T):
        assert row[0] > 80 > row[a.mid] > row[-1]
        assert row == pytest.approx(reverse[::-1], abs=1e-9)


def test_offset_bone_and_cap_have_exact_volumes():
    cut = Cut(51, [(14, MEAT), (10, CORTICAL)], 30, offset_mm=-7, cap_mm=6)
    s = cut.solver
    assert s.zs[cut.mid] == 0
    assert sum(map(sum, cut.edible)) == pytest.approx((24 * 51 - 10 * 30) * 1e-6)
    assert sum(map(sum, s.C)) == pytest.approx(
        (24 * 6 * FAT.rc + 10 * 30 * CORTICAL.rc + (24 * 45 - 10 * 30) * MEAT.rc) * 1e-6)
    assert s.C[-1][-1] / (s.area_x[-1] * s.area_z[-1]) == pytest.approx(FAT.rc)
    assert s.C[-1][cut.mid] / (s.area_x[cut.mid] * s.area_z[-1]) == pytest.approx(CORTICAL.rc)
    assert s.C[-1][cut.mid + 9] / (s.area_x[cut.mid + 9] * s.area_z[-1]) == pytest.approx(MEAT.rc)


def test_only_edible_volume_counts_at_seams():
    cut = Cut(20, [(8, MEAT), (4, CORTICAL), (4, FAT)], full=True)
    s = cut.solver
    field = [[70 if x >= .012 else 60 for _ in s.zs] for x in s.xs]
    assert cut.fractions(field) == [100, 100, 0, 33.33]


def test_ribeye_cold_spot_excludes_cap_and_offset_rib():
    from sousvide.experiments.ribeye import PRIMARY, Ribeye

    cut = Ribeye(PRIMARY, bone_thickness_mm=30, offset_mm=-7, cap_mm=6).cut(50)
    field = cut.solver.T
    field[0][-1] = field[-1][cut.mid] = 15
    field[-1][cut.mid + 9] = 35
    assert cut.coldest(field) == (len(field) - 1, cut.mid + 9)


def refined_cook(space, time):
    s = meat_section(24, 40, 5, nx=1 + 12 * space, nz=1 + 20 * space)
    bath = everywhere(P.h_bath, 57.5)
    dt = 4 / time
    pull = None
    for n in range(round(1440 / dt)):
        before = s.T[0][0]
        s.step(bath, dt)
        after = s.T[0][0]
        if before < 54 <= after:
            pull = dt * (n + (54 - before) / (after - before))
    assert pull is not None
    s.run(Sides(x1=(P.h_air, P.air_c), z1=(P.h_sear, P.sear_surface_c)), 45, 1 / time, True)
    s.run(everywhere(P.h_air, P.air_c), 480, 4 / time, True)
    line = s.peak[0]
    assert line[0] < model.GRAY_C < line[-1]
    return line[0], depth_over_mm(s.zs, line, model.GRAY_C), pull


def test_space_time_refinement():
    ref_core, ref_gray, ref_pull = refined_cook(2, 2)
    for space, time in ((1, 1), (1, 2), (2, 1)):
        core, gray, pull = refined_cook(space, time)
        errors = abs(core - ref_core), abs(gray - ref_gray), abs(pull / ref_pull - 1)
        print('refinement (space, time), errors (C, mm, relative time)', (space, time), errors)
        assert errors[0] <= 0.1
        assert errors[1] <= 0.25
        assert errors[2] <= 0.01


def test_product_solution_against_seared_square_section():
    cook = model.hot_and_pull(model.Steak(38, width_mm=38), 54.5, 3, model.Finish(45))
    s = meat_section(38, 38, 5, nx=31, nz=41)
    s.run(everywhere(P.h_bath, cook.bath_c), cook.minutes * 60, 5)
    s.run(Sides(x1=(P.h_air, P.air_c), z1=(P.h_sear, P.sear_surface_c)), 45, 0.5, True)
    s.run(everywhere(P.h_air, P.air_c), 900, 2.5, True)
    assert abs(cook.core_peak_c - s.peak[0][0]) <= 0.2
    assert abs(cook.finished.depth_over_mm(model.GRAY_C) - depth_over_mm(s.zs, s.peak[0], model.GRAY_C)) <= 0.5


@pytest.mark.parametrize('steak, classic, adi_minutes', [
    (model.Steak(64, width_mm=110, length_mm=150, bone='middle', bone_mm=40), True, 174 + 2/6),
    (model.Steak(38, width_mm=110, length_mm=150, bone='edge', bone_mm=40), True, 97 + 2/6),
    (model.Steak(38, width_mm=110, fat_cap_mm=8), True, 125 + 4/6),
    (model.Steak(51, width_mm=140, length_mm=180, bone='middle'), False, 128),
    (model.Steak(51, width_mm=140, length_mm=180, bone='edge'), False, 134 + 1/6),
])
def test_reduced_model_against_adi_pull_times(steak, classic, adi_minutes):
    """Regression points from the ribeye and cut_fat sweeps at h = 400."""
    if classic:
        cook = model.classic(steak, 54.5, model.Finish(0))
    else:
        cook = model.hot_and_pull(steak, 54.5, 0, model.Finish(45))
    assert abs(cook.minutes / adi_minutes - 1) <= 0.05
