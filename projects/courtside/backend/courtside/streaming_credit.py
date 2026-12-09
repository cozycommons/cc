"""streaming-credit-v1: the starts each manager fills by streaming, for matchup v2.2.

Owner, 2026-11-14: "the likelihood to stream is an important aspect so make sure we are properly
accounting". Matchup v2 freezes today's roster, so the team with more open starts later in the week
looked weaker than it ends up (matchup-moments-v1: about half of the early-week overconfidence).

Unit: an **open start** is a starting slot on a future day of the matchup that the roster frozen on
day i cannot fill with a player whose play probability is at least OPEN_P (the shared legal-slot
matcher). It is **filled** when, on that day, a player who was not on the frozen roster starts there.
A manager's propensity q is the share of open starts filled, pooled over every freeze day i and later
day d of a matchup in which the team still had adds left, each (team, day d) weighted to count once.
Managers are shrunk toward the league by empirical Bayes (beta-binomial method of moments); a thin
league is shrunk toward PRIOR_Q. Both teams in a matchup use the same model: ours is not our plan.

Budget: each credited start costs 1 / fills_per_add adds, where fills_per_add is the league's credited
starts per add actually used (adds also buy upgrades, and a streamer can fill several days).
Points: the replacement-level free agent with a game that day, the mean of the best REPLACEMENT_TOP
free agents by corrected projection (FA bias, then the capture's shrink), playing at the ACTIVE next-
game rate. The simulation draws fills per trial, so streaming adds variance as well as points.

Reach: matchup v2.2 (headline, league pairings and lead guard). Nothing else reads it. The live fit
reads saved season_replays rosters and lineup_days by SQL; no ESPN reads.
"""
from __future__ import annotations

import json
import math
from collections import defaultdict
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from espn.lineup import STARTING_SLOT_IDS, _match_scheduled, _starting_instances

VERSION = 'streaming-credit-v1'
PACIFIC = ZoneInfo('America/Los_Angeles')
OPEN_P = .5            # a selected player at or above this play probability holds his start
CAP = 7                # matchup add cap for a normal week
REPLACEMENT_TOP = 5    # replacement level: mean of the best five free agents with a game that day
PRIOR_Q = .5           # weak league prior before any saved activity, worth PRIOR_OPENS open starts
PRIOR_OPENS = 10.
PRIOR_FILLS_PER_ADD, PRIOR_ADDS = 1., 10.
K_MIN, K_MAX = 2., 200.  # shrinkage strength bounds, in open starts
IR = 13


def open_starts(available, slots):
    """Starting slots a legal lineup of `available` ({'player_id', 'eligible_slots'}) leaves empty."""
    playing = [{'player_id': p['player_id'], 'eligible_slots': p['eligible_slots'], 'value': 1.} for p in available]
    return len(slots) - len(_match_scheduled(playing, slots))


def selected_open(players, slots_n):
    """Open starts on one simulated day: slots minus selected players likely to play."""
    return max(0, slots_n - sum(p.get('p_play', 1) >= OPEN_P for p in players))


def fit(pairs, adds=()):
    """pairs: (team, weight, opens, fills); adds: (team, fills, adds_used) per team-matchup.

    Returns per-team posterior means with SDs, the league rate, the shrinkage strength k and the
    league's credited starts per add.
    """
    opens, fills = defaultdict(float), defaultdict(float)
    for team, weight, o, f in pairs:
        opens[team] += weight * o
        fills[team] += weight * min(f, o)
    total_o, total_f = sum(opens.values()), sum(fills.values())
    league = (total_f + PRIOR_Q * PRIOR_OPENS) / (total_o + PRIOR_OPENS)
    observed = [t for t in opens if opens[t] > 0]
    spread = sum(opens[t] * (fills[t] / opens[t] - league) ** 2 for t in observed)
    denominator = total_o - sum(opens[t] ** 2 for t in observed) / total_o if total_o else 0.
    tau2 = max(0., (spread - (len(observed) - 1) * league * (1 - league)) / denominator) if denominator > 0 else 0.
    k = K_MAX if tau2 <= 0 else min(K_MAX, max(K_MIN, league * (1 - league) / tau2 - 1))
    teams = {}
    for t in sorted(set(opens) | {a[0] for a in adds}, key=str):
        o, f = opens.get(t, 0.), fills.get(t, 0.)
        q = (f + k * league) / (o + k)
        teams[t] = {'opens': round(o, 2), 'fills': round(f, 2), 'raw': round(f / o, 3) if o else None,
                    'q': q, 'sd': math.sqrt(q * (1 - q) / (o + k + 1))}
    used = [(f, a) for _, f, a in adds]
    per_add = (sum(f for f, _ in used) + PRIOR_FILLS_PER_ADD * PRIOR_ADDS) / (sum(a for _, a in used) + PRIOR_ADDS)
    return {'version': VERSION, 'league': league, 'k': k, 'tau2': tau2, 'teams': teams,
            'opens': round(total_o, 1), 'fills': round(total_f, 1),
            'fills_per_add': min(2., max(.5, per_add)),
            'adds_used': sum(a for _, a in used), 'credited_fills': round(sum(f for f, _ in used), 1)}


