"""Captured-input IR routes. Shadow until the multi-step executor is verified.

No client, credentials or transaction imports. Paid swap guards remain separate.
"""
from datetime import date

from espn.lineup import _starting_instances
from . import market
from .autopilot import fraud_blocks  # The one fraud-watch add rule, shared with every planner.

VERSION = 'free-moves-v1'


def plan(roster, pool, days, payload, now, counts, *, reserve=0, rules, shrink=1.0):
    today = days[0]['date']
    result = {'version': VERSION, 'execution': 'shadow', 'kind': 'blocked', 'reason': None, 'steps': []}

    def blocked(reason):
        return {**result, 'reason': reason}

    ir = [p for p in roster if p['slot'] == 13]
    active = [p for p in roster if p['slot'] != 13]
    out = [p for p in active if p['injury'] == 'OUT' and 13 in p['eligible']]
    if ir:
        healthy = next((p for p in ir if p['injury'] == 'ACTIVE'), None)
        if healthy and out:
            target = max(out, key=lambda p: (p['projection'], -p['id']))
            after = [dict(p, slot=13 if p['id'] == target['id'] else 12 if p['id'] == healthy['id'] else p['slot'])
                     for p in roster]
            if market.positions_legal(after, payload):
                return {**result, 'kind': 'lineup', 'reason': 'Activate healthy IR player; move OUT player to IR. No add needed.',
                        'activate': healthy, 'ir': target}
        return blocked('IR is occupied; a paid fill needs a drop.')
    if not out or counts.get(13, 0) < 1:
        return blocked('No ESPN OUT player eligible for an open IR slot; DAY_TO_DAY never enters IR.')
    if len(active) != len(_starting_instances(counts)) + counts.get(12, 0):
        return blocked('Active roster count changed; re-plan before adding.')
    if (rules.get('counter_verified') is not True or any(type(rules.get(k)) is not int for k in ('cap', 'used_matchup', 'remaining_matchup'))
            or rules['used_matchup'] < 0 or rules['remaining_matchup'] != rules['cap'] - rules['used_matchup']):
        return blocked('Acquisition counter unverified.')
    if rules['remaining_matchup'] <= 0:
        return blocked('No adds remaining.')
    if rules['remaining_matchup'] - 1 < reserve:
        return blocked('Acquisition reserve would be breached.')
    # An unknown absence cannot be priced as an indefinitely free roster slot.
    dated = []
    for p in out:
        back = ((p.get('injury_report') or {}).get('return_date') or '')[:10]
        try:
            if date.fromisoformat(back) > date.fromisoformat(today):
                dated.append((back, p))
        except ValueError:
            pass
    if not dated:
        return blocked('OUT return date unknown or due today; review reactivation first.')
    choices = []
    baseline = [market.day_lineup(roster, days, counts, now, i, shrink=shrink, as_of=today) for i in range(len(days))]
    owned = {p['id'] for p in roster}
    for back, injured in dated:
        if injured.get('lineup_locked') or injured.get('roster_locked'):
            continue
        for add in pool:
            if (not market.eligible_add(add, owned) or add.get('lineup_locked') or add.get('denied')
                    or fraud_blocks(add) or add.get('readded')):
                continue
            if add['team'] not in days[0]['games']:
                continue
            after = [dict(p, slot=13) if p['id'] == injured['id'] else dict(p) for p in roster] + [dict(add, slot=12)]
            if not market.positions_legal(after, payload):
                continue
            scored = []
            for i, day in enumerate(days):
                # On return the placeholder is dropped and the original roster restored.
                players = after if day['date'] < back else roster
                scored.append(market.day_lineup(players, days, counts, now, i, shrink=shrink, as_of=today))
            if scored[0]['credited_starts'] <= baseline[0]['credited_starts'] or add['id'] not in scored[0]['starters']:
                continue
            gain = round(sum(d['points'] - b['points'] for d, b in zip(scored, baseline)), 2)
            step = {'kind': 'ir_add', 'ir': injured, 'add': add, 'drop': None, 'return_date': back,
                    'reactivation_drop': add, 'reactivation_cost': 0,
                    'gain_basis': 'Legal credited starts until return; placeholder removed on return, later gains excluded.',
                    'effective_date': today, 'conditional': False, 'requires_owner_yes': False,
                    'gain': gain, 'credited_games': [d['date'] for d in scored if d['date'] < back and add['id'] in d['starters']]}
            choices.append((back, injured['projection'], gain, -injured['id'], -add['id'], step, scored))
    if not choices:
        return blocked('No healthy free agent fills an empty legal start today.')
    chosen = max(choices, key=lambda row: row[:5])
    return {**result, 'kind': 'ir_add', 'steps': [chosen[5]], 'days': chosen[6], 'gain': chosen[5]['gain'],
            'reason': 'IR then add, no drop. The free lane executes it under its guards.'}


def return_decision(roster, lifecycle, *, today, playing, held=(), acquired_today=()):
    """Only the recorded placeholder can be released; improvement or protection needs owner."""
    cards = {p['id']: p for p in roster}
    injured, placeholder = cards.get(lifecycle['out_id']), cards.get(lifecycle['placeholder_id'])
    if not injured or injured['slot'] != 13 or injured['injury'] != 'ACTIVE' or injured['team'] not in playing:
        return {'kind': 'hold'}
    unheld = [p for p in roster if p['slot'] != 13 and p['id'] not in held and p['id'] != lifecycle['placeholder_id']]
    if (not placeholder or placeholder['id'] in set(held) | set(acquired_today) or placeholder.get('protected')
            or not placeholder.get('droppable') or placeholder.get('roster_locked') or placeholder.get('lineup_locked')
            or not unheld or placeholder['projection'] > min(p['projection'] for p in unheld)):
        return {'kind': 'owner_call', 'reason': 'Returning player needs activation; placeholder needs owner decision.'}
    return {'kind': 'reactivate', 'drop': placeholder, 'activate': injured, 'execution': 'shadow'}


def return_paths(roster, lifecycle, pool, days, payload, now, rules, through, *, shrink=1.0, node_budget=None):
    """Compare legal reactivation rosters through the same whole-matchup add search.

    Alternative cuts are owner proposals. This never grants execution authority.
    """
    from . import add_path
    from espn.lineup import lineup_slot_counts
    counts = lineup_slot_counts(payload)
    baseline = sum(market.day_lineup(roster, days, counts, now, i, shrink=shrink)['points']
                   for i in range(len(days)))
    candidates = market.eligible_drops(roster, days, now)
    candidates = sorted(candidates, key=lambda p: (p['id'] != lifecycle['placeholder_id'], p['projection'], p['id']))[:4]
    paths = []
    for drop in candidates:
        after = [dict(p, slot=12) if p['id'] == lifecycle['out_id'] else p
                 for p in roster if p['id'] != drop['id']]
        if not market.positions_legal(after, payload):
            continue
        plan = add_path.build(after, pool, days, payload, now, rules, through, shrink=shrink, node_budget=node_budget)
        if not plan.get('baseline'):
            continue
        total = plan['baseline']['points'] + plan['plan']['gain']
        paths.append({'drop_id': drop['id'], 'total': round(total, 2),
                      'matchup_gain': round(total - baseline, 2), 'truncated': plan['truncated']})
    return sorted(paths, key=lambda p: (-p['total'], p['drop_id'] != lifecycle['placeholder_id'], p['drop_id']))
