"""Tests for owner-scoped Cozy Fridge chunk-aware BO1 streaming."""
from __future__ import annotations

import asyncio
import hashlib
import json
import time
from pathlib import Path
from types import SimpleNamespace

import anyio.to_thread
import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade.bo1_fridge import (
    BO1_FRIDGE_TOKEN_MAX_TTL_SECONDS,
    INDEX_MEMBER_PATH,
    _INDEX_CACHE,
    _warm_members_for_map,
    issue_bo1_fridge_token,
    router as bo1_fridge_router,
    verify_bo1_fridge_token,
)
from arcade.bo1_rooms import _store, Bo1RoomHub, router as bo1_rooms_router
from commons_account.routes import current_user, current_user_live, current_user_live_arcade
from gotrue.errors import AuthApiError
from fridge import cache as fridge_cache
from fridge import routes as fridge_routes
from fridge.bell import bytes_landed
from tests.jwt_helpers import JwtTestIssuer

JWT = JwtTestIssuer()


class FakeFridgeStore:
    def __init__(self, cache_dir: Path, libraries: list[dict], files_by_lib: dict[str, dict[str, bytes]]):
        self.cache_dir = cache_dir
        self.libraries = libraries
        self.files_by_lib = files_by_lib
        self.opened_calls: list[tuple[str, list[str]]] = []
        self.usage_bytes = 0
        self.usage_owners: set[str] = set()
        self.test_accounts: dict[str, str] = {}
        self.rows: dict[str, dict] = {}

    def library(self, owner_user_id: str, app: str) -> list[dict]:
        return [lib for lib in self.libraries if lib["app"] == app]

    def test_account_owner(self, user_id: str) -> str | None:
        return self.test_accounts.get(user_id)

    def item(self, item_id: str) -> dict | None:
        return self.rows.get(item_id)


def _setup_fake_fridge(monkeypatch, tmp_path: Path, libraries: list[dict], files_by_lib: dict[str, dict[str, bytes]]):
    cache_dir = tmp_path / "fridge-cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    config = fridge_cache.CacheConfig(
        directory=cache_dir,
        max_bytes=1 << 30,
        max_item_bytes=256 << 20,
        ticket_secret=None,
        content_origin=None,
    )
    store = FakeFridgeStore(cache_dir, libraries, files_by_lib)
    rows = store.rows

    def fake_open_members(fridge, cfg, owner_id, lib_id, paths, **kwargs):
        owner = next((lib.get("owner_user_id") for lib in libraries if lib["id"] == lib_id), None)
        if owner is not None and owner != owner_id:
            raise fridge_routes.StoreRefusal("not_found")
        store.opened_calls.append((lib_id, list(paths)))
        out = []
        lib_files = files_by_lib.get(lib_id, {})
        for p in paths:
            if p not in lib_files:
                raise fridge_routes.StoreRefusal("not_found")
            data = lib_files[p]
            iid = fridge_cache.item_id(lib_id, p)
            dest = cfg.item_path(iid)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
            sha = hashlib.sha256(data).hexdigest()
            row = {"item_id": iid, "path": p, "size": len(data), "bytes_ready": len(data), "state": "hot", "sha256": sha}
            rows[iid] = row
            out.append(row)
        return out

    async def fake_wait_for(fridge, iid, start, user_id):
        return rows[iid]

    async def fake_stream(fridge, cfg, row, start, end, user_id, on_done=None):
        data = cfg.item_path(row["item_id"]).read_bytes()
        yield data[start : end + 1]

    def fake_record_usage(_fridge, owner_id, *args, bytes_served=0, **kwargs):
        store.usage_owners.add(owner_id)
        store.usage_bytes += bytes_served

    monkeypatch.setattr(fridge_routes, "cache_config", lambda req: config)
    monkeypatch.setattr(fridge_routes, "maybe_sweep", lambda f, c: None)
    monkeypatch.setattr(fridge_routes, "open_members", fake_open_members)
    monkeypatch.setattr(fridge_routes, "wait_for", fake_wait_for)
    monkeypatch.setattr(fridge_routes, "stream", fake_stream)
    monkeypatch.setattr(fridge_routes, "record_usage", fake_record_usage)
    return store


def _make_client(store: FakeFridgeStore, user_id: str = "alice") -> TestClient:
    _INDEX_CACHE.clear()
    app = FastAPI()
    app.include_router(bo1_rooms_router, prefix="/arcade")
    app.include_router(bo1_fridge_router, prefix="/arcade")
    app.state.fridge_store = store
    app.state.arcade_bo1_rooms = Bo1RoomHub(max_rooms=8)
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=user_id)
    app.dependency_overrides[current_user_live] = lambda: SimpleNamespace(id=user_id)
    app.dependency_overrides[current_user_live_arcade] = lambda: SimpleNamespace(id=user_id)
    app.dependency_overrides[_store] = lambda: SimpleNamespace(display_name=lambda u: f"Op-{u}")
    return TestClient(app)


def test_bo1_fridge_token_roundtrip_and_isolation():
    tok = issue_bo1_fridge_token("alice", ttl_seconds=600)
    assert tok["token"].startswith("bo1f.")
    claims = verify_bo1_fridge_token(tok["token"])
    assert claims is not None and claims["user_id"] == "alice"
    assert verify_bo1_fridge_token("br.not-a-fridge-token.1234567890123456789012") is None
    assert verify_bo1_fridge_token("mw2f.not-a-bo1-token.1234567890123456789012") is None


