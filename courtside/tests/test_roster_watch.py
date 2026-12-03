import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from courtside import jobs, roster_refresh, roster_watch as watch
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 5, 12, tzinfo=timezone.utc)
ACCOUNT = {'id': 'test', 'season': 2027, 'league_id': 1, 'swid': 'fake', 'espn_s2': 'fake'}


def payload(player=1, slot=0):
    return {'teams': [{'id': 1, 'roster': {'entries': [
        {'playerId': player, 'lineupSlotId': slot, 'playerPoolEntry': {'player': {'id': player}}}]} }]}


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    result = SQLiteStore()
    result.save_account(ACCOUNT)
    monkeypatch.setattr(watch, 'auth_scope', lambda cookie: 'scope')
    monkeypatch.setattr(watch, 'gateway', lambda: SimpleNamespace(invalidate=lambda scope, **kw: None))
    monkeypatch.setattr(watch, '_viewed_at', None)  # The roster-sync route marks the app open.
    yield result
    result.close()


def check(store, data, now=NOW):
    client = SimpleNamespace(get_league=lambda views, **kw: data, _headers=lambda: {'Cookie': 'fake'})
    return watch.check(store, ACCOUNT, now=now, client=client)


def test_poll_detects_membership_without_reacting_to_slot_or_score_changes(store):
    assert check(store, payload())
    state = store.get_preference(watch.key(ACCOUNT))
    assert set(state['jobs']) == set(watch.ORDER)
    assert not check(store, payload(2), NOW+timedelta(seconds=239))
    assert not check(store, payload(slot=12), NOW+timedelta(seconds=240))
    assert store.get_preference(watch.key(ACCOUNT))['changed_at'] == NOW.isoformat()
    assert check(store, payload(2), NOW+timedelta(seconds=480))
    assert watch.annotate(store, {'as_of': NOW.isoformat()}, 'radar')['stale']
    assert not any(secret in json.dumps(watch.report(store)) for secret in ('fake', 'espn_s2', 'Cookie'))


def test_full_backlog_drains_through_two_job_capacity_and_survives_restart(store, monkeypatch):
    check(store, payload())
    held = []
    calls = []
    clock = [NOW]
    monkeypatch.setattr(jobs, 'utcnow', lambda: clock[0])
    def runner(name):
        calls.append(name)
        jobs.update(name, last_run=clock[0].isoformat(), finished_at=clock[0].isoformat(), result='Done')
        return {'ok': True}
    monkeypatch.setattr(jobs, 'runner', runner)
    state = watch.drain(store, ACCOUNT, now=NOW, start=held.append)
    assert [name for name, entry in state['jobs'].items() if entry['state'] == 'submitted'] == ['simulation', 'radar']
    assert len(held) == 2
    # A fresh connection/process view retains both waiting jobs.
    other = SQLiteStore()
    try:
        for _ in range(4):
            while held:
                held.pop(0)()
            clock[0] += timedelta(seconds=5)
            watch.drain(other, ACCOUNT, now=clock[0], start=held.append)
        assert sorted(calls) == sorted(watch.ORDER)
        assert watch.report(other)['pending'] == list(roster_refresh.KINDS)
        assert not watch.annotate(other, {}, 'radar').get('stale')
    finally:
        other.close()
        while held:
            held.pop(0)()


def test_skipped_capture_and_cooldown_remain_pending_until_success(store, monkeypatch):
    check(store, payload())
    state = store.get_preference(watch.key(ACCOUNT))
    state['jobs'] = {'radar': {'state': 'pending'}}
    store.set_preference(watch.key(ACCOUNT), state)
    held = []
    monkeypatch.setattr(jobs, 'runner', lambda name: jobs.update(name, result='Skipped', last_run=NOW.isoformat()))
    watch.drain(store, ACCOUNT, now=NOW, start=held.append)
    held.pop()()
    state = watch.drain(store, ACCOUNT, now=NOW+timedelta(seconds=5), start=held.append)
    assert state['jobs']['radar']['state'] == 'pending'
    assert not held
    later = NOW+timedelta(seconds=121)
    monkeypatch.setattr(jobs, 'runner', lambda name: jobs.update(name, result='Done', last_run=later.isoformat(), finished_at=later.isoformat()))
    watch.drain(store, ACCOUNT, now=later, start=held.append)
    held.pop()()
    watch.drain(store, ACCOUNT, now=later, start=held.append)
    assert 'radar' not in watch.report(store)['pending']


