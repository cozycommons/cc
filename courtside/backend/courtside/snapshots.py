"""Heavy read routes: one computation per route at a time, the last body served while the next computes.

Phones poll every feed each minute and the touch pager mounts Home, Plan and League together. Before
this, every poll of /api/plan or /api/autopilot started its own multi-minute computation in the server
process; they piled up behind the GIL and SQLite's lock until simple reads took minutes (2026-11-15).

Contract: a route with a saved body answers at once with that body. A body older than its refresh
interval starts one background recompute; concurrent requests never start a second, and background
recomputes run one at a time per lane. The interval is the larger of MIN_INTERVAL and
INTERVAL_FACTOR times the last computation's duration. A newly finished capture can also
queue a rebuild without waiting for an open page or the interval. The first request after start reads the
body saved on disk by the previous process; with none, it computes while concurrent requests wait
for that same computation. A failed recompute keeps the old body.
Bodies are private (data dir, 0600) and never served outside their own route.
"""
import logging
import threading
import time
from pathlib import Path

MIN_INTERVAL = 60.0
# Background recomputes run one at a time per lane, so stale feeds refresh in turn instead of
# competing with request threads for the GIL and SQLite's lock. Display-only shadow feeds get their own
# lane (2026-11-23: after a deploy restart, /api/free-agent-form's add-path rerun held the single slot for
# 20+ minutes and the new week's matchup odds, already computed, never reached the page).
BACKGROUND = threading.Semaphore(1)
SHADOW = threading.Semaphore(1)
LIVE = threading.Semaphore(1)
PLAN = threading.Semaphore(1)
FIELD = threading.Semaphore(1)
REFRESH_LANES = {
    **dict.fromkeys(('/api/free-agent-form', '/api/eye-test', '/api/breakouts', '/api/backtest',
                     '/api/reliability', '/api/swings', '/api/autopilot'), SHADOW),
    **dict.fromkeys(('/api/radar', '/api/simulation'), LIVE),
    # The weekly optimizer must not delay already-captured roster and odds updates.
    '/api/plan': PLAN,
    '/api/field': FIELD,
}
INTERVAL_FACTOR = 3.0
log = logging.getLogger(__name__)


class Snapshots:
    def __init__(self, directory=None, clock=time.monotonic):
        # A path, or a callable returning one per call: the server follows COURTSIDE_DATA_DIR, and the
        # cache is keyed by it, so two data dirs (tests, sandboxes) never share a body.
        self.directory = directory
        self.clock = clock
        self.lock = threading.Lock()
        self.entries = {}  # (directory, route) -> (body, last_attempt, duration, publication)
        self.running = {}  # (directory, route) -> threading.Event set when that computation ends
        self.building = set()  # Queued work enters here when it acquires its lane.

    def _where(self):
        directory = self.directory() if callable(self.directory) else self.directory
        return Path(directory) if directory else None

    def _path(self, key):
        directory, route = key
        return directory / (route.strip('/').replace('/', '-') + '.json')

    def _load(self, key):
        """The previous process's body, due for a recompute at once."""
        if not key[0]:
            return None
        try:
            return self._path(key).read_bytes() or None
        except OSError:
            return None

    def _save(self, key, body):
        if not key[0]:
            return
        try:
            key[0].mkdir(mode=0o700, parents=True, exist_ok=True)
            temporary = self._path(key).with_suffix('.tmp')
            temporary.write_bytes(body)
            temporary.chmod(0o600)
            temporary.replace(self._path(key))
        except OSError:
            log.warning('snapshot not saved: %s', key[1], exc_info=True)

    def warm(self, routes, build):
        """Compute, one at a time in the background, each route with no saved body yet, so the first
        viewer after a fresh data dir does not wait minutes for eye-test or plan. Saved bodies are left
        for the first request to refresh as usual."""
        def run():
            for route in routes:
                key = (self._where(), route)
                if self._load(key) is not None:
                    continue
                with self.lock:
                    if key in self.entries or key in self.running:
                        continue
                    done = self.running[key] = threading.Event()
                try:
                    self._refresh(key, lambda r=route: build(r), done)
                except Exception:
                    log.exception('snapshot warm-up failed: %s', route)
        threading.Thread(target=run, name='snapshot-warm', daemon=True).start()

    def get(self, route, build):
        return self._get((self._where(), route), build)

    def progress(self, routes):
        directory = self._where()
        with self.lock:
            result = {}
            for route in routes:
                key = directory, route
                entry = self.entries.get(key)
                stage = 'building' if key in self.building else 'queued' if key in self.running else 'idle'
                result[route] = {'stage': stage, 'publication': entry[3] if entry else None}
            return result

    def _load_entry(self, key):
        if key not in self.entries:
            saved = self._load(key)
            if saved is not None:
                self.entries[key] = (saved, float('-inf'), 0.0, None)
        return self.entries.get(key)

    def _queue(self, key, build):
        done = self.running[key] = threading.Event()
        threading.Thread(target=self._refresh, args=(key, build, done),
                         name=f'snapshot{key[1]}', daemon=True).start()

    def refresh(self, route, build):
        """Queue a rebuild for newly saved inputs. A busy route can be retried by the caller."""
        key = self._where(), route
        with self.lock:
            if key in self.running:
                return False
            self._load_entry(key)
            self._queue(key, build)
            return True

    def _compute(self, key, build, done):
        started = self.clock()
        with self.lock:
            self.building.add(key)
        try:
            body = build()
            with self.lock:  # Before the event: a waiter wakes to this body.
                at = self.clock()
                previous = self.entries.get(key)
                publication = previous[3] if previous and previous[0] == body and previous[3] is not None else at
                self.entries[key] = (body, at, at - started, publication)
        except Exception:
            if key in self.entries:
                log.exception('snapshot refresh failed; keeping the last body: %s', key[1])
                with self.lock:  # Retry after a full interval, not on the next request.
                    old, _, duration, publication = self.entries[key]
                    self.entries[key] = (old, self.clock(), duration, publication)
                return
            raise
        else:
            self._save(key, body)
            return body
        finally:
            with self.lock:
                self.building.discard(key)
                self.running.pop(key, None)
            done.set()

    def _refresh(self, key, build, done):
        with REFRESH_LANES.get(key[1], BACKGROUND):
            self._compute(key, build, done)

    def _get(self, key, build):
        with self.lock:
            entry, running = self._load_entry(key), self.running.get(key)
            if entry is None and running is None:
                running = self.running[key] = threading.Event()
                first = True
            else:
                first = False
                if entry is not None and running is None:
                    body, at, duration, _ = entry
                    if self.clock() - at > max(MIN_INTERVAL, INTERVAL_FACTOR * duration):
                        self._queue(key, build)
                    return body
        if first:
            return self._compute(key, build, running)
        if entry is not None:
            return entry[0]
        running.wait()  # Another request is computing the first body; share it.
        with self.lock:
            entry = self.entries.get(key)
        return entry[0] if entry else self._get(key, build)
