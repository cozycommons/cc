"""Tests for on-demand GitHub Release package loading and bounded persistent disk cache."""
from __future__ import annotations

import hashlib
import os
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from fastmcp.exceptions import ToolError

from arcade import agent_tools, github_releases, routes
from arcade.package_store import CACHED_VERSIONS, PackageStore
from commons_account.routes import current_user_live
from tests.test_arcade_agent_tools import Client as FakeStorageClient
from tests.test_arcade_package import package_bytes


def _mock_github(monkeypatch, *, archive: bytes, tag: str = "v2026.12.12", asset_id: int = 4242,
                 asset_name: str = "cozy-arcade.tar.gz", redirect_url: str | None = None,
                 token: str = "ghp_test_secret_token", missing: bool = False, prerelease: bool = False):
    calls: list[dict] = []
    cdn_url = redirect_url or f"https://objects.githubusercontent.com/assets/{asset_id}"

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append({
            "url": str(request.url),
            "host": request.url.host,
            "auth": request.headers.get("authorization"),
            "accept": request.headers.get("accept"),
        })
        if request.url.host == "api.github.com":
            if missing:
                return httpx.Response(404, json={"message": "Not Found"})
            if request.url.path == f"/repos/cozycommons/arcade-games/releases/tags/{tag}":
                return httpx.Response(200, json={
                    "tag_name": tag, "prerelease": prerelease,
                    "assets": [{"id": asset_id, "name": asset_name, "size": len(archive)}],
                })
            if request.url.path == f"/repos/cozycommons/arcade-games/releases/assets/{asset_id}":
                return httpx.Response(302, headers={"Location": cdn_url})
            return httpx.Response(404, json={"message": "Not Found"})
        if str(request.url) == cdn_url:
            return httpx.Response(200, content=archive)
        return httpx.Response(404)

    monkeypatch.setenv("ARCADE_GITHUB_TOKEN", token)
    monkeypatch.setenv("ARCADE_GITHUB_REPOS", "cozycommons/arcade-games")
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(github_releases, "_make_client", lambda: httpx.Client(transport=transport, follow_redirects=False))
    return calls


def test_github_release_publish_stores_tiny_pointer_and_loads_on_demand(monkeypatch):
    archive = package_bytes(movie=b"github-release-movie-" * 50)
    digest = hashlib.sha256(archive).hexdigest()
    calls = _mock_github(monkeypatch, archive=archive)

    db = FakeStorageClient()
    store = PackageStore(db)
    admin = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    monkeypatch.setattr(agent_tools, "store_for", lambda _client: store)
    monkeypatch.setattr(agent_tools, "user_role", lambda _client, _uid: "admin")

    # Dry run validates without writing to Storage or SQL.
    preview = agent_tools.publish_github(db, admin, tag="v2026.12.12", sha256=digest, dry_run=True)
    assert preview["dry_run"] is True and preview["source"] == "github" and preview["version"] == digest
    assert db.writes == 0 and db.objects == {}

    # Live publish activates and stores only a tiny (~250 B) pointer in Supabase Storage.
    published = agent_tools.publish_github(db, admin, tag="v2026.12.12", sha256=digest, dry_run=False)
    assert published["dry_run"] is False and published["active"] is True and published["source"] == "github"
    assert published["pointer_bytes"] < 500
    assert len(db.objects[f"{digest}.tar.gz"]) == published["pointer_bytes"]
    assert not any(k.startswith("parts/") for k in db.objects)

    # Confirm API calls carried Bearer token while CDN redirect call stripped Authorization.
    api_calls = [c for c in calls if c["host"] == "api.github.com"]
    cdn_calls = [c for c in calls if c["host"] == "objects.githubusercontent.com"]
    assert api_calls and all(c["auth"] == "Bearer ghp_test_secret_token" for c in api_calls)
    assert cdn_calls and all(c["auth"] is None for c in cdn_calls)

    # Cold PackageStore re-fetches from GitHub on demand using only the tiny pointer.
    cold = PackageStore(db)
    bundle = cold.current()
    assert bundle is not None and bundle.digest == digest
    assert bundle.file("main/movie.swf")[0].read_bytes() == b"github-release-movie-" * 50


@pytest.mark.parametrize("digest", [None, 42, "", "a" * 63, "A" * 64, "g" * 64, "a" * 64 + "\n"])
def test_invalid_digests_are_rejected_before_cache_access(digest, tmp_path, monkeypatch):
    store = PackageStore(FakeStorageClient(), cache_dir=tmp_path)
    monkeypatch.setattr(store, "_cache_version_dir", lambda _: pytest.fail("Unexpected cache lookup"))
    assert store.version(digest) is None
    assert store._load_from_disk_cache(digest) is None
    assert not store.loading


