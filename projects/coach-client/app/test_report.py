import report


def doc_with_one_flash():
    """Me (Blue) throws from (0,0); enemy E at (3000,0) is blinded 2 s; teammate M at (500,0) is blinded 1 s.
    Nobody on Blue is within 12 m of E (closest is M at 25 m); E dies 5 s later, after the blind."""
    players = {
        "me": {"team": "Blue", "agent": "KAY/O"},
        "m": {"team": "Blue", "agent": "Jett"},
        "e": {"team": "Red", "agent": "Sage"},
    }
    track = lambda x: [[t, x, 0, 0, 0, 0, 0] for t in range(9000, 12000, 100)]  # noqa: E731
    return {
        "match_id": "x",
        "map": "Bind",
        "players": players,
        "rounds": [{"start": 0, "buy_end": 0}],
        "tracks": {"me": track(0), "m": track(500), "e": track(3000)},
        "flashes": [{"puuid": "me", "t": 10000, "tir": 10000, "round": 0, "hits": [
            {"puuid": "e", "seconds": 2.0, "t": 10100}, {"puuid": "m", "seconds": 1.0, "t": 10100}]}],
    }


def test_flash_review_measures_distance_to_the_blinded_enemy():
    match = {"kills": [{"round": 0, "time_in_round_in_ms": 15000, "killer": {"puuid": "m"}, "victim": {"puuid": "e"}}]}
    callouts = {"Bind": [("B Site", 0, 0), ("B Long", 3000, 0)]}
    out = report.flash_review([doc_with_one_flash()], {"me"}, {"x": match}, callouts)
    a = out["agents"]["KAY/O"]
    assert (a["thrown"], a["hit_enemy"], a["converted"], a["someone_close"], a["median_closest_m"]) == (1, 1, 0, 0, 25)
    assert (a["hit_mate"], a["mate_far"]) == (1, 0)  # the teammate was 5 m away, not more
    [m] = out["moments"]
    assert (m["round"], m["t"]) == (1, 10.0)  # display round and seconds after barriers fall
    assert m["from"] == "B Site" and m["clock"] == 90 and m["enemies"][0] == {"agent": "Sage", "at": "B Long", "seconds": 2.0, "closest_m": 25}
    assert not m["has_damage_data"]


def test_flash_review_keeps_shot_followup_separate_from_the_blind_and_kill():
    doc = doc_with_one_flash()
    doc["damage"] = [
        {"shot": 0, "puuid": "m", "victim": "e", "t": 11000, "damage": 41},
        {"shot": 1, "puuid": "me", "victim": "e", "t": 12100, "damage": 40},  # blind ended
        {"shot": 2, "puuid": "e", "victim": "m", "t": 11000, "damage": 40},  # other side
        {"shot": None, "puuid": "m", "victim": "e", "t": 11500, "damage": 40},  # not joined to a shot
    ]
    out = report.flash_review([doc], {"me"}, {"x": {"kills": []}}, {"Bind": [("B Site", 0, 0)]})
    [moment] = out["casts"]
    assert moment["has_damage_data"]
    assert not moment["converted"]
    assert moment["enemies"][0]["seconds"] == 2
    assert moment["shot_followup"] == {"shooters": ["Jett"], "damage": 41}


def test_flash_review_uses_pop_position_and_includes_misses_and_platinum_examples():
    doc = doc_with_one_flash()
    own = doc["flashes"][0]
    own["pop"] = [11000, 3000, 0, 0]
    for row in doc["tracks"]["m"]:
        if row[0] >= 11000:
            row[1] = 2800  # 25 m away at the cast, 2 m away at the pop
    doc["flashes"] += [
        {**own, "t": 10500, "tir": 10500, "hits": [{"puuid": "e", "seconds": 0.2, "t": 11500}]},
        {**own, "puuid": "e", "hits": [{"puuid": "me", "seconds": 2, "t": 11000}]},
        {**own, "puuid": "m", "hits": [{"puuid": "e", "seconds": 2, "t": 11000}]},
    ]
    match = {
        "players": [{"puuid": "e", "tier": {"id": 16, "name": "Platinum 2"}},
                    {"puuid": "m", "tier": {"id": 14, "name": "Gold 3"}}],
        "kills": [{"round": 0, "time_in_round_in_ms": 12000, "killer": {"puuid": "e"}, "victim": {"puuid": "me"}}],
    }
    out = report.flash_review([doc], {"me"}, {"x": match}, {"Bind": [("B Site", 0, 0), ("B Long", 3000, 0)]})
    miss, hit = out["casts"]
    assert not miss["enemies"]  # the replay recorded a brief blind under the review threshold
    assert (hit["from"], hit["pop"], hit["closest_m"]) == ("B Site", "B Long", 2)
    [peer] = out["examples"]
    assert (peer["caster"], peer["rank"], peer["converted"]) == ("e", "Platinum 2", True)
    assert out["agents"]["KAY/O"]["thrown"] == 2