def test_check_failure_retains_backlog_and_does_not_retry_every_tick(store):
    check(store, payload())
    def fail(views, **kw):
        raise ValueError('Cookie secret')
    client = SimpleNamespace(get_league=fail)
    later = NOW+timedelta(seconds=240)
    with pytest.raises(ValueError):
        watch.check(store, ACCOUNT, now=later, client=client)
    assert watch.report(store)['pending'] == list(watch.ORDER)+list(roster_refresh.KINDS)
    assert 'Cookie' not in watch.report(store)['error']
    assert watch.check(store, ACCOUNT, now=later+timedelta(seconds=5), client=client) is False
    with pytest.raises(KeyError):
        check(store, {'teams': [{'id': 1}]}, later+timedelta(seconds=240))


def test_new_change_during_capture_cannot_be_acknowledged_by_old_completion(store, monkeypatch):
    check(store, payload())
    held = []
    monkeypatch.setattr(jobs, 'runner', lambda name: jobs.update(name, result='Done', last_run=NOW.isoformat(), finished_at=NOW.isoformat()))
    watch.drain(store, ACCOUNT, now=NOW, start=held.append)
    later = NOW+timedelta(seconds=240)
    check(store, payload(2), later)
    while held:
        held.pop()()
    state = store.get_preference(watch.key(ACCOUNT))
    assert all(entry['state'] == 'pending' for entry in state['jobs'].values())


def test_gateway_budget_and_read_only_client_path(store, monkeypatch):
    from espn import reads
    calls = []
    def get(url, **kwargs):
        calls.append((url, kwargs))
        return payload()
    monkeypatch.setattr(reads, 'auth_scope', lambda cookie: 'scope')
    monkeypatch.setattr(reads, 'gateway', lambda: SimpleNamespace(get=get))
    assert watch.check(store, ACCOUNT, now=NOW)
    # Daily static settings, then today's shared snapshot reread for everyone.
    assert len(calls) == 2
    url, policy = calls[1]
    assert 'view=mTeam&view=mRoster' in url
    assert policy['host'] == 'fantasy' and policy['scope'] == 'scope'
    assert policy['critical'] is False and policy['fresh'] is False and policy['refresh'] is True
    assert policy['ttl'] == 240


def test_failed_refresh_recovers_after_successful_manual_run(store):
    check(store, payload())
    later = NOW+timedelta(minutes=10)
    state = store.get_preference(watch.key(ACCOUNT))
    state['jobs'] = {'radar': {'state': 'failed', 'submitted_at': NOW.isoformat(), 'failures': 3}}
    store.set_preference(watch.key(ACCOUNT), state)
    jobs.update('radar', result='Done', last_run=later.isoformat(), finished_at=later.isoformat())
    watch.drain(store, ACCOUNT, now=later)
    assert watch.report(store)['failed'] == []
    assert not watch.annotate(store, {}, 'radar').get('stale')


def test_roster_sync_route_reads_saved_state_without_calling_espn(store, monkeypatch):
    import io
    from courtside.server import Handler
    check(store, payload())
    monkeypatch.setattr(watch, 'check', lambda *a, **kw: pytest.fail('GET must not read ESPN'))
    handler = Handler.__new__(Handler)
    handler.path = '/api/roster-sync'
    handler.wfile = io.BytesIO()
    statuses = []
    handler.send_response = statuses.append
    handler.send_header = lambda *args: None
    handler.end_headers = lambda: None
    handler._respond(False)
    assert statuses == [200]
    result = json.loads(handler.wfile.getvalue())
    assert result['as_of'] == NOW.isoformat()
    assert result['pending'] == list(watch.ORDER)+list(roster_refresh.KINDS)


