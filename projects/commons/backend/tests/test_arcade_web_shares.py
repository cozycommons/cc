"""Unlisted WebGL / WASM web bundles, COOP/COEP headers, secret short links, and MCP tools."""
import gzip
import hashlib
import io
import json
import tarfile
import time
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from fastmcp.exceptions import ToolError

from arcade import agent_tools
from arcade.origin import PlayerOriginGuard
from arcade.package_store import PackageStore, unpack
from arcade.routes import current_user, current_user_live, router, store
from arcade.shares import SHARE_STORAGE_KEY, WebShareStore
from tests.test_arcade_agent_tools import Client

PLAYER = "https://play.example.test"
API = "https://api.example.test"


def web_bundle_package_bytes(
    *,
    game_id: str = "halo-ce",
    web_root: str | None = None,
    entry: str | None = None,
    kind: str = "web_bundle",
    entry_ctype: str = "text/html; charset=utf-8",
    extra_assets: dict[str, tuple[bytes, str]] | None = None,
    include_flash: bool = True,
) -> bytes:
    """Build a valid v3 archive containing an asset-free web_bundle (plus optional Flash game)."""
    root_prefix = web_root if web_root is not None else f"web/{game_id}/"
    entry_key = entry if entry is not None else f"{root_prefix}index.html"
    assets: dict[str, dict] = {}
    blobs: dict[str, bytes] = {}

    def add_asset(key: str, data: bytes, ctype: str) -> None:
        digest = hashlib.sha256(data).hexdigest()
        blobs[digest] = data
        assets[key] = {"file": digest, "content_type": ctype}

    add_asset(entry_key, b"<!doctype html><title>OpenCE</title><script src='app.js'></script>", entry_ctype)
    add_asset(f"{root_prefix}app.js", b"console.log('opence-web');", "text/javascript; charset=utf-8")
    add_asset(f"{root_prefix}halo.wasm", b"\x00asm\x01\x00\x00\x00" + b"A" * 2048, "application/wasm")
    add_asset(f"{root_prefix}fonts/OpenCE.ttf", b"\x00\x01\x00\x00FONT", "font/ttf")
    for key, (data, ctype) in (extra_assets or {}).items():
        add_asset(key, data, ctype)

    games: dict[str, dict] = {
        game_id: {
            "title": "Halo: Combat Evolved (OpenCE)",
            "kind": kind,
            "entry": entry_key,
            "web_root": root_prefix,
            "frame_rates": [0, 60, 144],
            "callbacks": {},
            "aspect": "16/9",
            "coop": True,
        }
    }
    if include_flash:
        add_asset("classic/boxhead-2play/boxhead2play.swf", b"FWS\x08BOX", "application/x-shockwave-flash")
        games["boxhead-2play"] = {
            "title": "Boxhead 2Play Rooms",
            "kind": "flash",
            "entry": "classic/boxhead-2play/boxhead2play.swf",
            "frame_rates": [0],
            "callbacks": {},
        }

    manifest = {
        "version": 3,
        "games": games,
        "origins": {},
        "assets": assets,
        "api_hosts": [],
        "wire_key": "test-package-key",
    }
    manifest_bytes = json.dumps(manifest).encode("utf-8")
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        def put(name: str, data: bytes) -> None:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))

        put("manifest.json", manifest_bytes)
        put("player/ruffle.js", b"console.log('ruffle');")
        for digest, data in sorted(blobs.items()):
            put(f"files/{digest}", data)
    return buf.getvalue()


def test_web_bundle_validation_accepts_valid_and_rejects_bad_roots(tmp_path):
    valid = web_bundle_package_bytes()
    bundle = unpack(valid, tmp_path / "ok")
    assert bundle.game("halo-ce")["kind"] == "web_bundle"
    assert bundle.game("halo-ce")["web_root"] == "web/halo-ce/"

    # Bad web_root prefix
    with pytest.raises(ValueError, match="Invalid web_bundle root"):
        unpack(web_bundle_package_bytes(web_root="classic/halo-ce/"), tmp_path / "bad-root")

    # Entry not index.html under web_root
    with pytest.raises(ValueError, match="web_bundle entry must be"):
        unpack(web_bundle_package_bytes(entry="web/halo-ce/main.html"), tmp_path / "bad-entry")

    # Non-HTML entry
    with pytest.raises(ValueError, match="HTML asset"):
        unpack(web_bundle_package_bytes(entry_ctype="application/octet-stream"), tmp_path / "bad-ctype")

    # web_root on a non-web_bundle game
    with pytest.raises(ValueError, match="only valid for web_bundle"):
        unpack(web_bundle_package_bytes(kind="wasm"), tmp_path / "bad-kind")

    # Path traversal asset key inside web_root
    with pytest.raises(ValueError, match="Invalid web_bundle asset path"):
        unpack(
            web_bundle_package_bytes(extra_assets={"web/halo-ce/../secret.txt": (b"nope", "text/plain")}),
            tmp_path / "bad-traversal",
        )


