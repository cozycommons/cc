"""Private roster-swap scenarios for the connected owner; read-only ESPN access."""
from . import jobs
import copy
import math
import time
import traceback
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from itertools import combinations
from statistics import median

from espn.espn_client import EspnClient
from espn.pacing import jittered
from espn.lineup import (IR_SLOT, OUT_STATUSES, STARTING_SLOT_IDS, active_ir_holds, find_member_team,
                         lineup_slot_counts, plan_lineup, player_value, scoring_items)
from .forecast_model import scoring_date, team_dates
from . import decision_policy, forecast_model, market_heat, season, season_v2, trade_lenses
from .roster_policy import get_policy, protected_ids, guarded_ids
from .storage import SQLiteStore
from . import roster_refresh, stream_value, trade_pricing
from .today import SLOTS

VERSION = 'trades-v5'  # v5: playoff odds on season-v2.1, with a labeled private season-v1 fallback.
HORIZON_WEEKS = 4
MIN_GAIN = 1.0
PAIR_LIMIT = 250
PER_TEAM = 5
OVERALL = 20
CONFIRM_TARGET = 3   # keep checking down the ranking until this many are confirmed
CONFIRM_MAX = 15     # ...or this many season checks have run
TRIALS = 2000
EDGE_LIMIT = 15
EDGE_CONFIRM = 8
MAX_AGE = 24 * 60 * 60


def _player(entry):
    return entry['playerPoolEntry']['player']


def _pid(entry):
    return entry['playerId'] if 'playerId' in entry else _player(entry)['id']


def _summary(entry):
    p = _player(entry)
    positions = [SLOTS[s] for s in range(5) if s in p.get('eligibleSlots', [])]
    return {'id': _pid(entry), 'name': p['fullName'], 'pos': '/'.join(positions) or
            SLOTS.get(p.get('defaultPositionId', -1) - 1, '?')}


def projection_payload(payload):
    """Detached season-only search inputs. Current IR/OUT stay excluded here.

    Filtering once also avoids copying hundreds of daily stat splits per candidate.
    Held IR occupants cannot become hypothetical active incoming/outgoing pieces.
    Missing season averages use only the season model's labeled fallback. Unknown
    players fail closed and fallback-valued players cannot become trade pieces.
    """
    result = {**payload, 'teams': []}
    for team in payload['teams']:
        entries = []
        for original in team['roster']['entries']:
            p = _player(original)
            if (original['lineupSlotId'] == IR_SLOT or
                    str(p.get('injuryStatus', '')).strip().upper() in OUT_STATUSES):
                continue
            stats = [s for s in p.get('stats', []) if
                    s.get('statSourceId') == 1 and s.get('statSplitTypeId') == 0 and
                    s.get('seasonId', payload['seasonId']) == payload['seasonId']]
            if not stats:
                stats = [s for s in p.get('stats', []) if s.get('statSourceId') != 1 and
                         s.get('seasonId', payload['seasonId']) == payload['seasonId']]
            entry = copy.deepcopy({**original, 'playerPoolEntry': {**original['playerPoolEntry'],
                'player': {**p, 'stats': stats}}})
            value, source = player_value(_player(entry), scoring_items(payload), -1, payload['seasonId'])
            if source == 'none' or not math.isfinite(value) or value < 0:
                raise ValueError('A rostered active player has no valid season projection')
            entries.append(entry)
        if not entries:
            raise ValueError('An active projected roster is unavailable')
        positions = Counter(_player(e).get('defaultPositionId') for e in team['roster']['entries']
                            if e['lineupSlotId'] != IR_SLOT)
        result['teams'].append({**team, '_position_counts': positions,
                               'roster': {**team['roster'], 'entries': entries}})
    return result


class LineupValue:
    """Memoized best daily legal lineup totals, using the season model unchanged."""
    def __init__(self, payload, schedule, start, end, *, day_weights=None, health=None):
        self.payload, self.schedule = payload, schedule
        self.start, self.end = start, end
        self.day_weights = day_weights or {}
        self.health = health
        self.weeks = ((end-start).days+1)/7
        self.entries = {_pid(e): e for t in payload['teams'] for e in t['roster']['entries']}
        self.cache = {}
        self.counts = {s: n for s, n in lineup_slot_counts(payload).items()
                       if s in STARTING_SLOT_IDS and n > 0}
        if not self.counts:
            raise ValueError('No legal starting slots available')
        self.slates = {}
        for offset in range((end-start).days+1):
            playing = frozenset(schedule['days'][(start+timedelta(days=offset)).isoformat()])
            self.slates[playing] = self.slates.get(playing, 0)+1

    def value(self, ids, *, role_prices=None):
        key = tuple(sorted(ids))
        if not key:
            return 0.0
        if role_prices and ids & role_prices.keys():
            return self._role_priced_value(key, role_prices)
        if key not in self.cache:
            team = {'id': 0, 'roster': {'entries': [self.entries[pid] for pid in key]}}
            if self.health:
                from .market import player_card, evaluate
                cards = [player_card(e, self.payload['seasonId'], self.health.get('reports')) for e in team['roster']['entries']]
                for card in cards:
                    if card.get('injury_report'):
                        card['season_dates'] = team_dates(self.schedule['days'], card['team'])
                slates = [{'date': (self.start+timedelta(days=i)).isoformat(), 'games': {tid: {
                    'start': (self.start+timedelta(days=i)).isoformat()+'T23:59:59+00:00', 'state': 'pre'}
                    for tid in self.schedule['days'][(self.start+timedelta(days=i)).isoformat()]}}
                    for i in range((self.end-self.start).days+1)]
                forecast = evaluate(cards, slates, self.counts, datetime.fromisoformat(self.health['as_of']),
                    shrink=self.health['factor'], as_of=scoring_date(datetime.fromisoformat(self.health['as_of'])))
                self.cache[key] = sum(d['points']*self.day_weights.get(d['date'],1) for d in forecast['days'])/self.weeks
                return self.cache[key]
            expected = season.weekly_expectations({**self.payload, 'teams': [team]},
                [(self.start, self.end)], self.schedule, 1, set())
            if self.day_weights:
                expected = season.weekly_expectations({**self.payload, 'teams': [team]},
                    [(self.start+timedelta(days=i), self.start+timedelta(days=i)) for i in range((self.end-self.start).days+1)],
                    self.schedule, set(range(1,(self.end-self.start).days+2)), set())
                self.cache[key] = sum(row[0]*self.day_weights.get((self.start+timedelta(days=i)).isoformat(), 1) for i, row in enumerate(expected))/self.weeks
            else:
                self.cache[key] = expected[0][0]/self.weeks
        return self.cache[key]

    def _role_priced_value(self, ids, prices):
        team = {'id': 0, 'roster': {'entries': [self.entries[pid] for pid in ids]}}
        weights = scoring_items(self.payload)
        values = {pid: player_value(_player(self.entries[pid]), weights, -1, self.payload['seasonId'])
                  for pid in ids if pid in prices}
        total = 0.0
        for offset in range((self.end-self.start).days+1):
            day = (self.start+timedelta(days=offset)).isoformat()
            overrides = {pid: (value*prices[pid]['factor'], source)
                         for pid, (value, source) in values.items() if day >= prices[pid]['from']}
            plan = plan_lineup(team, self.payload, -1, self.schedule['days'][day], values=overrides or None)
            total += self.day_weights.get(day, 1) * sum(
                p['value'] for p in plan['players'] if p['scheduled'] and p['to_slot'] in self.counts)
        return total/self.weeks

    def started_games(self, ids, pid):
        team = {'id': 0, 'roster': {'entries': [self.entries[p] for p in sorted(ids)]}}
        return sum(days for playing, days in self.slates.items()
                   for p in plan_lineup(team, self.payload, -1, playing)['players']
                   if p['player_id'] == pid and p['scheduled'] and p['to_slot'] in self.counts)

    def detail(self, ids):
        team = {'id': 0, 'roster': {'entries': [self.entries[pid] for pid in sorted(ids)]}}
        totals = {s: 0.0 for s in self.counts}
        filled = {s: 0 for s in self.counts}
        benched = {s: 0 for s in self.counts}
        starters = 0
        for playing, days in self.slates.items():
            plan = plan_lineup(team, self.payload, -1, playing)
            for p in plan['players']:
                if not p['scheduled']:
                    continue
                slot = p['to_slot']
                if slot in self.counts:
                    totals[slot] += p['value']*days
                    filled[slot] += days
                    starters += days
                else:
                    for s in self.counts:
                        if s in _player(self.entries[p['player_id']]).get('eligibleSlots', []):
                            benched[s] += days
        days = (self.end-self.start).days+1
        positions = [{'pos': SLOTS[s], 'slots': n,
            'eligible_players': sum(s in _player(self.entries[pid]).get('eligibleSlots', []) for pid in ids),
            'points_per_slot_week': round(totals[s]/n/self.weeks, 3),
            'empty_starts': days*n-filled[s], 'benched_eligible_games': benched[s]}
            for s, n in sorted(self.counts.items())]
        weakest = min(positions, key=lambda p: (p['points_per_slot_week'], p['pos'])) if positions else None
        return {'positions': positions, 'weakest': weakest, 'starter_games': starters}


