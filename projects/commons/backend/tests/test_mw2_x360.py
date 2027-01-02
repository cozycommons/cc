"""Tests for Modern Warfare 2 Xbox 360 TU6 Fridge streaming, shell, rooms, and relay."""
from __future__ import annotations

from contextlib import suppress
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from arcade.bo1_fridge import issue_bo1_fridge_token
from arcade.bo1_relay import decode_frame, encode_frame
from arcade.bo1_rooms import BROADCAST_IP, issue_bo1_relay_ticket
from arcade.fridge_maps import list_fridge_maps
from arcade.mw2_fridge import (
    EXPECTED_MW2_LABELS,
    INDEX_MEMBER_PATHS,
    MAX_WARM_CHUNKS,
    MW2_FILE_PLAN,
    _INDEX_CACHE,
    _is_safe_rel_path,
    _warm_members_for_map,
    issue_mw2_fridge_token,
    router as mw2_fridge_router,
    verify_mw2_fridge_token,
)
from arcade.mw2_rooms import (
    BOT_DIFFICULTIES,
    GAMETYPES,
    MAPS,
    Mw2Relay,
    Mw2RoomHub,
    _store,
    issue_mw2_relay_ticket,
    relay_router as mw2_relay_router,
    router as mw2_rooms_router,
    verify_mw2_relay_ticket,
)
from arcade.origin import PLAYER_PATH
from commons_account.routes import current_user, current_user_live_arcade
from fridge import cache as fridge_cache
from fridge import routes as fridge_routes


class FakeFridgeStore:
    def __init__(self, cache_dir: Path, libraries: list[dict], files_by_lib: dict[str, dict[str, bytes]]):
        self.cache_dir = cache_dir
        self.libraries = libraries
        self.files_by_lib = files_by_lib
        self.opened_calls: list[tuple[str, list[str]]] = []
        self.usage_bytes = 0
        self.test_accounts: dict[str, str] = {}
        self.rows: dict[str, dict] = {}

    def library(self, owner_user_id: str, app: str) -> list[dict]:
        return [lib for lib in self.libraries if lib["app"] == app]

    def test_account_owner(self, user_id: str) -> str | None:
        return self.test_accounts.get(user_id)

    def item(self, item_id: str) -> dict | None:
        return self.rows.get(item_id)


def _setup_fake_fridge(monkeypatch, tmp_path: Path, libraries: list[dict], files_by_lib: dict[str, dict[str, bytes]]):
    cache_dir = tmp_path / "mw2-fridge-cache"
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

    async def fake_wait_for_range(fridge, iid, start, end, user_id):
        return rows[iid]

    async def fake_stream(fridge, cfg, row, start, end, user_id, on_done=None):
        data = cfg.item_path(row["item_id"]).read_bytes()
        yield data[start : end + 1]

    def fake_record_usage(_fridge, owner_id, *args, bytes_served=0, **kwargs):
        store.usage_bytes += bytes_served

    monkeypatch.setattr(fridge_routes, "cache_config", lambda req: config)
    monkeypatch.setattr(fridge_routes, "maybe_sweep", lambda f, c: None)
    monkeypatch.setattr(fridge_routes, "open_members", fake_open_members)
    monkeypatch.setattr(fridge_routes, "wait_for", fake_wait_for)
    monkeypatch.setattr(fridge_routes, "wait_for_range", fake_wait_for_range)
    monkeypatch.setattr(fridge_routes, "stream", fake_stream)
    monkeypatch.setattr(fridge_routes, "record_usage", fake_record_usage)
    return store


class Names:
    def display_name(self, user_id: str) -> str:
        return {"alice": "Ghost", "bob": "Soap", "cara": "Price", "test-acct": "TestBot"}.get(user_id, f"Soldier-{user_id}")


def _make_env(store: FakeFridgeStore | None = None, *, max_rooms: int = 8):
    _INDEX_CACHE.clear()
    hub = Mw2RoomHub(max_rooms=max_rooms)
    relay = Mw2Relay(hub)
    app = FastAPI()
    app.include_router(mw2_rooms_router, prefix="/arcade")
    app.include_router(mw2_relay_router, prefix="/arcade")
    app.include_router(mw2_fridge_router, prefix="/arcade")
    app.state.arcade_mw2_rooms = hub
    if store is not None:
        app.state.fridge_store = store
    active = {"user": SimpleNamespace(id="alice")}
    app.dependency_overrides[current_user] = lambda: active["user"]
    app.dependency_overrides[current_user_live_arcade] = lambda: active["user"]
    app.dependency_overrides[_store] = Names
    client = TestClient(app)

    def as_user(user_id: str) -> TestClient:
        active["user"] = SimpleNamespace(id=user_id)
        return client

    return SimpleNamespace(app=app, hub=hub, relay=relay, client=client, as_user=as_user)


def test_mw2_fridge_token_isolation_and_wrong_prefix_rejection():
    tok = issue_mw2_fridge_token("alice", ttl_seconds=600)
    assert tok["token"].startswith("mw2f.")
    assert tok["purpose"] == "mw2-fridge-thaw"
    claims = verify_mw2_fridge_token(tok["token"])
    assert claims is not None and claims["user_id"] == "alice"

    bo1_tok = issue_bo1_fridge_token("alice", ttl_seconds=600)["token"]
    bo1_relay = issue_bo1_relay_ticket("mp-a1b2c3", "alice")["ticket"]
    mw2_relay = issue_mw2_relay_ticket("mw2-a1b2c3", "alice")["ticket"]
    for bad in (
        bo1_tok,
        bo1_relay,
        mw2_relay,
        "wp.header.payload.signature",
        "or.123456789012345678901234.1234567890123456789012",
        "br.123456789012345678901234.1234567890123456789012",
        "wl.123456789012345678901234.1234567890123456789012",
        "mw2f.not-valid",
        None,
    ):
        assert verify_mw2_fridge_token(bad) is None

    # Relay tickets also reject wrong prefixes.
    assert verify_mw2_relay_ticket(tok["token"]) is None
    assert verify_mw2_relay_ticket(bo1_relay) is None


