import aim


def sight(player, enemy, deg, *, rnd=0, t=10.0, m=20.0, foe=(1000, 0, 0)):
    return {"round": rnd, "t": t, "player": player, "enemy": enemy, "m": m, "deg": deg, "yaw": deg, "pitch": 0,
            "at": [0, 0, 0], "view": [0, 0], "foe": list(foe)}


def kill(rnd, t_s, killer, victim):
    return {"round": rnd, "time_in_round_in_ms": int(t_s * 1000), "killer": {"puuid": killer}, "victim": {"puuid": victim}}


def test_game_compares_you_with_the_median_of_lobby_players_within_30_m():
    doc = {"match_id": "g", "map": "Lotus", "sights": [
        sight("me", "e1", 20), sight("me", "e2", 10), sight("me", "e3", 90, m=40),  # 40 m: not counted
        *[sight("a", f"x{i}", 2) for i in range(3)], *[sight("b", f"x{i}", 6) for i in range(3)],
        *[sight("c", f"x{i}", 9) for i in range(3)], sight("d", "x", 50),  # d has too few sights
    ]}
    assert aim.game(doc, {"me"}) == {"you": 15.0, "lobby": 6, "n": 2}


def test_caught_needs_that_enemy_to_kill_you_soon_after_with_your_crosshair_off():
    doc = {"match_id": "g", "map": "Lotus", "sights": [
        sight("me", "e1", 40, t=10), sight("me", "e2", 40, t=10), sight("me", "e3", 2, t=10), sight("me", "e4", 40, t=10)]}
    match = {"kills": [kill(0, 12, "e1", "me"), kill(0, 30, "e2", "me"), kill(0, 11, "e3", "me"), kill(0, 11, "me", "e4")]}
    assert [e["enemy"] for e in aim.caught(doc, match, {"me"})] == ["e1"]  # e2 too late, e3 on target, e4 you won


def test_spots_group_by_callout_and_floor_and_rank_by_total_degrees():
    callouts = [("A Main", 0, 0), ("B Main", 5000, 0)]
    events = [{**sight("me", "e", d, foe=foe), "match_id": "g"} for d, foe in [
        (30, (100, 0, 0)), (30, (300, 0, 0)),  # A Main twice: 60 in all
        (50, (5000, 0, 0)),  # B Main once
        (20, (100, 0, 600)),  # above A Main, another floor
    ]]
    out = aim.spots(events, callouts)
    assert [(s["callout"], s["times"]) for s in out] == [("A Main", 2), ("B Main", 1), ("A Main", 1)]
    assert out[0]["aim"] == [100, 0, aim.EYE]  # the worst sight's enemy head
    assert "A Main killed you 2 times" in aim.sentence(out[0])
