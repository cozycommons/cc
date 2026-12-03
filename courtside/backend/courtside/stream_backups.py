"""Display-only contingencies. A future pool is inventory we have not secured."""
from . import add_path, snipe_risk

NODE_BUDGET = 1500  # Interactive display only; two extra searches per horizon, never a live guard.


def report(saved, ctx, path, live):
    """At most two searches, preserving the first cut/date and planner protections.

    Each case removes the primary target and all earlier backups for the whole horizon.
    The selected plan is never changed; these alternatives require a fresh owner decision.
    """
    steps = (path.get('plan') or {}).get('steps') or []
    result = {'version': 'stream-backups-v1', 'display_only': True, 'status': 'not_needed',
              'rows': [], 'reason': None, 'as_of': saved['as_of'],
              'without_top_target_gain': (path.get('plan') or {}).get('without_top_target_gain'),
              'stress_reason': (path.get('sensitivity_reasons') or {}).get('without_top_target_gain')}
    if path.get('blocked_reason'):
        return {**result, 'status': 'unavailable', 'reason': path['blocked_reason']}
    if not steps or not steps[0].get('drop'):
        return result
    first = steps[0]
    interest = snipe_risk.report(saved, saved.get('events') or [])
    result.update(target=first['add']['name'], target_id=first['add']['id'],
                  date=first['effective_date'], drop=first['drop']['name'],
                  interest=interest['players'].get(str(first['add']['id'])),
                  rival_adds_24h=interest['rival_adds_24h'], interest_basis=interest['basis'])
    protected = set(live.get('guarded', ())) | set(live.get('pins_hold', ()))
    if first['effective_date'] == saved.get('date'):
        protected |= set(live.get('same_day', ()))
    roster = [{**p, 'never_drop': bool(p.get('never_drop', p.get('protected') or p.get('patient_hold')))
               or p['id'] in protected} for p in ctx['roster']]
    removed = {first['add']['id']}
    denied = set(live.get('denied', ()))
    basis = path.get('basis')
    basis = {**(basis if isinstance(basis, dict) else {}), 'seed_steps': [],
             'stream_margin': ctx.get('stream_margin')}
    for _ in range(2):
        pool = [p for p in ctx['pool'] if p['id'] not in removed | denied
                and p.get('status') == 'FREEAGENT' and not p.get('waivers')]
        alternative = add_path.build(roster, pool, ctx['slates'], ctx['payload'], ctx['now'],
            ctx['rules'], ctx['through'], shrink=ctx['shrink'], basis=basis,
            first={'drop_id': first['drop']['id'], 'effective_date': first['effective_date']},
            node_budget=NODE_BUDGET)
        plan = alternative['plan']
        choices = plan['steps']
        if alternative['blocked_reason'] or not choices:
            result.update(status='partial' if alternative.get('truncated') else 'unavailable',
                          reason=alternative['blocked_reason'] or 'No replacement move selected.')
            break
        step = choices[0]
        objective = (plan.get('margin') or {}).get('net', plan.get('net'))
        if objective is None or objective <= 0:
            result.update(status='partial' if alternative['truncated'] else 'hold',
                          reason='Search incomplete; no positive backup found yet.' if alternative['truncated'] else
                                 'No evaluated backup beats holding under the current objective.')
            break
        result['rows'].append({'date': step['effective_date'], 'add': step['add']['name'],
            'add_id': step['add']['id'], 'drop': step['drop']['name'], 'drop_id': step['drop']['id'],
            'gain': plan['gain'], 'net': plan['net'], 'truncated': alternative['truncated'],
            'without_ids': sorted(removed), 'steps': [
                {'date': s['effective_date'], 'add': s['add']['name'], 'add_id': s['add']['id'],
                 'drop': s['drop']['name'], 'drop_id': s['drop']['id'], 'credited_games': s.get('credited_games')}
                for s in choices], 'requires_owner_yes': True})
        removed.add(step['add']['id'])
        result['status'] = 'partial' if any(r['truncated'] for r in result['rows']) else 'evaluated'
    return result
