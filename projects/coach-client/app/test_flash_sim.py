import array
import gzip
import math
import random
from concurrent.futures import ThreadPoolExecutor

import copylint
import flash_grade
import flash_sim


def _quad(a, b, c, d):
    # Two triangles in cm
    return [*a, *b, *c, *a, *c, *d]


def test_flash_sim_bounce_shortens_fuse_and_reflects():
    # Vertical wall at x = 400 cm (4 m), spanning y in [-500, 500], z in [0, 500]
    raw = _quad((400, -500, 0), (400, 500, 0), (400, 500, 500), (400, -500, 500))
    mesh = flash_sim.CollisionMesh.from_raw_cm(raw)
    sim = flash_sim.simulate_flash(mesh, (0, 0, 160), yaw_deg=0.0, pitch_deg=5.0, kind="overhand")
    assert len(sim["bounces"]) >= 1
    # First bounce happens around 0.2 s, so fuse shortens to ~1.0 s (well below 1.60 s max)
    assert 0.9 < sim["fuse_s"] < 1.2
    # Pop point must be reflected back to x < 400 cm
    assert sim["pop"][1] < 400.0


def test_dodge_window_distinguishes_pop_flash_from_telegraphed():
    # Wall blocking x < 500 for y < 0; enemy stands at (800, -200, 160) looking toward -X (180 deg)
    raw = _quad((500, -600, 0), (500, 0, 0), (500, 0, 500), (500, -600, 500))
    mesh = flash_sim.CollisionMesh.from_raw_cm(raw)
    enemy_eye = (800.0, -200.0, 160.0)
    # Path stays hidden behind the wall (x=200..480, y=-150) until t=0.85 s, then clears y=50 at t=1.0 s -> 150 ms visible!
    pop_path = [
        [0.0, 200.0, -200.0, 160.0],
        [0.85, 450.0, -100.0, 160.0],
        [1.0, 550.0, 100.0, 160.0],
    ]
    dw_pop = flash_sim.dodge_window_ms(mesh, pop_path, pop_path[-1], enemy_eye, enemy_yaw_deg=160.0)
    assert dw_pop is not None and dw_pop <= flash_sim.POP_FLASH_MS

    # Open-air path visible the whole second
    open_path = [
        [0.0, 550.0, 400.0, 160.0],
        [1.0, 550.0, 100.0, 160.0],
    ]
    dw_open = flash_sim.dodge_window_ms(mesh, open_path, open_path[-1], enemy_eye, enemy_yaw_deg=150.0)
    assert dw_open is not None and dw_open >= 800


def test_flash_grader_ignores_harmless_mate_graze_and_flags_full_team_flash():
    doc = {
        "match_id": "m1",
        "map": "Bind",
        "rounds": [{"start": 0, "buy_end": 10000}],
        "players": {
            "me": {"team": "Blue", "agent": "KAY/O"},
            "mate": {"team": "Blue", "agent": "Jett"},
            "enemy": {"team": "Red", "agent": "Skye"},
        },
        "tracks": {
            "me": [[15000, 0, 0, 100, 0, 0], [17000, 0, 0, 100, 0, 0]],
            "mate": [[15000, 200, 0, 100, 0, 0], [17000, 200, 0, 100, 0, 0]],
            "enemy": [[15000, 1200, 0, 100, 180, 0], [17000, 1200, 0, 100, 180, 0]],
        },
        "flashes": [
            # Flash 1: full blinds enemy (2.0 s) + harmless 0.05 s behind-the-back graze on mate -> Grade A/B, mate_full=0
            {
                "t": 15000, "round": 0, "tir": 5000, "puuid": "me", "kind": "kayo_flash_drive_overhand",
                "x": 0, "y": 0, "z": 176, "yaw": 0,
                "path": [[15000, 0, 0, 176], [16600, 1000, 0, 176]],
                "pop": [16600, 1000, 0, 176],
                "hits": [{"puuid": "enemy", "t": 16600, "seconds": 2.0}, {"puuid": "mate", "t": 16600, "seconds": 0.05}],
            },
            # Flash 2: full blinds mate (2.1 s) and misses enemy -> Grade F, mate_full=1
            {
                "t": 16000, "round": 0, "tir": 6000, "puuid": "me", "kind": "kayo_flash_drive_underhand",
                "x": 0, "y": 0, "z": 176, "yaw": 0,
                "path": [[16000, 0, 0, 176], [17000, 400, 0, 176]],
                "pop": [17000, 400, 0, 176],
                "hits": [{"puuid": "mate", "t": 17000, "seconds": 2.1}],
            },
        ],
    }
    graded = flash_grade.grade_round_flashes(doc, None, 0, "me", mesh=None, solve_alternatives=False)
    assert len(graded) == 2
    assert graded[0]["mate_full"] == 0 and graded[0]["enemy_full"] == 1 and graded[0]["grade"] in ("A", "B")
    assert graded[1]["mate_full"] == 1 and graded[1]["enemy_full"] == 0 and graded[1]["grade"] in ("D", "F")
    for g in graded:
        assert not copylint.lint_text([g["reason"]])