def test_cache_version_dir_requires_a_child_of_the_configured_cache(tmp_path):
    cache = tmp_path / "cache"
    store = PackageStore(FakeStorageClient(), cache_dir=cache)
    digest = "ab" * 32
    assert store._cache_version_dir(digest) == cache.resolve() / f"v-{digest}"
    with pytest.raises(ValueError, match="Invalid package digest"):
        store._cache_version_dir("slot/../../cache-other")


def test_persistent_disk_cache_survives_restart_without_refetch_and_bounds_versions(monkeypatch, tmp_path):
    archive = package_bytes(movie=b"disk-cached-movie")
    digest = hashlib.sha256(archive).hexdigest()
    calls = _mock_github(monkeypatch, archive=archive)

    db = FakeStorageClient()
    cache_dir = tmp_path / "arcade-cache"
    store = PackageStore(db, cache_dir=cache_dir)
    published = store.publish_github("cozycommons/arcade-games", "v2026.12.12", "admin-1", sha256=digest)
    assert published["version"] == digest
    assert (cache_dir / f"v-{digest}" / "manifest.json").is_file()

    # Add a stray temp dir and extra old version dirs to verify startup sweep bounds disk usage.
    (cache_dir / "tmp-abandoned").mkdir()
    os.utime(cache_dir / "tmp-abandoned", (0, 0))
    (cache_dir / "tmp-in-use").mkdir()
    for i in range(CACHED_VERSIONS + 2):
        old_dir = cache_dir / f"v-{i:064x}"
        old_dir.mkdir()
        # Make synthetic old dirs older than the active bundle.
        os.utime(old_dir, (1000 + i, 1000 + i))

    calls.clear()
    restarted = PackageStore(db, cache_dir=cache_dir)
    assert not (cache_dir / "tmp-abandoned").exists()
    assert (cache_dir / "tmp-in-use").exists()
    remaining_v = [p for p in cache_dir.iterdir() if p.name.startswith("v-")]
    assert len(remaining_v) <= CACHED_VERSIONS

    # Loading the active digest hits persistent disk cache with ZERO GitHub HTTP calls.
    bundle = restarted.current()
    assert bundle is not None and bundle.digest == digest
    assert calls == []


def test_github_release_security_blocks_disallowed_repo_ssrf_and_tamper(monkeypatch):
    archive = package_bytes(movie=b"clean-movie")
    digest = hashlib.sha256(archive).hexdigest()

    # 1. Non-allowlisted repo is refused before any HTTP call.
    calls = _mock_github(monkeypatch, archive=archive)
    db = FakeStorageClient()
    store = PackageStore(db)
    with pytest.raises(ValueError, match="ARCADE_GITHUB_REPOS"):
        store.check_github("evil/other-repo", "v1", sha256=digest)
    assert calls == []

    # 2. Non-GitHub redirect target is refused (SSRF guard).
    _mock_github(monkeypatch, archive=archive, redirect_url="https://evil.example/steal.tar.gz")
    with pytest.raises(ValueError, match="non-GitHub redirect"):
        store.check_github("cozycommons/arcade-games", "v2026.12.12", sha256=digest)

    # 3. Wrong expected sha256 is refused.
    _mock_github(monkeypatch, archive=archive)
    with pytest.raises(ValueError, match="has sha256"):
        store.check_github("cozycommons/arcade-games", "v2026.12.12", sha256="0" * 64)

    # 4. Tampered bytes on subsequent cold fetch are rejected.
    store.publish_github("cozycommons/arcade-games", "v2026.12.12", "admin-1", sha256=digest)
    tampered_bytes = b"Z" * len(archive)
    _mock_github(monkeypatch, archive=tampered_bytes)
    cold = PackageStore(db)
    with pytest.raises(ValueError, match="digest mismatch"):
        cold.version(digest)

    # 5. Missing/deleted release asset returns None cleanly instead of crashing.
    _mock_github(monkeypatch, archive=archive, missing=True)
    cold_missing = PackageStore(db)
    assert cold_missing.version(digest) is None


def test_github_publish_route_requires_verified_admin(monkeypatch):
    archive = package_bytes(movie=b"route-movie")
    digest = hashlib.sha256(archive).hexdigest()
    _mock_github(monkeypatch, archive=archive)

    fake_db = FakeStorageClient()
    app = FastAPI()
    app.include_router(routes.router, prefix="/arcade")
    app.state.mcp_supabase = fake_db
    app.state.arcade_packages = PackageStore(fake_db)

    role = {"value": "member"}
    monkeypatch.setattr(routes, "user_role", lambda _db, _uid: role["value"])
    user = SimpleNamespace(id="u-admin", email_confirmed_at="2026-01-01T00:00:00Z")
    app.dependency_overrides[current_user_live] = lambda: user

    client = TestClient(app)
    body = {"tag": "v2026.12.12", "sha256": digest, "dry_run": True}
    assert client.post("/arcade/package/github", json=body).status_code == 403

    role["value"] = "admin"
    dry = client.post("/arcade/package/github", json=body)
    assert dry.status_code == 200 and dry.json()["dry_run"] is True and dry.json()["source"] == "github"

    live = client.post("/arcade/package/github", json={**body, "dry_run": False})
    assert live.status_code == 200 and live.json()["installed"] is True and live.json()["version"] == digest


