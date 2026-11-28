"""Published NBA release backfill. Research only; no model or application readers.

Catalogues are frozen before downloads. Files are create-only with checksum manifests;
source names and URLs survive in the manifest. No guessed season URLs or retries.
"""
from __future__ import annotations

import hashlib
import json
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path

from .dataverse import write_new

GIB = 1024 ** 3


def check_space(root: Path, incoming: int, *, limit: int = 40 * GIB, reserve: int = 50 * GIB) -> None:
    used = sum(p.stat().st_size for p in root.rglob('*') if p.is_file())
    if used + incoming > limit or shutil.disk_usage(root).free - incoming < reserve:
        raise ValueError('research store limit or free disk reserve would be exceeded')


def select_assets(releases: list[dict]) -> list[dict]:
    """Keep every NBA family/season, preferring parquet over duplicate serializations."""
    selected = []
    for release in releases:
        tag = release['tag_name']
        if 'nba' not in tag.lower() or 'wnba' in tag.lower():
            continue
        assets = release['assets']
        parquet = {Path(a['name']).stem for a in assets if a['name'].endswith('.parquet')}
        for asset in assets:
            suffix = Path(asset['name']).suffix
            if suffix not in ('.parquet', '.csv', '.json', '.rds', '.zip') or asset['name'] == 'timestamp.json':
                continue
            if suffix != '.parquet' and Path(asset['name']).stem in parquet:
                continue
            selected.append({**asset, 'tag': tag})
    # Large historical event files first, then tracking, then every remaining family.
    def priority(asset):
        tag, name = asset['tag'], asset['name']
        if tag in ('espn_nba_schedules', 'nba_stats_schedules'):
            return (0, name)
        if tag in ('nba_stats_shots', 'espn_nba_shots', 'espn_nba_pbp', 'nba_stats_pbp'):
            return (1, name)
        if 'tracking' in name or 'injury' in tag:
            return (2, name)
        return (3, tag, name)
    # Cover every dataset before spending the remaining budget on older seasons.
    representatives = {}
    for asset in selected:
        family = (asset['tag'], re.sub(r'_\d{4}(?=\.)', '', asset['name']))
        if family not in representatives or asset['name'] > representatives[family]['name']:
            representatives[family] = asset
    first = {a['id'] for a in representatives.values()}
    return sorted(selected, key=lambda a: (a['id'] not in first, priority(a)))


def collect(root: Path, assets: list[dict], *, fetch, pause) -> dict:
    directory = root / 'archive'
    directory.mkdir(exist_ok=True, mode=0o700)
    result = {'stored': 0, 'skipped': 0, 'bytes': 0}
    for asset in assets:
        target = directory / asset['tag'] / (str(asset['id']) + '-' + asset['name'])
        target.parent.mkdir(exist_ok=True, mode=0o700)
        marker = target.with_name(target.name + '.manifest.json')
        if marker.exists():
            previous = json.loads(marker.read_text())
            if previous.get('updated_at') != asset.get('updated_at'):
                stamp = asset['updated_at'].replace(':', '-')
                target = target.parent / stamp / target.name
                target.parent.mkdir(exist_ok=True, mode=0o700)
                marker = target.with_name(target.name + '.manifest.json')
            if marker.exists():
                result['skipped'] += 1
                continue
        check_space(root, asset['size'] * 2)  # leave room for response and atomic write
        pause(2)
        body = fetch(asset['browser_download_url'])
        if len(body) != asset['size']:
            raise ValueError(f"size mismatch for {asset['name']}")
        if asset['name'].endswith('.parquet') and (body[:4] != b'PAR1' or body[-4:] != b'PAR1'):
            raise ValueError('not parquet')
        write_new(target, body)
        write_new(marker, json.dumps({**asset, 'captured_at': datetime.now(timezone.utc).isoformat(), 'sha256': hashlib.sha256(body).hexdigest()}, sort_keys=True).encode())
        result['stored'] += 1
        result['bytes'] += len(body)
    return result
