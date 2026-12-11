from datetime import datetime, timezone, timedelta
import pytest
from courtside import roster_refresh as refresh, roster_versions, trades, season
from courtside.storage import SQLiteStore

NOW = datetime(2026, 10, 30, 3, tzinfo=timezone.utc)
ACCOUNT = {'id': 'fixture', 'season': 2027, 'swid': 'owner', 'espn_s2': 'fake', 'league_id': 1}

@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    result = SQLiteStore()
    result.save_account(ACCOUNT)
    yield result
    result.close()


def test_coalesces_changes_and_serializes_reports(store):
    refresh.schedule(store, ACCOUNT, 'first', NOW)
    requested, token = refresh.claim(store, ACCOUNT, 'trades', NOW)
    assert requested and token
    assert refresh.claim(store, ACCOUNT, 'trades', NOW) == (True, None)
    assert refresh.claim(store, ACCOUNT, 'season', NOW) == (True, None)
    refresh.schedule(store, ACCOUNT, 'second', NOW+timedelta(seconds=1))
    refresh.finish(store, ACCOUNT, 'trades', token, NOW, success=True)
    assert refresh.status(store, ACCOUNT, 'trades')['version'] == 'second'
    assert refresh.status(store, ACCOUNT, 'trades')['pending']
    assert refresh.claim(store, ACCOUNT, 'season', NOW+timedelta(seconds=119)) == (True, None)
    assert refresh.claim(store, ACCOUNT, 'season', NOW+timedelta(seconds=120))[1]


def test_repeated_observation_does_not_reset_retry_and_retry_is_bounded(store):
    refresh.schedule(store, ACCOUNT, 'v1', NOW)
    for attempt in range(1, 4):
        at = NOW+timedelta(hours=attempt)
        _, token = refresh.claim(store, ACCOUNT, 'trades', at)
        assert token
        refresh.finish(store, ACCOUNT, 'trades', token, at, success=False)
        refresh.schedule(store, ACCOUNT, 'v1', at)
        assert refresh.status(store, ACCOUNT, 'trades')['attempts'] == attempt
    assert refresh.status(store, ACCOUNT, 'trades')['state'] == 'failed'
    assert not refresh.status(store, ACCOUNT, 'trades')['pending']
    refresh.schedule(store, ACCOUNT, 'v2', NOW+timedelta(hours=5))
    assert refresh.status(store, ACCOUNT, 'trades')['attempts'] == 0


def test_expired_lease_recovered_and_completed_version_not_repeated(store):
    refresh.schedule(store, ACCOUNT, 'v1', NOW)
    assert refresh.claim(store, ACCOUNT, 'trades', NOW)[1]
    _, token = refresh.claim(store, ACCOUNT, 'trades', NOW+timedelta(seconds=refresh.LEASE+1))
    assert token
    refresh.finish(store, ACCOUNT, 'trades', token, NOW, success=True)
    refresh.schedule(store, ACCOUNT, 'v1', NOW)
    assert refresh.claim(store, ACCOUNT, 'trades', NOW) == (False, None)


def test_membership_observation_queues_but_old_observation_and_slot_moves_do_not(store):
    def payload(pid, slot=0):
        return {'teams': [{'id': 3, 'roster': {'entries': [{'playerId': pid, 'lineupSlotId': slot, 'playerPoolEntry': {'player': {'id': pid}}}]}}]}
    version = roster_versions.observe(store, ACCOUNT, payload(1), NOW)
    _, token = refresh.claim(store, ACCOUNT, 'trades', NOW)
    refresh.finish(store, ACCOUNT, 'trades', token, NOW, success=True)
    roster_versions.observe(store, ACCOUNT, payload(1, 12), NOW+timedelta(seconds=1))
    assert refresh.status(store, ACCOUNT, 'trades')['state'] == 'complete'
    roster_versions.observe(store, ACCOUNT, payload(2), NOW+timedelta(seconds=2))
    roster_versions.observe(store, ACCOUNT, payload(1), NOW)
    assert refresh.status(store, ACCOUNT, 'trades')['version'] != version


def test_workers_bypass_regular_cooldown_only_for_queued_change(store, monkeypatch):
    for module, kind in ((trades, 'trades'), (season, 'season')):
        store.set_preference(f'{kind}_status:fixture:2027', {'last_attempt': NOW.isoformat()})
        monkeypatch.setattr(module, 'capture', lambda **kw: {'refreshed': True})
    refresh.schedule(store, ACCOUNT, 'v1', NOW)
    assert trades.run_once(now=NOW) == {'refreshed': True}
    assert trades.run_once(now=NOW) is None
    assert season.run_once(now=NOW) is None
    assert season.run_once(now=NOW+timedelta(seconds=120)) == {'refreshed': True}
    assert not refresh.status(store, ACCOUNT, 'season')['pending']


def test_queue_bootstraps_existing_observation_and_separate_connection_cannot_duplicate(store):
    store.set_preference(roster_versions.key(ACCOUNT), {'version': 'known', 'observed_at': NOW.isoformat()})
    payload = {'teams': [{'id': 3, 'roster': {'entries': []}}]}
    version = roster_versions.observe(store, ACCOUNT, payload, NOW)
    # Simulate upgrading a process with an existing membership registry but no queue.
    store.db.execute('DELETE FROM preferences WHERE key=?', (refresh.key(ACCOUNT),))
    store.db.commit()
    assert roster_versions.observe(store, ACCOUNT, payload, NOW) == version
    assert refresh.status(store, ACCOUNT, 'trades')['pending']
    _, token = refresh.claim(store, ACCOUNT, 'trades', NOW)
    other = SQLiteStore()
    try:
        assert refresh.claim(other, ACCOUNT, 'trades', NOW) == (True, None)
        assert refresh.claim(other, ACCOUNT, 'season', NOW) == (True, None)
    finally:
        other.close()
    refresh.finish(store, ACCOUNT, 'trades', token, NOW, success=False)
    assert refresh.claim(store, ACCOUNT, 'trades', NOW+timedelta(seconds=299)) == (True, None)


def test_failed_job_recovers_when_matching_report_was_generated_manually(store):
    refresh.schedule(store,ACCOUNT,'v1',NOW)
    for attempt in range(1,4):
        at=NOW+timedelta(hours=attempt)
        _,token=refresh.claim(store,ACCOUNT,'trades',at)
        refresh.finish(store,ACCOUNT,'trades',token,at,success=False)
    store.set_preference('trades:fixture:2027',{'roster_version':'v1','model':{'version':'scenario-v2'}})
    assert refresh.status(store,ACCOUNT,'trades')['state']=='complete'
    assert refresh.claim(store,ACCOUNT,'trades',NOW+timedelta(hours=4))==(False,None)
    assert refresh.status(store,ACCOUNT,'trades')['state']=='complete'
    assert not refresh.status(store,ACCOUNT,'trades')['roster_refresh_error']


def test_matching_roster_with_legacy_trade_math_is_regenerated_once(store):
    refresh.schedule(store,ACCOUNT,'v1',NOW)
    store.set_preference('trades:fixture:2027',{'roster_version':'v1','version':'trades-v1'})
    assert refresh.claim(store,ACCOUNT,'trades',NOW)[1]
