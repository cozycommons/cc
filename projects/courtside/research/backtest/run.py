"""box-form v2: python -m research.backtest.run --output research/backtest/results-v2-YYYY-MM-DD

Pre-registered in protocol-v2.json. The runner refuses to score unless that protocol and this
code are committed and clean, and refuses a second scoring pass under the same protocol hash
(the pass includes the sealed holdout) unless ``--reuse``: a reused pass is stamped with
``look_count`` and ``reused: true``, weaker evidence (docs/experiments.md#data-use), and is
also appended to research/looks.jsonl. Every pass is appended to ledger.jsonl.
Read-only parquet through asof.py; never opens application SQLite. v1 lives in git history
(commit 5a48431) and in the ledger.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import date
import hashlib
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
from scipy.stats import norm

from . import asof as asof_mod
from .asof import AsOf, Outcomes
from .harness import adjust, joint, p_above, p_outside, romano_wolf
from .ledger import LEDGER, append, cumulative_candidates, holdout_opened, proposed_z

sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'backend'))
from courtside import research_looks  # noqa: E402  research-only look record, stdlib

ROOT = Path(__file__).resolve().parent
PROTOCOL = ROOT/'protocol-v2.json'
CODE = [ROOT/'run.py', ROOT/'harness.py', ROOT/'asof.py', ROOT/'ledger.py']
ERAS = [(1999, 2004), (2005, 2012), (2013, 2019), (2020, 2026)]
RECENT = '2020-2026'
HOLDOUT = 2026
FIRST_TEST = 2002
MIN_GAMES = 13
NS = (3, 5, 10)
KS_SHRINK = (0, 5, 10, 20, 40, 80)
KS_FORM = (2, 5, 10, 20, 50)
BUCKETS = (15, 20, 25, 30, 35)
CANDIDATES = [f'{r}{n}' for r in ('heat', 'fallback', 'fitted', 'fittedS') for n in NS]
FITTED = {'shrunk'} | {f'{r}{n}' for r in ('fitted', 'fittedS') for n in NS}
HORIZONS = {'team7': 7, 'team14': 14, 'pg14': 14}
BAR = .5
C_BAR = 3.
POOL = (151, 300)
BUDGETS = (1, 3, 7)
RANDOM_DRAWS = 20


# -- anchors -------------------------------------------------------------------------------

def features(view: AsOf, pid: int, day: int, season: int) -> dict | None:
    """As-of features at decision day (rows dated < day). None when ineligible."""
    h = view.history(pid, day)
    this = h.seasons == season
    days, fp, mins, teams = h.days[this], h.fpts[this], h.minutes[this], h.teams[this]
    if len(days) < MIN_GAMES or days[-1] < day-14:
        return None
    team = int(teams[-1])
    with_team = teams == team
    games_team = view.team_games_before(team, int(days[with_team][0]), day)
    x = {'pid': pid, 'day': day, 'season': season, 'team': team, 'g': len(days),
         'base': float(fp.mean()), 'mpg': float(mins.mean()),
         'rate': (int(with_team.sum())+4)/(games_team+5)}
    x['bucket'] = int(np.searchsorted(BUCKETS, x['mpg'], side='right'))
    recent = days >= day-15
    for n in NS:
        window = fp[recent][-n:]
        x[f'n{n}'] = len(window)
        x[f'r{n}'] = float(window.mean()) if len(window) else x['base']
    # Breakout trigger inputs (C): last three played minutes against the ten before them.
    x['last3'] = float(mins[-3:].mean())
    x['prior10'] = float(mins[-13:-3].mean())
    return x


def label(out: Outcomes, x: dict, last: int, h: int, *, per_team: bool, field: str = 'fpts') -> float | None:
    end = x['day']+h-1
    if end > last:
        return None
    games = out.games(x['pid'], x['day'], end)
    if per_team:
        team_games = len(out.team_days(x['team'], x['day'], end))
        return sum(g[field] for g in games)/team_games if team_games else None
    return float(np.mean([g[field] for g in games])) if games else None


def absent_proxy(view: AsOf, x: dict) -> bool:
    """Teammate with >=3 games and >=24 mpg in [D-30, D), none in [D-7, D), team >=2 games then."""
    day = x['day']
    rows = view.team_rows_before(x['team'], day-30, day)
    mates = defaultdict(list)
    for r in rows:
        if r['pid'] != x['pid']:
            mates[r['pid']].append(r)
    team_days = {r['d'] for r in rows if r['d'] >= day-7}
    return len(team_days) >= 2 and any(len(zs) >= 3 and np.mean([z['minutes'] for z in zs]) >= 24
                                       and max(z['d'] for z in zs) < day-7 for zs in mates.values())


def build(rows: list[dict]) -> tuple[list[dict], list[dict], dict, AsOf, Outcomes]:
    """Monday anchors for every eligible player, with labels for every horizon and C events."""
    view, out = AsOf(rows), Outcomes(rows)
    by_season = defaultdict(set)
    first, last = {}, {}
    for r in rows:
        by_season[r['season']].add(r['pid'])
        first[r['season']] = min(first.get(r['season'], r['d']), r['d'])
        last[r['season']] = max(last.get(r['season'], r['d']), r['d'])
    anchors, events, last_event = [], [], {}
    for season in sorted(by_season):
        monday = first[season] + (7 - date.fromordinal(first[season]).weekday()) % 7
        for day in range(monday, last[season]+1, 7):
            week = []
            for pid in sorted(by_season[season]):
                x = features(view, pid, day, season)
                if x is None:
                    continue
                x['team7'] = label(out, x, last[season], 7, per_team=True)
                x['team14'] = label(out, x, last[season], 14, per_team=True)
                x['pg14'] = label(out, x, last[season], 14, per_team=False)
                week.append(x)
                if x['last3'] >= x['prior10']+6 and day-last_event.get(pid, -10**6) >= 28:
                    last_event[pid] = day
                    e = {k: x[k] for k in ('pid', 'day', 'season', 'team', 'prior10', 'last3')}
                    e['jump'] = x['last3']-x['prior10']
                    for name, h, per_team in (('min_team7', 7, True), ('min_team14', 14, True), ('min_pg7', 7, False)):
                        v = label(out, x, last[season], h, per_team=per_team, field='minutes')
                        e[name] = None if v is None else v-x['prior10']
                    e['cause'] = 'absent_proxy' if absent_proxy(view, x) else 'no_absent_proxy'
                    events.append(e)
            ranked = sorted(week, key=lambda r: (-r['base'], r['pid']))
            for i, x in enumerate(ranked):
                x['tier'] = 'top50' if i < 50 else '51-150' if i < 150 else 'rest'
            anchors.extend(week)
        print(season, len(anchors), len(events), flush=True)
    return anchors, events, {'first': first, 'last': last}, view, out


# -- rules and fits ------------------------------------------------------------------------

def arrays(rows: list[dict]) -> dict[str, np.ndarray]:
    keys = ['pid', 'day', 'season', 'g', 'base', 'rate', 'bucket'] + [f'{a}{n}' for a in 'nr' for n in NS]
    return {k: np.array([r[k] for r in rows], dtype=float) for k in keys}


def shrunk(a: dict, prior: np.ndarray, ks: float) -> np.ndarray:
    return (a['g']*a['base'] + ks*prior[a['bucket'].astype(int)])/(a['g']+ks)


def form(center: np.ndarray, a: dict, n: int, cap: float, k: float) -> np.ndarray:
    return center + np.minimum(cap, a[f'n{n}']/(a[f'n{n}']+k))*(a[f'r{n}']-center)


def fit(a: dict, y: np.ndarray, scale: np.ndarray) -> dict:
    """Prior per minutes bucket, ks and every form k by training squared error."""
    overall = float(a['base'].mean())
    prior = np.array([float(a['base'][a['bucket'] == b].mean()) if (a['bucket'] == b).any() else overall
                      for b in range(len(BUCKETS)+1)])
    def sse(pred): return float(np.mean((pred*scale-y)**2))
    ks = min(KS_SHRINK, key=lambda k: (sse(shrunk(a, prior, k)), k))
    center = shrunk(a, prior, ks)
    params = {'prior': prior.tolist(), 'ks': ks}
    for n in NS:
        params[f'fitted{n}'] = min(KS_FORM, key=lambda k: (sse(form(a['base'], a, n, .8, k)), k))
        params[f'fittedS{n}'] = min(KS_FORM, key=lambda k: (sse(form(center, a, n, .8, k)), k))
    return params


def predict(a: dict, params: dict) -> dict[str, np.ndarray]:
    """Per-played-game value of every rule."""
    prior = np.array(params['prior'])
    center = shrunk(a, prior, params['ks'])
    preds = {'season': a['base'], 'shrunk': center}
    for n in NS:
        preds[f'heat{n}'] = form(a['base'], a, n, .5, 5)
        preds[f'fallback{n}'] = (a[f'n{n}']*a[f'r{n}']+75)/(a[f'n{n}']+5)
        preds[f'fitted{n}'] = form(a['base'], a, n, .8, params[f'fitted{n}'])
        preds[f'fittedS{n}'] = form(center, a, n, .8, params[f'fittedS{n}'])
    return preds


def walk(anchors: list[dict], horizon: str, season_start: dict) -> tuple[dict, list[dict]]:
    """Season folds: train on labels ending before the test season's first game minus 7 days."""
    rows = [r for r in anchors if r[horizon] is not None]
    a = arrays(rows)
    y = np.array([r[horizon] for r in rows])
    end = a['day'] + HORIZONS[horizon] - 1
    scale = a['rate'] if horizon.startswith('team') else np.ones(len(rows))
    scored, params_out = {}, []
    for fit_name in ('recent5', 'expanding'):
        preds = {rule: np.full(len(rows), np.nan) for rule in ['season', 'shrunk'] + CANDIDATES}
        for season in sorted(s for s in season_start if FIRST_TEST <= s <= HOLDOUT):
            cutoff = season_start[season]-7
            train = end < cutoff
            if fit_name == 'recent5':
                train &= a['day'] >= cutoff - 5*366
            test = a['season'] == season
            if not train.any() or not test.any():
                continue
            params = fit({k: v[train] for k, v in a.items()}, y[train], scale[train])
            params_out.append({'horizon': horizon, 'fit': fit_name, 'season': season, **params})
            for rule, p in predict({k: v[test] for k, v in a.items()}, params).items():
                preds[rule][test] = p
        scored[fit_name] = preds
    return {'rows': rows, 'a': a, 'y': y, 'scale': scale, 'scored': scored}, params_out


