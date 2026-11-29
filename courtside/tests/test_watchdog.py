import importlib.util
import io
import json
import plistlib
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from courtside import cli, watchdog
from courtside.storage import SQLiteStore

NOW = datetime(2026, 10, 26, 10, tzinfo=watchdog.PACIFIC)  # Monday


def run(store, now=NOW, **changes):
    return store.append_run({"account_id": "one", "mode": "live", "status": "noop",
                             "created_at": now.isoformat(), "date": now.date().isoformat(),
                             "conflicts": [], "plan": {"players": []}, **changes})


def snapshot(root, stamp=NOW):
    (root / 'public').mkdir(exist_ok=True)
    (root / 'public/fantasy-latest.json').write_text(json.dumps({"generated_at": stamp.isoformat()}))


def schedule(store, days=None):
    payload = {"first": "2026-10-20", "through": "2027-04-30", "days": days or {"2026-10-25": []}}
    store.db.execute('INSERT OR REPLACE INTO season_schedules VALUES(?,?,?,?)',
                     (2027, NOW.isoformat(), NOW.isoformat(), json.dumps(payload)))
    store.db.commit()


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    # Installed user jobs must not change a frozen, isolated watchdog fixture.
    monkeypatch.setattr(Path, 'home', classmethod(lambda cls: tmp_path))
    monkeypatch.setattr('urllib.request.urlopen', lambda *a, **k: pytest.fail('watchdog must stay offline'))
    store = SQLiteStore()
    schedule(store)
    snapshot(tmp_path)
    store.heartbeat('monday-review', NOW)
    run(store, NOW.replace(hour=9, minute=55))
    yield store, tmp_path
    store.close()


def check(env, now=NOW):
    store, root = env
    return watchdog.check_expectations(store, now=now, root=root)


def test_all_clear_is_offline(env):
    run(env[0], NOW.replace(hour=9, minute=55))
    assert check(env) == {}


def test_deployment_lag_checked_offline_outside_season(env):
    store, root = env
    agents = root / 'Library/LaunchAgents'
    agents.mkdir(parents=True)
    (agents / 'local.fantasy-lab-deploy.plist').write_text('installed')
    now = NOW.replace(month=8)
    (root / 'deploy.json').write_text(json.dumps({
        'checked_at': now.isoformat(), 'pending_since': (now - timedelta(minutes=11)).isoformat()}))
    assert 'deployment' in check(env, now)


@pytest.mark.parametrize('clock,due', [('06:59', False), ('07:15', False), ('07:16', True),
                                       ('19:00', True), ('19:46', False)])
def test_lineup_freshness_window(env, clock, due):
    store, root = env
    hour, minute = map(int, clock.split(':'))
    now = NOW.replace(hour=hour, minute=minute)
    store.db.execute('DELETE FROM runs')
    snapshot(root, now)
    assert ('auto-lineup' in check(env, now)) is due


def test_evening_stoppage_after_success_and_noop(env):
    store, root = env
    store.db.execute('DELETE FROM runs')
    run(store, NOW.replace(hour=15, minute=30))
    now = NOW.replace(hour=19)
    snapshot(root, now)
    assert 'auto-lineup' in check(env, now)
    run(store, now - timedelta(minutes=5), status='skipped_no_gain')
    assert 'auto-lineup' not in check(env, now)
    run(store, now - timedelta(minutes=1), status='error')
    assert 'auto-lineup' in check(env, now)


@pytest.mark.parametrize('status', ['auth_error', 'error', 'verify_mismatch'])
def test_failed_live_run_resolves_after_a_success(env, status):
    store, _ = env
    store.db.execute("DELETE FROM runs")
    run(store, NOW.replace(hour=9), status=status, plan=None)
    assert status in check(env)['auto-lineup']['message']
    assert status in check(env)['lineup-apply']['message']
    run(store)
    assert 'auto-lineup' not in check(env)
    assert 'lineup-apply' not in check(env)


