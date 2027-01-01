"""A 2-D heat-conduction solver for the offline experiments. Not used by the API.

It solves rho*c*dT/dt = div(k grad T) on a rectangle in (x, z): a cut through a
steak's width and thickness, or, with axisymmetric=True, the (r, z) half-plane
of a round puck. Each side takes its own outside temperature and coefficient,
and k and rho*c can differ per element, which is what the shipped 1-D model
cannot do: a sear on the faces only, or a bone next to the meat.

The grid is vertex-centred, like model.Axis: nodes sit on the boundaries and
own half-width control volumes there. Material is per element (the rectangle
between four nodes), so a bone's edge lies on a node line and conductances
along it add in parallel. Across the interface the two element resistances
are in series through the shared temperature node (the harmonic mean for
equal widths). Time stepping is Douglas-Rachford ADI: implicit in x,
then implicit in z, each a set of tridiagonal solves. The method is first order in time. In the discrete energy
balance x-face convection uses the intermediate field and z-face convection
uses the final field.

Pure Python on purpose: the backend's dependency policy makes numpy more
trouble than the few minutes these runs take.
"""
from __future__ import annotations

from dataclasses import dataclass

from sousvide import thermal


@dataclass(frozen=True)
class Flux:
    inward_w_m2: float


Side = tuple[float, float] | Flux | None


def boundary(side: Side) -> tuple[float, float]:
    """Return h and the temperature-independent part of inward flux, q = source - h*T."""
    if isinstance(side, Flux):
        return 0.0, side.inward_w_m2
    h, outside = side or (0.0, 0.0)
    return h, h * outside


@dataclass
class Sides:
    x0: Side = None  # x = xs[0]: the symmetry plane or axis unless given
    x1: Side = None  # x = xs[-1]: the steak's edge
    z0: Side = None  # z = zs[0]: the mid-plane unless given
    z1: Side = None  # z = zs[-1]: the face


def linspace(lo: float, hi: float, n: int) -> list[float]:
    return [lo] + [lo + (hi - lo) * i / (n - 1) for i in range(1, n - 1)] + [hi]


