from datetime import datetime, timedelta, timezone
import io
import json
import urllib.request

import pytest

from espn import reads
from espn.espn_client import EspnClient, EspnAuthError
from courtside.read_cadence import refresh_seconds

NOW = datetime(2026, 11, 2, 12, tzinfo=timezone.utc)


def event(state, hours=0, completed=False):
    return {'date': (NOW+timedelta(hours=hours)).isoformat(),
            'status': {'type': {'state': state, 'completed': completed}}}


def test_game_state_cadence_and_unknowns():
    assert refresh_seconds(now=NOW, payload={'events': []}) == 3600
    assert refresh_seconds(now=NOW, payload={'events': [event('post', completed=True)]}) == 3600
    assert refresh_seconds(now=NOW, payload={'events': [event('pre', 8)]}) == 3600
    assert refresh_seconds(now=NOW, payload={'events': [event('pre', 1.5)]}) == 1800
    assert refresh_seconds(now=NOW, payload={'events': [event('pre', .5)]}) == 300
    assert refresh_seconds(now=NOW, payload={'events': [event('in')]}) == 300
    assert refresh_seconds(now=NOW, payload={'events': [{}]}) == 300


def test_scoreboard_ttl_final_live_pregame_and_unknown(monkeypatch):
    class Frozen(datetime):
        @classmethod
        def now(cls, *args, **kwargs):
            return NOW
    monkeypatch.setattr(reads, 'datetime', Frozen)
    assert reads.scoreboard_ttl({'events': [event('post', completed=True)]}) is None
    assert reads.scoreboard_ttl({'events': [event('in')]}) == 60
    assert reads.scoreboard_ttl({'events': [event('pre', 8)]}) == 7200
    assert reads.scoreboard_ttl({'events': [event('pre', .5)]}) == 1800
    assert reads.scoreboard_ttl({'events': [event('pre', -1)]}) == 60
    assert reads.scoreboard_ttl({'events': []}) == 7200


def test_workers_share_base_static_daily_and_cli_cache(monkeypatch):
    requests = []
    def transport(request, **kwargs):
        requests.append(request.full_url)
        return io.BytesIO(json.dumps({'scoringPeriodId': 10, 'seasonId': 2027, 'teams': []}).encode())
    monkeypatch.setattr(urllib.request, 'urlopen', transport)
    clients = [EspnClient('cookie', 'swid', 1, 2027) for _ in range(3)]
    for client, views in zip(clients, [
        ['mSettings', 'mTeam', 'mRoster', 'mMatchupScore', 'mScoreboard'],
        ['mSettings', 'mTeam', 'mRoster', 'mMatchupScore', 'mScoreboard', 'mDraftDetail'],
        ['mSettings', 'mTeam', 'mRoster']]):
        assert client.get_league(views)['scoringPeriodId'] == 10
    assert len(requests) == 2
    assert sum('mSettings' in url for url in requests) == 1
    assert reads.gateway().stats()['requests'] == 2


def test_auth_html_latches_until_credentials_change(monkeypatch):
    requests = []
    def transport(request, **kwargs):
        requests.append(request)
        return io.BytesIO(b'<html>login</html>' if len(requests) == 1 else b'{}')
    monkeypatch.setattr(urllib.request, 'urlopen', transport)
    for _ in range(2):
        with pytest.raises(EspnAuthError):
            EspnClient('old', 'swid', 1, 2027).get_league(['mTeam'])
    assert len(requests) == 1
    assert EspnClient('new', 'swid', 1, 2027).get_league(['mTeam']) == {}
    assert len(requests) == 2
    assert b'old' not in reads.gateway().path.read_bytes()


def test_post_invalidation_and_fresh_context_never_reuses_preview(monkeypatch):
    calls = []
    def transport(request, **kwargs):
        calls.append(request.get_method())
        return io.BytesIO(json.dumps({'version': len(calls)}).encode())
    monkeypatch.setattr(urllib.request, 'urlopen', transport)
    client = EspnClient('private', 'swid', 1, 2027)
    monkeypatch.setattr(client, '_pace', lambda: None)
    assert client.get_league(['mTeam']) == {'version': 1}
    assert client.get_league(['mTeam']) == {'version': 1}
    with client.fresh_reads():
        assert client.get_league(['mTeam']) == {'version': 2}
        client._post(client.transactions_url(), {})
        assert client.get_league(['mTeam']) == {'version': 4}
    assert client.get_league(['mTeam']) == {'version': 5}
    assert calls == ['GET', 'GET', 'POST', 'GET', 'GET']


def test_authenticated_opener_does_not_follow_redirects(monkeypatch):
    # Read the actual implementation, outside the globally injected fake opener.
    import importlib
    module = importlib.reload(reads)
    captured = []
    def build(handler):
        assert handler.redirect_request(None, None, 302, '', {}, 'https://other.test/') is None
        class Opener:
            def open(self, request, **kwargs):
                captured.append(request)
                return io.BytesIO(b'{}')
        return Opener()
    monkeypatch.setattr(urllib.request, 'build_opener', build)
    assert EspnClient('private', 'swid', 1, 2027).get_league(['mTeam']) == {}
    assert len(captured) == 1


