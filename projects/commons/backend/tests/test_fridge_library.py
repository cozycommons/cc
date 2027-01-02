import hashlib
import json
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote
from uuid import uuid4

import anyio
import pytest
from starlette.requests import Request
from fastapi import FastAPI, Response
from fastapi.testclient import TestClient

from espn.public_compression import PublicPredictionsCompression
from fridge import cache, routes, shares
from fridge.cache import CacheConfig
from fridge.origin import ContentOriginGuard
from fridge.store import Store, StoreRefusal
from tests.jwt_helpers import JwtTestIssuer
from tests.routed_app import routed_app
from tests.test_fridge import age_key, enroll, enrolled_node, fridge, needs_database, sealed

SECRET = b'test-ticket-secret'
CONTENT = 'https://content.example'


def config(tmp_path, max_bytes=100, max_item_bytes=60, content_origin=None, secret=SECRET) -> CacheConfig:
    return CacheConfig(tmp_path, max_bytes, max_item_bytes, secret, content_origin)


def app(client, settings: CacheConfig, user_id: str | None = None, guarded: bool = False):
    application = routed_app((routes.router, '/fridge'))
    application.state.fridge_supabase = client
    application.state.fridge_cache = settings
    if user_id:
        application.dependency_overrides[routes.current_user] = application.dependency_overrides[routes.library_reader] = lambda: SimpleNamespace(id=user_id)
        application.dependency_overrides[routes.current_user_live] = lambda: SimpleNamespace(id=user_id)
    if guarded:
        application.add_middleware(ContentOriginGuard, origin=settings.content_origin)
    return application


def http(client, settings: CacheConfig, user_id: str | None = None, base_url='http://testserver', guarded=False):
    return TestClient(app(client, settings, user_id, guarded), base_url=base_url)


@pytest.fixture(autouse=True)
def quick_waits(monkeypatch):
    monkeypatch.setattr(routes, 'WAIT_SECONDS', 0.4)
    monkeypatch.setattr(routes, 'POLL_SECONDS', 0.05)
    routes._last_sweep[0] = float('-inf')


def test_tickets_resist_forgery_and_carry_owner_library_and_expiry():
    owner, library = str(uuid4()), str(uuid4())
    minted = cache.mint_ticket(SECRET, owner, library, 2_000_000_000)
    assert len(minted) == 96
    assert cache.open_ticket(SECRET, minted) == (owner, library, 2_000_000_000)
    assert cache.open_ticket(b'other', minted) is None
    flipped = minted[:40] + ('A' if minted[40] != 'A' else 'B') + minted[41:]
    assert cache.open_ticket(SECRET, flipped) is None
    assert cache.open_ticket(SECRET, minted[:-1]) is None
    assert cache.open_ticket(SECRET, '../' + minted[3:]) is None


def test_forged_and_expired_tickets_are_refused_before_any_lookup(tmp_path):
    settings = config(tmp_path)
    reader = http(None, settings)
    stale = cache.mint_ticket(SECRET, str(uuid4()), str(uuid4()), int(time.time()) - 1)
    response = reader.get(f'/fridge/c/{stale}/a.mp4')
    assert (response.status_code, response.json()) == (410, {'error': {'code': 'expired'}})
    assert response.headers['cache-control'] == 'private, no-store'
    assert response.headers['x-content-type-options'] == 'nosniff'
    assert response.headers['referrer-policy'] == 'no-referrer'
    forged = cache.mint_ticket(b'guess', str(uuid4()), str(uuid4()), int(time.time()) + 60)
    assert reader.get(f'/fridge/c/{forged}/a.mp4').json() == {'error': {'code': 'forbidden'}}
    assert http(None, config(tmp_path, secret=None)).get(f'/fridge/c/{forged}/a.mp4').status_code == 404


def test_tickets_are_not_minted_without_a_secret(tmp_path):
    browser = http(None, config(tmp_path, secret=None), str(uuid4()))
    assert browser.post(f'/fridge/library/{uuid4()}/ticket').json() == {'error': {'code': 'unavailable'}}


def test_byte_ranges():
    assert cache.byte_range(None, 100) is None
    assert cache.byte_range('bytes=10-19', 100) == (10, 19)
    assert cache.byte_range('bytes=90-', 100) == (90, 99)
    assert cache.byte_range('bytes=90-500', 100) == (90, 99)
    assert cache.byte_range('bytes=-5', 100) == (95, 99)
    assert cache.byte_range('bytes=-500', 100) == (0, 99)
    assert cache.byte_range('bytes=100-', 100) is False
    assert cache.byte_range('bytes=20-10', 100) is False
    assert cache.byte_range('bytes=-0', 100) is False
    assert cache.byte_range('bytes=0-1,5-6', 100) is None
    assert cache.byte_range('items=0-1', 100) is None


def test_api_origin_serves_only_allowlisted_types_inline_and_sandboxed():
    for inline in ['video/mp4', 'audio/ogg', 'image/png', 'image/avif', 'application/pdf', 'text/plain; charset=utf-8',
                   'text/vtt']:
        headers = cache.disposition_headers(inline, 'a/b', False)
        assert headers['Content-Security-Policy'] == 'sandbox' and 'Content-Disposition' not in headers
    for risky in ['text/html', 'image/svg+xml', 'application/javascript', 'application/xml', 'text/xml',
                  'application/octet-stream']:
        headers = cache.disposition_headers(risky, 'dir/evil name".html', False)
        assert headers['Content-Disposition'] == "attachment; filename*=UTF-8''evil%20name%22.html"
    assert cache.disposition_headers('text/html', 'index.html', True) == {'Content-Type': 'text/html'}


def test_content_origin_guard_strips_credentials_and_hides_other_routes():
    inner = FastAPI()
    seen = {}

    @inner.get('/fridge/c/{ticket}/{path:path}')
    def content(ticket: str, path: str, response: Response):
        response.set_cookie('session', 'x')
        return {'ok': True}

    @inner.middleware('http')
    async def record(request, call_next):
        seen['cookie'] = request.headers.get('cookie')
        seen['authorization'] = request.headers.get('authorization')
        return await call_next(request)

    @inner.get('/fridge/node/me')
    def me():
        return {'ok': True}

    inner.add_middleware(ContentOriginGuard, origin=CONTENT)
    on_content = TestClient(inner, base_url=CONTENT)
    answer = on_content.get('/fridge/c/abc/x.html', headers={'Cookie': 'session=1', 'Authorization': 'Bearer fnode_x'})
    assert answer.status_code == 200 and 'set-cookie' not in answer.headers
    assert seen == {'cookie': None, 'authorization': None}
    assert on_content.get('/fridge/node/me').status_code == 404
    on_api = TestClient(inner)
    assert on_api.get('/fridge/node/me').status_code == 200
    assert on_api.get('/fridge/c/abc/x.html').status_code == 404


def test_reconcile_deletes_orphans_and_resets_short_files(tmp_path):
    settings = config(tmp_path)
    rows = []
    for name, state, size, ready, written in [('a' * 32, 'filling', 10, 8, 4), ('b' * 32, 'hot', 10, 10, 9),
                                              ('c' * 32, 'hot', 10, 10, 10), ('d' * 32, 'filling', 10, 4, 6)]:
        path = settings.item_path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'x' * written)
        rows.append({'item_id': name, 'state': state, 'size': size, 'bytes_ready': ready})
    orphan = settings.item_path('e' * 32)
    orphan.parent.mkdir(parents=True, exist_ok=True)
    orphan.write_bytes(b'x')
    assert cache.reconcile(settings, lambda: rows) == (['a' * 32], ['b' * 32])
    assert not orphan.exists() and not settings.item_path('a' * 32).exists()
    assert settings.item_path('c' * 32).exists() and settings.item_path('d' * 32).exists()


def test_library_bodies_reject_unsafe_paths_and_types():
    member = {'path': 'clips/a.mp4', 'size': 1, 'sha256': 'a' * 64, 'content_type': 'video/mp4'}
    base = {'object_sha256': 'b' * 64, 'label': 'clips', 'kind': 'media', 'entry': '', 'members': [member]}
    assert routes.Publish.model_validate(base)
    for bad_path in ['../a', '/abs', 'a//b', 'a/./b', 'a\\b', 'a\nb', '', 'x' * 1025]:
        with pytest.raises(ValueError):
            routes.Publish.model_validate({**base, 'members': [{**member, 'path': bad_path}]})
    for bad_type in ['text/html<script>', 'TEXT/HTML', 'video', 'text/plain; boundary=x']:
        with pytest.raises(ValueError):
            routes.Publish.model_validate({**base, 'members': [{**member, 'content_type': bad_type}]})
    with pytest.raises(ValueError):
        routes.Publish.model_validate({**base, 'members': [member, member]})
    with pytest.raises(ValueError):
        routes.Publish.model_validate({**base, 'entry': 'index.html'})


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def blob(name: str, size: int) -> bytes:
    return (name.encode() * size)[:size]


MEDIA = {'a.mp4': ('video/mp4', 40), 'b.mp4': ('video/mp4', 40), 'c.mp4': ('video/mp4', 40),
         'big.mkv': ('video/x-matroska', 70), 'page.html': ('text/html', 12), 'empty.txt': ('text/plain', 0)}


A_QUEUED = {'path': 'a.mp4', 'state': 'queued', 'bytes_ready': 0, 'size': 40, 'queue_position': 1}


def library_for(client, user_id: str, settings: CacheConfig, members=MEDIA, kind='media'):
    node_id, auth = enrolled_node(client, user_id, f'n{uuid4().hex[:8]}')
    machine = http(client, settings)
    assert machine.post('/fridge/node/heartbeat', headers=auth, json={'has_drive': True, 'version': '1'}).status_code == 200
    object_sha = uuid4().hex * 2
    report = {'sha256': object_sha, 'kind': 'archive', 'class': 'regenerable', 'label': 'media', 'size': 1,
              'packed': 1, 'wrapped_key': sealed(), 'replica': {'drive_account_label': 'main', 'verified_sha256': 'e' * 64}}
    assert machine.post('/fridge/node/objects', headers=auth, json=report).json() == {'durable': True}
    published = machine.post('/fridge/node/library', headers=auth, json={
        'object_sha256': object_sha, 'label': 'clips', 'kind': kind, 'entry': '',
        'members': [{'path': path, 'size': size, 'sha256': sha(blob(path, size)), 'content_type': kind_}
                    for path, (kind_, size) in members.items()]})
    assert published.status_code == 200, published.text
    return SimpleNamespace(node_id=node_id, auth=auth, machine=machine, object_sha=object_sha,
                           library_id=published.json()['library_id'],
                           browser=http(client, settings, user_id))


def fill(lib, path: str, data: bytes | None = None) -> dict:
    task = lib.machine.post('/fridge/node/tasks/claim', headers=lib.auth, json={'kinds': ['thaw']}).json()
    assert task['params']['path'] == path and task['sha256'] == lib.object_sha
    size = task['params']['size']
    data = blob(path, size) if data is None else data
    answer = lib.machine.put(f"/fridge/node/cache/{task['params']['item_id']}", headers={
        **lib.auth, 'Content-Range': f'bytes 0-{size - 1}/{size}'}, content=data)
    lib.machine.post(f"/fridge/node/tasks/{task['task_id']}/complete", headers=lib.auth, json={'result': {}})
    return answer.json()


def states(lib) -> dict:
    return {m['path']: (m['state'], m['pinned'])
            for m in lib.browser.get(f'/fridge/library/{lib.library_id}/members').json()['members']}


def warm(lib, *paths):
    return lib.browser.post(f'/fridge/library/{lib.library_id}/warm', json={'paths': list(paths)})


@needs_database
def test_reservation_evicts_least_recent_hot_items_and_refuses_past_the_members_half(fridge, tmp_path):
    client, (alice, _), sql = fridge
    settings = config(tmp_path)
    lib = library_for(client, alice, settings)
    assert warm(lib, 'a.mp4').json() == {'items': [A_QUEUED]}
    assert fill(lib, 'a.mp4') == {'bytes_ready': 40, 'state': 'hot'}
    assert warm(lib, 'b.mp4').json()['items'][0]['state'] == 'queued'
    assert fill(lib, 'b.mp4')['state'] == 'hot'
    a_item = cache.item_id(lib.library_id, 'a.mp4')
    assert settings.item_path(a_item).read_bytes() == blob('a.mp4', 40)

    assert warm(lib, 'c.mp4').json()['items'][0]['state'] == 'queued'
    assert not settings.item_path(a_item).exists()
    assert states(lib)['a.mp4'] == ('cold', False) and states(lib)['b.mp4'] == ('hot', False)

    b_item = cache.item_id(lib.library_id, 'b.mp4')
    limited = lib.browser.post(f'/fridge/cache/{b_item}/pin')
    assert (limited.status_code, limited.json()) == (507, {'error': {'code': 'pin_limit'}})
    full = warm(lib, 'a.mp4')
    assert (full.status_code, full.json()) == (507, {'error': {'code': 'cache_full'}})
    assert sql(f"SELECT count(*) FROM fridge_tasks WHERE owner_user_id='{alice}' AND params->>'path'='a.mp4'") == '1'
    big = warm(lib, 'big.mkv')
    assert (big.status_code, big.json()) == (413, {'error': {'code': 'too_large'}})
    assert warm(lib, 'nope.mp4').status_code == 404

    usage = lib.browser.get('/fridge/cache').json()
    assert {k: usage[k] for k in ('used_bytes', 'reserved_bytes', 'cap_bytes', 'pinned_bytes')} == {
        'used_bytes': 40, 'reserved_bytes': 40, 'cap_bytes': 100, 'pinned_bytes': 0}
    assert sorted((i['path'], i['state'], i['pinned']) for i in usage['items']) == [
        ('b.mp4', 'hot', False), ('c.mp4', 'queued', False)]


