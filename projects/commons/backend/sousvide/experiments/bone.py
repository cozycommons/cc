"""Question 2: how much does a bone slow or speed the meat next to it?

The cut is a cross-section through width (x) and thickness (z), long in the
third direction, as a rib or a T-bone's stem is. Bone is a region with its own
k and rho*c. Every case is compared with three boneless answers the planner
could give instead: the infinite slab, the meat alone with its edge in the
water where the bone was, and the bone counted as more meat.

Run from projects/commons/backend/: python -m sousvide.experiments.bone
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from sousvide import model
from sousvide.model import Finish, Steak

from .common import PHYSICS, SHARES, classic_minutes, defaults, pct, section, shares, table
from .solver2d import Side, Sides, Solver2D, linspace

TARGET = 54.5
START = Steak(1).start_c
NZ = 20


@dataclass(frozen=True)
class Material:
    k: float  # W/(m K)
    rc: float  # rho * c, J/(m^3 K)


MEAT = Material(PHYSICS.conductivity, PHYSICS.conductivity / PHYSICS.diffusivity)


CORTICAL = Material(0.54, 1800 * 1260)
"""Dense (cortical) bovine bone, from the sourced literature report for this work: k 0.54 W/(m K)
(directional measurements 0.53 to 0.58, one study 0.64), rho 1800 kg/m^3, cp 1.26 kJ/(kg K),
so alpha is about 2.4e-7, twice the meat's."""

MARROW_K = (0.22, 0.42)
"""Marrow conductivity, W/(m K). The report's sources disagree across this range."""

MARROW = Material(sum(MARROW_K) / 2, 980 * 2070)
"""Marrow, from the same report: rho about 980 kg/m^3, cp about 2.07 kJ/(kg K), k mid-range."""

FAT = Material(0.21, 0.21 / 1.05e-7)
"""Beef fat, from the same report: k 0.19 to 0.23, alpha 0.9e-7 to 1.2e-7. Mid-range of both."""

RANGE = {'low k, low rho*c': Material(0.2, 1.8e6), 'low k, high rho*c': Material(0.2, 3.2e6),
         'high k, low rho*c': Material(0.7, 1.8e6), 'high k, high rho*c': Material(0.7, 3.2e6)}
"""Corners well outside the sourced values, to show how little the answer depends on the constants."""

SHELL_MM = 2.0
"""Cortical wall around a rib's marrow core. Assumed, not sourced; the solid-cortical and
marrow-core cases bracket it."""


def marrow_bone(width_mm: float, marrow: Material = MARROW) -> list[tuple[float, Material]]:
    return [(SHELL_MM, CORTICAL), (width_mm - 2 * SHELL_MM, marrow), (SHELL_MM, CORTICAL)]


