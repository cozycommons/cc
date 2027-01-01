import copylint
import swing

RED = [f"r{i}" for i in range(5)]
BLUE = [f"b{i}" for i in range(5)]


def kill(rnd: int, t: int, killer: str, victim: str, at: tuple[int, int] = (0, 0), near: dict[str, tuple[int, int]] | None = None) -> dict:
    locs = [{"player": {"puuid": p}, "location": {"x": x, "y": y}} for p, (x, y) in (near or {}).items()]
    return {"round": rnd, "time_in_round_in_ms": t, "killer": {"puuid": killer}, "victim": {"puuid": victim},
            "location": {"x": at[0], "y": at[1]}, "player_locations": locs}


def match(kills: list[dict], winners: list[str], started: str = "2026-11-01") -> dict:
    # Red plants in round 0, so Red attacks the first half.
    rounds = [{"id": i, "winning_team": w, "result": "Elimination", "plant": None} for i, w in enumerate(winners)]
    rounds[0]["plant"] = {"round_time_in_ms": 90_000, "player": {"puuid": "r0", "team": "Red"}}
    players = [{"puuid": p, "team_id": "Red", "agent": {"name": "KAY/O"}} for p in RED] + \
              [{"puuid": p, "team_id": "Blue", "agent": {"name": "Jett"}} for p in BLUE]
    return {"metadata": {"match_id": "m1", "map": {"name": "Lotus"}, "started_at": started}, "players": players,
            "teams": [{"team_id": "Red"}, {"team_id": "Blue"}], "rounds": rounds, "kills": kills}


def model() -> swing.WinModel:
    # Attackers win 5v5 half the time, 4v5 a quarter, 5v4 three quarters.
    counts = {}
    for key, (w, n) in {"x0": (500, 1000), "x-1": (250, 1000), "x1": (750, 1000)}.items():
        counts[key] = [w, n]
    return swing.WinModel(counts)


def test_rounds_track_alive_counts_and_the_plant() -> None:
    m = match([kill(0, 10_000, "b0", "r0"), kill(0, 95_000, "r1", "b1")], ["Red"] + ["Blue"] * 12)
    rnd = swing.rounds_of(m)[0]
    assert rnd.attackers == "Red" and rnd.att_won
    assert [(k.before, k.after) for k in rnd.kills] == [((5, 5, False), (4, 5, False)), ((4, 5, True), (4, 4, True))]
    assert swing.time_bin(95_000, 90_000, True) == 5  # first post-plant bin


def test_sparse_cells_shrink_toward_the_alive_difference() -> None:
    wm = swing.WinModel({"x-1": [250, 1000], "p-10": [0, 0], "s450": [0, 0], "t4502": [10, 10]})
    # Ten wins out of ten in the finest cell moves 25% only part of the way.
    p = wm.p(4, 5, False, 2)
    assert 0.25 < p < 0.6
    assert wm.p_alive_diff(4, 5) == (250 + 1) / (1000 + 2)


def test_deaths_sort_into_one_habit_each() -> None:
    far = {"r1": (5000, 0)}  # 50 m away: isolated
    kills = [
        kill(1, 5_000, "b0", "r0"),                    # r0 dies first in round 1
        kill(2, 5_000, "b0", "r3"),                    # someone else dies first in round 2
        kill(2, 8_000, "b1", "r0", near=far),          # r0 dies alone, untraded
        kill(3, 5_000, "b2", "r1", near={"r0": (300, 0)}),  # teammate dies 3 m from r0, nobody trades
        kill(4, 5_000, "b3", "r4"),
        kill(4, 6_000, "b4", "r0"),                    # r0 dies...
        kill(4, 7_000, "r2", "b4"),                    # ...and r2 trades it
    ]
    m = match(kills, ["Blue"] * 13)
    events = swing.habit_events(m, swing.rounds_of(m), "r0", model())
    assert [(e.round, e.habit) for e in events] == [(1, "opening"), (2, "isolated"), (3, "missed_trade"), (4, "traded")]
    opening = events[0]
    assert opening.swing < 0 and abs(opening.p_before + opening.swing - opening.p_after) < 1e-9
    traded = events[3]
    assert abs(traded.swing) < abs(opening.swing)  # the trade wins most of it back


def evidence(promotable: bool = True) -> dict:
    row = {"games": 1000, "per_game": -0.5, "sd": 0.5, "events": 5000}
    habit = {"promotable": promotable, "by_rank": {"Gold": row}, "all": row, "events": 50_000, "won_with": 0.3, "won_without": 0.55,
             "low_ranks": -0.5, "high_ranks": -0.4, "rank_rho": 0.7}
    return {"matches": {"corpus": 3000}, "habits": {"opening": habit, "isolated": {**habit, "promotable": False}}}


def game(match_id: str, opening: float, isolated: float) -> dict:
    costs = {h.key: [0.0, 0] for h in swing.HABITS}
    costs["opening"] = [-opening, 2]
    costs["isolated"] = [-isolated, 3]
    return {"match_id": match_id, "map": "Lotus", "date": "2026-11-01", "agent": "KAY/O", "rounds": 20, "costs": costs, "events": []}


def test_focus_only_promotes_corpus_checked_habits() -> None:
    games = [game(f"g{i}", 1.5, 3.0) for i in range(9)]
    f = swing.focus(games, evidence(), "Gold", set())
    # Isolated costs more but failed the corpus check, so dying first is the focus.
    assert f["habit"] == "opening" and f["games"] == 9 and f["times"] == 18
    assert f["you_per_game"] == 1.5 and f["peers_per_game"] == 0.5 and f["clear"]
    assert [t["rounds_lost"] for t in f["trend"]] == [1.5] * 9
    assert swing.focus(games, evidence(promotable=False), "Gold", set()) is None


def test_focus_says_when_the_gap_is_within_normal_spread() -> None:
    f = swing.focus([game("g0", 0.6, 0.0), game("g1", 0.6, 0.0)], evidence(), "Gold", set())
    assert f["habit"] == "opening" and not f["clear"]


def test_focus_adjusts_p_value_for_multiple_promotable_habits_and_skips_unrated() -> None:
    ev = evidence()
    base = ev["habits"]["opening"]
    ev["habits"] = {k: dict(base) for k in ("post_plant", "opening", "isolated", "untraded", "missed_trade")}
    # Raw z = (0.76 - 0.5) / (0.5 / sqrt(7)) ≈ 1.38 -> raw p ≈ 0.17 (leaning), but across 5 habits -> early call.
    games = [game(f"g{i}", 0.76, 0.0) for i in range(7)]
    f = swing.focus(games, ev, "Gold", set())
    assert f["habit"] == "opening" and f["evidence"]["label"] == "early call" and f["evidence"]["p"] > 0.5
    unrated = {**match([], ["Red"] * 13), "metadata": {"match_id": "u1", "queue": {"id": "unrated"}}}
    assert not swing.ranked(unrated)


def test_habit_copy_passes_copylint() -> None:
    found = copylint.lint_text([h.label + "." for h in swing.HABITS] + [h.fix for h in swing.HABITS if h.fix])
    assert not found, found
