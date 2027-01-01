"""The canonical steak: a 2 inch bone-in ribeye, about 3 lb, the rib through its middle.

Size. 1.33 kg at 1050 kg/m^3 is 1,267 cm^3; at 51 mm thick that is 248 cm^2 of
footprint, taken as 180 x 140 mm.

Bone. A rib 28 mm wide crossing the full 51 mm thickness: a 2 mm cortical shell
around marrow (constants in bone.py). In the primary layout it runs the 180 mm
length through the middle of the 140 mm width, leaving 56 mm of meat each side.
The other layouts move it: across the length (76 mm of meat each side), along
one edge (where a rib usually sits on a ribeye), and behind a 6 mm fat seam.

Reference. A 2-D solve of the cut across the bone (width x thickness), times the
1-D solution along the bone's length. The product is exact in the bath for
uniform meat; the bone's different alpha along its own length is neglected.
The finish is split the way model.Finish.run splits it: the cut uniformly at
bath temperature going through the sear (faces to the pan, edges in air) and
the rest, plus the shortfall at the pull relaxing with nothing heating it.

Run from projects/commons/backend/: python -m sousvide.experiments.ribeye
"""
from __future__ import annotations

from dataclasses import replace

from sousvide import model
from sousvide.model import Finish, Steak

from .bone import CORTICAL, FAT, MARROW, MARROW_K, MEAT, SHELL_MM, Cut, Material
from .common import PHYSICS, SHARES, defaults, pct, section, table

THICKNESS_MM = 51.0
MASS_KG = 1.33
DENSITY = 1050.0  # kg/m^3, whole steak; relayed with the canonical case
LENGTH_MM, WIDTH_MM = 180.0, 140.0
BONE_MM = 28.0
START_C = Steak(1).start_c
TARGET_C = 54.5
SEAR = Finish(45)
GOAL_C = TARGET_C - model.READY_WITHIN_C
OVER_C = TARGET_C + model.OVERCOOKED_BY_C


def half_bone(marrow: Material | None) -> list[tuple[float, Material]]:
    """From the bone's surface to its centre line."""
    if marrow is None:
        return [(BONE_MM / 2, CORTICAL)]
    return [(SHELL_MM, CORTICAL), (BONE_MM / 2 - SHELL_MM, marrow)]


def whole_bone(marrow: Material | None) -> list[tuple[float, Material]]:
    return half_bone(marrow) + half_bone(marrow)[::-1]


MARROW_LOW, MARROW_HIGH = Material(MARROW_K[0], MARROW.rc), Material(MARROW_K[1], MARROW.rc)

# name: (segments from the open edge, mirror at the far side, length along the bone in mm)
LAYOUTS = {
    'bone along the length, through the middle': lambda m: ([((WIDTH_MM - BONE_MM) / 2, MEAT)] + half_bone(m), True, LENGTH_MM),
    'bone across the length, through the middle': lambda m: ([((LENGTH_MM - BONE_MM) / 2, MEAT)] + half_bone(m), True, WIDTH_MM),
    'bone along one edge': lambda m: ([(WIDTH_MM - BONE_MM, MEAT)] + whole_bone(m), False, LENGTH_MM),
    'through the middle, 6 mm fat seam beside it': lambda m: ([((WIDTH_MM - BONE_MM) / 2 - 6, MEAT), (6, FAT)] + half_bone(m), True, LENGTH_MM),
    'no bone (all meat)': lambda m: ([(WIDTH_MM / 2, MEAT)], True, LENGTH_MM),
}
PRIMARY = 'bone along the length, through the middle'


