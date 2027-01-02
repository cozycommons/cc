"""Unit tests for Fridge cold-tier endpoint metrics and cost-savings calculations."""
import asyncio
import hashlib
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

from fastapi.testclient import TestClient

from fridge import cache, metrics, routes
from fridge.cache import CacheConfig
from tests.routed_app import routed_app

SECRET = b'test-metrics-ticket-secret'
GIB = 1 << 30


class FakeMetricsStore:
    def __init__(self, cache_dir):
        self.cache_dir = cache_dir
        self.libraries: dict[str, dict] = {}
        self.members_map: dict[tuple[str, str], dict] = {}
        self.items: dict[str, dict] = {}
        self.tasks: dict[str, dict] = {}
        self.usage: dict[tuple[str, str, str, str], dict] = {}
        self.objects_by_owner: dict[str, dict] = {}

    def add_library(self, owner_user_id: str, label: str, app: str | None, members: dict[str, bytes]) -> str:
        lib_id = str(uuid4())
        self.libraries[lib_id] = {
            'id': lib_id,
            'owner_user_id': owner_user_id,
            'label': label,
            'kind': 'media',
            'entry': '',
            'app': app,
            'member_count': len(members),
            'bytes': sum(len(b) for b in members.values()),
            'published_at': '2026-12-17T00:00:00+00:00',
        }
        for path, payload in members.items():
            self.members_map[(lib_id, path)] = {
                'path': path,
                'size': len(payload),
                'sha256': hashlib.sha256(payload).hexdigest(),
                'content_type': 'video/mp4',
            }
        return lib_id

    def sweep(self) -> list[str]:
        return []

    def library(self, owner_user_id: str, app: str | None = None) -> list[dict]:
        rows = [row for row in self.libraries.values() if row['owner_user_id'] == owner_user_id]
        if app is not None:
            rows = [row for row in rows if row.get('app') == app]
        return rows

    def library_entry(self, owner_user_id: str, library_id: str) -> dict | None:
        entry = self.libraries.get(library_id)
        if not entry or entry['owner_user_id'] != owner_user_id:
            return None
        return entry

    def member(self, library_id: str, path: str) -> dict | None:
        return self.members_map.get((library_id, path))

    def items_between(self, library_id: str, first: str, last: str) -> list[dict]:
        return [
            row for row in self.items.values()
            if row['library_id'] == library_id and first <= row['path'] <= last
        ]

    def open_items(self, owner_user_id: str, library_id: str, paths: list[str], item_ids: list[str],
                   cap: int, item_cap: int) -> dict:
        out = []
        for path, iid in zip(paths, item_ids):
            existing = self.items.get(iid)
            if existing and existing['state'] != 'cold':
                out.append({'path': path, 'item_id': iid, 'state': existing['state']})
                continue
            member = self.members_map[(library_id, path)]
            task_id = str(uuid4())
            self.tasks[task_id] = {
                'id': task_id,
                'created_at': (datetime.now(timezone.utc) - timedelta(seconds=2)).isoformat(),
            }
            self.items[iid] = {
                'item_id': iid,
                'owner_user_id': owner_user_id,
                'library_id': library_id,
                'path': path,
                'size': member['size'],
                'sha256': member['sha256'],
                'state': 'queued',
                'bytes_ready': 0,
                'pinned': False,
                'task_id': task_id,
            }
            out.append({'path': path, 'item_id': iid, 'state': 'queued'})
        return {'items': out, 'evicted': []}

    def item(self, item_id: str) -> dict | None:
        return self.items.get(item_id)

    def task_lease(self, task_id: str, node_id: str) -> bool:
        return task_id in self.tasks

    def task_created_at(self, task_id: str) -> str | None:
        task = self.tasks.get(task_id)
        return task['created_at'] if task else None

    def advance(self, item_id: str, task_id: str, start: int, ready: int, state: str) -> bool:
        row = self.items.get(item_id)
        if not row:
            return False
        row['bytes_ready'] = ready
        row['state'] = state
        return True

    def cache_usage(self, owner_user_id: str) -> dict:
        rows = [row for row in self.items.values() if row['owner_user_id'] == owner_user_id]
        return {
            'used_bytes': sum(row['size'] for row in rows if row['state'] == 'hot'),
            'reserved_bytes': sum(row['size'] for row in rows if row['state'] in ('queued', 'filling')),
            'pinned_bytes': sum(row['size'] for row in rows if row['pinned']),
        }

    def objects_summary(self, owner_user_id: str) -> dict:
        return self.objects_by_owner.get(owner_user_id, {'object_count': 0, 'unpacked_bytes': 0, 'packed_bytes': 0})

    def record_usage(self, owner_user_id: str, app: str | None, endpoint: str, library_label: str, **counters: int) -> None:
        key = (owner_user_id, app or 'direct', endpoint, library_label)
        row = self.usage.setdefault(key, {
            'day': datetime.now(timezone.utc).date().isoformat(),
            'app': app or 'direct',
            'endpoint': endpoint,
            'library_label': library_label,
            'hot_hits': 0,
            'cold_thaws': 0,
            'evictions': 0,
            'bytes_thawed': 0,
            'bytes_served': 0,
            'thaw_ms_total': 0,
            'thaw_samples': 0,
        })
        row['hot_hits'] += counters.get('hot_hits', 0)
        row['cold_thaws'] += counters.get('cold_thaws', 0)
        row['evictions'] += counters.get('evictions', 0)
        row['bytes_thawed'] += counters.get('bytes_thawed', 0)
        row['bytes_served'] += counters.get('bytes_served', 0)
        row['thaw_ms_total'] += counters.get('thaw_ms', 0)
        row['thaw_samples'] += counters.get('thaw_samples', 0)

    def usage_daily(self, owner_user_id: str, days: int) -> list[dict]:
        return [row for (uid, *_), row in self.usage.items() if uid == owner_user_id]


