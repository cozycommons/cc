import hashlib
import os
import secrets
import subprocess
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Lock
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import performance_summary, routes as arcade
from arcade.package_store import PackageStore
from cli_auth.auth import digest
from cli_auth.routes import router
from commons_account.routes import current_user_live
from supabase_http import create_resilient_supabase_client
from tests.dice_test_database import is_isolated_dice_test_database
from tests.test_arcade_agent_tools import Client
from tests.test_arcade_github import _mock_github
from tests.test_arcade_package import package_bytes
from tests.test_test_accounts import ADMIN_A, ADMIN_B, MEMBER_ID, FakeQuery, _make_app


@pytest.fixture
def env(monkeypatch):
    api, db, login = _make_app(monkeypatch)
    api.app.include_router(router, prefix="/cli")
    api.app.include_router(arcade.router, prefix="/arcade")
    store = PackageStore(Client())
    api.app.state.arcade_packages = store
    monkeypatch.setattr(arcade, "local_package", lambda: None)

    def lt(self, key, value):
        self.filters.append(lambda row: row[key] < value)
        return self

    monkeypatch.setattr(FakeQuery, "lt", lt, raising=False)
    return SimpleNamespace(api=api, db=db, store=store, admin=login(ADMIN_A), other=login(ADMIN_B), member=login(MEMBER_ID))


def start(env, scopes=None):
    secret = secrets.token_urlsafe(32)
    result = env.api.post("/cli/auth/start", json={
        "poll_token_hash": digest(secret), "label": "Studio", "scopes": scopes or ["arcade:stage"],
    })
    assert result.status_code == 200
    data = result.json()
    assert data["expires_in"] == 600
    assert data["verify_url"] == "https://cozycommons.dev/account#cli-approve?code=" + data["user_code"]
    assert secret not in str(env.db.tables)
    return {"user_code": data["user_code"]}, {"challenge_id": data["challenge_id"], "poll_secret": secret}


def issue(env, scope):
    code, proof = start(env, [scope])
    assert env.api.post("/cli/auth/approve", json=code, headers=env.admin).status_code == 200
    key = env.api.post("/cli/auth/poll", json=proof).json()
    return {"Authorization": "Bearer " + key["token"]}


def test_one_time_approval_and_immediate_revocation(env):
    api = env.api
    code, proof = start(env)
    url = "/cli/auth/challenge?code=" + code["user_code"]
    assert api.get(url).status_code == 401
    summary = api.get(url, headers=env.admin).json()
    assert set(summary) == {"user_code", "label", "scopes", "expires_at", "status", "requires_admin"}
    assert summary["requires_admin"] and summary["label"] == "Studio"
    assert api.post("/cli/auth/poll", json=proof).json() == {"status": "pending"}
    assert api.post("/cli/auth/poll", json={**proof, "poll_secret": "x"*43}).status_code == 401
    assert api.post("/cli/auth/approve", json=code, headers=env.member).status_code == 403
    assert api.post("/cli/auth/approve", json=code, headers=env.admin).status_code == 200
    assert api.post("/cli/auth/deny", json=code, headers=env.other).status_code == 409
    key = api.post("/cli/auth/poll", json=proof).json()
    assert key["token"].startswith("czc_") and key["token_prefix"] == key["token"][:10]
    assert key["token"] not in str(env.db.tables)
    assert api.post("/cli/auth/poll", json=proof).status_code == 410
    bearer = {"Authorization": "Bearer " + key["token"]}
    assert api.get("/cli/auth/whoami", headers=bearer).json()["user_id"] == ADMIN_A
    assert api.get("/cli/auth/whoami", headers=env.admin).json()["auth_type"] == "jwt"
    assert api.post("/cli/auth/approve", json=code, headers=bearer).status_code == 401
    assert api.post("/arcade/package", headers=bearer).status_code == 401
    assert api.get("/cli/tokens", headers=env.other).json() == {"tokens": []}
    for headers in (env.admin, bearer):
        listed = api.get("/cli/tokens", headers=headers).json()["tokens"]
        assert len(listed) == 1 and listed[0]["last_used_at"]
        assert "token_hash" not in listed[0] and key["token"] not in str(listed)
    revoke = f"/cli/tokens/{key['id']}/revoke"
    assert api.post(revoke, headers=env.other).status_code == 404
    assert api.post(revoke, headers=bearer).status_code == 200
    assert api.get("/cli/auth/whoami", headers=bearer).status_code == 401


