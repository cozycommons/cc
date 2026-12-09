import json

import pytest

from nbastats import archive


def test_all_nba_seasons_prefer_parquet_and_exclude_wnba():
    assets = [{'name': f'box_1994.{suffix}', 'id': i} for i, suffix in enumerate(('csv', 'parquet', 'rds'))]
    releases = [{'tag_name': tag, 'assets': assets} for tag in ('espn_nba_player_boxscores', 'espn_wnba_box')]
    selected = archive.select_assets(releases)
    assert len(selected) == 1
    assert selected[0]['name'] == 'box_1994.parquet'


def test_collect_resumes_and_preserves_source_and_hash(tmp_path, archive_disk_space):
    asset = {'tag': 'nba_stats_shots', 'id': 1, 'name': 'shots_1997.parquet',
             'size': 8, 'browser_download_url': 'https://example.test/shots'}
    calls = []
    def fetch(url):
        calls.append(url)
        return b'PAR1PAR1'
    first = archive.collect(tmp_path, [asset], fetch=fetch, pause=lambda _: None)
    second = archive.collect(tmp_path, [asset], fetch=fetch, pause=lambda _: None)
    assert first['stored'] == 1 and second['skipped'] == 1 and len(calls) == 1
    manifest = json.loads(next(tmp_path.rglob('*.manifest.json')).read_text())
    assert manifest['browser_download_url'] == asset['browser_download_url']
    assert len(manifest['sha256']) == 64


def test_bad_download_stops_without_completion(tmp_path, archive_disk_space):
    assets = [{'tag': 'nba', 'id': i, 'name': f'shots_{i}.parquet', 'size': 8,
               'browser_download_url': 'https://example.test'} for i in range(2)]
    calls = []
    def fetch(url):
        calls.append(url)
        return b'bad'
    with pytest.raises(ValueError, match='size mismatch'):
        archive.collect(tmp_path, assets, fetch=fetch, pause=lambda _: None)
    assert len(calls) == 1 and not list(tmp_path.rglob('*.manifest.json'))


def test_disk_limit_checked_before_network(tmp_path, archive_disk_space):
    with pytest.raises(ValueError, match='limit'):
        archive.check_space(tmp_path, 41 * archive.GIB)


def test_historical_markets_missing_is_not_a_pregame_line(tmp_path):
    import importlib.util
    from datetime import datetime, timezone
    from pathlib import Path
    from espn.espn_client import EspnError
    from nbastats.store import StatsStore
    spec = importlib.util.spec_from_file_location('markets', Path(__file__).parents[1] / 'scripts/nba_markets_collect.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    store = StatsStore(tmp_path / 'stats.sqlite3')
    calls = []
    def fetch(url, endpoint):
        calls.append(endpoint)
        raise EspnError('missing', status=404)
    args = dict(fetch=fetch, now=lambda: datetime(2026, 11, 12, tzinfo=timezone.utc), pause=lambda _: None, limit=1)
    events = [{'id': '1', 'date': '2013-01-01T00:00:00Z'}, {'id': '2', 'date': '2013-01-02T00:00:00Z'}]
    try:
        assert module.collect(events, store, **args)['absent'] == 1
        # Lines only: finished games' props are a 404 that would spend an ESPN read each.
        assert calls == ['stats-summary'] and store.counts()['lines'] == 0
        module.collect(events[:1], store, **args)
        assert len(calls) == 1
        def blocked(url, endpoint):
            raise EspnError('throttled', status=429)
        args['fetch'] = blocked
        result = module.collect(events[1:], store, **args)
        assert result['status'] == 'stopped' and store.counts()['errors'] == 1
    finally:
        store.close()
