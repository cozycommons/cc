"""How long official-report injuries last, by severity word (offline, read-only).

Reads the saved SportsDataverse `injury_report_<season>` parquet files (pull them with
`courtside stats dataverse --season YEAR`) through the DuckDB CLI and prints, per severity word in
the report reason, Out spells in team games and the share of players already out 3 games who miss
7+ more (about 14+ days), with a Wilson 95% interval. This is the evidence behind autopilot's
`LONG_DETAILS` severity trigger (docs/playbook.md). No network, no writes.

A spell is consecutive team games a player is listed Out for the same body part, from each game's
last report. A game missing from his reports ends it, so spells fragment and medians run short.
"""
from __future__ import annotations

import argparse
import csv
import io
import math
import os
import re
import subprocess
from collections import defaultdict
from pathlib import Path

VERSION = 'injury-severity-study-v1'
WORDS = ('surgery', 'fracture', 'tear', 'sprain', 'strain', 'contusion', 'inflammation', 'tendin',
         'soreness', 'tightness', 'injury management', 'illness')
AT, MORE = 3, 7   # Already out AT games; then MORE+ more games.


def rows(path, season):
    query = f"""
    WITH r AS (SELECT * FROM read_parquet('{str(path).replace("'", "''")}') WHERE game_date <= DATE '{season}-04-15'),
    last AS (SELECT game_id, game_date, team, person_id, arg_max(current_status, report_datetime) s,
                    arg_max(reason, report_datetime) reason FROM r WHERE person_id IS NOT NULL GROUP BY ALL),
    teams AS (SELECT DISTINCT team, game_id, game_date FROM r WHERE team IS NOT NULL)
    SELECT t.team, t.game_id, CAST(t.game_date AS VARCHAR) game_date, CAST(l.person_id AS VARCHAR) person_id, l.s, l.reason
    FROM teams t LEFT JOIN last l USING(team, game_id) ORDER BY t.team, t.game_date"""
    out = subprocess.run(['duckdb', '-no-agent', '-csv', '-c', query], capture_output=True, text=True, check=True)
    return list(csv.DictReader(io.StringIO(out.stdout)))


def part(reason):
    m = re.match(r'Injury/Illness - (?:Left |Right |Bilateral )?([^;]+); ?(.*)', reason or '')
    return (m.group(1).strip(), m.group(2).strip()) if m else None


def spells(table):
    games, status = defaultdict(list), defaultdict(dict)
    for r in table:
        g = (r['game_date'], r['game_id'])
        if not games[r['team']] or games[r['team']][-1] != g:
            games[r['team']].append(g)
        if r['person_id']:
            status[r['team']][(g, r['person_id'])] = (r['s'], r['reason'])
    out = []
    for team, gs in games.items():
        for person in {p for _, p in status[team]}:
            cur = None
            for g in gs:
                s, reason = status[team].get((g, person), (None, None))
                pr = part(reason) if s == 'Out' else None
                if pr and cur and cur['part'] == pr[0]:
                    cur['n'] += 1
                    continue
                if cur:
                    out.append(cur)
                cur = {'part': pr[0], 'detail': pr[1], 'n': 1} if pr else None
            if cur:
                out.append(cur)
    return out


def word(detail):
    return next((w for w in WORDS if w in detail.lower()), 'other')


def wilson(k, n, z=1.96):
    if not n:
        return float('nan'), float('nan')
    p = k / n
    d, c = 1 + z * z / n, p + z * z / (2 * n)
    r = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return (c - r) / d, (c + r) / d


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--seasons', default='2022,2023,2024,2025,2026', help='end years, comma separated')
    parser.add_argument('--dir', default=Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside'))
                        / 'nba-stats' / 'dataverse', type=Path)
    args = parser.parse_args()
    found, by = [], defaultdict(list)
    for season in args.seasons.split(','):
        files = sorted(args.dir.glob(f'injury_report_{season}@*.parquet'))
        if files:
            found.append(season)
            for s in spells(rows(files[-1], season)):
                by[word(s['detail'])].append(s['n'])
    print(f'{VERSION}: seasons {", ".join(found)} (regular season), Out spells in team games')
    print(f"{'':18}{'spells':>7}{'median':>7}{'p75':>5}{'p90':>5}   out {AT}+ -> {MORE}+ more   95%")
    for w, ns in sorted(by.items(), key=lambda x: -sorted(x[1])[len(x[1]) // 2]):
        ns.sort()
        at = [n for n in ns if n >= AT]
        k = sum(n >= AT + MORE for n in at)
        lo, hi = wilson(k, len(at))
        q = lambda p: ns[min(len(ns) - 1, int(p * len(ns)))]
        print(f'{w:18}{len(ns):7}{q(.5):7}{q(.75):5}{q(.9):5}   {k:4}/{len(at):<4} {k / len(at) if at else 0:4.0%}   [{lo:.0%}, {hi:.0%}]')


if __name__ == '__main__':
    main()