def test_recovery_needs_same_account_target_and_verified_outcome(env):
    store, root = env
    store.db.execute("DELETE FROM runs")
    failed = NOW.replace(hour=9)
    run(store, failed, status='error', error='schedule gate')
    for changes in ({'account_id': 'two'}, {'date': '2026-10-27'},
                    {'status': 'skipped_locked'}, {'status': 'ok', 'error': 'not verified'}):
        run(store, failed + timedelta(minutes=10), **changes)
    assert 'lineup-apply' in check(env)
    watchdog.run_watchdog(store, now=NOW, root=root, notifier=lambda a: True)
    run(store, failed + timedelta(minutes=20), status='skipped_no_gain')
    run(store, NOW, account_id='two')
    run(store, NOW)
    result = watchdog.run_watchdog(store, now=NOW, root=root, notifier=lambda a: True)
    assert not any(a['name'] in {'auto-lineup', 'lineup-apply'} for a in result['alerts'])


def test_lineup_apply_reports_manual_future_target_and_truncates_error(env):
    store, _ = env
    error = 'HTTP 409: Too many players in the UTIL slot (maximum 3) ' + 'x' * 150
    run(store, NOW.replace(hour=9), status='ok', date='2026-11-02', error=error)
    run(store)  # A later success does not hide the failure.
    failure = check(env)['lineup-apply']
    assert failure['message'] == 'Failed live run: ok: ' + error[:120]
    assert failure['fix'] == 'courtside lineup --dry-run --future-days 0; then retry courtside lineup --apply-lineup'


def test_lineup_apply_uses_pacific_run_day_not_target_day(env):
    store, _ = env
    # 23:59 PDT yesterday is outside today's window, even with today's target.
    run(store, created_at='2026-10-26T06:59:00+00:00', status='error')
    run(store, mode='dry_run', status='error', error='preview failed')
    run(store, NOW + timedelta(minutes=1), status='error')
    assert 'lineup-apply' not in check(env)
    # Midnight PDT belongs to today even when the plan targets another date.
    run(store, created_at='2026-10-26T07:00:00+00:00', date=None,
        plan={'requested': {'date': '2026-11-02'}}, status='error', error='failed at midnight')
    assert 'failed at midnight' in check(env)['lineup-apply']['message']


def test_lineup_apply_ack_stays_visible_and_resets_next_day(env):
    store, root = env
    run(store, status='error', error='HTTP 409')
    calls = []
    notify = lambda a: calls.append(a['name']) or True
    watchdog.run_watchdog(store, now=NOW, root=root, notifier=notify)
    result = watchdog.run_watchdog(store, now=NOW, root=root, ack='lineup-apply', notifier=notify)
    alert = next(a for a in result['alerts'] if a['name'] == 'lineup-apply')
    assert alert['acknowledged_at']
    assert calls.count('lineup-apply') == 1
    tomorrow = (NOW + timedelta(days=1)).replace(hour=0, minute=30)
    result = watchdog.run_watchdog(store, now=tomorrow, root=root, notifier=notify)
    assert not any(a['name'] == 'lineup-apply' for a in result['alerts'])
    run(store, tomorrow, status='error')
    watchdog.run_watchdog(store, now=tomorrow, root=root, notifier=notify)
    assert calls.count('lineup-apply') == 2


def test_dry_runs_future_dates_and_future_timestamps_do_not_satisfy_slot(env):
    store, _ = env
    store.db.execute('DELETE FROM runs')
    run(store, mode='dry_run')
    run(store, date='2026-10-27')
    run(store, NOW + timedelta(hours=1))
    assert 'auto-lineup' in check(env)


@pytest.mark.parametrize('status,from_slot,to_slot,alerts', [('noop', 13, 13, True), ('ok', 13, 0, False),
                                                            ('skipped_locked', 13, 0, True), ('verify_mismatch', 13, 0, True)])
def test_cached_ir_occupant_uses_observed_not_unsubmitted_slot(env, status, from_slot, to_slot, alerts):
    store, _ = env
    run(store, status=status, plan={'players': [{'player_id': 1, 'name': 'Podz', 'injury_status': 'DAY_TO_DAY',
                                               'from_slot': from_slot, 'to_slot': to_slot, 'has_game': False}]})
    assert ('healthy-in-ir' in check(env)) is alerts


def test_healthy_ir_conflict_is_visible(env):
    store, _ = env
    run(store, status='conflict', conflicts=[{'kind': 'healthy_in_ir', 'player_name': 'Podz'}])
    assert 'Podz' in check(env)['healthy-in-ir']['message']


@pytest.mark.parametrize('age,stale', [(119, False), (120, True), (-1, True)])
def test_snapshot_uses_generated_at_and_strict_two_hour_limit(env, age, stale):
    snapshot(env[1], NOW - timedelta(minutes=age))
    assert ('public-snapshot' in check(env)) is stale


