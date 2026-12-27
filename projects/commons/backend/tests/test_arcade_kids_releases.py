"""An arcade release must not make a child's tablet download files that did not change."""
import hashlib
import json
import re
import time
from html.parser import HTMLParser
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import kids_files
from arcade import routes as arcade_routes
from arcade.origin import PLAYER_PATH
from arcade.package import Package
from arcade.package_store import PackageStore
from arcade.routes import current_user, router
from arcade.web_profiles import issue_launch_ticket
from tests.test_arcade_agent_tools import Client

JS = "text/javascript"
THREE = b"export class Scene {}"
STAGE = b"import { Scene } from './vendor/three.js';\nexport const stage = Scene;"
MODELS = b"import { stage } from './stage.js';\nexport { Scene } from \"./vendor/three.js\";"
PAGE = (
    b'<!doctype html><html><head><link rel="modulepreload" href="./vendor/three.js" />'
    b'<link rel="modulepreload" href="./stage.js" /><link rel="stylesheet" href="./style.css" /></head>'
    b'<body><script src="./words.js"></script><script type="module" src="./game.js"></script></body></html>'
)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def kids_game(game_code: bytes = b"import './models.js';", **changed: bytes) -> dict[str, bytes]:
    return {
        "index.html": PAGE, "vendor/three.js": THREE, "stage.js": STAGE, "models.js": MODELS,
        "words.js": b"window.KidsWord = {};", "style.css": b"body { margin: 0 }", "game.js": game_code,
        "audio/call-cat.mp3": b"cat", "audio/zh-cat.mp3": b"zh cat", **changed,
    }


