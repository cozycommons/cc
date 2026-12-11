import fcntl
import json
import subprocess
from datetime import datetime, timedelta, timezone

import pytest

from courtside import deploy
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 4, 12, tzinfo=timezone.utc)


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args], text=True).strip()


def commit(repo, path, text):
    target = repo / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text)
    git(repo, 'add', path)
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
        '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'test change')
    return git(repo, 'rev-parse', 'HEAD')


@pytest.fixture(autouse=True)
def simulated_gate(monkeypatch):
    monkeypatch.setattr(deploy, 'ops_gate', lambda repo, target: 0.25)


@pytest.fixture
def checkout(tmp_path):
    upstream = tmp_path / 'upstream'
    upstream.mkdir()
    subprocess.run(['git', 'init', '-b', 'main', str(upstream)], check=True, capture_output=True)
    baseline = commit(upstream, 'frontend/src.txt', 'old')
    live = tmp_path / 'live'
    subprocess.run(['git', 'clone', str(upstream), str(live)], check=True, capture_output=True)
    root = tmp_path / 'data'
    root.mkdir()
    (root / 'deploy.json').write_text(json.dumps({'deployed_sha': baseline, 'deployed_at': NOW.isoformat()}))
    return upstream, live, root, baseline


def test_fast_forward_docs_records_without_build_or_restart(checkout, monkeypatch):
    upstream, live, root, _ = checkout
    target = commit(upstream, 'README.md', 'new docs')
    monkeypatch.setattr(deploy, 'build', lambda *a, **k: pytest.fail('docs must not build'))
    result = deploy.run(live, root=root, now=NOW)
    assert result['deployed_sha'] == git(live, 'rev-parse', 'HEAD') == target
    assert result['deployed_at'] and result['pending_since'] is None


@pytest.mark.parametrize('kind', ['dirty', 'untracked', 'diverged', 'ahead', 'branch'])
def test_unsafe_checkout_is_untouched_and_alerts(checkout, kind):
    upstream, live, root, baseline = checkout
    if kind == 'dirty':
        (live / 'frontend/src.txt').write_text('keep my edits')
    elif kind == 'untracked':
        (live / 'my-notes').write_text('keep my notes')
    elif kind in ('diverged', 'ahead'):
        commit(live, 'local.txt', 'keep local commit')
    else:
        git(live, 'checkout', '-b', 'feature')
    before = git(live, 'rev-parse', 'HEAD')
    if kind != 'ahead':
        commit(upstream, 'README.md', 'remote change')
    result = deploy.run(live, root=root, now=NOW)
    assert result['error']
    assert git(live, 'rev-parse', 'HEAD') == before
    assert result['deployed_sha'] == baseline
    store = SQLiteStore(root / 'courtside.sqlite3')
    assert [a['name'] for a in store.active_alerts()] == ['deployment']
    store.close()


def test_build_failure_retains_dist_and_retries_from_deployed_sha(checkout, monkeypatch):
    upstream, live, root, baseline = checkout
    target = commit(upstream, 'frontend/src.txt', 'new')
    dist = live / 'frontend/dist'
    dist.mkdir()
    (dist / 'index.html').write_text('old production')
    git(live, 'config', 'core.excludesFile', str(root / 'ignore'))
    (root / 'ignore').write_text('frontend/dist/\nfrontend/.deploy-dist-*/\n')
    def failed(args, cwd, **kwargs):
        raise RuntimeError('npm run failed')
    original = deploy.command
    monkeypatch.setattr(deploy, 'command', lambda args, cwd, **kw: failed(args, cwd, **kw) if args[0] == 'npm' else original(args, cwd, **kw))
    result = deploy.run(live, root=root, now=NOW)
    assert result['error'] and result['deployed_sha'] == baseline
    assert git(live, 'rev-parse', 'HEAD') == target
    assert (dist / 'index.html').read_text() == 'old production'
    assert not list((live / 'frontend').glob('.deploy-dist-*'))
    def success(args, cwd, **kwargs):
        if args[:3] == ['npm', 'run', 'build']:
            from pathlib import Path
            (Path(args[-1]) / 'index.html').write_text('new production')
        return ''
    monkeypatch.setattr(deploy, 'command', lambda args, cwd, **kw: success(args, cwd, **kw) if args[0] == 'npm' else original(args, cwd, **kw))
    result = deploy.run(live, root=root, now=NOW + timedelta(minutes=1))
    assert result['deployed_sha'] == target and not result['error']
    assert (dist / 'index.html').read_text() == 'new production'


def test_build_installs_only_for_lock_change_or_missing_modules(tmp_path, monkeypatch):
    frontend = tmp_path / 'frontend'
    (frontend / 'node_modules').mkdir(parents=True)
    calls = []
    def execute(args, cwd, **kw):
        calls.append(args)
        if args[:3] == ['npm', 'run', 'build']:
            from pathlib import Path
            (Path(args[-1]) / 'index.html').write_text('built')
    monkeypatch.setattr(deploy, 'command', execute)
    deploy.build(tmp_path, install=False)
    assert not any(args[:2] == ['npm', 'ci'] for args in calls)
    deploy.build(tmp_path, install=True)
    assert sum(args[:2] == ['npm', 'ci'] for args in calls) == 1


