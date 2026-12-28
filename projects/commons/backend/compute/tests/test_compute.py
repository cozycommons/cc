from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import sqlite3
import threading
import time
from types import SimpleNamespace

from fastapi.testclient import TestClient
import httpx
import pytest

from compute.api import create_app
from compute.client import Client
from compute.jobs import Job, Registry, Resources
from compute.queue import Conflict, Queue
from compute.runner import serve
from compute.tests.jobs_fixture import Input, Output, uppercase
from compute.worker import Source, configured_max_jobs

MODULES = ['compute.tests.jobs_fixture']


@pytest.fixture
def queue(tmp_path):
    return Queue(tmp_path / 'jobs.sqlite3', Registry.load(MODULES))


def claim(queue, **kwargs):
    return queue.claim('pc', list(queue.registry.jobs), kwargs.get('capacity', Resources(cpu=4, memory_mb=8192, gpu=1)))


def test_health_requires_available_queue(queue):
    with TestClient(create_app(queue, {'alpha': 'producer'}, 'worker')) as client:
        assert client.get('/compute/health').json() == {'ok': True}
        with queue.transaction():
            assert client.get('/compute/health').status_code == 503
        assert client.get('/compute/health').status_code == 200
        with queue.transaction() as db:
            db.execute('DROP TABLE jobs')
        response = client.get('/compute/health')
        assert response.status_code == 503
        assert response.json() == {'ok': False}


def test_status_reports_queue_depth_and_worker_activity(queue):
    now = [1000.0]
    queue.clock = lambda: now[0]
    with TestClient(create_app(queue, {'alpha': 'producer'}, 'worker')) as client:
        assert client.get('/compute/status').status_code == 401
        first = queue.submit('alpha', 'alpha.uppercase@1', {'text': 'one'})
        now[0] += 30
        queue.submit('alpha', 'alpha.uppercase@1', {'text': 'two'})
        leased = claim(queue)
        assert leased['id'] == first['id']
        now[0] += 15
        res = client.get('/compute/status', headers={'Authorization': 'Bearer producer'})
        assert res.status_code == 200
        body = res.json()
        assert body['counts'] == {'queued': 1, 'running': 1, 'succeeded': 0, 'failed': 0}
        assert body['oldest_queued_seconds'] == 15.0
        assert len(body['workers']) == 1
        assert body['workers'][0]['worker'] == 'pc'
        assert body['workers'][0]['running'] == 1
        worker_res = client.get('/compute/status', headers={'Authorization': 'Bearer worker'})
        assert worker_res.status_code == 200


def test_restart_dedup_and_project_isolation(queue):
    job = queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'}, 'request-1')
    reopened = Queue(queue.path, queue.registry)
    assert reopened.submit('alpha', job['type'], job['payload'], 'request-1')['id'] == job['id']
    with pytest.raises(Conflict):
        queue.submit('alpha', job['type'], {'text': 'other'}, 'request-1')
    with pytest.raises(PermissionError):
        queue.submit('beta', job['type'], job['payload'])
    with pytest.raises(KeyError):
        queue.status('beta', job['id'])
    with pytest.raises(ValueError):
        queue.submit('alpha', 'os.system@1', {})
    with pytest.raises(ValueError):
        queue.submit('alpha', job['type'], {'extra': True})


def test_every_connection_uses_the_tuned_wal_settings(queue):
    def setting(db, name):
        return db.execute(f'PRAGMA {name}').fetchone()[0]

    with queue.transaction() as first:
        pass
    with queue.transaction(timeout=2) as second:
        assert second is not first
        for db in (second, queue.keeper):
            assert setting(db, 'journal_mode') == 'wal'
            assert setting(db, 'synchronous') == 1  # NORMAL
            assert setting(db, 'cache_size') == -16000
            assert setting(db, 'temp_store') == 2  # MEMORY
        # Each caller's own busy timeout still applies; the health check relies on a short one.
        assert setting(second, 'busy_timeout') == 2000
        assert setting(queue.keeper, 'busy_timeout') == 30000


def test_commits_stay_in_the_wal_between_transactions(queue):
    wal = Path(queue.path + '-wal')
    before = Path(queue.path).read_bytes()
    job = queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})
    # A checkpoint on every close would write the main file and remove the log.
    assert wal.stat().st_size > 0
    assert Path(queue.path).read_bytes() == before
    assert wal.stat().st_mode & 0o077 == 0
    # A read-only reader, such as the backup script, still sees the commit.
    with closing(sqlite3.connect(f'file:{queue.path}?mode=ro', uri=True)) as reader:
        assert reader.execute('SELECT id FROM jobs').fetchall() == [(job['id'],)]


def test_existing_rollback_journal_database_becomes_wal_once_its_lock_is_released(tmp_path):
    path = tmp_path / 'jobs.sqlite3'
    old = sqlite3.connect(path, check_same_thread=False)
    old.execute('CREATE TABLE kept (value TEXT)')
    old.execute("INSERT INTO kept VALUES ('before')")
    old.commit()
    assert old.execute('PRAGMA journal_mode').fetchone() == ('delete',)
    old.execute('BEGIN IMMEDIATE')
    with ThreadPoolExecutor(max_workers=1) as pool:
        opening = pool.submit(Queue, path, Registry.load(MODULES))
        with pytest.raises(FutureTimeout):
            opening.result(timeout=0.2)
        old.rollback()
        old.close()
        queue = opening.result(timeout=10)
    with queue.transaction() as db:
        assert db.execute('PRAGMA journal_mode').fetchone()[0] == 'wal'
        assert db.execute('SELECT value FROM kept').fetchone()[0] == 'before'


def test_concurrent_claim_and_capacity(queue):
    queue.submit('alpha', 'alpha.gpu@1', {'text': 'gpu'})
    cpu = queue.submit('beta', 'beta.uppercase@1', {'text': 'cpu'})
    assert claim(queue, capacity=Resources())['id'] == cpu['id']
    assert claim(queue) is None
    queue = Queue(queue.path + '.parallel', queue.registry)
    queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})
    with ThreadPoolExecutor(max_workers=4) as pool:
        claims = list(pool.map(lambda _: claim(queue), range(4)))
    assert sum(job is not None for job in claims) == 1


