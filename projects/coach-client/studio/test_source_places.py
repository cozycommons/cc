import hashlib
import json
import struct

import pytest

from geometry import source_bsp, source_places
from test_source_bsp import QUAD, tiny_bsp


def tiny_nav() -> bytes:
    """Two areas with no places, connections, spots or ladders: a flat one and one sloping up to the south."""
    head = struct.pack("<IIIIBH", 0xFEEDFACE, 16, 1, 0, 1, 0) + b"\0" + struct.pack("<I", 2)
    tail = b"".join((struct.pack("<4I", 0, 0, 0, 0), b"\0", struct.pack("<I", 0), struct.pack("<H", 0), struct.pack("<2I", 0, 0),
                     struct.pack("<6f", *[0.0] * 6), struct.pack("<I", 0), struct.pack("<I", 0), b"\0"))
    flat = struct.pack("<II8f", 7, 0, 0, 0, 10, 100, 100, 10, 10, 10)
    slope = struct.pack("<II8f", 9, 0, 0, 100, 10, 100, 200, 50, 10, 50)
    return head + flat + tail + slope + tail + struct.pack("<I", 0)


def test_nav_areas_keep_each_corner_height():
    assert source_places.nav_areas(tiny_nav()) == {7: (0, 0, 100, 100, 10, 10, 10, 10), 9: (0, 100, 100, 200, 10, 10, 50, 50)}


def test_places_group_areas_in_metres_and_refuse_another_nav():
    nav = tiny_nav()
    places = {"nav_sha256": hashlib.sha256(nav).hexdigest(), "areas": {"7": "Lobby", "9": "Ramp"}}
    out = source_places.build(tiny_bsp(), nav, places, ["Lobby"])
    assert [p["name"] for p in out["places"]] == ["Lobby", "Ramp"]
    # Source y 100..200 rising to the south becomes round y -5.08..-2.54, high at the low-y edge.
    # Each row leads with the nav area's number.
    assert out["places"][1]["pieces"] == [{"key": 9, "shade": 0, "areas": [[9, 0.0, -5.08, 2.54, -2.54, 1.27, 1.27, 0.254, 0.254]]}]
    assert out["zones"] == [] and out["game_names"] == ["Lobby"]
    with pytest.raises(ValueError):
        source_places.build(tiny_bsp(), nav + b"\0", places, [])


def test_bomb_zone_letters_follow_the_games_entity_order():
    # Both brush entities become bomb zones, in replacements that keep the entity lump's length.
    data = tiny_bsp().replace(b"trigger_multiple", b"func_bomb_target").replace(
        b'"func_brush"\n"model" "*2"\n"origin" "0 0 100"', b'"func_bomb_target"\n"model" "*2"\n"o" "0 0 10"')
    assert len(data) == len(tiny_bsp())
    zones = source_places.bomb_zones(source_bsp.Bsp(data), {"329": "B", "322": "A"})
    assert [z["letter"] for z in zones] == ["A", "B"]
    assert all(z["min"][1] <= z["max"][1] for z in zones)
    assert [z["letter"] for z in source_places.bomb_zones(source_bsp.Bsp(data), {})] == ["?", "?"]


def test_a_nav_area_lands_on_the_floor_it_was_made_for_in_the_viewer():
    """The viewer turns the exported map a quarter turn about y and puts a round point (x, y, z) at scene
    (x, z, y) (cs2-viewer.js, replay-core.js W). A nav area over the tiny map's floor, which lies on one
    side of the x axis only, must cover that same floor and not its mirror image."""
    xs, ys = [p[0] for p in QUAD], [p[1] for p in QUAD]
    assert min(ys) == 0 and max(ys) > 0  # one-sided, so a mirrored result can't pass
    # tiny_nav's header says two areas; keep its layout and make this one area the whole mesh.
    whole = tiny_nav()
    nav = whole[:20] + struct.pack("<I", 1) + struct.pack("<II8f", 1, 0, min(xs), min(ys), 0, max(xs), max(ys), 0, 0, 0) + whole[-68:]
    places = {"nav_sha256": hashlib.sha256(nav).hexdigest(), "areas": {"1": "Floor"}}
    x0, y0, x1, y1 = source_places.build(tiny_bsp(), nav, places, [])["places"][0]["pieces"][0]["areas"][0][1:5]
    area_in_scene = {(x, y) for x in (x0, x1) for y in (y0, y1)}  # scene (x, z)

    blob, _ = source_bsp.convert(tiny_bsp())
    size = struct.unpack_from("<I", blob, 12)[0]
    doc, data = json.loads(blob[20:20 + size]), blob[28 + size:]
    accessor = doc["accessors"][doc["meshes"][0]["primitives"][0]["attributes"]["POSITION"]]
    start = doc["bufferViews"][accessor["bufferView"]]["byteOffset"]
    points = list(struct.iter_unpack("<3f", data[start:start + 12 * accessor["count"]]))
    floor_in_scene = {(round(p[2], 3), round(-p[0], 3)) for p in points}  # a quarter turn: (x, y, z) -> (z, y, -x)
    assert area_in_scene == floor_in_scene


def test_a_place_is_cut_into_rooms_stairs_and_slivers_join_a_neighbour():
    """Five 26 m2 areas in a row and a 1.6 m2 sliver. A patch closes once it passes 55 m2, a sloped area
    never joins a flat one, another place starts its own piece, and the sliver joins its place's neighbour."""
    def square(x: float, low: float, high: float, side: float = 200) -> tuple:
        return (x, 0, x + side, side, low, high, high, low)

    areas = {1: square(0, 0, 0), 2: square(200, 0, 0), 3: square(400, 0, 0), 4: square(600, 0, 64), 5: square(800, 64, 64),
             6: square(600, 0, 0, 50)}
    links = {1: {2}, 2: {1, 3}, 3: {2, 4}, 4: {3, 5, 6}, 5: {4}, 6: {4}}
    place_of = {1: "Hall", 2: "Hall", 3: "Hall", 4: "Hall", 5: "Yard", 6: "Hall"}
    groups = source_places.pieces(areas, links, place_of)
    assert groups == [[1, 2, 3], [4, 6], [5]]
    assert source_places.shades(groups, links) == [0, 1, 0]
    assert source_places.pieces(areas, links, place_of) == groups  # the same split every run
