"""Proposed callouts for a CS:GO map, grouped the way a team calls it: by sightlines and timings.

    uv run --no-project --python 3.12 --with "embreex>=2.17,<3" --with "numpy>=1.24,<2" \
        python geometry/source_callouts.py <map.bsp> [--kills kills.csv] [--names geometry/<map>.callout-names.json]

Measured here, per nav area of the installed .nav:
- timing: seconds from T spawn and from CT spawn, shortest walk over the nav links at 250 u/s, with a
  drop, a jump up and a ladder each costed (see `edge_cost`). The nav's own "earliest occupy" times are
  kept beside them as a check.
- sightlines: which areas see which, by casting rays between standing eye points (64 units above the
  floor) of every pair of areas within SIGHT_UNITS, against the opaque faces of the exported map
  (data/geometry/csgo/<map>.glb). Glass, cut-out textures (fences, grates) and the sky do not block.
  Doors, smokes and players are not in the mesh. Big areas are sampled at several points; a pair sees
  each other when any sample pair has a clear line.
- fights: with --kills (a csq export of bot kills on this map: time since freeze end, side and Source
  position of killer and victim), each kill counted on the nav area under the victim and the killer.

The areas are then grouped three times, each level inside the one above (see `group`), and named from
`--names`, a hand-written file keyed by a group's lowest nav area number: real callouts borrowed from other
maps by role, or an unmistakable Highrise landmark. Fight spaces where bots barely fight fold into a
neighbour, and only the spot candidates that name a real holdable position are kept. Every group carries why
it exists.
Output: geometry/<map>.callouts.json (nav area numbers, names and reasons only, no map geometry).
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import heapq
import json
import math
import os
import struct
from pathlib import Path

import numpy as np

try:
    from geometry.source_bsp import Bsp, entities
except ImportError:  # run as a script from this folder
    from source_bsp import Bsp, entities

RUN = 250.0          # units per second with a knife or pistol
EYE = 64.0           # standing eye above the floor
STEP = 18.0          # a rise a player walks up without jumping
SIGHT_UNITS = 3500.0 # beyond this a sightline is not a fight on this map
UNIT_M = 0.0254


# ---------- nav ----------

def read_nav(data: bytes) -> dict:
    """Every area of a version 16 nav: corners (x0, y0, x1, y1, z_nw, z_ne, z_se, z_sw), directed walk
    links, ladder ids up and down, and the nav's own earliest occupy times (T, CT)."""
    magic, version, _sub, _bsp, _analyzed, places = struct.unpack_from("<IIIIBH", data, 0)
    if magic != 0xFEEDFACE or version != 16:
        raise ValueError("not a version 16 nav mesh")
    p = 19
    for _ in range(places):
        p += 2 + struct.unpack_from("<H", data, p)[0]
    p += 1
    (count,) = struct.unpack_from("<I", data, p)
    p += 4
    areas, links, ladders, occupy = {}, {}, {}, {}
    for _ in range(count):
        ident, _flags, x0, y0, z_nw, x1, y1, z_se, z_ne, z_sw = struct.unpack_from("<II8f", data, p)
        areas[ident] = (x0, y0, x1, y1, z_nw, z_ne, z_se, z_sw)
        links[ident] = set()
        p += 40
        for _ in range(4):
            (n,) = struct.unpack_from("<I", data, p)
            links[ident].update(struct.unpack_from(f"<{n}I", data, p + 4))
            p += 4 + 4 * n
        p += 1 + 17 * data[p]
        (paths,) = struct.unpack_from("<I", data, p)
        p += 4
        for _ in range(paths):
            p += 10
            p += 1 + 5 * data[p]
        p += 2
        ladders[ident] = []
        for direction in ("up", "down"):
            (n,) = struct.unpack_from("<I", data, p)
            ladders[ident] += [(direction, k) for k in struct.unpack_from(f"<{n}I", data, p + 4)]
            p += 4 + 4 * n
        occupy[ident] = struct.unpack_from("<2f", data, p)
        p += 8 + 16
        p += 4 + 5 * struct.unpack_from("<I", data, p)[0]
        p += 4
        p += 1 + 14 * data[p]
    return {"areas": areas, "links": links, "ladders": ladders, "occupy": occupy}


def centre(a) -> tuple[float, float, float]:
    return ((a[0] + a[2]) / 2, (a[1] + a[3]) / 2, sum(a[4:]) / 4)


