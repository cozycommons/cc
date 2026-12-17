import copy
import gzip
import json

import coaching
import coaching_reference as ref
import copylint
import evidence
import meta_backfill
from meta_ingest import COMPACT_VERSION, compact, write_compact

CALLOUTS = [("A Site", 0, 0), ("A Lamps", 1800, 0)]


def player(puuid, team="Blue", tier=14, agent="KAY/O"):
    return {"puuid": puuid, "name": "Private", "tag": "TAG", "team_id": team,
            "tier": {"id": tier}, "agent": {"name": agent}}


def identity(puuid, team="Blue"):
    return {"puuid": puuid, "team": team, "name": "Private", "tag": "TAG"}


def match():
    return {
        "metadata": {"match_id": "m1", "map": {"name": "Bind"}, "region": "na", "started_at": "2026-12-01"},
        "players": [player("me"), player("mate", tier=18, agent="Jett"), player("enemy", "Red", agent="Omen")],
        "teams": [{"team_id": "Blue"}, {"team_id": "Red"}],
        "rounds": [{"id": 0, "winning_team": "Blue", "plant": {"player": identity("me"), "round_time_in_ms": 9000},
                    "stats": [{"player": identity("me"), "damage_events": [
                        {"player": identity("other", "Red"), "damage": 33,
                         "headshots": 0, "bodyshots": 1, "legshots": 0}]}]}],
        "kills": [{"round": 0, "time_in_round_in_ms": 6000, "killer": identity("mate"),
                   "victim": identity("enemy", "Red"), "assistants": [identity("me")],
                   "location": {"x": 1800, "y": 0},
                   "player_locations": [
                       {"player": identity("mate"), "location": {"x": 0, "y": 0}},
                       {"player": identity("me"), "location": {"x": 0, "y": 700}},
                   ]}],
    }


def replay():
    return {
        "match_id": "m1", "map": "Bind", "rounds": [{"start": 0, "buy_end": 10000}],
        "players": {"me": {"team": "Blue", "agent": "KAY/O"}, "mate": {"team": "Blue", "agent": "Jett"},
                    "enemy": {"team": "Red", "agent": "Omen"}},
        "tracks": {"me": [[13500, 0, 0, 0, 90, 0], [13900, 0, 0, 0, 3, 0],
                          [15500, 0, 0, 0, 0, 0], [15900, 0, 0, 0, 0, 0]],
                   "mate": [[13500, 0, 1800, 0, 90, 0], [13900, 0, 1800, 0, 90, 0],
                            [15500, 900, 0, 0, 0, 0], [15900, 900, 0, 0, 0, 0]],
                   "enemy": [[15500, 1800, 0, 0, 0, 0], [15900, 1800, 0, 0, 0, 0]]},
        "flashes": [{"puuid": "me", "round": 0, "tir": 5000, "t": 15000, "hits": [
            {"puuid": "enemy", "t": 15500, "seconds": 1.0}]}],
    }


def test_compact_keeps_utility_and_stats_without_identities(tmp_path):
    m = match()
    m["players"][0].update(ability_casts={"ability1": 2, "ability2": 1},
                           stats={"kills": 5, "headshots": 1, "bodyshots": 2, "legshots": 0,
                                  "damage": {"dealt": 33, "received": 100}})
    path = tmp_path / "m1.json.gz"
    write_compact(path, m)
    c = json.loads(gzip.decompress(path.read_bytes()))
    assert c["compact_version"] == COMPACT_VERSION
    assert "Private" not in json.dumps(c) and '"tag"' not in json.dumps(c)
    me = c["players"][0]
    assert me["ability_casts"] == {"ability1": 2, "ability2": 1}
    assert me["stats"] == {"headshots": 1, "bodyshots": 2, "legshots": 0, "damage": {"dealt": 33, "received": 100}}
    assert c["kills"][0]["assistants"] == [{"puuid": "me", "team": "Blue"}]
    assert c["rounds"][0]["stats"][0]["damage_events"] == [
        {"puuid": "other", "damage": 33, "headshots": 0, "bodyshots": 1, "legshots": 0}]
    assert ref.utility(c, me) == ref.utility(m, m["players"][0]) == {"flash": 2, "knife": 1, "assist": 1}
    c["rounds"][0]["stats"][0]["damage_events"][0]["puuid"] = "enemy"
    assert ref.utility(c, me)["assist"] == 0
    del c["kills"][0]["assistants"]
    assert ref.utility(c, me)["assist"] is None