# -- summaries -----------------------------------------------------------------------------

def era_of(season: int) -> str:
    return next(f'{lo}-{hi}' for lo, hi in ERAS if lo <= season <= hi)


def slices(seasons: np.ndarray) -> dict[str, np.ndarray]:
    tested = seasons >= FIRST_TEST
    out = {'pooled': tested}
    for lo, hi in ERAS:
        out[f'{lo}-{hi}'] = tested & (seasons >= lo) & (seasons <= hi)
    out['holdout-2026'] = seasons == HOLDOUT
    return out


def stat_rows(values: np.ndarray, players, days, labels: list[dict], *, bars: list[float], two_sided: bool = False,
              extra: list[dict] | None = None) -> tuple[list[dict], dict]:
    j = joint(values, players, days)
    rows = []
    for i, lab in enumerate(labels):
        mean, se = float(j['mean'][i]), float(j['se'][i]) if j['enough_clusters'] else None
        row = {**lab, 'n': j['n'], 'players': j.get('players'), 'date_blocks': j['date_blocks'],
               'mean': mean, 'se': se, 'bar': bars[i],
               'ci': [mean-1.96*se, mean+1.96*se] if se is not None else [None, None],
               'p_bar': (p_outside if two_sided else p_above)(mean, se, bars[i]),
               'mde_80': (norm.ppf(.975)+norm.ppf(.8))*se if se is not None else None}
        row.update((extra or [{}]*len(labels))[i])
        rows.append(row)
    return rows, j


