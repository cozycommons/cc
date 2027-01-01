import ast
import asyncio
import json
import os
import re
import threading
from functools import partial
from itertools import count
from pathlib import Path
from types import SimpleNamespace
from typing import get_args
from uuid import uuid4

import anyio.to_thread
import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import performance
from cozy_perf import limiter, ring, schema, ticket
from cozy_perf.limiter import BackpressureMiddleware, LoadGauge
from cozy_perf.ring import PerfRing, record_thaw
from fridge.metrics import ThawClock
from route_usage import RouteTemplates, RouteUsage, RouteUsageMiddleware
from tests.workers import run_python

BACKEND = Path(__file__).resolve().parents[1]
CANONICAL = BACKEND.parents[2] / "packages/cozy-perf/schema.json"
SECRET = "synthetic-perf-ticket-secret-0123456789"
USER = "10000000-0000-4000-8000-000000000001"


@pytest.fixture
def secret(monkeypatch):
    monkeypatch.setenv("PERF_TICKET_SECRET", SECRET)


def follows_schema(event):
    rules = schema.SCHEMA["ServerEvent"]
    assert set(rules["required"]) <= event.keys() <= rules["properties"].keys()
    for name, rule in rules["properties"].items():
        if name in event and "enum" in rule:
            assert event[name] in rule["enum"]
    return True


# The contract

def test_the_copy_in_the_image_is_the_contract_byte_for_byte():
    assert schema.canonical_path() == CANONICAL
    assert schema.FALLBACK.read_bytes() == CANONICAL.read_bytes(), "run: cp packages/cozy-perf/schema.json projects/commons/backend/cozy_perf/"


def test_without_the_packages_folder_the_copy_is_used(tmp_path):
    folder = tmp_path / "app/cozy_perf"
    folder.mkdir(parents=True)
    for name in ("schema.py", "schema.json"):
        (folder / name).write_bytes((BACKEND / "cozy_perf" / name).read_bytes())
    loaded: dict = {"__file__": str(folder / "schema.py"), "__name__": "copied"}
    exec(compile((folder / "schema.py").read_text(), "schema.py", "exec"), loaded)
    assert loaded["canonical_path"]() is None
    assert loaded["SCHEMA"] == schema.SCHEMA


def test_load_reports_and_the_contract_name_the_same_things():
    def choices(field):
        return get_args(performance.LoadReport.model_fields[field].annotation)

    assert choices("outcome") == schema.OUTCOMES
    # A browser says "evicted" only to the perf inbox. The load reports have a database check that does not know it.
    assert choices("cache") == tuple(state for state in schema.CACHE_STATES if state != "evicted")
    assert set(choices("surface")) <= set(schema.SURFACES)
    assert performance.LOAD_GAME_PATTERN == schema.SCHEMA["LoadEvent"]["properties"]["game"]["pattern"]


def test_photo_codes_mean_the_same_here_as_in_the_browser():
    for vector in schema.SCHEMA["photoCode"]["vectors"]:
        assert schema.decode_photo_code(vector["code"]) == {
            "stage": vector["stage"], "error_class": vector["errorClass"], "trace_prefix": vector["trace"][:7]}
        symbols = vector["code"]
        wrong = symbols[:-1] + ("2" if symbols[-1] != "2" else "3")
        assert schema.decode_photo_code(wrong) is None
    for text in ("", "CZ-CJF7", "cz-cjf7-a8w5", "CZ-UUUU-UUUU", "CZ-CJF7-A8W5\n"):
        assert schema.decode_photo_code(text) is None


# The ring

def test_the_ring_keeps_the_newest_events_and_counts_the_rest():
    held = PerfRing(max_events=3)
    for n in range(5):
        held.record({"n": n})
    events, dropped = held.drain()
    assert ([json.loads(event)["n"] for event in events], dropped) == ([2, 3, 4], 2)
    assert held.drain() == ([], 0) and held.size_bytes == 0