def relative_positions(details, weeks):
    """Top two league-relative needs/surpluses; preserve raw position counts.

    Normalize by slot count so UTIL's multiple seats cannot dominate the rank.
    Require at least one excess game per slot/week and 20% above the median.
    All teams, including ours, contribute to each positional league median.
    """
    for label, metric in [('need', 'empty_starts'), ('surplus', 'benched_eligible_games')]:
        medians = {p['pos']: median(next(q[metric]/q['slots'] for q in d['positions']
                    if q['pos'] == p['pos']) for d in details.values())
                   for p in next(iter(details.values()))['positions']}
        for detail in details.values():
            ranked = []
            for p in detail['positions']:
                baseline = medians[p['pos']]
                excess = p[metric]/p['slots']-baseline
                if excess >= max(weeks, .2*baseline):
                    ranked.append((excess, p['pos']))
            detail[label] = [pos for _, pos in sorted(ranked, key=lambda r: (-r[0], r[1]))[:2]]


def _swapped(payload, ours, partner, give, get):
    result = {**payload, 'teams': []}
    by_id = {t['id']: t for t in payload['teams']}
    incoming = {ours: [e for e in by_id[partner]['roster']['entries'] if _pid(e) in get],
                partner: [e for e in by_id[ours]['roster']['entries'] if _pid(e) in give]}
    for team in payload['teams']:
        if team['id'] not in incoming:
            result['teams'].append(team)
            continue
        outgoing = give if team['id'] == ours else get
        entries = [e for e in team['roster']['entries'] if _pid(e) not in outgoing]
        entries += [{**e, 'lineupSlotId': 12} for e in incoming[team['id']]]
        result['teams'].append({**team, 'roster': {**team['roster'], 'entries': entries}})
    return result


def _rank(row):
    return (-row['our_gain'], -row['their_gain'], row['partner_team_id'],
            tuple(p['id'] for p in row['give']), tuple(p['id'] for p in row['get']))


def _edge_rank(row):
    # Real private gain first: ranking by edge alone rewards giving away paper value for a sliver of private gain.
    return (-(row['our_private_gain']-row['priced_in_penalty']), -row['edge'], -row['partner_perceived_gain'], row['partner_team_id'],
            tuple(p['id'] for p in row['give']), tuple(p['id'] for p in row['get']))


def find_candidates(payload, ours, value, policy, *, pair_limit=PAIR_LIMIT, private_value=None,
                    perceived_value=None, lenses=None):
    """All singles; bounded doubles ranked by additive marginal-lineup fit.

    Raw scheduled value gaps over 30% prune doubles before exact evaluation.
    The marginal heuristic is only a search budget, never a reported gain.
    """
    teams = {t['id']: {_pid(e) for e in t['roster']['entries']} for t in payload['teams']}
    protected = protected_ids(policy) | guarded_ids(policy) | set(policy.get('hold_pins', []))
    protected |= active_ir_holds(policy.get('ir_holds', []), value.start)
    protected |= set(policy.get('leaving', []))  # dropped in a confirmed next-day swap; not ours to offer
    estimated = {pid for pid, e in value.entries.items() if player_value(
        _player(e), scoring_items(payload), -1, payload['seasonId'])[1] != 'season_projection_average'}
    our_ids = teams[ours]
    outgoing = sorted(pid for pid in our_ids-protected-estimated
                      if not lenses or not decision_policy.patient_hold(value.entries[pid], ours, payload, lenses[pid]))
    baseline = {tid: value.value(ids) for tid, ids in teams.items()}
    ranking_value = private_value or value
    private_baseline = {tid: ranking_value.value(ids) for tid, ids in teams.items()}
    market_value = perceived_value or value
    market_baseline = {tid: market_value.value(ids) for tid, ids in teams.items()}
    limits = payload['settings'].get('rosterSettings', {}).get('positionLimits', {})
    positions = {t['id']: t.get('_position_counts', Counter(
        _player(e).get('defaultPositionId') for e in t['roster']['entries'])) for t in payload['teams']}

    def within_caps(tid, remove, add):
        if not limits:
            return True
        changed = positions[tid].copy()
        changed.subtract(_player(value.entries[p]).get('defaultPositionId') for p in remove)
        changed.update(_player(value.entries[p]).get('defaultPositionId') for p in add)
        return all(int(cap) <= 0 or changed[int(pos)] <= int(cap) for pos, cap in limits.items())

    games_per_week = {pid: sum(days for playing, days in value.slates.items()
                      if _player(e).get('proTeamId') in playing)/value.weeks
                      for pid, e in value.entries.items()}

    def priced_in_penalty(get):
        # Remove the upper bound on positive private uplift from already-hot buys
        # from ranking only. The reported edge always stays private minus ESPN.
        return sum(max(0, lenses[p]['private_ppg']-lenses[p]['public_ppg'])*games_per_week[p]
                   for p in get if lenses[p]['heat_score'] > market_heat.PRICED_IN_SD) if lenses else 0.0

    raw = {pid: round(player_value(_player(e), scoring_items(payload), -1, payload['seasonId'])[0], 2) *
           sum(days for playing, days in value.slates.items() if _player(e).get('proTeamId') in playing)/value.weeks
           for pid, e in value.entries.items()}
    our_loss = {pid: private_baseline[ours]-ranking_value.value(our_ids-{pid}) for pid in outgoing}
    public_loss = {pid: baseline[ours]-value.value(our_ids-{pid}) for pid in outgoing}
    rows, searched = [], {}
    rank = _edge_rank if private_value is not None else _rank
    for tid, their_ids in teams.items():
        if tid == ours:
            continue
        theirs = sorted(pid for pid in their_ids-estimated
                        if not lenses or not decision_policy.thin_minutes(lenses[pid]))
        their_loss = {pid: market_baseline[tid]-market_value.value(their_ids-{pid}) for pid in theirs}
        our_add = {pid: ranking_value.value(our_ids | {pid})-private_baseline[ours] for pid in theirs}
        public_add = {pid: value.value(our_ids | {pid})-baseline[ours] for pid in theirs}
        their_public_loss = {pid: baseline[tid]-value.value(their_ids-{pid}) for pid in theirs}
        their_public_add = {pid: value.value(their_ids | {pid})-baseline[tid] for pid in outgoing}
        their_add = {pid: market_value.value(their_ids | {pid})-market_baseline[tid] for pid in outgoing}
        double_gates = {'possible': math.comb(len(outgoing), 2)*math.comb(len(their_ids-estimated), 2),
            'thin_minutes': math.comb(len(outgoing), 2)*(math.comb(len(their_ids-estimated), 2)-math.comb(len(theirs), 2)),
            'raw_gap': 0, 'budget': 0, 'caps': 0, 'our_gain': 0,
            'partner_perceived': 0, 'partner_public': 0, 'accepted': 0}
        doubles = []
        for give in combinations(outgoing, 2):
            for get in combinations(theirs, 2):
                a, b = sum(raw[p] for p in give), sum(raw[p] for p in get)
                if abs(a-b) > .30*max(a, b, 1):
                    double_gates['raw_gap'] += 1
                    continue
                our_est = sum(our_add[p] for p in get)-sum(our_loss[p] for p in give)
                their_est = sum(their_add[p] for p in give)-sum(their_loss[p] for p in get)
                public_est = sum(public_add[p] for p in get)-sum(public_loss[p] for p in give)
                their_public_est = sum(their_public_add[p] for p in give)-sum(their_public_loss[p] for p in get)
                doubles.append((our_est > MIN_GAIN and their_est >= MIN_GAIN
                                and (private_value is None or their_public_est >= 0),
                                our_est-priced_in_penalty(get) if private_value is not None else our_est,
                                their_est, -abs(a-b), give, get))
        doubles.sort(key=lambda r: (-r[0], -r[1], -r[2], -r[3], r[4], r[5]))
        double_gates['budget'] = max(0, len(doubles)-pair_limit)
        swaps = [((a,), (b,)) for a in outgoing for b in theirs]
        swaps += [(r[4], r[5]) for r in doubles[:pair_limit]]
        found = []
        for give, get in swaps:
            if not within_caps(ours, give, get) or not within_caps(tid, get, give):
                if len(give) == 2:
                    double_gates['caps'] += 1
                continue
            our_gain = value.value((our_ids-set(give)) | set(get))-baseline[ours]
            their_gain = value.value((their_ids-set(get)) | set(give))-baseline[tid]
            our_private = ranking_value.value((our_ids-set(give)) | set(get))-private_baseline[ours]
            their_private = ranking_value.value((their_ids-set(get)) | set(give))-private_baseline[tid]
            our_perceived = market_value.value((our_ids-set(give)) | set(get))-market_baseline[ours]
            their_perceived = market_value.value((their_ids-set(get)) | set(give))-market_baseline[tid]
            failed = ('our_gain' if our_private <= MIN_GAIN else
                      'partner_perceived' if their_perceived < MIN_GAIN else
                      'partner_public' if private_value is not None and their_gain < 0 else None)
            if failed:
                if len(give) == 2:
                    double_gates[failed] += 1
                continue
            if len(give) == 2:
                double_gates['accepted'] += 1
            found.append({'partner_team_id': tid,
                'partner_team_name': next(t.get('name', 'Team') for t in payload['teams'] if t['id'] == tid),
                'shape': f'{len(give)}-for-{len(get)}',
                'our_roster_legal': True, 'partner_roster_legal': True,
                'give': [_summary(value.entries[p]) for p in give],
                'get': [_summary(value.entries[p]) for p in get],
                'our_gain': round(our_gain, 3), 'their_gain': round(their_gain, 3),
                'our_playoff_before': None, 'our_playoff_after': None,
                'their_playoff_before': None, 'their_playoff_after': None, 'confirmed': False,
                'confirmation_status': 'not_run'})
            if private_value is not None:
                for field in ('our_gain', 'their_gain', 'our_playoff_before', 'our_playoff_after',
                              'their_playoff_before', 'their_playoff_after', 'confirmed'):
                    found[-1].pop(field)
                found[-1].update(our_public_gain=round(our_gain, 3),
                    our_private_gain=round(our_private, 3), partner_public_gain=round(their_gain, 3),
                    partner_private_gain=round(their_private, 3),
                    our_perceived_gain=round(our_perceived, 3),
                    partner_perceived_gain=round(their_perceived, 3),
                    priced_in=any(lenses[p]['heat_score'] > market_heat.PRICED_IN_SD for p in get) if lenses else False,
                    priced_in_penalty=round(priced_in_penalty(get), 3),
                    edge=round(our_private-our_gain, 3),
                    edge_confirmed=False, private_odds=None, public_odds=None)
        rows.extend(sorted(found, key=rank)[:EDGE_LIMIT if private_value is not None else PER_TEAM])
        searched[str(tid)] = {'singles': len(outgoing)*len(theirs),
                             'doubles': min(pair_limit, len(doubles)), 'positive': len(found), 'double_gates': double_gates}
    kept = sorted(rows, key=rank)[:EDGE_LIMIT if private_value is not None else OVERALL]
    for tid, counts in searched.items():
        counts['double_gates']['final_limit'] = counts['double_gates']['accepted']-sum(
            r['partner_team_id'] == int(tid) and len(r['give']) == 2 for r in kept)
    return kept, searched


