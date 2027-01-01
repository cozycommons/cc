import coach
import meta
from meta_ingest import Corpus, compact
from test_coach import FOES, ME, kill, match


def with_tiers(m: dict, tier: int) -> dict:
    for p in m["players"]:
        p["tier"] = {"id": tier, "name": "x"}
    return m


def test_rank_buckets_follow_competitive_tier_ids():
    assert [meta.rank_of_tier(t) for t in (0, 3, 5, 6, 14, 15, 24, 26, 27)] == [None, "Iron", "Iron", "Bronze", "Gold", "Platinum", "Immortal", "Immortal", "Radiant"]
    m = with_tiers(match([]), 12)
    m["players"][0]["tier"] = {"id": 0}  # one unrated player doesn't move the lobby
    assert meta.lobby_rank(m) == "Gold"


def test_first_blood_win_rate_counts_each_round_once():
    kills = [kill(0, 1000, ME, "e1", (0, 0), (500, 0)), kill(0, 2000, "e2", "m1", (0, 0), (500, 0)), kill(1, 1000, "e1", ME, (0, 0), (500, 0))]
    c, times = meta.match_patterns(match(kills, rounds=2, lost=True))  # Red wins both rounds
    assert (c["fb_rounds"], c["fb_wins"]) == (2, 1) and times["first_blood"] == [1.0, 1.0]


def test_ladder_reports_the_biggest_changes_to_the_next_rank():
    def g(trade: float, plant_a: float) -> dict:
        q = [trade - 0.1 + i * 0.01 for i in range(21)]
        return {
            "players": 50, "matches": 40, "metrics": {"trade_rate": {"q": q}},
            "timing": {"plant_A": {"n": 60, "q": [plant_a - 10 + i for i in range(21)]}},
            "first_blood_win": 0.7, "agents": {"Jett": 0.1},
        }
    b = {"groups": {"all|*|Gold": g(0.30, 40), "all|*|Platinum": g(0.40, 32), "all|*|Iron": {"players": 50, "matches": 3}}}
    lad = meta.ladder(b, None, "Gold")
    assert lad["ranks"] == ["Gold", "Platinum"] and lad["target"] == "Platinum"  # Iron has too few matches
    texts = [c["text"] for c in lad["climb"]]
    assert texts[0].startswith("Trade a teammate") and "Platinum 40% vs Gold 30%" in texts[0]
    assert "8s earlier at Platinum" in texts[1]


def test_site_flow_snapshots_every_player_and_finds_the_site_entry():
    # Red plants B in round 0 and so attacks; the first kill is a pick in mid, the entry is on B.
    plant = {"id": 0, "site": "B", "round_time_in_ms": 40000, "player": {"puuid": "e0", "team": "Red"}, "location": {"x": 0, "y": 0}, "player_locations": []}
    kills = [
        kill(0, 5000, "e1", "m1", (5000, 5000), (5200, 5000), {ME: ((800, 0), 0.0)}),
        kill(0, 21000, "e2", "m2", (-400, 0), (100, 0)),
    ]
    callouts = [("Mid Courtyard", 5000, 5000), ("B Site", 0, 0)]
    [(site, f)] = list(meta.round_flows(match(kills, rounds=1, plant=plant), callouts))
    assert site == "B" and f.first_fight == [5.0] and f.entry == [21.0] and f.plant == [40.0]
    s = f.summary()
    assert all(not cells for cells in s["cells"].values())  # every cell seen once is dropped as noise
    assert f.cells["defense|0"][(2, 0)] == 1 and f.cells["attack|0"][(12, 12)] == 1 and f.cells["attack|2"][(-1, 0)] == 1


def test_lobby_relative_metrics_never_appear_in_what_changes():
    def g(fd: float, trade: float) -> dict:
        q = lambda c: [c - 0.1 + i * 0.01 for i in range(21)]  # noqa: E731
        return {"players": 50, "matches": 40, "metrics": {"first_death": {"q": q(fd)}, "trade_rate": {"q": q(trade)}}, "timing": {}}
    b = {"groups": {"all|*|Gold": g(0.10, 0.27), "all|*|Platinum": g(0.30, 0.33)}}
    keys = [c["key"] for c in meta.ladder(b, None, "Gold")["climb"]]
    assert keys == ["trade_rate"]  # first_death moved more but is zero-sum inside a lobby


def test_climb_drops_steps_that_go_against_the_ladder():
    def g(iso: float, trade: float) -> dict:
        q = lambda c: [c - 0.1 + i * 0.01 for i in range(21)]  # noqa: E731
        return {"players": 50, "matches": 40, "metrics": {"isolated_death": {"q": q(iso)}, "trade_rate": {"q": q(trade)}}, "timing": {}}
    # Platinum dies isolated more than Gold, but Immortal less: noise, not a lesson.
    b = {"groups": {"all|*|Gold": g(0.40, 0.27), "all|*|Platinum": g(0.44, 0.28), "all|*|Immortal": g(0.39, 0.33)}}
    climb = meta.ladder(b, None, "Gold")["climb"]
    assert [c["key"] for c in climb] == ["trade_rate"] and "Immortal 33%" in climb[0]["text"]


def test_round_entry_is_the_first_fight_with_a_defender_on_a_site():
    # Red plants in round 0, so Red attacks. A mid pick first, then the entry onto B from B Long.
    plant = {"id": 0, "site": "B", "round_time_in_ms": 40000, "player": {"puuid": "e0", "team": "Red"}, "location": {"x": 0, "y": 0}, "player_locations": []}
    kills = [
        kill(0, 5000, "e1", "m1", (5000, 5000), (5200, 5000)),
        kill(0, 20000, "m2", "e2", (0, 100), (3000, 0)),  # defender on B Site kills attacker at B Long
    ]
    callouts = [("Mid Courtyard", 5000, 5000), ("B Site", 0, 0), ("B Long", 3000, 0)]
    m = match(kills, rounds=1, plant=plant, lost=True)  # Red (attackers) win
    assert list(meta.round_entries(m, callouts)) == [("B", "B Long", True, True)]
    assert meta.site_of("Mid Courtyard") is None and meta.site_of("C Link") == "C"


