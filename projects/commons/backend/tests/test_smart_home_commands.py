from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import os
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import migration_runner
from smart_home import commands, logic
from smart_home.bridge_routes import router
from smart_home.routes import router as home_router
from supabase_cache import _never_cache_table
from supabase_http import create_resilient_supabase_client
from tests.dice_test_database import is_isolated_dice_test_database
from tests.migration_harness import disposable_migration_database
from tests.test_commons_agent_tools import Database
from tests.test_smart_home import FakeTable

SYNC = "/smart-home/bridge/sync"
LIGHT = "light.lamp"


class CommandTable(FakeTable):
    def gt(self, key, value):
        self._rows = [row for row in self._rows if row[key] > value]
        return self

    def lt(self, key, value):
        self._cutoff = key, value
        return self

    def limit(self, count):
        return self

    def delete(self):
        self._op = "delete"
        return self

    def upsert(self, payload, on_conflict, ignore_duplicates):
        assert ignore_duplicates and on_conflict == "home_id,idempotency_key"
        if any(all(row[k] == payload[k] for k in on_conflict.split(",")) for row in self._rows):
            self._op = "duplicate"
            return self
        current = commands.now()
        return self.insert({**payload, "state": "queued", "created_at": current.isoformat(),
                            "expires_at": (current + timedelta(seconds=30)).isoformat()})

    def execute(self):
        if self._op == "delete":
            key, value = self._cutoff
            self._rows[:] = [r for r in self._rows if not self._matches(r) or r[key] >= value]
            return SimpleNamespace(data=[])
        if self._op == "duplicate":
            return SimpleNamespace(data=[])
        return super().execute()


class HomeDB(Database):
    def __init__(self):
        super().__init__()
        self.user.email_confirmed_at = "2026-01-01T00:00:00Z"
        self.tables = {"smart_home_profiles": [], "smart_home_snapshots": [], commands.TABLE: []}

    def table(self, name):
        if name == commands.TABLE:
            return CommandTable(self.tables[name])
        if name in self.tables:
            return FakeTable(self.tables[name])
        return super().table(name)

    def pair(self, owner, mode="simulated", entity=LIGHT):
        token = logic.rotate_ingest_token(self, owner)["token"]
        home = logic.resolve_home_by_token(self, token)["id"]
        logic.save_snapshot(self, home, logic.validate_ingest_payload({
            "source_mode": mode, "summary": {}, "devices": [
                {"entity_id": entity, "hardware_status": mode, "attributes": {"control": "on_off"}}
            ],
        }))
        return home, {"Authorization": "Bearer " + token}


def api(db):
    app = FastAPI()
    app.state.smart_home_supabase = db
    app.state.supabase = db
    app.include_router(home_router, prefix="/smart-home")
    app.include_router(router, prefix="/smart-home")
    return TestClient(app)


@pytest.fixture
def db():
    logic.reset_rate_limits()
    yield HomeDB()
    logic.reset_rate_limits()


def test_contract():
    script = migration_runner.render(["smart_home"])
    assert "Applying 0002_smart_home_commands.sql" in script
    directory = migration_runner.ROOT / "smart_home/migrations"
    ddl = (directory / "0002_smart_home_commands.sql").read_text()
    contract = (directory / "smart_home_schema_contract.sql").read_text()
    assert "function" not in ddl.lower()
    assert "unique (home_id, idempotency_key)" in ddl
    assert "alter table public.smart_home_commands enable row level security;" in ddl
    assert "revoke all on public.smart_home_commands from public, anon, authenticated, service_role;" in ddl
    assert "grant select, insert, update, delete on public.smart_home_commands to service_role;" in ddl
    assert "'smart_home_commands'] loop" in contract
    assert "acl.grantee in (0, 'anon'::regrole, 'authenticated'::regrole)" in contract
    for k in ("id home_id idempotency_key source_mode entity_ids desired brightness_pct client_id "
              "state outcomes created_at expires_at claimed_at finished_at").split():
        assert f"'smart_home_commands.{k}'" in contract


def test_contract_rejects_missing_idempotency_constraint():
    script = migration_runner.render(["smart_home"])
    with disposable_migration_database() as database:
        database.sql(script)
        database.sql("ALTER TABLE public.smart_home_commands "
                     "DROP CONSTRAINT smart_home_commands_home_id_idempotency_key_key;")
        result = database.sql(script, check=False)
        assert result.returncode != 0 and "missing unique (home_id, idempotency_key)" in result.stderr


def test_no_cached_tables_or_fallback(db):
    for table in db.tables:
        assert _never_cache_table(table)
    client = api(db)
    _, headers = db.pair(db.user.id)
    del client.app.state.smart_home_supabase
    assert client.post(SYNC, headers=headers, json={"mode": "live"}).status_code == 503