@needs_database
def test_a_reservation_that_fits_runs_no_eviction_scan(fridge, tmp_path):
    client, (alice, _), sql = fridge
    lib = library_for(client, alice, config(tmp_path))
    for path in ('a.mp4', 'b.mp4'):
        warm(lib, path)
        assert fill(lib, path)['state'] == 'hot'

    def reserve(cap):
        # Only the scan calls this function, so a failing copy, rolled back afterwards, shows whether it ran.
        return sql(f"""BEGIN;
            CREATE OR REPLACE FUNCTION public.fridge_small_item_bytes() RETURNS bigint LANGUAGE plpgsql IMMUTABLE
             SET search_path = '' AS $$ BEGIN RAISE EXCEPTION 'eviction scan'; END $$;
            SELECT public.fridge_open_items('{alice}', '{lib.library_id}', ARRAY['c.mp4'],
             ARRAY['{cache.item_id(lib.library_id, 'c.mp4')}'], {cap}, 60)->'evicted';
            ROLLBACK;""")

    assert reserve(120) == '[]'
    with pytest.raises(subprocess.CalledProcessError) as scanned:
        reserve(119)
    assert 'eviction scan' in scanned.value.stderr


MIB = 1 << 20


def tiered(client, user_id: str, sql, tmp_path, members: dict[str, int]):
    """A cache at its real 8 GiB cap, filled in the database only."""
    settings = config(tmp_path, max_bytes=8 << 30, max_item_bytes=4 << 30)
    lib = library_for(client, user_id, settings, {'seed.txt': ('text/plain', 0)})
    values = ','.join(f"('{lib.library_id}','{path}',{size},'{'0' * 64}','video/mp4')" for path, size in members.items())
    sql(f'INSERT INTO fridge_library_members (library_id, path, size, sha256, content_type) VALUES {values};')

    def read(*paths):
        assert warm(lib, *paths).status_code == 200
        sql(f"""UPDATE fridge_cache_items SET state = 'hot', bytes_ready = size WHERE library_id = '{lib.library_id}' AND state = 'queued';
                UPDATE fridge_tasks SET state = 'done' WHERE owner_user_id = '{user_id}' AND state = 'queued';
                UPDATE fridge_cache_items SET last_access_at = last_access_at - interval '1 minute';""")

    def hot(prefix):
        return sql(f"SELECT path FROM fridge_cache_items WHERE library_id = '{lib.library_id}' AND state = 'hot' "
                   f"AND path LIKE '{prefix}%' ORDER BY path").split()

    return lib, read, hot


@needs_database
def test_a_long_sequential_scan_leaves_small_files_hot(fridge, tmp_path):
    client, (alice, _), sql = fridge
    small = {f'small/{n:03}.jpg': (1 + n % 4) * MIB for n in range(200)}
    bulk = {f'bulk/{n:02}.ff': 512 * MIB for n in range(20)}
    lib, read, hot = tiered(client, alice, sql, tmp_path, small | bulk)
    read(*small)
    for path in bulk:
        read(path)
    assert hot('small/') == sorted(small)
    assert hot('bulk/') == sorted(bulk)[-15:]
    usage = lib.browser.get('/fridge/cache').json()
    assert (usage['small_hot_bytes'], usage['bulk_bytes']) == (500 * MIB, 15 * 512 * MIB)
    assert usage['used_bytes'] == usage['small_hot_bytes'] + usage['bulk_bytes']