def test_mw2_fridge_token_mint_allows_test_accounts_and_status_filters_labels(monkeypatch, tmp_path):
    libs = [
        {"id": "lib-legacy", "app": "arcade", "label": "mw2-maps", "owner_user_id": "alice", "published_at": "2026-12-01T00:00:00Z"},
    ]
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, {})
    env = _make_env(store)

    # Unauthenticated status request is rejected with 401.
    assert env.as_user("alice").get("/arcade/mw2/fridge/status").status_code == 401

    # Test account can mint mw2f. token via current_user.
    minted = env.as_user("test-acct").post("/arcade/mw2/fridge/token", json={"ttl_seconds": 300})
    assert minted.status_code == 200
    assert minted.json()["token"].startswith("mw2f.")
    assert minted.headers["cache-control"] == "private, no-store"

    # Legacy IW4L `mw2-maps` label must NOT satisfy Xbox 360 TU6 readiness.
    alice_tok = issue_mw2_fridge_token("alice")["token"]
    st = env.client.get("/arcade/mw2/fridge/status", headers={"X-Cozy-Fridge-Token": alice_tok}).json()
    assert st["ready"] is False
    assert st["reason"] == "no_mw2_library"
    assert st["expected_labels"] == list(EXPECTED_MW2_LABELS)


def test_mw2_fridge_index_fallback_range_headers_and_path_traversal(monkeypatch, tmp_path):
    chunk0 = b"0000111122223333"
    chunk1 = b"AAAABBBBCCCCDDDD"
    chunk2 = b"WXYZ98765432"
    full_pak = chunk0 + chunk1 + chunk2
    xex = b"XEX2-MW2-TU6"
    patch_ff = b"IWff-PATCH-MP"
    wasm_bytes = b"\x00asm\x01\x00\x00\x00mw2mp"

    index = {
        "version": 1,
        "game": "mw2",
        "chunk_bytes": 16,
        "areas": {
            "game": {
                "files": [
                    {"path": "default_mp.xex", "size": len(xex), "sha256": hashlib.sha256(xex).hexdigest(), "member": "game/default_mp.xex"},
                    {"path": "mp_rust.ff", "size": len(chunk0), "sha256": hashlib.sha256(chunk0).hexdigest(), "member": "game/mp_rust.ff"},
                    {
                        "path": "imagefile1.pak",
                        "size": len(full_pak),
                        "sha256": hashlib.sha256(full_pak).hexdigest(),
                        "chunk_bytes": 16,
                        "chunks": [
                            {"path": "_chunks/game/imagefile1.pak.c0000", "size": len(chunk0), "sha256": hashlib.sha256(chunk0).hexdigest()},
                            {"path": "_chunks/game/imagefile1.pak.c0001", "size": len(chunk1), "sha256": hashlib.sha256(chunk1).hexdigest()},
                            {"path": "_chunks/game/imagefile1.pak.c0002", "size": len(chunk2), "sha256": hashlib.sha256(chunk2).hexdigest()},
                        ],
                    },
                ],
            },
            "update": {
                "files": [
                    {"path": "patch_mp.ff", "size": len(patch_ff), "sha256": hashlib.sha256(patch_ff).hexdigest(), "member": "update/patch_mp.ff"},
                ],
            },
            "bin": {
                "files": [
                    {"path": "web/mw2mp.wasm", "size": len(wasm_bytes), "sha256": hashlib.sha256(wasm_bytes).hexdigest(), "member": "bin/web/mw2mp.wasm"},
                ],
            },
        },
    }

    # Deliberately store ONLY `bo1-fridge-index.json` (produced by tools/bo1_fridge_pack.py) to test fallback!
    libs = [{"id": "lib-mw2", "app": "arcade", "label": "mw2-360", "owner_user_id": "alice", "published_at": "2026-12-30T00:00:00Z"}]
    files_by_lib = {
        "lib-mw2": {
            "bo1-fridge-index.json": json.dumps(index).encode("utf-8"),
            "game/default_mp.xex": xex,
            "game/mp_rust.ff": chunk0,
            "_chunks/game/imagefile1.pak.c0000": chunk0,
            "_chunks/game/imagefile1.pak.c0001": chunk1,
            "_chunks/game/imagefile1.pak.c0002": chunk2,
            "update/patch_mp.ff": patch_ff,
            "bin/web/mw2mp.wasm": wasm_bytes,
        }
    }
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, files_by_lib)
    env = _make_env(store)
    token = issue_mw2_fridge_token("alice")["token"]
    hdrs = {"X-Cozy-Fridge-Token": token}

    # Status reports ready.
    status = env.client.get("/arcade/mw2/fridge/status", headers=hdrs)
    assert status.status_code == 200 and status.json()["ready"] is True

    # Range request inside chunk1 ONLY opens chunk1 (not chunk0 or chunk2).
    store.opened_calls.clear()
    resp = env.client.get("/arcade/mw2/fridge/game/imagefile1.pak", headers={**hdrs, "Range": "bytes=16-23"})
    assert resp.status_code == 206
    assert resp.content == b"AAAABBBB"
    assert resp.headers["content-range"] == f"bytes 16-23/{len(full_pak)}"
    assert resp.headers["cross-origin-embedder-policy"] == "require-corp"
    assert resp.headers["cross-origin-resource-policy"] == "same-origin"
    assert resp.headers["cache-control"] == "private, no-store"
    opened_paths = [p for _, paths in store.opened_calls for p in paths]
    assert "_chunks/game/imagefile1.pak.c0001" in opened_paths
    assert "_chunks/game/imagefile1.pak.c0000" not in opened_paths
    assert "_chunks/game/imagefile1.pak.c0002" not in opened_paths

    # Path traversal & invalid areas are rejected cleanly.
    assert not _is_safe_rel_path("../update/patch_mp.ff")
    assert not _is_safe_rel_path("sub/../default_mp.xex")
    assert not _is_safe_rel_path("/etc/passwd")
    assert not _is_safe_rel_path("foo\\bar")
    assert not _is_safe_rel_path("bad\x00name")
    for bad_path in (
        "/arcade/mw2/fridge/game/%2e%2e/update/patch_mp.ff",
        "/arcade/mw2/fridge/game/sub/%2e%2e/default_mp.xex",
        "/arcade/mw2/fridge/game/..%2fdefault_mp.xex",
        "/arcade/mw2/fridge/game/foo\\bar",
        "/arcade/mw2/fridge/secrets/default_mp.xex",
    ):
        r = env.client.get(bad_path, headers=hdrs)
        assert r.status_code == 404, bad_path

    # Warm endpoint warms update/ + bin/web + core + map + default pak chunks using bo1-fridge-index.json first.
    assert INDEX_MEMBER_PATHS == ("bo1-fridge-index.json", "mw2-fridge-index.json")
    warm = env.client.post("/arcade/mw2/fridge/warm", json={"map": "mp_rust"}, headers=hdrs)
    assert warm.status_code == 200
    warm_body = warm.json()
    assert "bo1-fridge-index.json" in warm_body["states"]
    assert "game/default_mp.xex" in warm_body["states"]
    assert "game/mp_rust.ff" in warm_body["states"]
    assert "update/patch_mp.ff" in warm_body["states"]
    assert "bin/web/mw2mp.wasm" in warm_body["states"]

    # Web binary ETag 304 revalidation works.
    w1 = env.client.get("/arcade/mw2/fridge/bin/web/mw2mp.wasm", headers=hdrs)
    assert w1.status_code == 200 and w1.content == wasm_bytes
    w2 = env.client.get("/arcade/mw2/fridge/bin/web/mw2mp.wasm", headers={**hdrs, "If-None-Match": w1.headers["etag"]})
    assert w2.status_code == 304

    # Wrong token prefix is rejected with 401.
    bad_auth = env.client.get("/arcade/mw2/fridge/game/default_mp.xex", headers={"X-Cozy-Fridge-Token": issue_bo1_fridge_token("alice")["token"]})
    assert bad_auth.status_code == 401


