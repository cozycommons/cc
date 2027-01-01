"""Offline, static point-projectile experiment for KAY/O's ZERO/point.

Coordinates use Unreal axes and become metres at the file boundary.
"""

from __future__ import annotations

from dataclasses import dataclass
import gzip
import math
from pathlib import Path

import numpy as np
from numpy.typing import NDArray

Vec = NDArray[np.float64]
AIM_OFFSETS = [(pitch, yaw) for pitch in (0, -0.5, 0.5) for yaw in (0, -0.5, 0.5)]


def direction(pitch: float, yaw: float) -> Vec:
    pitch, yaw = math.radians(pitch), math.radians(yaw)
    return np.array([math.cos(pitch) * math.cos(yaw), math.cos(pitch) * math.sin(yaw), math.sin(pitch)])


def pitch_factors(pitch: float) -> tuple[float, float]:
    return (
        float(np.interp(pitch, [0, 89.5, 90], [1, 0.5, 0.75])),
        float(np.interp(pitch, [0, 89.5, 90], [1, 1.2, 2])),
    )


@dataclass(frozen=True)
class Physics:
    # The shipped Blueprint references these pitch multiplier curves. Base
    # values and the launch angle transform come from the other replay throws.
    speed: float
    gravity: float
    pitch_offset: float
    eye_forward: float
    eye_height: float

    def launch(self, eye: Vec, pitch: float, yaw: float) -> tuple[Vec, Vec, Vec]:
        speed_factor, gravity_factor = pitch_factors(pitch)
        spawn = eye + self.eye_forward * direction(pitch + 1, yaw)
        velocity = self.speed * speed_factor * direction(pitch + self.pitch_offset, yaw)
        return spawn, velocity, np.array([0, 0, -self.gravity * gravity_factor])


@dataclass(frozen=True)
class Collision:
    triangles: NDArray[np.float32]
    low: NDArray[np.float32]
    high: NDArray[np.float32]

    @classmethod
    def from_triangles(cls, triangles: NDArray[np.float32]) -> Collision:
        if triangles.shape[1:] != (3, 3) or not len(triangles):
            raise ValueError("expected a nonempty triangle array with shape (n, 3, 3)")
        return cls(triangles, triangles.min(axis=1), triangles.max(axis=1))

    @classmethod
    def load(cls, path: Path) -> Collision:
        with gzip.open(path, "rb") as compressed:
            triangles = np.frombuffer(compressed.read(), dtype="<f4").reshape(-1, 3, 3) / 100
        return cls.from_triangles(triangles)

    def box(self, lo: Vec, hi: Vec) -> NDArray[np.bool_]:
        return np.all((self.low <= hi) & (self.high >= lo), axis=1)

    def impact(
        self, origin: Vec, velocity: Vec, acceleration: Vec, *, duration: float = 5.0,
    ) -> Vec | None:
        """Return the first two-sided contact with a cooked surface, if any."""
        t = np.linspace(0, duration, round(duration * 128) + 1)[:, None]
        points = origin + t * velocity + 0.5 * t**2 * acceleration
        # Use the whole path to reject distant geometry once, then narrow the
        # candidates for each group of segments.
        envelope = self.box(points.min(axis=0), points.max(axis=0))
        mesh, mesh_low, mesh_high = self.triangles[envelope], self.low[envelope], self.high[envelope]
        for i in range(0, len(points) - 1, 16):
            chunk = points[i : i + 17]
            idx = np.all((mesh_low <= chunk.max(axis=0)) & (mesh_high >= chunk.min(axis=0)), axis=1)
            if not idx.any():
                continue
            triangles = mesh[idx]
            low, high = mesh_low[idx], mesh_high[idx]
            for start, end in zip(chunk[:-1], chunk[1:], strict=True):
                candidates = np.all((low <= np.maximum(start, end)) & (high >= np.minimum(start, end)), axis=1)
                fraction = first_contact(start, end - start, triangles[candidates])
                if fraction is not None:
                    return start + fraction * (end - start)
        return None


def first_contact(start: Vec, step: Vec, triangles: NDArray[np.float32]) -> float | None:
    """Möller–Trumbore against a finite segment. Ignore degenerate triangles."""
    if not len(triangles):
        return None
    base = triangles[:, 0]
    a = triangles[:, 1] - base
    b = triangles[:, 2] - base
    p = np.cross(step, b)
    det = np.einsum("ij,ij->i", a, p)
    valid = np.abs(det) > 1e-10
    inverse = np.divide(1.0, det, out=np.zeros_like(det), where=valid)
    delta = start - base
    u = np.einsum("ij,ij->i", delta, p) * inverse
    q = np.cross(delta, a)
    v = (q @ step) * inverse
    t = np.einsum("ij,ij->i", b, q) * inverse
    hits = valid & (u >= -1e-8) & (v >= -1e-8) & (u + v <= 1 + 1e-8) & (t >= 1e-8) & (t <= 1 + 1e-8)
    return float(t[hits].min()) if hits.any() else None
