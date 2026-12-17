import math

import replay_coach as rc

ME, MATE, FOE = "me", "mate", "foe"


def doc(**overrides) -> dict:
    base = {
        "match_id": "m1",
        "map": "Bind",
        "started_at": "2026-11-20T04:10:14Z",
        "rounds": [{"start": i * 100_000, "buy_end": i * 100_000 + 30_000} for i in range(4)],
        "players": {
            ME: {"team": "Blue", "agent": "KAY/O"},
            MATE: {"team": "Blue", "agent": "Omen"},
            FOE: {"team": "Red", "agent": "Jett"},
        },
        "tracks": {ME: [], MATE: [], FOE: []},
        "shots": [],
        "flashes": [],
    }
    return {**base, **overrides}


def flash(hits: list) -> dict:
    return {"t": 40_000, "round": 0, "tir": 10_000, "puuid": ME, "kind": "kayo_flash_drive_overhand", "x": 0, "y": 0, "z": 0, "yaw": 0,
            "hits": [{"puuid": p, "seconds": s, "t": 41_000} for p, s in hits]}


def test_flash_review_separates_team_flashes_whiffs_and_glances():
    flashes = [flash([(FOE, 1.8)])] * 3 + [flash([(MATE, 1.5), (FOE, 1.2)]), flash([(FOE, 0.1)]), flash([])]
    f = rc.flash_review([doc(flashes=flashes)], {ME})
    assert f and "6 flashes: 1 blinded a teammate or you, 2 blinded no enemy" in f.stat
    assert [e["text"] for e in f.evidence] == [
        "kayo flash drive overhand: blinded 1 teammate (1.5s), 1 enemies blinded",
        "kayo flash drive overhand: no enemy blinded",
        "kayo flash drive overhand: no enemy blinded",
    ]


def test_aim_height_measures_first_shot_against_a_dueled_enemy_head():
    # Enemy 10 m away on flat ground: capsule z 0, head (camera) at 76; my camera also at 76.
    # Pitch -2 degrees puts the shot tan(2 deg) * 1000 = 35 cm low.
    shots, kills, rows = [], [], []
    for i in range(10):
        t = 31_000 + i * 2_000
        shots.append({"t": t, "round": 0, "tir": t - 30_000, "puuid": ME, "weapon": "Vandal", "category": "rifle",
                      "x": 0, "y": 0, "z": 76, "yaw": 0.0, "pitch": -2.0, "speed": 0})
        rows.append([t, 1000, 0, 0, 180.0, 0.0, 0])
        kills.append({"round": 0, "time_in_round_in_ms": t - 30_000 + 500, "killer": {"puuid": ME}, "victim": {"puuid": FOE}})
    d = doc(shots=shots, tracks={ME: [], MATE: [], FOE: rows})
    misses = rc.first_shot_misses(d, ME, {"kills": kills})
    assert len(misses) == 10 and all(abs(m[0] + math.tan(math.radians(2)) * 1000) < 0.5 for m in misses)
    assert rc.aim_height([d], {ME}, {"m1": {"kills": kills}}).stat.startswith("Your first shot in a duel lands a median 35 cm below")


def test_aim_height_ignores_enemies_you_never_dueled():
    shot = {"t": 31_000, "round": 0, "tir": 1_000, "puuid": ME, "weapon": "Vandal", "category": "rifle",
            "x": 0, "y": 0, "z": 76, "yaw": 0.0, "pitch": -2.0, "speed": 0}
    d = doc(shots=[shot], tracks={ME: [], MATE: [], FOE: [[31_000, 1000, 0, 0, 0, 0, 0]]})
    assert rc.first_shot_misses(d, ME, {"kills": []}) == []


def test_rotation_skips_rounds_where_you_died_before_the_plant():
    plant = {"round_time_in_ms": 20_000, "site": "A", "location": {"x": 0, "y": 0}, "player": {"team": "Red"}}
    rounds = [{"id": i, "plant": plant} for i in range(4)]
    # Round 0: dead before plant. Rounds 1-3: 50 m away and never arrive.
    tracks = {ME: [[r * 100_000 + 30_000 + t, 5000, 0, 0, 0, 0, 0] for r in range(4) for t in range(0, 60_000, 500)], MATE: [], FOE: []}
    kills = [{"round": 0, "time_in_round_in_ms": 5_000, "killer": {"puuid": FOE}, "victim": {"puuid": ME}}]
    f = rc.rotation_timing([doc(tracks=tracks)], {ME}, {"m1": {"rounds": rounds, "kills": kills}})
    assert f and [e["round"] for e in f.evidence] == [2, 3, 4]
    assert f.evidence[0]["text"] == "50 m from site A at plant; never reached the site before the round ended"
