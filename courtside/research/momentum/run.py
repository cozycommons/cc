"""momentum-v1: does a momentum term predict FPTS per team game beyond form and role-v1?

Pre-registered in research/momentum/protocol.json.

  .venv/bin/python -m research.momentum.run --dry            # features only, no outcome is read
  .venv/bin/python -m research.momentum.run --output research/momentum/results-2026-11-15

The scoring pass refuses unless the protocol, this runner, momentum.py and role.py are committed and
clean, and records its looks before any outcome is computed. Read-only parquet through the DuckDB CLI;
never opens application SQLite. It writes backend/courtside/momentum_model.json (the fold trained on
2013-2025) only during the scoring pass.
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
from research.backtest.harness import SCORING, adjust, joint, p_above
from research.backtest.run import BUCKETS, label, require_committed

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import momentum as mo, research_looks, role  # noqa: E402

PROTOCOL = Path(__file__).with_name('protocol.json')
CODE = [Path(__file__), ROOT/'backend/courtside/momentum.py', ROOT/'backend/courtside/role.py']
MODEL_OUT = ROOT/'backend/courtside/momentum_model.json'
FIRST, LAST, HOLDOUT = 2013, 2026, 2026
GATE = (2020, 2025)
SLICES = {'gate 2020-2025': GATE, 'early 2016-2019': (2016, 2019), 'holdout 2026 (exposed)': (HOLDOUT, HOLDOUT)}
ACTIVE_DAYS = 14
LAMBDA = 100.
POOL = (151, 300)
HORIZONS = (7, 14, 21)
ROLE_KEYS = ('r_rotation', 'r_mate', 'r_return', 'r_shrinking', 'r_thin')


# -- data -------------------------------------------------------------------------------------------

def read(files: list[Path]) -> list[dict]:
    """Played and DNP regular-season rows with the momentum inputs."""
    listing = ','.join("'" + str(p).replace("'", "''") + "'" for p in files)
    score = '+'.join(f'({w}*{k})' for k, w in SCORING.items())
    complete = ' AND '.join(f'{k} IS NOT NULL' for k in SCORING)
    sql = f"""SELECT DISTINCT athlete_id pid, game_id, team_id team, cast(game_date AS varchar) "day",
      coalesce(minutes, 0) AS "minutes", CASE WHEN {complete} THEN ({score}) END fpts, starter,
      coalesce(did_not_play, false) dnp, coalesce(reason ILIKE '%COACH%', false) cd,
      field_goals_attempted fga, free_throws_attempted fta, turnovers tov, team_score - opponent_team_score margin
      FROM read_parquet([{listing}], union_by_name=true) WHERE season_type=2 AND team_id BETWEEN 1 AND 30
      AND athlete_id IS NOT NULL ORDER BY pid, "day", game_id"""
    out = subprocess.run(['duckdb', '-no-agent', '-csv', '-nullvalue', '', '-c', sql], check=True, capture_output=True, text=True).stdout
    rows, seen = [], set()
    for r in csv.DictReader(io.StringIO(out)):
        day = date.fromisoformat(r['day'])
        season = asof.season_of(day)
        key = int(r['pid']), int(r['game_id'])
        if not FIRST-1 <= season <= LAST or key in seen:
            continue
        seen.add(key)
        minutes = float(r['minutes'] or 0)
        played = minutes > 0 and r['fpts'] != '' and r['dnp'] != 'true'
        if not played and r['dnp'] != 'true':
            continue  # zero-minute rows that are not DNPs carry nothing
        rows.append({'pid': key[0], 'game_id': key[1], 'team': int(r['team']), 'season': season,
                     'd': day.toordinal(), 'played': played, 'minutes': minutes if played else 0.,
                     'fpts': float(r['fpts']) if played else 0.,
                     'starter': None if r['starter'] == '' else r['starter'] == 'true',
                     'cd': r['cd'] == 'true' and not played,
                     'use': (float(r['fga'] or 0) + mo_fta(r) + float(r['tov'] or 0)) if played else 0.,
                     'fga': float(r['fga'] or 0), 'fta': float(r['fta'] or 0), 'tov': float(r['tov'] or 0),
                     'margin': None if r['margin'] == '' else float(r['margin'])})
    team_use = defaultdict(float)
    for r in rows:
        team_use[r['game_id'], r['team']] += r['use']
    for r in rows:
        r['team_use'] = team_use[r['game_id'], r['team']] or None
    return rows


def mo_fta(r: dict) -> float:
    return role.USAGE_FTA*float(r['fta'] or 0)


class Seasons:
    """Per season: each player's rows and each team's game dates, as of a day."""

    def __init__(self, rows: list[dict]):
        self.games: dict = defaultdict(list)
        days: dict = defaultdict(set)
        self.members: dict = defaultdict(set)
        for r in sorted(rows, key=lambda r: (r['d'], r['game_id'])):
            self.games[r['season'], r['pid']].append(r)
            if r['played']:
                days[r['season'], r['team']].add(r['d'])
                self.members[r['season'], r['team']].add(r['pid'])
        self.team_days = {k: sorted(v) for k, v in days.items()}
        self.game_days = {k: [g['d'] for g in v] for k, v in self.games.items()}

    def before(self, season: int, pid: int, day: int) -> list[dict]:
        return self.games[season, pid][:bisect_left(self.game_days[season, pid], day)]

    def team_before(self, season: int, team: int, start: int, day: int) -> list[int]:
        ds = self.team_days.get((season, team), [])
        return ds[bisect_left(ds, start):bisect_left(ds, day)]


def priors(rows: list[dict]) -> tuple[dict, dict]:
    """(player priors {(season, pid): (fp, minutes)} from the season before, bucket priors {(season, b)})."""
    totals = defaultdict(lambda: [0, 0., 0.])
    for r in rows:
        if r['played']:
            t = totals[r['season'], r['pid']]
            t[0] += 1
            t[1] += r['fpts']
            t[2] += r['minutes']
    player, bucket = {}, defaultdict(list)
    for (season, pid), (n, fp, mins) in totals.items():
        if n >= 10:
            player[season+1, pid] = (fp/n, mins/n)
            bucket[season+1, int(np.searchsorted(BUCKETS, mins/n, side='right'))].append((fp/n, mins/n))
    return player, {k: tuple(np.mean(v, axis=0)) for k, v in bucket.items()}


def lines_for(games: list[dict], team_days: list[int]) -> list[dict]:
    """One line per team game date from his first played game with the team."""
    on = {g['d']: g for g in games}
    out = []
    for d in team_days:
        g = on.get(d)
        out.append(g if g is not None else {'d': d, 'played': False, 'minutes': 0., 'cd': False, 'fpts': 0.})
    return out


def role_flags(lines: list[dict], mates_out: float) -> dict:
    rl = [{'dnp': not g['played'], 'minutes': g['minutes'], 'starter': g.get('starter'), 'fga': g.get('fga', 0),
           'fta': g.get('fta', 0), 'tov': g.get('tov', 0)} for g in lines]
    row = role.classify(rl)
    if row['status'] != 'ok':
        return {k: 0. for k in ROLE_KEYS} | {'r_thin': 1., 'trend': 'thin'}
    c = role.cause(row, mates_out > 0)
    return {'r_rotation': float(c == 'rotation'), 'r_mate': float(c == 'teammate out'),
            'r_return': float(c == 'return'), 'r_shrinking': float(row['trend'] == 'shrinking'), 'r_thin': 0.,
            'trend': row['trend']}


def anchors(rows: list[dict], *, with_labels: bool) -> list[dict]:
    s = Seasons(rows)
    out = asof.Outcomes([r for r in rows if r['played']]) if with_labels else None
    player_prior, bucket_prior = priors(rows)
    first, last, players = {}, {}, defaultdict(set)
    for r in rows:
        if r['played']:
            first[r['season']] = min(first.get(r['season'], r['d']), r['d'])
            last[r['season']] = max(last.get(r['season'], r['d']), r['d'])
            players[r['season']].add(r['pid'])
    found = []
    for season in range(FIRST, LAST+1):
        monday = first[season] + (7 - date.fromordinal(first[season]).weekday()) % 7
        for day in range(monday, last[season]+1, 7):
            for pid in sorted(players[season]):
                games = s.before(season, pid, day)
                played = [g for g in games if g['played']]
                if not played or played[-1]['d'] < day - ACTIVE_DAYS:
                    continue
                team = played[-1]['team']
                with_team = [g for g in games if g['team'] == team]
                start = next(g['d'] for g in with_team if g['played'])
                team_days = s.team_before(season, team, start, day)
                lines = lines_for([g for g in with_team if g['d'] >= start], team_days)
                p = sum(g['played'] for g in lines)
                if p < mo.MIN_PLAYED:
                    continue
                mpg = float(np.mean([g['minutes'] for g in lines if g['played']]))
                prior = player_prior.get((season, pid)) or \
                    bucket_prior.get((season, int(np.searchsorted(BUCKETS, mpg, side='right'))))
                if prior is None:
                    continue
                recent = [g['d'] for g in lines if g['played']][-mo.RECENT:]
                mates = []
                for mate in s.members[season, team] - {pid}:
                    mg = [g for g in s.before(season, mate, day) if g['played'] and g['team'] == team]
                    if mg and mg[-1]['d'] >= day - mo.MATE_DAYS:
                        mates.append({'minutes5': float(np.mean([g['minutes'] for g in mg[-5:]])),
                                      'days': {g['d'] for g in mg}})
                mate_minutes = mo.teammates(recent, team_days[-1], mates)
                f = mo.features(lines, prior[0], prior[1], mo.K, mate_minutes)
                if f is None:
                    continue
                n5 = sum(1 for g in lines if g['played'] and g['d'] >= day - 15 and g['d'] in recent)
                x = {'pid': pid, 'day': day, 'team': team, 'season': season, 'base': f['base'],
                     'rate': f['shape']['rate'],
                     'heat5': f['shape']['rate']*(f['shape']['fp_season'] + min(.5, n5/(n5+5))
                                                  * (f['shape']['fp5'] - f['shape']['fp_season'])),
                     'prior_minutes': f['shape']['minutes_before'], 'shape': f['shape'], **f['x'],
                     **role_flags(lines, mate_minutes[0])}
                if with_labels:
                    for h in HORIZONS:
                        x[f'team{h}'] = label(out, x, last[season], h, per_team=True)
                    x['min14'] = label(out, x, last[season], 14, per_team=True, field='minutes')
                found.append(x)
        print(season, len(found), flush=True)
    return found


# -- models -----------------------------------------------------------------------------------------

SETS = {
    'L1': list(mo.CONTROLS),
    'L2': list(mo.CONTROLS) + list(ROLE_KEYS) + [f'{k}_x_form' for k in ROLE_KEYS],
    'L3': list(mo.FEATURES),
    'L3+role': list(mo.FEATURES) + list(ROLE_KEYS) + [f'{k}_x_form' for k in ROLE_KEYS],
}


def matrix(rows: list[dict], names: list[str]) -> np.ndarray:
    cols = []
    for n in names:
        if n.endswith('_x_form'):
            k = n[:-len('_x_form')]
            cols.append([r[k]*r['form_gap'] for r in rows])
        else:
            cols.append([r[n] for r in rows])
    return np.array(cols, dtype=float).T


def ridge(X: np.ndarray, y: np.ndarray) -> dict:
    mean, sd = X.mean(axis=0), X.std(axis=0)
    sd = np.where(sd > 0, sd, 1.)
    Z = (X - mean)/sd
    ybar = y.mean()
    coef = np.linalg.solve(Z.T @ Z + LAMBDA*np.eye(Z.shape[1]), Z.T @ (y - ybar))
    return {'mean': mean, 'sd': sd, 'coef': coef, 'intercept': float(ybar)}


def apply(m: dict, X: np.ndarray) -> np.ndarray:
    return m['intercept'] + ((X - m['mean'])/m['sd']) @ m['coef']


def walk(rows: list[dict]) -> tuple[dict, dict]:
    """Walk-forward predictions per model (team14 fit) and the fold fits."""
    seasons = np.array([r['season'] for r in rows])
    has = np.array([r['team14'] is not None for r in rows])
    base = np.array([r['base'] for r in rows])
    y14 = np.array([r['team14'] if r['team14'] is not None else np.nan for r in rows])
    preds = {k: np.full(len(rows), np.nan) for k in SETS}
    fits = {}
    for s in range(2016, LAST+1):
        train, test = (seasons < s) & has, seasons == s
        if not train.any() or not test.any():
            continue
        for name, cols in SETS.items():
            X = matrix(rows, cols)
            m = ridge(X[train], y14[train] - base[train])
            preds[name][test] = base[test] + apply(m, X[test])
            fits[name, s] = m
    return preds, fits


# -- statistics -------------------------------------------------------------------------------------

def in_slice(seasons: np.ndarray, name: str) -> np.ndarray:
    lo, hi = SLICES[name]
    return (seasons >= lo) & (seasons <= hi)


def cell(values, players, days, bar=0.) -> dict:
    j = joint(np.asarray(values, dtype=float), players, days)
    mean = float(j['mean'][0])
    se = float(j['se'][0]) if j['enough_clusters'] else None
    return {'n': j['n'], 'players': j.get('players'), 'date_blocks': j['date_blocks'], 'mean': mean, 'se': se,
            'ci': [mean-1.96*se, mean+1.96*se] if se is not None else [None, None], 'bar': bar,
            'p_bar': p_above(mean, se, bar)}


def mse_gain(rows, preds, ref, cand, h, name) -> dict:
    seasons = np.array([r['season'] for r in rows])
    y = np.array([r[f'team{h}'] if r[f'team{h}'] is not None else np.nan for r in rows])
    m = in_slice(seasons, name) & np.isfinite(y) & np.isfinite(preds[ref]) & np.isfinite(preds[cand])
    gain = (preds[ref][m]-y[m])**2 - (preds[cand][m]-y[m])**2
    c = cell(gain, [r['pid'] for r, k in zip(rows, m) if k], np.array([r['day'] for r in rows])[m])
    rmse_ref = float(np.sqrt(np.mean((preds[ref][m]-y[m])**2)))
    c.update({'rmse_ref': rmse_ref, 'rmse_gain': rmse_ref - float(np.sqrt(np.mean((preds[cand][m]-y[m])**2))),
              'mae_gain': float(np.mean(np.abs(preds[ref][m]-y[m]) - np.abs(preds[cand][m]-y[m])))})
    return c


def tercile_spread(rows, preds, name, pick=lambda r: r['trend'] == 'shrinking', h=14) -> dict:
    """Top minus bottom tercile (by L3's predicted residual, within season) of realized team_h - base."""
    vals, players, days = [], [], []
    by_season = defaultdict(list)
    for i, r in enumerate(rows):
        if pick(r) and r[f'team{h}'] is not None and np.isfinite(preds['L3'][i]):
            by_season[r['season']].append(i)
    lo, hi = SLICES[name]
    groups = {'top': [], 'bottom': [], 'middle': []}
    for s, idx in by_season.items():
        if not lo <= s <= hi:
            continue
        order = sorted(idx, key=lambda i: preds['L3'][i] - rows[i]['base'])
        k = len(order)//3
        groups['bottom'] += order[:k]
        groups['top'] += order[len(order)-k:]
        groups['middle'] += order[k:len(order)-k]
    # Paired by weighting: +1/n_top for top rows, -1/n_bottom for bottom rows, scaled to row means.
    nt, nb = len(groups['top']), len(groups['bottom'])
    if nt < 2 or nb < 2:
        return {'n': nt + nb, 'mean': None, 'ci': [None, None], 'p_bar': 1.}
    for i in groups['top']:
        vals.append((rows[i][f'team{h}'] - rows[i]['base'])*(nt+nb)/nt)
        players.append(rows[i]['pid'])
        days.append(rows[i]['day'])
    for i in groups['bottom']:
        vals.append(-(rows[i][f'team{h}'] - rows[i]['base'])*(nt+nb)/nb)
        players.append(rows[i]['pid'])
        days.append(rows[i]['day'])
    c = cell(vals, players, np.array(days), bar=1.)
    for g, idx in groups.items():
        c[f'{g}_realized'] = float(np.mean([rows[i][f'team{h}'] - rows[i]['base'] for i in idx])) if idx else None
        c[f'{g}_predicted'] = float(np.mean([preds['L3'][i] - rows[i]['base'] for i in idx])) if idx else None
        c[f'{g}_n'] = len(idx)
    return c


def replay(rows, preds, name) -> tuple[dict, dict]:
    """Proxy pool ranks 151-300 by base each Monday; top-3 by L3 vs heat5 (and L1), realized team7."""
    by_day = defaultdict(list)
    for i, r in enumerate(rows):
        by_day[r['day']].append(i)
    lo, hi = SLICES[name]
    diffs, diffs_l1, days, picks = [], [], [], []
    for day in sorted(by_day):
        idx = by_day[day]
        if not lo <= rows[idx[0]]['season'] <= hi or not np.isfinite(preds['L3'][idx]).all():
            continue
        ranked = sorted(idx, key=lambda i: (-rows[i]['base'], rows[i]['pid']))
        pool = [i for i in ranked[POOL[0]-1:POOL[1]] if rows[i]['team7'] is not None]
        if len(pool) < 3:
            continue
        def top(key):
            return sorted(pool, key=lambda i: (-key(i), rows[i]['pid']))[:3]
        got = {k: float(np.mean([rows[i]['team7'] for i in top(f)])) for k, f in
               (('L3', lambda i: preds['L3'][i]), ('L1', lambda i: preds['L1'][i]), ('heat5', lambda i: rows[i]['heat5']),
                ('base', lambda i: rows[i]['base']))}
        diffs.append(got['L3'] - got['heat5'])
        diffs_l1.append(got['L3'] - got['L1'])
        days.append(day)
        picks.append(got)
    if len(diffs) < 2:
        return {'n': len(diffs), 'mean': None, 'ci': [None, None], 'p_bar': 1.}, {}
    main = cell(diffs, None, np.array(days))
    extra = {'L3_vs_L1': cell(diffs_l1, None, np.array(days)),
             'heat5_vs_base': cell([p['heat5'] - p['base'] for p in picks], None, np.array(days)),
             'weeks': len(picks)}
    return main, extra


def describe(rows, preds) -> dict:
    """Labels against realized residuals, feature coefficients and shrinking splits (not gated)."""
    out = {}
    seasons = np.array([r['season'] for r in rows])
    for name in SLICES:
        m = in_slice(seasons, name)
        res = {}
        mom = preds['L3'] - np.array([r['base'] for r in rows])
        groups = {
            'momentum growing': lambda i: mom[i] >= mo.GROWING and rows[i]['out_now'] == 0,
            'momentum steady': lambda i: mo.SHRINKING < mom[i] < mo.GROWING and rows[i]['out_now'] == 0,
            'momentum shrinking': lambda i: mom[i] <= mo.SHRINKING and rows[i]['out_now'] == 0,
            'role-v1 growing': lambda i: rows[i]['trend'] == 'growing',
            'role-v1 shrinking': lambda i: rows[i]['trend'] == 'shrinking',
            'role-v1 steady': lambda i: rows[i]['trend'] == 'steady',
            'role-v1 shrinking, coach DNP in last 10': lambda i: rows[i]['trend'] == 'shrinking' and rows[i]['dnp_cd'] > 0,
            'role-v1 shrinking, 2+ blowouts in last 5': lambda i: rows[i]['trend'] == 'shrinking' and rows[i]['blowout5'] >= .4,
            'role-v1 shrinking, teammate back': lambda i: rows[i]['trend'] == 'shrinking' and rows[i]['mates_back'] > 0,
            'role-v1 shrinking, lost start': lambda i: rows[i]['trend'] == 'shrinking' and rows[i]['start_gap'] <= -.4,
            'thin (3-9 played), momentum shrinking': lambda i: rows[i]['r_thin'] == 1 and mom[i] <= mo.SHRINKING and rows[i]['out_now'] == 0,
            'thin (3-9 played), momentum growing': lambda i: rows[i]['r_thin'] == 1 and mom[i] >= mo.GROWING and rows[i]['out_now'] == 0,
        }
        for g, pick in groups.items():
            idx = [i for i in np.where(m)[0] if rows[i]['team14'] is not None and np.isfinite(preds['L3'][i]) and pick(i)]
            if len(idx) < 10:
                res[g] = {'n': len(idx)}
                continue
            realized = [rows[i]['team14'] - rows[i]['base'] for i in idx]
            c = cell(realized, [rows[i]['pid'] for i in idx], np.array([rows[i]['day'] for i in idx]))
            c['predicted'] = float(np.mean([mom[i] for i in idx]))
            c['share_below_base'] = float(np.mean([v < 0 for v in realized]))
            c['vs_last5'] = float(np.mean([rows[i]['team14'] - rows[i]['heat5'] for i in idx]))
            kept = [rows[i]['min14'] - rows[i]['prior_minutes'] for i in idx
                    if rows[i]['min14'] is not None and rows[i]['prior_minutes'] is not None]
            c['minutes14_minus_before'] = float(np.mean(kept)) if kept else None
            res[g] = c
        out[name] = res
    return out


def score(rows: list[dict]) -> tuple[dict, dict]:
    preds, fits = walk(rows)
    family = {}
    h1 = {n: mse_gain(rows, preds, 'L1', 'L3', 14, n) for n in SLICES}
    h2 = {n: mse_gain(rows, preds, 'L2', 'L3', 14, n) for n in SLICES}
    h3 = {n: tercile_spread(rows, preds, n) for n in SLICES}
    h4, h4x = {}, {}
    for n in SLICES:
        h4[n], h4x[n] = replay(rows, preds, n)
    gate = 'gate 2020-2025'
    hold = 'holdout 2026 (exposed)'
    for key, cells in (('H1', h1), ('H2', h2), ('H3', h3), ('H4', h4)):
        family[key] = {'slices': cells, 'p': cells[gate]['p_bar']}
    adjusted = adjust({k: v['p'] for k, v in family.items()}, list(family))
    for k, v in family.items():
        g, ho = v['slices'][gate]['mean'], v['slices'][hold]['mean']
        bar = v['slices'][gate].get('bar', 0.)
        v['holm_p'] = adjusted[k]
        v['holdout_agrees'] = g is not None and ho is not None and (ho - bar > 0) == (g - bar > 0)
        v['verdict'] = 'pass' if adjusted[k] < .05 and v['holdout_agrees'] else 'fail'
    comparisons = []
    for ref, cand in (('L1', 'L3'), ('L2', 'L3'), ('L1', 'L2'), ('L3', 'L3+role')):
        for h in HORIZONS:
            for n in SLICES:
                comparisons.append({'ref': ref, 'cand': cand, 'horizon': h, 'slice': n,
                                    **mse_gain(rows, preds, ref, cand, h, n)})
    coefs = {f'{name} {s}': dict(zip(SETS[name], (m['coef']/m['sd']).round(4).tolist()))
             for (name, s), m in fits.items() if name == 'L3'}
    result = {'family': family, 'replay_extra': h4x, 'comparisons': comparisons, 'describe': describe(rows, preds),
              'coefficients_per_raw_unit': coefs,
              'counts': {'anchors': len(rows), 'scored_team14': int(sum(r['team14'] is not None for r in rows)),
                         'thin': int(sum(r['r_thin'] for r in rows)),
                         **{t: sum(r['trend'] == t for r in rows) for t in ('growing', 'shrinking', 'steady')}}}
    return result, fits


def model_json(fits: dict, data: list[dict]) -> dict:
    """The fold that predicted 2026 (trained 2013-2025), its form comparator, and 2025-26 priors for 2026-27."""
    def fit(name):
        m = fits[name, HOLDOUT]
        return {'features': SETS[name], 'mean': m['mean'].tolist(), 'sd': m['sd'].tolist(),
                'coef': m['coef'].tolist(), 'intercept': m['intercept']}
    player, bucket = priors(data)
    return {'version': mo.VERSION, 'trained_on': '2013-2025 regular seasons, Monday anchors, team14 - base',
            'protocol': 'research/momentum/protocol.json', 'k': mo.K, 'lambda': LAMBDA,
            'momentum': fit('L3'), 'form': fit('L1'),
            'priors': {str(pid): [round(fp, 2), round(m, 1)] for (s, pid), (fp, m) in sorted(player.items()) if s == LAST+1},
            'bucket_edges': list(BUCKETS),
            'bucket_priors': [[round(v, 2) for v in bucket.get((LAST+1, b), (10., 15.))] for b in range(len(BUCKETS)+1)]}


def dry(rows: list[dict]) -> None:
    """Feature distributions only. Reads no outcome."""
    xs = anchors(rows, with_labels=False)
    print(len(xs), 'anchors')
    for k in list(mo.FEATURES) + ['base', 'heat5']:
        v = np.array([x[k] for x in xs])
        print(f'{k:20s} mean {v.mean():8.3f} sd {v.std():8.3f} p1 {np.percentile(v, 1):8.3f} p99 {np.percentile(v, 99):8.3f} zero {np.mean(v == 0):.2f}')
    for t in ('growing', 'shrinking', 'steady', 'thin'):
        print(t, sum(x['trend'] == t for x in xs))


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('--root', type=Path, default=asof.DEFAULT_ROOT)
    p.add_argument('--output', type=Path)
    p.add_argument('--dry', action='store_true', help='features only; no outcome is read')
    args = p.parse_args()
    files = asof.source_files(args.root, FIRST-1, LAST)
    if args.dry:
        dry(read(files))
        return
    out = args.output.with_suffix('.json')
    if out.exists():
        raise SystemExit('Result exists; a scoring pass is never repeated')
    commit = require_committed([PROTOCOL, *CODE])
    protocol_sha = hashlib.sha256(PROTOCOL.read_bytes()).hexdigest()
    # Looks are recorded before any outcome is computed: a crash after this still spends them.
    looks = [research_looks.record('momentum-v1', split, reused=True, note=f'protocol {protocol_sha[:12]}')
             for split in ('box-history:2013-2025', 'box-form:2026')]
    data = read(files)
    rows = anchors(data, with_labels=True)
    result, fits = score(rows)
    payload = {'protocol': json.loads(PROTOCOL.read_text()), 'protocol_sha256': protocol_sha, 'commit': commit,
               'sources': [{'source': f.name, 'sha256': asof.sha256(f)} for f in files], 'looks': looks, **result}
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open('x') as f:
        json.dump(payload, f, indent=2, allow_nan=False, default=float)
    MODEL_OUT.write_text(json.dumps(model_json(fits, data), indent=1) + '\n')
    print(json.dumps({k: {'p': v['p'], 'holm_p': v['holm_p'], 'verdict': v['verdict'],
                          'means': {n: c['mean'] for n, c in v['slices'].items()}}
                      for k, v in result['family'].items()}, indent=2))


if __name__ == '__main__':
    main()
