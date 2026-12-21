"""Where your crosshair was when each enemy first came into view, on the map's local collision mesh.

For every round and every pair of opponents, the first 10 Hz track sample at which the line from one
player's eye to the other's head or body clears the collision mesh counts as first sight; the angle
between the viewer's aim and the enemy's head at that sample is the crosshair error. All ten players
are measured the same way, so you are compared with your own lobby in the same game.

Limits: the mesh is static (no doors, smokes, walls or other abilities), eyes and heads are the
capsule centre plus 76 cm (crouching is ignored), and samples are 100 ms apart, so "first sight" can
be up to 100 ms late. The first SPAWN_S seconds after barriers drop are skipped: players often see
each other through spawn barriers then. Nothing here leaves data/.

Output: data/crosshair/<match_id>.json per replay on a map with <Map>.collision.tri.gz. The server
reads those files (aim.py); it starts this script after each replay import and at startup, so
nobody runs it by hand. It rewrites a file only when VERSION, the mesh build or the replay changes.

Run: uv run --no-project --python 3.12 --with "embreex>=2.17,<3" --with "numpy>=1.24,<2" python -I geometry/crosshair.py [match_id ...]
(embreex 2.17 is built against numpy 1.x)
(TAPE_CLIENT_DATA points at the data folder; no ids means every replay that needs it)
"""
from __future__ import annotations

import gzip
import json
import math
import os
import sys
from pathlib import Path

import numpy as np

VERSION = 2
EYE = 76  # cm above the track's capsule centre, as in replay_coach.EYE
BODY = 20  # a second target point a little above the centre, for a body peeking without its head
MAX_CM = 5000  # beyond 50 m a first sight is mostly across the map and not a fight
MIN_CM = 150
SPAWN_S = 3.0  # skipped after barriers drop
NEAR_S = 0.15  # an enemy sample must be this close in time to the viewer's


def load_mesh(path: Path):
    """An Embree scene of the collision triangles (Unreal cm)."""
    from embreex import rtcore_scene
    from embreex.mesh_construction import TriangleMesh

    tris = np.frombuffer(gzip.decompress(path.read_bytes()), dtype="<f4").reshape(-1, 3, 3)
    scene = rtcore_scene.EmbreeScene()
    TriangleMesh(scene, np.ascontiguousarray(tris, dtype=np.float32))
    return scene


