import gzip
import hashlib
import struct

from coach import map_cover as cover


def test_cover_requires_both_parts_and_matching_scene(tmp_path, monkeypatch):
    scene = tmp_path / "Bind.scene.json.gz"
    collision = tmp_path / "Bind.collision.tri.gz"
    scene.write_bytes(gzip.compress(b"original"))
    monkeypatch.setattr(cover, "_BIND_SCENE", hashlib.sha256(b"original").hexdigest())
    monkeypatch.setattr(cover, "_STAIRS", ())
    base = struct.pack("<9f", *range(9))
    trim = struct.pack("<9f", *range(9, 18))
    monkeypatch.setattr(cover, "_PARTS", (
        ("wood", 1, 2, hashlib.sha256(base).hexdigest()),
        ("cloth", 3, 4, hashlib.sha256(trim).hexdigest()),
    ))
    collision.write_bytes(gzip.compress(trim + base + base + trim))
    assert cover.cover(tmp_path, "Bind") == [
        {"kind": "wood", "vertices": list(range(9))},
        {"kind": "cloth", "vertices": list(range(9, 18))},
    ]
    assert cover.cover(tmp_path, "Lotus") == []
    collision.write_bytes(gzip.compress(trim + base + base + base))
    assert cover.cover(tmp_path, "Bind") == []
    collision.write_bytes(gzip.compress(trim + base + base + trim))
    scene.write_bytes(gzip.compress(b"updated"))
    assert cover.cover(tmp_path, "Bind") == []


def test_stairs_only_reuse_the_mesh_for_verified_placements(tmp_path, monkeypatch):
    scene = b"fixed scene"
    (tmp_path / "Bind.scene.json.gz").write_bytes(gzip.compress(scene))
    monkeypatch.setattr(cover, "_BIND_SCENE", hashlib.sha256(scene).hexdigest())
    monkeypatch.setattr(cover, "_PARTS", ())
    run = struct.pack("<9f", *range(9)) * 132
    matrix = [1, 0, 0, 60, 0, 1, 0, -25, 0, 0, 1, 251]
    digest = hashlib.sha256(run).hexdigest()
    monkeypatch.setattr(cover, "_STAIRS", ((0, digest, matrix), (132, digest, matrix)))
    (tmp_path / "Bind.collision.tri.gz").write_bytes(gzip.compress(bytes(len(run)) + run))
    assert cover.cover(tmp_path, "Bind") == [
        {"kind": "instance", "mesh": "AStairs_1", "matrix": matrix},
    ]