def test_cli_revocation_is_self_only_and_keys_list_active_newest_first(env, monkeypatch):
    from commons_account import routes as accounts
    seen = []
    monkeypatch.setattr(accounts, "mark_verified_user", lambda request, user: seen.append(user.id))
    first = issue(env, "perf:read")
    issue(env, "arcade:stage")
    issue(env, "arcade:release")
    a, b, c = [row["id"] for row in env.db.tables["cli_tokens"]]
    seen.clear()

    def listed():
        return [row["id"] for row in env.api.get("/cli/tokens", headers=first).json()["tokens"]]

    assert listed() == [c, b, a]
    assert seen == [ADMIN_A]
    revoke = f"/cli/tokens/{c}/revoke"
    assert env.api.post(revoke, headers=first).status_code == 403
    assert env.api.post(revoke, headers=env.admin).status_code == 200
    assert listed() == [b, a, c]


def test_simultaneous_redemptions(env, monkeypatch):
    code, proof = start(env)
    env.api.post("/cli/auth/approve", json=code, headers=env.admin)
    barrier, lock = Barrier(2), Lock()
    execute = FakeQuery.execute

    def race(query):
        if query._payload == {"status": "consumed"}:
            barrier.wait(timeout=5)
            with lock:
                return execute(query)
        return execute(query)

    monkeypatch.setattr(FakeQuery, "execute", race)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: env.api.post("/cli/auth/poll", json=proof).status_code, range(2)))
    assert sorted(results) == [200, 410]
    assert len(env.db.tables["cli_tokens"]) == 1


def test_denial_expiry_and_role_changes(env):
    code, proof = start(env)
    env.db.users[ADMIN_A].email_confirmed_at = None
    assert env.api.post("/cli/auth/approve", json=code, headers=env.admin).status_code == 403
    assert env.api.post("/cli/auth/deny", json=code, headers=env.member).status_code == 200
    assert env.api.post("/cli/auth/poll", json=proof).json() == {"status": "denied"}
    code, proof = start(env)
    env.db.tables["cli_login_challenges"][-1]["expires_at"] = "2000-01-01T00:00:00+00:00"
    assert env.api.post("/cli/auth/poll", json=proof).status_code == 410
    assert env.api.post("/cli/auth/approve", json=code, headers=env.other).status_code == 410
    code, proof = start(env)
    assert env.api.post("/cli/auth/approve", json=code, headers=env.other).status_code == 200
    env.db.roles[ADMIN_B] = "member"
    assert env.api.post("/cli/auth/poll", json=proof).status_code == 403
    assert not env.db.tables.get("cli_tokens")


def test_invalid_challenges(env):
    body = {"poll_token_hash": "a"*64, "label": "Mac", "scopes": ["perf:read"]}
    for bad in ({"label": "Sam’s Mac"}, {"label": "a\n"}, {"label": " "}, {"label": "x"*81}, {"scopes": []},
                {"scopes": ["admin"]}, {"poll_token_hash": "z"*64}):
        assert env.api.post("/cli/auth/start", json={**body, **bad}).status_code == 400


def test_challenge_rate_limits(env):
    for _ in range(10):
        _, proof = start(env)
    assert env.api.post("/cli/auth/start", json={
        "label": "Mac", "scopes": ["perf:read"], "poll_token_hash": "a"*64,
    }).status_code == 429
    for _ in range(120):
        assert env.api.post("/cli/auth/poll", json=proof).status_code == 200
    assert env.api.post("/cli/auth/poll", json=proof).status_code == 429


def test_perf_key_rechecks_role_and_expiry(env, monkeypatch):
    headers = issue(env, "perf:read")
    monkeypatch.setattr(performance_summary, "load_reports", lambda *a, **kw: [])
    assert env.api.get("/arcade/telemetry/load", headers=headers).status_code == 200
    assert env.api.get("/arcade/package/versions", headers=headers).status_code == 403
    env.db.roles[ADMIN_A] = "member"
    assert env.api.get("/arcade/telemetry/load", headers=headers).status_code == 403
    env.db.roles[ADMIN_A] = "admin"
    env.db.tables["cli_tokens"][0]["expires_at"] = "2000-01-01T00:00:00+00:00"
    assert env.api.get("/cli/auth/whoami", headers=headers).status_code == 401