def test_expiry_fences_old_claim_and_exhausts_retries(queue):
    now = [1000.0]
    queue.clock = lambda: now[0]
    original = queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})
    first = claim(queue)
    now[0] += 121
    second = claim(queue)
    assert second['claim'] != first['claim']
    assert second['attempts'] == 2
    with pytest.raises(Conflict):
        queue.finish(first['id'], first['claim'], {'text': 'OLD'})
    now[0] += 121
    assert claim(queue) is None
    assert queue.status('alpha', original['id'])['state'] == 'failed'


def test_heartbeat_deadline_and_publication_replay(queue):
    now = [1000.0]
    queue.clock = lambda: now[0]
    queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})
    job = claim(queue)
    for delta in (100, 100, 99):
        now[0] += delta
        queue.heartbeat(job['id'], job['claim'], {'stage': 'working'})
    now[0] += 1
    with pytest.raises(Conflict):
        queue.heartbeat(job['id'], job['claim'], {})
    job = claim(queue)
    with pytest.raises(ValueError):
        queue.finish(job['id'], job['claim'], {'wrong': 'output'})
    queue.finish(job['id'], job['claim'], {'text': 'HI'})
    assert queue.finish(job['id'], job['claim'], {'text': 'HI'}) == {'ok': True}
    with pytest.raises(Conflict):
        queue.finish(job['id'], job['claim'], {'text': 'different'})
    result = queue.status('alpha', job['id'])
    assert result['result'] == {'text': 'HI'}
    assert 'claim' not in result


def test_api_authorization_validation_and_bounds(queue):
    client = TestClient(create_app(queue, {'alpha': 'a', 'beta': 'b'}, 'worker'))
    body = {'type': 'alpha.uppercase@1', 'payload': {'text': 'hi'}}
    assert client.post('/compute/jobs', json=body).status_code == 401
    assert client.post('/compute/jobs', json=body, headers={'Authorization': 'Bearer worker'}).status_code == 401
    headers = {'Authorization': 'Bearer a'}
    job = client.post('/compute/jobs', json=body, headers=headers).json()
    assert client.get('/compute/jobs/' + job['id'], headers={'Authorization': 'Bearer b'}).status_code == 404
    assert client.post('/compute/jobs', json=body, headers={'Authorization': 'Bearer b'}).status_code == 403
    assert client.post('/compute/worker/claim', json={'worker': 'pc', 'types': [body['type']], 'capacity': {}}, headers=headers).status_code == 401
    body['payload'] = {'wrong': 'input'}
    assert client.post('/compute/jobs', json=body, headers=headers).status_code == 422
    assert client.post('/compute/jobs', content=b'x' * (301 * 1024), headers=headers).status_code == 413


class LocalControl:
    def __init__(self, queue):
        self.queue = queue

    def call(self, path, body):
        if path == 'worker/claim':
            return self.queue.claim(body['worker'], body['types'], Resources(**body['capacity']), body['max_jobs'])
        if path == 'worker/heartbeat':
            return self.queue.heartbeat(body['job'], body['claim'], body['progress'])
        return self.queue.finish(body['job'], body['claim'], body.get('result'), body.get('error'))


@pytest.mark.parametrize('kind,expected', [('alpha.uppercase@1', 'succeeded'), ('alpha.fail@1', 'failed'), ('alpha.hang@1', 'failed')])
def test_real_handler_subprocess(queue, tmp_path, kind, expected):
    job = queue.submit('alpha', kind, {'text': 'hello'})
    source = Source(tmp_path, LocalControl(queue), MODULES, Resources())
    source.run(source.claim())
    result = queue.status('alpha', job['id'])
    assert result['state'] == expected
    if kind == 'alpha.hang@1':
        pid = int(next(tmp_path.glob('jobs/*/*/handler.pid')).read_text())
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
    if expected == 'succeeded':
        assert result['result'] == {'text': 'HELLO'}


def test_runner_rotates_sources_and_honors_update_pause(tmp_path):
    stop = threading.Event()
    calls = []
    class Source:
        def __init__(self, name):
            self.name = name
        def claim(self):
            return {'id': self.name}
        def run(self, job):
            calls.append(job['id'])
            if len(calls) == 4:
                stop.set()
    serve(tmp_path, [Source('crowdset'), Source('other')], stop)
    assert calls == ['crowdset', 'other', 'crowdset', 'other']
    (tmp_path / 'update-requested').touch()
    class StopAfterWait:
        done = False
        def is_set(self):
            return self.done
        def wait(self, seconds):
            assert json.loads((tmp_path / 'status.json').read_text())['state'] == 'paused'
            self.done = True
    serve(tmp_path, [Source('should-not-run')], StopAfterWait())
    assert len(calls) == 4


def test_client_requires_secure_transport():
    with pytest.raises(ValueError):
        Client('http://example.com', 'token')
    assert Client('http://127.0.0.1:8011', 'token')


def test_producer_to_worker_http_contract(queue, tmp_path):
    server = TestClient(create_app(queue, {'alpha': 'a', 'beta': 'b'}, 'worker'))
    def forward(request):
        return server.request(request.method, request.url.path, content=request.content, headers=dict(request.headers))
    transport = httpx.MockTransport(forward)
    producer = Client('http://127.0.0.1:8011', 'b', transport)
    worker = Client('http://127.0.0.1:8011', 'worker', transport)
    job = producer.submit('beta.uppercase@1', {'text': 'second project'})
    source = Source(tmp_path, worker, MODULES, Resources())
    source.run(source.claim())
    assert producer.status(job['id'])['result'] == {'text': 'SECOND PROJECT'}


def test_heartbeat_failure_kills_handler_before_releasing_slot(queue, tmp_path, monkeypatch):
    from compute import worker
    monkeypatch.setattr(worker, 'HEARTBEAT_SECONDS', 0.05)
    class Offline(LocalControl):
        def call(self, path, body):
            if path == 'worker/heartbeat':
                # Go offline once the handler is up; it may start slowly on a busy machine.
                if any(pid.stat().st_size for pid in tmp_path.glob('jobs/*/*/handler.pid')):
                    raise ConnectionError('control plane offline')
                return {'ok': True}
            if path == 'worker/finish':
                pid = int(next(tmp_path.glob('jobs/*/*/handler.pid')).read_text())
                with pytest.raises(ProcessLookupError):
                    os.kill(pid, 0)
                assert 'result' not in body
            return super().call(path, body)
    job = queue.submit('alpha', 'alpha.hang@1', {'text': 'hello'})
    source = Source(tmp_path, Offline(queue), MODULES, Resources())
    source.run(source.claim())
    assert queue.status('alpha', job['id'])['state'] == 'failed'