def test_compute_metrics_calculates_hit_rate_and_cost_savings():
    result = metrics.compute_metrics(
        [
            {
                'day': '2026-12-17',
                'app': 'sprout',
                'endpoint': 'fridge_content',
                'library_label': 'sprout-canto-mando-foundations',
                'hot_hits': 18,
                'cold_thaws': 2,
                'evictions': 1,
                'bytes_thawed': 2 * GIB,
                'bytes_served': 10 * GIB,
                'thaw_ms_total': 6000,
                'thaw_samples': 2,
            },
            {
                'day': '2026-12-17',
                'app': 'arcade',
                'endpoint': 'arcade_map',
                'library_label': 'halo-ce-maps',
                'hot_hits': 4,
                'cold_thaws': 1,
                'evictions': 0,
                'bytes_thawed': GIB,
                'bytes_served': 2 * GIB,
                'thaw_ms_total': 3000,
                'thaw_samples': 1,
            },
        ],
        libraries=[
            {'app': 'sprout', 'bytes': 10 * GIB},
            {'app': 'arcade', 'bytes': 2 * GIB},
        ],
        objects_summary={'object_count': 60, 'unpacked_bytes': 60 * GIB, 'packed_bytes': 58 * GIB},
        cache_usage={'used_bytes': 4 * GIB, 'reserved_bytes': 0, 'pinned_bytes': GIB, 'small_hot_bytes': GIB,
                     'bulk_bytes': 3 * GIB},
        cap_bytes=10 * GIB,
        days=30,
    )

    assert result['totals'] == {
        'hot_hits': 22,
        'cold_thaws': 3,
        'evictions': 1,
        'hit_ratio': 0.88,
        'bytes_thawed': 3 * GIB,
        'bytes_served': 12 * GIB,
        'drive_bytes_avoided': 9 * GIB,
        'avg_thaw_ms': 3000,
    }
    assert result['storage']['cold_offloaded_bytes'] == 56 * GIB
    assert (result['storage']['hot_small_bytes'], result['storage']['hot_bulk_bytes']) == (GIB, 3 * GIB)
    # 56 GiB offloaded * $0.10 = $5.60/mo vs VPS block; 12 GiB served * $0.09 = $1.08 egress avoided.
    assert result['savings']['monthly_storage_saved_usd']['vps_block'] == 5.6
    assert result['savings']['window_egress_saved_usd']['s3_standard'] == 1.08
    assert result['savings']['monthly_total_saved_usd']['vs_vps_block_plus_s3_egress'] == 6.68
    assert [row['endpoint'] for row in result['by_endpoint']] == ['fridge_content', 'arcade_map']
    assert [row['app'] for row in result['by_app']] == ['sprout', 'arcade']