def clear(scene, a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """True for each segment a-b that nothing in the mesh crosses (ends trimmed by 0.1% each)."""
    d = b - a
    origin = (a + 1e-3 * d).astype(np.float32)
    hit = scene.run(origin, (d * (1 - 2e-3)).astype(np.float32), dists=np.ones(len(a), dtype=np.float32), output=1)
    return hit["geomID"] == -1


def angles(eye: np.ndarray, yaw: np.ndarray, pitch: np.ndarray, target: np.ndarray) -> tuple[np.ndarray, ...]:
    """(total, |yaw error|, pitch error) degrees between each view and its target point."""
    d = target - eye
    yaw_to = np.degrees(np.arctan2(d[:, 1], d[:, 0]))
    pitch_to = np.degrees(np.arctan2(d[:, 2], np.hypot(d[:, 0], d[:, 1])))
    y, p = np.radians(yaw), np.radians(pitch)
    view = np.stack([np.cos(p) * np.cos(y), np.cos(p) * np.sin(y), np.sin(p)], axis=1)
    cos = (view * d).sum(1) / np.linalg.norm(d, axis=1)
    total = np.degrees(np.arccos(np.clip(cos, -1, 1)))
    return total, np.abs((yaw_to - yaw + 180) % 360 - 180), pitch_to - pitch


def first_sights(doc: dict, match: dict, scene) -> list[dict]:
    team = {p: i["team"] for p, i in doc["players"].items()}
    tracks = {p: np.array(rows, dtype=np.float64) for p, rows in doc["tracks"].items() if rows}
    starts = np.array([r["buy_end"] for r in doc["rounds"]], dtype=np.float64)
    ends = np.array([r["start"] for r in doc["rounds"][1:]] + [math.inf])
    n = len(starts)
    death = {p: np.full(n, math.inf) for p in tracks}
    for k in match.get("kills") or []:
        if k["round"] < n and k.get("time_in_round_in_ms") is not None and k["victim"]["puuid"] in death:
            death[k["victim"]["puuid"]][k["round"]] = starts[k["round"]] + k["time_in_round_in_ms"]
    out = []
    for me, rows in tracks.items():
        t = rows[:, 0]
        rnd = np.searchsorted(starts, t, side="right") - 1
        ok = rnd >= 0
        r0 = np.where(ok, rnd, 0)
        ok &= (t >= starts[r0] + SPAWN_S * 1000) & (t < ends[r0]) & (t < death[me][r0])
        for foe, frows in tracks.items():
            if team[foe] == team[me]:
                continue
            ft = frows[:, 0]
            j = np.clip(np.searchsorted(ft, t), 1, len(ft) - 1)
            j = np.where(np.abs(ft[j - 1] - t) <= np.abs(ft[j] - t), j - 1, j)
            m = ok & (np.abs(ft[j] - t) <= NEAR_S * 1000) & (t < death[foe][r0])
            f = frows[j]
            cm = np.hypot(f[:, 1] - rows[:, 1], f[:, 2] - rows[:, 2])
            m &= (cm >= MIN_CM) & (cm <= MAX_CM)
            idx = np.flatnonzero(m)
            if not len(idx):
                continue
            eye = rows[idx, 1:4] + [0, 0, EYE]
            head = f[idx, 1:4] + [0, 0, EYE]
            body = f[idx, 1:4] + [0, 0, BODY]
            seen = clear(scene, eye, head) | clear(scene, eye, body)
            idx, eye, head = idx[seen], eye[seen], head[seen]
            # Samples are in time order, so the first index of each round is that round's first sight.
            _, first = np.unique(rnd[idx], return_index=True)
            idx, eye, head = idx[first], eye[first], head[first]
            total, yaw, pitch = angles(eye, rows[idx, 4], rows[idx, 5], head)
            for k, i in enumerate(idx):
                r = int(rnd[i])
                out.append({"round": r, "t": round((t[i] - starts[r]) / 1000, 1), "player": me, "enemy": foe,
                            "m": round(float(cm[i]) / 100, 1), "deg": round(float(total[k]), 1),
                            "yaw": round(float(yaw[k]), 1), "pitch": round(float(pitch[k]), 1),
                            "at": [round(float(v)) for v in rows[i, 1:4]], "view": [round(float(rows[i, 4]), 1), round(float(rows[i, 5]), 1)],
                            "foe": [round(float(v)) for v in f[i, 1:4]]})
    return sorted(out, key=lambda s: (s["round"], s["t"]))


def stale(data: Path, replay: Path, mesh_build: str) -> bool:
    try:
        old = json.loads((data / "crosshair" / f"{replay.name.split('.')[0]}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return True
    return (old.get("version"), old.get("mesh"), old.get("replay_bytes")) != (VERSION, mesh_build, replay.stat().st_size)


def run(data: Path, ids: list[str]) -> None:
    replays = sorted((data / "replays").glob("*.json.gz"))
    if ids:
        replays = [p for p in replays if p.name.split(".")[0] in ids]
    meshes: dict[str, object] = {}
    # Map by map, so each mesh is loaded once.
    docs = sorted(((json.loads(gzip.decompress(p.read_bytes()))["map"], p) for p in replays), key=lambda x: x[0])
    for _, replay in docs:
        doc = json.loads(gzip.decompress(replay.read_bytes()))
        geometry = data / "geometry" / f"{doc['map']}.collision.tri.gz"
        meta_path = geometry.with_name(f"{doc['map']}.collision.json")
        if not geometry.is_file() or not meta_path.is_file():
            continue
        build = json.loads(meta_path.read_text(encoding="utf-8")).get("build", "")
        if not stale(data, replay, build):
            continue
        match_path = data / "matches" / f"{doc['match_id']}.json"
        if not match_path.is_file():
            continue
        match = json.loads(match_path.read_text(encoding="utf-8"))
        if doc["map"] not in meshes:
            meshes.clear()  # one map's BVH at a time keeps memory near 1 GB
            meshes[doc["map"]] = load_mesh(geometry)
        sights = first_sights(doc, match, meshes[doc["map"]])
        out = data / "crosshair" / f"{doc['match_id']}.json"
        out.parent.mkdir(exist_ok=True)
        tmp = out.with_suffix(".tmp")
        tmp.write_text(json.dumps({"version": VERSION, "match_id": doc["match_id"], "map": doc["map"], "mesh": build,
                                   "replay_bytes": replay.stat().st_size, "spawn_s": SPAWN_S, "sights": sights},
                                  separators=(",", ":")), encoding="utf-8")
        tmp.replace(out)
        print(f"{doc['map']} {doc['match_id'][:8]}: {len(sights)} first sights", flush=True)


if __name__ == "__main__":
    run(Path(os.environ["TAPE_CLIENT_DATA"]), sys.argv[1:])
