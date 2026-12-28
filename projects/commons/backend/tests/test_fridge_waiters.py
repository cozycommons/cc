import asyncio
import hashlib
import inspect
import time
from types import SimpleNamespace
from uuid import uuid4

import anyio.to_thread
import httpx
import pytest
from fastapi import FastAPI

from fridge import cache
from fridge import routes as fridge_routes
from fridge.bell import bytes_landed, thaw_queued
from fridge.cache import CacheConfig
from fridge.routes import FridgeError

SECRET = b"waiters-test-ticket-secret-32byte"


class FillingStore:
    """One member's library whose items start queued and fill only when a test says so."""

    def __init__(self, rows: dict[str, dict] | None = None):
        self.rows = rows or {}
        self.reads = 0
        self.usage: list[dict] = []
        self.library_id = str(uuid4())
        self.files: dict[str, bytes] = {}

    def item(self, item_id: str) -> dict | None:
        self.reads += 1
        row = self.rows.get(item_id)
        return dict(row) if row else None

    def sweep(self):
        return []

    def accessible_library(self, viewer, library_id):
        return {"id": library_id, "owner_user_id": viewer, "label": "clips", "app": None, "shared": False}

    def member(self, library_id, path):
        data = self.files[path]
        return {"path": path, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "content_type": "video/mp4"}

    def open_items(self, owner, library_id, paths, item_ids, cap, item_cap):
        for path, item_id in zip(paths, item_ids):
            self.rows.setdefault(item_id, {"item_id": item_id, "state": "queued", "bytes_ready": 0, "size": len(self.files[path])})
        return {"evicted": [], "items": [{"path": path, "prior_state": None, **self.rows[item_id]} for path, item_id in zip(paths, item_ids)]}

    def record_usage(self, *_names, **counters):
        self.usage.append(counters)

    def land(self, config: CacheConfig, path: str, ready: int | None = None, ring: bool = True) -> None:
        item_id = cache.item_id(self.library_id, path)
        data = self.files[path]
        ready = len(data) if ready is None else ready
        target = config.item_path(item_id)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data[:ready])
        self.rows[item_id].update(state="hot" if ready == len(data) else "filling", bytes_ready=ready)
        if ring:
            bytes_landed.ring(item_id)


@pytest.fixture
def waiters(monkeypatch):
    fresh = fridge_routes.Waiters(fridge_routes.MAX_WAITERS, fridge_routes.WAITERS_PER_USER)
    monkeypatch.setattr(fridge_routes, "waiters", fresh)
    return fresh


