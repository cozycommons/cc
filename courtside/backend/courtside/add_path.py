"""Bounded, private add-path shadow. Pure captured-input planning; no execution."""
from datetime import date, datetime, timedelta
from functools import lru_cache
from itertools import combinations
import math
import json
from time import perf_counter

from espn.lineup import _starting_instances, lineup_slot_counts
from . import analytics_context, market
from .decision_policy import league_format
from .forecast_model import scoring_date
from .march import keep_term

# v1.1 (the owner, 2026-11-06): the caller supplies every value on one stated basis (`basis`); Radar and
# autopilot both pass autopilot's corrected per-game values, so the planner engine is unchanged.
# v1.2 (the owner, 2026-11-06): autopilot's rotating spots (rotating-spots-v1) arrive unprotected and
# droppable; steps carry the drop's `rotating` spot. Engine unchanged.
VERSION = 'add-path-v1.5'
KEEP_HORIZON_DAYS = 7  # Days after this matchup through the end of the next matchup week.
NODE_BUDGET = 6000


def price(p, through):
    end = date.fromisoformat(through)
    horizon_start = (end + timedelta(days=1)).isoformat()
    horizon_end = (end + timedelta(days=KEEP_HORIZON_DAYS)).isoformat()
    if 'keep_schedule' not in p:
        return dict(p)
    schedule = p['keep_schedule']
    dates = [(end + timedelta(days=i)).isoformat() for i in range(1, KEEP_HORIZON_DAYS+1)]
    # role-price-v1: a borrowed role's games after the teammate returns count at its factor; no card field prices
    # exactly as before.
    role = p.get('role_price')
    weight = (lambda d: role['factor'] if d >= role['from'] else 1.0) if role else (lambda d: 1)
    games = sum(weight(d) for d in dates if p['team'] in schedule[d]) if all(d in schedule for d in dates) else None
    value, replacement = p['keep_value'], p['replacement']
    # keep-cost-v2 (owner 2026-11-12): games-missed-v2.1 relative durability scales value; no card field
    # (durability off) prices exactly as keep-cost-v1. Unknown history carries factor 1.0.
    durability = p.get('keep_durability')
    factor = durability['factor'] if durability else 1.0
    # march-v1 (owner 2026-11-12): a weighted share of the player's March schedule edge, in points; no card
    # field (`--march off`) adds exactly nothing. The floor keeps keep cost nonnegative. v1.1: only March
    # days after this horizon count, so days priced above are not counted twice.
    march = p.get('keep_march')
    if march:
        march = {k: v for k, v in march.items() if k != 'daily_edge'} | {
            'term': keep_term(march, horizon_end), 'after': horizon_end}
    term = (march or {}).get('term') or 0.0
    cost = round(max(0, max(0, value*factor-replacement)*games + term), 2) \
        if games is not None and replacement is not None and value is not None else None
    components = {'value': value, 'replacement': replacement,
                  'games': round(games, 2) if games is not None else None, 'horizon': f'{horizon_start} through {horizon_end}'}
    if role:
        components['role'] = role
    if durability:
        components['durability'] = durability
    if march:
        components['march'] = march
    return {**p, 'keep_cost': cost, 'keep_components': components}

def _unlocked(card):
    return dict(card, lineup_locked=False, roster_locked=False)


def _integer(value):
    return (type(value) in {int, float} and math.isfinite(value)
            and value >= 0 and int(value) == value)


def _summary(days):
    return {**{key: round(sum(d[key] for d in days), 2) for key in
               ('points', 'credited_starts', 'empty_starts', 'benched_games')}, 'days': days}


def _choose(terminals, baseline, budget, dates_left):
    """Reserve is an app rule applied after the unreserved best-by-count curve."""
    best = max(terminals, key=lambda s: (s.get('objective', s['points']), -s['used'], -len(s['slots'])))
    reserve = 0
    marginal = None
    if (dates_left >= 3 and best['used'] == budget and budget
            and any(s['used'] < budget for s in terminals)):
        cheaper = max((s for s in terminals if s['used'] < budget),
                      key=lambda s: (s.get('objective', s['points']), -s['used'], -len(s['slots'])))
        marginal = round(best.get('objective', best['points'])-cheaper.get('objective', cheaper['points']), 2)
        if marginal < 15:
            best, reserve = cheaper, 1
    return best, {'reserve_adds': reserve, 'dates_left': dates_left,
                  'marginal_last_add': marginal, 'release_threshold': 15,
                  'basis': 'Reserve one with at least three scoring dates left unless last add gains 15 points.'}


