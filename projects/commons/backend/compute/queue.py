"""Transactional multi-worker queue; safe across API processes sharing one local disk."""
from contextlib import contextmanager
import json
import logging
from pathlib import Path
import sqlite3
import time
from types import SimpleNamespace
from uuid import uuid4

from .jobs import LEASE_SECONDS, Resources

ONLINE_SECONDS = 120
STALLED_SECONDS = 600
PRUNE_INTERVAL_SECONDS = 3600
RESOURCE_KEYS = tuple(Resources.model_fields)
logger = logging.getLogger(__name__)


class Conflict(ValueError):
    pass


def encode(value):
    encoded = json.dumps(value, allow_nan=False, sort_keys=True, separators=(',', ':'))
    if len(encoded.encode()) > 256 * 1024:
        raise ValueError('Job metadata exceeds 256 KiB; use artifact references')
    return encoded


class Queue:
    def __init__(self, path, registry, clock=time.time, retention_seconds=30 * 86400):
        self.path, self.registry, self.clock = str(path), registry, clock
        self.retention_seconds, self.next_prune = retention_seconds, 0.0
        Path(path).parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        Path(path).touch(mode=0o600, exist_ok=True)
        # Closing the last connection checkpoints and deletes the WAL, which costs as much as the
        # rollback journal did. Keep one idle connection open so each commit only appends to it.
        self.keeper = self.connect(30, check_same_thread=False)
        self.enable_wal(self.keeper)
        with self.transaction() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY, project TEXT NOT NULL, type TEXT NOT NULL,
                dedup TEXT, payload TEXT NOT NULL, state TEXT NOT NULL,
                created REAL NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                claim TEXT, worker TEXT, lease REAL, deadline REAL,
                result TEXT, error TEXT, progress TEXT,
                UNIQUE(project, dedup))''')
            if 'claimed_resources' not in {row['name'] for row in db.execute('PRAGMA table_info(jobs)').fetchall()}:
                db.execute('ALTER TABLE jobs ADD COLUMN claimed_resources TEXT')
            db.execute('CREATE INDEX IF NOT EXISTS jobs_state_created ON jobs(state, created)')
            db.execute('''CREATE TABLE IF NOT EXISTS workers (
                worker TEXT PRIMARY KEY, capacity TEXT NOT NULL, types TEXT NOT NULL,
                last_seen REAL NOT NULL, max_jobs INTEGER NOT NULL DEFAULT 1)''')

    def connect(self, timeout, **options):
        """Open a connection. `timeout` is its busy timeout; WAL mode is stored in the file itself."""
        db = sqlite3.connect(self.path, timeout=timeout, **options)
        db.row_factory = sqlite3.Row
        # In WAL mode NORMAL survives a process crash. A power cut can lose the last commits, not corrupt the file.
        db.execute('PRAGMA synchronous=NORMAL')
        db.execute('PRAGMA cache_size=-16000')  # KiB
        db.execute('PRAGMA temp_store=MEMORY')
        return db

    def enable_wal(self, db, timeout=30):
        # SQLite may skip the busy timeout here, and the container being replaced can still hold a lock.
        deadline = time.monotonic() + timeout
        while True:
            try:
                mode = db.execute('PRAGMA journal_mode=WAL').fetchone()[0]
                break
            except sqlite3.OperationalError as exc:
                if exc.sqlite_errorcode != sqlite3.SQLITE_BUSY or time.monotonic() >= deadline:
                    raise
                time.sleep(0.01)
        if mode != 'wal':
            raise RuntimeError(f'Compute queue needs WAL mode, got {mode}')
        db.execute('SELECT 1 FROM sqlite_master').fetchall()  # The first read opens the log and holds it open.

    @contextmanager
    def transaction(self, *, timeout=30):
        db = self.connect(timeout)
        try:
            db.execute('BEGIN IMMEDIATE')
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def value(self, row, private=False):
        value = dict(row)
        value.pop('claimed_resources')  # Internal accounting; claims return it as `resources`.
        for key in ('payload', 'result', 'progress'):
            value[key] = json.loads(value[key]) if value[key] is not None else None
        if not private:
            for key in ('claim', 'worker', 'lease', 'deadline', 'dedup'):
                value.pop(key)
        return value

    def submit(self, project, kind, payload, dedup=None):
        spec = self.registry.get(kind)
        if spec.project != project:
            raise PermissionError('Job belongs to a different project')
        payload = encode(spec.input.model_validate(payload).model_dump(mode='json'))
        self.maintain()
        with self.transaction() as db:
            if dedup is not None:
                previous = db.execute('SELECT * FROM jobs WHERE project=? AND dedup=?', (project, dedup)).fetchone()
                if previous:
                    if previous['type'] != kind or previous['payload'] != payload:
                        raise Conflict('Idempotency key already used for another payload')
                    return self.value(previous)
            identifier = uuid4().hex
            db.execute('INSERT INTO jobs(id,project,type,dedup,payload,state,created) VALUES(?,?,?,?,?,?,?)',
                       (identifier, project, kind, dedup, payload, 'queued', self.clock()))
            return self.value(db.execute('SELECT * FROM jobs WHERE id=?', (identifier,)).fetchone())

    def prune_terminal(self, max_age_seconds, keep_recent=200, *, timeout=30):
        """Delete finished rows past max_age_seconds, keeping the newest keep_recent."""
        if not max_age_seconds >= 0 or keep_recent < 0:
            raise ValueError('Retention limits cannot be negative')
        # A finished row keeps its last lease, which is within a lease period of
        # when it ended; `created` alone would expire jobs that queued for weeks.
        with self.transaction(timeout=timeout) as db:
            return db.execute('''DELETE FROM jobs
                WHERE state IN ('succeeded', 'failed') AND COALESCE(lease, created) < ?
                  AND id NOT IN (SELECT id FROM jobs WHERE state IN ('succeeded', 'failed')
                                 ORDER BY COALESCE(lease, created) DESC, id LIMIT ?)''',
                              (self.clock() - max_age_seconds, keep_recent)).rowcount

    def maintain(self):
        # Runs before the caller's transaction so a slow prune never holds a fresh lease.
        now = self.clock()
        if now < self.next_prune:
            return
        self.next_prune = now + PRUNE_INTERVAL_SECONDS
        try:
            self.prune_terminal(self.retention_seconds, timeout=1)
            with self.transaction(timeout=1) as db:
                db.execute('DELETE FROM workers WHERE last_seen < ?', (now - self.retention_seconds,))
        except sqlite3.Error as exc:
            logger.warning('Compute history cleanup postponed: %s', exc)

    def recover(self, db):
        for row in db.execute("SELECT * FROM jobs WHERE state='running' AND lease<=?", (self.clock(),)).fetchall():
            spec = self.registry.jobs.get(row['type'])
            retry = spec and row['attempts'] < spec.max_attempts
            db.execute('UPDATE jobs SET state=?, claim=NULL, claimed_resources=NULL, error=? WHERE id=?',
                       ('queued' if retry else 'failed', 'Worker lease expired', row['id']))

    def status(self, project, identifier):
        with self.transaction() as db:
            self.recover(db)
            row = db.execute('SELECT * FROM jobs WHERE id=? AND project=?', (identifier, project)).fetchone()
            if row is None:
                raise KeyError(identifier)
            return self.value(row)

    def claimed_resources(self, row):
        """What a running job was admitted with, whatever its declaration says now."""
        if row['claimed_resources'] is not None:
            return Resources.model_validate_json(row['claimed_resources'])
        # Claimed before this column existed: use the declaration, or None if it is retired.
        spec = self.registry.jobs.get(row['type'])
        return spec and spec.resources

    def free(self, running, capacity, max_jobs):
        """Capacity left beside a worker's running jobs, or None if it cannot take another."""
        # Unknown needs cannot be accounted for, so admit nothing beside them.
        if len(running) >= max_jobs or None in running:
            return None
        return {key: max(0, getattr(capacity, key) - sum(getattr(resources, key) for resources in running))
                for key in RESOURCE_KEYS}

    def claim(self, worker, types, capacity, max_jobs=1):
        self.maintain()
        with self.transaction() as db:
            self.recover(db)
            db.execute('''INSERT INTO workers(worker, capacity, types, last_seen, max_jobs) VALUES(?,?,?,?,?)
                ON CONFLICT(worker) DO UPDATE SET capacity=excluded.capacity, types=excluded.types,
                    last_seen=excluded.last_seen, max_jobs=excluded.max_jobs''',
                       (worker, json.dumps(capacity.model_dump()), json.dumps(sorted(types)), self.clock(), max_jobs))
            running = [self.claimed_resources(row) for row in db.execute(
                "SELECT type, claimed_resources FROM jobs WHERE state='running' AND worker=?", (worker,)).fetchall()]
            free = self.free(running, capacity, max_jobs)
            if free is None:
                return None
            waiting = False
            # Stream only what admission needs: this holds the write lock, and payloads are large.
            candidates = db.execute("SELECT id, type FROM jobs WHERE state='queued' ORDER BY created, id")
            for row in candidates:
                spec = self.registry.jobs.get(row['type'])
                if row['type'] not in types or spec is None or not spec.resources.fits(capacity):
                    continue
                if not spec.resources.fits(SimpleNamespace(**free)):
                    # Hold capacity for the oldest job this worker must drain for,
                    # so a stream of smaller jobs cannot starve it.
                    if not waiting:
                        waiting = True
                        free = {key: max(0, free[key] - getattr(spec.resources, key)) for key in RESOURCE_KEYS}
                    continue
                candidates.close()
                now = self.clock()
                db.execute("""UPDATE jobs SET state='running', attempts=attempts+1, claim=?, worker=?, lease=?, deadline=?,
                                  claimed_resources=?, progress=NULL WHERE id=?""",
                           (uuid4().hex, worker, now + min(LEASE_SECONDS, spec.timeout_seconds), now + spec.timeout_seconds,
                            spec.resources.model_dump_json(), row['id']))
                value = self.value(db.execute('SELECT * FROM jobs WHERE id=?', (row['id'],)).fetchone(), private=True)
                value['resources'] = spec.resources.model_dump()
                value['timeout_seconds'] = spec.timeout_seconds
                return value
        return None

    def owned(self, db, identifier, claim):
        row = db.execute('SELECT * FROM jobs WHERE id=?', (identifier,)).fetchone()
        if row is None or row['claim'] != claim:
            raise Conflict('Stale or unknown claim')
        if row['state'] == 'succeeded':
            return row
        if row['state'] != 'running' or row['lease'] <= self.clock():
            raise Conflict('Claim has expired')
        return row

    def seen(self, db, worker):
        db.execute('UPDATE workers SET last_seen=? WHERE worker=?', (self.clock(), worker))

    def heartbeat(self, identifier, claim, progress):
        progress = encode(progress)
        with self.transaction() as db:
            row = self.owned(db, identifier, claim)
            if row['state'] != 'running':
                raise Conflict('Job is already finished')
            db.execute('UPDATE jobs SET lease=?, progress=? WHERE id=?',
                       (min(self.clock() + LEASE_SECONDS, row['deadline']), progress, identifier))
            self.seen(db, row['worker'])
        return {'ok': True}

    def finish(self, identifier, claim, result=None, error=None):
        with self.transaction() as db:
            row = self.owned(db, identifier, claim)
            self.seen(db, row['worker'])
            spec = self.registry.get(row['type'])
            if row['state'] == 'succeeded':
                if error is not None or encode(spec.output.model_validate(result).model_dump(mode='json')) != row['result']:
                    raise Conflict('Job already completed with another result')
                return {'ok': True}
            if error is None:
                result = encode(spec.output.model_validate(result).model_dump(mode='json'))
                db.execute("UPDATE jobs SET state='succeeded', result=?, claimed_resources=NULL, error=NULL WHERE id=?", (result, identifier))
            else:
                state = 'queued' if row['attempts'] < spec.max_attempts else 'failed'
                db.execute('UPDATE jobs SET state=?, error=?, claim=NULL, claimed_resources=NULL WHERE id=?', (state, error[:1000], identifier))
        return {'ok': True}

    def summary(self):
        now = self.clock()
        with self.transaction(timeout=2) as db:
            self.recover(db)
            counts = {'queued': 0, 'running': 0, 'succeeded': 0, 'failed': 0}
            for row in db.execute('SELECT state, COUNT(*) AS n FROM jobs GROUP BY state').fetchall():
                if row['state'] in counts:
                    counts[row['state']] = int(row['n'])
            queued_by_type = {row['type']: int(row['n']) for row in db.execute(
                "SELECT type, COUNT(*) AS n FROM jobs WHERE state='queued' GROUP BY type ORDER BY type").fetchall()}
            oldest_row = db.execute("SELECT MIN(created) AS oldest FROM jobs WHERE state='queued'").fetchone()
            oldest_queued_seconds = (
                round(max(0.0, now - float(oldest_row['oldest'])), 1)
                if oldest_row and oldest_row['oldest'] is not None
                else None
            )
            workers = {row['worker']: {
                'last_seen': row['last_seen'], 'capacity': json.loads(row['capacity']),
                'types': json.loads(row['types']), 'max_jobs': row['max_jobs'],
                'running': 0, 'succeeded': 0, 'failed': 0,
            } for row in db.execute('SELECT * FROM workers').fetchall()}
            for row in db.execute(
                """SELECT worker,
                          MAX(COALESCE(lease, created)) AS last_seen,
                          SUM(CASE WHEN state='running' THEN 1 ELSE 0 END) AS running,
                          SUM(CASE WHEN state='succeeded' THEN 1 ELSE 0 END) AS succeeded,
                          SUM(CASE WHEN state='failed' THEN 1 ELSE 0 END) AS failed
                   FROM jobs
                   WHERE worker IS NOT NULL AND worker != ''
                   GROUP BY worker"""
            ).fetchall():
                # Workers known only from job history have not claimed since registration
                # shipped; their last lease is the best remaining sign of life.
                worker = workers.setdefault(row['worker'], {
                    'last_seen': min(now, float(row['last_seen'])), 'capacity': None, 'types': [], 'max_jobs': None})
                worker.update({key: int(row[key]) for key in ('running', 'succeeded', 'failed')})
            running = {}
            for row in db.execute("SELECT worker, type, claimed_resources FROM jobs WHERE state='running'").fetchall():
                running.setdefault(row['worker'], []).append(self.claimed_resources(row))
            available = dict.fromkeys(('slots', *RESOURCE_KEYS), 0)
            total, busy = dict.fromkeys(RESOURCE_KEYS, 0), dict.fromkeys(RESOURCE_KEYS, 0)
            for name, worker in workers.items():
                jobs, capacity = running.get(name, []), worker['capacity']
                used = {key: sum(getattr(resources, key) for resources in jobs if resources) for key in RESOURCE_KEYS}
                worker.update({'busy_' + key: used[key] for key in RESOURCE_KEYS})
                for key in ('cpu', 'memory_mb'):
                    if capacity is None:
                        worker['free_' + key] = None
                    else:  # A job with unknown needs may be using everything.
                        worker['free_' + key] = 0 if None in jobs else max(0, capacity[key] - used[key])
                worker['running_jobs'] = len(jobs)
                worker['last_seen_seconds_ago'] = round(max(0.0, now - worker['last_seen']), 1)
                worker['online'] = worker['last_seen_seconds_ago'] <= ONLINE_SECONDS
                if not worker['online']:
                    continue
                for key in RESOURCE_KEYS:
                    busy[key] += used[key]
                if capacity is None:
                    continue
                for key in RESOURCE_KEYS:
                    total[key] += capacity[key]
                free = self.free(jobs, SimpleNamespace(**capacity), worker['max_jobs'])
                if free is not None:
                    available['slots'] += worker['max_jobs'] - worker['running']
                    for key in RESOURCE_KEYS:
                        available[key] += free[key]
        recent = sorted(workers.items(), key=lambda item: item[1]['last_seen'], reverse=True)
        online = sum(worker['online'] for worker in workers.values())
        return {
            'counts': counts,
            'queued_by_type': queued_by_type,
            'oldest_queued_seconds': oldest_queued_seconds,
            'oldest_queued_age_s': oldest_queued_seconds,
            'stalled': oldest_queued_seconds is not None and (online == 0 or oldest_queued_seconds > STALLED_SECONDS),
            'online_workers': online,
            'available_capacity': available,
            'total_capacity': total,
            'busy_capacity': busy,
            'workers': [{'worker': name, **worker} for name, worker in recent[:20]],
        }