def test_backfill_picks_only_old_files_prioritizing_immortal_kayo(tmp_path):
    (tmp_path / "matches").mkdir()
    for i, tier in enumerate((14, 24, 24, 24)):
        m = match()
        mid = m["metadata"]["match_id"] = f"m{i}"
        m["players"].append(player("fourth", "Red", agent="Sova"))
        for p in m["players"]:
            p["tier"]["id"] = tier
        if i == 1:
            m["players"][0]["agent"]["name"] = "Jett"
        c = compact(m)
        if i < 3:
            del c["compact_version"]
        path = tmp_path / "matches" / f"{mid}.json.gz"
        path.write_bytes(gzip.compress(json.dumps(c).encode()))
    count, jobs = meta_backfill.pending(tmp_path)
    assert count == 4
    assert [mid for _, _, mid in jobs] == ["m2", "m1", "m0"]


def test_spot_check_only_scores_first_visit_while_alive():
    m, doc = match(), replay()
    spot = {"positions": {"me": [0, 0, 0]}, "me": "me", "from": "A Site", "aim": [1800, 0, 76]}
    assert coaching.spot_check(coaching.Game(doc, m, "me"), "me", spot, CALLOUTS) == [(0, True)]
    doc["tracks"]["me"][1][4] = 90
    assert coaching.spot_check(coaching.Game(doc, m, "me"), "me", spot, CALLOUTS) == [(0, False)]
    m["kills"][0]["time_in_round_in_ms"] = 3000
    m["kills"][0]["victim"] = identity("me")
    assert coaching.spot_check(coaching.Game(doc, m, "me"), "me", spot, CALLOUTS) == []


def test_site_benchmark_uses_first_death_on_site_and_living_teammates():
    m = match()
    k = m["kills"][0]
    early = copy.deepcopy(k)
    early.update(time_in_round_in_ms=4000, killer=identity("enemy", "Red"), victim=identity("me"),
                 location={"x": 1900, "y": 0})
    on_site = {**k, "time_in_round_in_ms": 8000, "location": {"x": 0, "y": 0}}
    m["kills"] = [k, early, on_site]
    rows = ref.site_contacts(m, CALLOUTS)
    assert rows == [{"player": "mate", "round": 1, "site": "A Site", "t": 8, "nearest": None}]
    m["kills"].remove(early)
    assert ref.site_contacts(m, CALLOUTS)[0]["nearest"] == 7


def test_entry_scores_first_kill_on_site_even_when_step_on_passes():
    m, doc = match(), replay()
    doc["tracks"]["mate"] = [[13500, 0, 600, 0], [16000, 0, 2400, 0]]
    doc["tracks"]["me"].append([16000, 0, 0, 0])
    kill = m["kills"][0]
    m["kills"].append({**kill, "killer": identity("enemy", "Red"), "victim": identity("me"),
                       "location": {"x": 0, "y": 0}})
    game = coaching.Game(doc, m, "me")
    card, [row], at_benchmark = coaching.entry_card([game], CALLOUTS, [{"nearest": 11.8, "t": 8}])
    assert (row["at"], row["in_fight"], row["t"], row["nearest"], row["did"]) == ("first_kill", True, 6, 24, False)
    assert not at_benchmark
    assert card["games"][0] == {"date": "2026-12-01", "did": 0, "n": 1,
                                "rounds": [{"round": 1, "did": False, "won": True}]}
    assert card["reference"][0]["chart"] == {"label": "Distance to a teammate at first kill", "unit": " m",
                                             "digits": 1, "you": 24, "peer": 11.8, "target": 10}
    assert "24.0 m" in card["reference"][0]["text"]
    assert "&t=6.0&" in card["watch"]

    m["kills"].pop()
    card, [row], _ = coaching.entry_card([coaching.Game(doc, m, "me")], CALLOUTS, [])
    assert (row["at"], row["t"], row["nearest"], row["did"]) == ("step_on", 3.5, 6, True)
    assert card["games"][0]["step_on_rounds"] == [1]


