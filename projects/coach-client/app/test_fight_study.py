import pytest

import flash_sim
import server


def test_simulation_uses_new_pop_time_facing_and_cover(monkeypatch):
    wall = [100, -200, -400, 100, 200, -400, 100, 200, 500,
            100, -200, -400, 100, 200, 500, 100, -200, 500]
    mesh = flash_sim.CollisionMesh.from_raw_cm(wall)
    monkeypatch.setattr(flash_sim, "load_map_collision", lambda *_: mesh)
    tracks = {
        "me": [[3, 0, 0, 90, 180, 0]],
        "toward": [[4, -1000, 0, 90, 0, 0]],
        "turned": [[4, -1000, 0, 90, 180, 0]],
        "behind_wall": [[4, 200, 0, 90, 180, 0]],
        "gone": [[3, -1000, 0, 90, 0, 0]],
        "dead": [[4, -1000, 0, 90, 0, 0]],
    }
    world = {"map": "Bind", "players": dict.fromkeys(tracks), "tracks": tracks,
             "kills": [{"victim": "dead", "t": 3.8}],
             "flashes": [{"puuid": "me", "kind": "kayo_flash_drive_overhand", "t": 3}]}
    args = {"index": 0, "yaw": 0, "pitch": 0, "kind": "underhand"}
    result = server.study_throw(world, args)
    assert result["path"][0][0] == 3
    assert result["path"][-1] == result["pop"]
    assert result["pop"][0] == 4
    assert result["exposed"] == ["toward"]
    assert result["missing"] == ["me", "gone"]
    assert not result["hits"]
    with pytest.raises(server.ApiError):
        server.study_throw(world, dict(args, pitch=float("nan")))
    world["flashes"][0]["kind"] = "phoenix_curveball_left"
    with pytest.raises(server.ApiError):
        server.study_throw(world, args)


def test_replay_calibrates_from_early_flight_and_applies_aim_delta(monkeypatch):
    mesh = flash_sim.CollisionMesh.from_raw_cm([])
    monkeypatch.setattr(flash_sim, "load_map_collision", lambda *_: mesh)
    path = [[3 + t, 100 + 1600*t, 0, 166 + 600*t - 375*t*t] for t in (0, .1, .2, .3)]
    path.append([3.4, 450, 0, 330])  # deflection after the launch samples
    flash = dict(t=3, puuid="me", kind="kayo_flash_drive_overhand", path=path)
    world = dict(map="Bind", flashes=[flash], kills=[], players={"enemy": {}},
                 tracks={"me": [[3, 0, 0, 90, 0, 0]], "enemy": [[4.6, 3000, 0, 90, 180, 0]]})
    args = dict(index=0, yaw=0, pitch=0, kind="overhand")
    result = server.study_throw(world, args)
    assert result["pop"] == pytest.approx([4.6, 2660, 0, 166])
    assert result["exposed"] == ["enemy"]
    world["utility"] = [dict(kind="smoke", at=[2800, 0], z=166, radius=100, t=4, end=5)]
    assert not server.study_throw(world, args)["exposed"]
    changed = server.study_throw(world, dict(args, yaw=90))
    aimed_xy_cm = flash_sim.aimed_launch("overhand", 0, 0)[0] * 100
    assert changed["pop"][1:3] == pytest.approx([2660 - aimed_xy_cm * 1.6, aimed_xy_cm * 1.6], abs=0.1)
    assert flash_sim.recorded_velocity(path[:2], 3) is None
    assert flash_sim.recorded_velocity(path[1:], 3) is None
    nominal = server.study_throw(world, dict(args, kind="underhand"))
    flash["path"] = []
    assert server.study_throw(world, dict(args, kind="underhand")) == nominal