@needs_database
def test_small_files_past_a_fifth_of_the_cap_are_evicted_by_age_and_never_block_a_thaw(fridge, tmp_path):
    client, (alice, bob), sql = fridge
    small = {f'small/{batch}-{n:03}.jpg': 4 * MIB for batch in range(4) for n in range(150)}
    bulk = {f'bulk/{n}.ff': 2048 * MIB for n in range(5)}
    lib, read, hot = tiered(client, alice, sql, tmp_path, small | bulk)
    for batch in range(4):
        read(*[path for path in small if path.startswith(f'small/{batch}')])
    for path in bulk:
        read(path)
    kept = hot('small/')
    by_batch = [sum(path.startswith(f'small/{batch}') for path in kept) for batch in range(4)]
    assert by_batch == [0, (8 << 30) // 5 // (4 * MIB) - 300, 150, 150]
    assert hot('bulk/') == ['bulk/2.ff', 'bulk/3.ff', 'bulk/4.ff']
    for path in ('bulk/3.ff', 'bulk/4.ff'):
        assert lib.browser.post(f'/fridge/cache/{cache.item_id(lib.library_id, path)}/pin').json() == {'pinned': True}
    sql(f"UPDATE fridge_cache_items SET pinned = true WHERE item_id = '{cache.item_id(lib.library_id, 'bulk/2.ff')}'")
    other = library_for(client, bob, config(tmp_path, max_bytes=8 << 30, max_item_bytes=4 << 30),
                        {'film.mp4': ('video/mp4', 1)})
    sql(f"UPDATE fridge_library_members SET size = {2048 * MIB} WHERE library_id = '{other.library_id}'")
    assert warm(other, 'film.mp4').json()['items'][0]['state'] == 'queued'
    assert hot('small/') == []


@needs_database
def test_a_members_stalled_thaws_leave_the_other_half_for_everyone_else(fridge, tmp_path):
    client, (alice, bob), _ = fridge
    settings = config(tmp_path)
    mine, theirs = library_for(client, alice, settings), library_for(client, bob, settings)
    assert warm(mine, 'a.mp4').json()['items'][0]['state'] == 'queued'
    held = warm(mine, 'b.mp4')
    assert (held.status_code, held.json()) == (507, {'error': {'code': 'cache_full'}})
    assert warm(theirs, 'a.mp4').json()['items'][0]['state'] == 'queued'
    assert fill(theirs, 'a.mp4')['state'] == 'hot'
    assert theirs.browser.post(f"/fridge/cache/{cache.item_id(theirs.library_id, 'a.mp4')}/pin").json() == {
        'pinned': True}


@needs_database
def test_pins_hold_at_most_half_the_cap_and_one_thaw_task_per_item(fridge, tmp_path):
    client, (alice, _), sql = fridge
    settings = config(tmp_path)
    lib = library_for(client, alice, settings)
    assert warm(lib, 'a.mp4', 'a.mp4').json() == {'items': [A_QUEUED]}
    assert warm(lib, 'a.mp4').json() == {'items': [A_QUEUED]}
    assert sql(f"SELECT count(*) FROM fridge_tasks WHERE owner_user_id='{alice}' AND kind='thaw'") == '1'
    assert fill(lib, 'a.mp4')['state'] == 'hot'
    assert warm(lib, 'b.mp4').json()['items'][0]['state'] == 'queued'
    assert fill(lib, 'b.mp4')['state'] == 'hot'
    a_item, b_item = (cache.item_id(lib.library_id, p) for p in ('a.mp4', 'b.mp4'))
    assert lib.browser.post(f'/fridge/cache/{a_item}/pin').json() == {'pinned': True}
    limited = lib.browser.post(f'/fridge/cache/{b_item}/pin')
    assert (limited.status_code, limited.json()) == (507, {'error': {'code': 'pin_limit'}})
    assert lib.browser.post(f'/fridge/cache/{a_item}/unpin').json() == {'pinned': False}
    assert lib.browser.post(f'/fridge/cache/{b_item}/pin').json() == {'pinned': True}
    assert lib.browser.post(f"/fridge/cache/{'f' * 32}/pin").status_code == 404
    assert lib.browser.post('/fridge/cache/<b>/pin').status_code == 422


@needs_database
def test_ttl_sweep_deletes_expired_unpinned_items_and_their_bytes(fridge, tmp_path):
    client, (alice, _), sql = fridge
    settings = config(tmp_path)
    lib = library_for(client, alice, settings)
    assert lib.browser.put('/fridge/settings', json={'cache_ttl_hours': 2}).json() == {
        'auto_approve_tailnet': True, 'cache_ttl_hours': 2}
    assert lib.browser.put('/fridge/settings', json={'cache_ttl_hours': 721}).status_code == 422
    warm(lib, 'a.mp4')
    fill(lib, 'a.mp4')
    warm(lib, 'b.mp4')
    fill(lib, 'b.mp4')
    a_item, b_item = (cache.item_id(lib.library_id, p) for p in ('a.mp4', 'b.mp4'))
    assert sql(f"SELECT expires_at - last_access_at FROM fridge_cache_items WHERE item_id='{a_item}'") == '02:00:00'
    lib.browser.post(f'/fridge/cache/{b_item}/pin')
    sql(f"UPDATE fridge_cache_items SET expires_at = now() - interval '1 second' WHERE item_id IN ('{a_item}','{b_item}')")
    items = lib.browser.get('/fridge/cache').json()['items']
    assert [(i['path'], i['pinned']) for i in items] == [('b.mp4', True)]
    assert not settings.item_path(a_item).exists() and settings.item_path(b_item).exists()

    assert lib.browser.delete(f'/fridge/cache/{b_item}').status_code == 204
    assert not settings.item_path(b_item).exists()
    assert lib.browser.get('/fridge/cache').json()['items'] == []


@needs_database
def test_upload_resumes_at_bytes_ready_and_a_sha_mismatch_returns_the_item_to_cold(fridge, tmp_path):
    client, (alice, bob), sql = fridge
    settings = config(tmp_path)
    lib = library_for(client, alice, settings)
    _, other_alice = enrolled_node(client, alice, 'other')
    _, bob_auth = enrolled_node(client, bob, 'bob')
    warm(lib, 'a.mp4')
    task = lib.machine.post('/fridge/node/tasks/claim', headers=lib.auth, json={'kinds': ['thaw']}).json()
    item = task['params']['item_id']
    assert task['params'] == {'item_id': item, 'path': 'a.mp4', 'size': 40, 'offset': 0}
    data = blob('a.mp4', 40)

    def put(start, end, payload, auth=lib.auth, total=40):
        return lib.machine.put(f'/fridge/node/cache/{item}', content=payload,
                               headers={**auth, 'Content-Range': f'bytes {start}-{end}/{total}'})
    assert put(0, 9, data[:10], bob_auth).json() == {'error': {'code': 'not_found'}}
    assert put(0, 9, data[:10], other_alice).json() == {'error': {'code': 'lease_lost'}}
    assert put(0, 9, data[:10]).json() == {'bytes_ready': 10, 'state': 'filling'}
    assert put(0, 9, data[:10]).json() == {'error': {'code': 'conflict', 'detail': 10}}
    assert put(20, 29, data[20:30]).json() == {'error': {'code': 'conflict', 'detail': 10}}
    assert put(10, 40, data[10:] + b'x').json() == {'error': {'code': 'invalid_request'}}
    assert put(10, 19, data[10:19]).json() == {'error': {'code': 'invalid_request'}}
    assert put(10, 19, data[10:20], total=41).json() == {'error': {'code': 'invalid_request'}}
    assert lib.machine.put(f'/fridge/node/cache/{item}', content=b'x', headers=lib.auth).status_code == 422
    assert put(10, 19, data[10:20]).json() == {'bytes_ready': 20, 'state': 'filling'}
    assert states(lib)['a.mp4'] == ('filling', False)
    rows = lib.browser.get(f'/fridge/library/{lib.library_id}/members').json()['members']
    assert next(m for m in rows if m['path'] == 'a.mp4')['bytes_ready'] == 20

    mismatch = put(20, 39, b'z' * 20)
    assert (mismatch.status_code, mismatch.json()) == (409, {'error': {'code': 'replica_mismatch'}})
    assert not settings.item_path(item).exists()
    assert sql(f"SELECT state, bytes_ready FROM fridge_cache_items WHERE item_id='{item}'") == 'cold|0'
    assert lib.machine.post(f"/fridge/node/tasks/{task['task_id']}/fail", headers=lib.auth,
                            json={'code': 'sha_mismatch'}).status_code == 200

    assert warm(lib, 'a.mp4').json()['items'][0]['state'] == 'queued'
    assert sql(f"SELECT count(*) FROM fridge_tasks WHERE owner_user_id='{alice}' AND kind='thaw'") == '1'
    assert fill(lib, 'a.mp4') == {'bytes_ready': 40, 'state': 'hot'}
    assert settings.item_path(item).read_bytes() == data
    assert put(0, 9, data[:10]).json() == {'error': {'code': 'lease_lost'}}


@needs_database
def test_tickets_serve_ranges_only_for_their_owners_library(fridge, tmp_path):
    client, (alice, bob), _ = fridge
    settings = config(tmp_path, max_bytes=1000)
    lib = library_for(client, alice, settings)
    minted = lib.browser.post(f'/fridge/library/{lib.library_id}/ticket').json()
    assert minted['base_url'].startswith('http://testserver/fridge/c/') and minted['base_url'].endswith('/')
    base = minted['base_url'].removeprefix('http://testserver')
    reader = http(client, settings)
    warm(lib, 'a.mp4')
    fill(lib, 'a.mp4')
    data = blob('a.mp4', 40)

    whole = reader.get(base + 'a.mp4')
    assert (whole.status_code, whole.content) == (200, data)
    assert whole.headers['etag'] == f'"{sha(data)}"'
    assert whole.headers['content-type'] == 'video/mp4'
    assert whole.headers['content-security-policy'] == 'sandbox'
    assert 'content-disposition' not in whole.headers
    for name, value in routes.CONTENT_HEADERS.items():
        assert whole.headers[name] == value
    part = reader.get(base + 'a.mp4', headers={'Range': 'bytes=10-19'})
    assert (part.status_code, part.content, part.headers['content-range']) == (206, data[10:20], 'bytes 10-19/40')
    assert reader.get(base + 'a.mp4', headers={'Range': 'bytes=-5'}).content == data[-5:]
    beyond = reader.get(base + 'a.mp4', headers={'Range': 'bytes=40-'})
    assert (beyond.status_code, beyond.headers['content-range']) == (416, 'bytes */40')
    assert reader.get(base + 'missing.mp4').status_code == 404
    empty = reader.get(base + 'empty.txt')
    assert (empty.status_code, empty.content) == (200, b'')

    warm(lib, 'page.html')
    fill(lib, 'page.html')
    page = reader.get(base + 'page.html')
    assert page.content == blob('page.html', 12)
    assert page.headers['content-disposition'] == "attachment; filename*=UTF-8''page.html"

    on_content = http(client, config(tmp_path, max_bytes=1000, content_origin=CONTENT), base_url=CONTENT, guarded=True)
    inline = on_content.get(base + 'page.html', headers={'Cookie': 'sb-access-token=x'})
    assert inline.headers['content-type'] == 'text/html'
    assert 'content-disposition' not in inline.headers and 'content-security-policy' not in inline.headers
    assert on_content.get('/fridge/library').status_code == 404

    bob_browser = http(client, settings, bob)
    assert bob_browser.post(f'/fridge/library/{lib.library_id}/ticket').status_code == 404
    bobs = cache.mint_ticket(SECRET, bob, lib.library_id, int(time.time()) + 60)
    assert reader.get(f'/fridge/c/{bobs}/a.mp4').json() == {'error': {'code': 'not_found'}}


@needs_database
def test_cold_and_filling_members_wait_then_answer_thawing(fridge, tmp_path):
    client, (alice, _), sql = fridge
    settings = config(tmp_path)
    lib = library_for(client, alice, settings)
    base = lib.browser.post(f'/fridge/library/{lib.library_id}/ticket').json()['base_url'].removeprefix('http://testserver')
    reader = http(client, settings)
    started = time.monotonic()
    cold = reader.get(base + 'a.mp4')
    assert (cold.status_code, cold.json(), cold.headers['retry-after']) == (503, {'error': {'code': 'thawing'}}, '5')
    assert time.monotonic() - started >= routes.WAIT_SECONDS
    assert states(lib)['a.mp4'] == ('queued', False)
    task = lib.machine.post('/fridge/node/tasks/claim', headers=lib.auth, json={'kinds': ['thaw']}).json()
    data = blob('a.mp4', 40)
    lib.machine.put(f"/fridge/node/cache/{task['params']['item_id']}", content=data[:16],
                    headers={**lib.auth, 'Content-Range': 'bytes 0-15/40'})
    assert reader.get(base + 'a.mp4', headers={'Range': 'bytes=0-9'}).content == data[:10]
    assert reader.get(base + 'a.mp4', headers={'Range': 'bytes=20-'}).status_code == 503
    partial = reader.get(base + 'a.mp4')
    assert partial.status_code == 200 and partial.headers['content-length'] == '40'
    assert sql(f"SELECT count(*) FROM fridge_tasks WHERE owner_user_id='{alice}' AND kind='thaw'") == '1'


@needs_database
def test_publish_is_idempotent_and_unpublish_evicts(fridge, tmp_path):
    client, (alice, bob), sql = fridge
    settings = config(tmp_path)
    lib = library_for(client, alice, settings)
    again = lib.machine.post('/fridge/node/library', headers=lib.auth, json={
        'object_sha256': lib.object_sha, 'label': 'renamed', 'kind': 'site', 'entry': 'page.html',
        'members': [{'path': 'page.html', 'size': 12, 'sha256': sha(blob('page.html', 12)), 'content_type': 'text/html'}]})
    assert again.json() == {'library_id': lib.library_id}
    listed = lib.browser.get('/fridge/library').json()['items']
    assert [(i['label'], i['kind'], i['entry'], i['member_count'], i['bytes']) for i in listed] == [
        ('renamed', 'site', 'page.html', len(MEDIA), sum(size for _, size in MEDIA.values()))]
    unknown = lib.machine.post('/fridge/node/library', headers=lib.auth, json={
        'object_sha256': 'f' * 64, 'label': 'x', 'kind': 'media', 'entry': '',
        'members': [{'path': 'a', 'size': 1, 'sha256': 'a' * 64, 'content_type': 'video/mp4'}]})
    assert unknown.json() == {'error': {'code': 'not_found'}}

    warm(lib, 'a.mp4')
    fill(lib, 'a.mp4')
    item = cache.item_id(lib.library_id, 'a.mp4')
    _, bob_auth = enrolled_node(client, bob, 'bob')
    assert lib.machine.delete(f'/fridge/node/library/{lib.library_id}', headers=bob_auth).status_code == 404
    assert lib.machine.delete(f'/fridge/node/library/{lib.library_id}', headers=lib.auth).status_code == 204
    assert not settings.item_path(item).exists()
    assert sql(f"SELECT count(*) FROM fridge_cache_items WHERE item_id='{item}'") == '0'
    assert lib.browser.get('/fridge/library').json() == {'items': []}


@needs_database
def test_members_page_by_path(fridge, tmp_path):
    client, (alice, _), _ = fridge
    settings = config(tmp_path, max_bytes=10_000)
    many = {f'f{i:04d}.txt': ('text/plain', 1) for i in range(routes.MEMBER_PAGE + 3)}
    lib = library_for(client, alice, settings, many)
    first = lib.browser.get(f'/fridge/library/{lib.library_id}/members').json()
    assert len(first['members']) == routes.MEMBER_PAGE and first['next'] == f'f{routes.MEMBER_PAGE - 1:04d}.txt'
    rest = lib.browser.get(f'/fridge/library/{lib.library_id}/members', params={'cursor': first['next']}).json()
    assert [m['path'] for m in rest['members']] == [f'f{i:04d}.txt' for i in range(routes.MEMBER_PAGE, routes.MEMBER_PAGE + 3)]
    assert rest['next'] is None


@needs_database
def test_one_owner_never_sees_or_opens_another_owners_library_or_cache(fridge, tmp_path):
    client, (alice, bob), _ = fridge
    settings = config(tmp_path)
    lib = library_for(client, alice, settings)
    warm(lib, 'a.mp4')
    fill(lib, 'a.mp4')
    item = cache.item_id(lib.library_id, 'a.mp4')
    bob_lib = library_for(client, bob, settings, {'x.mp4': ('video/mp4', 1)})
    bob_browser = bob_lib.browser
    assert [i['library_id'] for i in bob_browser.get('/fridge/library').json()['items']] == [bob_lib.library_id]
    assert bob_browser.get(f'/fridge/library/{lib.library_id}/members').status_code == 404
    assert bob_browser.post(f'/fridge/library/{lib.library_id}/warm', json={'paths': ['a.mp4']}).status_code == 404
    assert bob_browser.post(f'/fridge/library/{lib.library_id}/ticket').status_code == 404
    assert bob_browser.get('/fridge/cache').json()['items'] == []
    assert bob_browser.get('/fridge/cache').json()['used_bytes'] == 0
    for route in (f'/fridge/cache/{item}/pin', f'/fridge/cache/{item}/unpin'):
        assert bob_browser.post(route).status_code == 404
    assert bob_browser.delete(f'/fridge/cache/{item}').status_code == 404
    assert bob_lib.machine.put(f'/fridge/node/cache/{item}', content=b'x' * 40,
                               headers={**bob_lib.auth, 'Content-Range': 'bytes 0-39/40'}).status_code == 404
    assert bob_lib.machine.delete(f'/fridge/node/library/{lib.library_id}', headers=bob_lib.auth).status_code == 404
    assert bob_lib.machine.post('/fridge/node/library', headers=bob_lib.auth, json={
        'object_sha256': lib.object_sha, 'label': 'steal', 'kind': 'media', 'entry': '',
        'members': [{'path': 'a', 'size': 1, 'sha256': 'a' * 64, 'content_type': 'video/mp4'}]}).status_code == 404
    assert settings.item_path(item).exists()
    assert lib.browser.get('/fridge/cache').json()['used_bytes'] == 40


@needs_database
def test_a_node_auto_approves_its_owners_tailnet_machine_only_when_allowed(fridge, tmp_path):
    client, (alice, bob), sql = fridge
    settings = config(tmp_path)
    machine, browser = http(client, settings), http(client, settings, alice)
    approver_id, approver = enrolled_node(client, alice, 'desk')

    started, body = enroll(machine, name='laptop')

    def approve(enrollment_id, key, auth=approver):
        return machine.post(f'/fridge/node/enrollments/{enrollment_id}/approve', headers=auth,
                            json={'age_public_key': key, 'witness': 'tailnet_owner'})
    assert approve(started['enrollment_id'], age_key()).json() == {'error': {'code': 'forbidden'}}
    assert machine.post(f"/fridge/node/enrollments/{started['enrollment_id']}/approve", headers=approver,
                        json={'age_public_key': body['age_public_key'], 'witness': 'reachable'}).status_code == 422
    assert approve(started['enrollment_id'], body['age_public_key']).json() == {'state': 'approved'}
    assert approve(started['enrollment_id'], body['age_public_key']).json() == {'state': 'approved'}
    polled = machine.post(f"/fridge/enroll/{started['enrollment_id']}/poll", json={'poll_token': started['poll_token']}).json()
    assert polled['state'] == 'approved' and polled['node_token'].startswith('fnode_')
    listed = {n['node_id']: n for n in browser.get('/fridge/nodes').json()['nodes']}
    assert (listed[polled['node_id']]['approved_by_node_id'], listed[polled['node_id']]['approval_witness']) == (
        approver_id, 'tailnet_owner')
    assert (listed[approver_id]['approved_by_node_id'], listed[approver_id]['approval_witness']) == (None, None)

    theirs, theirs_body = enroll(machine, name='bob-laptop')
    assert http(client, settings, bob).post(f"/fridge/enrollments/{theirs['enrollment_id']}/approve").json() == {
        'state': 'approved'}
    taken = approve(theirs['enrollment_id'], theirs_body['age_public_key'])
    assert (taken.status_code, taken.json()) == (409, {'error': {'code': 'conflict'}})

    assert browser.get('/fridge/settings').json() == {'auto_approve_tailnet': True, 'cache_ttl_hours': 168}
    assert browser.put('/fridge/settings', json={'auto_approve_tailnet': False}).json() == {
        'auto_approve_tailnet': False, 'cache_ttl_hours': 168}
    later, later_body = enroll(machine, name='tablet')
    assert approve(later['enrollment_id'], later_body['age_public_key']).json() == {'error': {'code': 'forbidden'}}
    assert sql(f"SELECT state FROM fridge_enrollments WHERE id='{later['enrollment_id']}'") == 'pending'
    assert approve(str(uuid4()), later_body['age_public_key'], {'Authorization': 'Bearer fnode_x'}).status_code == 401


@needs_database
def test_startup_reconciliation_resets_short_fills_and_drops_orphans(fridge, tmp_path):
    client, (alice, _), sql = fridge
    settings = config(tmp_path)
    lib = library_for(client, alice, settings)
    warm(lib, 'a.mp4')
    task = lib.machine.post('/fridge/node/tasks/claim', headers=lib.auth, json={'kinds': ['thaw']}).json()
    item = task['params']['item_id']
    lib.machine.put(f'/fridge/node/cache/{item}', content=blob('a.mp4', 40)[:20],
                    headers={**lib.auth, 'Content-Range': 'bytes 0-19/40'})
    with settings.item_path(item).open('r+b') as handle:
        handle.truncate(5)
    orphan = settings.item_path('0' * 32)
    orphan.parent.mkdir(parents=True, exist_ok=True)
    orphan.write_bytes(b'x')
    routes.reconcile_cache(app(client, settings))
    assert not orphan.exists() and not settings.item_path(item).exists()
    assert sql(f"SELECT state, bytes_ready FROM fridge_cache_items WHERE item_id='{item}'") == 'queued|0'
    resumed = lib.machine.put(f'/fridge/node/cache/{item}', content=b'x' * 10,
                              headers={**lib.auth, 'Content-Range': 'bytes 20-29/40'})
    assert resumed.json() == {'error': {'code': 'conflict', 'detail': 0}}


def test_env_config_defaults():
    settings = cache.config_from_env({})
    assert (settings.directory.as_posix(), settings.max_bytes, settings.max_item_bytes, settings.ticket_secret,
            settings.content_origin) == ('/var/lib/cozy-fridge-cache', 8 << 30, 4 << 30, None, None)
    assert settings.pin_cap == settings.max_item_bytes == 4 << 30
    assert cache.config_from_env({'FRIDGE_CACHE_MAX_BYTES': str(12 << 30)}).max_bytes == 12 << 30
    assert cache.config_from_env({'FRIDGE_CONTENT_ORIGIN': 'https://Files.Example/'}).content_origin == 'https://files.example'
    with pytest.raises(RuntimeError):
        cache.config_from_env({'FRIDGE_CONTENT_ORIGIN': 'http://files.example'})


def test_v2_origin_tickets_round_trip_and_reject_tampering(tmp_path):
    owner, library_id = str(uuid4()), str(uuid4())
    exp = int(time.time()) + 300
    origin = 'https://sprout.cozycommons.dev'
    tok = cache.mint_ticket(SECRET, owner, library_id, exp, origin=origin)
    assert tok.startswith('v2_')
    assert cache.open_ticket_with_origin(SECRET, tok) == (owner, library_id, exp, origin)
    assert cache.open_ticket(SECRET, tok) == (owner, library_id, exp)
    middle = len(tok) // 2
    tampered = tok[:middle] + ('A' if tok[middle] != 'A' else 'B') + tok[middle + 1:]
    assert cache.open_ticket_with_origin(SECRET, tampered) is None
    with pytest.raises(ValueError):
        cache.mint_ticket(SECRET, owner, library_id, exp, origin='https://evil.example/path')
    reader = http(None, config(tmp_path))
    preflight = reader.options(f'/fridge/c/{tok}/lesson1.mp4')
    assert preflight.status_code == 204
    assert preflight.headers['access-control-allow-origin'] == origin
    assert 'access-control-allow-credentials' not in preflight.headers
    assert reader.options(f'/fridge/c/{tampered}/lesson1.mp4').status_code == 403


@needs_database
def test_app_scoped_library_isolates_entries_and_mints_origin_bound_tickets(fridge, tmp_path, monkeypatch):
    client, (alice, _), _ = fridge
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 's' * 48)
    settings = config(tmp_path, max_bytes=1000)
    plain = library_for(client, alice, settings)
    sprout_sha = 'c' * 64
    assert plain.machine.post('/fridge/node/objects', headers=plain.auth, json={
        'sha256': sprout_sha, 'kind': 'archive', 'class': 'cited', 'label': 'canto-101', 'size': 40, 'packed': 30,
        'wrapped_key': 'YWdl', 'replica': {'drive_account_label': 'main', 'verified_sha256': 'd' * 64},
    }).status_code == 200
    pub = plain.machine.post('/fridge/node/library', headers=plain.auth, json={
        'object_sha256': sprout_sha, 'label': 'canto-101', 'kind': 'media', 'entry': '', 'app': 'sprout',
        'members': [{'path': 'ep1.mp4', 'size': 40, 'sha256': sha(blob('ep1.mp4', 40)), 'content_type': 'video/mp4'}],
    })
    assert pub.status_code == 200, pub.text
    sprout_id = pub.json()['library_id']

    app_headers = {'X-Commons-Apps-Caller': 's' * 48, 'X-Commons-App-Slug': 'sprout',
                   'X-Commons-App-Origin': 'https://sprout.cozycommons.dev'}
    bad_headers = {**app_headers, 'X-Commons-Apps-Caller': 'wrong'}
    assert plain.browser.get('/fridge/library', headers=bad_headers).status_code == 403
    listed = plain.browser.get('/fridge/library', headers=app_headers).json()['items']
    assert [(i['library_id'], i['label'], i['app']) for i in listed] == [(sprout_id, 'canto-101', 'sprout')]
    assert plain.browser.get(f'/fridge/library/{plain.library_id}/members', headers=app_headers).status_code == 404
    assert plain.browser.post(f'/fridge/library/{plain.library_id}/ticket', headers=app_headers, json={}).status_code == 404

    minted = plain.browser.post(f'/fridge/library/{sprout_id}/ticket', headers=app_headers, json={}).json()
    assert '/fridge/c/v2_' in minted['base_url']
    assert plain.browser.post(f'/fridge/library/{sprout_id}/warm', headers=app_headers,
                              json={'paths': ['ep1.mp4']}).status_code == 200
    task = plain.machine.post('/fridge/node/tasks/claim', headers=plain.auth, json={'kinds': ['thaw']}).json()
    data = blob('ep1.mp4', 40)
    plain.machine.put(f"/fridge/node/cache/{task['params']['item_id']}",
                      headers={**plain.auth, 'Content-Range': 'bytes 0-39/40'}, content=data)
    plain.machine.post(f"/fridge/node/tasks/{task['task_id']}/complete", headers=plain.auth, json={'result': {}})

    reader = http(client, settings)
    resp = reader.get(minted['base_url'].removeprefix('http://testserver') + 'ep1.mp4')
    assert resp.status_code == 200 and resp.content == data
    assert resp.headers['access-control-allow-origin'] == 'https://sprout.cozycommons.dev'
    assert resp.headers['cross-origin-resource-policy'] == 'cross-origin'
    assert 'access-control-allow-credentials' not in resp.headers