def test_warm_upload_and_content_routes_record_endpoint_metrics(tmp_path):
    alice = str(uuid4())
    node_id = str(uuid4())
    payload = b'SPROUT-VIDEO-FRAME-' * 40
    fake_store = FakeMetricsStore(tmp_path)
    lib_id = fake_store.add_library(alice, 'sprout-canto-mando-foundations', 'sprout', {'videos/ep1.mp4': payload})
    fake_store.objects_by_owner[alice] = {'object_count': 1, 'unpacked_bytes': 50 * GIB, 'packed_bytes': 48 * GIB}

    settings = CacheConfig(tmp_path, max_bytes=10 * GIB, max_item_bytes=4 * GIB, ticket_secret=SECRET, content_origin=None)
    application = routed_app((routes.router, '/fridge'))
    application.state.fridge_cache = settings
    application.dependency_overrides[routes.store] = lambda: fake_store
    application.dependency_overrides[routes.current_user] = application.dependency_overrides[routes.library_reader] = lambda: SimpleNamespace(id=alice)
    application.dependency_overrides[routes.current_user_live] = lambda: SimpleNamespace(id=alice)
    application.dependency_overrides[routes.current_node] = lambda: {'id': node_id, 'owner_user_id': alice}

    client = TestClient(application)

    # 1. Cold warm queues a thaw -> records 1 cold_thaw under fridge_warm (re-warm while queued does NOT double count).
    assert client.post(f'/fridge/library/{lib_id}/warm', json={'paths': ['videos/ep1.mp4']}).status_code == 200
    assert client.post(f'/fridge/library/{lib_id}/warm', json={'paths': ['videos/ep1.mp4']}).status_code == 200

    # 2. Node uploads decrypted bytes -> transitions to hot and records bytes_thawed + thaw latency.
    iid = cache.item_id(lib_id, 'videos/ep1.mp4')
    up = client.put(
        f'/fridge/node/cache/{iid}',
        content=payload,
        headers={'Content-Range': f'bytes 0-{len(payload) - 1}/{len(payload)}'},
    )
    assert up.status_code == 200 and up.json()['state'] == 'hot'

    # 3. Browser streams full video + ranged slice -> records 2 hot_hits and total bytes_served under fridge_content.
    tok = cache.mint_ticket(SECRET, alice, lib_id, int(time.time()) + 300)
    full = client.get(f'/fridge/c/{tok}/videos/ep1.mp4')
    assert full.status_code == 200 and full.content == payload
    ranged = client.get(f'/fridge/c/{tok}/videos/ep1.mp4', headers={'Range': 'bytes=0-99'})
    assert ranged.status_code == 206 and len(ranged.content) == 100

    # 4. GET /fridge/metrics aggregates everything cleanly per endpoint and computes savings.
    report = client.get('/fridge/metrics?days=30')
    assert report.status_code == 200
    data = report.json()
    assert data['totals']['cold_thaws'] == 1
    assert data['totals']['hot_hits'] == 2
    assert data['totals']['bytes_thawed'] == len(payload)
    assert data['totals']['bytes_served'] == len(payload) + 100
    assert data['totals']['avg_thaw_ms'] >= 1000
    by_ep = {(row['endpoint'], row['library_label']): row for row in data['by_endpoint']}
    assert by_ep[('fridge_warm', 'sprout-canto-mando-foundations')]['cold_thaws'] == 1
    assert by_ep[('fridge_content', 'sprout-canto-mando-foundations')]['hot_hits'] == 2
    assert by_ep[('fridge_content', 'sprout-canto-mando-foundations')]['bytes_served'] == len(payload) + 100
    assert data['savings']['monthly_storage_saved_usd']['vps_block'] > 4.9


class ExpiringStore(FakeMetricsStore):
    def open_items(self, owner_user_id, library_id, paths, item_ids, cap, item_cap):
        for iid in item_ids:
            if iid in self.items and self.items[iid]['state'] == 'hot':
                self.items[iid]['state'] = 'cold'
        return super().open_items(owner_user_id, library_id, paths, item_ids, cap, item_cap)


class BrokenMetricsStore(FakeMetricsStore):
    def record_usage(self, *args, **counters):
        raise RuntimeError('metrics table unavailable')


