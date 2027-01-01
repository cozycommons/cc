import math

import flash_accuracy
import flash_sim


def test_standing_launch_matches_recorded_throws():
    recorded = [(0.7, 18.10, 2.69), (15.8, 16.85, 7.09), (55.0, 9.46, 15.66)]
    for pitch, horizontal, vertical in recorded:
        vx, vy, vz = flash_sim.aimed_launch("overhand", 0.0, pitch)
        assert abs(math.hypot(vx, vy) - horizontal) < 0.4
        assert abs(vz - vertical) < 0.4


def test_recorded_throw_reproduces_its_own_pop():
    eye, yaw, pitch = (100.0, 200.0, 300.0), 40.0, 10.0
    sim = flash_sim.simulate_flash(None, eye, yaw, pitch, "overhand")
    aim = flash_sim.direction(yaw, pitch)
    doc = {
        "map": "Test",
        "tracks": {"me": [[900, 0, 0, 0, yaw, pitch, 0], [1000, 0, 0, 0, yaw, pitch, 0], [1100, 0, 0, 0, yaw, pitch, 0]]},
        "flashes": [{
            "t": 1000, "puuid": "me", "kind": "kayo_flash_drive_overhand", "yaw": yaw,
            "x": eye[0] + 25 * aim[0], "y": eye[1] + 25 * aim[1], "z": eye[2] + 25 * aim[2],
            "pop": [2600, *sim["pop"][1:]],
        }],
    }
    [throw] = flash_accuracy.recorded_throws(doc)
    assert throw.standing
    assert flash_accuracy.pop_error_m(None, throw) < 0.01


def test_lineup_aid_finds_the_wall_under_the_crosshair_and_measures_wiggle():
    wall = [400, -500, 0, 400, 500, 0, 400, 500, 500, 400, -500, 0, 400, 500, 500, 400, -500, 500]
    mesh = flash_sim.CollisionMesh.from_raw_cm(wall)
    aid = flash_sim.lineup_aid(mesh, (0, 0, 160), 0.0, 5.0, "overhand")
    assert aid["anchor"]["distance_m"] == 4.0
    assert aid["anchor"]["point"][0] == 400.0
    assert 0 < aid["aim_wiggle_m"] < 2
    assert 0 < aid["step_wiggle_m"] < 2


def test_hold_coverage_weights_holds_on_the_nearest_site():
    floor = [-3000, -3000, 0, 3000, -3000, 0, 3000, 3000, 0, -3000, -3000, 0, 3000, 3000, 0, -3000, 3000, 0]
    wall = [1500, 200, 0, 1500, 3000, 0, 1500, 3000, 600, 1500, 200, 0, 1500, 3000, 600, 1500, 200, 600]
    mesh = flash_sim.CollisionMesh.from_raw_cm(floor + wall)
    sites = {
        "A": [
            {"x": 2000, "y": -500, "eye_z": 160, "share": 0.3},
            {"x": 2000, "y": 1500, "eye_z": 160, "share": 0.1},
        ],
        "B": [{"x": -90000, "y": 0, "eye_z": 160, "share": 0.5}],
    }
    path = [[0.0, 0, 0, 160], [0.5, 1000, -300, 300]]
    pop = [0.5, 1000, -300, 300]
    cover = flash_sim.hold_coverage(mesh, path, pop, (0, 0, 160), sites)
    assert cover["site"] == "A"
    assert [s["blinded"] for s in cover["spots"]] == [True, False]
    assert cover["blinded_share"] == 0.75