def test_evaluate_flash_lab_returns_coverage_and_verdict():
    # Floor at z = 0 spanning [-3000, 3000]
    raw = _quad((-3000, -3000, 0), (3000, -3000, 0), (3000, 3000, 0), (-3000, 3000, 0))
    mesh = flash_sim.CollisionMesh.from_raw_cm(raw)
    res = flash_sim.evaluate_flash_lab(mesh, (0, 0, 162), yaw_deg=0.0, pitch_deg=15.0, kind="underhand")
    assert res["blinded_spots"] > 0 and len(res["coverage"]) == res["blinded_spots"]
    assert not copylint.lint_text([res["verdict"]])


def test_server_flash_lab_simulate_and_save_roundtrip(tmp_path, monkeypatch):
    import server

    monkeypatch.setattr(server, "DATA", tmp_path)
    sim = server.flash_lab_simulate({"map": "Bind", "x": 0, "y": 0, "z": 162, "yaw": 0, "pitch": 10, "kind": "underhand"})
    assert sim["kind"] == "underhand" and len(sim["path"]) >= 2 and len(sim["pop"]) == 4

    saved = server.save_flash_lab({
        "map": "Bind", "name": "A Lamps RMB bank", "kind": "underhand",
        "x": 100, "y": 200, "z": 162, "yaw": 45, "pitch": 12, "verdict": sim["verdict"],
    })
    assert saved["saved"]["name"] == "A Lamps RMB bank"
    listed = server.flash_lab_saved("Bind")
    assert len(listed["items"]) == 1 and listed["items"][0]["id"] == saved["saved"]["id"]
    after_del = server.save_flash_lab({"action": "delete", "id": saved["saved"]["id"]})
    assert after_del["items"] == []

def test_curveball_uses_recorded_blind_time_and_only_credits_that_enemy():
    doc = {
        "rounds": [{"buy_end": 10000}],
        "players": {"me": {"team": "Red", "agent": "Phoenix"}, "target": {"team": "Blue"},
                    "other": {"team": "Blue"}},
        "tracks": {"me": [[11000, 0, 0, 100, 0, 0]]},
        "flashes": [{"puuid": "me", "kind": "phoenix_curveball_left", "round": 0, "t": 11000,
                     "hits": [{"puuid": "target", "t": 11598, "seconds": 1.5}]}],
    }
    kill = {"round": 0, "time_in_round_in_ms": 2300, "killer": {"puuid": "me"}, "victim": {"puuid": "other"}}

    def grade():
        return flash_grade.grade_round_flashes(doc, {"kills": [kill]}, 0, "me", None)[0]

    result = grade()
    assert not result["converted"]
    assert result["path_source"] == "estimated"
    assert result["dodge_label"] == "Dodge time unknown"
    assert result["pop_t"] == 1.598
    assert result["actual_path"][-1][0] == 1.598
    kill["victim"]["puuid"] = "target"
    kill["time_in_round_in_ms"] = 1700
    assert grade()["converted"]
    kill["time_in_round_in_ms"] = 4200
    assert not grade()["converted"]