SEND_OUT_PARTNER_LIMIT = 3
SEND_OUT_TARGET_LIMIT = 2


def diverse_send_out_rows(rows, limit=OVERALL):
    """Keep ranked gains, but prevent a single partner or incoming star filling the board."""
    partners, targets, kept, shapes = Counter(), Counter(), [], Counter()
    for row in rows:
        fields = ('our_public_gain','our_private_gain','partner_public_gain','partner_private_gain','partner_perceived_gain','our_gain','partner_gain')
        if any(isinstance(row.get(k), bool) or not isinstance(row.get(k), (int,float)) or not math.isfinite(row[k]) for k in fields):
            continue
        incoming = [p['id'] for p in row['get']]
        if (partners[row['partner_team_id']] >= SEND_OUT_PARTNER_LIMIT
                or any(targets[pid] >= SEND_OUT_TARGET_LIMIT for pid in incoming)
                or shapes[row['shape']] >= limit):
            continue
        kept.append(row)
        partners[row['partner_team_id']] += 1
        targets.update(incoming)
        shapes[row['shape']] += 1
    return kept


def send_out_candidates(payload, ours, value, policy, lenses, *, pool=(), pair_limit=PAIR_LIMIT, source_payload=None,
                        private_value=None, perceived_value=None, managers=()):
    """Bounded two-piece offers, with legal replacement starts and forced drops.

    Streaming credits one observed free agent for at most seven dates.
    It credits only marginal legal lineup points, never an ideal daily FA rotation.
    No season odds are claimed for these short-horizon scenarios.
    """
    value = copy.copy(value)
    value.entries, value.cache = dict(value.entries), dict(value.cache)
    pitch_context = LineupValue(payload, value.schedule, value.start, value.end)
    private = copy.copy(private_value) if private_value else LineupValue(
        trade_lenses.apply_lens(payload, lenses), value.schedule, value.start, value.end)
    market = copy.copy(perceived_value) if perceived_value else LineupValue(
        trade_lenses.apply_lens(payload, lenses, field='perceived_ppg'), value.schedule, value.start, value.end)
    for context in (private, market):
        context.entries, context.cache = dict(context.entries), dict(context.cache)
    teams = {t['id']: {_pid(e) for e in t['roster']['entries']} for t in payload['teams']}
    protected = protected_ids(policy) | guarded_ids(policy) | set(policy.get('hold_pins', []))
    protected |= active_ir_holds(policy.get('ir_holds', []), value.start)
    protected |= set(policy.get('leaving', []))  # dropped in a confirmed next-day swap; not ours to offer
    usable = {pid for pid, e in value.entries.items() if player_value(
        _player(e), scoring_items(payload), -1, payload['seasonId'])[1] == 'season_projection_average'}
    outgoing = sorted(p for p in teams[ours] & usable - protected
                      if not decision_policy.patient_hold(value.entries[p], ours, payload, lenses[p]))
    limits = payload['settings'].get('rosterSettings', {}).get('positionLimits', {})
    positions = {t['id']: t.get('_position_counts', Counter(
        _player(e).get('defaultPositionId') for e in t['roster']['entries'])) for t in payload['teams']}

    def caps(tid, remove, add):
        counts = positions[tid].copy()
        counts.subtract(_player(value.entries[p]).get('defaultPositionId') for p in remove)
        counts.update(_player(value.entries[p]).get('defaultPositionId') for p in add)
        return all(int(cap) <= 0 or counts[int(pos)] <= int(cap) for pos, cap in limits.items())

    def weekly(entry):
        return (player_value(_player(entry), scoring_items(payload), -1, payload['seasonId'])[0] *
                sum(days for playing, days in value.slates.items() if _player(entry).get('proTeamId') in playing)/value.weeks)

    raw = {pid: weekly(e) for pid, e in value.entries.items()}
    # OUT players cannot be trade pieces, but an explicitly droppable non-IR
    # occupant can still be the partner's forced drop. It ranks on its healthy
    # season value, so nobody is assumed to cut an injured star.
    drop_rosters = {}
    for team in (source_payload or payload)['teams']:
        drop_rosters[team['id']] = set()
        for entry in team['roster']['entries']:
            if entry['lineupSlotId'] == IR_SLOT or _player(entry).get('droppable') is not True:
                continue
            pid = _pid(entry)
            drop_rosters[team['id']].add(pid)
            if pid not in value.entries:
                value.entries[pid] = entry
                raw[pid] = weekly(entry)
    owned = set(value.entries)
    free = []
    for item in pool:
        p = item.get('player', {})
        if (item.get('onTeamId') != 0 or item.get('status') != 'FREEAGENT'
                or p.get('id') in owned or p.get('injuryStatus') != 'ACTIVE'
                or not any(p.get('proTeamId') in playing for playing in value.slates)):
            continue
        # Restrict to season projection averages, just like trade pieces.
        stats = [s for s in p.get('stats', []) if s.get('statSourceId') == 1 and
                 s.get('statSplitTypeId') == 0 and s.get('seasonId', payload['seasonId']) == payload['seasonId']]
        p = {**p, 'stats': stats}
        ppg, source = player_value(p, scoring_items(payload), -1, payload['seasonId'])
        if source == 'season_projection_average' and math.isfinite(ppg) and ppg > 0:
            free.append((ppg, p['id'], {'playerId': p['id'], 'lineupSlotId': 12,
                                       'playerPoolEntry': {'player': p}}))
    free.sort(key=lambda r: (-r[0], r[1]))
    # The best observed FA is fixed across candidates and lenses; no cherry-picking daily stars.
    stream = free[0] if free else None
    if stream:
        for context in (value, private, market):
            context.entries[stream[1]] = stream[2]
    baselines = [{tid: context.value(ids) for tid, ids in teams.items()} for context in (value, private, market)]
    acceptance_context = trade_pricing.market_context(lenses.values())
    by_team = {m['id']: m for m in managers}
    partner_details = {tid: value.detail(ids) for tid, ids in teams.items()}
    relative_positions(partner_details, value.weeks)
    rows, diagnostics = [], {}
    for tid, theirs in teams.items():
        if tid == ours:
            continue
        eligible = sorted(theirs & usable)
        incoming = [p for p in eligible if not decision_policy.thin_minutes(lenses[p])]
        for size, throw_in in ((1, False), (2, False), (2, True)):
            shape = '2-for-2-drop' if throw_in else f'2-for-{size}'
            counts = {'possible': math.comb(len(outgoing), 2)*math.comb(len(eligible), size),
                      'thin_minutes': math.comb(len(outgoing), 2)*(math.comb(len(eligible), size)-math.comb(len(incoming), size)),
                      'raw_gap': 0, 'budget': 0, 'no_drop': 0, 'caps': 0,
                      'our_gain': 0, 'partner_public': 0, 'partner_perceived': 0,
                      'star_premium': 0, 'acceptance_unknown': 0, 'protected_throw_in': 0, 'throw_in_shape': 0, 'accepted': 0}
            candidates = []
            for give in combinations(outgoing, 2):
                for get in combinations(incoming, size):
                    our_drop = min(get, key=lambda p: (lenses[p]['perceived_ppg'], p)) if throw_in else None
                    if our_drop is not None and (our_drop in protected or our_drop not in drop_rosters[tid]):
                        counts['protected_throw_in'] += 1
                        continue
                    if throw_in and (lenses[our_drop]['perceived_ppg'] > acceptance_context['replacement']
                            or max(incoming, key=lambda p: (lenses[p]['perceived_ppg'], -p)) not in get):
                        counts['throw_in_shape'] += 1
                        continue
                    a, b = sum(raw[p] for p in give), sum(raw[p] for p in get)
                    if abs(a-b) > .30*max(a, b, 1):
                        counts['raw_gap'] += 1
                        continue
                    # Additive marginal ranking bounds exact daily-lineup work.
                    estimate = sum(private.value(teams[ours] | {p})-baselines[1][ours] for p in get)
                    estimate -= sum(baselines[1][ours]-private.value(teams[ours]-{p}) for p in give)
                    partner_est = sum(market.value(theirs | {p})-baselines[2][tid] for p in give)
                    partner_est -= sum(baselines[2][tid]-market.value(theirs-{p}) for p in get)
                    partner_public_est = sum(value.value(theirs | {p})-baselines[0][tid] for p in give)
                    partner_public_est -= sum(baselines[0][tid]-value.value(theirs-{p}) for p in get)
                    penalty = sum(max(0, lenses[p]['private_ppg']-lenses[p]['public_ppg'])*
                                  sum(days for playing, days in value.slates.items()
                                      if _player(value.entries[p]).get('proTeamId') in playing)/value.weeks
                                  for p in get if lenses[p]['heat_score'] > market_heat.PRICED_IN_SD)
                    candidates.append((estimate > MIN_GAIN and partner_est >= MIN_GAIN and partner_public_est >= 0,
                                       estimate-penalty, partner_est, -abs(a-b), give, get))
            candidates.sort(key=lambda r: (-r[0], -r[1], -r[2], -r[3], r[4], r[5]))
            counts['budget'] = max(0, len(candidates)-pair_limit)
            for *_, give, get in candidates[:pair_limit]:
                our_drop = min(get, key=lambda p: (lenses[p]['perceived_ppg'], p)) if throw_in else None
                drop = None
                if size == 1:
                    droppable = drop_rosters[tid]-set(get)
                    if not droppable:
                        counts['no_drop'] += 1
                        continue
                    drop = min(droppable, key=lambda p: (raw[p], p))
                removed = set(get) | ({drop} if drop is not None else set())
                retained = set(get)-({our_drop} if our_drop is not None else set())
                after_ours, after_theirs = (teams[ours]-set(give)) | retained, (theirs-removed) | set(give)
                if not caps(ours, give, get) or not caps(ours, give, retained) or not caps(tid, removed, give):
                    counts['caps'] += 1
                    continue
                replacement = stream if (size == 1 or throw_in) and stream and caps(ours, give, (*retained, stream[1])) else None
                gains, credits = [], []
                for index, context in enumerate((value, private, market)):
                    credit = stream_value.credit(context, after_ours, replacement[1]) if replacement else 0
                    credits.append(credit)
                    gains.append((context.value(after_ours)+credit-baselines[index][ours],
                                  context.value(after_theirs)-baselines[index][tid]))
                if gains[1][0] <= MIN_GAIN:
                    counts['our_gain'] += 1
                    continue
                if gains[0][1] < 0:
                    counts['partner_public'] += 1
                    continue
                if gains[2][1] < MIN_GAIN:
                    counts['partner_perceived'] += 1
                    continue
                offer = {'give': [_summary(value.entries[p]) for p in give],
                         'get': [_summary(value.entries[p]) for p in get]}
                accept = trade_pricing.estimate(offer, lenses, acceptance_context,
                    partner_details[tid], by_team.get(tid))
                if accept['label'] not in trade_pricing.SHOWN:
                    counts['acceptance_unknown' if accept['label'] == 'unknown' else 'star_premium'] += 1
                counts['accepted'] += 1
                assumption = None
                if size == 1 or throw_in:
                    if replacement:
                        minutes = trade_lenses.player_lens(_player(replacement[2]), payload['seasonId'], [], scoring_items(payload)).get('projected_minutes')
                        assumption = stream_value.assumptions(value, after_ours, replacement[1], _summary(replacement[2]), replacement[0], minutes)
                    else:
                        assumption = {'model':stream_value.VERSION, 'player':None, 'ppg':None, 'minutes':None,
                                      'max_days':stream_value.DAYS, 'acquisitions':0, 'starter_games':0,
                                      'extra_starter_games':0, 'description':'No observed healthy streamer credited.'}
                    assumption.update(public_value=round(credits[0],3), private_value=round(credits[1],3))
                give_names = ' and '.join(_player(value.entries[p])['fullName'] for p in give)
                get_names = ' and '.join(_player(value.entries[p])['fullName'] for p in get)
                pitch = f'Would you consider {give_names} for {get_names}?'
                pitch_gain = pitch_context.value(after_theirs)-pitch_context.value(teams[tid])
                if pitch_gain > 0:
                    pitch += f" Your projected lineup gains {pitch_gain:.1f} FPTS/week"
                    pitch += f" after dropping {_player(value.entries[drop])['fullName']}." if drop is not None else '.'
                elif drop is not None:
                    pitch += f" Assumes you drop {_player(value.entries[drop])['fullName']}."
                rows.append({'shape': shape, 'partner_team_id': tid,
                    'our_roster_legal': True, 'partner_roster_legal': True,
                    'partner_team_name': next(t.get('name', 'Team') for t in payload['teams'] if t['id'] == tid),
                    'give': [_summary(value.entries[p]) for p in give], 'get': [_summary(value.entries[p]) for p in get],
                    'our_public_gain': round(gains[0][0], 3), 'our_private_gain': round(gains[1][0], 3),
                    'partner_public_gain': round(gains[0][1], 3), 'partner_private_gain': round(gains[1][1], 3),
                    'partner_perceived_gain': round(gains[2][1], 3),
                    'our_gain': round(gains[1][0], 3), 'partner_gain': round(gains[0][1], 3),
                    'gain_basis': {'our_gain': 'private_role_lens_health_v2', 'partner_gain': 'ESPN_projection'},
                    'acceptance_estimate': accept,
                    'our_drop': _summary(value.entries[our_drop]) if our_drop is not None else None,
                    'shape_label': f"2-for-2, drop {_player(value.entries[our_drop])['fullName']}" if throw_in else shape,
                    'stream_slot': assumption, 'partner_drop': _summary(value.entries[drop]) if drop is not None else None,
                    'pitch': pitch, 'confirmation_status': 'not_run'})
            diagnostics[f'{tid}:{shape}'] = counts
    rows.sort(key=lambda r: (-r['our_private_gain'], -r['our_public_gain'], r['partner_team_id'],
                            tuple(p['id'] for p in r['give']), tuple(p['id'] for p in r['get'])))
    # Separate shape budgets keep doubles from hiding every consolidation idea.
    kept = diverse_send_out_rows(rows)
    for key, counts in diagnostics.items():
        tid, shape = key.split(':')
        counts['final_limit'] = counts['accepted']-sum(r['partner_team_id'] == int(tid) and r['shape'] == shape for r in kept)
    return sorted(kept, key=lambda r: -r['our_private_gain']), diagnostics


