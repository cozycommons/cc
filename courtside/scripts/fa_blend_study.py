"""fa-blend-study-v1: should the free-agent correction shrink as a player's own games pile up? (owner 2026-11-09)

Read-only replay. For the first saved free-agent snapshot of each scoring date, every ACTIVE free agent
with a positive ESPN projection is predicted three-plus ways, using only what was known at capture:

- flat:     max(0, ESPN projection - fa-bias-v1's estimate from data before that day). The estimate, not the
            applied value: before 2026-11-05 the bias was 'thin' and applied 0, and run 1 (HORIZON 7 days, 2 dates,
            both thin) only showed that correcting beats not correcting, which is not today's question.
- blend k:  w * his played-game average to date + (1 - w) * flat, with w = n / (n + k)

and scored against his actual league points per played game over the next HORIZON days (DNPs excluded,
as fa-bias-v1 excludes them). Error is averaged within each date first, so every date weighs the same,
then over dates; the paired gain against flat gets a bootstrap interval over dates. A player shows up on
several dates, so rows are not independent. One run, three candidates (k = 5, 10, 20), no tuning after.

Pass bar, fixed before the run: mean absolute error at least PASS_GAIN better than flat, the bootstrap
interval above zero, and no worse than THIN_SLACK on thin samples (n <= 3), the case the flat rule
exists for. No network, no writes.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import sqlite3
import sys
from collections import defaultdict
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside import autopilot, minutes_trend
from courtside.breakouts import score

VERSION = 'fa-blend-study-v1'
KS = (5, 10, 20)
HORIZON = timedelta(days=3)  # Run 1 used 7 days and reached only two dates.
PASS_GAIN = 0.5   # FPTS/game of mean absolute error.
THIN_SLACK = 0.2  # FPTS/game a thin-sample group may worsen.


def scoring(db, account_id, season):
    raw = db.execute('SELECT payload FROM preferences WHERE key=?', (f'breakouts:{account_id}:{season}',)).fetchone()
    rows = json.loads(raw[0]).get('rows') or [] if raw else []
    return next((r['scoring'] for r in rows if r.get('scoring')), None)


def panel(db, account_id, season, items, now):
    lines = minutes_trend.box_lines(db, account_id, season)
    played = {pid: [g for g in rows if not g['dnp'] and g['minutes'] > 0 and all(w['stat_id'] in g['stats'] for w in items)]
              for pid, rows in lines.items()}
    firsts = {}
    for stamp, date, raw in db.execute('SELECT captured_at,scoring_date,payload FROM free_agent_snapshots '
                                       'WHERE account_id=? AND season=? ORDER BY captured_at', (account_id, season)):
        firsts.setdefault(date, (stamp, raw))
    rows = []
    for date, (stamp, raw) in sorted(firsts.items()):
        at = minutes_trend.utc(stamp)
        if at + HORIZON > now:
            continue  # The target week has not finished.
        bias = autopilot.fa_bias(db, account_id, season, at, items)
        if bias['estimate'] is None:
            continue  # Nothing measured yet: no flat rule to compare against.
        applied = max(0.0, bias['estimate'])
        for p in json.loads(raw)['pool']:
            mean = p.get('projection')
            if p.get('status') != 'FREEAGENT' or p.get('injury') != 'ACTIVE' or not isinstance(mean, (int, float)) or mean <= 0:
                continue
            games = played.get(p['id'], [])
            prior = [score(g['stats'], items) for g in games if g['tip'] < at and g['observed'] <= at]
            after = [score(g['stats'], items) for g in games if at < g['tip'] < at + HORIZON]
            if not after:
                continue
            rows.append({'date': date, 'id': p['id'], 'name': p.get('name'), 'n': len(prior),
                         'own': sum(prior) / len(prior) if prior else None, 'flat': max(0.0, mean - applied),
                         'actual': sum(after) / len(after), 'bias': applied})
    return rows


def predict(row, k):
    if k is None or not row['n']:
        return row['flat']
    w = row['n'] / (row['n'] + k)
    return w * row['own'] + (1 - w) * row['flat']


def by_date(rows, k):
    out = defaultdict(list)
    for r in rows:
        out[r['date']].append((abs(predict(r, k) - r['actual']), predict(r, k) - r['actual']))
    return {d: (sum(a for a, _ in v) / len(v), sum(e for _, e in v) / len(v), len(v)) for d, v in out.items()}


def summary(rows, k, seed=71):
    flat, mine = by_date(rows, None), by_date(rows, k)
    dates = sorted(mine)
    if not dates:
        return None
    gains = [flat[d][0] - mine[d][0] for d in dates]
    rng = random.Random(seed)
    boots = sorted(sum(rng.choice(gains) for _ in gains) / len(gains) for _ in range(2000))
    return {'mae': sum(mine[d][0] for d in dates) / len(dates), 'mean_error': sum(mine[d][1] for d in dates) / len(dates),
            'gain': sum(gains) / len(gains), 'low': boots[50], 'high': boots[1949],
            'rows': sum(mine[d][2] for d in dates), 'dates': len(dates)}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--db', type=Path, default=Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside'))
                        / 'courtside.sqlite3')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args()
    db = sqlite3.connect(f'file:{args.db}?mode=ro', uri=True)
    account_id, season = db.execute('SELECT id,season FROM accounts').fetchone()
    items = scoring(db, account_id, season)
    if not items:
        sys.exit('No saved league scoring (breakouts preference).')
    now = datetime.now().astimezone()
    rows = panel(db, account_id, season, items, now)
    groups = {'all': rows, 'thin (n<=3)': [r for r in rows if r['n'] <= 3], 'n 4-7': [r for r in rows if 4 <= r['n'] <= 7],
              'n>=8': [r for r in rows if r['n'] >= 8]}
    result = {'version': VERSION, 'groups': {}}
    for name, subset in groups.items():
        result['groups'][name] = {'flat': summary(subset, None), **{f'k{k}': summary(subset, k) for k in KS}}
    verdicts = {}
    for k in KS:
        a, thin = result['groups']['all'][f'k{k}'], result['groups']['thin (n<=3)'][f'k{k}']
        verdicts[f'k{k}'] = bool(a and a['gain'] >= PASS_GAIN and a['low'] > 0 and (not thin or thin['gain'] >= -THIN_SLACK))
    result['verdicts'] = verdicts
    if args.json:
        print(json.dumps(result, indent=1))
        return
    dates = sorted({r['date'] for r in rows})
    print(f"{VERSION}: {len(rows)} player-dates, {len(dates)} dates ({dates[0] if dates else '-'}..{dates[-1] if dates else '-'}), "
          f"target next {HORIZON.days} days per played game")
    print(f"pass: MAE gain >= {PASS_GAIN} with 90% interval above 0, thin group no worse than -{THIN_SLACK}")
    for name, cands in result['groups'].items():
        print(f'\n{name}')
        for label, s in cands.items():
            if s:
                gain = '' if label == 'flat' else f"  gain {s['gain']:+.2f} [{s['low']:+.2f}, {s['high']:+.2f}]"
                print(f"  {label:<5} MAE {s['mae']:5.2f}  mean error {s['mean_error']:+5.2f}{gain}  (rows {s['rows']}, dates {s['dates']})")
    print('\nverdicts: ' + ', '.join(f'{k} {"PASS" if v else "fail"}' for k, v in verdicts.items()))


if __name__ == '__main__':
    main()
