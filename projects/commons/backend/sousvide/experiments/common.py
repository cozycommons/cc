"""Shared helpers for the experiment scripts."""
from __future__ import annotations

from sousvide import model
from sousvide.model import PHYSICS, Finish, Physics, Steak

from .solver2d import Sides, Solver2D, linspace, uniform

NO_SEAR = Finish(0)


def table(headers: list[str], rows: list[list]) -> str:
    """A Markdown table; floats print with the precision they were rounded to."""
    lines = ['| ' + ' | '.join(headers) + ' |', '| ' + ' | '.join('---' for _ in headers) + ' |']
    lines += ['| ' + ' | '.join(str(c) for c in row) + ' |' for row in rows]
    return '\n'.join(lines)


def section(title: str, body: str, note: str = '') -> None:
    print(f'## {title}\n\n{note + chr(10) + chr(10) if note else ""}{body}\n')


def pct(new: float, old: float) -> float:
    return round(100 * (new - old) / old, 1)


def classic_minutes(steak: Steak, target_c: float = 54.5) -> float:
    return model.classic(steak, target_c, NO_SEAR).minutes


def depth_over_mm(r: list[float], peak: list[float], limit_c: float) -> float:
    """Interpolate the innermost crossing of the hot surface layer."""
    for j in range(len(r) - 1, -1, -1):
        if peak[j] <= limit_c:
            if j == len(r) - 1:
                return 0.0
            f = (limit_c - peak[j]) / (peak[j + 1] - peak[j])
            return 1000 * (r[-1] - r[j] - f * (r[j + 1] - r[j]))
    return 1000 * (r[-1] - r[0])


def meat_section(thickness_mm: float, width_mm: float, start_c: float, nx: int = 31,
                 axisymmetric: bool = False, physics: Physics = PHYSICS, *,
                 nz: int = model.NODES, full: bool = False) -> Solver2D:
    """Half-width section, from mid-plane to face or across the full thickness."""
    xs, zs = linspace(0, width_mm / 2000, nx), linspace(-thickness_mm / 2000 if full else 0, thickness_mm / 2000, nz)
    rc = physics.conductivity / physics.diffusivity
    return Solver2D(xs, zs, uniform(nx, nz, physics.conductivity), uniform(nx, nz, rc),
                    start_c, axisymmetric)


def everywhere(h: float, outside_c: float, *, full: bool = False) -> Sides:
    face = (h, outside_c)
    return Sides(x1=face, z0=face if full else None, z1=face)


def defaults() -> None:
    p = PHYSICS
    print(f'Bath h = {p.h_bath:g}, pan h = {p.h_sear:g} at {p.sear_surface_c:g} C, '
          f'air h = {p.h_air:g} at {p.air_c:g} C (W/m² K). Meat k = {p.conductivity:g} W/m K, '
          f'alpha = {p.diffusivity:g} m²/s. Start {Steak(1).start_c:g} C unless varied.\n')
    print(f'Percentages above target + {model.OVERCOOKED_BY_C:g} C and gray (> {model.GRAY_C:g} C) '
          'use peak temperatures by edible volume, including fat and excluding bone. '
          'Line refers to the thickness at the center of the meat or first lobe.\n')


SHARES = ['over line %', 'over section %', 'gray line %', 'gray section %']


def shares(s: Solver2D, peak: list[list[float]], target: float, line: int = 0,
           weights: list[list[float]] | None = None) -> list[float]:
    if weights is None:
        weights = s.integrate(uniform(s.nx, s.nz, 1.0))

    def percent(limit: float, columns) -> float:
        total = sum(sum(weights[i]) for i in columns)
        hot = sum(w for i in columns for w, t in zip(weights[i], peak[i]) if t > limit)
        return round(100 * hot / total, 2)

    return [percent(limit, columns) for limit in (target + model.OVERCOOKED_BY_C, model.GRAY_C)
            for columns in ([line], range(s.nx))]
