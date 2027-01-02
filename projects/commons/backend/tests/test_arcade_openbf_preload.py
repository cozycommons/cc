"""Battlefront's engine keeps its address between releases, and the lobby can download a map with a ticket that does no more."""
import base64
import hashlib
import json
import re
from types import SimpleNamespace
from urllib.parse import SplitResult, parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient

from arcade import openbf_rooms, routes as arcade_routes
from arcade.origin import PLAYER_PATH, PlayerOriginGuard
from arcade.package_store import PackageStore
from arcade.routes import current_user_live_arcade, router
from arcade.web_profiles import PRELOAD_SCOPE, issue_launch_ticket, issue_profile_token, renew_launch_ticket, verify_launch_ticket
from tests.routed_app import routed_app
from tests.test_arcade_agent_tools import Client
from tests.test_arcade_web_shares import API, PLAYER, web_bundle_package_bytes

JS = "text/javascript"
WASM = b"\x00asm\x01\x00\x00\x00" + b"engine" * 400
GLUE = b"export default function init() {}"
# What the real launcher imports. Commons serves these three beside the launch page, and no package contains them.
NEIGHBOURS = ("cozy-range-stream.mjs", "cozy-session.mjs", "cozy-sha256.mjs")
LAUNCHER = "".join(f"import * as m{n} from './{name}';\n" for n, name in enumerate(NEIGHBOURS)).encode() + b"import('./pkg/game.js');"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def release(packages: PackageStore, **changed: bytes) -> str:
    files = {
        "pkg/game_bg.wasm": (WASM, "application/octet-stream"), "pkg/game.js": (GLUE, "application/octet-stream"),
        "cozy-openbf.js": (LAUNCHER, "application/octet-stream"),
        "notes.json": (b"{}", "application/json"), "start.html": (b"<!doctype html><title>Start</title>", "text/html"),
        "style.css": (b"body{}", "text/css"),
    }
    files |= {name: (data, files[name][1]) for name, data in changed.items()}
    return packages.publish(web_bundle_package_bytes(
        game_id="openbf", extra_assets={f"web/openbf/{name}": found for name, found in files.items()}), "admin")["version"]


def arcade_app(monkeypatch, origin: str | None = PLAYER):
    if origin:
        monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", origin)
    else:
        monkeypatch.delenv("ARCADE_PLAYER_ORIGIN", raising=False)
    monkeypatch.delenv("CORS_EXTRA_ORIGINS", raising=False)
    supabase = Client()
    packages = PackageStore(supabase)
    app = routed_app((router, "/arcade"))
    app.state.mcp_supabase, app.state.arcade_packages = supabase, packages
    app.add_middleware(PlayerOriginGuard, origin=origin)
    app.dependency_overrides[current_user_live_arcade] = lambda: SimpleNamespace(id="alice", email_confirmed_at="2026-01-01T00:00:00Z")
    return SimpleNamespace(app=app, packages=packages, api=TestClient(app, base_url=API), player=TestClient(app, base_url=origin or API))


@pytest.fixture
def env(monkeypatch):
    return arcade_app(monkeypatch)


def address(env, digest: str, path: str) -> str:
    ticket = issue_launch_ticket("alice", "openbf", digest)["ticket"]
    moved = env.player.get(f"/arcade/w/{ticket}/{path}", follow_redirects=False)
    assert moved.status_code == 307
    assert moved.headers["cache-control"] == "private, no-store"
    assert moved.headers["cross-origin-embedder-policy"] == "require-corp"
    return moved.headers["location"]


def check_kept_for_good(reply, body: bytes, media: str):
    assert reply.status_code == 200 and reply.content == body
    assert reply.headers["content-type"].startswith(media)
    assert reply.headers["cache-control"] == "private, max-age=31536000, immutable"
    for name, value in (("cross-origin-opener-policy", "same-origin"), ("cross-origin-embedder-policy", "require-corp"),
                        ("cross-origin-resource-policy", "same-origin"), ("referrer-policy", "no-referrer"), ("x-content-type-options", "nosniff")):
        assert reply.headers[name] == value