def test_mixed_slate_with_started_pre_game_never_freezes_for_hours(monkeypatch):
    class Frozen(datetime):
        @classmethod
        def now(cls, *args, **kwargs):
            return NOW
    monkeypatch.setattr(reads, 'datetime', Frozen)
    assert reads.scoreboard_ttl({'events': [event('pre', -.1), event('pre', 3)]}) == 60


def test_late_west_coast_game_keeps_collectors_fast(monkeypatch):
    from courtside import read_cadence
    late = datetime(2026, 11, 3, 5, tzinfo=timezone.utc)  # midnight ET
    def cached(day):
        return {'events': [event('in')]} if day.isoformat() == '2026-11-02' else {'events': []}
    monkeypatch.setattr(read_cadence, 'cached_scoreboard', cached)
    assert read_cadence.refresh_seconds(now=late) == 300


def test_image_rejection_does_not_latch_fantasy_credentials(monkeypatch):
    from types import SimpleNamespace
    import urllib.error
    def image(*a, **k):
        raise urllib.error.HTTPError('https://espn.com/logo', 403, '', {}, io.BytesIO())
    monkeypatch.setattr(urllib.request, 'build_opener', lambda *a: SimpleNamespace(open=image))
    client = EspnClient('private', 'swid', 1, 2027)
    with pytest.raises(OSError):
        client.get_image('https://espn.com/logo')
    assert reads.gateway().stats()['auth_latches'] == 0
    monkeypatch.setattr(urllib.request, 'urlopen', lambda *a, **k: io.BytesIO(b'{}'))
    assert client.get_league(['mTeam']) == {}


def test_static_response_cannot_supply_stale_status(monkeypatch):
    def transport(request, **kwargs):
        payload = {'settings': {}, 'status': {'currentScoringPeriod': 1}} if 'mSettings' in request.full_url else {'scoringPeriodId': 20, 'seasonId': 2027, 'teams': []}
        return io.BytesIO(json.dumps(payload).encode())
    monkeypatch.setattr(urllib.request, 'urlopen', transport)
    result = EspnClient('private', 'swid', 1, 2027).get_league(['mSettings', 'mRoster', 'mTeam'])
    assert 'status' not in result and result['scoringPeriodId'] == 20


def test_radar_refreshes_free_agents_at_least_every_15_minutes(monkeypatch):
    from courtside import radar, read_cadence
    scheduled = []
    def stop(delay):
        raise StopIteration
    monkeypatch.setattr(radar, 'run_once', lambda: None)
    monkeypatch.setattr(radar, 'jittered', lambda seconds: seconds)
    monkeypatch.setattr(radar.jobs, 'next_run', lambda name, delay: scheduled.append(delay))
    monkeypatch.setattr(read_cadence, 'refresh_seconds', lambda: 3600)
    monkeypatch.setattr(radar.time, 'sleep', stop)
    monkeypatch.setattr(radar.time, 'monotonic', lambda: 0.0)  # An instant run; slow runs: tests/test_radar.py.
    with pytest.raises(StopIteration):
        radar.worker()
    assert scheduled == [900]   # Sleeps in presence-check steps (test_radar_presence.py).


def test_hard_refresh_rereads_this_threads_fantasy_reads_without_the_reserve(monkeypatch):
    import threading
    calls, flags = [], []
    def transport(request, **kwargs):
        calls.append(request.get_method())
        return io.BytesIO(json.dumps({'version': len(calls)}).encode())
    monkeypatch.setattr(urllib.request, 'urlopen', transport)
    real = reads.ReadGateway.get
    def spy(self, url, **kwargs):
        flags.append((kwargs.get('refresh'), kwargs.get('critical')))
        return real(self, url, **kwargs)
    monkeypatch.setattr(reads.ReadGateway, 'get', spy)
    client = EspnClient('private', 'swid', 1, 2027)
    monkeypatch.setattr(client, '_pace', lambda: None)
    assert client.get_league(['mTeam']) == {'version': 1}
    with reads.refreshed():
        assert client.get_league(['mTeam']) == {'version': 2}
        other = []
        thread = threading.Thread(target=lambda: other.append(client.get_league(['mTeam'])))
        thread.start(); thread.join()
        assert other == [{'version': 2}]  # Another thread reads the stored refresh from cache.
        with client.fresh_reads():  # Transaction reads stay fresh and critical inside a refresh.
            assert client.get_league(['mTeam']) == {'version': 3}
    assert client.get_league(['mTeam']) == {'version': 2}
    assert calls == ['GET', 'GET', 'GET']
    assert flags == [(False, False), (True, False), (False, False), (False, True), (False, False)]


def test_roster_watch_reread_feeds_workers_but_fresh_reads_bypass_it(monkeypatch):
    calls = []
    def transport(request, **kwargs):
        calls.append(request.full_url)
        return io.BytesIO(json.dumps({'settings': {}, 'teams': [], 'version': len(calls)}).encode())
    monkeypatch.setattr(urllib.request, 'urlopen', transport)
    client = EspnClient('private', 'swid', 1, 2027)
    views = ['mTeam', 'mRoster', 'mSettings']
    # The watcher always rereads today's snapshot; a worker then reuses it instead of a GET.
    assert client.get_league(views)['version'] == 2
    assert client.get_league(views, refresh=True)['version'] == 3
    assert client.get_league(views)['version'] == 3 and len(calls) == 3
    with client.fresh_reads():  # Transaction paths never take the shared snapshot.
        assert client.get_league(views)['version'] > 3