@pytest.fixture
def site(tmp_path, waiters):
    store = FillingStore()
    config = CacheConfig(tmp_path, max_bytes=1 << 30, max_item_bytes=1 << 30, ticket_secret=SECRET, content_origin=None)
    app = FastAPI()
    app.state.fridge_cache = config
    app.include_router(fridge_routes.router, prefix="/fridge")
    app.dependency_overrides[fridge_routes.store] = lambda: store

    def url(path, viewer="10000000-0000-4000-8000-000000000001"):
        return f"/fridge/c/{cache.mint_ticket(SECRET, viewer, store.library_id, int(time.time()) + 300)}/{path}"

    return SimpleNamespace(store=store, config=config, app=app, url=url, waiters=waiters,
                           client=lambda: httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://testserver"))


async def until(check, seconds=5.0):
    deadline = time.monotonic() + seconds
    while not check():
        assert time.monotonic() < deadline, "timed out"
        await asyncio.sleep(0.01)


def test_twenty_cold_reads_by_one_member_all_wait_and_hold_no_worker_thread(site):
    paths = [f"clip-{index}.mp4" for index in range(20)]
    site.store.files = {path: path.encode() * 50 for path in paths}

    async def read_all():
        async with site.client() as client:
            reads = [asyncio.create_task(client.get(site.url(path))) for path in paths]
            await until(lambda: site.waiters.held.total() == 20)
            threads = anyio.to_thread.current_default_thread_limiter()
            await until(lambda: threads.borrowed_tokens == 0)
            await asyncio.sleep(0.2)
            assert threads.borrowed_tokens == 0 and not any(read.done() for read in reads)
            for path in paths:
                site.store.land(site.config, path)
            return await asyncio.gather(*reads)

    started = time.monotonic()
    replies = asyncio.run(read_all())
    assert [(reply.status_code, reply.content) for reply in replies] == [(200, site.store.files[path]) for path in paths]
    assert time.monotonic() - started < fridge_routes.POLL_SECONDS, "the bell woke them, not the poll"
    assert not site.waiters.held and not bytes_landed._listeners


def test_more_cold_reads_than_worker_threads_still_leave_the_api_free(site):
    members = [str(uuid4()) for _ in range(3)]
    site.store.files = {"clip.mp4": b"x" * 100}

    async def read_all():
        async with site.client() as client:
            reads = [asyncio.create_task(client.get(site.url("clip.mp4", member))) for member in members for _ in range(16)]
            await until(lambda: site.waiters.held.total() == 48)
            other = await asyncio.wait_for(anyio.to_thread.run_sync(lambda: "answered"), 2)
            site.store.land(site.config, "clip.mp4")
            return other, await asyncio.gather(*reads)

    other, replies = asyncio.run(read_all())
    assert other == "answered" and {reply.status_code for reply in replies} == {200}


def test_a_cold_read_polls_every_five_seconds_and_not_more(site):
    assert fridge_routes.POLL_SECONDS == 5.0
    site.store.files = {"clip.mp4": b"x" * 100}

    async def read():
        async with site.client() as client:
            reading = asyncio.create_task(client.get(site.url("clip.mp4")))
            await until(lambda: site.waiters.held.total() == 1)
            await asyncio.sleep(1.2)
            reads = site.store.reads
            site.store.land(site.config, "clip.mp4")
            return reads, await reading

    reads, reply = asyncio.run(read())
    assert reads == 2, "one look before waiting and one after the bell is hung up"
    assert reply.status_code == 200


def test_the_poll_finds_bytes_that_landed_through_another_process(site, monkeypatch):
    monkeypatch.setattr(fridge_routes, "POLL_SECONDS", 0.1)
    site.store.files = {"clip.mp4": b"x" * 100}

    async def read():
        async with site.client() as client:
            reading = asyncio.create_task(client.get(site.url("clip.mp4")))
            await until(lambda: site.waiters.held.total() == 1)
            site.store.land(site.config, "clip.mp4", ring=False)
            return await asyncio.wait_for(reading, 3)

    assert asyncio.run(read()).content == b"x" * 100


def test_a_wait_ends_on_time_and_not_at_the_next_poll(monkeypatch, waiters):
    monkeypatch.setattr(fridge_routes, "WAIT_SECONDS", 0.2)
    store = FillingStore({"filling": {"item_id": "filling", "state": "filling", "bytes_ready": 10, "size": 100}})
    started = time.monotonic()
    with pytest.raises(FridgeError) as refused:
        asyncio.run(fridge_routes.wait_for(store, "filling", 50, "alice"))
    assert 0.2 <= time.monotonic() - started < 2
    assert (refused.value.status, refused.value.code) == (503, "thawing")


def test_a_stream_waits_for_the_rest_of_a_filling_file(site):
    data = bytes(range(256)) * 8
    site.store.files = {"clip.mp4": data}

    async def read():
        async with site.client() as client:
            item_id = cache.item_id(site.store.library_id, "clip.mp4")
            site.store.open_items(None, None, ["clip.mp4"], [item_id], 0, 0)
            site.store.land(site.config, "clip.mp4", 500)
            reading = asyncio.create_task(client.get(site.url("clip.mp4")))
            await until(lambda: site.waiters.held.total() == 1)
            await until(lambda: anyio.to_thread.current_default_thread_limiter().borrowed_tokens == 0)
            site.store.land(site.config, "clip.mp4")
            return await reading

    reply = asyncio.run(read())
    assert (reply.status_code, reply.content) == (200, data)
    assert {"bytes_served": len(data)}.items() <= site.store.usage[-1].items()


def test_a_reader_who_leaves_gives_the_place_back(site):
    site.store.files = {"clip.mp4": b"x" * 100}

    async def leave():
        async with site.client() as client:
            reading = asyncio.create_task(client.get(site.url("clip.mp4")))
            await until(lambda: site.waiters.held.total() == 1)
            reading.cancel()
            await asyncio.gather(reading, return_exceptions=True)

    asyncio.run(leave())
    assert not site.waiters.held and not bytes_landed._listeners


def test_one_member_may_use_spare_places_but_never_the_last_share():
    waiters = fridge_routes.Waiters(total=6, share=2)
    held = [waiters.slot("alice") for _ in range(4)]
    for slot in held:
        slot.__enter__()
    with pytest.raises(FridgeError) as refused, waiters.slot("alice"):
        pass
    assert refused.value.status == 503
    assert (refused.value.code, refused.value.headers) == ("thawing", {"Retry-After": "5"})
    with waiters.slot("bob"), waiters.slot("bob"):
        assert waiters.held == {"alice": 4, "bob": 2}
        with pytest.raises(FridgeError), waiters.slot("carol"):
            pass
    held.pop().__exit__(None, None, None)
    with waiters.slot("alice"):
        assert waiters.held["alice"] == 4


def test_a_full_house_refuses_a_wait_but_not_what_is_ready(monkeypatch):
    monkeypatch.setattr(fridge_routes, "waiters", fridge_routes.Waiters(total=0, share=0))
    store = FillingStore({
        "filling": {"item_id": "filling", "state": "filling", "bytes_ready": 10, "size": 100},
        "hot": {"item_id": "hot", "state": "hot", "bytes_ready": 100, "size": 100},
    })
    wait = lambda *args: asyncio.run(fridge_routes.wait_for(store, *args, "alice"))  # noqa: E731
    started = time.monotonic()
    with pytest.raises(FridgeError) as refused:
        wait("filling", 50)
    assert time.monotonic() - started < 1
    assert (refused.value.status, refused.value.code, refused.value.headers) == (503, "thawing", {"Retry-After": "5"})
    assert wait("hot", 50)["state"] == "hot"
    assert wait("filling", 5)["bytes_ready"] == 10


def test_a_short_range_waits_for_its_last_byte_so_it_is_never_cut_off(monkeypatch, waiters):
    monkeypatch.setattr(fridge_routes, "WAIT_SECONDS", 0.0)
    store = FillingStore({"filling": {"item_id": "filling", "state": "filling", "bytes_ready": 10, "size": 100}})

    assert asyncio.run(fridge_routes.wait_for_range(store, "filling", 0, 9, "alice"))["bytes_ready"] == 10
    with pytest.raises(FridgeError) as refused:
        asyncio.run(fridge_routes.wait_for_range(store, "filling", 0, 10, "alice"))
    assert refused.value.status == 503


def test_a_long_range_starts_as_soon_as_its_first_byte_lands():
    size = fridge_routes.WHOLE_REPLY_BYTES * 2
    store = FillingStore({"filling": {"item_id": "filling", "state": "filling", "bytes_ready": 10, "size": size}})

    assert asyncio.run(fridge_routes.wait_for_range(store, "filling", 0, size - 1, "alice"))["bytes_ready"] == 10


def test_every_route_that_can_wait_runs_on_the_event_loop():
    from arcade import handheld, vault_routes
    from arcade import routes as arcade_routes
    from arcade.bo1_fridge import bo1_fridge_stream_file

    for endpoint in (fridge_routes.content, bo1_fridge_stream_file, arcade_routes.member_web_launch_map_file,
                     arcade_routes.member_web_launch_fridge_file, handheld.handheld_rom, handheld.handheld_cover,
                     vault_routes.vault_cover, vault_routes.romm_cover, vault_routes.romm_rom_file):
        assert inspect.iscoroutinefunction(endpoint), endpoint.__name__


@pytest.mark.parametrize("by_node", [False, True])
def test_approving_a_computer_wakes_a_held_claim_for_its_handoff(by_node):
    owner, rung = str(uuid4()), []
    app = FastAPI()
    app.include_router(fridge_routes.router, prefix="/fridge")
    app.dependency_overrides[fridge_routes.store] = lambda: SimpleNamespace(
        approve=lambda *_: "approved", node_approve=lambda *_: "approved")
    app.dependency_overrides[fridge_routes.current_user_live] = lambda: SimpleNamespace(id=owner)
    app.dependency_overrides[fridge_routes.current_node] = lambda: {"id": "node", "owner_user_id": owner}

    async def approve():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://testserver") as client:
            body = {"age_public_key": "age1" + "q" * 58, "witness": "tailnet_owner"} if by_node else None
            return await client.post(f"/fridge{'/node' if by_node else ''}/enrollments/{uuid4()}/approve", json=body)

    with thaw_queued.listening(owner, lambda: rung.append(owner)):
        assert asyncio.run(approve()).json() == {"state": "approved"}
    assert rung == [owner]


@pytest.mark.parametrize(("state", "rings"), [("queued", 1), ("failed", 0)])
def test_a_failed_thaw_that_goes_back_in_the_queue_wakes_a_held_claim(state, rings):
    owner, rung = str(uuid4()), []
    app = FastAPI()
    app.include_router(fridge_routes.router, prefix="/fridge")
    app.dependency_overrides[fridge_routes.store] = lambda: SimpleNamespace(
        settle=lambda *_args, **_kwargs: {"state": state, "lease_until": None})
    app.dependency_overrides[fridge_routes.current_node] = lambda: {"id": "node", "owner_user_id": owner}

    async def fail():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://testserver") as client:
            return await client.post(f"/fridge/node/tasks/{uuid4()}/fail", json={"code": "drive_unreachable"})

    with thaw_queued.listening(owner, lambda: rung.append(owner)):
        assert asyncio.run(fail()).json() == {"state": state, "lease_until": None}
    assert rung == [owner] * rings


def test_an_idle_computer_gets_a_requeued_thaw_at_once():
    owner = str(uuid4())
    task = {"id": str(uuid4()), "kind": "thaw", "sha256": "a" * 64, "lease_until": "soon", "params": {}}
    queue = []
    app = FastAPI()
    app.include_router(fridge_routes.router, prefix="/fridge")

    def settle(*_args, **_kwargs):
        queue.append(task)
        return {"state": "queued", "lease_until": None}

    app.dependency_overrides[fridge_routes.store] = lambda: SimpleNamespace(
        settle=settle, claim=lambda *_: queue.pop() if queue else None)
    app.dependency_overrides[fridge_routes.current_node] = lambda: {"id": "node", "owner_user_id": owner}

    async def hand_over():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://testserver") as client:
            idle = asyncio.create_task(client.post("/fridge/node/tasks/claim?wait_seconds=20", json={"kinds": ["thaw"]}))
            await until(lambda: owner in thaw_queued._listeners)
            await asyncio.sleep(0.1)
            assert not idle.done()
            await client.post(f"/fridge/node/tasks/{task['id']}/fail", json={"code": "drive_unreachable"})
            return await asyncio.wait_for(idle, 2)

    assert asyncio.run(hand_over()).json()["task_id"] == task["id"]


def test_head_and_unsatisfiable_range_do_not_start_cold_thaws(site):
    site.store.files = {"movie.mp4": b"0123456789"}
    opened = []
    orig_open = site.store.open_items

    def spy_open(*args, **kwargs):
        opened.append(args)
        return orig_open(*args, **kwargs)

    site.store.open_items = spy_open

    async def probe():
        async with site.client() as client:
            r_head = await client.head(site.url("movie.mp4"))
            r_head_range = await client.head(site.url("movie.mp4"), headers={"Range": "bytes=2-5"})
            r_bad_range = await client.get(site.url("movie.mp4"), headers={"Range": "bytes=50-99"})
            return r_head, r_head_range, r_bad_range

    r_head, r_head_range, r_bad_range = asyncio.run(probe())
    assert r_head.status_code == 200 and r_head.headers["content-length"] == "10" and r_head.content == b""
    assert r_head_range.status_code == 206 and r_head_range.headers["content-range"] == "bytes 2-5/10"
    assert r_bad_range.status_code == 416 and r_bad_range.headers["content-range"] == "bytes */10"
    assert opened == [], "HEAD and invalid Range must not initiate cold thaws"


def test_concurrent_waiters_on_same_item_coalesce_readiness_queries(site):
    site.store.files = {"shared.mp4": b"A" * 200}
    orig_item = site.store.item

    def slow_item(item_id: str):
        time.sleep(0.03)
        return orig_item(item_id)

    site.store.item = slow_item

    async def swarm():
        async with site.client() as client:
            reads = [asyncio.create_task(client.get(site.url("shared.mp4"))) for _ in range(10)]
            await until(lambda: site.waiters.held.total() == 10)
            reads_before_wake = site.store.reads
            site.store.land(site.config, "shared.mp4")
            replies = await asyncio.gather(*reads)
            return replies, site.store.reads - reads_before_wake

    replies, wake_reads = asyncio.run(swarm())
    assert [(r.status_code, r.content) for r in replies] == [(200, b"A" * 200)] * 10
    assert wake_reads <= 2, f"expected coalesced DB read on bell wake, got {wake_reads} reads for 10 waiters"


def test_coalescing_works_across_per_request_store_wrappers_and_avoids_stale_join():
    shared_client = object()
    reads = []
    state = {"row": {"item_id": "item-1", "state": "queued", "bytes_ready": 0, "size": 10}}

    class PerRequestStore:
        def __init__(self):
            self.client = shared_client

        def item(self, item_id: str):
            reads.append(item_id)
            time.sleep(0.03)
            return dict(state["row"])

    async def check():
        # Distinct Store instances sharing one client coalesce concurrent reads into 1 DB call.
        res = await asyncio.gather(*[fridge_routes._read_item_coalesced(PerRequestStore(), "item-1") for _ in range(8)])
        assert len(res) == 8 and len(reads) == 1

        # A waiter woken after an older read started must not join the stale pre-wake read,
        # while all waiters woken by the same bell ring share one fresh DB read.
        reads.clear()
        stale_task = asyncio.create_task(
            fridge_routes._read_item_coalesced(PerRequestStore(), "item-1", min_gen=bytes_landed.generation)
        )
        await asyncio.sleep(0.005)
        state["row"] = {"item_id": "item-1", "state": "hot", "bytes_ready": 10, "size": 10}
        bytes_landed.ring("item-1")
        post_bell_gen = bytes_landed.generation
        fresh_a, fresh_b = await asyncio.gather(
            fridge_routes._read_item_coalesced(PerRequestStore(), "item-1", min_gen=post_bell_gen),
            fridge_routes._read_item_coalesced(PerRequestStore(), "item-1", min_gen=post_bell_gen),
        )
        await stale_task
        assert fresh_a["state"] == "hot" and fresh_b["state"] == "hot"
        # 1 stale read + 1 shared fresh read for both post-bell waiters.
        assert len(reads) == 2

    asyncio.run(check())
