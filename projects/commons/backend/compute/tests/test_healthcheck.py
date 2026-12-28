from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

import pytest

from compute import healthcheck, runner


@pytest.fixture
def health_file(tmp_path, monkeypatch):
    path = tmp_path / 'health' / 'worker.alive'
    path.parent.mkdir()
    monkeypatch.setenv('CC_WORKER_HEALTH_FILE', str(path))
    runner.warn_health_file.cache_clear()
    return path


def worker_mode(*args):
    return healthcheck.main(['--mode', 'worker', *args])


def test_worker_mode_accepts_only_a_fresh_heartbeat(health_file, capsys):
    assert worker_mode() == 1
    assert 'FileNotFoundError' in capsys.readouterr().err
    runner.touch_health()
    assert worker_mode() == 0
    assert list(health_file.parent.iterdir()) == [health_file]  # No temporary files remain.
    now = time.time()
    os.utime(health_file, (now - 60, now - 60))
    assert worker_mode() == 0
    assert worker_mode('--max-age', '30') == 1
    os.utime(health_file, (now - 120, now - 120))
    assert worker_mode() == 1
    os.utime(health_file, (now + 3600, now + 3600))
    assert worker_mode() == 1


def test_worker_mode_rejects_symlinks_and_directories(health_file, tmp_path):
    fresh = tmp_path / 'fresh'
    fresh.write_text('untouched')
    health_file.symlink_to(fresh)
    assert worker_mode() == 1
    # The worker replaces a planted link instead of writing through it.
    runner.touch_health()
    assert not health_file.is_symlink() and fresh.read_text() == 'untouched'
    assert worker_mode() == 0
    health_file.unlink()
    health_file.mkdir()
    assert worker_mode() == 1


def test_worker_mode_defaults_to_the_documented_path(monkeypatch):
    checked = []
    monkeypatch.delenv('CC_WORKER_HEALTH_FILE', raising=False)
    monkeypatch.setattr(healthcheck, 'check_worker', lambda *args: checked.append(args))
    assert worker_mode() == 0
    assert checked == [('/tmp/compute-worker.alive', 90)]
    dockerfile = Path(healthcheck.__file__).with_name('Dockerfile').read_text()
    assert f'CC_WORKER_HEALTH_FILE={healthcheck.DEFAULT_HEALTH_FILE}\n' in dockerfile


@pytest.mark.parametrize('value', ['0', '-1', 'nan', 'inf', 'soon'])
def test_max_age_must_be_positive_and_finite(value):
    with pytest.raises(SystemExit):
        worker_mode('--max-age', value)


def test_heartbeat_is_optional_and_never_stops_the_worker(health_file, tmp_path, monkeypatch, capsys):
    monkeypatch.setenv('CC_WORKER_HEALTH_FILE', str(tmp_path / 'missing' / 'alive'))
    for _ in range(3):
        runner.write_status(tmp_path, 'idle')
    assert json.loads((tmp_path / 'status.json').read_text())['state'] == 'idle'
    assert capsys.readouterr().err == 'Could not update CC_WORKER_HEALTH_FILE: FileNotFoundError\n'
    monkeypatch.setenv('CC_WORKER_HEALTH_FILE', '/')
    runner.touch_health()
    monkeypatch.delenv('CC_WORKER_HEALTH_FILE')
    runner.touch_health()
    assert not health_file.exists()


def test_every_poll_and_active_job_heartbeat_refreshes_the_file(health_file, tmp_path):
    class Stop:
        polls = 0
        def is_set(self):
            return self.polls == 3
        def wait(self, _seconds):
            assert worker_mode() == 0
            health_file.unlink()  # The next poll must write it again.
            self.polls += 1
    class Idle:
        def claim(self):
            assert worker_mode() == 0
    runner.serve(tmp_path, [Idle()], Stop())

    class Busy:
        def claim(self):
            return {'id': 'job'}
        def run(self, job):
            health_file.unlink()
            runner.write_status(tmp_path, 'rendering', job['id'])  # What both queue adapters call on a heartbeat.
            assert worker_mode() == 0
            stop.set()
    stop = threading.Event()
    runner.serve(tmp_path, [Busy()], stop)
    assert stop.is_set()


@pytest.fixture
def api(monkeypatch):
    class Handler(BaseHTTPRequestHandler):
        status, body = 200, b'{"ok": true}'
        paths = []
        def do_GET(self):
            self.paths.append(self.path)
            self.send_response(self.status)
            self.send_header('Content-Length', str(len(self.body)))
            self.end_headers()
            self.wfile.write(self.body)
        def log_message(self, *args):
            pass
    server = HTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True).start()
    monkeypatch.setenv('PORT', str(server.server_port))
    # A proxy in the environment must not receive the loopback probe.
    monkeypatch.setenv('http_proxy', 'http://127.0.0.1:9')
    monkeypatch.delenv('no_proxy', raising=False)
    yield Handler
    server.shutdown()
    server.server_close()


def test_api_mode_requires_a_healthy_response(api):
    assert healthcheck.main([]) == 0
    assert api.paths == ['/compute/health']
    for status, body in ((503, b'{"ok": false}'), (200, b'{"ok": false}'), (200, b'<html>')):
        api.status, api.body = status, body
        assert healthcheck.main(['--mode', 'api']) == 1


def test_api_mode_fails_when_nothing_listens(monkeypatch):
    monkeypatch.setenv('PORT', '9')
    assert healthcheck.main([]) == 1


def test_api_mode_uses_the_default_port(monkeypatch):
    ports = []
    monkeypatch.delenv('PORT', raising=False)
    monkeypatch.setattr(healthcheck, 'check_api', ports.append)
    assert healthcheck.main([]) == 0
    assert [str(port) for port in ports] == ['8011']


def test_module_entry_point_sets_the_exit_status(health_file):
    command = [sys.executable, '-m', 'compute.healthcheck', '--mode', 'worker']
    environment = {**os.environ, 'PYTHONPATH': str(Path(healthcheck.__file__).parents[1])}
    assert subprocess.run(command, env=environment, capture_output=True).returncode == 1
    runner.touch_health()
    assert subprocess.run(command, env=environment, capture_output=True).returncode == 0
