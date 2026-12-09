"""pundit-inputs-v1: grade creator takes on the minutes they claim, not the points that follow.

Pre-registered in research/pundit_inputs/protocol.json.

  .venv/bin/python -m research.pundit_inputs.run --dry                 # call counts only, no outcome is read
  .venv/bin/python -m research.pundit_inputs.run --split history --output research/pundit_inputs/results-history-2026-11-22.json

The scoring pass refuses unless the protocol and this runner are committed and clean, and records its
look in research/looks.jsonl before any outcome is computed. It copies pundit_takes and breakout_games
out of the app database (mode=ro) and closes it before computing. Research only: nothing reads it.
"""
from __future__ import annotations

import argparse
from bisect import bisect_right
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sqlite3
import sys
import threading
from zoneinfo import ZoneInfo

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import research_looks  # noqa: E402
from courtside.minutes_trend import box_lines, points, utc  # noqa: E402

PROTOCOL = Path(__file__).with_name('protocol.json')
CODE = [Path(__file__), PROTOCOL, ROOT/'backend/courtside/minutes_trend.py']
STUDY = 'pundit-inputs-v1'
PACIFIC = ZoneInfo('America/Los_Angeles')
DIRECTION = {'add': 1, 'buy': 1, 'stream': 1, 'sell': -1, 'drop': -1}
GROUPS = {'role': {'role_minutes', 'coach_rotation_quote'}, 'teammate': {'teammate_injury'},
          'usage': {'usage_shots'}}
L5_EDGES = (0, 8, 12, 16, 20, 24, 28, 32, 36, 48)
JUMP = 4.0
MIN_CONTROLS = 5
MIN_PLAYERS = 20
MIN_CREATOR_CALLS = 30
USEFUL = 1.0
ALPHA = .05
DRAWS = 10_000
SEED = 20261122
WINDOW = timedelta(days=7)
SETTLE = timedelta(days=8)
RECENT = timedelta(days=30)
SPLITS = {
    'history': ('pundit-inputs:2027-history', datetime(2026, 10, 21, tzinfo=timezone.utc),
                datetime(2026, 11, 23, 8, tzinfo=timezone.utc)),
    'prospective': ('pundit-inputs:2027-prospective', datetime(2026, 11, 23, 8, tzinfo=timezone.utc),
                    datetime(2027, 1, 7, 8, tzinfo=timezone.utc)),
}
PROSPECTIVE_JUDGE = datetime(2027, 1, 15, 8, tzinfo=timezone.utc)


# -- data -------------------------------------------------------------------------------------------

def copy_tables(path: Path) -> sqlite3.Connection:
    """In-memory copy of the two tables; the app database is open only for this short read."""
    source = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=2)
    timer = threading.Timer(60, source.interrupt)
    timer.start()
    try:
        memory = sqlite3.connect(':memory:')
        for table in ('pundit_takes', 'breakout_games'):
            sql = source.execute("SELECT sql FROM sqlite_master WHERE name=?", (table,)).fetchone()[0]
            memory.execute(sql)
            rows = source.execute(f'SELECT * FROM {table}').fetchall()
            if rows:
                memory.executemany(f'INSERT INTO {table} VALUES ({",".join("?"*len(rows[0]))})', rows)
        memory.commit()
        return memory
    finally:
        timer.cancel()
        source.close()


def calls(db: sqlite3.Connection) -> tuple[list[dict], list]:
    """One call per creator, player and Pacific date (earliest take wins); hold has no direction."""
    seen, out, scoring = set(), [], None
    takes = [json.loads(raw) for (raw,) in db.execute('SELECT payload FROM pundit_takes ORDER BY published_at, seq')]
    for take in takes:
        scoring = scoring or (take.get('frozen') or {}).get('scoring')
        pid = take.get('player_id')
        if take.get('origin') == 'seed' or not pid or not take.get('published_at'):
            continue
        at = utc(take['published_at'])
        key = (take.get('creator'), pid, at.astimezone(PACIFIC).date())
        if key in seen:
            continue
        seen.add(key)
        if take.get('stance') not in DIRECTION:
            continue
        mechanisms = {m.get('id') for m in take.get('mechanisms') or [] if isinstance(m, dict)}
        groups = [g for g, ids in GROUPS.items() if mechanisms & ids]
        if not groups:
            continue
        out.append({'creator': take.get('creator'), 'pid': pid, 'at': at, 'stance': take['stance'],
                    'direction': DIRECTION[take['stance']], 'groups': groups,
                    'ahead': ((take.get('labels') or {}).get('take') == 'ahead')})
    return out, scoring or []


# -- features ---------------------------------------------------------------------------------------

def played(games):
    return [g for g in games if not g['dnp'] and g['minutes'] > 0]


