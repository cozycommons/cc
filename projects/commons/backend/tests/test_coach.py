"""Unit and integration tests for Cozy Coach backend (map assets, ephemeral replays, routes, MCP, aimkit)."""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timedelta, timezone
import gzip
import hashlib
import io
import json
from pathlib import Path
import tarfile
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from arcade import github_releases
from coach import agent_tools, assets, compute_jobs, replays, routes
from coach.aimkit import model as aim_model, spray as aim_spray
from commons_account.routes import current_user


def _build_map_tar_gz(game_id: str = "valorant", map_id: str = "bind", display_name: str = "Bind") -> tuple[bytes, str]:
    raw_files = {
        f"{display_name}.json": (json.dumps({"scene": {"chunks": 1}}).encode("utf-8"), "metadata", "application/json", None),
        f"{display_name}.scene.json.gz": (gzip.compress(b'{"meshes":[]}'), "scene_manifest", "application/json", "gzip"),
        f"{display_name}.scene0.bin.gz": (gzip.compress(b"\x01\x02\x03\x04"), "scene_chunk", "application/octet-stream", "gzip"),
        f"{display_name}.tex.bin": (b"TEX0\x00\x01\x02\x03", "textures", "application/octet-stream", None),
        f"{display_name}.collision.tri.gz": (gzip.compress(b"\x00" * 36), "collision", "application/octet-stream", "gzip"),
        f"{display_name}.tri.gz": (gzip.compress(b"\x00" * 36), "mesh", "application/octet-stream", "gzip"),
    }
    files_manifest = {}
    for fname, (data, role, ctype, cenc) in raw_files.items():
        files_manifest[fname] = {
            "path": f"files/{fname}",
            "role": role,
            "content_type": ctype,
            "content_encoding": cenc,
            "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
    manifest = {
        "schema_version": 1,
        "kind": "coach-map",
        "game_id": game_id,
        "map_id": map_id,
        "display_name": display_name,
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


class FakeQuery:
    def __init__(self, db: "FakeSupabase", table: str):
        self.db = db
        self.table = table
        self.filters: list[tuple[str, object]] = []
        self.order_by: tuple[str, bool] | None = None
        self.limit_n: int | None = None
        self.op: tuple[str, object, object] | None = None

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, col: str, val):
        self.filters.append((col, val))
        return self

    def order(self, col: str, desc: bool = False):
        self.order_by = (col, desc)
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def insert(self, row: dict):
        self.op = ("insert", row, None)
        return self

    def upsert(self, row: dict, on_conflict: str = ""):
        self.op = ("upsert", row, [c.strip() for c in on_conflict.split(",") if c.strip()])
        return self

    def update(self, patch: dict):
        self.op = ("update", patch, None)
        return self

    def delete(self):
        self.op = ("delete", None, None)
        return self

    def _matches(self, row: dict) -> bool:
        return all(row.get(k) == v for k, v in self.filters)

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self.op is None:
            matched = [deepcopy(r) for r in rows if self._matches(r)]
            if self.order_by:
                col, desc = self.order_by
                matched.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            return SimpleNamespace(data=matched)

        kind, payload, conflict_cols = self.op
        if kind == "insert":
            rows.append(deepcopy(payload))
            return SimpleNamespace(data=[deepcopy(payload)])
        if kind == "upsert":
            for idx, existing in enumerate(rows):
                if conflict_cols and all(existing.get(c) == payload.get(c) for c in conflict_cols):
                    rows[idx] = {**existing, **deepcopy(payload)}
                    return SimpleNamespace(data=[deepcopy(rows[idx])])
            rows.append(deepcopy(payload))
            return SimpleNamespace(data=[deepcopy(payload)])
        if kind == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(deepcopy(payload))
                    updated.append(deepcopy(r))
            return SimpleNamespace(data=updated)
        if kind == "delete":
            kept = [r for r in rows if not self._matches(r)]
            removed = [deepcopy(r) for r in rows if self._matches(r)]
            self.db.tables[self.table] = kept
            return SimpleNamespace(data=removed)
        raise AssertionError(f"Unknown op {kind}")


class FakeBucket:
    def __init__(self, objects: dict[str, bytes]):
        self.objects = objects

    def create_signed_upload_url(self, object_key: str):
        return {"signed_url": f"https://storage.test/upload/{object_key}?token=ephemeral"}

    def download(self, object_key: str) -> bytes:
        if object_key not in self.objects:
            raise FileNotFoundError(object_key)
        return self.objects[object_key]

    def upload(self, object_key: str, data: bytes, _opts=None):
        self.objects[object_key] = bytes(data)
        return {"Key": object_key}

    def remove(self, keys: list[str]):
        for key in keys:
            self.objects.pop(key, None)
        return {"removed": keys}


class FakeSupabase:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {}
        self.objects: dict[str, bytes] = {}
        self.storage = SimpleNamespace(from_=lambda _bucket: FakeBucket(self.objects))

    def table(self, name: str) -> FakeQuery:
        return FakeQuery(self, name)


def test_map_asset_store_publish_lru_and_private_stream(tmp_path: Path, monkeypatch):
    db = FakeSupabase()
    bind_raw, bind_sha = _build_map_tar_gz("valorant", "bind", "Bind")
    lotus_raw, lotus_sha = _build_map_tar_gz("valorant", "lotus", "Lotus")
    release_blobs = {
        "coach-valorant-bind.tar.gz": (bind_raw, bind_sha),
        "coach-valorant-lotus.tar.gz": (lotus_raw, lotus_sha),
    }

    def fake_resolve(repo, *, tag, asset_name=None, max_bytes):
        raw, _ = release_blobs[asset_name]
        return github_releases.ReleaseAsset(repo=repo, tag=tag, asset_id=1, asset_name=asset_name, size=len(raw))

    def fake_download(asset, *, max_bytes, expected_sha256=None):
        raw, sha = release_blobs[asset.asset_name]
        assert expected_sha256 == sha
        return raw

    monkeypatch.setattr(github_releases, "resolve_release_asset", fake_resolve)
    monkeypatch.setattr(github_releases, "download_release_asset", fake_download)

    store = assets.CoachMapAssetStore(db, cache_dir=tmp_path / "maps", max_cached=1)
    admin_id = str(uuid4())

    dry = store.check_github(
        "cozycommons/arcade-games",
        "coach-valorant-maps-v2026.12.13",
        sha256=bind_sha,
        asset_name="coach-valorant-bind.tar.gz",
    )
    assert dry["map_id"] == "bind"
    assert store.list_maps() == []

    pub_bind = store.publish_github(
        "cozycommons/arcade-games",
        "coach-valorant-maps-v2026.12.13",
        admin_id,
        sha256=bind_sha,
        asset_name="coach-valorant-bind.tar.gz",
    )
    assert pub_bind["active"] is True
    assert len(store.list_maps(game_id="valorant")) == 1

    tex_path, ctype, cenc = store.resolve_map_file("valorant", "bind", bind_sha, "Bind.tex.bin")
    assert tex_path.read_bytes() == b"TEX0\x00\x01\x02\x03"
    assert ctype == "application/octet-stream" and cenc is None

    # Installing + unpacking a 2nd map evicts the 1st from disk LRU cache (max_cached=1)
    store.publish_github(
        "cozycommons/arcade-games",
        "coach-valorant-maps-v2026.12.13",
        admin_id,
        sha256=lotus_sha,
        asset_name="coach-valorant-lotus.tar.gz",
    )
    lotus_tex, _, _ = store.resolve_map_file("valorant", "lotus", lotus_sha, "Lotus.tex.bin")
    assert lotus_tex.is_file()
    assert not tex_path.exists()


def test_replay_presigned_upload_isolation_and_ephemeral_retention():
    db = FakeSupabase()
    store = replays.CoachReplayStore(db, max_unpinned=2, max_pinned=1, ttl_days=30)
    user_a = str(uuid4())
    user_b = str(uuid4())
    t0 = datetime(2026, 12, 13, 12, 0, tzinfo=timezone.utc)

    def upload_match(uid: str, mid: str, map_id: str, when: datetime):
        blob = gzip.compress(json.dumps({"match_id": mid, "map": map_id, "rounds": [1]}).encode("utf-8"))
        sha = hashlib.sha256(blob).hexdigest()
        began = store.begin_upload(uid, "valorant", mid, expected_sha256=sha, expected_bytes=len(blob), now=when)
        # Simulate credential-free thin client PUT directly to Storage object key
        staged_key = f"uploads/{uid}/{began['upload_id']}.json.gz"
        db.objects[staged_key] = blob
        return began, store.finalize_upload(uid, began["upload_id"], now=when)

    b1, f1 = upload_match(user_a, "match-1", "bind", t0)
    assert f1["evicted_match_ids"] == []
    assert f"uploads/{user_a}/{b1['upload_id']}.json.gz" not in db.objects
    assert f"replays/{user_a}/valorant/match-1.json.gz" in db.objects

    # Pin match-1 so it survives retention sweep
    store.pin_replay(user_a, "valorant", "match-1", pinned=True)

    # Cross-user isolation: user_b cannot finalize user_a's pending upload
    blob_x = gzip.compress(b'{"match_id":"match-x"}')
    sha_x = hashlib.sha256(blob_x).hexdigest()
    b_a = store.begin_upload(user_a, "valorant", "match-x", expected_sha256=sha_x, expected_bytes=len(blob_x), now=t0)
    db.objects[f"uploads/{user_a}/{b_a['upload_id']}.json.gz"] = blob_x
    with pytest.raises(LookupError):
        store.finalize_upload(user_b, b_a["upload_id"], now=t0)

    # Upload 3 unpinned matches -> oldest unpinned (match-2) is swept while match-1 (pinned) stays!
    upload_match(user_a, "match-2", "lotus", t0 + timedelta(minutes=1))
    upload_match(user_a, "match-3", "abyss", t0 + timedelta(minutes=2))
    _, f4 = upload_match(user_a, "match-4", "summit", t0 + timedelta(minutes=3))
    assert f4["evicted_match_ids"] == ["match-2"]
    assert f"replays/{user_a}/valorant/match-1.json.gz" in db.objects
    assert f"replays/{user_a}/valorant/match-2.json.gz" not in db.objects
    assert f"replays/{user_a}/valorant/match-3.json.gz" in db.objects
    assert f"replays/{user_a}/valorant/match-4.json.gz" in db.objects

    # Postgres summary row for match-2 persists permanently with has_replay=False!
    row2 = next(r for r in db.tables["coach_matches"] if r["match_id"] == "match-2")
    assert row2["has_replay"] is False
    assert row2["replay_object_key"] is None
    assert row2["map_id"] == "lotus"

    # Max pinned cap (1) is enforced
    with pytest.raises(ValueError, match="at most 1"):
        store.pin_replay(user_a, "valorant", "match-3", pinned=True)


def test_coach_routes_auth_assets_and_profile(tmp_path: Path, monkeypatch):
    db = FakeSupabase()
    bind_raw, bind_sha = _build_map_tar_gz("valorant", "bind", "Bind")

    monkeypatch.setattr(
        github_releases,
        "resolve_release_asset",
        lambda repo, *, tag, asset_name=None, max_bytes: github_releases.ReleaseAsset(
            repo=repo, tag=tag, asset_id=1, asset_name=asset_name, size=len(bind_raw)
        ),
    )
    monkeypatch.setattr(github_releases, "download_release_asset", lambda asset, *, max_bytes, expected_sha256=None: bind_raw)

    app = FastAPI()
    app.state.coach_supabase = db
    app.state.coach_assets = assets.CoachMapAssetStore(db, cache_dir=tmp_path / "cache")
    app.include_router(routes.router, prefix="/coach")

    user = SimpleNamespace(id=str(uuid4()), email="player@cozy.test", email_confirmed_at="2026-01-01T00:00:00Z")
    app.dependency_overrides[current_user] = lambda: user
    monkeypatch.setattr(routes, "user_role", lambda _client, _uid: "admin")

    client = TestClient(app)

    # Admin dry-run then publish
    r_dry = client.post(
        "/coach/admin/maps/publish-github",
        json={
            "tag": "coach-valorant-maps-v2026.12.13",
            "asset_name": "coach-valorant-bind.tar.gz",
            "sha256": bind_sha,
            "dry_run": True,
        },
    )
    assert r_dry.status_code == 200 and r_dry.json()["dry_run"] is True

    r_pub = client.post(
        "/coach/admin/maps/publish-github",
        json={
            "tag": "coach-valorant-maps-v2026.12.13",
            "asset_name": "coach-valorant-bind.tar.gz",
            "sha256": bind_sha,
            "dry_run": False,
        },
    )
    assert r_pub.status_code == 200 and r_pub.json()["active"] is True

    # Non-admin refused on admin publish
    monkeypatch.setattr(routes, "user_role", lambda _client, _uid: "member")
    r_denied = client.post(
        "/coach/admin/maps/publish-github",
        json={
            "tag": "coach-valorant-maps-v2026.12.13",
            "asset_name": "coach-valorant-bind.tar.gz",
            "sha256": bind_sha,
            "dry_run": False,
        },
    )
    assert r_denied.status_code == 403

    # Signed-in member can list maps & stream immutable textures
    r_maps = client.get("/coach/maps?game_id=valorant")
    assert r_maps.status_code == 200 and len(r_maps.json()["maps"]) == 1
    asset_root = r_maps.json()["maps"][0]["asset_root"]
    r_tex = client.get(f"{asset_root}/Bind.tex.bin")
    assert r_tex.status_code == 200
    assert r_tex.content == b"TEX0\x00\x01\x02\x03"
    assert "immutable" in r_tex.headers["cache-control"]
    assert "private" in r_tex.headers["cache-control"]

    # Profile + cues + practice CRUD
    r_prof = client.put("/coach/profile", json={"game_id": "valorant", "handle": "Matt#NA1", "primary_agents": ["KAY/O"]})
    assert r_prof.status_code == 200 and r_prof.json()["handle"] == "Matt#NA1"
    r_cues = client.put("/coach/cues", json={"game_id": "valorant", "active_cues": [{"text": "Stop before firing"}]})
    assert r_cues.status_code == 200 and len(r_cues.json()["active_cues_json"]) == 1
    r_prac = client.post("/coach/practice", json={"game_id": "valorant", "drill_type": "guardian_dm", "score_json": {"hs": 42}})
    assert r_prac.status_code == 200 and r_prac.json()["drill_type"] == "guardian_dm"


def test_aimkit_and_compute_job_smoke(tmp_path: Path):
    assert hasattr(aim_model, "Match")
    assert hasattr(aim_spray, "bullets") and hasattr(aim_spray, "summary")
    assert len(compute_jobs.JOBS) == 1
    job = compute_jobs.JOBS[0]
    assert job.name == "coach.analyze_match" and job.version == 1
    out = job.handler(
        compute_jobs.AnalyzeMatchInput(
            user_id="u1",
            game_id="valorant",
            match_id="m1",
            replay_sha256="a" * 64,
            map_id="bind",
        ),
        tmp_path,
    )
    assert out.status == "ready"
