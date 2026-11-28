#!/usr/bin/env python3
"""One-off, bounded all-family NBA backfill; no app DB, login, tokens, or retries.

Usage: python scripts/nba_archive_collect.py [--collect]
The named breadth-2026-11 study raises today's Dataverse bucket to 3500 GETs. It never
draws from ESPN's 4000; on other days Dataverse keeps its 60 GET limit.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from espn.reads import gateway
from espn.read_gateway import GatewayError
from nbastats.archive import check_space, collect, select_assets
from nbastats.dataverse import write_new
from nbastats.store import path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--collect', action='store_true')
    parser.add_argument('--catalog', type=Path, help='resume a frozen combined release catalog')
    args = parser.parse_args()
    root = path().parent
    check_space(root, 0)
    g = gateway()
    g.set_host_budget('dataverse', 3500)
    def fetch(url):
        return g.get(url, host='dataverse', endpoint='nba-breadth-2026-11', ttl=0,
                     timeout=60, max_bytes=256 * 1024 * 1024, headers={'User-Agent': 'Courtside-private-research'},
                     decode=lambda b: b, result_type='bytes')
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    catalog = root / 'catalog'
    catalog.mkdir(exist_ok=True, mode=0o700)
    releases = json.loads(args.catalog.read_text()) if args.catalog else []
    for page in range(1, 11):
        if args.catalog:
            break
        body = fetch(f'https://api.github.com/repos/sportsdataverse/sportsdataverse-data/releases?per_page=100&page={page}')
        write_new(catalog / f'{stamp}-{page}.json', body)
        rows = json.loads(body)
        releases.extend(rows)
        if len(rows) < 100:
            break
    else:
        raise ValueError('catalog exceeds ten pages; inspect before extending budget')
    if not args.catalog:
        write_new(catalog / f'{stamp}-combined.json', json.dumps(releases).encode())
    assets = select_assets(releases)
    print(json.dumps({'assets': len(assets), 'bytes': sum(a['size'] for a in assets)}, sort_keys=True), flush=True)
    if args.collect:
        # The advertised full size is checked before the first download.
        check_space(root, sum(a['size'] for a in assets))
        try:
            result = collect(root, assets, fetch=fetch, pause=time.sleep)
        except (GatewayError, ValueError, OSError) as error:
            result = {'status': 'stopped', 'reason': str(error)}
        else:
            result['status'] = 'complete'
        write_new(catalog / f'{stamp}-result.json', json.dumps(result).encode())
        print(json.dumps(result), flush=True)
        from nba_data_inventory import inventory
        write_new(catalog / f'{stamp}-inventory.md', inventory(root).encode())
        if result['status'] != 'complete':
            raise SystemExit(1)


if __name__ == '__main__':
    main()
