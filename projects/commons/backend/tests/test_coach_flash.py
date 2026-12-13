"""Tests for Cozy Coach flash_sim physics, /coach/flash/simulate, and /coach/matches/{id}/replay."""
from __future__ import annotations

import gzip
import hashlib
import io
import json
from pathlib import Path
import struct
import tarfile
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import github_releases
from coach import assets, flash_service, flash_sim, routes
from commons_account.routes import current_user
from tests.test_coach import FakeSupabase


def _pack_triangles_cm(tris: list[tuple[tuple[float, float, float], tuple[float, float, float], tuple[float, float, float]]]) -> bytes:
    buf = bytearray()
    for a, b, c in tris:
        buf.extend(struct.pack("<9f", *a, *b, *c))
    return gzip.compress(bytes(buf))


def _build_map_with_wall_and_floor() -> tuple[bytes, str]:
    # Vertical wall at x=400 cm and floor at z=0 cm so flash bounces and floor coverage samples hit.
    tris = [
        ((400, -500, 0), (400, 500, 0), (400, 500, 500)),
        ((400, -500, 0), (400, 500, 500), (400, -500, 500)),
        ((-2000, -2000, 0), (2000, -2000, 0), (2000, 2000, 0)),
        ((-2000, -2000, 0), (2000, 2000, 0), (-2000, 2000, 0)),
    ]
    collision_gz = _pack_triangles_cm(tris)
    raw_files = {
        "Bind.json": (json.dumps({"scene": {"chunks": 1}}).encode("utf-8"), "metadata", "application/json", None),
        "Bind.scene.json.gz": (gzip.compress(b'{"meshes":[]}'), "scene_manifest", "application/json", "gzip"),
        "Bind.scene0.bin.gz": (gzip.compress(b"\x01\x02\x03\x04"), "scene_chunk", "application/octet-stream", "gzip"),
        "Bind.tex.bin": (b"TEX0\x00\x01\x02\x03", "textures", "application/octet-stream", None),
        "Bind.collision.tri.gz": (collision_gz, "collision", "application/octet-stream", "gzip"),
        "Bind.tri.gz": (collision_gz, "mesh", "application/octet-stream", "gzip"),
    }
    files_manifest = {
        fname: {
            "path": f"files/{fname}",
            "role": role,
            "content_type": ctype,
            "content_encoding": cenc,
            "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
        for fname, (data, role, ctype, cenc) in raw_files.items()
    }
    manifest = {
        "schema_version": 1,
        "kind": "coach-map",
        "game_id": "valorant",
        "map_id": "bind",
        "display_name": "Bind",
        "files": files_manifest,
        "provenance": "test",
    }
    manifest_bytes = json.dumps(manifest, sort_keys=True).encode("utf-8")
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        minfo = tarfile.TarInfo("manifest.json")
        minfo.size = len(manifest_bytes)
        tar.addfile(minfo, io.BytesIO(manifest_bytes))
        for fname, (data, _, _, _) in raw_files.items():
            info = tarfile.TarInfo(f"files/{fname}")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    archive = buf.getvalue()
    return archive, hashlib.sha256(archive).hexdigest()


def test_flash_sim_bounce_and_route_and_replay_download(tmp_path: Path, monkeypatch):
    # Direct physics check
    wall = [400, -500, 0, 400, 500, 0, 400, 500, 500, 400, -500, 0, 400, 500, 500, 400, -500, 500]
    mesh = flash_sim.CollisionMesh.from_raw_cm(wall)
    sim = flash_sim.simulate_flash(mesh, (0, 0, 160), yaw_deg=0.0, pitch_deg=5.0, kind="overhand")
    assert len(sim["bounces"]) >= 1
    assert 0.9 < sim["fuse_s"] < 1.2
    assert sim["pop"][1] < 400.0

    # End-to-end FastAPI route check (/coach/flash/simulate + /coach/matches/{id}/replay)
    db = FakeSupabase()
    archive, sha = _build_map_with_wall_and_floor()
    monkeypatch.setattr(
        github_releases,
        "resolve_release_asset",
        lambda repo, *, tag, asset_name=None, max_bytes: github_releases.ReleaseAsset(
            repo=repo, tag=tag, asset_id=1, asset_name=asset_name, size=len(archive)
        ),
    )
    monkeypatch.setattr(
        github_releases,
        "download_release_asset",
        lambda repo, asset_id, *, expected_size=None, max_bytes: archive,
    )

    app = FastAPI()
    app.state.coach_supabase = db
    app.state.coach_assets = assets.CoachMapAssetStore(db, cache_dir=tmp_path / "maps")
    app.include_router(routes.router, prefix="/coach")

    user = SimpleNamespace(id=str(uuid4()), email="player@cozy.test", email_confirmed_at="2026-01-01T00:00:00Z")
    app.dependency_overrides[current_user] = lambda: user
    monkeypatch.setattr(routes, "user_role", lambda _client, _uid: "admin")

    client = TestClient(app)
    pub = client.post(
        "/coach/admin/maps/publish-github",
        json={
            "tag": "coach-valorant-maps-v2026.12.13",
            "asset_name": "coach-valorant-bind.tar.gz",
            "sha256": sha,
            "dry_run": False,
        },
    )
    assert pub.status_code == 200

    res = client.post(
        "/coach/flash/simulate",
        json={
            "game_id": "valorant",
            "map_id": "bind",
            "origin_cm": [0, 0, 160],
            "yaw_deg": 0.0,
            "pitch_deg": 5.0,
            "kind": "overhand",
            "enemies": [{"id": "e1", "label": "Raze", "eye_cm": [-300, 0, 160], "yaw_deg": 0.0}],
        },
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert len(body["bounces"]) >= 1
    assert body["pop"][1] < 400.0
    assert body["blinded_spots"] > 0
    assert len(body["verdicts"]) == 1 and body["verdicts"][0]["blinded"] is True

    # Replay download endpoint returns gzipped match JSON for the signed-in user only
    replay_doc = {"match_id": "m-study-1", "map": "bind", "rounds": [{"round": 1}]}
    replay_gz = gzip.compress(json.dumps(replay_doc).encode("utf-8"))
    replay_sha = hashlib.sha256(replay_gz).hexdigest()
    began = client.post(
        "/coach/uploads/begin",
        json={"game_id": "valorant", "match_id": "m-study-1", "expected_sha256": replay_sha, "expected_bytes": len(replay_gz)},
    ).json()
    db.objects[f"uploads/{user.id}/{began['upload_id']}.json.gz"] = replay_gz
    fin = client.post(f"/coach/uploads/{began['upload_id']}/finalize", json={})
    assert fin.status_code == 200

    dl = client.get("/coach/matches/m-study-1/replay?game_id=valorant")
    assert dl.status_code == 200
    assert dl.json()["match_id"] == "m-study-1"

    flash_service._MESH_CACHE.close_all()
