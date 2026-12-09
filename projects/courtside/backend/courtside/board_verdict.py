"""Display-only explanations of snipe targets on the saved pickup planner's exact inputs."""
import copy
import math
from datetime import datetime
from . import add_path


def verdicts(saved, cards):
    plan = saved.get('add_plan') or {}
    inputs = plan.get('replay_inputs')
    planned = {(s.get('add') or {}).get('id') for s in (plan.get('plan') or {}).get('steps', [])}
    prices = (saved.get('basis_values') or {}).get('values') or {}
    pool = {p['id']: p for p in (inputs or {}).get('pool', [])}
    denied = set((plan.get('basis') or {}).get('denied') or [])
    out = {}
    for card in cards:
        pid = card['id']
        priced = pool.get(pid, {})
        result = {'verdict': 'unknown', 'reason': '', 'value': prices.get(str(pid)),
                  'price_label': priced.get('price_label') or card.get('price_label')}
        def finish(verdict, reason):
            out[pid] = {**result, 'verdict': verdict, 'reason': reason}
        if pid in planned:
            finish('planned', 'Selected in the saved week path.')
        elif pid in denied:
            finish('passed', 'Owner-denied add.')
        elif card.get('status') != 'FREEAGENT' or card.get('injury') != 'ACTIVE':
            finish('passed', f"Requires ACTIVE FREEAGENT; saved status {card.get('status')}, {card.get('injury')}.")
        elif not inputs or (saved.get('basis_values') or {}).get('source') != 'autopilot':
            finish('unknown', 'Corrected pickup planner replay inputs unavailable.')
        elif pid not in pool:
            finish('unknown', 'No ESPN projection or settled-game fallback retained in the saved pickup replay.' if card.get('projection') is None else 'Corrected pickup price absent from saved replay; exclusion reason was not saved.')
        elif not isinstance(priced.get('projection'), (int, float)) or not math.isfinite(priced['projection']):
            finish('unknown', 'No ESPN projection or settled-game fallback price.')
        else:
            args = copy.deepcopy(inputs)
            at = datetime.fromisoformat(saved['as_of'])
            effective = (plan.get('lock') or {}).get('earliest_effective_date')
            if not effective:
                finish('unknown', 'Planner effective date unavailable.')
                continue
            path = add_path.build(args.pop('roster'), args.pop('pool'), args.pop('slates'),
                                  args.pop('payload'), at, args.pop('rules'), args.pop('through'),
                                  **args, first={'add_id': pid, 'effective_date': effective})
            if path.get('blocked_reason'):
                finish('passed' if path['blocked_reason'] == 'No feasible path for the required first step.' else 'unknown', path['blocked_reason'])
            elif not path['plan']['steps']:
                finish('passed', 'No feasible constrained path under saved slots, holds, locks and acquisition budget.')
            else:
                net = path['plan']['net']
                best = plan['plan']['net']
                finish('passed', f'Constrained path net {net:+.1f}; selected saved path {best:+.1f} (bounded search).')
    return out
