from __future__ import annotations

import math

import pytest
from pydantic import ValidationError

from coach import flash_sim, routes, study


def track(speed_x: float) -> list[list[float]]:
    return [[t, 1000 + speed_x * t / 10, 2000, 100, 30.0, 5.0] for t in range(0, 2001, 50)]


def flash(kind: str = "overhand", path: list | None = None) -> dict:
    return {"kind": f"kayo_flash_drive_{kind}", "t": 1000, "x": 1000, "y": 2000, "z": 176, "yaw": 30.0, "puuid": "p",
            "path": path or []}


def test_moving_throw_without_a_path_carries_the_thrower_forward() -> None:
    standing = study._recorded_flash_lab(None, flash(), track(0))
    running = study._recorded_flash_lab(None, flash(), track(5.0))
    assert standing["pop"][0] == pytest.approx(flash_sim.OVERHAND.fuse_max)
    shift_m = (running["pop"][1] - standing["pop"][1]) / 100
    assert shift_m == pytest.approx(5.0 + 5.0 * flash_sim.OVERHAND.vel_inherit * flash_sim.OVERHAND.fuse_max, abs=0.05)


def test_underhand_inherits_a_fraction_of_the_thrower_speed() -> None:
    standing = study._recorded_flash_lab(None, flash("underhand"), track(0))
    running = study._recorded_flash_lab(None, flash("underhand"), track(5.0))
    shift_m = (running["pop"][1] - standing["pop"][1]) / 100
    assert shift_m == pytest.approx(5.0 + 5.0 * flash_sim.UNDERHAND.vel_inherit * flash_sim.UNDERHAND.fuse_max, abs=0.05)


def test_recorded_path_sets_the_launch() -> None:
    launch = (6.0, 2.0, 4.0)
    start = (1100.0, 2050.0, 180.0)
    path = [
        [1000 + t * 1000, start[0] + launch[0] * t * 100, start[1] + launch[1] * t * 100,
         start[2] + (launch[2] * t - flash_sim.GRAVITY * t * t / 2) * 100]
        for t in (0.0, 0.05, 0.1, 0.15, 0.2, 0.25)
    ]
    lab = study._recorded_flash_lab(None, flash(path=path), track(5.0))
    expected = flash_sim.simulate_flash(None, start, 30.0, 5.0, "overhand", launch_velocity_m=launch)["pop"]
    assert math.dist(lab["pop"][1:], expected[1:]) < 5


def test_other_agents_keep_the_generic_check() -> None:
    skye = {**flash(), "kind": "skye_guiding_light"}
    assert study._recorded_flash_lab(None, skye, track(5.0)) == flash_sim.evaluate_flash_lab(
        None, (1000.0, 2000.0, 176.0), 30.0, 8.0, kind="overhand"
    )


def test_release_velocity_is_bounded_in_requests() -> None:
    base = {"map_id": "bind", "origin_cm": [0, 0, 0], "yaw_deg": 0, "pitch_deg": 0}
    assert routes.FlashSimulateRequest(**base, thrower_velocity_m=[5, -2, 0]).thrower_velocity_m == (5, -2, 0)
    with pytest.raises(ValidationError):
        routes.FlashSimulateRequest(**base, thrower_velocity_m=[31, 0, 0])