def score_path(roster, pool, steps, days, payload, now, *, shrink=1.0, budget=7):
    """Validate a captured swap path against current cards, then price its residences.

    A saved incumbent is a lower bound only while every exact move remains legal.
    Captured step projections/protections never override fresh planner inputs.
    """
    counts = lineup_slot_counts(payload)
    owned = {p['id'] for p in roster}
    current = {p['id']: dict(p) for p in roster}
    available = {p['id']: p for p in pool}
    dropped, acquired, normalized, scored = set(), {}, [], []
    lock = analytics_context.deadline(payload, days, now)
    if len(steps) > budget:
        return None
    dates = [d['date'] for d in days]
    if any(s.get('kind', 'swap') != 'swap' or s.get('effective_date') not in dates
           or not s.get('drop') for s in steps):
        return None
    if [s['effective_date'] for s in steps] != sorted(s['effective_date'] for s in steps):
        return None
    for index, day in enumerate(days):
        for step in steps:
            if step['effective_date'] != day['date']:
                continue
            did, aid = step['drop']['id'], step['add']['id']
            if did not in current or aid not in available or aid in current or aid in dropped:
                return None
            drop, add = current[did], available[aid]
            if drop.get('never_drop') or acquired.get(did) == day['date']:
                return None
            check = _unlocked(drop) if index else dict(drop)
            if 'never_drop' in check:
                check.update(protected=bool(index == 0 and check.get('drop_locked_today')),
                             patient_hold=False, drop_after=None)
                if check.get('injury') == 'DAY_TO_DAY':
                    check['injury'] = 'ACTIVE'
            if not market.eligible_drops([check], days if index == 0 else [], now):
                return None
            if any(add.get(flag) for flag in ('denied', 'fraud_blocked', 'readded')):
                return None
            if not market.eligible_add(_unlocked(add) if index else add, set(current)):
                return None
            if index == 0 and lock['state'] != 'open':
                return None
            game = day['games'].get(add['team'])
            if index == 0 and game and (game['state'] != 'pre' or
                    datetime.fromisoformat(game['start'].replace('Z', '+00:00')) <= now):
                return None
            before = market.day_lineup([_unlocked(p) if index else dict(p) for p in current.values()],
                                       days, counts, now, index, shrink=shrink, as_of=scoring_date(now))
            del current[did]
            current[aid] = dict(add)
            if not market.positions_legal(list(current.values()), payload):
                return None
            dropped.add(did)
            acquired[aid] = day['date']
            after = market.day_lineup([_unlocked(p) if index else dict(p) for p in current.values()],
                                      days, counts, now, index, shrink=shrink, as_of=scoring_date(now))
            normalized.append({**step, 'drop': dict(drop), 'add': dict(add),
                               'submit_before': lock['deadline'] if index == 0 else
                                   'First tip of scoring date; reverify deadline and availability',
                               'gain': round(after['points']-before['points'], 2),
                               'fills_start': after['credited_starts'] > before['credited_starts'] and aid in after['starters'],
                               'conditional': index > 0, 'requires_owner_yes': True})
        players = [_unlocked(p) if index else dict(p) for p in current.values()]
        scored.append(market.day_lineup(players, days, counts, now, index,
                                        shrink=shrink, as_of=scoring_date(now)))
    spent = round(sum(p.get('keep_cost', 0) for p in roster if p['id'] not in current), 2)
    retained = round(sum(p.get('keep_cost', 0) for p in current.values() if p['id'] not in owned), 2)
    points = round(sum(d['points'] for d in scored), 2)
    return {'slots': tuple(sorted(owned & dropped)), 'holders': tuple(sorted(current)),
            'used': len(steps), 'steps': tuple(normalized), 'days': tuple(scored),
            'points': points, 'objective': round(points-spent+retained, 2),
            'keep_cost_spent': spent, 'keep_cost_retained': retained,
            'free': None, 'release': None}