def edge_cost(a, b) -> float:
    """Seconds to walk from the middle of area a to the middle of b. Falling more than a step costs a
    short landing; climbing more than a step is a jump."""
    (ax, ay, az), (bx, by, bz) = centre(a), centre(b)
    t = math.hypot(bx - ax, by - ay) / RUN
    if bz - az > STEP:
        t += 0.5
    elif az - bz > 2 * STEP:
        t += 0.3
    return t


def walk_graph(nav: dict) -> dict[int, list[tuple[int, float]]]:
    areas = nav["areas"]
    graph = {i: [(j, edge_cost(areas[i], areas[j])) for j in sorted(nav["links"][i]) if j in areas and j != i] for i in areas}
    # A ladder joins the areas that list it, the bottom ones going up and the top ones going down.
    by_ladder: dict[int, dict[str, list[int]]] = {}
    for i, rows in nav["ladders"].items():
        for direction, k in rows:
            by_ladder.setdefault(k, {"up": [], "down": []})[direction].append(i)
    for ends in by_ladder.values():
        for lo in ends["up"]:
            for hi in ends["down"]:
                climb = abs(centre(areas[hi])[2] - centre(areas[lo])[2])
                graph[lo].append((hi, climb / 200 + 0.5))  # climbing speed about 200 u/s
                graph[hi].append((lo, climb / 300 + 0.3))
    return graph


def dijkstra(graph, starts: list[int]) -> dict[int, float]:
    best = {s: 0.0 for s in starts}
    todo = [(0.0, s) for s in starts]
    while todo:
        t, i = heapq.heappop(todo)
        if t > best.get(i, math.inf):
            continue
        for j, c in graph[i]:
            if t + c < best.get(j, math.inf):
                best[j] = t + c
                heapq.heappush(todo, (t + c, j))
    return best


def area_at(areas: dict, x: float, y: float, z: float) -> int | None:
    """The area a point stands on: containing it in x and y with the nearest floor at or below it, else
    the nearest area by its middle."""
    inside = [(abs(z - centre(a)[2]), i) for i, a in areas.items()
              if a[0] - 1 <= x <= a[2] + 1 and a[1] - 1 <= y <= a[3] + 1 and centre(a)[2] - 80 <= z <= centre(a)[2] + 80]
    if inside:
        return min(inside)[1]
    near = min(areas, key=lambda i: sum((u - v) ** 2 for u, v in zip(centre(areas[i]), (x, y, z))))
    return near if sum((u - v) ** 2 for u, v in zip(centre(areas[near]), (x, y, z))) < 200 ** 2 else None


# ---------- sightlines ----------

def load_occluders(glb: Path) -> np.ndarray:
    """Opaque map triangles in Source units, from the viewer's export (glTF frame is Source y, z, x in metres)."""
    data = glb.read_bytes()
    (n,) = struct.unpack_from("<I", data, 12)
    doc = json.loads(data[20:20 + n])
    binary = data[20 + n + 8:]
    def acc(k: int, comps: int) -> np.ndarray:
        a = doc["accessors"][k]
        view = doc["bufferViews"][a["bufferView"]]
        dtype = {5126: np.float32, 5125: np.uint32, 5123: np.uint16}[a["componentType"]]
        start = view.get("byteOffset", 0) + a.get("byteOffset", 0)
        return np.frombuffer(binary, dtype, a["count"] * comps, start).reshape(-1, comps) if comps > 1 else np.frombuffer(binary, dtype, a["count"], start)
    tris = []
    for mesh in doc["meshes"]:
        for prim in mesh["primitives"]:
            mat = doc["materials"][prim["material"]]
            if not mat.get("name", "").startswith("biden:map/") or mat.get("alphaMode", "OPAQUE") != "OPAQUE":
                continue
            pos = acc(prim["attributes"]["POSITION"], 3).astype(np.float64)
            src = np.stack([pos[:, 2], pos[:, 0], pos[:, 1]], axis=1) / UNIT_M
            idx = acc(prim["indices"], 1).astype(np.int64).reshape(-1, 3)
            tris.append(src[idx])
    return np.concatenate(tris).astype(np.float32)