class SeasonConfirmation:
    """Reuse season trials without saving counterfactual baselines or history.

    Completed form and today's live points remain fixed from the unswapped league.
    Only future-date roster production changes, with common random draws. Means
    follow the private season-v1 basis: each game weighted by the shared
    forecast_model.availability() rule from one as-of injury-feed snapshot.
    Given `now`, playoff odds (`before`, `check`) come from season-v2.1 unless the
    owner rolled back or it cannot run (scale file missing, games started); then
    they stay on the private season-v1 basis and `forecast` says why. Points
    fields (`expected`, `future`, `remaining`) always stay season-v1.
    """
    def __init__(self, store, account, payload, schedule, *, trials, seed, injuries=None, now=None):
        from .injury_feed import reports
        self.payload, self.schedule, self.trials, self.seed = payload, schedule, trials, seed
        self.rules = season.league_rules(payload)
        self.current = int(payload['status']['currentMatchupPeriod'])
        self.weeks = season.matchup_calendar(date.fromisoformat(schedule['first']),
            self.rules['regular'], self.rules['length'], self.rules['playoffs'])
        self.today = date.fromisoformat(schedule['first']) + timedelta(
            days=payload['scoringPeriodId']-payload['status'].get('firstScoringPeriod', 1))
        # Playoff participation is settled after the regular season; do not invent new odds.
        if not 1 <= self.current <= self.rules['regular']:
            raise ValueError('Trade playoff confirmation requires an active regular-season matchup')
        if account['season'] != payload['seasonId'] or not self.weeks[self.current-1][0] <= self.today <= self.weeks[self.current-1][1]:
            raise ValueError('Season or weekly calendar conflicts with the ESPN scoring day')
        self.health = season.availability_inputs(payload, schedule, self.today.isoformat(), reports(injuries))
        self.expected = self.expect(payload, self.weeks, self.current)
        self.ratios, _ = season.completed_form(store, account, payload, self.expected, self.current,
                                               'season_private_baselines')
        self.pairs = season.regular_pairings(payload, self.rules['regular'], self.current)
        remaining = self.expect(payload, [(self.today, self.weeks[self.current-1][1])], 1)[0]
        saved = store.get_preference(f"simulation:{account['id']}", {})
        self.fixed, self.remaining = season.current_estimates(payload, saved, self.current, remaining)
        self.future_windows = [(max(a, self.today+timedelta(days=1)), b)
                               for a, b in self.weeks[self.current-1:] if b > self.today]
        self.future_indices = [i for i in range(self.current-1, len(self.weeks)) if self.weeks[i][1] > self.today]
        # Windows are reindexed from one; only a remaining current-matchup
        # window excludes IR/OUT. Tomorrow may already be the next matchup.
        self.future_unavailable = {i+1 for i, week in enumerate(self.future_indices)
                                   if week == self.current-1}
        self.future = self.expect(payload, self.future_windows, self.future_unavailable)
        self.promoted, self.forecast = None, season_v2.fallback('Trade odds computed without a capture time.')
        if now is not None:
            self.forecast = self._promote(store, account, payload, now, injuries)
        self.before = self.promoted.before if self.promoted else self._run(self.expected, self.remaining)

    def _promote(self, store, account, payload, now, injuries):
        if season_v2.forecast_choice(store, account['id']) != forecast_model.SEASON_V21_VERSION:
            return season_v2.fallback('Rolled back by the owner to season-v1.')
        try:
            self.promoted = season_v2.PlayoffOdds(
                store.db, account, payload, calendar=[{'week': i, 'start': a.isoformat(), 'end': b.isoformat()}
                                                      for i, (a, b) in enumerate(self.weeks, 1)],
                current=self.current, scoring_date=self.today.isoformat(), now=now, rules=self.rules,
                pairs=self.pairs, fixed=self.fixed, trials=self.trials, seed=self.seed, injuries=injuries)
        except Exception as error:  # Trade odds never block; they fall back to season-v1, labeled.
            # Our own candidate check explains itself; other errors may carry ESPN text.
            why = str(error) if isinstance(error, season_v2.CandidateMismatch) else type(error).__name__
            return season_v2.fallback(f'season-v2.1 unavailable for trade odds ({why}).')
        return {'version': forecast_model.SEASON_V21_VERSION, 'label': forecast_model.SEASON_V21_LABEL,
                'fallback': False, 'promotion': forecast_model.SEASON_V21_PROMOTION}

    def expect(self, payload, windows, unavailable):
        """Private season-v1 expectations; players keep their as-of health across swaps."""
        return season.private_weekly_expectations(payload, windows, self.schedule, unavailable,
                                                  as_of=self.today.isoformat(), health=self.health, estimated=set())

    def _run(self, expected, remaining):
        return {tid: o['playoff_pct'] for tid, o in self._outcomes(expected, remaining).items()}

    def with_lens(self, payload):
        """Change only future production; keep public historical form/today fixed."""
        result = copy.copy(self)
        result.payload = payload
        result.expected, result.remaining = self._updated(payload, {t['id'] for t in payload['teams']})
        result.future = self.expect(payload, self.future_windows, self.future_unavailable)
        if self.promoted:
            result.promoted = self.promoted.with_payload(payload)
            result.before = result.promoted.before
        else:
            result.before = result._run(result.expected, result.remaining)
        return result

    def check(self, swapped, changed_ids):
        if self.promoted:
            return self.promoted.check(swapped, changed_ids)
        return self._run(*self._updated(swapped, changed_ids))

    def _outcomes(self, expected, remaining):
        return {t['id']: {'playoff_pct': t['playoff_pct'], 'title_pct': t.get('title_pct')} for t in season.simulate_mode(
            self.payload['teams'], expected, self.pairs, self.rules, self.current,
            self.ratios, season.MODES['balanced'], trials=self.trials, seed=self.seed,
            fixed=self.fixed, current_means=remaining)}

    def outcomes_before(self):
        """{team id: {playoff_pct, title_pct}} for the unswapped league, same draws as check_outcomes."""
        if self.promoted:
            return self.promoted.outcomes(self.promoted.rosters, self.promoted.draws)
        return self._outcomes(self.expected, self.remaining)

    def check_outcomes(self, swapped, changed_ids):
        if self.promoted:
            return self.promoted.check_outcomes(swapped, changed_ids)
        return self._outcomes(*self._updated(swapped, changed_ids))

    def _updated(self, swapped, changed_ids):
        selected = [t for t in swapped['teams'] if t['id'] in changed_ids]
        expected = [list(row) for row in self.expected]
        remaining = list(self.remaining)
        future = self.expect({**swapped, 'teams': selected}, self.future_windows, self.future_unavailable)
        indices = {t['id']: i for i, t in enumerate(self.payload['teams'])}
        for row, week in enumerate(self.future_indices):
            for col, team in enumerate(selected):
                i = indices[team['id']]
                if week == self.current-1:
                    remaining[i] = max(0, remaining[i]+future[row][col]-self.future[row][i])
                else:
                    expected[week][i] = future[row][col]
        return expected, remaining


