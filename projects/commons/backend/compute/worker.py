"""Poll shared jobs and execute installed declarations in bounded subprocesses."""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sys
import threading
import time

import httpx

from .client import Client
from .jobs import LEASE_SECONDS, MAX_JOBS, Registry, Resources, retention_seconds
from .runner import failure_category, serve, write_status
from .process import job_environment, run as run_process


HEARTBEAT_SECONDS = 15
PRUNE_INTERVAL_SECONDS = 3600
PUBLISH_RETRY_SECONDS = (1, 2, 4, 8)  # Waits between attempts to publish a finished result.


def is_transient(exc):
    if isinstance(exc, httpx.HTTPStatusError):
        return exc.response.status_code >= 500
    return isinstance(exc, (httpx.TransportError, ConnectionError, TimeoutError))


class Source:
    def __init__(self, root, client, modules, capacity, worker=None, max_jobs=1, retention_seconds=7 * 86400):
        self.root, self.client, self.modules, self.capacity = Path(root), client, modules, capacity
        self.registry = Registry.load(modules)
        self.worker = worker or socket.gethostname()
        self.max_jobs, self.retention_seconds = max_jobs, retention_seconds
        self.active, self.lock, self.next_prune = set(), threading.Lock(), 0.0

    def prune_attempts(self, max_age_seconds, keep_recent=50):
        """Delete attempt directories past max_age_seconds, keeping the newest keep_recent.

        The runner holds the root's lock, so any attempt not active here has finished.
        """
        with self.lock:
            finished = [(path.stat().st_mtime, path) for path in (self.root / 'jobs').glob('*/*')
                        if path not in self.active and path.is_dir() and not path.is_symlink()]
        finished.sort(reverse=True)
        cutoff = time.time() - max_age_seconds
        for modified, path in finished[keep_recent:]:
            if modified >= cutoff:
                continue
            try:
                shutil.rmtree(path)
                with self.lock:  # run() creates attempts under this lock.
                    if not any(path.parent.iterdir()):
                        path.parent.rmdir()
            except OSError as exc:
                print(f'Could not remove finished attempt of job {path.parent.name}: {exc.strerror}', file=sys.stderr, flush=True)

    def maintain(self):
        now = time.time()
        if now < self.next_prune:
            return
        self.next_prune = now + PRUNE_INTERVAL_SECONDS
        try:
            self.prune_attempts(self.retention_seconds)
        except OSError as exc:
            print(f'Attempt cleanup postponed: {exc.strerror}', file=sys.stderr, flush=True)

    def claim(self):
        self.maintain()  # Before claiming, so slow cleanup never uses up a lease.
        return self.client.call('worker/claim', {'worker': self.worker, 'types': list(self.registry.jobs),
                                                'capacity': self.capacity.model_dump(),
                                                'max_jobs': self.max_jobs})

    def run(self, job):
        directory = self.root / 'jobs' / job['id'] / job['claim']
        with self.lock:
            directory.mkdir(parents=True, mode=0o700)
            self.active.add(directory)
        try:
            self.execute(job, directory)
        finally:
            with self.lock:
                self.active.discard(directory)

    def execute(self, job, directory):
        identity = {'job': job['id'], 'claim': job['claim']}
        started = time.monotonic()

        def renewed_lease():
            return min(time.monotonic() + LEASE_SECONDS, started + job['timeout_seconds'])

        lease = renewed_lease()
        try:
            spec = self.registry.get(job['type'])
            resources = Resources(**job['resources'])
            if not resources.fits(self.capacity) or not spec.resources.fits(self.capacity):
                raise ValueError('Job exceeds worker capacity')
            (directory / 'request.json').write_text(json.dumps({
                'modules': self.modules, 'type': job['type'], 'payload': job['payload']}))
            # Handlers run as trusted code, but do not inherit control-plane tokens.
            env = {key: value for key, value in os.environ.items()
                   if key not in ('CC_COMPUTE_WORKER_TOKEN', 'CC_COMPUTE_PROJECT_TOKENS', 'CROWDSET_WORKER_TOKEN')}
            with (directory / 'worker.log').open('wb') as log:
                def heartbeat():
                    nonlocal lease
                    write_status(self.root, 'rendering', job['id'])
                    renewed = renewed_lease()  # Measured before the call, so never later than the server's.
                    self.client.call('worker/heartbeat', {**identity, 'progress': {'stage': 'running'}})
                    lease = renewed
                run_process([sys.executable, '-m', 'compute.execute', str(directory)], log,
                            min(spec.timeout_seconds, job['timeout_seconds']), heartbeat,
                            env=job_environment(env, resources.cpu), interval=HEARTBEAT_SECONDS)
            result = json.loads((directory / 'result.json').read_text())
        except Exception as exc:
            try:
                self.client.call('worker/finish', {**identity, 'error': str(exc)[:1000]})
            except Exception:
                pass  # Expiry recovers the job if the server cannot be reached.
            return
        self.publish(identity, result, lease)

    def publish(self, identity, result, lease):
        """Send a finished result, retrying transient failures while the lease lasts.

        The server replays an identical result, so a lost response is safe to repeat.
        The job itself succeeded, so a failure here is never reported as a job error.
        """
        for delay in (*PUBLISH_RETRY_SECONDS, None):
            try:
                self.client.call('worker/finish', {**identity, 'result': result})
                return
            except Exception as exc:
                if delay is None or not is_transient(exc) or time.monotonic() + delay >= lease:
                    print(f"Could not publish the result of job {identity['job']}: {failure_category(exc)}",
                          file=sys.stderr, flush=True)
                    return
            time.sleep(delay)


def configured_max_jobs():
    value = int(os.environ.get('CC_WORKER_MAX_CONCURRENT', '1'))
    if not 1 <= value <= MAX_JOBS:
        raise ValueError(f'CC_WORKER_MAX_CONCURRENT must be between 1 and {MAX_JOBS}')
    return value


def configured_source(root, capacity=None, max_jobs=1):
    return Source(root, Client(os.environ['CC_COMPUTE_URL'], os.environ['CC_COMPUTE_WORKER_TOKEN']),
                  os.environ['CC_JOB_MODULES'].split(','), capacity or Resources.environment(),
                  max_jobs=max_jobs, retention_seconds=retention_seconds('CC_WORKER_ATTEMPT_RETENTION_DAYS', 7))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    max_jobs = configured_max_jobs()
    serve(args.root.resolve(), [configured_source(args.root.resolve(), max_jobs=max_jobs)], stop, slots=max_jobs)


if __name__ == '__main__':
    main()
