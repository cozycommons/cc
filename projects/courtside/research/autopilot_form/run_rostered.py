"""rostered-realized-v1 (protocol-rostered.json): per-game accuracy of the S10 realized shrink for rostered
players against the lineup's basis and autopilot's minutes-trend value, on saved pregame freezes. Reads
production SQLite once into memory, no network.

  .venv/bin/python -I research/autopilot_form/run_rostered.py --check     # row counts only, no outcomes
  .venv/bin/python -I research/autopilot_form/run_rostered.py --out research/autopilot_form/results-rostered-v1.json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run as fa_study  # noqa: E402  (shared loader, box lines and as-of history)

PROTOCOL = Path(__file__).with_name('protocol-rostered.json')
K = 10
SEED, RESAMPLES = 1118, 10_000
TIERS = ((0, 20), (20, 30), (30, 40), (40, 999))


def shrink(prior: float, played: list[float]) -> float:
    return (sum(played) + K * prior) / (len(played) + K)


def rows_from(db, account_id, season, lines):
    latest: dict[tuple, dict] = {}
    for pid, event, tip, captured, raw in db.execute(
            'SELECT player_id,event_id,tipoff,captured_at,payload FROM minutes_trend_forecasts '
            'WHERE account_id=? AND season=?', (account_id, season)):
        p = json.loads(raw)
        if (p.get('availability') != 'ONTEAM' or p.get('injury_at_capture') not in ('ACTIVE', 'DAY_TO_DAY')
                or fa_study.stamp(captured) >= fa_study.stamp(tip)):
            continue
        if not all(isinstance(p.get(k), (int, float)) for k in ('baseline', 'baseline_if_play', 'mean_if_play')):
            continue
        key = (int(pid), event)
        if key not in latest or captured > latest[key]['captured']:
            latest[key] = {'id': int(pid), 'name': p.get('name'), 'event': event, 'captured': captured,
                           'espn': p['baseline'], 'B0': p['baseline_if_play'], 'B1': p['mean_if_play']}
    rows, excluded = [], {'dnp_or_missing': 0}
    for r in latest.values():
        games = lines.get(r['id'], [])
        target = [g for g in games if g.get('event') == r['event']]
        if not target or target[0]['dnp'] is not False or target[0]['fpts'] is None:
            excluded['dnp_or_missing'] += 1
            continue
        played = fa_study.history(games, fa_study.stamp(r['captured']))
        rows.append({**r, 'actual': target[0]['fpts'], 'n': len(played),
                     'C0': shrink(r['B0'], played), 'C1': shrink(r['B1'], played)})
    return rows, excluded


def summary(rows, a, b):
    d = [(r[a] - r['actual']) ** 2 - (r[b] - r['actual']) ** 2 for r in rows]
    return {'n': len(rows), 'mse_diff': round(sum(d) / len(d), 3),
            'rmse': {k: round((sum((r[k] - r['actual']) ** 2 for r in rows) / len(rows)) ** .5, 3) for k in (a, b)},
            'bias': {k: round(sum(r[k] - r['actual'] for r in rows) / len(rows), 3) for k in (a, b)}}


def cluster_p(rows, a, b, rng):
    by_player: dict[int, list[float]] = {}
    for r in rows:
        by_player.setdefault(r['id'], []).append((r[a] - r['actual']) ** 2 - (r[b] - r['actual']) ** 2)
    players = list(by_player.values())
    means = []
    for _ in range(RESAMPLES):
        sample = [x for _ in players for x in rng.choice(players)]
        means.append(sum(sample) / len(sample))
    means.sort()
    return (sum(m >= 0 for m in means) / RESAMPLES,
            [round(means[int(.025 * (RESAMPLES - 1))], 3), round(means[int(.975 * (RESAMPLES - 1))], 3)])


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    db = fa_study.load(extra=('minutes_trend_forecasts',))
    account_id, season = db.execute('SELECT id,season FROM accounts').fetchone()
    scoring = json.loads(db.execute('SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=? '
                                    'ORDER BY tipoff DESC LIMIT 1', (account_id, season)).fetchone()[0])['scoring']
    lines = fa_study.box_lines(db, account_id, season, scoring)
    rows, excluded = rows_from(db, account_id, season, lines)
    if args.check:
        print(json.dumps({'rows': len(rows), 'players': len({r['id'] for r in rows}), **excluded}))
        return 0
    rng = random.Random(SEED)
    primary = summary(rows, 'C0', 'B0')
    primary['p_one_sided'], primary['ci95'] = cluster_p(rows, 'C0', 'B0', rng)
    secondary = summary(rows, 'C1', 'B1')
    secondary['p_one_sided'], secondary['ci95'] = cluster_p(rows, 'C1', 'B1', rng)
    tiers = {}
    for lo, hi in TIERS:
        sub = [r for r in rows if lo <= r['espn'] < hi]
        if sub:
            tiers[f'{lo}-{hi}'] = {'C0_vs_B0': summary(sub, 'C0', 'B0'), 'C1_vs_B1': summary(sub, 'C1', 'B1'),
                                   'players': len({r['id'] for r in sub})}
    useful = primary['rmse']['B0'] - primary['rmse']['C0'] >= .25
    verdict = ('pass' if primary['mse_diff'] < 0 and primary['p_one_sided'] < .05 else 'not shown')
    result = {'protocol': json.loads(PROTOCOL.read_text())['id'],
              'protocol_sha256': hashlib.sha256(PROTOCOL.read_bytes()).hexdigest(),
              'scored_at': datetime.now(timezone.utc).isoformat(), 'excluded': excluded,
              'players': len({r['id'] for r in rows}), 'primary_C0_vs_B0': primary, 'useful_size': useful,
              'secondary_C1_vs_B1': secondary, 'tiers': tiers, 'verdict': verdict}
    if args.out:
        args.out.write_text(json.dumps(result, indent=1) + '\n')
    print(json.dumps(result, indent=1))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