def _make_app(monkeypatch, origin: str | None = PLAYER, game_id: str = "halo-ce"):
    client = Client()
    pkg_store = PackageStore(client)
    share_store = WebShareStore(client)
    admin = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    roles = {admin.id: "admin"}

    if origin:
        monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", origin)
    else:
        monkeypatch.delenv("ARCADE_PLAYER_ORIGIN", raising=False)

    import arcade.routes as arcade_routes
    monkeypatch.setattr(arcade_routes, "user_role", lambda _c, uid: roles.get(uid, "member"))
    monkeypatch.setattr("arcade.shares.shared_web_shares", lambda _c: share_store)

    raw_pkg = web_bundle_package_bytes(game_id=game_id)
    published = pkg_store.publish(raw_pkg, admin.id)

    app = FastAPI()
    app.state.mcp_supabase = client
    app.state.arcade_packages = pkg_store
    app.state.arcade_web_shares = share_store
    app.include_router(router, prefix="/arcade")
    app.add_middleware(PlayerOriginGuard, origin=origin)
    app.dependency_overrides[current_user] = lambda: admin
    app.dependency_overrides[current_user_live] = lambda: admin

    return SimpleNamespace(
        app=app, client=client, pkg_store=pkg_store, share_store=share_store,
        admin=admin, roles=roles, digest=published["version"],
    )


