# Frozen add-path-v1.3 from f4c3c53, offline comparison only.
# Imports adapted to allow loading outside the runtime package.
"""Bounded, private add-path shadow. Pure captured-input planning; no execution."""
from datetime import date, datetime, timedelta
from itertools import combinations
import math
from time import perf_counter

from espn.lineup import _starting_instances, lineup_slot_counts
from courtside import analytics_context, market
from courtside.decision_policy import league_format
from courtside.forecast_model import scoring_date

# v1.1 (the owner, 2026-11-06): the caller supplies every value on one stated basis (`basis`); Radar and
# autopilot both pass autopilot's corrected per-game values, so the planner engine is unchanged.
# v1.2 (the owner, 2026-11-06): autopilot's rotating spots (rotating-spots-v1) arrive unprotected and
# droppable; steps carry the drop's `rotating` spot. Engine unchanged.
VERSION = 'add-path-v1.3'
WALL_SECONDS = 2.0
SENSITIVITY_SECONDS = .25  # Independent allowance for at most seven fixed-path lineups.
BEAM = 120  # Per adds-used stratum; never let spending crowd out waiting.
BEAM_TOTAL = 3000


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
    best = max(terminals, key=lambda s: (s['points'], -s['used'], -len(s['slots'])))
    reserve = 0
    marginal = None
    if dates_left >= 3 and best['used'] == budget and budget:
        cheaper = max((s for s in terminals if s['used'] < budget),
                      key=lambda s: (s['points'], -s['used'], -len(s['slots'])))
        marginal = round(best['points']-cheaper['points'], 2)
        if marginal < 15:
            best, reserve = cheaper, 1
    return best, {'reserve_adds': reserve, 'dates_left': dates_left,
                  'marginal_last_add': marginal, 'release_threshold': 15,
                  'basis': 'Reserve one with at least three scoring dates left unless last add gains 15 points.'}


