"""Tests for serving Arcade web_bundle map packs on demand from Cozy Fridge."""
import hashlib
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from arcade.ephemeral_cache import EphemeralAssetCache
from arcade.web_profiles import issue_launch_ticket
from fridge import cache as fridge_cache
from fridge import routes as fridge_routes
from tests.test_arcade_web_shares import API, PLAYER, _make_app


class FakeFridgeStore:
    def __init__(self, cache_dir: Path):
        self.cache_dir = cache_dir
        self.libraries: list[dict] = []
        self.members_by_lib: dict[str, list[dict]] = {}
        self.items: dict[str, dict] = {}
        self.opened_calls: list[tuple[str, str, list[str]]] = []
        self.usage_events: list[tuple[str, str, str, str, dict]] = []

    def add_library(
        self,
        owner_user_id: str,
        label: str,
        app: str | None,
        members: list[tuple[str, bytes, str]],
        *,
        hot: bool = True,
        published_at: str = "2026-12-16T00:00:00+00:00",
    ) -> str:
        lib_id = str(uuid4())
        self.libraries.append({
            "id": lib_id,
            "owner_user_id": owner_user_id,
            "label": label,
            "kind": "media",
            "entry": "",
            "app": app,
            "member_count": len(members),
            "bytes": sum(len(b) for _, b, _ in members),
            "published_at": published_at,
        })
        mem_rows = []
        for path, payload, ctype in members:
            sha = hashlib.sha256(payload).hexdigest()
            mem_rows.append({
                "path": path,
                "size": len(payload),
                "sha256": sha,
                "content_type": ctype,
            })
            if hot:
                iid = fridge_cache.item_id(lib_id, path)
                dest = self.cache_dir / "items" / iid[:2] / iid
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(payload)
                self.items[iid] = {
                    "item_id": iid,
                    "owner_user_id": owner_user_id,
                    "library_id": lib_id,
                    "path": path,
                    "size": len(payload),
                    "sha256": sha,
                    "state": "hot",
                    "bytes_ready": len(payload),
                    "pinned": False,
                }
        self.members_by_lib[lib_id] = sorted(mem_rows, key=lambda r: r["path"])
        return lib_id

    def library(self, owner_user_id: str, app: str | None = None) -> list[dict]:
        rows = [row for row in self.libraries if row["owner_user_id"] == owner_user_id]
        if app is not None:
            rows = [row for row in rows if row["app"] == app]
        return rows

    def members(self, library_id: str, cursor: str | None, limit: int) -> list[dict]:
        rows = self.members_by_lib.get(library_id, [])
        if cursor is not None:
            rows = [r for r in rows if r["path"] > cursor]
        return rows[:limit]

    def items_between(self, library_id: str, first: str, last: str) -> list[dict]:
        return [
            row for row in self.items.values()
            if row["library_id"] == library_id and first <= row["path"] <= last
        ]

    def sweep(self) -> list[str]:
        return []

    def open_items(self, owner_user_id: str, library_id: str, paths: list[str], item_ids: list[str], cap: int, item_cap: int) -> dict:
        self.opened_calls.append((owner_user_id, library_id, list(paths)))
        result = []
        for path, iid in zip(paths, item_ids):
            existing = self.items.get(iid)
            if existing is None:
                existing = {
                    "item_id": iid,
                    "owner_user_id": owner_user_id,
                    "library_id": library_id,
                    "path": path,
                    "size": 100,
                    "state": "queued",
                    "bytes_ready": 0,
                    "pinned": False,
                }
                self.items[iid] = existing
            result.append({"path": path, "state": existing["state"]})
        return {"items": result, "evicted": []}

    def item(self, item_id: str) -> dict | None:
        return self.items.get(item_id)

    def record_usage(self, owner_user_id: str, app: str | None, endpoint: str, library_label: str, **counters: int) -> None:
        self.usage_events.append((owner_user_id, app or "direct", endpoint, library_label, dict(counters)))


