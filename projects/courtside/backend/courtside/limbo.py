"""limbo-v1: when to stop holding a player who is away from his team with no timeline. Display only.

A player in limbo (trade request, holdout, personal reasons, not with team, suspension) has no injury
date to wait for. limbo-v1 prices holding him from real cases (research/limbo/protocol.json):

- P(back by day d | out t days so far): a Kaplan-Meier curve of days until the next played game, per
  category, from official-report spells 2020-2026 (`away`, `suspension`) or from the curated star cases
  that sat while asking out (`sitting`); past the last day with 5 cases at risk it continues at the
  pooled hazard of days 14+.
- H(t): the best expected points from keeping him, allowing a later give-up day; C(t): a replacement
  in the spot from today. In an IR slot nobody else needs C = 0, so the verdict is hold; on the bench
  the pivot is the first day H - C is within PIVOT_SLACK points.

The curves are frozen in `limbo_model.json` by scripts/limbo_study.py; this module never refits them.
Unproven: no forecast, lineup, gate, autopilot, keep-cost or publish path reads it. It reads absence-v1
runs, news-watch classifications and autopilot's saved hold list by SQL, never those modules.
"""
import hashlib
import json
import math
import random
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

VERSION = 'limbo-v1'
MODEL_PATH = Path(__file__).with_name('limbo_model.json')
PACIFIC = ZoneInfo('America/Los_Angeles')
MIN_AT_RISK = 5     # Below this many cases at risk the curve continues at its tail hazard (protocol).
TAIL_FROM = 14      # The tail hazard pools days 14+ after onset (protocol).
PIVOT_SLACK = 0.5   # Giving up today within half a point of the best plan counts as the pivot (protocol).
SEASON_END = date(2027, 3, 28)    # The fantasy final's last day (docs/march.md).
NBA_DEADLINE = date(2027, 2, 11)  # NBA trade deadline 2026-27 (league key dates).
SHOW_FOR_HOURS = 36
CHECKPOINTS = (7, 14, 30, 60)


# ---- the curve ---------------------------------------------------------------------------------

def fit_curve(pairs, weights=None):
    """Kaplan-Meier from (days or None, horizon) pairs: days until he played again, else censored at horizon.

    weights (limbo-v1.1): one weight per pair for the similarity curve; at-risk and events are weight sums,
    the MIN_AT_RISK cut-off still counts cases. None is limbo-v1's unweighted curve, unchanged.
    Returns {'s': [S(0), S(1), ...] up to the last day with MIN_AT_RISK at risk, 'tail': hazard, 'n': n}.
    S(x) is P(not back by day x).
    """
    rows = [(d, h, 1.0 if weights is None else w) for (d, h), w in zip(pairs, weights or [None] * len(pairs))
            if h is not None and h >= 0]
    top = max([d if d is not None else h for d, h, _ in rows], default=0)
    s, surv, last = [], 1.0, 0
    for x in range(top + 1):
        risk = [w for d, h, w in rows if (d if d is not None else h) >= x]
        if len(risk) < MIN_AT_RISK:
            break
        events = sum(w for d, h, w in rows if d == x)
        surv *= 1 - events / sum(risk)
        s.append(round(surv, 5))
        last = x
    events = sum(w for d, h, w in rows if d is not None and d >= TAIL_FROM)
    exposure = sum(w * max(0, (d if d is not None else h) - TAIL_FROM + 1) for d, h, w in rows)
    total = sum(w for _, _, w in rows)
    return {'s': s or [1.0], 'last': last, 'tail': round(events / exposure, 6) if exposure else 0.0, 'n': len(rows),
            'returned': sum(1 for d, _, _ in rows if d is not None),
            'effective_n': round(total ** 2 / sum(w * w for _, _, w in rows), 1) if total else 0.0}


def survival(curve, x):
    """P(still out after day x), x >= -1."""
    if x < 0:
        return 1.0
    s = curve['s']
    if x < len(s):
        return s[x]
    return s[-1] * math.exp(-curve['tail'] * (x - len(s) + 1))


def p_back(curve, d, t):
    """P(back by day d | not back before day t)."""
    base = survival(curve, t - 1)
    return 0.0 if base <= 0 else max(0.0, 1 - survival(curve, d) / base)


def hold_gap(curve, value, r, g, horizon, t):
    """max over give-up days of (keeping him, then giving up) minus (a replacement from today), in points.

    Days run t..horizon. Before the give-up day tau he scores value*g on days he is back; from tau on we
    keep him only if he was back before tau, otherwise the spot scores r*g.
    """
    if t > horizon:
        return 0.0, t
    f = [p_back(curve, d, t) for d in range(t, horizon + 1)]
    best, best_tau, run = 0.0, t, 0.0
    for i in range(1, len(f) + 1):            # tau = t + i; i = len(f) means never give up
        run += f[i-1] * value - r
        tail = (len(f) - i) * f[i-1] * (value - r)
        gap = g * (run + tail)
        if gap > best:
            best, best_tau = gap, t + i
    return best, best_tau


def pivot_day(curve, value, r, g, horizon, start=0):
    """First day (from onset) at which giving up is within PIVOT_SLACK of the best plan; None = never."""
    if value is None or r is None:
        return None
    for t in range(start, horizon + 1):
        if hold_gap(curve, value, r, g, horizon, t)[0] <= PIVOT_SLACK:
            return t
    return None


def curve_summary(curve, days=(7, 14, 30, 60, 90, 120)):
    return {'n': curve['n'], 'returned': curve['returned'], 'reliable_through_day': curve['last'],
            'tail_hazard_per_day': curve['tail'],
            'p_back_by': {str(d): round(1 - survival(curve, d), 3) for d in days}}


def fit_model(spells, cases_sitting=(), m=1.0, m_n=0):
    curves = {cat: fit_curve([(s['days'], s['horizon']) for s in spells if s['category'] == cat])
              for cat in ('away', 'suspension')}
    if cases_sitting:
        curves['sitting'] = fit_curve(list(cases_sitting))
    return {'version': VERSION, 'curves': curves, 'm': m, 'm_n': m_n}


# ---- limbo-v1.1: similarity weights ----------------------------------------------------------
# research/limbo/protocol-v1.1.json, registered before any weighted number was computed. Each factor is 1 when
# a curated case matches the live player; who started it dominates (any same-initiator case outweighs any other).