def metrics_client(fake_store, owner):
    settings = CacheConfig(fake_store.cache_dir, max_bytes=10 * GIB, max_item_bytes=4 * GIB, ticket_secret=SECRET,
                           content_origin=None)
    application = routed_app((routes.router, '/fridge'))
    application.state.fridge_cache = settings
    application.dependency_overrides[routes.store] = lambda: fake_store
    application.dependency_overrides[routes.current_user] = application.dependency_overrides[routes.library_reader] = lambda: SimpleNamespace(id=owner)
    application.dependency_overrides[routes.current_user_live] = lambda: SimpleNamespace(id=owner)
    application.dependency_overrides[routes.current_node] = lambda: {'id': str(uuid4()), 'owner_user_id': owner}
    return TestClient(application)


def test_an_expired_item_queued_again_counts_as_a_thaw_not_a_hit(tmp_path):
    owner = str(uuid4())
    fake_store = ExpiringStore(tmp_path)
    lib_id = fake_store.add_library(owner, 'clips', None, {'a.mp4': b'x' * 10})
    iid = cache.item_id(lib_id, 'a.mp4')
    fake_store.items[iid] = {'item_id': iid, 'owner_user_id': owner, 'library_id': lib_id, 'path': 'a.mp4',
                             'size': 10, 'sha256': '', 'state': 'hot', 'bytes_ready': 10, 'pinned': False,
                             'task_id': None}
    client = metrics_client(fake_store, owner)
    assert client.post(f'/fridge/library/{lib_id}/warm', json={'paths': ['a.mp4']}).status_code == 200
    row = fake_store.usage[(owner, 'direct', 'fridge_warm', 'clips')]
    assert (row['hot_hits'], row['cold_thaws']) == (0, 1)


def test_a_failed_metrics_write_does_not_fail_the_upload(tmp_path):
    owner = str(uuid4())
    payload = b'frame' * 20
    fake_store = BrokenMetricsStore(tmp_path)
    lib_id = fake_store.add_library(owner, 'clips', None, {'a.mp4': payload})
    client = metrics_client(fake_store, owner)
    assert client.post(f'/fridge/library/{lib_id}/warm', json={'paths': ['a.mp4']}).status_code == 200
    up = client.put(f"/fridge/node/cache/{cache.item_id(lib_id, 'a.mp4')}", content=payload,
                    headers={'Content-Range': f'bytes 0-{len(payload) - 1}/{len(payload)}'})
    assert (up.status_code, up.json()['state']) == (200, 'hot')


def test_dropped_stream_never_waits_for_the_database_lock(tmp_path):
    import threading

    from fridge import routes as fridge_routes
    from fridge.store import Store, usage_writer

    client_lock = threading.Lock()
    saved = []

    class LockedClient:
        def rpc(self, name, counts):
            return SimpleNamespace(execute=lambda: self.save(counts))

        def save(self, counts):
            with client_lock:
                saved.append(counts['p_bytes_served'])

    store = Store(LockedClient())
    config = CacheConfig(tmp_path, max_bytes=GIB, max_item_bytes=GIB, ticket_secret=SECRET, content_origin=None)
    path = config.item_path('ab' * 32)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b'x' * (4 * 1024 * 1024))
    row = {'item_id': 'ab' * 32, 'state': 'hot', 'size': 4 * 1024 * 1024, 'bytes_ready': 4 * 1024 * 1024}
    blocks = fridge_routes.stream(
        store, config, row, 0, row['size'] - 1, 'viewer',
        on_done=lambda sent: fridge_routes.record_usage(store, 'owner', 'arcade', 'arcade_map', 'bo1-game', bytes_served=sent),
    )
    loop = asyncio.new_event_loop()
    first = len(loop.run_until_complete(anext(blocks)))

    closed = threading.Event()

    def drop_while_holding_the_client_lock():
        with client_lock:
            loop.run_until_complete(blocks.aclose())
            closed.set()

    threading.Thread(target=drop_while_holding_the_client_lock, daemon=True).start()
    assert closed.wait(3), 'closing a dropped stream waited for the database client lock'
    loop.close()
    assert usage_writer.flush()
    assert saved == [first]