def test_only_the_apps_manager_may_read_a_library_with_an_apps_portal_sign_in(tmp_path, monkeypatch):
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 's' * 48)
    issuer, person, library_id = JwtTestIssuer(), str(uuid4()), str(uuid4())
    entry = {'id': library_id, 'label': 'canto-101', 'kind': 'media', 'entry': '', 'app': 'sprout',
             'member_count': 0, 'bytes': 0, 'published_at': None}
    shelf = SimpleNamespace(library=lambda owner, app=None: [entry] if owner == person else [],
                            library_entry=lambda owner, _: entry if owner == person else None,
                            members=lambda *_: [], library_grants=lambda *_: [])
    application = app(None, config(tmp_path))
    application.state.supabase_jwt = issuer.verifier()
    application.dependency_overrides[routes.store] = lambda: shelf
    browser = TestClient(application)
    relayed = {'X-Commons-Apps-Caller': 's' * 48, 'X-Commons-App-Slug': 'sprout',
               'X-Commons-App-Origin': 'https://sprout.cozycommons.dev'}

    def signed_in(**claims):
        return {'Authorization': 'Bearer ' + issuer.mint(person, extra_claims=claims)}

    portal = signed_in(client_id=str(uuid4()))
    shelf_url = f'/fridge/library/{library_id}'
    for sign_in in (signed_in(), portal):
        headers = {**relayed, **sign_in}
        assert [item['library_id'] for item in browser.get('/fridge/library', headers=headers).json()['items']] == [library_id]
        assert browser.get(f'{shelf_url}/members', headers=headers).status_code == 200
        assert browser.post(f'{shelf_url}/ticket', headers=headers, json={}).status_code == 200
        # Past sign-in: an empty list of files is the request's own fault.
        assert browser.post(f'{shelf_url}/warm', headers=headers, json={'paths': []}).status_code == 422
    for path, method in (('/fridge/library', 'GET'), (f'{shelf_url}/members', 'GET'),
                         (f'{shelf_url}/ticket', 'POST'), (f'{shelf_url}/warm', 'POST')):
        assert browser.request(method, path, headers=portal).status_code == 401
        assert browser.request(method, path, headers={**relayed, **portal, 'X-Commons-Apps-Caller': 'wrong'}).status_code == 403
        assert browser.request(method, path, headers=relayed).status_code == 401
    # Every other route still refuses the portal's sign-in, even from the manager.
    assert browser.get('/fridge/settings', headers={**relayed, **portal}).status_code == 401


def test_library_grants_routes_enforce_owner_scope_app_isolation_and_immediate_ticket_revocation(tmp_path, monkeypatch):
    alice, bob, carol = str(uuid4()), str(uuid4()), str(uuid4())
    sprout_lib_id, private_lib_id = str(uuid4()), str(uuid4())
    payload = b'hello-sprout-audio'
    payload_sha = hashlib.sha256(payload).hexdigest()
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 's' * 48)
    settings = config(tmp_path, max_bytes=1000)

    class FakeGrantStore:
        def __init__(self):
            self.libs = {
                sprout_lib_id: {
                    'id': sprout_lib_id, 'owner_user_id': alice, 'label': 'sprout-packs', 'kind': 'media',
                    'entry': '', 'app': 'sprout', 'member_count': 1, 'bytes': len(payload),
                    'published_at': '2026-12-17T00:00:00+00:00',
                },
                private_lib_id: {
                    'id': private_lib_id, 'owner_user_id': alice, 'label': 'private-course', 'kind': 'media',
                    'entry': '', 'app': 'sprout', 'member_count': 1, 'bytes': len(payload),
                    'published_at': '2026-12-17T00:00:00+00:00',
                },
            }
            self.grants: list[dict] = []
            self.warm_owners: list[tuple[str, str, list[str]]] = []
            self.items: dict[str, dict] = {}
            iid = cache.item_id(sprout_lib_id, 'packs.json')
            dest = settings.item_path(iid)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(payload)
            self.items[iid] = {
                'item_id': iid, 'owner_user_id': alice, 'library_id': sprout_lib_id, 'path': 'packs.json',
                'size': len(payload), 'sha256': payload_sha, 'state': 'hot', 'bytes_ready': len(payload),
                'pinned': False, 'task_id': None, 'last_access_at': '2026-12-17T00:00:00+00:00', 'expires_at': None,
            }

        def find_member(self, identifier: str) -> str | None:
            lookup = {'bob@example.test': bob, '@bob': bob, bob: bob, alice: alice}
            return lookup.get(identifier.strip().lower()) or lookup.get(identifier.strip())

        def library(self, viewer_id: str, app_slug: str | None = None) -> list[dict]:
            out = [{**row, 'shared': False} for row in self.libs.values()
                   if row['owner_user_id'] == viewer_id and (app_slug is None or row['app'] == app_slug)]
            for g in self.grants:
                if g['revoked_at'] is None and g['grantee_user_id'] == viewer_id:
                    row = self.libs[g['library_id']]
                    if app_slug is None or row['app'] == app_slug:
                        out.append({**row, 'shared': True, 'owner_name': 'Alice', 'grant_expires_at': g['expires_at']})
            return out

        def library_entry(self, owner_id: str, lib_id: str) -> dict | None:
            row = self.libs.get(lib_id)
            return {**row, 'shared': False} if row and row['owner_user_id'] == owner_id else None

        def accessible_library(self, viewer_id: str, lib_id: str) -> dict | None:
            row = self.libs.get(lib_id)
            if not row:
                return None
            if row['owner_user_id'] == viewer_id:
                return {**row, 'shared': False}
            for g in self.grants:
                if g['library_id'] == lib_id and g['grantee_user_id'] == viewer_id and g['revoked_at'] is None:
                    return {**row, 'shared': True, 'grant_expires_at': g['expires_at']}
            return None

        def library_grants(self, owner_id: str, lib_id: str) -> list[dict]:
            return [g for g in self.grants
                    if g['owner_user_id'] == owner_id and g['library_id'] == lib_id and g['revoked_at'] is None]

        def grant_library(self, owner_id: str, lib_id: str, grantee_id: str, expires_at: str | None) -> dict:
            for g in self.grants:
                if g['library_id'] == lib_id and g['grantee_user_id'] == grantee_id and g['revoked_at'] is None:
                    g['expires_at'] = expires_at
                    return g
            g = {'id': str(uuid4()), 'library_id': lib_id, 'owner_user_id': owner_id,
                 'grantee_user_id': grantee_id, 'grantee_name': 'Bob', 'expires_at': expires_at,
                 'created_at': '2026-12-17T00:00:00+00:00', 'revoked_at': None}
            self.grants.append(g)
            return g

        def revoke_library_grant(self, owner_id: str, lib_id: str, grant_id: str) -> bool:
            for g in self.grants:
                if g['id'] == grant_id and g['library_id'] == lib_id and g['owner_user_id'] == owner_id and g['revoked_at'] is None:
                    g['revoked_at'] = '2026-12-17T01:00:00+00:00'
                    return True
            return False

        def members(self, lib_id: str, cursor: str | None, limit: int) -> list[dict]:
            return [{'path': 'packs.json', 'size': len(payload), 'sha256': payload_sha, 'content_type': 'application/json'}]

        def member(self, lib_id: str, path: str) -> dict | None:
            return {'path': 'packs.json', 'size': len(payload), 'sha256': payload_sha, 'content_type': 'application/json'} if path == 'packs.json' else None

        def items_between(self, lib_id: str, first: str, last: str) -> list[dict]:
            return [row for row in self.items.values() if row['library_id'] == lib_id]

        def open_items(self, owner_id: str, lib_id: str, paths: list[str], item_ids: list[str], cap: int, item_cap: int) -> dict:
            self.warm_owners.append((owner_id, lib_id, paths))
            return {'evicted': [], 'items': [{'path': p, 'item_id': i, 'state': 'hot'} for p, i in zip(paths, item_ids)]}

        def sweep(self) -> list[str]:
            return []

        def item(self, item_id: str) -> dict | None:
            return self.items.get(item_id)

    fake = FakeGrantStore()

    def client_for(uid: str | None) -> TestClient:
        application = app(None, settings, uid)
        application.dependency_overrides[routes.store] = lambda: fake
        return TestClient(application)

    alice_http = client_for(alice)
    bob_http = client_for(bob)
    carol_http = client_for(carol)
    reader = client_for(None)
    app_headers = {'X-Commons-Apps-Caller': 's' * 48, 'X-Commons-App-Slug': 'sprout',
                   'X-Commons-App-Origin': 'https://sprout.cozycommons.dev'}

    # Before grant: Bob sees nothing and cannot read Alice's library
    assert bob_http.get('/fridge/library', headers=app_headers).json() == {'items': []}
    assert bob_http.get(f'/fridge/library/{sprout_lib_id}/members', headers=app_headers).status_code == 404

    # App callers cannot manage grants; self-grant is 422; unknown member is 404
    assert alice_http.post(f'/fridge/library/{sprout_lib_id}/grants', headers=app_headers,
                           json={'grantee': 'bob@example.test'}).status_code == 403
    assert alice_http.post(f'/fridge/library/{sprout_lib_id}/grants', json={'grantee': alice}).status_code == 422
    assert alice_http.post(f'/fridge/library/{sprout_lib_id}/grants', json={'grantee': 'nobody@example.test'}).status_code == 404

    # Alice grants Bob scoped access to sprout-packs ONLY (not private-course)
    created = alice_http.post(f'/fridge/library/{sprout_lib_id}/grants',
                              json={'grantee': 'bob@example.test', 'expires_in_days': 7})
    assert created.status_code == 201
    grant = created.json()
    assert grant['grantee_user_id'] == bob and grant['expires_at'] is not None

    # Bob cannot inspect or manage grants on Alice's library; Carol still sees nothing
    assert bob_http.get(f'/fridge/library/{sprout_lib_id}/grants').status_code == 404
    assert bob_http.delete(f"/fridge/library/{sprout_lib_id}/grants/{grant['grant_id']}").status_code == 404
    assert carol_http.get('/fridge/library', headers=app_headers).json() == {'items': []}

    # Bob sees ONLY sprout-packs (marked shared=True), not private-course
    bob_items = bob_http.get('/fridge/library', headers=app_headers).json()['items']
    assert [(i['library_id'], i['shared'], i['owner_name']) for i in bob_items] == [(sprout_lib_id, True, 'Alice')]
    assert bob_http.get(f'/fridge/library/{private_lib_id}/members', headers=app_headers).status_code == 404

    # Bob warms and streams packs.json; warming routes to Alice (the library owner), not Bob!
    assert bob_http.post(f'/fridge/library/{sprout_lib_id}/warm', headers=app_headers,
                         json={'paths': ['packs.json']}).status_code == 200
    assert fake.warm_owners[-1] == (alice, sprout_lib_id, ['packs.json'])

    minted = bob_http.post(f'/fridge/library/{sprout_lib_id}/ticket', headers=app_headers, json={}).json()
    content_path = minted['base_url'].removeprefix('http://testserver') + 'packs.json'
    resp = reader.get(content_path)
    assert resp.status_code == 200 and resp.content == payload

    # Alice revokes Bob's grant -> Bob's already-minted ticket stops working IMMEDIATELY
    assert alice_http.delete(f"/fridge/library/{sprout_lib_id}/grants/{grant['grant_id']}").status_code == 204
    assert bob_http.get('/fridge/library', headers=app_headers).json() == {'items': []}
    assert reader.get(content_path).status_code == 404


