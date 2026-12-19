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

import request_validation
from arcade import github_releases
from coach import assets, flash_service, flash_sim, routes
from commons_account.routes import current_user, current_user_live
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
    app.dependency_overrides[current_user_live] = lambda: user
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
    assert body["verdicts"][0]["reason"] is None
    assert isinstance(body["verdicts"][0]["angle_deg"], float)

    # Recorded-vs-trial comparison & hold LOS check against the wall at x=400 cm
    cmp_res = client.post(
        "/coach/flash/simulate",
        json={
            "game_id": "valorant",
            "map_id": "bind",
            "origin_cm": [0, 0, 160],
            "yaw_deg": 0.0,
            "pitch_deg": 5.0,
            "kind": "overhand",
            "enemies": [
                {"id": "e1", "label": "Raze", "eye_cm": [-300, 0, 160], "yaw_deg": 0.0},
                {"id": "e-behind-wall", "label": "Omen", "eye_cm": [600, 0, 160], "yaw_deg": 180.0},
            ],
            "recorded_path": [[0.0, 0.0, 0.0, 160.0], [1.0, 200.0, 0.0, 160.0]],
            "recorded_pop": [1.0, 200.0, 0.0, 160.0],
        },
    )
    assert cmp_res.status_code == 200, cmp_res.text
    cmp_body = cmp_res.json()
    assert len(cmp_body["recorded_verdicts"]) == 2
    assert cmp_body["recorded_verdicts"][0]["blinded"] is True
    assert cmp_body["recorded_verdicts"][1]["blinded"] is False
    assert cmp_body["recorded_verdicts"][1]["reason"] == "Blocked by wall"

    launch = {
        "map_id": "bind",
        "origin_cm": [0, 0, 160],
        "yaw_deg": 180,
        "pitch_deg": 0,
        "kind": "overhand",
        "recorded_aim": {"kind": "overhand", "yaw_deg": 180, "pitch_deg": 0},
        "recorded_path": [[0, 0, 0, 160], [.1, -160, 0, 216.25], [.2, -320, 0, 265], [.3, 0, 0, 100]],
        "recorded_pop": [1.6, -500, 0, 200],
    }
    for route in ("/coach/flash/simulate", "/coach/public/flash/simulate"):
        original = client.post(route, json=launch).json()
        assert original["calibrated"]
        assert original["pop"] == [1.6, -2560, 0, 160]
        adjusted = client.post(route, json=dict(launch, yaw_deg=170)).json()
        assert adjusted["pop"][2] > 500
        assert not client.post(route, json=dict(launch, kind="underhand")).json()["calibrated"]
        assert not client.post(route, json=dict(launch, recorded_path=launch["recorded_path"][:2])).json()["calibrated"]
        assert client.post(route, json=dict(launch, recorded_path=[[0, 0]])).status_code == 422

    hold_res = client.post(
        "/coach/public/flash/hold",
        json={
            "game_id": "valorant",
            "map_id": "bind",
            "observer_cm": [250, 0, 84],
            "player_cm": [600, 0, 84],
            "player_samples": [[1.0, 600, 0, 84], [1.1, 600, 10, 84]],
            "flash_path": [[0.0, 0.0, 0.0, 160.0], [1.0, 200.0, 0.0, 160.0]],
            "flash_pop": [1.0, 200.0, 0.0, 160.0],
        },
    )
    assert hold_res.status_code == 200, hold_res.text
    hold_body = hold_res.json()
    assert len(hold_body["pose_cm"]) == 3
    assert len(hold_body["views"]) == 2
    assert hold_body["views"][0][1] is False  # wall at x=400 blocks LOS to player at x=600
    assert hold_body["direct"] is not None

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

    # Smoke-aware LOS check blocks flash visibility when a smoke sphere sits between pop and enemy eye
    pop = body["pop"]
    mid_x = (pop[1] + (-300.0)) / 2.0
    mid_y = (pop[2] + 0.0) / 2.0
    mid_z = (pop[3] + 160.0) / 2.0
    res_smoke = client.post(
        "/coach/flash/simulate",
        json={
            "game_id": "valorant",
            "map_id": "bind",
            "origin_cm": [0, 0, 160],
            "yaw_deg": 0.0,
            "pitch_deg": 5.0,
            "kind": "overhand",
            "enemies": [{"id": "e1", "label": "Raze", "eye_cm": [-300, 0, 160], "yaw_deg": 0.0}],
            "smokes": [{"x": mid_x, "y": mid_y, "z": mid_z, "radius": 350.0}],
        },
    )
    assert res_smoke.status_code == 200
    assert res_smoke.json()["verdicts"][0]["blinded"] is False

    # POST /coach/flash/improve finds a calibrated alternative throw from raw Flash Lab inputs
    imp = client.post(
        "/coach/flash/improve",
        json={
            "game_id": "valorant",
            "map_id": "bind",
            "origin_cm": [0, 0, 160],
            "thrower_yaw": 0.0,
            "enemies": [{"id": "e1", "label": "Raze", "eye_cm": [-300, 0, 160], "yaw_deg": 0.0}],
        },
    )
    assert imp.status_code == 200, imp.text
    imp_body = imp.json()
    assert imp_body["alternative"] is not None
    assert "path" in imp_body["alternative"]
    assert imp_body["alternative"]["enemies_blinded"]

    # Semaphore(1) guard returns HTTP 429 when another improve search is in flight
    assert flash_service._IMPROVE_SEMAPHORE.acquire(blocking=False)
    try:
        busy = client.post(
            "/coach/flash/improve",
            json={
                "game_id": "valorant",
                "map_id": "bind",
                "origin_cm": [0, 0, 160],
                "thrower_yaw": 0.0,
                "enemies": [{"id": "e1", "label": "Raze", "eye_cm": [-300, 0, 160], "yaw_deg": 0.0}],
            },
        )
        assert busy.status_code == 429
    finally:
        flash_service._IMPROVE_SEMAPHORE.release()

    # Grade-backed /coach/flash/improve snapshots replay actors & caches better_throw_json.alternative
    replay_full = {
        "match_id": "m-grade-1",
        "map": "bind",
        "started_at": "2026-12-13T12:00:00Z",
        "rounds": [{"start": 0, "buy_end": 10000}],
        "players": {
            "p-me": {"name": "Matt#NA1", "team": "Blue", "agent": "KAY/O", "tracked": True},
            "p-foe": {"name": "Raze#9", "team": "Red", "agent": "Raze", "tracked": True},
        },
        "tracks": {
            "p-me": [[14000, 0, 0, 84, 0.0, 0.0, 0]],
            "p-foe": [[14000, -300, 0, 84, 0.0, 0.0, 0]],
        },
        "shots": [],
        "damage": [],
        "flashes": [
            {
                "t": 14000,
                "round": 0,
                "puuid": "p-me",
                "kind": "kayo_flash",
                "x": 0,
                "y": 0,
                "z": 160,
                "yaw": 0.0,
                "hits": [],
                "pop": [15100, 200, 0, 160],
            }
        ],
        "utility": [],
    }
    client.put("/coach/profile", json={"game_id": "valorant", "handle": "Matt#NA1"})
    rf_gz = gzip.compress(json.dumps(replay_full).encode("utf-8"))
    rf_sha = hashlib.sha256(rf_gz).hexdigest()
    began2 = client.post(
        "/coach/uploads/begin",
        json={"game_id": "valorant", "match_id": "m-grade-1", "expected_sha256": rf_sha, "expected_bytes": len(rf_gz)},
    ).json()
    db.objects[f"uploads/{user.id}/{began2['upload_id']}.json.gz"] = rf_gz
    assert client.post(f"/coach/uploads/{began2['upload_id']}/finalize", json={}).status_code == 200
    assert client.post("/coach/matches/m-grade-1/analyze?game_id=valorant").status_code == 200
    match_detail = client.get("/coach/matches/m-grade-1?game_id=valorant").json()
    grade_id = match_detail["utility_grades"][0]["grade_id"]

    # Map mismatch on a grade-backed /coach/flash/improve is rejected with 400 (never caches wrong map)
    wrong_map = client.post(
        "/coach/flash/improve",
        json={"game_id": "valorant", "map_id": "lotus", "match_id": "m-grade-1", "grade_id": grade_id},
    )
    assert wrong_map.status_code == 400

    imp1 = client.post(
        "/coach/flash/improve",
        json={"game_id": "valorant", "map_id": "bind", "match_id": "m-grade-1", "grade_id": grade_id},
    )
    assert imp1.status_code == 200, imp1.text
    assert imp1.json()["alternative"] is not None

    # Second call returns cached alternative immediately even if search semaphore is busy
    assert flash_service._IMPROVE_SEMAPHORE.acquire(blocking=False)
    try:
        imp2 = client.post(
            "/coach/flash/improve",
            json={"game_id": "valorant", "map_id": "bind", "match_id": "m-grade-1", "grade_id": grade_id},
        )
        assert imp2.status_code == 200
        assert imp2.json().get("cached") is True
    finally:
        flash_service._IMPROVE_SEMAPHORE.release()

    flash_service._MESH_CACHE.close_all()


