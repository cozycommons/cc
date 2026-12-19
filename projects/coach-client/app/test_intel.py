import copylint
import intel


def _sample_round():
    # t0 = 10_000 ms; Skye sprints toward KAY/O from t=40s..43s (within 32.5 m), Jett spots Skye at 39s,
    # Skye kills KAY/O at 45s while KAY/O faces 173 deg away and Skye aims 0.8 deg off.
    t0 = 10_000
    me_rows = [[t0 + s * 1000, 0, 0, 0, 180, 0] for s in range(35, 46)]
    mate_rows = [[t0 + s * 1000, 0, 1800 if s < 47 else 700, 0, 0, 0] for s in range(35, 50)]
    # Enemy sprints from x=3000 down to x=1500 between 40s and 43s (5.0 m/s)
    enemy_rows = []
    for k in range(110):
        t_s = 35.0 + k * 0.1
        if t_s < 40.0:
            x = 3000.0
        elif t_s <= 43.0:
            x = 3000.0 - (t_s - 40.0) * 500.0
        else:
            x = 1500.0
        enemy_rows.append([round(t0 + t_s * 1000), x, 0, 0, 180, 0])
    doc = {
        "match_id": "m1",
        "map": "Bind",
        "rounds": [{"start": 0, "buy_end": t0}],
        "players": {
            "me": {"team": "Blue", "agent": "KAY/O"},
            "mate": {"team": "Blue", "agent": "Jett"},
            "foe": {"team": "Red", "agent": "Skye"},
        },
        "tracks": {"me": me_rows, "mate": mate_rows, "foe": enemy_rows},
        "shots": [{"t": t0 + 38_000, "puuid": "foe"}],
        "flashes": [],
    }
    match = {
        "kills": [
            {"round": 0, "time_in_round_in_ms": 45_000,
             "killer": {"puuid": "foe"}, "victim": {"puuid": "me"},
             "weapon": {"name": "Ghost"}},
        ],
    }
    sights = {
        "sights": [
            {"round": 0, "t": 39.0, "player": "mate", "enemy": "foe", "m": 18.0, "deg": 12.0},
            {"round": 0, "t": 44.7, "player": "foe", "enemy": "me", "m": 15.0, "deg": 0.8},
            {"round": 0, "t": 44.7, "player": "me", "enemy": "foe", "m": 15.0, "deg": 173.7},
        ],
    }
    return doc, match, sights


def test_round_intel_extracts_footsteps_spots_enemy_saw_and_timing():
    doc, match, sights = _sample_round()
    out = intel.round_intel(doc, match, 0, {"me"}, sights)
    assert out["sound_radius_m"] == 32.5
    assert any(s[1] == "foe" and s[4] > 3.5 for s in out["steps"])
    assert len(out["fights"]) == 1
    f = out["fights"][0]
    assert f["kind"] == "death" and f["enemy"] == "foe" and f["enemy_agent"] == "Skye"
    kinds = [c["kind"] for c in f["clues"]]
    assert "shot" in kinds and "spotted" in kinds and "footsteps" in kinds
    assert f["enemy_saw"]["enemy_deg"] == 0.8 and f["enemy_saw"]["you_deg"] == 173.7
    assert f["timing"]["vulnerable"]["reason"] == "sprinting"
    assert f["timing"]["teammate_sync"]["nearest_m"] == 18.0
    assert f["timing"]["teammate_sync"]["better_t"] == 47.0
    texts = [c["text"] for c in f["clues"]] + [
        f["enemy_saw"]["text"], f["timing"]["vulnerable"]["text"],
        f["timing"]["teammate_sync"]["text"], f["timing"]["summary"],
    ]
    assert not copylint.lint_text(texts)


def test_detect_falls_handles_abyss_plunge_and_self_kill():
    t0 = 10_000
    # Grounded players at z=0; me plunges to z=-900 at -10 m/s around t=20s
    mate_rows = [[t0 + s * 1000, 0, 0, 0, 0, 0] for s in range(15, 25)]
    me_rows = [
        [t0 + 19_000, 0, 0, 0, 0, 0],
        [t0 + 19_500, 0, 0, -200, 0, 0],
        [t0 + 20_000, 0, 0, -700, 0, 0],
        [t0 + 20_200, 0, 0, -900, 0, 0],
    ]
    doc = {
        "rounds": [{"start": 0, "buy_end": t0}],
        "players": {"me": {"team": "Blue", "agent": "KAY/O"}, "mate": {"team": "Blue", "agent": "Jett"}},
        "tracks": {"me": me_rows, "mate": mate_rows},
        "shots": [], "flashes": [],
    }
    out = intel.round_intel(doc, {"kills": []}, 0, {"me"})
    assert out["falls"] == [{"puuid": "me", "t": 20.2}]
    assert out["fights"] and out["fights"][0]["kind"] == "fall" and out["fights"][0]["t"] == 20.2
    assert not copylint.lint_text([out["fights"][0]["timing"]["summary"]])


