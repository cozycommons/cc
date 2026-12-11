"""Read-only replay of the minutes-trend demotion tripwire against a player-clustered rule.

python -m research.backtest.tripwire_replay [--db PATH]

Changes nothing: opens SQLite with mode=ro and query_only, imports no autopilot code, and
reports how often each rule would have demoted and re-armed. The tripwire itself and every
autopilot guard stay as they are; switching rules is the owner's decision (docs/backtesting.md).

Current rule (autopilot.minutes_read): settled frozen rows from the trailing 7 ET days; with
>=100 rows and a positive mean paired gap |trend-actual| - |baseline-actual|, demote; otherwise
armed, so it re-arms the moment the mean is not positive. Clustered rule: the same rows and gap,
95% interval clustered on player; demote only when the lower bound is above zero, re-arm only
when the upper bound is below zero, otherwise keep the previous state.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
import math
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'backend'))
from courtside.minutes_trend import box_lines, et_day, points, utc  # noqa: E402  read-only helpers

DAYS, MIN_ROWS = 7, 100  # autopilot.MINUTES_TRIP_DAYS / MINUTES_TRIP_ROWS, copied to avoid importing autopilot


def settled_rows(db, account_id: str, season: int) -> list[dict]:
    """Frozen played rows with the time their box line was first observed."""
    lines = box_lines(db, account_id, season)
    rows = []
    for pid, event, raw in db.execute('SELECT player_id,event_id,payload FROM minutes_trend_forecasts '
                                      'WHERE account_id=? AND season=?', (account_id, season)):
        row = json.loads(raw)
        game = next((g for g in lines.get(pid, []) if g['event_id'] == event), None)
        if game is None or game['observed'] <= utc(row['captured_at']) or game['dnp'] or game['minutes'] <= 0:
            continue
        actual = points(game['stats'], row['scoring'])
        if actual is None:
            continue
        rows.append({'player': pid, 'day': row['day'], 'tip': utc(row['tipoff']), 'observed': game['observed'],
                     'gap': abs(row['mean_if_play']-actual) - abs(row['baseline_if_play']-actual)})
    return rows


def window(rows: list[dict], now: datetime, *, known_only: bool) -> list[dict]:
    cutoff = et_day(now - timedelta(days=DAYS))
    return [r for r in rows if cutoff <= r['day'] and r['tip'] < now and (not known_only or r['observed'] <= now)]


def interval(rows: list[dict], key: str) -> tuple[float, float, float]:
    """Mean gap and 95% normal interval with a cluster-robust SE over ``key``."""
    gaps = [r['gap'] for r in rows]
    mean = sum(gaps)/len(gaps)
    clusters: dict = {}
    for r in rows:
        clusters[r[key]] = clusters.get(r[key], 0.)+r['gap']-mean
    g = len(clusters)
    if g < 2:
        return mean, -math.inf, math.inf
    se = math.sqrt(sum(s*s for s in clusters.values())*g/(g-1))/len(gaps)
    return mean, mean-1.96*se, mean+1.96*se


def replay(rows: list[dict], times: list[datetime], *, known_only: bool = True) -> dict:
    current, clustered = [], []
    state = 'armed'
    for now in times:
        w = window(rows, now, known_only=known_only)
        if not w:
            current.append('armed')
            clustered.append(state)
            continue
        mean, low, high = interval(w, 'player')
        current.append('demoted' if len(w) >= MIN_ROWS and mean > 0 else 'armed')
        if state == 'armed' and len(w) >= MIN_ROWS and low > 0:
            state = 'demoted'
        elif state == 'demoted' and high < 0:
            state = 'armed'
        clustered.append(state)
    def summary(states):
        flips = sum(a != b for a, b in zip(states, states[1:]))
        return {'evaluations': len(states), 'demoted': states.count('demoted'),
                'demotions': sum(a == 'armed' and b == 'demoted' for a, b in zip(['armed']+states, states)),
                're_arms': sum(a == 'demoted' and b == 'armed' for a, b in zip(states, states[1:])), 'flips': flips}
    return {'current': summary(current), 'clustered': summary(clustered), 'states': list(zip(current, clustered))}


def placebo(rows: list[dict], times: list[datetime], draws: int = 200, seed: int = 7) -> dict:
    """Noise check: flip each player's gap sign at random (a true mean of zero, same clustering)
    and count how often each rule demotes. This is the flapping the owner asked about."""
    import random
    rng = random.Random(seed)
    players = sorted({r['player'] for r in rows})
    out = {'current': [], 'clustered': []}
    for _ in range(draws):
        signs = {p: rng.choice((-1, 1)) for p in players}
        flipped = [{**r, 'gap': r['gap']*signs[r['player']]} for r in rows]
        result = replay(flipped, times)
        for k in out:
            out[k].append(result[k]['demotions'] + result[k]['re_arms'])
    return {k: {'mean_transitions': sum(v)/len(v), 'share_with_any': sum(x > 0 for x in v)/len(v)} for k, v in out.items()}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('--db', type=Path, default=Path.home()/'.local/share/courtside/courtside.sqlite3')
    args = p.parse_args()
    db = sqlite3.connect(f'file:{args.db}?mode=ro', uri=True, timeout=30)
    db.execute('PRAGMA query_only=ON')
    report = {}
    for account_id, season in db.execute('SELECT DISTINCT account_id, season FROM minutes_trend_forecasts').fetchall():
        rows = settled_rows(db, account_id, season)
        runs = []
        for stamp, raw in db.execute("SELECT recorded_at, payload FROM autopilot_journal WHERE kind='run' AND account_id=? "
                                     "ORDER BY seq", (account_id,)):
            trip = (json.loads(raw).get('minutes_trend') or {}).get('tripwire') or {}
            runs.append((utc(stamp), trip.get('rows'), trip.get('gap_mean')))
        times = [t for t, _, _ in runs]
        start = min(r['tip'] for r in rows)
        hourly = [start + timedelta(hours=h) for h in range(int((datetime.now(timezone.utc)-start).total_seconds()//3600)+1)]
        # Self-check: the replay's row count and mean at each journaled run against what that run recorded.
        # The live rule does not require the box line to be observed by the run time (it reads lines
        # observed by now), so this compares with known_only=False.
        check = []
        for t, n, gap in runs:
            w = window(rows, t, known_only=False)
            check.append({'run': t.isoformat(timespec='minutes'), 'journal_rows': n, 'replay_rows': len(w),
                          'journal_gap': gap, 'replay_gap': round(interval(w, 'player')[0], 3) if w else None})
        last = window(rows, datetime.now(timezone.utc), known_only=True)
        mean, low, high = interval(last, 'player') if last else (None, None, None)
        report[f'{account_id}:{season}'] = {
            'settled_rows': len(rows), 'players': len({r['player'] for r in rows}),
            'at_journal_runs': {k: v for k, v in replay(rows, times).items() if k != 'states'},
            'hourly': {k: v for k, v in replay(rows, hourly).items() if k != 'states'},
            'placebo_hourly': placebo(rows, hourly),
            'now': {'rows': len(last), 'gap_mean': mean, 'player_ci': [low, high],
                    'day_ci': list(interval(last, 'day')[1:]) if last else None},
            'journal_check': check}
    print(json.dumps(report, indent=1, default=str))


if __name__ == '__main__':
    main()