def test_mw2_web_shell_headers_csp_and_file_plan():
    env = _make_env()
    redir = env.client.get("/arcade/mw2/web", follow_redirects=False)
    assert redir.status_code == 307
    assert redir.headers["location"] == "/arcade/mw2/web/"

    shell = env.client.get("/arcade/mw2/web/")
    assert shell.status_code == 200
    assert shell.headers["cross-origin-opener-policy"] == "same-origin"
    assert shell.headers["cross-origin-embedder-policy"] == "require-corp"
    assert shell.headers["cross-origin-resource-policy"] == "same-origin"
    assert shell.headers["cache-control"] == "private, no-store"
    assert "content-security-policy" in shell.headers
    assert "mw2mp.wasm" in shell.text
    assert "/arcade/mw2/fridge/" in shell.text
    assert "frame-ancestors 'none'" in shell.headers["content-security-policy"]
    assert "web_opfs_root=mw2mp" in shell.text
    assert "--webgpu_pipeline_map=' + resolvedMap()" in shell.text
    assert "--mw2mp_mod=bot_warfare" in shell.text
    assert "--mw2x360_bots=" in shell.text
    assert "--mw2x360_bot_names=" in shell.text
    assert "--mw2x360_loadout=" in shell.text
    for dvar in (
        "bots_main 1'",
        "bots_main_firstIsHost 1'",
        "bots_main_waitForHostTime 1'",
        "bots_main_awareness_quality ' + (bots >= 12 ? 2 : 1)",
        "bots_manage_fill ' + bots",
        "bots_manage_fill_mode 1'",
        "bots_manage_fill_kick 1'",
        "bots_loadout_reasonable 1'",
        "bots_skill ' + BOT_SKILLS[difficulty]",
    ):
        assert f"queueConsoleCommand('set {dvar});" in shell.text
    assert "if (includeSplitscreen) queueConsoleCommand('set bots_manage_add ' + bots);" in shell.text
    assert "{ mixed: 0, recruit: 1, regular: 3, hardened: 5, veteran: 7 }" in shell.text
    assert "Math.min(17, Math.trunc(Number(paramOf('bots'))) || 0)" in shell.text
    assert "_rex_mw2_set_bots" in shell.text
    assert "_rex_mw2_bot_names_char" in shell.text
    assert "_rex_mw2_loadout_char" in shell.text
    assert "set party_minplayers 1" in shell.text
    assert "set scr_game_playerwaittime 0" in shell.text
    assert "set scr_game_matchstarttime 1" in shell.text
    assert "set scr_game_graceperiod 0" in shell.text
    assert "set party_minlobbytime 1" in shell.text
    assert "set party_pregamecountdown 1" in shell.text
    assert "if (!includeSplitscreen) applyAllCustomClasses();" in shell.text
    assert "hashParams.get('classes')" in shell.text
    assert "paramOf('classes')" not in shell.text
    assert "_rex_input_set_mouse_sensitivity" in shell.text
    assert "_rex_input_set_ads_sensitivity_scale" in shell.text
    assert 'id="sensitivity"' in shell.text
    assert 'id="lowlat-fps"' in shell.text
    assert "--mw2x360_guest_vsync=false" in shell.text
    assert "--vsync=false" in shell.text
    assert "--webgpu_vsync=false" in shell.text
    assert "--webgpu_max_frames_in_flight=1" in shell.text
    assert "--webgpu_low_latency=true" in shell.text
    assert "cozy-cs-sens.mjs" in shell.text
    assert "com_errorMessage" in shell.text
    assert "splitscreen_playerCount" in shell.text
    assert "xsignin" in shell.text
    assert "window.location.replace(lobbyUrl())" in shell.text

    # Drawer closed by default on autostart=1 (only behind F9 / corner pill).
    assert '<aside id="hud" class="collapsed"' in shell.text
    assert "if (fromLobby) setDrawer(false);" in shell.text
    assert "else if (fromLobby) { setDrawer(false); start(); }" in shell.text

    # Real TU6 frontend dvar readiness gating (no premature errText===null / frame-1 fallback).
    assert "readDvar('ui_mapname')" in shell.text
    assert "readDvar('sv_running')" in shell.text
    assert "readDvar('cl_ingame')" in shell.text
    assert "uiMap !== null && clIngame === '0'" in shell.text
    assert "presented > lastPresented" not in shell.text

    # Safe menu-driven System Link host/guest launch (avoids uncaught Com_Frame longjmp from direct `map` command)
    # and never passes empty `--mw2mp_mod=` before `--mw2x360_bots=`.
    assert "driveHostIntoMatch" in shell.text
    assert "driveGuestToJoinBrowser" in shell.text
    assert "tapMenuKey" in shell.text
    assert "sv === '1' || ingame === '1'" in shell.text
    assert "queueConsoleCommand('map '" not in shell.text
    assert "args.push('--mw2mp_mod=');" not in shell.text
    assert "translateMenuKeys" in shell.text
    assert 'id="menu-keys-hint"' in shell.text

    # Live Cozy Fridge streaming progress parsing & phased splash + manual dismiss link.
    assert r"\[io\]\s+ranges:.*?\bof\s+(\d+(?:\.\d+)?)\s*MB\b" in shell.text
    assert "Downloading engine (mw2mp.wasm)" in shell.text
    assert "Streaming Modern Warfare 2 files (" in shell.text
    assert "Show game screen" in shell.text
    assert "shouldHideBootSplash" in shell.text
    assert "Arrows + Space / Enter" in shell.text

    # Engine files revalidate by ETag, and game files are prefetched into the cache that mw2mp.wasm reads.
    assert "cozy-mw2-program-v1" in shell.text
    assert "If-None-Match" in shell.text
    assert "resp.status === 304 && cached" in shell.text
    assert "cozy-bo1-fridge-v1" in shell.text
    assert "https://bo1-range-cache.local/" in shell.text
    assert "X-Total-Size" in shell.text
    assert "startMw2FilePrefetch();" in shell.text
    assert "stopMw2FilePrefetch();" in shell.text

    # Live log line and both escape links are there from the start; log text never becomes markup.
    assert 'id="splash-live-log"' in shell.text
    assert '<button type="button" id="splash-open-log" class="splash-dismiss">' in shell.text
    assert '<button type="button" id="splash-dismiss" class="splash-dismiss">' in shell.text
    assert "innerHTML" not in shell.text

    # Esc in a match opens the page's own pause menu inside #stage, and fullscreen covers every overlay of the page.
    stage = shell.text[shell.text.index('<div id="stage">') : shell.text.index('<div id="stopped"')]
    for element in (
        "paused",
        "paused-match",
        "paused-resume",
        "paused-game-menu",
        "paused-fullscreen",
        "paused-mute",
        "paused-sensitivity",
        "paused-aim",
        "paused-perf",
        "paused-lobby",
        "paused-hint",
    ):
        assert f'id="{element}"' in stage
    assert "document.documentElement.requestFullscreen()" in shell.text
    assert "stage.requestFullscreen" not in shell.text
    assert "if (hasLockedMouse && inPlayableMatch()) setPaused(true);" in shell.text

    # Every change that can swallow a key-up releases what is held, and the blur handler never sends another blur.
    assert "window.addEventListener('blur', function() { clearAllHeldInputs({ fromBlur: true }); });" in shell.text
    assert "document.addEventListener('fullscreenchange', function() { clearAllHeldInputs(); });" in shell.text
    assert "if (event.code === 'F11') clearAllHeldInputs();" in shell.text
    assert "if (clearingInputs) return;" in shell.text
    assert "window.dispatchEvent(new FocusEvent('blur'));" in shell.text

    # F9 drawer names the cause of each frame drop and exports the match as JSON.
    for element in ("fps-low", "hitch-count", "hitch-summary", "export-trace"):
        assert f'id="{element}"' in shell.text
    assert "_rex_webgpu_hitch_read(" in shell.text
    assert "'__cozyGoldenTrace'" in shell.text

    # F9 drawer shows the server tick when the engine reports it.
    for element in ("server-tick", "server-health", "server-rate", "server-frame", "server-bots"):
        assert f'id="{element}"' in shell.text
    assert "typeof Module._rex_mw2_server_stat !== 'function'" in shell.text

    # 2009 MW2 loading screen match header, 4-stage progress stepper, and rotating INTEL footer.
    assert 'id="splash-match-meta"' in shell.text
    assert "formatSplashMatchMeta" in shell.text
    assert 'id="splash-stepper"' in shell.text
    assert "1. Engine" in shell.text
    assert "2. Game Files" in shell.text
    assert "3. Match Setup" in shell.text
    assert "4. Entering Match" in shell.text
    assert "updateSplashStepper" in shell.text
    assert 'id="splash-intel"' in shell.text
    assert "SPLASH_INTEL_TIPS" in shell.text
    assert "clearInterval(splashIntelTimer)" in shell.text

    plan_resp = env.client.get("/arcade/mw2/web/file_plan.json")
    assert plan_resp.status_code == 200
    plan = plan_resp.json()
    assert set(plan["maps"].keys()) == set(MAPS.keys())
    assert len(plan["maps"]) == 16
    assert plan == MW2_FILE_PLAN