def test_explicit_failure_retries_to_declared_limit(queue):
    job = queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})
    for attempt in (1, 2):
        leased = claim(queue)
        assert leased['attempts'] == attempt
        queue.finish(job['id'], leased['claim'], error='failed')
    assert claim(queue) is None
    assert queue.status('alpha', job['id'])['state'] == 'failed'


def test_registry_rejects_duplicate_and_unknown_versions():
    registry = Registry.load(MODULES)
    with pytest.raises(ValueError, match='Duplicate'):
        Registry([*registry.jobs.values(), *registry.jobs.values()])
    with pytest.raises(ValueError, match='Unknown'):
        registry.get('alpha.uppercase@2')


def test_shared_lock_prevents_second_runner(tmp_path):
    import fcntl
    with (tmp_path / 'worker.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(RuntimeError, match='Another worker'):
            serve(tmp_path, [], threading.Event())


def test_timeout_is_independent_of_blocked_heartbeat(tmp_path):
    import sys
    from compute.process import run
    entered = threading.Event()
    release = threading.Event()
    def heartbeat():
        entered.set()
        release.wait(5)
    started = time.monotonic()
    try:
        with (tmp_path / 'worker.log').open('wb') as log, pytest.raises(TimeoutError):
            run([sys.executable, '-c', 'import time; time.sleep(60)'], log,
                0.4, heartbeat, interval=0.01)
        assert entered.is_set()
        assert time.monotonic() - started < 2
    finally:
        release.set()


def test_process_supervisor_kills_descendants(tmp_path):
    import sys
    from compute.process import run
    ticks = tmp_path / 'ticks'
    child = 'import time; f=open(' + repr(str(ticks)) + ', "w", buffering=1)\nwhile True: f.write("x\\n"); time.sleep(.02)'
    parent = 'import subprocess,sys,time; subprocess.Popen([sys.executable,"-c",' + repr(child) + ']); time.sleep(60)'
    with (tmp_path / 'worker.log').open('wb') as log, pytest.raises(TimeoutError):
        run([sys.executable, '-c', parent], log, 1, lambda: None)
    before = ticks.read_bytes()
    time.sleep(.2)
    assert before and ticks.read_bytes() == before


def test_status_writes_do_not_share_temporary_files(tmp_path):
    from compute.runner import write_status
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda n: write_status(tmp_path, 'rendering', str(n)), range(100)))
    assert json.loads((tmp_path / 'status.json').read_text())['state'] == 'rendering'
    assert list(tmp_path.iterdir()) == [tmp_path / 'status.json']


GPU_PC = Resources(cpu=8, memory_mb=16384, gpu=1)


def sized_queue(tmp_path, now=None, **sizes):
    """A queue whose job types are named after the resources they declare."""
    registry = Registry([Job('alpha.' + name, 1, uppercase, Input, Output, resources=resources, max_attempts=2)
                         for name, resources in sizes.items()])
    return Queue(tmp_path / 'sized.sqlite3', registry, clock=(lambda: now[0]) if now else time.time)


def add(queue, name):
    return queue.submit('alpha', f'alpha.{name}@1', {'text': name})['id']


def take(queue, worker, max_jobs=1, capacity=GPU_PC):
    job = queue.claim(worker, list(queue.registry.jobs), capacity, max_jobs)
    return job and job['id']


def test_two_workers_run_gpu_jobs_concurrently(tmp_path):
    queue = sized_queue(tmp_path, gpu=Resources(cpu=4, memory_mb=8192, gpu=1))
    jobs = [add(queue, 'gpu') for _ in range(3)]
    first = queue.claim('pc-1', ['alpha.gpu@1'], GPU_PC)
    second = queue.claim('pc-2', ['alpha.gpu@1'], GPU_PC)
    assert [first['id'], second['id']] == jobs[:2]
    # Each worker keeps one slot by default, so the third job waits for either to finish.
    assert take(queue, 'pc-1') is None and take(queue, 'pc-2') is None
    queue.finish(second['id'], second['claim'], {'text': 'GPU'})
    assert take(queue, 'pc-1') is None
    assert take(queue, 'pc-2') == jobs[2]
    assert queue.status('alpha', first['id'])['state'] == 'running'


def test_racing_workers_never_share_a_job_or_exceed_their_slot(tmp_path):
    queue = sized_queue(tmp_path, cpu=Resources())
    jobs = {add(queue, 'cpu') for _ in range(4)}
    with ThreadPoolExecutor(max_workers=8) as pool:
        claims = list(pool.map(lambda n: (n % 2, take(queue, f'pc-{n % 2}')), range(16)))
    won = [(worker, job) for worker, job in claims if job]
    assert sorted(worker for worker, _ in won) == [0, 1]
    assert len({job for _, job in won}) == 2 and {job for _, job in won} <= jobs


def test_max_jobs_admits_until_slots_or_resources_run_out(tmp_path):
    queue = sized_queue(tmp_path, gpu=Resources(cpu=4, memory_mb=8192, gpu=1),
                        cpu=Resources(cpu=2, memory_mb=4096), memory=Resources(cpu=1, memory_mb=8192))
    gpu, second_gpu, *cpu = [add(queue, name) for name in ('gpu', 'gpu', 'cpu', 'cpu', 'cpu')]
    assert take(queue, 'one-slot') == gpu
    assert take(queue, 'one-slot') is None
    assert take(queue, 'wide', max_jobs=3) == second_gpu
    assert take(queue, 'wide', max_jobs=3) == cpu[0]
    assert take(queue, 'wide', max_jobs=3) == cpu[1]
    assert take(queue, 'wide', max_jobs=3) is None  # Three slots used.
    assert take(queue, 'wide', max_jobs=4) is None  # A slot is free, but all 8 CPUs are taken.
    memory = add(queue, 'memory')
    assert take(queue, 'low-memory', 2, Resources(cpu=8, memory_mb=8192)) == cpu[2]
    assert take(queue, 'low-memory', 2, Resources(cpu=8, memory_mb=8192)) is None
    assert take(queue, 'spare') == memory


