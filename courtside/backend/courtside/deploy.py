"""Token-free main-checkout deployment. Never runs roster or launchd collection jobs."""
import ctypes
import fcntl
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import tarfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .storage import SQLiteStore, data_dir

FIX = 'Inspect logs/deploy.error.log and deploy.json; resolve the main checkout without reset or stash'


def read_state(root=None):
    try:
        return json.loads(((root or data_dir()) / 'deploy.json').read_text())
    except FileNotFoundError:
        return {}


def failures(state, now, *, installed_at=None):
    """Offline watchdog check, including a stopped deploy timer."""
    def age(value):
        return now - datetime.fromisoformat(value) if value else timedelta(0)

    reasons = []
    if state.get('error'):
        reasons.append(state['error'])
    if state.get('pending_since') and age(state['pending_since']) > timedelta(minutes=10):
        reasons.append('Deployed SHA has trailed origin/main for more than 10 minutes')
    checked = state.get('checked_at') or (installed_at.isoformat() if installed_at else None)
    if checked and age(checked) > timedelta(minutes=10):
        reasons.append('Deploy timer has not completed a check for more than 10 minutes')
    return {'deployment': {'message': '; '.join(reasons), 'fix': FIX}} if reasons else {}


def command(args, cwd, *, timeout=120):
    # Logs are local; never include subprocess output in the read-only API.
    result = subprocess.run(args, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, timeout=timeout)
    if result.returncode:
        print(result.stderr, file=sys.stderr, flush=True)
        raise RuntimeError(f'{args[0]} {args[1]} failed (exit {result.returncode})')
    return result.stdout.strip()


AT_FDCWD = -100


def exchange_dist(staged, dist):
    """Atomically exchange two nonempty directories: renamex_np(RENAME_SWAP) on macOS, renameat2(RENAME_EXCHANGE)
    on Linux."""
    if not dist.exists():
        os.replace(staged, dist)
        return
    libc = ctypes.CDLL(None, use_errno=True)
    old, new = os.fsencode(staged), os.fsencode(dist)
    if sys.platform == 'darwin':
        rename = libc.renamex_np
        rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        failed = rename(old, new, 2)
    else:
        rename = libc.renameat2
        rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        failed = rename(AT_FDCWD, old, AT_FDCWD, new, 2)
    if failed:
        raise OSError(ctypes.get_errno(), 'Atomic dist exchange failed')


def build(repo, *, install):
    frontend = repo / 'frontend'
    # Same filesystem as dist, ignored by git even if the process is interrupted.
    staged = Path(tempfile.mkdtemp(prefix='.deploy-dist-', dir=frontend))
    try:
        if install or not (frontend / 'node_modules').is_dir():
            command(['npm', 'ci'], frontend, timeout=300)
        command(['npm', 'run', 'build', '--', '--outDir', str(staged)], frontend, timeout=300)
        if not (staged / 'index.html').is_file():
            raise RuntimeError('Frontend build produced no index.html')
        exchange_dist(staged, frontend / 'dist')
    finally:
        shutil.rmtree(staged, ignore_errors=True)


# The gate normally takes 38-46 s; 60 s paged on ordinary machine load (research runs, other CI) on
# 2026-11-15 and 2026-11-17 with every test passing. A timeout is load, not a failure: no deploy, no page,
# retried next minute; deploy.failures' 10-minute trailing rule still pages if it persists.
GATE_TIMEOUT = 180


class GateSlow(Exception):
    pass


def ops_gate(repo, target):
    """Test an exported candidate BEFORE moving the live checkout or swapping dist."""
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix='courtside-deploy-gate-') as temporary:
        candidate = Path(temporary) / 'candidate'
        candidate.mkdir()
        archive = Path(temporary) / 'candidate.tar'
        with archive.open('wb') as stream:
            subprocess.run(['git', 'archive', target], cwd=repo, stdout=stream,
                           stderr=subprocess.PIPE, check=True, timeout=30)
        with tarfile.open(archive) as stream:
            stream.extractall(candidate, filter='data')
        env = dict(os.environ, COURTSIDE_DATA_DIR=str(Path(temporary) / 'data'),
                   PYTHONPATH=str(candidate / 'backend'))
        try:
            result = subprocess.run([sys.executable, '-m', 'pytest', '-q', '-p', 'no:cacheprovider',
                'tests/test_ops_sim.py', 'tests/test_ops_sim_lanes.py', 'tests/test_resilience_scenarios.py',
                'tests/test_adversarial_flow.py', 'tests/test_free_moves.py', 'tests/test_autopilot.py'],
                cwd=candidate, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, timeout=GATE_TIMEOUT)
        except subprocess.TimeoutExpired:
            raise GateSlow(f'Operations deploy gate exceeded {GATE_TIMEOUT} s under load; retrying') from None
        if result.returncode:
            print(result.stdout, file=sys.stderr, flush=True)
            print(result.stderr, file=sys.stderr, flush=True)
            raise RuntimeError('Operations deploy gate failed; live checkout and build retained')
    return round(time.monotonic() - started, 3)