def pre_state(games: list[dict], at: datetime) -> dict | None:
    """L5, jump and pre rates from lines observed by publication; None when ineligible."""
    prior = played([g for g in games if g['tip'] < at and g['observed'] <= at])
    if sum(g['tip'] >= at - RECENT for g in prior) < 3:
        return None
    last5, before = prior[-5:], prior[-15:-5]
    l5 = sum(g['minutes'] for g in last5)/len(last5)
    p10 = sum(g['minutes'] for g in before)/len(before) if len(before) >= 3 else None
    return {'l5': l5, 'jump': None if p10 is None else l5 - p10, 'games': last5}


def window_state(games: list[dict], at: datetime) -> dict | None:
    after = played([g for g in games if at < g['tip'] <= at + WINDOW])
    if len(after) < 2:
        return None
    return {'n7': sum(g['minutes'] for g in after)/len(after), 'games': after}


def rate(games):
    minutes = sum(g['minutes'] for g in games)
    return sum(g['fga'] for g in games)/minutes if minutes else None


def fpts(games, scoring):
    values = [points(g['stats'], scoring) for g in games] if scoring else []
    return None if not values or None in values else sum(values)/len(values)


def outcome(games: list[dict], at: datetime, scoring) -> dict | None:
    pre = pre_state(games, at)
    win = pre and window_state(games, at)
    if not win:
        return None
    pre_rate, win_rate = rate(pre['games']), rate(win['games'])
    pre_fp, win_fp = fpts(pre['games'], scoring), fpts(win['games'], scoring)
    return {'l5': pre['l5'], 'jump': pre['jump'], 'minutes': win['n7'] - pre['l5'],
            'shots': None if pre_rate is None or win_rate is None else win_rate - pre_rate,
            'fpts': None if pre_fp is None or win_fp is None else win_fp - pre_fp}


def cell(l5: float, jump: float | None) -> tuple:
    bucket = min(max(bisect_right(L5_EDGES, l5) - 1, 0), len(L5_EDGES) - 2)
    trend = 'unknown' if jump is None else 'down' if jump <= -JUMP else 'up' if jump >= JUMP else 'flat'
    return bucket, trend


def expected(controls: list[dict], key: tuple, metric: str) -> tuple[float | None, str]:
    """Mean change of matched controls: full cell, then the L5 bucket alone, else None."""
    full = [c[metric] for c in controls if c['cell'] == key and c[metric] is not None]
    if len(full) >= MIN_CONTROLS:
        return sum(full)/len(full), 'cell'
    wide = [c[metric] for c in controls if c['cell'][0] == key[0] and c[metric] is not None]
    if len(wide) >= MIN_CONTROLS:
        return sum(wide)/len(wide), 'l5_bucket'
    return None, 'none'


def grade(rows: list[dict], lines: dict, scoring) -> tuple[list[dict], dict]:
    """Signed excess per call and metric against controls evaluated at the same instant."""
    cache, graded, dropped = {}, [], defaultdict(int)
    for row in rows:
        own = outcome(lines.get(row['pid'], []), row['at'], scoring)
        if own is None:
            dropped['ineligible'] += 1
            continue
        if row['at'] not in cache:
            cache[row['at']] = {}
            for pid, games in lines.items():
                o = outcome(games, row['at'], scoring)
                if o:
                    cache[row['at']][pid] = {**o, 'cell': cell(o['l5'], o['jump'])}
        controls = [c for pid, c in cache[row['at']].items() if pid != row['pid']]
        key = cell(own['l5'], own['jump'])
        out = {**row, 'l5': own['l5'], 'jump': own['jump']}
        for metric in ('minutes', 'shots', 'fpts'):
            base, basis = expected(controls, key, metric)
            out[metric] = None if base is None or own[metric] is None else row['direction']*(own[metric] - base)
            out[f'{metric}_basis'] = basis
        if out['minutes'] is None:
            dropped['no_control'] += 1
            continue
        graded.append(out)
    return graded, dict(dropped)


# -- statistics -------------------------------------------------------------------------------------

def bootstrap(rows: list[dict], metric: str) -> dict:
    """Player-clustered mean of a signed metric with a one-sided p and 95% interval."""
    by = defaultdict(list)
    for r in rows:
        if r.get(metric) is not None:
            by[r['pid']].append(r[metric])
    n = sum(len(v) for v in by.values())
    if not n:
        return {'calls': 0, 'players': 0}
    sums = np.array([sum(v) for v in by.values()])
    counts = np.array([len(v) for v in by.values()])
    rng = np.random.default_rng(SEED)
    idx = rng.integers(0, len(by), (DRAWS, len(by)))
    means = sums[idx].sum(1)/counts[idx].sum(1)
    mean = float(sums.sum()/counts.sum())
    se = float(means.std(ddof=1))
    return {'calls': n, 'players': len(by), 'mean': round(mean, 2),
            'ci95': [round(float(np.percentile(means, 2.5)), 2), round(float(np.percentile(means, 97.5)), 2)],
            'p': round(float(((means <= 0).sum() + 1)/(DRAWS + 1)), 4), 'se': round(se, 3),
            'z': round(mean/se, 2) if se else None}


