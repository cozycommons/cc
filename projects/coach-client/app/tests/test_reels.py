from __future__ import annotations

import coaching
import reels


def _make_game(match_id: str, map_name: str, *, with_flash: bool = True, with_untraded: bool = True):
    me = "p-me"
    mate = "p-mate"
    foe = "p-foe"
    match = {
        "metadata": {"match_id": match_id, "map": {"name": map_name}, "started_at": "2026-12-10T20:00:00Z"},
        "players": [
            {"puuid": me, "team_id": "Blue", "agent": {"name": "KAY/O"}},
            {"puuid": mate, "team_id": "Blue", "agent": {"name": "Omen"}},
            {"puuid": foe, "team_id": "Red", "agent": {"name": "Raze"}},
        ],
        "rounds": [{"id": i, "winning_team": "Blue"} for i in range(14)],
        "kills": (
            [
                {
                    "round": 0,
                    "time_in_round_in_ms": 15000,
                    "killer": {"puuid": foe},
                    "victim": {"puuid": me},
                    "location": {"x": 0, "y": 0},
                    "player_locations": [],
                }
            ]
            if with_untraded
            else []
        ),
    }
    doc = {
        "match_id": match_id,
        "map": map_name,
        "started_at": "2026-12-10T20:00:00Z",
        "rounds": [{"start": 0, "buy_end": 10000}],
        "players": {
            me: {"agent": "KAY/O", "team": "Blue", "name": "me"},
            mate: {"agent": "Omen", "team": "Blue", "name": "mate"},
            foe: {"agent": "Raze", "team": "Red", "name": "foe"},
        },
        "tracks": {
            me: [[10000, 0, 0, 100, 0, 0], [20000, 0, 0, 100, 0, 0], [25000, 0, 0, 100, 0, 0]],
            mate: [[10000, 2500, 0, 100, 0, 0], [20000, 2500, 0, 100, 0, 0], [25000, 2500, 0, 100, 0, 0]],
            foe: [[10000, 500, 0, 100, 180, 0], [20000, 500, 0, 100, 180, 0], [25000, 500, 0, 100, 180, 0]],
        },
        "shots": [],
        "flashes": (
            [
                {
                    "t": 20000,
                    "puuid": me,
                    "kind": "kayo_flash_drive_overhand",
                    "x": 0,
                    "y": 0,
                    "z": 176,
                    "path": [[20000, 0, 0, 176], [21000, 600, 0, 190]],
                    "pop": [21000, 600, 0, 190],
                    "hits": [{"puuid": mate, "seconds": 1.8}],
                },
                {
                    "t": 22000,
                    "puuid": me,
                    "kind": "phoenix_curveball_left",
                    "x": 0,
                    "y": 0,
                    "z": 176,
                    "path": [[22000, 0, 0, 176]],
                    "pop": None,
                    "hits": [{"puuid": mate, "seconds": 1.8}],
                },
            ]
            if with_flash
            else []
        ),
        "damage": [],
    }
    return coaching.Game(doc, match, me)


def test_build_reel_flashes_and_untraded_grouped_by_map():
    g1 = _make_game("m1", "Abyss", with_flash=True, with_untraded=True)
    g2 = _make_game("m2", "Bind", with_flash=True, with_untraded=False)
    g3 = _make_game("m3", "Abyss", with_flash=True, with_untraded=True)

    fl = reels.build_reel([g1, g2, g3], "flashes")
    assert fl["kind"] == "flashes"
    assert len(fl["moments"]) == 3
    # Map grouping puts the two Abyss clips consecutively before Bind
    assert [m["map"] for m in fl["moments"]] == ["Abyss", "Abyss", "Bind"]
    assert all(m["open_flashes"] for m in fl["moments"])
    assert all(m["agent"] == "KAY/O" for m in fl["moments"])
    assert all("full-flashed" in m["sentence"].lower() for m in fl["moments"])

    un = reels.build_reel([g1, g2, g3], "untraded")
    assert len(un["moments"]) == 2
    assert all(m["category"] == "untraded" and m["killer"] == "p-foe" for m in un["moments"])

    mix = reels.build_reel([g1, g2, g3], "all")
    assert mix["counts"]["flashes"] == 3
    assert mix["counts"]["untraded"] == 2
    assert len(mix["moments"]) == 5
