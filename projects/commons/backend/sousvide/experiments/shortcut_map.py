"""Question 4: where is the hot bath free, and how sturdy is that boundary?

"Free" means no layer peaks more than 2 C over the target in the bath. The
steak is pulled when its core will coast to within 0.5 C of the target, with no
sear, so the map shows the bath's own effect.

Run from projects/commons/backend/: python -m sousvide.experiments.shortcut_map
"""
from __future__ import annotations

from dataclasses import replace

from sousvide import model
from sousvide.model import Finish, Steak

from .common import PHYSICS, SHARES, defaults, everywhere, meat_section, section, shares, table

NO_SEAR = Finish(0)
THICKNESSES = (15, 25, 38, 51, 64, 75)
TARGETS = (52.0, 54.5, 57.0, 60.0, 65.0)


def pull(steak: Steak, target: float, boost: float) -> model.Cook:
    return model.hot_and_pull(steak, target, boost, NO_SEAR)


def free_boost(steak: Steak, target: float) -> float:
    """Largest boost, to 0.1 C, that leaves no layer more than 2 C over the target."""
    lo, hi = int(10 * model.OVERCOOKED_BY_C), 100
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if pull(steak, target, mid / 10).pulled.depth_over_mm(target + model.OVERCOOKED_BY_C) > 0:
            hi = mid - 1
        else:
            lo = mid
    return lo / 10


def the_map() -> None:
    rows_free, rows_saved = [], []
    for t in THICKNESSES:
        free_row, saved_row = [t], [t]
        for target in TARGETS:
            steak = Steak(t)
            classic = model.classic(steak, target, NO_SEAR).minutes
            boost = free_boost(steak, target)
            minutes = pull(steak, target, boost).minutes
            free_row.append(boost)
            saved_row.append(f'{round(classic - minutes)} of {round(classic)} ({round(100 * (classic - minutes) / classic)} %)')
        rows_free.append(free_row)
        rows_saved.append(saved_row)
    heads = ['thickness mm'] + [f'target {t:g} C' for t in TARGETS]
    section('Largest free boost, C over target', table(heads, rows_free), 'Slabs, no sear.')
    section('Minutes saved at that boost, of the classic time', table(heads, rows_saved))


def by_boost() -> None:
    rows = []
    for name, steak in (('15 mm slab', Steak(15)), ('38 mm slab', Steak(38)),
                        ('canonical ribeye', Steak(51, width_mm=140, length_mm=180, bone='middle')), ('75 mm slab', Steak(75))):
        classic = model.classic(steak, 54.5, NO_SEAR).minutes
        row = [name, round(classic)]
        for boost in (0, 1, 2, 3, 4, 5, 6, 8, 10):
            cook = pull(steak, 54.5, float(boost))
            row.append(f'{round(100 * (classic - cook.minutes) / classic)} % / {cook.pulled.depth_over_mm(54.5 + model.OVERCOOKED_BY_C):.1f}')
        rows.append(row)
    section('Time saved and depth past target, by boost, target 54.5 C',
            table(['steak', 'classic min'] + [f'+{b}' for b in (0, 1, 2, 3, 4, 5, 6, 8, 10)], rows),
            f'Each cell gives percent of classic time saved / mm a side past {54.5 + model.OVERCOOKED_BY_C:g} C at pull. '
            '+0 allows carryover from the warmer outer layers in a target-temperature bath.')


def sensitivity() -> None:
    rows = []
    for label, changes in (('default', {}), ('bath h 60', {'h_bath': 60.0}), ('bath h 200', {'h_bath': 200.0}),
                           ('bath h 500', {'h_bath': 500.0}), ('alpha 1.07e-7', {'diffusivity': 1.07e-7}),
                           ('alpha 1.44e-7', {'diffusivity': 1.44e-7}), ('k 0.37', {'conductivity': 0.37}), ('k 0.51', {'conductivity': 0.51})):
        physics = replace(PHYSICS, **changes)
        row = [label]
        for t in (25, 51):
            steak = Steak(t, physics=physics)
            boost = free_boost(steak, 54.5)
            cook = pull(steak, 54.5, boost)
            at3 = pull(steak, 54.5, 3.0)
            row += [boost, round(cook.pulled.T[-1], 2), round(at3.pulled.T[-1] - 54.5, 2), round(at3.pulled.depth_over_mm(54.5 + model.OVERCOOKED_BY_C), 1)]
        rows.append(row)
    section('How the boundary moves with h and alpha, target 54.5 C',
            table(['constants', '25 mm: free boost', 'surface at pull C', 'surface over target at +3', 'mm past at +3',
                   '51 mm: free boost', 'surface at pull C', 'surface over target at +3', 'mm past at +3'], rows))


def finite_shortcuts() -> None:
    target = 54.5
    rows = []
    for thickness in THICKNESSES:
        steak = Steak(thickness, width_mm=2 * thickness)
        for boost in (free_boost(steak, target), 3, 5):
            cook = pull(steak, target, boost)
            s = meat_section(thickness, steak.width_mm, steak.start_c)
            s.run(everywhere(PHYSICS.h_bath, cook.bath_c), cook.minutes * 60, model.BATH_STEP_S, True)
            rows.append([thickness, boost, round(cook.minutes, 1), *shares(s, s.peak, target)])
    section('Finite strips at pull, width twice thickness',
            table(['thickness mm', 'boost C', 'min', *SHARES], rows),
            'First row per cut uses the centerline free boost. Edges can exceed the limit earlier.')


if __name__ == '__main__':
    print('# Hot-bath shortcut map\n')
    defaults()
    the_map()
    finite_shortcuts()
    by_boost()
    sensitivity()
