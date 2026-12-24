"""The committed callout proposals for de_highrise (geometry/source_callouts.py) stay usable by the naming mode
and keep to real CS callouts: short, borrowed from an existing map or a Highrise landmark, no invented terms."""
import json
from pathlib import Path

GEOMETRY = Path(__file__).parent / "geometry"

# Every word a proposed fight space or spot may use, with where it comes from. A new name needs its source here.
ALLOWED = {
    "A": "site letter", "B": "site letter", "T": "side", "CT": "side", "Site": "every map", "Spawn": "every map",
    "Top": "vertical qualifier", "Mid": "every map", "Long": "Dust2 Long A", "Doors": "Dust2 Long Doors, Mid Doors, B Doors", "Door": "Dust2 and Mirage Door",
    "Short": "Dust2 Short", "Tunnels": "Dust2 Tunnels", "Car": "Dust2 Car", "Goose": "Dust2 Goose", "Default": "Dust2 Default",
    "Xbox": "Dust2 Xbox", "Catwalk": "Mirage Catwalk", "Underpass": "Mirage Underpass", "Window": "Mirage Window",
    "Connector": "Mirage and Overpass Connector", "Stairs": "Mirage Stairs", "Van": "Mirage Van", "Banana": "Inferno Banana",
    "Library": "Inferno Library", "Balcony": "Inferno Balcony", "Logs": "Inferno Logs", "Coffins": "Inferno Coffins",
    "Ramp": "Inferno T Ramp, Nuke Ramp", "Heaven": "Nuke Heaven", "Hell": "Nuke Hell", "Secret": "Nuke Secret",
    "Vents": "Nuke Vents", "Hut": "Nuke Hut", "Pipe": "Overpass Pipe", "Ladder": "Train Ladder Room", "Room": "Train Ladder Room",
    "Truck": "Cache Truck; the Highrise truck", "Heli": "Highrise landmark", "Deck": "Highrise landmark",
    "Office": "cs_office; the Highrise office", "Bottom": "vertical qualifier",
    "Triple": "Mirage Triple", "Firebox": "Mirage Firebox", "Ninja": "Mirage and Dust2 Ninja", "Box": "Mirage and Dust2 boxes",
    "Barrels": "Overpass Barrels",
}
BANNED = {"front", "back", "north", "south", "east", "west", "inner", "outer", "upper", "lower", "side", "outside", "inside", "of"}


def load() -> dict:
    return json.loads((GEOMETRY / "de_highrise.callouts.json").read_text(encoding="utf-8"))


def test_names_are_short_real_callouts():
    doc = load()
    for level in ("fights", "spots"):
        for g in doc[level]:
            words = g["name"].split()
            assert len(words) <= 2 and len(g["name"]) <= 13, g["name"]
            assert not {w.lower() for w in words} & BANNED, g["name"]
            assert all(w in ALLOWED for w in words), g["name"]


def test_levels_nest_and_names_are_unique():
    doc = load()
    for level in ("swaths", "fights", "spots"):
        names = [g["name"] for g in doc[level]]
        assert len(names) == len(set(names)), level
        assert all(g["reason"] and g["game"] and "in_game_list" in g for g in doc[level])
    swath_areas = [a for g in doc["swaths"] for a in g["areas"]]
    fight_areas = [a for g in doc["fights"] for a in g["areas"]]
    # Swaths and fight spaces cover the same floor once; spots are only the holdable positions inside it.
    assert sorted(swath_areas) == sorted(fight_areas)
    assert len(swath_areas) == len(set(swath_areas))
    swath_of = {a: g["key"] for g in doc["swaths"] for a in g["areas"]}
    fight_of = {a: g["key"] for g in doc["fights"] for a in g["areas"]}
    assert all({swath_of[a] for a in g["areas"]} == {g["parent"]} for g in doc["fights"])
    assert all({fight_of[a] for a in g["areas"]} == {g["parent"]} for g in doc["spots"])
    # Every spot says what it is borrowed from (or that it is a Highrise landmark) and what it is.
    assert all(g["reason"].startswith(("Like ", "A Highrise landmark: ")) for g in doc["spots"])


def test_each_bomb_site_is_its_own_swath():
    sites = {g["key"]: g for g in load()["swaths"]}
    assert {"A site", "B site"} <= set(sites)
    assert sites["A site"]["name"] != sites["B site"]["name"]


def test_every_fight_space_has_a_hand_picked_name():
    names = json.loads((GEOMETRY / "de_highrise.callout-names.json").read_text(encoding="utf-8"))
    folded = {k for k, v in names["fights"].items() if "into" in v}
    assert {str(g["key"]) for g in load()["fights"]} == set(names["fights"]) - folded
