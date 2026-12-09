"""Durable, coalescing read-only report refresh requests after membership changes."""
import json
import time
import threading
from functools import wraps
from datetime import datetime, timedelta, timezone

_RUN_LOCK = threading.Lock()


def serialized(fn):
    """Regular timers and the roster queue share one in-process capture lane."""
    @wraps(fn)
    def run(*args, **kwargs):
        if not _RUN_LOCK.acquire(blocking=False):
            return None
        try:
            return fn(*args, **kwargs)
        finally:
            _RUN_LOCK.release()
    return run

KINDS = ('trades', 'season')
COOLDOWN = 120
LEASE = 1800
MAX_ATTEMPTS = 3


def key(account):
    return f"roster_refresh:{account['id']}:{account['season']}"


def _write(store, name, value):
    store.db.execute('INSERT INTO preferences VALUES(?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload',
                     (name, json.dumps(value)))


def schedule(store, account, version, now):
    """Latest membership wins; repeated observations never reset retry/cooldown."""
    with store.db:
        store.db.execute('BEGIN IMMEDIATE')
        state = store.get_preference(key(account), {})
        if state.get('version') == version:
            return
        state.update(version=version, requested_at=now.isoformat(), jobs={kind: {
            'version': version, 'state': 'pending', 'attempts': 0,
            'due_at': now.isoformat()} for kind in KINDS})
        _write(store, key(account), state)


def status(store, account, kind):
    state = store.get_preference(key(account), {})
    job = state.get('jobs', {}).get(kind, {})
    if job.get('state') == 'failed':
        saved_key = f"trades:{account['id']}:{account['season']}" if kind == 'trades' else f"season:{account['id']}"
        saved = store.get_preference(saved_key, {})
        if saved.get('roster_version') == job.get('version') and (kind != 'trades' or saved.get('model', {}).get('version') == 'scenario-v2'):
            job = {**job, 'state':'complete', 'error':None}
    lease = state.get('lease', {})
    return {**{k: v for k, v in job.items() if k != 'error'}, 'roster_refresh_error': job.get('error'),
            'refreshing': lease.get('kind') == kind,
            'pending': job.get('state') in ('pending', 'running'),
            **({'roster_refresh_reason': 'Roster membership changed; read-only analysis refresh queued.' if job.get('state') == 'pending' else job.get('error')} if job else {})}


def claim(store, account, kind, now):
    """Return (has request, token). A lease serializes both expensive reports."""
    with store.db:
        store.db.execute('BEGIN IMMEDIATE')
        state = store.get_preference(key(account), {})
        job = state.get('jobs', {}).get(kind, {})
        lease = state.get('lease', {})
        if lease and datetime.fromisoformat(lease['until']) > now:
            return True, None
        saved_key = f"trades:{account['id']}:{account['season']}" if kind == 'trades' else f"season:{account['id']}"
        saved = store.get_preference(saved_key, {})
        if job.get('state') in ('pending', 'running', 'failed') and saved.get('roster_version') == job.get('version') and (kind != 'trades' or saved.get('model', {}).get('version') == 'scenario-v2'):
            job.update(state='complete', completed_at=now.isoformat(), error=None)
            state.pop('lease', None)
            _write(store, key(account), state)
            return False, None
        if job.get('state') not in ('pending', 'running'):
            return False, None
        if job.get('attempts', 0) >= MAX_ATTEMPTS:
            job.update(state='failed', error='Automatic roster refresh exhausted retries; manual refresh required.')
            state.pop('lease', None)
            _write(store, key(account), state)
            return True, None
        due = max(job['due_at'], state.get('next_start', job['due_at']), key=datetime.fromisoformat)
        if datetime.fromisoformat(due) > now:
            return True, None
        token = f"{job['version']}:{kind}:{now.isoformat()}"
        job.update(state='running', attempts=job.get('attempts', 0)+1, started_at=now.isoformat())
        state['lease'] = {'kind': kind, 'token': token, 'until': (now+timedelta(seconds=LEASE)).isoformat()}
        state['next_start'] = (now+timedelta(seconds=COOLDOWN)).isoformat()
        _write(store, key(account), state)
        return True, token


def finish(store, account, kind, token, now, *, success):
    with store.db:
        store.db.execute('BEGIN IMMEDIATE')
        state = store.get_preference(key(account), {})
        lease = state.get('lease', {})
        if lease.get('token') != token:
            return
        state.pop('lease', None)
        job = state['jobs'][kind]
        # A roster observation during capture must retain the newer request.
        if token.startswith(job['version']+':'):
            if success:
                job.update(state='complete', completed_at=now.isoformat(), error=None)
            else:
                job.update(state='pending' if job['attempts'] < MAX_ATTEMPTS else 'failed',
                           due_at=(now+timedelta(seconds=300*job['attempts'])).isoformat(),
                           error='Automatic roster refresh failed; retry queued.' if job['attempts'] < MAX_ATTEMPTS else 'Automatic roster refresh exhausted retries; manual refresh required.')
        _write(store, key(account), state)


def worker():
    from .storage import SQLiteStore
    from . import trades, season
    while True:
        try:
            store = SQLiteStore()
            try:
                rows = store.db.execute('SELECT id,season FROM accounts').fetchall()
                if len(rows) == 1:
                    account = dict(zip(('id', 'season'), rows[0]))
                    pending = [kind for kind in KINDS if status(store, account, kind)['pending']]
                else:
                    pending = []
            finally:
                store.close()
            for kind in pending:
                {'trades': trades, 'season': season}[kind].run_once()
        except Exception:
            # Error details can contain private ESPN data; retries remain durable.
            pass
        time.sleep(30)
