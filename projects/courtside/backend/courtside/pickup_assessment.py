"""Private schedule-swap-v2 shadow decision support; no transactions or forecast writes."""
from itertools import combinations, permutations
import hashlib
import math
import random
from time import perf_counter

from espn.lineup import _match_scheduled, lineup_slot_counts
from .forecast_model import SOURCE
from .market import eligible_add, evaluate, positions_legal, scheduled_day
from . import add_path

# v2.1 (the owner, 2026-11-06): values on the caller's stated `basis` (Radar: autopilot's corrected
# per-game values), with the baseline rescored on that basis rather than taken from the legacy market.
# v2.2 (the owner, 2026-11-06): autopilot's rotating spots arrive droppable; rows carry the drop's card.
VERSION = 'schedule-swap-v2.2'
ADD_LIMIT = 8
ROW_LIMIT = 12
DEPTH_TRIALS = 256
DEPTH_SEED = 20261101


def depth_value(roster, slates, counts, now, *, shrink=1.0, trials=DEPTH_TRIALS, seed=DEPTH_SEED):
    """Paired availability draws; idealized knowledge before tip, not extra forecast points.

    Player/date streams are independent of roster membership and ordering, so unchanged
    players have identical draws in every candidate. No second availability policy.
    """
    fixed_totals, adaptive_totals = [0.0]*trials, [0.0]*trials
    for index, slate in enumerate(slates):
        available, slots = scheduled_day(roster, slates, counts, now, index, shrink=shrink)
        fixed = _match_scheduled(available, slots)
        draws = {}
        for p in available:
            key = f"{seed}:{slate['date']}:{p['player_id']}".encode()
            rng = random.Random(int.from_bytes(hashlib.sha256(key).digest()[:8], 'big'))
            draws[p['player_id']] = [rng.random() < p['p_play'] for _ in range(trials)]
        # ACTIVE rosters repeat the all-available pattern often; solve each mask once.
        cache = {}
        for trial in range(trials):
            mask = tuple(p['player_id'] for p in available if draws[p['player_id']][trial])
            if mask not in cache:
                playing = [p for p in available if p['player_id'] in mask]
                playing.sort(key=lambda p: (-p['mean'], p['player_id']))
                chosen = _match_scheduled(playing, slots)
                cache[mask] = (sum(p['mean'] for p in playing if p['player_id'] in fixed),
                               sum(p['mean'] for p in playing if p['player_id'] in chosen))
            fixed_total, adaptive_total = cache[mask]
            fixed_totals[trial] += fixed_total
            adaptive_totals[trial] += adaptive_total
    differences = [a-f for f, a in zip(fixed_totals, adaptive_totals)]
    mean = sum(differences)/trials
    se = math.sqrt(sum((d-mean)**2 for d in differences)/(trials-1)/trials)
    return {'depth_value': round(mean, 2), 'fixed_points': round(sum(fixed_totals)/trials, 2),
            'adaptive_points': round(sum(adaptive_totals)/trials, 2), 'standard_error': round(se, 2),
            'trials': trials, 'seed': seed}


def rank_key(candidate, matchup_first=True):
    """Path net only; retain the old argument for display-only form callers."""
    return (-candidate['net'], len(candidate['adds']),
            tuple(p['id'] for p in candidate['adds']), tuple(p['id'] for p in candidate['drops']))