def rw_pvalues(rows: list[dict], draws: np.ndarray, se: np.ndarray) -> list[float]:
    """Studentized (effect - bar); a zero-variance column (identical picks every week) gets t = 0."""
    safe = np.where(se > 0, se, np.inf)
    t = [(r['mean']-r['bar'])/s for r, s in zip(rows, safe)]
    return romano_wolf(t, draws/safe)


def summarize_a(w: dict, horizon: str) -> tuple[list[dict], list[dict]]:
    """A (accuracy vs shrunk and vs season) and B (bias), every era x tier x fit slice."""
    a_rows, b_rows = [], []
    rows, y, scale = w['rows'], w['y'], w['scale']
    tiers = np.array([r['tier'] for r in rows])
    comparisons = [(c, 'shrunk') for c in CANDIDATES] + [(c, 'season') for c in CANDIDATES] + [('shrunk', 'season')]
    for fit_name, preds in w['scored'].items():
        for era, mask in slices(w['a']['season']).items():
            mask = mask & np.isfinite(preds['shrunk'])  # a season with no training rows has no forecast
            for tier in ('all', 'top50', '51-150', 'rest'):
                m = mask & (tiers == tier) if tier != 'all' else mask
                if m.sum() < 2:
                    continue
                f = {k: preds[k][m]*scale[m] for k in preds}
                yy = y[m]
                keep = [(c, ref) for c, ref in comparisons if fit_name == 'recent5' or c in FITTED or ref in FITTED]
                gains = np.column_stack([(f[ref]-yy)**2 - (f[c]-yy)**2 for c, ref in keep])
                bars, labels, extra = [], [], []
                for c, ref in keep:
                    rmse = float(np.sqrt(np.mean((f[ref]-yy)**2)))
                    bars.append(rmse**2 - max(rmse-BAR, 0)**2)
                    labels.append({'experiment': 'A', 'horizon': horizon, 'era': era, 'tier': tier, 'rule': c, 'vs': ref,
                                   'fit': fit_name if (c in FITTED or ref in FITTED) else 'none'})
                    extra.append({'baseline_rmse': rmse, 'baseline_mae': float(np.mean(np.abs(f[ref]-yy))),
                                  'mae_gain': float(np.mean(np.abs(f[ref]-yy)-np.abs(f[c]-yy)))})
                out, j = stat_rows(gains, w['a']['pid'][m], w['a']['day'][m], labels, bars=bars, extra=extra)
                if tier == 'all' and era in ('pooled', RECENT) and horizon == 'team7' and fit_name == 'recent5':
                    sel = [i for i, (c, ref) in enumerate(keep) if ref == 'shrunk']
                    if j['enough_clusters']:
                        for i, p in zip(sel, rw_pvalues([out[i] for i in sel], j['draws'][:, sel], j['se'][sel])):
                            out[i]['romano_wolf_p'] = p
                a_rows.extend(out)
                # B: bias of season, shrunk, heat5 and the per-played-game season mean (play rate 1).
                rules = ['season', 'shrunk', 'heat5'] + (['season_unscaled'] if horizon.startswith('team') else [])
                if fit_name == 'expanding':
                    rules = ['shrunk']
                cols = [(f[r] if r != 'season_unscaled' else preds['season'][m]) - yy for r in rules]
                labels = [{'experiment': 'B', 'horizon': horizon, 'era': era, 'tier': tier, 'rule': r,
                           'fit': fit_name if r == 'shrunk' else 'none'} for r in rules]
                extra = [{'mae': float(np.mean(np.abs(c)))} for c in cols]
                b_rows.extend(stat_rows(np.column_stack(cols), w['a']['pid'][m], w['a']['day'][m], labels,
                                        bars=[BAR]*len(rules), two_sided=True, extra=extra)[0])
    return a_rows, b_rows