def test_an_unrelated_release_moves_no_engine_file(env):
    first = release(env.packages)
    before = {path: address(env, first, path) for path in ("pkg/game_bg.wasm", "pkg/game.js")}
    assert before["pkg/game_bg.wasm"] == f"/arcade/b/{sha(WASM)}.wasm"
    assert before["pkg/game.js"] == f"/arcade/b/{sha(GLUE)}.js"
    check_kept_for_good(env.player.get(before["pkg/game_bg.wasm"]), WASM, "application/wasm")
    check_kept_for_good(env.player.get(before["pkg/game.js"]), GLUE, JS)

    second = release(env.packages, **{"style.css": b"body{margin:0}", "start.html": b"<!doctype html><title>New</title>"})
    assert second != first
    assert {path: address(env, second, path) for path in before} == before

    # A new engine moves only the file that changed, and the old one stays for players who have the old page open.
    third = release(env.packages, **{"pkg/game.js": GLUE + b"// new", "cozy-openbf.js": LAUNCHER + b"// new"})
    after = {path: address(env, third, path) for path in before}
    assert after == {**before, "pkg/game.js": f"/arcade/b/{sha(GLUE + b'// new')}.js"}
    assert env.player.get(before["pkg/game.js"]).content == GLUE


def test_the_launcher_is_served_where_its_imports_work(env):
    digest = release(env.packages)
    assets = env.packages.version(digest).manifest["assets"]
    assert "web/openbf/cozy-openbf.js" in assets and not any(f"web/openbf/{name}" in assets for name in NEIGHBOURS)
    base = f"/arcade/w/{issue_launch_ticket('alice', 'openbf', digest)['ticket']}/"
    launcher = env.player.get(base + "cozy-openbf.js", follow_redirects=False)
    assert launcher.status_code == 200 and launcher.content == LAUNCHER
    assert launcher.headers["content-type"].startswith(JS)
    assert launcher.headers["cache-control"] == "private, no-store"
    imports = re.findall(r"from '\./([^']+)'", launcher.text)
    assert sorted(imports) == sorted(NEIGHBOURS)
    for name in imports:
        script = env.player.get(base + name, follow_redirects=False)
        assert script.status_code == 200 and script.headers["content-type"].startswith(JS), name
    for path, body, media in (("pkg/game_bg.wasm", WASM, "application/wasm"), ("pkg/game.js", GLUE, JS)):
        location = address(env, digest, path)
        assert location.startswith(f"/arcade/b/{sha(body)}.")
        check_kept_for_good(env.player.get(location), body, media)


def test_a_fresh_server_still_finds_the_engine_of_the_active_release(env):
    digest = release(env.packages)
    assert env.packages.current().digest == digest
    paths = [address(env, digest, path) for path in ("pkg/game_bg.wasm", "pkg/game.js")]
    env.packages.loaded.clear()
    for path in paths:
        assert env.player.get(path).status_code == 200
        env.packages.loaded.clear()


def test_addresses_without_a_release_serve_only_the_engine(env):
    digest = release(env.packages)
    bundle = env.packages.version(digest)
    for name, ext in (("index.html", "js"), ("notes.json", "json"), ("style.css", "css"), ("cozy-openbf.js", "js")):
        blob = bundle.manifest["assets"][f"web/openbf/{name}"]["file"]
        assert blob in bundle.web_blobs
        assert env.player.get(f"/arcade/b/{blob}.{ext}").status_code == 404, name


def mint(env) -> tuple[SplitResult, dict]:
    reply = env.api.post("/arcade/openbf/preload")
    assert reply.status_code == 200 and reply.headers["cache-control"] == "private, no-store"
    url = urlsplit(reply.json()["preload_url"])
    return url, {name: value for name, [value] in parse_qs(url.fragment).items()}


def test_the_lobby_gets_an_address_for_the_hidden_page(env):
    digest = release(env.packages)
    url, given = mint(env)
    assert f"{url.scheme}://{url.netloc}{url.path}?{url.query}" == f"{PLAYER}/arcade/openbf/web/preload?"
    assert given["user"] == "alice"
    assert given["engine"].split(",") == [address(env, digest, path) for path in ("pkg/game_bg.wasm", "pkg/game.js")]
    claims = verify_launch_ticket(given["ticket"], allow_scope=PRELOAD_SCOPE)
    assert (claims["game"], claims["digest"], claims["user_id"]) == ("openbf", digest, "alice")
    left = claims["expires_at"] - issue_launch_ticket("alice", "openbf", digest, ttl_seconds=60)["expires_at"] + 60
    assert 29 * 60 <= left <= 30 * 60