PRELOAD_CSP = (
    "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; "
    "object-src 'none'; frame-ancestors 'self' https://cozycommons.dev http://localhost:5173 http://127.0.0.1:5173 "
    "http://localhost:8080 http://127.0.0.1:8080"
)


def test_mw2_web_preload_page_headers_and_contents(monkeypatch):
    monkeypatch.delenv("CORS_EXTRA_ORIGINS", raising=False)
    page = _make_env().client.get("/arcade/mw2/web/preload?map=mp_rust")
    assert page.status_code == 200
    assert page.headers["content-type"] == "text/html; charset=utf-8"
    assert page.headers["content-security-policy"] == PRELOAD_CSP
    assert page.headers["cross-origin-resource-policy"] == "same-site"
    assert page.headers["referrer-policy"] == "no-referrer"
    assert page.headers["cache-control"] == "private, no-store"
    assert page.headers["x-content-type-options"] == "nosniff"
    for banned in ("innerHTML", "WebAssembly", "navigator.gpu", "}, '*')"):
        assert banned not in page.text


def test_mw2_web_preload_frame_ancestors_take_only_plain_origins(monkeypatch):
    good = ["https://preview.example.test", "http://localhost:4173", "http://127.0.0.1:9000"]
    bad = [
        "*", "https://*", "https://*.example.test", "http://evil.test", "http://localhost.evil.test", "https:",
        "https://x.test; script-src *", "https://x.test 'unsafe-eval'", "https://x.test/path", "javascript:alert(1)",
        "https://x.test\nSet-Cookie: a=b", "null",
    ]
    monkeypatch.setenv("CORS_EXTRA_ORIGINS", ",".join([*bad, " HTTPS://Preview.example.test/ ", *good]))
    page = _make_env().client.get("/arcade/mw2/web/preload")
    assert page.headers["content-security-policy"] == f"{PRELOAD_CSP} {' '.join(good)}"