def test_failed_usage_writes_do_not_stop_later_ones():
    from fridge.store import Store, usage_writer

    saved = []

    class FlakyClient:
        def rpc(self, name, counts):
            if counts['p_library_label'] == 'bad':
                raise RuntimeError('postgrest 503')
            return SimpleNamespace(execute=lambda: saved.append(counts['p_library_label']))

    store = Store(FlakyClient())
    store.record_usage('owner', 'arcade', 'arcade_map', 'bad', hot_hits=1)
    store.record_usage('owner', 'arcade', 'arcade_map', 'good', hot_hits=1)
    assert usage_writer.flush()
    assert saved == ['good']


def test_a_thaws_time_splits_into_queue_first_byte_and_transfer():
    now = [100.0]
    clock = metrics.ThawClock(lambda: now[0])
    for task, waits in (('one', (2.0, 5.0)), ('two', (4.0, 1.0))):
        clock.claimed(task)
        now[0] += waits[0]
        clock.first_byte(task)
        now[0] += waits[1]
        clock.first_byte(task)
        clock.finished(task, 'alice', 10_000)
    assert clock.summary('alice') == {
        'samples': 2,
        'queue_ms': {'p50': 3000, 'p95': 5000},
        'first_byte_ms': {'p50': 2000, 'p95': 4000},
        'transfer_ms': {'p50': 1000, 'p95': 5000},
    }
    assert clock.summary('bob') == {'samples': 0, 'queue_ms': None, 'first_byte_ms': None, 'transfer_ms': None}


def test_a_thaw_seen_only_in_part_is_not_timed_and_a_retry_starts_over():
    now = [0.0]
    clock = metrics.ThawClock(lambda: now[0])
    clock.first_byte('elsewhere')
    clock.finished('elsewhere', 'alice', 9000)
    clock.claimed('no bytes')
    clock.finished('no bytes', 'alice', 9000)
    assert clock.summary('alice')['samples'] == 0

    clock.claimed('retried')
    clock.first_byte('retried')
    now[0] = 60.0
    clock.claimed('retried')
    now[0] = 61.0
    clock.first_byte('retried')
    now[0] = 63.0
    clock.finished('retried', 'alice', 63_000)
    clock.finished('retried', 'alice', 63_000)
    assert clock.summary('alice') == {'samples': 1, 'queue_ms': {'p50': 60_000, 'p95': 60_000},
                                      'first_byte_ms': {'p50': 1000, 'p95': 1000}, 'transfer_ms': {'p50': 2000, 'p95': 2000}}


def test_the_thaw_clock_stays_small():
    clock = metrics.ThawClock(lambda: 0.0)
    for index in range(metrics.MAX_RUNNING_THAWS * 2):
        clock.claimed(str(index))
    assert len(clock._running) == metrics.MAX_RUNNING_THAWS
    for index in range(metrics.MAX_TIMED_THAWS * 2):
        clock.claimed('task')
        clock.first_byte('task')
        clock.finished('task', 'alice', 0)
    assert clock.summary('alice')['samples'] == metrics.MAX_TIMED_THAWS


class LiningStore(FakeMetricsStore):
    """Answers like the database: sizes with each opened file, and the owner's unfinished thaws oldest first."""

    def open_items(self, owner_user_id, library_id, paths, item_ids, cap, item_cap):
        answer = super().open_items(owner_user_id, library_id, paths, item_ids, cap, item_cap)
        for item in answer['items']:
            row = self.items[item['item_id']]
            item.update(size=row['size'], bytes_ready=row['bytes_ready'])
        return answer

    def unfinished_thaws(self, owner_user_id):
        return [{'state': 'running' if row['state'] == 'filling' else 'queued', 'item_id': row['item_id']}
                for row in self.items.values() if row['owner_user_id'] == owner_user_id and row['state'] in ('queued', 'filling')]

    def claim(self, node_id, owner_user_id, kinds, lease_seconds):
        row = next((row for row in self.items.values() if row['state'] == 'queued'), None)
        return row and {'id': row['task_id'], 'kind': 'thaw', 'sha256': 'a' * 64, 'lease_until': 'soon', 'params': {}}


