"""role-growth-v1: does a growing role (role-v1) predict points above the player's baseline?

Run once from the repo root: .venv/bin/python -m research.role.run --output research/role/results-2026-11-14
Pre-registered in research/role/protocol.json. Refuses to score unless the protocol, this runner and
backend/courtside/role.py are committed and clean, and records its looks before any outcome is
computed. Read-only parquet through the DuckDB CLI; never opens application SQLite.
"""
from __future__ import annotations

import argparse
from bisect import bisect_left
from collections import defaultdict
import csv
from datetime import date
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys

import numpy as np

from research.backtest import asof
from research.backtest.harness import SCORING, _weights, clustered, adjust, p_above
from research.backtest.run import BUCKETS, label, require_committed

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import research_looks, role  # noqa: E402

PROTOCOL = Path(__file__).with_name('protocol.json')
CODE = [Path(__file__), ROOT/'backend/courtside/role.py']
FIRST, LAST, HOLDOUT = 2002, 2026, 2026
MIN_PLAYED = role.RECENT + role.MIN_PRIOR
ACTIVE_DAYS = 14
MATE_MINUTES, MATE_DAYS = 15.0, 30
MIN_CONTROL = 5
SLICES = {'pooled 2002-2025': (2002, 2025), 'recent 2020-2025': (2020, 2025), '2002-2004': (2002, 2004),
          '2005-2012': (2005, 2012), '2013-2019': (2013, 2019), 'holdout 2026 (exposed)': (2026, 2026)}
GATED = ('pooled 2002-2025', 'recent 2020-2025')


def read(files: list[Path]) -> list[dict]:
    """Played regular-season rows with the role inputs (starter, FGA, FTA, TOV) beside FPTS."""
    listing = ','.join("'" + str(p).replace("'", "''") + "'" for p in files)
    score = '+'.join(f'({w}*{k})' for k, w in SCORING.items())
    complete = ' AND '.join(f'{k} IS NOT NULL' for k in SCORING)
    sql = f"""SELECT DISTINCT athlete_id pid, game_id, team_id team, cast(game_date AS varchar) "day", minutes,
      ({score}) fpts, coalesce(starter, false) starter, field_goals_attempted fga, free_throws_attempted fta,
      turnovers tov FROM read_parquet([{listing}]) WHERE season_type=2 AND team_id BETWEEN 1 AND 30
      AND athlete_id IS NOT NULL AND minutes>0 AND {complete} ORDER BY pid, "day", game_id"""
    out = subprocess.run(['duckdb', '-no-agent', '-csv', '-c', sql], check=True, capture_output=True, text=True).stdout
    rows, seen = [], set()
    for r in csv.DictReader(io.StringIO(out)):
        day = date.fromisoformat(r['day'])
        season = asof.season_of(day)
        key = int(r['pid']), int(r['game_id'])
        if not FIRST-1 <= season <= LAST or key in seen:
            continue
        seen.add(key)
        rows.append({'pid': key[0], 'game_id': key[1], 'team': int(r['team']), 'season': season, 'd': day.toordinal(),
                     'minutes': float(r['minutes']), 'fpts': float(r['fpts']), 'starter': r['starter'] == 'true',
                     'fga': float(r['fga']), 'fta': float(r['fta']), 'tov': float(r['tov'])})
    return rows


class Seasons:
    """As-of access per season: a player's games and a team's game dates strictly before a day."""

    def __init__(self, rows: list[dict]):
        self.games: dict = defaultdict(list)
        days: dict = defaultdict(set)
        self.members: dict = defaultdict(set)
        for r in sorted(rows, key=lambda r: (r['d'], r['game_id'])):
            self.games[r['season'], r['pid']].append(r)
            days[r['season'], r['team']].add(r['d'])
            self.members[r['season'], r['team']].add(r['pid'])
        self.team_days = {k: sorted(v) for k, v in days.items()}
        self.game_days = {k: [g['d'] for g in v] for k, v in self.games.items()}

    def before(self, season: int, pid: int, day: int) -> list[dict]:
        return self.games[season, pid][:bisect_left(self.game_days[season, pid], day)]

    def team_before(self, season: int, team: int, start: int, day: int) -> list[int]:
        ds = self.team_days.get((season, team), [])
        return ds[bisect_left(ds, start):bisect_left(ds, day)]


def lines_for(games: list[dict], team_days: list[int]) -> list[dict]:
    on = {g['d']: g for g in games}
    return [{**on[d], 'dnp': False} if d in on else {'d': d, 'dnp': True, 'minutes': 0} for d in team_days]


def teammate_out(s: Seasons, season: int, pid: int, team: int, day: int, recent_days: list[int]) -> bool:
    """Box-only analogue of fraud watch's absent_teammates (protocol rule.cause_for_growing)."""
    team_days = s.team_before(season, team, 0, day)
    if not team_days:
        return False
    latest = team_days[-1]
    for mate in s.members[season, team] - {pid}:
        games = s.before(season, mate, day)
        if not games or games[-1]['team'] != team or games[-1]['d'] < day - MATE_DAYS or games[-1]['d'] == latest:
            continue
        if np.mean([g['minutes'] for g in games[-5:]]) < MATE_MINUTES:
            continue
        played = {g['d'] for g in games}
        if any(d not in played for d in recent_days):
            return True
    return False


