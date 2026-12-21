import pytest
import flash_pov


class Area:
    def __init__(self, blocked=False):
        self.blocked = blocked

    def has_los(self, a, b):
        return not self.blocked

    def raycast(self, a, delta):
        return None


def fixture():
    source = dict(
        puuid="me",
        kind="kayo_flash_drive_underhand",
        round=0,
        path=[[i / 10, 500, 0, 76] for i in range(11)],
        pop=[1, 500, 0, 76],
        hits=[dict(puuid="enemy", seconds=2)],
    )
    sample = dict(
        source,
        round=1,
        hits=[dict(puuid="enemy", seconds=1.6), dict(puuid="me", seconds=0.04)],
    )
    doc = dict(
        players={"me": {"team": "red"}, "enemy": {"team": "blue"}},
        flashes=[source, sample],
    )
    world = dict(
        round=0,
        tracks={"enemy": [[i / 60, 0, 0, 0, 0, 0] for i in range(121)]},
        utility=[],
        kills=[],
    )
    return doc, world, source


def test_reference_excludes_current_throw_friendly_and_other_kind():
    doc, _, _ = fixture()
    assert flash_pov.reference(doc, "underhand", "me", 0) == {"n": 1, "seconds": 1.6}
    assert flash_pov.reference(doc, "overhand", "me", 0) == {"n": 0, "seconds": None}


@pytest.mark.parametrize(
    "response,expected",
    [("recorded", True), ("hold", True), ("turn", False), ("retreat", True)],
)
def test_same_flight_response_changes_exposure(response, expected):
    doc, world, f = fixture()
    result = flash_pov.compare(world, doc, f, f, "enemy", "underhand", response, Area())
    assert result["blind"] is expected
    if response == "retreat":
        assert min(r[1] for r in result["camera"]) == -100
    assert f["hits"][0]["seconds"] == 2
    assert all(r[1] == r[4] == 0 for r in world["tracks"]["enemy"])


def test_missing_track_and_occlusion_do_not_inherit_recorded_hit():
    doc, world, f = fixture()

    def check(mesh):
        return flash_pov.compare(
            world, doc, f, f, "enemy", "underhand", "recorded", mesh
        )["blind"]

    assert check(Area(True)) is False
    world["tracks"].clear()
    assert check(Area()) is None


def test_first_glimpse_survives_bounce_occlusion_and_looking_away():
    from personal_flashes import warning_ms
    import flash_sim

    class Cover(Area):
        def has_los(self, a, b):
            return b[1] < 0.5

    doc, world, f = fixture()
    # Visible at release, hidden mid-flight, briefly visible before pop.
    path = [[i / 10, 500, 100 if 1 <= i <= 8 else 0, 76] for i in range(11)]
    flight = dict(f, path=path, bounces=[path[4]])
    mesh = Cover()
    for reaction in ("recorded", "hold", "turn", "retreat"):
        trial = flash_pov.compare(
            world, doc, f, flight, "enemy", "underhand", reaction, mesh
        )
        assert trial["cue"] == 0
        assert trial["warning"] == 1000
        assert trial["sounds"][1]["event"] == "Bounce"
    assert flash_sim.dodge_window_ms(mesh, path, path[-1], (0, 0, 76), 0) == 1000
    for row in world["tracks"]["enemy"]:
        if row[0] > 0.6:
            row[4] = 180
    assert warning_ms(mesh, world["tracks"]["enemy"], flight, {}) == 1000
    assert warning_ms(mesh, world["tracks"]["enemy"][12:], flight, {}) is None


def test_warning_includes_original_targets_lost_by_trial():
    from personal_flashes import coaching

    doc, world, original = fixture()
    doc["players"]["enemy"]["agent"] = "Skye"
    world.update(players=doc["players"], shots=[[1.1, "me"]], flashes=[original])
    trial = dict(
        path=original["path"] + [[1.1, 500, 0, 76]], pop=[1.2, 500, 0, 76], enemies=[]
    )
    coaching(world, original, "me", Area(), [trial])
    assert trial["earlier"] == trial["lost"] == ["Skye"]
    assert trial["late"]


def test_tucked_view_separates_player_and_flash_visibility():
    class Corner:
        def has_los(self, a, b):
            return a[1] < 0.4 or b[1] > 0.4

    world = dict(
        tracks={
            "enemy": [[0.8, 0, 50, 0, 90, 0], [1, 0, 0, 0, 0, 0]],
            "me": [[1, 500, 0, 0, 0, 0], [1.1, 500, 80, 0, 0, 0]],
        },
        kills=[],
        utility=[],
    )
    flash = dict(t=0.9, path=[[0.9, 350, 70, 76]], pop=[1, 400, 70, 76])
    result = flash_pov.tucked_view(world, Corner(), "enemy", "me", 1, flash)
    assert result["distance"] == 0.5
    assert result["views"] == [[1, False], [1.1, True]]
    assert result["direct"] and result["warning"] == 100
    assert flash_pov.tucked_view(world, Area(), "enemy", "me", 1) is None
    world["kills"] = [dict(victim="enemy", t=0.9)]
    assert flash_pov.tucked_view(world, Corner(), "enemy", "me", 1) is None