def test_bo1_fridge_chunked_range_opens_only_touched_chunk(monkeypatch, tmp_path):
    # 3 chunks of 16 bytes each => 44 bytes logical `images.pak`
    chunk0 = b"0000111122223333"
    chunk1 = b"AAAABBBBCCCCDDDD"
    chunk2 = b"WXYZ98765432"
    full_images = chunk0 + chunk1 + chunk2
    xex = b"XEX2-HELLO-BO1"
    xexp = b"XEXP-TU11"

    index = {
        "version": 1,
        "game": "bo1",
        "chunk_bytes": 16,
        "areas": {
            "game": {
                "files": [
                    {
                        "path": "default.xex",
                        "size": len(xex),
                        "sha256": hashlib.sha256(xex).hexdigest(),
                        "member": "game/default.xex",
                    },
                    {
                        "path": "images.pak",
                        "size": len(full_images),
                        "sha256": hashlib.sha256(full_images).hexdigest(),
                        "chunk_bytes": 16,
                        "chunks": [
                            {"path": "_chunks/game/images.pak.c0000", "size": len(chunk0), "sha256": hashlib.sha256(chunk0).hexdigest()},
                            {"path": "_chunks/game/images.pak.c0001", "size": len(chunk1), "sha256": hashlib.sha256(chunk1).hexdigest()},
                            {"path": "_chunks/game/images.pak.c0002", "size": len(chunk2), "sha256": hashlib.sha256(chunk2).hexdigest()},
                        ],
                    },
                    {
                        "path": "zombie_theater.ff",
                        "size": len(chunk0),
                        "sha256": hashlib.sha256(chunk0).hexdigest(),
                        "member": "game/zombie_theater.ff",
                    },
                ],
            },
            "update": {
                "files": [
                    {
                        "path": "default.xexp",
                        "size": len(xexp),
                        "sha256": hashlib.sha256(xexp).hexdigest(),
                        "member": "update/default.xexp",
                    }
                ],
            },
        },
    }
    lib_files = {
        INDEX_MEMBER_PATH: json.dumps(index).encode("utf-8"),
        "game/default.xex": xex,
        "game/zombie_theater.ff": chunk0,
        "_chunks/game/images.pak.c0000": chunk0,
        "_chunks/game/images.pak.c0001": chunk1,
        "_chunks/game/images.pak.c0002": chunk2,
        "update/default.xexp": xexp,
    }
    libs = [
        {"id": "lib-alice", "owner_user_id": "alice", "app": "arcade", "label": "bo1-360", "published_at": "2026-12-21T00:00:00Z"},
    ]
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, {"lib-alice": lib_files})
    client = _make_client(store, user_id="alice")

    tok = client.post("/arcade/bo1/fridge/token").json()["token"]
    hdr = {"X-Cozy-Fridge-Token": tok}

    # Manifest lists logical files (not raw chunks)
    manifest = client.get("/arcade/bo1/fridge/game/manifest.json", headers=hdr)
    assert manifest.status_code == 200
    names = [f["path"] for f in manifest.json()["files"]]
    assert names == ["default.xex", "images.pak", "zombie_theater.ff"]

    # Range inside chunk 1 ONLY (bytes 20..27) must open ONLY c0001 (never c0000 or c0002!)
    store.opened_calls.clear()
    r1 = client.get("/arcade/bo1/fridge/game/images.pak", headers={**hdr, "Range": "bytes=20-27"})
    assert r1.status_code == 206
    assert r1.content == full_images[20:28]
    assert r1.headers["content-range"] == f"bytes 20-27/{len(full_images)}"
    assert r1.headers["cross-origin-resource-policy"] == "cross-origin"
    data_opens = [paths for _, paths in store.opened_calls if paths != [INDEX_MEMBER_PATH]]
    assert data_opens == [["_chunks/game/images.pak.c0001"]]

    # Cross-chunk Range spanning chunk 1 -> chunk 2 (bytes 28..35) streams seamlessly across both
    store.opened_calls.clear()
    r2 = client.get("/arcade/bo1/fridge/game/images.pak", headers={**hdr, "Range": "bytes=28-35"})
    assert r2.status_code == 206
    assert r2.content == full_images[28:36]
    data_opens = [paths for _, paths in store.opened_calls if paths != [INDEX_MEMBER_PATH]]
    assert data_opens == [["_chunks/game/images.pak.c0002"]]

    # Pre-warm queues Kino + core + TU11 update
    warm = client.post("/arcade/bo1/fridge/warm", headers=hdr, json={"mode": "zm", "map": "zombie_theater"})
    assert warm.status_code == 200
    warm_states = warm.json()["states"]
    assert "game/default.xex" in warm_states
    assert "game/zombie_theater.ff" in warm_states
    assert "update/default.xexp" in warm_states

    # Strict owner-only isolation: bob cannot access alice's bo1-360 library
    bob_tok = issue_bo1_fridge_token("bob")["token"]
    r_bob = client.get("/arcade/bo1/fridge/game/manifest.json", headers={"X-Cozy-Fridge-Token": bob_tok})
    assert r_bob.status_code == 404


def test_bo1_fridge_split_game_and_tu11_libraries(monkeypatch, tmp_path):
    xex = b"XEX2-DISC"
    xexp = b"XEXP-TU11-PATCH"
    game_idx = {
        "version": 1,
        "game": "bo1",
        "chunk_bytes": 8 << 20,
        "areas": {
            "game": {
                "files": [
                    {"path": "default.xex", "size": len(xex), "sha256": hashlib.sha256(xex).hexdigest(), "member": "game/default.xex"}
                ],
            }
        },
    }
    tu11_idx = {
        "version": 1,
        "game": "bo1",
        "chunk_bytes": 8 << 20,
        "areas": {
            "update": {
                "files": [
                    {"path": "default.xexp", "size": len(xexp), "sha256": hashlib.sha256(xexp).hexdigest(), "member": "update/default.xexp"}
                ],
            }
        },
    }
    libs = [
        {"id": "lib-game", "owner_user_id": "alice", "app": "arcade", "label": "bo1-game", "published_at": "2026-12-21T01:00:00Z"},
        {"id": "lib-tu11", "owner_user_id": "alice", "app": "arcade", "label": "bo1-tu11", "published_at": "2026-12-21T02:00:00Z"},
    ]
    files_by_lib = {
        "lib-game": {INDEX_MEMBER_PATH: json.dumps(game_idx).encode(), "game/default.xex": xex},
        "lib-tu11": {INDEX_MEMBER_PATH: json.dumps(tu11_idx).encode(), "update/default.xexp": xexp},
    }
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, files_by_lib)
    client = _make_client(store, user_id="alice")
    hdr = {"X-Cozy-Fridge-Token": client.post("/arcade/bo1/fridge/token").json()["token"]}

    assert client.get("/arcade/bo1/fridge/game/default.xex", headers=hdr).content == xex
    assert client.get("/arcade/bo1/fridge/update/default.xexp", headers=hdr).content == xexp
    status = client.get("/arcade/bo1/fridge/status", headers=hdr).json()
    assert status["ready"] is True
    assert {lib["label"] for lib in status["libraries"]} == {"bo1-game", "bo1-tu11"}