def edge_pitch(row, public_value, pitch_value, ids, details):
    """Explicit public-only allowlist: no role lens is accepted by this function."""
    tid = row['partner_team_id']
    give, get = {p['id'] for p in row['give']}, {p['id'] for p in row['get']}
    after_ids = (ids[tid]-get) | give
    after = public_value.detail(after_ids)
    before_positions = {p['pos']: p for p in details[tid]['positions']}
    filled = [p['pos'] for p in after['positions'] if p['pos'] in details[tid]['need']
              and p['points_per_slot_week'] > before_positions[p['pos']]['points_per_slot_week']
              and p['empty_starts'] < before_positions[p['pos']]['empty_starts']]
    before_games = pitch_value.detail(ids[tid])['starter_games']
    after_games = pitch_value.detail(after_ids)['starter_games']
    incoming = []
    for p in row['give']:
        entry = public_value.entries[p['id']]
        inputs = market_heat.public_inputs(entry, public_value.payload['seasonId'])
        incoming.append({**p, 'public_ppg': round(player_value(_player(entry),
            scoring_items(public_value.payload), -1, public_value.payload['seasonId'])[0], 2),
            'market_inputs': inputs, 'market_evidence': market_heat.public_evidence(inputs)})
    facts = {'partner_public_gain': row['partner_public_gain'], 'filled_need_positions': filled,
             'starter_games_before': before_games, 'starter_games_after': after_games,
             'starter_games_change': after_games-before_games,
             'schedule_start': pitch_value.start.isoformat(), 'schedule_end': pitch_value.end.isoformat(),
             'incoming_players': incoming}
    return facts, public_pitch(facts)


def public_pitch(facts):
    """Render only the pitch's public allowlist; no private scenario inputs."""
    incoming = facts['incoming_players']
    filled = facts['filled_need_positions']
    before_games, after_games = facts['starter_games_before'], facts['starter_games_after']
    averages = ', '.join(f"{p['name']} {p['public_ppg']:.1f}" for p in incoming)
    attention = '; '.join(f"{p['name']}: {p['market_evidence']}" for p in incoming
                          if p['market_evidence'] != 'No public market observations')
    positives = []
    if filled:
        positives.append(f"Fill your {'/'.join(filled)} need")
    days = (date.fromisoformat(facts['schedule_end'])-date.fromisoformat(facts['schedule_start'])).days+1
    if after_games > before_games:
        positives.append(f"Add {after_games-before_games} counted starter-games over the next {days} days")
    for p in incoming:
        inputs = p['market_inputs']
        if (inputs['percent_owned'] is not None and inputs['percent_owned'] < market_heat.OWNERSHIP_CEILING
                and inputs['percent_change'] is not None and inputs['percent_change'] > 0):
            positives.append(f"Receive {p['name']}, up {inputs['percent_change']:.1f} ownership points this week")
    gain = facts['partner_public_gain']
    projection = f"Your ESPN projection improves by {gain:.1f} FPTS/week."
    if gain >= 5:
        pitch = projection
    else:
        pitch = ('. '.join(positives)+'. ' if positives else
                 f"Incoming ESPN projected FPTS/game: {averages}. ")
        if gain > 0:
            pitch += projection
    if gain >= 5 and positives:
        pitch += ' '+'. '.join(positives)+'.'
    pitch = pitch.strip()
    if not pitch.startswith('Incoming ESPN projected'):
        pitch += f" Incoming ESPN projected FPTS/game: {averages}."
    pitch += f" Counted starter-games: {before_games} → {after_games} over the next {days} days."
    if attention:
        pitch += f" Public market: {attention}."
    return pitch.strip()


