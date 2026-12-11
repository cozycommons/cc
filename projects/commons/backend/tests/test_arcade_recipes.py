"""TTL recipe registry, canonical SHA-256 verification, CI token auth, and multi-game catalog metadata."""
from __future__ import annotations

import time
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade.recipes import RecipeStore, annotate_recipe, compute_recipe_id, recipe_store, router
from commons_account.routes import current_user


class FakeRecipesDB:
    def __init__(self):
        self.rows: dict[str, dict] = {}

    def list(self, *, game_id=None, channel=None, include_expired=True):
        out = []
        now_s = int(time.time())
        for row in self.rows.values():
            if game_id and row["game_id"] != game_id:
                continue
            if channel and row["channel"] != channel:
                continue
            ann = annotate_recipe(row, now=now_s)
            if not include_expired and ann["status"] == "expired":
                continue
            out.append(ann)
        return out

    def get(self, recipe_id):
        row = self.rows.get(recipe_id)
        return annotate_recipe(row) if row else None

    def upsert(self, doc, *, created_by=None):
        from arcade.recipes import validate_recipe_doc
        clean = validate_recipe_doc(doc)
        now_s = int(time.time())
        expires_at = None if clean["channel"] == "stable" else now_s + int(clean["ttl_days"]) * 86400
        row = {**clean, "expires_at": expires_at, "created_by": created_by, "created_at": "2026-12-11T00:00:00Z", "updated_at": "2026-12-11T00:00:00Z"}
        self.rows[clean["recipe_id"]] = row
        return annotate_recipe(row, now=now_s)

    def attach(self, recipe_id, package_digest, *, ttl_days=None):
        row = self.rows.get(recipe_id)
        if not row:
            return None
        now_s = int(time.time())
        eff_ttl = row["ttl_days"] if ttl_days is None else ttl_days
        row["package_digest"] = package_digest
        row["expires_at"] = None if row["channel"] == "stable" else now_s + int(eff_ttl) * 86400
        return annotate_recipe(row, now=now_s)

    def delete(self, recipe_id):
        return self.rows.pop(recipe_id, None) is not None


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


def test_recipe_lifecycle_canonical_hash_ttl_and_rewarm(monkeypatch):
    monkeypatch.setenv("ARCADE_PREVIEW_TOKEN", "ci-secret-token")
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    db = FakeRecipesDB()
    app.dependency_overrides[recipe_store] = lambda: db
    client = TestClient(app)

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
    db.rows[doc["recipe_id"]]["expires_at"] = int(time.time()) - 10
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


def test_stable_recipe_forbids_ttl_and_never_expires():
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    db = FakeRecipesDB()
    app.dependency_overrides[recipe_store] = lambda: db
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="user-1")
    client = TestClient(app)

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