def test_coverage_round_keeps_who_utility_would_meet():
    # Red attacks (planted B at 40 s). Entry at 20 s on B Site; a retake kill at 45 s.
    plant = {"id": 0, "site": "B", "round_time_in_ms": 40000, "player": {"puuid": "e0", "team": "Red"}, "location": {"x": 0, "y": 0}, "player_locations": []}
    kills = [
        kill(0, 15000, "e1", "m1", (3000, 0), (2900, 0)),  # mid pick: the defender isn't in the B area
        kill(0, 20000, "m2", "e2", (0, 100), (3000, 0), {"m3": ((200, 50), 0.0), "e3": ((2800, 40), 0.0)}),
        kill(0, 45000, "m3", "e3", (500, 500), (0, 10)),
    ]
    callouts = [("B Site", 0, 0), ("Mid Courtyard", 3000, 0)]
    [c] = list(meta.coverage_round(match(kills, rounds=1, plant=plant), callouts))
    assert c["site"] == "B" and c["planted"]
    assert sorted(c["def_entry"]) == [[0, 100], [200, 50]]  # m2 (killer) and m3, both defenders
    assert [3000, 0] in c["att_pre"] and [2800, 40] in c["att_pre"]  # attackers in the 10 s before
    assert c["def_post"] == [[500, 500]]  # only the defender after the plant


def test_trend_groups_your_matches_by_iso_week():
    a = match([kill(0, 1000, ME, "e1", (0, 0), (500, 0))], rounds=2)
    b = match([], rounds=3)
    a["metadata"]["started_at"], b["metadata"]["started_at"] = "2026-11-16T10:00:00Z", "2026-11-23T10:00:00Z"
    t = meta.trend([a, b], {ME})
    assert [w["week"] for w in t["weeks"]] == ["2026-W47", "2026-W48"]
    kpr = next(r for r in t["rows"] if r["key"] == "kills_per_round")
    assert kpr["values"] == {"2026-W47": 0.5, "2026-W48": 0.0}


def test_ladder_crawl_fills_the_emptiest_rank_and_prefers_kayo(tmp_path):
    corpus = Corpus(tmp_path)
    gold = with_tiers(match([]), 12)
    corpus.by_rank.update({"Gold": 5, "Silver": 1})
    corpus.note(gold, stored=False)
    silver = with_tiers(match([]), 9)
    for i, p in enumerate(silver["players"]):
        p["agent"] = {"name": "KAY/O" if i == 3 else "Jett"}
    corpus.note(silver, stored=False)
    assert corpus.next_ladder_player(per_rank=10) == silver["players"][3]["puuid"]


def test_counts_match_the_coach_definitions():
    near_me = {ME: ((500, 0), 0.0)}
    kills = [
        kill(0, 1000, "e1", ME, (3000, 0), (0, 0)),  # first death, 30 m duel lost, nobody near
        kill(1, 1000, ME, "e1", (0, 0), (500, 0)),  # first kill, short range
        kill(2, 1000, "e1", "m1", (2000, 0), (0, 0), near_me),  # trade chance...
        kill(2, 2000, ME, "e1", (500, 0), (2000, 0)),  # ...taken within 3 s
    ]
    (ctx,) = coach.contexts([match(kills, rounds=4)], {ME})
    c = meta.counts(ctx)
    assert (c["rounds"], c["first_deaths"], c["first_kills"], c["kills"], c["deaths"]) == (4, 1, 1, 2, 1)
    assert (c["trade_chances"], c["trades"], c["isolated_deaths"]) == (1, 1, 1)
    assert (c["long_duels"], c["long_wins"]) == (1, 0)
    assert c["survived"] == 3 and c["hits"] == 40 and c["hs"] == 8


def test_compacted_match_coaches_identically():
    kills = [kill(r, 5000, "e1", ME, (4000, 0), (0, 0)) for r in range(8)]
    m = match(kills, weapon_type="SMG")
    full, small = coach.coach([m], {ME}), coach.coach([compact(m)], {ME})
    assert [f["stat"] for f in full["findings"]] == [f["stat"] for f in small["findings"]]


def test_each_player_gets_a_context():
    assert {c.puuid for c in meta.player_contexts(match([]))} >= {ME, *FOES}


def test_percentile_places_value_in_distribution():
    qs = meta.quantiles([i / 100 for i in range(101)])
    assert meta.percentile(qs, 0.25) == 0.25 and meta.percentile(qs, -1) == 0 and meta.percentile(qs, 2) == 1


def test_findings_at_or_above_the_meta_median_are_not_flagged():
    kills = [kill(r, 5000, "e1", ME, (4000, 0), (0, 0)) for r in range(8)]
    m = match(kills, weapon_type="SMG")
    ok = {"label": "x", "better_than": 0.6, "enough": True}
    bad = {"label": "x", "better_than": 0.1, "enough": True}
    report = coach.coach([m], {ME}, benchmarks={"opening_deaths": ok, "long_range_duels": bad})
    keys = {f["key"] for f in report["findings"]}
    assert "opening_deaths" not in keys and "long_range_duels" in keys
    assert [n["key"] for n in report["normal_for_meta"]] == ["opening_deaths"]
    assert next(f for f in report["findings"] if f["key"] == "long_range_duels")["meta"] == bad
