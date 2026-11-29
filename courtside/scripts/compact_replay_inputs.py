#!/usr/bin/env python3
"""Moves inline replay inputs in add_path_plans into replay_parts, one verified row at a time.

    scripts/compact_replay_inputs.py [--db PATH]            # dry run: parts built in memory, nothing written
    scripts/compact_replay_inputs.py [--db PATH] --apply

A row is rewritten only after its inputs rebuild byte for byte from the stored parts. Each row is its own short
transaction, and the table's append-only trigger is lifted only inside it. Space is reused by new pages; run
VACUUM separately to shrink the file.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside.saved_evidence import append_only, canonical, init_evidence, replay_inputs, store_replay  # noqa: E402

DEFAULT_DB = Path.home() / '.local/share/courtside/courtside.sqlite3'
KEY = 'account_id=? AND season=? AND captured_at=?'


def compact(db: sqlite3.Connection, parts: sqlite3.Connection, apply: bool, log=print) -> dict:
    keys = db.execute('SELECT account_id, season, captured_at FROM add_path_plans ORDER BY captured_at').fetchall()
    done = skipped = before = after = 0
    started = time.monotonic()
    for n, key in enumerate(keys, 1):
        raw = db.execute(f'SELECT payload FROM add_path_plans WHERE {KEY}', key).fetchone()[0]
        saved = json.loads(raw)
        if saved.get('replay_inputs') is None:
            skipped += 1
            continue
        inputs = saved.pop('replay_inputs')
        parts.execute('BEGIN IMMEDIATE')
        try:
            saved['replay_ref'] = store_replay(parts, inputs, key[2])
            if canonical(replay_inputs(parts, saved)) != canonical(inputs):
                raise ValueError(f'rebuild differs for {key}')
            new = canonical(saved).decode()
            if apply:
                parts.execute('DROP TRIGGER add_path_plans_no_update')
                parts.execute(f'UPDATE add_path_plans SET payload=?, content_hash=? WHERE {KEY}',
                              (new, hashlib.sha256(new.encode()).hexdigest(), *key))
                append_only(parts, 'add_path_plans')
            parts.execute('COMMIT')
        except BaseException:
            parts.execute('ROLLBACK')
            raise
        done += 1
        before, after = before + len(raw), after + len(new)
        if n % 100 == 0:
            log(f'{n}/{len(keys)} rows, {done} compacted, {time.monotonic() - started:.0f}s')
    stored = parts.execute('SELECT COALESCE(SUM(length(body)), 0), COUNT(*) FROM replay_parts').fetchone()
    return {'rows': len(keys), 'compacted': done, 'without_inputs': skipped, 'applied': apply,
            'payload_bytes_before': before, 'payload_bytes_after': after,
            'replay_parts_bytes': stored[0], 'replay_parts': stored[1]}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--db', type=Path, default=DEFAULT_DB)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args(argv)
    if args.apply:
        db = sqlite3.connect(args.db, isolation_level=None, timeout=30)
        init_evidence(db)
        parts = db
    else:
        db = sqlite3.connect(f'file:{args.db}?mode=ro', uri=True)
        parts = sqlite3.connect(':memory:', isolation_level=None)
        init_evidence(parts)
    try:
        print(json.dumps(compact(db, parts, args.apply)), flush=True)
    finally:
        db.close()
        parts.close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