def edge_report(payload, projected, schedule, ours, policy, public_value, confirmation, lenses, details,
                *, private_value=None, perceived_value=None):
    private_payload = trade_lenses.apply_lens(payload, lenses)
    private_value = private_value or LineupValue(trade_lenses.apply_lens(projected, lenses), schedule,
                                public_value.start, public_value.end)
    perceived_value = perceived_value or LineupValue(trade_lenses.apply_lens(projected, lenses, field='perceived_ppg'),
                                  schedule, public_value.start, public_value.end)
    rows, searched = find_candidates(projected, ours, public_value, policy, private_value=private_value,
                                     perceived_value=perceived_value, lenses=lenses)
    private_confirmation = confirmation.with_lens(private_payload)
    ids = {t['id']: {_pid(e) for e in t['roster']['entries']} for t in projected['teams']}
    pitch_value = LineupValue(projected, schedule, public_value.start,
                              min(public_value.start+timedelta(days=13), confirmation.weeks[-1][1]))
    for index, row in enumerate(rows):
        tid = row['partner_team_id']
        after_ids = (ids[tid]-{p['id'] for p in row['get']})|{p['id'] for p in row['give']}
        raw_public = LineupValue(projected, schedule, public_value.start, public_value.end)
        pitch_row = {**row, 'partner_public_gain':raw_public.value(after_ids)-raw_public.value(ids[tid])}
        row['pitch_facts'], row['pitch'] = edge_pitch(pitch_row, raw_public, pitch_value, ids, details)
        row['private_rationale'] = sorted([
            {'direction': direction, 'id': p['id'], 'name': p['name'],
             'public_ppg': lenses[p['id']]['public_ppg'], 'private_ppg': lenses[p['id']]['private_ppg'],
             'gap_ppg': round(lenses[p['id']]['private_ppg']-lenses[p['id']]['public_ppg'], 2),
             'perceived_ppg': lenses[p['id']]['perceived_ppg'],
             'heat_score': lenses[p['id']]['heat_score'], 'market': lenses[p['id']]['market'],
             'market_evidence': lenses[p['id']]['market_evidence'],
             'evidence': lenses[p['id']]['evidence']}
            for direction, players in [('give', row['give']), ('get', row['get'])] for p in players],
            key=lambda p: (-abs(p['gap_ppg']), p['direction'], p['id']))
        if index >= EDGE_CONFIRM:
            continue
        tid = row['partner_team_id']
        give, get = {p['id'] for p in row['give']}, {p['id'] for p in row['get']}
        for lens, context, source in [('private', private_confirmation, private_payload),
                                      ('public', confirmation, payload)]:
            after = context.check(_swapped(source, ours, tid, give, get), {ours, tid})
            row[f'{lens}_odds'] = {f'{prefix}_{when}': round(values[team_id], 3)
                for prefix, team_id in [('our', ours), ('partner', tid)]
                for when, values in [('before', context.before), ('after', after)]}
        partner_loss = trade_pricing.partner_playoff_loss(row['private_odds'], row['public_odds'])
        row['edge_confirmed'] = (not partner_loss and row['private_odds']['our_after'] > row['private_odds']['our_before']
                                 and row['partner_perceived_gain'] >= MIN_GAIN
                                 and row['partner_public_gain'] >= 0)
        row['confirmation_status'] = ('partner_odds_lower' if partner_loss else
                                      'private_odds_rise' if row['edge_confirmed'] else 'private_odds_did_not_rise')
    return rows, searched


def points_only_odds(row):
    """Send-out points never claimed season odds, including existing v5 captures."""
    return {**row, 'odds_scope': 'points_only',
            'odds_reason': 'Playoff odds are not estimated for this short-horizon points scenario.' +
                (' Freed-slot credit covers at most seven dates, not the rest of the season.'
                 if row.get('stream_slot') else '')}


def with_package_context(board):
    """Surface the same evidence on fresh captures and on saved pre-change boards."""
    lists = ('trades', 'flagged_trades', 'edge_trades', 'send_out_trades')

    def key(row):
        return (row.get('partner_team_id'), frozenset(p['id'] for p in row.get('give', [])),
                frozenset(p['id'] for p in row.get('get', [])))

    odds_by_package = {}
    for name in lists:
        for row in board.get(name, []):
            if not any(row.get(k) for k in ('our_drop', 'partner_drop', 'stream_slot')):
                if odds := trade_pricing.saved_odds(row):
                    odds_by_package.setdefault(key(row), {}).update(odds)

    result = dict(board)
    for name in lists:
        if name not in board:
            continue
        result[name] = []
        for row in board[name]:
            if 'give' not in row or 'get' not in row:
                result[name].append(row)
                continue
            row = dict(row)
            row.pop('verdict', None)
            row.pop('partner_passes', None)
            row.setdefault('price_caveats', row.pop('verdict_caveats', []))
            row.setdefault('our_roster_legal', True)
            row.setdefault('partner_roster_legal', True)
            odds = odds_by_package.get(key(row), {}) if not any(
                row.get(k) for k in ('our_drop', 'partner_drop', 'stream_slot')) else trade_pricing.saved_odds(row)
            row.update({f'{basis}_odds': values for basis, values in odds.items()})
            if odds:
                row['odds_scope'] = 'checked'
                row.pop('odds_reason', None)
            row['partner_playoff_loss'] = trade_pricing.partner_playoff_loss(odds.get('private'), odds.get('public'))
            if row['partner_playoff_loss'] and 'edge_confirmed' in row:
                row.update(edge_confirmed=False, confirmation_status='partner_odds_lower')
            row['price_disagreement'] = trade_pricing.disagreement(
                row.get('our_private_gain'), row.get('our_price_gain'), row.get('partner_perceived_gain'),
                row.get('partner_private_gain'), (row.get('acceptance_estimate') or {}).get('ratio'))
            result[name].append(row)
    return result


