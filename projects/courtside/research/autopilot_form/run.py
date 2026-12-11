"""autopilot-fa-realized-v1 (protocol.json): decision replay of autopilot's free-agent value against
realized-form candidates on this league's saved pools. Reads production SQLite once into memory
(short reads), no network, writes only the results file given with --out.

  .venv/bin/python -I research/autopilot_form/run.py --check            # coverage only, no outcomes
  .venv/bin/python -I research/autopilot_form/run.py --out research/autopilot_form/results-v1.json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import sqlite3
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'backend'))
from courtside import autopilot  # noqa: E402
from courtside.breakouts import ET, score  # noqa: E402

PROTOCOL = Path(__file__).with_name('protocol.json')
SOURCE = Path.home() / '.local/share/courtside/courtside.sqlite3'
FIRST, LAST_PRIMARY, LAST_SECONDARY = date(2026, 11, 1), date(2026, 11, 13), date(2026, 11, 10)
PRIMARY_DAYS, SECONDARY_DAYS, TOP, K_SHRINK = 4, 7, 3, 10
RANKERS = ('E', 'S10', 'R5')
CANDIDATES = ('S10', 'R5')
SEED, RESAMPLES, BLOCK = 1117, 10_000, 4


def stamp(value: str) -> datetime:
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def load(extra: tuple[str, ...] = ()) -> sqlite3.Connection:
    """Copy the needed tables into memory with one short read each, then close production."""
    src = sqlite3.connect(f'file:{SOURCE}?mode=ro', uri=True, timeout=30)
    mem = sqlite3.connect(':memory:')
    for table in ('accounts', 'free_agent_snapshots', 'breakout_games', 'season_schedules', 'breakout_forecasts', *extra):
        mem.execute(src.execute('SELECT sql FROM sqlite_master WHERE name=?', (table,)).fetchone()[0])
        rows = src.execute(f'SELECT * FROM {table}').fetchall()
        if rows:
            mem.executemany(f'INSERT INTO {table} VALUES({",".join("?" * len(rows[0]))})', rows)
    src.close()
    mem.commit()
    return mem


def box_lines(db, account_id, season, scoring) -> dict[int, list[dict]]:
    lines: dict[int, list[dict]] = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account_id, season)):
        g = json.loads(raw)
        try:
            tip, observed = stamp(g['tipoff']), stamp(g['observed_at'])
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        stats = {int(k): v for k, v in (g.get('stats') or {}).items()}
        dnp = g.get('dnp')
        if g.get('unreadable') or not isinstance(dnp, bool):
            fpts = None
        elif dnp:
            fpts = 0.0
        else:
            fpts = score(stats, scoring) if all(w['stat_id'] in stats for w in scoring) else None
        lines.setdefault(int(pid), []).append({'tip': tip, 'observed': observed, 'day': tip.astimezone(ET).date(),
                                               'event': g.get('event_id'),
                                               'dnp': dnp, 'fpts': fpts})
    for games in lines.values():
        games.sort(key=lambda g: g['tip'])
    return lines


def history(games: list[dict], at: datetime) -> list[float]:
    """Realized FPTS of played games known at `at`, oldest first."""
    return [g['fpts'] for g in games
            if g['tip'] < at and g['observed'] <= at and g['dnp'] is False and g['fpts'] is not None]


def r5_ok(games: list[dict], at: datetime) -> bool:
    played = [g for g in games if g['tip'] < at and g['observed'] <= at and g['dnp'] is False and g['fpts'] is not None]
    return len(played) >= 3 and (at - played[-1]['tip']) <= timedelta(days=15)


def values(e: float, games: list[dict], at: datetime) -> dict[str, float]:
    played = history(games, at)
    s10 = (sum(played) + K_SHRINK * e) / (len(played) + K_SHRINK)
    r5 = sum(played[-5:]) / len(played[-5:]) if r5_ok(games, at) else e
    return {'E': e, 'S10': s10, 'R5': r5}


def outcome(games: list[dict], team_days: list[date]) -> dict | None:
    """Per team game over the window (missing or DNP = 0), and per played game; None when coverage is unknown."""
    window = set(team_days)
    in_window = [g for g in games if g['day'] in window]
    if not in_window or any(g['fpts'] is None for g in in_window):
        return None
    by_day: dict[date, float] = {}
    for g in in_window:
        by_day[g['day']] = by_day.get(g['day'], 0.0) + g['fpts']
    played = [g['fpts'] for g in in_window if g['dnp'] is False]
    return {'per_team_game': sum(by_day.values()) / len(window),
            'per_played_game': sum(played) / len(played) if played else None,
            'team_games': len(window), 'played': len(played)}


def bootstrap_p(diffs: list[float], rng: random.Random) -> tuple[float, float, list[float]]:
    """Moving-block bootstrap of the mean: (share <= 0, share >= 0, [2.5%, 97.5%])."""
    n = len(diffs)
    starts = list(range(max(1, n - BLOCK + 1)))
    means = []
    for _ in range(RESAMPLES):
        sample: list[float] = []
        while len(sample) < n:
            s = rng.choice(starts)
            sample.extend(diffs[s:s + BLOCK])
        means.append(sum(sample[:n]) / n)
    means.sort()
    return (sum(m <= 0 for m in means) / RESAMPLES, sum(m >= 0 for m in means) / RESAMPLES,
            [round(means[int(.025 * (RESAMPLES - 1))], 3), round(means[int(.975 * (RESAMPLES - 1))], 3)])


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', action='store_true', help='coverage only; reads no outcome')
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    protocol = json.loads(PROTOCOL.read_text())
    db = load()
    account_id, season = db.execute('SELECT id,season FROM accounts').fetchone()
    scoring = json.loads(db.execute('SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=? '
                                    'ORDER BY tipoff DESC LIMIT 1', (account_id, season)).fetchone()[0])['scoring']
    schedule = json.loads(db.execute('SELECT payload FROM season_schedules ORDER BY captured_at DESC LIMIT 1')
                          .fetchone()[0])['days']
    lines = box_lines(db, account_id, season, scoring)
    first_capture: dict[str, tuple[str, str]] = {}
    for captured, scoring_date, raw in db.execute(
            'SELECT captured_at,scoring_date,payload FROM free_agent_snapshots WHERE account_id=? AND season=? '
            'ORDER BY captured_at', (account_id, season)):
        first_capture.setdefault(scoring_date, (captured, raw))

    def team_days(team: int, start: date, length: int) -> list[date]:
        return [start + timedelta(days=i) for i in range(length)
                if team in schedule.get((start + timedelta(days=i)).isoformat(), [])]

    days, coverage = [], []
    for scoring_date in sorted(first_capture):
        d = date.fromisoformat(scoring_date)
        if not FIRST <= d <= LAST_PRIMARY:
            continue
        captured, raw = first_capture[scoring_date]
        at = stamp(captured)
        bias = autopilot.fa_bias(db, account_id, season, at, scoring)
        rows, excluded = [], {'no_team_game': 0, 'no_box_coverage': 0}
        for row in json.loads(raw).get('pool', []):
            proj = row.get('projection')
            if (row.get('status') != 'FREEAGENT' or row.get('injury') != 'ACTIVE'
                    or not isinstance(proj, (int, float)) or proj <= 0):
                continue
            pid, team = int(row['id']), row.get('team')
            primary_days = team_days(team, d, PRIMARY_DAYS)
            if not primary_days:
                excluded['no_team_game'] += 1
                continue
            games = lines.get(pid, [])
            if not any(g['day'] in set(primary_days) for g in games):
                excluded['no_box_coverage'] += 1
                continue
            rows.append({'id': pid, 'name': row.get('name'), 'team': team,
                         'values': values(proj - bias['bias'], games, at),
                         'played_before': len(history(games, at)),
                         'primary_days': primary_days,
                         'secondary_days': team_days(team, d, SECONDARY_DAYS) if d <= LAST_SECONDARY else None})
        days.append({'date': scoring_date, 'captured_at': captured, 'fa_bias': bias['bias'], 'rows': rows})
        coverage.append({'date': scoring_date, 'eligible': len(rows), **excluded, 'fa_bias': bias['bias']})

    if args.check:
        print(json.dumps({'coverage': coverage, 'box_players': len(lines)}, indent=1))
        return 0

    rng = random.Random(SEED)
    result = {'protocol': protocol['id'], 'protocol_sha256': hashlib.sha256(PROTOCOL.read_bytes()).hexdigest(),
              'scored_at': datetime.now(timezone.utc).isoformat(), 'coverage': coverage, 'windows': {}}
    for window, key, top_n in (('primary', 'primary_days', TOP), ('secondary', 'secondary_days', TOP),
                               ('primary_top1', 'primary_days', 1), ('secondary_top1', 'secondary_days', 1)):
        daily = []
        for day in days:
            rows = []
            for r in day['rows']:
                if r[key] is None:
                    continue
                out = outcome(lines.get(r['id'], []), r[key])
                if out is not None:
                    rows.append({**r, 'out': out})
            if len(rows) < top_n:
                continue
            picks = {name: sorted(rows, key=lambda r: (-r['values'][name], r['id']))[:top_n] for name in RANKERS}
            mean = {name: sum(r['out']['per_team_game'] for r in p) / top_n for name, p in picks.items()}
            bias_rows = {name: [r['values'][name] - r['out']['per_played_game'] for r in p
                                if r['out']['per_played_game'] is not None] for name, p in picks.items()}
            mae = {name: [abs(r['values'][name] - r['out']['per_played_game']) for r in rows
                          if r['out']['per_played_game'] is not None] for name in RANKERS}
            daily.append({'date': day['date'], 'n': len(rows), 'mean': mean,
                          'picks': {name: [(r['name'], round(r['values'][name], 1),
                                            round(r['out']['per_team_game'], 1)) for r in p]
                                    for name, p in picks.items()},
                          'bias': bias_rows, 'mae': mae})
        summary = {'days': len(daily)}
        for name in CANDIDATES:
            diffs = [d['mean'][name] - d['mean']['E'] for d in daily]
            p_low, p_high, ci = bootstrap_p(diffs, rng)
            summary[name] = {'mean_diff': round(sum(diffs) / len(diffs), 3), 'p_one_sided': p_low,
                             'p_worse': p_high, 'ci95': ci, 'daily': [round(x, 2) for x in diffs]}
        for name in RANKERS:
            b = [x for d in daily for x in d['bias'][name]]
            m = [x for d in daily for x in d['mae'][name]]
            summary.setdefault('level_bias_top', {})[name] = round(sum(b) / len(b), 2) if b else None
            summary.setdefault('mae_all_per_played', {})[name] = round(sum(m) / len(m), 2) if m else None
            summary.setdefault('mean_pick', {})[name] = round(sum(d['mean'][name] for d in daily) / len(daily), 2)
        result['windows'][window] = {'summary': summary,
                                     'daily': [{k: v for k, v in d.items() if k not in ('bias', 'mae')} for d in daily]}

    prim, sec = result['windows']['primary']['summary'], result['windows']['secondary']['summary']
    order = sorted(CANDIDATES, key=lambda c: prim[c]['p_one_sided'])
    verdicts = {}
    for rank, name in enumerate(order):
        alpha = .05 / (len(CANDIDATES) - rank)
        better = (prim[name]['mean_diff'] > 0 and prim[name]['p_one_sided'] < alpha
                  and sec[name]['mean_diff'] > 0 and all(verdicts.get(c) == 'pass' for c in order[:rank]))
        worse = prim[name]['mean_diff'] < 0 and prim[name]['p_worse'] < alpha
        verdicts[name] = 'pass' if better else ('worse' if worse else 'not shown')
    result['verdicts'] = verdicts
    passers = [c for c in CANDIDATES if verdicts[c] == 'pass']
    result['winner'] = max(passers, key=lambda c: prim[c]['mean_diff']) if passers else None

    # Descriptive: the 2026-11-17 swap run's add and drop under each rule (projections from autopilot's journal).
    swap_at = stamp('2026-11-17T15:41:35+00:00')
    swap_bias = autopilot.fa_bias(db, account_id, season, swap_at, scoring)['bias']
    result['swap_2026_11_17'] = {
        'Scoot Henderson (add)': {k: round(v, 1) for k, v in
                                  values(18.27103390909091, lines.get(4683678, []), swap_at).items()},
        'Jalen Green (drop, rostered: no fa_bias)': {k: round(v, 1) for k, v in
                                                     values(20.613886285714283, lines.get(4437244, []), swap_at).items()},
        'note': f'E for Scoot is the journal value (ESPN - fa_bias {swap_bias}); played games before the run: '
                f'{len(history(lines.get(4683678, []), swap_at))} and {len(history(lines.get(4437244, []), swap_at))}'}
    text = json.dumps(result, indent=1, default=str)
    if args.out:
        args.out.write_text(text + '\n')
    print(json.dumps({'verdicts': verdicts, 'winner': result['winner'],
                      'primary': prim, 'secondary': {c: sec[c] for c in CANDIDATES},
                      'swap': result['swap_2026_11_17']}, indent=1, default=str))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