class Ribeye:
    """One layout in the bath and through the finish. Temperatures are on the cut through the middle of the length."""

    def __init__(self, layout: str, marrow: Material | None = MARROW, *, bone_thickness_mm: float | None = None,
                 offset_mm: float = 0, cap_mm: float = 0):
        self.bone_thickness_mm, self.offset_mm, self.cap_mm = bone_thickness_mm, offset_mm, cap_mm
        self.segments, self.mirror, self.along_mm = LAYOUTS[layout](marrow)
        self.axis = model.axis(self.along_mm / 2000, 0, model.SIDE_NODES, PHYSICS.conductivity, PHYSICS.diffusivity)
        self.meat_end_mm = self.segments[0][0]  # where the first meat segment stops: a seam, the bone, or the mirror

    def cut(self, start_c: float) -> Cut:
        return Cut(THICKNESS_MM, self.segments, self.bone_thickness_mm, start_c, self.mirror,
                   offset_mm=self.offset_mm, cap_mm=self.cap_mm)

    def bath(self, bath_c: float, keep_steps: bool = False):
        """Cook until the coldest meat reaches the pull threshold.

        Returns (minutes, cut, along, snapshots). The cut holds the shortfall below
        the bath; times `along` (the field along the bone's length) it is the meat's
        temperature minus bath_c.
        """
        cut = self.cut(START_C - bath_c)
        s, along = cut.solver, self.axis.ones
        sides = cut.sides((PHYSICS.h_bath, 0.0), (PHYSICS.h_bath, 0.0))
        t, snapshots = 0.0, []
        while bath_c + min(s.T[i][j] for i, j in cut.meat) * along[0] < GOAL_C:
            s.step(sides, model.BATH_STEP_S)
            along = self.axis.relax(along, PHYSICS.h_bath, model.BATH_STEP_S)
            t += model.BATH_STEP_S
            if keep_steps:
                snapshots.append((t / 60, s.T.copy(), along))
        return t / 60, cut, along, snapshots

    def uniform_finish(self, bath_c: float):
        """The cut, uniformly at bath_c, after each step of the sear and rest."""
        cut = self.cut(bath_c)
        for resting, outside_c, h, _, dt in SEAR.steps(PHYSICS):
            air = (PHYSICS.h_air, PHYSICS.air_c)
            cut.solver.step(cut.sides(air if resting else (h, outside_c), air), dt)
            yield cut.solver.T.copy()

    def finish(self, bath_c: float, shortfall: list[list[float]], along: list[float], uniform, cache):
        """Peak temperature of every node from the pull to the end of the rest, as a field."""
        cut = self.cut(0.0)
        s = cut.solver
        s.T = [list(row) for row in shortfall]
        peak = [[bath_c + v * along[0] for v in row] for row in s.T]
        i, j = cut.coldest(peak)
        previous = at_peak = peak
        rest = 0
        for step, (resting, _, h, side_h, dt) in enumerate(SEAR.steps(PHYSICS)):
            if step == len(cache):
                cache.append(next(uniform))
            base = cache[step]
            s.step(cut.sides((h, 0.0), (PHYSICS.h_air, 0.0)), dt)
            along = self.axis.relax(along, side_h, dt)
            a = along[0]
            current = [[u + v * a for u, v in zip(ur, vr)] for ur, vr in zip(base, s.T)]
            if current[i][j] > at_peak[i][j]:
                at_peak = current
            peak = [[max(p, v) for p, v in zip(pr, row)] for pr, row in zip(peak, current)]
            if resting:
                rest += dt
                if rest >= 60 and all(v <= u for row, prev in zip(current, previous) for v, u in zip(row, prev)):
                    break
            previous = current
        return cut, peak, at_peak

    def pull(self, boost_c: float):
        """First bath step for which every meat node reaches the goal during the cook."""
        bath_c = TARGET_C + boost_c
        _, _, _, snapshots = self.bath(bath_c, keep_steps=True)
        uniform, cache = self.uniform_finish(bath_c), []

        def run(i: int):
            minute, shortfall, along = snapshots[i]
            return minute, shortfall, along, *self.finish(bath_c, shortfall, along, uniform, cache)
        lo, hi = 0, len(snapshots) - 1
        while lo < hi:
            mid = (lo + hi) // 2
            _, _, _, cut, peak, _ = run(mid)
            i, j = cut.coldest(peak)
            if peak[i][j] >= GOAL_C:
                hi = mid
            else:
                lo = mid + 1
        return run(lo)


def depth_from(distances_mm: list[float], peaks: list[float], limit_c: float) -> float:
    """How far past limit_c reaches along a line of nodes ordered from a surface inward."""
    for k, p in enumerate(peaks):
        if p <= limit_c:
            return 0.0 if k == 0 else round((distances_mm[k - 1] + distances_mm[k]) / 2, 1)
    return round(distances_mm[-1], 1)


def describe(ribeye: Ribeye, x_mm: float) -> str:
    if ribeye.meat_end_mm - x_mm < 0.75:
        return 'against the bone'
    return f'{round(ribeye.meat_end_mm - x_mm)} mm from the bone'


def planner(boost_c: float | None, steak: Steak) -> model.Cook:
    return model.classic(steak, TARGET_C, SEAR) if boost_c is None else model.hot_and_pull(steak, TARGET_C, boost_c, SEAR)