def test_the_ring_never_holds_more_than_its_bytes_nor_more_than_two_mebibytes():
    assert PerfRing(max_bytes=1 << 30).max_bytes == 2 * 1024 * 1024
    held = PerfRing(max_bytes=1000)
    for n in range(100):
        held.record({"n": n, "text": "x" * 80})
        assert held.size_bytes <= 1000
    held.record({"text": "x" * 5000})
    events, dropped = held.drain()
    assert len(events) + dropped == 101
    assert sum(map(len, events)) <= 1000


def test_a_ring_without_an_upload_address_holds_nothing():
    held = PerfRing(enabled=False)
    held.record({"n": 1})
    assert len(held) == 0


def test_many_threads_can_record_at_once():
    held = PerfRing(max_events=500)
    threads = [threading.Thread(target=lambda: [held.record({"n": n}) for n in range(500)]) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    events, dropped = held.drain()
    assert (len(events), dropped, held.size_bytes) == (500, 3500, 0)


@pytest.mark.parametrize(("url", "used"), [
    ("https://perf.example.test/v1/server", True), ("http://127.0.0.1:9000/v1", True), ("http://localhost:9000/v1", True),
    ("http://perf.example.test/v1", False), ("ftp://perf.example.test", False), ("perf.example.test", False), ("https://", False), ("", False),
])
def test_events_go_only_over_https_or_to_this_computer(url, used):
    assert ring.ingest_url({"PERF_INGEST_URL": url}) == (url if used else None)


class Ingest:
    def __init__(self, *codes):
        self.codes, self.requests = list(codes), []
        self.transport = httpx.MockTransport(self.answer)

    def answer(self, request):
        self.requests.append(request)
        return httpx.Response(self.codes.pop(0) if self.codes else 204)

    def sent(self):
        return [event["n"] for request in self.requests for event in json.loads(request.content)["events"]]


def test_the_flusher_sends_on_time_and_once_more_when_the_api_stops():
    async def run():
        held, ingest = PerfRing(), Ingest()
        held.record({"n": 1})
        task = asyncio.create_task(ring.run_perf_flusher(held, "https://perf.example.test", SECRET, 0.02, ingest.transport))
        while not ingest.requests:
            await asyncio.sleep(0.005)
        task.cancel()
        held.record({"n": 2})
        await asyncio.gather(task, return_exceptions=True)
        return ingest

    ingest = asyncio.run(asyncio.wait_for(run(), 5))
    assert ingest.sent() == [1, 2]
    [first, *_] = ingest.requests
    body = json.loads(first.content)
    assert (body["v"], body["source"], body["dropped"]) == (1, "api", 0)
    expected = ring.hmac.new(SECRET.encode(), first.content, "sha256").hexdigest()
    assert first.headers["x-cozy-perf-signature"] == f"v1={expected}"


def test_events_wait_when_the_upload_fails_and_keep_their_order(caplog):
    async def run():
        held, ingest = PerfRing(), Ingest(500, 500, 204)
        task = asyncio.create_task(ring.run_perf_flusher(held, "https://perf.example.test", "", 0.02, ingest.transport))
        held.record({"n": 1})
        while len(ingest.requests) < 2:
            await asyncio.sleep(0.005)
        held.record({"n": 2})
        while len(held):
            await asyncio.sleep(0.005)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        return ingest

    ingest = asyncio.run(asyncio.wait_for(run(), 5))
    assert [json.loads(request.content)["events"] for request in ingest.requests][-1] == [{"n": 1}, {"n": 2}]
    assert [record.message for record in caplog.records].count(
        "Perf events could not be uploaded; they are kept in memory until the next try") == 1
    assert "x-cozy-perf-signature" not in ingest.requests[0].headers


def test_a_big_backlog_goes_out_in_parts():
    async def run():
        held, ingest = PerfRing(), Ingest()
        for n in range(1100):
            held.record({"n": n})
        async with httpx.AsyncClient(transport=ingest.transport) as client:
            assert await ring.flush(held, client, "https://perf.example.test")
        return ingest

    ingest = asyncio.run(run())
    assert len(ingest.requests) == 3 and ingest.sent() == list(range(1100))


def flushed(held, ingest):
    async def run():
        async with httpx.AsyncClient(transport=ingest.transport) as client:
            return await ring.flush(held, client, "https://perf.example.test", SECRET)
    return asyncio.run(run())


def test_no_batch_is_larger_than_the_ingest_worker_takes(monkeypatch):
    monkeypatch.setenv("GIT_SHA", "a" * 40)
    held, ingest = PerfRing(), Ingest()
    for n in range(400):
        held.record({"n": n, "text": "x" * 4000})
    assert flushed(held, ingest)
    assert ingest.sent() == list(range(400)) and len(ingest.requests) > 1
    assert max(len(request.content) for request in ingest.requests) <= 256 * 1024


@pytest.mark.parametrize("code", [400, 413, 422])
def test_a_refused_batch_is_counted_and_does_not_hold_back_the_next(code):
    held, ingest = PerfRing(), Ingest(code)
    for n in range(501):
        held.record({"n": n})
    assert flushed(held, ingest)
    assert [json.loads(request.content)["dropped"] for request in ingest.requests] == [0, 500]
    assert ingest.sent()[-1] == 500 and len(held) == 0 and held.dropped == 0


def test_an_ingest_that_refuses_everything_ends_the_flush():
    held, ingest = PerfRing(), Ingest(*[422] * 10)
    held.record({"n": 1})
    assert not flushed(held, ingest)
    assert len(ingest.requests) == 2


@pytest.mark.parametrize(("env", "build"), [
    ({"GIT_SHA": "a" * 40, "SOURCE_COMMIT": "b" * 40}, "a" * 40), ({"SOURCE_COMMIT": "b" * 40}, "b" * 40), ({}, None), ({"GIT_SHA": "unknown"}, None),
    ({"GIT_SHA": 'a"' + "b" * 20}, None),
])
def test_a_batch_names_the_build_it_came_from(monkeypatch, env, build):
    for name in ("GIT_SHA", "SOURCE_COMMIT"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    held, ingest = PerfRing(), Ingest()
    held.record({"n": 1})
    assert flushed(held, ingest)
    assert json.loads(ingest.requests[0].content).get("build") == build


def test_uploads_and_tickets_have_different_secrets():
    main = (BACKEND / "main.py").read_text()
    assert 'os.getenv("PERF_INGEST_SECRET", "")' in main and "PERF_TICKET_SECRET" not in main


def test_the_ingest_worker_and_the_api_make_the_same_signatures(monkeypatch):
    path = BACKEND.parents[2] / "infra/apps/perf-ingest/tests/vectors.json"
    if not path.is_file():
        pytest.skip("the image has no infra/ folder")
    vectors = json.loads(path.read_text())
    monkeypatch.setenv("PERF_TICKET_SECRET", vectors["ticket_secret"])
    assert ticket.mint_ticket(vectors["user_id"], now=vectors["minted_at"])["ticket"] == vectors["ticket"]
    assert ticket.pseudonym(vectors["ticket_secret"], vectors["user_id"]) == vectors["pseudonym"]
    signature = ring.hmac.new(vectors["ingest_secret"].encode(), vectors["body"].encode(), "sha256").hexdigest()
    assert vectors["signature"] == f"v1={signature}"


def test_without_an_address_the_flusher_ends_at_once():
    asyncio.run(asyncio.wait_for(ring.run_perf_flusher(PerfRing(), None), 1))


# Fridge threads

def test_fridge_work_has_its_own_threads_and_leaves_the_others_free(monkeypatch):
    async def run():
        monkeypatch.setattr(limiter, "fridge_limiter", limiter.anyio.CapacityLimiter(2))
        go, most, now, lock = threading.Event(), [0], [0], threading.Lock()

        def slow():
            with lock:
                now[0] += 1
                most[0] = max(most[0], now[0])
            go.wait(5)
            with lock:
                now[0] -= 1

        work = [asyncio.create_task(limiter.in_fridge_thread(slow)) for _ in range(30)]
        while now[0] < 2:
            await asyncio.sleep(0.005)
        other = await asyncio.wait_for(anyio.to_thread.run_sync(lambda: "answered"), 2)
        assert anyio.to_thread.current_default_thread_limiter().borrowed_tokens == 0
        go.set()
        await asyncio.gather(*work)
        return other, most[0]

    assert asyncio.run(run()) == ("answered", 2)


def test_the_shared_limiter_works_in_one_event_loop_after_another():
    async def crowd():
        return await asyncio.gather(*(limiter.in_fridge_thread(lambda n=n, add=0: n + add, add=1) for n in range(40)))

    assert asyncio.run(crowd()) == asyncio.run(crowd()) == list(range(1, 41))
    assert limiter.fridge_limiter.borrowed_tokens == 0


@pytest.mark.parametrize(("value", "threads"), [(None, 12), ("20", 20), ("0", 1), ("9999", 64), ("many", 12), ("", 12)])
def test_the_thread_limit_can_be_set_within_reason(monkeypatch, value, threads):
    monkeypatch.delenv("FRIDGE_THREAD_LIMIT", raising=False)
    if value is not None:
        monkeypatch.setenv("FRIDGE_THREAD_LIMIT", value)
    assert limiter.env_int("FRIDGE_THREAD_LIMIT", limiter.FRIDGE_THREADS, 1, limiter.MAX_FRIDGE_THREADS) == threads


def test_no_fridge_route_uses_the_shared_threads():
    def names(tree):
        return {node.attr if isinstance(node, ast.Attribute) else node.id
                for node in ast.walk(tree) if isinstance(node, (ast.Attribute, ast.Name))}

    shared = {"run_in_threadpool", "run_sync", "to_thread"}
    routes = names(ast.parse((BACKEND / "fridge/routes.py").read_text()))
    assert "in_fridge_thread" in routes and not routes & shared
    # Sign-in is not Fridge work, so it must not wait behind it.
    bo1 = {node.name: names(node) for node in ast.parse((BACKEND / "arcade/bo1_fridge.py").read_text()).body
           if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}
    assert "in_fridge_thread" in bo1["_retry_when_store_fails"]
    assert {name for name, used in bo1.items() if used & shared} == {"_fridge_user_id"}


# Backpressure

def guarded(gauge, **limits):
    app = FastAPI()
    app.add_middleware(BackpressureMiddleware, gauge=gauge, **limits)
    app.add_api_route("/{path:path}", lambda path: {"path": path}, methods=["GET", "PUT"])
    return TestClient(app)


FREE = ["/health", "/ready", "/account", "/account/me", "/auth/callback"]
FILE = "/fridge/c/secret-ticket/film.mp4"


@pytest.mark.parametrize("path", FREE)
def test_health_and_sign_in_always_get_through(path):
    gauge = LoadGauge()
    gauge.lag_ms = lambda: 60_000
    gauge.bulk = 1000
    assert guarded(gauge, max_bulk=1, max_lag_ms=1).get(path).status_code == 200


@pytest.mark.parametrize("path", ["/healthy", "/accounts", "/authors", "/readyz", "/arcade/package", "/x/health"])
def test_paths_that_only_look_protected_are_not(path):
    gauge = LoadGauge()
    gauge.lag_ms = lambda: 60_000
    assert guarded(gauge, max_lag_ms=1000).get(path).status_code == 503


def test_a_late_event_loop_answers_503_that_says_when_to_come_back_and_holds_no_ticket():
    gauge, held = LoadGauge(), PerfRing()
    gauge.lag_ms = lambda: 1500
    client = guarded(gauge, max_lag_ms=1000, ring=held)
    reply = client.get(FILE, headers={"X-Request-ID": "cz-4f3a91c07be2d568-2"})
    assert (reply.status_code, reply.headers["retry-after"], reply.headers["cache-control"]) == (503, "2", "no-store")
    assert reply.headers["x-request-id"] == "cz-4f3a91c07be2d568-2"
    assert reply.json() == {"detail": "The server is busy. Try again in a few seconds."}
    assert "x-request-id" not in client.get(FILE, headers={"X-Request-ID": "bad id"}).headers
    events = [json.loads(event) for event in held.drain()[0]]
    assert [follows_schema(event) for event in events] == [True, True]
    assert (events[0]["reason"], events[0]["project"], events[0]["request_id"]) == ("lag", "fridge", "cz-4f3a91c07be2d568-2")
    assert "secret-ticket" not in json.dumps(events)
    gauge.lag_ms = lambda: 900
    assert client.get(FILE).status_code == 200


def test_too_many_open_files_stop_more_files_and_nothing_else():
    gauge = LoadGauge()
    client = guarded(gauge, max_bulk=2)
    gauge.bulk = 2
    assert (client.get(FILE).status_code, client.get(FILE).headers["retry-after"]) == (503, "5")
    assert client.get("/arcade/package").status_code == 200
    assert client.put("/fridge/node/cache/" + "a" * 32).status_code == 200, "readers are waiting for these bytes"
    gauge.bulk = 1
    assert client.get(FILE).status_code == 200
    assert gauge.bulk == 1, "the place is given back"


def test_a_file_that_fails_gives_its_place_back():
    gauge = LoadGauge()

    async def broken(scope, receive, send):
        assert gauge.bulk == 1
        raise RuntimeError("boom")

    scope = {"type": "http", "method": "GET", "path": FILE, "headers": []}
    with pytest.raises(RuntimeError):
        asyncio.run(BackpressureMiddleware(broken, gauge, max_bulk=5)(scope, None, None))
    assert gauge.bulk == 0


def test_limits_of_zero_shed_nothing_and_sockets_are_left_alone():
    gauge = LoadGauge()
    gauge.lag_ms = lambda: 60_000
    gauge.bulk = 1000
    assert guarded(gauge).get(FILE).status_code == 200
    seen = []

    async def app(scope, receive, send):
        seen.append(scope["type"])

    asyncio.run(BackpressureMiddleware(app, gauge, max_bulk=1, max_lag_ms=1)({"type": "websocket", "path": "/x"}, None, None))
    assert seen == ["websocket"]


def test_the_gauge_sees_a_blocked_event_loop_and_forgets_it(monkeypatch):
    async def run():
        now = 0.0
        ticks = asyncio.Queue()

        async def sleep(delay):
            assert delay == limiter.LAG_CHECK_SECONDS
            wake = asyncio.get_running_loop().create_future()
            ticks.put_nowait(wake)
            await wake

        monkeypatch.setattr(limiter, "asyncio", SimpleNamespace(sleep=sleep))
        gauge = LoadGauge(clock=lambda: now)
        task = asyncio.create_task(gauge.watch())
        wake = await ticks.get()
        calm = gauge.lag_ms()
        now += limiter.LAG_CHECK_SECONDS + 0.4
        blocked = gauge.lag_ms()
        wake.set_result(None)
        wake = await ticks.get()
        assert gauge.lag_ms() > 300
        now += limiter.LAG_CHECK_SECONDS
        wake.set_result(None)
        await ticks.get()
        after = gauge.lag_ms()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        return calm, blocked, after, gauge.lag_ms()

    calm, blocked, after, stopped = asyncio.run(asyncio.wait_for(run(), 5))
    assert calm < 200 and blocked > 300 and after < 200 and stopped == 0


def test_the_routes_that_send_fridge_files_count_as_bulk():
    from arcade.routes import router as arcade_router
    from fridge.routes import router as fridge_router

    app = FastAPI()
    app.include_router(arcade_router, prefix="/arcade")
    app.include_router(fridge_router, prefix="/fridge")
    paths = {found.route for found in RouteTemplates(app).inventory() if found.method in ("GET", "HEAD")}
    bulk = {path for path in paths if limiter.BULK.match(re.sub(r"\{[^}]+\}", "x", path))}
    assert bulk == {
        "/fridge/c/{ticket}/{member_path}",
        "/arcade/bo1/fridge/{area}/{rel_path}",
        "/arcade/mw2/fridge/{area}/{rel_path}",
        "/arcade/w/{ticket}/data/maps/{filename}",
        "/arcade/w/{ticket}/arcade/{game_id}/fridge/file/{member_path}",
    }


# What the API records

def test_slow_and_failed_requests_go_into_the_ring_with_their_trace(monkeypatch):
    monkeypatch.setattr("route_usage.perf_counter", partial(next, count(0, 0.01)))
    held = PerfRing()
    app = FastAPI()
    app.add_middleware(RouteUsageMiddleware, usage=RouteUsage(), templates=RouteTemplates(app), perf_ring=held)

    @app.get("/arcade/w/{ticket}/fail")
    def fail(ticket: str):
        raise RuntimeError("secret detail")

    @app.get("/fine")
    def fine():
        return {}

    client = TestClient(app, raise_server_exceptions=False)
    client.get("/fine")
    client.get("/arcade/w/secret-ticket/fail", headers={"X-Request-ID": "cz-4f3a91c07be2d568-1"})
    [event] = [json.loads(line) for line in held.drain()[0]]
    assert follows_schema(event)
    assert (event["event"], event["route"], event["request_id"], event["error_type"]) == (
        "server_error", "/arcade/w/{ticket}/fail", "cz-4f3a91c07be2d568-1", "RuntimeError")
    assert "secret" not in json.dumps(event)


def test_long_poll_and_sse_skip_slow_request_but_still_record_server_errors(monkeypatch):
    import route_usage
    from fastapi import Response
    from fastapi.responses import StreamingResponse

    held = PerfRing()
    app = FastAPI()
    app.add_middleware(RouteUsageMiddleware, usage=RouteUsage(), templates=RouteTemplates(app), perf_ring=held)

    @app.post("/fridge/node/tasks/claim")
    def claim(fail: bool = False):
        if fail:
            return Response(status_code=503)
        return Response(status_code=204)

    @app.get("/mcp")
    def sse_stream():
        return StreamingResponse(iter(["data: hi\n\n"]), media_type="text/event-stream")

    @app.get("/slow")
    def slow():
        return {"ok": True}

    # Every request appears to take 6 seconds (> SLOW_REQUEST_MS).
    ticks = iter([0.0, 6.0, 6.0] * 4)
    monkeypatch.setattr(route_usage, "perf_counter", lambda: next(ticks))

    client = TestClient(app)
    assert client.post("/fridge/node/tasks/claim").status_code == 204
    assert client.get("/mcp").status_code == 200
    assert client.get("/slow").status_code == 200
    assert client.post("/fridge/node/tasks/claim?fail=true").status_code == 503

    events = [json.loads(line) for line in held.drain()[0]]
    assert [(e["event"], e["route"], e["status"]) for e in events] == [
        ("slow_request", "/slow", 200),
        ("server_error", "/fridge/node/tasks/claim", 503),
    ]


def test_a_slow_thaw_goes_into_the_ring_in_its_three_parts():
    held, seconds = PerfRing(), iter([0.0, 4.0, 6.0, 0.0, 0.1, 0.2])
    clock = ThawClock(lambda: next(seconds))
    clock.on_timed = partial(record_thaw, held)
    for total in (9000, 200):
        clock.claimed("task")
        clock.first_byte("task")
        clock.finished("task", "owner", total)
    [event] = [json.loads(line) for line in held.drain()[0]]
    assert follows_schema(event)
    assert [event[name] for name in ("event", "duration_ms", "queue_ms", "first_byte_ms", "transfer_ms")] == ["fridge_thaw", 9000, 3000, 4000, 2000]
    assert "owner" not in json.dumps(event)


WIRED = '''
import json, sys
sys.path.insert(0, {backend!r})
import main
order = [item.cls.__name__ for item in main.app.user_middleware]
gate = next((item.kwargs for item in main.app.user_middleware if item.cls.__name__ == "BackpressureMiddleware"), {{}})
print(json.dumps([order, main.app.state.perf_ring.enabled, gate.get("max_bulk"), gate.get("max_lag_ms")]))
'''


@pytest.fixture(scope="module")
def wired():
    """What the app wires up without and with the settings, from two interpreters at once."""
    keep = {name: value for name, value in os.environ.items() if not name.startswith(("PERF_", "BACKPRESSURE_"))}
    env = {**keep, "DICE_LOCAL_HARNESS": "true", "SUPABASE_URL": "http://127.0.0.1:54321", "SUPABASE_SERVICE_KEY": "synthetic-local-service-key",
           "OPENROUTER_API_KEY": "disabled-for-local-dice-testing", "ENABLE_SCHEDULER": "false"}
    configured = {**env, "BACKPRESSURE_MAX_BULK": "96", "BACKPRESSURE_MAX_LAG_MS": "1500", "PERF_INGEST_URL": "http://127.0.0.1:9/v1"}
    code = WIRED.format(backend=str(BACKEND))
    runs = run_python({"unset": (code, BACKEND, env), "configured": (code, BACKEND, configured)})

    def result(name):
        done = runs[name]
        assert done.returncode == 0, done.stderr[-2000:]
        return json.loads(done.stdout.splitlines()[-1])
    return result


def test_the_api_sheds_nothing_and_records_nothing_until_it_is_set_up(wired):
    order, recording, *_ = wired("unset")
    assert "BackpressureMiddleware" not in order and recording is False


def test_a_browser_can_read_the_503_and_a_shed_request_costs_no_route_lookup(wired):
    order, recording, max_bulk, max_lag_ms = wired("configured")
    assert order.index("ChefsComputeCors") < order.index("BackpressureMiddleware") < order.index("RouteUsageMiddleware")
    assert (recording, max_bulk, max_lag_ms) == (True, 96, 1500)


# Tickets

def test_a_ticket_names_a_player_without_saying_who(secret):
    issued = ticket.mint_ticket(USER, now=1_000)
    assert issued["expires_at"] == 1_000 + 24 * 3600
    assert re.fullmatch(r"[0-9a-f]{16}", ticket.verify_ticket(issued["ticket"], now=1_001))
    assert ticket.verify_ticket(issued["ticket"], now=1_001) == ticket.verify_ticket(ticket.mint_ticket(USER, now=50)["ticket"], now=51)
    assert ticket.pseudonym(SECRET, USER) != ticket.pseudonym(SECRET, str(uuid4()))
    claims = json.loads(ticket._decode(issued["ticket"].split(".")[1]))
    assert claims.keys() == {"u", "e"}
    assert USER not in json.dumps(claims) and ticket.hashlib.sha256(USER.encode()).hexdigest()[:16] != claims["u"]


def test_old_changed_and_foreign_tickets_are_refused(secret, monkeypatch):
    good = ticket.mint_ticket(USER, now=1_000)["ticket"]
    _, payload, signature = good.split(".")
    longer = ticket._encode(json.dumps({"u": "0" * 16, "e": 10**12}).encode())
    assert ticket.verify_ticket(good, now=1_000 + 24 * 3600) is None
    for bad in (f"pt1.{longer}.{signature}", f"pt1.{payload}.{'A' * 43}", good + "A", good[4:], "", None, 7, "pt1..", f"pt1.{payload}."):
        assert ticket.verify_ticket(bad, now=1_001) is None
    monkeypatch.setenv("PERF_TICKET_SECRET", SECRET[::-1])
    assert ticket.verify_ticket(good, now=1_001) is None


@pytest.mark.parametrize("claims", [[], {"u": "x"}, {"u": "zz", "e": 10**12}, {"u": "0" * 16, "e": "soon"}, {"u": 5, "e": 10**12}, "text"])
def test_a_signed_ticket_with_odd_claims_is_refused(secret, claims):
    payload = ticket._encode(json.dumps(claims).encode())
    assert ticket.verify_ticket(f"pt1.{payload}.{ticket._sign(SECRET, payload)}", now=1) is None


def ticket_api():
    from commons_account.routes import current_user
    app = FastAPI()
    app.include_router(performance.router, prefix="/arcade")
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=USER)
    return TestClient(app)


def test_a_signed_in_player_gets_a_ticket(secret):
    reply = ticket_api().post("/arcade/perf-ticket")
    assert reply.status_code == 200
    assert ticket.verify_ticket(reply.json()["ticket"]) == ticket.pseudonym(SECRET, USER)
    assert USER not in reply.text


@pytest.mark.parametrize("weak", ["", "short", None])
def test_without_a_strong_secret_there_are_no_tickets(monkeypatch, weak):
    monkeypatch.delenv("PERF_TICKET_SECRET", raising=False)
    if weak is not None:
        monkeypatch.setenv("PERF_TICKET_SECRET", weak)
    reply = ticket_api().post("/arcade/perf-ticket")
    assert (reply.status_code, reply.json()) == (503, {"detail": "Perf tickets are not configured"})
