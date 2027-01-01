import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
from time import sleep
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import service_health


class _Query:
    def __init__(self, error=None):
        self.error = error

    def select(self, _columns):
        return self

    def limit(self, _count):
        return self

    def execute(self):
        if self.error:
            raise self.error
        return SimpleNamespace(data=True)


class _Supabase:
    def __init__(self, error=None):
        self.error = error
        self.tables = []

    def rpc(self, name):
        self.tables.append(name)
        return _Query(self.error)


def _client(supabase=None):
    app = FastAPI()
    if supabase is not None:
        app.state.supabase_admin = supabase
    app.include_router(service_health.router)
    return TestClient(app)


def test_health_is_a_cheap_liveness_check():
    response = _client().get("/health")
    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "ok"
    assert isinstance(payload["git_sha"], str) and payload["git_sha"]


def test_ready_checks_database_and_core_schema():
    supabase = _Supabase()
    response = _client(supabase).get("/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "ready"}
    # The full check runs in parallel, so only the set of schemas is fixed, not their order.
    assert sorted(supabase.tables) == ["cc_mcp_release_readiness", "dice_release_readiness", "floor_planner_release_readiness", "fridge_release_readiness", "trips_release_readiness"]


def test_a_full_check_runs_every_schema_at_the_same_time():
    # Each check waits for all the others to start, so a serial check breaks the barrier and fails.
    together = threading.Barrier(len(service_health._REQUIRED_SCHEMAS), timeout=1)

    class Overlapping(_Supabase):
        def rpc(self, name):
            query = super().rpc(name)
            together.wait()
            return query

    supabase = Overlapping()
    assert _client(supabase).get("/ready").status_code == 200
    assert sorted(supabase.tables) == sorted(service_health._REQUIRED_SCHEMAS)


def test_the_real_client_sends_the_full_check_in_parallel():
    together = threading.Barrier(len(service_health._REQUIRED_SCHEMAS), timeout=1)
    paths = []

    class Rest(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            paths.append(self.path)
            try:
                together.wait()
                body = b"true"
            except threading.BrokenBarrierError:
                body = b"false"
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Rest)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        supabase = service_health.readiness_client(
            f"http://127.0.0.1:{server.server_port}", "sb_publishable_ci_placeholder")
        assert _client(supabase).get("/ready").json() == {"status": "ready"}
        supabase.postgrest.session.close()
    finally:
        server.shutdown()
        server.server_close()
    assert sorted(paths) == sorted(f"/rest/v1/rpc/{name}" for name in service_health._REQUIRED_SCHEMAS)


def test_ready_fails_when_trips_schema_is_not_ready():
    class TripsUnavailable(_Supabase):
        def rpc(self, name):
            if name == "trips_release_readiness":
                return _Query(RuntimeError("Trips migration missing"))
            return super().rpc(name)

    assert _client(TripsUnavailable()).get("/ready").status_code == 503


def test_ready_fails_when_floor_planner_schema_is_not_ready():
    class FloorPlannerUnavailable(_Supabase):
        def rpc(self, name):
            if name == "floor_planner_release_readiness":
                return _Query(RuntimeError("Floor Planner migration missing"))
            return super().rpc(name)

    assert _client(FloorPlannerUnavailable()).get("/ready").status_code == 503


def test_ready_rejects_false_schema_attestation():
    class FalseAttestation(_Supabase):
        def rpc(self, name):
            return SimpleNamespace(execute=lambda: SimpleNamespace(data=False))

    assert _client(FalseAttestation()).get("/ready").status_code == 503


def test_ready_fails_when_database_is_unavailable():
    response = _client(_Supabase(RuntimeError("offline"))).get("/ready")
    assert response.status_code == 503
    assert response.json() == {
        "status": "not_ready",
        "reason": "database_unavailable",
    }


def test_readiness_client_drops_a_stalled_connection_with_the_probe():
    client = service_health.readiness_client("http://127.0.0.1:1", "sb_publishable_ci_placeholder")
    assert client.postgrest.session.timeout.read == service_health._READINESS_TIMEOUT_SECONDS


def test_ready_has_a_bounded_timeout(monkeypatch):
    monkeypatch.setattr(service_health, "_READINESS_TIMEOUT_SECONDS", 0.001)
    monkeypatch.setattr(service_health, "_check_schema", lambda *_: sleep(0.05))
    response = _client(_Supabase()).get("/ready")
    assert response.status_code == 503
    assert response.json() == {"status": "not_ready", "reason": "database_timeout"}


SCHEMAS = list(service_health._REQUIRED_SCHEMAS)


class _Clock:
    now = 1000.0

    def __call__(self):
        return self.now


@pytest.fixture
def clock(monkeypatch):
    clock = _Clock()
    monkeypatch.setattr(service_health, "monotonic", clock)
    return clock


def _probe(client, supabase):
    """The status and the schemas checked, in `SCHEMAS` order because a full check runs in parallel."""
    supabase.tables.clear()
    return client.get("/ready").status_code, sorted(supabase.tables, key=SCHEMAS.index)


def test_ready_makes_one_check_in_turn_while_the_full_result_is_fresh(clock):
    supabase = _Supabase()
    client = _client(supabase)
    assert service_health._READINESS_SCHEMA_CACHE_SECONDS == 300
    assert _probe(client, supabase) == (200, SCHEMAS)
    assert [_probe(client, supabase) for _ in range(6)] == [(200, [name]) for name in [*SCHEMAS, SCHEMAS[0]]]
    clock.now += 299
    assert _probe(client, supabase) == (200, [SCHEMAS[1]])
    clock.now += 1
    assert _probe(client, supabase) == (200, SCHEMAS)


def test_an_outage_shows_on_the_next_probe_and_clears_the_result(clock):
    supabase = _Supabase()
    client = _client(supabase)
    assert _probe(client, supabase) == (200, SCHEMAS)
    supabase.error = RuntimeError("offline")
    assert _probe(client, supabase) == (503, SCHEMAS[:1])
    supabase.error = None
    assert _probe(client, supabase) == (200, SCHEMAS)
    assert _probe(client, supabase) == (200, SCHEMAS[:1])


def test_a_schema_that_goes_bad_is_found_within_one_round(clock):
    class Drifting(_Supabase):
        bad = None

        def rpc(self, name):
            query = super().rpc(name)
            if name == self.bad:
                query.execute = lambda: SimpleNamespace(data=False)
            return query

    supabase = Drifting()
    client = _client(supabase)
    assert _probe(client, supabase)[0] == 200
    supabase.bad = SCHEMAS[-1]
    assert [_probe(client, supabase)[0] for _ in SCHEMAS] == [200, 200, 200, 200, 503]
    assert _probe(client, supabase) == (503, SCHEMAS), "a failure is never remembered as ready"


def test_a_slow_check_clears_the_result(clock, monkeypatch):
    supabase = _Supabase()
    client = _client(supabase)
    assert _probe(client, supabase)[0] == 200
    with monkeypatch.context() as slow:
        slow.setattr(service_health, "_READINESS_TIMEOUT_SECONDS", 0.01)
        slow.setattr(service_health, "_check_schema", lambda *_: sleep(0.1))
        assert client.get("/ready").json()["reason"] == "database_timeout"
    assert _probe(client, supabase) == (200, SCHEMAS)


def test_a_late_success_does_not_bring_back_a_cleared_result(clock):
    async def race():
        state = SimpleNamespace()
        await service_health._attest(state, _Supabase())
        failed = threading.Event()

        class Late(_Supabase):
            def rpc(self, name):
                assert failed.wait(2)
                return super().rpc(name)

        late = asyncio.create_task(service_health._attest(state, Late()))
        await asyncio.sleep(0)
        with pytest.raises(RuntimeError):
            await service_health._attest(state, _Supabase(RuntimeError("offline")))
        failed.set()
        await late
        after = _Supabase()
        await service_health._attest(state, after)
        return sorted(after.tables, key=SCHEMAS.index)

    assert asyncio.run(race()) == SCHEMAS


def test_zero_seconds_turns_the_cache_off(clock, monkeypatch):
    monkeypatch.setattr(service_health, "_READINESS_SCHEMA_CACHE_SECONDS", 0.0)
    supabase = _Supabase()
    client = _client(supabase)
    assert [_probe(client, supabase) for _ in range(2)] == [(200, SCHEMAS)] * 2