def propensity(fitted, team):
    row = (fitted or {}).get('teams', {}).get(team)
    return row['q'] if row else (fitted or {}).get('league', PRIOR_Q)


def side(days, *, q, adds_left, fills_per_add, replacement, slots_n, first=1):
    """One side's stream inputs for the simulation; days[first:] can be streamed (not today)."""
    budget = round((CAP if adds_left is None else max(0, adds_left)) * fills_per_add)
    rows = []
    for index, day in enumerate(days):
        mean = replacement.get(day['date'])
        if index < first or mean is None:
            continue
        rows.append({'date': day['date'], 'open': selected_open(day['players'], slots_n),
                     'mean': mean['mean'], 'p_play': mean['p_play']})
    return {'q': q, 'budget': budget, 'adds_left': adds_left, 'fills_per_add': fills_per_add, 'days': rows}


def rescenario(stream, days, slots_n, *, adds_used=0):
    """The same side's stream inputs on another roster scenario: open starts from that scenario's
    selected players, and a budget smaller by the adds the scenario spends (lead guard)."""
    by_date = {d['date']: d for d in days}
    adds = None if stream['adds_left'] is None else max(0, stream['adds_left'] - adds_used)
    budget = round((CAP if adds is None else adds) * stream['fills_per_add']) - (adds_used if adds is None else 0)
    return {**stream, 'adds_left': adds, 'budget': max(0, budget),
            'days': [{**d, 'open': selected_open(by_date[d['date']]['players'], slots_n)} if d['date'] in by_date else dict(d)
                     for d in stream['days']]}


# -- live inputs (saved data, read by SQL) --------------------------------------------------------

def _pacific_day(stamp):
    return datetime.fromisoformat(stamp.replace('Z', '+00:00')).astimezone(PACIFIC).date().isoformat()


def _first_captures(db, aid, season, as_of):
    """The first season_replays capture of each Pacific day before as_of: rosters, schedule, adds used."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='season_replays'").fetchone():
        return {}
    out = {}
    for captured, raw in db.execute('SELECT captured_at,payload FROM season_replays WHERE account_id=? AND season=? '
                                    'AND captured_at<? ORDER BY captured_at', (aid, season, as_of)):
        day = _pacific_day(captured)
        if day in out:
            continue
        row = json.loads(raw)
        inputs = row.get('season_v2_inputs') or {}
        if inputs.get('rosters'):
            out[day] = {'rosters': inputs['rosters'], 'used': inputs.get('used_matchup') or {},
                        'schedule': (inputs.get('schedule') or {}).get('days') or {},
                        'slots': inputs.get('slot_counts') or {}, 'calendar': row.get('calendar') or [],
                        'names': {t['id']: t.get('name') for t in row.get('teams') or []}}
    return out


def live_pairs(db, aid, season, as_of):
    """Freeze pairs from saved rosters (freeze day i) and saved actual lineups (later day d)."""
    from .forecast_model import availability
    from . import lineup_history
    freezes = _first_captures(db, aid, season, as_of)
    lineups = lineup_history.load(db, aid, season)
    today = _pacific_day(as_of)
    raw, matchup_adds, names = [], [], {}
    for i, f in sorted(freezes.items()):
        names.update(f['names'])
        week = next((w for w in f['calendar'] if w['start'] <= i <= w['end']), None)
        if not week:
            continue
        slots = _starting_instances({int(k): v for k, v in f['slots'].items()})
        for team in f['rosters']:
            tid = team['id']
            used = f['used'].get(str(tid))
            if isinstance(used, int) and used >= CAP:
                continue  # out of adds: the simulation's budget handles it; an unknown counter is kept
            ids = {p['id'] for p in team['players']}
            later = (date.fromisoformat(i) + timedelta(days=1)).isoformat()
            for d in _dates(later, week['end']):
                if d >= today or d not in lineups or tid not in lineups[d]:
                    continue
                pros = set(f['schedule'].get(d) or ())
                available = [{'player_id': p['id'], 'eligible_slots': p.get('eligible') or []}
                             for p in team['players'] if p.get('slot') != IR and p.get('pro_team') in pros
                             and availability(p.get('injury') or 'UNKNOWN', d, i)['p_play'] >= OPEN_P]
                o = open_starts(available, slots)
                if not o:
                    continue
                filled = sum(1 for r in lineups[d][tid] if r['slot'] in STARTING_SLOT_IDS and r['game'] and r['id'] not in ids)
                raw.append((tid, week['week'], i, d, o, min(o, filled)))
            if i == week['start']:
                matchup_adds.append((tid, week['week'], i))
    # Each (team, target day) counts once across the freezes that saw it.
    cover = defaultdict(int)
    for tid, _, _, d, _, _ in raw:
        cover[(tid, d)] += 1
    pairs = [(tid, 1 / cover[(tid, d)], o, f) for tid, _, i, d, o, f in raw]
    adds = []
    added = _adds_by_day(db, aid, season, as_of)
    for tid, wk, start in matchup_adds:
        end = next((w['end'] for w in freezes[start]['calendar'] if w['week'] == wk), None)
        if end is None or end >= today:
            continue
        used = sum(added.get((tid, d), 0) for d in _dates(start, end))
        credited = sum(f for t, w, i, d, o, f in raw if t == tid and w == wk and i == start)
        adds.append((tid, credited, used))
    horizon = defaultdict(lambda: [0., 0.])
    for tid, _, i, d, o, f in raw:
        h = (date.fromisoformat(d) - date.fromisoformat(i)).days
        horizon[min(h, 4)][0] += o / cover[(tid, d)]
        horizon[min(h, 4)][1] += f / cover[(tid, d)]
    return pairs, adds, {'names': names, 'freezes': len(freezes), 'pairs': len(raw),
                         'by_horizon': {f'{h}{"+" if h == 4 else ""}d': round(v[1] / v[0], 3) if v[0] else None
                                        for h, v in sorted(horizon.items())}}


def _adds_by_day(db, aid, season, as_of):
    """{(team, Pacific day): adds} from saved league_activity before as_of."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='league_activity'").fetchone():
        return {}
    cutoff = datetime.fromisoformat(as_of.replace('Z', '+00:00')).timestamp() * 1000
    out = defaultdict(int)
    for raw, in db.execute('SELECT payload FROM league_activity WHERE account_id=? AND season=? AND occurred_at<?',
                           (aid, season, cutoff)):
        event = json.loads(raw)
        day = datetime.fromtimestamp(event['date'] / 1000, PACIFIC).date().isoformat()
        for a in event.get('actions', []):
            if a.get('kind') in ('ADD', 'WAIVER ADD'):
                out[(a['team_id'], day)] += 1
    return out