class _BruteForceMesh:
    """Reference exact brute-force Möller-Trumbore mesh matching original CollisionMesh math."""

    def __init__(self, raw_floats, min_area_m2: float = 0.02):
        n = len(raw_floats) // 9
        min_nlen_sq = (2.0 * min_area_m2) ** 2 if n > 100_000 else 1e-12
        self.tris = []
        for i in range(n):
            o = i * 9
            v0x, v0y, v0z = raw_floats[o] * 0.01, raw_floats[o + 1] * 0.01, raw_floats[o + 2] * 0.01
            v1x, v1y, v1z = raw_floats[o + 3] * 0.01, raw_floats[o + 4] * 0.01, raw_floats[o + 5] * 0.01
            v2x, v2y, v2z = raw_floats[o + 6] * 0.01, raw_floats[o + 7] * 0.01, raw_floats[o + 8] * 0.01
            e1x, e1y, e1z = v1x - v0x, v1y - v0y, v1z - v0z
            e2x, e2y, e2z = v2x - v0x, v2y - v0y, v2z - v0z
            nx = e1y * e2z - e1z * e2y
            ny = e1z * e2x - e1x * e2z
            nz = e1x * e2y - e1y * e2x
            nlen_sq = nx * nx + ny * ny + nz * nz
            if nlen_sq < min_nlen_sq:
                continue
            inv_n = 1.0 / math.sqrt(nlen_sq)
            self.tris.append((
                v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z,
                nx * inv_n, ny * inv_n, nz * inv_n,
                min(v0z, v1z, v2z), max(v0z, v1z, v2z),
            ))

    def raycast(self, start, delta):
        ox, oy, oz = start
        dx, dy, dz = delta
        minz = min(oz, oz + dz) - 1e-4
        maxz = max(oz, oz + dz) + 1e-4
        best_t = 2.0
        best_n = None
        for v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z, nx, ny, nz, tz0, tz1 in self.tris:
            if tz1 < minz or tz0 > maxz:
                continue
            px = dy * e2z - dz * e2y
            py = dz * e2x - dx * e2z
            pz = dx * e2y - dy * e2x
            det = e1x * px + e1y * py + e1z * pz
            if -1e-9 < det < 1e-9:
                continue
            inv_det = 1.0 / det
            tx, ty, tz = ox - v0x, oy - v0y, oz - v0z
            u = (tx * px + ty * py + tz * pz) * inv_det
            if u < -1e-6 or u > 1.0 + 1e-6:
                continue
            qx = ty * e1z - tz * e1y
            qy = tz * e1x - tx * e1z
            qz = tx * e1y - ty * e1x
            v = (dx * qx + dy * qy + dz * qz) * inv_det
            if v < -1e-6 or u + v > 1.0 + 1e-6:
                continue
            t = (e2x * qx + e2y * qy + e2z * qz) * inv_det
            if 1e-5 < t < best_t and t <= 1.0 + 1e-6:
                best_t = t
                best_n = (-nx, -ny, -nz) if dx * nx + dy * ny + dz * nz > 0 else (nx, ny, nz)
        if best_n is None:
            return None
        return (min(best_t, 1.0), (ox + best_t * dx, oy + best_t * dy, oz + best_t * dz), best_n)

    def has_los(self, a, b):
        dx, dy, dz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
        if dx * dx + dy * dy + dz * dz < 1e-6:
            return True
        ox, oy, oz = a
        minz = min(oz, b[2]) - 1e-4
        maxz = max(oz, b[2]) + 1e-4
        for v0x, v0y, v0z, e1x, e1y, e1z, e2x, e2y, e2z, _nx, _ny, _nz, tz0, tz1 in self.tris:
            if tz1 < minz or tz0 > maxz:
                continue
            px = dy * e2z - dz * e2y
            py = dz * e2x - dx * e2z
            pz = dx * e2y - dy * e2x
            det = e1x * px + e1y * py + e1z * pz
            if -1e-9 < det < 1e-9:
                continue
            inv_det = 1.0 / det
            tx, ty, tz = ox - v0x, oy - v0y, oz - v0z
            u = (tx * px + ty * py + tz * pz) * inv_det
            if u < -1e-6 or u > 1.0 + 1e-6:
                continue
            qx = ty * e1z - tz * e1y
            qy = tz * e1x - tx * e1z
            qz = tx * e1y - ty * e1x
            v = (dx * qx + dy * qy + dz * qz) * inv_det
            if v < -1e-6 or u + v > 1.0 + 1e-6:
                continue
            t = (e2x * qx + e2y * qy + e2z * qz) * inv_det
            if 1e-4 < t < 1.0 - 1e-4:
                return False
        return True


def _write_gz(path, floats):
    arr = array.array("f", floats)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(gzip.compress(arr.tobytes()))
    return arr