def test_waiting_gpu_job_lets_cpu_work_through_but_is_not_starved(tmp_path):
    queue = sized_queue(tmp_path, gpu=Resources(cpu=4, memory_mb=1024, gpu=1), cpu=Resources(cpu=2, memory_mb=1024))
    add(queue, 'gpu')
    running = queue.claim('pc', list(queue.registry.jobs), GPU_PC, 8)
    waiting = add(queue, 'gpu')
    small = [add(queue, 'cpu') for _ in range(3)]
    # The waiting GPU job reserves the last 4 CPUs of 8, so nothing may overtake it here.
    assert take(queue, 'pc', 8) is None
    # With 12 CPUs, 4 remain beside the reservation: two small jobs overlap the render.
    roomy = Resources(cpu=12, memory_mb=16384, gpu=1)
    assert [take(queue, 'pc', 8, roomy) for _ in range(3)] == [*small[:2], None]
    queue.finish(running['id'], running['claim'], {'text': 'GPU'})
    assert take(queue, 'pc', 8, roomy) == waiting


def forget_claimed_resources(queue):
    """Make running jobs look claimed by a release that did not record their resources."""
    with queue.transaction() as db:
        db.execute('UPDATE jobs SET claimed_resources=NULL')


def redeclare(queue, name, resources):
    queue.registry.jobs[f'alpha.{name}@1'] = Job('alpha.' + name, 1, uppercase, Input, Output, resources=resources, max_attempts=2)


def test_retired_running_type_blocks_overlap_until_its_lease_expires(tmp_path):
    now = [1000.0]
    queue = sized_queue(tmp_path, now, cpu=Resources(), old=Resources())
    add(queue, 'old')
    take(queue, 'pc', 4)
    forget_claimed_resources(queue)
    del queue.registry.jobs['alpha.old@1']
    cpu = add(queue, 'cpu')
    assert take(queue, 'pc', 4) is None
    assert queue.summary()['available_capacity']['slots'] == 0
    now[0] += 120
    assert take(queue, 'pc', 4) == cpu


def test_idle_worker_registers_then_ages_offline(queue):
    now = [1000.0]
    queue.clock = lambda: now[0]
    with TestClient(create_app(queue, {'alpha': 'producer'}, 'worker')) as client:
        def status():
            return client.get('/compute/status', headers={'Authorization': 'Bearer producer'}).json()
        assert status()['online_workers'] == 0
        body = {'worker': 'idle-pc', 'types': ['alpha.uppercase@1'], 'capacity': GPU_PC.model_dump()}
        headers = {'Authorization': 'Bearer worker'}
        # Workers from before max_jobs existed omit it and keep one slot.
        assert client.post('/compute/worker/claim', json=body, headers=headers).json() is None
        assert client.post('/compute/worker/claim', json={**body, 'max_jobs': 0}, headers=headers).status_code == 422
        now[0] += 120
        fleet = status()
        assert fleet['workers'] == [{
            'worker': 'idle-pc', 'last_seen': 1000.0, 'last_seen_seconds_ago': 120.0, 'online': True,
            'capacity': GPU_PC.model_dump(), 'types': ['alpha.uppercase@1'], 'max_jobs': 1,
            'running': 0, 'succeeded': 0, 'failed': 0, 'running_jobs': 0,
            'busy_cpu': 0, 'busy_memory_mb': 0, 'busy_gpu': 0, 'free_cpu': 8, 'free_memory_mb': 16384}]
        assert fleet['online_workers'] == 1
        assert fleet['available_capacity'] == {'slots': 1, **GPU_PC.model_dump()}
        now[0] += 1
        fleet = status()
        assert fleet['workers'][0]['online'] is False
        assert fleet['online_workers'] == 0
        assert fleet['available_capacity'] == {'slots': 0, 'cpu': 0, 'memory_mb': 0, 'gpu': 0}
        client.post('/compute/worker/claim', json=body, headers=headers)
        assert status()['online_workers'] == 1


def test_heartbeat_and_finish_keep_a_busy_worker_online(tmp_path):
    now = [1000.0]
    queue = sized_queue(tmp_path, now, gpu=Resources(cpu=4, memory_mb=8192, gpu=1))
    add(queue, 'gpu')
    job = queue.claim('busy', ['alpha.gpu@1'], GPU_PC, 2)
    queue.claim('idle', ['alpha.gpu@1'], Resources(cpu=2, memory_mb=1024))
    now[0] += 100
    queue.heartbeat(job['id'], job['claim'], {})
    now[0] += 100
    fleet = queue.summary()
    assert [(w['worker'], w['online'], w['running']) for w in fleet['workers']] == [('busy', True, 1), ('idle', False, 0)]
    assert fleet['available_capacity'] == {'slots': 1, 'cpu': 4, 'memory_mb': 8192, 'gpu': 0}
    queue.finish(job['id'], job['claim'], {'text': 'GPU'})
    now[0] += 120
    fleet = queue.summary()
    assert fleet['workers'][0]['online'] and fleet['workers'][0]['succeeded'] == 1


def test_existing_database_gains_worker_registration(queue):
    queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})
    job = claim(queue)
    with queue.transaction() as db:
        db.execute('DROP TABLE workers')
    reopened = Queue(queue.path, queue.registry)
    fleet = reopened.summary()
    assert fleet['workers'][0]['running'] == 1 and fleet['workers'][0]['capacity'] is None
    assert reopened.heartbeat(job['id'], job['claim'], {}) == {'ok': True}
    reopened.finish(job['id'], job['claim'], {'text': 'HI'})
    claim(reopened)
    assert reopened.summary()['workers'][0]['capacity'] == {'cpu': 4, 'memory_mb': 8192, 'gpu': 1}


def finish_one(queue, dedup=None):
    identifier = queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'}, dedup)['id']
    job = claim(queue)
    assert job['id'] == identifier
    queue.finish(identifier, job['claim'], {'text': 'HI'})
    return identifier


def job_ids(queue):
    with queue.transaction() as db:
        return {row['id'] for row in db.execute('SELECT id FROM jobs')}


def test_prune_keeps_recent_unfinished_and_newest_rows(queue):
    now = [1000.0]
    queue.clock = lambda: now[0]
    finished = []
    for _ in range(4):
        finished.append(finish_one(queue))
        now[0] += 10
    running = queue.submit('alpha', 'alpha.uppercase@1', {'text': 'running'})['id']
    assert claim(queue)['id'] == running
    queued = queue.submit('alpha', 'alpha.uppercase@1', {'text': 'queued'})['id']
    now[0] += 5000
    assert queue.prune_terminal(10_000, keep_recent=0) == 0
    assert queue.prune_terminal(1000, keep_recent=2) == 2
    assert job_ids(queue) == {*finished[2:], running, queued}
    assert queue.prune_terminal(1000, keep_recent=0) == 2
    assert job_ids(queue) == {running, queued}
    for limits in ((-1, 0), (1, -1), (float('nan'), 0)):
        with pytest.raises(ValueError):
            queue.prune_terminal(*limits)