def test_mw2_rooms_lifecycle_zero_bots_state_patch_and_permissions():
    env = _make_env()

    meta = env.as_user("alice").get("/arcade/mw2/meta").json()
    assert meta["game"] == "mw2"
    assert len(meta["maps"]) == 16
    assert [g["id"] for g in meta["gametypes"]] == list(GAMETYPES.keys())
    assert [d["id"] for d in meta["bot_difficulties"]] == list(BOT_DIFFICULTIES.keys())
    assert list(BOT_DIFFICULTIES) == ["mixed", "recruit", "regular", "hardened", "veteran"]
    assert meta["max_bots"] == 17
    assert meta["client_url"] == "/arcade/mw2/web/"
    assert PLAYER_PATH.match("/arcade/mw2/relay/mw2-abc123")
    assert not PLAYER_PATH.match("/arcade/mw2/rooms")

    # 0-bot room creation + 2P couch splitscreen.
    created = env.as_user("alice").post(
        "/arcade/mw2/rooms",
        json={"map": "mp_terminal", "gametype": "dom", "bots": 0, "bot_difficulty": "veteran", "local_players": 2},
    )
    assert created.status_code == 200
    room = created.json()
    code = room["code"]
    assert code.startswith("mw2-")
    assert room["settings"]["map"] == "mp_terminal"
    assert room["settings"]["bots"] == 0
    assert room["settings"]["bot_difficulty"] == "veteran"
    assert room["total_human_players"] == 2

    # Validation rejects unknown map/gametype/difficulty or >17 bots.
    assert env.as_user("bob").post("/arcade/mw2/rooms", json={"map": "mp_nuked"}).status_code == 400
    assert env.as_user("bob").post("/arcade/mw2/rooms", json={"gametype": "ctf"}).status_code == 400
    assert env.as_user("bob").post("/arcade/mw2/rooms", json={"bot_difficulty": "fu"}).status_code == 400
    assert env.as_user("bob").post("/arcade/mw2/rooms", json={"bots": 18}).status_code == 422

    # A new room is a 6v6 with mixed skill, and it can grow to 17 bots but not 18.
    default_room = env.as_user("cara").post("/arcade/mw2/rooms", json={}).json()
    assert (default_room["settings"]["bots"], default_room["settings"]["bot_difficulty"]) == (11, "mixed")
    assert default_room["settings"]["bot_difficulty_label"] == "Mixed"
    default_path = f"/arcade/mw2/rooms/{default_room['code']}"
    assert env.as_user("cara").patch(default_path, json={"bots": 18}).status_code == 422
    assert env.as_user("cara").patch(default_path, json={"bots": 17}).json()["settings"]["bots"] == 17

    # Host and guest fetch room -> get mw2t. relay ticket + mw2f. fridge token & URLs.
    host_view = env.as_user("alice").get(f"/arcade/mw2/rooms/{code}").json()
    assert host_view["relay"]["ticket"].startswith("mw2t.")
    assert host_view["fridge"]["token"].startswith("mw2f.")
    assert host_view["fridge"]["game_url"].endswith("/arcade/mw2/fridge/game/")
    assert host_view["fridge"]["update_url"].endswith("/arcade/mw2/fridge/update/")

    guest_view = env.as_user("bob").get(f"/arcade/mw2/rooms/{code}").json()
    assert guest_view["is_host"] is False
    assert guest_view["member_count"] == 2
    assert guest_view["total_human_players"] == 3
    host_ticket = host_view["relay"]["ticket"]
    guest_ticket = guest_view["relay"]["ticket"]

    # Non-host PATCH on /rooms/{code} and /rooms/{code}/state both return 403.
    assert env.as_user("bob").patch(f"/arcade/mw2/rooms/{code}", json={"map": "mp_highrise"}).status_code == 403
    assert env.client.patch(
        f"/arcade/mw2/rooms/{code}/state",
        json={"map": "mp_highrise"},
        headers={"X-Mw2-Relay-Ticket": guest_ticket},
    ).status_code == 403

    # Bad / missing / wrong-prefix tickets on /state return 401.
    assert env.client.get(f"/arcade/mw2/rooms/{code}/state").status_code == 401
    assert env.client.get(
        f"/arcade/mw2/rooms/{code}/state",
        headers={"X-Mw2-Relay-Ticket": issue_bo1_relay_ticket(code, "alice")["ticket"]},
    ).status_code == 401
    assert env.client.patch(
        f"/arcade/mw2/rooms/{code}/state",
        json={"map": "mp_highrise"},
        headers={"X-Mw2-Relay-Ticket": "mw2t.invalid.sig"},
    ).status_code == 401

    # Host in-place PATCH /state updates settings and bumps settings_seq.
    patched = env.client.patch(
        f"/arcade/mw2/rooms/{code}/state",
        json={"map": "mp_highrise", "gametype": "sd", "bots": 4},
        headers={"X-Mw2-Relay-Ticket": host_ticket},
    )
    assert patched.status_code == 200
    pbody = patched.json()
    assert pbody["settings"]["map"] == "mp_highrise"
    assert pbody["settings"]["gametype"] == "sd"
    assert pbody["settings"]["bots"] == 4
    assert pbody["settings_seq"] == 1

    # Guest reads updated state via valid ticket.
    state = env.client.get(f"/arcade/mw2/rooms/{code}/state", headers={"X-Mw2-Relay-Ticket": guest_ticket})
    assert state.status_code == 200 and state.json()["settings"]["map"] == "mp_highrise"

    # Non-host cannot close room; host can close room.
    assert env.as_user("bob").post(f"/arcade/mw2/rooms/{code}/close").status_code == 403
    assert env.as_user("alice").post(f"/arcade/mw2/rooms/{code}/close").json() == {"closed": True}
    assert env.as_user("bob").get(f"/arcade/mw2/rooms/{code}").status_code == 404