def test_flash_routes_reject_invalid_coordinates_before_loading_maps(tmp_path: Path) -> None:
    app = FastAPI()
    request_validation.install(app)
    app.state.coach_supabase = FakeSupabase()
    app.state.coach_assets = assets.CoachMapAssetStore(app.state.coach_supabase, cache_dir=tmp_path)
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=str(uuid4()))
    app.include_router(routes.router, prefix="/coach")
    client = TestClient(app, raise_server_exceptions=False)
    base = {"map_id": "bind", "origin_cm": [0, 0, 160]}
    for invalid in (
        {"origin_cm": [float("nan"), 0, 160]},
        {"origin_cm": [0, 0, "Infinity"]},
        {"enemies": [{"pos_cm": [None, 0, 1]}]},
        {"mates": [{"eye_cm": [1, 2, 3], "yaw_deg": "NaN"}]},
        {"smokes": [{"x": [], "y": 0, "z": 0}]},
    ):
        for route, angles in (
            ("public/flash/simulate", {"yaw_deg": 0, "pitch_deg": 0}),
            ("flash/improve", {"thrower_yaw": 0}),
        ):
            response = client.post(
                f"/coach/{route}", content=json.dumps(base | angles | invalid),
                headers={"Content-Type": "application/json"},
            )
            assert response.status_code == 422, response.text


def test_collision_mesh_nan_and_dodge_window_span_clamped() -> None:
    wall = [400, -500, 0, 400, 500, 0, 400, 500, 500]
    mesh = flash_sim.CollisionMesh.from_raw_cm(wall)
    assert mesh.raycast((float("nan"), 0.0, 1.0), (1.0, 0.0, 0.0)) is None
    assert mesh.raycast((0.0, 0.0, 1.0), (float("inf"), 0.0, 0.0)) is None
    assert mesh.has_los((0.0, 0.0, 1.0), (float("nan"), 0.0, 1.0)) is False

    # Extreme malformed timestamp span is clamped instead of spinning
    huge_path = [[0.0, 0.0, 0.0, 160.0], [1e7, 100.0, 0.0, 160.0]]
    res = flash_sim.dodge_window_ms(None, huge_path, [1e7, 100.0, 0.0, 160.0], (-200.0, 0.0, 160.0))
    assert res is not None