def test_prune_ages_jobs_from_completion_not_submission(queue):
    now = [1000.0]
    queue.clock = lambda: now[0]
    queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})
    now[0] += 40 * 86400
    job = claim(queue)
    queue.finish(job['id'], job['claim'], {'text': 'HI'})
    assert queue.prune_terminal(30 * 86400, keep_recent=0) == 0


def test_automatic_prune_is_throttled_and_never_blocks_work(queue, monkeypatch):
    import sqlite3
    now = [1000.0]
    queue.clock = lambda: now[0]
    calls = []
    def prune(*args, **kwargs):
        calls.append(now[0])
        raise sqlite3.OperationalError('database is locked')
    monkeypatch.setattr(queue, 'prune_terminal', prune)
    finish_one(queue)
    now[0] += 3599
    finish_one(queue)
    assert calls == [1000.0]
    now[0] += 1
    finish_one(queue)
    assert calls == [1000.0, 4600.0]


def test_automatic_prune_applies_retention_to_jobs_and_workers(queue):
    now = [1000.0]
    queue.clock = lambda: now[0]
    first = finish_one(queue, 'request')
    queue.claim('retired-pc', [], Resources())
    now[0] += 31 * 86400
    # The newest finished rows survive whatever their age, so this key still replays.
    assert queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'}, 'request')['id'] == first
    for _ in range(200):
        finish_one(queue)
    now[0] += 3600
    claim(queue)
    assert first not in job_ids(queue) and len(job_ids(queue)) == 200
    assert [worker['worker'] for worker in queue.summary()['workers']] == ['pc']


def make_attempts(root, ages):
    paths = []
    for index, age in enumerate(ages):
        path = root / 'jobs' / f'{index:032x}' / f'{index:032x}'
        path.mkdir(parents=True)
        (path / 'worker.log').write_text('log')
        os.utime(path, (time.time() - age, time.time() - age))
        paths.append(path)
    return paths


def test_attempt_pruning_keeps_newest_recent_and_active(queue, tmp_path):
    source = Source(tmp_path, LocalControl(queue), MODULES, Resources())
    active, oldest, old, kept_newest, recent = paths = make_attempts(tmp_path, [900, 800, 700, 600, 10])
    unrelated = tmp_path / 'remote' / 'cache'
    unrelated.mkdir(parents=True)
    os.utime(unrelated, (0, 0))
    source.active.add(active)
    source.prune_attempts(100, keep_recent=2)
    assert [path.exists() for path in paths] == [True, False, False, True, True]
    assert not oldest.parent.exists() and not old.parent.exists()
    source.prune_attempts(100, keep_recent=0)
    assert not kept_newest.exists() and recent.exists() and active.exists() and unrelated.exists()


def test_running_attempt_survives_pruning_and_claims_prune_hourly(queue, tmp_path, monkeypatch):
    from compute import worker
    source = Source(tmp_path, LocalControl(queue), MODULES, Resources())
    existed = []
    def handler(command, *_args, **_kwargs):
        directory = tmp_path.joinpath(command[-1])
        os.utime(directory, (0, 0))
        source.prune_attempts(1, keep_recent=0)
        existed.append(directory.exists())
        (directory / 'result.json').write_text('{"text": "HI"}')
    monkeypatch.setattr(worker, 'run_process', handler)
    queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})
    source.run(source.claim())
    assert existed == [True] and source.active == set()
    stale = make_attempts(tmp_path, [8 * 86400] * 51)
    source.claim()
    assert all(path.exists() for path in stale)  # Already pruned within the hour.
    source.next_prune = 0
    source.claim()
    # 50 newest stay: the attempt that just finished and 49 of the stale ones.
    assert sum(path.exists() for path in stale) == 49


def test_runner_slots_overlap_jobs_and_drain_before_pausing(tmp_path):
    stop = threading.Event()
    overlap = threading.Barrier(2, timeout=5)
    states, finished = [], []
    class Source:
        jobs = ['one', 'two']
        def claim(self):
            return {'id': self.jobs.pop(0)} if self.jobs else None
        def run(self, job):
            overlap.wait()  # Passes only while both jobs are running.
            (tmp_path / 'update-requested').touch()
            time.sleep(0.2)
            states.append(json.loads((tmp_path / 'status.json').read_text())['state'])
            finished.append(job['id'])
    def stop_once_paused():
        while json.loads((tmp_path / 'status.json').read_text())['state'] != 'paused':
            time.sleep(0.01)
        states.append(sorted(finished))
        stop.set()
    (tmp_path / 'status.json').write_text('{"state": "starting"}')
    watcher = threading.Thread(target=stop_once_paused, daemon=True)
    watcher.start()
    serve(tmp_path, [Source()], stop, slots=2)
    watcher.join(5)
    assert states == ['rendering', 'rendering', ['one', 'two']]


def test_worker_with_two_slots_runs_real_handlers(queue, tmp_path):
    jobs = [queue.submit('alpha', 'alpha.uppercase@1', {'text': text})['id'] for text in ('a', 'b', 'c')]
    source = Source(tmp_path, LocalControl(queue), MODULES, Resources(cpu=2, memory_mb=1024), 'wide', max_jobs=2)
    stop = threading.Event()
    def watch():
        while any(queue.status('alpha', job)['state'] in ('queued', 'running') for job in jobs):
            time.sleep(0.05)
        stop.set()
    threading.Thread(target=watch, daemon=True).start()
    serve(tmp_path, [source], stop, slots=2)
    assert [queue.status('alpha', job)['result'] for job in jobs] == [{'text': 'A'}, {'text': 'B'}, {'text': 'C'}]


def test_runner_surfaces_failures_from_concurrent_jobs(tmp_path):
    class Broken:
        def claim(self):
            return {'id': 'broken'}
        def run(self, job):
            raise OSError('disk full')
    with pytest.raises(OSError, match='disk full'):
        serve(tmp_path, [Broken()], threading.Event(), slots=2)