def test_smoke_between_marks_fight_clue_and_obscured_sightline():
    doc = {
        "match_id": "m_sm",
        "map": "Bind",
        "rounds": [{"start": 0, "buy_end": 10000}],
        "players": {
            "me": {"team": "Blue", "agent": "KAY/O"},
            "foe": {"team": "Red", "agent": "Omen"},
        },
        "tracks": {
            "me": [[15000, 0, 0, 100, 0, 0], [16000, 0, 0, 100, 0, 0]],
            "foe": [[15000, 1600, 0, 100, 180, 0], [16000, 1600, 0, 100, 180, 0]],
        },
        "shots": [],
        "flashes": [],
        "utility": [
            {"t": 12000, "end": 27000, "round": 0, "kind": "smoke", "agent": "Omen",
             "x": 800, "y": 50, "z": 100, "radius": 450},
        ],
    }
    match = {
        "kills": [{"round": 0, "time_in_round_in_ms": 6000,
                   "killer": {"puuid": "foe"}, "victim": {"puuid": "me"},
                   "weapon": {"name": "Phantom"}}],
    }
    sights = {"sights": [{"round": 0, "t": 5.5, "player": "foe", "enemy": "me", "deg": 3.0}]}
    out = intel.round_intel(doc, match, 0, {"me"}, sights)
    f0 = out["fights"][0]
    assert any(c["kind"] == "smoke" for c in f0["clues"])
    assert f0["enemy_saw"]["smoked"] is True
    assert not copylint.lint_text([f0["enemy_saw"]["text"], *(c["text"] for c in f0["clues"])])


def test_replay_ingest_utility_and_50hz_combat_windows():
    import replay_ingest

    assert replay_ingest._classify_utility("Default__Zone_Wraith_4_Smoke_C") == ("smoke", "Omen", 450, 15_000)
    assert replay_ingest._classify_utility("Default__GameObject_Smonk_NewSmoke_C") == ("smoke", "Clove", 420, 13_500)
    assert replay_ingest._classify_utility("Default__GameObject_Sarge_4_Smoke_ProductionNEW_C") == ("smoke", "Brimstone", 420, 19_500)
    assert replay_ingest._classify_utility("Default__GameObject_Thorne_E_Wall_Segment_Fortifying_C") == ("wall", "Sage", 200, 40_000)
    assert replay_ingest._classify_utility("Default__Ability_Wushu_4_Smoke_C") is None
    assert replay_ingest._classify_utility("Default__GameObject_Sarge_4_SmokeManager_Production_C") is None

    # Build a synthetic track at 50 Hz (every 20 ms) from t=10000..30000 with a kill at t=25000.
    tr = replay_ingest.Track()
    for t in range(10_000, 30_001, 20):
        tr.add({"time_ms": t, "position": {"x": 0.0, "y": 0.0, "z": 100.0},
                "velocity": {"x": 0.0, "y": 0.0, "z": 0.0}, "yaw": 0.0, "pitch": 0.0})
    match = {
        "metadata": {"match_id": "m_hi", "map": {"name": "Bind"}},
        "players": [{"puuid": "me", "name": "Me", "tag": "1", "team_id": "Blue", "agent": {"name": "KAY/O"}}],
        "kills": [{"round": 0, "time_in_round_in_ms": 15_000,
                   "killer": {"puuid": "me"}, "victim": {"puuid": "other"},
                   "player_locations": [{"player": {"puuid": "me"}, "location": {"x": 0, "y": 0}}]}] * 3,
    }
    events = [
        {"type": "actor_spawned", "time_ms": 12_000, "actor_net_guid": 500,
         "archetype_path": "Default__Zone_Wraith_4_Smoke_C", "location": {"x": 500, "y": 200, "z": 100}},
        {"type": "actor_closed", "time_ms": 26_500, "actor_net_guid": 500},
    ]
    doc = replay_ingest.build({}, match, [10_000], [10_000], events, {1: tr})
    assert len(doc["utility"]) == 1
    u = doc["utility"][0]
    assert (u["kind"], u["agent"], u["t"], u["end"]) == ("smoke", "Omen", 12_000, 26_500)
    # Quiet segment (11s..14s) stays ~10 Hz (~30 rows); fight segment (22s..25s) runs at 50 Hz (~150 rows).
    ts = [r[0] for r in doc["tracks"]["me"]]
    quiet = [t for t in ts if 11_000 <= t < 14_000]
    fight = [t for t in ts if 22_000 <= t < 25_000]
    assert 25 <= len(quiet) <= 35
    assert len(fight) >= 140
