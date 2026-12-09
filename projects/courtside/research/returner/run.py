"""returner-value-v1: which pre-absence value predicts a returning player's production, and should an exit game count?

Run once from the repo root: .venv/bin/python -m research.returner.run --output research/returner/results-2026-11-15
Pre-registered in research/returner/protocol.json. Refuses to score unless the protocol and this runner are committed
and clean, and records its looks before any outcome is computed. Read-only parquet through the DuckDB CLI.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import csv
from datetime import date
import hashlib
import io
import json
from pathlib import Path
from statistics import median
import subprocess
import sys

import numpy as np

from research.backtest import asof
from research.backtest.harness import SCORING, clustered
from research.backtest.run import require_committed

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import research_looks  # noqa: E402

PROTOCOL = Path(__file__).with_name('protocol.json')
FIRST, LAST = 2004, 2025
SLICES = {'dev 2004-2014': (2004, 2014), 'confirm 2015-2025': (2015, 2025)}
MIN_GAP, ROTATION, HISTORY, BACK, MIN_BACK, EXIT = 3, 24.0, 10, 10, 3, 0.6
BUCKETS = [(3, 5), (6, 10), (11, 20), (21, 999)]
CANDIDATES = ('M_incl', 'M_excl', 'S_excl', 'L10_excl')


def read(files: list[Path]) -> list[dict]:
    listing = ','.join("'" + str(p).replace("'", "''") + "'" for p in files)
    score = '+'.join(f'({w}*{k})' for k, w in SCORING.items())
    complete = ' AND '.join(f'{k} IS NOT NULL' for k in SCORING)
    sql = f"""SELECT DISTINCT athlete_id pid, game_id, team_id team, cast(game_date AS varchar) "day", minutes,
      ({score}) fpts FROM read_parquet([{listing}]) WHERE season_type=2 AND team_id BETWEEN 1 AND 30
      AND athlete_id IS NOT NULL AND minutes IS NOT NULL AND {complete} ORDER BY pid, "day", game_id"""
    out = subprocess.run(['duckdb', '-no-agent', '-csv', '-c', sql], check=True, capture_output=True, text=True).stdout
    rows, seen = [], set()
    for r in csv.DictReader(io.StringIO(out)):
        day = date.fromisoformat(r['day'])
        season = asof.season_of(day)
        key = int(r['pid']), int(r['game_id'])
        if not FIRST <= season <= LAST or key in seen:
            continue
        seen.add(key)
        rows.append({'pid': key[0], 'game': key[1], 'team': int(r['team']), 'day': day, 'season': season,
                     'minutes': float(r['minutes']), 'fpts': float(r['fpts'])})
    return rows


def cases(rows: list[dict]) -> list[dict]:
    """One case per qualifying absence, with every candidate and the outcome."""
    team_games = defaultdict(set)
    for r in rows:
        team_games[r['team'], r['season']].add(r['day'])
    team_games = {k: sorted(v) for k, v in team_games.items()}
    played = defaultdict(list)
    for r in rows:
        if r['minutes'] > 0:
            played[r['pid'], r['season']].append(r)
    out = []
    for (pid, season), games in played.items():
        games.sort(key=lambda g: (g['day'], g['game']))
        for i in range(HISTORY, len(games)-MIN_BACK+1):
            before, after = games[i-1], games[i]
            if before['team'] != after['team']:
                continue
            schedule = team_games[before['team'], season]
            gap = sum(1 for d in schedule if before['day'] < d < after['day'])
            if gap < MIN_GAP:
                continue
            prior = games[:i]
            last10 = prior[-10:]
            if median(g['minutes'] for g in last10) < ROTATION:
                continue
            back = [g for g in games[i:i+BACK] if g['team'] == before['team']]
            if len(back) < MIN_BACK:
                continue
            ref = median(g['minutes'] for g in prior[-11:-1]) if len(prior) >= 11 else median(g['minutes'] for g in prior[:-1])
            exit_game = before['minutes'] < EXIT*ref
            clean = prior[:-1] if exit_game else prior
            if len(clean) < 5:
                continue
            rate_all = sum(g['fpts'] for g in prior)/max(1e-9, sum(g['minutes'] for g in prior))
            rate_clean = sum(g['fpts'] for g in clean)/max(1e-9, sum(g['minutes'] for g in clean))
            outcome = float(np.mean([g['fpts'] for g in back]))
            out.append({'pid': pid, 'season': season, 'day': after['day'], 'gap': gap, 'exit': exit_game,
                        'outcome': outcome,
                        'M_incl': rate_all*float(np.mean([g['minutes'] for g in prior[-5:]])),
                        'M_excl': rate_clean*float(np.mean([g['minutes'] for g in clean[-5:]])),
                        'S_excl': float(np.mean([g['fpts'] for g in clean])),
                        'L10_excl': float(np.mean([g['fpts'] for g in clean[-10:]]))})
    return out


def summary(values, players, days):
    c = clustered(values, players, days)
    return {k: c[k] for k in ('n', 'players', 'mean', 'ci')}


def score(rows: list[dict]) -> dict:
    origin = date(2000, 1, 1)
    result = {}
    for name, (lo, hi) in SLICES.items():
        cs = [c for c in rows if lo <= c['season'] <= hi]
        ex = [c for c in cs if c['exit']]
        pl, dy = [c['pid'] for c in ex], [(c['day']-origin).days for c in ex]
        h1 = summary([abs(c['M_excl']-c['outcome'])-abs(c['M_incl']-c['outcome']) for c in ex], pl, dy)
        bias = {k: summary([c[k]-c['outcome'] for c in ex], pl, dy) for k in CANDIDATES}
        mae = {k: summary([abs(c[k]-c['outcome']) for c in ex], pl, dy) for k in CANDIDATES}
        apl, ady = [c['pid'] for c in cs], [(c['day']-origin).days for c in cs]
        all_bias = {k: summary([c[k]-c['outcome'] for c in cs], apl, ady) for k in CANDIDATES}
        all_mae = {k: summary([abs(c[k]-c['outcome']) for c in cs], apl, ady) for k in CANDIDATES}
        ratio = {}
        for a, b in BUCKETS:
            sub = [c for c in cs if a <= c['gap'] <= b and c['S_excl'] > 0]
            if sub:
                ratio[f'{a}-{b if b < 999 else "+"}'] = summary([c['outcome']/c['S_excl'] for c in sub], [c['pid'] for c in sub],
                                                               [(c['day']-origin).days for c in sub])
        result[name] = {'cases': len(cs), 'exit_cases': len(ex),
                        'H1_mae_excl_minus_incl': h1, 'H1_pass': h1['ci'][1] is not None and h1['ci'][1] < 0,
                        'H2_bias_exit': bias, 'H2_pass': abs(bias['M_excl']['mean']) < abs(bias['M_incl']['mean']),
                        'mae_exit': mae, 'bias_all': all_bias, 'mae_all': all_mae, 'H3_return_ratio': ratio}
    result['H1_verdict'] = 'pass' if all(result[s]['H1_pass'] for s in SLICES) else 'fail'
    result['H2_verdict'] = 'pass' if all(result[s]['H2_pass'] for s in SLICES) else 'fail'
    return result


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('--root', type=Path, default=asof.DEFAULT_ROOT)
    p.add_argument('--output', type=Path, required=True)
    args = p.parse_args()
    out = args.output.with_suffix('.json')
    if out.exists():
        raise SystemExit('Result exists; a scoring pass is never repeated')
    commit = require_committed([PROTOCOL, Path(__file__)])
    protocol_sha = hashlib.sha256(PROTOCOL.read_bytes()).hexdigest()
    files = asof.source_files(args.root, FIRST-1, LAST)
    looks = [research_looks.record('returner-value-v1', 'box-history:2004-2025', reused=True,
                                   note=f'protocol {protocol_sha[:12]}')]
    result = score(cases(read(files)))
    payload = {'protocol': json.loads(PROTOCOL.read_text()), 'protocol_sha256': protocol_sha, 'commit': commit,
               'sources': [{'source': f.name, 'sha256': asof.sha256(f)} for f in files], 'looks': looks, **result}
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open('x') as f:
        json.dump(payload, f, indent=2, allow_nan=False, default=str)
    print(json.dumps({s: {k: result[s][k] for k in ('cases', 'exit_cases', 'H1_mae_excl_minus_incl', 'H1_pass', 'H2_pass')}
                      for s in SLICES} | {'H1': result['H1_verdict'], 'H2': result['H2_verdict']}, indent=1, default=str))


if __name__ == '__main__':
    main()
