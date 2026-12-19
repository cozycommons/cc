import map3d
import replay_ingest

CAM = replay_ingest.EYE + map3d.CAPSULE  # camera height above the floor


def walk(x0, y, z_floor, n=30, t0=0, dz=0):
    """A player walking along +x at 1 m per 100 ms sample, camera over z_floor (+dz per sample)."""
    return [[t0 + i * 100, x0 + i * 100, y, z_floor + CAM + i * dz, 0, 0, 500] for i in range(n)]


def test_floors_keep_two_levels_in_one_cell_and_drop_a_jump():
    ground = walk(0, 50, 0)
    bridge = walk(0, 50, 600, t0=10_000)
    jump = [[20_000 + i * 100, 1050, 50, CAM + h, 0, 0, 0] for i, h in enumerate([0, 0, 60, 100, 120, 100, 60, 0, 0])]
    tracks = {f"{k}{i}": rows for i in range(map3d.MIN_SAMPLES) for k, rows in (("g", ground), ("b", bridge))}
    out = map3d.floors([{"tracks": {**tracks, "jump": jump}}])
    cell = sorted(z for ix, iy, z, n in out["floors"] if (ix, iy) == (10, 0))
    assert cell == [0, 600]  # the jump at x=10.5 m added no floor at 1 m
    assert all(z in (0, 600) for *_, z, _ in out["floors"])


def test_floors_follow_a_ramp():
    ramp = walk(0, 50, 0, dz=20)  # 20 cm up per metre
    zs = {ix: z for ix, iy, z, n in map3d.floors([{"tracks": {i: ramp for i in range(map3d.MIN_SAMPLES)}}])["floors"]}
    assert zs[5] == 100 and zs[20] == 400


def test_flash_flight_points_take_the_scale_that_lands_near_the_throw():
    cast = {"x": 5000, "y": -3000, "z": 400}
    assert replay_ingest.in_flight({"x": 52.0, "y": -29.5, "z": 4.5}, cast) == [5200, -2950, 450]  # quantized movement
    assert replay_ingest.in_flight({"x": 5600, "y": -3000, "z": 380}, cast) == [5600, -3000, 380]  # world units
    assert replay_ingest.in_flight({"x": 0, "y": 0, "z": 0}, cast) is None