def test_member_launch_discovers_and_streams_fridge_maps(monkeypatch, tmp_path):
    env = _make_app(monkeypatch, origin=PLAYER)
    cache_dir = tmp_path / "fridge-cache"
    ephemeral = EphemeralAssetCache(tmp_path / "ephemeral", max_bytes=10_000, ttl_seconds=86400, sweep_interval_seconds=0)
    fake_fridge = FakeFridgeStore(cache_dir)

    owner_id = str(env.admin.id)
    other_id = str(uuid4())
    map_bytes = b"HALO-BLOODGULCH-MAP-DATA-0123456789"
    ui_bytes = b"HALO-UI-MAP-DATA"

    fake_fridge.add_library(
        owner_id,
        "halo-ce-maps",
        "arcade",
        [
            ("maps/bloodgulch.map", map_bytes, "application/octet-stream"),
            ("maps/ui.map", ui_bytes, "application/octet-stream"),
            ("notes/readme.txt", b"ignored", "text/plain"),
        ],
        hot=True,
    )
    # Different app and different owner must never leak into Arcade maps.
    fake_fridge.add_library(owner_id, "halo-ce-maps", "sprout", [("maps/secret.map", b"nope", "application/octet-stream")], hot=True)
    fake_fridge.add_library(other_id, "halo-ce-maps", "arcade", [("maps/other.map", b"nope", "application/octet-stream")], hot=True)

    env.app.state.arcade_ephemeral_cache = ephemeral
    env.app.state.fridge_store = fake_fridge
    env.app.state.fridge_cache = fridge_cache.CacheConfig(
        directory=cache_dir,
        max_bytes=10 << 20,
        max_item_bytes=4 << 20,
        ticket_secret=b"test-secret-32-bytes-long-enough",
        content_origin=None,
    )

    ticket = issue_launch_ticket(owner_id, "halo-ce", env.digest)["ticket"]
    player = TestClient(env.app, base_url=PLAYER)
    api = TestClient(env.app, base_url=API)

    manifest = player.get(f"/arcade/w/{ticket}/data/maps.json")
    assert manifest.status_code == 200
    body = manifest.json()
    assert body["available"] is True
    assert body["fridge_available"] is True
    names = [f["name"] for f in body["files"]]
    assert names == ["bloodgulch.map", "ui.map"]
    assert all(f["source"] == "fridge" and f["state"] == "hot" for f in body["files"])
    assert body["packs"]["multiplayer"]["available"] is True

    full = player.get(f"/arcade/w/{ticket}/data/maps/bloodgulch.map")
    assert full.status_code == 200
    assert full.content == map_bytes
    assert full.headers["accept-ranges"] == "bytes"
    assert full.headers["x-content-type-options"] == "nosniff"
    assert full.headers["etag"] == f'"{hashlib.sha256(map_bytes).hexdigest()}"'

    ranged = player.get(f"/arcade/w/{ticket}/data/maps/bloodgulch.map", headers={"Range": "bytes=0-9"})
    assert ranged.status_code == 206
    assert ranged.content == map_bytes[:10]
    assert ranged.headers["content-range"] == f"bytes 0-9/{len(map_bytes)}"

    # Arcade map hits & served bytes are recorded under app='arcade', endpoint='arcade_map'.
    assert any(
        ep == "arcade_map" and app == "arcade" and label == "halo-ce-maps" and c.get("hot_hits") == 1
        for _, app, ep, label, c in fake_fridge.usage_events
    )
    served_total = sum(
        c.get("bytes_served", 0)
        for _, app, ep, label, c in fake_fridge.usage_events
        if app == "arcade" and ep == "arcade_map" and label == "halo-ce-maps"
    )
    assert served_total == len(map_bytes) + 10

    # Non-map member or another app's map stays 404.
    assert player.get(f"/arcade/w/{ticket}/data/maps/readme.txt").status_code == 404
    assert player.get(f"/arcade/w/{ticket}/data/maps/secret.map").status_code == 404
    assert player.get(f"/arcade/w/{ticket}/data/maps/other.map").status_code == 404

    # Guest share link must NEVER expose or thaw the owner's private Fridge.
    share_code = api.post("/arcade/web-shares", json={"game": "halo-ce"}).json()["code"]
    share_manifest = player.get(f"/arcade/s/{share_code}/data/maps.json")
    assert share_manifest.status_code == 200
    assert share_manifest.json()["available"] is False
    assert player.get(f"/arcade/s/{share_code}/data/maps/bloodgulch.map").status_code == 404


def test_member_launch_cold_fridge_map_returns_503_thawing(monkeypatch, tmp_path):
    env = _make_app(monkeypatch, origin=PLAYER)
    cache_dir = tmp_path / "fridge-cache"
    ephemeral = EphemeralAssetCache(tmp_path / "ephemeral", max_bytes=10_000, ttl_seconds=86400, sweep_interval_seconds=0)
    fake_fridge = FakeFridgeStore(cache_dir)

    owner_id = str(env.admin.id)
    fake_fridge.add_library(owner_id, "halo-ce", "arcade", [("a10.map", b"COLD-MAP", "application/octet-stream")], hot=False)

    env.app.state.arcade_ephemeral_cache = ephemeral
    env.app.state.fridge_store = fake_fridge
    env.app.state.fridge_cache = fridge_cache.CacheConfig(
        directory=cache_dir,
        max_bytes=10 << 20,
        max_item_bytes=4 << 20,
        ticket_secret=b"test-secret-32-bytes-long-enough",
        content_origin=None,
    )
    monkeypatch.setattr(fridge_routes, "WAIT_SECONDS", 0.01)
    monkeypatch.setattr(fridge_routes, "POLL_SECONDS", 0.005)

    ticket = issue_launch_ticket(owner_id, "halo-ce", env.digest)["ticket"]
    player = TestClient(env.app, base_url=PLAYER)

    manifest = player.get(f"/arcade/w/{ticket}/data/maps.json").json()
    assert manifest["files"][0]["state"] == "cold"

    resp = player.get(f"/arcade/w/{ticket}/data/maps/a10.map")
    assert resp.status_code == 503
    assert resp.headers["retry-after"] == "5"
    assert resp.json() == {"error": {"code": "thawing"}}
    assert len(fake_fridge.opened_calls) == 1
    assert any(
        ep == "arcade_map" and app == "arcade" and label == "halo-ce" and c.get("cold_thaws") == 1
        for _, app, ep, label, c in fake_fridge.usage_events
    )