def test_entry_trailing_round_checks_distance_to_fighter_and_does_not_skew_benchmark():
    m, doc = match(), replay()
    # Add a lurking teammate 3 m from you while your entry mate takes the first site kill 40 m away.
    m["players"].append(player("lurk", tier=14, agent="Omen"))
    doc["players"]["lurk"] = {"team": "Blue", "agent": "Omen"}
    doc["tracks"]["me"] = [[13500, 0, 0, 0], [16000, 0, 0, 0]]
    doc["tracks"]["lurk"] = [[13500, 0, 300, 0], [16000, 0, 300, 0]]
    doc["tracks"]["mate"] = [[13500, 0, 4000, 0], [16000, 0, 4000, 0]]
    m["kills"][0]["location"] = {"x": 0, "y": 0}  # site kill by mate, not me
    card, [row], _ = coaching.entry_card([coaching.Game(doc, m, "me")], CALLOUTS, [{"nearest": 10.5, "t": 8}])
    assert (row["at"], row["in_fight"], row["nearest"], row["did"]) == ("first_kill", False, 40, False)
    # Trailing round is not compared against Immortal+ fighter-to-teammate distance.
    assert card["reference"][0]["chart"]["you"] is None


def test_flash_checks_nearby_unblinded_teammate_and_deduplicates_kills():
    doc = replay()
    doc["flashes"] *= 2
    result, moment, kills = coaching.flash_rounds([coaching.Game(doc, match(), "me")])
    assert result == [{"match_id": "m1", "date": "2026-12-01", "round": 1, "did": True, "won": True}]
    assert "round=0&t=5.0&eyes=1" in moment
    assert kills == 1
    doc["flashes"][0]["hits"].append({"puuid": "mate", "t": 15500, "seconds": 1.0})
    result, _, _ = coaching.flash_rounds([coaching.Game(doc, match(), "me")])
    assert not result[0]["did"]


