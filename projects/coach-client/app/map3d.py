"""Rebuild where you can stand on a map from replay movement, with no game files.

Every 10 Hz camera sample of a player on the ground marks floor at that height. The
map is cut into 1 m cells and each cell keeps one floor per height band, so Heaven
over Market or a box top over the ground both survive. The page fills cells nobody
stood in from the minimap and puts walls where the minimap has none.

Heights are the standing floor: replay z is the camera, EYE (76) above the capsule
centre, which is CAPSULE above the floor. CAPSULE is an estimate, not measured
against game geometry; it only shifts every floor by the same amount.
"""

from __future__ import annotations

from collections import defaultdict
from typing import Any

from replay_ingest import EYE

Json = dict[str, Any]
CELL = 100  # cm
CAPSULE = 90  # capsule half height, estimated
BAND = 120  # two heights in one cell further apart than this are separate floors
MIN_SAMPLES = 4  # a floor needs this many grounded samples
AIR = 6  # max |second difference| of z (cm) between 100 ms samples for "on the ground"


def grounded(rows: list[list[float]]) -> list[tuple[float, float, float]]:
    """(x, y, floor z) of samples whose height isn't curving like a jump or a fall.

    Walking up a ramp changes z at a steady rate; a jump's z bends. The second
    difference catches the bend, at the cost of the first and last sample of a run.
    """
    out = []
    for a, b, c in zip(rows, rows[1:], rows[2:]):
        if c[0] - a[0] > 250:  # a gap (death, round end): not a steady run
            continue
        if abs(a[3] - 2 * b[3] + c[3]) <= AIR:
            out.append((b[1], b[2], b[3] - EYE - CAPSULE))
    return out


def floors(docs: list[Json]) -> Json:
    """Floors for one map from its replays: {cell, floors: [[ix, iy, z, samples], ...]}.

    A cell's z is the 80th percentile of its band, so crouching (a lower camera)
    doesn't pull the floor down.
    """
    cells: dict[tuple[int, int], list[float]] = defaultdict(list)
    for doc in docs:
        for rows in doc["tracks"].values():
            for x, y, z in grounded(rows):
                cells[(int(x // CELL), int(y // CELL))].append(z)
    out = []
    for (ix, iy), zs in cells.items():
        zs.sort()
        band = [zs[0]]
        for z in zs[1:] + [float("inf")]:
            if z - band[-1] > BAND:
                if len(band) >= MIN_SAMPLES:
                    out.append([ix, iy, round(band[int(0.8 * (len(band) - 1))]), len(band)])
                band = []
            band.append(z)
    out.sort()
    return {"cell": CELL, "games": len(docs), "floors": out}
