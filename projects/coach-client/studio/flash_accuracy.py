import argparse
import bisect
import gzip
import json
import math
import os
import statistics
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import _shared
import flash_sim

Json = dict[str, Any]
STANDING_M_S = 0.5
TRACK_TOLERANCE_MS = 150


@dataclass(frozen=True)
class RecordedThrow:
    map: str
    kind: str
    eye_cm: tuple[float, float, float]
    yaw: float
    pitch: float
    player_vel_m: tuple[float, float, float]
    pop_cm: tuple[float, float, float]

    @property
    def standing(self) -> bool:
        return math.hypot(*self.player_vel_m[:2]) < STANDING_M_S


def _nearest(rows: list, t: float) -> int | None:
    i = bisect.bisect_left([r[0] for r in rows], t)
    near = [j for j in (i - 1, i) if 0 <= j < len(rows)]
    if not near:
        return None
    j = min(near, key=lambda k: abs(rows[k][0] - t))
    return j if abs(rows[j][0] - t) <= TRACK_TOLERANCE_MS else None


def recorded_throws(doc: Json) -> list[RecordedThrow]:
    out = []
    for flash in doc.get("flashes") or []:
        kind = str(flash.get("kind") or "")
        pop = flash.get("pop") or []
        if not kind.startswith("kayo_flash_drive_") or len(pop) < 4:
            continue
        rows = (doc.get("tracks") or {}).get(flash.get("puuid")) or []
        i = _nearest(rows, flash["t"])
        if i is None:
            continue
        before, after = rows[max(i - 1, 0)], rows[min(i + 1, len(rows) - 1)]
        dt = (after[0] - before[0]) / 1000
        vel = ((after[1] - before[1]) / 100 / dt, (after[2] - before[2]) / 100 / dt, 0.0) if dt > 0 else (0.0, 0.0, 0.0)
        pitch = float(rows[i][5])
        aim = flash_sim.direction(flash["yaw"], pitch)
        cast = (flash["x"], flash["y"], flash["z"])
        out.append(RecordedThrow(
            map=str(doc["map"]),
            kind=kind.removeprefix("kayo_flash_drive_"),
            eye_cm=tuple(c - 25.0 * a for c, a in zip(cast, aim)),
            yaw=float(flash["yaw"]),
            pitch=pitch,
            player_vel_m=vel,
            pop_cm=(float(pop[1]), float(pop[2]), float(pop[3])),
        ))
    return out


def pop_error_m(mesh: flash_sim.CollisionMesh | None, throw: RecordedThrow) -> float:
    sim = flash_sim.simulate_flash(mesh, throw.eye_cm, throw.yaw, throw.pitch, throw.kind, throw.player_vel_m)
    return math.dist(sim["pop"][1:], throw.pop_cm) / 100


def summary(errors: list[float]) -> Json:
    if not errors:
        return {"n": 0}
    ordered = sorted(errors)
    return {
        "n": len(ordered),
        "median_m": round(statistics.median(ordered), 2),
        "p90_m": round(ordered[min(len(ordered) - 1, int(0.9 * len(ordered)))], 2),
        "within_1m": round(sum(e < 1 for e in ordered) / len(ordered), 2),
        "within_2m": round(sum(e < 2 for e in ordered) / len(ordered), 2),
    }


def measure(data: Path) -> Json:
    results: list[tuple[RecordedThrow, float]] = []
    for path in sorted((data / "replays").glob("*.json.gz")):
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            doc = json.load(fh)
        mesh = flash_sim.load_map_collision(data, doc["map"])
        if mesh is None:
            continue
        results.extend((throw, pop_error_m(mesh, throw)) for throw in recorded_throws(doc))
    groups = {
        "all": [e for _, e in results],
        "standing overhand": [e for t, e in results if t.standing and t.kind == "overhand"],
        "moving overhand": [e for t, e in results if not t.standing and t.kind == "overhand"],
        "underhand": [e for t, e in results if t.kind == "underhand"],
    }
    return {name: summary(errs) for name, errs in groups.items()}


def main() -> None:
    parser = argparse.ArgumentParser(description="How far simulated KAY/O flash pops land from recorded ones")
    parser.add_argument("--data", type=Path, default=Path(os.environ.get("TAPE_STUDIO_DATA", Path(__file__).resolve().parent / "data")))
    print(json.dumps(measure(parser.parse_args().data), indent=2))


if __name__ == "__main__":
    main()