VERSION_SIMILAR = 'limbo-v1.1'
INITIATOR_OTHER = 0.1
AGE_FACTOR = (1.0, 0.7, 0.5)        # bands under 26 / 26-31 / 32+: same, adjacent, two apart
SALARY_FACTOR = (1.0, 0.8, 0.6)     # share of the cap: low < 10%, mid < 25%, high
MOTIVATION_OTHER = 0.8              # contender / rebuilding / neutral from the old team's record
INJURY_OTHER = 0.8                  # a real injury vs none or a cover listing
PRE_2019 = 0.75                     # cases from seasons before 2019
UNCONFIRMED = {'age': 0.75, 'salary': 0.8, 'motivation': 0.9, 'injury': 0.9}   # halfway to the worst mismatch
TIERS = ('low', 'mid', 'high')
DRAWS, SEED = 2000, 1114
DISAGREE_DAYS = 7
INJURY_WORDS = {'listed': 'cover for the dispute', 'real': 'a real injury', 'none': 'absent'}


def age_band(age):
    return None if age is None else 0 if age < 26 else 1 if age < 32 else 2


def salary_tier(salary, cap):
    if not salary or not cap:
        return None
    share = salary / cap
    return 'low' if share < 0.10 else 'mid' if share < 0.25 else 'high'


def _injury(kind):
    return None if kind not in ('none', 'listed', 'real') else kind == 'real'


# The kernel as data, so limbo-sensitivity-v1 can rerun it under other factors. KERNEL is protocol-v1.1's.
KERNEL = {'initiator': INITIATOR_OTHER, 'age': AGE_FACTOR, 'salary': SALARY_FACTOR, 'motivation': MOTIVATION_OTHER,
          'injury': INJURY_OTHER, 'era': PRE_2019, 'unconfirmed': UNCONFIRMED}


def factors(case, live, kernel=KERNEL):
    """Each kernel feature for one case: (feature, factor, 'match' | 'mismatch' | 'unconfirmed'), in kernel order."""
    k, out = kernel, []
    same = case['initiator'] == live.get('initiator') or live.get('initiator') is None
    out.append(('initiator', 1.0 if same else k['initiator'], 'match' if same else 'mismatch'))
    a, b = age_band(case.get('age')), age_band(live.get('age'))
    out.append(('age',) + ((k['unconfirmed']['age'], 'unconfirmed') if a is None or b is None else
                           (k['age'][abs(a - b)], 'match' if a == b else 'mismatch')))
    a, b = case.get('salary_tier'), live.get('salary_tier')
    out.append(('salary',) + ((k['unconfirmed']['salary'], 'unconfirmed') if a not in TIERS or b not in TIERS else
                              (k['salary'][abs(TIERS.index(a) - TIERS.index(b))], 'match' if a == b else 'mismatch')))
    a, b = case.get('team_motivation'), live.get('team_motivation')
    out.append(('motivation',) + ((k['unconfirmed']['motivation'], 'unconfirmed') if a is None or b is None else
                                  (1.0, 'match') if a == b else (k['motivation'], 'mismatch')))
    a, b = _injury(case.get('injured_at_request')), _injury(live.get('injured_at_request'))
    out.append(('injury',) + ((k['unconfirmed']['injury'], 'unconfirmed') if a is None or b is None else
                              (1.0, 'match') if a == b else (k['injury'], 'mismatch')))
    out.append(('era',) + ((k['era'], 'mismatch') if case['season'] < 2019 else (1.0, 'match')))
    return out


def weight(case, live, kernel=KERNEL):
    """The protocol-v1.1 kernel (or a sensitivity setting) for one curated case against the live player's profile."""
    if case.get('initiator') not in ('player', 'team'):
        return 0.0
    w = 1.0
    for _, f, _ in factors(case, live, kernel):
        w *= f
    return round(w, 4)


def curve_cases(model):
    """Sitting cases with box-verified dates and a sourced initiator: the only cases in a curve."""
    return [c for c in model['cases'] if c.get('in_curve')]


def draws(cases, weights=None, n=DRAWS, seed=SEED):
    """Bootstrap over cases: n curves, each fit on cases drawn with replacement (weights fixed per case)."""
    rng = random.Random(seed)
    out = []
    for _ in range(n):
        pick = [rng.randrange(len(cases)) for _ in cases]
        out.append(fit_curve([(cases[i]['days'], cases[i]['horizon']) for i in pick],
                             None if weights is None else [weights[i] for i in pick]))
    return out


def _edges(values):
    v = sorted(values)
    return v[int(0.025 * len(v))], v[int(0.975 * len(v)) - 1]


def envelope(curves, t, horizon):
    """The band's low edge as a curve: pointwise 2.5th percentile of P(back by d | out at t)."""
    low = [_edges([p_back(c, d, t) for c in curves])[0] for d in range(t, horizon + 1)]
    return {'s': [1.0] * t + [round(1 - p, 5) for p in low], 'last': horizon, 'tail': 0.0, 'n': 0, 'returned': 0}


def profile(model, name, today):
    """The live player's sourced kernel features (cases.json 'live'), age on today; None when there is none."""
    for p in model.get('live', []):
        if p['name'] == name:
            born = date.fromisoformat(p['birth_date']) if p.get('birth_date') else None
            age = None if born is None else today.year - born.year - ((today.month, today.day) < (born.month, born.day))
            return {**p, 'age': age}
    return None


def load_model():
    return json.loads(MODEL_PATH.read_text()) if MODEL_PATH.exists() else None


# ---- live --------------------------------------------------------------------------------------

def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _absence_records(db, now):
    if 'absence_runs' not in _tables(db):
        return []
    row = db.execute('SELECT run_at,payload FROM absence_runs ORDER BY seq DESC LIMIT 1').fetchone()
    if not row or datetime.fromisoformat(row[0]) < now - timedelta(hours=SHOW_FOR_HOURS):
        return []
    return json.loads(row[1]).get('records', [])


def _news(db, pid):
    if 'news_classifications' not in _tables(db):
        return None
    row = db.execute('SELECT payload FROM news_classifications WHERE player_id=? ORDER BY seq DESC LIMIT 1',
                     (pid,)).fetchone()
    return json.loads(row[0]) if row else None


def _hold_list(db):
    if 'autopilot_hold_lists' not in _tables(db):
        return None
    row = db.execute('SELECT payload FROM autopilot_hold_lists ORDER BY seq DESC LIMIT 1').fetchone()
    return json.loads(row[0]) if row else None


def category(record, news):
    """'sitting' (asked out and away: the curated star cases), 'suspension' or 'away'; None when not limbo."""
    klass = (news or {}).get('status_class') or ((record.get('news') or {}).get('status_class'))
    non = record.get('non_injury') or {}
    if klass == 'away_from_team' and 'trade' in ((news or {}).get('summary') or '').lower():
        return 'sitting'
    if klass == 'suspended' or non.get('category') == 'suspension':
        return 'suspension'
    if klass == 'away_from_team' or non:
        return 'away'
    return None