def test_worker_limits_come_from_validated_environment(monkeypatch):
    from compute.jobs import retention_seconds
    assert configured_max_jobs() == 1
    monkeypatch.setenv('CC_WORKER_MAX_CONCURRENT', '4')
    assert configured_max_jobs() == 4
    monkeypatch.setenv('CC_WORKER_MAX_CONCURRENT', '0')
    with pytest.raises(ValueError):
        configured_max_jobs()
    assert retention_seconds('CC_TEST_DAYS', 7) == 7 * 86400
    for value in ('0', '-1', 'nan', 'inf', '-inf', '1e308'):  # 1e308 days overflows to infinity.
        monkeypatch.setenv('CC_TEST_DAYS', value)
        with pytest.raises(ValueError):
            retention_seconds('CC_TEST_DAYS', 7)


def test_running_jobs_keep_their_claimed_resources_across_deploys(tmp_path):
    queue = sized_queue(tmp_path, job=Resources(cpu=6), small=Resources(cpu=4))
    first = add(queue, 'job')
    running = queue.claim('pc', list(queue.registry.jobs), GPU_PC, 4)
    assert running['resources'] == Resources(cpu=6).model_dump()
    assert 'claimed_resources' not in running and 'claimed_resources' not in queue.status('alpha', first)
    small = add(queue, 'small')
    # A deploy that shrinks, grows or retires the declaration does not change what is running.
    for resources in (Resources(cpu=1), Resources(cpu=8), None):
        if resources:
            redeclare(queue, 'job', resources)
        else:
            del queue.registry.jobs['alpha.job@1']
        queue = Queue(queue.path, queue.registry)
        assert queue.summary()['available_capacity']['cpu'] == 2
        assert take(queue, 'pc', 4) is None
    redeclare(queue, 'job', Resources(cpu=1))
    queue.finish(running['id'], running['claim'], {'text': 'JOB'})
    assert take(queue, 'pc', 4) == small


def test_requeued_job_is_accounted_with_its_new_declaration(tmp_path):
    now = [1000.0]
    queue = sized_queue(tmp_path, now, job=Resources(cpu=6))
    identifier = add(queue, 'job')
    def recorded():
        with queue.transaction() as db:
            value = db.execute('SELECT claimed_resources FROM jobs WHERE id=?', (identifier,)).fetchone()[0]
            return value and json.loads(value)['cpu']
    take(queue, 'pc')
    assert recorded() == 6
    redeclare(queue, 'job', Resources(cpu=2))
    now[0] += 120
    assert queue.status('alpha', identifier)['state'] == 'queued' and recorded() is None
    job = queue.claim('pc', list(queue.registry.jobs), GPU_PC, 4)
    assert recorded() == 2 and queue.summary()['available_capacity']['cpu'] == 6
    queue.finish(identifier, job['claim'], error='failed')
    assert recorded() is None


def test_existing_database_gains_claimed_resources(tmp_path):
    queue = sized_queue(tmp_path, job=Resources(cpu=6), small=Resources(cpu=4))
    add(queue, 'job')
    take(queue, 'pc', 4)
    with queue.transaction() as db:
        db.execute('ALTER TABLE jobs DROP COLUMN claimed_resources')
    for _ in range(2):  # The second open finds the column already there.
        queue = Queue(queue.path, queue.registry)
    # The job claimed before the upgrade is accounted from its declaration.
    assert queue.summary()['available_capacity']['cpu'] == 2
    add(queue, 'small')
    assert take(queue, 'pc', 4) is None


def test_claim_streams_only_candidate_ids_and_types(tmp_path, monkeypatch):
    import sqlite3
    queue = sized_queue(tmp_path, gpu=Resources(gpu=1), cpu=Resources())
    blocked = [add(queue, 'gpu') for _ in range(3)]
    jobs = [add(queue, 'cpu') for _ in range(50)]
    fetched, transaction = [], queue.transaction
    @contextmanager
    def recording(**kwargs):
        with transaction(**kwargs) as db:
            def record(cursor, values):
                row = sqlite3.Row(cursor, values)
                if 'type' in row.keys():
                    fetched.append(row.keys())
                return row
            db.row_factory = record
            yield db
    monkeypatch.setattr(queue, 'transaction', recording)
    job = queue.claim('pc', list(queue.registry.jobs), Resources(cpu=4, memory_mb=8192))
    assert job['id'] == jobs[0] and job['payload'] == {'text': 'cpu'}
    # Reading stops at the first admissible job, and only that job is read in full.
    assert fetched[:-1] == [['id', 'type']] * (len(blocked) + 1)
    assert 'payload' in fetched[-1]


class FakeTime:
    """Stands in for a module's `time`, so waits are recorded instead of slept."""
    def __init__(self):
        self.now, self.sleeps = 1000.0, []

    def time(self):
        return self.now

    monotonic = time

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


@pytest.fixture
def publishing(queue, tmp_path, monkeypatch):
    """Run one job whose handler succeeds while `failures` decides each publication attempt.

    A failure is (exception or HTTP status, whether the server still committed the result).
    """
    from compute import worker
    clock = FakeTime()
    queue.clock = clock.time
    monkeypatch.setattr(worker, 'time', clock)
    server = TestClient(create_app(queue, {'alpha': 'secret-producer'}, 'secret-worker'))
    def run(failures, handler=lambda heartbeat: None):
        failures, sent = iter(failures), []
        def forward(request):
            def respond():
                return server.request(request.method, request.url.path, content=request.content, headers=dict(request.headers))
            if not request.url.path.endswith('/finish'):
                return respond()
            sent.append(json.loads(request.content))
            failure, committed = next(failures, (None, True))
            response = respond() if committed else None
            if isinstance(failure, Exception):
                raise failure
            return httpx.Response(failure, json={}) if failure else response
        def process(command, log, timeout, heartbeat, **_kwargs):
            handler(heartbeat)
            tmp_path.joinpath(command[-1], 'result.json').write_text('{"text": "HI"}')
        monkeypatch.setattr(worker, 'run_process', process)
        client = Client('http://127.0.0.1:8011', 'secret-worker', httpx.MockTransport(forward))
        identifier = queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})['id']
        source = Source(tmp_path, client, MODULES, Resources())
        source.run(source.claim())
        assert all(body == sent[0] and body['result'] == {'text': 'HI'} and 'error' not in body for body in sent)
        return SimpleNamespace(id=identifier, sent=sent, sleeps=clock.sleeps, clock=clock)
    return run


