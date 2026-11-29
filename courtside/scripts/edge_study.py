"""Pregame residual edge study (first run 2026-11-03; rerun planned 2026-11-20). Read-only.

Opens the local database with SQLite mode=ro, builds the panel with
courtside.minutes_trend.panel (earliest pregame capture per player-game joined to its
public box line) and tests each pre-registered signal against intercept + B + free agent.
Stdlib only. Prints aggregates; --out writes the per-signal summary to a private path.
The pre-registration is docs/minutes-trend.md#edge-study. Run:

    .venv/bin/python -I scripts/edge_study.py [--last-season PATH] [--out PRIVATE.json]
"""
import argparse
import json
import math
import os
import sqlite3
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'backend'))
from courtside.minutes_trend import box_lines, captures, history, panel, points  # noqa: E402

TAU = 1.5  # Normal prior SD on the per-SD effect, FPTS/game; fixed in the pre-registration.
FIRST_TEST_DAY = 6
SIGNALS = ['min_trend5', 'min_trend3', 'opened', 'fg_luck', 'tp_luck', 'three_share', 'ft_rate', 'usage_delta',
           'b2b', 'rest', 'mom5', 'mom3', 'ls_gap', 'role', 'starter_rate5', 'games_missed']


def t95(df):
    table = [6.314, 2.920, 2.353, 2.132, 2.015, 1.943, 1.895, 1.860, 1.833, 1.812, 1.796, 1.782, 1.771, 1.761, 1.753,
             1.746, 1.740, 1.734, 1.729, 1.725, 1.721, 1.717, 1.714, 1.711, 1.708, 1.706, 1.703, 1.701, 1.699, 1.697]
    return table[df-1] if df <= 30 else 1.645*(1+(1.645**2+1)/(4*df))


def inverse(m):
    """Gauss-Jordan; an all-zero column (no free agents in a subset) gets coefficient 0, as pinv would."""
    n = len(m)
    m = [[1.0 if i == j and row[i] == 0 else v for j, v in enumerate(row)] for i, row in enumerate(m)]
    a = [row[:]+[float(i == j) for j in range(n)] for i, row in enumerate(m)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(a[r][c]))
        if abs(a[p][c]) < 1e-12:
            raise ValueError('singular design')
        a[c], a[p] = a[p], a[c]
        a[c] = [v/a[c][c] for v in a[c]]
        for r in range(n):
            if r != c:
                a[r] = [v-a[r][c]*w for v, w in zip(a[r], a[c])]
    return [row[n:] for row in a]


def matmul(a, b):
    return [[sum(x*y for x, y in zip(row, col)) for col in zip(*b)] for row in a]


def ols(X, y, groups):
    """OLS with CR1 standard errors clustered on groups."""
    k = len(X[0])
    xtx_inv = inverse([[sum(r[i]*r[j] for r in X) for j in range(k)] for i in range(k)])
    xty = [sum(r[i]*v for r, v in zip(X, y)) for i in range(k)]
    b = [sum(xtx_inv[i][j]*xty[j] for j in range(k)) for i in range(k)]
    e = [v-sum(bi*xi for bi, xi in zip(b, r)) for r, v in zip(X, y)]
    scores = {}
    for r, ei, g in zip(X, e, groups):
        s = scores.setdefault(g, [0.0]*k)
        for i in range(k):
            s[i] += r[i]*ei
    meat = [[sum(s[i]*s[j] for s in scores.values()) for j in range(k)] for i in range(k)]
    G, n = len(scores), len(X)
    v = matmul(matmul(xtx_inv, meat), xtx_inv)
    scale = G/(G-1)*(n-1)/(n-k) if G > 1 else float('nan')
    return b, [math.sqrt(max(0.0, v[i][i]*scale)) for i in range(k)], G


def lstsq(X, y):
    k = len(X[0])
    inv = inverse([[sum(r[i]*r[j] for r in X) for j in range(k)] for i in range(k)])
    xty = [sum(r[i]*v for r, v in zip(X, y)) for i in range(k)]
    return [sum(inv[i][j]*xty[j] for j in range(k)) for i in range(k)]


def sd(values):
    m = sum(values)/len(values)
    return math.sqrt(sum((v-m)**2 for v in values)/len(values))


def shrink(beta, se, scale):
    b, s = beta*scale, se*scale
    w = TAU**2/(TAU**2+s**2)
    return w*b, math.sqrt(w)*s


def controls(r, extra=(), fa=True):
    """Intercept, B and the free-agent flag; the flag is dropped where a subset holds only one kind."""
    return [1.0, r['B']]+([float(r['fa'])] if fa else [])+[r[c] for c in extra]


def mixed(sub):
    return len({r['fa'] for r in sub}) > 1


def last_season(path):
    totals = {}
    if not path or not Path(path).exists():
        return totals
    for p in json.loads(Path(path).read_text()).get('players', []):
        for s in p.get('stats', []):
            if s.get('statSourceId') == 0 and s.get('statSplitTypeId') == 0 and s.get('stats') and s.get('seasonId'):
                st = {int(k): v for k, v in s['stats'].items()}
                if (st.get(42) or 0) > 0:
                    totals[(p['id'], s['seasonId'])] = st
    return totals