def holm(stats: dict) -> dict:
    """Holm across the registered groups; a 'too few' group stays in the family as a failure."""
    p = {g: s.get('p', 1.0) if s.get('players', 0) >= MIN_PLAYERS else 1.0 for g, s in stats.items()}
    order = sorted(p, key=p.get)
    significant, alive = {}, True
    for i, g in enumerate(order):
        alive = alive and p[g] <= ALPHA/(len(order) - i)
        significant[g] = alive
    return significant


def summarize(graded: list[dict]) -> dict:
    tests, descriptive = {}, {}
    for group in GROUPS:
        rows = [r for r in graded if group in r['groups']]
        tests[group] = bootstrap(rows, 'minutes')
        creators = defaultdict(list)
        for r in rows:
            creators[r['creator']].append(r)
        descriptive[group] = {
            'creators': {c: bootstrap(rs, 'minutes') for c, rs in sorted(creators.items())
                         if len(rs) >= MIN_CREATOR_CALLS},
            'ahead': bootstrap([r for r in rows if r['ahead']], 'minutes'),
            'confirming': bootstrap([r for r in rows if not r['ahead']], 'minutes'),
            'up': bootstrap([r for r in rows if r['direction'] > 0], 'minutes'),
            'down': bootstrap([r for r in rows if r['direction'] < 0], 'minutes'),
            'noise': {'minutes': tests[group], 'fpts': bootstrap(rows, 'fpts')},
        }
        if group == 'usage':
            descriptive[group]['shots_per_minute'] = bootstrap(rows, 'shots')
    significant = holm(tests)
    for group, stat in tests.items():
        if stat.get('players', 0) < MIN_PLAYERS:
            stat['verdict'] = 'too few'
        elif significant[group] and stat['mean'] >= USEFUL:
            stat['verdict'] = 'pass'
        elif significant[group]:
            stat['verdict'] = 'significant but small'
        else:
            stat['verdict'] = 'fail'
    return {'tests': tests, 'descriptive': descriptive}


# -- runner -----------------------------------------------------------------------------------------

def split_rows(rows: list[dict], split: str, cutoff: datetime) -> list[dict]:
    _, start, end = SPLITS[split]
    return [r for r in rows if start <= r['at'] < end and r['at'] + SETTLE <= cutoff]


def load(path: Path):
    db = copy_tables(path)
    try:
        (account, season), = db.execute('SELECT DISTINCT account_id, season FROM breakout_games').fetchall()
        lines = box_lines(db, account, season)
        rows, scoring = calls(db)
    finally:
        db.close()
    cutoff = max(g['observed'] for games in lines.values() for g in games)
    return rows, scoring, lines, cutoff


def require_committed() -> str:
    import subprocess

    def git(*args):
        return subprocess.run(['git', *args], cwd=ROOT, check=True, capture_output=True, text=True).stdout
    for p in CODE:
        if subprocess.run(['git', 'ls-files', '--error-unmatch', str(p)], cwd=ROOT, capture_output=True).returncode:
            raise SystemExit(f'Refusing to score: {p.name} is not committed')
    if git('status', '--porcelain', '--', *map(str, CODE)).strip():
        raise SystemExit('Refusing to score: uncommitted protocol or runner changes')
    return git('rev-parse', 'HEAD').strip()


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--db', type=Path, default=Path(os.environ.get(
        'COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3')
    parser.add_argument('--split', choices=sorted(SPLITS), default='history')
    parser.add_argument('--dry', action='store_true', help='call counts only; no outcome is read')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args(argv)
    rows, scoring, lines, cutoff = load(args.db)
    chosen = split_rows(rows, args.split, cutoff)
    counts = {g: sum(g in r['groups'] for r in chosen) for g in GROUPS}
    if args.dry:
        eligible = [r for r in chosen if pre_state(lines.get(r['pid'], []), r['at'])]
        print(json.dumps({'split': SPLITS[args.split][0], 'cutoff': cutoff.isoformat(), 'calls': len(chosen),
                          'by_group': counts, 'pre_eligible': len(eligible),
                          'players': len({r['pid'] for r in chosen})}, indent=2))
        return
    if args.split == 'prospective' and datetime.now(timezone.utc) < PROSPECTIVE_JUDGE:
        raise SystemExit('Refusing: the prospective verdict is read once, on or after 2027-01-15')
    head = require_committed()
    stamp = research_looks.record(STUDY, SPLITS[args.split][0], reused=False,
                                  note='First minutes look; same games\' points seen by the FPTS scorecard')
    graded, dropped = grade(chosen, lines, scoring)
    result = {'id': STUDY, 'split': SPLITS[args.split][0], 'commit': head, 'look': stamp,
              'cutoff': cutoff.isoformat(), 'calls': len(chosen), 'by_group': counts, 'graded': len(graded),
              'dropped': dropped, **summarize(graded)}
    text = json.dumps(result, indent=2, default=str)
    if args.output:
        args.output.write_text(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