def test_transient_publication_failures_never_requeue_a_finished_job(queue, publishing):
    run = publishing([
        (httpx.ConnectError('offline'), False),
        (503, False),
        (httpx.ReadTimeout('response lost'), True),  # Committed, so the next attempt is a replay.
        (502, True),
    ])
    job = queue.status('alpha', run.id)
    assert (job['state'], job['attempts'], job['result'], job['error']) == ('succeeded', 1, {'text': 'HI'}, None)
    assert len(run.sent) == 5 and run.sleeps == [1, 2, 4, 8]


def test_publication_gives_up_without_reporting_a_job_error(queue, publishing, capsys):
    run = publishing([(httpx.ConnectError('http://private.example/?token=secret'), False)] * 9)
    assert len(run.sent) == 5 and run.sleeps == [1, 2, 4, 8]
    # The attempt stays claimed until its lease expires, rather than failing or requeuing now.
    job = queue.status('alpha', run.id)
    assert (job['state'], job['error']) == ('running', None)
    assert capsys.readouterr().err == f'Could not publish the result of job {run.id}: ConnectError\n'
    run.clock.now += 120
    assert queue.status('alpha', run.id)['state'] == 'queued'


@pytest.mark.parametrize('status', [401, 409, 422])
def test_rejected_publication_is_not_retried_or_reported_as_an_error(queue, publishing, capsys, status):
    run = publishing([(status, False)])
    assert len(run.sent) == 1 and run.sleeps == []
    assert queue.status('alpha', run.id)['state'] == 'running'
    assert capsys.readouterr().err.endswith(f': HTTPStatusError {status}\n')


def test_publication_retries_stop_when_the_lease_would_end(queue, publishing):
    def slow_handler(heartbeat):
        clock = queue.clock.__self__
        clock.now += 100
        heartbeat()  # Renews the 120-second lease.
        clock.now += 114
    run = publishing([(503, False)] * 9, slow_handler)
    # Six seconds remain: waits of 1 and 2 fit, and another 4 would outlast the lease.
    assert len(run.sent) == 3 and run.sleeps == [1, 2]


def test_heartbeat_failure_after_handler_exit_does_not_discard_its_success(tmp_path, monkeypatch):
    import subprocess
    import sys
    from compute import process
    exited, failed = threading.Event(), threading.Event()
    class Exited(subprocess.Popen):
        def wait(self, timeout=None):
            code = super().wait(10)
            exited.set()
            failed.wait(5)
            time.sleep(0.05)  # Let the supervisor's thread record the failure.
            return code
    def heartbeat():
        exited.wait(10)
        failed.set()
        raise ConnectionError('control plane offline')
    monkeypatch.setattr(process.subprocess, 'Popen', Exited)
    with (tmp_path / 'worker.log').open('wb') as log:
        process.run([sys.executable, '-c', ''], log, 30, heartbeat, interval=0.01)
    assert failed.is_set()


def test_claim_failures_are_logged_sanitized_and_rate_limited(tmp_path, monkeypatch, capsys):
    from compute import runner
    clock = FakeTime()
    monkeypatch.setattr(runner, 'time', clock)
    url = 'https://private.example/claim?token=secret'
    class Source:
        def __init__(self, error):
            self.error = error
        def claim(self):
            raise self.error
    unavailable = httpx.HTTPStatusError(url, request=httpx.Request('POST', url), response=httpx.Response(503))
    class Stop:
        waits = 0
        def is_set(self):
            return self.waits == 13
        def wait(self, seconds):
            assert json.loads((tmp_path / 'status.json').read_text())['state'] == 'offline'
            self.waits += 1
            clock.now += seconds
    serve(tmp_path, [Source(httpx.ConnectError(url)), Source(unavailable)], Stop())
    # Thirteen polls five seconds apart: one line per source at 0 seconds and again at 60.
    assert capsys.readouterr().err.splitlines() == [
        f'Claim failed for source 1 of 2 ({__name__}): ConnectError',
        f'Claim failed for source 2 of 2 ({__name__}): HTTPStatusError 503',
    ] * 2


def test_handler_gets_its_cpu_budget_and_lower_priority(queue, tmp_path, monkeypatch):
    from compute.process import NICE_INCREMENT, THREAD_VARIABLES
    monkeypatch.setenv('OMP_NUM_THREADS', '64')  # The worker's own setting is not the job's budget.
    job = queue.submit('alpha', 'alpha.environment@1', {'text': ''})
    source = Source(tmp_path, LocalControl(queue), MODULES, Resources(cpu=8))
    source.run(source.claim())
    seen = json.loads(queue.status('alpha', job['id'])['result']['text'])
    nice = seen.pop('nice')
    assert seen == dict.fromkeys(THREAD_VARIABLES, '3')
    assert os.environ['OMP_NUM_THREADS'] == '64'
    inherited = os.nice(0)
    if inherited + NICE_INCREMENT < 19:  # Beyond this the kernel clamps the value.
        assert nice == inherited + NICE_INCREMENT


def test_handler_threads_use_the_claimed_resources(queue, tmp_path, monkeypatch):
    from compute import worker
    seen = []
    def process(command, *_args, env, **_kwargs):
        seen.append(env['CC_JOB_CPU'])
        tmp_path.joinpath(command[-1], 'result.json').write_text('{"text": "HI"}')
    monkeypatch.setattr(worker, 'run_process', process)
    queue.submit('alpha', 'alpha.uppercase@1', {'text': 'hi'})
    source = Source(tmp_path, LocalControl(queue), MODULES, Resources())
    job = source.claim()
    source.capacity = Resources(cpu=8)
    source.run({**job, 'resources': {**job['resources'], 'cpu': 5}})  # The API declares more than this worker's copy.
    assert seen == ['5']


@pytest.mark.parametrize('cpu,expected', [(0, '1'), (-2, '1'), (1, '1'), (6, '6')])
def test_job_environment_keeps_the_base_and_clamps_threads(cpu, expected):
    from compute.process import THREAD_VARIABLES, job_environment
    base = {'PATH': '/bin'}
    assert job_environment(base, cpu) == {'PATH': '/bin', **dict.fromkeys(THREAD_VARIABLES, expected)}
    assert base == {'PATH': '/bin'}


