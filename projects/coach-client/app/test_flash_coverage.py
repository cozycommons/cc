import flash_coverage as fc


class Open:
    def has_los(self, a, b):
        return True


def test_empty_flash_keeps_later_contact_and_observed_cross_round_holds():
    flash = dict(
        puuid="me",
        t=1,
        pop=[2, 500, 0, 76],
        hits=[],
        path=[[1 + i / 10, 500, 0, 76] for i in range(11)],
    )
    world = dict(
        match_id="m",
        map="Bind",
        round=0,
        players={"me": dict(team="a"), "e": dict(team="b", agent="Brimstone")},
        tracks={
            "me": [[1, 800, 0, 0, 180, 0]],
            "e": [[2, 0, 0, 0, 180, 0], [4, 0, 0, 0, 0, 0]],
        },
        kills=[],
        utility=[],
        intel=dict(fights=[dict(me="me", enemy="e", t=4.5, enemy_saw=dict(enemy_t=4))]),
    )
    sight = dict(at=[-500, 0, 0], view=[0, 0], foe=[800, 0, 0], deg=0)
    reports = [
        dict(
            map="Bind",
            match_id="m",
            sights=[dict(sight, round=n) for n in (0, 1, 1, 2)],
        )
    ]
    trial = dict(t=1, pop=[2, -900, 0, 76], path=[])
    result = fc.coverage(world, flash, Open(), reports, trial)
    later, other, actual = result["holds"]
    assert actual["recorded"]["reason"] == "Outside view"
    assert later["gap"] == 2 and later["actual"] == "Outside view"
    assert later["recorded"]["warning"] == 1000 and not later["recorded"]["reason"]
    assert later["trial"]["reason"] == "Outside view"
    assert other["rounds"] == 2
    assert not flash["hits"]


def test_missing_path_does_not_mean_instant_warning():
    pose = [0, 0, 0, 0, 0, 0]
    flash = dict(t=0, pop=[1, 500, 0, 76])
    info = fc.assess(Open(), pose, flash, {})
    assert info["warning"] is None and not info["reason"]
    smoke = dict(utility=[dict(kind="smoke", x=250, y=0, radius=50, t=0, end=2)])
    assert fc.assess(Open(), pose, flash, smoke)["reason"] == "Through smoke"
    assert (
        fc.assess(Open(), pose, dict(flash, pop=[1, 5000, 0, 76]), {})["reason"]
        == "Beyond range"
    )


def test_smoke_blocks_only_the_part_of_the_sightline_inside_the_sphere():
    pose = [0, 0, 0, 0, 0, 0]
    smoke = dict(kind="smoke", x=900, y=0, z=76, radius=200, t=0, end=2)
    smokes = dict(utility=[smoke])
    high = dict(t=0, pop=[1, 1000, 0, 576])
    assert fc.assess(Open(), pose, high, smokes)["reason"] is None
    low = dict(t=0, pop=[1, 1000, 0, 76])
    assert fc.assess(Open(), pose, low, smokes)["reason"] == "Through smoke"
    smoke["x"] = 300  # Same high pop, but the eye ray now climbs through smoke.
    assert fc.assess(Open(), pose, high, smokes)["reason"] == "Through smoke"
    smoke["end"] = 0.9
    assert fc.assess(Open(), pose, high, smokes)["reason"] is None
