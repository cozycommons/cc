import math

import coach

ME = "me"
MATES = ["m1", "m2", "m3", "m4"]
FOES = ["e0", "e1", "e2", "e3", "e4"]


def ref(puuid: str) -> dict:
    return {"puuid": puuid, "team": "Blue" if puuid == ME or puuid in MATES else "Red"}


def view_toward(src: tuple, dst: tuple) -> float:
    # Synthetic yaw convention: view = pi/2 - atan2(dy, dx). calibrate() must discover it.
    return math.pi / 2 - math.atan2(dst[1] - src[1], dst[0] - src[0])


def kill(rnd: int, t: int, killer: str, victim: str, kpos: tuple, vpos: tuple, others: dict | None = None, weapon="Vandal") -> dict:
    locs = [{"player": ref(killer), "location": {"x": kpos[0], "y": kpos[1]}, "view_radians": view_toward(kpos, vpos)}]
    for p, (pos, view) in (others or {}).items():
        locs.append({"player": ref(p), "location": {"x": pos[0], "y": pos[1]}, "view_radians": view})
    return {
        "round": rnd,
        "time_in_round_in_ms": t,
        "killer": ref(killer),
        "victim": ref(victim),
        "location": {"x": vpos[0], "y": vpos[1]},
        "weapon": {"name": weapon, "type": "Weapon"},
        "player_locations": locs,
    }


def match(kills: list, rounds: int = 13, flashes: int = 0, weapon_type: str = "Rifle", plant: dict | None = None, lost: bool = True) -> dict:
    stats = lambda: [  # noqa: E731
        {
            "player": ref(ME),
            "ability_casts": {"ability_1": flashes, "ability_2": 1, "grenade": 0, "ultimate": 0},
            "stats": {"headshots": 2, "bodyshots": 6, "legshots": 2},
            "economy": {"weapon": {"name": "Spectre" if weapon_type == "SMG" else "Vandal", "type": weapon_type}},
        }
    ]
    rows = []
    for i in range(rounds):
        r = {"id": i, "stats": stats(), "plant": None, "winning_team": "Red" if lost else "Blue"}
        rows.append(r)
    if plant:
        rows[plant["id"]]["plant"] = plant
    # Red planted round 0 -> Red attacks the first half, so I defend it.
    rows[0]["plant"] = rows[0]["plant"] or {"player": ref("e0"), "location": {"x": 0, "y": 0}, "player_locations": []}
    return {
        "metadata": {"match_id": "m", "map": {"name": "Ascent"}, "started_at": "2026-11-20T00:00:00Z"},
        "players": [{"puuid": p, "team_id": ref(p)["team"], "agent": {"name": "KAY/O" if p == ME else "Jett"}} for p in [ME, *MATES, *FOES]],
        "teams": [{"team_id": "Red"}, {"team_id": "Blue"}],
        "rounds": rows,
        "kills": kills,
    }


def test_calibration_recovers_the_yaw_convention():
    kills = [kill(i % 12, 1000, "e1", "m1", (0, 0), (math.cos(i) * 2000, math.sin(i) * 2000)) for i in range(40)]
    (sign, off), err = coach.calibrate(coach.contexts([match(kills)], {ME}))
    assert (sign, round(off, 3)) == (-1, round(math.pi / 2, 3)) and err < 1


def test_opening_deaths_count_unused_flashes():
    kills = [kill(r, 5000, "e1", ME, (0, 0), (1000, 0)) for r in range(4)]
    f = coach.opening_deaths(coach.contexts([match(kills, flashes=0)], {ME}))
    assert f and f.severity == 4 and "In 4 of these you hadn't thrown a flash" in f.fix
    assert f.evidence[0]["round"] == 1 and f.evidence[0]["time"] == "0:05"


def test_null_round_casts_are_unknown_not_zero():
    # HenrikDev currently returns null per-round casts; that must not read as "never used utility".
    m = match([kill(r, 5000, "e1", ME, (0, 0), (1000, 0)) for r in range(13)], rounds=26)
    for r in m["rounds"]:
        r["stats"][0]["ability_casts"] = {"ability_1": None, "ability_2": None, "grenade": None, "ultimate": None}
    ctxs = coach.contexts([m], {ME})
    assert coach.died_with_utility(ctxs) is None and coach.kayo_utility_usage(ctxs) is None
    assert "hadn't thrown a flash" not in coach.opening_deaths(ctxs).fix


def test_trades_within_window_are_not_missed():
    near_me = {ME: ((500, 0), 0.0)}
    kills = []
    for r in range(6):
        kills.append(kill(r, 1000, "e1", "m1", (2000, 0), (0, 0), near_me))
        if r < 2:  # I trade the first two in time; the rest go unanswered
            kills.append(kill(r, 2500, ME, "e1", (500, 0), (2000, 0)))
    f = coach.missed_trades(coach.contexts([match(kills)], {ME}))
    assert f and "Traded 2 of 6" in f.stat and len(f.evidence) == 4


def test_late_rotation_needs_me_alive_and_far_on_lost_defense_rounds():
    def plant(rid: int, my_pos: tuple) -> dict:
        return {
            "id": rid,
            "site": "A",
            "round_time_in_ms": 60000,
            "player": ref("e0"),
            "location": {"x": 0, "y": 0},
            "player_locations": [{"player": ref(ME), "location": {"x": my_pos[0], "y": my_pos[1]}, "view_radians": 0}],
        }

    ms = [match([], plant=plant(r, (5000 if r % 2 else 500, 0))) for r in range(1, 9)]
    for i, m in enumerate(ms):
        m["metadata"]["match_id"] = f"m{i}"
    f = coach.late_rotations(coach.contexts(ms, {ME}))
    assert f and len(f.evidence) == 4 and "50 m from site A" in f.evidence[0]["text"]


def test_long_range_losses_call_out_smgs():
    kills = [kill(r, 1000, "e1", ME, (4000, 0), (0, 0)) for r in range(8)] + [kill(8, 1000, ME, "e2", (0, 0), (3000, 0))]
    f = coach.long_range_duels(coach.contexts([match(kills, weapon_type="SMG")], {ME}))
    assert f and "Won 1 of 9" in f.stat and "8 of these losses were with an SMG" in f.fix


def test_report_puts_multi_flagged_rounds_first():
    kills = [kill(r, 5000, "e1", ME, (4000, 0), (0, 0)) for r in range(8)]
    report = coach.coach([match(kills, weapon_type="SMG")], {ME})
    assert {f["key"] for f in report["findings"]} >= {"opening_deaths", "long_range_duels", "isolated_deaths"}
    assert len(report["review_queue"][0]["why"]) >= 2
