#!/usr/bin/env python3
"""Read-only private store inventory. DuckDB reads parquet footers; no network calls.

Print Markdown to stdout. Rows count snapshots, not unique observations; files and
season labels are reported separately. Never opens the application database.
"""
from __future__ import annotations

import collections
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess


def inventory(root: Path) -> str:
    rows = []
    db = sqlite3.connect(f'file:{root}/stats.sqlite3?mode=ro', uri=True, timeout=30)
    try:
        for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
            cols = [r[1] for r in db.execute(f'pragma table_info("{table}")')]
            dc = next((c for c in ['slate_date', 'game_date', 'GAME_DATE', 'captured_at', 'fetched_at', 'at',
                                   'finished_at'] if c in cols), None)
            count = db.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0]
            dates = db.execute(f'SELECT min("{dc}"),max("{dc}") FROM "{table}"').fetchone() if dc else None
            if table == 'espn_shots':
                dates = db.execute('SELECT min(slate_date),max(slate_date) FROM games JOIN espn_shots USING(event_id)').fetchone()
            size = db.execute('SELECT sum(pgsize) FROM dbstat WHERE name=?', (table,)).fetchone()[0] or 0
            rows.append([table, 'SQLite', ' → '.join(str(d) for d in dates) if dates else 'n/a', count,
                         size, 'Observed dates; not complete seasons'])
    finally:
        db.close()
    groups = collections.defaultdict(list)
    for folder in ('dataverse', 'archive'):
        for file in (root / folder).rglob('*.parquet'):
            name = re.sub(r'^\d+-', '', file.stem)
            name = re.sub(r'@.*', '', name)
            family = re.sub(r'_\d{4}$', '', name)
            label = f'{folder}/{file.relative_to(root / folder).parts[0]}/{family}' if folder == 'archive' else f'{folder}/{family}'
            groups[label].append(file)
    for family, files in sorted(groups.items()):
        literals = ','.join("'" + str(p).replace("'", "''") + "'" for p in files)
        query = f'SELECT sum(num_rows) n FROM parquet_file_metadata([{literals}])'
        count = json.loads(subprocess.check_output(['duckdb', '-json', '-c', query]))[0]['n']
        years = sorted({m[1] for p in files if (m := re.search(r'_(\d{4})(?:@|\.parquet)', p.name))})
        seasons = ','.join(years) or 'unseasoned'
        rows.append([family, 'SportsDataverse', seasons, count, sum(p.stat().st_size for p in files),
                     f'{len(files)} files; snapshot totals; file labels only; see era notes'])
    text = '| Family | Source | Dates / file season end years | Rows | Bytes on disk | Gaps / era |\n'
    text += '| --- | --- | --- | ---: | ---: | --- |\n'
    text += '\n'.join('| ' + ' | '.join(map(str, r)) + ' |' for r in rows)
    text += f'\n\nStore total (including raw data and indexes): {sum(p.stat().st_size for p in root.rglob("*") if p.is_file()):,} bytes.\n'
    return text


if __name__ == '__main__':
    root = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside')) / 'nba-stats'
    print(inventory(root))