def test_packed_mesh_matches_brute_force_exactly(tmp_path):
    rng = random.Random(123)
    raw = []
    # Floor & exact grid-boundary walls (x=250cm=2.5m, z=150cm=1.5m)
    raw.extend(_quad((-2000, -2000, 0), (2000, -2000, 0), (2000, 2000, 0), (-2000, 2000, 0)))
    raw.extend(_quad((250, -600, 0), (250, 200, 0), (250, 200, 450), (250, -600, 450)))
    raw.extend(_quad((-500, 500, 150), (1000, 500, 150), (1000, 500, 550), (-500, 500, 550)))
    for _ in range(180):
        x, y, z = rng.uniform(-1800, 1800), rng.uniform(-1800, 1800), rng.uniform(0, 600)
        s = rng.uniform(40, 220)
        raw.extend((x, y, z, x + s, y + rng.uniform(-60, 60), z + rng.uniform(0, s),
                    x + rng.uniform(-60, 60), y + s, z + rng.uniform(0, s)))

    gz_path = tmp_path / "geometry" / "Synth.collision.tri.gz"
    arr = _write_gz(gz_path, raw)
    ref = _BruteForceMesh(arr)
    mem_mesh = flash_sim.CollisionMesh.from_raw_cm(arr)
    mmap_mesh = flash_sim.CollisionMesh.load(gz_path)
    try:
        assert mem_mesh.tri_count == len(ref.tris) == mmap_mesh.tri_count
        assert mmap_mesh._mm is not None

        for yaw in range(-180, 180, 30):
            for pitch in (-5.0, 10.0, 25.0):
                for kind in ("overhand", "underhand"):
                    s_ref = flash_sim.simulate_flash(ref, (0, 0, 162), yaw, pitch, kind=kind)
                    assert flash_sim.simulate_flash(mem_mesh, (0, 0, 162), yaw, pitch, kind=kind) == s_ref
                    assert flash_sim.simulate_flash(mmap_mesh, (0, 0, 162), yaw, pitch, kind=kind) == s_ref

        lab_ref = flash_sim.evaluate_flash_lab(ref, (0, 0, 162), 15.0, 12.0, kind="overhand")
        assert flash_sim.evaluate_flash_lab(mem_mesh, (0, 0, 162), 15.0, 12.0, kind="overhand") == lab_ref
        assert flash_sim.evaluate_flash_lab(mmap_mesh, (0, 0, 162), 15.0, 12.0, kind="overhand") == lab_ref

        enemies = [{"agent": "Jett", "eye": (900.0, 100.0, 162.0), "yaw": 180.0}]
        mates = [{"agent": "Sova", "eye": (-400.0, 0.0, 162.0), "yaw": 0.0}]
        alt_ref = flash_sim.find_alternative_flash(ref, (0, 0, 162), 5.0, enemies, mates)
        assert flash_sim.find_alternative_flash(mem_mesh, (0, 0, 162), 5.0, enemies, mates) == alt_ref
        assert flash_sim.find_alternative_flash(mmap_mesh, (0, 0, 162), 5.0, enemies, mates) == alt_ref

        # Random rays including rays starting/ending outside the mesh bbox
        for _ in range(150):
            a = (rng.uniform(-30, 30), rng.uniform(-30, 30), rng.uniform(-5, 12))
            b = (rng.uniform(-30, 30), rng.uniform(-30, 30), rng.uniform(-5, 12))
            d = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
            assert mem_mesh.has_los(a, b) == ref.has_los(a, b)
            assert mmap_mesh.has_los(a, b) == ref.has_los(a, b)
            hr = ref.raycast(a, d)
            hm = mmap_mesh.raycast(a, d)
            if hr is None:
                assert hm is None
            else:
                assert hm is not None
                assert math.isclose(hm[0], hr[0], abs_tol=1e-12)
                for c1, c2 in zip(hm[1], hr[1]):
                    assert math.isclose(c1, c2, abs_tol=1e-12)
                for n1, n2 in zip(hm[2], hr[2]):
                    assert math.isclose(n1, n2, abs_tol=1e-12)
    finally:
        mmap_mesh.close()


