"""Named floor regions and bomb zones of a Source 1 map, for the naming mode of /watch3d?game=csgo.

    python geometry/source_places.py <map.bsp> --places <csgo-bots>/maps/<map>/places.json

The .nav beside the .bsp gives every walkable area's corners and links. The places file (written by csgo-bots,
read only) gives each area's place name, the letter of each bomb zone by its in-game entity number, and the
hash of the nav it was made for; a different nav is refused because area numbers would not line up. The bomb
zones' boxes come from the .bsp. Each place is also cut into room-sized pieces so finer names can be given.
Output: data/geometry/csgo/<map>.places.json, outside git, in the frame viewer rounds use
(web/replay-round.md): metres, Source x, minus Source y, z.
"""

import argparse
import hashlib
import json
import os
import struct
from pathlib import Path

try:
    from geometry.source_bsp import UNIT_M, Bsp, entities
except ImportError:  # run as a script from this folder
    from source_bsp import UNIT_M, Bsp, entities

Corners = tuple[float, float, float, float, float, float, float, float]


def nav_mesh(data: bytes) -> tuple[dict[int, Corners], dict[int, set[int]]]:
    """A CS:GO nav mesh (version 16): each area as x0, y0, x1, y1 and its heights at the north-west,
    north-east, south-east and south-west corners, in map units (north is the low-y edge), and for each
    area the areas a player can walk or drop to from it."""
    magic, version, _sub, _bsp_size, _analyzed, places = struct.unpack_from("<IIIIBH", data, 0)
    if magic != 0xFEEDFACE or version != 16:
        raise ValueError(f"Not a version 16 nav mesh (magic {magic:#x}, version {version})")
    p = 19
    for _ in range(places):
        p += 2 + struct.unpack_from("<H", data, p)[0]
    p += 1  # whether unnamed areas exist
    (count,) = struct.unpack_from("<I", data, p)
    p += 4
    areas: dict[int, Corners] = {}
    links: dict[int, set[int]] = {}
    for _ in range(count):
        ident, _flags, x0, y0, z_nw, x1, y1, z_se, z_ne, z_sw = struct.unpack_from("<II8f", data, p)
        areas[ident] = (x0, y0, x1, y1, z_nw, z_ne, z_se, z_sw)
        links[ident] = set()
        p += 40
        for _ in range(4):  # connections per side
            (n,) = struct.unpack_from("<I", data, p)
            links[ident].update(struct.unpack_from(f"<{n}I", data, p + 4))
            p += 4 + 4 * n
        p += 1 + 17 * data[p]  # hiding spots
        (paths,) = struct.unpack_from("<I", data, p)
        p += 4
        for _ in range(paths):  # encounter paths, each with its spots
            p += 10
            p += 1 + 5 * data[p]
        p += 2  # place
        for _ in range(2):  # ladders up and down
            p += 4 + 4 * struct.unpack_from("<I", data, p)[0]
        p += 8 + 16  # earliest occupy times, light
        p += 4 + 5 * struct.unpack_from("<I", data, p)[0]  # visible areas
        p += 4  # inherits visibility from
        p += 1 + 14 * data[p]  # approach areas
    return areas, links


def nav_areas(data: bytes) -> dict[int, Corners]:
    return nav_mesh(data)[0]


# A piece is a patch of floor small enough to have one name: a room, a stair, a doorway.
PIECE_M2 = 55.0   # a patch stops growing once it is this big
SMALL_M2 = 12.0   # a patch smaller than this joins a neighbour
STEP = 24.0       # units: areas further apart in height than this are on different floors
SLOPE = 12.0      # units: an area whose corners differ by more is a stair or ramp


def pieces(areas: dict[int, Corners], links: dict[int, set[int]], place_of: dict[int, str]) -> list[list[int]]:
    """Every place cut into pieces, each a sorted list of area numbers; the first is the key of the piece.
    Areas join when a player can walk between them and they are in the same place, on the same floor, and
    both flat or both sloped. A patch that grows past PIECE_M2 is closed and the rest starts a new one.
    The result depends only on the nav mesh and the place of each area."""
    size = {i: (a[2] - a[0]) * (a[3] - a[1]) * UNIT_M ** 2 for i, a in areas.items()}
    mid = {i: ((a[0] + a[2]) / 2, (a[1] + a[3]) / 2, sum(a[4:]) / 4) for i, a in areas.items()}
    sloped = {i: max(a[4:]) - min(a[4:]) > SLOPE for i, a in areas.items()}
    both: dict[int, set[int]] = {i: set() for i in areas}
    for i, others in links.items():
        for j in others:
            if j in areas and j != i:
                both[i].add(j)
                both[j].add(i)

    def same_room(i: int, j: int) -> bool:
        return place_of.get(i) == place_of.get(j) and sloped[i] == sloped[j] and abs(mid[i][2] - mid[j][2]) <= STEP

    piece_of: dict[int, int] = {}
    members: dict[int, list[int]] = {}
    for seed in sorted(areas):
        if seed in piece_of or seed not in place_of:
            continue
        members[seed], total, edge = [], 0.0, [seed]
        while edge and total < PIECE_M2:
            # Taking the reachable area nearest to where the patch started keeps patches compact.
            edge.sort(key=lambda k: ((mid[k][0] - mid[seed][0]) ** 2 + (mid[k][1] - mid[seed][1]) ** 2, k))
            i = edge.pop(0)
            piece_of[i] = seed
            members[seed].append(i)
            total += size[i]
            edge.extend(j for j in sorted(both[i]) if j not in piece_of and j not in edge and same_room(i, j))
    # A sliver joins the neighbouring patch of its place that it shares the most links with, or failing
    # that the nearest patch of its place.
    area_of = {key: sum(size[i] for i in group) for key, group in members.items()}
    for key in sorted(members, key=lambda k: (area_of[k], k)):
        if area_of[key] >= SMALL_M2:
            break
        near: dict[int, int] = {}
        for i in members[key]:
            for j in both[i]:
                if j in piece_of and piece_of[j] != key and place_of[j] == place_of[i]:
                    near[piece_of[j]] = near.get(piece_of[j], 0) + 1
        rest = [k for k in members if k != key and place_of[k] == place_of[key]]
        if near or rest:
            here = mid[key]
            into = max(sorted(near), key=lambda k: near[k]) if near else min(
                rest, key=lambda k: (min(sum((a - b) ** 2 for a, b in zip(mid[i], here)) for i in members[k]), k))
            for i in members.pop(key):
                piece_of[i] = into
                members[into].append(i)
            area_of[into] += area_of[key]
    return sorted(sorted(group) for group in members.values())