def generate(store, account, payload, schedule, *, now, weeks=HORIZON_WEEKS, trials=TRIALS, seed=71,
             history_coverage=None, pool=(), injuries=None):
    if decision_policy.league_format(payload) != 'points':
        raise ValueError('Category review needed')
    if not 1 <= weeks <= 4 or trials < 1:
        raise ValueError('Use one to four horizon weeks and positive confirmation trials')
    from . import roster_versions
    roster_version = roster_versions.observe(store, account, payload, now)
    started = time.perf_counter()
    ours = find_member_team(payload, account['swid'])['id']
    from . import autopilot, radar
    from . import pending_moves
    policy = {**get_policy(store), 'hold_pins': autopilot.config(store)['pins']['hold'],
              'leaving': pending_moves.leaving(store.list_swaps(account['id']), payload.get('scoringPeriodId'))}
    managers = store.get_preference(radar.key(account), {}).get('managers') or []
    projected = projection_payload(payload)
    # One as-of injury feed for season confirmation and the private health lens.
    from .injury_feed import reference, reports
    confirmation = SeasonConfirmation(store, account, payload, schedule, trials=trials, seed=seed, injuries=injuries, now=now)
    start = confirmation.today+timedelta(days=1)
    end = min(start+timedelta(days=weeks*7-1), confirmation.weeks[-1][1])
    playoff_weeks = confirmation.weeks[confirmation.rules['regular']:]
    playoff_days = {day:2 for day in schedule['days'] if start.isoformat() <= day <= end.isoformat()
                    and any(a.isoformat() <= day <= b.isoformat() for a,b in playoff_weeks)}
    length = confirmation.rules['length']
    playoff_windows = [{'start':playoff_weeks[i][0].isoformat(),
                        'end':playoff_weeks[min(i+length-1,len(playoff_weeks)-1)][1].isoformat()}
                       for i in range(0,len(playoff_weeks),length)]
    value = LineupValue(projected, schedule, start, end, day_weights=playoff_days)
    form = market_heat.recent_form(store.db, account, now, scoring_items(payload))
    lenses = market_heat.build_lenses(payload, trade_lenses.build_lenses(store, account, payload, now), form=form)
    rows, searched = find_candidates(projected, ours, value, policy, lenses=lenses)
    ids = {t['id']: {_pid(e) for e in t['roster']['entries']} for t in projected['teams']}
    details = {tid: value.detail(roster) for tid, roster in ids.items()}
    relative_positions(details, value.weeks)
    from .forecast_model import fit_shrink, model_metadata
    shrink = fit_shrink(store.db, account['id'], account['season'], as_of=now.isoformat())
    private_value = LineupValue(trade_lenses.apply_lens(projected, lenses), schedule, start, end,
        day_weights=playoff_days, health={'factor':shrink['factor'], 'as_of':now.isoformat(), 'reports':reports(injuries)})
    perceived_value = LineupValue(trade_lenses.apply_lens(projected, lenses, field='perceived_ppg'), schedule, start, end, day_weights=playoff_days)
    edge_rows, edge_searched = edge_report(payload, projected, schedule, ours, policy, value,
        confirmation, lenses, details, private_value=private_value, perceived_value=perceived_value)
    send_out, send_out_search = send_out_candidates(projected, ours, value, policy, lenses,
        pool=pool, source_payload=payload, private_value=private_value, perceived_value=perceived_value, managers=managers)
    send_out = [points_only_odds(row) for row in send_out]
    try:
        prices = trade_pricing.our_prices(store, account, {
            '_entries': [e for t in payload['teams'] for e in t['roster']['entries']],
            '_settings': payload['settings']}, now)
    except (KeyError, TypeError, ValueError, OSError):
        prices = {}
    from . import games_missed
    risks = games_missed.trade_prices(store.db, [p for row in edge_rows + send_out for p in row['give'] + row['get']])
    market_context = trade_pricing.market_context(lenses.values())
    managers_by_id = {m['id']: m for m in managers}
    injuries_by_id = {pid: p.get('injury') for pid, p in lenses.items()}
    for row in edge_rows + send_out:
        tid = row['partner_team_id']
        row['acceptance_estimate'] = row.get('acceptance_estimate') or trade_pricing.estimate(
            row, lenses, market_context, details[tid], managers_by_id.get(tid))
        row.update(trade_pricing.price_checks(store.db, row, prices, injuries_by_id, risks=risks))
    checked = confirmed = 0
    for row in rows:
        tid = row['partner_team_id']
        give, get = {p['id'] for p in row['give']}, {p['id'] for p in row['get']}
        ours_after, theirs_after = value.detail((ids[ours]-give) | get), value.detail((ids[tid]-get) | give)
        weakest = details[tid]['weakest']
        after_slot = next(p for p in theirs_after['positions'] if p['pos'] == weakest['pos'])
        row['acceptance'] = {'partner_gain': row['their_gain'],
            'gain_size': 'small' if row['their_gain'] < 5 else 'moderate' if row['their_gain'] < 15 else 'large',
            'weakest_slot': weakest['pos'], 'weakest_slot_before': weakest['points_per_slot_week'],
            'weakest_slot_after': after_slot['points_per_slot_week'],
            'weakest_slot_improves': after_slot['points_per_slot_week'] > weakest['points_per_slot_week'],
            'partner_playoff_not_lower': None, 'acceptable': True}
        row['why'] = (f"Your counted starter-games: {details[ours]['starter_games']} to {ours_after['starter_games']}; "
            f"partner's weakest slot ({weakest['pos']}): {weakest['points_per_slot_week']:.2f} to "
            f"{after_slot['points_per_slot_week']:.2f} projected FPTS/slot/week.")
        if checked < CONFIRM_MAX and confirmed < CONFIRM_TARGET:
            checked += 1
            after = confirmation.check(_swapped(payload, ours, tid, give, get), {ours, tid})
            for prefix, team_id in [('our', ours), ('their', tid)]:
                row[f'{prefix}_playoff_before'] = round(confirmation.before[team_id], 3)
                row[f'{prefix}_playoff_after'] = round(after[team_id], 3)
            partner_ok = after[tid] >= confirmation.before[tid]
            row['confirmed'] = after[ours] > confirmation.before[ours] and after[tid] > confirmation.before[tid]
            confirmed += row['confirmed']
            row['confirmation_status'] = ('both_odds_rise' if row['confirmed'] else
                'partner_odds_lower' if not partner_ok else 'both_odds_did_not_rise')
            row['acceptance'].update(partner_playoff_not_lower=partner_ok, acceptable=partner_ok)
    teams = sorted(projected['teams'], key=lambda t: (
        -(t['record']['overall']['wins']+.5*t['record']['overall'].get('ties', 0))/max(1,
          sum(t['record']['overall'].get(k, 0) for k in ('wins', 'losses', 'ties'))),
        -t['record']['overall']['pointsFor'], t['id']))
    partners = [{'id': t['id'], 'name': t.get('name', 'Team'), 'standing': i,
                 'record': {k: t['record']['overall'].get(k, 0) for k in ('wins', 'losses', 'ties')},
                 'playoff_pct': round(confirmation.before[t['id']], 3),
                 'surplus': details[t['id']]['surplus'], 'need': details[t['id']]['need'],
                 'positions': details[t['id']]['positions']} for i, t in enumerate(teams, 1) if t['id'] != ours]
    estimated = []
    for entry in value.entries.values():
        points, source = player_value(_player(entry), scoring_items(projected), -1, projected['seasonId'])
        if source != 'season_projection_average':
            estimated.append({**_summary(entry), 'value': points, 'source': source})
    result = {'roster_version': roster_version, 'version': VERSION, 'private': True, 'season': account['season'],
        'generated_at': now.isoformat(), 'our_team_id': ours,
        'model': model_metadata(shrink), 'public_model': model_metadata(basis='public_v1'),
        'season_basis': season.PRIVATE_BASIS, 'season_forecast': confirmation.forecast,
        'injury_feed': reference(injuries) if injuries is not None else None,
        'playoff_weighting': {'weight':2,'source':'App rule','windows':playoff_windows,'dates_in_horizon':len(playoff_days)},
        'stream_model': stream_value.VERSION,
        'gain_basis': 'Playoff dates count twice (App rule). Private roster gains use role-lens means with v2 health/shrink; public and Market view retain their named lenses. ' + (f"Playoff odds are {forecast_model.SEASON_V21_VERSION} (ROS); points stay on the private season-v1 basis (shared availability)." if confirmation.promoted else f"Playoff odds fall back to the private season-v1 basis (shared availability): {confirmation.forecast['reason']}"),
        'estimated': estimated, 'edge_trades': edge_rows, 'send_out_trades': send_out,
        'player_lenses': [lenses[pid] for pid in sorted(lenses)],
        # value-read-v1 (display only): autopilot's corrected per-game value of every rostered player, the
        # trade whatif our-price basis, so rivals' players can be read against their market price.
        'our_prices': {str(pid): v for pid, v in prices.items() if v is not None},
        'edge_model': {'version': 'trade-role-v1', 'market_version': market_heat.VERSION,
                       'market_max_adjustment': market_heat.MAX_ADJUSTMENT,
                       'market_saturation_sd': market_heat.SATURATION_SD,
                       'priced_in_sd': market_heat.PRICED_IN_SD,
                       'rank_full_games': market_heat.RANK_FULL_GAMES,
                       'ownership_ceiling': market_heat.OWNERSHIP_CEILING,
                       'unnoticed_min_ppg': market_heat.UNNOTICED_MIN_PPG,
                       'additional_prior_games': trade_lenses.SHRINK_PRIOR,
                       'role_prior_games': 3, 'window_games': 3,
                       'history_coverage': history_coverage or {'source': 'cached observations only'},
                       'rostered_players': len(lenses),
                       'with_history': sum(p['recent_games'] > 0 for p in lenses.values())},
        'horizon': {'description': f'Next {((end-start).days+1)} dates starting after the ESPN scoring day; best legal daily lineups.',
                    'start': start.isoformat(), 'end': end.isoformat(), 'weeks': value.weeks},
        'trades': [r for r in rows if r['acceptance']['acceptable']],
        'flagged_trades': [r for r in rows if not r['acceptance']['acceptable']], 'partners': partners,
        'search': {'send_out_by_partner': send_out_search, 'by_partner': searched, 'pair_limit': PAIR_LIMIT, 'per_team_limit': PER_TEAM,
                   'edge_by_partner': edge_searched, 'edge_limit': EDGE_LIMIT,
                   'overall_limit': OVERALL, 'our_gain_min_exclusive': MIN_GAIN, 'partner_gain_floor': MIN_GAIN,
                   'runtime_seconds': round(time.perf_counter()-started, 3)},
        'confirmation': {'trials': trials, 'seed': seed, 'mode': 'balanced',
                         'edge_checked': min(EDGE_CONFIRM, len(edge_rows)),
                         'edge_confirmed': sum(r['edge_confirmed'] for r in edge_rows),
                         'checked': checked, 'confirmed': confirmed},
        'assumptions': [
            'Private, uncalibrated scenarios for our team only; no manager intent or acceptance probability is inferred.',
            'Edge scenarios use a conservatively shrunk recent-minutes/attempts model for all rostered players; missing role inputs retain the labeled baseline. Tiny samples, cached/missing history and fixed shooting efficiency cannot establish a predictive edge.',
            'Edge floors are partner public gain >= 0, partner perceived gain >= 1 and our private gain > 1 FPTS/week. Edge is our private minus our ESPN public gain; rank subtracts positive private uplift of priced-in incoming players times scheduled games/week. Confirmation requires our private odds to rise, both partner floors to hold and neither saved partner odds check to fall.',
            'Market heat uses ownership change only below 90% owned, and rank disagreement weighted by min(1, actual season games/10); a reliability-weighted component mean has a denominator floor of one to preserve damping. Perceived adjustment is bounded by 10% times usable component support. Unnoticed requires at least +1 private FPTS/game and nonpositive heat; heating requires positive ownership momentum below 90% owned or strong rank evidence after ten games. Heat above +1.5 flags priced_in. These are uncalibrated public-attention heuristics.',
            'Edge pitches contain only public ESPN averages, ownership/rank facts, public lineup gains, measured relative-need improvements and real-schedule counted games. Role observations are public too; only our shrunk interpretation is private. All role evidence and gaps stay in private_rationale/player_lenses, never public exports.',
            'ESPN season-projection averages and the real NBA schedule are held fixed; gains are FPTS/week over the stated horizon.',
            'Players missing season projections use the season model\'s existing recent-average fallback (listed in estimated), never zero or invented projections; they cannot be trade pieces.',
            'Current IR occupants and OUT players stay excluded from search values and trade pieces; policy IR holds are never traded or actually activated. Season confirmation weights every game by the shared matchup availability rule, including ESPN injury-feed return dates.',
            'Search starts tomorrow on the ESPN calendar; today and completed results do not change.',
            'All eligible 1-for-1 swaps are evaluated; 2-for-2 swaps use a 30% raw-value gap filter and a capped additive marginal-fit heuristic, so some useful swaps may be missed.',
            'Ranked by our gain with partner gain at least 1 FPTS/week; checked partner playoff decreases are retained only in flagged_trades.',
            'Confirmation reuses season.py balanced trials with identical random draws and fixed baseline form/live scores; changed rosters never rewrite historical form or saved season forecasts.',
            'Missing saved pregame form benchmarks use the season model\'s labeled retrospective expectations, not invented forecasts.',
            'Need and surplus rank excess empty starts and benched eligible games per slot against each position\'s league median (including us); at most two each, requiring at least one excess game per slot/week and 20% above median. Raw counts remain in positions; multi-position players can count in several positions.',
            'Weakest slot means lowest projected FPTS per slot per week; acceptance hints describe roster fit, not a manager\'s willingness to trade.',
            'Search uses rostered active players only. The public and Market search lenses keep ESPN-projection health (IR/OUT excluded now, available later): they model what partners see, not our private health view. Future transactions, new injuries, news and opponent effects are not modeled.'
        ]}
    from . import consolidation, trade_return, workbench
    saved = workbench.snapshot(
        payload, projected, schedule, ours, lenses, trade_lenses.cached_history(store, account, now),
        start, end, now.isoformat(), pool, policy=policy, form=form) | {'roster_version': roster_version,
            'model': model_metadata(shrink), 'public_model': model_metadata(basis='public_v1')}
    saved = trade_return.prepare(store.db, account, saved, schedule, reports(injuries), policy)
    try:
        scenarios = consolidation.load(store, account, saved, result, schedule=schedule)
        result['consolidation'] = consolidation.search(scenarios, result)
    except (ValueError, KeyError, FileNotFoundError) as error:
        result['consolidation'] = {'version': consolidation.VERSION,
                                   'error': str(error) if isinstance(error, ValueError) else 'Saved inputs unavailable.'}
    else:
        consolidation.freeze(store.db, account, scenarios, result['consolidation'])
    if saved.get('_return', {}).get('metadata'):
        result['trade_return'] = trade_return.Scenarios(saved).board()
        trade_return.freeze(store.db, account, saved)
    store.set_preference(f"workbench:{account['id']}:{account['season']}", saved)
    result = with_package_context(result)
    store.set_preference(f"trades:{account['id']}:{account['season']}", result)
    return result