def test_outlier_and_colossal_triangles_stay_bounded_and_exact():
    rng = random.Random(99)
    raw = []
    # 300 core triangles in [-80m, 80m] so a clipped roof still spans over 2048 cells
    for _ in range(300):
        x, y, z = rng.uniform(-8000, 8000), rng.uniform(-8000, 8000), rng.uniform(0, 600)
        raw.extend((x, y, z, x + 150, y, z + 50, x, y + 150, z + 50))
    # Distant outlier wall 10 km away -> triggers percentile core box + outside overflow
    raw.extend(_quad((1_000_000, -500, 0), (1_000_000, 500, 0), (1_000_000, 500, 500), (1_000_000, -500, 500)))
    # Colossal 400m x 400m roof spanning > _MAX_CELLS_PER_TRI cells -> triggers large overflow
    raw.extend(_quad((-20000, -20000, 800), (20000, -20000, 800), (20000, 20000, 800), (-20000, 20000, 800)))

    ref = _BruteForceMesh(raw)
    mesh = flash_sim.CollisionMesh.from_raw_cm(raw)
    assert mesh.nx * mesh.ny * mesh.nz <= flash_sim._MAX_GRID_CELLS
    assert mesh._n_outside >= 2
    assert mesh._n_large >= 2

    # Ray hitting distant outlier 10km away
    hit_out = mesh.raycast((9990.0, 0.0, 2.0), (20.0, 0.0, 0.0))
    assert hit_out is not None and math.isclose(hit_out[1][0], 10000.0, abs_tol=1e-6)
    assert not mesh.has_los((9990.0, 0.0, 2.0), (10010.0, 0.0, 2.0))
    assert mesh.raycast((9990.0, 0.0, 2.0), (20.0, 0.0, 0.0)) == ref.raycast((9990.0, 0.0, 2.0), (20.0, 0.0, 0.0))

    # Ray hitting colossal roof from inside core
    hit_roof = mesh.raycast((0.0, 0.0, 2.0), (0.0, 0.0, 10.0))
    assert hit_roof is not None and math.isclose(hit_roof[1][2], 8.0, abs_tol=1e-6)
    assert not mesh.has_los((0.0, 0.0, 2.0), (0.0, 0.0, 12.0))


def test_bounded_single_map_cache_clear_and_mmap_release(tmp_path):
    flash_sim.clear_collision_cache()
    try:
        wall_a = _quad((400, -500, 0), (400, 500, 0), (400, 500, 500), (400, -500, 500))
        wall_b = _quad((800, -500, 0), (800, 500, 0), (800, 500, 500), (800, -500, 500))
        gz_a = tmp_path / "geometry" / "MapA.collision.tri.gz"
        gz_b = tmp_path / "geometry" / "MapB.collision.tri.gz"
        _write_gz(gz_a, wall_a)
        _write_gz(gz_b, wall_b)

        assert flash_sim.get_cached_map_collision(tmp_path, "MapA") is None
        mesh_a = flash_sim.load_map_collision(tmp_path, "MapA")
        assert mesh_a is not None and mesh_a._mm is not None
        idx_a = flash_sim.index_path_for(gz_a)
        assert idx_a.is_file()
        assert len(flash_sim._MESH_CACHE) == 1
        assert flash_sim.get_cached_map_collision(tmp_path, "MapA") is mesh_a

        # Loading MapB must evict MapA so cache stays bounded to 1 map
        mesh_b = flash_sim.load_map_collision(tmp_path, "MapB")
        assert mesh_b is not None and mesh_b._mm is not None
        assert len(flash_sim._MESH_CACHE) == 1
        assert flash_sim.get_cached_map_collision(tmp_path, "MapA") is None
        assert flash_sim.get_cached_map_collision(tmp_path, "MapB") is mesh_b

        # Held reference to evicted MapA must remain safely usable until caller drops it
        assert not mesh_a.has_los((0.0, 0.0, 2.0), (6.0, 0.0, 2.0))
        assert mesh_b.has_los((0.0, 0.0, 2.0), (6.0, 0.0, 2.0))
        assert not mesh_b.has_los((0.0, 0.0, 2.0), (10.0, 0.0, 2.0))

        # Clearing cache drops MapB; once local refs are released, Windows lets us unlink .idx immediately
        cleared = flash_sim.clear_collision_cache()
        assert cleared == 1
        assert len(flash_sim._MESH_CACHE) == 0
        assert flash_sim.get_cached_map_collision(tmp_path, "MapB") is None
        assert not mesh_b.has_los((0.0, 0.0, 2.0), (10.0, 0.0, 2.0))
        del mesh_a, mesh_b
        idx_a.unlink()
        flash_sim.index_path_for(gz_b).unlink()
        assert not idx_a.exists()
    finally:
        flash_sim.clear_collision_cache()


