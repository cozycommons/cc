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
from commons_account.routes import current_user, current_user_live
from tests.jwt_helpers import JwtTestIssuer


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
        self.filters: list[tuple[str, str, object]] = []
        self.order_clauses: list[tuple[str, bool, bool]] = []
        self.limit_n: int | None = None
        self.op: tuple[str, object, object] | None = None

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, col: str, val):
        self.filters.append(("eq", col, val))
        return self

    def like(self, col: str, pattern: str):
        assert pattern.startswith("%/")
        self.filters.append(("suffix", col, pattern[1:]))
        return self

    def in_(self, col: str, values):
        self.filters.append(("in", col, list(values)))
        return self

    def gt(self, col: str, val):
        self.filters.append(("gt", col, val))
        return self

    def lt(self, col: str, val):
        self.filters.append(("lt", col, val))
        return self

    def gte(self, col: str, val):
        self.filters.append(("gte", col, val))
        return self

    def order(self, col: str, desc: bool = False, nullsfirst: bool | None = None):
        nf = desc if nullsfirst is None else nullsfirst
        self.order_clauses.append((col, desc, nf))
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
        for op, k, v in self.filters:
            if op == "eq" and row.get(k) != v:
                return False
            if op == "in" and row.get(k) not in v:
                return False
            if op == "suffix" and not str(row.get(k)).endswith(str(v)):
                return False
            if op == "gt" and row[k] <= v:
                return False
            if op == "lt" and row[k] >= v:
                return False
            if op == "gte":
                rv = row.get(k)
                if rv is None or str(rv) < str(v):
                    return False
        return True

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self.op is None:
            matched = [deepcopy(r) for r in rows if self._matches(r)]
            for col, desc, nullsfirst in reversed(self.order_clauses):
                non_null = [r for r in matched if r.get(col) not in (None, "")]
                nulls = [r for r in matched if r.get(col) in (None, "")]
                non_null.sort(key=lambda r: str(r.get(col)), reverse=desc)
                matched = (nulls + non_null) if nullsfirst else (non_null + nulls)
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

    def rpc(self, name: str, params: dict):
        if name == "coach_activate_map_package":
            def _exec():
                rows = self.tables.setdefault("coach_map_packages", [])
                for row in rows:
                    if row["game_id"] == params["p_game_id"] and row["map_id"] == params["p_map_id"] and row["version_sha256"] != params["p_version_sha256"]:
                        row["active"] = False
                record = {
                    "game_id": params["p_game_id"],
                    "map_id": params["p_map_id"],
                    "version_sha256": params["p_version_sha256"],
                    "display_name": params["p_display_name"],
                    "github_repo": params["p_github_repo"],
                    "release_tag": params["p_release_tag"],
                    "asset_name": params["p_asset_name"],
                    "archive_size": params["p_archive_size"],
                    "manifest_json": deepcopy(params["p_manifest_json"]),
                    "active": True,
                    "installed_by": params["p_installed_by"],
                    "installed_at": datetime.now(timezone.utc).isoformat(),
                }
                for idx, existing in enumerate(rows):
                    if (existing["game_id"], existing["map_id"], existing["version_sha256"]) == (
                        record["game_id"], record["map_id"], record["version_sha256"]
                    ):
                        rows[idx] = record
                        return SimpleNamespace(data=None)
                rows.append(record)
                return SimpleNamespace(data=None)
            return SimpleNamespace(execute=_exec)
        raise AssertionError(f"Unexpected RPC {name}")


def test_map_asset_store_publish_lru_and_private_stream(tmp_path: Path, monkeypatch):
    db = FakeSupabase()
    bind_raw, bind_sha = _build_map_tar_gz("valorant", "bind", "Bind")
    lotus_raw, lotus_sha = _build_map_tar_gz("valorant", "lotus", "Lotus")
    abyss_raw, abyss_sha = _build_map_tar_gz("valorant", "abyss", "Abyss")
    assets_by_name = {
        "coach-valorant-bind.tar.gz": (1, bind_raw),
        "coach-valorant-lotus.tar.gz": (2, lotus_raw),
        "coach-valorant-abyss.tar.gz": (3, abyss_raw),
    }
    assets_by_id = {aid: raw for aid, raw in assets_by_name.values()}

    def fake_resolve(repo, *, tag, asset_name=None, max_bytes):
        aid, raw = assets_by_name[asset_name]
        return github_releases.ReleaseAsset(repo=repo, tag=tag, asset_id=aid, asset_name=asset_name, size=len(raw))

    # Match the real github_releases.download_release_asset(repo, asset_id, *, expected_size=None, max_bytes) signature!
    def fake_download(repo, asset_id, *, expected_size=None, max_bytes):
        raw = assets_by_id[asset_id]
        assert expected_size == len(raw)
        assert max_bytes >= len(raw)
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

    # Evicting 1st map defers deletion into _retired so in-flight FileResponses keep streaming;
    # a 3rd map drains the oldest retired directory.
    store.publish_github(
        "cozycommons/arcade-games",
        "coach-valorant-maps-v2026.12.13",
        admin_id,
        sha256=lotus_sha,
        asset_name="coach-valorant-lotus.tar.gz",
    )
    lotus_tex, _, _ = store.resolve_map_file("valorant", "lotus", lotus_sha, "Lotus.tex.bin")
    assert lotus_tex.is_file()
    assert tex_path.exists()  # still kept in delayed retired buffer!

    store.publish_github(
        "cozycommons/arcade-games",
        "coach-valorant-maps-v2026.12.13",
        admin_id,
        sha256=abyss_sha,
        asset_name="coach-valorant-abyss.tar.gz",
    )
    abyss_tex, _, _ = store.resolve_map_file("valorant", "abyss", abyss_sha, "Abyss.tex.bin")
    assert abyss_tex.is_file()
    assert not tex_path.exists()  # now drained safely!

    # Reopening a just-evicted map (lotus) removes it from _retired so its live directory survives!
    lotus_reopened, _, _ = store.resolve_map_file("valorant", "lotus", lotus_sha, "Lotus.tex.bin")
    assert lotus_reopened.is_file()
    assert lotus_reopened.parent.parent not in store._retired


