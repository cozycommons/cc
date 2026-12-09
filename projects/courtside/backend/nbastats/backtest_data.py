"""The backtest dataset as a pinned list of public SportsDataverse release files.

`research/data/nba-archive-manifest.json` lists every archive file the clean layer reads: its release tag, asset
id, name, download URL, size and SHA-256. `fetch` downloads the listed files into a research store laid out the
way `clean.build` expects (`archive/<tag>/<id>-<name>` plus a `.manifest.json` marker), so anyone can rebuild the
same clean layer with `courtside stats fetch` then `courtside stats clean`.

SportsDataverse replaces a season's files in place while that season runs, so a current-season file can differ
from its pin. Such a file is still stored, under its own update stamp, and reported as drifted; the dataset id
then names the files actually held, so two people compare backtests only when their ids match.
"""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path

from .archive import check_space
from .dataverse import write_new

# The archive families `clean.build` reads; `--all` fetches every family in the manifest.
CORE_TAGS = ('nba_crosswalk', 'espn_nba_schedules', 'nba_stats_schedules', 'espn_nba_player_boxscores',
             'espn_nba_pbp', 'nba_stats_pbp', 'nba_stats_injury_report', 'nba_stats_leaguedash')
MANIFEST = Path(__file__).resolve().parents[2] / 'research/data/nba-archive-manifest.json'
FIELDS = ('tag', 'id', 'name', 'browser_download_url', 'size', 'sha256', 'updated_at')
SEASON = re.compile(r'_(\d{4})\.[a-z]+$')


def season_of(name: str) -> int | None:
    match = SEASON.search(name)
    return int(match[1]) if match else None


def write_manifest(root: Path, path: Path = MANIFEST) -> dict:
    """Pin the newest stored version of every archive file. Public release metadata only."""
    latest: dict[int, dict] = {}
    for marker in sorted((root / 'archive').rglob('*.manifest.json')):
        asset = json.loads(marker.read_text())
        entry = {key: asset[key] for key in FIELDS}
        entry['id'], entry['size'] = int(entry['id']), int(entry['size'])
        if entry['id'] not in latest or entry['updated_at'] > latest[entry['id']]['updated_at']:
            latest[entry['id']] = entry
    files = sorted(latest.values(), key=lambda e: (e['tag'], e['name']))
    body = {'source': 'https://github.com/sportsdataverse/sportsdataverse-data (MIT)',
            'dataset_id': dataset_id(files), 'files': files}
    path.parent.mkdir(parents=True, exist_ok=True)
    # One file per line, so a re-pin diffs as the files that changed.
    rows = ',\n'.join(json.dumps(e, sort_keys=True) for e in files)
    path.write_text(f'{{"source": {json.dumps(body["source"])}, "dataset_id": "{body["dataset_id"]}", '
                    f'"files": [\n{rows}\n]}}\n')
    return {'files': len(files), 'bytes': sum(e['size'] for e in files), 'dataset_id': body['dataset_id']}


def dataset_id(files: list[dict]) -> str:
    digest = hashlib.sha256('\n'.join(f"{e['tag']}/{e['name']} {e['sha256']}" for e in
                                      sorted(files, key=lambda e: (e['tag'], e['name']))).encode())
    return digest.hexdigest()[:16]


def select(manifest: dict, *, start: int, everything: bool = False) -> list[dict]:
    """Core families (or all) from season `start` on; files with no season (crosswalks) always."""
    return [e for e in manifest['files']
            if (everything or e['tag'] in CORE_TAGS) and (season_of(e['name']) or start) >= start]


def fetch(root: Path, files: list[dict], *, get, pause, now=None) -> dict:
    """Store each listed file once, checking its size and hash. Returns counts, drifted names and the dataset id."""
    directory = root / 'archive'
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    result = {'stored': 0, 'skipped': 0, 'bytes': 0, 'drifted': []}
    held = []
    for entry in files:
        target = directory / entry['tag'] / f"{entry['id']}-{entry['name']}"
        marker = target.with_name(target.name + '.manifest.json')
        if marker.exists() and json.loads(marker.read_text()).get('sha256') == entry['sha256']:
            result['skipped'] += 1
            held.append(entry)
            continue
        check_space(root, entry['size'] * 2)
        pause(2)
        body = get(entry['browser_download_url'])
        if entry['name'].endswith('.parquet') and (body[:4] != b'PAR1' or body[-4:] != b'PAR1'):
            raise ValueError(f"{entry['name']}: not a parquet file")
        sha = hashlib.sha256(body).hexdigest()
        stored = {**entry, 'size': len(body), 'sha256': sha,
                  'captured_at': (now or datetime.now(timezone.utc)).isoformat()}
        if sha != entry['sha256']:
            # Replaced upstream since the pin: keep it beside the pinned path, stamped like the collector does.
            stamp = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H-%M-%SZ')
            target = target.parent / stamp / target.name
            marker = target.with_name(target.name + '.manifest.json')
            stored['updated_at'] = stamp
            result['drifted'].append(entry['name'])
        elif len(body) != entry['size']:
            raise ValueError(f"{entry['name']}: size mismatch")
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        write_new(target, body)
        write_new(marker, json.dumps(stored, sort_keys=True).encode())
        result['stored'] += 1
        result['bytes'] += len(body)
        held.append(stored)
    result['dataset_id'] = dataset_id(held)
    return result