def test_index_invalidation_corruption_empty_bevels_and_cli(tmp_path, monkeypatch):
    flash_sim.clear_collision_cache()
    try:
        gz_path = tmp_path / "geometry" / "Bind.collision.tri.gz"
        _write_gz(gz_path, _quad((400, -500, 0), (400, 500, 0), (400, 500, 500), (400, -500, 500)))

        # CLI offline builder creates index
        assert flash_sim._cli([str(tmp_path / "geometry")]) == 0
        idx_path = flash_sim.index_path_for(gz_path)
        assert idx_path.is_file()
        idx_mtime = idx_path.stat().st_mtime_ns

        # Warm load reuses existing index without rebuilding
        m1 = flash_sim.load_map_collision(tmp_path, "Bind")
        assert m1 is not None and not m1.has_los((0.0, 0.0, 2.0), (6.0, 0.0, 2.0))
        assert idx_path.stat().st_mtime_ns == idx_mtime
        del m1

        # Updating source .tri.gz invalidates and rebuilds index
        _write_gz(gz_path, _quad((900, -500, 0), (900, 500, 0), (900, 500, 500), (900, -500, 500)))
        m2 = flash_sim.load_map_collision(tmp_path, "Bind")
        assert m2 is not None and m2.has_los((0.0, 0.0, 2.0), (6.0, 0.0, 2.0))
        assert not m2.has_los((0.0, 0.0, 2.0), (10.0, 0.0, 2.0))
        del m2
        flash_sim.clear_collision_cache()

        # Corrupt/truncated index file is automatically rebuilt
        idx_path.write_bytes(b"FLSHIDX1corrupt")
        m3 = flash_sim.load_map_collision(tmp_path, "Bind")
        assert m3 is not None and not m3.has_los((0.0, 0.0, 2.0), (10.0, 0.0, 2.0))
        del m3
        flash_sim.clear_collision_cache()

        # Concurrent cold loads return the same cached mesh without error
        idx_path.unlink()
        with ThreadPoolExecutor(4) as pool:
            meshes = list(pool.map(lambda _: flash_sim.load_map_collision(tmp_path, "Bind"), range(4)))
        assert all(m is meshes[0] for m in meshes)
        del meshes
        flash_sim.clear_collision_cache()

        # Fallback to compact in-memory mesh when index cannot be written (e.g. read-only dir)
        idx_path.unlink()
        monkeypatch.setattr(flash_sim, "build_collision_index", lambda *a, **kw: (_ for _ in ()).throw(PermissionError("ro")))
        m4 = flash_sim.CollisionMesh.load(gz_path)
        assert m4._mm is None and not m4.has_los((0.0, 0.0, 2.0), (10.0, 0.0, 2.0))

        # Empty .collision.tri.gz works cleanly without mmap errors
        empty_gz = tmp_path / "geometry" / "Empty.collision.tri.gz"
        _write_gz(empty_gz, [])
        m_empty = flash_sim.CollisionMesh.load(empty_gz)
        assert m_empty.tri_count == 0
        assert m_empty.raycast((0.0, 0.0, 1.0), (5.0, 0.0, 0.0)) is None
        assert m_empty.has_los((0.0, 0.0, 1.0), (5.0, 0.0, 1.0)) is True
    finally:
        flash_sim.clear_collision_cache()


def test_streaming_index_preserves_100k_bevel_filter(tmp_path):
    # 100,001 tiny bevel triangles (< 0.02 m^2) + 2 real wall triangles -> only the 2 wall tris survive
    bevel = array.array("f", [0.0, 0.0, 0.0, 5.0, 0.0, 0.0, 0.0, 5.0, 0.0])
    raw = array.array("f")
    raw.extend(_quad((400, -500, 0), (400, 500, 0), (400, 500, 500), (400, -500, 500)))
    raw.frombytes(bevel.tobytes() * 100_001)
    gz_path = tmp_path / "geometry" / "BigBevel.collision.tri.gz"
    gz_path.parent.mkdir(parents=True, exist_ok=True)
    gz_path.write_bytes(gzip.compress(raw.tobytes()))
    mesh = flash_sim.CollisionMesh.load(gz_path)
    try:
        assert mesh.tri_count == 2
        assert not mesh.has_los((0.0, 0.0, 2.0), (6.0, 0.0, 2.0))
    finally:
        mesh.close()
