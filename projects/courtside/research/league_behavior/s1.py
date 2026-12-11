"""manager-revealed-preference-v1: conditional-logit fits of this league's adds and drops.

Protocol: research/league_behavior/protocol.json#s1. Read-only SQLite (mode=ro), no network,
research only: nothing at runtime reads this file or its output.
Run: .venv/bin/python -m research.league_behavior.s1  (from the repo root)
"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import json
import math
from pathlib import Path
import sqlite3
import sys
from zoneinfo import ZoneInfo

import numpy as np
from scipy.optimize import minimize

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'backend'))
from courtside import fraud_watch, minutes_trend, playbook, research_looks  # noqa: E402

DB = Path.home()/'.local/share/courtside/courtside.sqlite3'
OUT = Path(__file__).with_name('s1-results.json')
PT = ZoneInfo('America/Los_Angeles')
FIRST_POOL = datetime(2026, 11, 1, 15, 45, tzinfo=timezone.utc)
SPLIT = datetime(2026, 11, 8, 8, 0, tzinfo=timezone.utc)
OURS = 3
DRAWS, SEED = 2000, 20261112
MIN_EVENTS = 15
PENALTY_SD = 0.5
ADD_FEATURES = ['proj', 'form5', 'min_ratio', 'log_own', 'd_own', 'g7', 'dtd', 'out', 'proj_missing']
DROP_FEATURES = ['proj', 'form5', 'min_ratio', 'g7', 'dtd', 'out', 'proj_missing']


def connect():
    db = sqlite3.connect(f'file:{DB}?mode=ro', uri=True, timeout=10)
    db.execute('PRAGMA query_only=1')
    return db


def utc(ms):
    return datetime.fromtimestamp(ms/1000, timezone.utc)


# -- features ---------------------------------------------------------------------------------

class Box:
    def __init__(self, lines, scoring):
        self.games = {}
        for pid, gs in lines.items():
            rows = []
            for g in gs:
                if g['dnp'] or g['minutes'] <= 0:
                    continue
                pts = minutes_trend.points(g['stats'], scoring)
                if pts is not None:
                    rows.append((g['tip'], g['observed'], pts, g['minutes']))
            self.games[pid] = rows

    def at(self, pid, t):
        rows = [r for r in self.games.get(pid, []) if r[0] < t and r[1] <= t]
        recent = [r for r in rows if r[0] >= t-timedelta(days=15)][-5:]
        season = sum(r[2] for r in rows)/len(rows) if rows else None
        form = sum(r[2] for r in recent)/len(recent) if recent else None
        m_all = sum(r[3] for r in rows)/len(rows) if rows else None
        m5 = [r[3] for r in rows[-5:]]
        ratio = (sum(m5)/len(m5))/m_all if rows and m_all else 1.0
        return {'season': season, 'form': form, 'n_form': len(recent), 'min_ratio': ratio}


def g7(schedule, team, t):
    day = t.astimezone(PT).date()
    days = schedule.get('days', {})
    return sum(team in days.get((day+timedelta(days=i)).isoformat(), []) for i in range(7)) if team else 0


def injury_flags(status):
    s = (status or 'ACTIVE').upper().replace('-', '_')
    if s in ('ACTIVE', 'HEALTHY', 'NORMAL'):
        return 0, 0
    if s in ('DAY_TO_DAY', 'DTD'):
        return 1, 0
    return 0, 1


def row(base, box, proj, extra):
    proj_missing = int(not isinstance(proj, (int, float)))
    if proj_missing:
        proj = base['season'] if base['season'] is not None else 0.0
    form = base['form'] if base['form'] is not None else proj
    return {'proj': float(proj), 'form5': float(form), 'n_form': base['n_form'], 'season': base['season'] if base['season'] is not None else float(proj),
            'min_ratio': float(base['min_ratio']), 'proj_missing': proj_missing, **extra}


# -- events -----------------------------------------------------------------------------------

def activity(db, aid, season):
    out = []
    for raw, in db.execute('SELECT payload FROM league_activity WHERE account_id=? AND season=? ORDER BY occurred_at', (aid, season)):
        e = json.loads(raw)
        out.append({'at': utc(e['date']), 'id': e['id'],
                    'actions': [a for a in e.get('actions', []) if a.get('kind') in ('ADD', 'WAIVER ADD', 'DROP')]})
    return out


def add_events(db, aid, season, box, schedule):
    snaps = playbook.pools(db, aid, season)
    stamps = [s for s, _ in snaps]
    events, skipped = [], Counter()
    for e in activity(db, aid, season):
        if e['at'] < FIRST_POOL:
            continue
        for a in e['actions']:
            if a['kind'] not in ('ADD', 'WAIVER ADD'):
                continue
            before = [i for i, s in enumerate(stamps) if s < e['at']]
            if not before or e['at']-stamps[before[-1]] > playbook.STALE:
                skipped['no fresh pool'] += 1
                continue
            stamp, cards = snaps[before[-1]]
            status = 'WAIVERS' if a['kind'] == 'WAIVER ADD' else 'FREEAGENT'
            pool = [c for c in cards if c.get('status') == status]
            if not any(c['id'] == a['player_id'] for c in pool):
                skipped['outside saved pool'] += 1
                continue
            rows = []
            for c in pool:
                dtd, out = injury_flags(c.get('injury'))
                own = c.get('percent_owned') or 0.0
                rows.append({'pid': c['id'], 'name': c.get('name'),
                             **row(box.at(c['id'], e['at']), box, c.get('projection'),
                                   {'log_own': math.log1p(own), 'd_own': float(c.get('percent_change') or 0.0),
                                    'g7': g7(schedule, c.get('team'), e['at']), 'dtd': dtd, 'out': out})})
            events.append({'at': e['at'], 'team': a['team_id'], 'chosen': a['player_id'], 'name': a.get('player'),
                           'pool_at': stamp.isoformat(), 'rows': rows})
    return events, dict(skipped)


def rosters_before(db, aid, season, acts):
    """Roster per team just before each activity event, undoing later events from the saved membership."""
    saved = json.loads(db.execute('SELECT payload FROM preferences WHERE key=?',
                                  (f'roster_membership:{aid}:{season}',)).fetchone()[0])
    observed = datetime.fromisoformat(saved['observed_at'])
    teams = {int(k): set(v) for k, v in saved['teams'].items()}
    before = {}
    for e in reversed(acts):
        if e['at'] > observed:
            continue
        for a in e['actions']:
            t = a['team_id']
            if a['kind'] in ('ADD', 'WAIVER ADD'):
                teams[t].discard(a['player_id'])
            else:
                teams[t].add(a['player_id'])
        before[e['id']] = {k: set(v) for k, v in teams.items()}
    return before, observed


def latest_by_time(items, t):
    """items sorted by time: [(time, value)] -> last value at or before t."""
    lo, hi = 0, len(items)
    while lo < hi:
        mid = (lo+hi)//2
        if items[mid][0] <= t:
            lo = mid+1
        else:
            hi = mid
    return items[lo-1][1] if lo else None


def drop_events(db, aid, season, box, schedule):
    acts = activity(db, aid, season)
    before, observed = rosters_before(db, aid, season, acts)
    caps = defaultdict(list)
    for (pid, _), c in minutes_trend.captures(db, aid, season).items():
        caps[pid].append((c['captured'], c['baseline']))
    for v in caps.values():
        v.sort(key=lambda x: x[0])
    teams = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM minutes_trend_forecasts'):
        teams[pid] = json.loads(raw).get('pro_team_id') or teams.get(pid)
    for _, raw in db.execute('SELECT captured_at,payload FROM free_agent_snapshots ORDER BY captured_at'):
        for c in json.loads(raw).get('pool') or []:
            teams.setdefault(c['id'], c.get('team'))
    feeds = [(datetime.fromisoformat(s), {int(k): v.get('status') for k, v in json.loads(p).get('players', {}).items()})
             for s, p in db.execute('SELECT observed_at,payload FROM injury_feed_snapshots ORDER BY observed_at')]
    first_feed = feeds[0][0] if feeds else None
    events, skipped, no_team = [], Counter(), set()
    for e in acts:
        if e['id'] not in before:
            skipped['after roster observation'] += 1
            continue
        for a in e['actions']:
            if a['kind'] != 'DROP':
                continue
            roster = before[e['id']].get(a['team_id'], set())
            if a['player_id'] not in roster:
                skipped['dropped player not on reconstructed roster'] += 1
                continue
            feed = latest_by_time(feeds, e['at']) if first_feed and e['at'] >= first_feed else None
            rows = []
            for pid in sorted(roster):
                dtd, out = injury_flags(feed.get(pid)) if feed else (0, 0)
                if teams.get(pid) is None:
                    no_team.add(pid)
                rows.append({'pid': pid, **row(box.at(pid, e['at']), box, latest_by_time(caps.get(pid, []), e['at']),
                                                {'g7': g7(schedule, teams.get(pid), e['at']), 'dtd': dtd, 'out': out})})
            events.append({'at': e['at'], 'team': a['team_id'], 'chosen': a['player_id'], 'name': a.get('player'),
                           'injury_known': feed is not None, 'rows': rows})
    return events, dict(skipped), len(no_team)


# -- conditional logit ------------------------------------------------------------------------

def design(events, feats, sign=1.0):
    X, y = [], []
    for e in events:
        X.append(sign*np.array([[r[f] for f in feats] for r in e['rows']], float))
        y.append(next(i for i, r in enumerate(e['rows']) if r['pid'] == e['chosen']))
    return X, y


def standardize(X):
    allx = np.vstack(X)
    mu, sd = allx.mean(0), allx.std(0)
    sd[sd == 0] = 1
    return mu, sd


def loglik(beta, X, y, w=None):
    total = 0.0
    for i, (x, c) in enumerate(zip(X, y)):
        u = x @ beta
        m = u.max()
        total += (w[i] if w is not None else 1)*(u[c]-m-math.log(np.exp(u-m).sum()))
    return total


def fit(X, y, w=None, start=None, ridge=1e-6):
    k = X[0].shape[1]

    def f(b):
        g = np.zeros(k)
        ll = 0.0
        for i, (x, c) in enumerate(zip(X, y)):
            u = x @ b
            p = np.exp(u-u.max())
            p /= p.sum()
            wi = w[i] if w is not None else 1
            ll += wi*math.log(max(p[c], 1e-300))
            g += wi*(x[c]-p @ x)
        return -ll+ridge*b @ b, -g+2*ridge*b
    res = minimize(f, start if start is not None else np.zeros(k), jac=True, method='L-BFGS-B')
    return res.x


def per_event_ll(beta, X, y):
    out = []
    for x, c in zip(X, y):
        u = x @ beta
        m = u.max()
        out.append(u[c]-m-math.log(np.exp(u-m).sum()))
    return np.array(out)


def form_weight(beta, feats, sd):
    """w = b_form/(b_proj+b_form) on the raw (FPTS) scale."""
    bp, bf = beta[feats.index('proj')]/sd[feats.index('proj')], beta[feats.index('form5')]/sd[feats.index('form5')]
    return (bf/(bp+bf) if bp+bf > 0 else None), bp, bf


def bootstrap(events, feats, sign, rng, sd, mu, draws=DRAWS):
    X, y = design(events, feats, sign)
    X = [(x-sign*mu)/sd for x in X]
    n = len(X)
    ws, bad, coefs = [], 0, []
    base = fit(X, y)
    for _ in range(draws):
        idx = rng.integers(0, n, n)
        b = fit([X[i] for i in idx], [y[i] for i in idx], start=base)
        coefs.append(b/sd)
        w, _, _ = form_weight(b, feats, sd)
        if w is None:
            bad += 1
        else:
            ws.append(w)
    return base, np.array(coefs), ws, bad


def summarize(base, coefs, feats, sd, ws, bad):
    raw = base/sd
    lo, hi = np.percentile(coefs, [2.5, 97.5], axis=0)
    w, bp, bf = form_weight(base, feats, sd)
    return {'coefficients_per_raw_unit': {f: {'est': round(float(raw[i]), 4), 'lo': round(float(lo[i]), 4), 'hi': round(float(hi[i]), 4)}
                                          for i, f in enumerate(feats)},
            'form_weight': {'est': None if w is None else round(float(w), 3),
                            'lo': round(float(np.percentile(ws, 2.5)), 3) if ws else None,
                            'hi': round(float(np.percentile(ws, 97.5)), 3) if ws else None,
                            'draws_undefined': bad, 'draws': len(ws)+bad}}


def per_manager(events, feats, mu, sd, pooled):
    """Pooled coefficients plus per-manager deviations on proj and form5, Gaussian penalty PENALTY_SD."""
    X, y = design(events, feats)
    X = [(x-mu)/sd for x in X]
    managers = sorted({e['team'] for e in events})
    k, m = len(feats), len(managers)
    ip, iff = feats.index('proj'), feats.index('form5')
    team_ix = [managers.index(e['team']) for e in events]

    def unpack(theta):
        return theta[:k], theta[k:].reshape(m, 2)

    def f(theta):
        b, d = unpack(theta)
        g_b, g_d, ll = np.zeros(k), np.zeros((m, 2)), 0.0
        for x, c, j in zip(X, y, team_ix):
            bb = b.copy()
            bb[ip] += d[j, 0]
            bb[iff] += d[j, 1]
            u = x @ bb
            p = np.exp(u-u.max())
            p /= p.sum()
            ll += math.log(max(p[c], 1e-300))
            gr = x[c]-p @ x
            g_b += gr
            g_d[j] += gr[[ip, iff]]
        pen = (d**2).sum()/(2*PENALTY_SD**2)
        return -ll+pen, -np.concatenate([g_b, (g_d-d/PENALTY_SD**2).ravel()])
    res = minimize(f, np.concatenate([pooled, np.zeros(2*m)]), jac=True, method='L-BFGS-B')
    b, d = unpack(res.x)
    out = {}
    counts = Counter(e['team'] for e in events)
    for j, t in enumerate(managers):
        bb = b.copy()
        bb[ip] += d[j, 0]
        bb[iff] += d[j, 1]
        w, _, _ = form_weight(bb, feats, sd)
        out[t] = {'events': counts[t], 'form_weight': None if w is None else round(float(w), 3),
                  'enough': counts[t] >= MIN_EVENTS}
    pw, _, _ = form_weight(b, feats, sd)
    return out, (None if pw is None else round(float(pw), 3))


def heldout(events, rng):
    train = [e for e in events if e['at'] < SPLIT]
    test = [e for e in events if e['at'] >= SPLIT]
    for e in events:
        for r in e['rows']:
            wgt = min(0.5, r['n_form']/(r['n_form']+5)) if r['n_form'] else 0.0
            r['mh'] = r['proj']+wgt*(r['form5']-r['proj'])
            r['one'] = 1.0
    models = {'M1': ADD_FEATURES, 'MH': ['mh'], 'OWN': ['log_own']}
    lls = {}
    for name, feats in models.items():
        Xtr, ytr = design(train, feats)
        mu, sd = standardize(Xtr)
        b = fit([(x-mu)/sd for x in Xtr], ytr)
        Xte, yte = design(test, feats)
        lls[name] = per_event_ll(b, [(x-mu)/sd for x in Xte], yte)
    lls['UNIFORM'] = np.array([-math.log(len(e['rows'])) for e in test])
    out = {'train_events': len(train), 'test_events': len(test),
           'mean_test_ll': {k: round(float(v.mean()), 4) for k, v in lls.items()}}
    for other in ('MH', 'OWN', 'UNIFORM'):
        diff = lls['M1']-lls[other]
        boots = [diff[rng.integers(0, len(diff), len(diff))].mean() for _ in range(DRAWS)]
        out[f'M1_minus_{other}'] = {'est': round(float(diff.mean()), 4),
                                    'lo': round(float(np.percentile(boots, 2.5)), 4), 'hi': round(float(np.percentile(boots, 97.5)), 4)}
    diff = lls['MH']-lls['OWN']
    boots = [diff[rng.integers(0, len(diff), len(diff))].mean() for _ in range(DRAWS)]
    out['MH_minus_OWN'] = {'est': round(float(diff.mean()), 4), 'lo': round(float(np.percentile(boots, 2.5)), 4),
                           'hi': round(float(np.percentile(boots, 97.5)), 4)}
    return out


def analyse(events, feats, sign, rng):
    X, _ = design(events, feats, sign)
    mu, sd = standardize([x*sign for x in X])
    base, coefs, ws, bad = bootstrap(events, feats, sign, rng, sd, mu)
    return summarize(base, coefs, feats, sd, ws, bad), base, mu, sd


def main():
    db = connect()
    aid, season = db.execute('SELECT id,season FROM accounts').fetchone()
    scoring = fraud_watch.league_scoring(db, aid, season)
    box = Box(minutes_trend.box_lines(db, aid, season), scoring)
    schedule = json.loads(db.execute('SELECT payload FROM season_schedules WHERE season=?', (season,)).fetchone()[0])
    names = {}
    for raw, in db.execute('SELECT payload FROM league_activity'):
        for a in json.loads(raw).get('actions', []):
            names[a['team_id']] = a['team']
    rng = np.random.default_rng(SEED)
    adds, add_skip = add_events(db, aid, season, box, schedule)
    rival_adds = [e for e in adds if e['team'] != OURS]
    a_sum, a_base, a_mu, a_sd = analyse(rival_adds, ADD_FEATURES, 1.0, rng)
    m2_sum, _, _, _ = analyse(rival_adds, ADD_FEATURES+['season'], 1.0, rng)
    managers, pen_pooled = per_manager(rival_adds, ADD_FEATURES, a_mu, a_sd, a_base)
    ho = heldout(rival_adds, rng)
    drops, drop_skip, no_team = drop_events(db, aid, season, box, schedule)
    rival_drops = [e for e in drops if e['team'] != OURS]
    d_sum, d_base, d_mu, d_sd = analyse(rival_drops, DROP_FEATURES, -1.0, rng)
    d_mgr, d_pen = per_manager([{**e, 'rows': [{**r, **{f: -r[f] for f in DROP_FEATURES}} for r in e['rows']]} for e in rival_drops],
                               DROP_FEATURES, -d_mu, d_sd, d_base)
    ours_adds = [e for e in adds if e['team'] == OURS]
    chosen_rank = []
    for e in rival_adds:
        ch = next(r for r in e['rows'] if r['pid'] == e['chosen'])
        chosen_rank.append({'team': names.get(e['team']), 'at': e['at'].isoformat(), 'player': e['name'], 'proj': round(ch['proj'], 1),
                            'form5': round(ch['form5'], 1), 'n_form': ch['n_form'], 'own': round(math.expm1(ch['log_own']), 1),
                            'd_own': ch['d_own'], 'proj_rank': 1+sum(r['proj'] > ch['proj'] for r in e['rows']),
                            'form_rank': 1+sum(r['form5'] > ch['form5'] for r in e['rows']), 'pool': len(e['rows'])})
    look = research_looks.record('manager-revealed-preference-v1', 'league-behavior:adds-2026-11-08+', reused=False,
                                 note='S1 held-out adds scored once (research/league_behavior/protocol.json#s1)')
    result = {
        'id': 'manager-revealed-preference-v1', 'protocol': 'research/league_behavior/protocol.json#s1',
        'run_at': datetime.now(timezone.utc).isoformat(), 'look': look,
        'adds': {'events_all_teams': len(adds), 'events_pooled': len(rival_adds), 'ours_excluded': len(ours_adds),
                 'skipped': add_skip, 'mean_pool': round(float(np.mean([len(e['rows']) for e in rival_adds])), 1),
                 'M1': a_sum, 'M2_with_season': m2_sum, 'heldout': ho,
                 'per_manager': {names.get(t, t): v for t, v in managers.items()}, 'penalized_pooled_form_weight': pen_pooled,
                 'chosen': chosen_rank},
        'drops': {'events_all_teams': len(drops), 'events_pooled': len(rival_drops), 'skipped': drop_skip,
                  'events_with_injury_feed': sum(e['injury_known'] for e in rival_drops), 'players_without_team': no_team,
                  'mean_roster': round(float(np.mean([len(e['rows']) for e in rival_drops])), 1),
                  'proj_missing_share': round(float(np.mean([r['proj_missing'] for e in rival_drops for r in e['rows']])), 3),
                  'M1_keep_utility': d_sum,
                  'per_manager': {names.get(t, t): v for t, v in d_mgr.items()}, 'penalized_pooled_form_weight': d_pen},
        'prior_seasons': 'Not read: previousSeasons=[] and a 2025 404 are already recorded (docs/season-replay.md). Zero trades this season.',
    }
    OUT.write_text(json.dumps(result, indent=1, default=str)+'\n')
    print(json.dumps({k: v for k, v in result.items() if k not in ('adds', 'drops')}, default=str))
    print(json.dumps({k: v for k, v in result['adds'].items() if k != 'chosen'}, indent=1, default=str))
    print(json.dumps(result['drops'], indent=1, default=str))


if __name__ == '__main__':
    main()
