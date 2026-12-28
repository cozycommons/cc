"""Backend tests for Cozy Arcade Kids profile preferences and embeddable Kids web_bundles."""
import hashlib
import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import kids_files
from arcade.package import Package
from arcade.package_store import check_games, summary
from arcade.routes import current_user, package, router, store
from arcade.store import DEFAULTS, DEFAULT_XML, KIDS_DEFAULTS, upgrade
from arcade.web_profiles import issue_launch_ticket
from tests.test_arcade_agent_tools import Client


class FakeProfiles:
    def __init__(self):
        self.rows: dict[str, dict] = {}

    def profile(self, user_id: str) -> dict:
        row = self.rows.setdefault(
            user_id,
            {"settings": dict(DEFAULTS), "legacy_settings": DEFAULT_XML, "avatar": None},
        )
        return {
            "settings": upgrade({**DEFAULTS, **row["settings"]}),
            "legacy_settings": row["legacy_settings"],
            "avatar": row["avatar"],
        }

    def save_profile(self, user_id: str, settings: dict, legacy_settings: str | None = None, avatar: str | None = None):
        row = self.rows.setdefault(
            user_id,
            {"settings": dict(DEFAULTS), "legacy_settings": DEFAULT_XML, "avatar": None},
        )
        row["settings"] = settings
        if legacy_settings is not None:
            row["legacy_settings"] = legacy_settings
        if avatar is not None:
            row["avatar"] = avatar or None


