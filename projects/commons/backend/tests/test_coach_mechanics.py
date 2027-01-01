from __future__ import annotations

from coach import mechanics


class OpenMesh:
    def has_los(self, a, b) -> bool:
        return True


def _track(x: float, yaw: float, speed: float) -> list[list[float]]:
    return [[t, x, 0.0, 100.0, yaw, 0.0, speed] for t in range(0, 6000, 25)]


def _doc() -> dict:
    players = {"me": {"team": "Blue"}, "foe": {"team": "Red"}, "mate": {"team": "Blue"}, "foe2": {"team": "Red"}}
    tracks = {
        "me": _track(0.0, 10.0, 0.0),
        "foe": _track(1000.0, 180.0, 500.0),
        "mate": _track(0.0, 0.0, 0.0),
        "foe2": _track(1500.0, 180.0, 0.0),
    }
    shots = [
        {"t": 3400, "puuid": "me", "view_yaw": 1.0, "view_pitch": 0.0, "speed": 0},
        {"t": 3500, "puuid": "me", "view_yaw": 0.5, "view_pitch": 0.0, "speed": 0},
        {"t": 3600, "puuid": "me", "view_yaw": 0.2, "view_pitch": 0.0, "speed": 0},
        {"t": 4100, "puuid": "mate", "view_yaw": 0.0, "view_pitch": 0.0, "speed": 0},
    ]
    damage = [
        {"t": 3600, "puuid": "me", "victim": "foe", "killed": True},
        {"t": 4200, "puuid": "mate", "victim": "foe2", "killed": True},
    ]
    return {"players": players, "tracks": tracks, "shots": shots, "damage": damage, "rounds": [{"start": 0, "buy_end": 0}]}


def test_duel_side_measures_sight_aim_and_kill_time():
    doc = _doc()
    track = {pid: (rows, [r[0] for r in rows]) for pid, rows in doc["tracks"].items()}
    me_shots = [s for s in doc["shots"] if s["puuid"] == "me"]

    row = mechanics._duel_side(OpenMesh(), track["me"], track["foe"], me_shots, 3600, True)

    assert row is not None
    assert row["h"] == 10.0
    assert row["first_err"] == 1.0
    assert row["kill_time"] == 200.0
    assert round(row["track"], 6) == 0.35


def test_duel_mechanics_compares_focus_with_lobby():
    out = mechanics.duel_mechanics(_doc(), OpenMesh(), "me")

    assert out is not None
    assert {m["key"] for m in out["metrics"]} >= {"h", "v", "peek_speed"}
    assert out["duels"]["you"] == [1, 1]
    assert out["duels"]["lobby"] == [1, 3]
    assert out["movement"]["you"]["still"] == 1.0


def test_duel_mechanics_counts_first_shot_checks():
    doc = _doc()
    doc["shots"] += [
        {"t": 3500, "puuid": "foe", "view_yaw": 180.0, "view_pitch": 0.0, "speed": 0},
        {"t": 4150, "puuid": "foe2", "view_yaw": 180.0, "view_pitch": 0.0, "speed": 0},
    ]
    doc["damage"].insert(0, {"t": 3400, "puuid": "me", "victim": "foe", "part": "head", "killed": False})

    rates = {r["key"]: r for r in mechanics.duel_mechanics(doc, OpenMesh(), "me")["rates"]}

    assert rates["head_height"]["you"] == [1, 1]
    assert rates["first_head"]["you"] == [1, 1]
    assert set(rates) == {"head_height", "first_head"}


def test_off_head_height_fights_join_their_reel():
    out = mechanics.duel_mechanics(_doc(), OpenMesh(), "me")
    sightings = [{**s, "v": -2.5} for s in out["sightings"]] + [{"t": 9999.0, "t_sight": 9000.0, "v": 0.4}]
    fights = [
        {"t_ms": 3600, "reel_tags": ["kill"], "metrics_json": {}},
        {"t_ms": 9999, "reel_tags": ["kill"], "metrics_json": {}},
        {"t_ms": 5000, "reel_tags": ["death"], "metrics_json": {}},
    ]

    mechanics.tag_off_head_height(fights, sightings)

    assert out["sightings"][0]["t"] == 3600.0
    assert fights[0]["reel_tags"] == ["kill", "off_head_height", "missed_first_head"] and fights[0]["metrics_json"]["sight_v_deg"] == -2.5
    assert fights[1]["reel_tags"] == ["kill"] and fights[2]["reel_tags"] == ["death"]


def test_duel_mechanics_needs_the_focus_player_in_a_duel():
    assert mechanics.duel_mechanics(_doc(), OpenMesh(), "nobody") is None


def test_agent_analyze_passes_the_map_collision_resolver(monkeypatch):
    from pathlib import Path
    from types import SimpleNamespace

    from coach import agent_tools, flash_service

    seen = {}

    class FakeReplays:
        def analyze_match(self, uid, game_id, match_id, collision_for=None):
            seen["path"] = collision_for("lotus") if collision_for else None
            return {"ok": True}

    monkeypatch.setattr(agent_tools, "replays_for", lambda client: FakeReplays())
    monkeypatch.setattr(agent_tools, "assets_for", lambda client: "assets")
    monkeypatch.setattr(flash_service, "collision_path", lambda assets, game_id, map_id: Path(f"{assets}/{game_id}/{map_id}"))

    agent_tools.analyze_match(object(), SimpleNamespace(id="u1"), "m1", "valorant")

    assert seen["path"] == Path("assets/valorant/lotus")


def test_high_ground_is_labeled_and_excluded_from_head_height():
    doc = _doc()
    for row in doc["tracks"]["foe"]:
        row[3] += 250
    result = mechanics.duel_mechanics(doc, OpenMesh(), "me")
    assert "head_height" not in {r["key"] for r in result["rates"]}
    fight = {"t_ms": 3600, "metrics_json": {"t_in_round_ms": 3100}}
    mechanics.tag_off_head_height([fight], result["sightings"])
    assert fight["metrics_json"]["height_difference"] == "above you"
    assert fight["metrics_json"]["sight_in_round_ms"] == result["sightings"][0]["t_sight"] - 500
    assert "off_head_height" in fight["reel_tags"]
    for row in doc["tracks"]["me"]:
        row[5] = 25
    result = mechanics.duel_mechanics(doc, OpenMesh(), "me")
    assert next(r for r in result["rates"] if r["key"] == "head_height")["you"] == [0, 1]


def test_duel_mechanics_clamps_lookback_at_buy_end_and_floor_aim_not_excused():
    doc = _doc()
    doc["rounds"] = [{"start": 0, "buy_end": 3000}]
    # Pre-sight shot at 2500ms must not produce a negative reaction time
    doc["shots"] = [
        {"t": 2500, "puuid": "me", "weapon": "Vandal"},
        {"t": 3400, "puuid": "me", "weapon": "Vandal"},
    ]
    result = mechanics.duel_mechanics(doc, OpenMesh(), "me")
    assert result["sightings"][0]["t_sight"] >= 3000
    react = next((m for m in result["metrics"] if m["key"] == "react"), None)
    assert react is None or react["you"] >= 0

    # Aiming -6 deg at the floor while foe is elevated must still count as off head_height
    doc2 = _doc()
    for row in doc2["tracks"]["foe"]:
        row[3] += 250
    for row in doc2["tracks"]["me"]:
        row[5] = -6.0
    result2 = mechanics.duel_mechanics(doc2, OpenMesh(), "me")
    assert next(r for r in result2["rates"] if r["key"] == "head_height")["you"] == [0, 1]