def test_bo1_hosted_web_shell_headers_assets_and_default_client_url(monkeypatch, tmp_path):
    monkeypatch.delenv("BO1_CLIENT_URL", raising=False)
    monkeypatch.delenv("BO1_ZM_CLIENT_URL", raising=False)
    monkeypatch.delenv("BO1_MP_CLIENT_URL", raising=False)

    js_stub = b"console.log('owner-bo1zm-stub');"
    wasm_stub = b"\x00asm\x01\x00\x00\x00"
    bin_idx = {
        "version": 1,
        "game": "bo1",
        "chunk_bytes": 8 << 20,
        "areas": {
            "bin": {
                "files": [
                    {"path": "web/bo1zm.js", "size": len(js_stub), "sha256": hashlib.sha256(js_stub).hexdigest(), "member": "bin/web/bo1zm.js"},
                    {"path": "web/bo1zm.wasm", "size": len(wasm_stub), "sha256": hashlib.sha256(wasm_stub).hexdigest(), "member": "bin/web/bo1zm.wasm"},
                ],
            }
        },
    }
    libs = [
        {"id": "lib-bin", "owner_user_id": "alice", "app": "arcade", "label": "bo1-web", "published_at": "2026-12-21T03:00:00Z"},
    ]
    files_by_lib = {
        "lib-bin": {
            INDEX_MEMBER_PATH: json.dumps(bin_idx).encode(),
            "bin/web/bo1zm.js": js_stub,
            "bin/web/bo1zm.wasm": wasm_stub,
        }
    }
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, files_by_lib)
    client = _make_client(store, user_id="alice")

    # 1. Default /arcade/bo1/meta client_url falls back to /arcade/bo1/web/ when env vars are unset
    meta = client.get("/arcade/bo1/meta").json()
    assert meta["client_url"] == "/arcade/bo1/web/"
    assert meta["client_urls"] == {"zm": "/arcade/bo1/web/", "mp": "/arcade/bo1/web/"}

    # 2. Bare /arcade/bo1/web redirects cleanly to /arcade/bo1/web/ preserving query params
    redir = client.get("/arcade/bo1/web?mode=zm&room=zm-123456", follow_redirects=False)
    assert redir.status_code == 307
    assert redir.headers["location"] == "/arcade/bo1/web/?mode=zm&room=zm-123456"

    # 3. Hosted WebGPU shell returns strict COOP/COEP headers and zero copyrighted game bytes
    shell = client.get("/arcade/bo1/web/")
    assert shell.status_code == 200
    assert shell.headers["content-type"].startswith("text/html")
    assert shell.headers["cross-origin-opener-policy"] == "same-origin"
    assert shell.headers["cross-origin-embedder-policy"] == "require-corp"
    assert shell.headers["cross-origin-resource-policy"] == "same-origin"
    assert shell.headers["x-content-type-options"] == "nosniff"
    body = shell.text
    assert "/arcade/bo1/fridge/bin/web/" in body
    assert "X-Cozy-Fridge-Token" in body
    assert "bo1zm" in body and "bo1mp" in body
    assert b"XEX2" not in shell.content and b"IWffu100" not in shell.content

    # 4. Allowlisted helper modules serve cleanly with COOP/COEP + JS MIME; unknown assets 404
    for asset in (
        "after.mjs", "after-look.mjs", "board.mjs", "guest.mjs", "keep.mjs", "match.mjs", "pad-menu.mjs", "parts.mjs",
        "perf.mjs", "progress.mjs", "zombies.mjs", "zombies-options.mjs", "controls.mjs",
    ):
        res = client.get(f"/arcade/bo1/web/{asset}")
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("text/javascript")
        assert res.headers["cross-origin-opener-policy"] == "same-origin"
        assert res.headers["cross-origin-embedder-policy"] == "require-corp"
    for asset in ("archivo-narrow.woff2", "quantico.woff2"):
        res = client.get(f"/arcade/bo1/web/{asset}")
        assert (res.status_code, res.headers["content-type"], res.content[:4]) == (200, "font/woff2", b"wOF2")
    plan_res = client.get("/arcade/bo1/web/file_plan.json")
    assert plan_res.status_code == 200
    assert plan_res.headers["content-type"].startswith("application/json")
    assert "mp_nuked" in plan_res.json()["maps"]
    assert client.get("/arcade/bo1/web/bo1zm.wasm").status_code == 404
    assert client.get("/arcade/bo1/web/secret.txt").status_code == 404
    assert client.get("/arcade/bo1/web/xiso_browser.mjs").status_code == 404

    # 5. Owner's private bin/web/bo1zm.{js,wasm} streams from Fridge with proper JS / WASM Content-Types
    hdr = {"X-Cozy-Fridge-Token": client.post("/arcade/bo1/fridge/token").json()["token"]}
    js_res = client.get("/arcade/bo1/fridge/bin/web/bo1zm.js", headers=hdr)
    assert js_res.status_code == 200
    assert js_res.headers["content-type"].startswith("text/javascript")
    assert js_res.content == js_stub
    wasm_res = client.get("/arcade/bo1/fridge/bin/web/bo1zm.wasm", headers=hdr)
    assert wasm_res.status_code == 200
    assert wasm_res.headers["content-type"] == "application/wasm"
    assert wasm_res.content == wasm_stub


def _single_file_library(monkeypatch, tmp_path, payload: bytes):
    index = {"version": 1, "game": "bo1", "areas": {"game": {"files": [
        {"path": "a.ff", "size": len(payload), "sha256": hashlib.sha256(payload).hexdigest(), "member": "game/a.ff"},
    ]}}}
    libs = [{"id": "lib-one", "owner_user_id": "alice", "app": "arcade", "label": "bo1-game", "published_at": "2026-12-21T00:00:00Z"}]
    files = {INDEX_MEMBER_PATH: json.dumps(index).encode(), "game/a.ff": payload}
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, {"lib-one": files})
    return store, _make_client(store), {"X-Cozy-Fridge-Token": issue_bo1_fridge_token("alice")["token"]}