def live_fit(db, aid, season, as_of):
    pairs, adds, info = live_pairs(db, aid, season, as_of)
    fitted = fit(pairs, adds)
    fitted.update(as_of=as_of, source='season_replays rosters + lineup_days starts', **info)
    return fitted


def _dates(start, end):
    d, last = date.fromisoformat(start), date.fromisoformat(end)
    while d <= last:
        yield d.isoformat()
        d += timedelta(days=1)


def _scoring(db, aid, season):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='breakout_forecasts'").fetchone():
        return None
    row = db.execute('SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=? ORDER BY tipoff DESC LIMIT 1',
                     (aid, season)).fetchone()
    return (json.loads(row[0]).get('scoring') or None) if row else None


def replacement(db, aid, season, as_of, schedule, shrink):
    """{date: {'mean', 'p_play', 'n'}} from the latest saved free-agent pool before as_of.

    schedule: {date: set of pro team ids with a game}. Corrected = max(0, projection - FA bias) x shrink.
    """
    from .forecast_model import availability
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='free_agent_snapshots'").fetchone():
        return {}
    row = db.execute('SELECT payload FROM free_agent_snapshots WHERE account_id=? AND season=? AND captured_at<? '
                     'ORDER BY captured_at DESC LIMIT 1', (aid, season, as_of)).fetchone()
    if not row:
        return {}
    pool = [p for p in json.loads(row[0]).get('pool') or [] if p.get('status') == 'FREEAGENT'
            and p.get('injury') == 'ACTIVE' and type(p.get('projection')) in (int, float)
            and math.isfinite(p['projection']) and p['projection'] > 0]
    bias = 0.
    scoring = _scoring(db, aid, season)
    if scoring:
        from .autopilot import fa_bias
        result = fa_bias(db, aid, season, datetime.fromisoformat(as_of.replace('Z', '+00:00')), scoring)
        bias = result['bias'] if result['status'] == 'ok' else 0.
    out = {}
    for d, pros in schedule.items():
        values = sorted((max(0., p['projection'] - bias) * shrink for p in pool if p.get('team') in pros), reverse=True)
        top = values[:REPLACEMENT_TOP]
        if top:
            out[d] = {'mean': sum(top) / len(top), 'n': len(top),
                      'p_play': availability('ACTIVE', d, d, next_game=True)['p_play']}
    return out


def adds_left(team, matchup):
    """Adds left this matchup from ESPN's counter (cap 7); None when the counter is unverified."""
    from espn.acquisition_limits import matchup_counter
    used = matchup_counter(team.get('transactionCounter') or {}, matchup)['used']
    return None if used is None else max(0, CAP - int(used))
