"""Exercise the packed map reader without any game files."""

import gzip
import json
import struct

import pytest

np = pytest.importorskip("numpy")
pytest.importorskip("embreex")

from geometry import fidelity


def test_missing_instances_and_local_repairs(tmp_path, monkeypatch):
    # A translated triangular floor. The odd vertex count needs two bytes of padding.
    mesh = {"name": "floor", "tier": 0, "off": 0, "verts": 3, "indices": 3,
            "lo": [0, 0, 0], "hi": [100, 100, 0], "wide": False}
    vertices = struct.pack("<9H2x12x3H2x", 0, 0, 0, 65535, 0, 0, 0, 65535, 0, 0, 1, 2)
    matrix = [1, 0, 0, 200, 0, 1, 0, 0, 0, 0, 1, 10]
    group = {"mesh": 0, "tier": 0, "off": len(vertices), "n": 1}
    manifest = {"version": 1, "meshes": [mesh], "groups": [group]}
    (tmp_path / "Test.scene.json.gz").write_bytes(gzip.compress(json.dumps(manifest).encode()))
    (tmp_path / "Test.scene0.bin.gz").write_bytes(gzip.compress(vertices + struct.pack("<12f", *matrix)))
    (tmp_path / "Test.scene1.bin.gz").write_bytes(gzip.compress(b""))
    matrix[3] = 400
    monkeypatch.setattr(fidelity, "cover", lambda *_: [
        {"kind": "instance", "mesh": "floor", "matrix": matrix},
        {"kind": "wood", "vertices": [0, 0, 10, 100, 0, 10, 0, 100, 10]},
    ])
    points = np.array([[x, 10, 110] for x in (10, 210, 410, 610)], dtype="f")
    raw, repaired = fidelity.surfaces(tmp_path, "Test", points)
    np.testing.assert_allclose(raw, [np.inf, 100, np.inf, np.inf])
    np.testing.assert_allclose(repaired, [100, 100, 100, np.inf])


def test_small_steps_airborne_and_missing_collision_are_not_failures():
    support = np.array([100, 100, 100, 200, np.inf])
    visible = np.array([115, 150, np.inf, np.inf, np.inf])
    assert fidelity.candidates(support, visible).tolist() == [False, True, True, False, False]
