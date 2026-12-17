import gzip
import io
import json
from pathlib import Path
import struct

import server


def test_mesh_route_serves_synthetic_triangles_and_missing_falls_back(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    monkeypatch.setattr(server, "load_maps", lambda: {"Bind": {
        "image": "", "xm": 1, "ym": 1, "xa": 0, "ya": 0, "callouts": []}})
    assert server.map_3d("Bind")["mesh"] is None
    folder = tmp_path / "geometry"
    folder.mkdir()
    triangle = struct.pack("<9f", 0, 0, 0, 100, 0, 0, 0, 100, 0)
    (folder / "Bind.tri.gz").write_bytes(gzip.compress(triangle))
    (folder / "Bind.json").write_text(json.dumps({"triangles": 1}))
    assert server.map_3d("Bind")["mesh"]["triangles"] == 1
    handler = object.__new__(server.Handler)
    handler.path = "/api/maps3d/Bind/mesh"
    handler.wfile = io.BytesIO()
    headers, statuses = {}, []
    handler.send_response = statuses.append
    handler.send_header = headers.__setitem__
    handler.end_headers = lambda: None
    handler.route("GET")
    assert statuses == [200]
    assert headers["Content-Encoding"] == "gzip"
    assert gzip.decompress(handler.wfile.getvalue()) == triangle
    handler.path = "/api/maps3d/Unknown/mesh"
    handler.route("GET")
    assert statuses[-1] == 404


def test_floor_alignment_on_two_synthetic_levels():
    import pytest
    np = pytest.importorskip("numpy")
    from geometry.alignment import offsets
    triangle = [[0, 0, 0], [100, 0, 0], [0, 100, 0]]
    triangles = np.array([triangle, np.array(triangle) + [0, 0, 300]], dtype=float)
    assert offsets(triangles, np.array([[10, 10, 5], [10, 10, 310], [200, 200, 0]])) == [5, 10]


def test_scene_parts_are_served_and_revalidated(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    monkeypatch.setattr(server, "load_maps", lambda: {"Bind": {
        "image": "", "xm": 1, "ym": 1, "xa": 0, "ya": 0, "callouts": []}})
    folder = tmp_path / "geometry"
    folder.mkdir()
    (folder / "Bind.tri.gz").write_bytes(gzip.compress(b""))
    (folder / "Bind.json").write_text(json.dumps({"triangles": 0, "scene": {"bytes": [1, 1, 1, 1]}}))
    assert server.map_3d("Bind")["scene"] is None  # the scene only counts once every part is there
    parts = {"scene.json.gz": gzip.compress(b"{}"), "scene0.bin.gz": gzip.compress(b"a"),
             "scene1.bin.gz": gzip.compress(b"b"), "tex.bin": b"jpeg"}
    for name, body in parts.items():
        (folder / f"Bind.{name}").write_bytes(body)
    assert server.map_3d("Bind")["scene"] == {"bytes": [1, 1, 1, 1]}

    def get(path, etag=None):
        handler = object.__new__(server.Handler)
        handler.path = path
        handler.headers = {"If-None-Match": etag} if etag else {}
        handler.wfile = io.BytesIO()
        headers, statuses = {}, []
        handler.send_response = statuses.append
        handler.send_header = headers.__setitem__
        handler.end_headers = lambda: None
        handler.route("GET")
        return statuses[-1], headers, handler.wfile.getvalue()

    status, headers, body = get("/api/maps3d/Bind/scene0.bin.gz")
    assert (status, headers["Content-Encoding"], body) == (200, "gzip", parts["scene0.bin.gz"])
    status, headers, body = get("/api/maps3d/Bind/tex.bin")
    assert status == 200 and "Content-Encoding" not in headers and body == b"jpeg"
    assert get("/api/maps3d/Bind/tex.bin", headers["ETag"])[0] == 304
    assert get("/api/maps3d/Bind/scene9.bin.gz")[0] == 404
    assert get("/api/maps3d/Unknown/tex.bin")[0] == 404