@pytest.mark.parametrize('value', ['{}', 'broken', '{"generated_at":"2026-10-26T10:00:00"}'])
def test_invalid_snapshot_fails(env, value):
    (env[1] / 'public/fantasy-latest.json').write_text(value)
    assert 'public-snapshot' in check(env)


def test_brief_due_at_nine_only_if_games_or_slate_unknown(env):
    store, root = env
    schedule(store, {'2026-10-25': [1, 2]})
    assert 'nightly-brief' not in check(env, NOW.replace(hour=8, minute=59))
    assert 'nightly-brief' in check(env, NOW.replace(hour=9))
    (root / 'reports').mkdir()
    (root / 'reports/2026-10-25-manual.md').write_text('manual')
    assert 'nightly-brief' in check(env)
    (root / 'reports/2026-10-25.md').write_text('brief')
    assert 'nightly-brief' not in check(env)


def test_monday_heartbeat_deadline_and_carryover(env):
    store, _ = env
    store.db.execute('DELETE FROM heartbeats')
    # Previous week's completed review is valid until this Monday's deadline.
    store.heartbeat('monday-review', NOW - timedelta(days=7))
    assert 'monday-review' not in check(env, NOW.replace(hour=9, minute=59))
    assert 'monday-review' in check(env)
    assert 'monday-review' in check(env, NOW + timedelta(days=1))
    store.heartbeat('monday-review', NOW + timedelta(days=1))
    assert 'monday-review' not in check(env, NOW + timedelta(days=1))


def test_offseason_skips_expectations(env):
    assert check(env, NOW.replace(year=2027, month=7)) == {}


def test_persistent_ack_resets_only_after_check_passes(env):
    store, root = env
    (root / 'public/fantasy-latest.json').unlink()
    sent = []
    notify = lambda a: sent.append(a['name']) or True
    for _ in range(2):
        watchdog.run_watchdog(store, now=NOW, notifier=notify)
    assert sent == ['public-snapshot', 'public-snapshot']
    acknowledged = watchdog.run_watchdog(store, now=NOW, ack='public-snapshot', notifier=notify)
    assert acknowledged['alerts'][0]['acknowledged_at']
    store.close()
    reopened = SQLiteStore(root / 'courtside.sqlite3')
    try:
        assert reopened.active_alerts()[0]['acknowledged_at']
        watchdog.run_watchdog(reopened, now=NOW, notifier=notify)
        assert len(sent) == 2
        snapshot(root)
        assert watchdog.run_watchdog(reopened, now=NOW, notifier=notify)['alerts'] == []
        (root / 'public/fantasy-latest.json').unlink()
        watchdog.run_watchdog(reopened, now=NOW, notifier=notify)
        assert len(sent) == 3
    finally:
        reopened.close()
    # Fixture owns the original handle, which tolerates a second close.


def test_notification_uses_sound_and_safe_argv(monkeypatch):
    calls = []
    monkeypatch.setattr(watchdog.subprocess, 'run', lambda *a, **k: calls.append((a, k)) or SimpleNamespace(returncode=0))
    alert = {'name': 'test', 'message': 'quoted " message', 'fix': 'command "arg"'}
    assert watchdog.notify(alert)
    cmd = calls[0][0][0]
    assert 'sound name "Sosumi"' in cmd[2]
    assert alert['message'] in cmd[3] and alert['fix'] in cmd[3]
    assert alert['message'] not in cmd[2]


def test_failed_notification_remains_persisted(env):
    store, root = env
    (root / 'public/fantasy-latest.json').unlink()
    result = watchdog.run_watchdog(store, now=NOW, notifier=lambda a: False)
    assert result['notification_errors'] == ['public-snapshot']
    assert store.active_alerts()