BOX = Steak(THICKNESS_MM, width_mm=WIDTH_MM, length_mm=LENGTH_MM)  # the bone counted as meat
RULE = Steak(THICKNESS_MM, width_mm=WIDTH_MM, length_mm=LENGTH_MM, bone='middle', bone_mm=BONE_MM)  # what ships
SLAB = Steak(THICKNESS_MM)


def classic_by_layout() -> None:
    rows = []
    variants = [(PRIMARY, name, m) for name, m in (('marrow core', MARROW), ('marrow k 0.22', MARROW_LOW),
                                                   ('marrow k 0.42', MARROW_HIGH), ('solid cortical', None))]
    variants += [(layout, 'marrow core', MARROW) for layout in LAYOUTS if layout != PRIMARY]
    box, slab, rule = planner(None, BOX).minutes, planner(None, SLAB).minutes, planner(None, RULE).minutes
    for layout, name, marrow in variants:
        ribeye = Ribeye(layout, marrow)
        minutes, cut, along, _ = ribeye.bath(TARGET_C)
        s = cut.solver
        coldest, _ = cut.coldest(s.T)

        def temp(x_mm):
            return TARGET_C + s.T[cut.node_near(x_mm)][cut.mid] * along[0]

        end = ribeye.meat_end_mm
        rows.append([layout, name if 'no bone' not in layout else '', round(minutes), 'center' if layout.startswith('no bone') else describe(ribeye, s.xs[coldest] * 1000),
                     round(temp(end / 2) - GOAL_C, 2), round(temp(end - 5) - GOAL_C, 2),
                     round(rule), pct(rule, minutes), round(box), pct(box, minutes), round(slab), pct(slab, minutes)])
    section(f'Classic bath at {TARGET_C:g} C until the coldest meat is at {GOAL_C:g} C',
            table(['layout', 'bone', 'minutes', 'coldest meat, mid-thickness', 'meat mid-lobe reads, C over coldest',
                   '5 mm from bone reads, C over coldest', 'planner, bone in the middle, min', '% off',
                   'bone as meat (180 x 140 box) min', '% off', '51 mm slab min', '% off'], rows),
            '"% off" is positive when the simpler model is too long. The lobe is the meat between the open edge and the bone. '
            'The planner column is its middle-bone rule; for the bone along one edge the planner uses the box instead.')


def pull_by_boost() -> None:
    rows, depths, errors = [], [], []
    ribeye = Ribeye(PRIMARY)
    for boost in sorted(set(model.BOOSTS_C) | {4.0}):
        minute, shortfall, along, cut, peak, at_peak = ribeye.pull(boost)
        s, bath_c = cut.solver, TARGET_C + boost
        coldest, z = cut.coldest(shortfall)
        after, za = cut.coldest(peak)
        end, ze = cut.coldest(at_peak)
        box, slab, rule = planner(boost, BOX), planner(boost, SLAB), planner(boost, RULE)
        errors.append(abs(rule.minutes / minute - 1) * 100)
        rows.append([f'+{boost:g}', round(minute, 2), round(s.xs[coldest] * 1000, 1),
                     round(bath_c + shortfall[coldest][z] * along[0], 2), round(peak[coldest][z], 2),
                     round(s.xs[end] * 1000, 1), round(at_peak[end][ze], 2),
                     round(s.xs[after] * 1000, 1), round(peak[after][za], 2),
                     round(rule.minutes, 2), pct(rule.minutes, minute), round(rule.pulled.core, 1),
                     round(box.minutes), pct(box.minutes, minute), round(slab.minutes), pct(slab.minutes, minute),
                     *cut.fractions(peak)])
        if boost == 3:
            probe_data = minute, shortfall, along, cut
        mm = [x * 1000 for x in s.xs]
        zs_in = [(s.zs[-1] - z) * 1000 for z in reversed(s.zs)]
        lobe, by_bone, seam = cut.node_near(ribeye.meat_end_mm / 2), cut.node_near(ribeye.meat_end_mm - 3), cut.node_near(ribeye.meat_end_mm)
        from_bone = [ribeye.meat_end_mm - x for x in reversed(mm[:seam + 1])]
        pulled = [[bath_c + v * along[0] for v in row] for row in shortfall]
        depths.append([f'+{boost:g}',
                       depth_from(zs_in, pulled[lobe][::-1], OVER_C), depth_from(mm, [row[0] for row in pulled], OVER_C),
                       depth_from(from_bone, [pulled[i][0] for i in range(seam, -1, -1)], OVER_C),
                       depth_from(zs_in, peak[lobe][::-1], OVER_C), depth_from(zs_in, peak[by_bone][::-1], OVER_C),
                       depth_from(mm, [row[0] for row in peak], OVER_C),
                       depth_from(from_bone, [peak[i][0] for i in range(seam, -1, -1)], OVER_C),
                       depth_from(zs_in, peak[lobe][::-1], model.GRAY_C),
                       round(rule.finished.depth_over_mm(OVER_C), 1), round(rule.finished.depth_over_mm(model.GRAY_C), 1)])
    section(f'Central rib, hot then pull with a {SEAR.sear_s:g} s sear per side',
            table(['bath', 'pull min', 'cold x mm', 'pull C', 'peak there C', 'finish cold x mm', 'finish cold C',
                   'lowest peak x mm', 'lowest peak C', 'planner min', '% off', 'planner pull core C',
                   'bone as meat min', '% off', '51 mm slab min', '% off', *SHARES], rows),
            f'First {model.BATH_STEP_S:g} s bath step at which every meat node reaches {GOAL_C:g} C at some point. '
            'Finish samples the entire field when the pull-cold spot peaks. The lowest individual peak can occur '
            f'elsewhere and at another time. Maximum absolute time error {max(errors):.5f}%.')
    section(f'Meat past target + {model.OVERCOOKED_BY_C:g} C ({OVER_C:g} C), mm',
            table(['bath', 'bath only: under the face', 'bath only: in from the open edge', 'bath only: out from the bone',
                   'seared: under the open face, mid-lobe', 'seared: under the face, 3 mm from the bone',
                   'seared: in from the open edge, mid-thickness', 'seared: out from the bone, mid-thickness',
                   f'gray band ({model.GRAY_C:g} C) under the face', 'planner past target', 'planner gray'], depths),
            'Depths at the pull times above: first straight out of the bath, then after the sear and rest. '
            'The bone side is measured from the bone into the meat along the mid-plane.')
    probe(ribeye, *probe_data)