@pytest.fixture
def tape_devices(tmp_path):
    from coach import devices

    devices.attempts.cache_clear()
    app = FastAPI()
    db = FakeSupabase()
    issuer = JwtTestIssuer()
    owner = str(uuid4())
    other = str(uuid4())
    owner_token = issuer.mint(owner)
    other_token = issuer.mint(other)
    tokens = {
        owner_token: SimpleNamespace(id=owner, is_anonymous=False),
        other_token: SimpleNamespace(id=other, is_anonymous=False),
    }
    db.auth = SimpleNamespace(get_user=lambda token: SimpleNamespace(user=tokens.get(token)))
    app.state.supabase_jwt = issuer.verifier()
    app.state.coach_supabase = app.state.mcp_supabase = db
    app.state.coach_assets = assets.CoachMapAssetStore(db, cache_dir=tmp_path / "cache")
    app.include_router(routes.router, prefix="/coach")
    client = TestClient(app, base_url="https://testserver/coach/")
    response = client.post("devices/enroll", json={"name": "Study PC", "platform": "windows"})
    assert response.status_code == 201
    info = response.json()
    assert info["poll_secret"] not in str(db.tables)
    return client, db, owner, {**info, "_session_token": owner_token, "_other_token": other_token}


def test_device_enrollment_upload_and_revocation(tape_devices):
    client, db, owner, info = tape_devices
    session = {"Authorization": f"Bearer {info['_session_token']}"}
    other = {"Authorization": f"Bearer {info['_other_token']}"}
    eid = info["enrollment_id"]
    view = f"devices/enrollments/{eid}"
    poll = f"devices/enroll/{eid}/poll"
    secret = {"poll_secret": info["poll_secret"]}
    assert client.post(poll, json=secret).json() == {"state": "pending"}
    assert client.get(view).status_code == 401
    assert client.get(view, headers=session).json()["user_code"] == info["user_code"]
    assert client.post(view + "/approve").status_code == 401
    assert client.post(view + "/approve", headers=session).status_code == 200
    assert client.post(view + "/approve", headers=other).status_code == 409
    assert client.get(view, headers=other).status_code == 404
    assert client.post(poll, json={"poll_secret": "wrong"}).status_code == 401
    token = client.post(poll, json=secret).json()["device_token"]
    assert token not in str(db.tables)
    assert client.post(poll, json=secret).status_code == 401
    device = {"Authorization": f"Bearer {token}"}
    for path in ("devices", "profile", "matches", view):
        assert client.get(path, headers=device).status_code == 401
    blob = gzip.compress(json.dumps({
        "match_id": "demo", "map": "Bind", "rounds": [{"start": 0, "buy_end": 1000}],
        "players": {"me": {"agent": "Jett", "team": "Blue", "tracked": True}, "foe": {"team": "Red"}},
        "damage": [{"puuid": "me", "victim": "foe", "killed": True, "part": "head", "t": 2000, "round": 0}],
        "scoreboard": {"stats": {"me": {"kills": 1, "score": 250}}, "winners": ["Blue"]},
    }).encode())
    payload = {"match_id": "demo", "expected_bytes": len(blob), "expected_sha256": hashlib.sha256(blob).hexdigest()}
    assert client.post("uploads/begin", headers=device, json=payload).status_code == 401
    begin = "device/uploads/begin"
    upload = client.post(begin, headers=device, json=payload).json()["upload_id"]
    db.objects[f"uploads/{owner}/{upload}.json.gz"] = blob
    finalize = f"device/uploads/{upload}/finalize"
    response = client.post(finalize, headers=device, json={"mode": "competitive"})
    assert response.status_code == 200
    assert "evicted_match_ids" not in response.json()
    stored = db.tables["coach_matches"][0]
    assert stored["user_id"] == owner
    assert stored["analysis_status"] == "ready"
    assert stored["study_summary_json"]["scoreboard"]["acs"] == 250
    assert "headshot" in db.tables["coach_fights"][0]["reel_tags"]
    assert client.get("devices", headers=other).json()["devices"] == []
    pc = client.get("devices", headers=session).json()["devices"][0]
    assert set(pc) == {"id", "name", "platform", "last_seen_at"} and pc["last_seen_at"]
    revoke = f"devices/{eid}/revoke"
    assert client.post(revoke, headers=device).status_code == 401
    assert client.post(revoke, headers=other).status_code == 404
    assert client.post(revoke, headers=session).status_code == 200
    assert client.post(begin, headers=device, json=payload).status_code == 401
    assert client.post(finalize, headers=device, json={}).status_code == 401