def rival_match(match_id, you_team):
    """13 rounds; rival R (Red, attacking: Red plants in round 0) opens rounds 0 and 1 by killing
    E from A Main at 8 s and 10 s. You ("me") play on you_team."""
    players = [
        {"puuid": "R", "team_id": "Red", "agent": {"name": "Omen"}, "stats": {"kills": 2, "deaths": 0, "score": 600}, "tier": {"id": 16, "name": "Platinum 1"}},
        {"puuid": "E", "team_id": "Blue", "agent": {"name": "Sage"}, "stats": {"kills": 0, "deaths": 2, "score": 0}, "tier": {"id": 13}},
        {"puuid": "me", "team_id": you_team, "agent": {"name": "KAY/O"}, "stats": {"kills": 0, "deaths": 0, "score": 0}, "tier": {"id": 13}},
    ]

    def kill(rnd, ms):
        return {"round": rnd, "time_in_round_in_ms": ms, "killer": {"puuid": "R"}, "victim": {"puuid": "E"},
                "location": {"x": 1000, "y": 0}, "player_locations": [{"player": {"puuid": "R"}, "location": {"x": 0, "y": 0}}]}

    rounds = [{"id": i, "winning_team": "Red"} for i in range(13)]
    rounds[0]["plant"] = {"player": {"team": "Red"}}
    return {"metadata": {"match_id": match_id, "map": {"name": "Bind"}, "started_at": f"2026-11-0{match_id}"},
            "players": players, "teams": [{"team_id": "Red", "won": True}, {"team_id": "Blue", "won": False}],
            "rounds": rounds, "kills": [kill(0, 8000), kill(1, 10000)]}


def test_rival_report_finds_repeated_early_spots_and_shared_games():
    callouts = {"Bind": [("A Main", 0, 0), ("A Short", 1000, 0)]}
    out = report.rival_report([rival_match("1", "Blue"), rival_match("2", "Red")], "R", {"me"}, {}, callouts)
    assert (out["games"], out["wins"], out["tier_now"]) == (2, 2, "Platinum 1")
    assert out["agents"][0]["attack_s"] == 9.0
    assert out["first_blood"] == {"kill_rounds": 4, "kill_won": 4}
    [spot] = out["spots"]
    assert spot == {"map": "Bind", "side": "attack", "kind": "kill", "at": "A Main", "count": 4, "games": 2, "median_s": 9.0, "from": "A Short"}
    assert [s["teammates"] for s in out["shared"]] == [True, False]