def test_trades_and_season_keep_membership_queue_backoff(store, monkeypatch):
    """The watcher queues them only through observe; roster_refresh owns their retries."""
    check(store, payload())
    for kind in roster_refresh.KINDS:
        assert roster_refresh.status(store, ACCOUNT, kind)['pending']
    _, token = roster_refresh.claim(store, ACCOUNT, 'trades', NOW)
    roster_refresh.finish(store, ACCOUNT, 'trades', token, NOW, success=False)
    held, calls = [], []
    monkeypatch.setattr(jobs, 'runner', calls.append)
    for step in range(0, 300, 5):
        watch.drain(store, ACCOUNT, now=NOW+timedelta(seconds=step), start=held.append)
        while held:
            held.pop()()
    assert set(calls) == set(watch.ORDER)
    assert 'trades' in watch.report(store)['pending'] and not watch.report(store)['failed']
    assert roster_refresh.claim(store, ACCOUNT, 'trades', NOW+timedelta(seconds=300))[1]


def our_radar(store, ids):
    from courtside import radar
    store.set_preference(radar.key(ACCOUNT), {'as_of': NOW.isoformat(), 'our_team': 1,
                                              'roster_review': [{'id': i} for i in ids]})


def settle(store):
    state = store.get_preference(watch.key(ACCOUNT))
    for entry in state['jobs'].values():
        entry['state'] = 'complete'
    store.set_preference(watch.key(ACCOUNT), state)


def test_requested_check_queues_one_radar_recapture_only_on_a_changed_roster(store):
    check(store, payload())
    our_radar(store, [1])
    settle(store)
    soon = NOW+timedelta(seconds=30)
    assert not check(store, payload(2), soon)  # Not due yet and nothing asked.
    watch.request_check(store, ACCOUNT, soon)
    assert check(store, payload(2), soon)
    jobs_ = store.get_preference(watch.key(ACCOUNT))['jobs']
    assert jobs_['radar'] == {'state': 'pending'}
    # The request is spent: the next tick waits for the normal poll.
    assert not check(store, payload(3), soon+timedelta(seconds=5))
    settle(store)
    our_radar(store, [2])
    watch.request_check(store, ACCOUNT, soon+timedelta(seconds=10))
    assert not check(store, payload(2), soon+timedelta(seconds=10))  # Unchanged roster: nothing queued.
    assert all(e['state'] == 'complete' for e in store.get_preference(watch.key(ACCOUNT))['jobs'].values())


def test_breaker_open_queues_nothing_and_spends_the_request(store):
    from espn.espn_client import EspnError
    check(store, payload())
    settle(store)
    watch.request_check(store, ACCOUNT, NOW)
    reads = []
    def tripped(views, **kw):
        reads.append(views)
        raise EspnError('ESPN read: breaker open')
    client = SimpleNamespace(get_league=tripped)
    with pytest.raises(EspnError):
        watch.check(store, ACCOUNT, now=NOW+timedelta(seconds=5), client=client)
    assert watch.check(store, ACCOUNT, now=NOW+timedelta(seconds=10), client=client) is False
    assert len(reads) == 1
    assert all(e['state'] == 'complete' for e in store.get_preference(watch.key(ACCOUNT))['jobs'].values())


def test_radar_snapshot_behind_espn_is_requeued_once(store):
    check(store, payload(2))
    settle(store)
    our_radar(store, [1])  # A capture that read the old roster after the change was observed.
    later = NOW+timedelta(seconds=240)
    assert not check(store, payload(2), later)
    assert store.get_preference(watch.key(ACCOUNT))['jobs']['radar'] == {'state': 'pending'}
    settle(store)
    assert not check(store, payload(2), later+timedelta(seconds=240))
    assert store.get_preference(watch.key(ACCOUNT))['jobs']['radar']['state'] == 'complete'


def test_open_app_polls_every_minute(store):
    check(store, payload())
    assert not check(store, payload(2), NOW+timedelta(seconds=60))
    watch.viewed(NOW+timedelta(seconds=60))
    assert check(store, payload(2), NOW+timedelta(seconds=60))
    assert not check(store, payload(3), NOW+timedelta(seconds=90))
    assert check(store, payload(3), NOW+timedelta(seconds=120))
    # The app closed two minutes ago: back to the four-minute poll.
    assert not check(store, payload(4), NOW+timedelta(seconds=300))


def test_roster_sync_and_plan_payloads_carry_roster_ids(store):
    check(store, payload(2))
    our_radar(store, [1])
    assert watch.report(store)['roster_ids'] == [2]
    assert watch.snapshot_ids(store, NOW.isoformat()) == [1]
    assert watch.snapshot_ids(store, 'an older capture') is None  # A page built before a recapture.