def test_backend_defers_capture_then_restarts_only_server(checkout, monkeypatch):
    upstream, live, root, baseline = checkout
    target = commit(upstream, 'backend/change.py', '# changed')
    store = SQLiteStore(root / 'courtside.sqlite3')
    store.set_preference('job:season', {'running': True, 'last_run': NOW.isoformat()})
    original = deploy.command
    calls = []
    def execute(args, cwd, **kw):
        if args[0] == 'launchctl':
            calls.append(args)
            return ''
        return original(args, cwd, **kw)
    monkeypatch.setattr(deploy, 'command', execute)
    result = deploy.run(live, root=root, now=NOW)
    assert result['status'] == 'waiting_for_captures' and result['deployed_sha'] == baseline
    assert not calls
    store.set_preference('job:season', {'running': False})
    result = deploy.run(live, root=root, now=NOW + timedelta(minutes=1))
    assert result['deployed_sha'] == target
    assert len(calls) == 1 and calls[0][-1].endswith('/local.fantasy-lab')
    store.close()


def test_lock_prevents_overlap(checkout):
    _, live, root, _ = checkout
    with (root / 'deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        assert deploy.run(live, root=root, now=NOW) == {'status': 'locked'}


def test_lag_timer_survives_new_tip_and_clears_on_success(checkout, monkeypatch):
    upstream, live, root, _ = checkout
    commit(upstream, 'frontend/src.txt', 'new')
    monkeypatch.setattr(deploy, 'build', lambda *a, **k: (_ for _ in ()).throw(RuntimeError('build failed')))
    first = deploy.run(live, root=root, now=NOW)
    commit(upstream, 'frontend/src.txt', 'newer')
    result = deploy.run(live, root=root, now=NOW + timedelta(minutes=11))
    assert result['pending_since'] == first['pending_since']
    assert 'more than 10 minutes' in deploy.failures(result, NOW + timedelta(minutes=11))['deployment']['message']
    monkeypatch.setattr(deploy, 'build', lambda *a, **k: None)
    result = deploy.run(live, root=root, now=NOW + timedelta(minutes=12))
    assert not deploy.failures(result, NOW + timedelta(minutes=12))


def test_dead_timer_alerts_even_without_pending_sha():
    state = {'checked_at': NOW.isoformat()}
    assert not deploy.failures(state, NOW + timedelta(minutes=10))
    assert 'timer' in deploy.failures(state, NOW + timedelta(minutes=11))['deployment']['message']


def test_ops_gate_failure_keeps_live_checkout_and_build(checkout, monkeypatch):
    upstream, live, root, baseline = checkout
    commit(upstream, 'backend/change.py', 'new')
    def fail(*args):
        raise RuntimeError('Operations deploy gate failed')
    monkeypatch.setattr(deploy, 'ops_gate', fail)
    result = deploy.run(live, root=root, now=NOW)
    assert result['error'] == 'Operations deploy gate failed'
    assert result['deployed_sha'] == git(live, 'rev-parse', 'HEAD') == baseline
    assert deploy.failures(result, NOW)['deployment']


def test_slow_gate_waits_without_paging_until_the_sha_trails_ten_minutes(checkout, monkeypatch):
    upstream, live, root, baseline = checkout
    commit(upstream, 'backend/change.py', 'new')
    def slow(*args):
        raise deploy.GateSlow('Operations deploy gate exceeded 180 s under load; retrying')
    monkeypatch.setattr(deploy, 'ops_gate', slow)
    result = deploy.run(live, root=root, now=NOW)
    assert result['status'] == 'gate_slow' and result['error'] is None
    assert result['deployed_sha'] == git(live, 'rev-parse', 'HEAD') == baseline
    assert not deploy.failures(result, NOW)
    assert 'trailed' in deploy.failures({**result, 'checked_at': (NOW + timedelta(minutes=10)).isoformat()},
                                        NOW + timedelta(minutes=11))['deployment']['message']


def test_owner_gate_override_is_recorded(checkout, monkeypatch):
    upstream, live, root, _ = checkout
    target = commit(upstream, 'README.md', 'emergency docs')
    monkeypatch.setattr(deploy, 'ops_gate', lambda *a: pytest.fail('owner override'))
    result = deploy.run(live, root=root, now=NOW, skip_ops_gate=True)
    assert result['deployed_sha'] == target
    assert result['ops_gate_override'] is True


def test_capture_check_can_read_while_another_writer_holds_the_store(tmp_path):
    store = SQLiteStore(tmp_path / 'courtside.sqlite3')
    store.set_preference('job:season', {'running': True, 'last_run': NOW.isoformat()})
    store.db.execute('BEGIN IMMEDIATE')
    try:
        assert deploy.captures_busy(tmp_path, NOW)
    finally:
        store.db.rollback()
        store.close()
