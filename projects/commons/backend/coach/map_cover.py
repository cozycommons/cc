"""Recover missing Bind props and stair placements from the local collision export."""

from __future__ import annotations

import gzip
import hashlib
import struct
import zlib
from pathlib import Path

# This exact scene omits two raised platforms. Recorded players stand on their
# 725 cm tops. Only take the two matching bases and their attached trim from
# the local collision stream. Other collision shapes include invisible blockers.
_BIND_SCENE = "6e65e0569a3f1bde8a26e88c072e1bacf37c4f922d2741325631894002405995"
# Triangle ranges are half-open. Only restore the Hookah pair together.
_PARTS = (
    ("wood", 1319806, 1320314, "b9997b77c94bfb0e0550d38f84467cd585d0db7c8fd8cf9c534a1e0b3246dd81"),
    ("cloth", 1331874, 1332634, "f0602a5142ffa5d2825649b4fab6bf846a0b0300f2c4dc398c2eb14f0a3d7b28"),
)
# These 132-triangle runs have the same topology as the existing AStairs_1.
# Fitting the packed mesh to each run put every vertex and triangle centre
# within 0.03 cm. Keep the textured mesh and add only the missing matrices
# (row-major, local cm to world cm). Check the runs in ascending file order.
_STAIRS = (
    (7956, "52c1fdb4ec5f4f59389d3971042af2660ca94b2230ac4f1d46912c4ba5c61f2a",
     [1, 0, 0, 9861.733, 0, 1.202366, 0, 1232.358, 0, 0, 1.038086, 148.469]),
    (8088, "62d7dbcef28b65e8f4ea298ce1a4ecb3d49f01400f68b76f65e15e31d52b65b5",
     [1, 0, 0, 9260.753, 0, 1.202366, 0, 1232.358, 0, 0, 1.038086, 148.469]),
    (1111746, "69945c61b137ebe224fce29612b8b05569254d48fad2ee74bfbb0f02f12792a5",
     [1, 0, 0, 6308.279, 0, 1.000182, 0, -2500, 0, 0, 1, 251]),
    (1111878, "ca3e250431e2accc1d76010e92082cac5eabfaa3fc3c32937f66c7a1f14d002b",
     [0.003383, -0.996798, 0, 5799.183, 0.996617, 0.003384, 0, -2015.459, 0, 0, 1, 150.78]),
)
_TRI = struct.Struct("<9f")


def cover(geometry: Path, name: str) -> list[dict]:
    """Return verified local triangles only. A map update must never get stale cover."""
    if name != "Bind":
        return []
    result = []
    try:
        with gzip.open(geometry / "Bind.scene.json.gz") as scene:
            if hashlib.file_digest(scene, "sha256").hexdigest() != _BIND_SCENE:
                return []
        with gzip.open(geometry / "Bind.collision.tri.gz") as stream:
            for start, digest, matrix in _STAIRS:
                stream.seek(start * _TRI.size)
                if hashlib.sha256(stream.read(132 * _TRI.size)).hexdigest() == digest:
                    result.append({"kind": "instance", "mesh": "AStairs_1", "matrix": matrix})
            for kind, start, end, digest in _PARTS:
                stream.seek(start * _TRI.size)
                data = stream.read((end - start) * _TRI.size)
                if hashlib.sha256(data).hexdigest() != digest:
                    return []
                vertices = [round(v, 2) for triangle in _TRI.iter_unpack(data) for v in triangle]
                result.append({"kind": kind, "vertices": vertices})
    except (EOFError, OSError, zlib.error):
        return []
    return result