def assess_pickups(roster, pool, slates, payload, now, rules, through, legacy, *, shrink=1.0, basis=None,
                   budget_seconds=None):
    """Eight leading adds and their 28 pairs, each constrained in the week planner.

    Drops and ordering use add-path's bounded keep-cost search.
    Only the final 12 rosters receive depth simulations; win assessment has its own
    shared five-row budget. All acquisitions are hypothetical immediate adds.
    budget_seconds stops starting new planner searches once spent (each takes seconds; 111 took 8.5 minutes
    on 2026-11-18); the rows ranked so far are kept and `truncated` says where it stopped.
    """
    started = perf_counter()
    result = {'version': VERSION, 'status': 'shadow', 'decision_support': True,
              'label': 'Changed assumptions; not validated against schedule-swap-v1 on saved results.',
              'mean_source': SOURCE, 'basis': basis, 'shrink': shrink, 'matchup_through': through,
              'remaining_acquisitions': rules.get('remaining_matchup'), 'candidates': [],
              'baseline': legacy['baseline'], 'missing_projections': legacy['missing_projections'],
              'blocked_reason': legacy.get('blocked_reason'),
              'depth_basis': 'Idealized availability known before each tip; independent player/game draws. Depth is separate from points and win chance.',
              'bounds': {'adds': ADD_LIMIT, 'drops': 3, 'rows': ROW_LIMIT, 'depth_trials': DEPTH_TRIALS,
                         'win_rows': 5, 'win_trials': 2000},
              'evaluated_rosters': 0, 'truncated': None}

    def spent():
        return budget_seconds is not None and perf_counter()-started > budget_seconds

    def finish():
        if result['blocked_reason'] or result['missing_projections']:
            result['status'] = 'blocked'
        result['runtime_ms'] = round((perf_counter()-started)*1000, 2)
        return result

    if result['blocked_reason'] or result['missing_projections']:
        return finish()
    if not slates or len(slates) > 7 or any(not isinstance(s.get('games'), dict) or s.get('schedule_error') for s in slates):
        result['blocked_reason'] = 'Seven-day schedule unavailable; no pickup benefit priced.'
        return finish()
    if not through:
        result['blocked_reason'] = 'Matchup calendar unverified'
        return finish()
    counts = lineup_slot_counts(payload)
    # The legacy market's baseline is on its own inputs; every gain here compares like with like.
    baseline = evaluate(roster, slates, counts, now, shrink=shrink)
    result['baseline'] = {**baseline, **depth_value(roster, slates, counts, now, shrink=shrink)}
    remaining = rules.get('remaining_matchup')
    if remaining is None:
        result['blocked_reason'] = 'Remaining matchup acquisitions unverified'
        return finish()
    if remaining < 1:
        result['blocked_reason'] = 'No adds remaining'
        return finish()
    result['ranking'] = 'keep_cost_net'
    owned = {p['id'] for p in roster}
    adds = sorted({p['id']: p for p in pool if eligible_add(p, owned)}.values(), key=lambda p: p['id'])

    def scenario(incoming, outgoing):
        changed = [p for p in roster if p['id'] not in {d['id'] for d in outgoing}]+list(incoming)
        if not positions_legal(changed, payload):
            return None
        # A pair must also have a legal acquisition order under position caps.
        if len(incoming) == 2 and not any(
                positions_legal([p for p in roster if p['id'] != d['id']]+[a], payload)
                for a in incoming for d in outgoing):
            return None
        alternative = evaluate(changed, slates, counts, now, shrink=shrink)
        result['evaluated_rosters'] += 1
        days = [{'date': a['date'], 'gain': round(a['points']-b['points'], 2)}
                for a, b in zip(alternative['days'], baseline['days'])]
        current = round(sum(d['gain'] for d in days if d['date'] <= through), 2)
        later = round(sum(d['gain'] for d in days if d['date'] > through), 2)
        return {'kind': 'pair' if len(incoming) == 2 else 'single', 'adds': list(incoming), 'drops': list(outgoing),
                'acquisitions': len(incoming), 'gain': round(alternative['points']-baseline['points'], 2),
                'matchup_gain': current, 'after_matchup_gain': later, 'days': days}

    def constrained(incoming):
        paths = []
        for order in permutations(incoming):
            path = add_path.build(roster, pool, slates, payload, now, rules, through,
                shrink=shrink, basis=basis,
                first=[{'add_id': a['id'], 'effective_date': slates[0]['date']} for a in order])
            if not path['blocked_reason'] and len(path['plan']['steps']) >= len(incoming):
                paths.append(path)
        if not paths:
            return None
        path = max(paths, key=lambda p: p['plan']['net'])
        outgoing = [s['drop'] for s in path['plan']['steps'][:len(incoming)]]
        row = scenario(incoming, outgoing)
        if row is not None:
            # Frozen scorecards retain their immediate-roster gains and days.
            # Selection is the planner's complete path, recorded beside them.
            row.update(net=path['plan']['net'], path=path['plan'],
                       keep_cost_spent=path['plan']['keep_cost_spent'])
        return row

    singles = []
    for index, add in enumerate(adds):
        if spent():
            result['truncated'] = f'Time budget ({budget_seconds:g}s) spent after {index} of {len(adds)} adds; no pairs.'
            break
        if (row := constrained((add,))) is not None:
            singles.append(row)
    singles.sort(key=rank_key)
    singles = singles[:ADD_LIMIT]
    result['add_pool'] = [c['adds'][0]['id'] for c in singles]
    candidates = list(singles)
    if remaining >= 2 and not result['truncated']:
        pairs = list(combinations(sorted((c['adds'][0] for c in singles), key=lambda p: p['id']), 2))
        for index, incoming in enumerate(pairs):
            if spent():
                result['truncated'] = f'Time budget ({budget_seconds:g}s) spent after {index} of {len(pairs)} pairs.'
                break
            if (row := constrained(incoming)) is not None:
                candidates.append(row)
    candidates.sort(key=rank_key)
    result['drop_pool'] = sorted({p['id'] for c in candidates for p in c['drops']})
    for candidate in candidates[:ROW_LIMIT]:
        changed = [p for p in roster if p['id'] not in {d['id'] for d in candidate['drops']}]+candidate['adds']
        depth = depth_value(changed, slates, counts, now, shrink=shrink)
        candidate.update(depth=depth, depth_value=depth['depth_value'],
                         depth_change=round(depth['depth_value']-result['baseline']['depth_value'], 2))
    result['candidates'] = candidates[:ROW_LIMIT]
    return finish()
