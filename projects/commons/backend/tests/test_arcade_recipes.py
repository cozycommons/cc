"""TTL recipe registry, canonical SHA-256 verification, CI token auth, and multi-game catalog metadata."""
from __future__ import annotations

import time
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from arcade.recipes import compute_recipe_id
from arcade.routes import router
from tests.jwt_helpers import JwtTestIssuer
from tests.test_coach import FakeSupabase

JWT = JwtTestIssuer()
USER_IDS = {
    "admin": "00000000-0000-4000-8000-000000000010",
    "alice": "00000000-0000-4000-8000-000000000011",
    "bob": "00000000-0000-4000-8000-000000000012",
    "user-1": "00000000-0000-4000-8000-000000000013",
}


def _as(name: str) -> dict[str, str]:
    if name in USER_IDS:
        return JWT.auth_header(USER_IDS[name])
    return {"Authorization": f"Bearer {name}"}


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setenv("ARCADE_PREVIEW_TOKEN", "ci-secret-token")
    monkeypatch.delenv("ARCADE_PACKAGE_PATH", raising=False)
    monkeypatch.setattr("arcade.recipes.user_role", lambda db, uid: "admin" if uid == USER_IDS["admin"] else "member")
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    db = FakeSupabase()
    db.tables["arcade_package_versions"] = [{"digest": value * 64} for value in "bcd"]
    app.state.supabase_jwt = JWT.verifier()
    app.state.mcp_supabase = db
    app.state.arcade_packages = SimpleNamespace(current=lambda: None)
    return TestClient(app)


def _sample_recipe(*, game_id="armor-mayhem", title="Instagib Pistol", channel="mod", ttl_days=14, overrides=None):
    core = {
        "v": 1,
        "game_id": game_id,
        "runtime": "as3",
        "base_swfs": {"armor-mayhem.swf": "a" * 64},
        "toolchain": {"ffdec_sha256": "unknown", "java": "unknown"},
        "source": {"commit": "abc123", "patches": {}},
        "overrides": overrides or {"weapons": {"1": {"damage": 120}}},
        "runtime_manifest": {"frame_rates": [0], "input_profile": "mouse-shooter", "multiplayer": "none", "save_mode": "ruffle_sol", "url_alias": "/as/armorgames.com/"},
    }
    return {
        "v": 1,
        "recipe_id": compute_recipe_id(core),
        "title": title,
        "channel": channel,
        "ttl_days": ttl_days,
        "core": core,
    }


def test_recipe_lifecycle_canonical_hash_ttl_and_rewarm(client: TestClient) -> None:
    db = client.app.state.mcp_supabase
    # Unauthenticated POST fails
    doc = _sample_recipe()
    assert client.post("/arcade/recipes", json=doc).status_code == 401

    # Tampered recipe_id rejected even with valid CI token
    bad = {**doc, "recipe_id": "0" * 16}
    r_bad = client.post("/arcade/recipes", json=bad, headers={"Authorization": "Bearer ci-secret-token"})
    assert r_bad.status_code == 400
    assert "recipe_id mismatch" in r_bad.json()["detail"]

    # Valid CI preview token registers recipe_only
    r_ok = client.post("/arcade/recipes", json=doc, headers={"Authorization": "Bearer ci-secret-token"})
    assert r_ok.status_code == 200
    body = r_ok.json()
    assert body["recipe_id"] == doc["recipe_id"]
    assert body["status"] == "recipe_only"
    assert body["package_digest"] is None

    # Public GET /arcade/recipes lists it
    listed = client.get("/arcade/recipes?game_id=armor-mayhem").json()["recipes"]
    assert len(listed) == 1 and listed[0]["recipe_id"] == doc["recipe_id"]

    # Attaching a compiled package digest moves status -> ready
    digest = "b" * 64
    attached = client.post(
        f"/arcade/recipes/{doc['recipe_id']}/attach",
        json={"package_digest": digest, "ttl_days": 7},
        headers={"Authorization": "Bearer ci-secret-token"},
    )
    assert attached.status_code == 200
    assert attached.json()["status"] == "ready"
    assert attached.json()["package_digest"] == digest

    # Simulate TTL expiration: recipe stays readable for rebuild, package_digest hidden, status -> expired
    db.tables["arcade_recipes"][0]["expires_at"] = int(time.time()) - 10
    expired = client.get(f"/arcade/recipes/{doc['recipe_id']}").json()
    assert expired["status"] == "expired"
    assert expired["package_digest"] is None
    assert expired["core"] == doc["core"]

    # include_expired=false hides expired builds from active shelf
    assert client.get("/arcade/recipes?include_expired=false").json()["recipes"] == []

    # Re-warming attaches a fresh digest and brings status back to ready
    rewarmed = client.post(
        f"/arcade/recipes/{doc['recipe_id']}/attach",
        json={"package_digest": "c" * 64, "ttl_days": 14},
        headers={"Authorization": "Bearer ci-secret-token"},
    )
    assert rewarmed.status_code == 200
    assert rewarmed.json()["status"] == "ready"
    assert rewarmed.json()["package_digest"] == "c" * 64