def test_mw2_websocket_relay_auth_and_frame_routing():
    env = _make_env()
    code = env.as_user("alice").post("/arcade/mw2/rooms", json={"map": "mp_rust"}).json()["code"]
    host_ticket = env.as_user("alice").get(f"/arcade/mw2/rooms/{code}").json()["relay"]["ticket"]
    guest_ticket = env.as_user("bob").get(f"/arcade/mw2/rooms/{code}").json()["relay"]["ticket"]

    # Missing or BO1-prefixed ticket rejected with 4401.
    with pytest.raises(WebSocketDisconnect) as missing_exc:
        with env.client.websocket_connect(f"/arcade/mw2/relay/{code}") as ws:
            ws.receive_json()
    assert missing_exc.value.code == 4401

    bo1_ticket = issue_bo1_relay_ticket(code, "alice")["ticket"]
    with pytest.raises(WebSocketDisconnect) as wrong_prefix_exc:
        with env.client.websocket_connect(f"/arcade/mw2/relay/{code}?ticket={bo1_ticket}") as ws:
            ws.receive_json()
    assert wrong_prefix_exc.value.code == 4401

    # Valid host and guest connect, ping/pong, inspect /peers, and exchange System Link datagrams.
    with env.client.websocket_connect(f"/arcade/mw2/relay/{code}?ticket={host_ticket}") as ws_a:
        hello_a = ws_a.receive_json()
        assert hello_a["type"] == "hello" and hello_a["ip"] == "10.36.0.1" and hello_a["room"] == code

        with env.client.websocket_connect(f"/arcade/mw2/relay/{code}?ticket={guest_ticket}") as ws_b:
            hello_b = ws_b.receive_json()
            assert hello_b["type"] == "hello" and hello_b["ip"] == "10.36.0.2" and hello_b["peers"] == 2

            ws_a.send_json({"type": "ping"})
            pong = ws_a.receive_json()
            assert pong == {"type": "pong"} and "ip" not in pong

            peers = env.as_user("alice").get(f"/arcade/mw2/rooms/{code}/peers").json()
            assert peers["peer_count"] == 2
            assert [p["ip"] for p in peers["peers"]] == ["10.36.0.1", "10.36.0.2"]

            # Spoofed src_ip is overwritten by relay with sender's assigned IP (10.36.0.1).
            bcast = encode_frame(0x01020304, BROADCAST_IP, 3074, 3074, b"mw2-beacon")
            ws_a.send_bytes(bcast)
            got = decode_frame(ws_b.receive_bytes())
            assert got == (0x0A240001, BROADCAST_IP, 3074, 3074, b"mw2-beacon")

            # Unicast from guest (10.36.0.2) to host (10.36.0.1).
            unicast = encode_frame(0x09090909, 0x0A240001, 3074, 3074, b"mw2-join")
            ws_b.send_bytes(unicast)
            got_host = decode_frame(ws_a.receive_bytes())
            assert got_host == (0x0A240002, 0x0A240001, 3074, 3074, b"mw2-join")

        with suppress(Exception):
            ws_a.close()


def test_mw2_cross_room_relay_ticket_rejected_on_state_endpoints():
    env = _make_env()
    code_a = env.as_user("alice").post("/arcade/mw2/rooms", json={"map": "mp_rust"}).json()["code"]
    code_b = env.as_user("bob").post("/arcade/mw2/rooms", json={"map": "mp_terminal"}).json()["code"]
    ticket_a = env.as_user("alice").get(f"/arcade/mw2/rooms/{code_a}").json()["relay"]["ticket"]
    # Alice joins room B too so membership alone wouldn't reject her.
    env.as_user("alice").get(f"/arcade/mw2/rooms/{code_b}")

    assert env.client.get(
        f"/arcade/mw2/rooms/{code_b}/state",
        headers={"X-Mw2-Relay-Ticket": ticket_a},
    ).status_code == 401
    assert env.client.patch(
        f"/arcade/mw2/rooms/{code_b}/state",
        json={"map": "mp_highrise"},
        headers={"X-Mw2-Relay-Ticket": ticket_a},
    ).status_code == 401


def test_mw2_warm_prethaws_mw2_web_wasm_and_js(monkeypatch, tmp_path):
    js_bytes = b"var Module = {};"
    wasm_bytes = b"\x00asm\x01\x00\x00\x00mw2web"
    web_index = {
        "version": 1,
        "game": "mw2",
        "areas": {
            "bin": {
                "files": [
                    {"path": "web/mw2mp.js", "size": len(js_bytes), "sha256": hashlib.sha256(js_bytes).hexdigest(), "member": "bin/web/mw2mp.js"},
                    {"path": "web/mw2mp.wasm", "size": len(wasm_bytes), "sha256": hashlib.sha256(wasm_bytes).hexdigest(), "member": "bin/web/mw2mp.wasm"},
                ],
            },
        },
    }
    libs = [
        {"id": "lib-web", "app": "arcade", "label": "mw2-web-v1-4250f8b", "owner_user_id": "alice", "published_at": "2026-12-31T00:00:00Z"},
    ]
    files_by_lib = {
        "lib-web": {
            "bo1-fridge-index.json": json.dumps(web_index).encode("utf-8"),
            "bin/web/mw2mp.js": js_bytes,
            "bin/web/mw2mp.wasm": wasm_bytes,
        },
    }
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, files_by_lib)
    env = _make_env(store)
    hdrs = {"X-Cozy-Fridge-Token": issue_mw2_fridge_token("alice")["token"]}

    warm = env.client.post("/arcade/mw2/fridge/warm", json={"map": "mp_rust"}, headers=hdrs)
    assert warm.status_code == 200
    states = warm.json()["states"]
    assert "bo1-fridge-index.json" in states
    assert "bin/web/mw2mp.js" in states
    assert "bin/web/mw2mp.wasm" in states


BOT_ROOT = "mods/bot_warfare"
BOT_GSC = f"{BOT_ROOT}/maps/mp/bots/_bot.gsc"
BOT_SCRIPT = f"{BOT_ROOT}/scripts/mp/bots.gsc"
BOT_NAMES = f"{BOT_ROOT}/scriptdata/botnames.txt"
RUST_WP = f"{BOT_ROOT}/scriptdata/waypoints/mp_rust_wp.csv"
TERMINAL_WP = f"{BOT_ROOT}/scriptdata/waypoints/mp_terminal_wp.csv"