def test_streaming_a_file_in_ranges_looks_the_library_up_once(monkeypatch, tmp_path):
    payload = bytes(range(200))
    store, client, headers = _single_file_library(monkeypatch, tmp_path, payload)
    lookups = []
    library = store.library
    monkeypatch.setattr(store, "library", lambda *args: lookups.append(args) or library(*args))

    parts = [
        client.get("/arcade/bo1/fridge/game/a.ff", headers={**headers, "Range": f"bytes={start}-{start + 9}"}).content
        for start in range(0, len(payload), 10)
    ]

    assert b"".join(parts) == payload
    assert len(lookups) == 1
    assert store.opened_calls == [("lib-one", [INDEX_MEMBER_PATH]), ("lib-one", ["game/a.ff"])]
    assert store.usage_bytes == len(payload)


def _as(user_id: str) -> dict[str, str]:
    return {"X-Cozy-Fridge-Token": issue_bo1_fridge_token(user_id)["token"]}


def _refused(client: TestClient, headers: dict[str, str]) -> bool:
    status = client.get("/arcade/bo1/fridge/status", headers=headers).json()
    answers = [
        client.get("/arcade/bo1/fridge/game/manifest.json", headers=headers),
        client.get("/arcade/bo1/fridge/game/a.ff", headers=headers),
        client.post("/arcade/bo1/fridge/warm", headers=headers, json={"mode": "zm"}),
    ]
    return status.get("reason") == "no_bo1_library" and all(answer.status_code == 404 for answer in answers)


def test_a_test_account_plays_from_its_owners_library(monkeypatch, tmp_path):
    store, client, _headers = _single_file_library(monkeypatch, tmp_path, b"payload")
    store.test_accounts["player-1"] = "alice"
    cached_for = []
    put = fridge_routes._hot_cache_put
    monkeypatch.setattr(fridge_routes, "_hot_cache_put", lambda f, owner, *rest: cached_for.append(owner) or put(f, owner, *rest))

    assert client.get("/arcade/bo1/fridge/status", headers=_as("player-1")).json()["ready"] is True
    assert client.post("/arcade/bo1/fridge/warm", headers=_as("player-1"), json={"mode": "zm"}).status_code == 200
    assert client.get("/arcade/bo1/fridge/game/a.ff", headers=_as("player-1")).content == b"payload"
    opened = len(store.opened_calls)
    assert client.get("/arcade/bo1/fridge/game/a.ff", headers=_as("player-1")).content == b"payload"
    assert len(store.opened_calls) == opened
    assert cached_for == ["alice"]
    assert store.usage_owners == {"alice"}


def test_a_library_shared_with_a_normal_member_stays_hidden(monkeypatch, tmp_path):
    store, client, _headers = _single_file_library(monkeypatch, tmp_path, b"payload")
    store.test_accounts["player-1"] = "alice"

    assert _refused(client, _as("bob"))
    assert store.opened_calls == []


def test_a_revoked_test_account_loses_its_owners_library(monkeypatch, tmp_path):
    store, client, _headers = _single_file_library(monkeypatch, tmp_path, b"payload")
    store.test_accounts["player-1"] = "alice"
    assert client.get("/arcade/bo1/fridge/status", headers=_as("player-1")).json()["ready"] is True
    del store.test_accounts["player-1"]

    assert _refused(client, _as("player-1"))


def test_a_test_account_never_sees_what_others_share(monkeypatch, tmp_path):
    store, client, _headers = _single_file_library(monkeypatch, tmp_path, b"payload")
    store.test_accounts["player-1"] = "carol"

    assert _refused(client, _as("player-1"))
    assert store.opened_calls == []


@pytest.mark.parametrize("path", ["status", "game/manifest.json", "game/a.ff"])
def test_a_failed_store_call_asks_the_browser_to_retry(monkeypatch, tmp_path, path):
    store, client, headers = _single_file_library(monkeypatch, tmp_path, b"payload")

    def disconnect(*args):
        raise httpx.RemoteProtocolError("Server disconnected")

    monkeypatch.setattr(store, "library", disconnect)
    response = client.get(f"/arcade/bo1/fridge/{path}", headers=headers)

    assert response.status_code == 503
    assert response.headers["retry-after"] == "5"


def test_a_signed_in_member_reads_status_without_a_fridge_token(monkeypatch, tmp_path):
    user_id = "11111111-1111-4111-8111-111111111111"
    store, client, _headers = _single_file_library(monkeypatch, tmp_path, b"payload")
    library = store.library
    monkeypatch.setattr(store, "library", lambda _owner, app: library("alice", app))
    client.app.state.supabase_jwt = JWT.verifier()

    signed_out = client.get("/arcade/bo1/fridge/status")
    signed_in = client.get("/arcade/bo1/fridge/status", headers=JWT.auth_header(user_id))

    assert signed_out.status_code == 401
    assert signed_in.status_code == 200


@pytest.mark.parametrize(("base_url", "http", "ws"), [
    ("http://api.cozycommons.dev", "https://api.cozycommons.dev", "wss://api.cozycommons.dev"),
    ("http://127.0.0.1:8000", "http://127.0.0.1:8000", "ws://127.0.0.1:8000"),
])
def test_room_links_use_the_scheme_the_browser_sees(monkeypatch, tmp_path, base_url, http, ws):
    _store_, client, _headers = _single_file_library(monkeypatch, tmp_path, b"payload")
    client.base_url = base_url
    code = client.post("/arcade/bo1/rooms", json={}).json()["code"]

    room = client.get(f"/arcade/bo1/rooms/{code}").json()

    assert room["fridge"]["game_url"] == f"{http}/arcade/bo1/fridge/game/"
    assert room["relay"]["url"].startswith(f"{ws}/arcade/bo1/relay/{code}")