@needs_database
def test_library_read_grant_end_to_end_thaws_via_owner_and_revokes_immediately(fridge, tmp_path, monkeypatch):
    client, (alice, bob), _ = fridge
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 's' * 48)
    settings = config(tmp_path, max_bytes=1000)
    alice_lib = library_for(client, alice, settings)
    bob_browser = http(client, settings, bob)
    reader = http(client, settings)

    # Grant Bob access by UUID
    res = alice_lib.browser.post(f'/fridge/library/{alice_lib.library_id}/grants', json={'grantee': bob})
    assert res.status_code == 201, res.text
    grant_id = res.json()['grant_id']

    listed = bob_browser.get('/fridge/library').json()['items']
    assert [(i['library_id'], i['shared']) for i in listed] == [(alice_lib.library_id, True)]
    assert bob_browser.get(f'/fridge/library/{alice_lib.library_id}/grants').status_code == 404

    # Bob warms cold member -> Alice's enrolled node claims & fulfills the thaw task
    assert bob_browser.post(f'/fridge/library/{alice_lib.library_id}/warm', json={'paths': ['a.mp4']}).status_code == 200
    task = alice_lib.machine.post('/fridge/node/tasks/claim', headers=alice_lib.auth, json={'kinds': ['thaw']}).json()
    data = blob('a.mp4', 40)
    assert alice_lib.machine.put(
        f"/fridge/node/cache/{task['params']['item_id']}",
        headers={**alice_lib.auth, 'Content-Range': 'bytes 0-39/40'},
        content=data,
    ).status_code == 200
    assert alice_lib.machine.post(f"/fridge/node/tasks/{task['task_id']}/complete",
                                  headers=alice_lib.auth, json={'result': {}}).status_code == 200

    # Bob mints ticket and streams content
    minted = bob_browser.post(f'/fridge/library/{alice_lib.library_id}/ticket', json={}).json()
    content_path = minted['base_url'].removeprefix('http://testserver') + 'a.mp4'
    resp = reader.get(content_path)
    assert resp.status_code == 200 and resp.content == data

    # Revoke immediately invalidates Bob's existing ticket and hides the library
    assert alice_lib.browser.delete(f'/fridge/library/{alice_lib.library_id}/grants/{grant_id}').status_code == 204
    assert bob_browser.get('/fridge/library').json() == {'items': []}
    assert reader.get(content_path).status_code == 404


def test_a_capped_body_refuses_oversize_input_without_a_content_length(monkeypatch):
    monkeypatch.setattr(routes, 'MAX_LIBRARY_BODY', 16)
    chunks = [b'{"a":' + b' ' * 40, b'1}']

    async def receive():
        chunk = chunks.pop(0)
        return {'type': 'http.request', 'body': chunk, 'more_body': bool(chunks)}

    request = Request({'type': 'http', 'method': 'POST', 'headers': []}, receive)
    with pytest.raises(routes.FridgeError) as refused:
        anyio.run(routes.library_body, request)
    assert refused.value.status == 413


def test_download_query_forces_attachment_on_both_origins_and_preserves_range(tmp_path):
    alice = str(uuid4())
    lib_id = str(uuid4())
    payload = b'0123456789abcdef' * 4
    payload_sha = hashlib.sha256(payload).hexdigest()
    settings_api = config(tmp_path, max_bytes=1000)
    settings_content = config(tmp_path, max_bytes=1000, content_origin=CONTENT)
    member_path = 'sets/coachella "live" 2023.mp4'

    class FakeDownloadStore:
        def __init__(self):
            iid = cache.item_id(lib_id, member_path)
            dest = settings_api.item_path(iid)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(payload)
            self.entry = {'id': lib_id, 'owner_user_id': alice, 'label': 'coachella', 'kind': 'media',
                          'entry': member_path, 'app': None, 'member_count': 1, 'bytes': len(payload),
                          'published_at': '2026-12-20T00:00:00+00:00'}

        def accessible_library(self, viewer_id, lid):
            return {**self.entry, 'shared': False} if viewer_id == alice and lid == lib_id else None

        def member(self, lid, path):
            if lid == lib_id and path == member_path:
                return {'path': member_path, 'size': len(payload), 'sha256': payload_sha, 'content_type': 'video/mp4'}
            return None

        def items_between(self, lid, first, last):
            return []

        def open_items(self, owner_id, lid, paths, item_ids, cap, item_cap):
            return {'evicted': [], 'items': [{'path': p, 'item_id': i, 'state': 'hot'} for p, i in zip(paths, item_ids)]}

        def sweep(self):
            return []

    fake = FakeDownloadStore()
    minted = cache.mint_ticket(SECRET, alice, lib_id, int(time.time()) + 300)
    url = f'/fridge/c/{minted}/sets/coachella%20%22live%22%202023.mp4'

    for settings, base_url, guarded in [(settings_api, 'http://testserver', False), (settings_content, CONTENT, True)]:
        application = app(None, settings, None, guarded=guarded)
        application.dependency_overrides[routes.store] = lambda: fake
        reader = TestClient(application, base_url=base_url)

        dl = reader.get(url + '?download=1')
        assert dl.status_code == 200 and dl.content == payload
        assert dl.headers['content-disposition'] == "attachment; filename*=UTF-8''coachella%20%22live%22%202023.mp4"
        for name, value in routes.CONTENT_HEADERS.items():
            assert dl.headers[name] == value

        ranged = reader.get(url + '?download=1', headers={'Range': 'bytes=0-15'})
        assert ranged.status_code == 206 and ranged.content == payload[:16]
        assert ranged.headers['content-range'] == f'bytes 0-15/{len(payload)}'
        assert ranged.headers['content-disposition'] == "attachment; filename*=UTF-8''coachella%20%22live%22%202023.mp4"

        for non_download in ['?download=0', '?download=true', '']:
            inline = reader.get(url + non_download)
            assert inline.status_code == 200
            assert 'content-disposition' not in inline.headers


def test_library_sidecar_access_limits_thawing_and_utf8(tmp_path):
    alice, bob, carol = str(uuid4()), str(uuid4()), str(uuid4())
    lib_id = str(uuid4())
    settings = config(tmp_path, max_bytes=1024 * 1024, max_item_bytes=1024 * 1024)
    vod_bytes = b'{"version":1,"title":"Coachella"}'
    vtt_bytes = b'WEBVTT\n\n00:00.000 --> 01:00.000\nIntro\n'
    bad_utf8 = b'\xff\xfe\xfd'

    class FakeSidecarStore:
        def __init__(self):
            self.granted_bob = True
            self.open_calls = []
            self.member_rows = {
                'vod.json': {'path': 'vod.json', 'size': len(vod_bytes), 'sha256': hashlib.sha256(vod_bytes).hexdigest(),
                             'content_type': 'application/json'},
                'set/chapters.vtt': {'path': 'set/chapters.vtt', 'size': len(vtt_bytes),
                                     'sha256': hashlib.sha256(vtt_bytes).hexdigest(), 'content_type': 'text/vtt'},
                'cold.vtt': {'path': 'cold.vtt', 'size': 20, 'sha256': 'a' * 64, 'content_type': 'text/vtt'},
                'huge.vtt': {'path': 'huge.vtt', 'size': routes.MAX_SIDECAR_BYTES + 1, 'sha256': 'b' * 64,
                             'content_type': 'text/vtt'},
                'bad.vtt': {'path': 'bad.vtt', 'size': len(bad_utf8), 'sha256': hashlib.sha256(bad_utf8).hexdigest(),
                            'content_type': 'text/vtt'},
            }
            self.states = {'vod.json': 'hot', 'set/chapters.vtt': 'hot', 'cold.vtt': 'queued', 'bad.vtt': 'hot'}
            for path, raw in [('vod.json', vod_bytes), ('set/chapters.vtt', vtt_bytes), ('bad.vtt', bad_utf8)]:
                dest = settings.item_path(cache.item_id(lib_id, path))
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(raw)
            self.entry = {'id': lib_id, 'owner_user_id': alice, 'label': 'coachella', 'kind': 'media',
                          'entry': '', 'app': None, 'member_count': len(self.member_rows), 'bytes': 1000,
                          'published_at': '2026-12-20T00:00:00+00:00'}

        def accessible_library(self, viewer_id, lid):
            if lid != lib_id:
                return None
            if viewer_id == alice:
                return {**self.entry, 'shared': False}
            if viewer_id == bob and self.granted_bob:
                return {**self.entry, 'shared': True}
            return None

        def member(self, lid, path):
            return self.member_rows.get(path) if lid == lib_id else None

        def items_between(self, lid, first, last):
            return []

        def open_items(self, owner_id, lid, paths, item_ids, cap, item_cap):
            self.open_calls.append((owner_id, lid, list(paths)))
            return {'evicted': [], 'items': [{'path': p, 'item_id': i, 'state': self.states.get(p, 'queued')}
                                             for p, i in zip(paths, item_ids)]}

        def sweep(self):
            return []

    fake = FakeSidecarStore()

    def client_for(uid):
        application = app(None, settings, uid)
        application.dependency_overrides[routes.store] = lambda: fake
        return TestClient(application)

    alice_http, bob_http, carol_http = client_for(alice), client_for(bob), client_for(carol)

    ok_owner = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'})
    assert ok_owner.status_code == 200 and ok_owner.json() == {'path': 'vod.json', 'text': vod_bytes.decode()}
    for name, value in routes.SIDECAR_HEADERS.items():
        assert ok_owner.headers[name] == value
    assert ok_owner.headers['etag'] == f'"{hashlib.sha256(vod_bytes).hexdigest()}"'

    ok_grantee = bob_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'set/chapters.vtt'})
    assert ok_grantee.status_code == 200 and ok_grantee.json()['text'] == vtt_bytes.decode()
    assert fake.open_calls[-1] == (alice, lib_id, ['set/chapters.vtt'])

    assert carol_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'}).status_code == 404
    fake.granted_bob = False
    assert bob_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'}).status_code == 404

    for bad_path in ['video.mp4', 'sub/vod.json', '../vod.json', '/vod.json', 'notes.txt']:
        assert alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': bad_path}).status_code == 422

    calls_before = len(fake.open_calls)
    huge = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'huge.vtt'})
    assert (huge.status_code, huge.json()) == (413, {'error': {'code': 'too_large'}})
    assert len(fake.open_calls) == calls_before

    started = time.monotonic()
    cold = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'cold.vtt'})
    assert (cold.status_code, cold.json(), cold.headers['retry-after']) == (503, {'error': {'code': 'thawing'}}, '5')
    assert time.monotonic() - started < routes.WAIT_SECONDS

    bad = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'bad.vtt'})
    assert (bad.status_code, bad.json()) == (422, {'error': {'code': 'invalid_request'}})

    # screening.json allows up to 2 MiB (larger than the 256 KiB vod.json/vtt cap)
    screening_bytes = b'[{"id":"abcdefghij123","title":"Bluey","group":"Kids","kind":"TV","file":"bluey-01.mp4"}]' + (b' ' * (routes.MAX_SIDECAR_BYTES + 10))
    fake.member_rows['screening.json'] = {
        'path': 'screening.json', 'size': len(screening_bytes),
        'sha256': hashlib.sha256(screening_bytes).hexdigest(), 'content_type': 'application/json',
    }
    fake.states['screening.json'] = 'hot'
    dest = settings.item_path(cache.item_id(lib_id, 'screening.json'))
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(screening_bytes)
    ok_screening = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'screening.json'})
    assert ok_screening.status_code == 200 and ok_screening.json()['path'] == 'screening.json'
    assert alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'sub/screening.json'}).status_code == 422

    fake.member_rows['screening.json']['size'] = routes.MAX_CATALOG_SIDECAR_BYTES + 1
    calls_before_screening = len(fake.open_calls)
    assert alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'screening.json'}).status_code == 413
    assert len(fake.open_calls) == calls_before_screening

    # catalog.json uses the same 2 MiB cap and rejects nested paths
    catalog_bytes = b'{"version":1,"titles":[]}'
    fake.member_rows['catalog.json'] = {
        'path': 'catalog.json', 'size': len(catalog_bytes),
        'sha256': hashlib.sha256(catalog_bytes).hexdigest(), 'content_type': 'application/json',
    }
    fake.states['catalog.json'] = 'hot'
    cat_dest = settings.item_path(cache.item_id(lib_id, 'catalog.json'))
    cat_dest.parent.mkdir(parents=True, exist_ok=True)
    cat_dest.write_bytes(catalog_bytes)
    ok_catalog = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'catalog.json'})
    assert ok_catalog.status_code == 200 and ok_catalog.json()['path'] == 'catalog.json'
    assert alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'sub/catalog.json'}).status_code == 422


