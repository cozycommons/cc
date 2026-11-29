"""next-week-v1: the add-path planner run over next matchup week, saved every Radar capture and scored after.

Inputs are Radar's saved snapshot through whatif's rebuild (autopilot's corrected values, the planner's
legal-slot engine, next week's cached schedule); add_path.build is called unchanged with a fresh budget
(ESPN's rate x next week's game days). Drops respect today's hold list, guarded holds and hold pins, so it
streams only where autopilot would. A pending waiver claim of ours is assumed to win, labeled. Waiver-wire
players who clear before the week opens count as free agents, labeled `waivers`: there only if no team claims them.

The out-starter job (every five minutes) saves one plan per Radar capture in `next_week_plans`, append-only.
`score` compares the last plan frozen before each finished week against stream-audit-v1's credited results.
Display only: no autopilot, forecast, lineup or trade path imports it, and a plan authorizes nothing.
"""
import json
import math
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from . import add_path, saved_evidence, stream_backups, swap_display, whatif

VERSION = 'next-week-v1'
PACIFIC = ZoneInfo('America/Los_Angeles')
TABLE = 'next_week_plans'


def init(db):
    db.execute(f'''CREATE TABLE IF NOT EXISTS {TABLE} (
        account_id TEXT NOT NULL, season INTEGER NOT NULL, captured_at TEXT NOT NULL,
        scoring_date TEXT NOT NULL, matchup_id INTEGER NOT NULL,
        content_hash TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(account_id,season,captured_at))''')
    for action in ('UPDATE', 'DELETE'):
        db.execute(f'''CREATE TRIGGER IF NOT EXISTS {TABLE}_no_{action.lower()}
            BEFORE {action} ON {TABLE} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def pending_claims(events, as_of):
    """Our claims whose latest journal row is ESPN PENDING and whose processing is still ahead."""
    latest = {}
    for e in events:
        if e.get('kind') == 'waiver_claim':
            latest[e['attempt_id']] = e
    stamp = datetime.fromisoformat(as_of).timestamp() * 1000
    return [{'add': e['add'], 'drop': e.get('drop')} for e in latest.values()
            if e.get('status') == 'pending' and e.get('add')
            and (e['add'].get('waiver_process_date') or 0) > stamp]


def _unlocked(card):
    return {**card, 'lineup_locked': False, 'roster_locked': False, 'drop_locked_today': False}


def prepare(saved, days, live, events=(), rotate=(), *, ctx=None, named=()):
    """Shared next-matchup context and explicit roster assumptions, or raises Unavailable.

    rotate: names or ids lifted off the hold list for this scenario only (`--rotate`), the owner's question
    "what if he could be streamed through". Guarded holds and hold pins never lift here.
    """
    ctx = ctx or whatif.context(saved, days, active_play=live['active_play'])
    later = ctx['later']
    if not later:
        raise whatif.Unavailable("Next week's schedule is not cached.")
    roster, pool = list(ctx['roster']), list(ctx['pool'])
    assumed = []
    for claim in pending_claims(events, saved['as_of']):
        add = next((p for p in pool if p['id'] == claim['add']['id']), None)
        drop = next((p for p in roster if p['id'] == (claim.get('drop') or {}).get('id')), None)
        if add and drop:
            roster = [p for p in roster if p['id'] != drop['id']] + [
                {**add, 'slot': drop['slot'] if drop['slot'] != whatif.IR else 12, 'on_team': saved.get('our_team'),
                 'status': 'ONTEAM', 'droppable': True, 'protected': False, 'patient_hold': False}]
            pool = [p for p in pool if p['id'] != add['id']]
            assumed.append({'add': add['name'], 'drop': drop['name']})
    # A healthy player left in IR made the planner stop (Keegan Murray, 2026-11-08). Plan as if he were
    # dropped, labeled; Moves prices activating him instead (whatif.ir_moves), so both paths are priced.
    released = [p for p in roster if p.get('slot') == whatif.IR and p.get('injury') not in whatif.OUT_STATUSES]
    roster = [p for p in roster if p not in released]
    lifted = set()
    for name in rotate:
        player = whatif.find(roster, name)
        if player['id'] in live['guarded'] | live['pins_hold']:
            raise whatif.Unavailable(f"{player['name']} is a guarded hold or hold pin; only the owner lifts that.")
        lifted.add(player['id'])
    protected = (live['holds'] - lifted) | live['guarded'] | live['pins_hold']
    roster = [_unlocked({**p, 'protected': bool(p.get('protected')) or p['id'] in protected}) for p in roster]
    # A waiver player is an ordinary add only once his claim period has processed before the week opens;
    # a later or unknown clearance fails closed (a rival claim at processing stays a pool risk, as for any free agent).
    opens = datetime.fromisoformat(f"{later[0]['date']}T00:00:00").replace(tzinfo=PACIFIC)
    clears = {w['id']: w.get('clears_at') for w in (saved.get('waivers') or {}).get('players') or []}
    # whatif's owner-named add (waiver-whatif-v1) stays in: whatif prices him from the day he clears.
    late = [p for p in pool if p.get('status') == 'WAIVERS' and p['id'] not in set(named)
            and not (clears.get(p['id']) and datetime.fromisoformat(clears[p['id']]) <= opens)]
    # A recent drop of ours comes back only at or above the hold bar on autopilot's corrected value (owner 2026-11-21).
    from .autopilot import readd_ok
    bar = ((saved.get('add_plan') or {}).get('basis') or {}).get('hold_bar')
    bums = {p['id'] for p in pool if p['id'] in live.get('recent_drops', set())
            and not (p.get('basis') == 'autopilot' and readd_ok(p.get('value'), bar))}
    pool = [_unlocked({**p, 'status': 'FREEAGENT', 'waivers': True, 'clears_at': clears.get(p['id'])}
                      if p.get('status') == 'WAIVERS' else p)
            for p in pool if p['id'] not in live['denied'] | bums | {w['id'] for w in late}]
    rules = saved.get('rules') or {}
    game_days = sum(bool(s['games']) for s in later)
    rate = rules.get('per_scoring_day_rate')
    cap = int(rate * game_days) if rules.get('scaled_by_matchup_days') and isinstance(rate, (int, float)) \
        else rules.get('standard_week_cap')
    if not isinstance(cap, (int, float)):
        raise whatif.Unavailable('Next week acquisition allowance unknown.')
    budget = {'cap': int(cap), 'used_matchup': 0, 'remaining_matchup': int(cap), 'counter_verified': True,
              'source': f'Fresh next week: ESPN rate {rate}/game day x {game_days} game days'
              if rules.get('scaled_by_matchup_days') else 'Fresh next week: ESPN weekly limit'}
    payload = {'settings': {**ctx['payload']['settings'],
                            'rosterSettings': (saved.get('league_settings') or {}).get('rosterSettings') or {}}}
    # The planner prices from its as-of day; next Monday's morning, before any tip, is when the week opens.
    start = datetime.fromisoformat(later[0]['date'] + 'T15:00:00+00:00')
    return ({**ctx, 'roster': roster, 'pool': pool, 'slates': later, 'later': [],
             'payload': payload, 'now': start, 'capture_as_of': saved['as_of'],
             'through': later[-1]['date'], 'rules': budget},
            {'assumed_claims': assumed, 'released': [p['name'] for p in released],
             'waivers_excluded': [p['name'] for p in late], 'lifted': sorted(lifted)})


def plan(saved, days, live, events=(), rotate=(), *, ctx=None):
    """Next matchup's shared roster, fresh budget and keep-cost planner; display only."""
    ctx, assumptions = prepare(saved, days, live, events, rotate, ctx=ctx)
    roster, pool, later = ctx['roster'], ctx['pool'], ctx['slates']
    assumed, released, late = (assumptions[k] for k in ('assumed_claims', 'released', 'waivers_excluded'))
    lifted = assumptions['lifted']
    result = add_path.build(roster, pool, later, ctx['payload'], ctx['now'], ctx['rules'], ctx['through'],
                            shrink=ctx['shrink'], basis=ctx['source'], margin=ctx.get('stream_margin'))
    claims = [s for s in result['plan']['steps'] if s['add'].get('waivers')]
    # A waiver add lands only if no rival claims him first: price the plan again on free agents alone, so
    # each claim step shows what that day becomes if the claim fails (one rerun, not one per claim).
    fallback = add_path.build(roster, [p for p in pool if not p.get('waivers')], later, ctx['payload'], ctx['now'],
                              ctx['rules'], ctx['through'], shrink=ctx['shrink'], basis=ctx['source'],
                              margin=ctx.get('stream_margin')) if claims else None
    days_out = [{'date': d['date'], 'starts': d['credited_starts'], 'empty': d['empty_starts'],
                 'points': d['points']} for d in (result['baseline'] or {}).get('days') or []]
    planned = [{'date': d['date'], 'starts': d['credited_starts'], 'empty': d['empty_starts'],
                'points': d['points']} for d in result['plan'].get('days') or []]
    terms = waiver_terms(saved)
    alone = (fallback or {}).get('plan') or {}

    def instead(day):
        return [{'add': f['add']['name'], 'add_id': f['add']['id'], 'drop': f['drop']['name'],
                 'drop_id': f['drop']['id'], 'gain': f['gain']} for f in alone.get('steps') or ()
                if f['effective_date'] == day]
    path = result['plan']['steps']
    steps = [{'date': s['effective_date'], 'add': s['add']['name'], 'add_id': s['add']['id'],
              'waivers': bool(s['add'].get('waivers')), 'drop': s['drop']['name'], 'drop_id': s['drop']['id'],
              'gain': s['gain'], 'credited_games': s['credited_games'],
              **({'conditional': True, 'waiver': {**terms, 'clears_at': s['add'].get('clears_at'),
                                                  'note': waiver_note(terms, s['add'].get('clears_at'))},
                  'if_claim_fails': instead(s['effective_date'])} if s['add'].get('waivers') else {}),
              **why(s, path, later[-1]['date'])}
             for s in path]
    droppable = [p['name'] for p in roster if p['id'] in set((result['bounds'] or {}).get('drop_ids') or ())]
    # A lifted player the planner still cannot drop says why: it drops only ACTIVE players, three lowest first.
    unused = [{'name': p['name'], 'why': p['injury'] if p['injury'] != 'ACTIVE' else 'not among the three lowest drops'}
              for p in roster if p['id'] in lifted and p['name'] not in droppable]
    return {'version': VERSION, 'planner': result['version'], 'status': result['status'],
            'blocked_reason': result['blocked_reason'], 'as_of': saved['as_of'],
            'week': {'from': later[0]['date'], 'through': later[-1]['date']},
            'assumed_claims': assumed, 'released': released, 'waivers_excluded': late, 'rotate': [p['name'] for p in roster if p['id'] in lifted], 'rotate_unused': unused, 'budget': result['budget'], 'droppable': droppable,
            'baseline': days_out, 'planned': planned, 'steps': steps,
            'keep_cost_spent': result['plan'].get('keep_cost_spent'), 'net': result['plan'].get('net'),
            'gain': result['plan']['gain'], 'pool_x08_gain': result['plan'].get('pool_x08_gain'),
            'backups': stream_backups.report(saved, ctx, result, live),
            # Every claim is uncertain: the plan's gain if they all land, and the free-agent-only plan's.
            'claims': len(claims), 'gain_free_agents_only': alone.get('gain') if claims else None,
            'fraud_skipped': fraud_skipped(pool),
            'margin': result['plan'].get('margin'),
            'curve': result['curve'], 'truncated': result['truncated'],
            'label': 'Unproven plan for next week; conditional on the pool and health. Owner yes on each add.'}


def review_plan(store, saved, days, live, ctx, week, *, checks=None, review=None):
    """Apply display checks to the computed next-week plan for the API and CLI."""
    basis = ctx['plan'].get('basis') or {}
    review = review or swap_display.for_capture(store, saved, hold_bar=basis.get('hold_bar'))
    steps = week.get('steps') or []
    through = (week.get('week') or {}).get('through')
    _attach_sanity(store, saved, days, live, ctx, steps, through, checks=checks)
    held = {p['name'] for p in ctx['roster'] if review.held({'drop': p})}
    return {**week, 'steps': review.path(steps), 'backups': review.backups(week.get('backups')),
            'droppable': [name for name in week.get('droppable') or () if name not in held]}


def _attach_sanity(store, saved, days, live, ctx, steps, through, *, checks=None):
    """sanity-v1 on each plan step (display only): the add and the drop over the step's date to the week's end."""
    from . import sanity
    if not steps or not through:
        return
    checks = checks or sanity.Context(store, saved, days, live)
    cards = {p['id']: p for p in ctx['roster'] + ctx['pool']}
    for step in steps:
        add, drop = cards.get(step['add_id']), cards.get(step['drop_id'])
        step['sanity'] = sanity.pair(checks, add and {**add, 'waivers': step.get('waivers') or add.get('status') == 'WAIVERS'},
                                     drop, start=step['date'], through=through)


def fraud_skipped(pool):
    from .autopilot import fraud_skipped as skipped
    return skipped(pool)


def replacements(ctx, wanted, live, *, limit=12):
    """`next-week --for NAME`: every eligible free agent in place of that one rostered player, ranked by
    next week's legal-lineup delta (whatif.next_week: roster quality before that week's own streams), with
    the rest-of-season per-game difference. Plan pickups' eligibility; fraud-blocked adds are named, not ranked;
    a denied add or a recent drop of ours is labeled by whatif.flags. Display only (owner 2026-11-25: who is
    good for next week specifically)."""
    if not ctx.get('later'):
        raise whatif.Unavailable("next week's schedule is not cached")
    drop = whatif.find(ctx['roster'], wanted)
    from .autopilot import fraud_blocks
    first = ctx['later'][0]['date']
    rows = []
    for p in ctx['pool']:
        if not p.get('team') or not isinstance(p.get('value'), (int, float)):
            continue
        if fraud_blocks(p) or p.get('injury') in whatif.OUT_STATUSES and not whatif._back(p):
            continue
        if p.get('status') == 'WAIVERS' and not whatif.clears(p) or whatif.legal(ctx, p, drop, first):
            continue
        priced = whatif.next_week(ctx, p, drop)
        rows.append({'id': p['id'], 'name': p['name'], 'team': p.get('team'), 'delta': priced['delta'],
                     'starts_delta': priced['starts_delta'],
                     'gains': [d['date'] for d in priced['days'] if d['delta'] > 0],
                     'losses': [d['date'] for d in priced['days'] if d['delta'] < 0],
                     'ros_per_game': round(p['value'] - drop['value'], 2) if isinstance(drop.get('value'), (int, float)) else None,
                     'flags': whatif.flags(p, live) + (['our recent drop'] if p['id'] in live.get('recent_drops', ()) else [])})
    rows.sort(key=lambda r: (-r['delta'], -(r['ros_per_game'] if r['ros_per_game'] is not None else -math.inf), r['id']))
    return {'version': VERSION, 'from': first, 'through': ctx['later'][-1]['date'],
            'drop': {'id': drop['id'], 'name': drop['name'], 'value': drop.get('value')},
            'rows': rows[:limit], 'eligible': len(rows), 'fraud_skipped': fraud_skipped(ctx['pool'])}


def replacements_text(result):
    day = lambda d: date.fromisoformat(d).strftime('%a')
    drop = result['drop']
    lines = [f"{VERSION} · in place of {drop['name']}"
             + (f" ({drop['value']:.1f}/g)" if isinstance(drop['value'], (int, float)) else '')
             + f" · week {result['from']}–{result['through']} · before that week's streams · {result['eligible']} eligible"]
    for r in result['rows']:
        moved = ' '.join([f"+{day(d)}" for d in r['gains']] + [f"-{day(d)}" for d in r['losses']])
        lines.append(f"  {r['delta']:+6.1f}  starts {r['starts_delta']:+d}  {r['name']:<24}"
                     + (f" ROS {r['ros_per_game']:+.1f}/g" if r['ros_per_game'] is not None else ' ROS ?')
                     + (f"  {moved}" if moved else '') + (f"  [{', '.join(r['flags'])}]" if r['flags'] else ''))
    for f in result['fraud_skipped']:
        lines.append(f"  skipped {f['name']}: {f['reason']} (autopilot's add rule)")
    lines.append("next: courtside whatif --add NAME --drop NAME --next-week for role, sanity and the week path")
    return '\n'.join(lines)


def waiver_terms(saved):
    """The league's waiver process and our priority from Radar's saved waiver clock; None where not captured."""
    clock = saved.get('waivers') or {}
    return {'type': clock.get('type'), 'process_days': clock.get('process_days'),
            'process_hour': clock.get('process_hour'), 'waiver_hours': clock.get('waiver_hours'),
            'priority': clock.get('our_priority'), 'teams': len(saved.get('teams') or []) or None}


def waiver_note(terms, clears_at):
    """One plain line: when he clears waivers and what a claim before then would take.

    prepare() keeps only waiver players who clear before the week opens, so by a step's date the claim
    period is over: the step is an ordinary add if no team claimed him, never a claim of ours."""
    when = (datetime.fromisoformat(clears_at).astimezone(PACIFIC).strftime('%a %-I:%M %p PT')
            if clears_at else 'clear time unknown')
    priority, teams = terms.get('priority'), terms.get('teams')
    if isinstance(priority, int) and isinstance(teams, int):
        odds = (f"a claim from us before then ranks {priority} of {teams}, behind {priority - 1} teams"
                if priority > 1 else f"a claim from us before then ranks 1 of {teams}")
    else:
        odds = 'our waiver priority not captured'
    return f"on waivers until {when}, a free agent after only if no team claims him; {odds}"


def _role(card):
    tag = card.get('role') or {}
    label = tag.get('label') or 'role unknown'
    if tag.get('cause') and label in ('growing', 'unclear'):
        label += f" ({tag['cause']})"
    return label


def why(step, path, through):
    """One checkable line per step (owner 2026-11-15): days held and credited, both roles, flags. Display only."""
    add, drop = step['add'], step['drop']
    until = next((s['effective_date'] for s in path if s['drop']['id'] == add['id'] and s['effective_date'] > step['effective_date']), None)
    end = date.fromisoformat(until) - timedelta(days=1) if until else date.fromisoformat(through)
    held = (end - date.fromisoformat(step['effective_date'])).days + 1
    flags = []
    if add.get('waivers'):
        flags.append('off waivers: only if no team claims him')
    if (add.get('role_price') or {}).get('why'):
        flags.append(add['role_price']['why'])
    if isinstance(add.get('fragility'), (int, float)) and add['fragility'] > 0:
        flags.append(f"fragile {add['fragility']:.2f}")
    if add.get('price_label'):
        flags.append('no ESPN projection')
    keep = drop.get('keep_cost')
    text = (f"holds {held}d{' to end' if not until else ''} · starts {len(step['credited_games'])}"
            f" · add {_role(add)} · drop {_role(drop)}"
            + (f" (keep {keep:.0f})" if isinstance(keep, (int, float)) else '')
            + ''.join(f' · {f}' for f in flags))
    return {'why': text, 'held_days': held, 'role_add': add.get('role'), 'role_drop': drop.get('role'),
            'flags': flags}


def capture(store):
    """Save one plan per Radar capture (out-starter job). Returns a short status, never raises on a gap."""
    from . import radar
    from .analytics_context import cached_schedule
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'status': 'skipped', 'reason': 'one connected account is required'}
    account = {'id': accounts[0][0], 'season': accounts[0][1]}
    saved = radar.report(store)
    if not saved.get('as_of'):
        return {'status': 'skipped', 'reason': 'Radar not captured'}
    init(store.db)
    if store.db.execute(f'SELECT 1 FROM {TABLE} WHERE account_id=? AND season=? AND captured_at=?',
                        (account['id'], account['season'], saved['as_of'])).fetchone():
        return {'status': 'current', 'as_of': saved['as_of']}
    try:
        result = plan(saved, cached_schedule(store, account['season']).get('days') or {},
                      whatif.live_flags(store, saved), store.list_swaps(account['id']),
                      ctx=whatif.planning_context(store, saved, cached_schedule(store, account['season']).get('days') or {},
                                                  active_play=whatif.live_flags(store, saved)['active_play']))
    except whatif.Unavailable as error:
        return {'status': 'unavailable', 'reason': str(error)}
    matchup = _week_id(store, result['week']['from'])
    saved_evidence.append(store.db, TABLE, account, saved['as_of'], saved['date'], matchup, result)
    return {'status': 'saved', 'as_of': saved['as_of'], 'matchup_id': matchup, 'gain': result['gain'],
            'steps': len(result['steps'])}


def _week_id(store, first):
    """Next week's matchup period: the season forecast's four-week matchups carry the ids in order."""
    from . import season
    weeks = ((season.report(store).get('forecast') or {}).get('four_week') or {}).get('matchups') or []
    return weeks[1]['week'] if len(weeks) > 1 else 0


def latest(db, account_id, season):
    init(db)
    row = db.execute(f'SELECT matchup_id,payload FROM {TABLE} WHERE account_id=? AND season=? '
                     'ORDER BY captured_at DESC LIMIT 1', (account_id, season)).fetchone()
    return {**json.loads(row[1]), 'matchup_id': row[0]} if row else None


def score(db, account_id, season):
    """Each finished week: the last plan frozen before it opened against what the week credited.

    Descriptive: post-acquisition points are gross production after each add, not a replayed gain over a
    no-move week, and one week per row says nothing about calibration on its own.
    """
    from . import stream_audit
    init(db)
    frozen = {}
    for stamp, matchup, raw in db.execute(f'SELECT captured_at,matchup_id,payload FROM {TABLE} '
                                          'WHERE account_id=? AND season=? ORDER BY captured_at',
                                          (account_id, season)):
        result = json.loads(raw)
        # Frozen means captured before the week's first Pacific day began.
        if matchup and date.fromisoformat(result['week']['from']) > datetime.fromisoformat(stamp).astimezone(PACIFIC).date():
            frozen[matchup] = (stamp, result)
    rows = []
    for matchup, (stamp, result) in sorted(frozen.items()):
        audit = stream_audit.report(db, account_id, season, matchup)
        # Unknown credited results keep a week open: a missing box score is not a zero.
        complete = audit['final_days'] >= len(result['baseline']) and not audit.get('unknown_credited_results')
        acquired = {a['id'] for a in audit['acquisitions']}
        rows.append({'matchup_id': matchup, 'frozen_at': stamp, 'complete': complete,
                     'planned_adds': len(result['steps']), 'planned_gain': result['gain'],
                     'planned_starts': sum(d['starts'] for d in result['planned'] or result['baseline']),
                     # Player only: the audit carries no drops or days, so this is not adherence to the plan.
                     'planned_adds_acquired': sum(s['add_id'] in acquired for s in result['steps']),
                     'adds_used': audit['adds_used_observed'], 'credited_starts': audit['credited_games'],
                     'post_acquisition_points': audit['post_acquisition_points'],
                     'post_acquisition_games': audit['post_acquisition_credited_games']})
    return {'version': VERSION, 'weeks': rows, 'finished': sum(r['complete'] for r in rows),
            'limitations': ['Post-acquisition points are gross production after each add, not gain over holding.',
                            'Plans began 2026-11-07; earlier weeks have no frozen next-week plan.',
                            'A handful of weeks cannot calibrate the planner; read the rows, not an average.']}


def _bar(starts, empty):
    return '█' * starts + '░' * empty


def text(result):
    if result is None:
        return 'No next-week plan saved yet.'
    if result['status'] == 'blocked':
        return f"next-week-v1 blocked: {result['blocked_reason']}"
    lines = [f"{VERSION} · Radar {result['as_of'][:16]} · week {result['week']['from']}–{result['week']['through']}"
             f" · budget {result['budget']['cap']} adds"]
    if result.get('rotate'):
        lines.append(f"scenario: {', '.join(result['rotate'])} off the hold list (not autopilot's rules)")
    for p in result.get('rotate_unused') or ():
        lines.append(f"  {p['name']} stays undroppable: {p['why']}")
    for claim in result['assumed_claims']:
        lines.append(f"assumes pending claim: {claim['add']} for {claim['drop']}")
    for name in result.get('released') or ():
        lines.append(f"assumes {name} (healthy in IR) is dropped; whatif --activate prices keeping him")
    if result.get('waivers_excluded'):
        lines.append(f"on waivers past the week's open, not planned: {', '.join(result['waivers_excluded'])}")
    lines.append(f"droppable for streams: {', '.join(result['droppable']) or 'none (hold list protects every player)'}")
    skipped = [s for s in result['steps'] if s.get('skip')]
    if skipped and len(skipped) == len(result['steps']):
        lines.append('No move passes our checks')
    planned = {} if skipped else {d['date']: d for d in result['planned']}
    for d in result['baseline']:
        p = planned.get(d['date'], d)
        weekday = date.fromisoformat(d['date']).strftime('%a %m/%d')
        lines.append(f"  {weekday}  {_bar(p['starts'], p['empty'])}  {p['starts']:>2}/{p['starts'] + p['empty']}"
                     + (f"  (+{p['starts'] - d['starts']} start)" if p['starts'] > d['starts'] else ''))
    for s in result['steps']:
        if s.get('skip'):
            lines.append(f"  {s['date']}  Skip · {s['add']} for {s['drop']} · {s['skip']['reason']}")
            continue
        lines.append(f"  {s['date']}  + {s['add']}  − {s['drop']}  {s['gain']:+.1f}"
                     + (' if no team claims him' if s.get('waivers') else ''))
        if s.get('waiver'):
            lines.append(f"      {s['waiver']['note']}")
            lines.append('      if a team claims him, the free-agent-only plan that day: ' + ('; '.join(f"+ {f['add']} − {f['drop']} {f['gain']:+.1f}"
                                                         for f in s.get('if_claim_fails') or ()) or 'no free-agent add that day'))
        if s.get('why'):
            lines.append(f"      {s['why']}")
    margin = result.get('margin') or {}
    lines.append(f"{'saved scenario (includes skipped moves)' if skipped else 'plan'} {result['gain']:+.1f} pts with {len(result['steps'])} adds"
                 + (f" ({result['claims']} off waivers; free agents only "
                    f"{result['gain_free_agents_only']:+.1f})" if result.get('claims') and
                    isinstance(result.get('gain_free_agents_only'), (int, float)) else '')
                 + (f" · pool at 80% {result['pool_x08_gain']:+.1f}" if result.get('pool_x08_gain') is not None else '')
                 + (' · search truncated' if result['truncated'] else '')
                 + (f" · chosen with free agents at {margin['pool']:.0%} (role-price-v1)" if margin else ''))
    for f in result.get('fraud_skipped') or ():
        lines.append(f"  skipped {f['name']}: {f['reason']} (autopilot's add rule)")
    backups = result.get('backups') or {}
    eligible_backups = [r for r in backups.get('rows') or () if not any(s.get('skip') for s in r['steps'])]
    if backups.get('target') and eligible_backups:
        lines.append(f"if {backups['target']} is taken: {backups['status']} · fresh review and owner yes required")
        for r in eligible_backups:
            lines.append(f"  {r['date']}: add {r['add']}, drop {r['drop']} · whole path {r['gain']:+.1f} pts"
                         + (' · search incomplete' if r['truncated'] else ''))
        if backups.get('reason'):
            lines.append('  ' + backups['reason'])
    return '\n'.join(lines)


def score_text(result):
    lines = [f"{VERSION} scorecard · {result['finished']} finished week(s)"]
    for r in result['weeks']:
        lines.append(f"  week {r['matchup_id']} {'final' if r['complete'] else 'in progress'} · plan {r['planned_adds']} adds "
                     f"{r['planned_gain']:+.1f} · planned adds acquired {r['planned_adds_acquired']} · used {r['adds_used']} adds · "
                     f"after-add {r['post_acquisition_games']} games {r['post_acquisition_points']:.0f} pts")
    if not result['weeks']:
        lines.append('  nothing to score yet: the first frozen plan covers the week of 2026-11-09.')
    return '\n'.join(lines)


_PAGE = {}
BETS = 8      # Free agents playable within SOON, by rest-of-season points.
STASHES = 2   # Free agents out longer, each worth our one IR slot at best.
SOON = 14     # Days: back within this is a pickup, later an IR stash.
WIRE = 8      # Wire-watch rows shown.


def _games(days, team, start):
    """The pro team's games on or after start, and the dates (for playoff counting)."""
    return [d for d, teams in days.items() if d >= start and team in teams]


def _pickups(pool, days, today, playoffs, *, effective):
    """(now, stash): free agents with a team, priced by value x games from the day they can play.

    Rest-of-season points assume every game from the start date at autopilot's per-game value, which
    already carries the active-play discount; an undated OUT player has no start and is left out."""
    soon = (date.fromisoformat(today) + timedelta(days=SOON)).isoformat()
    now, stash = [], []
    from .autopilot import fraud_blocks
    for p in pool:
        if not p.get('team') or not isinstance(p.get('value'), (int, float)) or fraud_blocks(p):
            continue  # A fraud-blocked free agent is never a pickup row (plan's fraud_skipped names him).
        back = whatif._back(p) if p.get('injury') in whatif.OUT_STATUSES else None
        if p.get('injury') in whatif.OUT_STATUSES and not back:
            continue
        clear = whatif.clears(p)
        if p.get('status') == 'WAIVERS' and not clear:
            continue
        start = max(effective, back or today, clear or today)
        games = _games(days, p['team'], start)
        row = {'id': p['id'], 'start': start, 'games': len(games), 'playoff_games': sum(d in playoffs for d in games),
               'points': round(p['value'] * len(games), 1)}
        (stash if back and back > soon else now).append((p, row))
    rank = lambda rows: sorted(rows, key=lambda r: -r[1]['points'])
    return rank(now)[:BETS], rank(stash)[:STASHES]


def _week_grid(ctx):
    """Each day of next week on the current roster: who starts and how many starts sit empty."""
    later = {**ctx, 'slates': ctx['later'], 'roster': [_unlocked(p) for p in ctx['roster']]}
    names = {p['id']: p['name'] for p in ctx['roster']}
    grid = []
    for i, slate in enumerate(later['slates']):
        day = whatif.day(later, later['roster'], i)
        grid.append({'date': slate['date'], 'starts': day['starts'], 'empty': day['open'] - day['starts'],
                     'slots': day['open'], 'starting': sorted(names[pid] for pid in day['slots']),
                     'points': day['points']})
    return grid



def healthy_ir_costs(db, account_id, season, team_id, roster, today, as_of):
    """Observed uncredited IR production in the current cleared spell, never a lineup gain estimate.

    Settled lineups prove historical slots. Today's locked Radar roster can fill the missing slot in
    credited-day evidence. Unknown slots, scores and injury coverage contribute nothing.
    """
    from .lineup_history import load
    ids = {p['id'] for p in roster if p.get('slot') == whatif.IR
           and p.get('injury') not in whatif.OUT_STATUSES}
    if not ids:
        return {}
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'injury_feed_snapshots' not in tables:
        return {}
    taken = whatif._stamp(as_of)
    feeds = [(whatif._stamp(at), json.loads(raw).get('players', {})) for at, raw in db.execute(
        'SELECT observed_at,payload FROM injury_feed_snapshots ORDER BY observed_at')
        if whatif._stamp(at) <= taken]
    # Reset on every OUT observation. Absence from a successfully saved feed means cleared.
    cleared = {}
    for at, reports in feeds:
        for pid in ids:
            status = str((reports.get(str(pid)) or {}).get('status', '')).upper().replace('-', '_')
            if status in whatif.OUT_STATUSES:
                cleared.pop(pid, None)
            else:
                cleared.setdefault(pid, at)
    actuals = {}
    for day, teams in load(db, account_id, season).items():
        if day <= today:
            for p in teams.get(team_id, []):
                if p['id'] in cleared:
                    actuals[day, p['id']] = {'slot': p['slot'], 'actual': p.get('points') if p.get('game') else None}
    if 'credited_day_snapshots' in tables:
        for stamp, raw in db.execute('SELECT captured_at,payload FROM credited_day_snapshots '
                                    'WHERE account_id=? AND season=? ORDER BY captured_at', (account_id, season)):
            if whatif._stamp(stamp) > taken:
                continue
            for day in json.loads(raw).get('days', []):
                if day['team_id'] != team_id or day['date'] > today:
                    continue
                for p in day['players']:
                    if p['id'] not in cleared:
                        continue
                    key = day['date'], p['id']
                    slot = (actuals.get(key) or {}).get('slot', p.get('slot'))
                    # FIRSTGAME's locked roster still records today's actual IR assignment.
                    if slot is None and day['date'] == today and p.get('tipoff') and taken >= whatif._stamp(p['tipoff']):
                        slot = whatif.IR
                    actuals[key] = {'slot': slot, 'actual': p.get('actual') if p.get('game_final') and not p.get('credited') else None,
                                    'tipoff': p.get('tipoff')}
    totals = {}
    for (day, pid), p in actuals.items():
        cutoff = whatif._stamp(p['tipoff']) if p.get('tipoff') else datetime.fromisoformat(day + 'T23:59:59').replace(tzinfo=PACIFIC)
        value = p['actual']
        if p['slot'] == whatif.IR and cutoff >= cleared[pid] and type(value) in (int, float) and math.isfinite(value):
            totals[pid] = totals.get(pid, 0.) + value
    return {pid: round(value, 1) for pid, value in totals.items()}


def _availability(db, ours, live, saved):
    """games-missed-v2.1 beside each card and the hold list's pile-up risk. Display only (owner 2026-11-12):
    no plan, hold bar, keep cost or autopilot value reads these fields. keep-cost-v2 computes its own
    factor in autopilot.keep_cards (owner 2026-11-12)."""
    from . import games_missed
    try:
        rows, season = games_missed.history(db)
    except ValueError:
        return None
    for card in ours:
        card['availability'] = games_missed.availability(games_missed.estimate(rows, card['id'], season), card['value'])
    held = live['holds'] | live['guarded'] | live['pins_hold']
    return games_missed.pile_up([c for c in ours if c['id'] in held], rows, season,
                                games_missed.latest_returns(db), saved['date'])


MARCH_FIELDS = ('status', 'games', 'weeks', 'effective_games', 'league_games', 'expected', 'edge', 'term',
                'weight', 'roster_chance')


def _march(p, through):
    if not p.get('keep_march'):
        return None
    m = (add_path.price(p, through).get('keep_components') or {}).get('march') or p['keep_march']
    return {**{k: m.get(k) for k in MARCH_FIELDS}, 'mix': (m.get('factors') or {}).get('mix')}


def page(store):
    """The Plan tab (owner 2026-11-08): next week's grid and plan, IR moves and the long-term roster view.

    Display only, like everything here: the plan, IR moves and bets are priced by the same engines as
    `courtside next-week` and `whatif`, and none authorizes a transaction."""
    from . import radar
    from .analytics_context import cached_schedule
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'version': VERSION, 'blocked_reason': 'One connected account is required.'}
    saved = radar.report(store)
    if not saved.get('as_of'):
        return {'version': VERSION, 'blocked_reason': 'Radar not captured.'}
    days = cached_schedule(store, accounts[0][1]).get('days') or {}
    events = store.list_swaps(accounts[0][0])
    try:
        live = whatif.live_flags(store, saved)
        ctx = whatif.planning_context(store, saved, days, active_play=live['active_play'])
    except whatif.Unavailable as error:
        return {'version': VERSION, 'blocked_reason': str(error)}
    effective = whatif.effective_date(ctx, next_day=False)
    from . import hold_costs
    held = hold_costs.page((str(store.path), saved['as_of'], repr(ctx.get('rest_risk'))), saved, ctx, live)
    from . import rest_risk
    saved_risks = whatif.saved_rest_risks(store)
    rest_view = rest_risk.plan_display(ctx, saved_risks,
                                       (ctx['plan'].get('plan') or {}).get('steps') or []) if saved_risks else {}
    from . import lead_guard
    capture = lead_guard.saved_capture(store)
    ctx['_lead_draw_cache'] = {}  # Request-local common draws across the date searches.
    key = (saved['as_of'], len(events), effective, repr(ctx.get('rest_risk')), capture.get('captured_at'))  # Crossing the lock invalidates a pre-lock page.
    if _PAGE.get('key') == key:
        return {**_PAGE['result'], **held, 'rest_risk': rest_view}
    try:
        week = plan(saved, days, live, events, ctx=ctx)
    except whatif.Unavailable as error:
        week = {'status': 'blocked', 'blocked_reason': str(error), 'steps': [], 'planned': [], 'gain': None}
    ir = whatif.ir_moves(ctx, live, effective=effective)
    for move in ir:
        lead_guard.attach(store, move, ctx, live)
    bar = (ctx['plan'].get('basis') or {}).get('hold_bar')
    card = lambda p: {'id': p['id'], 'name': p['name'], 'team': p.get('team'), 'value': p.get('value'),
                      'no_team': not p.get('team'), 'eligible': p.get('eligible'),
                      'injury': p.get('injury'), 'back': whatif._back(p), 'flags': whatif.flags(p, live),
                      # march-v1.1 (owner 2026-11-13): compact March bar priced at keep cost's horizon (ramp
                      # weight, roster chance, tier mix); absent when `--march off`.
                      'march': _march(p, ctx['through'])}
    costs = healthy_ir_costs(store.db, accounts[0][0], accounts[0][1], saved['our_team'],
                             ctx['roster'], saved['date'], saved['as_of'])
    ours = sorted(({**card(p), 'ir_points_lost': costs.get(p['id'])} for p in ctx['roster'] if isinstance(p.get('value'), (int, float))), key=lambda c: -c['value'])
    long_risk = _availability(store.db, ours, live, saved)
    from . import games_missed_forward  # Ledger row (g) scorecard; evidence only, nothing reads it back.
    forward = games_missed_forward.scorecard(store.db, store.db)
    from . import wire_watch
    aid, season = accounts[0]
    bench = wire_watch._bench(store.db, aid, season)
    now, stash = _pickups(ctx['pool'], days, saved['date'], set(bench.get('_playoff_days') or ()), effective=effective)
    from . import sanity
    dropped = sanity.our_drops(store, saved, datetime.now(timezone.utc))
    def bet(p, row):
        schedule = lead_guard.safe_dates(p, capture, ctx, live, effective=effective)
        first = schedule['rows'][0] if schedule['rows'] else {}
        # dropped: our drops of him this season (Pacific dates), so a pickup row says we already had him.
        return {**card(p), 'status': p.get('status'), **row, 'lead_guard': first.get('lead_guard'),
                'safe_from': schedule['safe'], 'dropped': dropped.get(p['id'], [])}
    wire = wire_watch.view(store.db, aid, season, live['guarded'] | live['pins_hold'])
    # This week beside next week: planning_context can reprice the saved Radar path.
    path = ctx['plan']
    this_week = {'from': saved['date'], 'through': path.get('matchup_through'),
                 **{k: (path.get('plan') or {}).get(k) for k in ('gain', 'keep_cost_spent', 'pool_x08_gain', 'net')}, 'blocked_reason': path.get('blocked_reason'),
                 'steps': [{'date': s['effective_date'], 'add': s['add']['name'], 'add_id': s['add']['id'],
                            'drop': s['drop']['name'], 'drop_id': s['drop']['id'], 'gain': s.get('gain'),
                            'conditional': bool(s.get('conditional')), 'credited_games': s.get('credited_games')}
                           for s in (path.get('plan') or {}).get('steps') or [] if s.get('add') and s.get('drop')],
                 'fraud_skipped': fraud_skipped(ctx['pool'])}
    this_week['backups'] = stream_backups.report(saved, ctx, path, live)
    from . import sanity
    checks = sanity.Context(store, saved, days, live)
    _attach_sanity(store, saved, days, live, ctx, this_week['steps'], this_week['through'], checks=checks)
    review = swap_display.Review(saved, dropped, hold_bar=bar)
    week = review_plan(store, saved, days, live, ctx, week, checks=checks, review=review)
    this_week['steps'] = review.path(this_week['steps'])
    this_week['backups'] = review.backups(this_week['backups'])
    result = {'version': VERSION, 'blocked_reason': None, 'as_of': saved['as_of'],
            **held,
            'rest_risk': rest_view,
            'this_week': this_week if this_week['through'] else None,
            'week': {'from': ctx['later'][0]['date'], 'through': ctx['later'][-1]['date']} if ctx['later'] else None,
            'grid': _week_grid(ctx) if ctx['later'] else [],
            'plan': {k: week.get(k) for k in ('status', 'blocked_reason', 'steps', 'planned', 'gain', 'keep_cost_spent', 'pool_x08_gain', 'net', 'budget',
                                              'assumed_claims', 'released', 'label', 'claims', 'gain_free_agents_only',
                                              'fraud_skipped', 'backups')},
            'ir_moves': [{'kind': m['kind'], 'add': m['add'], 'drop': m['drop'], 'back': m.get('back'),
                          'espn_only': bool(m.get('espn_only')), 'next_week': (m.get('next_week') or {}).get('delta'),
                          'ros': m['ros']['per_game'], 'lead_guard': m.get('lead_guard'),
                          'safe_from': m.get('safe_from'), 'skip': review.row(m, ir=True)['skip']} for m in ir],
            'long_term': {'hold_bar': bar, 'ours': ours, 'pile_up': long_risk, 'forward_test': forward,
                          'bets': [review.row(bet(p, row), pickup=True) for p, row in now], 'stash': [bet(p, row) for p, row in stash],
                          'wire': {**wire, 'rows': (wire.get('rows') or [])[:WIRE]}}}
    _PAGE.update(key=key, result=result)
    return result