class Cut:
    """Segments of (width_mm, material) side by side along x, heated through the faces and the open edges.

    x=0 is always an open edge. The far side is open too, unless mirror=True makes
    it a symmetry plane (half of a steak with the bone through its middle).
    A cap replaces the top cap_mm of the measured thickness. A signed offset
    moves the center of the bone toward (+) or away from (-) that face.
    Either selects the full z grid with independently exposed faces.
    """

    def __init__(self, thickness_mm: float, segments: list[tuple[float, Material]], bone_thickness_mm: float | None = None,
                 start_c: float = START, mirror: bool = False, *, full: bool = False,
                 offset_mm: float = 0, cap_mm: float = 0):
        self.thickness_mm, self.mirror = thickness_mm, mirror
        xs, materials, self.meat_spans = [0.0], [], []
        for width, material in segments:
            n = max(2, round(width))  # about 1 mm elements
            start = xs[-1]
            xs += [start + width / 1000 * (i + 1) / n for i in range(n)]
            materials += [material] * n
            if material is MEAT:
                self.meat_spans.append((start, xs[-1]))
        self.full = full or bool(offset_mm or cap_mm)
        half = thickness_mm / 2
        bone_half = half if bone_thickness_mm is None else bone_thickness_mm / 2
        if not 0 <= cap_mm < thickness_mm or bone_half <= 0 or abs(offset_mm) + bone_half > half:
            raise ValueError('Invalid cap or bone dimensions')
        lo, hi = offset_mm - bone_half, offset_mm + bone_half
        bottom = -half if self.full else 0
        breaks = sorted({v for v in (bottom, 0, lo, hi, half - cap_mm, half) if bottom <= v <= half})
        zs = [bottom / 1000]
        for a, b in zip(breaks, breaks[1:]):
            n = max(1, round((NZ - 1) * (b - a) / half))
            zs.extend(linspace(a / 1000, b / 1000, n + 1)[1:])
        self.mid = zs.index(0.0)

        def at(material: Material, z: float) -> Material:
            if z > half - cap_mm:
                return FAT
            return material if material is FAT or lo <= z <= hi else MEAT

        elements = [[at(m, (a + b) * 500) for a, b in zip(zs, zs[1:])] for m in materials]
        self.solver = Solver2D(xs, zs, [[m.k for m in col] for col in elements],
                               [[m.rc for m in col] for col in elements], start_c)
        self.edible = self.solver.integrate([[m in (MEAT, FAT) for m in col] for col in elements])
        lean = self.solver.integrate([[m is MEAT for m in col] for col in elements])
        self.meat = [(i, j) for i, col in enumerate(lean) for j, volume in enumerate(col) if volume]
        self.meat_nodes = [i for i, j in self.meat if j == self.mid]

    def sides(self, face: Side, edge: Side, *, bottom: Side | Literal["same"] = "same") -> Sides:
        if bottom != "same" and not self.full:
            raise ValueError('An independent bottom face requires full thickness')
        if bottom == "same":
            bottom = face if self.full else None
        return Sides(x0=edge, x1=None if self.mirror else edge, z0=bottom, z1=face)

    def coldest(self, field: list[list[float]]) -> tuple[int, int]:
        return min(self.meat, key=lambda ij: field[ij[0]][ij[1]])

    def fractions(self, peak: list[list[float]]) -> list[float]:
        a, b = self.meat_spans[0]
        center = b if self.mirror and b == self.solver.xs[-1] else (a + b) / 2
        return shares(self.solver, peak, TARGET, self.node_near(center * 1000), self.edible)

    def node_near(self, x_mm: float) -> int:
        return min(self.meat_nodes, key=lambda n: abs(self.solver.xs[n] * 1000 - x_mm))

    def classic(self) -> tuple[float, float, dict[int, float]]:
        """Minutes until all meat is ready, the last mid-plane location,
        and the minute each mid-plane node got there."""
        s, goal = self.solver, TARGET - model.READY_WITHIN_C
        bath = (PHYSICS.h_bath, TARGET)
        sides = self.sides(bath, bath)
        reached: dict[int, float] = {}
        t = 0.0
        while len(reached) < len(self.meat_nodes) or any(s.T[i][j] < goal for i, j in self.meat):
            s.step(sides, model.BATH_STEP_S)
            t += model.BATH_STEP_S
            for i in self.meat_nodes:
                if i not in reached and s.T[i][self.mid] >= goal:
                    reached[i] = t / 60
        last = max(reached, key=reached.get)
        return t / 60, s.xs[last] * 1000, reached

    def minute_near(self, reached: dict[int, float], x_mm: float) -> float:
        return reached[self.node_near(x_mm)]


def edge_bone() -> None:
    """A rib along one edge: meat from x=0 to W, then the bone, its outer edge in the water."""
    rows = []
    W = 110.0
    cases = [(t, b, name, bone, None) for t in (25, 38, 50) for b in (15,) for name, bone in
             (('cortical', lambda b: [(b, CORTICAL)]), ('marrow core', marrow_bone))]
    cases += [(38, 30, 'cortical', lambda b: [(b, CORTICAL)], None), (38, 30, 'marrow core', marrow_bone, None),
              (38, 15, 'cortical, 20 mm thick', lambda b: [(b, CORTICAL)], 20.0),
              (50, 15, 'cortical, 25 mm thick', lambda b: [(b, CORTICAL)], 25.0)]
    cases += [(38, 15, name, (lambda m: lambda b: [(b, m)])(m), None) for name, m in RANGE.items()]
    for t, b, name, bone, bone_t in cases:
        cut = Cut(t, [(W, MEAT)] + bone(b), bone_t)
        minutes, where, reached = cut.classic()
        slab = classic_minutes(Steak(t))
        alone = classic_minutes(Steak(t, width_mm=W))
        as_meat = classic_minutes(Steak(t, width_mm=W + b))
        # Meat 3 mm from the bone against meat 3 mm from the open edge.
        rows.append([t, b, name, round(minutes, 1), round(where), round(slab, 1), pct(slab, minutes),
                     round(alone, 1), pct(alone, minutes), round(as_meat, 1), pct(as_meat, minutes),
                     round(cut.minute_near(reached, W - 3), 1), round(cut.minute_near(reached, 3), 1)])
    section('Bone along one edge of 110 mm of meat',
            table(['thickness mm', 'bone mm', 'bone', 'last meat ready, min', 'at x mm', 'slab min', '% off', 'meat alone min',
                   '% off', 'bone as meat min', '% off', 'meat 3 mm from bone, min', 'meat 3 mm from open edge, min'], rows),
            f'Classic bath at {TARGET:g} C from {START:g} C. "% off" compares the boneless answer with ADI '
            '(positive: the boneless answer is too long). x runs from the open edge (0) to the bone (110).')