def test_recipe_writes_require_author_and_keep_original_owner(client: TestClient) -> None:
    doc = _sample_recipe()
    path = f"/arcade/recipes/{doc['recipe_id']}"
    attachment = {"package_digest": "b" * 64, "ttl_days": 1}
    assert client.post("/arcade/recipes", json=doc, headers=_as("alice")).status_code == 200
    assert client.post(path + "/attach", json=attachment, headers=_as("bob")).status_code == 403
    assert client.post("/arcade/recipes", json={**doc, **attachment}, headers=_as("bob")).status_code == 403
    assert client.delete(path, headers=_as("bob")).status_code == 403
    assert client.get(path).json()["ttl_days"] == 14
    assert client.get(path).json()["status"] == "recipe_only"
    for name in ("alice", "admin", "ci-secret-token"):
        assert client.post("/arcade/recipes", json=doc, headers=_as(name)).status_code == 200
        assert client.post(path + "/attach", json=attachment, headers=_as(name)).status_code == 200
        assert client.app.state.mcp_supabase.tables["arcade_recipes"][0]["created_by"] == USER_IDS["alice"]
    assert client.delete(path, headers=_as("alice")).status_code == 200


def test_recipe_author_is_private_even_in_guest_catalog(client: TestClient) -> None:
    doc = _sample_recipe(channel="stable", ttl_days=None)
    assert client.post("/arcade/recipes", json=doc, headers=_as("alice")).status_code == 200
    recipe = client.get(f"/arcade/recipes/{doc['recipe_id']}").json()
    assert "created_by" not in recipe
    assert client.get("/arcade/recipes").json()["recipes"] == [recipe]
    assert client.get("/arcade/guest/catalog").json()["recipes"] == [recipe]


def test_preview_recipe_cannot_be_claimed(client: TestClient) -> None:
    doc = _sample_recipe()
    assert client.post("/arcade/recipes", json=doc, headers=_as("ci-secret-token")).status_code == 200
    assert client.app.state.mcp_supabase.tables["arcade_recipes"][0]["created_by"] is None
    assert client.post("/arcade/recipes", json=doc, headers=_as("alice")).status_code == 403
    assert client.delete(f"/arcade/recipes/{doc['recipe_id']}", headers=_as("admin")).status_code == 200


def test_recipe_requires_published_digest_on_both_write_paths(client: TestClient) -> None:
    doc = _sample_recipe()
    path = f"/arcade/recipes/{doc['recipe_id']}"
    unknown = {"package_digest": "a" * 64}
    assert client.post("/arcade/recipes", json=doc, headers=_as("alice")).status_code == 200
    assert client.post(path + "/attach", json=unknown, headers=_as("alice")).status_code == 400
    assert client.post("/arcade/recipes", json={**doc, **unknown}, headers=_as("alice")).status_code == 400
    assert client.get(path).json()["status"] == "recipe_only"


