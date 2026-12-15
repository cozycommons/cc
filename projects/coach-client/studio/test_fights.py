import fights
from test_swing import kill, match


def gun(k: dict, name: str = "Vandal") -> dict:
    return {**k, "weapon": {"name": name, "type": "Weapon"}}


def with_loadout(m: dict, weapon: dict[str, str]) -> dict:
    for r in m["rounds"]:
        r["stats"] = [{"player": {"puuid": p}, "stats": {"headshots": 1, "bodyshots": 3, "legshots": 0},
                       "economy": {"weapon": {"name": w}}} for p, w in weapon.items()]
    return m


def test_tally_files_each_gunfight_by_weapon_distance_and_opening() -> None:
    kills = [
        gun(kill(0, 5_000, "r0", "b0", at=(500, 0), near={"r0": (0, 0)})),       # r0 wins the opening, 5 m, rifle
        gun(kill(0, 9_000, "b1", "r0", at=(0, 0), near={"b1": (2500, 0)})),      # r0 loses at 25 m
        {**kill(1, 4_000, "b2", "r0"), "weapon": {"name": "Blade Storm", "type": "Ability"}},  # not a gunfight
        gun(kill(2, 3_000, "r1", "r0")),                                          # a teamkill isn't a duel
    ]
    m = with_loadout(match(kills, ["Red"] * 13), {"r0": "Vandal", "b0": "Sheriff", "b1": "Phantom"})
    c = fights.tally(m, "r0")
    assert (c["duels"], c["won"], c["openings"], c["open_won"]) == (2, 1, 1, 1)
    assert (c["duels:Rifle"], c["won:Rifle"]) == (2, 1)
    assert c["won:Under 10 m"] == 1 and c["duels:20-30 m"] == 1 and c["won:20-30 m"] == 0
    assert (c["hs"], c["hits"]) == (13, 52)


def evidence(sd: float = 0.12) -> dict:
    gold = {"Gold": {"value": 0.5, "n": 1000, "games": 900}, "Platinum": {"value": 0.53, "n": 800, "games": 300}}
    return {"matches": 10, "rates": {"duel": {"in_lobby": {"Gold": gold}, "sd_by_rank": {"Gold": sd}, "sd": sd, "d_within": 0.6}}}


def test_your_fights_leads_only_when_the_gap_beats_the_habit_focus() -> None:
    lost = [gun(kill(i, 5_000, "b0", "r0")) for i in range(7)] + [gun(kill(i, 5_000, "r0", "b1")) for i in range(7, 10)]
    m = match(lost, ["Blue"] * 13)
    out = fights.your_fights([m], {"r0"}, evidence(), "Gold", {"m1"})
    assert (out["duels"], out["won"], out["you"]) == (10, 3, 0.3)
    assert out["peers"] == 0.5 and (out["up_rank"], out["up"]) == ("Platinum", 0.53)
    assert out["z"] == round(0.2 / 0.12, 2) and out["lead"]
    assert out["evidence"]["label"] == "leaning"
    assert 0 < out["up_evidence"]["p"] < out["evidence"]["p"]
    assert out["evidence"]["n"] == 1
    assert not fights.your_fights([m], {"r0"}, evidence(), "Gold", set(), focus_z=2.0)["lead"]
    # The lost gunfight to watch is round 0's opening, the only opening r0 lost.
    assert out["watch"]["round"] == 0 and out["watch"]["opening"]
    assert fights.your_fights([m], {"r0"}, evidence(), "Silver", set()) is None
    # Unrated games with 13+ rounds must not enter ranked gunfight stats.
    unrated = {**m, "metadata": {**m["metadata"], "queue": {"id": "unrated"}}}
    assert fights.your_fights([unrated], {"r0"}, evidence(), "Gold", set()) is None