def test_game_files_stay_on_the_commons_api_when_a_player_origin_is_set(monkeypatch, tmp_path):
    _store_, client, _headers = _single_file_library(monkeypatch, tmp_path, b"payload")
    client.base_url = "http://api.example.test"
    monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", "https://play.example.test")
    code = client.post("/arcade/bo1/rooms", json={}).json()["code"]

    room = client.get(f"/arcade/bo1/rooms/{code}").json()

    assert room["fridge"]["game_url"] == "https://api.example.test/arcade/bo1/fridge/game/"
    assert room["relay"]["url"].startswith(f"wss://play.example.test/arcade/bo1/relay/{code}")


def test_warming_goes_on_past_a_library_that_cannot_be_read(monkeypatch, tmp_path):
    index = {
        "version": 1, "game": "bo1", "chunk_bytes": 8 << 20,
        "areas": {"game": {"files": [{"path": "default.xex", "size": 1, "sha256": "0" * 64, "member": "game/default.xex"}]}},
    }
    libs = [
        {"id": "lib-game", "owner_user_id": "alice", "app": "arcade", "label": "bo1-game", "published_at": "2026-12-21T01:00:00Z"},
        {"id": "lib-broken", "owner_user_id": "alice", "app": "arcade", "label": "bo1-web", "published_at": "2026-12-21T02:00:00Z"},
    ]
    files = {"lib-game": {INDEX_MEMBER_PATH: json.dumps(index).encode(), "game/default.xex": b"x"}}
    client = _make_client(_setup_fake_fridge(monkeypatch, tmp_path, libs, files), user_id="alice")
    headers = {"X-Cozy-Fridge-Token": client.post("/arcade/bo1/fridge/token").json()["token"]}

    warm = client.post("/arcade/bo1/fridge/warm", headers=headers, json={"mode": "zm", "map": "zombie_theater"})
    assert warm.status_code == 200 and "game/default.xex" in warm.json()["states"]

    files.clear()
    assert client.post("/arcade/bo1/fridge/warm", headers=headers, json={"mode": "zm", "map": "zombie_theater"}).status_code >= 400


def test_warming_kino_queues_the_image_blocks_it_reads():
    images = {"path": "images.pak", "chunks": [{"path": f"images.c{i}"} for i in range(280)]}
    index = {"areas": {"game": {"files": [images, {"path": "zombie_theater_load.bik", "member": "load.bik"}]}}}

    kino = _warm_members_for_map(index, "zm", "zombie_theater")
    unmeasured = _warm_members_for_map(index, "zm", "zombie_moon")

    assert {"load.bik", "images.c0", "images.c28", "images.c276"} <= set(kino)
    assert len(kino) == len(set(kino)) < 160
    assert unmeasured == [INDEX_MEMBER_PATH, "images.c0", "images.c17"]


def test_warming_zombies_skips_campaign_common_and_covers_five_and_dead_ops():
    images = {"path": "images.pak", "chunks": [{"path": f"images.c{i}"} for i in range(285)]}
    snd_en = {"path": "snd.english.pak", "chunks": [{"path": f"snden.c{i}"} for i in range(60)]}
    snd_all = {"path": "snd.all.pak", "chunks": [{"path": f"sndall.c{i}"} for i in range(90)]}
    index = {"areas": {"game": {"files": [
        images,
        snd_en,
        snd_all,
        {"path": "common.ff", "member": "game/common.ff"},
        {"path": "common_zombie.ff", "member": "game/common_zombie.ff"},
        {"path": "frontend.ff", "member": "game/frontend.ff"},
        {"path": "zombie_pentagon.ff", "member": "game/zombie_pentagon.ff"},
        {"path": "zombietron.ff", "member": "game/zombietron.ff"},
    ]}}}

    five = _warm_members_for_map(index, "zm", "zombie_pentagon")
    doa = _warm_members_for_map(index, "zm", "zombietron")

    assert "game/common.ff" not in five
    assert "game/common.ff" not in doa
    assert "game/common_zombie.ff" in five
    assert "game/common_zombie.ff" not in doa
    assert five.index("game/zombie_pentagon.ff") < five.index("game/frontend.ff")
    assert {"snden.c34", "sndall.c7", "images.c273"} <= set(five)
    assert {"snden.c0", "sndall.c75", "images.c279"} <= set(doa)
    assert len(five) == len(set(five))
    assert len(doa) == len(set(doa))


def test_warming_keeps_the_last_picture_block_of_the_longest_lists():
    # The real library, split into 8 MB blocks, asks for 70 members besides the pictures of Five and 62 for Dead Ops.
    images = {"path": "images.pak", "chunks": [{"path": f"images.c{i}"} for i in range(280)]}
    update = [{"path": f"u{i}", "member": f"update/{i}"} for i in range(69)]
    index = {"areas": {"game": {"files": [images]}, "update": {"files": update}}}

    assert "images.c273" in _warm_members_for_map(index, "zm", "zombie_pentagon")
    assert "images.c279" in _warm_members_for_map(index, "zm", "zombietron")


def test_warming_mp_uses_shared_file_plan_for_all_map_chunks():
    images = {"path": "images.pak", "chunks": [{"path": f"images.c{i}"} for i in range(240)]}
    images_low = {"path": "images_low.pak", "chunks": [{"path": f"low.c{i}"} for i in range(10)]}
    snd_en = {"path": "snd.english.pak", "chunks": [{"path": f"snden.c{i}"} for i in range(25)]}
    snd_all = {"path": "snd.all.pak", "chunks": [{"path": f"sndall.c{i}"} for i in range(90)]}
    index = {"areas": {"game": {"files": [
        images,
        images_low,
        snd_en,
        snd_all,
        {"path": "default_mp.xex", "member": "game/default_mp.xex"},
        {"path": "snd_dev.english.pak", "member": "game/snd_dev.english.pak"},
        {"path": "snd_dev.all.pak", "member": "game/snd_dev.all.pak"},
        {"path": "mp_nuked.ff", "member": "game/mp_nuked.ff"},
        {"path": "mp_radiation.ff", "member": "game/mp_radiation.ff"},
    ]}}}

    nuked = _warm_members_for_map(index, "mp", "mp_nuked")
    radiation = _warm_members_for_map(index, "mp", "mp_radiation")
    custom = _warm_members_for_map(index, "mp", "mp_custom")

    assert {"game/default_mp.xex", "game/snd_dev.english.pak", "game/snd_dev.all.pak", "game/mp_nuked.ff"} <= set(nuked)
    assert {"low.c7", "snden.c7", "sndall.c81", "images.c225"} <= set(nuked)
    assert {"low.c7", "snden.c17", "sndall.c84", "images.c227"} <= set(radiation)
    # Real MP warming closes the 56-98 missing chunk gap over the old 2-chunk images_low-only warm.
    assert len([m for m in nuked if m.startswith(("low.", "snden.", "sndall.", "images."))]) >= 58
    assert len([m for m in radiation if m.startswith(("low.", "snden.", "sndall.", "images."))]) >= 95
    assert {"low.c6", "snden.c0", "sndall.c77", "images.c31"} <= set(custom)
    assert len(nuked) == len(set(nuked))
    assert len(radiation) == len(set(radiation))


