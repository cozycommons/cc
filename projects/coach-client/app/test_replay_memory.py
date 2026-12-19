import gzip
import json
from concurrent.futures import ThreadPoolExecutor

import pytest

import intel
import server


def test_only_requested_map_is_decoded_and_one_game_remains(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    monkeypatch.setattr(server, "_REPLAY_CACHE", {})
    folder = tmp_path / "replays"
    folder.mkdir()
    for key, name in [("1", "Bind"), ("2", "Lotus")]:
        (folder / f"{key}.json.gz").write_bytes(gzip.compress(json.dumps({"match_id": key, "map": name}).encode()))
    # Unknown older layouts must still be read.
    (folder / "3.json.gz").write_bytes(gzip.compress(b'{"nested":{"map":"Bind"},"map":"Lotus"}'))
    reads = []
    original = server._load_replay_doc

    def read(path):
        reads.append(path.name)
        return original(path)

    monkeypatch.setattr(server, "_load_replay_doc", read)
    assert [d["map"] for d in server._load_replays_cached("Bind")] == ["Bind"]
    assert reads == ["1.json.gz", "3.json.gz"]
    assert len(server._REPLAY_CACHE) == 1
    with ThreadPoolExecutor(3) as pool:
        docs = list(pool.map(original, [folder / "1.json.gz"] * 3))
    assert docs[0] is docs[1] is docs[2]


def test_activity_protects_caches_then_idle_reclaims_once(monkeypatch):
    monkeypatch.setattr(server, "_active_requests", 1)
    monkeypatch.setattr(server, "_last_request", 0)
    clears = []
    monkeypatch.setattr(server.flash_sim, "clear_collision_cache", lambda: clears.append(True))
    for name in ("_REPLAY_CACHE", "_ROUND_CACHE", "_STATIC_GZIP_CACHE", "_MATCH_CACHE",
                 "_DERIVED_CACHE", "_FLASH_GRADE_CACHE"):
        monkeypatch.setattr(server, name, {"x": 1})
    server.release_idle(120)
    server._active_requests = 0
    server.release_idle(30)
    assert server._REPLAY_CACHE and not clears
    server.release_idle(120)
    server.release_idle(300)
    assert not server._REPLAY_CACHE and not server._ROUND_CACHE and not server._DERIVED_CACHE
    assert not server._MATCH_CACHE and not server._STATIC_GZIP_CACHE and not server._FLASH_GRADE_CACHE
    assert clears == [True]


def test_view_survives_eviction_but_not_input_change(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    assert server._snapshot("test", 1, lambda: {"n": 1}) == {"n": 1}
    assert server._snapshot("test", 1, lambda: {"n": 2}) == {"n": 1}
    assert server._snapshot("test", 2, lambda: {"n": 2}) == {"n": 2}
    assert len(list((tmp_path / "replay-views").glob("*.json"))) == 1


def test_track_window_keeps_equal_boundaries():
    rows = [[0, 3], [1, 2], [2, -3], [2, 4], [3, 5]]
    assert intel.track_window(rows, 1, 2) == rows[1:4]
    assert intel.track_window(rows, 5, 9) == []


def test_existing_coaching_snapshot_skips_startup_and_refreshes_on_change(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    (tmp_path / "coaching.json").write_text("{}")
    stamps = iter([(1,), (1,), (2,)])
    monkeypatch.setattr(server, "coaching_inputs", lambda: next(stamps))
    monkeypatch.setattr(server.time, "sleep", lambda _: None)
    monkeypatch.setattr(server, "games_running", lambda: False)
    commands = []
    monkeypatch.setattr(server.subprocess, "run", lambda cmd, **kw: commands.append(cmd))
    with pytest.raises(StopIteration):
        server.queue_coaching_worker()
    assert len(commands) == 1
    assert commands[0][-1] == "--refresh-coaching"


def test_collision_index_reopens_and_preserves_inflight_queries(tmp_path, monkeypatch):
    import struct

    flash = server.flash_sim
    folder = tmp_path / "geometry"
    folder.mkdir()
    for name, x in [("Bind", 400), ("Lotus", 600)]:
        wall = struct.pack("<9f", x, -500, 0, x, 500, 0, x, 0, 500)
        (folder / f"{name}.collision.tri.gz").write_bytes(gzip.compress(wall))
    flash.clear_collision_cache()
    first = flash.load_map_collision(tmp_path, "Bind")
    assert first is flash.load_map_collision(tmp_path, "Bind")
    assert flash.load_map_collision(tmp_path, "Lotus") is not None
    assert flash.get_cached_map_collision(tmp_path, "Bind") is None
    assert flash.clear_collision_cache() == 1
    ray = (0, 0, 1), (5, 0, 0)
    assert first.raycast(*ray)[0] == pytest.approx(0.8)
    monkeypatch.setattr(flash, "build_collision_index", lambda *a, **k: pytest.fail("rebuilding a valid index"))
    reopened = flash.load_map_collision(tmp_path, "Bind")
    assert reopened.raycast(*ray) == first.raycast(*ray)
    assert not reopened.has_los((0, 0, 1), (5, 0, 1))
    flash.clear_collision_cache()