def test_heartbeat_cli_and_watchdog_exit(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr('sys.argv', ['courtside', 'heartbeat', 'monday-review'])
    cli.main()
    assert json.loads(capsys.readouterr().out)['name'] == 'monday-review'
    monkeypatch.setattr('sys.argv', ['courtside', 'heartbeat', '--list'])
    cli.main()
    assert json.loads(capsys.readouterr().out)[0]['recorded_at']
    monkeypatch.setattr(watchdog, 'run_watchdog', lambda *a, **k: {'alerts': [{'name': 'test'}]})
    monkeypatch.setattr('sys.argv', ['courtside', 'watchdog'])
    assert cli.main() == 1
    monkeypatch.setattr(watchdog, 'run_watchdog', lambda *a, **k: {'alerts': []})
    assert cli.main() == 0


def test_read_only_api_returns_alerts_only(env):
    from courtside.server import Handler
    store, _ = env
    store.reconcile_alerts({'test': {'message': 'failed', 'fix': 'fix it'}}, NOW)
    handler = object.__new__(Handler)
    handler.path = '/api/watchdog'
    handler.wfile = io.BytesIO()
    handler.send_response = lambda code: None
    handler.send_header = lambda *args: None
    handler.end_headers = lambda: None
    handler._respond(False)
    payload = json.loads(handler.wfile.getvalue())
    assert set(payload) == {'alerts', 'espn_reads', 'autopilot'} and payload['alerts'][0]['name'] == 'test'
    assert payload['autopilot']['read_only'] and payload['autopilot']['owner_only']
    assert payload['autopilot']['mode'] == 'shadow' and 'fake' not in json.dumps(payload)
    assert payload['espn_reads']['requests'] == 0
    assert 'endpoints' in payload['espn_reads']


def test_brief_starts_with_deterministic_watchdog_and_ir_alerts(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location('nightly', Path(__file__).parents[1] / 'scripts/nightly_report.py')
    nightly = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(nightly)
    monkeypatch.setattr(nightly, 'REPORT_DIR', tmp_path)
    monkeypatch.setattr(nightly.subprocess, 'run', lambda *a, **k: SimpleNamespace(returncode=0, stdout=json.dumps({'result': 'Brief body', 'total_cost_usd': .1})))
    context = {'date': '2026-10-26', 'generated_at': NOW.isoformat(),
               'watchdog_alerts': [{'name': 'monday-review', 'message': 'missing', 'fix': 'courtside heartbeat monday-review'}],
               'ir_alert': [{'name': 'Podz', 'injury': 'ACTIVE'}]}
    out = tmp_path / 'brief.md'
    nightly.run_model(context, out)
    text = out.read_text()
    assert text.startswith('**WATCHDOG ALERT')
    assert text.index('HEALTHY IN IR') < text.index('# Fantasy brief') < text.index('Brief body')


def test_launchd_template_is_loadable_and_has_no_restart_loop():
    path = Path(__file__).parents[1] / 'deploy/launchd/local.fantasy-lab-watchdog.plist'
    data = plistlib.loads(path.read_bytes())
    assert data['StartInterval'] == 1800 and data['RunAtLoad'] is True
    assert data['ProgramArguments'][-1] == 'watchdog'
    assert 'KeepAlive' not in data


def test_ir_alert_and_ack_survive_midnight_using_last_cached_roster(env):
    store, root = env
    run(store, plan={'players': [{'player_id': 1, 'name': 'Podz', 'injury_status': 'ACTIVE',
                                  'from_slot': 13, 'to_slot': 13}]})
    watchdog.run_watchdog(store, now=NOW, ack='healthy-in-ir', notifier=lambda a: True)
    tomorrow = (NOW + timedelta(days=1)).replace(hour=0, minute=30)
    snapshot(root, tomorrow)
    result = watchdog.run_watchdog(store, now=tomorrow, notifier=lambda a: True)
    alert = next(a for a in result['alerts'] if a['name'] == 'healthy-in-ir')
    assert alert['acknowledged_at']
    run(store, tomorrow, plan={'players': [{'player_id': 1, 'name': 'Podz', 'injury_status': 'ACTIVE',
                                           'from_slot': 0, 'to_slot': 0}]})
    result = watchdog.run_watchdog(store, now=tomorrow, notifier=lambda a: True)
    assert not any(a['name'] == 'healthy-in-ir' for a in result['alerts'])


def test_opening_day_has_no_previous_night_report_expectation(env):
    assert 'nightly-brief' not in check(env, NOW.replace(day=20))


def test_nightly_reads_persisted_alerts_even_without_http_server(env, monkeypatch):
    store, root = env
    store.reconcile_alerts({'test': {'message': 'failed', 'fix': 'fix it'}}, NOW)
    spec = importlib.util.spec_from_file_location('nightly_alerts', Path(__file__).parents[1] / 'scripts/nightly_report.py')
    nightly = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(nightly)
    monkeypatch.setattr(nightly, 'DATA_DIR', root)
    assert nightly.watchdog_alerts() == [{'name': 'test', 'message': 'failed', 'fix': 'fix it'}]


def test_weekly_heartbeat_expectations_are_data_driven(env, monkeypatch):
    extra = {'weekday': 0, 'deadline': '09:00', 'heartbeat': 'new-review', 'fix': 'courtside heartbeat new-review'}
    monkeypatch.setitem(watchdog.EXPECTATIONS, 'new-review', extra)
    assert 'new-review' in check(env)
    env[0].heartbeat('new-review', NOW)
    assert 'new-review' not in check(env)


def test_slot_grace_uses_pacific_after_dst_ends(env):
    from datetime import timezone
    store, root = env
    before = datetime(2026, 11, 2, 15, 15, tzinfo=timezone.utc)  # 07:15 PST
    store.db.execute('DELETE FROM runs')
    snapshot(root, before)
    assert 'auto-lineup' not in check(env, before)
    assert 'auto-lineup' in check(env, before + timedelta(minutes=1))


def test_previous_season_cache_cannot_disable_watchdog_next_october(env):
    failures = check(env, NOW.replace(year=2027))
    assert {'auto-lineup', 'public-snapshot', 'monday-review'} <= failures.keys()


def test_incoming_offer_alert_identity_acknowledgment_and_resolution(env):
    from courtside import incoming
    store, root = env
    store.db.execute('INSERT INTO accounts VALUES(?,?,?,?,?)', ('one', 'test', 1, 2027, b'not decrypted'))
    account = {'id': 'one', 'season': 2027}
    offer = {'id': 'offer-1', 'verdict': 'decline', 'reason': 'Jared McCain is protected.'}
    store.set_preference(incoming.key(account), {'checked_at': NOW.isoformat(), 'incoming_offers': [offer]})
    calls = []
    result = watchdog.run_watchdog(store, now=NOW, root=root, notifier=lambda a: calls.append(a) or True)
    name = 'incoming-trade:one:2027:offer-1'
    assert [a['name'] for a in result['alerts']] == [name]
    watchdog.run_watchdog(store, now=NOW, root=root, ack=name, notifier=lambda a: calls.append(a) or True)
    assert len(calls) == 1
    store.set_preference(incoming.key(account), {'checked_at': NOW.isoformat(), 'incoming_offers': []})
    assert watchdog.run_watchdog(store, now=NOW, root=root)['alerts'] == []


def test_nightly_incoming_offer_precedes_other_alerts():
    spec = importlib.util.spec_from_file_location('nightly_offers', Path(__file__).parents[1] / 'scripts/nightly_report.py')
    nightly = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(nightly)
    banner = nightly.alert_banner({'incoming_offers': [{'give': [{'name': 'Jared McCain'}],
        'get': [{'name': 'Other player'}], 'verdict': 'decline', 'reason': 'Jared McCain is protected.'}],
        'watchdog_alerts': [{'name': 'test', 'message': 'alert', 'fix': 'review'}]})
    assert banner.startswith('**TRADE OFFER — Jared McCain for Other player: decline.')


def test_publish_calendar_guard_is_visible_even_before_snapshot_ages_out(env):
    store,root=env
    store.set_preference('publish_status',{'reason':'missing_matchup_calendar','message':'do not echo arbitrary text'})
    failure=watchdog.check_expectations(store,now=NOW,root=root)['public-snapshot']
    assert 'matchup_start' in failure['message'] and 'older code' in failure['message']
    assert 'restart' in failure['message'] and 'arbitrary' not in failure['message']
    store.set_preference('publish_status',{})
    assert 'public-snapshot' not in watchdog.check_expectations(store,now=NOW,root=root)


@pytest.fixture
def weekly_env(env, tmp_path, monkeypatch):
    home = tmp_path / 'home'
    agents = home / 'Library/LaunchAgents'
    agents.mkdir(parents=True)
    (agents / watchdog.EXPECTATIONS['weekly-learn']['installed_plist']).touch()
    monkeypatch.setattr(Path, 'home', lambda: home)
    return env


@pytest.mark.parametrize('now', [datetime(2026, 10, 27, 6, tzinfo=watchdog.PACIFIC),
                                 datetime(2026, 11, 3, 5, 59, tzinfo=watchdog.PACIFIC)])
def test_weekly_learn_skips_due_days_before_first_due(weekly_env, now):
    assert 'weekly-learn' not in check(weekly_env, now)


@pytest.mark.parametrize('recorded,missing', [(None, True), ('2026-11-01T23:59:00-08:00', True),
                                             ('2026-11-02T22:30:00-08:00', False),
                                             ('2026-11-03T06:01:00-08:00', True)])
def test_weekly_learn_tuesday_accepts_only_current_window(weekly_env, recorded, missing):
    now = datetime(2026, 11, 3, 6, tzinfo=watchdog.PACIFIC)
    if recorded:
        weekly_env[0].heartbeat('weekly-learn', datetime.fromisoformat(recorded))
    failures = check(weekly_env, now)
    assert ('weekly-learn' in failures) is missing
    if missing:
        assert '2026-11-03 06:00 PT' in failures['weekly-learn']['message']


def test_monday_review_still_rejects_previous_night_heartbeat(env):
    env[0].heartbeat('monday-review', NOW - timedelta(hours=11))
    assert 'monday-review' in check(env)
    env[0].heartbeat('monday-review', NOW.replace(hour=0))
    assert 'monday-review' not in check(env)


def test_weekly_learn_template_runs_monday_night():
    path = Path(__file__).parents[1] / 'deploy/launchd/local.fantasy-lab-weekly-learn.plist'
    data = plistlib.loads(path.read_bytes())
    assert data['StartCalendarInterval'] == {'Weekday': 1, 'Hour': 22, 'Minute': 15}
    assert 'RunAtLoad' not in data and 'KeepAlive' not in data


def test_read_target_does_not_page_but_a_rising_burn_rate_does(env, monkeypatch):
    from espn import reads
    state = {'requests': 3200, 'budget': 4000, 'hosts': {'dataverse': {'requests': 2229, 'budget': 3500}}}
    monkeypatch.setattr(reads, 'gateway', lambda: SimpleNamespace(stats=lambda: state))
    state['requests'] = 5000
    assert 'espn-read-budget' not in check(env)
    state['trend'] = {'recent_30m': 200, 'previous_30m': 100, 'observed_minutes': 60}
    assert '200 in the last 30 minutes, 100 in the previous 30' in check(env)['espn-read-budget']['message']
    state['trend'] = {'recent_30m': 50, 'previous_30m': 200, 'observed_minutes': 60}
    assert 'espn-read-budget' not in check(env)


@pytest.mark.parametrize('installed,recorded,games,missing', [
    (False, None, [{'id': 1}], False),
    (True, None, [{'id': 1}], True),
    (True, None, [], False),
    (True, '2026-10-25T23:00:00-07:00', [{'id': 1}], True),  # Before today's Pacific midnight.
    (True, '2026-10-26T06:02:00-07:00', [{'id': 1}], False)])
def test_nba_stats_pull_needs_a_heartbeat_today_after_a_slate(env, tmp_path, monkeypatch, installed, recorded, games, missing):
    store, root = env
    home = tmp_path / 'home'
    (home / 'Library/LaunchAgents').mkdir(parents=True)
    if installed:
        (home / 'Library/LaunchAgents' / watchdog.EXPECTATIONS['nba-stats-pull']['installed_plist']).touch()
    monkeypatch.setattr(Path, 'home', lambda: home)
    schedule(store, {'2026-10-25': games})
    if recorded:
        store.heartbeat('nba-stats-pull', datetime.fromisoformat(recorded))
    failure = check(env).get('nba-stats-pull')
    assert bool(failure) == missing
    if failure:
        assert failure['fix'].startswith('courtside stats pull --date 2026-10-25')


def test_view_marks_a_failure_resolved_only_by_a_later_success_for_the_same_day(env):
    from courtside import watchdog_view
    store, _ = env
    store.db.execute("DELETE FROM runs")
    run(store, NOW.replace(hour=9), status='error', error='schedule gate')
    alerts = [{'name': 'lineup-apply', 'message': 'Failed live run: error'},
              {'name': 'auto-lineup', 'message': 'Missing live run after 08:00 PT; Failed live runs: error'}]
    # The fixture's 08:01 success came before the failure, so nothing is resolved yet.
    assert watchdog_view.resolved_at(store, NOW) is None
    run(store, NOW.replace(hour=9, minute=15), status='skipped_unknown_start')
    assert watchdog_view.resolved_at(store, NOW) is None  # a skip fixes nothing
    later = NOW.replace(hour=9, minute=30)
    run(store, later)
    viewed = watchdog_view.annotate(store, alerts, NOW)
    assert viewed[0]['resolved_at'] == later.isoformat()
    assert viewed[1]['resolved_at'] is None  # a missing slot is not fixed by a later run
    # A failed apply for another day is not fixed by today's success.
    run(store, NOW.replace(hour=9, minute=45), status='error', date='2026-11-02')
    run(store, NOW.replace(hour=9, minute=50))
    assert watchdog_view.resolved_at(store, NOW) is None


@pytest.mark.parametrize('state,late', [
    ({}, False),
    ({'last_run': (NOW-timedelta(hours=2)).isoformat(), 'running': True}, False),
    ({'next_run': (NOW+timedelta(minutes=5)).isoformat()}, False),
    ({'next_run': (NOW-timedelta(minutes=30)).isoformat()}, False),
    ({'next_run': (NOW-timedelta(minutes=31)).isoformat()}, True),
    ({'next_run': (NOW-timedelta(hours=1)).isoformat(), 'running': True,
      'last_run': (NOW-timedelta(minutes=5)).isoformat()}, False),
    ({'next_run': (NOW+timedelta(hours=1)).isoformat(), 'running': True,
      'last_run': (NOW-timedelta(minutes=31)).isoformat()}, True),
])
def test_server_workers_stalls_and_fresh_installs(env, state, late):
    store, _ = env
    store.set_preference('job:simulation', state)
    failures = check(env)
    assert ('server-workers' in failures) is late
    if late:
        assert 'simulation' in failures['server-workers']['message']
        assert failures['server-workers']['fix'] == 'launchctl kickstart -k gui/$(id -u)/local.fantasy-lab'


def test_server_worker_alert_ack_and_recovery(env):
    store, root = env
    for name in ('simulation', 'radar'):
        store.set_preference(f'job:{name}', {'next_run': (NOW-timedelta(minutes=31)).isoformat()})
    notifications = []
    def run(ack=None):
        return watchdog.run_watchdog(store, now=NOW, root=root, ack=ack,
                                     notifier=lambda alert: notifications.append(alert) or True)
    alerts = run()['alerts']
    assert len(alerts)==1 and alerts[0]['name']=='server-workers'
    assert all(name in alerts[0]['message'] for name in ('simulation', 'radar'))
    run(ack='server-workers')
    assert len(notifications)==1
    for name in ('simulation', 'radar'):
        store.set_preference(f'job:{name}', {'next_run': (NOW+timedelta(minutes=5)).isoformat()})
    assert run()['alerts']==[]
    store.set_preference('job:radar', {'next_run': (NOW-timedelta(minutes=31)).isoformat()})
    assert run()['alerts'][0]['acknowledged_at'] is None
    assert len(notifications)==2


def test_db_locks_pages_on_todays_new_lock_errors_only(env):
    store, root = env
    (root / 'logs').mkdir(exist_ok=True)
    server, job = root / 'server-error.log', root / 'logs' / 'out-starter.error.log'
    server.write_text('database is locked\n' * 50)  # history before the first check is not today's
    job.write_text('')
    assert 'db-locks' not in check(env)
    with server.open('a') as f:
        f.write('sqlite3.OperationalError: database is locked\n' * 6)
    with job.open('a') as f:
        f.write('sqlite3.OperationalError: database is locked\n' * 4)
    assert 'db-locks' not in check(env)                       # 10 is the limit, not over it
    job.write_text('sqlite3.OperationalError: database is locked\n')  # rotated: read from the start
    failure = check(env)['db-locks']
    assert failure['message'].startswith("11 'database is locked' errors today (limit 10): server-error.log 6")
    assert 'USR1' in failure['fix']
    assert 'db-locks' not in check(env, NOW + timedelta(days=1))  # a new Pacific day starts at zero


def test_errlog_stamps_uncaught_tracebacks(monkeypatch, capsys):
    import sys, threading
    from courtside import errlog
    monkeypatch.setattr(sys, 'excepthook', lambda *a: sys.stderr.write('TRACE\n'))
    monkeypatch.setattr(threading, 'excepthook', lambda args: sys.stderr.write('THREAD\n'))
    errlog.install()
    errlog.install()  # idempotent: one stamp per traceback
    sys.excepthook(ValueError, ValueError('x'), None)
    err = capsys.readouterr().err.splitlines()
    assert len(err) == 2 and err[0].startswith('[20') and err[0].endswith('+00:00]') and err[1] == 'TRACE'