def test_auth_and_limits(db):
    client = api(db)
    home, headers = db.pair(db.user.id)
    body = {"mode": "simulated"}
    assert client.post(SYNC, json=body).status_code == 401
    assert client.post(SYNC, headers={"Authorization": "Bearer cch_" + "q"*40}, json=body).status_code == 401
    assert client.post(SYNC, headers=headers, content=b"x"*8193).status_code == 413
    assert client.post(SYNC, headers=headers, content=iter([b"x"*4096, b"x"*4097])).status_code == 413
    result = {"id": str(uuid4()), "outcomes": {LIGHT: "on"}}
    for bad in [{"commands": []}, {"mode": "hybrid"}, {"results": [result]*11},
                *[{"results": [{**result, **patch}]} for patch in (
                    {"id": 1}, {"id": "bad"}, {"outcomes": {LIGHT: "ok"}}, {"extra": 1},
                    {"outcomes": {f"light.a{i}": "on" for i in range(11)}})]]:
        assert client.post(SYNC, headers=headers, json={**body, **bad}).status_code == 422
    assert client.post("/smart-home/commands", headers=headers, json={}).status_code == 404
    assert db.tables[commands.TABLE] == []
    logic.reset_rate_limits()
    for _ in range(60):
        assert logic.check_ingest_rate_limit(f"bridge:{home}", limit=60)[0]
    limited = client.post(SYNC, headers=headers, json=body)
    assert limited.status_code == 429 and int(limited.headers["Retry-After"]) > 0
    assert logic.check_ingest_rate_limit(home)[0]
    logic.revoke_ingest_token(db, db.user.id)
    assert client.post(SYNC, headers=headers, json=body).status_code == 401


def test_claim_and_report_isolation(db):
    client = api(db)
    a, first = db.pair(db.user.id)
    b, second = db.pair(str(uuid4()), "live")
    row, _ = commands.enqueue(db, a, [LIGHT], "on", "a", 50)
    live, _ = commands.enqueue(db, b, [LIGHT], "off", "a")
    commands.enqueue(db, a, [LIGHT], "off", "expired")
    db.tables[commands.TABLE][-1]["expires_at"] = commands.now().isoformat()

    def sync(headers, mode="simulated", results=None):
        response = client.post(SYNC, headers=headers, json={"mode": mode, "results": results or []})
        assert response.status_code == 200
        return response.json()["commands"]

    assert not sync(second) and not sync(first, "live")
    assert sync(first) == [{"id": row["id"], "entity_ids": [LIGHT], "state": "on", "brightness_pct": 50}]
    assert not sync(first)
    assert sync(second, "live")[0]["id"] == live["id"]
    ack = [{"id": row["id"], "outcomes": {LIGHT: "on"}}]
    assert not sync(second, results=ack)
    assert not sync(first, "live", ack)
    assert commands.lookup(db, a, "a")["state"] == "claimed"
    assert not sync(first, results=ack)
    assert not sync(first, results=[{"id": row["id"], "outcomes": {LIGHT: "error"}}])
    assert commands.lookup(db, a, "a")["state"] == "done"
    assert not sync(second, "live", [{"id": live["id"], "outcomes": {}}])
    assert commands.lookup(db, b, "a")["state"] == "failed"
    assert commands.status(commands.lookup(db, a, "expired"), commands.now()) == "expired"


@pytest.mark.skipif(not is_isolated_dice_test_database(os.environ)
                    or os.getenv("DICE_TEST_REST_URL") != "http://127.0.0.1:55431",
                    reason="isolated loopback PostgREST required")
def test_concurrent_claim_postgrest():
    db = create_resilient_supabase_client(os.environ["DICE_TEST_REST_URL"], os.environ["SECRET_KEY"])
    owner = str(uuid4())
    try:
        token = logic.rotate_ingest_token(db, owner)["token"]
        home = logic.resolve_home_by_token(db, token)["id"]
        logic.save_snapshot(db, home, logic.validate_ingest_payload({
            "summary": {}, "devices": [{"entity_id": LIGHT, "attributes": {"control": "on_off"}}],
        }))
        row, _ = commands.enqueue(db, home, [LIGHT], "on", "race")
        headers = {"Authorization": "Bearer " + token}
        client = api(db)

        def claim(_):
            return client.post(SYNC, headers=headers, json={"mode": "simulated"}).json()["commands"]

        with ThreadPoolExecutor(max_workers=4) as pool:
            assert [c["id"] for batch in pool.map(claim, range(4)) for c in batch] == [row["id"]]
        report = {"id": row["id"], "outcomes": {LIGHT: "on"}}
        assert client.post(SYNC, headers=headers, json={"mode": "simulated", "results": [report]}).is_success
        replay, repeated = commands.enqueue(db, home, [LIGHT], "on", "race")
        assert repeated and commands.status(replay, commands.now()) == "done"
    finally:
        db.table("smart_home_profiles").delete().eq("owner_user_id", owner).execute()