def eye_points(a) -> list[tuple[float, float, float]]:
    """Where a player stands in an area: its middle, and for an area wider than 160 units the middles of
    its quarters too, each at standing eye height above the floor there."""
    x0, y0, x1, y1, z_nw, z_ne, z_se, z_sw = a
    def z_at(u, v):  # bilinear over the corner heights; north is the low-y edge
        return (z_nw * (1 - u) * (1 - v) + z_ne * u * (1 - v) + z_se * u * v + z_sw * (1 - u) * v)
    spots = [(0.5, 0.5)]
    if max(x1 - x0, y1 - y0) > 160:
        spots += [(0.25, 0.25), (0.75, 0.25), (0.25, 0.75), (0.75, 0.75)]
    return [(x0 + u * (x1 - x0), y0 + v * (y1 - y0), z_at(u, v) + EYE) for u, v in spots]


def sightlines(areas: dict, tris: np.ndarray) -> tuple[list[int], np.ndarray]:
    """For every pair of areas within SIGHT_UNITS, the share of their eye-point pairs with a clear line."""
    from embreex import rtcore_scene
    from embreex.mesh_construction import TriangleMesh
    scene = rtcore_scene.EmbreeScene()
    TriangleMesh(scene, tris)
    ids = sorted(areas)
    pts = [np.array(eye_points(areas[i]), dtype=np.float32) for i in ids]
    mids = np.array([centre(areas[i]) for i in ids])
    seen = np.zeros((len(ids), len(ids)), dtype=np.float32)
    for a in range(len(ids)):
        near = np.nonzero(np.linalg.norm(mids[a + 1:] - mids[a], axis=1) < SIGHT_UNITS)[0] + a + 1
        if not len(near):
            continue
        origins, targets, owner = [], [], []
        for b in near:
            for p in pts[a]:
                for q in pts[b]:
                    origins.append(p); targets.append(q); owner.append(b)
        o, t, owner = np.array(origins, np.float32), np.array(targets, np.float32), np.array(owner)
        d = t - o
        hit = scene.run((o + 1e-3 * d).astype(np.float32), (d * (1 - 2e-3)).astype(np.float32),
                        dists=np.ones(len(o), dtype=np.float32), output=1)
        clear = hit["geomID"] == -1
        share = np.bincount(owner, weights=clear, minlength=len(ids)) / np.maximum(np.bincount(owner, minlength=len(ids)), 1)
        seen[a, near] = share[near]
        seen[near, a] = share[near]
    np.fill_diagonal(seen, 1.0)
    return ids, seen


# ---------- measuring ----------

def spawns(bsp: Bsp) -> dict[str, list[tuple[float, float, float]]]:
    ents = entities(bsp.lump(0).decode("latin-1"))
    out = {"T": [], "CT": []}
    for e in ents:
        side = {"info_player_terrorist": "T", "info_player_counterterrorist": "CT"}.get(e.get("classname", ""))
        if side and e.get("origin"):
            out[side].append(tuple(float(v) for v in e["origin"].split()))
    return out


def bomb_boxes(bsp: Bsp, letters: dict[str, str]) -> dict[str, tuple[float, ...]]:
    models = bsp.lump(14)
    targets = [e for e in entities(bsp.lump(0).decode("latin-1")) if e.get("classname") == "func_bomb_target"]
    ordered = [letters[k] for k in sorted(letters, key=int)]
    return {letter: struct.unpack_from("<6f", models, 48 * int(e["model"][1:])) for e, letter in zip(targets, ordered)}


def measure(bsp_path: Path, glb: Path, kills: Path | None, letters: dict[str, str]) -> dict:
    nav_bytes = bsp_path.with_suffix(".nav").read_bytes()
    nav = read_nav(nav_bytes)
    areas = nav["areas"]
    bsp = Bsp(bsp_path.read_bytes())
    graph = walk_graph(nav)
    starts = {side: sorted({area_at(areas, x, y, z) for x, y, z in pts} - {None}) for side, pts in spawns(bsp).items()}
    # The quickest spawn of each side: players race from the spawn nearest where they are going.
    times = {side: dijkstra(graph, ids) for side, ids in starts.items()}
    zones = {}
    for letter, (x0, y0, z0, x1, y1, z1) in bomb_boxes(bsp, letters).items():
        zones[letter] = [i for i, a in areas.items() if x0 <= centre(a)[0] <= x1 and y0 <= centre(a)[1] <= y1 and z0 - 40 <= centre(a)[2] <= z1]
    ids, seen = sightlines(areas, load_occluders(glb))
    fights = {i: {"died": 0, "killed": 0, "t": []} for i in areas}
    rounds = set()
    if kills:
        with kills.open(encoding="utf-8") as f:
            for row in csv.DictReader(f):
                if row["team_kill"] == "true" or not row["victim_x"]:
                    continue
                rounds.add((row["demo_id"], row["round"]))
                v = area_at(areas, float(row["victim_x"]), float(row["victim_y"]), float(row["victim_z"]))
                if v is not None:
                    fights[v]["died"] += 1
                    fights[v]["t"].append(float(row["t"]))
                if row["attacker_x"]:
                    k = area_at(areas, float(row["attacker_x"]), float(row["attacker_y"]), float(row["attacker_z"]))
                    if k is not None:
                        fights[k]["killed"] += 1
    return {"nav": nav, "nav_sha256": hashlib.sha256(nav_bytes).hexdigest(), "graph": graph, "starts": starts,
            "times": times, "zones": zones, "ids": ids, "seen": seen, "fights": fights, "rounds": len(rounds)}