def build(roster, pool, slates, payload, now, rules, through, *, shrink=1.0, basis=None, first_free_add=None):
    started = perf_counter()
    # Leave a small allowance for materializing the selected plan and diagnostics.
    expires = started + max(0, WALL_SECONDS-.02)
    as_of = scoring_date(now)
    result = {'version': VERSION, 'status': 'shadow',
              'label': 'PRIVATE SHADOW; provisional bounded estimate. Owner yes required for every exact swap; incumbent drop long-term cost unpriced.',
              'as_of': now.isoformat(), 'matchup_through': through, 'basis': basis,
              'budget': {'cap': rules.get('cap'), 'used': rules.get('used_matchup'),
                         'remaining': rules.get('remaining_matchup'), 'reserve_adds': 0, 'source': rules.get('source')},
              'lock': {'state': 'unverified', 'earliest_effective_date': None},
              'pool': {'source': 'top100_by_ownership', 'considered': min(100, len(pool)), 'candidates': [], 'excluded': []},
              'baseline': None, 'curve': [],
              'plan': {'steps': [], 'gain': 0, 'after_matchup_gain': None,
                       'without_top_target_gain': None, 'pool_x08_gain': None},
              'today_action': {'kind': 'hold'}, 'blocked_reason': None,
              'bounds': {'days': 7, 'flex_slots': 2, 'practical_drops': 3, 'pool_one_slot': 24,
                         'pool_two_slots': 14, 'beam': BEAM, 'wall_seconds': WALL_SECONDS,
                         'sensitivity_wall_seconds': SENSITIVITY_SECONDS,
                         'estimate': 'Bounded beam estimate; no guaranteed mathematical optimum or upper bound.'},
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
        first = date.fromisoformat(as_of)
        length = (end-first).days+1
        if not 1 <= length <= 7:
            raise ValueError('horizon')
        expected = [(first+timedelta(days=i)).isoformat() for i in range(length)]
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

    counts = lineup_slot_counts(payload)
    lock = analytics_context.deadline(payload, days, now)
    earliest = as_of if lock['state'] == 'open' else (first+timedelta(days=1)).isoformat()
    result['lock'] = {**lock, 'earliest_effective_date': earliest}
    if league_format(payload) != 'points':
        return finish('Category review needed.')
    if any(not isinstance(p.get('projection'), (float, int)) or not math.isfinite(p['projection']) for p in roster):
        return finish('Roster projections unverified.')
    capacity = len(_starting_instances(counts))+counts.get(12, 0)
    active = [p for p in roster if p['slot'] != 13]
    ir = [p for p in roster if p['slot'] == 13]
    from courtside import free_moves
    free_reserve = int(sum(bool(d['games']) for d in days) >= 3)
    route = free_moves.plan(roster, pool, days, payload, now, counts, rules=rules, reserve=free_reserve, shrink=shrink)
    if lock['state'] != 'open':
        route = {**route, 'kind': 'blocked', 'steps': [], 'reason': 'Roster locked; recheck tomorrow morning. ESPN refuses future IR moves.'}
    result['free_move'] = route
    if route['kind'] == 'lineup':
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
    beam_per_count = min(BEAM, max(1, BEAM_TOTAL//(min(budget, 2*length)+1)))
    result['bounds'].update(beam_per_add_count=beam_per_count, beam_total_max=BEAM_TOTAL)

    owned = {p['id'] for p in roster}
    observed = list(pool[:100])  # Existing capture is ownership sorted; never fetch or expand it.
    # Preserve observed ownership order if the ranking budget expires mid-pool.
    candidates = list({p['id']: _unlocked(p) for p in observed
                       if market.eligible_add(_unlocked(p), owned)
                       and math.isfinite(p['projection']) and not any(p.get(flag) for flag in ('denied', 'fraud_blocked', 'readded'))}.values())
    result['pool']['candidates'] = [p['id'] for p in candidates]
    result['pool']['excluded'] = [p['id'] for p in observed if p['id'] not in {a['id'] for a in candidates}]
    def drop_card(card, index):
        card = _unlocked(card) if index else dict(card)
        expiry = card.get('drop_after')
        if expiry:
            tip = min((g['start'] for g in days[index]['games'].values()), default='')
            if tip and datetime.fromisoformat(expiry) < datetime.fromisoformat(tip.replace('Z', '+00:00')):
                card['protected'] = False
        return card

    possible = [dict(p, protected=False) if p.get('drop_after') else p for p in roster]
    drop_ids = {p['id'] for p in market.eligible_drops([_unlocked(p) for p in possible], [], now)}
    drops = sorted([p for p in roster if p['id'] in drop_ids],
                   key=lambda p: (p['projection'], p['id']))[:3]
    today_drops = {p['id'] for p in market.eligible_drops(roster, days, now)}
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
    result['bounds']['drop_ids'] = [p['id'] for p in drops]

    def search(available, *, scale=1.0, deadline=expires):
        terminals = {}
        zero = {'slots': (), 'holders': (), 'used': 0, 'dropped': frozenset(),
                'free': None, 'release': None, 'steps': (), 'days': tuple(baseline_days), 'points': baseline['points']}
        terminals[(0, 0)] = zero
        truncated = False
        # Per-slot rosters only change through their holders. Cache all repeated legal starts.
        for subset_index, (subset, free, release) in enumerate(subsets):
            clipped = False
            if perf_counter() >= deadline:
                truncated = True
                break
            # Give every practical subset a share; an expensive single-slot path
            # must not consume the entire allowance before pairs are considered.
            cutoff = min(deadline, perf_counter()+(deadline-perf_counter())/(len(subsets)-subset_index))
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
                if free and not any(step.get('kind') == 'ir_add' for step in state['steps']):
                    return full['points']
                key = (len(slots), state['used'])
                old = terminals.get(key)
                if old is None or full['points'] > old['points']:
                    terminals[key] = full
                return full['points']

            # Rank the best contiguous residence, not an immediate whole-week hold.
            # A late specialist must not pay for incumbent games before its acquisition.
            ranked = []
            for add in available:
                if perf_counter() >= cutoff:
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
            initial = {'free': free, 'release': release, 'slots': slots, 'holders': slots, 'used': 0, 'dropped': frozenset(),
                       'steps': (), 'days': (), 'points': 0}
            complete(initial, 0)
            beam = [initial]
            for index, slate in enumerate(days):
                next_states = {}
                for state in beam:
                    if perf_counter() >= cutoff:
                        clipped = True
                        break
                    # Hold is unconditional. Two moves use distinct slots at daily start;
                    # both acquisition orders are explored and each intermediate is legal.
                    transitions = [(state, frozenset())]
                    frontier = [(state, frozenset())]
                    if slate['date'] >= earliest:
                        for _ in range(min(len(slots), budget-state['used'])):
                            expanded = []
                            for previous, changed in frontier:
                                for slot, drop_id in enumerate(previous['holders']):
                                    if slot in changed or free and free['out']['id'] in previous['holders'] and slot != 0:
                                        continue
                                    drop = cards[drop_id]
                                    opening = bool(free and drop_id == free['out']['id'])
                                    if free and slate['date'] >= free['back'] and slots[slot] == release:
                                        continue
                                    if opening and (previous['used'] or slate['date'] >= free['back'] or
                                            index == 0 and (drop.get('lineup_locked') or drop.get('roster_locked'))):
                                        continue
                                    if not opening and not market.eligible_drops([drop_card(originals.get(drop_id, drop), index)], [], now):
                                        continue
                                    if index == 0 and not opening and drop_id not in today_drops and not drop.get('drop_after'):
                                        continue
                                    for add_id in targets:
                                        if perf_counter() >= cutoff:
                                            clipped = True
                                            break
                                        if add_id in previous['holders'] or add_id in previous['dropped']:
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
                                        holders = tuple(add_id if j == slot else pid for j, pid in enumerate(previous['holders']))
                                        if not legal(holders, index):
                                            continue
                                        before = score(previous['holders'], index)
                                        after = score(holders, index)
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
                                        moved = {**previous, 'holders': holders, 'used': previous['used']+1,
                                                 'dropped': previous['dropped'] | {drop_id},
                                                 'steps': previous['steps']+(step,)}
                                        expanded.append((moved, changed | {slot}))
                                    if clipped:
                                        break
                                if clipped:
                                    break
                            transitions.extend(expanded)
                            frontier = expanded
                            if clipped:
                                break
                    for candidate, _ in transitions:
                        if not legal(candidate['holders'], index):
                            continue
                        day_score = score(candidate['holders'], index)
                        advanced = {**candidate, 'days': candidate['days']+(day_score,)}
                        value = complete(advanced, index+1)
                        key = (advanced['holders'], advanced['used'], advanced['dropped'])
                        old = next_states.get(key)
                        points = sum(d['points'] for d in advanced['days'])
                        if old is None or points > old[0]:
                            next_states[key] = (points, value, advanced)
                    if clipped:
                        break
                # A larger allowance must not prune the cheaper/waiting paths merely
                # because expensive states have a higher hold-to-end score. Keep a
                # fixed-size beam per used count, including the zero-add incumbent.
                strata = {}
                for row in next_states.values():
                    strata.setdefault(row[2]['used'], []).append(row)
                beam = [row[2] for used_count in sorted(strata)
                        for row in sorted(strata[used_count], key=lambda row: (-row[1], row[2]['holders']))[:beam_per_count]]
                if clipped:
                    break
            truncated |= clipped
        return list(terminals.values()), truncated

    terminals, clipped = search(candidates)
    result['truncated'] = clipped
    result['curve'] = [{'flex_slots': len(s['slots']), 'adds_used': s['used'],
                        'gain': round(s['points']-baseline['points'], 2),
                        'credited_start_gain': round(sum(d['credited_starts'] for d in s['days'])-baseline['credited_starts'], 2)}
                       for s in sorted(terminals, key=lambda s: (len(s['slots']), s['used']))]
    scoring_dates = sum(s['date'] >= earliest and bool(s['games']) for s in days)
    selected, reserve = _choose(terminals, baseline, budget, scoring_dates)
    result['reserve_decision'] = reserve
    result['budget']['reserve_adds'] = reserve['reserve_adds']
    result['plan'].update(steps=[dict(s) for s in selected['steps']],
                          days=list(selected['days']),
                          gain=round(selected['points']-baseline['points'], 2))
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
    deadline = perf_counter() + SENSITIVITY_SECONDS
    current = {p['id']: dict(p) for p in roster}
    reduced_days = []
    for index, slate in enumerate(days):
        if perf_counter() >= deadline:
            break
        for step in steps:
            if step['effective_date'] == slate['date']:
                if step.get('kind') == 'ir_add':
                    current[step['ir']['id']]['slot'] = 13
                else:
                    current.pop(step['drop']['id'])
                current[step['add']['id']] = dict(step['add'])
        if selected.get('free') and slate['date'] >= selected['free']['back']:
            out_id = selected['free']['out']['id']
            holder = selected['release']
            for step in steps:
                if step['effective_date'] <= slate['date'] and (step.get('kind') == 'ir_add' and holder == out_id or step.get('drop') and step['drop']['id'] == holder):
                    holder = step['add']['id']
            current.pop(holder, None)
            current[out_id]['slot'] = 12
        players = [(_unlocked(p) if index else dict(p)) for p in current.values()]
        for p in players:
            if p['id'] not in owned:
                p['projection'] *= .8
        reduced_days.append(market.day_lineup(players, days, counts, now, index,
                                             shrink=shrink, as_of=as_of))
    cut = len(reduced_days) != length or perf_counter() >= deadline
    result['sensitivity_truncated']['pool_x08_gain'] = cut
    result['sensitivity_basis'] = 'Selected path replay; pool projections x0.8, no reoptimization.'
    if cut:
        result['sensitivity_reasons']['pool_x08_gain'] = 'Selected-path sensitivity exceeded its independent budget.'
    else:
        result['plan']['pool_x08_gain'] = round(sum(d['points'] for d in reduced_days)-baseline['points'], 2)
    for key, removed, scale in [('without_top_target_gain', conditional['add']['id'] if conditional else None, 1.0)]:
        if key == 'without_top_target_gain' and removed is None:
            result['sensitivity_reasons'][key] = 'No conditional target.'
        elif clipped or perf_counter() >= expires-.05:
            result['sensitivity_reasons'][key] = 'Shared search time budget exhausted.'
        else:
            alternatives, cut = search([p for p in candidates if p['id'] != removed], scale=scale)
            result['sensitivity_truncated'][key] = cut
            if cut:
                result['sensitivity_reasons'][key] = 'Sensitivity incomplete within shared search time budget.'
            else:
                chosen, _ = _choose(alternatives, baseline, budget, scoring_dates)
                result['plan'][key] = round(chosen['points']-baseline['points'], 2)
    # Keep the existing paired-swap projection for consumers that require a drop.
    # path_steps is the complete ordered decision, including the free first step.
    result['plan']['path_steps'] = result['plan']['steps']
    result['plan']['steps'] = [s for s in result['plan']['path_steps'] if s.get('drop')]
    return finish()
