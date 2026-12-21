"""Compare sampled movement floors with vertical intersections of the local mesh.

Run with uv run --with numpy geometry/alignment.py. No game assets leave data/.
"""
from __future__ import annotations

import gzip
import json
import os
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import _shared
import map3d
import replay_ingest


def offsets(triangles: np.ndarray, points: np.ndarray) -> list[float]:
    """Track floor minus highest surface below camera, in cm; ignore vertical faces."""
    low = triangles[:, :, :2].min(axis=1)
    high = triangles[:, :, :2].max(axis=1)
    result = []
    for x, y, z in points:
        selected = triangles[(low[:, 0] <= x) & (high[:, 0] >= x)
                             & (low[:, 1] <= y) & (high[:, 1] >= y)]
        if not len(selected):
            continue
        a, b, c = selected[:, 0], selected[:, 1], selected[:, 2]
        ab, ac = b - a, c - a
        det = ab[:, 0] * ac[:, 1] - ab[:, 1] * ac[:, 0]
        valid = abs(det) > 0.01
        a, ab, ac, det = a[valid], ab[valid], ac[valid], det[valid]
        u = ((x - a[:, 0]) * ac[:, 1] - (y - a[:, 1]) * ac[:, 0]) / det
        v = (ab[:, 0] * (y - a[:, 1]) - ab[:, 1] * (x - a[:, 0])) / det
        height = a[:, 2] + u * ab[:, 2] + v * ac[:, 2]
        hits = height[(u >= -1e-5) & (v >= -1e-5) & (u + v <= 1.00001)
                      & (height <= z + map3d.CAPSULE + replay_ingest.EYE)]
        if len(hits):
            result.append(float(z - hits.max()))
    return result


def main() -> None:
    data = Path(os.environ.get("TAPE_CLIENT_DATA", Path(__file__).resolve().parents[1] / "data"))
    for name in ("Bind", "Lotus", "Abyss", "Summit"):
        points = [p for doc in replay_ingest.load_replays(data, name)
                  for rows in doc["tracks"].values() for p in map3d.grounded(rows)]
        sampled = np.asarray(points)[np.linspace(0, len(points) - 1, min(500, len(points)), dtype=int)]
        with gzip.open(data / "geometry" / f"{name}.tri.gz", "rb") as f:
            triangles = np.frombuffer(f.read(), dtype="<f4").reshape(-1, 3, 3)
        values = offsets(triangles, sampled)
        corrected = np.asarray(values) + replay_ingest.EYE
        report = {"samples": len(sampled), "hits": len(values),
                  "median_cm": float(np.median(values)),
                  "median_absolute_cm": float(np.median(np.abs(values))),
                  "p90_absolute_cm": float(np.percentile(np.abs(values), 90)),
                  "capsule_median_cm": float(np.median(corrected)),
                  "capsule_p90_absolute_cm": float(np.percentile(np.abs(corrected), 90)),
                  "transform": "identity in Unreal cm; viewer (x,z,y)/100"}
        path = data / "geometry" / f"{name}.json"
        metadata = json.loads(path.read_text())
        metadata["alignment"] = report
        path.write_text(json.dumps(metadata))
        print(name, json.dumps(report), flush=True)


if __name__ == "__main__":
    main()
