"""Experimental surface balance. SI units, Celsius and seconds throughout."""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal

ModelVersion = Literal['v1', 'v2']
Phase = Literal['bath', 'oven', 'sear', 'rest']
Face = Literal['a', 'b', 'both']

LATENT = 2.26e6  # J/kg
FILM = 0.32  # kg/m² of mobile surface water
PAN_C = 215.0
PAN_ARC = 0.25  # assumed fraction of a turning cylinder in contact at any instant
SIGMA = 5.670374419e-8
EMISSIVITY = 0.95


def intervals(seconds: float, step_s: float):
    """Land exactly on the next flip, pull or end of rest."""
    if seconds < 0 or step_s <= 0:
        raise ValueError('Invalid stage duration or step')
    count = int(seconds / step_s)
    for _ in range(count):
        yield step_s
    if seconds > count * step_s:
        yield seconds - count * step_s


def vapor_kpa(c: float) -> float:
    return 0.61078 * math.exp(17.27 * c / (237.3 + c))


@dataclass(frozen=True, slots=True)
class Stage:
    phase: Phase
    outside_c: float
    h: float
    evaporate: bool = True

    def exposed(self, other: Stage | None) -> Stage:
        return other or (air(22, 10) if self.phase == 'sear' else self)

    def exchange(self, c: float) -> float:
        a, b = self.outside_c + 273.15, c + 273.15
        return self.h + EMISSIVITY * SIGMA * (a + b) * (a * a + b * b)

    def crust(self, c: float, loss: float) -> float:
        """Temperature drop across a thin, quasi-steady dry rind in the oven."""
        if self.phase != 'oven':
            return 0.0
        # Empirical resistance per kg/m² lost increases with oven superheat.
        resistance = min(0.12, 0.00026 * max(10, self.outside_c - 90) * loss)
        h = self.exchange(c)
        return (self.outside_c - c) * (resistance * h) / (1 + resistance * h)

    def equilibrium(self, core: float, water: tuple[float, float], dt: float, loss: float) -> float:
        """Zero net flux for the current oven film and rind."""
        lo, hi = core, self.outside_c
        for _ in range(12):
            mid = (lo + hi) / 2
            if self.flux(mid, water, dt, loss)[0] > self.h * mid:
                lo = mid
            else:
                hi = mid
        return hi

    def flux(self, c: float, water: tuple[float, float], dt: float, loss: float = 0) -> tuple[float, tuple[float, float]]:
        """Return source in q = source - h*T_new, and updated film and reserve (kg/m²).

        Radiation and evaporation use the previous surface. Contact replaces the
        exposed air and wall view. Coefficients and mobile water are provisional.
        """
        source = self.h * self.outside_c
        if self.phase == 'bath':
            return source, water
        pan = self.phase == 'sear'
        if not pan:
            drop = self.crust(c, loss)
            source = self.h * c + self.exchange(c) * (self.outside_c - c - drop)
        if not self.evaporate:
            return source, water
        film, reserve = water
        supply = min(reserve, (FILM - film) * (1 - math.exp(-dt / 360)))
        film += supply
        # Air entering the oven carries the same water vapour as the room (50% RH).
        ambient = 0.5 * vapor_kpa(self.outside_c if self.phase == 'rest' else 22)
        gradient = max(0.0, vapor_kpa(min(c, 100)) - ambient)
        transfer = 150.0 if pan else (6.0 if self.phase == 'rest' else 1.65) * self.h
        latent = min(film * LATENT / dt, transfer * gradient * film / (film + 0.04))
        return source - latent, (max(0.0, film - latent * dt / LATENT), reserve - supply)


def inventory(depth_m: float) -> tuple[float, float]:
    return FILM, 140 * depth_m


def oven(c: float, h: float) -> Stage:
    # v1 h includes radiation and its wet-surface correction.
    return Stage('oven', c, h * 0.55)


def pan(h: float, pan_c: float = PAN_C) -> Stage:
    return Stage('sear', pan_c, h * 0.35)


def air(c: float, h: float, evaporate: bool = True) -> Stage:
    return Stage('rest', c, h * 0.5, evaporate)
