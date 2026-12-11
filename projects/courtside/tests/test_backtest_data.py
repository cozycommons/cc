"""The pinned backtest archive: synthetic release files only, no network."""
import hashlib
import json

import pytest

from nbastats import backtest_data, clean

BOX = b'PAR1 box 2026 PAR1'
NEW_BOX = b'PAR1 box 2026, replaced upstream PAR1'


def _entry(tag, asset_id, name, body):
    return {'tag': tag, 'id': asset_id, 'name': name, 'size': len(body), 'updated_at': '2026-11-01T00:00:00Z',
            'browser_download_url': f'https://example.test/{tag}/{name}', 'sha256': hashlib.sha256(body).hexdigest()}


def test_fetch_lays_out_files_for_clean_and_resumes(tmp_path, archive_disk_space):
    files = [_entry('espn_nba_player_boxscores', 7, 'player_box_2026.parquet', BOX)]
    calls = []
    result = backtest_data.fetch(tmp_path, files, get=lambda url: calls.append(url) or BOX, pause=lambda s: None)
    assert (result['stored'], result['drifted']) == (1, [])
    assert result['dataset_id'] == backtest_data.dataset_id(files)
    [source] = clean.archive_sources(tmp_path, 'espn_nba_player_boxscores', 'player_box')
    assert source.label == 2026
    again = backtest_data.fetch(tmp_path, files, get=lambda url: pytest.fail('refetched'), pause=lambda s: None)
    assert (again['skipped'], again['dataset_id']) == (1, result['dataset_id'])
    assert len(calls) == 1


def test_a_file_replaced_upstream_is_kept_flagged_and_changes_the_dataset_id(tmp_path, archive_disk_space):
    files = [_entry('espn_nba_player_boxscores', 7, 'player_box_2026.parquet', BOX)]
    result = backtest_data.fetch(tmp_path, files, get=lambda url: NEW_BOX, pause=lambda s: None)
    assert result['drifted'] == ['player_box_2026.parquet']
    assert result['dataset_id'] != backtest_data.dataset_id(files)
    [marker] = (tmp_path / 'archive').rglob('*.manifest.json')
    assert json.loads(marker.read_text())['sha256'] == hashlib.sha256(NEW_BOX).hexdigest()


def test_non_parquet_body_is_refused(tmp_path, archive_disk_space):
    files = [_entry('espn_nba_player_boxscores', 7, 'player_box_2026.parquet', BOX)]
    with pytest.raises(ValueError, match='not a parquet'):
        backtest_data.fetch(tmp_path, files, get=lambda url: b'<html>rate limited</html>', pause=lambda s: None)
    assert not list((tmp_path / 'archive').rglob('*.manifest.json'))


def test_select_keeps_core_families_from_the_start_season_and_seasonless_files():
    manifest = {'files': [_entry('nba_crosswalk', 1, 'nba_player_crosswalk.parquet', BOX),
                          _entry('espn_nba_player_boxscores', 2, 'player_box_2019.parquet', BOX),
                          _entry('espn_nba_player_boxscores', 3, 'player_box_2026.parquet', BOX),
                          _entry('espn_nba_draft', 4, 'draft_2026.parquet', BOX)]}
    assert [e['id'] for e in backtest_data.select(manifest, start=2020)] == [1, 3]
    assert [e['id'] for e in backtest_data.select(manifest, start=2020, everything=True)] == [1, 3, 4]


def test_committed_manifest_pins_public_release_files_only():
    manifest = json.loads(backtest_data.MANIFEST.read_text())
    assert manifest['files'] and manifest['dataset_id'] == backtest_data.dataset_id(manifest['files'])
    for entry in manifest['files']:
        assert set(entry) == set(backtest_data.FIELDS)
        assert entry['browser_download_url'].startswith(
            'https://github.com/sportsdataverse/sportsdataverse-data/releases/download/')