def similar(cases, cat, onset, limit=5):
    """Curated cases closest to this one: same mode, then trade requests, then onset month."""
    def key(c):
        mode = 0 if (c['mode'] == 'sitting') == (cat == 'sitting') else 1
        mech = 0 if 'trade request' in (c.get('mechanism') or '') else 1
        when = c.get('onset') or (f"{c['season']-1}-11-01")
        month = abs(((date.fromisoformat(when).month - onset.month + 6) % 12) - 6)
        return (mode, mech, month, c['display'])
    return [c for c in sorted(cases, key=key)][:limit]


def _verdict(pivot, t):
    return 'hold' if pivot is None else 'pivot now' if pivot <= t else 'pivot on'


def _bench(curve, after, r, g, horizon, t, onset):
    """H against C on the bench for one curve, with the pivot day (None = hold to the end)."""
    gap, tau = hold_gap(curve, after, r, g, horizon, t)
    cost = (horizon - t + 1) * r * g
    pivot = pivot_day(curve, after, r, g, horizon, start=t)
    when = (onset + timedelta(days=pivot)).isoformat() if pivot is not None else None
    kind = _verdict(pivot, t)
    return {'H': round(cost + gap, 1), 'C': round(cost, 1), 'gap': round(gap, 1),
            'best_give_up': (onset + timedelta(days=tau)).isoformat() if tau <= horizon else None,
            'pivot': when, 'pivot_day': pivot, 'kind': kind,
            'verdict': kind if kind != 'pivot on' else f'pivot on {when}'}


def _curve_view(curve, sample, t, onset, horizon, after, r, g):
    """P(back) from today with its band, and the bench pivot with its range and the band's low-edge date."""
    deadline = (NBA_DEADLINE - onset).days
    view = {**curve_summary(curve), 'effective_n': curve.get('effective_n', curve['n']),
            'from_today': {str(d): round(p_back(curve, t + d, t), 3) for d in CHECKPOINTS},
            'by_deadline': round(p_back(curve, deadline, t), 3),
            'by_season_end': round(p_back(curve, horizon, t), 3), 'band': None, 'bench': None}
    if sample:
        band = {str(d): _edges([p_back(c, t + d, t) for c in sample]) for d in CHECKPOINTS}
        band['deadline'] = _edges([p_back(c, deadline, t) for c in sample])
        view['band'] = {k: [round(lo, 3), round(hi, 3)] for k, (lo, hi) in band.items()}
    if after is None or r is None:
        return view
    bench = _bench(curve, after, r, g, horizon, t, onset)
    if sample:
        days = [pivot_day(c, after, r, g, horizon, start=t) for c in sample]
        lo, hi = _edges([horizon + 1 if d is None else d for d in days])
        bench['range'] = [None if d > horizon else (onset + timedelta(days=d)).isoformat() for d in (lo, hi)]
        bench['held_to_end_share'] = round(sum(d is None for d in days) / len(days), 3)
        low = pivot_day(envelope(sample, t, horizon), after, r, g, horizon, start=t)
        bench['conservative'] = (onset + timedelta(days=low)).isoformat() if low is not None else None
        bench['conservative_kind'] = _verdict(low, t)
    view['bench'] = bench
    return view


def _disagree(a, b):
    """protocol-v1.1: bench verdicts differ in kind, or both pivot on dates more than DISAGREE_DAYS apart."""
    if not a or not b:
        return False
    if a['kind'] != b['kind']:
        return True
    return a['kind'] == 'pivot on' and abs(a['pivot_day'] - b['pivot_day']) > DISAGREE_DAYS


def _case_rows(cases, weights, limit=8):
    keep = ('display', 'season', 'mode', 'mechanism', 'days', 'team_games_missed', 'returned', 'moved', 'initiator',
            'age', 'salary_tier', 'team_motivation', 'injured_at_request')
    rows = sorted(zip(cases, weights), key=lambda cw: (-cw[1], cw[0]['display']))[:limit]
    return [{**{k: c.get(k) for k in keep}, 'weight': w} for c, w in rows]


# ---- limbo-sensitivity-v1: does the verdict depend on the hand-set kernel? ---------------------
# research/limbo/protocol-sensitivity-v1.json, written before any other kernel was run. Descriptive and display
# only: it reports how the verdict moves across the grid and never picks or changes a weight.

SENSITIVITY_VERSION = 'limbo-sensitivity-v1'
GRID = (('initiator', (('0.1', 0.1), ('0.3', 0.3), ('1.0', 1.0))),
        ('age', (('off', (1.0, 1.0, 1.0)), ('as-is', AGE_FACTOR), ('strict', (1.0, 0.5, 0.25)))),
        ('salary', (('off', (1.0, 1.0, 1.0)), ('as-is', SALARY_FACTOR), ('strict', (1.0, 0.6, 0.36)))),
        ('motivation', (('1.0', 1.0), ('0.8', 0.8), ('0.5', 0.5))),
        ('injury', (('1.0', 1.0), ('0.8', 0.8), ('0.5', 0.5))),
        ('era', (('1.0', 1.0), ('0.75', 0.75), ('0.5', 0.5))))
AS_IS = {'initiator': '0.1', 'age': 'as-is', 'salary': 'as-is', 'motivation': '0.8', 'injury': '0.8', 'era': '0.75'}
FACTOR_NAMES = {'initiator': 'initiator', 'age': 'age', 'salary': 'salary', 'motivation': 'team motivation',
                'injury': 'injury', 'era': 'pre-2019'}


def kernel_for(setting):
    """One grid setting as a kernel; an unconfirmed feature takes halfway to that setting's worst mismatch."""
    k = {name: dict(levels)[setting[name]] for name, levels in GRID}
    worst = {name: min(v) if isinstance(v, tuple) else v for name, v in k.items()}
    return {**k, 'unconfirmed': {name: (1 + worst[name]) / 2 for name in ('age', 'salary', 'motivation', 'injury')}}


def _setting(cases, live, kernel, t, onset, horizon, after, r, g):
    curve = fit_curve([(c['days'], c['horizon']) for c in cases], [weight(c, live, kernel) for c in cases])
    deadline = (NBA_DEADLINE - onset).days
    row = {'effective_n': curve['effective_n'],
           'p_back': {**{str(d): round(p_back(curve, t + d, t), 3) for d in (14, 30, 60)},
                      'deadline': round(p_back(curve, deadline, t), 3)},
           'ir': None, 'bench': None}
    if after is None or r is None:
        return row
    held = sum(p_back(curve, d, t) for d in range(t, horizon + 1)) * after * g
    row['ir'] = 'hold' if held >= 0.0 else 'pivot now'     # C = 0 in an IR slot nobody needs
    b = _bench(curve, after, r, g, horizon, t, onset)
    row['bench'] = {k: b[k] for k in ('kind', 'verdict', 'pivot', 'pivot_day')}
    return row