def capture(*, now=None, client=None, scoreboard=None, weeks=HORIZON_WEEKS, trials=TRIALS, seed=71):
    now = now or datetime.now(timezone.utc)
    store = SQLiteStore()
    try:
        account = store.get_account()
        client = client or EspnClient(account['espn_s2'], account['swid'], account['league_id'], account['season'])
        payload = client.get_league(['mSettings', 'mTeam', 'mRoster', 'mMatchupScore', 'mScoreboard', 'mDraftDetail'])
        schedule = season.load_schedule(store, payload, account['season'], now=now, scoreboard=scoreboard)
        day = date.fromisoformat(schedule['first'])+timedelta(
            days=payload['scoringPeriodId']-payload['status'].get('firstScoringPeriod', 1))
        coverage = trade_lenses.refresh_history(store, account, day, now)
        from . import injury_feed
        return generate(store, account, payload, schedule, now=now, weeks=weeks, trials=trials, seed=seed,
                        history_coverage=coverage, pool=client.get_available_players(limit=1000),
                        injuries=injury_feed.capture(store.db, now))
    finally:
        store.close()


def report(store, *, now=None):
    from . import scouting
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {}
    account_id, year = accounts[0]
    from . import incoming
    offers = incoming.report(store, {'id': account_id, 'season': year}, now)
    saved = store.get_preference(f'trades:{account_id}:{year}', {})
    status = store.get_preference(f'trades_status:{account_id}:{year}', {})
    status = {**status, **roster_refresh.status(store, {'id': account_id, 'season': year}, 'trades')}
    if not saved:
        return {**offers, 'private': True, 'trades': [], 'flagged_trades': [], 'edge_trades': [],
                'send_out_trades': [], 'player_lenses': [], 'partners': [], 'scouting': {}, 'stale': True,
                'refresh': status, 'error': status.get('error')}
    from . import roster_versions
    membership = roster_versions.current(store, account_id, year)
    roster_changed = roster_versions.changed(saved, membership)
    if roster_changed:
        saved = {k: v for k, v in saved.items() if k not in ('trade_return', 'consolidation')}
        saved = {**saved, 'trades': [], 'flagged_trades': [], 'edge_trades': [], 'send_out_trades': [],
                 'player_lenses': [], 'partners': [], 'search': {}}
    schema_changed = saved.get('version') != VERSION
    if not schema_changed:
        saved = {**saved, 'send_out_trades': [points_only_odds(row) for row in saved.get('send_out_trades', [])]}
    age = ((now or datetime.now(timezone.utc))-datetime.fromisoformat(saved['generated_at'])).total_seconds()
    return {**with_package_context(saved), **offers, 'roster_changed': roster_changed, 'stale': roster_changed or schema_changed or age > MAX_AGE or bool(status.get('error')),
            'refresh': status, 'error': 'Roster membership changed; generate fresh trade analysis.' if roster_changed else 'Trade model changed; health-adjusted analysis refresh required.' if schema_changed else status.get('error'),
            'scouting': scouting.report(store, player_ids=scouting.trade_player_ids(saved), now=now)}


@roster_refresh.serialized
@jobs.tracked('trades')
def run_once(*, now=None, force=False):
    now = now or datetime.now(timezone.utc)
    store = SQLiteStore()
    try:
        accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
        if len(accounts) != 1:
            return None
        account_id, year = accounts[0]
        key = f'trades_status:{account_id}:{year}'
        account = {'id': account_id, 'season': year}
        requested, token = roster_refresh.claim(store, account, 'trades', now)
        if requested and not token:
            return None
        status = store.get_preference(key, {})
        saved = store.get_preference(f'trades:{account_id}:{year}', {})
        last = max((t for t in (status.get('last_attempt'), saved.get('generated_at')) if t),
                   key=datetime.fromisoformat, default=None)
        if not force and not token and last and (now-datetime.fromisoformat(last)).total_seconds() < MAX_AGE:
            return None
        store.set_preference(key, {'last_attempt': now.isoformat()})
        try:
            result = capture(now=now)
            store.set_preference(key, {'last_attempt': now.isoformat(), 'error': None})
            if token:
                roster_refresh.finish(store, account, 'trades', token, now, success=True)
            return result
        except Exception:
            traceback.print_exc()
            if token:
                roster_refresh.finish(store, account, 'trades', token, now, success=False)
            store.set_preference(key, {'last_attempt': now.isoformat(),
                                      'error': 'Trade refresh failed; retained ideas are stale.'})
            return None
    finally:
        store.close()


def next_delay(*, now=None):
    now = now or datetime.now(timezone.utc)
    store = SQLiteStore()
    try:
        accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
        if len(accounts) != 1:
            return MAX_AGE
        account_id, year = accounts[0]
        status = store.get_preference(f'trades_status:{account_id}:{year}', {})
        saved = store.get_preference(f'trades:{account_id}:{year}', {})
        last = max((t for t in (status.get('last_attempt'), saved.get('generated_at')) if t),
                   key=datetime.fromisoformat, default=None)
        return max(60, MAX_AGE-(now-datetime.fromisoformat(last)).total_seconds()+jittered(30)) if last else 60
    finally:
        store.close()


def worker():
    time.sleep(jittered(30))
    while True:
        try:
            run_once()
            delay = next_delay()
        except Exception:
            delay = MAX_AGE
        jobs.next_run('trades',delay)
        time.sleep(delay)