# ---------- grouping ----------

OWNED_S = 8.0     # one side arrives this much earlier: its own ground
LEAN_S = 3.0      # inside this, both sides arrive together: the meeting band
SITE_S = 3.5      # walk from a bomb zone that still counts as on the site
SIDE_S = 3.0      # this much nearer one site than the other: that site's half of the map


def undirected(graph) -> dict[int, set[int]]:
    both = {i: set() for i in graph}
    for i, rows in graph.items():
        for j, _ in rows:
            both[i].add(j)
            both[j].add(i)
    return both


def swath_of(m: dict) -> dict[int, str]:
    """Level 1, by who gets there first and which site it leads to:
    T spawn: Ts arrive OWNED_S or more before CTs. CT spawn: CTs do, away from both sites.
    A site / B site: within SITE_S of a bomb zone on ground CTs reach first.
    The rest is where the sides meet or Ts lean in: split into an approach to A, an approach to B, and
    Mid, which is no more than SIDE_S nearer one site than the other."""
    areas, T, C = m["nav"]["areas"], m["times"]["T"], m["times"]["CT"]
    back = {i: [] for i in m["graph"]}
    for i, rows in m["graph"].items():
        for j, c in rows:
            back[j].append((i, c))
    to = {z: dijkstra(back, ids) for z, ids in m["zones"].items()}  # time to walk to each zone
    out = {}
    for i in areas:
        if i not in T or i not in C:
            continue
        lead = T[i] - C[i]  # positive: CTs arrive first
        da, db = to["A"].get(i, math.inf), to["B"].get(i, math.inf)
        if lead <= -OWNED_S:
            out[i] = "T spawn"
        elif lead > LEAN_S and min(da, db) <= SITE_S:
            out[i] = "A site" if da <= db else "B site"
        elif lead >= OWNED_S:
            out[i] = "CT spawn"
        elif da < db - SIDE_S:
            out[i] = "A approach" if lead <= LEAN_S else "A site"
        elif db < da - SIDE_S:
            out[i] = "B approach" if lead <= LEAN_S else "B site"
        else:
            out[i] = "Mid" if lead <= LEAN_S else "CT spawn"
    return tidy(out, undirected(m["graph"]), size_of(areas), 40.0)


def size_of(areas) -> dict[int, float]:
    return {i: (a[2] - a[0]) * (a[3] - a[1]) * UNIT_M ** 2 for i, a in areas.items()}


def tidy(label: dict[int, str], both, size, smallest_m2: float) -> dict[int, str]:
    """A walkable patch of one label smaller than smallest_m2 takes the label it touches most, so every
    group is one piece of floor rather than islands."""
    for _ in range(3):
        seen, patches = set(), []
        for i in sorted(label):
            if i in seen:
                continue
            patch, edge = [], [i]
            seen.add(i)
            while edge:
                k = edge.pop()
                patch.append(k)
                for j in both[k]:
                    if j in label and j not in seen and label[j] == label[i]:
                        seen.add(j)
                        edge.append(j)
            patches.append(patch)
        changed = False
        for patch in sorted(patches, key=lambda p: sum(size[k] for k in p)):
            if sum(size[k] for k in patch) >= smallest_m2:
                continue
            votes: dict[str, int] = {}
            for k in patch:
                for j in both[k]:
                    if j in label and label[j] != label[k]:
                        votes[label[j]] = votes.get(label[j], 0) + 1
            if votes:
                new = max(sorted(votes), key=votes.get)
                for k in patch:
                    label[k] = new
                changed = True
        if not changed:
            break
    return label