def test_build_gives_three_cards_with_links_even_on_early_evidence():
    m, doc = match(), replay()
    k = {**m["kills"][0], "killer": identity("enemy", "Red"), "victim": identity("me")}
    m["kills"].append(k)
    # Add a second round in the same match to verify evaluation happens without double-dipping the discovery round.
    m["rounds"].append({"id": 1, "winning_team": "Blue", "stats": m["rounds"][0]["stats"]})
    doc["rounds"].append({"start": 20000, "buy_end": 30000})
    doc["tracks"]["me"].extend([[33500, 0, 0, 0, 90, 0], [33900, 0, 0, 0, 3, 0]])
    # Also include a Swiftplay replay on Pearl: it must not appear in replay_maps or last_map.
    swift_m = copy.deepcopy(m)
    swift_m["metadata"].update(match_id="m_swift", map={"name": "Pearl"}, queue={"id": "swiftplay"}, started_at="2026-12-09")
    swift_doc = {**copy.deepcopy(doc), "match_id": "m_swift", "map": "Pearl", "started_at": "2026-12-09"}
    sights = {"m1": {"match_id": "m1", "sights": [
        {"player": "me", "enemy": "enemy", "round": 0, "t": 5.6, "m": 18, "deg": 90,
         "at": [0, 0, 0], "foe": [1800, 0, 0], "view": [90, 0]}]}}
    refs = ({"Bind": [{"nearest": 9, "t": 18}]}, [{"flash": 1, "knife": 1, "assist": 0.2}])
    page = coaching.build([m, swift_m], [doc, swift_doc], sights, {"me"}, {"Bind": CALLOUTS, "Pearl": CALLOUTS},
                          refs, {}, {"Bind": ["entry"]})
    cards = page["maps"]["Bind"]["cards"]
    assert [c["id"] for c in cards] == ["spot:A Site:A Lamps", "entry", "utility"]
    assert all(c["evidence"]["label"] == "early call" and c["watch"].startswith("/watch3d?") for c in cards)
    assert cards[0]["reference"][0]["chart"]["peer"] is None
    assert cards[2]["reference"][-1]["chart"]["peer"] == 2
    assert all(not copylint.lint_text([c["own"], c["instruction"], c["measure"],
                                       *(r["text"] for r in c["reference"])]) for c in cards)
    # Round 1 (0-based 0) was the discovery round and is excluded; round 2 (0-based 1) is scored.
    assert [r["round"] for r in page["rounds"]["Bind"]["spot:A Site:A Lamps"]] == [2]
    assert page["rounds"]["Bind"]["spot:A Site:A Lamps"][0]["did"]
    assert page["replay_maps"] == ["Bind"] and page["last_map"] == "Bind"


def test_retirement_requires_three_games_majority_and_closed_benchmark_gap():
    rows = [{"match_id": f"m{i}", "round": r, "date": f"2026-12-0{i + 1}",
             "did": r < 3, "won": r < 2} for i in range(3) for r in range(4)]
    assert coaching.grade(rows, evidence.label(0.5, 3), at_benchmark=True)
    # Even a solid p-value retires the card when you are on the better side of the benchmark.
    assert coaching.grade(rows, evidence.label(0.03, 6), at_benchmark=True)
    # Being behind the benchmark does not retire even when small n makes the two-sided test "early call".
    assert not coaching.grade(rows, evidence.label(0.25, 3), at_benchmark=False)
    assert not coaching.grade(rows[:8], evidence.label(0.5, 2), at_benchmark=True)
    assert not coaching.grade(rows, evidence.label(None), at_benchmark=True)
    assert coaching.summarize(rows)["outcomes"]["did"] == {"n": 9, "wins": 6}


def test_round_pips_keep_unknown_outcomes_and_chronological_order():
    rows = [{"match_id": "game", "date": "2026-12-02", "round": n, "did": did, "won": won}
            for n, did, won in [(3, False, True), (1, True, False), (2, False, None)]]
    summary = coaching.summarize(rows)
    assert summary["games"][0]["rounds"] == [
        {"round": 1, "did": True, "won": False},
        {"round": 2, "did": False, "won": None},
        {"round": 3, "did": False, "won": True},
    ]
    assert summary["outcomes"]["missed"] == {"n": 1, "wins": 1}


