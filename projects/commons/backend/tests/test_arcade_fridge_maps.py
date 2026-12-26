"""Tests for serving and pre-warming Arcade web_bundle map packs from Cozy Fridge."""
import asyncio
import hashlib
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import anyio.to_thread
import httpx
import pytest
from fastapi.testclient import TestClient

from arcade.ephemeral_cache import EphemeralAssetCache
from arcade.fridge_maps import MAX_WARM_MAPS, list_fridge_maps, warm_fridge_maps
from arcade.web_profiles import issue_launch_ticket
from fridge import cache as fridge_cache
from fridge import routes as fridge_routes
from fridge.bell import bytes_landed
from fridge.store import StoreRefusal
from tests.test_arcade_web_shares import API, PLAYER, _make_app


class FakeFridgeStore:
    def __init__(self, cache_dir: Path):
        self.cache_dir = cache_dir
        self.libraries: list[dict] = []
        self.grants: dict[str, set[str]] = {}
        self.testers: dict[str, str] = {}
        self.members_by_lib: dict[str, list[dict]] = {}
        self.items: dict[str, dict] = {}
        self.opened_calls: list[tuple[str, str, list[str]]] = []
        self.usage_events: list[tuple[str, str, str, str, dict]] = []
        self.open_refusal: str | None = None

    def add_library(
        self,
        owner_user_id: str,
        label: str,
        app: str | None,
        members: list[tuple[str, bytes, str]],
        *,
        hot: bool = True,
        published_at: str = "2026-12-16T00:00:00+00:00",
        shared_with: list[str] | None = None,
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
        if shared_with:
            self.grants[lib_id] = set(shared_with)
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
                self.set_item_state(lib_id, owner_user_id, path, payload, state="hot", bytes_ready=len(payload))
        self.members_by_lib[lib_id] = sorted(mem_rows, key=lambda r: r["path"])
        return lib_id

    def set_item_state(
        self,
        lib_id: str,
        owner_user_id: str,
        path: str,
        payload: bytes,
        *,
        state: str,
        bytes_ready: int,
        write_bytes: bytes | None = None,
    ) -> str:
        iid = fridge_cache.item_id(lib_id, path)
        sha = hashlib.sha256(payload).hexdigest()
        data = payload[:bytes_ready] if write_bytes is None else write_bytes
        if state in ("hot", "filling") and len(data) > 0:
            dest = self.cache_dir / "items" / iid[:2] / iid
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
        self.items[iid] = {
            "item_id": iid,
            "owner_user_id": owner_user_id,
            "library_id": lib_id,
            "path": path,
            "size": len(payload),
            "sha256": sha,
            "state": state,
            "bytes_ready": bytes_ready,
            "pinned": False,
        }
        return iid

    def library(self, owner_user_id: str, app: str | None = None) -> list[dict]:
        rows = []
        for row in self.libraries:
            if app is not None and row["app"] != app:
                continue
            if row["owner_user_id"] == owner_user_id:
                rows.append({**row, "shared": False})
            elif owner_user_id in self.grants.get(row["id"], set()):
                rows.append({**row, "shared": True})
        return rows

    def owned_library(self, owner_user_id: str, app: str | None = None) -> list[dict]:
        return [row for row in self.library(owner_user_id, app) if not row["shared"]]

    def test_account_owner(self, user_id: str) -> str | None:
        return self.testers.get(user_id)

    def accessible_library(self, viewer_user_id: str, library_id: str) -> dict | None:
        return next((row for row in self.library(viewer_user_id) if row["id"] == library_id), None)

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

    def open_items(
        self,
        owner_user_id: str,
        library_id: str,
        paths: list[str],
        item_ids: list[str],
        cap: int,
        item_cap: int,
    ) -> dict:
        if self.open_refusal is not None:
            raise StoreRefusal(self.open_refusal)
        self.opened_calls.append((owner_user_id, library_id, list(paths)))
        members_by_path = {m["path"]: m for m in self.members_by_lib.get(library_id, [])}
        result = []
        for path, iid in zip(paths, item_ids):
            existing = self.items.get(iid)
            member = members_by_path.get(path)
            size = member["size"] if member else 100
            if existing is None or existing["state"] == "cold":
                next_state = "hot" if size == 0 else "queued"
                existing = {
                    "item_id": iid,
                    "owner_user_id": owner_user_id,
                    "library_id": library_id,
                    "path": path,
                    "size": size,
                    "sha256": member["sha256"] if member else hashlib.sha256(b"").hexdigest(),
                    "state": next_state,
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


def _setup_fridge_env(monkeypatch, tmp_path):
    env = _make_app(monkeypatch, origin=PLAYER)
    cache_dir = tmp_path / "fridge-cache"
    ephemeral = EphemeralAssetCache(tmp_path / "ephemeral", max_bytes=10_000, ttl_seconds=86400, sweep_interval_seconds=0)
    fake_fridge = FakeFridgeStore(cache_dir)
    env.app.state.arcade_ephemeral_cache = ephemeral
    env.app.state.fridge_store = fake_fridge
    env.app.state.fridge_cache = fridge_cache.CacheConfig(
        directory=cache_dir,
        max_bytes=10 << 20,
        max_item_bytes=4 << 20,
        ticket_secret=b"test-secret-32-bytes-long-enough",
        content_origin=None,
    )
    owner_id = str(env.admin.id)
    ticket = issue_launch_ticket(owner_id, "halo-ce", env.digest)["ticket"]
    player = TestClient(env.app, base_url=PLAYER)
    api = TestClient(env.app, base_url=API)
    return SimpleNamespace(
        env=env,
        cache_dir=cache_dir,
        ephemeral=ephemeral,
        fridge=fake_fridge,
        owner_id=owner_id,
        ticket=ticket,
        player=player,
        api=api,
    )


def test_member_launch_discovers_and_streams_fridge_maps(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    other_id = str(uuid4())
    map_bytes = b"HALO-BLOODGULCH-MAP-DATA-0123456789"
    ui_bytes = b"HALO-UI-MAP-DATA"

    ctx.fridge.add_library(
        ctx.owner_id,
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
    ctx.fridge.add_library(ctx.owner_id, "halo-ce-maps", "sprout", [("maps/secret.map", b"nope", "application/octet-stream")], hot=True)
    ctx.fridge.add_library(other_id, "halo-ce-maps", "arcade", [("maps/other.map", b"nope", "application/octet-stream")], hot=True)

    manifest = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps.json")
    assert manifest.status_code == 200
    body = manifest.json()
    assert body["available"] is True
    assert body["fridge_available"] is True
    names = [f["name"] for f in body["files"]]
    assert names == ["bloodgulch.map", "ui.map"]
    assert all(f["source"] == "fridge" and f["state"] == "hot" for f in body["files"])
    assert body["packs"]["multiplayer"]["available"] is True

    full = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/bloodgulch.map")
    assert full.status_code == 200
    assert full.content == map_bytes
    assert full.headers["accept-ranges"] == "bytes"
    assert full.headers["x-content-type-options"] == "nosniff"
    assert full.headers["etag"] == f'"{hashlib.sha256(map_bytes).hexdigest()}"'

    ranged = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/bloodgulch.map", headers={"Range": "bytes=0-9"})
    assert ranged.status_code == 206
    assert ranged.content == map_bytes[:10]
    assert ranged.headers["content-range"] == f"bytes 0-9/{len(map_bytes)}"

    # Arcade map hits & served bytes are recorded under app='arcade', endpoint='arcade_map'.
    assert any(
        ep == "arcade_map" and app == "arcade" and label == "halo-ce-maps" and c.get("hot_hits") == 1
        for _, app, ep, label, c in ctx.fridge.usage_events
    )
    served_total = sum(
        c.get("bytes_served", 0)
        for _, app, ep, label, c in ctx.fridge.usage_events
        if app == "arcade" and ep == "arcade_map" and label == "halo-ce-maps"
    )
    assert served_total == len(map_bytes) + 10

    # Non-map member or another app's map stays 404.
    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/readme.txt").status_code == 404
    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/secret.map").status_code == 404
    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/other.map").status_code == 404

    # Guest share link must NEVER expose, stream, or warm the owner's private Fridge.
    share_code = ctx.api.post("/arcade/web-shares", json={"game": "halo-ce"}).json()["code"]
    share_manifest = ctx.player.get(f"/arcade/s/{share_code}/data/maps.json")
    assert share_manifest.status_code == 200
    assert share_manifest.json()["available"] is False
    assert ctx.player.get(f"/arcade/s/{share_code}/data/maps/bloodgulch.map").status_code == 404
    assert ctx.player.post(f"/arcade/s/{share_code}/data/maps/warm", json={"files": ["bloodgulch.map"]}).status_code == 404


def test_member_launch_cold_fridge_map_returns_503_thawing(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    ctx.fridge.add_library(ctx.owner_id, "halo-ce", "arcade", [("a10.map", b"COLD-MAP", "application/octet-stream")], hot=False)
    monkeypatch.setattr(fridge_routes, "WAIT_SECONDS", 0.01)
    monkeypatch.setattr(fridge_routes, "POLL_SECONDS", 0.005)

    manifest = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps.json").json()
    assert manifest["files"][0]["state"] == "cold"
    assert manifest["files"][0]["bytes_ready"] == 0

    resp = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/a10.map")
    assert resp.status_code == 503
    assert resp.headers["retry-after"] == "5"
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert resp.json() == {"error": {"code": "thawing"}}
    assert len(ctx.fridge.opened_calls) == 1
    assert any(
        ep == "arcade_map" and app == "arcade" and label == "halo-ce" and c.get("cold_thaws") == 1
        for _, app, ep, label, c in ctx.fridge.usage_events
    )


def test_multiple_matching_libraries_newest_wins_and_merges(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    old_bg = b"OLD-BLOODGULCH"
    new_bg = b"NEW-BLOODGULCH-V2-LONGER"
    sidewinder = b"SIDEWINDER-MAP"
    loading = b"TGA-LOADING-HEADER"

    # Older library uses Z suffix; newer uses fractional seconds +00:00 (naive string sort gets Z > . wrong).
    ctx.fridge.add_library(
        ctx.owner_id,
        "halo-ce-old",
        "arcade",
        [
            ("maps/bloodgulch.map", old_bg, "application/octet-stream"),
            ("maps/sidewinder.map", sidewinder, "application/octet-stream"),
            ("maps/wizard.map", b"OLD-WIZARD", "application/octet-stream"),
        ],
        hot=True,
        published_at="2026-12-16T00:00:00Z",
    )
    ctx.fridge.add_library(
        ctx.owner_id,
        "halo-ce-new",
        "arcade",
        [
            ("maps/bloodgulch.map", new_bg, "application/octet-stream"),
            ("maps/Wizard.map", b"NEW-WIZARD-CASED", "application/octet-stream"),
            ("maps/loading.tga", loading, "image/x-tga"),
        ],
        hot=True,
        published_at="2026-12-16T00:00:00.500000+00:00",
    )
    # Non-matching label prefix without '-' boundary must be ignored.
    ctx.fridge.add_library(
        ctx.owner_id,
        "halo-ce2",
        "arcade",
        [("maps/bloodgulch.map", b"WRONG-GAME", "application/octet-stream")],
        hot=True,
        published_at="2026-12-18T00:00:00Z",
    )

    manifest = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps.json").json()
    by_name = {f["name"]: f for f in manifest["files"]}
    assert set(by_name) == {"bloodgulch.map", "loading.tga", "sidewinder.map", "Wizard.map"}
    assert by_name["bloodgulch.map"]["size"] == len(new_bg)
    assert by_name["loading.tga"]["category"] == "core"

    bg = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/bloodgulch.map")
    assert bg.status_code == 200
    assert bg.content == new_bg
    assert any(label == "halo-ce-new" and c.get("bytes_served") == len(new_bg) for _, _, _, label, c in ctx.fridge.usage_events)

    sw = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/sidewinder.map")
    assert sw.status_code == 200
    assert sw.content == sidewinder

    tga = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/loading.tga")
    assert tga.status_code == 200
    assert tga.content == loading


def test_a_shared_library_adds_maps_but_never_replaces_the_players_own(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    own = b"MY-BLOODGULCH"
    ctx.fridge.add_library(
        ctx.owner_id,
        "halo-ce-mine",
        "arcade",
        [("maps/bloodgulch.map", own, "application/octet-stream")],
        published_at="2026-12-16T00:00:00Z",
    )
    ctx.fridge.add_library(
        str(uuid4()),
        "halo-ce-gift",
        "arcade",
        [
            ("maps/BloodGulch.map", b"SOMEONE-ELSES-BLOODGULCH", "application/octet-stream"),
            ("maps/sidewinder.map", b"GIFTED-SIDEWINDER", "application/octet-stream"),
        ],
        published_at="2026-12-20T00:00:00Z",
        shared_with=[ctx.owner_id],
    )

    manifest = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps.json").json()
    assert {f["name"] for f in manifest["files"]} == {"bloodgulch.map", "sidewinder.map"}
    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/bloodgulch.map").content == own
    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/sidewinder.map").content == b"GIFTED-SIDEWINDER"


def test_mixed_cold_queued_filling_hot_states_and_partial_filling_range(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    monkeypatch.setattr(fridge_routes, "WAIT_SECONDS", 0.01)
    monkeypatch.setattr(fridge_routes, "POLL_SECONDS", 0.005)

    ui_bytes = b"UI-HOT-DATA"
    a10_bytes = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd"  # 50 bytes
    a30_bytes = b"A30-QUEUED-DATA"
    a50_bytes = b"A50-COLD-DATA"

    lib_id = ctx.fridge.add_library(
        ctx.owner_id,
        "halo-ce-campaign",
        "arcade",
        [
            ("maps/ui.map", ui_bytes, "application/octet-stream"),
            ("maps/a10.map", a10_bytes, "application/octet-stream"),
            ("maps/a30.map", a30_bytes, "application/octet-stream"),
            ("maps/a50.map", a50_bytes, "application/octet-stream"),
        ],
        hot=False,
    )
    ctx.fridge.set_item_state(lib_id, ctx.owner_id, "maps/ui.map", ui_bytes, state="hot", bytes_ready=len(ui_bytes))
    ctx.fridge.set_item_state(lib_id, ctx.owner_id, "maps/a10.map", a10_bytes, state="filling", bytes_ready=20)
    ctx.fridge.set_item_state(lib_id, ctx.owner_id, "maps/a30.map", a30_bytes, state="queued", bytes_ready=0)

    manifest = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps.json").json()
    states = {f["name"]: (f["state"], f["bytes_ready"]) for f in manifest["files"]}
    assert states == {
        "a10.map": ("filling", 20),
        "a30.map": ("queued", 0),
        "a50.map": ("cold", 0),
        "ui.map": ("hot", len(ui_bytes)),
    }

    # Range within already-filled prefix of a filling map streams immediately with 206.
    ok_range = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/a10.map", headers={"Range": "bytes=0-9"})
    assert ok_range.status_code == 206
    assert ok_range.content == a10_bytes[:10]
    assert ok_range.headers["content-range"] == f"bytes 0-9/{len(a10_bytes)}"

    # Range starting beyond bytes_ready returns 503 thawing with Retry-After.
    wait_range = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/a10.map", headers={"Range": "bytes=25-35"})
    assert wait_range.status_code == 503
    assert wait_range.headers["retry-after"] == "5"
    assert wait_range.json() == {"error": {"code": "thawing"}}


def test_pagination_past_500_members_and_filtering_dotfiles(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    members = [(f"assets/pad_{i:04d}.txt", b"x", "text/plain") for i in range(510)]
    members.extend([
        ("maps/.map", b"dotmap", "application/octet-stream"),
        ("maps/..map", b"dotdotmap", "application/octet-stream"),
        ("maps/.hidden.map", b"hidden", "application/octet-stream"),
        ("maps/other.tga", b"othertga", "image/x-tga"),
        ("maps/ui.map.bak", b"backup", "application/octet-stream"),
        ("maps/bloodgulch.map", b"BG-PAGINATED", "application/octet-stream"),
        ("maps/loading.tga", b"TGA-PAGINATED", "image/x-tga"),
        ("maps/z_last.map", b"Z-LAST-MAP", "application/octet-stream"),
    ])
    ctx.fridge.add_library(ctx.owner_id, "halo-ce-big", "arcade", members, hot=True)

    manifest = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps.json").json()
    assert [f["name"] for f in manifest["files"]] == ["bloodgulch.map", "loading.tga", "z_last.map"]
    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/z_last.map").content == b"Z-LAST-MAP"
    for bad in (".map", "..map", ".hidden.map", "other.tga", "ui.map.bak"):
        assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/{bad}").status_code == 404


def test_range_header_edge_cases_and_zero_byte_map(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    payload = b"0123456789abcdefghijKLMNOPQRSTuvwxy"  # 35 bytes
    ctx.fridge.add_library(
        ctx.owner_id,
        "halo-ce-maps",
        "arcade",
        [
            ("maps/bloodgulch.map", payload, "application/octet-stream"),
            ("maps/empty.map", b"", "application/octet-stream"),
        ],
        hot=True,
    )

    # Suffix range: last 10 bytes.
    suffix = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/bloodgulch.map", headers={"Range": "bytes=-10"})
    assert suffix.status_code == 206
    assert suffix.content == payload[-10:]
    assert suffix.headers["content-range"] == "bytes 25-34/35"
    assert suffix.headers["content-length"] == "10"

    # Suffix range larger than file returns entire file as 206.
    big_suffix = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/bloodgulch.map", headers={"Range": "bytes=-999"})
    assert big_suffix.status_code == 206
    assert big_suffix.content == payload
    assert big_suffix.headers["content-range"] == "bytes 0-34/35"

    # End beyond EOF clamps to size - 1.
    clamped = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/bloodgulch.map", headers={"Range": "bytes=30-999"})
    assert clamped.status_code == 206
    assert clamped.content == payload[30:]
    assert clamped.headers["content-range"] == "bytes 30-34/35"

    # Unsatisfiable ranges return 416 with Content-Range and do NOT call open_items.
    opens_before = len(ctx.fridge.opened_calls)
    for bad_range in ("bytes=35-40", "bytes=100-", "bytes=20-10", "bytes=-0"):
        resp = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/bloodgulch.map", headers={"Range": bad_range})
        assert resp.status_code == 416, bad_range
        assert resp.headers["content-range"] == "bytes */35"
        assert resp.headers["accept-ranges"] == "bytes"
        assert resp.headers["x-content-type-options"] == "nosniff"
        assert resp.json() == {"error": {"code": "invalid_request"}}
    assert len(ctx.fridge.opened_calls) == opens_before

    # 0-byte map: full GET returns 200 empty; any byte range returns 416 without calling open_items.
    empty_ok = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/empty.map")
    assert empty_ok.status_code == 200
    assert empty_ok.content == b""
    assert empty_ok.headers["content-length"] == "0"
    assert empty_ok.headers["etag"] == f'"{hashlib.sha256(b"").hexdigest()}"'

    opens_before = len(ctx.fridge.opened_calls)
    for bad_empty_range in ("bytes=0-0", "bytes=0-", "bytes=-1"):
        empty_416 = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/empty.map", headers={"Range": bad_empty_range})
        assert empty_416.status_code == 416, bad_empty_range
        assert empty_416.headers["content-range"] == "bytes */0"
    assert len(ctx.fridge.opened_calls) == opens_before


@pytest.mark.parametrize(
    ("refusal_code", "expected_status", "expect_retry_after"),
    [
        ("cache_full", 507, False),
        ("unavailable", 503, True),
        ("too_large", 413, False),
    ],
)
def test_store_refusals_map_to_expected_status_and_headers(
    monkeypatch, tmp_path, refusal_code: str, expected_status: int, expect_retry_after: bool
):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    ctx.fridge.add_library(ctx.owner_id, "halo-ce", "arcade", [("a10.map", b"MAPDATA", "application/octet-stream")], hot=False)
    ctx.fridge.open_refusal = refusal_code

    get_resp = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/a10.map")
    assert get_resp.status_code == expected_status
    assert get_resp.json() == {"error": {"code": refusal_code}}
    assert get_resp.headers["x-content-type-options"] == "nosniff"
    assert get_resp.headers["cross-origin-opener-policy"] == "same-origin"
    assert ("retry-after" in get_resp.headers) is expect_retry_after
    if expect_retry_after:
        assert get_resp.headers["retry-after"] == "5"

    warm_resp = ctx.player.post(f"/arcade/w/{ctx.ticket}/data/maps/warm", json={"files": ["a10.map"]})
    assert warm_resp.status_code == expected_status
    assert warm_resp.json() == {"error": {"code": refusal_code}}
    assert warm_resp.headers["x-content-type-options"] == "nosniff"
    assert ("retry-after" in warm_resp.headers) is expect_retry_after


def test_missing_hot_backing_file_returns_503_thawing_without_recording_bytes(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    lib_id = ctx.fridge.add_library(ctx.owner_id, "halo-ce", "arcade", [("a10.map", b"MISSING-ON-DISK", "application/octet-stream")], hot=True)
    iid = fridge_cache.item_id(lib_id, "a10.map")
    ctx.env.app.state.fridge_cache.item_path(iid).unlink()

    resp = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/a10.map")
    assert resp.status_code == 503
    assert resp.headers["retry-after"] == "5"
    assert resp.json() == {"error": {"code": "thawing"}}
    assert not any(c.get("bytes_served") for _, _, _, _, c in ctx.fridge.usage_events)


def test_warm_fridge_maps_batches_per_library_records_metrics_and_handles_ephemeral(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    # Local ephemeral map takes precedence over Fridge without triggering a Fridge open.
    ephemeral_maps = tmp_path / "ephemeral" / "halo-ce" / "maps"
    ephemeral_maps.mkdir(parents=True)
    (ephemeral_maps / "ui.map").write_bytes(b"LOCAL-UI-MAP")

    camp_lib = ctx.fridge.add_library(
        ctx.owner_id,
        "halo-ce-campaign",
        "arcade",
        [
            ("maps/a10.map", b"A10-CAMPAIGN", "application/octet-stream"),
            ("maps/a30.map", b"A30-CAMPAIGN", "application/octet-stream"),
        ],
        hot=False,
    )
    mp_lib = ctx.fridge.add_library(
        ctx.owner_id,
        "halo-ce-mp",
        "arcade",
        [
            ("maps/bloodgulch.map", b"BG-MULTIPLAYER", "application/octet-stream"),
            ("maps/loading.tga", b"LOADING-TGA", "image/x-tga"),
        ],
        hot=True,
    )

    resp = ctx.player.post(
        f"/arcade/w/{ctx.ticket}/data/maps/warm",
        json={"files": ["ui.map", "a10.map", "bloodgulch.map", "a30.map", "a10.map", "d40.map", "loading.tga"]},
    )
    assert resp.status_code == 200
    assert resp.headers["cross-origin-opener-policy"] == "same-origin"
    assert resp.headers["cross-origin-embedder-policy"] == "require-corp"
    assert resp.headers["x-content-type-options"] == "nosniff"
    body = resp.json()
    assert body["missing"] == ["d40.map"]
    assert [(i["name"], i["source"], i["state"]) for i in body["items"]] == [
        ("ui.map", "ephemeral", "hot"),
        ("a10.map", "fridge", "queued"),
        ("bloodgulch.map", "fridge", "hot"),
        ("a30.map", "fridge", "queued"),
        ("loading.tga", "fridge", "hot"),
    ]

    # Batched: exactly 1 open_items call per Fridge library.
    assert ctx.fridge.opened_calls == [
        (ctx.owner_id, camp_lib, ["maps/a10.map", "maps/a30.map"]),
        (ctx.owner_id, mp_lib, ["maps/bloodgulch.map", "maps/loading.tga"]),
    ]
    assert any(
        ep == "arcade_map" and app == "arcade" and label == "halo-ce-campaign" and c.get("cold_thaws") == 2
        for _, app, ep, label, c in ctx.fridge.usage_events
    )
    assert any(
        ep == "arcade_map" and app == "arcade" and label == "halo-ce-mp" and c.get("hot_hits") == 2
        for _, app, ep, label, c in ctx.fridge.usage_events
    )


def test_warm_fridge_maps_validation_caps_origin_isolation_and_shared_owner(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    friend_id = str(uuid4())
    shared_lib = ctx.fridge.add_library(
        friend_id,
        "halo-ce-shared",
        "arcade",
        [("maps/b30.map", b"SHARED-B30", "application/octet-stream")],
        hot=False,
        shared_with=[ctx.owner_id],
    )

    # Shared library opens against the real library owner_user_id, not the grantee.
    shared_warm = ctx.player.post(f"/arcade/w/{ctx.ticket}/data/maps/warm", json={"files": ["b30.map"]})
    assert shared_warm.status_code == 200
    assert shared_warm.json()["items"] == [{"name": "b30.map", "state": "queued", "size": 10, "source": "fridge"}]
    assert ctx.fridge.opened_calls == [(friend_id, shared_lib, ["maps/b30.map"])]

    # Validation & cap checks.
    assert ctx.player.post(f"/arcade/w/{ctx.ticket}/data/maps/warm", json={"files": []}).status_code == 422
    assert ctx.player.post(
        f"/arcade/w/{ctx.ticket}/data/maps/warm",
        json={"files": [f"m{i}.map" for i in range(MAX_WARM_MAPS + 1)]},
    ).status_code == 422
    for bad in ("readme.txt", "../a10.map", ".map", "..map", "a/b.map"):
        assert ctx.player.post(f"/arcade/w/{ctx.ticket}/data/maps/warm", json={"files": [bad]}).status_code == 422, bad
    assert ctx.player.post(f"/arcade/w/{ctx.ticket}/data/maps/warm", json={"files": ["b30.map"], "extra": 1}).status_code == 422

    # Origin & ticket & guest-share isolation.
    assert ctx.api.post(f"/arcade/w/{ctx.ticket}/data/maps/warm", json={"files": ["b30.map"]}).status_code == 404
    tampered = ctx.ticket[:-1] + ("A" if ctx.ticket[-1] != "A" else "B")
    assert ctx.player.post(f"/arcade/w/{tampered}/data/maps/warm", json={"files": ["b30.map"]}).status_code == 404
    share_code = ctx.api.post("/arcade/web-shares", json={"game": "halo-ce"}).json()["code"]
    assert ctx.player.post(f"/arcade/s/{share_code}/data/maps/warm", json={"files": ["b30.map"]}).status_code == 404
    assert ctx.player.post("/arcade/s/nonexistent1234/data/maps/warm", json={"files": ["b30.map"]}).status_code == 404

    # Direct helper checks: invalid args -> 422; unconfigured Fridge -> 503 unavailable.
    fake_req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
    assert warm_fridge_maps(fake_req, ctx.owner_id, "halo-ce", [], {}).status_code == 422
    assert warm_fridge_maps(fake_req, ctx.owner_id, "halo-ce", ["../bad.map"], {}).status_code == 422
    assert warm_fridge_maps(fake_req, ctx.owner_id, "halo-ce", ["a10.map"], {}).status_code == 503
    assert list_fridge_maps(fake_req, ctx.owner_id, "../bad") == {}


def test_openbf_discovers_warms_and_streams_individual_web_paks_from_fridge(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    openbf_ticket = issue_launch_ticket(ctx.owner_id, "openbf", ctx.env.digest)["ticket"]

    paks_bytes = b'{"v":1,"chunks":[],"maps":{}}'
    catalog_bytes = b'{"v":1,"maps":{}}'
    core_bytes = b"OPENBF-CORE-SHELL-BYTES"
    kas2_bytes = b"OPENBF-KAS2-MAP-BYTES-0123456789"
    music_bytes = b"OPENBF-OPTIONAL-MUSIC-SHOULD-STAY-COLD"

    lib_id = ctx.fridge.add_library(
        ctx.owner_id,
        "openbf",
        "arcade",
        [
            ("paks.json", paks_bytes, "application/json"),
            ("catalog.json", catalog_bytes, "application/json"),
            ("core-shell-0123456789abcdef.pak", core_bytes, "application/octet-stream"),
            ("bf2_kas2-fedcba9876543210.pak", kas2_bytes, "application/octet-stream"),
            ("music-bf2-aaaaaaaaaaaaaaaa.pak", music_bytes, "application/octet-stream"),
            ("notes.txt", b"ignored", "text/plain"),
        ],
        hot=False,
    )
    # The battle music is a library of its own beside the packs.
    track = "music-0a1b2c3d-00000007.ogg"
    ctx.fridge.add_library(ctx.owner_id, "openbf-music", "arcade", [(track, b"OggS-A-TRACK", "audio/ogg")])
    # Mark paks.json and kas2 hot while keeping core + music cold.
    ctx.fridge.set_item_state(lib_id, ctx.owner_id, "paks.json", paks_bytes, state="hot", bytes_ready=len(paks_bytes))
    ctx.fridge.set_item_state(
        lib_id,
        ctx.owner_id,
        "bf2_kas2-fedcba9876543210.pak",
        kas2_bytes,
        state="hot",
        bytes_ready=len(kas2_bytes),
    )

    manifest = ctx.player.get(f"/arcade/w/{openbf_ticket}/data/maps.json")
    assert manifest.status_code == 200
    body = manifest.json()
    assert body["available"] is True
    assert body["fridge_available"] is True
    by_name = {item["name"]: item for item in body["files"]}
    assert set(by_name) == {
        "paks.json",
        "catalog.json",
        "core-shell-0123456789abcdef.pak",
        "bf2_kas2-fedcba9876543210.pak",
        "music-bf2-aaaaaaaaaaaaaaaa.pak",
        track,
    }
    assert by_name["paks.json"]["category"] == "manifest"
    assert by_name["paks.json"]["sha256"] == hashlib.sha256(paks_bytes).hexdigest()
    assert by_name["catalog.json"]["category"] == "manifest"
    assert by_name["core-shell-0123456789abcdef.pak"]["category"] == "core"
    assert by_name["bf2_kas2-fedcba9876543210.pak"]["category"] == "chunk"

    # Warming only the requested map's chunks leaves optional music untouched (cold).
    warm = ctx.player.post(
        f"/arcade/w/{openbf_ticket}/data/maps/warm",
        json={"files": ["paks.json", "core-shell-0123456789abcdef.pak", "bf2_kas2-fedcba9876543210.pak"]},
    )
    assert warm.status_code == 200
    warm_items = {item["name"]: item for item in warm.json()["items"]}
    assert warm_items["paks.json"]["state"] == "hot"
    assert warm_items["core-shell-0123456789abcdef.pak"]["state"] == "queued"
    assert warm_items["bf2_kas2-fedcba9876543210.pak"]["state"] == "hot"
    assert ctx.fridge.opened_calls == [
        (ctx.owner_id, lib_id, ["paks.json", "core-shell-0123456789abcdef.pak", "bf2_kas2-fedcba9876543210.pak"])
    ]
    music_iid = fridge_cache.item_id(lib_id, "music-bf2-aaaaaaaaaaaaaaaa.pak")
    assert music_iid not in ctx.fridge.items

    # Streaming works for paks.json and .pak chunks (including byte ranges).
    got_paks = ctx.player.get(f"/arcade/w/{openbf_ticket}/data/maps/paks.json")
    assert got_paks.status_code == 200
    assert got_paks.content == paks_bytes
    assert got_paks.headers["x-content-type-options"] == "nosniff"

    got_range = ctx.player.get(
        f"/arcade/w/{openbf_ticket}/data/maps/bf2_kas2-fedcba9876543210.pak",
        headers={"Range": "bytes=0-11"},
    )
    assert got_range.status_code == 206
    assert got_range.content == kas2_bytes[:12]
    assert ctx.player.get(f"/arcade/w/{openbf_ticket}/data/maps/{track}").content == b"OggS-A-TRACK"

    # Per-game allowlist isolation: Halo rejects openbf files, openbf rejects Halo .map files.
    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/paks.json").status_code == 404
    assert ctx.player.post(f"/arcade/w/{ctx.ticket}/data/maps/warm", json={"files": ["paks.json"]}).status_code == 422
    assert ctx.player.post(
        f"/arcade/w/{ctx.ticket}/data/maps/warm",
        json={"files": ["bf2_kas2-fedcba9876543210.pak"]},
    ).status_code == 422
    assert ctx.player.get(f"/arcade/w/{openbf_ticket}/data/maps/bloodgulch.map").status_code == 404
    assert ctx.player.post(f"/arcade/w/{openbf_ticket}/data/maps/warm", json={"files": ["bloodgulch.map"]}).status_code == 422

    # Shared friend grant works for openbf too.
    friend_id = str(uuid4())
    friend_ticket = issue_launch_ticket(friend_id, "openbf", ctx.env.digest)["ticket"]
    ctx.fridge.grants[lib_id] = {friend_id}
    friend_manifest = ctx.player.get(f"/arcade/w/{friend_ticket}/data/maps.json")
    assert friend_manifest.status_code == 200
    assert friend_manifest.json()["fridge_available"] is True
    assert ctx.player.get(f"/arcade/w/{friend_ticket}/data/maps/paks.json").content == paks_bytes


def test_mw2_lists_and_streams_fridge_files_by_library_path(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    mw2_ticket = issue_launch_ticket(ctx.owner_id, "mw2", ctx.env.digest)["ticket"]
    common = b"MW2-COMMON-MP-FASTFILE-0123456789"
    english = b"MW2-LOCALIZED-ENGLISH"
    iwd = b"MW2-IWD-ARCHIVE"
    ctx.fridge.add_library(
        ctx.owner_id,
        "mw2-iw4x",
        "arcade",
        [
            ("zone/english/localized_common_mp.ff", english, "application/octet-stream"),
            ("zone/dlc/common_mp.ff", common, "application/octet-stream"),
            ("main/iw_00.iwd", iwd, "application/octet-stream"),
            ("players/config.cfg", b"seta name x", "text/plain"),
            ("iw4x.exe", b"MZ", "application/octet-stream"),
        ],
        hot=True,
    )
    ctx.fridge.add_library(str(uuid4()), "mw2-iw4x", "arcade", [("zone/other.ff", b"nope", "application/octet-stream")])

    base = f"/arcade/w/{mw2_ticket}/arcade/mw2/fridge"
    listing = ctx.player.get(f"{base}/files?runtime=web")
    assert listing.status_code == 200
    files = {item["path"]: item for item in listing.json()["files"]}
    assert set(files) == {
        "zone/english/localized_common_mp.ff",
        "zone/dlc/common_mp.ff",
        "main/iw_00.iwd",
        "players/config.cfg",
    }
    assert files["zone/dlc/common_mp.ff"]["sha256"] == hashlib.sha256(common).hexdigest()
    assert files["zone/dlc/common_mp.ff"]["size"] == len(common)

    full = ctx.player.get(f"{base}/file/zone/dlc/common_mp.ff?runtime=web")
    assert full.status_code == 200
    assert full.content == common
    ranged = ctx.player.get(f"{base}/file/zone/dlc/common_mp.ff", headers={"Range": "bytes=4-9"})
    assert ranged.status_code == 206
    assert ranged.content == common[4:10]

    assert ctx.player.get(f"{base}/file/iw4x.exe").status_code == 404
    assert ctx.player.get(f"{base}/file/zone/other.ff").status_code == 404


def test_handheld_game_lists_only_the_owners_own_game_files(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    ticket = issue_launch_ticket(ctx.owner_id, "pokemon-gen1", ctx.env.digest)["ticket"]
    names = ["red.gb", "yellow.gbc", "firered.gba", "explore-3d.pack"]
    ctx.fridge.add_library(
        ctx.owner_id, "pokemon-gen1", "arcade",
        [(name, name.encode(), "application/octet-stream") for name in [*names, "notes.txt", "setup.exe"]],
        hot=True,
    )
    ctx.fridge.add_library(str(uuid4()), "pokemon-gen1", "arcade", [("blue.gb", b"nope", "application/octet-stream")])
    base = f"/arcade/w/{ticket}/arcade/pokemon-gen1/fridge"

    assert {item["path"] for item in ctx.player.get(f"{base}/files").json()["files"]} == set(names)
    assert ctx.player.get(f"{base}/file/firered.gba").content == b"firered.gba"
    assert ctx.player.get(f"{base}/file/setup.exe").status_code == 404
    assert ctx.player.get(f"{base}/file/blue.gb").status_code == 404


def test_fridge_files_refuse_a_ticket_for_another_game_and_the_api_host(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    ctx.fridge.add_library(ctx.owner_id, "mw2", "arcade", [("zone/common_mp.ff", b"FF", "application/octet-stream")])
    halo_ticket = ctx.ticket
    assert ctx.player.get(f"/arcade/w/{halo_ticket}/arcade/mw2/fridge/files").status_code == 404
    assert ctx.player.get(f"/arcade/w/{halo_ticket}/arcade/mw2/fridge/file/zone/common_mp.ff").status_code == 404
    mw2_ticket = issue_launch_ticket(ctx.owner_id, "mw2", ctx.env.digest)["ticket"]
    assert ctx.api.get(f"/arcade/w/{mw2_ticket}/arcade/mw2/fridge/files").status_code == 404


def test_loading_many_files_lists_the_library_once(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    names = [f"map{index}.map" for index in range(12)]
    ctx.fridge.add_library(ctx.owner_id, "halo-ce", "arcade", [(name, name.encode(), "application/octet-stream") for name in names])
    lookups = []
    library = ctx.fridge.library
    monkeypatch.setattr(ctx.fridge, "library", lambda *args: lookups.append(args) or library(*args))

    for name in names:
        assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/{name}").content == name.encode()

    assert len(lookups) == 1


def test_a_file_published_after_the_listing_is_still_found(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    ctx.fridge.add_library(ctx.owner_id, "halo-ce", "arcade", [("old.map", b"old", "application/octet-stream")])
    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/old.map").status_code == 200

    ctx.fridge.add_library(ctx.owner_id, "halo-ce-more", "arcade", [("new.map", b"new", "application/octet-stream")])

    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/new.map").content == b"new"


@pytest.mark.parametrize("method", ["library", "members", "open_items", "item"])
def test_a_failed_store_call_asks_the_game_to_retry(monkeypatch, tmp_path, method):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    ctx.fridge.add_library(ctx.owner_id, "halo-ce", "arcade", [("a.map", b"payload", "application/octet-stream")])

    def disconnect(*args, **kwargs):
        raise httpx.RemoteProtocolError("Server disconnected")

    with monkeypatch.context() as broken:
        broken.setattr(ctx.fridge, method, disconnect)
        response = ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/a.map")
        assert response.status_code == 503
        assert response.headers["retry-after"] == "5"
        assert response.json() == {"error": {"code": "unavailable"}}

    assert ctx.player.get(f"/arcade/w/{ctx.ticket}/data/maps/a.map").content == b"payload"


@pytest.mark.parametrize("method", ["library", "members"])
def test_a_failed_file_list_asks_the_game_to_retry_instead_of_looking_empty(monkeypatch, tmp_path, method):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    ticket = issue_launch_ticket(ctx.owner_id, "mw2", ctx.env.digest)["ticket"]
    ctx.fridge.add_library(ctx.owner_id, "mw2", "arcade", [("zone/a.ff", b"payload", "application/octet-stream")])
    listing = f"/arcade/w/{ticket}/arcade/mw2/fridge/files"

    def disconnect(*args, **kwargs):
        raise httpx.RemoteProtocolError("Server disconnected")

    with monkeypatch.context() as broken:
        broken.setattr(ctx.fridge, method, disconnect)
        response = ctx.player.get(listing)
        assert response.status_code == 503
        assert response.headers["retry-after"] == "5"

    assert [item["path"] for item in ctx.player.get(listing).json()["files"]] == ["zone/a.ff"]


def test_repeated_ranges_of_a_hot_file_skip_the_store(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    ctx.fridge.add_library(ctx.owner_id, "halo-ce", "arcade", [("a.map", b"0123456789", "application/octet-stream")])
    url = f"/arcade/w/{ctx.ticket}/data/maps/a.map"

    parts = [ctx.player.get(url, headers={"Range": f"bytes={start}-{start + 1}"}).content for start in range(0, 10, 2)]

    assert b"".join(parts) == b"0123456789"
    assert len(ctx.fridge.opened_calls) == 1
    assert sum(event[4].get("bytes_served", 0) for event in ctx.fridge.usage_events) == 10


def test_a_cold_map_waits_without_a_worker_thread(monkeypatch, tmp_path):
    ctx = _setup_fridge_env(monkeypatch, tmp_path)
    monkeypatch.setattr(fridge_routes, "waiters", fridge_routes.Waiters(64, 16))
    data = b"COLD-MAP" * 20
    lib_id = ctx.fridge.add_library(ctx.owner_id, "halo-ce", "arcade", [("a10.map", data, "application/octet-stream")], hot=False)
    item_id = fridge_cache.item_id(lib_id, "a10.map")

    async def play():
        threads = anyio.to_thread.current_default_thread_limiter()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(ctx.env.app), base_url=PLAYER) as player:
            reads = [asyncio.create_task(player.get(f"/arcade/w/{ctx.ticket}/data/maps/a10.map")) for _ in range(20)]
            async with asyncio.timeout(5):
                while not (fridge_routes.waiters.held.total() == 20 and threads.borrowed_tokens == 0):
                    await asyncio.sleep(0.01)
            ctx.fridge.set_item_state(lib_id, ctx.owner_id, "a10.map", data, state="hot", bytes_ready=len(data))
            bytes_landed.ring(item_id)
            return await asyncio.gather(*reads)

    assert [(reply.status_code, reply.content) for reply in asyncio.run(play())] == [(200, data)] * 20