def test_the_ticket_of_the_hidden_page_only_reads_map_files(env, monkeypatch):
    monkeypatch.setattr(arcade_routes, "list_fridge_maps", lambda *_a: {})
    digest = release(env.packages)
    ticket = mint(env)[1]["ticket"]
    full = issue_launch_ticket("alice", "openbf", digest)["ticket"]
    profile = {"Authorization": f"Bearer {issue_profile_token('alice', 'openbf')['token']}"}

    assert env.player.get(f"/arcade/w/{ticket}/data/maps.json").json()["game"] == "openbf"
    assert env.player.post(f"/arcade/w/{ticket}/data/maps/warm", json={"files": ["../x"]}).status_code == 422
    for path in ("", "/", "/index.html", "/pkg/game.js", "/cozy-openbf.js", "/arcade/openbf/fridge/files", "/profile"):
        assert env.player.get(f"/arcade/w/{ticket}{path}", headers=profile, follow_redirects=False).status_code == 404, path
    assert env.player.get(f"/arcade/w/{full}/").status_code == 200
    assert env.player.put(f"/arcade/w/{ticket}/profile", headers=profile, json={"base_rev": 0}).status_code == 404

    assert verify_launch_ticket(ticket) is None
    assert verify_launch_ticket(ticket, allow_scope="other") is None
    assert verify_launch_ticket(full, allow_scope=PRELOAD_SCOPE)["user_id"] == "alice"
    assert openbf_rooms.verify_launch_ticket is verify_launch_ticket


def test_a_scope_cannot_be_dropped_or_renewed_away(env):
    scoped = issue_launch_ticket("alice", "openbf", "a" * 64, scope=PRELOAD_SCOPE)["ticket"]
    body, signature = scoped.removeprefix("wl.").split(".")
    claims = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
    assert claims.pop("p") == PRELOAD_SCOPE
    forged = base64.urlsafe_b64encode(json.dumps(claims, separators=(",", ":")).encode()).decode().rstrip("=")
    assert verify_launch_ticket(f"wl.{forged}.{signature}") is None
    # A scope that is there but empty is still a scope.
    assert verify_launch_ticket(issue_launch_ticket("alice", "openbf", "a" * 64, scope="")["ticket"]) is None
    plain = verify_launch_ticket(issue_launch_ticket("alice", "openbf", "a" * 64)["ticket"])
    assert verify_launch_ticket(renew_launch_ticket(plain, plain["expires_at"] + 9999)["ticket"]) is not None


def test_the_hidden_page_runs_only_its_own_script_inside_commons(env, monkeypatch):
    monkeypatch.setenv("CORS_EXTRA_ORIGINS", "https://commons.example")
    page = env.player.get("/arcade/openbf/web/preload?map=bf1_bes2")
    assert page.status_code == 200 and "\r" not in page.text
    [script] = [part.split("</script>")[0] for part in page.text.split("<script>")[1:]]
    policy = dict(part.strip().split(" ", 1) for part in page.headers["content-security-policy"].split(";"))
    assert policy == {
        "default-src": "'none'", "script-src": arcade_routes._script_hash(script), "connect-src": "'self'", "base-uri": "'none'",
        "form-action": "'none'", "object-src": "'none'", "sandbox": "allow-scripts allow-same-origin",
        "frame-ancestors": "http://localhost:8080 http://127.0.0.1:8080 https://commons.example",
    }
    for name, value in (("cache-control", "private, no-store"), ("cross-origin-resource-policy", "same-site"),
                        ("referrer-policy", "no-referrer"), ("x-content-type-options", "nosniff")):
        assert page.headers[name] == value
    for banned in ("innerHTML", "WebAssembly", "navigator.gpu", "}, '*')", "eval("):
        assert banned not in page.text


def test_the_guard_keeps_each_address_on_its_own_host(env):
    digest = release(env.packages)
    script = address(env, digest, "pkg/game.js")
    for path in ("/arcade/openbf/web/preload", script):
        assert PLAYER_PATH.match(path)
        assert env.player.get(path).status_code == 200 and env.api.get(path).status_code == 404
    assert env.player.post("/arcade/openbf/preload").status_code == 404
    for path in ("/arcade/openbf/preload", "/arcade/openbf/rooms", "/arcade/openbf/web/", f"/arcade/openbf/web/{'0' * 64}/cozy-openbf.js", "/arcade/openbf/web/preload/x"):
        assert not PLAYER_PATH.match(path), path


def test_without_a_player_origin_everything_is_on_the_api(monkeypatch):
    env = arcade_app(monkeypatch, origin=None)
    release(env.packages)
    url, given = mint(env)
    assert f"{url.scheme}://{url.netloc}" == API
    assert env.api.get("/arcade/openbf/web/preload").status_code == 200
    assert all(env.api.get(path).status_code == 200 for path in given["engine"].split(","))


def test_no_address_without_the_game(env):
    env.packages.publish(web_bundle_package_bytes(game_id="halo-ce"), "admin")
    assert env.api.post("/arcade/openbf/preload").status_code == 404