def edge_pulls() -> None:
    ribeye = Ribeye('bone along one edge')
    steak = replace(RULE, bone='edge')
    rows, errors = [], []
    for boost in model.BOOSTS_C:
        minute, shortfall, along, cut, peak, at_peak = ribeye.pull(boost)
        i, j = cut.coldest(shortfall)
        x, z = cut.coldest(peak)
        u, v = cut.coldest(at_peak)
        rule = planner(boost, steak)
        errors.append(abs(rule.minutes / minute - 1) * 100)
        rows.append([boost, round(minute, 2), round(rule.minutes, 2), pct(rule.minutes, minute),
                     round(TARGET_C + boost + shortfall[i][j] * along[0], 2),
                     round(at_peak[u][v], 2), round(peak[x][z], 2), *cut.fractions(peak)])
    section('Edge rib, hot then pull',
            table(['boost C', 'ADI min', 'planner min', '% off', 'cold pull C', 'finish cold C',
                   'lowest peak C', *SHARES], rows),
            f'Same finish and all-meat criterion as the central rib. Maximum absolute time error {max(errors):.5f}%.')


def probe(ribeye, minute, shortfall, along, cut) -> None:
    """What a misplaced probe reads at the pull, +3 C."""
    s, bath_c = cut.solver, TARGET_C + 3.0
    rows = []
    coldest = min(shortfall[i][0] for i in cut.meat_nodes)
    for label, x_mm, j in (('mid-thickness, against the bone', ribeye.meat_end_mm - 1, 0), ('mid-thickness, 10 mm from the bone', ribeye.meat_end_mm - 10, 0),
                           ('mid-thickness, mid-lobe (28 mm from the bone)', ribeye.meat_end_mm / 2, 0),
                           ('mid-thickness, 10 mm in from the open edge', 10, 0),
                           ('5 mm off mid-thickness, 10 mm from the bone', ribeye.meat_end_mm - 10, round(5 / (THICKNESS_MM / 2) * (len(s.zs) - 1))),
                           ('10 mm off mid-thickness, 10 mm from the bone', ribeye.meat_end_mm - 10, round(10 / (THICKNESS_MM / 2) * (len(s.zs) - 1)))):
        value = shortfall[cut.node_near(x_mm)][j]
        rows.append([label, round(bath_c + value * along[0], 1), round((value - coldest) * along[0], 1)])
    section(f'What the probe reads at the +3 C pull ({minute:.0f} min), by where its tip is',
            table(['tip', 'reads, C', 'over the coldest meat, C'], rows))