def build_kids_and_adult_bundle(tmp_path) -> Package:
    assets: dict[str, dict] = {}
    blobs: dict[str, bytes] = {}

    def add_asset(key: str, data: bytes, ctype: str) -> None:
        digest = hashlib.sha256(data).hexdigest()
        blobs[digest] = data
        assets[key] = {"file": digest, "content_type": ctype}

    add_asset("web/kids-puzzle/index.html", b"<!doctype html><title>Kids Puzzle</title>", "text/html; charset=utf-8")
    add_asset("web/halo-ce/index.html", b"<!doctype html><title>Halo</title>", "text/html; charset=utf-8")

    manifest = {
        "version": 3,
        "games": {
            "kids-puzzle": {
                "title": "Bubble Meadow",
                "kind": "web_bundle",
                "group": "Kids",
                "entry": "web/kids-puzzle/index.html",
                "web_root": "web/kids-puzzle/",
                "frame_rates": [0],
                "callbacks": {},
            },
            "halo-ce": {
                "title": "Halo: Combat Evolved",
                "kind": "web_bundle",
                "group": "Xbox Games",
                "entry": "web/halo-ce/index.html",
                "web_root": "web/halo-ce/",
                "frame_rates": [0, 60],
                "callbacks": {},
            },
        },
        "origins": {},
        "assets": assets,
        "api_hosts": [],
        "wire_key": "test-kids-key",
    }

    root = tmp_path / "pkg"
    (root / "files").mkdir(parents=True)
    (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    for digest, data in blobs.items():
        (root / "files" / digest).write_bytes(data)
    return Package(root, digest="a" * 64)


def test_kids_profile_endpoint_updates_only_kids_and_survives_desktop_saves():
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    state = FakeProfiles()
    app.dependency_overrides[store] = lambda: state
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    client = TestClient(app)

    # Default profile includes kids defaults
    initial = client.get("/arcade/profile").json()
    assert initial["kids"] == KIDS_DEFAULTS

    # Update desktop setting first
    assert client.put("/arcade/profile", json={**initial, "das_ms": 150}).status_code == 200

    # Update Kids settings via dedicated endpoint
    resp = client.put("/arcade/profile/kids", json={
        "hidden_ids": ["bubble-meadow", "bubble-meadow"],
        "hold_to_exit": False,
        "muted": True,
        "preset": "toddler",
    })
    assert resp.status_code == 200
    assert resp.json() == {
        "hidden_ids": ["bubble-meadow"],
        "hold_to_exit": False,
        "muted": True,
        "preset": "toddler",
    }

    # Desktop fields remain intact
    after_kids = client.get("/arcade/profile").json()
    assert after_kids["das_ms"] == 150
    assert after_kids["kids"]["preset"] == "toddler"

    # A legacy desktop PUT without `kids` preserves saved Kids settings
    desktop_only = {k: v for k, v in after_kids.items() if k != "kids"}
    desktop_only["arr_ms"] = 17
    res2 = client.put("/arcade/profile", json=desktop_only)
    assert res2.status_code == 200
    assert res2.json()["arr_ms"] == 17
    assert res2.json()["kids"]["preset"] == "toddler"
    assert res2.json()["kids"]["hidden_ids"] == ["bubble-meadow"]

    # Validation rejects malformed game IDs and unknown fields
    assert client.put("/arcade/profile/kids", json={"hidden_ids": ["Bad Id!"]}).status_code == 422
    assert client.put("/arcade/profile/kids", json={"unknown": 1}).status_code == 422


def test_kids_web_bundle_allows_frame_ancestors_on_member_ticket_only(tmp_path, monkeypatch):
    bundle = build_kids_and_adult_bundle(tmp_path)
    monkeypatch.setenv("ARCADE_PACKAGE_PATH", str(bundle.root))
    monkeypatch.setenv("CORS_EXTRA_ORIGINS", "https://app.example.test")

    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    app.state.mcp_supabase = Client()
    app.dependency_overrides[package] = lambda: bundle

    # Pin local package digest so _resolve_share_bundle matches
    from arcade import routes as arcade_routes
    monkeypatch.setattr(arcade_routes, "_resolve_share_bundle", lambda req, digest: bundle)

    client = TestClient(app)

    kids_ticket = issue_launch_ticket("alice", "kids-puzzle", bundle.digest)["ticket"]
    kids_resp = client.get(f"/arcade/w/{kids_ticket}/")
    assert kids_resp.status_code == 200
    kids_csp = kids_resp.headers["content-security-policy"]
    ancestors = kids_csp.split("frame-ancestors ")[1].split()
    assert "'none'" not in ancestors
    assert ancestors[-1] == "https://app.example.test"

    # Non-Kids web_bundle keeps strict frame-ancestors 'none'
    adult_ticket = issue_launch_ticket("alice", "halo-ce", bundle.digest)["ticket"]
    adult_resp = client.get(f"/arcade/w/{adult_ticket}/")
    assert adult_resp.status_code == 200
    assert "frame-ancestors 'none'" in adult_resp.headers["content-security-policy"]


def test_pokemon_allows_kids_frame_on_member_ticket_without_kids_boost_and_blocks_shares(tmp_path, monkeypatch):
    bundle = build_kids_and_adult_bundle(tmp_path)
    html = b'<!doctype html><html><head><meta name="cozy-load" content="14"></head><body><script src="play.js"></script></body></html>'
    digest = hashlib.sha256(html).hexdigest()
    (bundle.root / "files" / digest).write_bytes(html)
    manifest = json.loads((bundle.root / "manifest.json").read_text(encoding="utf-8"))
    manifest["assets"]["web/pokemon-gen1/index.html"] = {"file": digest, "content_type": "text/html; charset=utf-8"}
    manifest["games"]["pokemon-gen1"] = {
        "title": "Pokémon",
        "kind": "web_bundle",
        "group": "Handheld Games",
        "entry": "web/pokemon-gen1/index.html",
        "web_root": "web/pokemon-gen1/",
        "frame_rates": [0, 60],
        "callbacks": {},
    }
    (bundle.root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    bundle = Package(bundle.root, digest=bundle.digest)

    monkeypatch.setenv("ARCADE_PACKAGE_PATH", str(bundle.root))
    monkeypatch.setenv("CORS_EXTRA_ORIGINS", "https://app.example.test")

    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    app.state.mcp_supabase = Client()
    app.dependency_overrides[package] = lambda: bundle

    from arcade import routes as arcade_routes
    monkeypatch.setattr(arcade_routes, "_resolve_share_bundle", lambda req, digest: bundle)

    client = TestClient(app)

    ticket = issue_launch_ticket("alice", "pokemon-gen1", bundle.digest)["ticket"]
    member_resp = client.get(f"/arcade/w/{ticket}/")
    assert member_resp.status_code == 200
    csp = member_resp.headers["content-security-policy"]
    ancestors = csp.split("frame-ancestors ")[1].split(";")[0].split()
    assert "'none'" not in ancestors
    assert ancestors[-1] == "https://app.example.test"
    assert "cozy-kids-boost.js" not in member_resp.text
    assert 'src="cozy-load.js"' in member_resp.text
    assert 'src="cozy-perf-auto.mjs?game=pokemon-gen1"' in member_resp.text

    # Public shares never allow framing even for pokemon-gen1.
    from arcade.shares import WebShareStore
    shares = WebShareStore(None)
    share = shares.create(game="pokemon-gen1", digest=bundle.digest, created_by="alice", ttl_hours=1)
    app.dependency_overrides[arcade_routes.web_share_store] = lambda: shares
    share_resp = client.get(f"/arcade/s/{share['code']}/")
    assert share_resp.status_code == 200
    assert "frame-ancestors 'none'" in share_resp.headers["content-security-policy"]


def test_kids_launch_link_is_https_behind_the_tls_proxy(tmp_path, monkeypatch):
    monkeypatch.delenv("ARCADE_PLAYER_ORIGIN", raising=False)
    bundle = build_kids_and_adult_bundle(tmp_path)
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides[package] = lambda: bundle
    app.dependency_overrides[store] = lambda: SimpleNamespace(display_name=lambda user_id: "Alice")
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")

    seen_by_app = TestClient(app, base_url="http://api.example.test")
    launched = seen_by_app.post("/arcade/sessions", json={"game": "kids-puzzle"})

    assert launched.json()["launch_url"].startswith("https://api.example.test/arcade/w/")


def test_age_band_reaches_the_shelf_and_rejects_unknown_values(tmp_path):
    bundle = build_kids_and_adult_bundle(tmp_path)
    game = bundle.games["kids-puzzle"]
    game["age_band"] = "toddler"
    check_games(bundle)
    listed = {row["id"]: row.get("age_band") for row in summary(bundle)}
    assert listed == {"kids-puzzle": "toddler", "halo-ce": None}

    for bad in ("baby", ["toddler"], 2):
        game["age_band"] = bad
        with pytest.raises(ValueError, match="age band"):
            check_games(bundle)


def test_a_package_holds_up_to_64_games(tmp_path):
    bundle = build_kids_and_adult_bundle(tmp_path)
    entry = bundle.games["kids-puzzle"]["entry"]

    def fill(count):
        bundle.manifest["games"] = {
            f"game-{n}": {"title": f"Game {n}", "entry": entry, "frame_rates": [0], "callbacks": {}} for n in range(count)
        }

    fill(64)
    check_games(bundle)
    for count in (0, 65):
        fill(count)
        with pytest.raises(ValueError, match="between 1 and 64 games"):
            check_games(bundle)


def test_kids_web_bundle_injects_immutable_base_href_and_keeps_monitor_on_ticket(tmp_path, monkeypatch):
    bundle = build_kids_and_adult_bundle(tmp_path)
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    app.state.mcp_supabase = Client()
    app.dependency_overrides[package] = lambda: bundle
    from arcade import routes as arcade_routes
    monkeypatch.setattr(arcade_routes, "_resolve_share_bundle", lambda req, digest: bundle)

    client = TestClient(app)
    kids_ticket = issue_launch_ticket("alice", "kids-puzzle", bundle.digest)["ticket"]
    kids_resp = client.get(f"/arcade/w/{kids_ticket}/")
    assert kids_resp.status_code == 200
    assert f'<base href="/arcade/v/{bundle.digest}/assets/web/kids-puzzle/">' in kids_resp.text
    assert f'src="/arcade/w/{kids_ticket}/cozy-perf-auto.mjs?game=kids-puzzle"' in kids_resp.text

    adult_ticket = issue_launch_ticket("alice", "halo-ce", bundle.digest)["ticket"]
    adult_resp = client.get(f"/arcade/w/{adult_ticket}/")
    assert adult_resp.status_code == 200
    assert "<base " not in adult_resp.text
    assert adult_resp.text.endswith('<script type="module" async src="cozy-perf-auto.mjs?game=halo-ce"></script>')


def test_kids_session_launch_skips_display_name_db_lookup(tmp_path):
    bundle = build_kids_and_adult_bundle(tmp_path)
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides[package] = lambda: bundle
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    calls = []

    def fail_display_name(_user_id):
        calls.append(_user_id)
        raise AssertionError("Kids launches should not query display_name")

    app.dependency_overrides[store] = lambda: SimpleNamespace(display_name=fail_display_name)
    client = TestClient(app)
    res = client.post("/arcade/sessions", json={"game": "kids-puzzle"})
    assert res.status_code == 200
    assert res.json()["kind"] == "web_bundle"
    assert calls == []


def test_package_catalog_falls_back_when_role_lookup_is_temporarily_unavailable(tmp_path, monkeypatch):
    from fastapi import HTTPException
    from arcade import routes as arcade_routes

    bundle = build_kids_and_adult_bundle(tmp_path)
    monkeypatch.setattr(arcade_routes, "local_package", lambda: bundle)

    def failing_role(_client, _uid):
        raise HTTPException(503, "Account roles are temporarily unavailable.")

    monkeypatch.setattr(arcade_routes, "user_role", failing_role)
    app = FastAPI()
    app.state.mcp_supabase = Client()
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    client = TestClient(app)
    res = client.get("/arcade/package")
    assert res.status_code == 200
    body = res.json()
    assert body["installed"] is True
    assert body["can_install"] is False
    assert {g["id"] for g in body["games"]} == {"kids-puzzle", "halo-ce"}


def test_kids_shared_blobs_importmap_boost_and_blob_isolation(tmp_path, monkeypatch):
    from arcade import routes as arcade_routes
    from arcade.package_store import precompress

    three_js = b"export const Scene = class {};" * 80
    words_js = b"window.KidsWord = {};" * 10
    cat_mp3 = b"ID3FAKECAT" * 30
    swf_secret = b"CWS\x0aPRIVATE_FLASH"
    html_doc = (
        b'<!doctype html><html><head><link rel="modulepreload" href="./vendor/three.js" /></head>'
        b'<body><script src="./words.js"></script><script type="module" src="./game.js"></script></body></html>'
    )

    assets: dict[str, dict] = {}
    blobs: dict[str, bytes] = {}

    def add(key: str, data: bytes, ctype: str) -> str:
        sha = hashlib.sha256(data).hexdigest()
        blobs[sha] = data
        assets[key] = {"file": sha, "content_type": ctype}
        return sha

    three_sha = add("web/kids-a/vendor/three.js", three_js, "text/javascript; charset=utf-8")
    add("web/kids-b/vendor/three.js", three_js, "text/javascript; charset=utf-8")
    words_sha = add("web/kids-a/words.js", words_js, "text/javascript; charset=utf-8")
    add("web/kids-b/words.js", words_js, "text/javascript; charset=utf-8")
    cat_sha = add("web/kids-a/audio/call-cat.mp3", cat_mp3, "audio/mpeg")
    add("web/kids-b/audio/call-cat.mp3", cat_mp3, "audio/mpeg")
    add("web/kids-a/index.html", html_doc, "text/html; charset=utf-8")
    add("web/kids-b/index.html", html_doc, "text/html; charset=utf-8")
    swf_sha = add("classic/secret/game.swf", swf_secret, "application/x-shockwave-flash")

    manifest = {
        "version": 3,
        "games": {
            "kids-a": {"title": "Kids A", "kind": "web_bundle", "group": "Kids", "entry": "web/kids-a/index.html", "web_root": "web/kids-a/", "frame_rates": [0], "callbacks": {}},
            "kids-b": {"title": "Kids B", "kind": "web_bundle", "group": "Kids", "entry": "web/kids-b/index.html", "web_root": "web/kids-b/", "frame_rates": [0], "callbacks": {}},
            "secret": {"title": "Secret", "kind": "flash", "entry": "classic/secret/game.swf", "frame_rates": [0], "callbacks": {}},
        },
        "origins": {},
        "assets": assets,
        "api_hosts": [],
        "wire_key": "test-kids-key",
    }
    root = tmp_path / "pkg-shared"
    (root / "files").mkdir(parents=True)
    (root / "player").mkdir(parents=True)
    (root / "player" / "ruffle.js").write_bytes(b"ruffle")
    (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    for sha, data in blobs.items():
        (root / "files" / sha).write_bytes(data)
    bundle = Package(root, digest="b" * 64)
    precompress(bundle)

    app = FastAPI()
    app.state.mcp_supabase = Client()
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    monkeypatch.setattr(arcade_routes, "local_package", lambda: bundle)
    monkeypatch.setattr(arcade_routes, "user_role", lambda _c, _u: "member")
    monkeypatch.setattr(arcade_routes, "_resolve_share_bundle", lambda _r, _d: bundle)
    client = TestClient(app)

    pkg = client.get("/arcade/package").json()
    three_url = f"/arcade/b/{three_sha}.js"
    boost_url = kids_files.BOOST_URL
    assert three_url in pkg["kids_preload"]
    assert boost_url in pkg["kids_preload"]

    ticket = issue_launch_ticket("alice", "kids-a", bundle.digest)["ticket"]
    page = client.get(f"/arcade/w/{ticket}/")
    assert page.status_code == 200
    assert '<script type="importmap">' in page.text
    assert three_url in page.text
    assert f'src="/arcade/b/{words_sha}.js"' in page.text
    assert f'"call-cat.mp3":"{cat_sha}"' in page.text
    assert f'<script src="{boost_url}"></script>' in page.text
    assert "'sha256-" in page.headers["content-security-policy"]
    assert "'unsafe-inline'" not in page.headers["content-security-policy"].split("script-src ")[1].split(";")[0]

    # Shared web blobs serve compressed + immutable; private Flash SWF blobs are strictly 404.
    got_three = client.get(three_url, headers={"accept-encoding": "gzip"})
    assert got_three.status_code == 200
    assert got_three.content == three_js
    assert "immutable" in got_three.headers["cache-control"]
    assert got_three.headers["content-encoding"] == "gzip"

    got_boost = client.get(boost_url, headers={"accept-encoding": "gzip"})
    assert got_boost.status_code == 200
    assert "cozy-kids-blobs" in got_boost.text
    assert "immutable" in got_boost.headers["cache-control"]

    # Pages opened before the move still ask for both by version.
    assert client.get(f"/arcade/v/{bundle.digest}/b/{three_sha}.js").content == three_js
    assert client.get(f"/arcade/v/{bundle.digest}/cozy-kids-boost.js").content == kids_files.BOOST
    assert client.get(f"/arcade/b/{swf_sha}.js").status_code == 404
    assert client.get(f"/arcade/v/{bundle.digest}/b/{swf_sha}.js").status_code == 404
    assert client.get(f"/arcade/v/{bundle.digest}/b/{swf_sha}.swf").status_code == 404