def test_bo1_fridge_warm_honors_top_level_chunk_bytes_when_file_chunk_bytes_omitted(monkeypatch, tmp_path):
    index = {
        "version": 1,
        "game": "bo1",
        "chunk_bytes": 16 << 20,
        "areas": {
            "game": {
                "files": [
                    {
                        "path": "images_low.pak",
                        "size": 8 * (16 << 20),
                        "sha256": "a" * 64,
                        "chunks": [{"path": f"game/low.c{i}"} for i in range(8)],
                    },
                ],
            },
        },
    }
    libs = [
        {"id": "lib-16m", "owner_user_id": "alice", "app": "arcade", "label": "bo1-game", "published_at": "2026-12-21T01:00:00Z"},
    ]
    files = {
        "lib-16m": {
            INDEX_MEMBER_PATH: json.dumps(index).encode(),
            **{f"game/low.c{i}": b"x" for i in range(8)},
        },
    }
    client = _make_client(_setup_fake_fridge(monkeypatch, tmp_path, libs, files), user_id="alice")
    headers = {"X-Cozy-Fridge-Token": client.post("/arcade/bo1/fridge/token").json()["token"]}

    warm = client.post("/arcade/bo1/fridge/warm", headers=headers, json={"mode": "mp", "map": "mp_custom"})
    assert warm.status_code == 200
    warmed = set(warm.json()["states"])
    # default_parts[0] max part index is 55 (55 MiB): with 16 MiB chunks -> chunk 3, NOT chunk 6 (8 MiB fallback).
    assert {"game/low.c0", "game/low.c1", "game/low.c2", "game/low.c3"} <= warmed
    assert "game/low.c6" not in warmed


def _program_library(monkeypatch, tmp_path):
    builds = {
        f"lib-{name}": {
            **{f"web/bo1{mode}.{kind}": f"{name} {mode} {kind}".encode() * 40 for mode in ("mp", "zm") for kind in ("js", "wasm")},
            "web/shader-pack.bin.gz": b"pack",
            "win/bo1mp.exe": b"exe",
        }
        for name in ("v7", "v8")
    }
    contents = {}
    for lib_id, files in builds.items():
        listed = [
            {"path": path, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "member": f"bin/{path}"}
            for path, data in files.items()
        ]
        index = {"version": 1, "game": "bo1", "areas": {"bin": {"files": listed}}}
        contents[lib_id] = {INDEX_MEMBER_PATH: json.dumps(index).encode(), **{f"bin/{path}": data for path, data in files.items()}}
    libs = [{"id": "lib-v7", "owner_user_id": "alice", "app": "arcade", "label": "bo1-web", "published_at": "2026-12-21T00:00:00Z"}]
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, contents)
    client = _make_client(store)

    def publish(name):
        libs[0]["id"] = f"lib-{name}"
        client.app.state.bo1_area_sources = None

    return store, client, builds, publish


def _program(client, path, etag=None, token=None, **extra):
    token = token or issue_bo1_fridge_token("alice")["token"]
    known = {"If-None-Match": etag} if etag else {}
    return client.get(f"/arcade/bo1/fridge/bin/{path}", headers={"X-Cozy-Fridge-Token": token, **known, **extra})


@pytest.mark.parametrize("path", ["web/bo1mp.wasm", "web/bo1mp.js", "web/bo1zm.wasm", "web/bo1zm.js"])
def test_the_browser_keeps_the_program_and_asks_before_each_use(monkeypatch, tmp_path, path):
    store, client, builds, _ = _program_library(monkeypatch, tmp_path)
    first = _program(client, path)
    sent = store.usage_bytes
    second = _program(client, path, first.headers["etag"])

    assert (first.status_code, first.content) == (200, builds["lib-v7"][path])
    assert first.headers["cache-control"] == "private, no-cache"
    assert (second.status_code, second.content) == (304, b"")
    assert (second.headers["etag"], second.headers["cache-control"]) == (first.headers["etag"], "private, no-cache")
    assert store.usage_bytes == sent


def test_an_update_and_a_rollback_never_mix_two_builds(monkeypatch, tmp_path):
    _, client, builds, publish = _program_library(monkeypatch, tmp_path)
    kept = {}
    statuses = []
    for name in ("v7", "v8", "v8", "v7"):
        publish(name)
        for path in ("web/bo1mp.js", "web/bo1mp.wasm"):
            reply = _program(client, path, kept[path][0] if path in kept else None)
            statuses.append(reply.status_code)
            if reply.status_code == 200:
                kept[path] = (reply.headers["etag"], reply.content)
        assert {path: body for path, (_, body) in kept.items()} == {path: builds[f"lib-{name}"][path] for path in kept}
    assert statuses == [200, 200, 200, 200, 304, 304, 200, 200]


def test_a_bad_token_never_learns_that_its_copy_is_current(monkeypatch, tmp_path):
    _, client, _, _ = _program_library(monkeypatch, tmp_path)
    etag = _program(client, "web/bo1mp.wasm").headers["etag"]
    expired = issue_bo1_fridge_token("alice")["token"]
    late = time.time() + BO1_FRIDGE_TOKEN_MAX_TTL_SECONDS + 1

    assert _program(client, "web/bo1mp.wasm", etag, token="bo1f.not-a-token").status_code == 401
    assert _program(client, "web/bo1mp.wasm", "*", token="bo1f.not-a-token").status_code == 401
    monkeypatch.setattr("arcade.bo1_fridge.time.time", lambda: late)
    assert _program(client, "web/bo1mp.wasm", etag, token=expired).status_code == 401