@pytest.mark.parametrize('failure', [PermissionError('EPERM'), OSError('unsupported'), None])
def test_handler_runs_when_priority_cannot_be_lowered(tmp_path, monkeypatch, failure):
    from compute import execute, process
    if failure is None:
        monkeypatch.delattr(process.os, 'nice')
    else:
        def refuse(_increment):
            raise failure
        monkeypatch.setattr(process.os, 'nice', refuse)
    (tmp_path / 'request.json').write_text(json.dumps(
        {'modules': MODULES, 'type': 'alpha.uppercase@1', 'payload': {'text': 'hi'}}))
    monkeypatch.setattr(execute.sys, 'argv', ['execute', str(tmp_path)])
    execute.main()
    assert json.loads((tmp_path / 'result.json').read_text()) == {'text': 'HI'}


def worker_entry(fleet, name):
    return next(worker for worker in fleet['workers'] if worker['worker'] == name)


def utilization(worker):
    return {key: worker[key] for key in (
        'running_jobs', 'busy_cpu', 'busy_memory_mb', 'busy_gpu', 'free_cpu', 'free_memory_mb')}


def test_status_reports_busy_and_free_capacity_across_workers(tmp_path):
    now = [1000.0]
    queue = sized_queue(tmp_path, now, gpu=Resources(cpu=4, memory_mb=8192, gpu=1), cpu=Resources(cpu=2, memory_mb=1024))
    small = Resources(cpu=2, memory_mb=2048)
    for name in ('gpu', 'cpu', 'cpu', 'cpu'):
        add(queue, name)
        now[0] += 1  # Jobs created at the same instant are claimed in random ID order.
    assert take(queue, 'wide', 3) and take(queue, 'wide', 3)
    assert take(queue, 'small', 1, small)
    take(queue, 'idle', 1, Resources(cpu=1, memory_mb=512))
    # The claimed resources count, whatever the declaration says after a deploy.
    redeclare(queue, 'gpu', Resources(cpu=1))
    with TestClient(create_app(queue, {'alpha': 'producer'}, 'worker')) as client:
        fleet = client.get('/compute/status', headers={'Authorization': 'Bearer producer'}).json()
    assert utilization(worker_entry(fleet, 'wide')) == {
        'running_jobs': 2, 'busy_cpu': 6, 'busy_memory_mb': 9216, 'busy_gpu': 1, 'free_cpu': 2, 'free_memory_mb': 7168}
    assert utilization(worker_entry(fleet, 'small')) == {
        'running_jobs': 1, 'busy_cpu': 2, 'busy_memory_mb': 1024, 'busy_gpu': 0, 'free_cpu': 0, 'free_memory_mb': 1024}
    assert utilization(worker_entry(fleet, 'idle')) == {
        'running_jobs': 0, 'busy_cpu': 0, 'busy_memory_mb': 0, 'busy_gpu': 0, 'free_cpu': 1, 'free_memory_mb': 512}
    assert fleet['total_capacity'] == {'cpu': 11, 'memory_mb': 18944, 'gpu': 1}
    assert fleet['busy_capacity'] == {'cpu': 8, 'memory_mb': 10240, 'gpu': 1}
    assert fleet['queued_by_type'] == {'alpha.cpu@1': 1}
    # Only `wide` stays online, so the others leave the fleet totals.
    with queue.transaction() as db:
        db.execute("UPDATE jobs SET lease=9999 WHERE state='running'")
        now[0] += 121
        queue.seen(db, 'wide')
    fleet = queue.summary()
    assert fleet['total_capacity'] == GPU_PC.model_dump()
    assert fleet['busy_capacity'] == {'cpu': 6, 'memory_mb': 9216, 'gpu': 1}
    assert worker_entry(fleet, 'small')['busy_cpu'] == 2


def test_status_accounts_for_jobs_without_recorded_resources(tmp_path):
    queue = sized_queue(tmp_path, job=Resources(cpu=3, memory_mb=1000))
    add(queue, 'job')
    take(queue, 'pc', 4)
    forget_claimed_resources(queue)
    fleet = queue.summary()
    assert utilization(worker_entry(fleet, 'pc')) == {
        'running_jobs': 1, 'busy_cpu': 3, 'busy_memory_mb': 1000, 'busy_gpu': 0, 'free_cpu': 5, 'free_memory_mb': 15384}
    # Its declaration is gone too, so its use is unknown and nothing is promised as free.
    del queue.registry.jobs['alpha.job@1']
    fleet = queue.summary()
    assert utilization(worker_entry(fleet, 'pc')) == {
        'running_jobs': 1, 'busy_cpu': 0, 'busy_memory_mb': 0, 'busy_gpu': 0, 'free_cpu': 0, 'free_memory_mb': 0}
    # A worker known only from job history has no advertised capacity.
    with queue.transaction() as db:
        db.execute('DELETE FROM workers')
    pc = worker_entry(queue.summary(), 'pc')
    assert (pc['running_jobs'], pc['free_cpu'], pc['free_memory_mb']) == (1, None, None)


def test_status_reports_queue_mix_age_and_stalls(tmp_path):
    now = [1000.0]
    queue = sized_queue(tmp_path, now, gpu=Resources(gpu=1), cpu=Resources())
    def queue_state():
        fleet = queue.summary()
        assert fleet['oldest_queued_age_s'] == fleet['oldest_queued_seconds']
        return fleet['queued_by_type'], fleet['oldest_queued_age_s'], fleet['stalled']
    assert queue_state() == ({}, None, False)  # No workers, but nothing is waiting for one.
    add(queue, 'gpu')
    assert queue_state() == ({'alpha.gpu@1': 1}, 0.0, True)  # Nobody is online to take it.
    cpu_only = Resources(cpu=4, memory_mb=8192)
    assert take(queue, 'pc', 1, cpu_only) is None
    assert queue_state() == ({'alpha.gpu@1': 1}, 0.0, False)
    now[0] += 600
    add(queue, 'cpu')
    add(queue, 'cpu')
    running = queue.claim('pc', ['alpha.cpu@1'], cpu_only)
    assert queue_state() == ({'alpha.cpu@1': 1, 'alpha.gpu@1': 1}, 600.0, False)
    now[0] += 1
    # A worker is online, but the oldest job has waited too long for a GPU.
    assert queue_state() == ({'alpha.cpu@1': 1, 'alpha.gpu@1': 1}, 601.0, True)
    assert take(queue, 'gpu-pc') is not None
    assert queue_state() == ({'alpha.cpu@1': 1}, 1.0, False)
    queue.finish(running['id'], running['claim'], {'text': 'CPU'})
    assert take(queue, 'pc', 1, cpu_only) is not None
    assert queue_state() == ({}, None, False)