def signal_rows(db, account_id, season, last):
    lines = box_lines(db, account_id, season)
    rows = []
    for r in panel(db, account_id, season, lines):
        if not r['played'] or r['actual'] is None:
            continue
        prior = history(lines.get(r['pid'], []), r['tip'])
        played = [g for g in prior if not g['dnp'] and g['minutes'] > 0]
        out = {'pid': r['pid'], 'day': r['day'], 'B': r['baseline'], 'fa': r['fa'], 'resid': r['actual']-r['baseline'],
               'actual': r['actual'], 'min_actual': r['minutes'], 'pmin': r['projected_minutes'],
               'n_prior': len(played), 'games_missed': float(r['games_missed']), 'returning': r['returning'],
               'opened': r.get('opened_minutes')}
        if isinstance(r.get('role_opportunity'), (int, float)):
            out['role'] = r['role_opportunity']-r['baseline']
        for n in (3, 5):
            recent = played[-n:]
            if recent:
                out[f'min{n}'] = sum(g['minutes'] for g in recent)/len(recent)
                out[f'min_trend{n}'] = out[f'min{n}']-r['projected_minutes']
                fp = [points(g['stats'], r['scoring']) for g in recent]
                if all(v is not None for v in fp):
                    out[f'mom{n}'] = sum(fp)/len(fp)-r['baseline']
        r5 = played[-5:]
        flags = [g['starter'] for g in r5 if isinstance(g['starter'], bool)]
        if r5 and len(flags) == len(r5):
            out['starter_rate5'] = sum(flags)/len(flags)
        if r5:
            fga = sum(g['fga'] for g in r5)
            fgm = sum(g['stats'].get(13, 0) for g in r5)
            tpa, tpm = sum(g['three_pa'] for g in r5), sum(g['stats'].get(17, 0) for g in r5)
            fta, mins = sum(g['fta'] for g in r5), sum(g['minutes'] for g in r5)
            ls = last.get((r['pid'], season-1))
            if fga > 0:
                out['three_share'], out['ft_rate'] = tpa/fga, fta/fga
            if ls and fga >= 20 and ls.get(14, 0) >= 100:
                out['fg_luck'] = fgm/fga-ls.get(13, 0)/ls[14]
            if ls and tpa >= 10 and ls.get(18, 0) >= 50:
                out['tp_luck'] = tpm/tpa-ls.get(17, 0)/ls[18]
            if ls and mins > 0 and ls.get(40, 0) > 0:
                out['usage_delta'] = (fga+.44*fta)/mins-(ls.get(14, 0)+.44*ls.get(16, 0))/ls[40]
        if prior:
            last_day = date.fromisoformat(max(g['day'] for g in prior))
            gap = (date.fromisoformat(r['day'])-last_day).days
            out['b2b'], out['rest'] = float(gap == 1), float(min(4, gap))
        ls = last.get((r['pid'], season-1))
        if ls and ls.get(42, 0) >= 10 and r['scoring']:
            ppg = points({k: v for k, v in ls.items()}, r['scoring'])
            if ppg is not None:
                out['ls_gap'] = ppg/ls[42]-r['baseline']
        rows.append(out)
    return rows


def study(rows, sig, days):
    sub = [r for r in rows if r.get(sig) is not None]
    if len(sub) < 30 or len({r['day'] for r in sub}) < 3 or sd([r[sig] for r in sub]) == 0:
        return {'signal': sig, 'n': len(sub), 'skipped': 'too few rows, days or no variation'}
    fa = mixed(sub)
    j = 2+fa
    b, se, G = ols([controls(r, [sig], fa) for r in sub], [r['resid'] for r in sub], [r['day'] for r in sub])
    scale, t = sd([r[sig] for r in sub]), t95(G-1)
    post, psd = shrink(b[j], se[j], scale)
    gains = []
    for i, d in enumerate(days):
        train = [r for r in sub if r['day'] < d]
        test = [r for r in sub if r['day'] == d]
        if i < FIRST_TEST_DAY-1 or len(train) < 30 or not test or len({r['day'] for r in train}) < 3:
            continue
        values = [r[sig] for r in train]
        if sd(values) == 0:
            continue
        y = [r['resid'] for r in train]
        b0 = lstsq([controls(r, (), fa) for r in train], y)
        bt, set_, _ = ols([controls(r, [sig], fa) for r in train], y, [r['day'] for r in train])
        slope = shrink(bt[j], set_[j], sd(values))[0]/sd(values)
        # Controls refit given the shrunk slope, so only the signal differs between the two predictions.
        bc = lstsq([controls(r, (), fa) for r in train], [v-slope*r[sig] for v, r in zip(y, train)])
        gains.append([abs(r['resid']-sum(a*x for a, x in zip(b0, controls(r, (), fa))))
                      - abs(r['resid']-sum(a*x for a, x in zip(bc, controls(r, (), fa)))-slope*r[sig]) for r in test])
    flat = [g for day in gains for g in day]
    means = [sum(g)/len(g) for g in gains]
    wf_se = (sd(means)*math.sqrt(len(means)/(len(means)-1))/math.sqrt(len(means))) if len(means) > 1 else None
    return {'signal': sig, 'n': len(sub), 'players': len({r['pid'] for r in sub}), 'days': G,
            'per_sd': round(b[j]*scale, 3), 'per_sd_90': [round((b[j]-t*se[j])*scale, 3), round((b[j]+t*se[j])*scale, 3)],
            'shrunk_per_sd': round(post, 3), 'shrunk_90': [round(post-1.645*psd, 3), round(post+1.645*psd, 3)],
            'per_unit': round(b[j], 4), 'wf_gain': round(sum(flat)/len(flat), 3) if flat else None,
            'wf_se_days': round(wf_se, 3) if wf_se is not None else None, 'wf_rows': len(flat), 'wf_days': len(gains)}