def sensitivity(cases, live, t, onset, horizon, after, r, g, slot):
    """Every grid setting's P(back), effective n and verdicts, with shares and each factor's influence."""
    names = [name for name, _ in GRID]
    labels = [[label for label, _ in levels] for _, levels in GRID]
    rows = []
    for combo in _product(labels):
        setting = dict(zip(names, combo))
        rows.append({'setting': setting, **_setting(cases, live, kernel_for(setting), t, onset, horizon, after, r, g)})
    by = {tuple(row['setting'].values()): row for row in rows}
    base = by[tuple(AS_IS[n] for n in names)]
    n = len(rows)
    summary = {'settings': n, 'as_is': {k: base[k] for k in ('effective_n', 'p_back', 'ir', 'bench')},
               'effective_n': [min(x['effective_n'] for x in rows), max(x['effective_n'] for x in rows)],
               'p_back': {k: [min(x['p_back'][k] for x in rows), max(x['p_back'][k] for x in rows)]
                          for k in base['p_back']}}
    if base['bench'] is None:
        return {'version': SENSITIVITY_VERSION, 'rows': rows, 'summary': {**summary, 'line': None}}
    kinds = ('pivot now', 'pivot on', 'hold')
    summary['bench_shares'] = {k: round(sum(x['bench']['kind'] == k for x in rows) / n, 3) for k in kinds}
    summary['ir_shares'] = {'hold': round(sum(x['ir'] == 'hold' for x in rows) / n, 3)}
    agree = [not _disagree(x['bench'], base['bench']) for x in rows]
    summary['agree_with_as_is'] = round(sum(agree) / n, 3)
    summary['agree_count'] = sum(agree)
    summary['ir_flips'] = [x['setting'] for x in rows if x['ir'] != 'hold']
    day = lambda x: horizon + 1 if x['bench']['pivot_day'] is None else x['bench']['pivot_day']
    dates = sorted(x['bench']['pivot'] for x in rows if x['bench']['pivot'])
    summary['pivot_dates'] = [dates[0], dates[-1]] if dates else None
    summary['held_to_end'] = sum(x['bench']['pivot'] is None for x in rows)
    summary['pivot_moved'] = [{'setting': x['setting'], 'bench': x['bench']['verdict']} for x in rows
                              if day(x) != day(base)]
    influence = {}
    for i, name in enumerate(names):
        slices = {}
        for x in rows:
            slices.setdefault(tuple(v for j, v in enumerate(x['setting'].values()) if j != i), []).append(x)
        pivot_ranges = [max(map(day, s)) - min(map(day, s)) for s in slices.values()]
        p30_ranges = [max(x['p_back']['30'] for x in s) - min(x['p_back']['30'] for x in s) for s in slices.values()]
        one = []
        for label in labels[i]:
            x = by[tuple(label if n_ == name else AS_IS[n_] for n_ in names)]
            one.append({'level': label, 'bench': x['bench']['verdict'], 'pivot_day': x['bench']['pivot_day'],
                        'p30': x['p_back']['30'], 'effective_n': x['effective_n']})
        influence[name] = {'pivot_days_mean_range': round(sum(pivot_ranges) / len(pivot_ranges), 2),
                           'pivot_days_max_range': max(pivot_ranges),
                           'p30_mean_range': round(sum(p30_ranges) / len(p30_ranges), 3), 'one_at_a_time': one}
    summary['influence'] = influence
    # The pivot's most influential factor must lead outright; a tie (one odd corner moves with every factor) names none.
    ranked = sorted(names, key=lambda k: -influence[k]['pivot_days_mean_range'])
    top, second = (influence[k]['pivot_days_mean_range'] for k in ranked[:2])
    summary['pivot_most'] = ranked[0] if top > second else None
    summary['p30_most'] = max(names, key=lambda k: influence[k]['p30_mean_range'])
    summary['line'] = sensitivity_line(summary, slot)
    return {'version': SENSITIVITY_VERSION, 'rows': rows, 'summary': summary}


def _product(lists):
    out = [()]
    for options in lists:
        out = [prefix + (o,) for prefix in out for o in options]
    return out


def sensitivity_line(s, slot):
    """One compact line: how often the verdict survives the grid and what moves it most."""
    n, base = s['settings'], s['as_is']['bench']
    if slot == 'ir':
        held = 'all' if not s['ir_flips'] else f"{n - len(s['ir_flips'])} of"
        head = f"IR hold in {held} {n} weightings; bench {base['kind']} in {s['agree_count']}"
    else:
        head = f"bench {base['kind']} in {s['agree_count']} of {n} weightings"
    lo, hi = s['p_back']['30']
    p30 = f"P(back in 30d) {lo:.0%}–{hi:.0%}, most with {FACTOR_NAMES[s['p30_most']]}"
    moved = s['pivot_moved']
    if not moved:
        return f"{head}; no weighting moves the pivot date; {p30}"
    if s['pivot_most']:
        top = s['influence'][s['pivot_most']]
        return (f"{head}; the pivot date moves most with {FACTOR_NAMES[s['pivot_most']]} "
                f"(up to {top['pivot_days_max_range']} days); {p30}")
    return f"{head}; the pivot moves in {len(moved)} (latest {s['pivot_dates'][1][5:]}), no single factor leads; {p30}"


TRAITS = (('initiator', 'initiator'), ('age', 'age'), ('salary', 'salary_tier'), ('motivation', 'team_motivation'),
          ('injury', 'injured_at_request'), ('era', 'season'))


def _season(s):
    return f"{s - 1}-{str(s)[2:]}"


def _exclusion(c):
    if c['mode'] == 'playing':
        return 'kept playing while asking: no sitting spell to time'
    if c.get('initiator') not in ('player', 'team'):
        return 'initiator unconfirmed'
    return 'dates unconfirmed: ' + ', '.join(c.get('unconfirmed') or ['not box-verified'])


def comparison(model, live, kernel=KERNEL, llm=None):
    """The live player against every model case, trait by trait: a match, or the case's value and its factor.

    With llm (limbo-llm-weights-v1), each curve case also carries its rubric weight, mean scores and rationale.
    """
    rows, excluded = [], []
    by_case = {}
    if llm:
        anon, named = llm['anon'], llm.get('named')
        for i, c in enumerate(curve_cases(model)):
            by_case[case_id(c)] = {'llm_weight': anon['weights'][i], 'llm_scores': anon['scores'][i],
                                   'llm_rationale': anon['rationale'][i],
                                   'llm_named_weight': named['weights'][i] if named else None}
    for c in model['cases']:
        if not c.get('in_curve'):
            excluded.append({'case': f"{c['display']} {_season(c['season'])}", 'mode': c['mode'], 'why': _exclusion(c)})
            continue
        cells = {}
        for (feat, f, status), (_, field) in zip(factors(c, live, kernel), TRAITS):
            value = f"{str(c['season'] - 1)[2:]}-{str(c['season'])[2:]}" if feat == 'era' else c.get(field)
            cells[feat] = {'value': value, 'factor': f, 'status': status,
                           'text': '✓' if status == 'match' else f"{'?' if value is None else value} ×{f:g}"}
        rows.append({'case': f"{c['display']} {_season(c['season'])}", 'cells': cells, 'weight': weight(c, live, kernel),
                     'days': c['days'], 'team_games_missed': c['team_games_missed'],
                     'outcome': (f"back in {c['days']}d ({c['team_games_missed']} games)" if c['days'] is not None
                                 else f"not back ({c['team_games_missed']} games)"), 'moved': c.get('moved'),
                     **by_case.get(case_id(c), {})})
    rows.sort(key=lambda x: (-x['weight'], x['case']))
    return {'live': {feat: live.get(field) for feat, field in TRAITS if feat != 'era'}, 'rows': rows,
            'excluded': excluded}