def test_ranges_and_everything_but_the_program_are_not_kept(monkeypatch, tmp_path):
    _, client, builds, _ = _program_library(monkeypatch, tmp_path)
    program = builds["lib-v7"]["web/bo1mp.wasm"]
    etag = _program(client, "web/bo1mp.wasm").headers["etag"]
    part = _program(client, "web/bo1mp.wasm", etag, Range="bytes=5-24")

    assert (part.status_code, part.content) == (206, program[5:25])
    assert part.headers["content-range"] == f"bytes 5-24/{len(program)}"
    assert part.headers["cache-control"] == "private, no-store"
    for path, status in {"web/shader-pack.bin.gz": 200, "win/bo1mp.exe": 200, "manifest.json": 200, "web/missing.wasm": 404}.items():
        known = _program(client, path).headers.get("etag", "*")
        again = _program(client, path, known)
        assert (again.status_code, again.headers["cache-control"]) == (status, "private, no-store")
    token = client.post("/arcade/bo1/fridge/token")
    ready = client.get("/arcade/bo1/fridge/status", headers={"X-Cozy-Fridge-Token": token.json()["token"]})
    assert {token.headers["cache-control"], ready.headers["cache-control"]} == {"private, no-store"}


def test_bo1_file_page_is_framed_by_commons_only(monkeypatch, tmp_path):
    monkeypatch.setenv("CORS_EXTRA_ORIGINS", "https://commons.example.test")
    reply = _make_client(_setup_fake_fridge(monkeypatch, tmp_path, [], {})).get("/arcade/bo1/web/keep")
    assert reply.status_code == 200
    policy = dict(part.strip().split(" ", 1) for part in reply.headers["content-security-policy"].split(";"))
    assert policy["frame-ancestors"].split()[-1] == "https://commons.example.test"
    assert "*" not in policy["frame-ancestors"]
    assert (policy["default-src"], policy["script-src"], policy["connect-src"]) == ("'none'", "'self'", "'self'")


def test_a_cold_index_and_file_wait_without_a_worker_thread(monkeypatch, tmp_path):
    payload = b"payload" * 10
    wait_for = fridge_routes.wait_for
    store, client, headers = _single_file_library(monkeypatch, tmp_path, payload)
    monkeypatch.setattr(fridge_routes, "wait_for", wait_for)
    monkeypatch.setattr(fridge_routes, "waiters", fridge_routes.Waiters(64, 16))
    open_members = fridge_routes.open_members
    landed = set()

    def open_cold(*args, **kwargs):
        rows = open_members(*args, **kwargs)
        for row in rows:
            if row["item_id"] not in landed:
                row.update(state="queued", bytes_ready=0)
        return rows

    monkeypatch.setattr(fridge_routes, "open_members", open_cold)
    index_id, file_id = (fridge_cache.item_id("lib-one", path) for path in (INDEX_MEMBER_PATH, "game/a.ff"))

    async def play():
        threads = anyio.to_thread.current_default_thread_limiter()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(client.app), base_url="http://testserver") as browser:
            reads = [asyncio.create_task(browser.get("/arcade/bo1/fridge/game/a.ff", headers=headers)) for _ in range(12)]
            for item_id in (index_id, file_id):
                async with asyncio.timeout(5):
                    while not (len(bytes_landed._listeners.get(item_id, ())) == 12 and threads.borrowed_tokens == 0):
                        await asyncio.sleep(0.01)
                landed.add(item_id)
                store.rows[item_id].update(state="hot", bytes_ready=store.rows[item_id]["size"])
                bytes_landed.ring(item_id)
            return await asyncio.gather(*reads)

    replies = asyncio.run(play())
    assert [(reply.status_code, reply.content) for reply in replies] == [(200, payload)] * 12
    assert not fridge_routes.waiters.held


def test_an_index_that_stays_cold_asks_the_browser_to_retry(monkeypatch, tmp_path):
    wait_for = fridge_routes.wait_for
    store, client, headers = _single_file_library(monkeypatch, tmp_path, b"payload")
    monkeypatch.setattr(fridge_routes, "wait_for", wait_for)
    monkeypatch.setattr(fridge_routes, "WAIT_SECONDS", 0.05)
    open_members = fridge_routes.open_members

    def open_cold(*args, **kwargs):
        rows = open_members(*args, **kwargs)
        for row in rows:
            row.update(state="queued", bytes_ready=0)
        return rows

    monkeypatch.setattr(fridge_routes, "open_members", open_cold)
    reply = client.get("/arcade/bo1/fridge/game/a.ff", headers=headers)
    assert (reply.status_code, reply.json(), reply.headers["retry-after"]) == (503, {"error": {"code": "thawing"}}, "5")