def summarize_c(events: list[dict]) -> list[dict]:
    out = []
    seasons = np.array([e['season'] for e in events])
    causes = np.array([e['cause'] for e in events])
    for metric in ('min_team7', 'min_team14', 'min_pg7'):
        has = np.array([e[metric] is not None for e in events], dtype=bool)
        for era, mask in slices(seasons).items():
            for cause in ('all', 'absent_proxy', 'no_absent_proxy'):
                m = mask & has & ((causes == cause) if cause != 'all' else True)
                if m.sum() < 2:
                    continue
                es = [e for e, k in zip(events, m) if k]
                v = np.array([e[metric] for e in es])
                label = {'experiment': 'C', 'horizon': metric, 'era': era, 'tier': cause, 'rule': 'jump6', 'fit': 'none'}
                extra = {'retained_fraction': float(np.mean([e[metric]/e['jump'] for e in es])),
                         'mean_jump': float(np.mean([e['jump'] for e in es]))}
                out.extend(stat_rows(v, [e['pid'] for e in es], [e['day'] for e in es], [label], bars=[C_BAR],
                                     extra=[extra])[0])
    return out


# -- decision replay -----------------------------------------------------------------------

def replay(anchors: list[dict], params: dict, view: AsOf, out: Outcomes, last: dict) -> tuple[list[dict], list[dict]]:
    """D: proxy free-agent pool each Monday; picks by every rule; realized team7 per team game."""
    rules = ['shrunk', 'season'] + CANDIDATES
    weeks, budget_weeks = [], []
    by_week = defaultdict(list)
    for r in anchors:
        if r['season'] >= FIRST_TEST:
            by_week[r['day']].append(r)
    rng = np.random.default_rng(1126)
    for day in sorted(by_week):
        week = by_week[day]
        season = week[0]['season']
        p = params.get(('team7', 'recent5', season))
        if p is None:
            continue
        a = arrays(week)
        value = predict(a, p)['shrunk']
        order = sorted(range(len(week)), key=lambda i: (-value[i], week[i]['pid']))
        pool = [week[i] for i in order[POOL[0]-1:POOL[1]] if week[i]['team7'] is not None]
        if len(pool) < 3:
            continue
        pa = arrays(pool)
        y = np.array([x['team7'] for x in pool])
        preds = {k: v*pa['rate'] for k, v in predict(pa, p).items()}
        picks = {r: sorted(range(len(pool)), key=lambda i: (-preds[r][i], pool[i]['pid'])) for r in rules}
        row = {'day': day, 'season': season, 'pool': len(pool), 'pool_mean': float(y.mean())}
        for r in rules:
            row[f'{r}_top1'] = float(y[picks[r][0]])
            row[f'{r}_top3'] = float(y[picks[r][:3]].mean())
        weeks.append(row)
        budget_weeks.append(budget(pool, p, view, out, day, last[season], rules, rng))
    return weeks, budget_weeks