def anchors(rows: list[dict]) -> list[dict]:
    s, out = Seasons(rows), asof.Outcomes(rows)
    first, last, players = {}, {}, defaultdict(set)
    for r in rows:
        first[r['season']] = min(first.get(r['season'], r['d']), r['d'])
        last[r['season']] = max(last.get(r['season'], r['d']), r['d'])
        players[r['season']].add(r['pid'])
    found = []
    for season in range(FIRST, LAST+1):
        if season not in first:
            continue
        monday = first[season] + (7 - date.fromordinal(first[season]).weekday()) % 7
        for day in range(monday, last[season]+1, 7):
            for pid in sorted(players[season]):
                games = s.before(season, pid, day)
                if not games or games[-1]['d'] < day - ACTIVE_DAYS:
                    continue
                team = games[-1]['team']
                with_team = [g for g in games if g['team'] == team]
                if len(with_team) < MIN_PLAYED:
                    continue
                team_days = s.team_before(season, team, with_team[0]['d'], day)
                row = role.classify(lines_for(with_team, team_days))
                if row['status'] != 'ok':
                    continue
                rate = (len(with_team)+4)/(len(team_days)+5)
                recent = with_team[-role.RECENT:]
                mates = row['trend'] == 'growing' and not row['returning'] and \
                    teammate_out(s, season, pid, team, day, [g['d'] for g in recent])
                x = {'pid': pid, 'day': day, 'team': team, 'season': season, 'trend': row['trend'],
                     'cause': role.cause(row, mates), 'gain': row['minutes_gain'],
                     'prior_minutes': row['before']['minutes'],
                     'bucket': int(np.searchsorted(BUCKETS, row['before']['minutes'], side='right')),
                     'base_season': float(np.mean([g['fpts'] for g in games]))*rate,
                     'base_form': float(np.mean([g['fpts'] for g in recent]))*rate}
                for h in (7, 14):
                    x[f'team{h}'] = label(out, x, last[season], h, per_team=True)
                x['min14'] = label(out, x, last[season], 14, per_team=True, field='minutes')
                found.append(x)
        print(season, len(found), flush=True)
    return found


# -- statistics -------------------------------------------------------------------------------------

def matched(rows: list[dict], horizon: str, baseline: str) -> dict[int, float]:
    """Flagged row index -> residual minus its anchor/bucket steady control mean."""
    control = defaultdict(list)
    for r in rows:
        if r['trend'] == 'steady' and r[horizon] is not None:
            control[r['day'], r['bucket']].append(r[horizon] - r[baseline])
    means = {k: float(np.mean(v)) for k, v in control.items() if len(v) >= MIN_CONTROL}
    return {i: r[horizon] - r[baseline] - means[r['day'], r['bucket']] for i, r in enumerate(rows)
            if r['trend'] != 'steady' and r[horizon] is not None and (r['day'], r['bucket']) in means}


def in_slice(r: dict, name: str) -> bool:
    lo, hi = SLICES[name]
    return lo <= r['season'] <= hi


def summary(rows: list[dict], diffs: dict[int, float], pick, name: str, bar: float) -> dict:
    idx = [i for i in diffs if pick(rows[i]) and in_slice(rows[i], name)]
    if len(idx) < 2:
        return {'n': len(idx), 'mean': None, 'ci': [None, None], 'p_bar': 1.}
    c = clustered([diffs[i] for i in idx], [rows[i]['pid'] for i in idx], [rows[i]['day'] for i in idx])
    return {'n': c['n'], 'players': c['players'], 'date_blocks': c['date_blocks'], 'mean': c['mean'],
            'se': c['se'], 'ci': c['ci'], 'bar': bar, 'p_bar': p_above(c['mean'], c['se'], bar)}