# ---- limbo-llm-weights-v1: rubric similarity scored by a model, read here by SQL -----------------
# research/limbo/rubric-v1.md fixes the rubric and the formula before any call. `limbo_llm.py` (CLI only) makes
# the calls and saves the scores; this module only builds the leak-free situations, hashes them and reads the
# saved rows, so the server never reaches a model. The hand kernel stays the default verdict.

LLM_VERSION = 'limbo-llm-weights-v1'
RUBRIC_VERSION = 'rubric-v1'
SITUATIONS_PATH = Path(__file__).with_name('limbo_situations.json')
DIMS = ('initiator', 'leverage', 'team_incentive', 'role', 'injury', 'age_stage', 'era')
DIM_WEIGHTS = {'leverage': 2, 'team_incentive': 2, 'role': 1, 'injury': 1, 'age_stage': 1, 'era': 1}
WEIGHT_FLOOR = 0.01
UNSTABLE_RHO, UNSTABLE_MAD = 0.6, 0.15     # rubric-v1: runs agreeing worse than this mark the curve unstable
PASSES = ('anon', 'named')
RUNS = (1, 2)
MOTIVATION_TEXT = {'contender': 'a contender (won at least 60% of its games)',
                   'rebuilding': 'a rebuilding team (won at most 40% of its games)',
                   'neutral': 'a middling team (between 40% and 60% wins)', None: 'team record unknown'}
INJURY_TEXT = {'none': 'no injury', 'real': 'a real injury with games missed for it',
               'listed': 'an injury listing reported as cover for the dispute', None: 'unconfirmed'}


def llm_weight(scores):
    """rubric-v1: (initiator/10)^2 x the weighted mean of the other six scores / 10, floored at 0.01."""
    rest = sum(a * scores[d] / 10 for d, a in DIM_WEIGHTS.items()) / sum(DIM_WEIGHTS.values())
    return round(max(WEIGHT_FLOOR, (scores['initiator'] / 10) ** 2 * rest), 4)


def cba(season):
    """The collective bargaining agreement in force for a season (end year)."""
    if season >= 2024:
        return '2023 CBA: first and second apron limits on salary matching; Player Participation Policy'
    if season >= 2018:
        return '2017 CBA'
    if season >= 2012:
        return '2011 CBA'
    return '2005 CBA' if season >= 2006 else '1999 CBA'


def season_of(day):
    return day.year + 1 if day.month >= 8 else day.year


def load_situations():
    return json.loads(SITUATIONS_PATH.read_text()) if SITUATIONS_PATH.exists() else None


def case_id(c):
    return f"{c['display']} {c['season']}"


def situation(c, snap, season, named, name=None, team=None, status=None):
    """One situation as of the request, never its outcome. Anonymized drops the name, team and season."""
    out = {'initiator': f"{c.get('initiator')}-initiated", 'how': snap['intensity'], 'age': c.get('age'),
           'contract': f"{snap['contract']}; {snap['contract_years_left']} season(s) left including this one; "
                       f"{snap['movability']}",
           'salary': f"{c.get('salary_tier') or 'unknown'} share of the salary cap",
           'team': MOTIVATION_TEXT.get(c.get('team_motivation'), MOTIVATION_TEXT[None]),
           'friction': snap['friction'], 'injury_at_request': INJURY_TEXT.get(c.get('injured_at_request'), 'unconfirmed'),
           'rules': cba(season)}
    if status:
        out['status'] = status
    if named:
        out = {'player': name, 'team_name': team, 'season': f"{season - 1}-{str(season)[2:]}", **out}
    return out


