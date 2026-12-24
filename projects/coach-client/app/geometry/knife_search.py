"""Suggest up to three forgiving static ZERO/point throws from supplied eye positions."""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np

from knife_sim import AIM_OFFSETS, Collision, Physics, Vec


def aim_at(physics: Physics, eye: Vec, target: Vec) -> list[tuple[float, float]]:
    delta = target - eye
    distance = math.hypot(*delta[:2])
    if distance < 1:
        return []
    yaw = math.degrees(math.atan2(delta[1], delta[0]))
    horizontal = delta[:2] / distance

    def height_error(pitch: float) -> float:
        origin, velocity, gravity = physics.launch(eye, pitch, yaw)
        t = ((target - origin)[:2] @ horizontal) / (velocity[:2] @ horizontal)
        return origin[2] + t * velocity[2] + 0.5 * t**2 * gravity[2] - target[2]

    # The shallow-angle launch fit has not been validated for steep lobs.
    bracket = np.linspace(-10, 25, 36)
    heights = [height_error(float(p)) for p in bracket]
    roots = []
    for lo, hi, h0, h1 in zip(bracket[:-1], bracket[1:], heights[:-1], heights[1:], strict=True):
        if h0 == 0:
            roots.append((float(lo), yaw))
        if h0 * h1 < 0:
            for _ in range(16):
                mid = (lo + hi) / 2
                if height_error(mid) * h0 > 0:
                    lo = mid
                else:
                    hi = mid
            roots.append((float((lo + hi) / 2), yaw))
    if heights[-1] == 0:
        roots.append((float(bracket[-1]), yaw))
    return roots


def search(physics: Physics, collision: Collision, stands: Vec, target: Vec) -> list[dict]:
    results = []
    for eye in stands:
        best = None
        for pitch, yaw in aim_at(physics, eye, target):
            errors = []
            for dp, dy in AIM_OFFSETS:
                hit = collision.impact(*physics.launch(eye, pitch + dp, yaw + dy))
                if hit is None or (error := float(np.linalg.norm(hit - target))) > 1:
                    break
                errors.append(error)
            else:
                result = {
                    "eye_m": eye.tolist(), "pitch_deg": pitch, "yaw_deg": yaw,
                    "nominal_error_m": errors[0], "worst_aim_error_m": max(errors),
                }
                if best is None or rank(result) < rank(best):
                    best = result
        if best is not None:
            results.append(best)
    return sorted(results, key=rank)[:3]


def rank(result: dict) -> tuple[float, float]:
    return result["worst_aim_error_m"], result["nominal_error_m"]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("collision", type=Path, help="Lotus.collision.tri.gz")
    parser.add_argument("calibration", type=Path, help="JSON from knife_replay.py")
    parser.add_argument("stands", type=Path, help="CSV of candidate eye positions in metres, X,Y,Z without a header")
    parser.add_argument("target", nargs=3, type=float, help="Target surface point in metres, X Y Z")
    args = parser.parse_args()
    physics = Physics(**json.loads(args.calibration.read_text(encoding="utf-8"))["physics"])
    stands = np.unique(np.loadtxt(args.stands, delimiter=",", ndmin=2), axis=0)
    target = np.array(args.target)
    if not len(stands) or stands.shape[1] != 3 or not np.isfinite(stands).all() or not np.isfinite(target).all():
        parser.error("stand and target coordinates must be finite X,Y,Z positions")
    print(json.dumps(search(physics, Collision.load(args.collision), stands, target), indent=2))


if __name__ == "__main__":
    main()