def test_trade_report_sorts_each_teammate_death_near_you_by_what_followed():
    """You and your Omen are on Red. Each round Sage kills Omen at (0,0) and then: round 0 you kill
    Sage 2 s later; round 1 nothing happens; round 2 Sage kills you too; round 3 you were 30 m away,
    which isn't a chance. Red wins only round 0."""
    m = rival_match("1", "Red")
    at = lambda who, x: {"player": {"puuid": who}, "location": {"x": x, "y": 0}}  # noqa: E731

    def kill(rnd, ms, killer, victim, x, me_x):
        return {"round": rnd, "time_in_round_in_ms": ms, "killer": {"puuid": killer}, "victim": {"puuid": victim},
                "location": {"x": x, "y": 0}, "player_locations": [at("me", me_x), at(killer, 2000)]}

    m["kills"] = [
        kill(0, 20000, "E", "R", 0, 500), kill(0, 22000, "me", "E", 2000, 500),
        kill(1, 20000, "E", "R", 0, 500),
        kill(2, 20000, "E", "R", 0, 500), kill(2, 21000, "E", "me", 500, 500),
        kill(3, 20000, "E", "R", 0, 3000),
    ]
    for r in m["rounds"]:
        r["winning_team"] = "Blue"
    m["rounds"][0]["winning_team"] = "Red"
    callouts = {"Bind": [("A Main", 0, 0), ("A Lobby", 600, 0)]}
    out = report.trade_report([m], {"me"}, {}, None, callouts)
    assert out["you"] == {"you": 1, "team": 0, "died": 1, "none": 1}
    assert out["won"] == {"you": 1, "team": 0, "died": 0, "none": 0}
    assert out["games"] == [{"match_id": "1", "map": "Bind", "date": "2026-11-01", "agent": "KAY/O", "kinds": ["you", "none", "died"]}]
    assert out["examples"] == [{"match_id": "1", "map": "Bind", "date": "2026-11-01", "round": 2, "clock": 80.0, "t": 20.0, "d": 5,
                                "mate_agent": "Omen", "killer_agent": "Sage", "mate_at": "A Main", "me_at": "A Lobby"}]
    # Trade evidence uses one vote per game, and unrated games are excluded from ranked trade stats.
    baseline = {"groups": {"all|*|Gold": {"players": 50, "matches": 40, "trades": {
        "n": 1000, "share": {"you": 0.15, "team": 0.15, "died": 0.10, "none": 0.60},
        "won": {"you": 0.60, "team": 0.55, "died": 0.30, "none": 0.35},
    }}}}
    unrated = {**m, "metadata": {**m["metadata"], "match_id": "2", "queue": {"id": "unrated"}}}
    out_with_peers = report.trade_report([m, unrated], {"me"}, baseline, "Gold", callouts)
    assert len(out_with_peers["games"]) == 1
    assert out_with_peers["peers"]["evidence"]["you"]["n"] == 1


def test_site_entries_orders_attackers_onto_the_site_and_ignores_a_peek():
    """Blue attacks (Blue plants at 30 s). Jett steps onto A at 10 s, Sova peeks A for 1 s at 5 s and
    backs off, you step on at 15 s; Jett's flash pops at 14 s. Sage kills you at 17 s, Jett kills Sage at 18 s."""
    players = {"me": {"team": "Blue", "agent": "KAY/O"}, "j": {"team": "Blue", "agent": "Jett"},
               "s": {"team": "Blue", "agent": "Sova"}, "e": {"team": "Red", "agent": "Sage"}}

    def track(onto, leave=None, until=30_000):
        return [[t, 3000 if onto <= t < (leave or until) else 0, 0, 0, 0, 0, 0] for t in range(0, until, 100)]

    doc = {"match_id": "x", "map": "Bind", "players": players, "rounds": [{"start": 0, "buy_end": 0}],
           "tracks": {"me": track(15_000, until=17_000), "j": track(10_000), "s": track(5_000, leave=6_000), "e": track(0)},
           "flashes": [{"puuid": "j", "t": 13_000, "round": 0, "pop": [14_000, 3000, 0, 0], "hits": [{"puuid": "e", "seconds": 1.5, "t": 14_000}]}]}
    kill = lambda ms, k, v: {"round": 0, "time_in_round_in_ms": ms, "killer": {"puuid": k}, "victim": {"puuid": v}}  # noqa: E731
    match = {"teams": [{"team_id": "Blue"}, {"team_id": "Red"}],
             "rounds": [{"id": 0, "winning_team": "Blue", "plant": {"player": {"team": "Blue"}, "round_time_in_ms": 30_000}}],
             "kills": [kill(17_000, "e", "me"), kill(18_000, "j", "e")]}
    callouts = {"Bind": [("A Lobby", 0, 0), ("A Site", 3000, 0)]}
    out = report.site_entries([doc], {"me"}, {"x": match}, callouts)
    [r] = out["rows"]
    assert (r["site"], r["t"], r["order"], r["of"], r["first_agent"], r["first_by_s"], r["kind"]) == ("A", 15.0, 2, 2, "Jett", 5.0, "behind_far")
    assert r["flash"] == {"by": "Jett", "lead_s": 1.0, "enemies": 1}
    assert (r["nearest_m"], r["nearest_agent"], r["died"], r["traded"], r["won"]) == (0, "Jett", True, True, True)