def middle_bone() -> None:
    """A T-bone's stem: strip on one side, tenderloin on the other."""
    rows = []
    for t, strip, b, loin in ((38, 80, 8, 45), (50, 80, 8, 45), (38, 80, 15, 45)):
        for name, bone in (('cortical', [(b, CORTICAL)]), ('marrow core', marrow_bone(b))):
            cut = Cut(t, [(strip, MEAT)] + bone + [(loin, MEAT)])
            minutes, where, reached = cut.classic()
            slab = classic_minutes(Steak(t))
            as_meat = classic_minutes(Steak(t, width_mm=strip + b + loin))
            loin_alone = classic_minutes(Steak(t, width_mm=loin))
            loin_minutes = max(v for i, v in reached.items() if cut.solver.xs[i] * 1000 > strip + b)
            rows.append([t, f'{strip} / {b} / {loin}', name, round(minutes, 1), round(where), round(slab, 1), pct(slab, minutes),
                         round(as_meat, 1), pct(as_meat, minutes), round(loin_minutes, 1), round(loin_alone, 1)])
    section('Bone in the middle (T-bone stem)',
            table(['thickness mm', 'strip / bone / tenderloin mm', 'bone', 'last meat ready, min', 'at x mm', 'slab min', '% off',
                   'bone as meat min', '% off', 'tenderloin side ready, min', 'tenderloin alone, min'], rows))


def pulled_early() -> None:
    """Out of equilibrium (hot bath, pulled early) the bone matters most. How far behind is the meat beside it?"""
    rows = []
    W, b = 110.0, 15.0
    for t in (25, 38, 50):
        for boost in (3.0, 8.0):
            plan = model.hot_and_pull(Steak(t, width_mm=W + b), TARGET, boost, Finish(0))
            for name, bone in (('cortical', [(b, CORTICAL)]), ('marrow core', marrow_bone(b))):
                cut = Cut(t, [(W, MEAT)] + bone)
                s = cut.solver
                bath = (PHYSICS.h_bath, TARGET + boost)
                s.run(cut.sides(bath, bath), plan.minutes * 60, model.BATH_STEP_S)
                mid = [s.T[i][0] for i in cut.meat_nodes]
                rows.append([t, f'+{boost:g}', name, round(plan.minutes, 1), round(plan.pulled.core, 2), round(min(mid), 2),
                             round(s.T[cut.node_near(W - 3)][0], 2), round(s.T[cut.node_near(3)][0], 2), *cut.fractions(s.T)])
    section('Hot bath, pulled at the planner\'s time with the bone counted as meat',
            table(['thickness mm', 'bath', 'bone', 'pull min', 'planned core C', 'coldest meat C', 'meat 3 mm from bone C',
                   'meat 3 mm from open edge C', *SHARES], rows),
            'Mid-plane temperatures at the pull, 110 mm of meat with a 15 mm bone along one edge.')


def offsets() -> None:
    rows = []
    for position, segments in [('edge', [(112, MEAT)] + marrow_bone(28)),
                               ('middle', [(56, MEAT)] + marrow_bone(28) + [(56, MEAT)])]:
        for offset, cap in ((0, 0), (-7, 0), (7, 0), (-7, 6)):
            cut = Cut(51, segments, 30, full=True, offset_mm=offset, cap_mm=cap)
            minutes, _, _ = cut.classic()
            s = cut.solver
            i, j = cut.coldest(s.T)
            s.peak = [row[:] for row in s.T]
            air = PHYSICS.h_air, PHYSICS.air_c
            pan = PHYSICS.h_sear, PHYSICS.sear_surface_c
            s.run(cut.sides(air, air, bottom=pan), 45, model.SEAR_STEP_S, True)
            s.run(cut.sides(air, air), 300, model.REST_STEP_S, True)
            rows.append([position, offset, cap, round(minutes, 2), round(1000 * s.xs[i], 1),
                         round(1000 * s.zs[j], 1), *cut.fractions(s.peak)])
    section('Offset rib, full thickness',
            table(['position', 'offset mm', 'top cap mm', 'classic min', 'cold x mm', 'cold z mm', *SHARES], rows),
            '51 × 140 mm, 28 × 30 mm marrow rib. Positive z faces the cap. Fractions after 45 s bottom pan, '
            'top and sides in air, then 300 s rest. Offset and cap are experiment inputs only.')


if __name__ == '__main__':
    print('# Bone-in\n')
    defaults()
    edge_bone()
    offsets()
    middle_bone()
    pulled_early()