def joint(rows, cols):
    sub = [r for r in rows if all(r.get(c) is not None for c in cols)]
    if len(sub) < 30 or len({r['day'] for r in sub}) < 3:
        return {'n': len(sub), 'skipped': True}
    fa = mixed(sub)
    j = 2+fa
    b, se, G = ols([controls(r, cols, fa) for r in sub], [r['resid'] for r in sub], [r['day'] for r in sub])
    t = t95(G-1)
    return {'n': len(sub), **{c: [round(b[j+i], 3), round(b[j+i]-t*se[j+i], 3), round(b[j+i]+t*se[j+i], 3)]
                              for i, c in enumerate(cols)}}


def minutes_model(rows):
    sub = [r for r in rows if r.get('min5') is not None]
    if len(sub) < 10:
        return {'n': len(sub)}
    coef = lstsq([[1.0, r['pmin'], r['min5']] for r in sub], [r['min_actual'] for r in sub])
    blend = lstsq([[r['min5'], r['pmin']] for r in sub], [r['min_actual'] for r in sub])
    mae = lambda key: round(sum(abs(r['min_actual']-r[key]) for r in sub)/len(sub), 2)
    return {'n': len(sub), 'intercept_pmin_min5': [round(c, 3) for c in coef],
            'no_intercept_min5_pmin': [round(c, 3) for c in blend], 'mae_pmin': mae('pmin'), 'mae_min5': mae('min5')}


def staleness(db, account_id, season):
    """How often ESPN's captured season projection average moved between a player's capture days."""
    latest = {}
    for (pid, day), c in captures(db, account_id, season).items():
        latest[pid, day] = c['baseline']
    by = {}
    for (pid, day), value in sorted(latest.items()):
        by.setdefault(pid, []).append(value)
    pairs = [(a, b) for seq in by.values() for a, b in zip(seq, seq[1:])]
    return {'pairs': len(pairs), 'moved': sum(abs(a-b) > .005 for a, b in pairs)}


def main():
    data = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--db', default=str(data/'courtside.sqlite3'))
    parser.add_argument('--last-season', default=str(data/'research/learned-parameters-2026-11-01/espn-2026-player-response.json'))
    parser.add_argument('--out', help='private JSON destination outside git')
    args = parser.parse_args()
    db = sqlite3.connect(f'file:{args.db}?mode=ro', uri=True)
    db.execute('PRAGMA query_only=ON')
    last = last_season(args.last_season)
    results = []
    for account_id, season in db.execute('SELECT DISTINCT account_id,season FROM breakout_games').fetchall():
        rows = signal_rows(db, account_id, season, last)
        days = sorted({r['day'] for r in rows})
        base = ols([controls(r) for r in rows], [r['resid'] for r in rows], [r['day'] for r in rows]) if len(days) > 1 else None
        result = {'season': season, 'rows': len(rows), 'days': len(days), 'players': len({r['pid'] for r in rows}),
                  'last_season_rows': len(last), 'staleness': staleness(db, account_id, season),
                  'controls': {'coef': [round(v, 3) for v in base[0]], 'se': [round(v, 3) for v in base[1]]} if base else None,
                  'signals': [study(rows, s, days) for s in SIGNALS],
                  'joint': joint(rows, ['min_trend5', 'mom5', 'rest', 'ls_gap', 'b2b']),
                  'splits': {'free_agents': joint([r for r in rows if r['fa']], ['min_trend5']),
                             'rostered': joint([r for r in rows if not r['fa']], ['min_trend5']),
                             **{f'n_prior_{lo}_{hi}': joint([r for r in rows if lo <= r['n_prior'] <= hi], ['min_trend5'])
                                for lo, hi in ((1, 2), (3, 4), (5, 99))}},
                  'role_plus_trend': joint(rows, ['role', 'min_trend5']),
                  'starter_plus_trend': joint(rows, ['starter_rate5', 'min_trend5']),
                  'returning_plus_trend': joint(rows, ['games_missed', 'min_trend5']),
                  'minutes_model': minutes_model(rows)}
        results.append(result)
    db.close()
    text = json.dumps(results, indent=2)
    if args.out:
        Path(args.out).write_text(text)
    print(text)


if __name__ == '__main__':
    main()
