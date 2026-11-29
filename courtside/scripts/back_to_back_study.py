"""Offline back-to-back study (b2b-study-v1). Reads SQLite in mode=ro; prints aggregate evidence.

Does a player sit more, or play fewer minutes, on the second night of a back-to-back? Rows are
settled box lines (`breakout_games`), each joined to its event's two teams (nbastats `games`) and the
cached season schedule (`season_schedules`). A game is a second night when the player's team also
played the previous Pacific date. Only games after a game the player played count, on both sides,
so a long injury absence never reads as rest. Nothing here changes a model, a preference or a capture.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
import json
import os
from pathlib import Path
import random
import sqlite3
from zoneinfo import ZoneInfo

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside.back_to_back import pt_day, second_night, team_of

VERSION = 'b2b-study-v1'
PT = ZoneInfo('America/Los_Angeles')
AGE = (('under 30', 0, 30), ('30-31', 30, 32), ('32+', 32, 99))  # 32+ is decision_policy's rest_risk age
ROLE = (('bench <20 min', 0, 20), ('rotation 20-30', 20, 30), ('heavy 30+', 30, 99))
STAR = (('low <20 fpts', 0, 20), ('mid 20-35', 20, 35), ('star 35+', 35, 999))


def fpts(stats: dict, scoring: list[dict]) -> float:
    return sum(float(stats.get(str(s['stat_id']), 0)) * float(s['points']) for s in scoring)


def tier(value, bands):
    if value is None:
        return 'unknown'
    return next((name for name, lo, hi in bands if lo <= value < hi), 'unknown')


def rows(lines: dict[int, list[dict]], teams: dict[str, tuple[int, int]], days: dict[str, list[int]],
         scoring: list[dict], ages: dict[int, float]) -> tuple[list[dict], Counter]:
    """One row per box line that follows a game the player played, labeled second night or not."""
    out, skipped = [], Counter()
    for pid, games in lines.items():
        games = sorted(games, key=lambda g: g['tipoff'])
        team = team_of([g['event_id'] for g in games], teams)
        if team is None:
            skipped['team_unknown'] += len(games)
            continue
        played = [g for g in games if not g['dnp'] and isinstance(g.get('minutes'), (int, float))]
        minutes = [g['minutes'] for g in played]
        points = [fpts(g.get('stats') or {}, scoring) for g in played] if scoring else []
        mean_min = sum(minutes) / len(minutes) if minutes else None
        mean_pts = sum(points) / len(points) if points else None
        for prev, g in zip(games, games[1:]):
            if prev['dnp']:
                skipped['after_dnp'] += 1  # injured or resting already: not a rest decision for this game
                continue
            day = pt_day(g['tipoff'])
            before = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
            if before not in days or day not in days:
                skipped['schedule_unknown'] += 1
                continue
            if team not in days[day]:
                skipped['team_not_on_slate'] += 1
                continue
            others = [m for x, m in zip(played, minutes) if x is not g]
            delta = (g['minutes'] - sum(others) / len(others)) if not g['dnp'] and others else None
            out.append({'player_id': pid, 'date': day, 'b2b': second_night(days, day, team), 'dnp': bool(g['dnp']),
                        'minutes_delta': delta, 'age': tier(ages.get(pid), AGE), 'role': tier(mean_min, ROLE),
                        'star': tier(mean_pts, STAR) if scoring else 'unknown'})
    return out, skipped


def side(sample: list[dict]) -> dict:
    deltas = [r['minutes_delta'] for r in sample if r['minutes_delta'] is not None]
    return {'games': len(sample), 'players': len({r['player_id'] for r in sample}),
            'dnp_rate': round(sum(r['dnp'] for r in sample) / len(sample), 4) if sample else None,
            'minutes_delta': round(sum(deltas) / len(deltas), 2) if deltas else None}


def compare(sample: list[dict], draws: int, seed: int) -> dict:
    """Second night minus other games, with a 95% player-cluster bootstrap on both differences."""
    b2b, rest = [r for r in sample if r['b2b']], [r for r in sample if not r['b2b']]
    result = {'b2b': side(b2b), 'other': side(rest)}
    if not b2b or not rest:
        return {**result, 'dnp_diff': None, 'minutes_diff': None}

    def diffs(chosen):
        s1, s0 = side([r for r in chosen if r['b2b']]), side([r for r in chosen if not r['b2b']])
        dnp = s1['dnp_rate'] - s0['dnp_rate'] if s1['games'] and s0['games'] else None
        mins = (s1['minutes_delta'] - s0['minutes_delta']
                if s1['minutes_delta'] is not None and s0['minutes_delta'] is not None else None)
        return dnp, mins

    point = diffs(sample)
    by_player = defaultdict(list)
    for r in sample:
        by_player[r['player_id']].append(r)
    players, rng, boot = list(by_player), random.Random(seed), ([], [])
    for _ in range(draws):
        chosen = [r for _ in players for r in by_player[rng.choice(players)]]
        for k, v in enumerate(diffs(chosen)):
            if v is not None:
                boot[k].append(v)

    def ci(values):
        values = sorted(values)
        return [round(values[int((len(values) - 1) * p)], 4) for p in (.025, .975)] if values else None

    return {**result, 'dnp_diff': {'point': round(point[0], 4) if point[0] is not None else None, 'ci95': ci(boot[0])},
            'minutes_diff': {'point': round(point[1], 2) if point[1] is not None else None, 'ci95': ci(boot[1])}}


def report(sample: list[dict], skipped: Counter, *, draws: int = 2000, seed: int = 20261106) -> dict:
    groups = {key: {name: compare([r for r in sample if r[key] == name], draws, seed)
                    for name in sorted({r[key] for r in sample})} for key in ('age', 'role', 'star')}
    dates = sorted(r['date'] for r in sample)
    return {'version': VERSION, 'window': [dates[0], dates[-1]] if dates else None,
            'overall': compare(sample, draws, seed), 'by': groups, 'skipped': dict(skipped),
            'basis': 'Rows follow a game the player played. dnp_rate: share of those games he did not play. '
                     'minutes_delta: minutes minus his mean in his other played games (played games only). '
                     'Diffs are second night minus other games; ci95 resamples players.'}


def load(db: sqlite3.Connection, stats: sqlite3.Connection | None) -> tuple:
    lines = defaultdict(list)
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games'):
        g = json.loads(raw)
        if g.get('tipoff') and g.get('event_id') and isinstance(g.get('dnp'), bool):
            lines[pid].append(g)
    teams = {}
    if stats is not None:
        teams = {str(e): (int(h), int(a)) for e, h, a in stats.execute('SELECT event_id,home_id,away_id FROM games')}
    row = db.execute('SELECT payload FROM season_schedules ORDER BY season DESC').fetchone()
    days = (json.loads(row[0]).get('days') or {}) if row else {}
    scoring = []
    for (raw,) in db.execute('SELECT payload FROM breakout_forecasts ORDER BY rowid DESC LIMIT 1'):
        scoring = json.loads(raw).get('scoring') or []
    names = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_forecasts'):
        names[pid] = json.loads(raw).get('name')
    return lines, teams, days, scoring, names


def norm(name) -> str:
    return ''.join(c for c in str(name or '').lower() if c.isalnum())


def ages_by_id(path: Path | None, names: dict[int, str]) -> dict[int, float]:
    """Ages from a name,age CSV, joined on the normalized name; a name two players share is dropped.

    Radar cards carry age 0 (ESPN's read has no birth date), so the source is the SportsDataverse
    advanced-stats parquet, exported with duckdb (docs/back-to-back.md)."""
    if path is None:
        return {}
    table = {}
    for line in path.read_text().splitlines()[1:]:
        name, _, age = line.rpartition(',')
        try:
            table[norm(name.strip('"'))] = float(age)
        except ValueError:
            continue
    keys = Counter(norm(n) for n in names.values())
    return {pid: table[norm(n)] for pid, n in names.items() if keys[norm(n)] == 1 and norm(n) in table}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    data = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))
    parser.add_argument('--db', type=Path, default=data/'courtside.sqlite3')
    parser.add_argument('--stats-db', type=Path, default=data/'nba-stats/stats.sqlite3')
    parser.add_argument('--ages', type=Path, help='name,age CSV (docs/back-to-back.md)')
    parser.add_argument('--bootstrap', type=int, default=2000)
    parser.add_argument('--seed', type=int, default=20261106)
    args = parser.parse_args()
    with sqlite3.connect(f'{args.db.resolve().as_uri()}?mode=ro', uri=True) as db:
        stats = (sqlite3.connect(f'{args.stats_db.resolve().as_uri()}?mode=ro', uri=True)
                 if args.stats_db.exists() else None)
        lines, teams, days, scoring, names = load(db, stats)
    sample, skipped = rows(lines, teams, days, scoring, ages_by_id(args.ages, names))
    print(json.dumps(report(sample, skipped, draws=args.bootstrap, seed=args.seed), indent=2))


if __name__ == '__main__':
    main()