def test_replay_conflict_age_and_pruning(db):
    home, _ = db.pair(db.user.id)
    args = db, home, [LIGHT], "on", "one"
    row, replay = commands.enqueue(*args, 10)
    assert not replay and commands.enqueue(*args, 10) == (row, True)
    for entities, state, brightness in [([LIGHT], "off", None), ([LIGHT], "on", 20), (["light.other"], "on", 10)]:
        with pytest.raises(logic.HomeError, match="conflict"):
            commands.enqueue(db, home, entities, state, "one", brightness)
    rows = db.tables[commands.TABLE]
    rows[0]["created_at"] = (commands.now() - timedelta(minutes=11)).isoformat()
    with pytest.raises(logic.HomeError, match="fresh"):
        commands.enqueue(*args, 10)
    rows[0]["created_at"] = (commands.now() - timedelta(days=31)).isoformat()
    commands.enqueue(db, home, [LIGHT], "off", "two")
    assert [r["idempotency_key"] for r in rows] == ["two"]


def test_concurrent_pending_cap(db):
    home, _ = db.pair(db.user.id)

    def send(i):
        try:
            commands.enqueue(db, home, [LIGHT], "on", str(i))
        except logic.HomeError as error:
            assert "pending" in str(error)
            return False
        return True

    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sum(pool.map(send, range(6))) == 5
    db.tables[commands.TABLE][0]["state"] = "claimed"
    logic.reset_rate_limits()
    assert send(9)


def test_rate_limit_after_replay_before_other_queries(db):
    home, _ = db.pair(db.user.id)
    args = db, home, [LIGHT], "on", "first"
    row, _ = commands.enqueue(*args)
    for _ in range(5):
        assert logic.check_ingest_rate_limit(f"cmd:{home}", limit=6)[0]
    assert commands.enqueue(*args) == (row, True)
    with patch.object(db, "table", wraps=db.table) as table:
        with pytest.raises(logic.HomeError, match="rate limit"):
            commands.enqueue(db, home, [LIGHT], "off", "seven")
        table.assert_called_once_with(commands.TABLE)


@pytest.mark.parametrize("entities", [
    [], [LIGHT]*2, [f"light.l{i}" for i in range(11)], ["light.1"], ["light.é"], ["light.a\n"],
    ["light." + "a"*115], ["Light.a"], ["light.a.b"], [None], ["switch.*"],
    *[[f"{d}.a"] for d in "lock alarm_control_panel camera cover climate script scene automation group".split()],
])
def test_invalid_entities(entities):
    with pytest.raises(logic.HomeError):
        commands.validate(entities, "on", None, "key")


@pytest.mark.parametrize("state,brightness,key", [
    ("toggle", None, "a"), ("off", 50, "a"), ("on", 50, ""), ("on", None, "k"*201),
    *(("on", b, "a") for b in [True, 0, 101, 2.0, "1"]),
])
def test_invalid_arguments(state, brightness, key):
    with pytest.raises(logic.HomeError):
        commands.validate([LIGHT], state, brightness, key)
    with pytest.raises(logic.HomeError):
        commands.validate([LIGHT, "switch.plug"], "on", 50, "a")


def test_status_and_freshness(db):
    home, headers = db.pair(db.user.id)
    current = commands.now()
    commands.enqueue(db, home, [LIGHT], "off", "one")
    row = db.tables[commands.TABLE][0]
    assert commands.status(row, current) == "pending"
    row.update(state="claimed", claimed_at=(current - timedelta(seconds=16)).isoformat())
    assert commands.status(row, current) == "unconfirmed"
    response = api(db).post(SYNC, headers=headers, json={
        "mode": "simulated", "results": [{"id": row["id"], "outcomes": {LIGHT: "off"}}]})
    assert response.json() == {"commands": []} and row["state"] == "claimed"
    for value in ("on", "refused", "unreachable", "error", None):
        row.update(state="done", outcomes={LIGHT: value})
        assert commands.status(row, current) == "failed"
    snapshot = db.tables["smart_home_snapshots"][0]
    snapshot["source_mode"] = "hybrid"
    assert commands.enqueue(db, home, [LIGHT], "on", "hybrid")[0]["source_mode"] == "simulated"
    for stamp in ["invalid", None, "2026-01-01", (current + timedelta(days=1)).isoformat()]:
        snapshot["received_at"] = stamp
        with pytest.raises(logic.HomeError, match="offline"):
            commands.enqueue(db, home, [LIGHT], "on", "two")