def _game_library(files: dict[str, bytes]) -> dict[str, bytes]:
    index = {
        "version": 1,
        "game": "mw2",
        "areas": {"game": {"files": [
            {"path": path, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "member": f"game/{path}"}
            for path, data in files.items()
        ]}},
    }
    return {INDEX_MEMBER_PATHS[0]: json.dumps(index).encode("utf-8"), **{f"game/{p}": data for p, data in files.items()}}


def _overlay_env(monkeypatch, tmp_path):
    mods = {
        BOT_GSC: b"init(){}",
        BOT_SCRIPT: b"main(){}",
        BOT_NAMES: b"Ghost_141",
        RUST_WP: b"rust-waypoints",
        TERMINAL_WP: b"terminal-waypoints",
        "Shared.cfg": b"newer",
    }
    game = {"default_mp.xex": b"XEX2", "mp_rust.ff": b"IWff-rust", "shared.cfg": b"older-copy"}
    libs = [
        {"id": "lib-game", "app": "arcade", "label": "mw2-game", "owner_user_id": "alice", "published_at": "2026-12-30T00:00:00Z"},
        {"id": "lib-mods", "app": "arcade", "label": "mw2-mods", "owner_user_id": "alice", "published_at": "2026-12-31T00:00:00Z"},
    ]
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, {"lib-game": _game_library(game), "lib-mods": _game_library(mods)})
    return store, _make_env(store), {"X-Cozy-Fridge-Token": issue_mw2_fridge_token("alice")["token"]}


def test_mw2_fridge_overlays_mods_library_on_game_library(monkeypatch, tmp_path):
    store, env, hdrs = _overlay_env(monkeypatch, tmp_path)

    manifest = env.client.get("/arcade/mw2/fridge/game/manifest.json", headers=hdrs)
    assert manifest.status_code == 200
    sizes = {f["path"]: f["size"] for f in manifest.json()["files"]}
    assert sizes == {
        BOT_GSC: 8, BOT_SCRIPT: 8, BOT_NAMES: 9, RUST_WP: 14, TERMINAL_WP: 18,
        "Shared.cfg": len(b"newer"), "default_mp.xex": 4, "mp_rust.ff": 9,
    }

    for path, body, library in (
        (BOT_GSC, b"init(){}", "lib-mods"),
        ("default_mp.xex", b"XEX2", "lib-game"),
        ("shared.cfg", b"newer", "lib-mods"),
    ):
        store.opened_calls.clear()
        resp = env.client.get(f"/arcade/mw2/fridge/game/{path}", headers=hdrs)
        assert resp.status_code == 200 and resp.content == body
        assert {lib for lib, _ in store.opened_calls} == {library}
    assert env.client.get("/arcade/mw2/fridge/game/missing.ff", headers=hdrs).status_code == 404

    store.opened_calls.clear()
    warm = env.client.post("/arcade/mw2/fridge/warm", json={"map": "mp_rust"}, headers=hdrs)
    assert warm.status_code == 200
    warmed = {(lib, path) for lib, paths in store.opened_calls for path in paths}
    assert warmed == {
        ("lib-mods", INDEX_MEMBER_PATHS[0]),
        *(("lib-mods", f"game/{p}") for p in (BOT_GSC, BOT_SCRIPT, BOT_NAMES, RUST_WP)),
        ("lib-game", INDEX_MEMBER_PATHS[0]),
        ("lib-game", "game/default_mp.xex"),
        ("lib-game", "game/mp_rust.ff"),
    }


def test_mw2_fridge_overlay_asks_for_a_retry_while_a_library_is_unavailable(monkeypatch, tmp_path):
    _fridge, env, hdrs = _overlay_env(monkeypatch, tmp_path)
    open_members = fridge_routes.open_members
    down = {"lib-game"}

    def flaky_open_members(fridge, cfg, owner_id, lib_id, paths, **kwargs):
        if lib_id in down:
            raise fridge_routes.StoreRefusal("unavailable")
        return open_members(fridge, cfg, owner_id, lib_id, paths, **kwargs)

    monkeypatch.setattr(fridge_routes, "open_members", flaky_open_members)
    assert env.client.get("/arcade/mw2/fridge/game/manifest.json", headers=hdrs).status_code == 503
    assert env.client.get("/arcade/mw2/fridge/game/default_mp.xex", headers=hdrs).status_code == 503
    assert env.client.get(f"/arcade/mw2/fridge/game/{BOT_GSC}", headers=hdrs).status_code == 200

    down.clear()
    files = env.client.get("/arcade/mw2/fridge/game/manifest.json", headers=hdrs).json()["files"]
    assert {"default_mp.xex", BOT_GSC} <= {f["path"] for f in files}


def test_mw2_warm_stays_capped_and_keeps_core_game_files_ahead_of_mod_scripts():
    paths = [f"{BOT_ROOT}/scripts/mp/extra_{n}.gsc" for n in range(MAX_WARM_CHUNKS + 50)] + ["default_mp.xex", "mp_rust.ff"]
    index = {"areas": {"game": {"files": [{"path": p, "member": f"game/{p}"} for p in paths]}}}
    members = _warm_members_for_map(index, "mp_rust")
    assert len(members) == MAX_WARM_CHUNKS
    assert members[1:3] == ["game/default_mp.xex", "game/mp_rust.ff"]


def test_mw2_warm_skips_files_a_newer_library_replaces(monkeypatch, tmp_path):
    libs = [
        {"id": "lib-old", "app": "arcade", "label": "mw2-game-v1", "owner_user_id": "alice", "published_at": "2026-12-01T00:00:00Z"},
        {"id": "lib-new", "app": "arcade", "label": "mw2-game-v2", "owner_user_id": "alice", "published_at": "2026-12-31T00:00:00Z"},
    ]
    store = _setup_fake_fridge(monkeypatch, tmp_path, libs, {
        "lib-old": _game_library({"default_mp.xex": b"old"}),
        "lib-new": _game_library({"default_mp.xex": b"new"}),
    })
    env = _make_env(store)
    hdrs = {"X-Cozy-Fridge-Token": issue_mw2_fridge_token("alice")["token"]}
    assert env.client.post("/arcade/mw2/fridge/warm", json={"map": "mp_rust"}, headers=hdrs).status_code == 200
    opened = [(lib, path) for lib, paths in store.opened_calls for path in paths]
    assert ("lib-new", "game/default_mp.xex") in opened
    assert ("lib-old", "game/default_mp.xex") not in opened