def cluster(members: list[int], both, weight: np.ndarray, sim: np.ndarray, index: dict[int, int],
            stop: float, ok=lambda a, b: True) -> list[list[int]]:
    """Average-linkage merging of walk-adjacent areas: the pair of touching clusters with the highest
    weighted mean similarity merges first, until the best is below `stop`. `ok` can veto a merge."""
    alive = {i: [i] for i in members}
    rows = {i: weight[index[i]] * sim[index[i], [index[j] for j in members]] * weight[[index[j] for j in members]] for i in members}
    pos = {j: n for n, j in enumerate(members)}
    mass = {i: float(weight[index[i]]) for i in members}
    total = {i: rows[i] for i in members}  # per cluster: summed weighted similarity to every member area
    owner = {i: i for i in members}
    def score(a, b):
        return float(sum(total[a][pos[k]] for k in alive[b])) / (mass[a] * mass[b])
    edges = {}
    for i in members:
        for j in both[i]:
            if j in pos and i < j:
                edges[(i, j)] = score(i, j)
    while edges:
        (a, b), s = max(edges.items(), key=lambda kv: (kv[1], -kv[0][0]))
        if s < stop:
            break
        if not ok(alive[a], alive[b]):
            edges[(a, b)] = -1.0
            continue
        alive[a] += alive.pop(b)
        total[a] = total[a] + total.pop(b)
        mass[a] += mass.pop(b)
        for k in alive[a]:
            owner[k] = a
        near = {c for pair in edges for c in pair if (a in pair or b in pair)} - {a, b}
        edges = {p: v for p, v in edges.items() if a not in p and b not in p}
        for c in near:
            edges[(min(a, c), max(a, c))] = score(a, c)
    return sorted(sorted(g) for g in alive.values())


def absorb(groups: list[list[int]], both, size, smallest_m2: float, sim, index) -> list[list[int]]:
    """A group under smallest_m2 joins the touching group it sees most of (one with no neighbour stays)."""
    groups = [list(g) for g in groups]
    stuck: set[int] = set()
    while True:
        owner = {k: n for n, g in enumerate(groups) for k in g}
        small = [n for n, g in enumerate(groups) if g and n not in stuck and sum(size[k] for k in g) < smallest_m2]
        if not small:
            return sorted(sorted(g) for g in groups if g)
        n = min(small, key=lambda n: sum(size[k] for k in groups[n]))
        near = {owner[j] for k in groups[n] for j in both[k] if j in owner and owner[j] != n}
        if not near:
            stuck.add(n)
            continue
        gi = [index[k] for k in groups[n]]
        best = max(sorted(near), key=lambda o: sim[np.ix_(gi, [index[k] for k in groups[o]])].mean())
        groups[best] += groups[n]
        groups[n] = []


FIGHT_SEE = 0.45   # level 2 stops merging when touching floor sees less than this share of the other
FIGHT_LEAD_S = 4.0 # and never joins floor whose arrival lead differs by more than this
FIGHT_MIN_M2 = 25.0
SPOT_LIKE = 0.80   # level 3 stops when neighbouring floor watches the map this differently (cosine)
SPOT_MIN_M2 = 6.0


def group(m: dict) -> dict:
    areas, T, C = m["nav"]["areas"], m["times"]["T"], m["times"]["CT"]
    both = undirected(m["graph"])
    size = size_of(areas)
    index = {i: n for n, i in enumerate(m["ids"])}
    weight = np.array([size[i] for i in m["ids"]])
    seen = m["seen"]
    lead = {i: T[i] - C[i] for i in areas if i in T and i in C}
    swaths = swath_of(m)
    names = sorted(set(swaths.values()))

    def same_window(a, b):
        la = sum(lead[k] * size[k] for k in a) / sum(size[k] for k in a)
        lb = sum(lead[k] * size[k] for k in b) / sum(size[k] for k in b)
        return abs(la - lb) <= FIGHT_LEAD_S
    fights = []
    for name in names:
        members = sorted(i for i, s in swaths.items() if s == name)
        got = cluster(members, both, weight, seen, index, FIGHT_SEE, same_window)
        fights += [(name, g) for g in absorb(got, {i: both[i] & set(members) for i in members}, size, FIGHT_MIN_M2, seen, index)]
    # What each area watches: its sightline share into every fight space, scaled by that space's floor.
    fight_of = {k: n for n, (_, g) in enumerate(fights) for k in g}
    cols = np.zeros((len(m["ids"]), len(fights)))
    for k, n in fight_of.items():
        cols[index[k], n] = size[k]
    watch = seen @ cols
    watch /= np.maximum(cols.sum(0), 1e-9)
    norm = watch / np.maximum(np.linalg.norm(watch, axis=1, keepdims=True), 1e-9)
    like = norm @ norm.T
    spots = []
    for n, (_, g) in enumerate(fights):
        got = cluster(g, both, np.ones(len(m["ids"])), like, index, SPOT_LIKE)
        spots += [(n, s) for s in absorb(got, {i: both[i] & set(g) for i in g}, size, SPOT_MIN_M2, like, index)]
    return {"swaths": swaths, "fights": fights, "spots": spots, "watch": watch, "lead": lead, "size": size, "index": index}