def test_sidecar_etag_304_hot_cache_gzip_eviction_race_and_app_scope(tmp_path, monkeypatch):
    alice, bob = str(uuid4()), str(uuid4())
    lib_id, other_lib_id = str(uuid4()), str(uuid4())
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 's' * 48)
    settings = config(tmp_path, max_bytes=4 << 20, max_item_bytes=4 << 20)

    vod_bytes = b'{"version":1,"title":"Set"}'
    big_catalog = ('{"version":1,"titles":[' + ','.join(f'{{"id":"t{i}","title":"Title {i}"}}' for i in range(120)) + ']}').encode()
    upper_vtt = b'WEBVTT\n\n00:00.000 --> 00:05.000\nHello\n'
    race_bytes = b'{"version":1,"title":"Race"}'
    bad_utf8 = b'\xff\xfe\xfd'

    class FakeRichSidecarStore:
        def __init__(self):
            self.bob_granted = True
            self.open_calls: list[tuple[str, str, list[str]]] = []
            self.usage_calls: list[dict] = []
            self.libs = {
                lib_id: {
                    'id': lib_id, 'owner_user_id': alice, 'label': 'vods', 'kind': 'media',
                    'entry': '', 'app': 'sprout', 'member_count': 6, 'bytes': 5000,
                    'published_at': '2026-12-20T00:00:00+00:00',
                },
                other_lib_id: {
                    'id': other_lib_id, 'owner_user_id': alice, 'label': 'other', 'kind': 'media',
                    'entry': '', 'app': None, 'member_count': 1, 'bytes': len(vod_bytes),
                    'published_at': '2026-12-20T00:00:00+00:00',
                },
            }
            self.members_by_lib = {
                lib_id: {
                    'vod.json': {'path': 'vod.json', 'size': len(vod_bytes), 'sha256': sha(vod_bytes), 'content_type': 'application/json'},
                    'catalog.json': {'path': 'catalog.json', 'size': len(big_catalog), 'sha256': sha(big_catalog), 'content_type': 'application/json'},
                    'sub/TRACK.VTT': {'path': 'sub/TRACK.VTT', 'size': len(upper_vtt), 'sha256': sha(upper_vtt), 'content_type': 'text/vtt'},
                    'empty.vtt': {'path': 'empty.vtt', 'size': 0, 'sha256': cache.EMPTY_SHA256, 'content_type': 'text/vtt'},
                    'race.vtt': {'path': 'race.vtt', 'size': len(race_bytes), 'sha256': sha(race_bytes), 'content_type': 'text/vtt'},
                    'bad.vtt': {'path': 'bad.vtt', 'size': len(bad_utf8), 'sha256': sha(bad_utf8), 'content_type': 'text/vtt'},
                    'cold.vtt': {'path': 'cold.vtt', 'size': 12, 'sha256': 'c' * 64, 'content_type': 'text/vtt'},
                    'huge.vtt': {'path': 'huge.vtt', 'size': routes.MAX_SIDECAR_BYTES + 1, 'sha256': 'd' * 64, 'content_type': 'text/vtt'},
                },
                other_lib_id: {
                    'vod.json': {'path': 'vod.json', 'size': len(vod_bytes), 'sha256': sha(vod_bytes), 'content_type': 'application/json'},
                },
            }
            self.states = {
                'vod.json': 'hot', 'catalog.json': 'hot', 'sub/TRACK.VTT': 'hot',
                'empty.vtt': 'hot', 'race.vtt': 'hot', 'bad.vtt': 'hot', 'cold.vtt': 'queued',
            }
            for lid, path, raw in [
                (lib_id, 'vod.json', vod_bytes),
                (lib_id, 'catalog.json', big_catalog),
                (lib_id, 'sub/TRACK.VTT', upper_vtt),
                (lib_id, 'bad.vtt', bad_utf8),
                (other_lib_id, 'vod.json', vod_bytes),
            ]:
                dest = settings.item_path(cache.item_id(lid, path))
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(raw)

        def accessible_library(self, viewer_id, lid):
            row = self.libs.get(lid)
            if not row:
                return None
            if viewer_id == alice:
                return {**row, 'shared': False}
            if viewer_id == bob and self.bob_granted and lid == lib_id:
                return {**row, 'shared': True}
            return None

        def member(self, lid, path):
            return self.members_by_lib.get(lid, {}).get(path)

        def members(self, lid, cursor, limit):
            return [
                {'path': f'ep-{i:03d}.mp4', 'size': 1024, 'sha256': 'e' * 64, 'content_type': 'video/mp4'}
                for i in range(40)
            ]

        def items_between(self, lid, first, last):
            return []

        def open_items(self, owner_id, lid, paths, item_ids, cap, item_cap):
            self.open_calls.append((owner_id, lid, list(paths)))
            return {'evicted': [], 'items': [
                {'path': p, 'item_id': i, 'state': self.states.get(p, 'queued')} for p, i in zip(paths, item_ids)
            ]}

        def sweep(self):
            return []

        def record_usage(self, owner_user_id, app_name, endpoint, library_label, **counters):
            self.usage_calls.append({
                'owner': owner_user_id, 'app': app_name, 'endpoint': endpoint, 'label': library_label, **counters,
            })

    fake = FakeRichSidecarStore()

    def client_for(uid: str | None) -> TestClient:
        application = app(None, settings, uid)
        application.add_middleware(PublicPredictionsCompression)
        application.dependency_overrides[routes.store] = lambda: fake
        return TestClient(application)

    alice_http = client_for(alice)
    bob_http = client_for(bob)
    reader = client_for(None)

    # 1. Strong, weak, wildcard, and comma-separated If-None-Match -> 304 with 0 open_members and 0 disk reads
    vod_etag = f'"{sha(vod_bytes)}"'
    for inm in [vod_etag, f'W/{vod_etag}', '*', f'"other", W/{vod_etag}']:
        res = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'},
                             headers={'If-None-Match': inm})
        assert res.status_code == 304 and res.content == b''
        assert res.headers['etag'] == vod_etag
        assert res.headers['cache-control'] == 'private, no-cache'
        assert res.headers['vary'] == 'Authorization, Accept-Encoding'
        assert res.headers['x-content-type-options'] == 'nosniff'
        assert res.headers['referrer-policy'] == 'no-referrer'
    assert fake.open_calls == []

    # Even a cold member returns 304 without calling open_members if ETag matches
    cold_res = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'cold.vtt'},
                              headers={'If-None-Match': f'"{"c" * 64}"'})
    assert cold_res.status_code == 304 and fake.open_calls == []

    # Oversize member still fails 413 before 304 check
    assert alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'huge.vtt'},
                          headers={'If-None-Match': '*'}).status_code == 413

    # 2. Revoked grant returns 404 even with matching If-None-Match
    assert bob_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'},
                        headers={'If-None-Match': vod_etag}).status_code == 304
    fake.bob_granted = False
    assert bob_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'},
                        headers={'If-None-Match': vod_etag}).status_code == 404
    assert bob_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'},
                        headers={'If-None-Match': '*'}).status_code == 404

    # 3. Bounded hot sidecar cache skips open_members & read_bytes on repeat owned loads, invalidated on drop
    first = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'})
    assert first.status_code == 200 and first.json() == {'path': 'vod.json', 'text': vod_bytes.decode()}
    assert len(fake.open_calls) == 1
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(Path, 'read_bytes', lambda self: (_ for _ in ()).throw(AssertionError('should not read disk')))
        second = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'})
    assert second.status_code == 200 and second.json() == {'path': 'vod.json', 'text': vod_bytes.decode()}
    assert len(fake.open_calls) == 1
    routes._hot_cache_drop_library(lib_id)
    third = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'})
    assert third.status_code == 200 and len(fake.open_calls) == 2

    # 4. GZip compression on /sidecar and /members, NEVER on /fridge/c/...
    gz_sidecar = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'catalog.json'},
                                headers={'Accept-Encoding': 'gzip'})
    assert gz_sidecar.status_code == 200
    assert gz_sidecar.headers.get('content-encoding') == 'gzip'
    assert gz_sidecar.json() == {'path': 'catalog.json', 'text': big_catalog.decode()}
    vary_parts = [part.strip().lower() for part in gz_sidecar.headers['vary'].split(',')]
    assert 'authorization' in vary_parts and vary_parts.count('accept-encoding') == 1

    gz_members = alice_http.get(f'/fridge/library/{lib_id}/members', headers={'Accept-Encoding': 'gzip'})
    assert gz_members.status_code == 200
    assert gz_members.headers.get('content-encoding') == 'gzip'
    assert 'accept-encoding' in gz_members.headers.get('vary', '').lower()

    ticket = cache.mint_ticket(SECRET, alice, lib_id, int(time.time()) + 300)
    raw_content = reader.get(f'/fridge/c/{ticket}/catalog.json', headers={'Accept-Encoding': 'gzip'})
    assert raw_content.status_code == 200 and raw_content.content == big_catalog
    assert 'content-encoding' not in raw_content.headers

    # 5. Uppercase .VTT and 0-byte sidecar
    upper_res = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'sub/TRACK.VTT'})
    assert upper_res.status_code == 200 and upper_res.json()['text'] == upper_vtt.decode()

    empty_res = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'empty.vtt'})
    assert empty_res.status_code == 200 and empty_res.json() == {'path': 'empty.vtt', 'text': ''}
    assert empty_res.headers['etag'] == f'"{cache.EMPTY_SHA256}"'
    assert alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'empty.vtt'},
                          headers={'If-None-Match': f'"{cache.EMPTY_SHA256}"'}).status_code == 304

    # 6. Concurrent eviction race -> 503 thawing (not 500) + flushes usage_counts
    usage_before = len(fake.usage_calls)
    raced = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'race.vtt'})
    assert (raced.status_code, raced.json(), raced.headers['retry-after']) == (503, {'error': {'code': 'thawing'}}, '5')
    assert len(fake.usage_calls) == usage_before + 1
    assert fake.usage_calls[-1]['hot_hits'] == 1

    # UTF-8 decode 422 also flushes usage_counts
    usage_before_utf8 = len(fake.usage_calls)
    bad = alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'bad.vtt'})
    assert bad.status_code == 422
    assert len(fake.usage_calls) == usage_before_utf8 + 1
    assert fake.usage_calls[-1]['hot_hits'] == 1

    # 7. App-scope isolation on /sidecar
    app_headers = {
        'X-Commons-Apps-Caller': 's' * 48,
        'X-Commons-App-Slug': 'sprout',
        'X-Commons-App-Origin': 'https://sprout.cozycommons.dev',
    }
    assert alice_http.get(f'/fridge/library/{lib_id}/sidecar', params={'path': 'vod.json'},
                          headers=app_headers).status_code == 200
    assert alice_http.get(f'/fridge/library/{other_lib_id}/sidecar', params={'path': 'vod.json'},
                          headers={**app_headers, 'If-None-Match': '*'}).status_code == 404