@pytest.mark.parametrize("decision", ["deny", "expire", "expire_after_approval"])
def test_device_cannot_claim_denied_or_expired_enrollment(tape_devices, decision):
    client, db, _, info = tape_devices
    session = {"Authorization": f"Bearer {info['_session_token']}"}
    eid = info["enrollment_id"]
    view = f"devices/enrollments/{eid}"
    if decision == "deny":
        assert client.post(view + "/deny", headers=session).status_code == 200
    else:
        if decision == "expire_after_approval":
            assert client.post(view + "/approve", headers=session).status_code == 200
        db.tables["coach_devices"][0]["expires_at"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    assert client.post(view + "/approve", headers=session).status_code == 409
    result = client.post(f"devices/enroll/{eid}/poll", json={"poll_secret": info["poll_secret"]})
    assert result.json() == {"state": "denied" if decision == "deny" else "expired"}
    for credential in [info["poll_secret"], "tape_unknown"]:
        response = client.post("device/uploads/begin", headers={"Authorization": f"Bearer {credential}"},
                               json={"match_id": "demo", "expected_bytes": 3, "expected_sha256": "a" * 64})
        assert response.status_code == 401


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
    assert f"replays/{user_a}/valorant/match-1/{b1['upload_id']}.json.gz" in db.objects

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
    b2, _ = upload_match(user_a, "match-2", "lotus", t0 + timedelta(minutes=1))
    b3, _ = upload_match(user_a, "match-3", "abyss", t0 + timedelta(minutes=2))
    b4, f4 = upload_match(user_a, "match-4", "summit", t0 + timedelta(minutes=3))
    assert f4["evicted_match_ids"] == ["match-2"]
    assert f"replays/{user_a}/valorant/match-1/{b1['upload_id']}.json.gz" in db.objects
    assert f"replays/{user_a}/valorant/match-2/{b2['upload_id']}.json.gz" not in db.objects
    assert f"replays/{user_a}/valorant/match-3/{b3['upload_id']}.json.gz" in db.objects
    assert f"replays/{user_a}/valorant/match-4/{b4['upload_id']}.json.gz" in db.objects

    # Truncated gzip raises ValueError (400), not EOFError (500)
    trunc = gzip.compress(b'{"match_id":"m-trunc"}')[:-4]
    with pytest.raises(ValueError, match="not valid gzip"):
        replays.validate_replay_payload(trunc, expected_sha256=hashlib.sha256(trunc).hexdigest())

    # Epoch-ms and junk played_at normalize safely instead of crashing Postgres timestamptz
    blob_ts = gzip.compress(json.dumps({"match_id": "m-ts", "played_at": 1765600000000}).encode("utf-8"))
    parsed_ts = replays.validate_replay_payload(blob_ts, expected_sha256=hashlib.sha256(blob_ts).hexdigest())
    assert parsed_ts["played_at"].endswith("+00:00")
    blob_junk = gzip.compress(json.dumps({"match_id": "m-junk", "played_at": "not-a-date"}).encode("utf-8"))
    assert replays.validate_replay_payload(blob_junk, expected_sha256=hashlib.sha256(blob_junk).hexdigest())["played_at"] is None

    # 3-hour sweep removes late-arriving staged objects even for finalized rows
    late_key = f"uploads/{user_a}/{b1['upload_id']}.json.gz"
    db.objects[late_key] = b"late-put"
    store.sweep_expired_uploads(user_a, now=t0 + timedelta(hours=4))
    assert late_key not in db.objects

    # Pending upload cap is enforced
    capped = replays.CoachReplayStore(FakeSupabase(), max_pending_uploads=2)
    capped.begin_upload(user_a, "valorant", "m-cap-1", expected_sha256="a" * 64, expected_bytes=64, now=t0)
    capped.begin_upload(user_a, "valorant", "m-cap-2", expected_sha256="b" * 64, expected_bytes=64, now=t0)
    with pytest.raises(ValueError, match="Too many pending"):
        capped.begin_upload(user_a, "valorant", "m-cap-3", expected_sha256="c" * 64, expected_bytes=64, now=t0)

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
    monkeypatch.setattr(
        github_releases,
        "download_release_asset",
        lambda repo, asset_id, *, expected_size=None, max_bytes: bind_raw,
    )

    app = FastAPI()
    app.state.coach_supabase = db
    app.state.coach_assets = assets.CoachMapAssetStore(db, cache_dir=tmp_path / "cache")
    app.include_router(routes.router, prefix="/coach")

    user = SimpleNamespace(id=str(uuid4()), email="player@cozy.test", email_confirmed_at="2026-01-01T00:00:00Z")
    app.dependency_overrides[current_user] = lambda: user
    app.dependency_overrides[current_user_live] = lambda: user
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

    # Unlisted share link lifecycle (owner creates -> anonymous viewer reads match, replay, map assets -> wrong map 403 -> revoke -> 404)
    sample_doc = gzip.compress(json.dumps({"map": "Bind", "rounds": [{"start": 0, "buy_end": 1000}], "players": {}, "tracks": {}, "shots": [], "damage": [], "flashes": []}).encode("utf-8"))
    sample_sha = hashlib.sha256(sample_doc).hexdigest()
    began = client.post(
        "/coach/uploads/begin",
        json={"game_id": "valorant", "match_id": "share-m1", "expected_sha256": sample_sha, "expected_bytes": len(sample_doc)},
    )
    assert began.status_code == 200
    upload_id = began.json()["upload_id"]
    db.objects[f"uploads/{user.id}/{upload_id}.json.gz"] = sample_doc
    fin = client.post(f"/coach/uploads/{upload_id}/finalize", json={"map_id": "bind", "agent": "KAY/O"})
    assert fin.status_code == 200

    sh = client.post("/coach/matches/share-m1/share", json={"game_id": "valorant"})
    assert sh.status_code == 200
    share_token = sh.json()["share_token"]
    assert share_token.startswith("share-m1.")

    # Owner list_matches never leaks share_secret in stats_json
    listed = client.get("/coach/matches?game_id=valorant").json()["matches"]
    m_row = next(m for m in listed if m["match_id"] == "share-m1")
    assert m_row["share_enabled"] is True
    assert "share_secret" not in (m_row.get("stats_json") or {})

    # Anonymous viewer (no current_user override!) can open shared match, replay, and that map's versioned assets
    app.dependency_overrides.clear()
    anon = TestClient(app)
    r_shared = anon.get(f"/coach/shared/{share_token}")
    assert r_shared.status_code == 200
    assert str(user.id) not in r_shared.text
    assert "share_secret" not in r_shared.text
    shared_body = r_shared.json()
    assert shared_body["match"]["match_id"] == "share-m1"
    assert "user_id" not in shared_body["match"]
    assert "replay_object_key" not in shared_body["match"]
    assert "stats_json" not in shared_body["match"]
    assert shared_body["map"]["asset_root"] == f"/coach/shared/{share_token}/assets/v/{bind_sha}"

    r_shared_rep = anon.get(f"/coach/shared/{share_token}/replay")
    assert r_shared_rep.status_code == 200 and r_shared_rep.json()["map"] == "Bind"

    r_shared_asset = anon.get(f"/coach/shared/{share_token}/assets/v/{bind_sha}/Bind.tex.bin")
    assert r_shared_asset.status_code == 200 and r_shared_asset.content == b"TEX0\x00\x01\x02\x03"
    assert anon.get(f"/coach/shared/{share_token}/assets/v/{'0' * 64}/Bind.tex.bin").status_code == 404

    package = db.tables["coach_map_packages"][0]
    package["active"] = False
    assert anon.get(f"/coach/shared/{share_token}/assets/v/{bind_sha}/Bind.tex.bin").status_code == 404
    package["active"] = True

    # Cross-map flash simulation blocked on shared token
    r_wrong_map = anon.post(
        f"/coach/shared/{share_token}/flash/simulate",
        json={"game_id": "valorant", "map_id": "abyss", "origin_cm": [0, 0, 160], "yaw_deg": 0, "pitch_deg": 0, "kind": "overhand"},
    )
    assert r_wrong_map.status_code == 403

    # Tampered token returns 404
    assert anon.get("/coach/shared/share-m1.tampered_secret_value_here").status_code == 404

    # Seed Cozy Commons person identity + multiple linked game accounts for this person
    app.dependency_overrides[current_user] = lambda: user
    app.dependency_overrides[current_user_live] = lambda: user
    db.tables.setdefault("commons_profiles", []).append({"user_id": str(user.id), "display_name": "Matt"})
    db.tables.setdefault("dice_profiles", []).append({"user_id": str(user.id), "avatar_url": "https://cdn.cozy.test/matt.png"})
    r_prof_multi = client.put(
        "/coach/profile",
        json={
            "game_id": "valorant",
            "accounts": [
                {"handle": "Matt#NA1", "label": "Main"},
                {"handle": "Smurf#ALT", "label": "Alt"},
            ],
            "primary_agents": ["KAY/O"],
        },
    )
    assert r_prof_multi.status_code == 200
    prof_multi = r_prof_multi.json()
    assert prof_multi["handle"] == "Matt#NA1"
    assert len(prof_multi["accounts"]) == 2
    assert prof_multi["display_name"] == "Matt"
    assert prof_multi["avatar_url"] == "https://cdn.cozy.test/matt.png"
    app.dependency_overrides.clear()

    # Multi-account study analyzer locks onto secondary alt account automatically
    from coach import study as coach_study
    alt_doc = {
        "map": "Bind",
        "rounds": [{"start": 0, "buy_end": 1000}],
        "players": {
            "p-other": {"name": "Other#111", "agent": "Jett", "team": "Blue"},
            "p-alt": {"name": "Smurf#ALT", "agent": "Phoenix", "team": "Blue"},
        },
        "tracks": {},
        "shots": [],
        "damage": [],
        "flashes": [],
    }
    alt_res = coach_study.analyze_replay_document(alt_doc, focus_handles=["Matt#NA1", "Smurf#ALT"])
    assert alt_res["summary"]["focus_puuid"] == "p-alt"
    assert alt_res["summary"]["focus_name"] == "Smurf#ALT"

    # Newly uploaded replays start private: hidden from Open Book until published by the owner
    r_priv_boot = anon.get("/coach/public/bootstrap?game_id=valorant")
    assert r_priv_boot.status_code == 200
    assert r_priv_boot.json()["matches"] == []
    assert anon.get("/coach/public/matches/share-m1?game_id=valorant").status_code == 404
    assert anon.get("/coach/public/matches/share-m1/replay?game_id=valorant").status_code == 404

    # Owner publishes share-m1 -> Open-book public routes work without auth or share token
    app.dependency_overrides[current_user] = lambda: user
    app.dependency_overrides[current_user_live] = lambda: user
    r_vis_on = client.post("/coach/matches/share-m1/visibility", json={"game_id": "valorant", "public": True})
    assert r_vis_on.status_code == 200 and r_vis_on.json()["is_public"] is True
    app.dependency_overrides.clear()

    r_pub_boot = anon.get("/coach/public/bootstrap?game_id=valorant")
    assert r_pub_boot.status_code == 200
    assert str(user.id) not in r_pub_boot.text
    assert "share_secret" not in r_pub_boot.text
    pub_boot = r_pub_boot.json()
    assert len(pub_boot["maps"]) == 1
    assert pub_boot["maps"][0]["asset_root"] == f"/coach/public/assets/v/{bind_sha}/valorant/bind"
    assert len(pub_boot["people"]) == 1
    assert pub_boot["people"][0]["display_name"] == "Matt"
    assert pub_boot["people"][0]["avatar_url"] == "https://cdn.cozy.test/matt.png"
    assert [a["handle"] for a in pub_boot["people"][0]["accounts"]] == ["Matt#NA1", "Smurf#ALT"]
    pub_m1 = next(m for m in pub_boot["matches"] if m["match_id"] == "share-m1")
    assert pub_m1["player_name"] == "Matt"
    assert pub_m1["player_handle"] == "Matt#NA1"
    assert "user_id" not in pub_m1 and "replay_object_key" not in pub_m1

    for query_val in ( "matt%23na1", "smurf%23alt"):
        r_prof_boot = anon.get(f"/coach/public/bootstrap?game_id=valorant&player={query_val}")
        assert r_prof_boot.status_code == 200
        assert str(user.id) not in r_prof_boot.text
        prof_boot = r_prof_boot.json()
        assert prof_boot["player_profile"]["display_name"] == "Matt"
        assert [a["handle"] for a in prof_boot["player_profile"]["accounts"]] == ["Matt#NA1", "Smurf#ALT"]
        assert [m["match_id"] for m in prof_boot["matches"]] == ["share-m1"]
    r_prof_miss = anon.get("/coach/public/bootstrap?game_id=valorant&player=nobody%23000")
    assert r_prof_miss.status_code == 200 and r_prof_miss.json()["matches"] == []

    r_pub_match = anon.get("/coach/public/matches/share-m1?game_id=valorant")
    assert r_pub_match.status_code == 200
    assert str(user.id) not in r_pub_match.text
    assert r_pub_match.json()["match"]["match_id"] == "share-m1"
    assert r_pub_match.json()["map"]["asset_root"] == f"/coach/public/assets/v/{bind_sha}/valorant/bind"

    r_pub_rep = anon.get("/coach/public/matches/share-m1/replay?game_id=valorant")
    assert r_pub_rep.status_code == 200 and r_pub_rep.json()["map"] == "Bind"

    r_pub_asset = anon.get(f"/coach/public/assets/v/{bind_sha}/valorant/bind/Bind.tex.bin")
    assert r_pub_asset.status_code == 200 and r_pub_asset.content == b"TEX0\x00\x01\x02\x03"
    assert "public" in r_pub_asset.headers.get("cache-control", "")

    # Owner revokes -> previous share link immediately stops working, and re-uploading does not resurrect it
    app.dependency_overrides[current_user] = lambda: user
    app.dependency_overrides[current_user_live] = lambda: user
    began2 = client.post(
        "/coach/uploads/begin",
        json={"game_id": "valorant", "match_id": "share-m1", "expected_sha256": sample_sha, "expected_bytes": len(sample_doc)},
    )
    assert began2.status_code == 200
    upload_id2 = began2.json()["upload_id"]
    db.objects[f"uploads/{user.id}/{upload_id2}.json.gz"] = sample_doc
    r_rev = client.delete("/coach/matches/share-m1/share?game_id=valorant")
    assert r_rev.status_code == 200 and r_rev.json()["enabled"] is False
    fin2 = client.post(f"/coach/uploads/{upload_id2}/finalize", json={"map_id": "bind", "agent": "KAY/O"})
    assert fin2.status_code == 200
    app.dependency_overrides.clear()
    assert anon.get(f"/coach/shared/{share_token}").status_code == 404
    assert anon.get(f"/coach/shared/{share_token}/assets/v/{bind_sha}/Bind.tex.bin").status_code == 404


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


def test_public_assets_validate_before_cold_load(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db = FakeSupabase()
    raw, sha = _build_map_tar_gz()
    row = {
        "game_id": "valorant", "map_id": "bind", "version_sha256": sha, "active": True,
        "github_repo": "o/r", "release_tag": "coach-x1", "asset_name": "bind.tar.gz",
        "manifest_json": assets.validate_map_archive_bytes(raw)["manifest"],
    }
    db.tables["coach_map_packages"] = [row]
    app = FastAPI()
    store = assets.CoachMapAssetStore(db, cache_dir=tmp_path)
    app.state.coach_assets = store
    app.include_router(routes.router, prefix="/coach")
    client = TestClient(app)
    root = f"/coach/public/assets/v/{sha}/valorant/bind"
    downloads = []

    def fetch(*args: object, **kwargs: object) -> tuple[None, bytes]:
        downloads.append(sha)
        return None, raw

    monkeypatch.setattr(store, "_fetch_github_bytes", fetch)
    assert client.get(f"{root}/missing.bin").status_code == 404
    assert not downloads
    with assets._UNPACK_SLOT:
        busy = client.get(f"{root}/Bind.tex.bin")
        assert busy.status_code == 503 and int(busy.headers["Retry-After"]) > 0
        assert not downloads
    assert client.get(f"{root}/Bind.tex.bin").status_code == 200
    with assets._UNPACK_SLOT:
        assert client.get(f"{root}/Bind.tex.bin").status_code == 200
    repair = [{"kind": "instance", "mesh": "AStairs_1", "matrix": [1, 0, 0, 0]}]
    monkeypatch.setattr(routes.map_cover, "cover", lambda root, name: repair if (root / f"{name}.collision.tri.gz").is_file() else [])
    assert "cover" not in client.get(f"{root}/Bind.json").json()
    assert client.get(f"{root}/Bind.json?viewer=1").json()["cover"] == repair
    assert "cover" not in client.get(f"{root}/Bind.json").json()
    row["active"] = False
    assert client.get(f"{root}/Bind.json?viewer=1").status_code == 404
    assert client.get(f"{root}/Bind.tex.bin").status_code == 404
    assert downloads == [sha]


def test_replay_work_shares_slots_across_http_and_mcp() -> None:
    db = FakeSupabase()
    user = SimpleNamespace(id=str(uuid4()))
    app = FastAPI()
    app.state.coach_supabase = db
    app.dependency_overrides[current_user] = lambda: user
    app.dependency_overrides[current_user_live] = lambda: user
    app.include_router(routes.router, prefix="/coach")
    client = TestClient(app)
    upload_id = uuid4().hex
    slot = routes.flash_service._REPLAY_PREP_SEMAPHORE
    with slot, slot:
        assert client.post("/coach/matches/m1/analyze").status_code == 429
        assert client.post(f"/coach/uploads/{upload_id}/finalize", json={}).status_code == 429
        with pytest.raises(agent_tools.ToolError, match="busy"):
            agent_tools.analyze_match(db, user, "m1")
        with pytest.raises(agent_tools.ToolError, match="busy"):
            agent_tools.finalize_replay(db, user, upload_id)
    with slot:
        assert client.post("/coach/matches/m1/analyze").status_code == 404
        assert client.post(f"/coach/uploads/{upload_id}/finalize", json={}).status_code == 404


def test_public_replays_and_player_names_do_not_cross_owners() -> None:
    db = FakeSupabase()
    app = FastAPI()
    app.state.coach_supabase = db
    app.include_router(routes.router, prefix="/coach")
    client = TestClient(app)
    first, second = str(uuid4()), str(uuid4())
    db.tables["commons_profiles"] = [
        {"user_id": first, "display_name": "First", "username": "first"},
        {"user_id": second, "display_name": "Second", "username": "ace"},
    ]
    store = routes.CoachStore(db)
    store.upsert_profile(first, "valorant", handle="Ace")
    replays_store = replays.CoachReplayStore(db)

    def upload(owner: str, label: str, *, make_public: bool = True) -> str:
        raw = gzip.compress(json.dumps({"map": "Bind", "label": label}).encode())
        begun = replays_store.begin_upload(
            owner, "valorant", "m1", expected_sha256=hashlib.sha256(raw).hexdigest(), expected_bytes=len(raw)
        )
        upload_id = begun["upload_id"]
        db.objects[f"uploads/{owner}/{upload_id}.json.gz"] = raw
        replays_store.finalize_upload(owner, upload_id)
        if make_public:
            store.set_match_visibility(owner, "valorant", "m1", public=True)
        return store.list_matches(owner)[0]["public_id"]

    original = upload(first, "one")
    assert client.get("/coach/public/matches/m1/replay").json()["label"] == "one"
    other = upload(second, "two")
    assert original != other
    assert client.get("/coach/public/matches/m1/replay").status_code == 404
    for player, label, public_id in (("Ace", "one", original), ("@ace", "two", other)):
        result = client.get("/coach/public/bootstrap", params={"player": player}).json()
        assert [m["public_id"] for m in result["matches"]] == [public_id]
        path = f"/coach/public/matches/{public_id}"
        assert client.get(path).json()["match"]["public_id"] == public_id
        assert client.get(f"{path}/replay").json()["label"] == label
    for missing in ("first", "@second", "Second"):
        assert not client.get("/coach/public/bootstrap", params={"player": missing}).json()["matches"]
    upload(first, "replacement")
    assert client.get(f"/coach/public/matches/{original}/replay").status_code == 404


def test_stats_writes_do_not_undo_a_concurrent_visibility_change() -> None:
    db = FakeSupabase()
    owner = str(uuid4())
    store = routes.CoachStore(db)
    raw = gzip.compress(json.dumps({"map": "Bind"}).encode())
    replays_store = replays.CoachReplayStore(db)
    begun = replays_store.begin_upload(
        owner, "valorant", "m1", expected_sha256=hashlib.sha256(raw).hexdigest(), expected_bytes=len(raw)
    )
    db.objects[f"uploads/{owner}/{begun['upload_id']}.json.gz"] = raw
    replays_store.finalize_upload(owner, begun["upload_id"])
    store.set_match_visibility(owner, "valorant", "m1", public=True)
    attempts = []

    def add_note_while_owner_hides(stats: dict) -> str:
        if not attempts:
            store.set_match_visibility(owner, "valorant", "m1", public=False)
        attempts.append(dict(stats))
        stats["review_notes"] = [*(stats.get("review_notes") or []), {"id": "note-1"}]
        return "added"

    assert store._change_stats(owner, "valorant", "m1", add_note_while_owner_hides) == "added"
    stats = db.tables["coach_matches"][0]["stats_json"]
    assert stats["visibility"] == "private"
    assert stats["review_notes"] == [{"id": "note-1"}]
    assert [a["visibility"] for a in attempts] == ["public", "private"]


def test_collaborative_film_review_notes_permissions_and_sanitization() -> None:
    db = FakeSupabase()
    app = FastAPI()
    app.state.coach_supabase = db
    app.include_router(routes.router, prefix="/coach")

    matt_id, jason_id, stranger_id = str(uuid4()), str(uuid4()), str(uuid4())
    db.tables["commons_profiles"] = [
        {"user_id": matt_id, "display_name": "Matt", "username": "matt"},
        {"user_id": jason_id, "display_name": "Jason", "username": "jason"},
        {"user_id": stranger_id, "display_name": "Stranger", "username": "stranger"},
    ]
    active_user = {"user": SimpleNamespace(id=jason_id)}
    app.dependency_overrides[current_user] = lambda: active_user["user"]

    replays_store = replays.CoachReplayStore(db)
    raw = gzip.compress(json.dumps({"map": "Bind"}).encode())
    begun = replays_store.begin_upload(
        matt_id, "valorant", "m-notes", expected_sha256=hashlib.sha256(raw).hexdigest(), expected_bytes=len(raw)
    )
    uid = begun["upload_id"]
    db.objects[f"uploads/{matt_id}/{uid}.json.gz"] = raw
    replays_store.finalize_upload(matt_id, uid)
    public_id = f"m-notes~{uid}"

    client = TestClient(app)

    # Private by default: Jason cannot see or pin notes until Matt publishes the replay
    assert client.get(f"/coach/public/matches/{public_id}/notes").status_code == 404
    assert (
        client.post(
            f"/coach/public/matches/{public_id}/notes",
            json={"game_id": "valorant", "round_num": 1, "t_sec": 5.0, "mode": "round", "tag": "note", "text": "Nope"},
        ).status_code
        == 404
    )
    # Matt (owner) CAN read & manage notes on his own private replay, then publish it for Jason
    active_user["user"] = SimpleNamespace(id=matt_id)
    assert client.get(f"/coach/matches/{public_id}/notes").status_code == 200
    assert client.post("/coach/matches/m-notes/visibility", json={"game_id": "valorant", "public": True}).status_code == 200
    active_user["user"] = SimpleNamespace(id=jason_id)

    # Jason pins a timestamped note on Matt's public replay
    post_res = client.post(
        f"/coach/public/matches/{public_id}/notes",
        json={"game_id": "valorant", "round_num": 3, "t_sec": 31.25, "mode": "round", "tag": "timing", "text": "Wait 1s for flash"},
    )
    assert post_res.status_code == 200, post_res.text
    note = post_res.json()["note"]
    assert note["author_username"] == "jason"
    assert note["can_delete"] is True
    assert "author_id" not in note

    # Anonymous read exposes the note with zero UUID leak and can_delete=False
    anon_res = client.get(f"/coach/public/matches/{public_id}/notes")
    assert anon_res.status_code == 200
    assert len(anon_res.json()["notes"]) == 1
    assert anon_res.json()["notes"][0]["can_delete"] is False
    assert matt_id not in anon_res.text and jason_id not in anon_res.text

    # Public bootstrap shows notes_count=1 without leaking stats_json
    boot = client.get("/coach/public/bootstrap").json()
    assert boot["matches"][0]["notes_count"] == 1
    assert "stats_json" not in boot["matches"][0]

    # Stranger cannot delete Jason's note (403)
    active_user["user"] = SimpleNamespace(id=stranger_id)
    assert client.delete(f"/coach/public/matches/{public_id}/notes/{note['id']}").status_code == 403

    # Matt (replay owner) CAN delete the note on his replay
    active_user["user"] = SimpleNamespace(id=matt_id)
    del_res = client.delete(f"/coach/public/matches/{public_id}/notes/{note['id']}")
    assert del_res.status_code == 200
    assert del_res.json()["notes"] == []

    # Switching back to private immediately hides the replay from public bootstrap & notes
    assert client.post("/coach/matches/m-notes/visibility", json={"game_id": "valorant", "public": False}).status_code == 200
    assert client.get("/coach/public/bootstrap").json()["matches"] == []
    assert client.get(f"/coach/public/matches/{public_id}/notes").status_code == 404

    # Legacy rows without stats_json["visibility"] stay public for backwards compatibility
    db.tables["coach_matches"].append({
        "user_id": matt_id,
        "game_id": "valorant",
        "match_id": "legacy-pub",
        "map_id": "bind",
        "has_replay": True,
        "replay_object_key": f"replays/{matt_id}/valorant/legacy-pub/{'a' * 32}.json.gz",
        "stats_json": {},
    })
    legacy_boot = client.get("/coach/public/bootstrap").json()
    assert [m["match_id"] for m in legacy_boot["matches"]] == ["legacy-pub"]


def test_hardening_public_duplicate_dates_device_schema_and_shared_sim_order(tmp_path):
    from coach import devices as coach_devices, replays as coach_replays
    from coach.store import CoachStore

    db = FakeSupabase()
    app = FastAPI()
    app.state.coach_supabase = db
    app.state.coach_assets = assets.CoachMapAssetStore(db, cache_dir=tmp_path / "maps")
    app.include_router(routes.router, prefix="/coach")
    app.include_router(coach_devices.router, prefix="/coach")

    user_a = str(uuid4())
    user_b = str(uuid4())
    db.tables.setdefault("commons_profiles", []).append({"user_id": user_a, "display_name": "Matt", "username": "matt"})
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=user_a, email="matt@cozy.test")
    client = TestClient(app)

    # upsert_profile includes commons username
    prof = client.put("/coach/profile", json={"game_id": "valorant", "handle": "Matt#NA1"}).json()
    assert prof["username"] == "matt"

    # _normalize_played_at rejects absurd future/ancient ISO dates
    assert coach_replays._normalize_played_at("9999-01-01T00:00:00Z") is None
    assert coach_replays._normalize_played_at("1995-05-05T00:00:00Z") is None
    assert coach_replays._normalize_played_at("2026-12-10T12:00:00Z") == "2026-12-10T12:00:00+00:00"

    # Device Enrollment forbids extra fields
    assert client.post("/coach/devices/enroll", json={"name": "Desk", "platform": "windows", "extra": 1}).status_code == 422

    # Private duplicate by another user does not break public match resolution or notes
    db.tables.setdefault("coach_matches", []).extend([
        {
            "user_id": user_a,
            "game_id": "valorant",
            "match_id": "dup-m1",
            "map_id": "bind",
            "has_replay": True,
            "replay_object_key": f"replays/{user_a}/valorant/dup-m1/{'a' * 32}.json.gz",
            "stats_json": {"visibility": "public"},
        },
        {
            "user_id": user_b,
            "game_id": "valorant",
            "match_id": "dup-m1",
            "map_id": "bind",
            "has_replay": True,
            "replay_object_key": f"replays/{user_b}/valorant/dup-m1/{'b' * 32}.json.gz",
            "stats_json": {"visibility": "private"},
        },
    ])
    store = CoachStore(db)
    resolved = store.resolve_public_match("valorant", "dup-m1", include_details=False)
    assert resolved is not None and resolved[0] == user_a
    assert store.list_match_notes("valorant", "dup-m1") == []

    # Invalid share token returns 404 BEFORE acquiring _SHARED_SIM_SEMAPHORE
    acquired = []
    while routes._SHARED_SIM_SEMAPHORE.acquire(blocking=False):
        acquired.append(True)
    try:
        r_bad = client.post(
            "/coach/shared/dup-m1.badsecretvalue/flash/simulate",
            json={"game_id": "valorant", "map_id": "bind", "origin_cm": [0, 0, 160], "yaw_deg": 0, "pitch_deg": 0, "kind": "overhand"},
        )
        assert r_bad.status_code == 404
    finally:
        for _ in acquired:
            routes._SHARED_SIM_SEMAPHORE.release()
