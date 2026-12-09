"""lead-guard-v1: private, network-free current-matchup swap check."""
from copy import deepcopy
from datetime import date, timedelta
import math

from espn.lineup import _match_scheduled
from .market import scheduled_day
from .simulation import paired_delta, _trial_totals

LEAD_GUARD_PP = 1.0  # Unproven owner-selected app rule, not a fitted threshold.
TRIALS = 2000


def unknown(reason):
    return dict(chance_delta_pp=None, mc_se_pp=None, points_delta=None,
                verdict='unknown', reason=reason)


def scenarios(capture, ctx, add, drop, effective):
    """Keep captured scores/opponent/locked production; rebuild only our unlocked starts.

    scheduled_day shares stream assessment's legal-slot engine and availability rule.
    Rest factors belong on Bernoulli play probability here, not conditional production.
    """
    baseline = deepcopy(capture['days'])
    changed = deepcopy(baseline)
    from .whatif import _stamp
    cards = {p['id']: p for p in ctx['roster'] + ([add] if add else [])}
    factors = ctx.get('rest_risk', {}).get('factors', {})
    inputs = {p['id']: p for p in capture.get('inputs', []) if p.get('side') == 0}
    # matchup v2.2: a player the capture priced by recent-missed-v1 keeps that price in both scenarios.
    recent = {(p['id'], p['date']): p['p_play'] for p in capture.get('inputs', [])
              if p.get('side') == 0 and p.get('missed') and capture.get('streams')}
    shrink = capture.get('shrink', {}).get('factor', ctx['shrink'])
    roster = []
    for card in ctx['roster'] + ([add] if add else []):
        mean = inputs.get(card['id'], {}).get('mean')
        projection = mean / shrink if isinstance(mean, (int, float)) else card.get('espn_projection', card.get('projection'))
        if not isinstance(projection, (int, float)) or not math.isfinite(projection):
            raise ValueError('projection_unavailable')
        roster.append({**card, 'projection': projection, 'rest_factor': {}})
    after = [p for p in roster if not drop or p['id'] != drop['id']]
    # An activation may name a card already present in IR.
    if add:
        after = [p for p in after if p['id'] != add['id']] + [dict(roster[-1], slot=12, lineup_locked=False)]
    for b, a in zip(baseline, changed):
        d = b['date']
        for player in b['players'][0]:
            player['p_play'] *= factors.get(str(player['id']), {}).get(d, 1.0)
        a['players'][0] = deepcopy(b['players'][0])
        if d < effective:
            continue
        index = next(i for i, s in enumerate(ctx['slates']) if s['date'] == d)
        daily_after = after
        if index == 0 and drop:
            game = ctx['slates'][index]['games'].get(drop['team'])
            if drop.get('lineup_locked') or game and (game['state'] != 'pre' or _stamp(game['start']) <= ctx['now']):
                daily_after = after + [p for p in roster if p['id'] == drop['id']]
        available, slots = scheduled_day(daily_after, ctx['slates'], ctx['counts'], ctx['now'], index,
                                        shrink=shrink, as_of=capture['date'])
        chosen = _match_scheduled(available, slots)
        locked = set()
        if index == 0:
            for card in cards.values():
                game = ctx['slates'][index]['games'].get(card['team'])
                if card.get('lineup_locked') or game and (game['state'] != 'pre' or _stamp(game['start']) <= ctx['now']):
                    locked.add(card['id'])
        a['players'][0] = [p for p in b['players'][0] if p['id'] in locked]
        a['players'][0] += [dict(id=p['player_id'], mean=p['mean'],
            p_play=recent.get((p['player_id'], d), p['p_play']) * factors.get(str(p['player_id']), {}).get(d, 1.0))
            for p in available if p['player_id'] in chosen]
    return baseline, changed


def stream_scenarios(capture, ctx, add, baseline, changed):
    """matchup v2.2: both scenarios use the capture's streaming model; ours recounts open starts on
    each scenario's starters, and an add from free agency spends one of our adds. v2 captures: None."""
    if not capture.get('streams'):
        return None, None
    from .streaming_credit import rescenario
    slots_n = len(_starting_slots(ctx))
    acquired = bool(add) and add['id'] not in {p['id'] for p in ctx['roster']}
    ours = [{'date': d['date'], 'players': d['players'][0]} for d in baseline]
    theirs = capture['streams'][1]
    before = [rescenario(capture['streams'][0], ours, slots_n), theirs]
    after = [rescenario(capture['streams'][0], [{'date': d['date'], 'players': d['players'][0]} for d in changed],
                        slots_n, adds_used=int(acquired)), theirs]
    return before, after


def _starting_slots(ctx):
    from espn.lineup import _starting_instances
    return _starting_instances(ctx['counts'])


