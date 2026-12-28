"""Tests for the VPS ephemeral asset cache (sliding TTL + LRU size cap + MCP tools)."""
import os
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from fastmcp.exceptions import ToolError

from arcade import agent_tools
from arcade.ephemeral_cache import EphemeralAssetCache
from tests.test_arcade_agent_tools import Client
from tests.test_arcade_web_shares import API, PLAYER, _make_app


def _write_map(root, game: str, name: str, size: int, mtime: float):
    d = root / game / "maps"
    d.mkdir(parents=True, exist_ok=True)
    p = d / name
    p.write_bytes(b"M" * size)
    os.utime(p, (mtime, mtime))
    return p


def test_ttl_eviction_and_sliding_touch_refresh(tmp_path):
    now = 1_700_000_000.0
    old = _write_map(tmp_path, "halo-ce", "old.map", 100, now - 10_000)
    hot = _write_map(tmp_path, "halo-ce", "bloodgulch.map", 100, now - 10_000)
    fresh = _write_map(tmp_path, "halo-ce", "ui.map", 100, now - 100)

    cache = EphemeralAssetCache(tmp_path, max_bytes=10_000, ttl_seconds=3600, sweep_interval_seconds=0)
    # Seed index via status, then touch bloodgulch so its sliding TTL refreshes.
    cache.status(now=now - 50)
    cache.touch("halo-ce", "bloodgulch.map", now=now - 10)

    # Dry run predicts old.map eviction without deleting it.
    preview = cache.sweep(force=True, dry_run=True, now=now)
    assert [e["name"] for e in preview["evicted"]["ttl"]] == ["old.map"]
    assert old.exists()

    # Live sweep deletes old.map while preserving touched bloodgulch.map and fresh ui.map.
    report = cache.sweep(force=True, dry_run=False, now=now)
    assert [e["name"] for e in report["evicted"]["ttl"]] == ["old.map"]
    assert not old.exists()
    assert hot.exists()
    assert fresh.exists()


def test_lru_size_cap_evicts_least_recently_accessed(tmp_path):
    now = 1_700_000_000.0
    a = _write_map(tmp_path, "halo-ce", "a10.map", 600, now - 300)
    b = _write_map(tmp_path, "halo-ce", "b30.map", 600, now - 200)
    c = _write_map(tmp_path, "halo-ce", "bloodgulch.map", 600, now - 100)

    cache = EphemeralAssetCache(tmp_path, max_bytes=1200, ttl_seconds=86400, sweep_interval_seconds=0)
    cache.status(now=now - 50)
    # Touch a10 so b30 becomes the true LRU entry.
    cache.touch("halo-ce", "a10.map", now=now - 5)

    report = cache.sweep(force=True, dry_run=False, now=now)
    assert [e["name"] for e in report["evicted"]["lru"]] == ["b30.map"]
    assert a.exists()
    assert not b.exists()
    assert c.exists()
    assert report["total_bytes"] == 1200


def test_explicit_game_eviction_and_http_admin_endpoints(monkeypatch, tmp_path):
    env = _make_app(monkeypatch, origin=PLAYER)
    now = time.time()
    _write_map(tmp_path, "halo-ce", "ui.map", 200, now)
    _write_map(tmp_path, "halo-ce", "bloodgulch.map", 300, now)
    cache = EphemeralAssetCache(tmp_path, max_bytes=10_000, ttl_seconds=86400, sweep_interval_seconds=0)
    env.app.state.arcade_ephemeral_cache = cache

    api = TestClient(env.app, base_url=API)
    player = TestClient(env.app, base_url=PLAYER)

    code = api.post("/arcade/web-shares", json={"game": "halo-ce"}).json()["code"]
    # Reading bloodgulch via share endpoint bumps its hit count.
    resp = player.get(f"/arcade/s/{code}/data/maps/bloodgulch.map")
    assert resp.status_code == 200

    status = api.get("/arcade/ephemeral-cache")
    assert status.status_code == 200
    body = status.json()
    assert body["total_bytes"] == 500
    assert body["games"][0]["hits"] >= 1

    # Dry-run evict leaves files intact; real evict removes them.
    dry = api.post("/arcade/ephemeral-cache/sweep", json={"dry_run": True, "evict_game": "halo-ce"})
    assert dry.status_code == 200
    assert len(dry.json()["evicted"]["game"]) == 2
    assert (tmp_path / "halo-ce" / "maps" / "ui.map").exists()

    real = api.post("/arcade/ephemeral-cache/sweep", json={"dry_run": False, "evict_game": "halo-ce"})
    assert real.status_code == 200
    assert real.json()["total_bytes"] == 0
    assert not (tmp_path / "halo-ce" / "maps" / "ui.map").exists()


def test_mcp_ephemeral_cache_tools_require_admin(monkeypatch, tmp_path):
    client = Client()
    admin = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    member = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    roles = {admin.id: "admin", member.id: "member"}
    monkeypatch.setattr(agent_tools, "user_role", lambda _c, uid: roles.get(uid, "member"))
    monkeypatch.setenv("ARCADE_EPHEMERAL_DATA_DIR", str(tmp_path))

    _write_map(tmp_path, "halo-ce", "ui.map", 128, 1_700_000_000.0)

    with pytest.raises(ToolError, match="admin"):
        agent_tools.ephemeral_cache_status(client, member)
    with pytest.raises(ToolError, match="admin"):
        agent_tools.ephemeral_cache_sweep(client, member, dry_run=True)

    st = agent_tools.ephemeral_cache_status(client, admin)
    assert st["file_count"] == 1
    sw = agent_tools.ephemeral_cache_sweep(client, admin, dry_run=True)
    assert sw["dry_run"] is True
    assert "next_step" in sw


def test_game_maps_between_sweeps_scans_only_requested_game(monkeypatch, tmp_path):
    now = 1_700_000_000.0
    _write_map(tmp_path, "halo-ce", "ui.map", 128, now - 10)
    _write_map(tmp_path, "mw2", "mp_rust.ff", 256, now - 10)
    cache = EphemeralAssetCache(tmp_path, max_bytes=10_000, ttl_seconds=86400, sweep_interval_seconds=300)

    # First call triggers the initial sweep.
    first = cache.game_maps("halo-ce", now=now)
    assert set(first.keys()) == {"ui.map"}

    # Add a new map under halo-ce and assert full-tree discovery is skipped before sweep_interval elapses.
    _write_map(tmp_path, "halo-ce", "bloodgulch.map", 512, now + 1)

    def fail_full_scan():
        raise AssertionError("full-tree discovery should not run between sweeps")

    monkeypatch.setattr(cache, "_discover_files_locked", fail_full_scan)
    second = cache.game_maps("halo-ce", now=now + 10)
    assert set(second.keys()) == {"ui.map", "bloodgulch.map"}