def test_bo1_fridge_streams_first_ready_slice_before_later_cold_slice_finishes(monkeypatch, tmp_path):
    chunk0 = b"0000111122223333"
    chunk1 = b"AAAABBBBCCCCDDDD"
    index = {
        "version": 1,
        "game": "bo1",
        "chunk_bytes": 16,
        "areas": {
            "game": {
                "files": [
                    {
                        "path": "images.pak",
                        "size": len(chunk0) + len(chunk1),
                        "sha256": hashlib.sha256(chunk0 + chunk1).hexdigest(),
                        "chunk_bytes": 16,
                        "chunks": [
                            {"path": "_chunks/game/images.pak.c0000", "size": len(chunk0), "sha256": hashlib.sha256(chunk0).hexdigest()},
                            {"path": "_chunks/game/images.pak.c0001", "size": len(chunk1), "sha256": hashlib.sha256(chunk1).hexdigest()},
                        ],
                    }
                ],
            },
        },
    }
    lib_files = {
        INDEX_MEMBER_PATH: json.dumps(index).encode("utf-8"),
        "_chunks/game/images.pak.c0000": chunk0,
        "_chunks/game/images.pak.c0001": chunk1,
    }
    real_wait_for = fridge_routes.wait_for
    libs = [{"id": "lib-alice", "owner_user_id": "alice", "app": "arcade", "label": "bo1-360", "published_at": "2026-12-21T00:00:00Z"}]
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, {"lib-alice": lib_files})
    cfg = fridge_routes.cache_config(None)
    # Keep real wait_for, mark chunk0 hot on disk, and hold chunk1 cold until chunk0 is streamed!
    c0_id = fridge_cache.item_id("lib-alice", "_chunks/game/images.pak.c0000")
    c1_id = fridge_cache.item_id("lib-alice", "_chunks/game/images.pak.c0001")
    idx_id = fridge_cache.item_id("lib-alice", INDEX_MEMBER_PATH)
    for iid, data in ((idx_id, lib_files[INDEX_MEMBER_PATH]), (c0_id, chunk0)):
        p = cfg.item_path(iid)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        store.rows[iid] = {"item_id": iid, "state": "hot", "size": len(data), "bytes_ready": len(data)}

    orig_open = fridge_routes.open_members

    def open_c1_cold(*args, **kwargs):
        rows = orig_open(*args, **kwargs)
        for row in rows:
            if row.get("item_id") == c1_id:
                row.update(state="queued", bytes_ready=0)
                store.rows[c1_id] = dict(row)
        return rows

    monkeypatch.setattr(fridge_routes, "open_members", open_c1_cold)
    monkeypatch.setattr(fridge_routes, "wait_for", real_wait_for)
    client = _make_client(store, user_id="alice")
    tok = client.post("/arcade/bo1/fridge/token").json()["token"]

    async def stream_progressive():
        status = None
        received = bytearray()
        saw_chunk0_while_c1_cold = False
        body_sent = False
        done = asyncio.Event()

        async def receive():
            nonlocal body_sent
            if not body_sent:
                body_sent = True
                return {"type": "http.request", "body": b"", "more_body": False}
            await done.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            nonlocal status, saw_chunk0_while_c1_cold
            if message["type"] == "http.response.start":
                status = message["status"]
            elif message["type"] == "http.response.body":
                body = message.get("body", b"")
                if body:
                    received.extend(body)
                if not saw_chunk0_while_c1_cold and bytes(received) == chunk0:
                    assert store.rows[c1_id]["state"] == "queued"
                    saw_chunk0_while_c1_cold = True
                    # Now thaw chunk1 and ring the bell!
                    p1 = cfg.item_path(c1_id)
                    p1.parent.mkdir(parents=True, exist_ok=True)
                    p1.write_bytes(chunk1)
                    store.rows[c1_id].update(state="hot", bytes_ready=len(chunk1))
                    bytes_landed.ring(c1_id)
                if not message.get("more_body", False):
                    done.set()

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/arcade/bo1/fridge/game/images.pak",
            "raw_path": b"/arcade/bo1/fridge/game/images.pak",
            "query_string": b"",
            "headers": [
                (b"host", b"testserver"),
                (b"x-cozy-fridge-token", tok.encode()),
                (b"range", b"bytes=0-31"),
            ],
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 80),
        }
        await asyncio.wait_for(client.app(scope, receive, send), timeout=5.0)
        assert status == 206
        assert saw_chunk0_while_c1_cold is True
        return bytes(received)

    assert asyncio.run(stream_progressive()) == chunk0 + chunk1


def test_bo1_fridge_token_allows_live_test_accounts_and_rejects_revoked_anon_and_cli():
    tester_id = "22222222-2222-4222-8222-222222222222"
    anon_id = "33333333-3333-4333-8333-333333333333"
    tester_email = "crispy-mango@testers.cozycommons.invalid"
    live_users = {
        tester_id: SimpleNamespace(
            id=tester_id,
            email=tester_email,
            is_anonymous=False,
            app_metadata={"commons_test_account": True},
        ),
        anon_id: SimpleNamespace(
            id=anon_id,
            email=None,
            is_anonymous=True,
            app_metadata={},
        ),
    }
    revoked: set[str] = set()
    token_to_uid: dict[str, str] = {}

    def fake_get_user(token: str):
        uid = token_to_uid.get(token)
        if not uid or uid in revoked:
            raise AuthApiError("session not found", 401, None)
        return SimpleNamespace(user=live_users[uid])

    app = FastAPI()
    app.include_router(bo1_fridge_router, prefix="/arcade")
    app.state.supabase_jwt = JWT.verifier()
    app.state.mcp_supabase = SimpleNamespace(auth=SimpleNamespace(get_user=fake_get_user))
    client = TestClient(app)

    tester_headers = JWT.auth_header(
        tester_id,
        email=tester_email,
        app_metadata={"commons_test_account": True},
    )
    token_to_uid[tester_headers["Authorization"][7:]] = tester_id

    minted = client.post("/arcade/bo1/fridge/token", headers=tester_headers)
    assert minted.status_code == 200, minted.text
    assert minted.headers["cache-control"] == "private, no-store"
    tok = minted.json()["token"]
    assert tok.startswith("bo1f.")
    claims = verify_bo1_fridge_token(tok)
    assert claims is not None and claims["user_id"] == tester_id

    # Revoked test account session is rejected immediately with 401.
    revoked.add(tester_id)
    assert client.post("/arcade/bo1/fridge/token", headers=tester_headers).status_code == 401

    # Anonymous users (both local JWT and live auth user) are rejected with 403.
    anon_jwt_headers = JWT.auth_header(anon_id, is_anonymous=True)
    token_to_uid[anon_jwt_headers["Authorization"][7:]] = anon_id
    assert client.post("/arcade/bo1/fridge/token", headers=anon_jwt_headers).status_code == 403

    anon_live_headers = JWT.auth_header(anon_id, is_anonymous=False)
    token_to_uid[anon_live_headers["Authorization"][7:]] = anon_id
    assert client.post("/arcade/bo1/fridge/token", headers=anon_live_headers).status_code == 403

    # CLI tokens are rejected with 401.
    assert client.post("/arcade/bo1/fridge/token", headers={"Authorization": "Bearer czc_notallowed"}).status_code == 401