def odds_delta(capture, ctx, add=None, drop=None, *, effective, draw_cache=None):
    """Exact pair/date on the latest verified matchup-v2 capture; no IO or mutation."""
    try:
        if capture.get('version') != 'scenario-v2' or capture['through'] != ctx['through'] or capture['date'] != ctx['slates'][0]['date']:
            return unknown('capture_mismatch')
        if [d['date'] for d in capture.get('days', [])] != [s['date'] for s in ctx['slates']]:
            return unknown('capture_days_mismatch')
        if effective < capture['date']:
            return unknown('effective_date_invalid')
        if not capture.get('days') or len(capture['scores']) != 2 or not all(math.isfinite(s) for s in capture['scores']):
            return unknown('capture_inputs_unavailable')
        if effective > ctx['through']:
            return dict(chance_delta_pp=0.0, mc_se_pp=0.0, points_delta=0.0,
                        verdict='ok', reason='after_matchup')
        if ctx.get('rest_risk', {}).get('status') not in ('ok', 'off'):
            return unknown('rest_risk_unavailable')
        baseline, changed = scenarios(capture, ctx, add, drop, effective)
        options = dict(trials=TRIALS, seed=capture.get('seed', 71), cv=capture.get('cv', .5), bias=capture.get('bias', .1),
                       draw_cache=draw_cache, spread=capture.get('spread', 1.0))
        before_streams, after_streams = stream_scenarios(capture, ctx, add, baseline, changed)
        result = paired_delta(baseline, changed, capture['scores'], streams=before_streams,
                              changed_streams=after_streams, **options)
        wins, _ = _trial_totals(baseline, capture['scores'], streams=before_streams, **options)
        before = 100 * sum(wins[-1]) / TRIALS
        blocked = result['chance_delta_pp'] <= -LEAD_GUARD_PP
        return {**result, 'before_pct': before, 'after_pct': before + result['chance_delta_pp'],
                'verdict': 'blocked' if blocked else 'ok', 'reason': 'odds_loss' if blocked else 'within_limit'}
    except (KeyError, TypeError, ValueError, StopIteration, IndexError):
        return unknown('inputs_unverifiable')


def saved_capture(store):
    if store is None:
        return {}
    row = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(row) != 1:
        return {}
    result = store.get_preference(f'simulation:{row[0][0]}', {})
    return result if result.get('season') == row[0][1] else {}


def safe_dates(add, capture, ctx, live, *, effective, drop_id=None):
    """One best passing drop per date; soft holds remain flagged by whatif. With drop_id (the owner's exact
    `whatif --add --drop --when`), every row prices that drop, protected or not, as plain whatif does."""
    from . import whatif
    end = date.fromisoformat(ctx['through']) + timedelta(days=1)
    start = max(date.fromisoformat(effective), date.fromisoformat(whatif.clears(add) or effective))
    rows = []
    draw_cache = ctx.get('_lead_draw_cache', {})
    for offset in range((end-start).days + 1):
        when = (start + timedelta(days=offset)).isoformat()
        options = []
        for drop in ctx['roster']:
            if drop_id is not None:
                if drop['id'] != drop_id:
                    continue
            elif drop.get('never_drop') or drop.get('slot') == 13 or drop.get('injury') in whatif.OUT_STATUSES or drop['id'] in set(live.get('guarded', ())) | set(live.get('pins_hold', ())):
                continue
            if whatif.legal(ctx, add, drop, when):
                continue
            if when == ctx['slates'][0]['date'] and (drop.get('drop_locked_today') or drop['id'] in live.get('same_day', ())):
                continue
            guard = odds_delta(capture, ctx, add, drop, effective=when, draw_cache=draw_cache)
            summary = whatif.summarize(ctx, add, drop, whatif.compare(ctx, add, drop, effective=when), live, effective=when)
            nxt = whatif.next_week(ctx, add, drop, after=when)
            options.append(dict(date=when, drop=summary['drop'], lead_guard=guard,
                matchup_points=summary['matchup_delta'], next_week_points=nxt['delta'] if nxt else None,
                ros_per_game=summary['ros']['per_game']))
        rank = lambda r: (r['next_week_points'] if r['next_week_points'] is not None else -math.inf,
                          r['ros_per_game'] if r['ros_per_game'] is not None else -math.inf, -r['drop']['id'])
        # A drop the add does not beat rest of season is no acquisition path, even when it passes the guard
        # only because that better player has no games left this matchup.
        worthwhile = [r for r in options if (r['ros_per_game'] or 0) > 0]
        passing = [r for r in worthwhile if r['lead_guard']['verdict'] == 'ok']
        if options:
            rows.append(max(passing or worthwhile or options, key=rank))
        else:
            rows.append(dict(date=when, drop=None, lead_guard=unknown('no_legal_drop'), matchup_points=None,
                             next_week_points=None, ros_per_game=None))
    safe = next((r for r in rows if r['lead_guard']['verdict'] == 'ok' and (r['ros_per_game'] or 0) > 0), None)
    return dict(rows=rows, safe=safe)


def attach(store, result, ctx, live, *, dates=False):
    from . import whatif
    add = next((p for p in ctx['pool'] + ctx['roster'] if p['id'] == (result.get('add') or {}).get('id')), None)
    drop = next((p for p in ctx['roster'] if p['id'] == (result.get('drop') or {}).get('id')), None)
    capture = saved_capture(store)
    result['lead_guard'] = odds_delta(capture, ctx, add, drop, effective=result['effective'])
    if add:
        schedule = safe_dates(add, capture, ctx, live, effective=whatif.effective_date(ctx, next_day=False))
        result['safe_from'] = schedule['safe']
        if dates:
            result['when'] = schedule['rows']
    return result


def text(guard):
    if guard.get('chance_delta_pp') is None:
        return 'lead guard unknown · ' + guard['reason']
    if guard.get('before_pct') is None:
        return 'lead guard ' + guard['verdict']
    return (f"matchup odds {guard['before_pct']:.1f}% -> {guard['after_pct']:.1f}% "
            f"({guard['chance_delta_pp']:+.1f} pp, se {guard['mc_se_pp']:.1f}) · lead guard {guard['verdict']}")