def captures_busy(root, now):
    """Recent tracked captures only: a killed worker's stale journal must not deadlock deploy."""
    path = root / 'courtside.sqlite3'
    if not path.exists():
        return False
    db = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=30)
    try:
        rows = db.execute("SELECT payload FROM preferences WHERE key LIKE 'job:%'")
        for row in rows:
            state = json.loads(row[0])
            started = state.get('last_run')
            if state.get('running') and started and now - datetime.fromisoformat(started) < timedelta(minutes=30):
                return True
        return False
    finally:
        db.close()


def save_state(root, state, now):
    path = root / 'deploy.json'
    temporary = root / 'deploy.json.tmp'
    temporary.write_text(json.dumps(state, indent=2) + '\n')
    os.replace(temporary, path)
    # Persist only our own alert, leaving unrelated watchdog checks untouched.
    store = SQLiteStore(root / 'courtside.sqlite3')
    try:
        with store.db:
            failure = failures(state, now).get('deployment')
            if failure:
                store.db.execute('''INSERT INTO watchdog_alerts(name,message,fix,first_seen,last_seen)
                    VALUES('deployment',?,?,?,?) ON CONFLICT(name) DO UPDATE SET
                    message=excluded.message,fix=excluded.fix,last_seen=excluded.last_seen''',
                    (failure['message'], FIX, now.isoformat(), now.isoformat()))
            else:
                store.db.execute("DELETE FROM watchdog_alerts WHERE name='deployment'")
    finally:
        store.close()


def run(repo, *, root=None, now=None, skip_ops_gate=False):
    repo = Path(repo).resolve()
    root = root or data_dir()
    root.mkdir(parents=True, exist_ok=True)
    now = now or datetime.now(timezone.utc)
    with (root / 'deploy.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {'status': 'locked'}
        state = read_state(root)
        state.update(checked_at=now.isoformat(), error=None, gate_note=None, status='checking')
        git = lambda *args: command(['git', *args], repo)
        try:
            git('fetch', 'origin')
            target = git('rev-parse', 'origin/main')
            state['origin_sha'] = target
            if state.get('deployed_sha') != target:
                state['pending_since'] = state.get('pending_since') or now.isoformat()
            if git('branch', '--show-current') != 'main':
                raise RuntimeError('Main checkout is not on main; deployment blocked')
            if git('status', '--porcelain', '--untracked-files=normal'):
                raise RuntimeError('Main checkout is dirty; deployment blocked')
            # Reject both local-ahead and diverged histories, even when no fetch changes.
            git('merge-base', '--is-ancestor', 'HEAD', target)
            if state.get('deployed_sha') != target:
                state['ops_gate_override'] = bool(skip_ops_gate)
                if not skip_ops_gate:
                    state['ops_gate_seconds'] = ops_gate(repo, target)
            if git('rev-parse', 'HEAD') != target:
                git('merge', '--ff-only', target)
            deployed = state.get('deployed_sha')
            if deployed != target:
                changed = git('diff', '--name-only', deployed, target).splitlines() if deployed else []
                frontend = not deployed or any(p.startswith('frontend/') or p in ('package.json', 'package-lock.json') for p in changed)
                backend = not deployed or any(p.startswith('backend/') for p in changed)
                if backend and captures_busy(root, now):
                    state['status'] = 'waiting_for_captures'
                else:
                    if frontend:
                        build(repo, install=not deployed or any(p.endswith('package-lock.json') for p in changed))
                    if backend:
                        command(['launchctl', 'kickstart', '-k', f'gui/{os.getuid()}/local.fantasy-lab'], repo)
                    state.update(deployed_sha=target, deployed_at=datetime.now(timezone.utc).isoformat(),
                                 pending_since=None, status='deployed')
            else:
                state.update(pending_since=None, status='current')
        except GateSlow as exc:
            state.update(status='gate_slow', gate_note=str(exc))
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            state.update(status='error', error=str(exc))
        save_state(root, state, now)
        return state
