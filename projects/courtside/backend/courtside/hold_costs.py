"""hold-cost-v1: private, unproven display of saved holds' matchup opportunity cost.

Only CLI and next_week import this module. No hold is changed outside scenario copies.
"""
import re
import threading
from copy import deepcopy

from . import add_path, games_missed, march as march_v1, whatif

VERSION = 'keep-cost-v2'  # keep-cost-v1 when `autopilot --durability off` (no card carries a factor)
# march-v1 (owner 2026-11-12) adds a weighted March term to keep cost when cards carry `keep_march`;
# v1.1 (2026-11-13) ramps the weight, scales by roster chance and counts only days after the horizon.
_CACHE = {}
_LAZY = {}
_LOCK = threading.Lock()
TIERS = ('guarded', 'pin', 'value', 'shop', 'pundit', 'cooldown')


def _steps(plan):
    return [{'date': s['effective_date'], 'add': s['add']['name'], 'add_id': s['add']['id'],
             'drop': s['drop']['name'], 'drop_id': s['drop']['id'], 'gain': s['gain']}
            for s in plan.get('steps') or []]


def compute(saved, ctx, live):
    """Release one of the lowest six in isolation; all other saved inputs stay fixed."""
    roster = deepcopy(ctx['roster'])
    # Older Radar captures retained planner cards only inside selected steps, not roster_review.
    evidence = {}
    cards = [p for c in (saved.get('pickup_assessment') or {}).get('candidates') or []
             for p in c.get('drops') or []]
    cards += [s.get('drop') or {} for s in (ctx['plan'].get('plan') or {}).get('steps') or []]
    for p in cards:
        if p.get('hold_list'):
            evidence[p['id']] = p
    for p in roster:
        if not p.get('hold_list') and p['id'] in evidence:
            for k in ('hold_list', 'protected', 'drop_after', 'patient_hold'):
                if k in evidence[p['id']]:
                    p[k] = deepcopy(evidence[p['id']][k])
        p['protected'] = bool(p.get('protected')) or p['id'] in live['holds'] | live['guarded'] | live['pins_hold']
    baseline = (ctx['plan'].get('plan') or {}).get('gain')
    bar = (ctx['plan'].get('basis') or {}).get('hold_bar')
    rows = []
    for index, p in enumerate(sorted(roster, key=lambda p: (p['value'], p['id']))):
        pid = p['id']
        held = p.get('hold_list') or {}
        reason = held.get('reason') or ''
        low = reason.lower()
        tiers = []
        if pid in live['guarded']: tiers.append('guarded')
        if pid in live['pins_hold']: tiers.append('pin')
        margin = round(p['value'] - bar, 2) if isinstance(bar, (int, float)) else None
        is_held = p['protected'] or p.get('patient_hold') or held.get('hold') or pid in live['same_day']
        if is_held and margin is not None and margin >= 0: tiers.append('value')
        if 'shop' in low: tiers.append('shop')
        if low.startswith('pundit:') or '(until ' in low: tiers.append('pundit')
        if pid in live['same_day']: tiers.append('cooldown')
        expiry = p.get('drop_after')
        match = re.search(r'\(until (\d{4}-\d{2}-\d{2})\)', reason)
        priced = add_path.price(p, ctx['through'])
        row = {**{k: priced.get(k) for k in ('never_drop', 'never_drop_reasons', 'drop_locked_today', 'keep_cost', 'keep_components')}, 'id': pid, 'name': p['name'], 'value': p['value'],
               'tier': tiers[0] if tiers else 'unknown' if is_held else None,
               'tiers': tiers, 'reasons': ([reason] if reason else []) + whatif.flags(p, live),
               'margin': margin if 'value' in tiers else None,
               'expiry': match.group(1) if match else expiry,
               'cost': None, 'released_gain': None, 'adds_used': None, 'steps': [],
               'priced': False, 'note': None}
        if row['tier'] == 'guarded':
            row['note'] = 'Absolute owner protection; never priced as releasable'
        elif pid in live['pins_hold'] and not (p['protected'] or p.get('patient_hold') or p.get('drop_after')):
            # A current cooldown can postdate the capture. Clearing absent saved protection is a no-op.
            steps = _steps(ctx['plan'].get('plan') or {})
            row.update(priced=True, cost=0, released_gain=baseline, adds_used=len(steps), steps=steps,
                       note='No saved protection to release; current flag only')
        elif pid in live['pins_hold'] and index < 6 and isinstance(baseline, (int, float)):
            released = [{**c, 'protected': False, 'drop_after': None, 'patient_hold': False, 'never_drop': False}
                        if c['id'] == pid else deepcopy(c) for c in roster]
            result = add_path.build(released, deepcopy(ctx['pool']), deepcopy(ctx['slates']),
                                    deepcopy(ctx['payload']), ctx['now'], saved.get('rules') or {},
                                    ctx['through'], shrink=ctx['shrink'], basis=deepcopy(ctx['plan'].get('basis')))
            if result['blocked_reason']:
                row['note'] = result['blocked_reason']
            else:
                plan = result['plan']
                steps = _steps(plan)
                used = any(s['drop_id'] == pid for s in steps)
                row.update(priced=True, released_gain=plan['gain'], adds_used=len(steps), steps=steps,
                           cost=round(max(0, plan['gain'] - baseline), 2) if used else 0,
                           truncated=result['truncated'])
        elif pid in live['pins_hold']:
            row['note'] = 'Outside lowest six values' if index >= 6 else 'Saved plan gain unavailable'
        rows.append(row)
    scaled = any((r['keep_components'] or {}).get('durability') for r in rows)
    return {'version': VERSION if scaled else 'keep-cost-v1', 'as_of': saved['as_of'], 'saved_gain': baseline, 'rows': sorted(rows, key=lambda r: (bool(r['never_drop']), r['keep_cost'] or 0, r['id'])),
            'label': 'Unproven keep cost prices the next matchup week; authorizes nothing.'}