def release(root, digest: str, games: dict[str, dict[str, bytes]]) -> Package:
    (root / "files").mkdir(parents=True)
    assets = {}
    for game_id, files in games.items():
        for name, data in files.items():
            (root / "files" / sha(data)).write_bytes(data)
            kind = "text/html" if name.endswith(".html") else "audio/mpeg" if name.endswith(".mp3") else JS
            assets[f"web/{game_id}/{name}"] = {"file": sha(data), "content_type": kind}
    manifest = {"version": 3, "assets": assets, "games": {
        game_id: {"title": game_id, "kind": "web_bundle", "group": "Xbox Games" if game_id == "halo-ce" else "Kids",
                  "entry": f"web/{game_id}/index.html", "web_root": f"web/{game_id}/", "frame_rates": [0], "callbacks": {}}
        for game_id in games}}
    (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return Package(root, digest=digest * 64)


@pytest.fixture
def arcade(tmp_path):
    before = release(tmp_path / "a", "a", {
        "bath-time": kids_game(), "bus-ride": kids_game(b"import './stage.js';"), "halo-ce": {"index.html": PAGE, "engine.js": b"halo"}})
    after = release(tmp_path / "b", "b", {
        "bath-time": kids_game(b"import './models.js'; // new", **{"audio/zh-cat.mp3": b"zh cat again"}),
        "bus-ride": kids_game(b"import './stage.js';"), "halo-ce": {"index.html": PAGE, "engine.js": b"halo"}})
    loaded = {before.digest: before, after.digest: after}
    packages = SimpleNamespace(loaded=loaded, active=before.digest, version=loaded.get, current=lambda: loaded.get(packages.active),
                               confirm_active=lambda digest: digest == packages.active)
    app = FastAPI()
    app.state.mcp_supabase = Client()
    app.state.arcade_packages = packages
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    return SimpleNamespace(client=TestClient(app), packages=packages, before=before, after=after)


def open_game(arcade, bundle: Package, game: str = "bath-time") -> str:
    ticket = issue_launch_ticket("alice", game, bundle.digest)["ticket"]
    page = arcade.client.get(f"/arcade/w/{ticket}/")
    assert page.status_code == 200
    return page.text


def requested(html: str) -> set[str]:
    return set(re.findall(r'/arcade/b/[0-9a-f]{64}\.\w+', html))


def importmap(html: str) -> dict:
    return json.loads(re.search(r'<script type="importmap">(.*?)</script>', html).group(1))


def config(html: str) -> dict:
    return json.loads(re.search(r'id="cozy-kids-blobs">(.*?)</script>', html).group(1))


class Scripts(HTMLParser):
    """The text of every script in a page."""

    def __init__(self, html: str):
        super().__init__()
        self.found, self.inside = [], False
        self.feed(html)
        self.close()

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.inside = True
            self.found.append("")

    def handle_endtag(self, tag):
        if tag == "script":
            self.inside = False

    def handle_data(self, data):
        if self.inside:
            self.found[-1] += data


def test_a_release_keeps_the_address_of_every_file_it_did_not_change(arcade):
    first = open_game(arcade, arcade.before)
    arcade.packages.active = arcade.after.digest
    second = open_game(arcade, arcade.after)
    unchanged = {f"/arcade/b/{sha(data)}.js" for data in (THREE, STAGE, MODELS, b"window.KidsWord = {};")} \
        | {f"/arcade/b/{sha(b'body { margin: 0 }')}.css", kids_files.BOOST_URL}
    assert requested(first) == requested(second) == unchanged
    assert config(first)["audio"]["call-cat.mp3"] == config(second)["audio"]["call-cat.mp3"] == sha(b"cat")
    assert config(first)["audio"]["zh-cat.mp3"] != config(second)["audio"]["zh-cat.mp3"]
    for url in unchanged:
        got = arcade.client.get(url)
        assert got.status_code == 200 and "immutable" in got.headers["cache-control"]


def test_the_shelf_warms_only_addresses_that_games_ask_for(arcade):
    preload = arcade.client.get("/arcade/package").json()["kids_preload"]
    assert f"/arcade/b/{sha(THREE)}.js" in preload and kids_files.BOOST_URL in preload
    assert set(preload) <= requested(open_game(arcade, arcade.before)) | requested(open_game(arcade, arcade.before, "bus-ride"))


def test_moved_modules_find_their_imports_and_the_entry_works_without_an_import_map(arcade):
    html = open_game(arcade, arcade.before)
    base = f"/arcade/v/{arcade.before.digest}/assets/web/bath-time/"
    three, stage, models = (f"/arcade/b/{sha(data)}.js" for data in (THREE, STAGE, MODELS))
    links = importmap(html)
    assert links["imports"][base + "models.js"] == models
    assert links["scopes"] == {stage: {"/arcade/b/vendor/three.js": three},
                               models: {"/arcade/b/stage.js": stage, "/arcade/b/vendor/three.js": three}}
    assert '<script type="module" src="./game.js">' in html
    assert base + "game.js" not in links["imports"]


@pytest.mark.parametrize("code", [
    b"const here = import.meta.url;", b"import('./late.js');", b"import './missing.js';", b"const me = document.currentScript.src;",
])
def test_a_script_that_needs_its_own_address_keeps_it(tmp_path, code):
    bundle = release(tmp_path / "c", "c", {"bath-time": kids_game(**{"stage.js": code, "late.js": b"export {};"})})
    page = kids_files.page(bundle, "web/bath-time/", PAGE)
    assert "stage.js" not in page.urls and b'href="./stage.js"' in page.html
    base = f"/arcade/v/{bundle.digest}/assets/web/bath-time/"
    assert json.loads(page.importmap)["scopes"][page.urls["models.js"]]["/arcade/b/stage.js"] == base + "stage.js"


def test_modules_in_folders_and_twins_keep_working(tmp_path):
    files = kids_game(b"import './a/part.js'; import './b/part.js';", **{
        "a/part.js": b"import '../util.js';", "b/part.js": b"import '../util.js';", "util.js": b"export {};"})
    page = kids_files.page(release(tmp_path / "d", "d", {"bath-time": files}), "web/bath-time/", PAGE)
    assert len({"a/part.js", "b/part.js"} & page.urls.keys()) == 1
    moved = page.urls.get("a/part.js") or page.urls["b/part.js"]
    assert json.loads(page.importmap)["scopes"][moved] == {"/arcade/util.js": page.urls["util.js"]}


def test_only_kids_files_are_served_without_a_version(arcade):
    for data in (b"halo", b"never published"):
        got = arcade.client.get(f"/arcade/b/{sha(data)}.js")
        assert got.status_code == 404 and got.headers["cache-control"] == "no-store"
    assert arcade.client.get(f"/arcade/b/{sha(THREE)}.exe").status_code == 404


def test_a_restarted_server_loads_the_active_version_for_a_file(arcade):
    arcade.packages.loaded.clear()
    arcade.packages.current = lambda: arcade.before
    assert arcade.client.get(f"/arcade/b/{sha(THREE)}.js").content == THREE


def test_only_a_page_of_the_active_version_may_clear_out_old_clips(arcade):
    arcade.packages.active = arcade.after.digest
    assert config(open_game(arcade, arcade.after))["active"] is True
    assert config(open_game(arcade, arcade.before))["active"] is False
    kept = arcade.client.get(f"/arcade/v/{arcade.after.digest}/cozy-kids-voices.json")
    assert kept.json() == sorted(sha(data)[:kids_files.KEEP_CHARS] for data in (b"cat", b"zh cat", b"zh cat again"))
    assert "immutable" in kept.headers["cache-control"]


def test_a_page_learns_when_a_newer_version_went_live_but_not_which(arcade):
    ask = lambda digest: arcade.client.get(f"/arcade/v/{digest}/cozy-kids-active")
    assert ask(arcade.before.digest).json() == {"active": True}
    arcade.packages.active = arcade.after.digest
    old = ask(arcade.before.digest)
    assert old.json() == {"active": False} and old.headers["cache-control"] == "no-store"
    assert ask(arcade.after.digest).json() == {"active": True}


def test_an_unknown_version_is_not_active_and_costs_no_query(arcade):
    arcade.packages.confirm_active = lambda digest: pytest.fail("asked the database")
    assert arcade.client.get(f"/arcade/v/{'f' * 64}/cozy-kids-active").json() == {"active": False}


def test_the_active_check_does_not_trust_a_cached_answer(tmp_path):
    client = Client()
    store = PackageStore(client, cache_dir=tmp_path)
    store.active, store.checked_at = "a" * 64, time.monotonic()
    client.tables["arcade_package"] = [{"singleton": True, "digest": "b" * 64}]
    assert store.active_digest() == "a" * 64
    assert not store.confirm_active("a" * 64) and store.confirm_active("b" * 64)
    client.tables["arcade_package"] = []
    assert not store.confirm_active("a" * 64)


def test_a_page_opened_before_the_move_still_gets_the_script_and_its_clips(arcade):
    root = f"/arcade/v/{arcade.before.digest}"
    assert arcade.client.get(f"{root}/cozy-kids-boost.js").content == kids_files.BOOST
    assert arcade.client.get(f"{root}/b/{sha(b'cat')}.mp3").content == b"cat"


def test_the_warm_page_runs_only_its_own_script_inside_commons(arcade, monkeypatch):
    monkeypatch.setenv("CORS_EXTRA_ORIGINS", "https://commons.example")
    page = arcade.client.get("/arcade/w/kids-warm")
    policy = page.headers["content-security-policy"]
    [script] = Scripts(page.text).found
    assert arcade_routes._script_hash(script) in policy and "unsafe-inline" not in policy
    assert "default-src 'none'" in policy and "connect-src" not in policy
    parents = [urlsplit(parent) for parent in policy.split("frame-ancestors ")[1].split(";")[0].split()]
    assert any((parent.scheme, parent.netloc) == ("https", "commons.example") for parent in parents)


def test_the_player_origin_serves_the_new_addresses():
    for path in (f"/arcade/b/{'0' * 64}.js", f"/arcade/v/{'0' * 64}/cozy-kids-voices.json",
                 f"/arcade/v/{'0' * 64}/cozy-kids-active", "/arcade/w/kids-warm"):
        assert PLAYER_PATH.match(path)
    assert not PLAYER_PATH.match("/arcade/b/secrets.js")
