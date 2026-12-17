import argparse
import gzip
import json
import math
import os
import statistics
from collections import defaultdict
from pathlib import Path
from typing import Any

import _shared
import flash_sim
import meta

Json = dict[str, Any]
HIGH_RANKS = {"Immortal", "Radiant"}
CELL_CM = 600
COVER_SHARE = 0.8
MAX_SPOTS = 16
Z_CELL_CM = 250
EYE_Z_CM = 76


class FloorHeights:
    def __init__(self, samples: list[tuple[float, float, float]]):
        self.cells: dict[tuple[int, int], list[float]] = defaultdict(list)
        for x, y, z in samples:
            self.cells[(math.floor(x / Z_CELL_CM), math.floor(y / Z_CELL_CM))].append(z)

    def eye_z(self, x: float, y: float) -> float | None:
        cx, cy = math.floor(x / Z_CELL_CM), math.floor(y / Z_CELL_CM)
        near = [z for dx in (-1, 0, 1) for dy in (-1, 0, 1) for z in self.cells.get((cx + dx, cy + dy), [])]
        return round(statistics.median(near) + EYE_Z_CM, 1) if near else None


def track_samples(replays: Path, map_name: str) -> list[tuple[float, float, float]]:
    samples = []
    for path in sorted(replays.glob("*.json.gz")):
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            doc = json.load(fh)
        if doc.get("map") != map_name:
            continue
        samples.extend((r[1], r[2], r[3]) for rows in doc["tracks"].values() for r in rows)
    return samples


def site_spots(points: list[list[float]], floors: FloorHeights) -> list[Json]:
    cells: dict[tuple[int, int], list[list[float]]] = defaultdict(list)
    for x, y in points:
        cells[(round(x / CELL_CM), round(y / CELL_CM))].append([x, y])
    spots, covered = [], 0
    for members in sorted(cells.values(), key=len, reverse=True):
        if len(spots) == MAX_SPOTS or covered >= COVER_SHARE * len(points):
            break
        covered += len(members)
        x = statistics.fmean(p[0] for p in members)
        y = statistics.fmean(p[1] for p in members)
        z = floors.eye_z(x, y)
        if z is not None:
            spots.append({"x": round(x), "y": round(y), "eye_z": z, "share": round(len(members) / len(points), 3)})
    return spots


def build(coverage_rows: list[Json], floors: FloorHeights, callouts: list[tuple[str, float, float]]) -> Json:
    by_site: dict[str, list[list[float]]] = defaultdict(list)
    rounds: dict[str, int] = defaultdict(int)
    for row in coverage_rows:
        if row.get("rank") not in HIGH_RANKS:
            continue
        on_site = [p for p in row.get("def_entry") or [] if meta.site_of(meta.nearest(callouts, {"x": p[0], "y": p[1]})) == row["site"]]
        if on_site:
            by_site[row["site"]].extend(on_site)
            rounds[row["site"]] += 1
    return {
        "rank": "Immortal+",
        "rounds": dict(sorted(rounds.items())),
        "sites": {site: site_spots(points, floors) for site, points in sorted(by_site.items())},
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Weighted defender holds per site from the Immortal+ corpus")
    parser.add_argument("maps", nargs="+")
    parser.add_argument("--data", type=Path, default=Path(os.environ.get("TAPE_CLIENT_DATA", Path(__file__).resolve().parent / "data")))
    args = parser.parse_args()
    flash_sim.HOLDS_DIR.mkdir(exist_ok=True)
    callouts = meta.world_callouts(json.loads((args.data / "maps.json").read_text(encoding="utf-8")))
    for map_name in args.maps:
        rows = json.loads((args.data / "meta" / "coverage" / f"{map_name}.json").read_text(encoding="utf-8"))
        holds = build(rows, FloorHeights(track_samples(args.data / "replays", map_name)), callouts[map_name])
        out = flash_sim.HOLDS_DIR / f"{map_name.lower()}.json"
        out.write_text(json.dumps(holds, separators=(",", ":")) + "\n", encoding="utf-8", newline="\n")
        print(map_name, holds["rounds"], {s: len(v) for s, v in holds["sites"].items()})


if __name__ == "__main__":
    main()