# ---------- naming and output ----------

def _join(words: list[str]) -> str:
    return words[0] if len(words) == 1 else ", ".join(words[:-1]) + " and " + words[-1]


def borrowed(entry: dict) -> str:
    """The opening of a reason: the map a name is borrowed from and the role it is matched on."""
    if entry.get("like"):
        return f"Like {entry['like']}: {entry['why']}. "
    return f"A Highrise landmark: {entry['why']}. " if entry.get("why") else ""


def stored(name: str, known: set[str]) -> str:
    """A note when the game can't store a name as written (NavPlace.db holds names without spaces)."""
    # A Site and B Site are what the game shows for BombsiteA and BombsiteB.
    key = {"asite": "bombsitea", "bsite": "bombsiteb"}.get(name.replace(" ", "").lower(), name.replace(" ", "").lower())
    if not known or key in known:
        return ""
    return " Not in the game's list of place names."


def build(m: dict, g: dict, names: dict, known: set[str] = frozenset()) -> dict:
    """The three levels with names, the nearest NavPlace.db name and a reason for every group."""
    areas, T, C = m["nav"]["areas"], m["times"]["T"], m["times"]["CT"]
    size, index, watch = g["size"], g["index"], g["watch"]
    # A fight space whose entry says "into" is folded into another one of its swath (spawn rooms where bots
    # barely fight), so each name covers one fight.
    by_key = {str(members[0]): n for n, (_, members) in enumerate(g["fights"])}
    target = {}
    for n, (swath, members) in enumerate(g["fights"]):
        entry = names["fights"].get(str(members[0]), {})
        target[n] = by_key[entry["into"]] if "into" in entry else n
        if g["fights"][target[n]][0] != swath:
            raise ValueError(f"fight space {members[0]} folds into another swath")
    fight_names = []
    for n, (swath, members) in enumerate(g["fights"]):
        picked = names["fights"].get(str(g["fights"][target[n]][1][0]))
        fight_names.append(picked or {"name": f"{names['swaths'][swath]['name']} {members[0]}", "game": names["swaths"][swath]["game"]})

    def stats(members: list[int]) -> dict:
        w = np.array([size[k] for k in members])
        died = [t for k in members for t in m["fights"][k]["t"]]
        xyz = np.array([centre(areas[k]) for k in members])
        return {"m2": round(float(w.sum())), "t_s": round(min(T[k] for k in members), 1), "ct_s": round(min(C[k] for k in members), 1),
                "deaths": len(died), "death_median_s": round(float(np.median(died)), 1) if died else None,
                "centre": [round(float(v)) for v in (xyz * w[:, None]).sum(0) / w.sum()]}

    def sees(members: list[int], own: str, top: int = 3) -> list[str]:
        """The names of the fight spaces this floor sees most of, other than its own."""
        w = np.array([size[k] for k in members])
        share = (watch[[index[k] for k in members]] * w[:, None]).sum(0) / w.sum()
        out: list[str] = []
        for n in np.argsort(-share):
            name = fight_names[int(n)]["name"]
            if share[n] >= 0.15 and name != own and name not in out:
                out.append(name)
        return out[:top]

    def timing(s: dict) -> str:
        lead = s["t_s"] - s["ct_s"]
        first = "CTs" if lead > 0 else "Ts"
        gap = f"{abs(lead):.0f} s earlier" if abs(lead) >= 1 else "at the same time"
        return f"Ts can be here at {s['t_s']:.0f} s, CTs at {s['ct_s']:.0f} s ({first} {gap})." if abs(lead) >= 1 else \
            f"Both sides can be here at about {s['t_s']:.0f} s."

    def fights_line(s: dict) -> str:
        if not s["deaths"]:
            return "No bot deaths here."
        return f"{s['deaths']} bot deaths here, half of them by {s['death_median_s']:.0f} s."

    rules = {
        "T spawn": f"Ts arrive {OWNED_S:.0f} s or more before CTs: their own ground.",
        "CT spawn": f"CTs arrive {OWNED_S:.0f} s or more before Ts, away from both sites.",
        "A site": f"Within {SITE_S} s of walking from bomb zone A, on ground CTs reach first.",
        "B site": f"Within {SITE_S} s of walking from bomb zone B, on ground CTs reach first.",
        "A approach": f"Where the sides meet or Ts lean in, and over {SIDE_S:.0f} s nearer A than B.",
        "B approach": f"Where the sides meet or Ts lean in, and over {SIDE_S:.0f} s nearer B than A.",
        "Mid": "Where the sides meet or Ts lean in, about as far from A as from B.",
    }
    swaths = []
    for key in ("T spawn", "Mid", "A approach", "A site", "B approach", "B site", "CT spawn"):
        members = sorted(k for k, s in g["swaths"].items() if s == key)
        if not members:
            continue
        s = stats(members)
        inside = list(dict.fromkeys(fight_names[n]["name"] for n, (sw, _) in enumerate(g["fights"]) if sw == key))
        swaths.append({"key": key, **names["swaths"][key], "areas": members, **s,
                       "reason": f"{rules[key]} {timing(s)} Holds {_join(inside)}."})
    fights, fight_key = [], {}
    for n, (swath, _) in enumerate(g["fights"]):
        if target[n] != n:
            continue
        members = sorted(k for o, (_, ms) in enumerate(g["fights"]) if target[o] == n for k in ms)
        key = g["fights"][n][1][0]
        fight_key[n] = key
        s = stats(members)
        entry = fight_names[n]
        looks = sees(members, entry["name"])
        fights.append({"key": key, "name": entry["name"], "game": entry["game"], **({"like": entry["like"]} if entry.get("like") else {}),
                       "parent": swath, "areas": members, **s, "sees": looks,
                       "reason": borrowed(entry) + (f"Sees {_join(looks)}. " if looks else "Sees little outside itself. ")
                                 + timing(s) + " " + fights_line(s) + stored(entry["name"], known)})
    # Spots are not a partition: only the holdable positions picked by hand (a corner, box, window or ledge with
    # its own view onto a choke and bot deaths there) get one. The rest of the floor stays in its fight space.
    chosen = names.get("spots", {})
    spots = []
    for n, members in g["spots"]:
        pick = chosen.get(str(members[0]))
        if not pick:
            continue
        s = stats(members)
        base = fight_names[n]["name"]
        spots.append({"key": members[0], "name": pick["name"], "game": pick["game"], "like": pick["like"], "parent": fight_key[target[n]],
                      "areas": members, **s, "sees": sees(members, base),
                      "reason": f"Like {pick['like']}: {pick['why']}. In {base}. " + timing(s) + " " + fights_line(s) + stored(pick["name"], known)})
    # Points of interest: a corner, prop or ladder end placed by hand at a map position. The spot is the nav floor
    # within r units of it (and 64 of its height) in the fight space the point stands in, minus floor that
    # already belongs to a spot; when a prop covers all of that, the nearest free area beside it.
    fight_of = {k: f["key"] for f in fights for k in f["areas"]}
    taken = {k for sp in spots for k in sp["areas"]}
    for poi in names.get("points", []):
        x, y, z = poi["at"]
        home = fight_of[area_at(areas, x, y, z + 8)]
        members = sorted(k for k in fight_of if fight_of[k] == home and k not in taken
                         and math.hypot(centre(areas[k])[0] - x, centre(areas[k])[1] - y) <= poi["r"] and abs(centre(areas[k])[2] - z) <= 64)
        if not members:  # a prop can cover the floor around its point: take the nearest free area beside it
            free = [k for k in fight_of if fight_of[k] == home and k not in taken and abs(centre(areas[k])[2] - z) <= 64
                    and math.hypot(centre(areas[k])[0] - x, centre(areas[k])[1] - y) <= 2 * poi["r"]]
            if not free:
                raise ValueError(f"no free floor near {poi['name']}")
            members = [min(free, key=lambda k: math.hypot(centre(areas[k])[0] - x, centre(areas[k])[1] - y))]
        taken.update(members)
        s = stats(members)
        base = next(f["name"] for f in fights if f["key"] == home)
        looks = sees(members, base)
        spots.append({"key": members[0], "name": poi["name"], "game": poi["game"], "like": poi["like"], "parent": home, "areas": members, **s,
                      "sees": looks, "reason": (f"A Highrise landmark: {poi['why']}. " if poi["like"] == "Highrise landmark" else f"Like {poi['like']}: {poi['why']}. ") + f"In {base}. " + (f"Watches {_join(looks)}. " if looks else "")
                                               + timing(s) + " " + fights_line(s) + stored(poi["name"], known)})
    missing = set(chosen) - {str(sp["key"]) for sp in spots}
    if missing:
        raise ValueError(f"named spots not found: {sorted(missing)}")
    return {"swaths": swaths, "fights": fights, "spots": spots}


