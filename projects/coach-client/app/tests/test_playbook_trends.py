from __future__ import annotations

import coaching
import playbook
import trends


def _sample_match(match_id: str, map_name: str, date_iso: str, *, kills: int = 16, deaths: int = 14, won: bool = True):
    me = "p-me"
    mate = "p-mate"
    foe = "p-foe"
    return {
        "metadata": {"match_id": match_id, "map": {"name": map_name}, "started_at": date_iso},
        "players": [
            {"puuid": me, "team_id": "Blue", "agent": {"name": "KAY/O"}, "tier": {"name": "Gold 1"}, "stats": {"kills": kills, "deaths": deaths}},
            {"puuid": mate, "team_id": "Blue", "agent": {"name": "Omen"}, "tier": {"name": "Gold 1"}, "stats": {"kills": 10, "deaths": 12}},
            {"puuid": foe, "team_id": "Red", "agent": {"name": "Raze"}, "tier": {"name": "Gold 2"}, "stats": {"kills": 12, "deaths": 14}},
        ],
        "teams": [
            {"team_id": "Blue", "won": won, "rounds": {"won": 13 if won else 9, "lost": 9 if won else 13}},
            {"team_id": "Red", "won": not won, "rounds": {"won": 9 if won else 13, "lost": 13 if won else 9}},
        ],
        "rounds": [{"id": i, "winning_team": "Blue" if won else "Red"} for i in range(14)],
        "kills": [
            {
                "round": 0,
                "time_in_round_in_ms": 15000,
                "killer": {"puuid": foe},
                "victim": {"puuid": me},
                "location": {"x": 0, "y": 0},
                "player_locations": [],
            }
        ],
    }


def _sample_game(match: dict):
    me = "p-me"
    mate = "p-mate"
    foe = "p-foe"
    doc = {
        "match_id": match["metadata"]["match_id"],
        "map": match["metadata"]["map"]["name"],
        "started_at": match["metadata"]["started_at"],
        "rounds": [{"start": 0, "buy_end": 10000}],
        "players": {
            me: {"agent": "KAY/O", "team": "Blue", "name": "me"},
            mate: {"agent": "Omen", "team": "Blue", "name": "mate"},
            foe: {"agent": "Raze", "team": "Red", "name": "foe"},
        },
        "tracks": {
            me: [[10000, 0, 0, 100, 0, 0], [25000, 0, 0, 100, 0, 0]],
            mate: [[10000, 600, 0, 100, 0, 0], [25000, 600, 0, 100, 0, 0]],
            foe: [[10000, 900, 0, 100, 180, 0], [25000, 900, 0, 100, 180, 0]],
        },
        "shots": [],
        "flashes": [
            {
                "t": 20000,
                "puuid": me,
                "kind": "kayo_flash_drive_underhand",
                "x": 0,
                "y": 0,
                "z": 176,
                "hits": [{"puuid": foe, "seconds": 2.0}],
            }
        ],
        "damage": [],
    }
    return coaching.Game(doc, match, me)


def test_playbook_auto_and_custom_override():
    m1 = _sample_match("m1", "Abyss", "2026-12-10T20:00:00Z")
    saved_flashes = [{"id": "f1", "map": "Abyss", "name": "A Main RMB bank", "kind": "underhand"}]
    pb = playbook.build_playbook("Abyss", "KAY/O", [m1], {"p-me"}, {}, {}, saved_flashes)
    assert pb["map"] == "Abyss"
    assert pb["agent"] == "KAY/O"
    assert "A Main RMB bank" in pb["attack"]
    assert not pb["is_custom"]

    custom = {"Abyss": {"KAY/O": {"attack": "Knife A Main, pop-flash Lamps.", "defense": "Play anti-flash A Back."}}}
    pb2 = playbook.build_playbook("Abyss", "KAY/O", [m1], {"p-me"}, {}, custom, saved_flashes)
    assert pb2["is_custom"]
    assert pb2["attack"] == "Knife A Main, pop-flash Lamps."
    assert pb2["defense"] == "Play anti-flash A Back."

    pb_ph = playbook.build_playbook("Abyss", "Phoenix", [m1], {"p-me"}, {}, custom, saved_flashes)
    assert "Curveball" in pb_ph["attack"]


def test_trends_series_chronological_and_metrics():
    m1 = _sample_match("m1", "Abyss", "2026-12-08T20:00:00Z", kills=10, deaths=20, won=False)
    m2 = _sample_match("m2", "Bind", "2026-12-10T20:00:00Z", kills=20, deaths=10, won=True)
    g1 = _sample_game(m1)
    g2 = _sample_game(m2)
    out = trends.build_trends([m2, m1], [g2, g1], {"p-me"})
    assert out["matches_total"] == 2
    assert out["replays_total"] == 2
    by_key = {s["key"]: s for s in out["series"]}
    duel = by_key["duel_win"]
    assert [p["match_id"] for p in duel["points"]] == ["m1", "m2"]
    assert [p["value"] for p in duel["points"]] == [33, 67]
    assert by_key["tradeable_up"]["current"] == 100
    assert by_key["flash_clean"]["current"] == 100
