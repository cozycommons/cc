"""One lock-guarded runner per root, rotating sources after every job."""
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import fcntl
from functools import lru_cache
import json
import os
from pathlib import Path
import sys
import time
from uuid import uuid4


CLAIM_FAILURE_LOG_SECONDS = 60


def failure_category(exc):
    """Name a failure without its message, which can carry URLs or credentials."""
    status = getattr(getattr(exc, 'response', None), 'status_code', None)
    return f'{type(exc).__name__} {status}' if isinstance(status, int) else type(exc).__name__


def replace_file(path, text, prefix):
    temporary = path.with_name(prefix + uuid4().hex)
    try:
        temporary.write_text(text)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


@lru_cache(maxsize=None)
def warn_health_file(category):
    """Report each kind of failure once, not on every poll."""
    print(f'Could not update CC_WORKER_HEALTH_FILE: {category}', file=sys.stderr, flush=True)


def touch_health():
    """Refresh the liveness file read by `compute.healthcheck`, if one is configured."""
    path = os.environ.get('CC_WORKER_HEALTH_FILE', '').strip()
    if not path:
        return
    try:
        # Replacing the file never writes through a symlink planted at its path.
        replace_file(Path(path), f'{os.getpid()}\n', '.alive-')
    except (OSError, ValueError) as exc:  # ValueError: the path has no file name.
        warn_health_file(failure_category(exc))


def write_status(root, state, job=None):
    touch_health()
    value = {'state': state, 'pid': os.getpid(), 'updated_at': time.time(), 'job': job}
    replace_file(root / 'status.json', json.dumps(value), '.status-')


def serve(root, sources, stop, slots=1):
    """Run claimed jobs until stopped. With one slot, jobs run on the calling thread."""
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root / 'worker.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('Another worker owns this compute root') from None
        write_status(root, 'idle')
        cursor = 0
        active = set()
        next_failure_log = {}  # Source index to the earliest time of its next claim failure line.
        # Leaving the pool drains running jobs before the root's lock is released.
        with ThreadPoolExecutor(max_workers=slots) as pool:
            while not stop.is_set():
                touch_health()
                for finished in [future for future in active if future.done()]:
                    active.remove(finished)
                    finished.result()
                if (root / 'update-requested').exists():
                    if active:
                        wait(active, timeout=1, return_when=FIRST_COMPLETED)
                    else:
                        write_status(root, 'paused')
                        stop.wait(1)
                    continue
                if len(active) >= slots:
                    wait(active, timeout=1, return_when=FIRST_COMPLETED)
                    continue
                offline = False
                for offset in range(len(sources)):
                    index = (cursor + offset) % len(sources)
                    source = sources[index]
                    try:
                        job = source.claim()
                    except Exception as exc:
                        offline = True
                        now = time.monotonic()
                        if now >= next_failure_log.get(index, now):
                            next_failure_log[index] = now + CLAIM_FAILURE_LOG_SECONDS
                            print(f'Claim failed for source {index + 1} of {len(sources)} '
                                  f'({type(source).__module__}): {failure_category(exc)}', file=sys.stderr, flush=True)
                        continue
                    if job is None:
                        continue
                    write_status(root, 'rendering', job['id'])
                    if slots == 1:
                        source.run(job)
                    else:
                        active.add(pool.submit(source.run, job))
                    cursor = (index + 1) % len(sources)
                    break
                else:
                    if active:
                        wait(active, timeout=5, return_when=FIRST_COMPLETED)
                    else:
                        write_status(root, 'offline' if offline else 'idle')
                        stop.wait(5)
        for finished in active:
            finished.result()
        write_status(root, 'stopped')