def test_secret_short_link_lifecycle_headers_origin_isolation_and_gzip(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    api = TestClient(env.app, base_url=API)
    player = TestClient(env.app, base_url=PLAYER)

    # web_bundle stays hidden from logged-out guest catalogs, and is first-class for signed-in members.
    guest_games = [g["id"] for g in api.get("/arcade/guest/catalog").json()["games"]]
    assert "boxhead-2play" in guest_games
    assert "halo-ce" not in guest_games
    member_games = [g["id"] for g in api.get("/arcade/package").json()["games"]]
    assert "boxhead-2play" in member_games
    assert "halo-ce" in member_games

    # Attempting to launch a web_bundle through guest Ruffle sessions is rejected cleanly.
    assert api.post("/arcade/guest/sessions", json={"game": "halo-ce"}).status_code == 400

    # Non-web_bundle cannot get a web share link.
    assert api.post("/arcade/web-shares", json={"game": "boxhead-2play"}).status_code == 400

    # Admin mints a secret short link on the API origin.
    created = api.post("/arcade/web-shares", json={"game": "halo-ce", "ttl_hours": 24, "label": "Friday LAN"})
    assert created.status_code == 200
    body = created.json()
    code = body["code"]
    share_id = body["id"]
    assert body["url"] == f"{PLAYER}/arcade/s/{code}/"
    assert body["game"] == "halo-ce"
    assert body["version"] == env.digest
    assert body["label"] == "Friday LAN"

    # Storage persists ONLY the sha256 hash of the secret code, never the raw code (gzipped for bucket MIME policy).
    stored_raw = env.client.objects[SHARE_STORAGE_KEY]
    assert stored_raw[:2] == b"\x1f\x8b"
    stored_blob = gzip.decompress(stored_raw).decode("utf-8")
    assert code not in stored_blob
    assert hashlib.sha256(code.encode("utf-8")).hexdigest() in stored_blob

    # Listing shares never leaks the raw secret code.
    listed = api.get("/arcade/web-shares").json()["shares"]
    assert len(listed) == 1
    assert listed[0]["id"] == share_id
    assert "code" not in listed[0]

    # Player origin guard blocks /arcade/web-shares on player host and blocks /arcade/s/{code}/ on API host.
    assert player.get("/arcade/web-shares").status_code == 404
    assert api.get(f"/arcade/s/{code}/").status_code == 404

    # Unauthenticated visitor opens the bare short link -> 307 to trailing slash with no-referrer.
    redir = player.get(f"/arcade/s/{code}", follow_redirects=False)
    assert redir.status_code == 307
    assert redir.headers["location"] == f"/arcade/s/{code}/"
    assert redir.headers["referrer-policy"] == "no-referrer"
    invited = player.get(f"/arcade/s/{code}?room=HALO-42&next=%0d%0aSet-Cookie:x", follow_redirects=False)
    assert invited.headers["location"] == f"/arcade/s/{code}/?room=HALO-42&next=%0D%0ASet-Cookie%3Ax"

    # Loading the index HTML sends COOP, COEP, CORP, no-referrer, and strict CSP.
    index = player.get(f"/arcade/s/{code}/", headers={"cookie": "commons=secret"})
    assert index.status_code == 200
    assert b"OpenCE" in index.content
    assert index.headers["cross-origin-opener-policy"] == "same-origin"
    assert index.headers["cross-origin-embedder-policy"] == "require-corp"
    assert index.headers["cross-origin-resource-policy"] == "same-origin"
    assert index.headers["referrer-policy"] == "no-referrer"
    csp = index.headers["content-security-policy"]
    directives = dict(part.strip().split(" ", 1) for part in csp.split(";") if part.strip())
    assert directives["script-src"] == "'self' 'wasm-unsafe-eval' blob:"
    assert directives["worker-src"] == "'self' blob:"
    assert directives["connect-src"] == (
        "'self' blob: data: wss://broker.emqx.io:8084 "
        "wss://broker.hivemq.com:8884 wss://test.mosquitto.org:8081 wss://play.example.test"
    )

    # Loading halo.wasm returns application/wasm + precompressed gzip + COOP/COEP.
    wasm = player.get(f"/arcade/s/{code}/halo.wasm", headers={"accept-encoding": "gzip"})
    assert wasm.status_code == 200
    assert wasm.headers["content-type"] == "application/wasm"
    assert wasm.headers["cross-origin-embedder-policy"] == "require-corp"
    assert wasm.headers["vary"] == "Accept-Encoding"
    assert wasm.content.startswith(b"\x00asm\x01\x00\x00\x00")

    # Nested font asset resolves cleanly.
    font = player.get(f"/arcade/s/{code}/fonts/OpenCE.ttf")
    assert font.status_code == 200
    assert font.content == b"\x00\x01\x00\x00FONT"

    # Path traversal and escaping web_root return 404.
    for bad in [
        f"/arcade/s/{code}/../classic/boxhead-2play/boxhead2play.swf",
        f"/arcade/s/{code}/..%2fmanifest.json",
        f"/arcade/s/{code}/missing.wasm",
        "/arcade/s/nonexistentcode123/",
        "/arcade/s/nonexistentcode123",
    ]:
        assert player.get(bad).status_code == 404, bad

    # Revoking immediately kills access to the short link.
    rev = api.delete(f"/arcade/web-shares/{share_id}")
    assert rev.status_code == 200
    assert rev.json()["active"] is False
    assert player.get(f"/arcade/s/{code}/").status_code == 404
    assert player.get(f"/arcade/s/{code}").status_code == 404
    assert api.get("/arcade/web-shares").json()["shares"] == []
    assert len(api.get("/arcade/web-shares?include_inactive=true").json()["shares"]) == 1


def test_expired_share_returns_404_and_active_share_protects_package_from_prune(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    player = TestClient(env.app, base_url=PLAYER)

    created = env.share_store.create(game="halo-ce", digest=env.digest, created_by=env.admin.id, ttl_hours=1)
    assert player.get(f"/arcade/s/{created['code']}/").status_code == 200

    # Active share protects its pinned digest even after a newer package is published and prune(keep_recent=0) runs.
    newer_pkg = web_bundle_package_bytes(extra_assets={"web/halo-ce/version.txt": (b"v2", "text/plain")})
    env.pkg_store.publish(newer_pkg, env.admin.id)
    pruned = env.pkg_store.prune(keep_recent=0, dry_run=True)
    assert env.digest in pruned["kept_versions"]
    assert env.digest not in pruned["pruned_versions"]

    # Force expiry -> short link immediately returns 404.
    env.share_store._records[0]["expires_at"] = int(time.time()) - 5
    env.share_store._save(env.share_store._records)
    assert player.get(f"/arcade/s/{created['code']}/").status_code == 404


def test_mcp_web_share_tools_enforce_admin_and_manage_links(monkeypatch):
    client = Client()
    pkg_store = PackageStore(client)
    share_store = WebShareStore(client)
    roles = {}
    monkeypatch.setattr(agent_tools, "store_for", lambda _c: pkg_store)
    monkeypatch.setattr(agent_tools, "shares_for", lambda _c: share_store)
    monkeypatch.setattr(agent_tools, "user_role", lambda _c, uid: roles.get(uid, "member"))
    monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", PLAYER)

    admin = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    member = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    roles[admin.id] = "admin"

    pkg_store.publish(web_bundle_package_bytes(), admin.id)

    with pytest.raises(ToolError, match="admin"):
        agent_tools.create_web_share(client, member, "halo-ce")

    created = agent_tools.create_web_share(client, admin, "halo-ce", ttl_hours=48, label="Opus test")
    assert created["url"] == f"{PLAYER}/arcade/s/{created['code']}/"
    assert created["game"] == "halo-ce"

    listed = agent_tools.list_web_shares(client, admin)["shares"]
    assert len(listed) == 1
    assert listed[0]["id"] == created["id"]
    assert "code" not in listed[0]

    revoked = agent_tools.revoke_web_share(client, admin, created["id"])
    assert revoked["active"] is False
    assert agent_tools.list_web_shares(client, admin)["shares"] == []

    # Rejects non-web_bundle games.
    with pytest.raises(ToolError, match="web_bundle"):
        agent_tools.create_web_share(client, admin, "boxhead-2play")


def test_ephemeral_vps_maps_manifest_and_streaming(monkeypatch, tmp_path):
    env = _make_app(monkeypatch, origin=PLAYER)
    ephemeral_root = tmp_path / "ephemeral"
    maps_dir = ephemeral_root / "halo-ce" / "maps"
    maps_dir.mkdir(parents=True)
    (maps_dir / "ui.map").write_bytes(b"headUI" + b"\x00" * 64)
    (maps_dir / "bloodgulch.map").write_bytes(b"headBG" + b"\x01" * 128)
    (maps_dir / "sidewinder.map").write_bytes(b"headSW" + b"\x02" * 96)
    (maps_dir / "secret.txt").write_bytes(b"ignored")
    monkeypatch.setenv("ARCADE_EPHEMERAL_DATA_DIR", str(ephemeral_root))

    api = TestClient(env.app, base_url=API)
    player = TestClient(env.app, base_url=PLAYER)
    code = api.post("/arcade/web-shares", json={"game": "halo-ce"}).json()["code"]

    manifest_resp = player.get(f"/arcade/s/{code}/data/maps.json")
    assert manifest_resp.status_code == 200
    assert manifest_resp.headers["cross-origin-opener-policy"] == "same-origin"
    assert manifest_resp.headers["cross-origin-embedder-policy"] == "require-corp"
    manifest = manifest_resp.json()
    assert manifest["available"] is True
    assert manifest["ephemeral"] is True
    names = [f["name"] for f in manifest["files"]]
    assert names == ["bloodgulch.map", "sidewinder.map", "ui.map"]
    assert "secret.txt" not in names
    assert manifest["packs"]["multiplayer"]["available"] is True
    assert manifest["packs"]["campaign"]["available"] is False
    assert set(manifest["packs"]["multiplayer"]["files"]) == {"ui.map", "bloodgulch.map", "sidewinder.map"}

    bg = player.get(f"/arcade/s/{code}/data/maps/bloodgulch.map")
    assert bg.status_code == 200
    assert bg.content == b"headBG" + b"\x01" * 128
    assert bg.headers["cross-origin-resource-policy"] == "same-origin"

    # Non-map files, traversal, and invalid share codes are rejected with 404.
    assert player.get(f"/arcade/s/{code}/data/maps/secret.txt").status_code == 404
    assert player.get(f"/arcade/s/{code}/data/maps/..%2fsecret.txt").status_code == 404
    assert player.get("/arcade/s/badcode123456789/data/maps.json").status_code == 404


def test_per_account_web_profile_token_and_save_state_sync(monkeypatch):
    import base64
    from arcade.web_profiles import MAX_CONFIG_BYTES, WebProfileStore, issue_profile_token

    env = _make_app(monkeypatch, origin=PLAYER)
    profiles = WebProfileStore(env.client)
    env.app.state.arcade_web_profiles = profiles

    api = TestClient(env.app, base_url=API)
    player = TestClient(env.app, base_url=PLAYER)
    code = api.post("/arcade/web-shares", json={"game": "halo-ce"}).json()["code"]

    # Unauthenticated profile access on player host fails with 401.
    assert player.get(f"/arcade/s/{code}/profile").status_code == 401

    # Alice mints a scoped profile token (using her Commons account).
    alice_token = issue_profile_token("alice-user", "halo-ce", display_name="Alice")["token"]
    bob_token = issue_profile_token("bob-user", "halo-ce", display_name="Bob")["token"]
    wrong_game = issue_profile_token("alice-user", "other-game", display_name="Alice")["token"]

    assert player.get(f"/arcade/s/{code}/profile", headers={"x-profile-token": wrong_game}).status_code == 401

    initial = player.get(f"/arcade/s/{code}/profile", headers={"x-profile-token": alice_token})
    assert initial.status_code == 200
    assert initial.json()["synced"] is False
    assert initial.json()["display_name"] == "Alice"

    save_b64 = base64.b64encode(b"HALO-SAVE-CHECKPOINT-1").decode("ascii")
    put_resp = player.put(
        f"/arcade/s/{code}/profile",
        headers={"x-profile-token": alice_token},
        json={
            "preset": "smooth",
            "config_toml": "[display]\nvsync = true\nanti_aliasing = \"fxaa\"\n",
            "files": {"save/u/profile/savegame.bin": save_b64},
            "slots": [
                {
                    "id": "slot-1",
                    "name": "Pillar of Autumn",
                    "files": {"save/u/profile/savegame.bin": save_b64},
                    "config_toml": "[display]\nvsync = true\n",
                }
            ],
        },
    )
    assert put_resp.status_code == 200
    assert put_resp.json()["file_count"] == 1
    assert put_resp.json()["slot_count"] == 1

    # Alice reads her saved state back; Bob sees his own empty profile (strict per-account isolation).
    alice_back = player.get(f"/arcade/s/{code}/profile", headers={"x-profile-token": alice_token}).json()
    assert alice_back["synced"] is True
    assert alice_back["files"]["save/u/profile/savegame.bin"] == save_b64
    assert alice_back["slots"][0]["name"] == "Pillar of Autumn"

    bob_state = player.get(f"/arcade/s/{code}/profile", headers={"x-profile-token": bob_token}).json()
    assert bob_state["synced"] is False
    assert bob_state["files"] == {}

    # Halo writes a config.toml slightly over 64 KiB; it must not block the save.
    for size, status in ((66_000, 200), (MAX_CONFIG_BYTES + 1, 400)):
        sized = player.put(
            f"/arcade/s/{code}/profile",
            headers={"x-profile-token": alice_token},
            json={"config_toml": "#" * size, "files": {"save/u/profile/savegame.bin": save_b64}},
        )
        assert sized.status_code == status

    # Rejects cache*.map files and traversal paths inside save payloads.
    bad_cache = player.put(
        f"/arcade/s/{code}/profile",
        headers={"x-profile-token": alice_token},
        json={"files": {"save/z/cache000.map": save_b64}},
    )
    assert bad_cache.status_code == 400
    bad_path = player.put(
        f"/arcade/s/{code}/profile",
        headers={"x-profile-token": alice_token},
        json={"files": {"../escape.bin": save_b64}},
    )
    assert bad_path.status_code == 400


def test_a_share_link_signs_the_player_in_to_its_own_game(monkeypatch):
    from arcade.web_profiles import WebProfileStore

    env = _make_app(monkeypatch, origin=PLAYER, game_id="openbf")
    env.app.dependency_overrides[store] = lambda: SimpleNamespace(display_name=lambda _uid: "Alice")
    env.app.state.arcade_web_profiles = WebProfileStore(env.client)
    api = TestClient(env.app, base_url=API)
    player = TestClient(env.app, base_url=PLAYER)
    share = api.post("/arcade/web-shares", json={"game": "openbf"}).json()
    issued = api.post(f"/arcade/web-shares/{share['code']}/profile-token")
    assert issued.status_code == 200 and issued.headers["cache-control"] == "no-store"
    profile = f"/arcade/s/{share['code']}/profile"
    assert player.get(profile, headers={"x-profile-token": issued.json()["token"]}).status_code == 200
    assert player.post(f"/arcade/web-shares/{share['code']}/profile-token").status_code == 404
    assert api.post("/arcade/web-shares/nonexistent1234/profile-token").status_code == 404
    assert api.delete(f"/arcade/web-shares/{share['id']}").status_code == 200
    assert api.post(f"/arcade/web-shares/{share['code']}/profile-token").status_code == 404


def test_signed_in_member_first_class_web_bundle_launch(monkeypatch, tmp_path):
    from arcade.ephemeral_cache import EphemeralAssetCache
    from arcade.web_profiles import WebProfileStore, issue_launch_ticket

    env = _make_app(monkeypatch, origin=PLAYER)
    profiles = WebProfileStore(env.client)
    env.app.state.arcade_web_profiles = profiles
    maps_dir = tmp_path / "halo-ce" / "maps"
    maps_dir.mkdir(parents=True)
    (maps_dir / "ui.map").write_bytes(b"UI" * 32)
    (maps_dir / "bloodgulch.map").write_bytes(b"BG" * 64)
    env.app.state.arcade_ephemeral_cache = EphemeralAssetCache(tmp_path, max_bytes=10_000, ttl_seconds=86400, sweep_interval_seconds=0)

    api = TestClient(env.app, base_url=API)
    player = TestClient(env.app, base_url=PLAYER)

    # Signed-in member (even non-admin!) can launch halo-ce directly from /arcade/sessions.
    member = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    env.roles[member.id] = "member"
    env.app.dependency_overrides[current_user] = lambda: member
    # Store.display_name needs a mock lookup; fake client returns empty profile cleanly.
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "Chief")

    launched = api.post("/arcade/sessions", json={"game": "halo-ce"})
    assert launched.status_code == 200
    body = launched.json()
    assert body["kind"] == "web_bundle"
    assert body["game"] == "halo-ce"
    assert body["launch_url"].startswith(f"{PLAYER}/arcade/w/wl.")
    assert body["launch_url"].endswith("/")
    assert body["profile_token"].startswith("wp.")

    ticket_path = body["launch_url"].removeprefix(PLAYER)
    ticket = ticket_path.removeprefix("/arcade/w/").rstrip("/")

    # PlayerOriginGuard blocks /arcade/w/{ticket}/ on API host.
    assert api.get(ticket_path).status_code == 404

    # Trailing slash redirect works cleanly.
    redir = player.get(f"/arcade/w/{ticket}", follow_redirects=False)
    assert redir.status_code == 307
    assert redir.headers["location"] == f"/arcade/w/{ticket}/"
    invited = player.get(f"/arcade/w/{ticket}?room=HALO-42&play=1", follow_redirects=False)
    assert invited.headers["location"] == f"/arcade/w/{ticket}/?room=HALO-42&play=1"

    # Serves HTML + WASM with COOP/COEP/CORP/CSP isolation.
    index = player.get(ticket_path)
    assert index.status_code == 200
    assert b"OpenCE" in index.content
    assert index.text.endswith('<script type="module" async src="cozy-perf-auto.mjs?game=halo-ce"></script>')
    assert player.get(f"{ticket_path}cozy-perf-auto.mjs?game=halo-ce").headers["content-type"].startswith("text/javascript")
    assert index.headers["cross-origin-opener-policy"] == "same-origin"
    assert index.headers["cross-origin-embedder-policy"] == "require-corp"
    assert index.headers["x-content-type-options"] == "nosniff"
    assert player.get(f"{ticket_path}halo.wasm").status_code == 200

    # Streams ephemeral VPS maps & serves profile sync with the returned profile_token.
    manifest = player.get(f"{ticket_path}data/maps.json").json()
    assert manifest["available"] is True
    assert manifest["packs"]["multiplayer"]["available"] is True
    assert player.get(f"{ticket_path}data/maps/bloodgulch.map").content == b"BG" * 64

    prof = player.get(f"{ticket_path}profile", headers={"x-profile-token": body["profile_token"]})
    assert prof.status_code == 200
    assert prof.json()["display_name"] == "Chief"

    # Tampered and expired tickets return 404.
    tampered = ticket[:-1] + ("A" if ticket[-1] != "A" else "B")
    assert player.get(f"/arcade/w/{tampered}/").status_code == 404
    expired = issue_launch_ticket(member.id, "halo-ce", env.digest, ttl_seconds=60)["ticket"]
    future = time.time() + 120
    monkeypatch.setattr("arcade.web_profiles.time.time", lambda: future)
    assert player.get(f"/arcade/w/{expired}/").status_code == 404


def test_arcade_address_on_the_api_host_leads_back_to_the_site(monkeypatch):
    api = TestClient(_make_app(monkeypatch, origin=None).app, base_url=API)
    response = api.get("/arcade", follow_redirects=False)
    assert response.status_code == 307
    assert response.headers["location"] == "https://cozycommons.dev/arcade"


def test_halo_wasm_redirects_across_tickets_to_immutable_compressed_asset(monkeypatch):
    env = _make_app(monkeypatch, origin=PLAYER)
    member_a = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    member_b = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    active = {"u": member_a}
    env.app.dependency_overrides[current_user] = lambda: active["u"]
    monkeypatch.setattr("arcade.store.Store.display_name", lambda _self, _uid: "Spartan")

    api = TestClient(env.app, base_url=API)
    player = TestClient(env.app, base_url=PLAYER)

    t1 = api.post("/arcade/sessions", json={"game": "halo-ce"}).json()["launch_url"].removeprefix(PLAYER)
    active["u"] = member_b
    t2 = api.post("/arcade/sessions", json={"game": "halo-ce"}).json()["launch_url"].removeprefix(PLAYER)
    assert t1 != t2

    r1 = player.get(f"{t1}halo.wasm", follow_redirects=False)
    r2 = player.get(f"{t2}halo.wasm", follow_redirects=False)
    expected_target = f"/arcade/v/{env.digest}/assets/web/halo-ce/halo.wasm"
    assert r1.status_code == 307
    assert r2.status_code == 307
    assert r1.headers["location"] == expected_target
    assert r2.headers["location"] == expected_target
    assert "no-store" in r1.headers["cache-control"]

    # Following the digest-pinned target serves precompressed gzip + long immutable cache + COOP/COEP/CORP.
    wasm = player.get(expected_target, headers={"accept-encoding": "gzip"})
    assert wasm.status_code == 200
    assert wasm.headers["content-type"] == "application/wasm"
    assert wasm.headers["vary"] == "Accept-Encoding"
    assert "immutable" in wasm.headers["cache-control"]
    assert "max-age=31536000" in wasm.headers["cache-control"]
    assert wasm.headers["cross-origin-embedder-policy"] == "require-corp"
    assert wasm.headers["cross-origin-resource-policy"] == "same-origin"
    assert wasm.content.startswith(b"\x00asm\x01\x00\x00\x00")

    # HTML entry and JS overlay remain strictly behind the ticket (no redirect, no-store).
    html = player.get(t1, follow_redirects=False)
    assert html.status_code == 200
    assert "no-store" in html.headers["cache-control"]


def test_handheld_cores_are_cached_across_launches_and_missing_ones_are_plain_404s(monkeypatch):
    from arcade.web_profiles import issue_launch_ticket

    env = _make_app(monkeypatch, origin=PLAYER)
    wasm = b"\x00asm\x01\x00\x00\x00" + b"C" * 2048
    cores = ("cores/mgba/core.wasm", "cores/melonds/melonds.wasm")
    digest = env.pkg_store.publish(web_bundle_package_bytes(game_id="handheld", extra_assets={
        **{f"web/handheld/{name}": (wasm, "application/wasm") for name in cores},
        "web/handheld/cores/mgba/core.mjs": (b"export {}", "text/javascript")}), env.admin.id)["version"]
    player = TestClient(env.app, base_url=PLAYER)
    launches = [f"/arcade/w/{issue_launch_ticket(user, 'handheld', digest)['ticket']}/" for user in ("u-1", "u-2")]
    for name in cores:
        for launch in launches:
            sent = player.get(launch + name, follow_redirects=False)
            assert sent.status_code == 307 and sent.headers["location"] == f"/arcade/v/{digest}/assets/web/handheld/{name}"
        got = player.get(launch + name)
        assert got.content == wasm and "immutable" in got.headers["cache-control"] and got.headers["content-type"] == "application/wasm"
        assert got.headers["cross-origin-resource-policy"] == "same-origin" and got.headers["cross-origin-embedder-policy"] == "require-corp"
    script = player.get(launch + "cores/mgba/core.mjs", follow_redirects=False)
    assert script.status_code == 200 and "no-store" in script.headers["cache-control"]
    for missing in ("cores/melonds/melonds-mt.wasm", "cores/melonds/core.wasm"):
        assert player.get(launch + missing, follow_redirects=False).status_code == 404


def test_main_middleware_preserves_cache_control_for_versioned_arcade_assets(monkeypatch):
    import asyncio
    import importlib
    import sys
    from unittest.mock import MagicMock
    from starlette.responses import Response as StarletteResponse

    was_loaded = "main" in sys.modules
    if not was_loaded:
        monkeypatch.setenv("SUPABASE_URL", "http://127.0.0.1:54321")
        monkeypatch.setenv("SUPABASE_SERVICE_KEY", "test-service-key")
        monkeypatch.setattr("supabase.create_client", lambda *_a, **_kw: MagicMock())
        monkeypatch.setattr("supabase_http.create_resilient_supabase_client", lambda *_a, **_kw: MagicMock())
    try:
        commons_main = importlib.import_module("main")

        async def _run(path: str, initial_cc: str) -> str:
            req = SimpleNamespace(url=SimpleNamespace(path=path))
            async def _next(_req):
                return StarletteResponse(b"ok", headers={"Cache-Control": initial_cc})
            resp = await commons_main.private_admin_responses(req, _next)
            return resp.headers.get("Cache-Control", "")

        digest = "a" * 64
        assert asyncio.run(_run(f"/arcade/v/{digest}/assets/web/halo-ce/halo.wasm", "private, max-age=31536000, immutable")) == "private, max-age=31536000, immutable"
        assert asyncio.run(_run("/arcade/guest/catalog", "public, max-age=30, stale-while-revalidate=300")) == "public, max-age=30, stale-while-revalidate=300"
        assert asyncio.run(_run("/arcade/guest/sessions", "public, max-age=30")) == "private, no-store"
        assert asyncio.run(_run(f"/arcade/v/{digest}/player/ruffle.js", "private, max-age=21600, immutable")) == "private, max-age=21600, immutable"
        assert asyncio.run(_run(f"/arcade/v/{digest}/compat/state", "public, max-age=60")) == "private, no-store"
        assert asyncio.run(_run("/arcade/w/wl.abc.def/halo.wasm", "public, max-age=60")) == "private, no-store"
    finally:
        if not was_loaded:
            sys.modules.pop("main", None)


def test_black_ops_rank_syncs_with_its_own_token_only(monkeypatch):
    import base64
    from arcade.web_profiles import WebProfileStore, issue_profile_token

    env = _make_app(monkeypatch, origin=PLAYER)
    env.app.state.arcade_web_profiles = WebProfileStore(env.client)
    api = TestClient(env.app, base_url=API)
    alice = {"x-profile-token": issue_profile_token("alice-user", "bo1")["token"]}
    bob = {"x-profile-token": issue_profile_token("bob-user", "bo1")["token"]}
    halo = {"x-profile-token": issue_profile_token("alice-user", "halo-ce")["token"]}
    save = {"base_rev": 0, "files": {"save/progress.bin": base64.b64encode(bytes(39272)).decode("ascii")}}

    assert api.get("/arcade/bo1/profile").status_code == 401
    assert api.put("/arcade/bo1/profile", headers=halo, json=save).status_code == 401
    assert api.put("/arcade/bo1/profile", headers=alice, json=save).json()["rev"] == 1
    assert api.put("/arcade/bo1/profile", headers=alice, json=save).status_code == 409
    assert api.get("/arcade/bo1/profile", headers=alice).json()["files"] == save["files"]
    assert api.get("/arcade/bo1/profile", headers=bob).json()["files"] == {}