def test_content_head_etag_304_owned_image_cache_non_ascii_download_and_edges(tmp_path):
    alice, bob = str(uuid4()), str(uuid4())
    lib_id = str(uuid4())
    settings = config(tmp_path, max_bytes=1 << 20, max_item_bytes=1 << 20)

    poster_bytes = b'\xff\xd8\xff\xe0fake-jpeg-poster-data'
    video_bytes = b'0123456789abcdef' * 4
    unicode_path = 'sets/東京 ライブ.mp4'

    class FakeContentStore:
        def __init__(self):
            self.bob_granted = True
            self.usage_calls: list[dict] = []
            self.members_map = {
                'poster.jpg': {'path': 'poster.jpg', 'size': len(poster_bytes), 'sha256': sha(poster_bytes), 'content_type': 'image/jpeg'},
                'clip.mp4': {'path': 'clip.mp4', 'size': len(video_bytes), 'sha256': sha(video_bytes), 'content_type': 'video/mp4'},
                unicode_path: {'path': unicode_path, 'size': len(video_bytes), 'sha256': sha(video_bytes), 'content_type': 'video/mp4'},
                'empty.txt': {'path': 'empty.txt', 'size': 0, 'sha256': cache.EMPTY_SHA256, 'content_type': 'text/plain'},
                'cold.mp4': {'path': 'cold.mp4', 'size': 32, 'sha256': 'f' * 64, 'content_type': 'video/mp4'},
            }
            for path, raw in [('poster.jpg', poster_bytes), ('clip.mp4', video_bytes), (unicode_path, video_bytes)]:
                dest = settings.item_path(cache.item_id(lib_id, path))
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(raw)
            self.entry = {
                'id': lib_id, 'owner_user_id': alice, 'label': 'posters', 'kind': 'media',
                'entry': '', 'app': None, 'member_count': len(self.members_map), 'bytes': 500,
                'published_at': '2026-12-20T00:00:00+00:00',
            }

        def accessible_library(self, viewer_id, lid):
            if lid != lib_id:
                return None
            if viewer_id == alice:
                return {**self.entry, 'shared': False}
            if viewer_id == bob and self.bob_granted:
                return {**self.entry, 'shared': True}
            return None

        def member(self, lid, path):
            return self.members_map.get(path) if lid == lib_id else None

        def items_between(self, lid, first, last):
            return []

        def open_items(self, owner_id, lid, paths, item_ids, cap, item_cap):
            return {'evicted': [], 'items': [
                {'path': p, 'item_id': i, 'state': 'queued' if p == 'cold.mp4' else 'hot'}
                for p, i in zip(paths, item_ids)
            ]}

        def item(self, item_id):
            return {'item_id': item_id, 'state': 'queued', 'size': 32, 'bytes_ready': 0}

        def sweep(self):
            return []

        def record_usage(self, owner_user_id, app_name, endpoint, library_label, **counters):
            self.usage_calls.append({
                'owner': owner_user_id, 'app': app_name, 'endpoint': endpoint, 'label': library_label, **counters,
            })

    fake = FakeContentStore()
    application = app(None, settings, None)
    application.dependency_overrides[routes.store] = lambda: fake
    reader = TestClient(application)

    alice_ticket = cache.mint_ticket(SECRET, alice, lib_id, int(time.time()) + 300)
    bob_ticket = cache.mint_ticket(SECRET, bob, lib_id, int(time.time()) + 300)

    # 1. HEAD full (200) and ranged (206) -> normal headers, empty body, no bytes_served logged
    head_full = reader.head(f'/fridge/c/{alice_ticket}/clip.mp4')
    assert head_full.status_code == 200 and head_full.content == b''
    assert head_full.headers['content-length'] == str(len(video_bytes))
    assert head_full.headers['etag'] == f'"{sha(video_bytes)}"'
    assert head_full.headers['accept-ranges'] == 'bytes'
    assert head_full.headers['content-type'] == 'video/mp4'
    assert head_full.headers['cache-control'] == 'private, no-store'
    assert all('bytes_served' not in c for c in fake.usage_calls)

    head_range = reader.head(f'/fridge/c/{alice_ticket}/clip.mp4', headers={'Range': 'bytes=0-9'})
    assert head_range.status_code == 206 and head_range.content == b''
    assert head_range.headers['content-length'] == '10'
    assert head_range.headers['content-range'] == f'bytes 0-9/{len(video_bytes)}'
    assert all('bytes_served' not in c for c in fake.usage_calls)

    # 2. Owned image/* 200 OK -> private, max-age=3600; download=1, 206, shared, errors -> private, no-store
    poster_ok = reader.get(f'/fridge/c/{alice_ticket}/poster.jpg')
    assert poster_ok.status_code == 200 and poster_ok.content == poster_bytes
    assert poster_ok.headers['cache-control'] == 'private, max-age=3600'

    poster_dl = reader.get(f'/fridge/c/{alice_ticket}/poster.jpg?download=1')
    assert poster_dl.status_code == 200 and poster_dl.headers['cache-control'] == 'private, no-store'

    poster_range = reader.get(f'/fridge/c/{alice_ticket}/poster.jpg', headers={'Range': 'bytes=0-3'})
    assert poster_range.status_code == 206 and poster_range.headers['cache-control'] == 'private, no-store'

    poster_shared = reader.get(f'/fridge/c/{bob_ticket}/poster.jpg')
    assert poster_shared.status_code == 200 and poster_shared.headers['cache-control'] == 'private, no-store'

    # 3. ETag / 304 on non-range requests without opening disk file; range + If-None-Match returns 206
    poster_etag = f'"{sha(poster_bytes)}"'
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(Path, 'open', lambda *a, **kw: (_ for _ in ()).throw(AssertionError('should not open disk')))
        not_mod = reader.get(f'/fridge/c/{alice_ticket}/poster.jpg', headers={'If-None-Match': f'W/{poster_etag}'})
        assert not_mod.status_code == 304 and not_mod.content == b''
        assert not_mod.headers['etag'] == poster_etag
        assert not_mod.headers['cache-control'] == 'private, max-age=3600'

        head_304 = reader.head(f'/fridge/c/{alice_ticket}/poster.jpg', headers={'If-None-Match': poster_etag})
        assert head_304.status_code == 304 and head_304.content == b''

    ranged_with_inm = reader.get(f'/fridge/c/{alice_ticket}/poster.jpg',
                                 headers={'If-None-Match': poster_etag, 'Range': 'bytes=0-3'})
    assert ranged_with_inm.status_code == 206 and ranged_with_inm.content == poster_bytes[:4]

    # Revoked shared grant returns 404 with private, no-store even with If-None-Match
    fake.bob_granted = False
    revoked = reader.get(f'/fridge/c/{bob_ticket}/poster.jpg', headers={'If-None-Match': poster_etag})
    assert revoked.status_code == 404 and revoked.headers['cache-control'] == 'private, no-store'

    # 4. Non-ASCII ?download=1 filename encoding
    encoded_path = quote(unicode_path, safe='/')
    dl_unicode = reader.get(f'/fridge/c/{alice_ticket}/{encoded_path}?download=1')
    assert dl_unicode.status_code == 200 and dl_unicode.content == video_bytes
    expected_name = quote('東京 ライブ.mp4', safe='')
    assert dl_unicode.headers['content-disposition'] == f"attachment; filename*=UTF-8''{expected_name}"

    # 5. 0-byte member (GET, HEAD, 304, 416) and error Cache-Control invariants
    empty_get = reader.get(f'/fridge/c/{alice_ticket}/empty.txt')
    assert empty_get.status_code == 200 and empty_get.content == b'' and empty_get.headers['content-length'] == '0'
    empty_head = reader.head(f'/fridge/c/{alice_ticket}/empty.txt')
    assert empty_head.status_code == 200 and empty_head.content == b'' and empty_head.headers['content-length'] == '0'
    empty_416 = reader.get(f'/fridge/c/{alice_ticket}/empty.txt', headers={'Range': 'bytes=0-0'})
    assert (empty_416.status_code, empty_416.headers['content-range'], empty_416.headers['cache-control']) == (
        416, 'bytes */0', 'private, no-store',
    )

    clip_416 = reader.get(f'/fridge/c/{alice_ticket}/clip.mp4', headers={'Range': 'bytes=999-'})
    assert (clip_416.status_code, clip_416.headers['content-range'], clip_416.headers['cache-control']) == (
        416, f'bytes */{len(video_bytes)}', 'private, no-store',
    )

    cold_503 = reader.get(f'/fridge/c/{alice_ticket}/cold.mp4')
    assert (cold_503.status_code, cold_503.headers['cache-control']) == (503, 'private, no-store')

    forged = cache.mint_ticket(b'wrong', alice, lib_id, int(time.time()) + 60)
    assert reader.get(f'/fridge/c/{forged}/poster.jpg').headers['cache-control'] == 'private, no-store'
    expired_t = cache.mint_ticket(SECRET, alice, lib_id, int(time.time()) - 1)
    assert reader.get(f'/fridge/c/{expired_t}/poster.jpg').headers['cache-control'] == 'private, no-store'
    assert reader.get(f'/fridge/c/{alice_ticket}/missing.jpg').headers['cache-control'] == 'private, no-store'


class SharingStore:
    def __init__(self, owner: str, libraries: list[str], members: dict[str, str]):
        self.owner, self.libraries, self.members = owner, libraries, members
        self.held: dict[tuple[str, str], str] = {}

    def owned_library(self, owner_id, app=None):
        return [{'id': library_id} for library_id in self.libraries] if owner_id == self.owner else []

    def find_member(self, identifier):
        return self.members.get(identifier)

    def display_names(self, ids):
        return {uid: 'Bob' for uid in ids if uid in self.members.values()}

    def owner_grants(self, owner_id):
        return [{'id': grant_id, 'library_id': library_id, 'grantee_user_id': grantee, 'grantee_name': 'Bob',
                 'expires_at': None, 'created_at': '2026-12-25T00:00:00+00:00'}
                for (library_id, grantee), grant_id in self.held.items() if owner_id == self.owner]

    def share_libraries(self, owner_id, library_ids, grantee):
        for library_id in library_ids:
            self.held.setdefault((library_id, grantee), str(uuid4()))

    def unshare_libraries(self, owner_id, library_ids, grantee):
        for key in [key for key in self.held if key[1] == grantee and (library_ids is None or key[0] in library_ids)]:
            del self.held[key]


def test_an_owner_shares_and_unshares_several_libraries_with_one_person(tmp_path, monkeypatch):
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 's' * 48)
    alice, bob = str(uuid4()), str(uuid4())
    first, second, someone_elses = (str(uuid4()) for _ in range(3))
    fake = SharingStore(alice, [first, second], {'bob@example.test': bob, bob: bob, alice: alice})

    def client_for(uid):
        application = app(None, config(tmp_path), uid)
        application.dependency_overrides[routes.store] = lambda: fake
        return TestClient(application)

    browser = client_for(alice)
    assert browser.get('/fridge/grants').json() == {'grants': []}
    assert browser.post('/fridge/grants/person', json={'grantee': 'bob@example.test'}).json() == {
        'grantee_user_id': bob, 'grantee_name': 'Bob'}
    assert browser.post('/fridge/grants/person', json={'grantee': 'nobody@example.test'}).status_code == 404
    assert browser.post('/fridge/grants/person', json={'grantee': alice}).status_code == 422

    def change(**body):
        return browser.put('/fridge/grants', json={'grantee_user_id': bob, **body})

    assert change(shared=True).status_code == 422
    assert change(shared=True, library_ids=[first, someone_elses]).status_code == 404
    assert browser.put('/fridge/grants', json={
        'grantee_user_id': str(uuid4()), 'shared': True, 'library_ids': [first]}).status_code == 404
    assert fake.held == {}

    shared = change(shared=True, library_ids=[first, second, first])
    assert shared.status_code == 200
    assert {grant['library_id'] for grant in shared.json()['grants']} == {first, second}
    assert client_for(bob).get('/fridge/grants').json() == {'grants': []}
    assert client_for(bob).put('/fridge/grants', json={
        'grantee_user_id': alice, 'shared': True, 'library_ids': [first]}).status_code == 404
    assert [grant['library_id'] for grant in change(shared=False, library_ids=[first]).json()['grants']] == [second]
    assert change(shared=False).json() == {'grants': []}

    from_an_app = {'X-Commons-Apps-Caller': 's' * 48, 'X-Commons-App-Slug': 'sprout',
                   'X-Commons-App-Origin': 'https://sprout.cozycommons.dev'}
    assert browser.get('/fridge/grants', headers=from_an_app).status_code == 403
    assert browser.post('/fridge/grants/person', headers=from_an_app, json={'grantee': bob}).status_code == 403
    assert browser.put('/fridge/grants', headers=from_an_app,
                       json={'grantee_user_id': bob, 'shared': False}).status_code == 403


class PeopleTables:
    def __init__(self, tables):
        self.tables, self.rows = tables, []

    def table(self, name):
        found = PeopleTables(self.tables)
        found.rows = list(self.tables[name])
        return found

    def select(self, _columns):
        return self

    def like(self, column, pattern):
        part = pattern[1:-1].replace('\\_', '_')
        self.rows = [row for row in self.rows if part in row[column]]
        return self

    def neq(self, column, value):
        self.rows = [row for row in self.rows if row[column] != value]
        return self

    def in_(self, column, values):
        self.rows = [row for row in self.rows if row[column] in values]
        return self

    def order(self, column):
        self.rows.sort(key=lambda row: row[column])
        return self

    def limit(self, count):
        self.rows = self.rows[:count]
        return self

    def execute(self):
        return SimpleNamespace(data=self.rows)


def people_store(*people):
    return Store(PeopleTables({
        'commons_profiles': [{'user_id': uid, 'username': username, 'display_name': name} for uid, username, name, _ in people],
        'commons_accounts': [{'user_id': uid, 'email': email} for uid, _, _, email in people if email is not None],
    }))


def test_username_search_never_gives_away_an_email():
    found = people_store(
        ('me', 'robin-me', 'Me', 'me@example.test'),
        ('named', 'robin-lee', 'Robin Lee', 'robin.lee@example.test'),
        ('chosen', 'a-robin', 'Alex', 'sunny@example.test'),
        ('name-from-email', 'the-robin', 'moon42', 'moon42@example.test'),
        ('email-as-name', 'robin-x', 'secret@example.test', 'secret@example.test'),
        ('from-email', 'robin77', 'robin77', 'robin77@example.test'),
        ('from-email-again', 'robin77-2', 'robin77', 'robin77@example.org'),
        ('renamed-later', 'robin88', 'Sam', 'robin88@example.test'),
        ('test-account', 'robin-tester', 'Tester', None),
    ).search_members(' @Robin', 'me')
    assert found == [
        {'user_id': 'named', 'username': 'robin-lee', 'name': 'Robin Lee'},
        {'user_id': 'email-as-name', 'username': 'robin-x', 'name': None},
        {'user_id': 'chosen', 'username': 'a-robin', 'name': 'Alex'},
        {'user_id': 'name-from-email', 'username': 'the-robin', 'name': None},
    ]
    assert 'example' not in str(found)


@needs_database
def test_username_search_against_the_real_tables(fridge):
    client, (alice, bob), sql = fridge
    sql(f"UPDATE auth.users SET email = 'hidden-box@example.test' WHERE id = '{bob}';")
    sql(f"""INSERT INTO public.commons_profiles(user_id, display_name, username)
            VALUES ('{bob}', 'Zed Quill', 'zed_quill-x')
            ON CONFLICT (user_id) DO UPDATE SET display_name = excluded.display_name, username = excluded.username;""")
    fridge_store = Store(client)
    expected = [{'user_id': bob, 'username': 'zed_quill-x', 'name': 'Zed Quill'}]
    assert fridge_store.search_members('ed_qu', alice) == expected
    assert fridge_store.search_members('@ZED', alice) == expected
    assert fridge_store.search_members('ed-qu', alice) == []
    assert fridge_store.search_members('zed_', bob) == []
    assert fridge_store.search_members('z_d', alice) == []
    sql(f"UPDATE auth.users SET email = 'zed_quill-x@example.test' WHERE id = '{bob}';")
    sql(f"UPDATE public.commons_profiles SET username = 'zed-quill-x' WHERE user_id = '{bob}';")
    assert fridge_store.search_members('zed', alice) == []


def test_username_search_is_short_and_treats_symbols_as_text():
    crowd = people_store(*((str(n), f'pal-{n:02}', f'Pal {n:02}', f'{n}@example.test') for n in range(20)))
    assert len(crowd.search_members('pal', 'me')) == 6
    for query in ('p', '%%', 'pal%', 'pal@example.test', 'pa l', ''):
        assert crowd.search_members(query, 'me') == []