def test_auto_prune_keeps_previous_live_build_across_staging(monkeypatch):
    db = FakeStorageClient()
    store = PackageStore(db)
    live = store.publish(package_bytes(), "admin")["version"]
    for n in range(4):
        archive = package_bytes(movie=f"build-{n}".encode())
        digest = hashlib.sha256(archive).hexdigest()
        _mock_github(monkeypatch, archive=archive, asset_id=4200 + n, prerelease=n < 3)
        store.publish_github("cozycommons/arcade-games", "v2026.12.12", "admin", sha256=digest, activate=n == 3)
    assert store.confirm_active(digest)
    assert live + ".tar.gz" in db.objects
    assert PackageStore(db).activate(live, "admin")["version"] == live


def test_prune_reads_live_pointer_and_aborts_on_change_or_read_failure(monkeypatch):
    db = FakeStorageClient()
    store = PackageStore(db)
    first = store.publish(package_bytes(), "admin")["version"]
    other = PackageStore(db)
    second = other.publish(package_bytes(movie=b"new"), "admin")["version"]
    assert store.active == first
    assert store.prune(keep_recent=0)["pruned_versions"] == [first]
    before = db.objects.copy()

    def unavailable():
        raise RuntimeError("database unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(store, "live_digest", unavailable)
        with pytest.raises(RuntimeError, match="unavailable"):
            store.prune(keep_recent=0, dry_run=False)
    assert db.objects == before
    digests = iter([second, first])
    with monkeypatch.context() as patch:
        patch.setattr(store, "live_digest", lambda: next(digests))
        with pytest.raises(ValueError, match="changed"):
            store.prune(keep_recent=0, dry_run=False)
    assert db.objects == before
    store.prune(keep_recent=0, dry_run=False)
    assert store.active_digest() == second
    assert first + ".tar.gz" not in db.objects and second + ".tar.gz" in db.objects


def test_persistent_disk_cache_respects_max_cache_bytes_and_keeps_newest(monkeypatch, tmp_path):
    cache_dir = tmp_path / "arcade-cache"
    cache_dir.mkdir()
    db = FakeStorageClient()
    # Create three synthetic cached version dirs with known sizes and distinct mtimes.
    digests = []
    for i in range(3):
        digest = f"{i + 1:064x}"
        digests.append(digest)
        vdir = cache_dir / f"v-{digest}"
        vdir.mkdir()
        (vdir / "payload.bin").write_bytes(b"X" * 1024)
        os.utime(vdir, (1000 + i * 10, 1000 + i * 10))

    # Cap allows only 1500 bytes: newest (index 2) stays, older two are swept.
    PackageStore(db, cache_dir=cache_dir, max_cache_bytes=1500)
    remaining = sorted(p.name for p in cache_dir.iterdir() if p.name.startswith("v-"))
    assert remaining == [f"v-{digests[2]}"]

    # Even if cap is smaller than a single bundle, the newest bundle is never deleted.
    PackageStore(db, cache_dir=cache_dir, max_cache_bytes=100)
    assert (cache_dir / f"v-{digests[2]}").is_dir()


def test_streaming_chunked_download_and_runtime_byte_cap(monkeypatch, tmp_path):
    from arcade import package_store as ps

    # Force chunked storage for small test packages.
    monkeypatch.setattr(ps, "SINGLE_OBJECT_LIMIT", 64)
    monkeypatch.setattr(ps, "CHUNK_SIZE", 64)

    db = FakeStorageClient()
    publisher = PackageStore(db)
    v1 = publisher.publish(package_bytes(movie=b"movie-one-" * 20), "admin")["version"]
    v2 = publisher.publish(package_bytes(movie=b"movie-two-" * 20), "admin")["version"]

    # Fresh reader with a tight byte cap streams chunked archives directly to disk without in-memory assembly.
    reader = PackageStore(db, cache_dir=tmp_path / "reader-cache", max_cache_bytes=1)
    b1 = reader.version(v1)
    assert b1 is not None and b1.digest == v1
    b2 = reader.version(v2)
    assert b2 is not None and b2.digest == v2
    assert list(reader.loaded.keys()) == [v2]
    # No leftover temporary download archives remain in the cache root.
    assert [p for p in (tmp_path / "reader-cache").iterdir() if p.name.startswith("tmp-dl-")] == []