def test_recipe_limit_only_blocks_new_rows_for_that_author(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("arcade.recipes.MAX_RECIPES_PER_USER", 1)
    doc = _sample_recipe()
    other = _sample_recipe(game_id="another")
    assert client.post("/arcade/recipes", json=doc, headers=_as("alice")).status_code == 200
    assert client.post("/arcade/recipes", json=doc, headers=_as("alice")).status_code == 200
    assert client.post("/arcade/recipes", json=other, headers=_as("alice")).status_code == 429
    assert client.post("/arcade/recipes", json=other, headers=_as("bob")).status_code == 200


def test_stable_recipe_forbids_ttl_and_never_expires(client: TestClient) -> None:
    client.headers.update(_as("user-1"))
    bad_stable = _sample_recipe(channel="stable", ttl_days=7)
    assert client.post("/arcade/recipes", json=bad_stable).status_code == 400

    good_stable = _sample_recipe(channel="stable", ttl_days=None)
    good_stable["package_digest"] = "d" * 64
    res = client.post("/arcade/recipes", json=good_stable)
    assert res.status_code == 200
    assert res.json()["expires_at"] is None
    assert res.json()["status"] == "ready"
    assert res.json()["package_digest"] == "d" * 64


def test_multigame_package_metadata_and_flash_fallback_fps(tmp_path):
    from arcade.package_store import summary, unpack
    from tests.test_arcade_package import package_bytes
    import io, json, hashlib, tarfile

    movie = b"CWS\x0a" + b"0" * 20
    digest = hashlib.sha256(movie).hexdigest()
    manifest = {
        "version": 3,
        "wire_key": "test-package-key",
        "origins": {},
        "assets": {"boxhead/boxhead2play.swf": {"file": digest, "content_type": "application/x-shockwave-flash"}},
        "games": {
            "boxhead-2play": {
                "title": "Boxhead 2Play Rooms",
                "entry": "boxhead/boxhead2play.swf",
                "frame_rates": [0],
                "callbacks": {},
                "kind": "flash",
                "aspect": "640/480",
                "coop": True,
                "group": "Classic Games",
                "description": "2-player zombie arena with zero-mod WebRTC co-op.",
                "controls_hint": "P1 Arrows+Space · P2 WASD+Space",
            }
        },
    }
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name, data in [("manifest.json", json.dumps(manifest).encode()), ("player/ruffle.js", b"player"), ("files/" + digest, movie)]:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    bundle = unpack(buf.getvalue(), tmp_path / "pkg")
    rows = summary(bundle)
    assert len(rows) == 1
    assert rows[0]["kind"] == "flash"
    assert rows[0]["aspect"] == "640/480"
    assert rows[0]["coop"] is True
    assert rows[0]["group"] == "Classic Games"


def _stable_recipe(title: str, gravity: float) -> dict:
    return _sample_recipe(title=title, channel="stable", ttl_days=None, overrides={"gravity": gravity})


def test_portal_recipes_are_cached_until_a_recipe_write(client: TestClient) -> None:
    db = client.app.state.mcp_supabase
    first, second = _stable_recipe("Moon", 0.2), _stable_recipe("Mars", 0.4)
    assert client.post("/arcade/recipes", json=first, headers=_as("alice")).status_code == 200
    listed = client.get("/arcade/guest/catalog").json()["recipes"]
    assert [recipe["recipe_id"] for recipe in listed] == [first["recipe_id"]]
    db.tables["arcade_recipes"].clear()
    assert client.get("/arcade/guest/catalog").json()["recipes"] == listed
    assert client.post("/arcade/recipes", json=second, headers=_as("alice")).status_code == 200
    assert [recipe["recipe_id"] for recipe in client.get("/arcade/guest/catalog").json()["recipes"]] == [second["recipe_id"]]


def test_guest_catalog_is_publicly_cacheable_and_revalidates_by_etag(client: TestClient) -> None:
    first = client.get("/arcade/guest/catalog")
    assert first.headers["cache-control"] == "public, max-age=30, stale-while-revalidate=300"
    etag = first.headers["etag"]
    unchanged = client.get("/arcade/guest/catalog", headers={"If-None-Match": f'W/{etag}, "other"'})
    assert (unchanged.status_code, unchanged.headers["etag"], unchanged.content) == (304, etag, b"")
    assert client.post("/arcade/recipes", json=_stable_recipe("Moon", 0.2), headers=_as("alice")).status_code == 200
    changed = client.get("/arcade/guest/catalog", headers={"If-None-Match": etag})
    assert changed.status_code == 200 and changed.headers["etag"] != etag
    assert len(changed.json()["recipes"]) == 1