def test_username_search_is_for_signed_in_people_and_slows_down_a_scraper(tmp_path, monkeypatch):
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 's' * 48)
    me = str(uuid4())
    application = app(None, config(tmp_path), me)
    application.dependency_overrides[routes.store] = lambda: people_store(('u1', 'robin-lee', 'Robin Lee', 'r@example.test'))
    browser = TestClient(application)
    assert browser.post('/fridge/grants/search', json={'username': 'rob'}).json() == {
        'people': [{'user_id': 'u1', 'username': 'robin-lee', 'name': 'Robin Lee'}]}
    assert browser.post('/fridge/grants/search', json={'username': 'r'}).status_code == 422
    assert browser.post('/fridge/grants/search', json={'username': 'rob'}, headers={
        'X-Commons-Apps-Caller': 's' * 48, 'X-Commons-App-Slug': 'sprout',
        'X-Commons-App-Origin': 'https://sprout.cozycommons.dev'}).status_code == 403
    statuses = [browser.post('/fridge/grants/search', json={'username': 'rob'}).status_code
                for _ in range(routes.MEMBER_SEARCH_PER_USER)]
    assert (statuses[0], statuses[-1]) == (200, 429)


def test_publishing_like_another_library_reaches_only_the_people_who_can_open_that_one(tmp_path):
    alice, bob, carol = (str(uuid4()) for _ in range(3))
    old, new, trips, foreign = (str(uuid4()) for _ in range(4))
    apps = {old: 'sprout', trips: 'trips'}
    ends = '2030-01-01T00:00:00+00:00'
    held = {(old, bob): ends, (old, carol): None, (new, carol): ends}
    published = []

    class Shelf:
        def library_entry(self, owner_id, library_id):
            return {'id': library_id, 'app': apps[library_id]} if owner_id == alice and library_id in apps else None

        def publish(self, owner_id, *_):
            published.append(owner_id)
            return new

        def library_grants(self, owner_id, library_id):
            return [{'grantee_user_id': person, 'expires_at': end}
                    for (library, person), end in held.items() if owner_id == alice and library == library_id]

        def grant_library(self, owner_id, library_id, person, expires_at, node_id=None):
            held[library_id, person] = expires_at

    application = app(None, config(tmp_path))
    application.dependency_overrides[routes.store] = Shelf
    application.dependency_overrides[routes.current_node] = lambda: {'id': str(uuid4()), 'owner_user_id': alice}
    machine = TestClient(application)

    def publish(**extra):
        return machine.post('/fridge/node/library', json={
            'object_sha256': 'a' * 64, 'label': 'pack-v2', 'kind': 'media', 'entry': '', 'app': 'sprout',
            'members': [{'path': 'a.mp4', 'size': 1, 'sha256': 'b' * 64, 'content_type': 'video/mp4'}], **extra})

    before = dict(held)
    assert publish(share_like=foreign).status_code == 404
    assert publish(share_like=trips).status_code == 422
    assert published == []
    assert publish().json() == {'library_id': new} and held == before
    assert publish(share_like=old).json() == {'library_id': new}
    assert held == {**before, (new, bob): ends}


@needs_database
def test_a_new_version_opens_for_the_same_people_until_they_are_removed(fridge, tmp_path):
    client, (alice, bob), sql = fridge
    settings = config(tmp_path, max_bytes=1000)
    lib = library_for(client, alice, settings)
    bob_browser = http(client, settings, bob)

    def version(**extra):
        sha256 = uuid4().hex * 2
        assert lib.machine.post('/fridge/node/objects', headers=lib.auth, json={
            'sha256': sha256, 'kind': 'archive', 'class': 'regenerable', 'label': 'media', 'size': 1, 'packed': 1,
            'wrapped_key': sealed(), 'replica': {'drive_account_label': 'main', 'verified_sha256': 'e' * 64},
        }).status_code == 200
        answer = lib.machine.post('/fridge/node/library', headers=lib.auth, json={
            'object_sha256': sha256, 'label': 'clips-v2', 'kind': 'media', 'entry': '',
            'members': [{'path': 'a.mp4', 'size': 1, 'sha256': 'b' * 64, 'content_type': 'video/mp4'}], **extra})
        assert answer.status_code == 200, answer.text
        return answer.json()['library_id']

    def bob_sees():
        return {item['library_id'] for item in bob_browser.get('/fridge/library').json()['items']}

    share = {'grantee_user_id': bob, 'library_ids': [lib.library_id], 'shared': True}
    assert lib.browser.put('/fridge/grants', json=share).status_code == 200
    version()
    assert bob_sees() == {lib.library_id}
    second = version(share_like=lib.library_id)
    assert bob_sees() == {lib.library_id, second}
    assert lib.browser.put('/fridge/grants', json={'grantee_user_id': bob, 'shared': False}).status_code == 200
    version(share_like=second)
    assert bob_sees() == set()


def test_sharing_stops_at_the_limit_of_people_for_one_library(tmp_path, monkeypatch):
    alice, bob, carol = (str(uuid4()) for _ in range(3))
    library_id = str(uuid4())
    fake = SharingStore(alice, [library_id], {bob: bob, carol: carol})
    monkeypatch.setattr(routes, 'MAX_GRANTS_PER_LIBRARY', 1)
    application = app(None, config(tmp_path), alice)
    application.dependency_overrides[routes.store] = lambda: fake
    browser = TestClient(application)
    share = {'shared': True, 'library_ids': [library_id]}
    assert browser.put('/fridge/grants', json={'grantee_user_id': bob, **share}).status_code == 200
    assert browser.put('/fridge/grants', json={'grantee_user_id': bob, **share}).status_code == 200
    assert browser.put('/fridge/grants', json={'grantee_user_id': carol, **share}).status_code == 429


@needs_database
def test_sharing_several_libraries_renews_expired_grants_and_keeps_live_ones(fridge, tmp_path):
    client, (alice, bob), sql = fridge
    settings = config(tmp_path, max_bytes=1000)
    lib = library_for(client, alice, settings)
    bob_browser = http(client, settings, bob)
    body = {'grantee_user_id': bob, 'library_ids': [lib.library_id], 'shared': True}

    first = lib.browser.put('/fridge/grants', json=body).json()['grants']
    assert [grant['library_id'] for grant in first] == [lib.library_id]
    assert lib.browser.put('/fridge/grants', json=body).json()['grants'] == first
    assert [item['library_id'] for item in bob_browser.get('/fridge/library').json()['items']] == [lib.library_id]

    sql(f"UPDATE public.fridge_library_grants SET expires_at = now() - interval '1 day' WHERE owner_user_id = '{alice}';")
    assert lib.browser.get('/fridge/grants').json() == {'grants': []}
    assert bob_browser.get('/fridge/library').json() == {'items': []}
    renewed = lib.browser.put('/fridge/grants', json=body).json()['grants']
    assert renewed[0]['grant_id'] == first[0]['grant_id'] and renewed[0]['expires_at'] is None

    assert lib.browser.put('/fridge/grants', json={'grantee_user_id': bob, 'shared': False}).json() == {'grants': []}
    assert bob_browser.get('/fridge/library').json() == {'items': []}


def shelf_row(label, app='arcade', kind='game', day=1):
    return {'id': str(uuid4()), 'label': label, 'app': app, 'kind': kind, 'published_at': f'2026-12-{day:02d}T00:00:00+00:00'}


def test_machines_name_the_same_things_the_sharing_page_shows():
    old, new = shelf_row('pokemon-gen1-v1'), shelf_row('pokemon-gen1-v2', day=2)
    maps, black_ops = shelf_row('mw2-maps'), shelf_row('bo1-20261201')
    clip, pack = shelf_row('beach-day', app=None, kind='media'), shelf_row('sprout-canto-mando-core', app=None, kind='media')
    rows = shares.things([old, new, maps, black_ops, clip, pack, shelf_row('words', app='sprout'), shelf_row('kids-ruffle')])
    assert [(row.group, row.name, row.title) for row in rows] == [
        ('kids', 'kids-packs', 'Cozy Kids packs'), ('kids', 'pokemon', 'Pokémon'), ('games', 'bo1', 'Black Ops'),
        ('games', 'mw2', 'Modern Warfare 2'), ('videos', 'beach-day', 'Beach Day'), ('apps', 'sprout', 'Sprout')]
    pokemon = shares.pick(rows, ['pokemon', 'arcade/pokemon-gen1'], True)
    assert [(row.newest, row.all) for row in pokemon] == [([new['id']], [new['id'], old['id']])]
    assert [row.name for row in shares.pick(rows, ['games'], True)] == ['mw2']
    assert [row.name for row in shares.pick(rows, ['games'], False)] == ['bo1', 'mw2']
    with pytest.raises(shares.OwnCopyOnly):
        shares.pick(rows, ['bo1'], True)
    with pytest.raises(shares.UnknownThing):
        shares.pick(rows, ['pokemon', 'zelda'], True)
    twins = shares.things([shelf_row('clips'), shelf_row('clips', app=None, kind='media')])
    assert [row.name for row in twins] == ['arcade/clips', 'own/clips']


@needs_database
def test_a_machine_changes_access_only_for_people_already_added(fridge, tmp_path, monkeypatch):
    client, (alice, bob), sql = fridge
    settings = config(tmp_path, max_bytes=1000)
    lib = library_for(client, alice, settings)
    robin = f'robin-{uuid4().hex[:8]}'
    sql(f"""INSERT INTO public.commons_profiles(user_id, display_name, username)
            VALUES ('{bob}', 'Robin', '{robin}');""")
    bob_browser = http(client, settings, bob)
    bob_machine = library_for(client, bob, settings)

    def publish(label):
        sha256 = uuid4().hex * 2
        lib.machine.post('/fridge/node/objects', headers=lib.auth, json={
            'sha256': sha256, 'kind': 'archive', 'class': 'regenerable', 'label': 'media', 'size': 1, 'packed': 1,
            'wrapped_key': sealed(), 'replica': {'drive_account_label': 'main', 'verified_sha256': 'e' * 64}})
        return lib.machine.post('/fridge/node/library', headers=lib.auth, json={
            'object_sha256': sha256, 'label': label, 'kind': 'game', 'entry': '', 'app': 'arcade',
            'members': [{'path': 'a.bin', 'size': 1, 'sha256': 'b' * 64, 'content_type': 'application/octet-stream'}],
        }).json()['library_id']

    pokemon, halo = publish('pokemon-gen1'), publish('halo-ce')

    def ask(shared, *things, username=robin, **extra):
        return lib.machine.put('/fridge/node/shares', headers=lib.auth,
                               json={'username': username, 'shared': shared, 'things': list(things), **extra})

    def bob_sees():
        return {item['library_id'] for item in bob_browser.get('/fridge/library').json()['items'] if item['shared']}

    def listed():
        return lib.machine.get('/fridge/node/shares', headers=lib.auth).json()

    refusals = [ask(True, 'pokemon'), ask(True, 'pokemon', username='nobody-here'), ask(True, 'zelda')]
    assert [(answer.status_code, answer.json()['error']['code']) for answer in refusals] == [(403, 'person_not_added')] * 3
    assert listed()['people'] == [] and bob_sees() == set()

    grant = lib.browser.post(f'/fridge/library/{lib.library_id}/grants', json={'grantee': robin, 'expires_in_days': 2})
    assert grant.status_code == 201, grant.text

    trial = ask(True, 'pokemon', 'halo', dry_run=True).json()
    assert (trial['changed'], trial['dry_run']) == (['pokemon', 'halo'], True) and bob_sees() == {lib.library_id}
    done = ask(True, 'pokemon', 'halo', username=f'@{robin.upper()}').json()
    assert done['changed'] == ['pokemon', 'halo'] and done['notes'] and bob_sees() == {lib.library_id, pokemon, halo}
    assert ask(True, 'pokemon').json()['unchanged'] == ['pokemon']
    assert {row['expires_at'] for row in Store(client).owner_grants(alice)} == {done['until']}
    assert ask(True, 'zelda').json()['error']['code'] == 'unknown_thing'
    assert ask(True).status_code == ask(True, everything=True).status_code == 422

    page = listed()
    assert page['people'][0]['username'] == robin and set(page['people'][0]['can_open']) == {'pokemon', 'halo', 'clips'}
    assert page['recent'][0]['machine'] and page['recent'][-1]['machine'] is None
    assert bob not in json.dumps(page) and '@' not in json.dumps(page)
    assert bob_machine.machine.get('/fridge/node/shares', headers=bob_machine.auth).json()['people'] == []

    assert page['people'][0]['opens_everything'] is False
    assert ask(False, 'halo').json()['changed'] == ['halo'] and bob_sees() == {lib.library_id, pokemon}
    assert set(ask(False, everything=True).json()['changed']) == {'pokemon', 'clips'} and bob_sees() == set()
    assert ask(True, 'pokemon').json()['changed'] == ['pokemon'] and bob_sees() == {pokemon}

    monkeypatch.setattr(Store, 'readers_of_everything', lambda self, owner: {bob} if owner == alice else set())
    trial = ask(False, 'pokemon', dry_run=True).json()
    assert trial['opens_everything'] and any('test account' in note for note in trial['notes'])
    assert listed()['people'][0]['opens_everything']
    monkeypatch.undo()
    assert Store(client).readers_of_everything(alice) == set()

    assert lib.browser.put('/fridge/grants', json={'grantee_user_id': bob, 'shared': False}).status_code == 200
    assert ask(True, 'pokemon').status_code == 403 and bob_sees() == set()
    with pytest.raises(StoreRefusal, match='person_not_added'):
        Store(client).node_share(alice, lib.node_id, bob, [pokemon], True)
    with pytest.raises(StoreRefusal, match='forbidden'):
        Store(client).node_share(alice, bob_machine.node_id, bob, [pokemon], True)