def shades(groups: list[list[int]], links: dict[int, set[int]], count: int = 4) -> list[int]:
    """A shade number for each piece, so that pieces a player can walk between rarely share one."""
    piece_of = {i: n for n, group in enumerate(groups) for i in group}
    touching: list[set[int]] = [set() for _ in groups]
    for i, others in links.items():
        for j in others:
            if i in piece_of and j in piece_of and piece_of[i] != piece_of[j]:
                touching[piece_of[i]].add(piece_of[j])
                touching[piece_of[j]].add(piece_of[i])
    out = [-1] * len(groups)
    for n in range(len(groups)):
        used = {out[m] for m in touching[n]}
        out[n] = next((c for c in range(count) if c not in used), n % count)
    return out


def bomb_zones(bsp: Bsp, letters: dict[str, str]) -> list[dict]:
    """The box of every func_bomb_target with its letter. `letters` is keyed by the number the running game
    gave each zone. The game numbers entities in the map file's order and skips the ones it never spawns,
    so the numbers differ from the file's but the zones come in the same order."""
    models = bsp.lump(14)
    targets = [e for e in entities(bsp.lump(0).decode("latin-1")) if e.get("classname") == "func_bomb_target"]
    ordered = [letters[k] for k in sorted(letters, key=int)]
    if len(ordered) != len(targets):
        ordered = []
        for target in targets:
            name = target.get("targetname", "").upper().split()
            ordered.append(name[0] if name and name[0] in ("A", "B") else "?")
    zones = []
    for ent, letter in zip(targets, ordered):
        box = struct.unpack_from("<6f", models, 48 * int(ent["model"][1:]))
        zones.append({"letter": letter, "min": metres((box[0], -box[4], box[2])), "max": metres((box[3], -box[1], box[5]))})
    return zones


def metres(values) -> list[float]:
    return [round(v * UNIT_M, 3) for v in values]


def round_frame(area: Corners) -> list[float]:
    """An area in the viewer's round frame, where y is minus Source y. The flip swaps which edge has the
    lower y, so the corner heights trade places north to south: still x0, y0, x1, y1, then the heights at
    (x0, y0), (x1, y0), (x1, y1), (x0, y1)."""
    x0, y0, x1, y1, z_nw, z_ne, z_se, z_sw = area
    return metres((x0, -y1, x1, -y0, z_sw, z_se, z_ne, z_nw))


def build(bsp: bytes, nav: bytes, places: dict, game_names: list[str]) -> dict:
    digest = hashlib.sha256(nav).hexdigest()
    if places.get("nav_sha256") != digest:
        raise ValueError(f"The places file was made for another nav mesh ({places.get('nav_sha256')}, this one is {digest})")
    areas, links = nav_mesh(nav)
    place_of = {int(ident): name for ident, name in places["areas"].items()}
    groups = pieces(areas, links, place_of)
    by_place: dict[str, list[dict]] = {}
    for group, shade in zip(groups, shades(groups, links)):
        # Each area keeps its number so a name can be handed back per nav area.
        by_place.setdefault(place_of[group[0]], []).append(
            {"key": group[0], "shade": shade, "areas": [[i, *round_frame(areas[i])] for i in group]})
    return {
        "nav_sha256": digest,
        "zones": bomb_zones(Bsp(bsp), places.get("bombsites", {})),
        "places": [{"name": name, "pieces": rows} for name, rows in sorted(by_place.items())],
        "game_names": game_names,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Write a Source 1 map's named floor regions and bomb zones for /watch3d?game=csgo.")
    ap.add_argument("bsp", type=Path)
    ap.add_argument("--places", type=Path, required=True, help="csgo-bots maps/<map>/places.json")
    ap.add_argument("--out", type=Path)
    args = ap.parse_args()
    data_dir = Path(os.environ.get("TAPE_STUDIO_DATA") or Path(__file__).resolve().parents[1] / "data")
    out = args.out or data_dir / "geometry" / "csgo" / f"{args.bsp.stem}.places.json"
    # The names the game itself knows; only these can be written into a nav mesh.
    known = args.bsp.resolve().parent.parent / "NavPlace.db"
    game_names = known.read_text(encoding="latin-1").split() if known.is_file() else []
    result = {"map": args.bsp.stem, **build(args.bsp.read_bytes(), args.bsp.with_suffix(".nav").read_bytes(),
                                            json.loads(args.places.read_text(encoding="utf-8")), game_names)}
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, separators=(",", ":")), encoding="utf-8")
    print(json.dumps({"out": out.as_posix(), "places": len(result["places"]), "pieces": sum(len(p["pieces"]) for p in result["places"]),
                      "areas": sum(len(q["areas"]) for p in result["places"] for q in p["pieces"]),
                      "zones": [z["letter"] for z in result["zones"]]}))


if __name__ == "__main__":
    main()
