"""SportsDataverse release files: free public GitHub downloads (data CC BY 4.0), kept as files.

Each file holds a whole season and is replaced upstream about once a day. Every new release
stamp is saved as its own parquet file under `<store>/dataverse/`, never overwritten, so
season-to-date totals (tracking, usage) can be differenced between stamps into per-day
values. Parquet is about 60x smaller than the same rows in SQLite; query it with the DuckDB
CLI, e.g. `read_parquet('dataverse/player_tracking_drives_2027@*.parquet', filename=true)`.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile

from espn.read_gateway import GatewayError

BASE = 'https://github.com/sportsdataverse/sportsdataverse-data/releases/download/'
TRACKING = ('possessions', 'drives', 'catchshoot', 'pullupshot', 'passing', 'rebounding')


def season_year(day):
    """SportsDataverse names seasons by their end year: 2026-27 is 2027."""
    return day.year + 1 if day.month >= 7 else day.year


def assets(season, *, history):
    """(release tag, dataset); the file is `<dataset>_<season>.parquet`.

    ESPN box lines for the current season are already in the store, so only history adds them.
    """
    yield 'nba_stats_injury_report', 'injury_report'
    for measure in TRACKING:
        yield 'nba_stats_leaguedash', f'player_tracking_{measure}'
    yield 'nba_stats_leaguedash', 'player_stats_advanced'
    if history:
        yield 'espn_nba_player_boxscores', 'player_box'


def directory(store):
    root = store.path.parent / 'dataverse'
    root.mkdir(exist_ok=True, mode=0o700)
    return root


def write_new(path, body):
    """Create-only, mode 0600: write a temporary file, then link it into place, so a stored
    file is always complete and never replaced. An identical file is accepted, so a run
    interrupted before its completion mark can still write it."""
    if path.exists():
        if path.read_bytes() != body:
            raise ValueError(f'{path.name} exists with different content')
        return
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.partial-')
    try:
        with os.fdopen(fd, 'wb') as file:
            file.write(body)
        os.chmod(temporary, 0o600)
        os.link(temporary, path)
    finally:
        os.unlink(temporary)


def pull(store, *, fetch, season, history, now):
    """Download files whose release stamp is new; the first failure ends the run (no retries)."""
    result = {'season': season, 'status': 'ok', 'stored': 0, 'skipped': 0, 'bytes': 0}
    root, stamps = directory(store), {}
    for tag, dataset in assets(season, history=history):
        name = f'{dataset}_{season}'
        try:
            if tag not in stamps:
                stamps[tag] = json.loads(fetch(BASE + tag + '/timestamp.json'))['last_updated']
            key = f'{name}@{stamps[tag]}'
            if store.done('dataverse', key, tag):
                result['skipped'] += 1
                continue
            url = f'{BASE}{tag}/{name}.parquet'
            body = fetch(url)
            if body[:4] != b'PAR1' or body[-4:] != b'PAR1':
                raise ValueError('not a parquet file')
            file = root / (name + '@' + re.sub(r'[^0-9A-Za-z]+', '-', stamps[tag]).strip('-') + '.parquet')
            write_new(file, body)
        except (GatewayError, ValueError, KeyError, TypeError, OSError) as error:
            store.error('dataverse', name, tag, now().isoformat(), f'{type(error).__name__}: {error}')
            return {**result, 'status': 'stopped', 'reason': f'{name}: {type(error).__name__}: {error}'}
        meta = {'url': url, 'stamp': stamps[tag], 'file': file.name, 'sha256': hashlib.sha256(body).hexdigest(),
                'bytes': len(body)}
        store.save('dataverse', key, tag, meta, now().isoformat(), {})
        result['stored'] += 1
        result['bytes'] += len(body)
    return result
