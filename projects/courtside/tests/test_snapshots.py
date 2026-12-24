import threading
import time

import pytest

from courtside.snapshots import Snapshots


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


def wait_idle(cache):
    for _ in range(200):
        with cache.lock:
            if not cache.running:
                return
        time.sleep(0.01)
    raise AssertionError('background refresh did not finish')


def test_concurrent_first_requests_share_one_computation(tmp_path):
    cache, calls = Snapshots(tmp_path), []
    started, gate = threading.Event(), threading.Event()
    ready = threading.Barrier(5)

    def build():
        calls.append(1)
        started.set()
        gate.wait(2)
        return b'{"n":1}'

    results = []

    def worker():
        ready.wait(2)
        results.append(cache.get('/api/plan', build))

    threads = [threading.Thread(target=worker) for _ in range(5)]
    for t in threads:
        t.start()
    assert started.wait(2)
    gate.set()
    for t in threads:
        t.join(2)
    assert results == [b'{"n":1}'] * 5
    assert len(calls) == 1


def test_stale_body_is_served_at_once_while_one_refresh_runs(tmp_path):
    clock, bodies = Clock(), iter([b'1', b'2', b'3'])
    cache = Snapshots(tmp_path, clock=clock)
    assert cache.get('/api/radar', lambda: next(bodies)) == b'1'
    clock.now = 30
    assert cache.get('/api/radar', lambda: next(bodies)) == b'1'  # Fresh: no recompute.
    clock.now = 61
    assert cache.get('/api/radar', lambda: next(bodies)) == b'1'  # Stale: old body now, refresh behind it.
    wait_idle(cache)
    assert cache.get('/api/radar', lambda: next(bodies)) == b'2'


def test_slow_routes_refresh_less_often(tmp_path):
    clock, cache, calls = Clock(), None, []
    cache = Snapshots(tmp_path, clock=clock)

    def build():
        calls.append(1)
        clock.now += 100  # A 100-second computation.
        return b'x'

    cache.get('/api/plan', build)
    clock.now += 200  # Past MIN_INTERVAL but inside 3 x 100 s.
    cache.get('/api/plan', build)
    assert len(calls) == 1


def test_failed_refresh_keeps_the_last_body(tmp_path):
    clock = Clock()
    cache = Snapshots(tmp_path, clock=clock)
    cache.get('/api/trades', lambda: b'good')
    clock.now = 100

    def broken():
        raise RuntimeError('database is locked')

    assert cache.get('/api/trades', broken) == b'good'
    wait_idle(cache)
    assert cache.get('/api/trades', broken) == b'good'


def test_a_restarted_server_serves_the_saved_body_then_refreshes(tmp_path):
    Snapshots(tmp_path).get('/api/plan', lambda: b'before restart')
    fresh = Snapshots(tmp_path)
    assert fresh.get('/api/plan', lambda: b'after') == b'before restart'
    wait_idle(fresh)
    assert fresh.get('/api/plan', lambda: b'unused') == b'after'
    assert (tmp_path / 'api-plan.json').stat().st_mode & 0o777 == 0o600


def test_data_dirs_never_share_a_body(tmp_path):
    where = {'dir': tmp_path / 'a'}
    cache = Snapshots(lambda: where['dir'])
    assert cache.get('/api/season', lambda: b'a') == b'a'
    where['dir'] = tmp_path / 'b'
    assert cache.get('/api/season', lambda: b'b') == b'b'


def test_warm_up_computes_only_routes_without_a_saved_body(tmp_path):
    Snapshots(tmp_path).get('/api/plan', lambda: b'saved')
    cache, built = Snapshots(tmp_path), []
    cache.warm(['/api/plan', '/api/eye-test'], lambda route: built.append(route) or b'warm')
    for _ in range(200):
        if (tmp_path / 'api-eye-test.json').exists() and not cache.running:
            break
        time.sleep(0.01)
    assert built == ['/api/eye-test']
    assert cache.get('/api/eye-test', lambda: b'unused') == b'warm'