def budget(pool: list[dict], params: dict, view: AsOf, out: Outcomes, monday: int, last: int,
           rules: list[str], rng: np.random.Generator) -> dict:
    """One stream slot with K adds per week; each add holds at least its own scoring day."""
    cache: dict[int, dict[str, np.ndarray]] = {}
    def values(t: int) -> dict[str, np.ndarray]:
        """Forecasts as of the morning of day t; a member no longer eligible keeps Monday's features."""
        if t not in cache:
            feats = [features(view, x['pid'], monday+t, x['season']) or x for x in pool] if t else pool
            a = arrays(feats)
            cache[t] = {k: v*a['rate'] for k, v in predict(a, params).items()}
        return cache[t]
    plays = [[bool(out.team_days(x['team'], monday+t, monday+t)) for t in range(7)] for x in pool]
    def points(i: int, start: int, stop: int) -> float:
        return sum(g['fpts'] for g in out.games(pool[i]['pid'], monday+start, min(monday+stop-1, last)))
    result = {'day': monday, 'season': pool[0]['season']}
    for k in BUDGETS:
        days = sorted({(7*i)//k for i in range(k)})
        def run(choose) -> float:
            held, used, total, start = None, set(), 0., 0
            for t in days:
                options = list(range(len(pool))) if k == 1 else [i for i in range(len(pool)) if plays[i][t] and i not in used]
                if not options:
                    continue
                pick = choose(t, options)
                if held is not None:
                    total += points(held, start, t)
                held, start = pick, t
                used.add(pick)
            return total + (points(held, start, 7) if held is not None else 0.)
        for r in rules:
            result[f'{r}_K{k}'] = run(lambda t, opts, r=r: max(opts, key=lambda i: (values(t)[r][i], -pool[i]['pid'])))
        result[f'random_K{k}'] = float(np.mean([run(lambda t, opts: int(rng.choice(opts))) for _ in range(RANDOM_DRAWS)]))
    return result


def summarize_d(weeks: list[dict], budget_weeks: list[dict]) -> list[dict]:
    rows = []
    rules = ['season'] + CANDIDATES
    seasons = np.array([w['season'] for w in weeks])
    days = np.array([w['day'] for w in weeks])
    for era, mask in slices(seasons).items():
        if mask.sum() < 2:
            continue
        ws = [w for w, k in zip(weeks, mask) if k]
        for top in ('top3', 'top1'):
            cols = [[w[f'{r}_{top}']-w[f'shrunk_{top}'] for w in ws] for r in rules]
            labels = [{'experiment': 'D', 'horizon': 'team7', 'era': era, 'tier': top, 'rule': r, 'vs': 'shrunk', 'fit': 'recent5'}
                      for r in rules]
            out, j = stat_rows(np.array(cols).T, None, days[mask], labels, bars=[BAR]*len(rules))
            if top == 'top3' and era in ('pooled', RECENT) and j['enough_clusters']:
                for o, p in zip(out, rw_pvalues(out, j['draws'], j['se'])):
                    o['romano_wolf_p'] = p
            rows.extend(out)
            cols = [[w[f'{r}_{top}']-w['pool_mean'] for w in ws] for r in ['shrunk'] + rules]
            labels = [{'experiment': 'D', 'horizon': 'team7', 'era': era, 'tier': top, 'rule': r, 'vs': 'random', 'fit': 'recent5'}
                      for r in ['shrunk'] + rules]
            rows.extend(stat_rows(np.array(cols).T, None, days[mask], labels, bars=[BAR]*(len(rules)+1))[0])
    bseasons = np.array([w['season'] for w in budget_weeks])
    bdays = np.array([w['day'] for w in budget_weeks])
    for era, mask in slices(bseasons).items():
        if mask.sum() < 2:
            continue
        ws = [w for w, k in zip(budget_weeks, mask) if k]
        for k in BUDGETS:
            for ref in ('shrunk', 'random'):
                names = (['season'] + CANDIDATES) if ref == 'shrunk' else (['shrunk', 'season'] + CANDIDATES)
                cols = [[w[f'{r}_K{k}']-w[f'{ref}_K{k}'] for w in ws] for r in names]
                labels = [{'experiment': 'D-budget', 'horizon': 'week points', 'era': era, 'tier': f'K{k}', 'rule': r,
                           'vs': ref, 'fit': 'recent5'} for r in names]
                extra = [{'per_add': float(np.mean(c))/k} for c in cols]
                rows.extend(stat_rows(np.array(cols).T, None, bdays[mask], labels, bars=[0.]*len(names), extra=extra)[0])
    return rows


# -- gate ----------------------------------------------------------------------------------

def find(rows: list[dict], **keys) -> dict | None:
    hits = [r for r in rows if all(r.get(k) == v for k, v in keys.items())]
    if len(hits) > 1:
        raise ValueError(f'Ambiguous row {keys}')
    return hits[0] if hits else None


def gate(rows: list[dict]) -> list[dict]:
    """36-row promotion family; intersection-union over pooled and recent, Holm across rows."""
    family = []
    def member(experiment: str, rule: str, primary: dict, consistency: dict, two_sided: bool = False):
        pooled, recent = (find(rows, **primary, era=e) for e in ('pooled', RECENT))
        cp, cr = (find(rows, **consistency, era=e) for e in ('pooled', RECENT))
        family.append({'experiment': experiment, 'rule': rule, 'pooled': pooled, 'recent': recent,
                       'consistency': [cp, cr], 'two_sided': two_sided})
    for c in CANDIDATES + ['shrunk']:
        ref = 'season' if c == 'shrunk' else 'shrunk'
        key = dict(experiment='A', rule=c, vs=ref, tier='all', fit='recent5')
        member('A', f'{c} vs {ref}', {**key, 'horizon': 'team7'}, {**key, 'horizon': 'team14'})
    for r in ('season', 'shrunk', 'heat5'):
        for tier in ('top50', '51-150', 'rest'):
            key = dict(experiment='B', rule=r, tier=tier, fit='recent5' if r == 'shrunk' else 'none')
            member('B', f'{r} bias {tier}', {**key, 'horizon': 'team7'}, {**key, 'horizon': 'team14'}, two_sided=True)
    key = dict(experiment='C', rule='jump6', tier='all', fit='none')
    member('C', 'jump6 minutes retained', {**key, 'horizon': 'min_team7'}, {**key, 'horizon': 'min_team14'})
    for r in ['season'] + CANDIDATES:
        key = dict(experiment='D', rule=r, vs='shrunk', fit='recent5', horizon='team7')
        member('D', f'{r} top3 vs shrunk', {**key, 'tier': 'top3'}, {**key, 'tier': 'top1'})
    empty = {'mean': float('nan'), 'ci': [None, None], 'bar': float('nan'), 'p_bar': 1.}  # no rows: never passes
    for f in family:
        f['pooled'], f['recent'] = f['pooled'] or empty, f['recent'] or empty
    pvals = {str(i): max(f['pooled']['p_bar'], f['recent']['p_bar']) for i, f in enumerate(family)}
    holm = adjust(pvals, list(pvals))
    out = []
    for i, f in enumerate(family):
        p, r = f['pooled'], f['recent']
        def clears(row):
            return row is not None and (abs(row['mean']) >= row['bar'] and np.sign(row['mean']) == np.sign(p['mean'])
                                        if f['two_sided'] else row['mean'] >= row['bar'])
        consistent = all(clears(c) for c in f['consistency'])
        if f['two_sided']:
            ruled_out = any(x['ci'][0] is not None and -x['bar'] < x['ci'][0] and x['ci'][1] < x['bar'] for x in (p, r))
        else:
            ruled_out = any(x['ci'][1] is not None and x['ci'][1] < x['bar'] for x in (p, r))
        if holm[str(i)] < .05:
            verdict = 'supported' if consistent else 'not supported (knife-edge)'
        else:
            verdict = 'ruled out' if ruled_out else 'underpowered'
        out.append({'experiment': f['experiment'], 'rule': f['rule'], 'verdict': verdict,
                    'iut_p': pvals[str(i)], 'holm_p': holm[str(i)], 'consistent': consistent,
                    **{f'{name}_{k}': x[k] for name, x in (('pooled', p), ('recent', r))
                       for k in ('mean', 'ci', 'bar', 'n', 'players', 'date_blocks', 'romano_wolf_p') if k in x},
                    'consistency_means': [c['mean'] if c else None for c in f['consistency']]})
    return out


# -- run -----------------------------------------------------------------------------------

def git(*args: str) -> str:
    return subprocess.run(['git', *args], cwd=ROOT, check=True, capture_output=True, text=True).stdout


def require_committed(paths: list[Path]) -> str:
    """Protocol and code must be tracked and clean; returns HEAD."""
    for p in paths:
        try:
            git('ls-files', '--error-unmatch', str(p))
        except subprocess.CalledProcessError:
            raise SystemExit(f'Refusing to score: {p.name} is not committed') from None
    dirty = git('status', '--porcelain', '--', *map(str, paths)).strip()
    if dirty:
        raise SystemExit(f'Refusing to score: uncommitted changes\n{dirty}')
    return git('rev-parse', 'HEAD').strip()


def score(rows: list[dict]) -> dict:
    anchors, events, bounds, view, out = build(rows)
    a_rows, b_rows, params = [], [], {}
    for horizon in HORIZONS:
        w, ps = walk(anchors, horizon, bounds['first'])
        params.update({(p['horizon'], p['fit'], p['season']): p for p in ps})
        a, b = summarize_a(w, horizon)
        a_rows += a
        b_rows += b
    weeks, budget_weeks = replay(anchors, params, view, out, bounds['last'])
    rows_all = a_rows + b_rows + summarize_c(events) + summarize_d(weeks, budget_weeks)
    family = gate(rows_all)
    return {'rows': rows_all, 'family': family, 'params': list(params.values()),
            'counts': {'anchors': len(anchors), 'events': len(events), 'weeks': len(weeks),
                       'pool_mean_size': float(np.mean([w['pool'] for w in weeks])) if weeks else None}}


def holdout_gate(protocol_sha: str, reuse: bool, ledger: Path = LEDGER) -> dict:
    """Refuse a second pass on the holdout unless reused; a reused pass is recorded and stamped."""
    if not holdout_opened(ledger, protocol_sha, HOLDOUT):
        return {}
    if not reuse:
        raise SystemExit(f'Refusing: holdout {HOLDOUT} already scored under protocol {protocol_sha[:12]} '
                         '(--reuse scores it again as labeled weaker evidence)')
    stamp = research_looks.record('box-form', f'box-form:{HOLDOUT}', reused=True,
                                  note=f'protocol {protocol_sha[:12]}')
    return {'look_count': stamp['look_count'], 'reused': True, 'evidence': stamp['evidence']}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('--root', type=Path, default=asof_mod.DEFAULT_ROOT)
    p.add_argument('--output', type=Path, required=True)
    p.add_argument('--reuse', action='store_true', help='score an already opened holdout again, stamped and recorded')
    args = p.parse_args()
    if args.output.with_suffix('.json').exists():
        raise SystemExit('Result exists; a scoring pass is never repeated')
    commit = require_committed([PROTOCOL, *CODE])
    protocol_sha = hashlib.sha256(PROTOCOL.read_bytes()).hexdigest()
    protocol = json.loads(PROTOCOL.read_text())
    look = holdout_gate(protocol_sha, args.reuse)
    rows, sources = asof_mod.load(args.root, 1999, HOLDOUT)
    base = {'date': date.today().isoformat(), 'experiment': protocol['id'], 'protocol': PROTOCOL.name,
            'protocol_sha256': protocol_sha, 'commit': commit, 'candidates': 36, 'family_rows': 36,
            'sources': sources, **look}
    # Recorded before any outcome is computed: a crash after this still spends the holdout.
    append(LEDGER, {**base, 'event': 'holdout_opened', 'holdout': HOLDOUT})
    result = score(rows)
    verdicts = {f"{f['experiment']}: {f['rule']}": f['verdict'] for f in result['family']}
    entry = append(LEDGER, {**base, 'event': 'scored', 'holdout': HOLDOUT, 'output': str(args.output.name),
                            'verdicts': verdicts})
    total = cumulative_candidates(LEDGER)
    payload = {'protocol': protocol, 'protocol_sha256': protocol_sha, 'commit': commit, 'sources': sources, **look,
               'ledger_cumulative_candidates': total, 'proposed_z': proposed_z(total), **result}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.with_suffix('.json').open('x') as f:
        f.write('{\n' + ',\n'.join(f'{json.dumps(k)}: ' + (
            '[\n' + ',\n'.join(json.dumps(r, allow_nan=False) for r in v) + '\n]' if isinstance(v, list) and k in ('rows', 'family', 'params')
            else json.dumps(v, allow_nan=False)) for k, v in payload.items()) + '\n}\n')
    print(f"Ledger: {total} candidates counted to date; proposed one-sided z bar {proposed_z(total):.2f} (not applied)")
    for f in result['family']:
        print(f"{f['experiment']} {f['rule']:<28} {f['verdict']:<28} pooled {f['pooled_mean']:+.3f} recent {f['recent_mean']:+.3f} "
              f"bar {f['pooled_bar']:.3f} Holm {f['holm_p']:.3g}")
    print('ledger entry', entry['event'])


if __name__ == '__main__':
    main()