def main() -> None:
    ap = argparse.ArgumentParser(description="Propose callouts for a CS:GO map from its nav, its map mesh and bot kills.")
    ap.add_argument("bsp", type=Path)
    ap.add_argument("--places", type=Path, required=True, help="csgo-bots maps/<map>/places.json (for the bomb zone letters)")
    ap.add_argument("--kills", type=Path, help="csq export of kills on this map (see the docstring)")
    ap.add_argument("--names", type=Path)
    ap.add_argument("--out", type=Path)
    args = ap.parse_args()
    here = Path(__file__).resolve().parent
    data_dir = Path(os.environ.get("TAPE_STUDIO_DATA") or Path(__file__).resolve().parents[1] / "data")
    places = json.loads(args.places.read_text(encoding="utf-8"))
    m = measure(args.bsp, data_dir / "geometry" / "csgo" / f"{args.bsp.stem}.glb", args.kills, places["bombsites"])
    if places.get("nav_sha256") != m["nav_sha256"]:
        raise SystemExit("places.json was made for another nav")
    g = group(m)
    names = json.loads((args.names or here / f"{args.bsp.stem}.callout-names.json").read_text(encoding="utf-8"))
    # The names the game itself knows (csgo/NavPlace.db, "//" lines are map headings).
    db = args.bsp.resolve().parent.parent / "NavPlace.db"
    known = {w.lower() for w in db.read_text(encoding="latin-1").split() if not w.startswith("//")} if db.is_file() else set()
    levels = build(m, g, names, known)
    for level in levels.values():
        for row in level:
            row["in_game_list"] = not stored(row["name"], known)
    out = {"map": args.bsp.stem, "nav_sha256": m["nav_sha256"], "bot_rounds": m["rounds"],
           "spawn_to_site_s": {side: {z: round(min(m["times"][side][k] for k in ids), 1) for z, ids in m["zones"].items()} for side in ("T", "CT")},
           "nav_occupy_to_site_s": {side: {z: round(min(m["nav"]["occupy"][k][n] for k in ids), 1) for z, ids in m["zones"].items()} for n, side in enumerate(("T", "CT"))},
           "settings": {"run_u_s": RUN, "eye_u": EYE, "sight_u": SIGHT_UNITS, "owned_s": OWNED_S, "lean_s": LEAN_S, "site_s": SITE_S,
                        "side_s": SIDE_S, "fight_see": FIGHT_SEE, "fight_lead_s": FIGHT_LEAD_S, "spot_like": SPOT_LIKE},
           **levels}
    path = args.out or here / f"{args.bsp.stem}.callouts.json"
    text = json.dumps(out, separators=(",", ":"))
    # One group per line keeps diffs readable.
    for level in ("swaths", "fights", "spots"):
        text = text.replace(f'"{level}":[{{', f'"{level}":[\n{{')
    path.write_text(text.replace("},{\"key\"", "},\n{\"key\"") + "\n", encoding="utf-8", newline="\n")
    print(json.dumps({"out": path.as_posix(), "swaths": len(out["swaths"]), "fights": len(out["fights"]), "spots": len(out["spots"]),
                      "bot_rounds": m["rounds"], "spawn_to_site_s": out["spawn_to_site_s"], "nav_occupy_to_site_s": out["nav_occupy_to_site_s"]}))


if __name__ == "__main__":
    main()