def test_gunfight_card_and_general_receipt_build_cleanly():
    m, doc = match(), replay()
    # Make a 13-round competitive match so last_game and general duels include it.
    m["metadata"]["queue"] = {"id": "competitive"}
    m["rounds"] = [{"id": i, "winning_team": "Blue" if i < 8 else "Red",
                    "stats": m["rounds"][0]["stats"]} for i in range(13)]
    m["teams"] = [{"team_id": "Blue", "won": True, "rounds": {"won": 8, "lost": 5}},
                  {"team_id": "Red", "won": False, "rounds": {"won": 5, "lost": 8}}]
    m["kills"] = [
        {"round": 0, "time_in_round_in_ms": 6000, "killer": identity("me"), "victim": identity("enemy", "Red"),
         "weapon": {"name": "Vandal", "type": "Weapon"}, "assistants": [], "location": {"x": 2500, "y": 0},
         "player_locations": [{"player": identity("me"), "location": {"x": 0, "y": 0}}]},
        {"round": 1, "time_in_round_in_ms": 6000, "killer": identity("enemy", "Red"), "victim": identity("me"),
         "weapon": {"name": "Vandal", "type": "Weapon"}, "assistants": [], "location": {"x": 0, "y": 0},
         "player_locations": [{"player": identity("enemy", "Red"), "location": {"x": 2500, "y": 0}}]},
    ]
    doc["rounds"] = [{"start": 0, "buy_end": 10000}, {"start": 20000, "buy_end": 30000}]
    doc["tracks"] = {
        "me": [[15000, 0, 0, 0, 0, 0], [16000, 0, 0, 0, 0, 0], [35000, 0, 0, 0, 0, 0], [36000, 0, 0, 0, 0, 0]],
        "mate": [[15000, 0, 500, 0, 0, 0], [16000, 0, 500, 0, 0, 0]],
        "enemy": [[15000, 2500, 0, 0, 180, 0], [16000, 2500, 0, 0, 180, 0],
                  [35000, 2500, 0, 0, 180, 0], [36000, 2500, 0, 0, 180, 0]],
    }
    # Round 0: me fires a 3-bullet short burst at 25 m (pass); mate fires a 3-bullet burst at 25 m (lobby pass).
    # Round 1: me fires a 7-bullet long spray at 25 m (miss).
    shots = []
    damage = []
    for idx in range(3):
        shots.append({"puuid": "me", "t": 15000 + idx * 100, "weapon": "Vandal", "category": "rifle",
                      "x": 0, "y": 0, "z": 76, "yaw": 0, "pitch": 0, "speed": 0})
        damage.append({"shot": len(shots) - 1, "puuid": "me", "victim": "enemy", "t": 15000 + idx * 100, "damage": 40, "part": "body"})
    for idx in range(3):
        shots.append({"puuid": "mate", "t": 15050 + idx * 100, "weapon": "Vandal", "category": "rifle",
                      "x": 0, "y": 500, "z": 76, "yaw": -11, "pitch": 0, "speed": 0})
        damage.append({"shot": len(shots) - 1, "puuid": "mate", "victim": "enemy", "t": 15050 + idx * 100, "damage": 40, "part": "body"})
    for idx in range(7):
        shots.append({"puuid": "me", "t": 35000 + idx * 100, "weapon": "Vandal", "category": "rifle",
                      "x": 0, "y": 0, "z": 76, "yaw": 0, "pitch": 0, "speed": 0})
        damage.append({"shot": len(shots) - 1, "puuid": "me", "victim": "enemy", "t": 35000 + idx * 100, "damage": 20, "part": "body"})
    doc["shots"] = shots
    doc["damage"] = damage

    game = coaching.Game(doc, m, "me")
    gcard, grows, at_bench = coaching.gunfight_card([game])
    assert [(r["round"], r["did"]) for r in grows] == [(1, True), (2, False)]
    assert not at_bench
    assert gcard["reference"][0]["chart"]["you"] == 50.0 and gcard["reference"][0]["chart"]["peer"] == 100.0
    assert gcard["watch"] and "round=1&t=5.0" in gcard["watch"]
    assert not copylint.lint_text([gcard["own"], gcard["instruction"], gcard["measure"],
                                   *(r["text"] for r in gcard["reference"])])

    page = coaching.build([m], [doc], {}, {"me"}, {"Bind": CALLOUTS}, ({}, []), {}, {})
    # Trailing lobby on far bursts puts gunfight first in the active 3 cards.
    assert page["maps"]["Bind"]["cards"][0]["id"] == "gunfight"
    gen = page["general"]
    assert gen["duels"] == {"won": 1, "total": 2, "pct": 50, "peer_pct": None, "rank": None}
    assert gen["bursts"]["you_pct"] == 50 and gen["bursts"]["peer_pct"] == 100
    assert not copylint.lint_text([gen["headline"], gen["detail"]])
    lg = page["last_game"]
    assert (lg["map"], lg["score"], lg["won"]) == ("Bind", "8-5", True)
    assert lg["duels"]["won"] == 1 and lg["duels"]["total"] == 2
    assert any(c["id"] == "gunfight" and (c["did"], c["n"]) == (1, 2) for c in lg["checks"])
    assert lg["watch"] and "round=1&t=6.0" in lg["watch"]
    assert lg["process"]["done"] >= 1 and lg["process"]["total"] >= 2
    assert gen["cue"] == "Past 20 m: 5 bullets or fewer"