@pytest.mark.parametrize('route', ['/api/free-agent-form', '/api/autopilot'])
def test_a_slow_history_or_shadow_refresh_never_holds_back_the_odds(tmp_path, route):
    clock = Clock()
    cache, gate = Snapshots(tmp_path, clock=clock), threading.Event()
    cache.get(route, lambda: b'"report 1"')
    cache.get('/api/simulation', lambda: b'"week 5"')
    clock.now = 1000.0
    cache.get(route, lambda: gate.wait(3) and b'"report 2"')  # Holds the shadow lane.
    cache.get('/api/simulation', lambda: b'"week 6"')
    for _ in range(200):
        if cache.get('/api/simulation', lambda: b'"week 6"') == b'"week 6"':
            break
        time.sleep(0.01)
    assert cache.get('/api/simulation', lambda: b'"week 6"') == b'"week 6"'
    gate.set()
    wait_idle(cache)


def test_completed_captures_publish_without_a_viewer_while_plan_is_busy(tmp_path, monkeypatch):
    from courtside import server
    from courtside.storage import SQLiteStore

    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    cache = Snapshots(tmp_path / 'snapshots')
    monkeypatch.setattr(server, 'SNAPSHOTS', cache)
    store = SQLiteStore()
    plan_started, release_plan = threading.Event(), threading.Event()
    captures = {'/api/radar': b'old radar', '/api/simulation': b'old odds', '/api/plan': b'old plan'}

    def build(self, route):
        body = captures.get(route, b'{}')
        if route == '/api/plan' and body == b'old plan':
            plan_started.set()
            assert release_plan.wait(5)
        return body, 'application/json'

    monkeypatch.setattr(server.Handler, '_build', build)
    scheduled = {}
    try:
        server.refresh_capture_snapshots(scheduled)
        assert plan_started.wait(2)
        captures.update({'/api/plan': b'new plan', '/api/radar': b'new radar', '/api/simulation': b'new odds'})
        for name in ('radar', 'simulation'):
            store.set_preference(f'job:{name}', {'history': [
                {'result': 'Done', 'finished': 'new capture'},
                {'result': 'Skipped', 'finished': 'no capture'},
            ]})
        radar = tmp_path / 'snapshots' / 'api-radar.json'
        odds = tmp_path / 'snapshots' / 'api-simulation.json'
        for _ in range(200):
            server.refresh_capture_snapshots(scheduled)
            if all(path.exists() and path.read_bytes() == body for path, body in
                   ((radar, b'new radar'), (odds, b'new odds'))):
                break
            time.sleep(0.01)
        assert radar.read_bytes() == b'new radar'
        assert odds.read_bytes() == b'new odds'
        assert scheduled['/api/radar'] == scheduled['/api/simulation'] == 'new capture'
        assert scheduled['/api/plan'] is None
        release_plan.set()
        wait_idle(cache)
        server.refresh_capture_snapshots(scheduled)
        wait_idle(cache)
        assert (tmp_path / 'snapshots' / 'api-plan.json').read_bytes() == b'new plan'
    finally:
        release_plan.set()
        store.close()


def test_update_progress_distinguishes_capture_queue_build_and_publication(tmp_path, monkeypatch):
    from datetime import timedelta

    from courtside import server, snapshots
    from courtside.storage import SQLiteStore

    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    clock = Clock()
    cache = Snapshots(tmp_path, clock=clock)
    monkeypatch.setattr(server, 'SNAPSHOTS', cache)
    route = '/api/plan'
    lane = threading.Semaphore(1)
    monkeypatch.setitem(snapshots.REFRESH_LANES, route, lane)
    with SQLiteStore().db as db:
        now = server.jobs.utcnow()
        db.execute('INSERT INTO preferences VALUES (?, ?)',
                   ('job:radar', f'{{"running": true, "last_run": "{(now-timedelta(seconds=1)).isoformat()}"}}'))
    db.close()
    assert cache.get(route, lambda: b'previous') == b'previous'
    assert server.update_progress()[route] == {'stage': 'capturing', 'publication': 0}
    entered, release = threading.Event(), threading.Event()

    def build():
        entered.set()
        assert release.wait(3)
        return b'fresh'

    clock.now = 1
    with lane:
        assert cache.refresh(route, build)
        assert server.update_progress()[route] == {'stage': 'queued', 'publication': 0}
    try:
        assert entered.wait(2)
        assert server.update_progress()[route] == {'stage': 'building', 'publication': 0}
    finally:
        release.set()
    wait_idle(cache)
    assert server.update_progress()[route]['publication'] == 1

    def broken():
        raise RuntimeError('unavailable')

    clock.now = 2
    assert cache.refresh(route, broken)
    wait_idle(cache)
    assert server.update_progress()[route]['publication'] == 1