CASES = (
    (51, 140, 180, 28), (51, 140, 180, 15), (51, 140, 180, 40), (38, 140, 180, 28),
    (38, 110, 150, 15), (51, 180, 140, 28), (64, 150, 200, 28), (25, 120, 160, 15),
    (25, 120, 160, 40), (64, 110, 150, 40), (64, 110, 150, 15), (38, 110, 150, 40),
    (25, 110, 150, 28), (64, 180, 200, 40), (38, 110, 150, 8),
)


def classic_reference(steak: Steak, marrow: Material | None = MARROW) -> float:
    b = steak.bone_mm
    middle = steak.bone == 'middle'
    core = [(b / 2, CORTICAL)] if marrow is None else [(SHELL_MM, CORTICAL), (b / 2 - SHELL_MM, marrow)]
    meat = (steak.width_mm - b) / (2 if middle else 1)
    cut = Cut(steak.thickness_mm, [(meat, MEAT)] + core + ([] if middle else core[::-1]),
              start_c=START_C - TARGET_C, mirror=middle)
    axis = model.axis(steak.length_mm / 2000, 0, model.SIDE_NODES, PHYSICS.conductivity, PHYSICS.diffusivity)
    s, along, seconds = cut.solver, axis.ones, 0.0
    sides = cut.sides((PHYSICS.h_bath, 0.0), (PHYSICS.h_bath, 0.0))
    while TARGET_C + min(s.T[i][j] for i, j in cut.meat) * along[0] < GOAL_C:
        s.step(sides, model.BATH_STEP_S)
        along = axis.relax(along, PHYSICS.h_bath, model.BATH_STEP_S)
        seconds += model.BATH_STEP_S
    return seconds / 60


def rule_check() -> None:
    rows, sensitivity = [], []
    errors = {'middle': [], 'edge': []}
    for t, width, length, b in CASES:
        for position in errors:
            steak = Steak(t, width_mm=width, length_mm=length, bone=position, bone_mm=b)
            rule = planner(None, steak).minutes
            reference = classic_reference(steak)
            errors[position].append(100 * abs(rule / reference - 1))
            rows.append([t, f'{width} x {length}', b, position, round(steak.heated_width_mm, 2),
                         round(rule, 2), round(reference, 2), pct(rule, reference)])
            if position == 'middle' and (t, width, length, b) in CASES[:8]:
                row = [t, f'{width} x {length}', b]
                for marrow in (MARROW_LOW, MARROW_HIGH, None):
                    minutes = classic_reference(steak, marrow)
                    row += [round(minutes, 2), pct(rule, minutes)]
                sensitivity.append(row)
    section('Classic pull time, mid-range marrow',
            table(['thickness mm', 'width x length mm', 'rib mm', 'position', 'effective mm',
                   'planner min', 'ADI min', '% off'], rows),
            'Maximum absolute errors ' + ', '.join(f'{k} {max(v):.5f}%' for k, v in errors.items()) + '. '
            'Centered and edge ribs span the thickness. These are fit and qualification cases, not measured cooks.')
    section('Material uncertainty for a centered rib',
            table(['thickness mm', 'width x length mm', 'rib mm', 'low k min', '% off', 'high k min',
                   '% off', 'solid cortical min', '% off'], sensitivity),
            f'Marrow k from {MARROW_K[0]} to {MARROW_K[1]} W/m K and solid bone are sensitivity cases. '
            'The planner has no material selector.')


if __name__ == '__main__':
    print('# The canonical bone-in ribeye\n')
    defaults()
    print('Longitudinal uncertainty. The 2-D section is at mid-length. A separate 1-D meat factor '
          'approximates heat along the rib. It omits the different axial diffusivity in bone and fat '
          'and end cooling of the uniform finish. Errors below compare with this approximation. '
          'The additional difference from a full 3-D solution is unquantified.\n')
    volume_cm3 = MASS_KG / DENSITY * 1e6
    print(f'{MASS_KG} kg at {DENSITY:g} kg/m^3 is {volume_cm3:.0f} cm^3; at {THICKNESS_MM:g} mm thick, '
          f'{volume_cm3 / (THICKNESS_MM / 10):.0f} cm^2 of footprint, taken as {LENGTH_MM:g} x {WIDTH_MM:g} mm. '
          f'From {START_C:g} C to {TARGET_C:g} C.\n')
    classic_by_layout()
    pull_by_boost()
    edge_pulls()
    rule_check()