def test_process_win_on_loss_and_14_day_retention_recheck():
    from datetime import date

    # 1. Process win on a lost match produces the non-linear dip note (copylint clean).
    m = match()
    m["metadata"]["queue"] = {"id": "competitive"}
    m["metadata"]["started_at"] = "2026-12-11"
    m["rounds"] = [{"id": i, "winning_team": "Red" if i < 8 else "Blue",
                    "stats": m["rounds"][0]["stats"]} for i in range(13)]
    m["teams"] = [{"team_id": "Blue", "won": False, "rounds": {"won": 5, "lost": 8}},
                  {"team_id": "Red", "won": True, "rounds": {"won": 8, "lost": 5}}]
    doc = replay()
    doc["rounds"] = [{"start": 0, "buy_end": 10000}, {"start": 20000, "buy_end": 30000}, {"start": 40000, "buy_end": 50000}]
    doc["tracks"] = {
        "me": [[15000, 0, 0, 0, 0, 0], [35000, 0, 0, 0, 0, 0], [55000, 0, 0, 0, 0, 0]],
        "enemy": [[15000, 2500, 0, 0, 180, 0], [35000, 2500, 0, 0, 180, 0], [55000, 2500, 0, 0, 180, 0]],
    }
    shots, damage = [], []
    for t0 in (15000, 35000, 55000):
        for idx in range(3):
            shots.append({"puuid": "me", "t": t0 + idx * 100, "weapon": "Vandal", "category": "rifle",
                          "x": 0, "y": 0, "z": 76, "yaw": 0, "pitch": 0, "speed": 0})
            damage.append({"shot": len(shots) - 1, "puuid": "me", "victim": "enemy", "t": t0 + idx * 100, "damage": 40, "part": "body"})
    doc["shots"], doc["damage"] = shots, damage
    page = coaching.build([m], [doc], {}, {"me"}, {"Bind": CALLOUTS}, ({}, []), {}, {},
                          today=date(2026, 12, 11))
    proc = page["last_game"]["process"]
    assert proc["verdict"] == "Process win" and proc["passed"] is True
    assert proc["note"] and not copylint.lint_text([proc["note"]])
    assert page["session_today"] == {"date": "2026-12-11", "games_today": 1, "cap": 3}

    # 2. Retention check: graduated on 2026-11-01, slipped 20 days later.
    rows = [
        {"match_id": "old", "date": "2026-11-01", "round": 1, "did": True, "won": True},
        {"match_id": "new", "date": "2026-11-21", "round": 1, "did": False, "won": False},
        {"match_id": "new", "date": "2026-11-21", "round": 2, "did": False, "won": False},
    ]
    ret = coaching.retention_status(rows, "2026-11-01")
    assert ret is not None and ret["status"] == "slipped" and (ret["did"], ret["n"]) == (0, 2)
    # Holding after 14+ days.
    rows_ok = [
        {"match_id": "new", "date": "2026-11-21", "round": 1, "did": True, "won": True},
        {"match_id": "new", "date": "2026-11-21", "round": 2, "did": True, "won": True},
    ]
    ret_ok = coaching.retention_status(rows_ok, "2026-11-01")
    assert ret_ok is not None and ret_ok["status"] == "holding"
    # Too soon (<14 days) returns None.
    assert coaching.retention_status(rows, "2026-11-15") is None