def group_difference(rows: list[dict], diffs: dict[int, float], a, b, name: str, *, draws: int = 499,
                     seed: int = 1126) -> dict:
    """mean(a) - mean(b) with players and 28-day blocks resampled separately, summed (harness.joint)."""
    idx = [i for i in diffs if in_slice(rows[i], name) and (a(rows[i]) or b(rows[i]))]
    v = np.array([diffs[i] for i in idx])
    ga = np.array([a(rows[i]) for i in idx], dtype=float)
    gb = 1 - ga
    if ga.sum() < 2 or gb.sum() < 2:
        return {'n_a': int(ga.sum()), 'n_b': int(gb.sum()), 'mean': None, 'ci': [None, None], 'p_bar': 1.}
    mean = float((v*ga).sum()/ga.sum() - (v*gb).sum()/gb.sum())
    rng, centered = np.random.default_rng(seed), np.zeros(draws)
    for keys in ([rows[i]['pid'] for i in idx], np.array([rows[i]['day'] for i in idx])//28):
        inv, w, k = _weights(keys, draws, rng)
        if k < 2:
            continue
        sa, na = np.bincount(inv, v*ga, k), np.bincount(inv, ga, k)
        sb, nb = np.bincount(inv, v*gb, k), np.bincount(inv, gb, k)
        with np.errstate(invalid='ignore', divide='ignore'):
            centered += (w @ sa)/(w @ na) - (w @ sb)/(w @ nb) - mean
    se = float(np.nanstd(centered, ddof=1))
    if not np.isfinite(se):
        return {'n_a': int(ga.sum()), 'n_b': int(gb.sum()), 'mean': mean, 'se': None, 'ci': [None, None], 'p_bar': 1.}
    return {'n_a': int(ga.sum()), 'n_b': int(gb.sum()), 'mean': mean, 'se': se,
            'ci': [mean-1.96*se, mean+1.96*se], 'bar': 0., 'p_bar': p_above(mean, se, 0.)}


GROWING = {'growing': lambda r: r['trend'] == 'growing',
           'growing: rotation': lambda r: r['cause'] == 'rotation',
           'growing: teammate out': lambda r: r['cause'] == 'teammate out',
           'growing: return': lambda r: r['cause'] == 'return',
           'shrinking': lambda r: r['trend'] == 'shrinking'}


def score(rows: list[dict]) -> dict:
    diffs = {(h, b): matched(rows, h, b) for h in ('team7', 'team14') for b in ('base_season', 'base_form')}
    family = {}
    f1 = {n: summary(rows, diffs['team14', 'base_season'], GROWING['growing'], n, 1.) for n in GATED}
    f2 = {n: summary(rows, diffs['team14', 'base_form'], GROWING['growing'], n, 0.) for n in GATED}
    f3 = {n: group_difference(rows, diffs['team14', 'base_season'], GROWING['growing: rotation'],
                              GROWING['growing: teammate out'], n) for n in GATED}
    for key, cells in (('F1', f1), ('F2', f2), ('F3', f3)):
        family[key] = {'slices': cells, 'p': max(c['p_bar'] for c in cells.values())}
    adjusted = adjust({k: v['p'] for k, v in family.items()}, list(family))
    for k in family:
        family[k]['holm_p'] = adjusted[k]
        family[k]['verdict'] = 'pass' if adjusted[k] < .05 else 'fail'
    descriptive = []
    for (h, b), d in diffs.items():
        for group, pick in GROWING.items():
            for name in SLICES:
                descriptive.append({'horizon': h, 'baseline': b, 'group': group, 'slice': name,
                                    **summary(rows, d, pick, name, 0.)})
    persistence = []
    for group, pick in GROWING.items():
        for name in SLICES:
            sel = [r for r in rows if pick(r) and in_slice(r, name) and r['min14'] is not None]
            if sel:
                kept = [r['min14'] - r['prior_minutes'] for r in sel]
                persistence.append({'group': group, 'slice': name, 'n': len(sel),
                                    'gain': float(np.mean([r['gain'] for r in sel])),
                                    'minutes_kept_per_team_game': float(np.mean(kept)),
                                    'share_of_gain': float(np.mean(kept)/np.mean([r['gain'] for r in sel]))})
    counts = {'anchors': len(rows), **{t: sum(r['trend'] == t for r in rows) for t in ('growing', 'shrinking', 'steady')},
              **{f'cause {c}': sum(r['cause'] == c for r in rows) for c in ('return', 'teammate out', 'rotation')},
              'flagged_without_control_team14': sum(r['trend'] != 'steady' and r['team14'] is not None for r in rows)
              - len(diffs['team14', 'base_season'])}
    return {'family': family, 'descriptive': descriptive, 'persistence': persistence, 'counts': counts}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('--root', type=Path, default=asof.DEFAULT_ROOT)
    p.add_argument('--output', type=Path, required=True)
    args = p.parse_args()
    out = args.output.with_suffix('.json')
    if out.exists():
        raise SystemExit('Result exists; a scoring pass is never repeated')
    commit = require_committed([PROTOCOL, *CODE])
    protocol_sha = hashlib.sha256(PROTOCOL.read_bytes()).hexdigest()
    files = asof.source_files(args.root, FIRST-1, LAST)
    # Looks are recorded before any outcome is computed: a crash after this still spends them.
    looks = [research_looks.record('role-growth-v1', split, reused=True, note=f'protocol {protocol_sha[:12]}')
             for split in ('box-history:2002-2025', 'box-form:2026')]
    rows = anchors(read(files))
    result = score(rows)
    payload = {'protocol': json.loads(PROTOCOL.read_text()), 'protocol_sha256': protocol_sha, 'commit': commit,
               'sources': [{'source': f.name, 'sha256': asof.sha256(f)} for f in files],
               'looks': looks, **result}
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open('x') as f:
        json.dump(payload, f, indent=2, allow_nan=False)
    print(json.dumps({k: {'p': v['p'], 'holm_p': v['holm_p'], 'verdict': v['verdict'],
                          'means': {n: c['mean'] for n, c in v['slices'].items()}}
                      for k, v in result['family'].items()}, indent=2))


if __name__ == '__main__':
    main()
