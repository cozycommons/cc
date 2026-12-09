"""Regressions for next-game operation: no daily read cutoff and trustworthy job results."""
from datetime import datetime, timedelta, timezone
import io
import json
import os
import plistlib
from types import SimpleNamespace

import pytest

from courtside import jobs, roster_policy, watchdog
from courtside.storage import SQLiteStore
from espn import reads
from espn.espn_client import EspnClient

NOW = datetime(2026, 11, 15, 15, tzinfo=timezone.utc)


def test_settings_and_public_lock_prerequisites_continue_past_the_soft_target(monkeypatch):
    gateway = reads.gateway()
    assert not gateway.enforce_daily_budget
    gateway.daily_budget = 1
    gateway._reserve('fantasy', 'earlier-collector', '')
    calls = []
    def transport(request, **kwargs):
        calls.append(request.full_url)
        if '/scoreboard' in request.full_url:
            value = {'events': [{'id': 'g', 'date': '2026-11-15T18:00Z',
                'status': {'type': {'state': 'pre', 'shortDetail': 'Scheduled'}},
                'competitions': [{'competitors': [{'id': '1'}, {'id': '2'}]}]}]}
        else:
            value = {'settings': {'rosterSettings': {'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD'}}}
        return io.BytesIO(json.dumps(value).encode())
    monkeypatch.setattr('urllib.request.urlopen', transport)
    lock = roster_policy.roster_lock(EspnClient('fixture', 'fixture', 1, 2027), now=NOW)
    assert lock['state'] == 'open' and len(calls) == 2
    assert gateway.stats()['requests'] == 3


def test_minute_burn_tracking_is_shared_and_does_not_include_separate_hosts(tmp_path):
    from espn.read_gateway import ReadGateway, BudgetExceeded
    clock = [1800000000.0]
    gateway = ReadGateway(tmp_path, limits={'fantasy': (0, 1), 'nba': (0, 1)}, daily_budget=1,
        enforce_daily_budget=False, clock=lambda: clock[0], host_policies={'nba': {'budget': 1}})
    gateway._reserve('fantasy', 'league', '')
    clock[0] += 31*60
    gateway._reserve('fantasy', 'league', '')
    gateway._reserve('nba', 'boxes', '')
    stats = gateway.stats()
    assert stats['requests'] == 2 and stats['trend']['recent_30m'] == stats['trend']['previous_30m'] == 1
    with pytest.raises(BudgetExceeded):
        gateway._reserve('nba', 'boxes', '')
    clock[0] += 31*60
    assert gateway.stats()['trend']['recent_30m'] == 0


def test_watchdog_marks_only_its_actual_daemon_invocation_and_keeps_crashes_unfinished(tmp_path):
    store = SQLiteStore(tmp_path/'state.sqlite3')
    inspection = lambda: SimpleNamespace(returncode=0, stdout=f'pid = {os.getpid()}\nruns = 17\n')
    result = watchdog.run_watchdog_command(store, now=NOW, inspect=inspection,
        runner=lambda *a, **k: {'alerts': [{'name': 'test'}], 'notification_errors': []})
    saved = store.get_preference('watchdog_execution')
    assert result['alerts'] and saved['state'] == 'complete' and saved['launchd_runs'] == 17
    def crash(*a, **k):raise RuntimeError('simulated crash')
    with pytest.raises(RuntimeError):
        watchdog.run_watchdog_command(store, now=NOW, inspect=inspection, runner=crash)
    assert store.get_preference('watchdog_execution')['state'] == 'running'
    # A manual invocation cannot overwrite the daemon's last marker.
    watchdog.run_watchdog_command(store, now=NOW, inspect=lambda: SimpleNamespace(returncode=0, stdout='pid = 0\nruns = 18\n'),
        runner=lambda *a, **k: {'alerts': []})
    assert store.get_preference('watchdog_execution')['state'] == 'running'
    store.close()


def test_jobs_only_labels_completed_matching_watchdog_run_as_alerts(tmp_path):
    (tmp_path/'local.fantasy-lab-watchdog.plist').write_bytes(plistlib.dumps({'Label': 'local.fantasy-lab-watchdog'}))
    marker = dict(state='complete', launchd_runs=17, started_at=(NOW-timedelta(seconds=10)).isoformat(),
                  finished_at=(NOW-timedelta(seconds=2)).isoformat(), alerts_count=1)
    def result(runs, saved):
        return jobs.launch_status('watchdog', NOW, agents=tmp_path, watchdog_execution=saved,
            inspect=lambda _: SimpleNamespace(returncode=0, stdout=f'state = not running\nruns = {runs}\nlast exit code = 1\n'))['result']
    assert result(17, marker) == 'Alerts'
    assert result(18, marker) == 'Failed'  # A subsequent crash before Python initializes.
    assert result(17, {**marker, 'state': 'running'}) == 'Failed'
    assert result(17, {}) == 'Failed'


def test_read_trend_pages_once_per_pacific_day_and_retries_failed_delivery(monkeypatch):
    store = SQLiteStore()
    failures = {'espn-read-budget': {'message': 'rising', 'fix': 'inspect callers'}}
    monkeypatch.setattr(watchdog, 'check_expectations', lambda *a, **k: failures)
    calls = []
    def notify(alert):calls.append(alert['name']);return len(calls)>1
    first = watchdog.run_watchdog(store, now=NOW, notifier=notify)
    assert first['notification_errors'] == ['espn-read-budget']
    watchdog.run_watchdog(store, now=NOW+timedelta(minutes=30), notifier=notify)
    watchdog.run_watchdog(store, now=NOW+timedelta(hours=1), notifier=notify)
    assert len(calls) == 2
    watchdog.run_watchdog(store, now=NOW+timedelta(days=1), notifier=notify)
    assert len(calls) == 3
    store.close()


def test_essential_operations_alerts_reach_the_phone(monkeypatch):
    calls = []
    monkeypatch.setattr('courtside.out_starter.push', lambda title, text, **kw: calls.append((title, text, kw)) or True)
    assert watchdog.notify({'name': 'auto-lineup', 'message': 'No recent run', 'fix': 'Inspect scheduler'})
    assert calls == [('Courtside: auto-lineup', 'No recent run Inspect scheduler', {'priority': 'high'})]