def test_warm_says_how_much_is_ready_and_how_many_thaws_are_ahead(tmp_path):
    owner = str(uuid4())
    fake_store = LiningStore(tmp_path)
    files = {name: name.encode() * 10 for name in ('a.mp4', 'b.mp4', 'c.mp4', 'd.mp4')}
    lib_id = fake_store.add_library(owner, 'clips', None, files)
    client = metrics_client(fake_store, owner)

    def warm(*paths):
        answer = client.post(f'/fridge/library/{lib_id}/warm', json={'paths': list(paths)})
        assert answer.status_code == 200
        return answer.json()['items']

    warm('a.mp4', 'b.mp4', 'c.mp4')
    fake_store.items[cache.item_id(lib_id, 'a.mp4')].update(state='hot', bytes_ready=50)
    fake_store.items[cache.item_id(lib_id, 'b.mp4')].update(state='filling', bytes_ready=20)
    assert warm(*files) == [
        {'path': 'a.mp4', 'state': 'hot', 'bytes_ready': 50, 'size': 50},
        {'path': 'b.mp4', 'state': 'filling', 'bytes_ready': 20, 'size': 50, 'queue_position': 0},
        {'path': 'c.mp4', 'state': 'queued', 'bytes_ready': 0, 'size': 50, 'queue_position': 1},
        {'path': 'd.mp4', 'state': 'queued', 'bytes_ready': 0, 'size': 50, 'queue_position': 2},
    ]
    fake_store.unfinished_thaws = lambda _owner: 1 / 0
    assert warm('c.mp4') == [{'path': 'c.mp4', 'state': 'queued', 'bytes_ready': 0, 'size': 50}]


def test_metrics_show_the_split_of_a_real_upload(tmp_path, monkeypatch):
    monkeypatch.setattr(metrics, 'thaw_clock', metrics.ThawClock())
    owner = str(uuid4())
    payload = b'frame' * 20
    fake_store = LiningStore(tmp_path)
    lib_id = fake_store.add_library(owner, 'clips', None, {'a.mp4': payload})
    client = metrics_client(fake_store, owner)
    client.post(f'/fridge/library/{lib_id}/warm', json={'paths': ['a.mp4']})
    assert client.post('/fridge/node/tasks/claim', json={'kinds': ['thaw']}).status_code == 200
    half = len(payload) // 2
    for start, end in ((0, half), (half, len(payload))):
        time.sleep(0.05)
        assert client.put(f"/fridge/node/cache/{cache.item_id(lib_id, 'a.mp4')}", content=payload[start:end],
                          headers={'Content-Range': f'bytes {start}-{end - 1}/{len(payload)}'}).status_code == 200
    report = client.get('/fridge/metrics').json()
    phases = report['thaw_phases']
    parts = [phases[name]['p50'] for name in ('queue_ms', 'first_byte_ms', 'transfer_ms')]
    assert phases['samples'] == 1
    assert parts[0] >= 1500 and parts[1] >= 40 and parts[2] >= 40, parts
    assert abs(sum(parts) - report['totals']['avg_thaw_ms']) <= 2


def test_usage_writer_coalesces_batches_and_bounds_queue():
    from fridge.store import UsageWriter

    rpc_calls = []

    class FakeClient:
        def rpc(self, name, payload):
            rpc_calls.append((name, dict(payload)))
            return SimpleNamespace(execute=lambda: None)

    client = FakeClient()
    writer = UsageWriter(max_pending=5, batch_max=64)
    sample = {
        'p_owner_user_id': 'u1',
        'p_app': 'arcade',
        'p_endpoint': 'fridge_content',
        'p_library_label': 'clips',
        'p_hot_hits': 1,
        'p_cold_thaws': 0,
        'p_evictions': 0,
        'p_bytes_thawed': 0,
        'p_bytes_served': 100,
        'p_thaw_ms': 0,
        'p_thaw_samples': 0,
    }
    # Enqueue 8 identical items before starting the worker thread: max_pending=5 bounds queue and drops 3.
    for _ in range(8):
        writer.put(client, dict(sample))
    assert writer.dropped == 3
    assert writer.flush(timeout=2) is True
    # All 5 accepted entries coalesce into a single RPC with summed counters.
    assert len(rpc_calls) == 1
    assert rpc_calls[0][0] == 'fridge_record_usage'
    assert rpc_calls[0][1]['p_hot_hits'] == 5
    assert rpc_calls[0][1]['p_bytes_served'] == 500