class Solver2D:
    """Temperatures T[i][j] at node (xs[i], zs[j])."""

    def __init__(self, xs: list[float], zs: list[float], k: list[list[float]], rc: list[list[float]],
                 start_c: float, axisymmetric: bool = False):
        """k[ex][ez] and rc[ex][ez] are conductivity and rho*c of the element between nodes ex..ex+1, ez..ez+1."""
        self.xs, self.zs = xs, zs
        nx, nz = len(xs), len(zs)
        self.nx, self.nz = nx, nz
        xm = [(a + b) / 2 for a, b in zip(xs, xs[1:])]  # element midpoints: control-volume faces
        zm = [(a + b) / 2 for a, b in zip(zs, zs[1:])]

        def span(lo: float, hi: float) -> float:  # area of [lo, hi] along x, per unit length or per radian
            return (hi * hi - lo * lo) / 2 if axisymmetric else hi - lo
        # wx[i][s]: the part of node i's control volume inside element i-1 (s=0) or i (s=1).
        wx = [[span(xm[i - 1], xs[i]) if i else 0.0, span(xs[i], xm[i]) if i < nx - 1 else 0.0] for i in range(nx)]
        wz = [[zs[j] - zm[j - 1] if j else 0.0, zm[j] - zs[j] if j < nz - 1 else 0.0] for j in range(nz)]
        face_x = [xm[i] if axisymmetric else 1.0 for i in range(nx - 1)]
        self.edge_x = [xs[0] if axisymmetric else 1.0, xs[-1] if axisymmetric else 1.0]

        self._wx, self._wz = wx, wz
        self.C = self.integrate(rc)
        # gx[i][j] joins (i, j) to (i+1, j); gz[i][j] joins (i, j) to (i, j+1).
        self.gx = [[sum(k[i][ez] * wz[j][t] for t, ez in ((0, j - 1), (1, j)) if 0 <= ez < nz - 1)
                    * face_x[i] / (xs[i + 1] - xs[i]) for j in range(nz)] for i in range(nx - 1)]
        self.gz = [[sum(k[ex][j] * wx[i][s] for s, ex in ((0, i - 1), (1, i)) if 0 <= ex < nx - 1)
                    / (zs[j + 1] - zs[j]) for j in range(nz - 1)] for i in range(nx)]
        self.area_x = [sum(wz[j]) for j in range(nz)]  # of an x-side, owned by row j (times edge_x)
        self.area_z = [sum(wx[i]) for i in range(nx)]  # of a z-side, owned by column i
        self.T = [[start_c] * nz for _ in range(nx)]
        self.peak = [list(row) for row in self.T]
        self.water: dict[tuple[str, int, int], tuple[float, float]] = {}
        self._setup: tuple | None = None
        self._key: tuple | None = None

    def integrate(self, values: list[list[float]]) -> list[list[float]]:
        """Lump an element density onto nodes, including partial cells at seams."""
        out = [[0.0] * self.nz for _ in self.xs]
        for i, col in enumerate(values):
            for j, value in enumerate(col):
                for x in (i, i + 1):
                    for z in (j, j + 1):
                        out[x][z] += value * self._wx[x][1 + i - x] * self._wz[z][1 + j - z]
        return out

    def _prepare(self, sides: Sides, dt: float):
        nx, nz, C, gx, gz = self.nx, self.nz, self.C, self.gx, self.gz
        hx0, qx0 = boundary(sides.x0)
        hx1, qx1 = boundary(sides.x1)
        hz0, qz0 = boundary(sides.z0)
        hz1, qz1 = boundary(sides.z1)
        bx0 = [hx0 * self.edge_x[0] * a for a in self.area_x]
        bx1 = [hx1 * self.edge_x[1] * a for a in self.area_x]
        bz0 = [hz0 * a for a in self.area_z]
        bz1 = [hz1 * a for a in self.area_z]
        # Heat arriving from outside per second, by node.
        source = [[0.0] * nz for _ in range(nx)]
        for j in range(nz):
            source[0][j] += self.edge_x[0] * self.area_x[j] * qx0
            source[-1][j] += self.edge_x[1] * self.area_x[j] * qx1
        for i in range(nx):
            source[i][0] += self.area_z[i] * qz0
            source[i][-1] += self.area_z[i] * qz1
        # Thomas factors for each x-line (fixed j) and each z-line (fixed i).
        x_lines = []
        for j in range(nz):
            off = [dt * gx[i][j] for i in range(nx - 1)]
            diag = [C[i][j] + (off[i - 1] if i else 0.0) + (off[i] if i < nx - 1 else 0.0) for i in range(nx)]
            diag[0] += dt * bx0[j]
            diag[-1] += dt * bx1[j]
            x_lines.append(_factor(diag, off))
        z_lines = []
        for i in range(nx):
            off = [dt * gz[i][j] for j in range(nz - 1)]
            diag = [C[i][j] + (off[j - 1] if j else 0.0) + (off[j] if j < nz - 1 else 0.0) for j in range(nz)]
            diag[0] += dt * bz0[i]
            diag[-1] += dt * bz1[i]
            z_lines.append(_factor(diag, off))
        return bz0, bz1, source, x_lines, z_lines

    def advance(self, stage: thermal.Stage, dt: float, face: thermal.Face = 'both',
                exposed: thermal.Stage | None = None, edge: bool = True) -> None:
        """Full thickness, half width. Each exposed boundary node owns its film."""
        side = stage.exposed(exposed)
        bottom = side if face == 'b' else stage
        top = side if face == 'a' else stage
        sides = Sides(x1=(side.h, 0.0) if edge else None, z0=(bottom.h, 0.0), z1=(top.h, 0.0))
        source = [[0.0] * self.nz for _ in self.xs]
        depth = (self.zs[-1] - self.zs[0]) / 2
        for j, surface in ((0, bottom), (-1, top)):
            for i, area in enumerate(self.area_z):
                source[i][j] = area * self._source(surface, i, j, depth, dt, 'z')
        if edge:
            for j, area in enumerate(self.area_x):
                q = self._source(side, -1, j, self.xs[-1] - self.xs[0], dt, 'x')
                source[-1][j] += q * area * self.edge_x[1]
        self.step(sides, dt, track_peak=True, sources=source)

    def _source(self, stage: thermal.Stage, i: int, j: int, depth: float, dt: float, axis: str) -> float:
        key = (axis, i, j)
        initial = thermal.inventory(depth)
        water = self.water.get(key, initial)
        q, self.water[key] = stage.flux(self.T[i][j], water, dt, sum(initial) - sum(water))
        return q

    def step(self, sides: Sides, dt: float, track_peak: bool = False, *,
             sources: list[list[float]] | None = None) -> None:
        key = (sides.x0, sides.x1, sides.z0, sides.z1, dt)
        if key != self._key:
            self._setup, self._key = self._prepare(sides, dt), key
        bz0, bz1, source, x_lines, z_lines = self._setup
        if sources is not None:
            source = sources
        nx, nz, C, gz, T = self.nx, self.nz, self.C, self.gz, self.T
        # kz[i][j]: heat leaving node (i, j) along z per second, at the old temperatures.
        kz = []
        for i in range(nx):
            t, g = T[i], gz[i]
            row = [0.0] * nz
            for j in range(nz - 1):
                flow = g[j] * (t[j] - t[j + 1])
                row[j] += flow
                row[j + 1] -= flow
            row[0] += bz0[i] * t[0]
            row[-1] += bz1[i] * t[-1]
            kz.append(row)
        # Implicit in x.
        star = [[0.0] * nz for _ in range(nx)]
        for j in range(nz):
            w, inv, off = x_lines[j]
            d = [C[i][j] * T[i][j] + dt * (source[i][j] - kz[i][j]) for i in range(nx)]
            for i in range(1, nx):
                d[i] -= w[i] * d[i - 1]
            prev = d[-1] * inv[-1]
            star[-1][j] = prev
            for i in range(nx - 2, -1, -1):
                prev = (d[i] + off[i] * prev) * inv[i]
                star[i][j] = prev
        # Implicit in z.
        for i in range(nx):
            w, inv, off = z_lines[i]
            c, s, q = C[i], star[i], kz[i]
            d = [c[j] * s[j] + dt * q[j] for j in range(nz)]
            for j in range(1, nz):
                d[j] -= w[j] * d[j - 1]
            out = [0.0] * nz
            out[-1] = d[-1] * inv[-1]
            for j in range(nz - 2, -1, -1):
                out[j] = (d[j] + off[j] * out[j + 1]) * inv[j]
            T[i] = out
        if track_peak:
            self.peak = [[max(p, t) for p, t in zip(pr, tr)] for pr, tr in zip(self.peak, T)]

    def run(self, sides: Sides, seconds: float, dt: float, track_peak: bool = False) -> None:
        if dt <= 0 or seconds < 0:
            raise ValueError("Expected a positive step and a nonnegative duration")
        steps = int(seconds / dt)
        for _ in range(steps):
            self.step(sides, dt, track_peak)
        remainder = seconds - steps * dt
        if remainder > 0:
            self.step(sides, remainder, track_peak)


def _factor(diag: list[float], off: list[float]) -> tuple[list[float], list[float], list[float]]:
    """Thomas elimination of the symmetric tridiagonal matrix with diagonal diag and off-diagonals -off."""
    n = len(diag)
    b = list(diag)
    w = [0.0] * n
    for i in range(1, n):
        w[i] = -off[i - 1] / b[i - 1]
        b[i] += w[i] * off[i - 1]
    return w, [1.0 / x for x in b], off


def uniform(nx: int, nz: int, value: float) -> list[list[float]]:
    return [[value] * (nz - 1) for _ in range(nx - 1)]
