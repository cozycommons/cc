"""Read-only floor fidelity check for a local VALORANT replay. See geometry/FIDELITY.md."""
from __future__ import annotations

import argparse
from collections import Counter
import gzip
import json
import os
from pathlib import Path
import re

import numpy as np
from embreex import rtcore_scene
from embreex.mesh_construction import TriangleMesh

import _shared
from map_cover import cover
from geometry.crosshair import load_mesh

# Fixed controls independent of which platforms the supplied match visits.
CONTROLS = {
    "Bind": [
        (8200, -4700, 825), (9525, -4100, 825), (9444, -4476, 600),  # Hookah platforms and intact floor
        (6281, -2494, 373), (5785, -2045, 270), (9589, 1275, 257), (9404, 1146, 300),  # stairs
    ],
}
GAP_CM = 30


def decode(mesh: dict, buf: bytes) -> np.ndarray:
    """Scene v1 uses aligned uint16 XYZ, then UV, then 16 or 32 bit indices."""
    n, start = mesh["verts"], mesh["off"]
    q = np.frombuffer(buf, "<u2", 3 * n, start).reshape(-1, 3)
    lo, hi = np.array(mesh["lo"]), np.array(mesh["hi"])
    xyz = lo + q / 65535 * (hi - lo)
    offset = start + ((6 * n + 3) // 4) * 4 + 4 * n
    idx = np.frombuffer(buf, "<u4" if mesh["wide"] else "<u2", mesh["indices"], offset)
    return xyz[idx.reshape(-1, 3)]


def surfaces(folder: Path, name: str, points: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    with gzip.open(folder / f"{name}.scene.json.gz") as stream:
        manifest = json.load(stream)
    if manifest["version"] != 1:
        raise ValueError("Expected scene format 1")
    scene = rtcore_scene.EmbreeScene()
    repairs = cover(folder, name)
    extra = [np.array(p["vertices"], dtype="f").reshape(-1, 3, 3)
             for p in repairs if "vertices" in p]
    for tier in (0, 1):
        with gzip.open(folder / f"{name}.scene{tier}.bin.gz") as stream:
            buf = stream.read()
        for part in repairs:
            if part["kind"] == "instance":
                mesh = next(m for m in manifest["meshes"] if m["name"] == part["mesh"])
                if mesh["tier"] == tier:
                    matrix = np.asarray(part["matrix"]).reshape(3, 4)
                    extra.append((decode(mesh, buf) @ matrix[:, :3].T + matrix[:, 3]).astype("f"))
        parts = []
        for group in manifest["groups"]:
            if group["tier"] != tier:
                continue
            mesh = manifest["meshes"][group["mesh"]]
            if not group.get("actor") and re.search("Vista|MountainCard|_For_Volumes", mesh["name"], re.I):
                continue
            local = decode(mesh, buf)
            transforms = np.frombuffer(buf, "<f4", 12 * group["n"], group["off"]).reshape(-1, 3, 4)
            for matrix in transforms:
                world = local @ matrix[:, :3].T + matrix[:, 3]
                parts.append(world.astype("f"))
        if parts:
            TriangleMesh(scene, np.concatenate(parts))
    raw = down(scene, points)
    if not extra:
        return raw, raw
    patch = rtcore_scene.EmbreeScene()
    TriangleMesh(patch, np.concatenate(extra))
    return raw, np.minimum(raw, down(patch, points))


def down(scene: rtcore_scene.EmbreeScene, origins: np.ndarray) -> np.ndarray:
    rays = np.zeros_like(origins)
    rays[:, 2] = -1
    hits = scene.run(origins, rays, output=1)
    return np.where(hits["geomID"] < 0, np.inf, hits["tfar"])


def candidates(collision: np.ndarray, drawn: np.ndarray) -> np.ndarray:
    # A surface near standing height corroborates support. Ignore jumps,
    # overhangs, small differences at stair treads, and decorative trim.
    supported = (collision >= 75) & (collision <= 120)
    return supported & (drawn > collision + GAP_CM)


def sample(doc: dict) -> tuple[np.ndarray, list[tuple[int, str]]]:
    # One observation per 25 cm cell so stationary players don't dominate.
    cells = {}
    for pid, rows in doc["tracks"].items():
        agent = doc["players"][pid]["agent"]
        for a, b, c in zip(rows, rows[1:], rows[2:]):
            if c[0] - a[0] <= 250 and abs(a[3] - 2 * b[3] + c[3]) <= 6:
                cells.setdefault(tuple(v // 25 for v in b[1:4]), (b[1:4], (b[0], agent)))
    if not cells:
        raise ValueError("No continuous player tracks")
    return np.array([v[0] for v in cells.values()], dtype="f"), [v[1] for v in cells.values()]


def audit(folder: Path, doc: dict) -> dict:
    name = doc["map"]
    if not re.fullmatch(r"[\w-]+", name):
        raise ValueError("Invalid map name")
    controls = CONTROLS.get(name, [])
    n = len(controls)
    points, observations = sample(doc)
    if controls:
        points = np.vstack([np.asarray(controls, dtype="f"), points])
    collision = down(load_mesh(folder / f"{name}.collision.tri.gz"), points)
    raw, drawn = surfaces(folder, name, points)
    before = candidates(collision, raw)
    after = candidates(collision, drawn)
    locations = Counter()
    examples = {}
    starts = [r["start"] for r in doc["rounds"]]
    for i in np.flatnonzero(after[n:]):
        point = points[n + i]
        cell = tuple(int(v // 100) for v in point)
        locations[cell] += 1
        if cell not in examples:
            at, agent = observations[i]
            rnd = max(0, int(np.searchsorted(starts, at, side="right")) - 1)
            seconds = (at - doc["rounds"][rnd]["buy_end"]) / 1000
            examples[cell] = {"xyz_cm": point.tolist(), "agent": agent, "round": rnd + 1, "seconds": seconds}
    return {
        "map": name,
        "controls": [{"xyz_cm": p, "raw_gap": bool(before[i]),
                      "supported_now": bool(75 <= collision[i] <= 120 and abs(drawn[i] - collision[i]) <= GAP_CM)}
                     for i, p in enumerate(controls)],
        "track_cells": len(points) - n,
        "collision_supported": int(((collision[n:] >= 75) & (collision[n:] <= 120)).sum()),
        "raw_candidates": int(before[n:].sum()),
        "current_candidates": int(after[n:].sum()),
        "inspect": [{"cells": count, **examples[pos]} for pos, count in locations.most_common(10)],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("replay", type=Path, help="Imported replay .json.gz")
    parser.add_argument("--geometry", type=Path)
    args = parser.parse_args()
    folder = args.geometry or Path(os.environ["TAPE_CLIENT_DATA"]) / "geometry"
    with gzip.open(args.replay) as stream:
        report = audit(folder, json.load(stream))
    print(json.dumps(report, indent=2))
    if not report["collision_supported"] or not all(c["supported_now"] for c in report["controls"]):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