def test_legacy_fridge_maps_ignores_x360_mw2_labels_and_keeps_legacy_pc_labels():
    class LegacyAndX360Fridge:
        def library(self, owner_user_id, app=None):
            return [
                {"id": "lib-x360-game", "label": "mw2-game-tu6-16maps", "owner_user_id": owner_user_id, "published_at": "2026-12-31T00:00:00Z"},
                {"id": "lib-x360-web", "label": "mw2-web-v1-4250f8b", "owner_user_id": owner_user_id, "published_at": "2026-12-31T00:00:00Z"},
                {"id": "lib-x360-tu6", "label": "mw2-tu6", "owner_user_id": owner_user_id, "published_at": "2026-12-31T00:00:00Z"},
                {"id": "lib-x360-360", "label": "mw2-360", "owner_user_id": owner_user_id, "published_at": "2026-12-31T00:00:00Z"},
                {"id": "lib-x360-mp", "label": "mw2mp-bin", "owner_user_id": owner_user_id, "published_at": "2026-12-31T00:00:00Z"},
                {"id": "lib-legacy-iw5", "label": "mw2-iw5-mp-3maps", "owner_user_id": owner_user_id, "published_at": "2026-12-01T00:00:00Z"},
                {"id": "lib-legacy-2009", "label": "mw2-2009-maps-16", "owner_user_id": owner_user_id, "published_at": "2026-12-02T00:00:00Z"},
            ]

        def members(self, library_id, cursor, limit):
            by_lib = {
                "lib-x360-game": ["game/mp_rust.ff"],
                "lib-x360-web": ["game/mp_highrise.ff"],
                "lib-x360-tu6": ["update/patch_mp.ff"],
                "lib-x360-360": ["game/mp_afghan.ff"],
                "lib-x360-mp": ["game/mp_estate.ff"],
                "lib-legacy-iw5": ["zone/english/mp_dome.ff"],
                "lib-legacy-2009": ["zone/english/mp_terminal.ff"],
            }
            return [{"path": p, "size": 100, "sha256": "0" * 64} for p in by_lib.get(library_id, [])]

        def items_between(self, library_id, first, last):
            return []

    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(fridge_store=LegacyAndX360Fridge())))
    found = list_fridge_maps(req, "alice", "mw2")
    assert sorted(found.keys()) == ["mp_dome.ff", "mp_terminal.ff"]
    assert {asset.library_label for asset in found.values()} == {"mw2-iw5-mp-3maps", "mw2-2009-maps-16"}


def test_mw2_room_callsign_sync_and_validation():
    env = _make_env()

    # Host creates a room with an initial callsign (lowercase clan tag normalizes uppercase).
    created = env.as_user("alice").post(
        "/arcade/mw2/rooms",
        json={
            "map": "mp_rust",
            "callsign": {
                "title_id": "spinning-10th",
                "emblem_id": "spinning-10th",
                "clan_tag": "cozy",
                "prestige": 10,
                "rank": 70,
            },
        },
    )
    assert created.status_code == 200
    room = created.json()
    code = room["code"]
    assert room["members"][0]["callsign"] == {
        "title_id": "spinning-10th",
        "emblem_id": "spinning-10th",
        "clan_tag": "COZY",
        "prestige": 10,
        "rank": 70,
    }

    # Body-less join still works cleanly.
    joined_empty = env.as_user("bob").post(f"/arcade/mw2/rooms/{code}/join")
    assert joined_empty.status_code == 200

    # Guest syncs a real Tetris Friends pixel avatar callsign via PUT /callsign.
    guest_put = env.as_user("bob").put(
        f"/arcade/mw2/rooms/{code}/callsign",
        json={
            "title_id": "tetris-friends",
            "emblem_id": "tf:12.gif",
            "clan_tag": "tf14",
            "prestige": 4,
            "rank": 55,
        },
    )
    assert guest_put.status_code == 200

    # Host and guest both see each other's synced callsigns in GET /rooms/{code}.
    host_view = env.as_user("alice").get(f"/arcade/mw2/rooms/{code}").json()
    by_user = {m["user_id"]: m["callsign"] for m in host_view["members"]}
    assert by_user["alice"] == {
        "title_id": "spinning-10th",
        "emblem_id": "spinning-10th",
        "clan_tag": "COZY",
        "prestige": 10,
        "rank": 70,
    }
    assert by_user["bob"] == {
        "title_id": "tetris-friends",
        "emblem_id": "tf:12.gif",
        "clan_tag": "TF14",
        "prestige": 4,
        "rank": 55,
    }

    guest_view = env.as_user("bob").get(f"/arcade/mw2/rooms/{code}").json()
    guest_by_user = {m["user_id"]: m["callsign"] for m in guest_view["members"]}
    assert guest_by_user == by_user

    # Non-member PUT /callsign is rejected by _require_member (403); unknown room returns 404.
    non_member = env.as_user("cara").put(
        f"/arcade/mw2/rooms/{code}/callsign",
        json={"title_id": "task-force", "emblem_id": "skull", "clan_tag": "141", "prestige": 0, "rank": 70},
    )
    assert non_member.status_code == 403
    missing_room = env.as_user("cara").put(
        "/arcade/mw2/rooms/mw2-dead00/callsign",
        json={"title_id": "task-force", "emblem_id": "skull", "clan_tag": "141", "prestige": 0, "rank": 70},
    )
    assert missing_room.status_code == 404

    # Invalid / path-traversal / XSS emblem_id, extra keys, and out-of-range prestige/rank return 422.
    bad_payloads = [
        {"emblem_id": "tf:../x.gif"},
        {"emblem_id": "tf:0.gif"},
        {"emblem_id": "tf:1000.gif"},
        {"emblem_id": "<script>"},
        {"title_id": "../bad"},
        {"clan_tag": "ABCDE"},
        {"prestige": 11},
        {"prestige": -1},
        {"rank": 0},
        {"rank": 71},
        {"title_id": "task-force", "extra_key": "nope"},
    ]
    for bad in bad_payloads:
        resp = env.as_user("alice").put(f"/arcade/mw2/rooms/{code}/callsign", json=bad)
        assert resp.status_code == 422, bad