def snapshot_hash(target, case, pass_):
    """Cache key part: the rubric version, the pass and both situations as sent."""
    text = json.dumps([RUBRIC_VERSION, pass_, target, case], sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def target_situation(live, snap, today, pass_, status=None, team=None):
    team = team or snap['team']
    return situation(live, snap, season_of(today), pass_ == 'named', live.get('name'), team, status)


def case_situation(c, snaps, pass_):
    return situation(c, snaps['cases'][case_id(c)], c['season'], pass_ == 'named', c['display'],
                     snaps['cases'][case_id(c)]['team'])


def case_as_target(c, snaps, pass_):
    """A curve case as the walk-forward's target, situated at its own request."""
    return case_situation(c, snaps, pass_)


def _ranks(xs):
    order = sorted(range(len(xs)), key=lambda i: xs[i])
    r = [0.0] * len(xs)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and xs[order[j + 1]] == xs[order[i]]:
            j += 1
        for k in range(i, j + 1):
            r[order[k]] = (i + j) / 2
        i = j + 1
    return r


def spearman(a, b):
    """Spearman's rho with average ranks for ties; None when either side is constant or too short."""
    if len(a) < 3:
        return None
    ra, rb = _ranks(a), _ranks(b)
    ma, mb = sum(ra) / len(ra), sum(rb) / len(rb)
    cov = sum((x - ma) * (y - mb) for x, y in zip(ra, rb))
    va, vb = sum((x - ma) ** 2 for x in ra), sum((y - mb) ** 2 for y in rb)
    return None if not va or not vb else round(cov / math.sqrt(va * vb), 3)


def agreement(a, b):
    rho = spearman(a, b)
    mad = round(sum(abs(x - y) for x, y in zip(a, b)) / len(a), 3) if a else None
    return {'spearman': rho, 'mean_abs_diff': mad,
            'unstable': rho is None or rho < UNSTABLE_RHO or (mad is not None and mad > UNSTABLE_MAD)}


def saved_scores(db, target_key, pairs):
    """Saved rows for (case id, pass, run, snapshot hash) keys; {key: row}. Missing table: {}."""
    if 'limbo_llm_scores' not in _tables(db):
        return {}
    rows = db.execute('SELECT case_id,pass,run,snapshot_hash,scores,rationale,weight,model FROM limbo_llm_scores '
                      'WHERE target_key=? AND rubric_version=?', (target_key, RUBRIC_VERSION)).fetchall()
    have = {(r[0], r[1], r[2], r[3]): {'scores': json.loads(r[4]), 'rationale': r[5], 'weight': r[6], 'model': r[7]}
            for r in rows}
    return {k: have[k] for k in pairs if k in have}


def llm_weights(db, target_key, target_by_pass, cases, snaps):
    """Both passes' saved weights for every curve case, or None until the anonymized pass is complete.

    Returns per pass the per-run weights, the mean weight per case (the curve's weights) and the run agreement,
    plus the named-vs-anonymized agreement on the means (named is a check only).
    """
    keys, out = [], {}
    for pass_ in PASSES:
        for c in cases:
            h = snapshot_hash(target_by_pass[pass_], case_situation(c, snaps, pass_), pass_)
            keys += [(case_id(c), pass_, run, h) for run in RUNS]
    saved = saved_scores(db, target_key, keys)
    for pass_ in PASSES:
        runs = {}
        for run in RUNS:
            got = [saved.get(k) for k in keys if k[1] == pass_ and k[2] == run]
            if all(got):
                runs[run] = got
        if not runs:
            continue
        mean = [round(sum(r[i]['weight'] for r in runs.values()) / len(runs), 4) for i in range(len(cases))]
        rows = list(runs.values())
        out[pass_] = {'runs': {run: [r['weight'] for r in got] for run, got in runs.items()}, 'weights': mean,
                      'agreement': agreement(*[[r['weight'] for r in got] for got in rows]) if len(rows) == 2 else None,
                      'scores': [{d: round(sum(r[i]['scores'][d] for r in rows) / len(rows), 1) for d in DIMS}
                                 for i in range(len(cases))],
                      'rationale': [rows[0][i]['rationale'] for i in range(len(cases))],
                      'model': sorted({r[i]['model'] for r in rows for i in range(len(cases))})}
    if 'anon' not in out:
        return None
    if 'named' in out:
        out['named_vs_anon'] = agreement(out['anon']['weights'], out['named']['weights'])
    out['unstable'] = out['anon']['agreement'] is None or out['anon']['agreement']['unstable']
    return out


def _latest_team(db, pid):
    if 'limbo_events' not in _tables(db):
        return None
    row = db.execute("SELECT payload FROM limbo_events WHERE player_id=? AND kind='team_change' ORDER BY seq DESC "
                     "LIMIT 1", (pid,)).fetchone()
    return (json.loads(row[0]).get('to_abbrev') if row else None)


def live_targets(db, record, news, model, snaps, today):
    """The live player's target situation per pass, from his profile, news-watch's class and his newest team."""
    live = profile(model, record['name'], today)
    snap = (snaps or {}).get('live', {}).get(record['name'])
    if live is None or snap is None:
        return None
    status = ((news or {}).get('status_class') or ((record.get('news') or {}).get('status_class')) or '').replace('_', ' ')
    team = _latest_team(db, record['id'])
    return {pass_: target_situation({**live, 'name': record['name']}, snap, today, pass_, status or None, team)
            for pass_ in PASSES}


_MEMO = {}


def assess(record, news, hold_list, model, today, llm=None):
    """One limbo record: curves, H against C for IR and bench, verdicts and similar cases.

    llm: limbo-llm-weights-v1's saved weights (`llm_weights`) for a third, display-only curve.
    """
    cat = category(record, news)
    if cat is None or cat not in model['curves']:
        return None
    onset = date.fromisoformat(record['onset']) if record.get('onset') else (
        date.fromisoformat(record['last_played']) + timedelta(days=1) if record.get('last_played') else today)
    t = max(0, (today - onset).days)
    horizon = (SEASON_END - onset).days
    players = {p['id']: p for p in (hold_list or {}).get('players', [])}
    value = (players.get(record['id']) or {}).get('value')
    r = ((hold_list or {}).get('replacement') or {}).get('level')
    m = 1.0 if cat == 'sitting' else model['m']
    g = model['g']
    after = round(value * m, 2) if value is not None else None
    key = (record['id'], record['name'], cat, onset, today, after, r, id(model),
           tuple(llm['anon']['weights']) if llm else None, json.dumps(llm, sort_keys=True) if llm else None)
    if key in _MEMO:
        return _MEMO[key]
    slot = 'ir' if ((record.get('espn') or {}).get('status') or '').lower() == 'out' else 'bench'
    out = {'id': record['id'], 'name': record['name'], 'category': cat, 'onset': onset.isoformat(), 'days_in_limbo': t,
           'value': value, 'value_after': after, 'replacement': r, 'games_per_day': g, 'slot': slot,
           'season_end': SEASON_END.isoformat(), 'nba_deadline': NBA_DEADLINE.isoformat(),
           'espn_status': (record.get('espn') or {}).get('status'), 'version': VERSION}
    pooled = model['curves'][cat]
    cases = curve_cases(model) if cat == 'sitting' else []
    live = profile(model, record['name'], today) if cases else None
    if cases:
        live = live or {'initiator': 'player'}   # a trade request with no sourced profile: initiator only
        v1 = [c for c in cases if c.get('v1')]
        curves = {'pooled': _curve_view(pooled, draws(v1), t, onset, horizon, after, r, g)}
        weights = [weight(c, live) for c in cases]
        lead_curve = fit_curve([(c['days'], c['horizon']) for c in cases], weights)
        curves['similar'] = _curve_view(lead_curve, draws(cases, weights), t, onset, horizon, after, r, g)
        other = live.get('injured_alternative')
        alternative = None
        if other:
            alt_weights = [weight(c, {**live, 'injured_at_request': other}) for c in cases]
            alt = fit_curve([(c['days'], c['horizon']) for c in cases], alt_weights)
            alternative = {'injured_at_request': other,
                           **_curve_view(alt, draws(cases, alt_weights), t, onset, horizon, after, r, g)}
        sweep = sensitivity(cases, live, t, onset, horizon, after, r, g, slot)['summary']
        if llm:
            w_llm = llm['anon']['weights']
            llm_curve = fit_curve([(c['days'], c['horizon']) for c in cases], w_llm)
            curves['llm'] = {**_curve_view(llm_curve, draws(cases, w_llm), t, onset, horizon, after, r, g),
                             'unstable': llm['unstable'], 'agreement': llm['anon']['agreement'],
                             'named_vs_anon': llm.get('named_vs_anon'), 'model': llm['anon']['model']}
            if curves['llm']['bench'] and sweep.get('as_is', {}).get('bench'):
                b = curves['llm']['bench']
                sweep['llm'] = {'bench': b['verdict'], 'kind': b['kind'], 'ir': 'hold',
                                'flips': _disagree(b, sweep['as_is']['bench']), 'unstable': llm['unstable']}
                sweep['line'] += (f"; LLM rubric weights: {b['verdict']}"
                                  f"{' (flips it)' if sweep['llm']['flips'] else ', same verdict'}"
                                  f"{', unstable' if llm['unstable'] else ''}")
        out.update({'version': VERSION_SIMILAR, 'primary': 'similar', 'curves': curves, 'alternative': alternative,
                    'profile': {k: live.get(k) for k in ('initiator', 'age', 'salary_tier', 'team_motivation',
                                                         'injured_at_request', 'injured_alternative')},
                    'cases': _case_rows(cases, weights), 'sensitivity': sweep,
                    'comparison': comparison(model, live, llm=llm)})
    else:
        lead_curve = pooled
        curves = {'pooled': _curve_view(pooled, None, t, onset, horizon, after, r, g)}
        out.update({'primary': 'pooled', 'curves': curves, 'alternative': None, 'profile': None,
                    'cases': similar(model['cases'], cat, onset)})
    lead = curves[out['primary']]
    out['curve'] = lead
    out['bench'] = lead['bench']
    if after is None or r is None:
        out.update({'ir': {'verdict': 'hold', 'why': 'IR slot: no spot cost'}, 'verdict': 'unknown', 'disagree': False,
                    'verdict_text': 'unknown: no value or replacement saved'})
    else:
        expected = sum(p_back(lead_curve, d, t) for d in range(t, horizon + 1)) * after * g
        out['ir'] = {'verdict': 'hold', 'H': round(expected, 1), 'C': 0.0,
                     'why': 'IR slot nobody needs: C = 0, so H >= C on every curve and draw; the bench verdict '
                            'applies the day he leaves IR or IR is needed'}
        out['disagree'] = _disagree(curves.get('similar', {}).get('bench'), curves['pooled']['bench'])
        out['verdict'] = 'hold' if slot == 'ir' else lead['bench']['verdict']
        out['verdict_text'] = verdict_text(out)
    _MEMO.clear() if len(_MEMO) > 64 else None
    _MEMO[key] = out
    return out


def _bench_line(b):
    if not b:
        return 'unknown'
    line = b['verdict']
    if b.get('range'):
        lo, hi = (x or 'never' for x in b['range'])
        line += f' (range {lo} to {hi}'
        if b.get('conservative') != b['pivot']:
            line += f"; at the band's low edge {b['conservative'] or 'hold'}"
        line += ')'
    return line


def verdict_text(p):
    """One plain paragraph: the slot verdict, the bench pivot with its range, and every disagreement."""
    curves, primary = p['curves'], p['primary']
    bench = curves[primary]['bench']
    name = 'similar cases' if primary == 'similar' else 'pooled cases'
    parts = []
    if p['slot'] == 'ir':
        parts.append('Hold while in IR: the spot costs nothing.')
        parts.append(f'If he must leave IR ({name}): {_bench_line(bench)}.')
    else:
        parts.append(f'On the bench ({name}): {_bench_line(bench)}.')
    if primary == 'similar':
        pooled = curves['pooled']['bench']
        if p['disagree']:
            parts.append(f'The pooled v1 curve disagrees: {_bench_line(pooled)}.')
        else:
            parts.append(f'The pooled v1 curve agrees: {pooled["verdict"]}.')
    alt = p.get('alternative')
    if alt and alt.get('bench'):
        assumed = (p.get('profile') or {}).get('injured_at_request')
        parts.append(f"Assumes the injury listing is {INJURY_WORDS.get(assumed, assumed)}; if it is "
                     f"{INJURY_WORDS.get(alt['injured_at_request'], alt['injured_at_request'])}: {_bench_line(alt['bench'])}.")
    if p['slot'] == 'ir' and (p.get('profile') or {}).get('injured_at_request') == 'listed':
        parts.append('If the listing clears he is IR-ineligible and the bench verdict applies.')
    llm = curves.get('llm')
    if llm and llm.get('bench') and primary == 'similar':
        shaky = ' (unstable between runs)' if llm.get('unstable') else ''
        if _disagree(llm['bench'], bench):
            parts.append(f'LLM rubric weights{shaky} disagree with the hand kernel: {_bench_line(llm["bench"])}; '
                         'the hand kernel stays the verdict.')
        else:
            parts.append(f'LLM rubric weights{shaky} agree: {llm["bench"]["verdict"]}.')
    return ' '.join(parts)


def report(store, now=None):
    now = now or datetime.now(timezone.utc)
    db = store.db
    model = load_model()
    result = {'version': VERSION, 'status': 'unproven, display only', 'read_only': True, 'players': [],
              'model': None}
    if model is None:
        return result
    result['model'] = {'fit_seasons': model.get('fit_seasons'), 'g': model['g'], 'm': model['m'],
                       'curves': {k: curve_summary(v) for k, v in model['curves'].items()}}
    today = now.astimezone(PACIFIC).date()
    hold_list = _hold_list(db)
    snaps = load_situations()
    for rec in _absence_records(db, now):
        if rec.get('role') != 'ours':
            continue
        news = _news(db, rec['id'])
        llm = None
        if snaps and category(rec, news) == 'sitting':
            targets = live_targets(db, rec, news, model, snaps, today)
            if targets:
                llm = llm_weights(db, f"player:{rec['id']}", targets, curve_cases(model), snaps)
        row = assess(rec, news, hold_list, model, today, llm)
        if row:
            result['players'].append(row)
    return result


def display(store, now=None):
    """Player id -> the compact view for the player sheet and Plan."""
    shown = {}
    for p in report(store, now)['players']:
        shown[p['id']] = {k: p.get(k) for k in ('name', 'version', 'category', 'onset', 'days_in_limbo', 'verdict',
                                                'verdict_text', 'disagree', 'slot', 'ir', 'bench', 'value',
                                                'value_after', 'replacement', 'curve', 'curves', 'primary',
                                                'alternative', 'profile', 'sensitivity',
                                                'comparison')}
        shown[p['id']]['cases'] = [{k: c.get(k) for k in ('display', 'season', 'mode', 'mechanism', 'days',
                                                           'team_games_missed', 'returned', 'moved', 'initiator',
                                                           'weight')}
                                   for c in p['cases']]
    return shown


def _case_line(c):
    weight = f"w {c['weight']:.2f} · " if c.get('weight') is not None else ''
    if c['mode'] == 'playing':
        return (f"  {weight}{c['display']} {c['season']-1}-{str(c['season'])[2:]}: played {c.get('played_while_asking')} of "
                f"{c.get('team_games_while_asking')} while asking; {c['moved']}")
    out = f"back after {c['days']} days ({c['team_games_missed']} games)" if c.get('days') is not None else \
        f"not back that season ({c['team_games_missed']} games)"
    who = f" [{c['initiator']}-initiated]" if c.get('initiator') else ''
    return f"  {weight}{c['display']} {c['season']-1}-{str(c['season'])[2:]}{who}: {c['mechanism']}; {out}; {c['moved']}"


def _pct(p):
    return f'{p:.0%}'


def _curve_lines(label, c):
    band = c.get('band') or {}
    cells = []
    for d in CHECKPOINTS[1:]:
        lo_hi = band.get(str(d))
        cells.append(f"{d}d {_pct(c['from_today'][str(d)])}" + (f" [{_pct(lo_hi[0])}-{_pct(lo_hi[1])}]" if lo_hi else ''))
    dl = band.get('deadline')
    cells.append(f"deadline {_pct(c['by_deadline'])}" + (f" [{_pct(dl[0])}-{_pct(dl[1])}]" if dl else ''))
    lines = [f"  {label} (n {c['n']}, effective n {c['effective_n']}): " + ', '.join(cells)]
    if c.get('bench'):
        lines.append(f"    bench: H {c['bench']['H']} vs C {c['bench']['C']} -> {_bench_line(c['bench'])}")
    return lines


def text(result):
    if result['model'] is None:
        return 'limbo: no frozen model (run scripts/limbo_study.py).'
    if not result['players']:
        return 'limbo: nobody on our roster is in limbo (absence-v1 and news-watch).'
    lines = ['limbo-v1.1 (unproven, display only; bands are 95% case bootstraps)']
    for p in result['players']:
        lines.append(f"{p['name']}: {p['category']} since {p['onset']} ({p['days_in_limbo']} days), "
                     f"slot {p['slot']} -> {p['verdict']}")
        prof = p.get('profile')
        if prof:
            lines.append('  profile: ' + ', '.join(f'{k} {v}' for k, v in prof.items() if v is not None))
        if p.get('value') is not None:
            lines.append(f"  value {p['value']}/g (after return {p['value_after']}), replacement {p['replacement']}/g")
        for key, label in (('similar', 'similar cases'), ('pooled', 'pooled v1'), ('llm', 'LLM rubric weights')):
            if key in p['curves']:
                lines += _curve_lines(label, p['curves'][key])
        llm = p['curves'].get('llm')
        if llm:
            a, nv = llm.get('agreement') or {}, llm.get('named_vs_anon') or {}
            lines.append(f"    {LLM_VERSION}{' UNSTABLE' if llm['unstable'] else ''}: runs rho {a.get('spearman')}, "
                         f"mean |diff| {a.get('mean_abs_diff')}; named vs anonymized rho {nv.get('spearman')}, "
                         f"mean |diff| {nv.get('mean_abs_diff')}; display only, the hand kernel is the verdict")
        if p.get('alternative'):
            lines += _curve_lines(f"similar if the injury is {p['alternative']['injured_at_request']}", p['alternative'])
        lines.append('  ' + p.get('verdict_text', p['verdict']))
        lines.append('  cases by weight:' if p.get('primary') == 'similar' else '  similar cases:')
        lines += [_case_line(x) for x in p['cases']]
    return '\n'.join(lines)


def sensitivity_text(result):
    """`courtside limbo --sensitivity`: the grid summary per player, one-at-a-time sweeps from the as-is kernel."""
    rows = [p for p in result['players'] if p.get('sensitivity')]
    if not rows:
        return text(result) if not result['players'] else 'limbo: no trade-request player to sweep (similar cases only).'
    lines = [f'{SENSITIVITY_VERSION} (unproven, display only; descriptive, changes no weight)']
    for p in rows:
        s = p['sensitivity']
        lines.append(f"{p['name']}: {s['line'] or 'unknown: no value or replacement saved'}")
        lines.append('  grid: ' + '; '.join(f"{FACTOR_NAMES[n]} {'/'.join(l for l, _ in levels)}" for n, levels in GRID)
                     + f" ({s['settings']} settings)")
        pb = s['p_back']
        lines.append('  P(back) range: ' + ', '.join(f"{k}{'d' if k.isdigit() else ''} {_pct(v[0])}–{_pct(v[1])}"
                                                      for k, v in pb.items())
                     + f"; effective n {s['effective_n'][0]}–{s['effective_n'][1]}")
        if 'bench_shares' not in s:
            continue
        lines.append('  bench verdicts: ' + ', '.join(f'{k} {v:.1%}' for k, v in s['bench_shares'].items())
                     + f"; IR hold {s['ir_shares']['hold']:.1%}; IR flips {len(s['ir_flips'])}")
        for m in s['pivot_moved']:
            lines.append(f"  pivot moves: {m['bench']} at " + ', '.join(f'{k} {v}' for k, v in m['setting'].items()))
        lines.append('  one at a time from as-is (level: bench, P(back 30d), effective n); mean range over the grid:')
        for name, inf in s['influence'].items():
            cells = ', '.join(f"{o['level']}: {o['bench']}, {_pct(o['p30'])}, {o['effective_n']}" for o in inf['one_at_a_time'])
            lines.append(f"    {FACTOR_NAMES[name]:<15} {cells} | pivot ±{inf['pivot_days_mean_range']}d, "
                         f"30d ±{inf['p30_mean_range']:.1%}")
    return '\n'.join(lines)


def compare_text(result):
    """`courtside limbo --compare`: the live player against every model case, trait by trait, by weight."""
    rows = [p for p in result['players'] if p.get('comparison')]
    if not rows:
        return text(result) if not result['players'] else 'limbo: no trade-request player to compare.'
    lines = ['limbo-v1.1 case comparison (✓ match, else the case value × the factor; unproven, display only)']
    heads = ('initiator', 'age', 'salary', 'team', 'injury', 'era')
    for p in rows:
        c = p['comparison']
        lines.append(f"{p['name']}: " + ', '.join(f'{k} {v}' for k, v in c['live'].items()))
        llm = any('llm_weight' in r for r in c['rows'])
        lines.append(f"  {'case':<26}" + ''.join(f'{h:<16}' for h in heads) + f"{'weight':<8}"
                     + ('llm     ' if llm else '') + 'outcome')
        for r in c['rows']:
            lines.append(f"  {r['case']:<26}" + ''.join(f"{x['text']:<16}" for x in r['cells'].values())
                         + f"{r['weight']:<8.3f}" + (f"{r.get('llm_weight', 0):<8.3f}" if llm else '')
                         + f"{r['outcome']}; {r['moved']}")
            if llm and r.get('llm_rationale'):
                sc = r['llm_scores']
                lines.append(f"  {'':<26}rubric " + ' '.join(f"{d} {sc[d]:g}" for d in DIMS) + f": {r['llm_rationale']}")
        lines.append('  outside the curve:')
        lines += [f"    {x['case']}: {x['why']}" for x in c['excluded']]
    return '\n'.join(lines)