def build(roster, pool, slates, payload, now, rules, through, *, shrink=1.0, basis=None, first_free_add=None, first=None,
          node_budget=None, margin=None):
    # node_budget overrides NODE_BUDGET for one caller (the free lane's whole-week check); callers that
    # loop over many builds (whatif, pickup rows, hold costs) keep the default.
    nodes_allowed = node_budget or NODE_BUDGET
    # role-price-v1 stream margin (owner 2026-11-15, `autopilot --role-trajectory`): choose the path with free
    # agents at `margin` of their value (the pool_x08 sensitivity), so a stream wins only beyond that
    # uncertainty; report it at full value. None (switch off, or no basis) searches exactly as before.
    if margin is None and isinstance(basis, dict):
        margin = basis.get('stream_margin')
    margin = margin if isinstance(margin, (int, float)) and 0 < margin < 1 else None
    # A prefix may constrain add, drop, date, or an empty-start fill. Later steps
    # remain free to compete on the same keep-cost objective and shared budget.
    prefix = [first] if isinstance(first, dict) else list(first or [])
    def matches(step, constraint):
        return (all(constraint.get(key) is None or (step.get(side) or {}).get('id') == constraint[key]
                    for key, side in (('add_id', 'add'), ('drop_id', 'drop')))
                and (not constraint.get('effective_date') or step['effective_date'] == constraint['effective_date'])
                and (not constraint.get('fills_start') or step.get('fills_start')))
    def satisfies(steps):
        return len(steps) >= len(prefix) and all(matches(s, c) for s, c in zip(steps, prefix))
    started = perf_counter()
    as_of = scoring_date(now)
    result = {'version': VERSION, 'status': 'shadow',
              'label': 'PRIVATE SHADOW; provisional bounded estimate. Owner yes required for every exact swap; keep-cost-v2 prices the next matchup week.',
              'as_of': now.isoformat(), 'matchup_through': through, 'basis': basis,
              'budget': {'cap': rules.get('cap'), 'used': rules.get('used_matchup'),
                         'remaining': rules.get('remaining_matchup'), 'reserve_adds': 0, 'source': rules.get('source')},
              'lock': {'state': 'unverified', 'earliest_effective_date': None},
              'pool': {'source': 'saved_available_pool', 'considered': len(pool), 'candidates': [], 'excluded': []},
              'baseline': None, 'curve': [],
              'plan': {'steps': [], 'gain': 0, 'keep_cost_spent': 0, 'keep_cost_retained': 0, 'net': 0, 'after_matchup_gain': None,
                       'without_top_target_gain': None, 'pool_x08_gain': None},
              'today_action': {'kind': 'hold'}, 'blocked_reason': None,
              'bounds': {'days': 7, 'flex_slots': 2, 'practical_drops': 3, 'pool_one_slot': 24,
                         'pool_two_slots': 14, 'node_budget': nodes_allowed,
                         'estimate': 'Exact within ranked targets when untruncated; suffix bounds relax no-readds only.'},
              'truncated': False, 'sensitivity_truncated': {}, 'runtime_ms': 0}

    def finish(reason=None):
        result['blocked_reason'] = reason
        result['status'] = 'blocked' if reason else 'shadow'
        if reason:
            result['today_action'] = {'kind': 'blocked', 'reason': reason}
        # Blocked captures perform no search; stable diagnostic for repeat captures.
        result['runtime_ms'] = 0 if reason else round((perf_counter()-started)*1000, 2)
        return result

    # Require the complete, contiguous verified matchup window; never silently clip it.
    try:
        end = date.fromisoformat(through)
        start_date = date.fromisoformat(as_of)
        length = (end-start_date).days+1
        if not 1 <= length <= 7:
            raise ValueError('horizon')
        expected = [(start_date+timedelta(days=i)).isoformat() for i in range(length)]
        if len({s['date'] for s in slates}) != len(slates):
            raise ValueError('duplicates')
        by_date = {s['date']: s for s in slates}
        days = [by_date[d] for d in expected]
        for slate in days:
            if not isinstance(slate.get('games'), dict) or slate.get('schedule_error'):
                raise ValueError('schedule')
            for game in slate['games'].values():
                tip = datetime.fromisoformat(game['start'].replace('Z', '+00:00'))
                if tip.tzinfo is None or game['state'] not in {'pre', 'in', 'post', 'final'}:
                    raise ValueError('timing')
    except (ValueError, TypeError, KeyError):
        return finish('Complete matchup calendar and schedule required (one to seven days).')

    # Two-tier cards opt in; legacy callers retain their existing protection semantics.
    horizon_start = (end + timedelta(days=1)).isoformat()
    horizon_end = (end + timedelta(days=KEEP_HORIZON_DAYS)).isoformat()
    pool = [p for p in pool if isinstance(p.get('projection'), (int, float)) and p.get('projection') > 0]
    result['replay_inputs'] = json.loads(json.dumps({'roster': roster, 'pool': pool, 'slates': slates, 'payload': payload,
                               'rules': rules, 'shrink': shrink, 'through': through, 'basis': basis}))
    roster, pool = [price(p, through) for p in roster], [price(p, through) for p in pool]
    result['keep_horizon'] = {'from': horizon_start, 'through': horizon_end}
    if any(p.get('keep_cost', 0) is None for p in roster+pool):
        return finish('Keep-cost horizon schedule or replacement unavailable.')
    def drop_ready(p):
        if 'never_drop' not in p:
            return p
        return dict(p, protected=p['never_drop'], patient_hold=False, drop_after=None)
    roster = [drop_ready(p) for p in roster]
    counts = lineup_slot_counts(payload)
    lock = analytics_context.deadline(payload, days, now)
    earliest = as_of if lock['state'] == 'open' else (start_date+timedelta(days=1)).isoformat()
    result['lock'] = {**lock, 'earliest_effective_date': earliest}
    if league_format(payload) != 'points':
        return finish('Category review needed.')
    if any(not isinstance(p.get('projection'), (float, int)) or not math.isfinite(p['projection']) for p in roster):
        return finish('Roster projections unverified.')
    capacity = len(_starting_instances(counts))+counts.get(12, 0)
    active = [p for p in roster if p['slot'] != 13]
    ir = [p for p in roster if p['slot'] == 13]
    from . import free_moves
    free_reserve = int(sum(bool(d['games']) for d in days) >= 3)
    route = free_moves.plan(roster, pool, days, payload, now, counts, rules=rules, reserve=free_reserve, shrink=shrink)
    if lock['state'] != 'open':
        route = {**route, 'kind': 'blocked', 'steps': [], 'reason': 'Roster locked; recheck tomorrow morning. ESPN refuses future IR moves.'}
    result['free_move'] = route
    if route['kind'] == 'lineup' and not prefix:
        result['today_action'] = {'kind': 'free_move', 'steps': [], 'execution': 'shadow'}
        return finish()
    if (len(active) != capacity or len(ir) > counts.get(13, 0) or
            any(p['injury'] not in {'OUT', 'INJURY_RESERVE'} for p in ir)):
        return finish('Roster capacity or IR conflict requires review.')
    if not market.positions_legal(roster, payload):
        return finish('Roster position limits require review.')
    # Every score uses the FULL schedule and fixed capture date (including OUT next game).
    baseline_days = [market.day_lineup(roster, days, counts, now, i, shrink=shrink, as_of=as_of)
                     for i in range(length)]
    baseline = result['baseline'] = _summary(baseline_days)
    cap, used, budget = (rules.get(k) for k in ('cap', 'used_matchup', 'remaining_matchup'))
    if (not all(_integer(v) for v in (cap, used, budget)) or used > cap or
            budget != cap-used or rules.get('counter_verified') is not True):
        return finish('Remaining matchup acquisition counter unverified or invalid.')
    if budget == 0:
        return finish('No adds remaining.')
    budget = int(budget)

    owned = {p['id'] for p in roster}
    observed = list(pool)  # Rank every captured reserve; the search retains its existing target/node bounds.
    # Preserve observed ownership order before deterministic candidate ranking.
    activation_ids = {c.get('add_id') for c in prefix if c.get('activation')}
    candidates = list({p['id']: _unlocked(p) for p in observed
                       if (market.eligible_add(_unlocked(p), owned) or p['id'] in activation_ids and p['id'] not in owned)
                       and math.isfinite(p['projection']) and not any(p.get(flag) for flag in ('denied', 'fraud_blocked', 'readded'))}.values())
    result['pool']['candidates'] = [p['id'] for p in candidates]
    result['pool']['excluded'] = [p['id'] for p in observed if p['id'] not in {a['id'] for a in candidates}]
    def drop_card(card, index):
        card = _unlocked(card) if index else dict(card)
        if 'never_drop' in card:
            card['protected'] = card['never_drop'] or (index == 0 and bool(card.get('drop_locked_today')))
            # DAY_TO_DAY is eligible for a proposed drop, while lineup scoring
            # continues to use its captured availability.
            if card.get('injury') == 'DAY_TO_DAY':
                card['injury'] = 'ACTIVE'
        expiry = card.get('drop_after')
        if expiry:
            tip = min((g['start'] for g in days[index]['games'].values()), default='')
            if tip and datetime.fromisoformat(expiry) < datetime.fromisoformat(tip.replace('Z', '+00:00')):
                card['protected'] = False
        return card

    possible = [drop_card(p, min(1, length-1)) for p in roster]
    possible = [dict(p, protected=False) if p.get('drop_after') else p for p in possible]
    drop_ids = {p['id'] for p in market.eligible_drops([_unlocked(p) for p in possible], [], now)}
    drops = sorted([p for p in roster if p['id'] in drop_ids],
                   key=lambda p: (p.get('keep_cost', p['projection']), p['id']))[:3]
    forced_drops = {c.get('drop_id') for c in prefix}
    drops += [p for p in roster if p['id'] in forced_drops & drop_ids and p not in drops]
    today_drops = {p['id'] for p in market.eligible_drops([drop_card(p, 0) for p in roster], days, now)}
    originals = {p['id']: p for p in roster+observed}
    # Normal paths and IR paths compete in the same search, on the same budget.
    subsets = [(subset, None, None) for size in (1, 2) for subset in combinations(drops, size)]
    if not ir and counts.get(13, 0) and len(active) == capacity:
        for out in active:
            back = ((out.get('injury_report') or {}).get('return_date') or '')[:10]
            try:
                valid_return = date.fromisoformat(back) > date.fromisoformat(as_of)
            except ValueError:
                valid_return = False
            if out['injury'] != 'OUT' or 13 not in out['eligible'] or not valid_return:
                continue
            for subset in [()] + [(p,) for p in drops]:
                # The returning player either releases the lane's holder, or a legal
                # stream holder. Releasing another player remains an owner proposal.
                for release in [out['id']] + [p['id'] for p in subset
                        if any(d['date'] == back and market.eligible_drops([drop_card(p, i)], [], now)
                               for i, d in enumerate(days))]:
                    subsets.append(((out,)+subset, {'out': out, 'back': back}, release))
    if first_free_add is not None:
        subsets = [row for row in subsets if row[1] is not None]
    if prefix:
        subsets = [row for row in subsets if row[1] is None]
    result['bounds']['drop_ids'] = [p['id'] for p in drops]

    def search(available, *, scale=1.0):
        nodes = 0
        def exhausted():
            nonlocal nodes
            if nodes >= cutoff:
                return True
            nodes += 1
            return False
        terminals = {}
        zero = {'slots': (), 'holders': (), 'used': 0, 'dropped': frozenset(),
                'free': None, 'release': None, 'steps': (), 'days': tuple(baseline_days), 'points': baseline['points']}
        if not prefix:
            terminals[(0, 0)] = zero
        truncated = False
        cutoff = nodes_allowed
        # Per-slot rosters only change through their holders. Cache all repeated legal starts.
        for subset_index, (subset, free, release) in enumerate(subsets):
            clipped = False
            if nodes >= nodes_allowed:
                truncated = True
                break
            # Give every practical subset a share; an expensive single-slot path
            # must not consume the entire node allowance before pairs are considered.
            cutoff = nodes + max(1, (nodes_allowed-nodes)//(len(subsets)-subset_index))
            slots = tuple(p['id'] for p in subset)
            fixed = [p for p in roster if p['id'] not in slots]
            if free:
                fixed.append(dict(free['out'], slot=13))
            cards = {p['id']: p for p in roster+available}
            score_cache, legal_cache = {}, {}

            def players(holders, index=0):
                current = list(fixed)
                returned = free and days[index]['date'] >= free['back']
                if returned:
                    current = [dict(p, slot=12) if p['id'] == free['out']['id'] else p for p in current]
                for slot, pid in zip(slots, holders):
                    if free and (pid == free['out']['id'] or returned and slot == release):
                        continue
                    current.append(cards[pid])
                return current

            def legal(holders, index=0):
                key = holders, bool(free and days[index]['date'] >= free['back'])
                if key not in legal_cache:
                    legal_cache[key] = market.positions_legal(players(holders, index), payload)
                return legal_cache[key]

            def score(holders, index):
                key = (holders, index)
                if key not in score_cache:
                    # Reset stale capture locks only on conditional future dates. Pool means
                    # scale locally for sensitivity, without changing roster means or shrink.
                    current = [(_unlocked(p) if index else dict(p)) for p in players(holders, index)]
                    for p in current:
                        if p['id'] not in owned:
                            p['projection'] *= scale
                    score_cache[key] = market.day_lineup(current, days, counts, now, index,
                                                        shrink=shrink, as_of=as_of)
                return score_cache[key]

            def complete(state, index):
                if any(not legal(state['holders'], j) for j in range(index, length)):
                    return -math.inf
                tail = tuple(score(state['holders'], j) for j in range(index, length))
                full = {**state, 'days': state['days']+tail,
                        'points': round(sum(d['points'] for d in state['days']+tail), 2)}
                final_roster = players(state['holders'], length-1)
                final_ids = {p['id'] for p in final_roster}
                # Moving an incumbent to IR spends nothing; a return may release a holder.
                spent = sum(p.get('keep_cost', 0) for p in roster if p['id'] not in final_ids)
                retained = scale*sum(p.get('keep_cost', 0) for p in final_roster if p['id'] not in owned)
                full.update(keep_cost_spent=round(spent, 2), keep_cost_retained=round(retained, 2),
                            objective=round(full['points']-spent+retained, 2))
                if free and not any(step.get('kind') == 'ir_add' for step in state['steps']):
                    return full['objective']
                if not satisfies(state['steps']):
                    return full['objective']
                key = (len(slots), state['used'])
                old = terminals.get(key)
                if old is None or full['objective'] > old.get('objective', old['points']):
                    terminals[key] = full
                return full['objective']

            # Rank the best contiguous residence, not an immediate whole-week hold.
            # A late specialist must not pay for incumbent games before its acquisition.
            ranked = []
            for add in available:
                if exhausted():
                    clipped = True
                    break
                best = -math.inf
                for slot in range(len(slots)):
                    holders = tuple(add['id'] if j == slot else pid for j, pid in enumerate(slots))
                    if legal(holders):
                        running = interval_best = 0.0
                        for i in range(length):
                            if days[i]['date'] < earliest:
                                continue
                            delta = score(holders, i)['points']-baseline_days[i]['points']
                            running = max(0.0, running+delta)
                            interval_best = max(interval_best, running)
                        best = max(best, interval_best)
                ranked.append((best, add['id']))
            targets = [pid for _, pid in sorted(ranked, key=lambda x: (-x[0], x[1]))
                       [:24 if len(slots) == 1 else 14]]
            targets += [c['add_id'] for c in prefix if c.get('add_id') in {p['id'] for p in available} and c['add_id'] not in targets]
            initial = {'free': free, 'release': release, 'slots': slots, 'holders': slots, 'used': 0, 'dropped': frozenset(),
                       'steps': (), 'days': (), 'points': 0}
            complete(initial, 0)

            @lru_cache(None)
            def single_moves(before_holders, index):
                slate = days[index]
                if slate['date'] < earliest:
                    return ()
                previous = {'holders': before_holders}
                moves = []
                for slot, drop_id in enumerate(before_holders):
                    if free and free['out']['id'] in before_holders and slot != 0:
                        continue
                    drop = cards[drop_id]
                    opening = bool(free and drop_id == free['out']['id'])
                    if free and slate['date'] >= free['back'] and slots[slot] == release:
                        continue
                    if opening and (slate['date'] >= free['back'] or
                            index == 0 and (drop.get('lineup_locked') or drop.get('roster_locked'))):
                        continue
                    if not opening and not market.eligible_drops([drop_card(originals.get(drop_id, drop), index)], [], now):
                        continue
                    if index == 0 and not opening and drop_id not in today_drops and not drop.get('drop_after'):
                        continue
                    for add_id in targets:
                        if add_id in previous['holders']:
                            continue
                        add = cards[add_id]
                        if opening and first_free_add is not None and add_id != first_free_add:
                            continue
                        if index == 0:
                            observed_add = originals[add_id]
                            if (observed_add.get('lineup_locked') or observed_add.get('roster_locked')):
                                continue
                            game = slate['games'].get(add['team'])
                            if game and (game['state'] != 'pre' or datetime.fromisoformat(game['start'].replace('Z', '+00:00')) <= now):
                                continue
                        moved = tuple(add_id if j == slot else pid for j, pid in enumerate(previous['holders']))
                        if not legal(moved, index):
                            continue
                        before = score(previous['holders'], index)
                        after = score(moved, index)
                        if opening and (after['credited_starts'] <= before['credited_starts'] or add_id not in after['starters']):
                            continue
                        step = {'effective_date': slate['date'],
                                'submit_before': lock['deadline'] if index == 0 else 'First tip of scoring date; reverify deadline and availability',
                                'add': dict(add), 'drop': None if opening else dict(drop), 'credited_games': [],
                                'kind': 'ir_add' if opening else 'swap',
                                **({'ir': free['out'], 'return_date': free['back']} if opening else {}),
                                'submit_after': originals.get(drop_id, drop).get('drop_after'),
                                'gain': round(after['points']-before['points'], 2),
                                'gain_basis': 'Marginal credited points on effective date; plan gain prices all scoring dates once.',
                                'conditional': index > 0 or bool(drop.get('drop_after') and datetime.fromisoformat(drop['drop_after']) > now), 'requires_trade_review': drop_id in owned,
                                'requires_owner_yes': True}
                        step['fills_start'] = after['credited_starts'] > before['credited_starts'] and add_id in after['starters']

                        moves.append((moved, step, slot))
                return tuple(moves)

            @lru_cache(None)
            def edges(holders, index):
                transitions = [(holders, (), frozenset())]
                frontier = transitions
                seen = set()
                for _ in range(min(len(slots), budget)):
                    expanded = []
                    for before, steps, changed in frontier:
                        for after, step, slot in single_moves(before, index):
                            if slot in changed:
                                continue
                            path = steps + (step,)
                            key = (after, changed | {slot}, tuple(s['add']['id'] for s in path) if prefix else ())
                            if key not in seen:
                                seen.add(key)
                                expanded.append((after, path, changed | {slot}))
                    transitions.extend(expanded)
                    frontier = expanded
                return tuple((h, ss, score(h, index)['points']) for h, ss, _ in transitions if legal(h, index))

            def terminal_cost(holders):
                final = players(holders, length-1)
                ids = {p['id'] for p in final}
                return (round(scale*sum(p.get('keep_cost', 0) for p in final if p['id'] not in owned), 2)
                        - round(sum(p.get('keep_cost', 0) for p in roster if p['id'] not in ids), 2))

            @lru_cache(None)
            def upper(holders, index, remaining, used):
                # Relax only no-readds. The resulting exact-count suffix is an
                # admissible upper bound, never a transaction or a scored plan.
                if remaining > (length-index)*len(slots):
                    return -math.inf
                if remaining == 0:
                    if used < len(prefix) or any(not legal(holders, j) for j in range(index, length)):
                        return -math.inf
                    return sum(score(holders, j)['points'] for j in range(index, length)) + terminal_cost(holders)
                best = -math.inf
                for after, steps, day_points in edges(holders, index):
                    n = len(steps)
                    if n > remaining:
                        continue
                    if prefix and any(used+j < len(prefix) and not matches(step, prefix[used+j])
                           for j, step in enumerate(steps)):
                        continue
                    value = day_points + upper(after, index+1, remaining-n, min(len(prefix), used+n))
                    best = max(best, value)
                return best

            # Solve each adds-used stratum against its own incumbent. A relaxed
            # suffix bound proves pruning safe even when the paths cannot re-add.
            for total in range(1, min(budget, length*len(slots))+1):
                seen = {}
                def visit(state, index):
                    nonlocal clipped
                    remaining = total-state['used']
                    bound = round(state['points'] + upper(state['holders'], index, remaining, min(len(prefix), state['used'])), 2)
                    incumbent = terminals.get((len(slots), total))
                    if bound == -math.inf or incumbent and bound <= incumbent['objective']:
                        return
                    if exhausted():
                        clipped = True
                        return
                    if index == length:
                        complete(state, index)
                        return
                    key = (index, state['holders'], state['used'], state['dropped'])
                    if seen.get(key, -math.inf) >= state['points']:
                        return
                    seen[key] = state['points']
                    choices = []
                    for after, steps, day_points in edges(state['holders'], index):
                        if len(steps) > remaining or not legal(after, index):
                            continue
                        dropped = state['dropped']
                        valid = True
                        for j, step in enumerate(steps):
                            if step['add']['id'] in dropped or (state['used']+j < len(prefix)
                                    and not matches(step, prefix[state['used']+j])):
                                valid = False
                                break
                            drop = step.get('drop') or step.get('ir')
                            dropped = dropped | {drop['id']}
                        if not valid:
                            continue
                        day = score(after, index)
                        advanced = {**state, 'holders': after, 'used': state['used']+len(steps),
                                    'dropped': dropped, 'steps': state['steps']+steps,
                                    'days': state['days']+(day,), 'points': state['points']+day['points']}
                        value = advanced['points'] + upper(after, index+1, total-advanced['used'], min(len(prefix), advanced['used']))
                        choices.append((value, advanced))
                    for _, advanced in sorted(choices, key=lambda row: (-row[0], -row[1]['used'])):
                        visit(advanced, index+1)
                        if clipped:
                            break
                visit(initial, 0)
                if clipped:
                    break
            truncated |= clipped
        return list(terminals.values()), truncated

    terminals, clipped = search(candidates, scale=margin or 1.0)
    seed = None
    if first_free_add is None and isinstance(basis, dict) and basis.get('seed_steps'):
        # Scored on the same basis as the search: free agents at the margin when it is on.
        scaled = [dict(p, projection=p['projection']*margin, keep_cost=p.get('keep_cost', 0)*margin) if margin else p
                  for p in candidates]
        seed = score_path(roster, scaled, basis['seed_steps'], days, payload, now,
                          shrink=shrink, budget=budget)
        if seed and satisfies(seed['steps']):
            terminals.append(seed)
        else:
            seed = None
    if not terminals:
        result['truncated'] = clipped
        return finish('Required first-step search incomplete within node budget.' if clipped else
                      'No feasible path for the required first step.')
    result['seed_accepted'] = seed is not None
    result['truncated'] = clipped
    result['curve'] = [{'flex_slots': len(s['slots']), 'adds_used': s['used'],
                        'gain': round(s['points']-baseline['points'], 2),
                        'credited_start_gain': round(sum(d['credited_starts'] for d in s['days'])-baseline['credited_starts'], 2)}
                       for s in sorted(terminals, key=lambda s: (len(s['slots']), s['used']))]
    scoring_dates = sum(s['date'] >= earliest and bool(s['games']) for s in days)
    selected, reserve = _choose(terminals, baseline, budget, scoring_dates)
    # Preserve the feasible incumbent under the new objective even when the
    # bounded search or reserve heuristic would otherwise return a worse path.
    if seed and seed['objective'] > selected.get('objective', selected['points']):
        selected = seed
        reserve = {**reserve, 'reserve_adds': 0, 'basis': 'Feasible captured path lower bound.'}
    result['reserve_decision'] = reserve
    result['budget']['reserve_adds'] = reserve['reserve_adds']
    unscaled = {p['id']: p for p in candidates}

    def replay(steps, scale):
        """The selected path's residences day by day with free agents at `scale`, no reoptimization:
        (days, each step's marginal points on its date, the final roster ids)."""
        current = {p['id']: dict(p) for p in roster}
        out, gains = [], []

        def lineup(index):
            players = [(_unlocked(p) if index else dict(p)) for p in current.values()]
            for p in players:
                if p['id'] not in owned:
                    p['projection'] *= scale
            return market.day_lineup(players, days, counts, now, index, shrink=shrink, as_of=as_of)
        for index, slate in enumerate(days):
            for step in steps:
                if step['effective_date'] == slate['date']:
                    before = lineup(index)['points'] if margin else None
                    if step.get('kind') == 'ir_add':
                        current[step['ir']['id']]['slot'] = 13
                    else:
                        current.pop(step['drop']['id'])
                    current[step['add']['id']] = dict(unscaled.get(step['add']['id'], step['add']))
                    if margin:
                        gains.append(round(lineup(index)['points'] - before, 2))
            if selected.get('free') and slate['date'] >= selected['free']['back']:
                out_id = selected['free']['out']['id']
                holder = selected['release']
                for step in steps:
                    if step['effective_date'] <= slate['date'] and (step.get('kind') == 'ir_add' and holder == out_id or step.get('drop') and step['drop']['id'] == holder):
                        holder = step['add']['id']
                current.pop(holder, None)
                current[out_id]['slot'] = 12
            out.append(lineup(index))
        return out, gains, set(current)

    if margin:
        # Chosen at the margin; reported at full value. The step dicts get the unscaled cards back.
        steps_full = [dict(s, add=dict(unscaled.get(s['add']['id'], s['add']))) for s in selected['steps']]
        full_days, gains, final_ids = replay(steps_full, 1.0)
        for step, gain in zip(steps_full, gains):
            step.update(gain_at_margin=step['gain'], gain=gain)
        points = round(sum(d['points'] for d in full_days), 2)
        retained = round(sum(unscaled[i].get('keep_cost', 0) for i in final_ids if i not in owned and i in unscaled), 2)
        spent = selected.get('keep_cost_spent', 0)
        selected = {**selected, 'steps': tuple(steps_full), 'days': tuple(full_days), 'points': points,
                    'keep_cost_retained': retained, 'objective': round(points - spent + retained, 2),
                    'margin_objective': selected.get('objective', selected['points'])}
        result['plan']['margin'] = {'pool': margin, 'version': 'role-price-v1',
                                    'net': round(selected['margin_objective'] - baseline['points'], 2),
                                    'basis': 'Path chosen with free agents at this share of value; gains shown at full value.'}
    result['plan'].update(steps=[dict(s) for s in selected['steps']],
                          days=list(selected['days']),
                          gain=round(selected['points']-baseline['points'], 2),
                          keep_cost_spent=selected.get('keep_cost_spent', 0),
                          keep_cost_retained=selected.get('keep_cost_retained', 0),
                          net=round(selected.get('objective', selected['points'])-baseline['points'], 2))
    # Attribute credited games only for each holder's residence, never to a later add.
    steps = result['plan']['steps']
    if steps and steps[0].get('kind') == 'ir_add':
        first_free = steps[0]
        first_free.update(reactivation_drop=first_free['add'], reactivation_cost=0)
        result['plan']['free_steps'] = [first_free]
        result['free_move'] = {**route, 'kind': 'ir_add', 'steps': [first_free],
            'gain': result['plan']['gain'], 'days': result['plan']['days'],
            'return_action': {'date': selected['free']['back'], 'release_slot': selected['release'],
                              'requires_owner_yes': selected['release'] != selected['free']['out']['id']}}
    elif route['kind'] == 'ir_add':
        result['free_move'] = {**route, 'kind': 'blocked', 'steps': [], 'reason': 'Best whole-matchup path starts with a paid move or waiting.'}
    for i, step in enumerate(steps):
        stop = next((s['effective_date'] for s in steps[i+1:] if s.get('drop') and s['drop']['id'] == step['add']['id']), '9999-12-31')
        step['credited_games'] = [d['date'] for d in selected['days'] if step['effective_date'] <= d['date'] < stop and step['add']['id'] in d['starters']]
    today = [s for s in steps if s['effective_date'] == as_of]
    result['today_action'] = ({'kind': 'free_move' if today and today[0].get('kind') == 'ir_add' else 'add', 'steps': today, 'execution': 'shadow', 'requires_owner_yes': True}
                              if today else {'kind': 'reserve' if reserve['reserve_adds'] else 'hold'})
    result['sensitivity_reasons'] = {}
    result['sensitivity_reasons']['after_matchup_gain'] = 'Not priced beyond the verified matchup horizon.'
    conditional = next((s for s in steps if s['conditional']), None)
    # Score the actual selected path rather than optimize a different path. This
    # is a conservative sensitivity: it cannot borrow gain from another swap.
    reduced_days = replay(steps, .8)[0]
    cut = len(reduced_days) != length
    result['sensitivity_truncated']['pool_x08_gain'] = cut
    result['sensitivity_basis'] = 'Selected path replay; pool projections x0.8, no reoptimization.'
    if cut:
        result['sensitivity_reasons']['pool_x08_gain'] = 'Selected-path sensitivity exceeded its independent budget.'
    else:
        result['plan']['pool_x08_gain'] = round(sum(d['points'] for d in reduced_days)-baseline['points'], 2)
    for key, removed, scale in [('without_top_target_gain', conditional['add']['id'] if conditional else None, 1.0)]:
        if key == 'without_top_target_gain' and removed is None:
            result['sensitivity_reasons'][key] = 'No conditional target.'
        elif clipped:
            result['sensitivity_reasons'][key] = 'Node budget exhausted.'
        else:
            # With the margin on this compares to plan['margin']['net'] basis: alternatives search at the margin.
            alternatives, cut = search([p for p in candidates if p['id'] != removed], scale=margin or scale)
            result['sensitivity_truncated'][key] = cut
            if cut:
                result['sensitivity_reasons'][key] = 'Sensitivity incomplete within node budget.'
            else:
                if not alternatives:
                    result['sensitivity_reasons'][key] = 'No feasible constrained alternative.'
                    continue
                chosen, _ = _choose(alternatives, baseline, budget, scoring_dates)
                result['plan'][key] = round(chosen['points']-baseline['points'], 2)
    # Keep the existing paired-swap projection for consumers that require a drop.
    # path_steps is the complete ordered decision, including the free first step.
    result['plan']['path_steps'] = result['plan']['steps']
    result['plan']['steps'] = [s for s in result['plan']['path_steps'] if s.get('drop')]
    return finish()