def test_scoped_staging_preview_and_promotion(env, monkeypatch):
    stage, release = issue(env, "arcade:stage"), issue(env, "arcade:release")
    api, store = env.api, env.store
    live = store.publish(package_bytes(), ADMIN_A)["version"]
    archive = package_bytes(movie=b"candidate")
    candidate = hashlib.sha256(archive).hexdigest()
    _mock_github(monkeypatch, archive=archive, prerelease=True)
    body = {"tag": "v2026.12.12", "sha256": candidate}
    url = "/arcade/package/github"
    assert api.post(url, json=body, headers=stage).status_code == 403
    assert api.post(url, json=body, headers=release).status_code == 400
    assert api.post(url, json={**body, "dry_run": True}, headers=stage).status_code == 400
    assert api.post(url, json={**body, "dry_run": True, "activate": False}, headers=stage).status_code == 200
    assert len(store.versions()) == 1
    staged = api.post(url, json={**body, "activate": False}, headers=stage).json()
    assert staged["staged"] and not staged["active"] and staged["preview_url"].endswith("?v=" + candidate)
    assert store.active_digest() == live and store.confirm_active(live)
    assert api.get("/arcade/package/versions", headers=stage).json()["active"] == live
    assert api.get("/arcade/package", headers=env.member).json()["version"] == live
    preview = "/arcade/package?v="
    assert api.get(preview + candidate, headers=env.member).status_code == 403
    assert api.post("/arcade/sessions", json={"version": candidate}, headers=env.member).status_code == 403
    assert api.get(preview + "bad", headers=env.admin).status_code == 400
    assert api.get(preview + "f"*64, headers=env.admin).status_code == 404
    catalog = api.get(preview + candidate, headers=env.admin).json()
    assert catalog["preview_digest"] == candidate and catalog["staged"] and catalog["version"] == candidate
    rollback = "/arcade/package/activate"
    assert api.post(rollback, json={"digest": candidate}, headers=stage).status_code == 403
    assert api.post("/arcade/package/prune", headers=stage).status_code == 403
    assert api.post(rollback, json={"digest": candidate, "dry_run": True}, headers=release).status_code == 200
    assert store.confirm_active(live)
    assert api.post(rollback, json={"digest": candidate}, headers=release).status_code == 200
    assert store.confirm_active(candidate)
    assert api.post(rollback, json={"digest": live}, headers=env.admin).status_code == 200
    assert api.post(url, json={**body, "allow_prerelease": True}, headers=release).status_code == 200
    assert store.confirm_active(candidate)
    assert api.post("/arcade/package/prune?keep_recent=0&dry_run=false", headers=release).status_code == 200
    assert [row["digest"] for row in store.versions()] == [candidate]
    for dry in (True, False):
        assert api.post(rollback, json={"digest": live, "dry_run": dry}, headers=release).status_code == 404


@pytest.mark.skipif(not is_isolated_dice_test_database(os.environ) or not os.getenv("DICE_TEST_REST_URL"),
                    reason="isolated database and PostgREST required")
def test_real_cli_claim_is_single_use_and_immediately_revocable():
    owner = str(uuid4())

    def sql(statement):
        subprocess.run(["psql", os.environ["DB_URL"], "-Xq", "-v", "ON_ERROR_STOP=1"],
                       input=statement, text=True, check=True, timeout=30)

    db = create_resilient_supabase_client(os.environ["DICE_TEST_REST_URL"], os.environ["SECRET_KEY"])
    app = FastAPI()
    app.state.mcp_supabase = db
    app.include_router(router, prefix="/cli")
    app.dependency_overrides[current_user_live] = lambda: SimpleNamespace(id=owner, email_confirmed_at=True)
    api = TestClient(app)
    secret = secrets.token_urlsafe(32)
    sql(f"insert into auth.users(id,email_confirmed_at) values ('{owner}',now());"
        f"insert into public.commons_user_roles(user_id,role) values ('{owner}','admin');")
    try:
        challenge = api.post("/cli/auth/start", json={
            "poll_token_hash": digest(secret), "scopes": ["perf:read"], "label": "CI",
        }).json()
        assert api.post("/cli/auth/approve", json={"user_code": challenge["user_code"]}).status_code == 200
        app.dependency_overrides.clear()
        proof = {"challenge_id": challenge["challenge_id"], "poll_secret": secret}
        with ThreadPoolExecutor(4) as pool:
            results = list(pool.map(lambda _: api.post("/cli/auth/poll", json=proof), range(4)))
        assert sorted(r.status_code for r in results) == [200, 410, 410, 410]
        key = next(r.json() for r in results if r.status_code == 200)
        headers = {"Authorization": "Bearer " + key["token"]}
        assert len(api.get("/cli/tokens", headers=headers).json()["tokens"]) == 1
        assert api.post(f"/cli/tokens/{key['id']}/revoke", headers=headers).status_code == 200
        assert api.get("/cli/auth/whoami", headers=headers).status_code == 401
    finally:
        sql(f"delete from public.cli_login_challenges where poll_token_hash='{digest(secret)}';"
            f"delete from public.cli_tokens where owner_user_id='{owner}';"
            f"delete from auth.users where id='{owner}';")