def test_readiness_and_cue_roundtrip(tmp_path, monkeypatch):
    import server

    monkeypatch.setattr(server, "DATA", tmp_path)
    (tmp_path / "matches").mkdir()
    server.write_json(tmp_path / "coaching.json", {
        "maps": {"Bind": {"cards": [{"id": "gunfight", "title": "Keep far bursts short",
                                     "cue": "Past 20 m: 5 bullets or fewer", "games": [{"did": 1, "n": 4}]}],
                          "retired": 0, "retention_checks": []}},
        "last_map": "Bind",
        "general": {"title": "Gunfights", "cue": "Past 20 m: 5 bullets or fewer"},
    })
    assert server.readiness_data()["today"]["mode"] == "practice"
    saved = server.save_readiness({"sleep": "rested", "mode": "compete", "cue": "Burst 4 bullets past 20 m"})
    assert saved["today"]["sleep"] == "rested" and saved["today"]["mode"] == "compete"
    cue = server.cue_data("Bind")
    assert cue["cue"] == "Burst 4 bullets past 20 m"
    assert cue["default_cue"] == "Past 20 m: 5 bullets or fewer"
    assert cue["mode"] == "compete" and cue["sleep"] == "rested"


def test_movement_and_advantage_cards_score_micro_and_macro_cleanly():
    m, doc = match(), replay()
    m["metadata"]["queue"] = {"id": "competitive"}
    m["players"] = [
        player("me", "Blue"), player("mate", "Blue", agent="Jett"),
        player("e1", "Red", agent="Omen"), player("e2", "Red", agent="Sova"),
    ]
    m["rounds"] = [{"id": i, "winning_team": "Blue" if i < 8 else "Red",
                    "stats": m["rounds"][0]["stats"]} for i in range(13)]
    m["teams"] = [{"team_id": "Blue", "won": True, "rounds": {"won": 8, "lost": 5}},
                  {"team_id": "Red", "won": False, "rounds": {"won": 5, "lost": 8}}]
    # Round 0: Blue kills e1 first (now 2v1 man-advantage), then me dies isolated 30 m from mate -> untradeable (False).
    # Round 1: Blue kills e1 first (2v1), then me dies 6 m from mate -> tradeable (True).
    m["kills"] = [
        {"round": 0, "time_in_round_in_ms": 4000, "killer": identity("mate"), "victim": identity("e1", "Red"),
         "weapon": {"name": "Vandal", "type": "Weapon"}, "assistants": [], "location": {"x": 2000, "y": 0}, "player_locations": []},
        {"round": 0, "time_in_round_in_ms": 6000, "killer": identity("e2", "Red"), "victim": identity("me"),
         "weapon": {"name": "Vandal", "type": "Weapon"}, "assistants": [], "location": {"x": 0, "y": 0}, "player_locations": []},
        {"round": 1, "time_in_round_in_ms": 4000, "killer": identity("mate"), "victim": identity("e1", "Red"),
         "weapon": {"name": "Vandal", "type": "Weapon"}, "assistants": [], "location": {"x": 2000, "y": 0}, "player_locations": []},
        {"round": 1, "time_in_round_in_ms": 6000, "killer": identity("e2", "Red"), "victim": identity("me"),
         "weapon": {"name": "Vandal", "type": "Weapon"}, "assistants": [], "location": {"x": 0, "y": 0}, "player_locations": []},
    ]
    doc["players"] = {
        "me": {"team": "Blue", "agent": "KAY/O"}, "mate": {"team": "Blue", "agent": "Jett"},
        "e1": {"team": "Red", "agent": "Omen"}, "e2": {"team": "Red", "agent": "Sova"},
    }
    doc["rounds"] = [{"start": 0, "buy_end": 10000}, {"start": 20000, "buy_end": 30000}]
    doc["tracks"] = {
        "me": [[15000, 0, 0, 0, 0, 0], [16000, 0, 0, 0, 0, 0], [35000, 0, 0, 0, 0, 0], [36000, 0, 0, 0, 0, 0]],
        "mate": [[15000, 0, 3000, 0, 0, 0], [16000, 0, 3000, 0, 0, 0], [35000, 0, 600, 0, 0, 0], [36000, 0, 600, 0, 0, 0]],
        "e1": [[15000, 1500, 0, 0, 180, 0], [35000, 1500, 0, 0, 180, 0]],
        "e2": [[15000, 1500, 0, 0, 180, 0], [16000, 1500, 0, 0, 180, 0], [35000, 1500, 0, 0, 180, 0], [36000, 1500, 0, 0, 180, 0]],
    }
    # Round 0: me shoots while moving (400 cm/s = 4 m/s > 1.5 m/s -> False); mate shoots stopped (0 cm/s -> True).
    # Round 1: me shoots stopped (0 cm/s -> True).
    doc["shots"] = [
        {"puuid": "me", "t": 15000, "weapon": "Vandal", "category": "rifle", "x": 0, "y": 0, "z": 76, "yaw": 0, "pitch": 0, "speed": 400},
        {"puuid": "mate", "t": 15050, "weapon": "Vandal", "category": "rifle", "x": 0, "y": 500, "z": 76, "yaw": -18, "pitch": 0, "speed": 0},
        {"puuid": "me", "t": 35000, "weapon": "Vandal", "category": "rifle", "x": 0, "y": 0, "z": 76, "yaw": 0, "pitch": 0, "speed": 0},
    ]
    doc["damage"] = [
        {"shot": 0, "puuid": "me", "victim": "e2", "t": 15000, "damage": 40, "part": "body"},
        {"shot": 1, "puuid": "mate", "victim": "e2", "t": 15050, "damage": 40, "part": "body"},
        {"shot": 2, "puuid": "me", "victim": "e2", "t": 35000, "damage": 40, "part": "body"},
    ]

    game = coaching.Game(doc, m, "me")
    mcard, mrows, mat = coaching.movement_card([game])
    assert [(r["round"], r["did"]) for r in mrows] == [(1, False), (2, True)]
    assert not mat
    assert mcard["reference"][0]["chart"]["you"] == 50.0 and mcard["reference"][0]["chart"]["peer"] == 100.0
    assert mcard["watch"] and "round=0&" in mcard["watch"]
    assert mcard["cue"] == "Stop before firing bullet 1"
    assert not copylint.lint_text([mcard["own"], mcard["instruction"], mcard["measure"],
                                   *(r["text"] for r in mcard["reference"])])

    acard, arows, _ = coaching.advantage_card([game])
    assert [(r["round"], r["did"]) for r in arows] == [(1, False), (2, True)]
    assert acard["reference"][0]["chart"]["you"] == 50.0
    assert acard["watch"] and "round=0&t=4.0" in acard["watch"]
    assert acard["cue"] == "Up a man: stay within 12 m to be traded"
    assert not copylint.lint_text([acard["own"], acard["instruction"], acard["measure"],
                                   *(r["text"] for r in acard["reference"])])

    page = coaching.build([m], [doc], {}, {"me"}, {"Bind": CALLOUTS}, ({}, []), {}, {})
    assert page["general"]["movement"]["you_pct"] == 50 and page["general"]["movement"]["peer_pct"] == 100
    assert page["general"]["advantage"]["you_pct"] == 50
    assert not copylint.lint_text([page["general"]["headline"], page["general"]["detail"]])
    ids = {ch["id"] for ch in page["last_game"]["checks"]}
    assert "movement" in ids and "advantage" in ids