def report(store):
    saved, live, ctx = whatif._load(store)
    key = (str(store.path), saved['as_of'], repr(ctx.get('rest_risk')))
    if _CACHE.get('key') != key:
        _CACHE.update(key=key, result=compute(saved, ctx, live))
    return _CACHE['result']


def page(key, saved, ctx, live):
    """Separate lazy key: pure snapshot computation never holds the API request or a DB connection."""
    with _LOCK:
        if _LAZY.get('key') != key:
            _LAZY.update(key=key, status='pending', result=None)
            def worker():
                try:
                    result = compute(saved, ctx, live)
                except (ValueError, KeyError, TypeError) as error:
                    with _LOCK:
                        if _LAZY.get('key') == key:
                            _LAZY.update(status='blocked', error=type(error).__name__)
                    return
                with _LOCK:
                    if _LAZY.get('key') == key:
                        _LAZY.update(status='ready', result=result)
            threading.Thread(target=worker, name='hold-cost-display', daemon=True).start()
        return {'hold_costs': positive(_LAZY['result']) if _LAZY.get('result') else [],
                'hold_costs_status': _LAZY['status']}


def positive(result):
    return sorted((r for r in result['rows'] if r['cost'] is not None and r['cost'] > 0),
                  key=lambda r: -r['cost'])


def alternative(result, drop_id):
    drop = next((r for r in result['rows'] if r['id'] == drop_id), None)
    if not drop or drop['tier']:
        return None
    # Cheapest in protection strength first, then the smallest matchup cost within that tier.
    return min(positive(result), key=lambda r: (
        -(TIERS.index(r['tier']) if r['tier'] in TIERS else len(TIERS)), r['cost']), default=None)


def text(result):
    lines = [f"{result.get('version', VERSION)} · {result['as_of']} · saved plan +{result['saved_gain']} this matchup", result['label']]
    for r in result['rows']:
        cost = f"+{r['cost']:.2f}" if r['cost'] is not None else 'unpriced'
        first = r['steps'][0] if r['steps'] else None
        step = f"{first['date']}: Add {first['add']}, drop {first['drop']}" if first else '—'
        c = r['keep_components'] or {}
        d = c.get('durability')
        durability = ('' if not d else ' | durability unknown ×1.00' if d.get('share') is None else
                      f" | durability {games_missed.share_bar(d['share'])} ×{d['factor']:.2f}")
        m = c.get('march')
        march = '' if not m else f" | {march_v1.bar(m)} {march_v1.mini(m)}" + (
            f" mix ×{m['factors']['mix']['early']:.2f}/×{m['factors']['mix']['late']:.2f}" if m.get('factors') else '') + (
            f" edge {m['edge']:+.0f} {march_v1.weight_text(m)} → keep {m['term']:+.1f}" if m.get('edge') is not None else '')
        components = (f"value {c.get('value')}{durability} | replacement {c.get('replacement')} | {c.get('games')} games | {c.get('horizon')}{march}")
        protection = '; '.join(r.get('never_drop_reasons') or [])
        today = '; '.join(r.get('drop_locked_today') or [])
        state = 'LOCKED: ' + (protection or 'saved absolute protection') if r['never_drop'] else 'keep ' + str(r['keep_cost'])
        a = r.get('availability')
        avail = ('' if 'availability' not in r else ' | games-missed-v2.1 unknown' if a is None else
                 f" | plays {games_missed.share_bar(a['share'])} {a['share']:.0%} → {a['expected']:.1f}/g after availability (unproven)")
        lines.append(f"{r['name']} | {state} | {components}{avail}"
                     + (f" | today only: {today}" if today else '')
                     + (f" | pin release cost {cost} | {step}" if 'pin' in r['tiers'] else ''))
    return '\n'.join(lines)
