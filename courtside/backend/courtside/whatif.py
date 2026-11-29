"""whatif-v1: the engine's price of one add, one drop or one exact swap, day by day. Read-only, display only.

It runs on Radar's saved snapshot (no ESPN reads): the corrected per-game values add-path-v1.2 and
schedule-swap-v2.2 ranked on (`basis_values`, autopilot's chain; ESPN only when that read failed), and
`market.scheduled_day` plus `espn.lineup._match_scheduled`, the legal-slot matching behind
`market.day_lineup`, over every remaining matchup day. Locks and the earliest effective date follow
add-path-v1: today while the add lock is open, else tomorrow. A player's projection is recovered from his
saved value (value = projection x shrink x ACTIVE play rate); the rebuilt baseline must match the planner's
saved one, or the what-if is blocked. No new model math, and nothing reads it back: not a planner, autopilot,
the lineup job or a forecast. The CLI separately enforces lead-guard-v1 on matchup v2. `positional_need` marks the player whose absence empties a starter
slot on a day (only C on Saturday). See docs/whatif.md.
"""
import math
from collections import Counter
from pathlib import Path
from datetime import date, datetime, timedelta, timezone
from .trade_pricing import our_prices as _trade_our_prices
from zoneinfo import ZoneInfo

from espn.lineup import STARTING_SLOT_IDS, _match_scheduled, lineup_slot_counts
from .forecast_model import OUT_STATUSES
from .market import positions_legal, scheduled_day

VERSION = 'whatif-v1'
SLOT = {0: 'PG', 1: 'SG', 2: 'SF', 3: 'PF', 4: 'C', 5: 'G', 6: 'F', 11: 'UTIL'}
PACIFIC = ZoneInfo('America/Los_Angeles')
IR = 13
BENCH = 12
STASHES = 3
TOLERANCE = .5  # Rounded saved values move a rebuilt three-to-seven-day baseline by hundredths, not points.


class Unavailable(ValueError):
    pass


def _stamp(value):
    return datetime.fromisoformat(str(value).replace('Z', '+00:00'))


def rebuild_slates(saved, days, n=7):
    """Radar's seven-day slates from its saved lock and the cached season schedule (form-v1's rebuild).

    Every game today starts at the saved first tip; later days start after any capture time. Only
    which teams play and whether today's games are past the lock reach the lineup engine.
    """
    lock = saved.get('roster_deadline') or {}
    first, as_of = date.fromisoformat(saved['date']), _stamp(saved['as_of'])
    result = []
    for i in range(n):
        day = (first + timedelta(days=i)).isoformat()
        if day not in days:
            if i >= 7:
                break  # Beyond the matchup window the schedule is optional (next week's view).
            raise Unavailable('Schedule for the next seven days not cached.')
        if i == 0 and days[day]:
            if lock.get('date') != day or not lock.get('deadline'):
                raise Unavailable("Today's lock not captured.")
            start, state = lock['deadline'], 'pre' if as_of < _stamp(lock['deadline']) else 'in'
        else:
            start, state = f'{day}T23:00:00+00:00', 'pre'
        result.append({'date': day, 'games': {team: {'start': start, 'state': state} for team in days[day]}})
    return result


def context(saved, days, *, active_play):
    """Cards on the planners' basis, the remaining matchup slates and the checks they must pass."""
    if saved.get('format') != 'points':
        raise Unavailable('Points leagues only.')
    plan = saved.get('add_plan') or {}
    through = plan.get('matchup_through') or (saved.get('pickup_assessment') or {}).get('matchup_through')
    shrink = (saved.get('market') or {}).get('shrink')
    if not through or not isinstance(shrink, (int, float)) or not math.isfinite(shrink) or shrink <= 0:
        raise Unavailable('Matchup end or shrink not captured.')
    rebuilt = rebuild_slates(saved, days, n=15)
    slates = [s for s in rebuilt if s['date'] <= through]
    # The next matchup week (owner, 2026-11-06: weigh next week too), when its schedule is cached.
    after = (date.fromisoformat(through) + timedelta(days=7)).isoformat()
    later = [s for s in rebuilt if through < s['date'] <= after]
    values = saved.get('basis_values') or {}
    source = values.get('source') or 'espn'
    saved_values = values.get('values') or {}

    def card(c):
        value = saved_values.get(str(c['id']))
        corrected = source == 'autopilot' and isinstance(value, (int, float))
        factors = (plan.get('basis') or {}).get('rest_risk', {}).get('factors', {})
        c = {**c, 'rest_factor': factors.get(str(c['id']), {})}
        espn = c.get('projection')
        if not corrected and c.get('on_team') == 0 and type(c.get('fraud_factor')) in (int, float) \
                and isinstance(espn, (int, float)):
            # ESPN-basis free agent: the fraud-watch discount still applies (saved values already carry it).
            c = {**c, 'projection': espn * c['fraud_factor']}
        return {**c, 'espn_projection': espn,
                'projection': value / (shrink * active_play) if corrected else c.get('projection'),
                'basis': 'autopilot' if corrected else 'espn', 'value': value if corrected else
                (round(max(0.0, c['projection']) * shrink * active_play, 2)
                 if isinstance(c.get('projection'), (int, float)) else None)}

    roster = [card(c) for c in saved.get('roster_review') or []]
    pool = [card(c) for c in saved.get('available') or []]
    if not roster or any(not isinstance(p['projection'], (int, float)) for p in roster):
        raise Unavailable('Roster values not captured.')
    payload = {'settings': {'rosterSettings': (saved.get('league_settings') or {}).get('rosterSettings') or {},
                            'scoringSettings': {'scoringType': 'POINTS'}}}
    ctx = {'roster': roster, 'pool': pool, 'slates': slates, 'payload': payload, 'shrink': shrink,
           'steps': values.get('steps') or {},
           'counts': lineup_slot_counts(payload), 'now': _stamp(saved['as_of']), 'through': through,
           'later': later if len(later) == 7 else [],
           'source': source, 'plan': plan, 'rules': saved.get('rules') or {}}
    expected = (plan.get('baseline') or {}).get('points')
    if source == 'autopilot' and isinstance(expected, (int, float)):
        # Past today's lock the rebuild locks today's games, while the planner may have seen them still
        # 'pre' a few minutes after the first tip; compare only the days both price the same way.
        planned = {d.get('date'): d.get('points') for d in (plan.get('baseline') or {}).get('days') or []}
        skip = {slates[0]['date']} if planned and any(g['state'] != 'pre' for g in slates[0]['games'].values()) \
            else set()
        if skip:
            expected = sum(v for d, v in planned.items() if d not in skip and isinstance(v, (int, float)))
        got = sum(day(ctx, roster, i)['points'] for i in range(len(slates)) if slates[i]['date'] not in skip)
        if abs(got - expected) > TOLERANCE:
            raise Unavailable(f'Rebuilt baseline {got:.2f} does not match the planner\'s {expected:.2f}.')
    return ctx


def planning_context(store, saved, days, *, active_play, now=None):
    """Validate the captured basis, then reprice the same inputs with today's rest switch/run."""
    from . import autopilot, add_path
    import copy
    saved = copy.deepcopy(saved)
    account_row = store.db.execute('SELECT id,season FROM accounts').fetchone()
    account_info = dict(zip(('id', 'season'), account_row))
    at = _stamp(saved['as_of'])
    from .fraud_watch import league_scoring
    items = league_scoring(store.db, *account_row)
    pool = autopilot.fallback_pool(store, account_info, saved.get('available') or [], at, items)
    bias = autopilot.fa_bias(store.db, *account_row, at, items)
    realized = autopilot.fa_realized(store.db, *account_row, at, items,
                                     enabled=autopilot.config(store)['fa_realized'] == 'on',
                                     observed=autopilot.config(store)['observed'])
    shrink = (saved.get('market') or {}).get('shrink')
    corrected = autopilot.apply_fraud(autopilot.apply_realized(autopilot.correct_pool(pool, bias), realized, shrink),
                                      autopilot.fraud_read(store.db, at))
    values = saved.setdefault('basis_values', {}).setdefault('values', {})
    for raw, priced in zip(saved.get('available') or [], corrected):
        if priced.get('price_label'):
            raw['price_label'] = priced['price_label']
            if str(raw['id']) not in values and shrink:
                values[str(raw['id'])] = autopilot.ros_value(priced, shrink)
        # The one fraud-watch add rule (autopilot.fraud_blocks). Radar's planner pool drops blocked free agents,
        # so their saved value is missing and the card would fall back to ESPN's undiscounted projection
        # (Jordan Poole, 2026-11-14). Carry the evidence; a blocked card keeps a corrected, discounted price
        # for display, and add_path never plans him.
        raw.update({k: priced[k] for k in ('fragility', 'fraud_flags', 'fraud_factor', 'fraud_blocked') if k in priced})
        if priced.get('fraud_blocked') and str(raw['id']) not in values and shrink:
            value = autopilot.ros_value(priced, shrink)
            if value is not None:
                values[str(raw['id'])] = value
    # Owner no-timeline overrides, as autopilot.keep_cards applies them for Radar's planner: same cards, same baseline.
    from .roster_policy import get_policy, no_timeline, no_timeline_cards
    policy = get_policy(store)
    saved['roster_review'] = no_timeline_cards(saved.get('roster_review') or [], policy)
    saved['available'] = no_timeline_cards(saved.get('available') or [], policy)
    ctx = context(saved, days, active_play=active_play)
    ctx['no_timeline'] = sorted(no_timeline(policy).values(), key=lambda r: r['id'])
    account = store.db.execute('SELECT id,season FROM accounts').fetchone()
    rest = autopilot.rest_read(store.db, *account, now or datetime.now(timezone.utc),
                               enabled=autopilot.config(store)['rest_risk'] == 'on')
    previous = {str(c['id']): c.get('rest_factor') or {} for c in ctx['roster'] + ctx['pool']}
    ctx['roster'] = autopilot.apply_rest(ctx['roster'], rest)
    ctx['pool'] = autopilot.apply_rest(ctx['pool'], rest)
    # role-price-v1 under today's switch, as autopilot.planner_basis applies it for Radar's planner.
    trajectory = autopilot.config(store)['role_trajectory'] == 'on'
    role = autopilot.role_read(store.db, now or datetime.now(timezone.utc), enabled=trajectory)
    ctx['roster'] = autopilot.apply_signals(autopilot.apply_role(ctx['roster'], role, price=False), store.db,
                                            now or datetime.now(timezone.utc), price=False)
    ctx['pool'] = autopilot.apply_signals(autopilot.apply_role(ctx['pool'], role, price=trajectory), store.db,
                                          now or datetime.now(timezone.utc), price=trajectory)
    ctx['stream_margin'] = autopilot.STREAM_MARGIN if trajectory else None
    ctx['role_trajectory'] = {k: role.get(k) for k in ('version', 'status', 'as_of', 'reason')}
    basis = {**(ctx['plan'].get('basis') or {}), 'rest_risk': rest,
             'seed_steps': (ctx['plan'].get('plan') or {}).get('steps') or [],
             'stream_margin': ctx['stream_margin']}
    current = {str(c['id']): c.get('rest_factor') or {} for c in ctx['roster'] + ctx['pool']}
    if previous != current or (ctx['source'] == 'autopilot' and (ctx['plan'].get('version') != add_path.VERSION
            or (ctx['plan'].get('basis') or {}).get('replacement'))):
        # Radar's raw roster_review omits the planner's hold labels; recover saved protections.
        evidence = [p for row in (saved.get('pickup_assessment') or {}).get('candidates') or []
                    for p in row.get('drops') or []]
        evidence += [s.get('drop') or {} for s in (ctx['plan'].get('plan') or {}).get('steps') or []]
        by_id = {p['id']: p for p in evidence if p.get('hold_list')}
        holds = set(basis.get('holds') or [])
        for card in ctx['roster']:
            for key in ('hold_list', 'protected', 'patient_hold', 'drop_after', 'rotating'):
                if key in by_id.get(card['id'], {}):
                    card[key] = by_id[card['id']][key]
            card['protected'] = bool(card.get('protected')) or card['id'] in holds
        from .roster_policy import get_policy
        cfg = autopilot.config(store)
        holds = autopilot.latest_hold_list(store, account[0]) or {}
        if basis.get('replacement'):
            holds = {**holds, 'replacement': basis['replacement']}
        # Same durability and March inputs as autopilot.planner_basis, so whatif and holds price alike.
        durability, march = autopilot.keep_extras(store, account_info, ctx['roster'] + ctx['pool'], ctx['shrink'],
                                                  cfg, now or datetime.now(timezone.utc))
        ctx['roster'], ctx['pool'] = autopilot.keep_cards(ctx['roster'], ctx['pool'], holds, cfg,
            get_policy(store), live_flags(store, saved)['same_day'], days, ctx['shrink'],
            None if durability['status'] == 'off' else durability['players'], march)
        denied = set(basis.get('denied') or [])
        pool = [c for c in ctx['pool'] if c['id'] not in denied and not autopilot.fraud_blocks(c)]
        ctx['plan'] = add_path.build(ctx['roster'], pool, ctx['slates'], ctx['payload'], ctx['now'],
                                      saved.get('rules') or {}, ctx['through'], shrink=ctx['shrink'], basis=basis)
    ctx['rest_risk'] = rest
    # Forced paths and hold costs search on today's margin switch, whichever plan the context carries.
    ctx['plan'] = {**ctx['plan'], 'basis': {**(ctx['plan'].get('basis') or {}), 'stream_margin': ctx['stream_margin']}}
    return ctx


def day(ctx, players, index):
    """One day's legal lineup with its slot assignment: market.day_lineup's engine, slots kept.

    ctx['sits'] ({date: {player ids}}) is an owner scenario: those players sit that day, both sides.
    """
    sitting = ctx.get('sits', {}).get(ctx['slates'][index]['date'], ())
    players = [p for p in players if p['id'] not in sitting]
    available, slots = scheduled_day(players, ctx['slates'], ctx['counts'], ctx['now'], index, shrink=ctx['shrink'])
    chosen = _match_scheduled(available, slots)
    return {'date': ctx['slates'][index]['date'], 'points': round(sum(p['value'] for p in available
                                                                          if p['player_id'] in chosen), 2),
            'slots': chosen, 'open': len(slots), 'starts': len(chosen),
            'playing': {p['player_id'] for p in available}}


def effective_date(ctx, *, next_day, now=None):
    """add-path-v1's earliest effective date, rechecked against the clock: a passed lock means tomorrow."""
    today = ctx['slates'][0]['date']
    tomorrow = (date.fromisoformat(today) + timedelta(days=1)).isoformat()
    deadline = next((g['start'] for g in ctx['slates'][0]['games'].values()), None)
    locked = bool(deadline) and (now or datetime.now(timezone.utc)) >= _stamp(deadline)
    return tomorrow if next_day or locked or any(
        g['state'] != 'pre' for g in ctx['slates'][0]['games'].values()) else today


def clears(card):
    """The Pacific day a waiver player can first play for us (ESPN's waiver date), else None."""
    stamp = (card or {}).get('waiver_date') if (card or {}).get('status') == 'WAIVERS' else None
    if not isinstance(stamp, (int, float)):
        return None
    return datetime.fromtimestamp(stamp / 1000, timezone.utc).astimezone(PACIFIC).date().isoformat()


def _names(ids, cards):
    return [cards[i]['name'] for i in ids if i in cards]


def _surname(card):
    return card['name'].split(' ')[-1] if card['name'].split(' ')[-1] not in {'Jr.', 'Sr.', 'II', 'III', 'IV'} \
        else card['name'].split(' ')[-2]


def covered(ctx, players, playing):
    """Position slot types (UTIL aside) at least one playing player is eligible for."""
    kinds = {slot for slot, n in ctx['counts'].items() if n > 0 and slot in SLOT and slot != 11}
    return {slot for p in players if p['id'] in playing for slot in set(p.get('eligible') or ()) & kinds}


def compare(ctx, add=None, drop=None, *, effective):
    """Per remaining matchup day: before and after the swap from its effective date on.

    Slot reasons come from coverage, not the matcher's arbitrary instance choice: a slot type is
    emptied when someone playing could fill it before and no one can after.
    """
    before_roster = ctx['roster']
    after_roster = [p for p in before_roster if not drop or p['id'] != drop['id']] + ([add] if add else [])
    cards = {p['id']: p for p in before_roster + ([add] if add else [])}
    rows = []
    for i, slate in enumerate(ctx['slates']):
        b = day(ctx, before_roster, i)
        swapped = slate['date'] >= effective
        a = day(ctx, after_roster, i) if swapped else b
        lost = sorted(covered(ctx, before_roster, b['playing']) - covered(ctx, after_roster, a['playing'])) \
            if swapped else []
        gained = sorted(covered(ctx, after_roster, a['playing']) - covered(ctx, before_roster, b['playing'])) \
            if swapped else []
        starts = a['starts'] - b['starts']
        reasons = [] if swapped else ['before the swap']
        if swapped:
            reasons += [f"{SLOT[s]} slot empty" + (f" without {_surname(drop)}" if drop else '') for s in lost]
            if add and add['id'] in a['slots']:
                benched = [pid for pid in b['slots'] if pid not in a['slots'] and (not drop or pid != drop['id'])]
                at = SLOT[a['slots'][add['id']]]
                if gained:
                    reasons += [f"{_surname(add)} covers {SLOT[s]}" for s in gained]
                if starts > 0:
                    reasons.append(f"{_surname(add)} fills an open start ({at})")
                elif drop and drop['id'] in b['slots']:
                    reasons.append(f"{_surname(add)} takes {_surname(drop)}'s start ({at})")
                if benched:
                    reasons.append(f"{_surname(add)} benches {', '.join(_surname(cards[p]) for p in benched)}")
            elif add and add['id'] in a['playing']:
                reasons.append(f"{_surname(add)} benched, no open slot")
            if drop and drop['id'] in b['slots'] and not (add and add['id'] in a['slots']):
                cover = [pid for pid in a['slots'] if pid not in b['slots']]
                reasons.append(f"{', '.join(_surname(cards[p]) for p in cover)} covers {_surname(drop)}"
                               if cover else f"{_surname(drop)}'s start lost" if not lost else '')
        rows.append({'date': slate['date'], 'swapped': swapped,
                     'before': {'points': b['points'], 'starts': b['starts'], 'open': b['open']},
                     'after': {'points': a['points'], 'starts': a['starts'], 'open': a['open']},
                     'delta': round(a['points'] - b['points'], 2), 'starts_delta': starts,
                     'emptied': [SLOT[s] for s in lost], 'filled': [SLOT[s] for s in gained],
                     'add_slot': SLOT.get(a['slots'].get(add['id'])) if add else None,
                     'add_plays': bool(add and add['id'] in a['playing']),
                     'drop_slot': SLOT.get(b['slots'].get(drop['id'])) if drop else None,
                     'drop_plays': bool(drop and drop['id'] in b['playing']),
                     'reasons': [r for r in reasons if r]})
    return rows


def positional_need(ctx):
    """id -> the days he is the only playing player eligible for a position slot, so without him it sits empty.

    UTIL never counts (everyone is eligible). days lists each remaining matchup day with his state: 'only'
    (and the slots), 'plays' (others cover every slot he could fill) or 'none' (no game or not playing).
    """
    result = {}
    base = [day(ctx, ctx['roster'], i) for i in range(len(ctx['slates']))]
    for player in ctx['roster']:
        without = [p for p in ctx['roster'] if p['id'] != player['id']]
        days, marks = [], []
        for b in base:
            if player['id'] not in b['playing']:
                days.append({'date': b['date'], 'state': 'none'})
                continue
            slots = [SLOT[s] for s in sorted(covered(ctx, ctx['roster'], b['playing'])
                                             - covered(ctx, without, b['playing']))]
            days.append({'date': b['date'], 'state': 'only' if slots else 'plays', 'slots': slots})
            marks += [{'date': b['date'], 'slot': s} for s in slots]
        if marks:
            result[str(player['id'])] = {'marks': marks, 'days': days}
    return result


def flags(card, live):
    """Protections and states a recommendation must respect; labels only, never a gate here."""
    pid, out = card['id'], []
    for key, label in (('guarded', 'guarded hold'), ('holds', 'hold list'), ('pins_hold', 'pin: hold'),
                       ('pins_droppable', 'pin: droppable'), ('same_day', 'added today'), ('denied', 'denied add')):
        if pid in live.get(key, ()):
            out.append(label)
    if card.get('protected') and pid not in live.get('guarded', ()):
        out.append('policy protected')
    if card.get('patient_hold'):
        out.append('draft patience')
    if card.get('slot') == IR:
        out.append('IR')
    if card.get('injury') not in (None, 'ACTIVE'):
        out.append(card['injury'])
    if card.get('price_label'):
        out.append(card['price_label'])
    if card.get('status') == 'WAIVERS' or card.get('waivers'):   # next week's context relabels him FREEAGENT
        out.append('waivers')
    if card.get('basis') == 'espn':
        out.append('ESPN value only')
    return out


def legal(ctx, add, drop, effective=None):
    after = [p for p in ctx['roster'] if not drop or p['id'] != drop['id']] + ([add] if add else [])
    # rosterLocked is today's lock; a next-day swap (courtside swap --next-day) is not bound by it.
    today = effective is None or effective == ctx['slates'][0]['date']
    if drop and (not drop.get('droppable') or today and drop.get('roster_locked')):
        return 'ESPN marks him not droppable now'
    if add and drop and drop.get('slot') == IR:
        return 'Dropping an IR player for an add overfills the active roster'
    if add and not (set(add.get('eligible') or ()) & STARTING_SLOT_IDS):
        return 'No starting slot'
    if add and not positions_legal(after, ctx['payload']):
        return 'Position limits'
    return None


def next_week(ctx, add=None, drop=None, *, after=None):
    """The same swap priced over next matchup week's legal lineups: roster quality only, before that
    week's own streaming (its add budget is fresh). None when that week's schedule is not cached."""
    if not ctx.get('later'):
        return None
    unlocked = lambda p: p and {**p, 'lineup_locked': False, 'roster_locked': False}
    later = {**ctx, 'slates': ctx['later'], 'roster': [unlocked(p) for p in ctx['roster']]}
    rows = compare(later, unlocked(add), unlocked(drop),
                   effective=max(ctx['later'][0]['date'], clears(add) or '', after or ''))
    return {'from': ctx['later'][0]['date'], 'through': ctx['later'][-1]['date'],
            'delta': round(sum(r['delta'] for r in rows), 2), 'starts_delta': sum(r['starts_delta'] for r in rows),
            'days': [{'date': r['date'], 'delta': r['delta'], 'reasons': r['reasons']} for r in rows]}


def summarize(ctx, add, drop, rows, live, *, effective):
    from .add_path import price
    bar = (ctx['plan'].get('basis') or {}).get('hold_bar')
    add_value, drop_value = (add or {}).get('value'), (drop or {}).get('value')
    espn = lambda c: round(max(0.0, c['espn_projection']) * ctx['shrink'] * live['active_play'], 2) \
        if c and isinstance(c.get('espn_projection'), (int, float)) else None
    per_game = (round((add_value or 0) - (drop_value or 0), 2)
                if (add is None or add_value is not None) and (drop is None or drop_value is not None) else None)
    espn_game = (round((espn(add) or 0) - (espn(drop) or 0), 2)
                 if (add is None or espn(add) is not None) and (drop is None or espn(drop) is not None) else None)
    side = lambda c: c and {'id': c['id'], 'name': c['name'], 'team': c.get('team'), 'value': c.get('value'),
                            'espn_value': espn(c), 'basis': c.get('basis'), 'flags': flags(c, live),
                            'steps': (ctx.get('steps') or {}).get(str(c['id'])),
                            'vs_bar': round(c['value'] - bar, 2) if isinstance(bar, (int, float)) and
                            isinstance(c.get('value'), (int, float)) else None}
    return {'version': VERSION, 'as_of': ctx.get('capture_as_of', ctx['now'].isoformat()), 'through': ctx['through'], 'effective': effective,
            'keep_cost': {k: price(p, ctx['through']).get('keep_cost') if p else None for k, p in (('add', add), ('drop', drop))},
            # keep-cost-v2: games-missed-v2.1 relative factor in each keep cost (absent = v1 or durability off).
            'keep_durability': {k: (p or {}).get('keep_durability') for k, p in (('add', add), ('drop', drop))},
            'basis': ctx['source'], 'add': side(add), 'drop': side(drop), 'illegal': legal(ctx, add, drop, effective),
            'days': rows, 'matchup_delta': round(sum(r['delta'] for r in rows), 2),
            'starts_delta': sum(r['starts_delta'] for r in rows),
            'ros': {'per_game': per_game, 'espn_per_game': espn_game, 'hold_bar': bar}}


def forced_path(ctx, *, add=None, drop=None, effective, fills_start=False, activation=False):
    from . import add_path
    constraint = {'effective_date': effective, 'fills_start': fills_start}
    if add:
        constraint['add_id'] = add['id']
        constraint['activation'] = activation
    if drop:
        constraint['drop_id'] = drop['id']
    # Scenarios change daily availability on both sides of the shared objective.
    roster = [{**p, 'rest_factor': {**(p.get('rest_factor') or {}),
               **{d: 0.0 for d, ids in ctx.get('sits', {}).items() if p['id'] in ids}}} for p in ctx['roster']]
    pool = ctx['pool'] if not activation else [p for p in ctx['pool'] if p['id'] != add['id']] + [add]
    if add and add.get('fraud_blocked'):
        # The owner named a fraud-blocked add: price that one step so the sanity block can say why no planner
        # proposes him. Every other candidate in the path keeps the rule.
        pool = [p for p in pool if p['id'] != add['id']] + [{**add, 'fraud_blocked': False}]
    if add and not activation and add.get('status') == 'WAIVERS' and clears(add) and effective >= clears(add):
        # waiver-whatif-v1 (owner 2026-11-22, after claim watch named Queta and whatif refused him): the owner named a
        # waiver player, so price him as a free agent from the day he clears, which is already the effective date.
        # Whether a rival claims him first stays unknown (sanity says "a claim, not a sure add"); every other waiver
        # player stays out of the path.
        pool = [p for p in pool if p['id'] != add['id']] + [{**add, 'status': 'FREEAGENT'}]
    return add_path.build(roster, pool, ctx['slates'], ctx['payload'], ctx['now'],
                          ctx['rules'], ctx['through'], shrink=ctx['shrink'],
                          basis=ctx['plan'].get('basis'), first=constraint)


def best_drop(ctx, add, live, *, effective, activation=False, explain=False):
    """Choose the first drop using the week planner's keep-cost objective."""
    ctx = {**ctx, 'roster': [{**p, 'never_drop': bool(p.get('never_drop', p.get('protected') or p.get('patient_hold'))) or
             p['id'] in set(live.get('guarded', ())) | set(live.get('pins_hold', ())) }
             for p in ctx['roster']]}
    path = forced_path(ctx, add=add, effective=effective, activation=activation)
    steps = path['plan']['steps']
    if path['blocked_reason'] or not steps:
        if explain:
            reason = path['blocked_reason'] or 'No move selected under the current objective.'
            if add['id'] in path.get('pool', {}).get('excluded', []):
                exclusions = [label for key, label in (
                    ('denied', 'owner-denied add'), ('fraud_blocked', 'fraud-watch add block'),
                    ('readded', 're-add protection')) if add.get(key)]
                if add.get('tier') == 'drop':
                    exclusions.append('drop-tier exclusion (current role/minutes rule)')
                if add.get('status') != 'FREEAGENT' and not activation:
                    exclusions.append(f"status {add.get('status') or 'unknown'}; free agents only")
                if add.get('injury') != 'ACTIVE' and not activation:
                    exclusions.append(f"health {add.get('injury') or 'unknown'}; ACTIVE adds only")
                reason = f"{add['name']} excluded from add candidates: {', '.join(exclusions) or 'current eligibility checks'}."
            elif path.get('truncated'):
                reason = 'Required-add evaluation incomplete within the node budget; not a hold verdict.'
            raise Unavailable(reason)
        return []
    drop = next(p for p in ctx['roster'] if p['id'] == steps[0]['drop']['id'])
    result = summarize(ctx, add, drop, compare(ctx, add, drop, effective=effective), live, effective=effective)
    return [{**result, 'path': path['plan']}]


def _back(card):
    """ESPN's return date for an OUT card, else None (healthy, or OUT undated)."""
    report = card.get('injury_report') or {}
    return (report.get('return_date') or '')[:10] or None


def ir_moves(ctx, live, *, effective):
    """Moves the one-for-one planners never propose (owner 2026-11-08), each with the engine's best drop:

    activate: our IR player who is healthy or ESPN lists back by the end of next week moves to the bench;
    availability() prices his first game back at the day-to-day rate.
    stash: with an IR slot open, an OUT free agent listed back by the end of next week is added into IR
    and costs nothing until his return date, when the drop happens. Our swap tool refuses injured adds and
    ESPN's add-into-IR path is unverified here, so a stash row is done in ESPN by the owner.
    """
    horizon = (ctx['later'] or ctx['slates'])[-1]['date']
    rows = []
    for held in [p for p in ctx['roster'] if p.get('slot') == IR]:
        back = _back(held)
        if held.get('injury') in OUT_STATUSES and (not back or back > horizon):
            continue
        sub = {**ctx, 'roster': [p for p in ctx['roster'] if p['id'] != held['id']]}
        card = {**held, 'slot': BENCH}
        options = best_drop(sub, card, live, effective=effective, activation=True)
        if options:
            best = options[0]
            rows.append({**best, 'kind': 'activate', 'back': back,
                         'next_week': next_week(sub, card, next(p for p in sub['roster'] if p['id'] == best['drop']['id']))})
    open_ir = ctx['counts'].get(IR, 0) - sum(p.get('slot') == IR for p in ctx['roster'])
    if open_ir > 0:
        from .autopilot import fraud_blocks
        out = sorted((c for c in ctx['pool'] if c.get('injury') in OUT_STATUSES and c.get('status') == 'FREEAGENT'
                      and not fraud_blocks(c)
                      and _back(c) and _back(c) <= horizon and isinstance(c.get('value'), (int, float))),
                     key=lambda c: -c['value'])[:STASHES]
        for card in out:
            when = max(effective, _back(card))
            options = best_drop(ctx, card, live, effective=when, activation=True)
            if options:
                best = options[0]
                rows.append({**best, 'kind': 'stash', 'back': _back(card), 'espn_only': True,
                             'next_week': next_week(ctx, card, next(p for p in ctx['roster'] if p['id'] == best['drop']['id']),
                                                    after=_back(card))})
    return rows


def find(cards, wanted):
    wanted = str(wanted).strip()
    if wanted.isdigit():
        hits = [c for c in cards if str(c['id']) == wanted]
    else:
        hits = [c for c in cards if c['name'].lower() == wanted.lower()] or \
               [c for c in cards if wanted.lower() in c['name'].lower()]
    if len(hits) != 1:
        raise Unavailable(f"{'No' if not hits else 'Ambiguous'} player match for {wanted!r}"
                          + (f": {', '.join(c['name'] for c in hits[:5])}" if hits else ''))
    return hits[0]


def live_flags(store, saved, *, now=None):
    """Owner state read at request time: guarded holds, pins, denylist and today's adds."""
    from . import autopilot, radar
    from .learned import value
    from .roster_policy import get_policy, guarded_ids
    now = now or datetime.now(timezone.utc)
    cfg = autopilot.config(store)
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    account = {'id': accounts[0][0], 'season': accounts[0][1]} if len(accounts) == 1 else None
    same_day = set()
    if account:
        today = autopilot.pacific_date(now.isoformat())
        same_day = autopilot.acquired_today(store, account['id'], today)
        ours = saved.get('our_team')
        for event in (radar.history(store, account)[:200] if store.db.execute(
                "SELECT 1 FROM sqlite_master WHERE name='league_activity'").fetchone() else []):
            if datetime.fromtimestamp(event['date'] / 1000, timezone.utc).astimezone(autopilot.PT).date().isoformat() \
                    == today:
                same_day |= {a['player_id'] for a in event['actions']
                             if a['kind'] in {'ADD', 'WAIVER ADD'} and a['team_id'] == ours}
    return {'guarded': guarded_ids(get_policy(store)),
            'holds': set((saved.get('add_plan') or {}).get('basis', {}).get('holds') or ()),
            'pins_hold': set(cfg['pins']['hold']), 'pins_droppable': set(cfg['pins']['droppable']),
            'same_day': same_day, 'denied': {e['id'] for e in autopilot.denylist(store, now)},
            'recent_drops': autopilot.recent_drops(store, now),
            'active_play': value('active_play')}


def _load(store):
    from . import radar
    from .analytics_context import cached_schedule
    saved = radar.report(store)
    if not saved.get('as_of'):
        raise Unavailable('Radar not captured.')
    accounts = store.db.execute('SELECT season FROM accounts').fetchall()
    if len(accounts) != 1:
        raise Unavailable('One connected account is required.')
    live = live_flags(store, saved)
    return saved, live, planning_context(store, saved, cached_schedule(store, accounts[0][0]).get('days') or {},
                                active_play=live['active_play'])


def named_context(store, saved, live, ctx, wanted):
    """Resolve an uncaptured add by read-only available-player GET; never persist the scenario."""
    try:
        find(ctx['pool'], wanted)
        return saved, ctx
    except Unavailable as error:
        if 'ambiguous' in str(error).lower():
            raise
    from espn.espn_client import EspnClient, EspnError
    from .market import player_card
    from . import analytics_context
    account = store.get_account()
    client = EspnClient(account['espn_s2'], account['swid'], account['league_id'], account['season'])
    try:
        entries = client.get_available_players(limit=1000)
    except EspnError as error:
        raise Unavailable('Named free-agent read failed; retry after the shared gateway recovers.') from error
    cards = [player_card(e, account['season']) for e in entries]
    chosen = find(cards, wanted)
    if chosen['status'] not in {'FREEAGENT', 'WAIVERS'} or chosen.get('on_team'):
        raise Unavailable('Named player is not available.')
    saved = {**saved, 'available': [*saved.get('available', []), chosen]}
    ctx = planning_context(store, saved, analytics_context.cached_schedule(store, account['season']).get('days') or {},
                           active_play=live['active_play'])
    return saved, ctx


def _sanity(store, saved, live, add, drop, effective, ctx):
    """sanity-v1 for the add and the drop over the swap's window. Display only; never a price or a gate."""
    from . import sanity
    if getattr(store, 'db', None) is None:
        return None  # A caller without a store (offline replays) has no saved evidence to check.
    return sanity.pair(sanity.Context(store, saved, None, live, notes=True), add, drop, start=effective,
                       through=ctx['through'])


def stacked(ctx, saved, add, drop, live, *, effective):
    """stack-v1: the same move priced as if every pending claim and sent trade offer landed now. Display only.

    Pending moves are uncertain (a claim can lose, an offer can be declined), so the headline numbers stay on
    today's roster; this answers "what does this move do on top of the ones already in flight". Incoming
    players the pool does not carry are priced on ESPN's projection, labeled.
    """
    from . import pending_moves
    moves = saved.get('pending_offers') or []
    if not moves:
        return None
    labels = [pending_moves.label(m) for m in moves]
    gone = {p for m in moves for p in m.get('out') or ()}
    if drop and drop['id'] in gone:
        return {'moves': labels, 'skipped': f"{drop['name']} already leaves in a pending move"}
    if add and add['id'] in {p for m in moves for p in m.get('in') or ()}:
        return {'moves': labels, 'skipped': f"{add['name']} already arrives in a pending move"}
    pool = {c['id']: c for c in ctx['pool']}
    incoming, espn_priced = [], []
    for m in moves:
        for card in m.get('in_cards') or ():
            if card['id'] in pool:
                incoming.append({**pool[card['id']], 'slot': BENCH, 'lineup_locked': False, 'roster_locked': False})
            elif isinstance(card.get('projection'), (int, float)):
                incoming.append({**card, 'slot': BENCH, 'espn_projection': card['projection'], 'basis': 'espn',
                                 'value': round(max(0.0, card['projection']) * ctx['shrink'] * live['active_play'], 2),
                                 'lineup_locked': False, 'roster_locked': False})
                espn_priced.append(card['name'])
    unpriced = [n for m in moves for i, n in zip(m.get('in') or (), m.get('in_names') or ())
                if i not in {c['id'] for c in incoming}]
    stack_ctx = {**ctx, 'roster': [c for c in ctx['roster'] if c['id'] not in gone] + incoming}
    rows = compare(stack_ctx, add, drop, effective=effective)
    return {'moves': labels, 'matchup_delta': round(sum(r['delta'] for r in rows), 2),
            'starts_delta': sum(r['starts_delta'] for r in rows), 'espn_priced': espn_priced, 'unpriced': unpriced,
            'emptied': [{'date': r['date'], 'slots': r['emptied']} for r in rows if r['emptied']],
            'days': rows}


def _run(store, *, add=None, drop=None, next_day=False, sits=(), activate=None, now=None, next_matchup=False):
    """One what-if from names or ids: add and drop, drop only, or add only with the engine's best drop.

    sits: 'NAME' (sits every remaining matchup day) or 'NAME@YYYY-MM-DD', a scenario such as a
    questionable player ruled out, applied to both sides after the baseline check.
    activate: a player of ours in IR moves to the bench in place of an add (a healthy IR player forces a drop);
    before, he does not play, as in IR.
    """
    if next_matchup and next_day:
        raise Unavailable('Choose --next-week or --next-day, not both.')
    saved, live, ctx = _load(store)
    if add:
        saved, ctx = named_context(store, saved, live, ctx, add)
    assumptions, waiver_day = {}, None
    if next_matchup:
        from . import next_week as week
        account = store.db.execute('SELECT id FROM accounts').fetchone()
        # The 14-day re-add block keeps the engine from proposing one of our recent drops; the owner's named
        # add is still priced (only he re-adds one, by hand).
        named = {find(ctx['pool'], add)['id']} if add else set()
        week_live = {**live, 'recent_drops': live.get('recent_drops', set()) - named}
        waiver_day = clears(find(ctx['pool'], add)) if add else None   # prepare relabels waiver players FREEAGENT
        ctx, assumptions = week.prepare(saved, {}, week_live, store.list_swaps(account[0]), ctx=ctx, named=named)
    ctx['sits'] = {}
    for entry in sits:
        name, _, when = str(entry).partition('@')
        player = find(ctx['roster'], name)
        dates = [when] if when else [s['date'] for s in ctx['slates']]
        if when and when not in {s['date'] for s in ctx['slates']}:
            raise Unavailable(f'{when} is not a remaining matchup day.')
        for d in dates:
            ctx['sits'].setdefault(d, set()).add(player['id'])
    sits_out = {d: sorted(c['name'] for c in ctx['roster'] if c['id'] in ids) for d, ids in sorted(ctx['sits'].items())}
    if not add and not drop:
        raise Unavailable('Give --add, --drop or both.')
    if activate:
        if add:
            raise Unavailable('--activate takes the add\'s place: give --drop, not --add.')
        held = find(ctx['roster'], activate)
        if held.get('slot') != IR:
            raise Unavailable(f"{held['name']} is not in IR.")
        ctx['roster'] = [p for p in ctx['roster'] if p['id'] != held['id']]
        add_card = {**held, 'slot': BENCH}
    else:
        add_card = find(ctx['pool'], add) if add else None
    drop_card = find(ctx['roster'], drop) if drop else None
    effective = max(ctx['slates'][0]['date'] if next_matchup else
                    effective_date(ctx, next_day=next_day, now=now), clears(add_card) or '',
                    (waiver_day or '') if next_matchup else '')
    if add_card and not drop_card:
        if effective > ctx['through']:
            raise Unavailable(f"{add_card['name']} first plays for us {effective}, after this matchup ends "
                              f"{ctx['through']}; add --next-week.")
        options = best_drop(ctx, add_card, live, effective=effective, explain=True)
        if not options:
            raise Unavailable('No legal drop for this add.')
        chosen = next(p for p in ctx['roster'] if p['id'] == options[0]['drop']['id'])
        return {**options[0], 'chosen_by': 'engine',
                'stacked': None if next_matchup else stacked(ctx, saved, add_card, chosen, live, effective=effective), 'sanity': _sanity(store, saved, live, add_card, chosen, effective, ctx), 'sits': sits_out,
                'horizon': 'next_week' if next_matchup else 'current', 'assumptions': assumptions,
                'budget': ctx['rules'], 'next_week': next_week(ctx, add_card, chosen), 'alternatives': [
            {'drop': o['drop']['name'], 'matchup_delta': o['matchup_delta'], 'per_game': o['ros']['per_game'],
             'flags': o['drop']['flags']} for o in options[1:4]],
            'positional_need': positional_need(ctx).get(str(options[0]['drop']['id']))}
    result = summarize(ctx, add_card, drop_card, compare(ctx, add_card, drop_card, effective=effective), live,
                       effective=effective)
    if add_card and drop_card and not activate:
        path = forced_path(ctx, add=add_card, drop=drop_card, effective=effective)
        result.update(path=path['plan'], path_blocked=path['blocked_reason'])
    return {**result, 'sanity': _sanity(store, saved, live, add_card, drop_card, effective, ctx),
            'stacked': None if next_matchup or activate else stacked(ctx, saved, add_card, drop_card, live,
                                                                     effective=effective),
            'sits': sits_out, 'horizon': 'next_week' if next_matchup else 'current',
            'assumptions': assumptions, 'budget': ctx['rules'], 'next_week': next_week(ctx, add_card, drop_card),
            'positional_need': positional_need(ctx).get(str(drop_card['id']))}


def run(store, *, when=False, **kwargs):
    from . import lead_guard, snipe_risk
    if when and kwargs.get('next_matchup'):
        raise Unavailable('--when checks the current matchup; use it separately from --next-week.')
    if when:
        saved, live, ctx = _load(store)
        saved, ctx = named_context(store, saved, live, ctx, kwargs.get('add'))
        add = find(ctx['pool'], kwargs.get('add'))
        drop_id = find(ctx['roster'], kwargs['drop'])['id'] if kwargs.get('drop') else None
        schedule = lead_guard.safe_dates(add, lead_guard.saved_capture(store), ctx, live, drop_id=drop_id,
                                         effective=effective_date(ctx, next_day=kwargs.get('next_day', False), now=kwargs.get('now')))
        label = snipe_risk.report(saved, saved.get('events') or [])['players'].get(str(add['id']), {}).get('label')
        for row in schedule['rows']:
            row['snipe_v1'] = label
        return {'version': VERSION, 'when': schedule['rows'], 'safe_from': schedule['safe']}
    result = _run(store, **kwargs)
    if kwargs.get('next_matchup'):
        return result
    saved, live, ctx = _load(store)
    if kwargs.get('add'):
        saved, ctx = named_context(store, saved, live, ctx, kwargs['add'])
    result['no_timeline'] = ctx.get('no_timeline') or []
    if kwargs.get('sits') or kwargs.get('activate'):
        result['lead_guard'] = lead_guard.unknown('owner_scenario')
        return result
    return lead_guard.attach(store, result, ctx, live)


def _lenses(card, box):
    """One trade player two ways: projection (ESPN and ours) and current form (box lines in tags' recent window)."""
    recent = (box or {}).get('recent') or {}
    return {'id': card['id'], 'name': card['name'], 'injury': card.get('injury'),
            'projection': {'espn': card.get('public_ppg'), 'ours': card.get('private_ppg'),
                           'minutes': card.get('projected_minutes')},
            'form': {'fpts': recent.get('fpts'), 'minutes': recent.get('minutes'), 'games': recent.get('games')}}


def trade(store, *, partner, give, get, drop=(), box=None, recovery=True):
    """The trade workbench's exact V(after) − V(before) for one package, from names or ids, plus each
    player's projection and form."""
    from . import consolidation, workbench
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        raise Unavailable('One connected account is required.')
    aid, season = accounts[0]
    saved = store.get_preference(f'workbench:{aid}:{season}', {})
    if not saved:
        raise Unavailable('No workbench snapshot: run `courtside trades` first.')
    from . import roster_versions
    if roster_versions.changed(saved, roster_versions.current(store, aid, season)):
        raise Unavailable('Roster membership changed since the workbench snapshot: run `courtside trades`.')
    teams = {t['id']: t for t in saved['teams']}
    wanted = str(partner).strip()
    hits = [t for t in teams.values() if str(t['id']) == wanted] or \
           [t for t in teams.values() if wanted and wanted.lower() in t['name'].lower()]
    if len(hits) != 1:
        raise Unavailable(f"{'No' if not hits else 'Ambiguous'} team match for {wanted!r}")
    other, ours = hits[0]['id'], saved['our_team_id']
    frozen = saved
    # Reprice the saved workbench's market lens with today's settled form, without a production capture.
    from espn.lineup import scoring_items
    now = datetime.now(timezone.utc)
    account = {'id': aid, 'season': season}
    from . import market_heat
    form = market_heat.recent_form(store.db, account, now, scoring_items({'settings': saved['_settings']}))
    saved = {**saved, 'players': [{**c, **market_heat.form_value(c.get('market_ppg', c.get('perceived_ppg')),
                                                              form.get(c['id']))}
                                for c in saved['players']]}
    try:
        our_prices = _trade_our_prices(store, account, saved, now)
    except (KeyError, TypeError, ValueError, OSError):
        our_prices = {}
    cards = saved['players']
    give_cards = [find([c for c in cards if c['team_id'] == ours], g) for g in give]
    get_cards = [find([c for c in cards if c['team_id'] == other], g) for g in get]
    from . import autopilot
    from .roster_policy import get_policy, guarded_ids
    held = guarded_ids(get_policy(store)) | set(autopilot.config(store)['pins']['hold'])
    mine = next(t for t in saved['teams'] if t['id'] == ours)
    candidates = [c['id'] for c in (find([c for c in cards if c['team_id'] == ours], d) for d in drop)] if drop \
        else [pid for pid in mine['drops'] if pid not in held]
    if drop and not set(candidates) <= set(mine['drops']) - held:
        raise Unavailable('Explicit cuts must be eligible and unprotected.')
    give_ids, get_ids = [c['id'] for c in give_cards], [c['id'] for c in get_cards]
    # Healthy cuts first: an OUT player is valued 0 all horizon, so cutting him looks free.
    valued = [pid for pid in candidates if pid in mine['ids']]
    pick = candidates if drop or len(valued) < len(get) - len(give) else valued
    def evaluate(snapshot, drops):  # On a copy: the workbench reads our forced-drop candidates from the snapshot.
        snapshot = {**snapshot, 'teams': [{**t, 'drops': list(drops)} if t['id'] == ours else t
                                          for t in snapshot['teams']]}
        return workbench.evaluate(snapshot, other, give_ids, get_ids)
    return_lens = workbench.return_lens(saved, other, give_ids, get_ids, drops=candidates) if recovery else None
    board = store.get_preference(f'trades:{aid}:{season}', {})
    matched = None if drop else consolidation.exact(store, account, frozen, board, other, give_ids, get_ids)
    try:
        projected = evaluate(saved, pick)
        out_cut = evaluate(saved, candidates) if pick != candidates else None
    except ValueError as error:
        if return_lens and return_lens.get('error'):
            raise Unavailable(return_lens['error']) from error
        if return_lens:
            return {'version': VERSION, 'basis': 'trade workbench', 'captured_at': saved['captured_at'],
                    'window': {'start': saved['start'], 'end': saved['end']}, 'partner': teams[other]['name'],
                    'players': {'give': give_cards, 'get': get_cards}, 'trade_return': return_lens,
                    'consolidation': matched, 'projected': None}
        raise Unavailable(str(error)) from error
    box = box or {}  # tags.compute's result; the CLI passes it so tags keeps its two importers.
    players = {side: [_lenses(c, (box.get('players') or {}).get(c['id'])) for c in group]
               for side, group in (('give', give_cards), ('get', get_cards))}
    for side in players:
        for p in players[side]:
            card = next(c for c in cards if c['id'] == p['id'])
            p['autopilot_ppg'] = our_prices.get(p['id'])
            p['partner_value'] = {k: card.get(k) for k in
                                  ('market_ppg', 'perceived_ppg', 'form_ppg', 'form_games', 'form_weight')}
    pieces = players['give'] + players['get']
    from . import games_missed
    season_prices = games_missed.trade_prices(store.db, pieces)
    for piece in pieces:
        piece['season_risk'] = season_prices.get(piece['id'])
    ours_row = lambda result: next(t for t in result['teams'] if t['id'] == ours)
    gain = lambda result, lens: ours_row(result)['values'][lens]['gain']
    from . import trade_pricing
    from . import radar
    projected = workbench.with_saved_odds(projected, board, other, give_ids, get_ids, saved['captured_at'])
    our_row, partner_row = projected['teams']
    partner_gains = {lens: row['gain'] for lens, row in partner_row['values'].items()}
    result = {'version': VERSION, 'basis': 'trade workbench', 'captured_at': saved['captured_at'],
              'window': {'start': saved['start'], 'end': saved['end']}, 'partner': teams[other]['name'],
              'players': players, 'drops': {t['name']: t['drops'] for t in projected['teams'] if t['drops']},
              'our_drops': our_row['drops'], 'partner_drops': partner_row['drops'],
              'our_roster_legal': our_row['caps_after']['legal'], 'partner_roster_legal': partner_row['caps_after']['legal'],
              'projected': {'ours': gain(projected, 'private'), 'ours_espn': gain(projected, 'public'),
                            'partner': partner_gains['perceived'], 'partner_espn': partner_gains['public'],
                            'partner_private': partner_gains['private']},
              'acceptance_gate': projected['acceptance_gate'], 'odds': projected['odds'],
              'partner_playoff_loss': projected.get('partner_playoff_loss')}
    partner_context = next((p for p in board.get('partners', []) if p['id'] == other), None)
    manager = next((m for m in store.get_preference(radar.key(account), {}).get('managers', [])
                    if m['id'] == other), None)
    acceptance = trade_pricing.estimate({'give': give_cards, 'get': get_cards},
        {c['id']: c for c in cards}, trade_pricing.market_context(cards), partner_context, manager)
    march = march_pieces(store, account, saved, pieces, our_prices, season_prices, now)
    result['march'] = march
    result['acceptance_estimate'] = acceptance
    market_public, market_perceived = partner_gains['public'], partner_gains['perceived']
    needs = acceptance.get('fills_need', ())
    if matched and 'teams' in matched:
        values = matched['teams'][1]['four_week']
        weeks = min(28, (date.fromisoformat(frozen['windows'][-1]['end'])
                         - date.fromisoformat(frozen['start'])).days + 1) / 7
        market_public, market_perceived = values['public']['gain'] / weeks, values['perceived']['gain'] / weeks
        needs = matched['need_filled']
    result['partner_market'] = trade_pricing.lineup_market(
        {'get': get_cards}, {c['id']: c for c in cards}, market_public, market_perceived, needs=needs)
    if result['partner_market']:
        result['acceptance_estimate'] = {**acceptance, 'summary': result['partner_market']['summary']}
    if matched:
        result['consolidation'] = matched
    result.update(trade_pricing.price_checks(store.db, players, our_prices, risks=season_prices,
        march=None if march['status'] == 'off' else {pid: r.get('per_game') for pid, r in march['players'].items()}))
    result['price_disagreement'] = trade_pricing.disagreement(
        result['projected']['ours'], result['our_price_gain'], partner_gains['perceived'],
        partner_gains['private'], None)
    if out_cut and ours_row(out_cut)['drops'] != ours_row(projected)['drops']:
        result['out_cut'] = {'ours': gain(out_cut, 'private'), 'drops': ours_row(out_cut)['drops']}
    if return_lens:
        result['trade_return'] = return_lens
    return result


def march_pieces(store, account, saved, pieces, prices, risks, now):
    """march-v1 per trade piece (display, plus its weighted term in the adjusted check). Off: nothing."""
    from . import autopilot, games_missed, march as march_v1
    if autopilot.config(store)['march'] != 'on':
        return {'status': 'off', 'players': {}}
    teams = {e['playerPoolEntry']['player']['id']: e['playerPoolEntry']['player'].get('proTeamId')
             for e in saved.get('_entries') or []}
    durability = {p['id']: {'status': 'ok', 'factor': games_missed.relative_factor(risks[p['id']])}
                  for p in pieces if risks.get(p['id']) is not None}
    from .analytics_context import cached_schedule
    from .fraud_watch import league_scoring
    ctx = march_v1.context(store.db, account['id'], account['season'],
                           cached_schedule(store, account['season']).get('days') or {}, now,
                           stats_path=Path(store.path).parent / 'nba-stats/stats.sqlite3',
                           scoring=league_scoring(store.db, account['id'], account['season']),
                           values=march_v1.rank_values(store, account['id'], account['season'], prices))
    players = {}
    for p in pieces:
        card = {'id': p['id'], 'team': teams.get(p['id'])}
        info = march_v1.player(ctx, card, prices.get(p['id']), durability.get(p['id']))
        players[p['id']] = {**{k: v for k, v in info.items() if k != 'daily_edge'}, 'name': p['name'],
                            'per_game': march_v1.per_game(ctx, info, card['team'])}
    return {'status': 'on', 'version': march_v1.VERSION, 'weight': ctx['weight'], 'league_ratio': ctx['league_ratio'],
            'league_games': ctx['league_games'], 'players': players}


def march_lines(result):
    march = result.get('march') or {}
    if march.get('status') != 'on':
        return ['march off (autopilot --march off)'] if march else []
    from .march import bar, factors_text
    lines = [f"{march.get('version', 'march-v1')} (unproven, owner ramp weight {march['weight']:.2f}, roster chance 1 for trade pieces): Mar 1-28 games by week, expected pts vs "
             + (f"a league-average March ({march['league_games']:.1f} effective games)" if march.get('league_games') is not None
              else 'a league-average March (unknown: March schedule not cached)')]
    total = {'give': 0.0, 'get': 0.0}
    for side in ('give', 'get'):
        for p in result['players'][side]:
            m = march['players'].get(p['id']) or {}
            edge = f" · edge {m['edge']:+.0f} pts → {m['per_game']:+.2f}/g" if m.get('edge') is not None and m.get('per_game') is not None else ''
            lines.append(f"  {side} {p['name']}: {bar(m)} · {factors_text(m)}{edge}")
            total[side] += m.get('per_game') or 0.0
    lines.append(f"march check (display): return minus give {total['get'] - total['give']:+.2f}/g, included in the adjusted check")
    return lines


def trade_text(result):
    """Each player's projection and form, then the trade's projected gain."""
    from .trade_return import package_lines
    from .consolidation import lines as consolidation_lines

    if result['projected'] is None:
        sides = ' for '.join(' + '.join(p['name'] for p in result['players'][side]) for side in ('give', 'get'))
        return '\n'.join([f"{sides} · {result['partner']}",
                          'Standard workbench values unavailable for this package.',
                          *consolidation_lines(result.get('consolidation')),
                          *package_lines(result['trade_return'])])
    def num(v):
        return f"{v:5.1f}" if isinstance(v, (int, float)) else '    ?'
    pr = result['projected']
    lines = [f"{VERSION} trade · {result['basis']} {result['captured_at'][:16]} · {result['window']['start']}"
             f"–{result['window']['end']} · with {result['partner']}",
             f"FPTS/week · us {pr['ours']:+.1f} private ({pr['ours_espn']:+.1f} ESPN) · "
             f"{result['partner']} {pr['partner']:+.1f} market"]
    if 'partner_espn' in pr:
        lines[-1] += f" ({pr['partner_espn']:+.1f} ESPN, {pr['partner_private']:+.1f} private)"
    if loss := result.get('partner_playoff_loss'):
        lines[-1] += f" · partner loses {loss['pp']:.2f} pp in {loss['basis']} playoff odds, unlikely"
    if 'our_roster_legal' in result:
        for side, label in (('our', 'Us'), ('partner', result['partner'])):
            legal = 'legal roster' if result[f'{side}_roster_legal'] else 'illegal roster'
            lines.append(f"{label} · {legal} · forced drops {', '.join(result[f'{side}_drops']) or 'none'}")
    for basis, odds in (result.get('odds') or {}).items():
        if odds:
            before, after = odds['partner_before'], odds['partner_after']
            lines.append(f"{result['partner']} playoff odds {before:.2f}% → {after:.2f}% "
                         f"({after-before:+.2f} pp, {basis}, saved board)")
    if not result.get('odds'):
        lines.append('Playoff odds unavailable for this exact package.')
    if market := result.get('partner_market'):
        lines.append(f"Market context · {market['summary']}")
    elif estimate := result.get('acceptance_estimate'):
        lines.append(f"Market balance ({estimate['version']}, unvalidated) · {estimate['summary']}")
    lines.extend(consolidation_lines(result.get('consolidation')))
    lines.extend(result.get('price_disagreement', []))
    lines.append('                       ESPN   ours  form (g, min)')
    for side, label in (('give', 'give'), ('get', 'get ')):
        for p in result['players'][side]:
            f = p['form']
            form = f"{num(f['fpts'])} ({f['games'] or 0}g, {f['minutes'] or 0:.0f}m)" if f['fpts'] is not None else '    ? (no box)  '
            lines.append(f"{label} {p['name'][:17]:17} {num(p['projection']['espn'])} {num(p['projection']['ours'])} "
                         f"{form:16}" + (f" · {p['injury']}" if p['injury'] not in (None, 'ACTIVE') else ''))
            price = p.get('autopilot_ppg')
            market = p.get('partner_value') or {}
            lines.append(f"  autopilot corrected: {num(price).strip() if price is not None else 'unknown'}/g · "
                         f"partner before form {num(market.get('market_ppg')).strip()} → "
                         f"{num(market.get('perceived_ppg')).strip()}/g "
                         f"(form {num(market.get('form_ppg')).strip()}, "
                         f"{market.get('form_games') or 0:g}g, weight {market.get('form_weight') or 0:.2f}; market-heat-v3 unproven)")
            ours = p['projection']['ours']
            if price is not None and ours is not None and abs(ours-price) > 3:
                lines.append(f"  disagreement: {p['name']} workbench {ours:.1f} vs autopilot {price:.1f}/g (>3/g)")
    delta = result.get('our_price_gain')
    lines.append("our-price check (unproven, display only): " + (
        "unknown (autopilot value unavailable)" if delta is None else
        f"return minus give {delta:+.1f}/g · " +
        ("above our price" if delta > 0 else "below our price" if delta < 0 else "at our price")))
    lines.extend(result.get('price_caveats', []))
    from .games_missed import trade_lines
    lines.extend(trade_lines(result['players']))
    lines.extend(march_lines(result))
    if result.get('march_price_gain') is not None:
        lines.append(f"adjusted check (durability + March): return minus give {result['march_price_gain']:+.1f}/g")
    if result.get('out_cut'):
        cut = result['out_cut']
        lines.append(f"cutting {', '.join(cut['drops'])} instead reads us {cut['ours']:+.1f}, but only because he is "
                     f"valued 0 all horizon; his return is unpriced (--drop chooses the cut)")
    lines.append('form = box-line FPTS/g in the tags recent window')
    if result.get('trade_return'):
        lines.extend(package_lines(result['trade_return']))
    return '\n'.join(lines)


def annotate(store, saved, *, now=None):
    """/api/radar's what-if block: positional need for every rostered player and the exact swap of each
    plan step and one-for-one pickup row, keyed add:drop:effective date. Never raises into the route."""
    try:
        from .analytics_context import cached_schedule
        accounts = store.db.execute('SELECT season FROM accounts').fetchall()
        if len(accounts) != 1 or not saved.get('as_of'):
            raise Unavailable('Radar not captured.')
        live = live_flags(store, saved, now=now)
        ctx = planning_context(store, saved, cached_schedule(store, accounts[0][0]).get('days') or {}, active_play=live['active_play'])
    except Exception as error:  # Display only: a missing input blocks this block, never the route.
        return {'version': VERSION, 'blocked_reason': str(error) if isinstance(error, Unavailable)
                else type(error).__name__, 'need': {}, 'swaps': {}}
    cards = {c['id']: c for c in ctx['roster'] + ctx['pool']}
    effective = effective_date(ctx, next_day=False, now=now)
    wanted = {(s['add']['id'], s['drop']['id'], s.get('effective_date') or effective)
              for s in (ctx['plan'].get('plan') or {}).get('steps') or []}
    for c in (saved.get('pickup_assessment') or {}).get('candidates') or []:
        adds, drops = c.get('adds') or [c.get('add')], c.get('drops') or [c.get('drop')]
        if len(adds) == 1 and len(drops) == 1 and adds[0] and drops[0]:
            wanted.add((adds[0]['id'], drops[0]['id'], effective))
    swaps = {}
    for add_id, drop_id, when in wanted:
        add, drop = cards.get(add_id), cards.get(drop_id)
        if add and drop and drop in ctx['roster']:
            result = summarize(ctx, add, drop, compare(ctx, add, drop, effective=max(when, effective)), live,
                               effective=max(when, effective))
            swaps[f'{add_id}:{drop_id}:{when}'] = result
    try:
        moves = ir_moves(ctx, live, effective=effective)
        from . import lead_guard, swap_display
        review = swap_display.for_capture(store, saved)
        moves = [review.row(move, ir=True) for move in moves]
        for move in moves:
            lead_guard.attach(store, move, ctx, live)
    except Exception as error:  # Display only, like the rest of this block.
        moves = {'blocked_reason': type(error).__name__}
    return {'version': VERSION, 'blocked_reason': None, 'basis': ctx['source'], 'through': ctx['through'],
            'effective': effective, 'need': positional_need(ctx), 'swaps': swaps, 'ir_moves': moves}


def steps_text(side):
    """'Bones Hyland 15.2 ESPN → 12.0 FA bias → 9.9 minutes ×0.82 → 9.9 pundit → 8.6 fraud ×0.87' from Radar's
    saved chain; steps that changed nothing are left out. None without saved steps."""
    steps = (side or {}).get('steps')
    if not steps or steps.get('espn') is None:
        return None
    parts = [f"{steps['espn']:.1f} ESPN"]
    last = steps['espn']
    games = steps.get('realized_games')
    # observed-v1 / v1.1 replace the realized shrink; name the rule so a cold-slump value is not read as plain realized.
    label = {'observed-v1': 'observed', 'observed-v1.1': 'observed cold'}.get(steps.get('value_basis'), 'realized')
    realized = f'{label} ({games} g)' if games else label
    for key, label, factor in (('fa_bias', 'FA bias', None), ('minutes', 'minutes', 'minutes_factor'),
                               ('realized', realized, None),
                               ('pundit', 'pundit', None), ('fraud', 'fraud', 'fraud_factor')):
        value = steps.get(key)
        if value is None or value == last:
            continue
        mult = steps.get(factor) if factor else None
        parts.append(f"{value:.1f} {label}" + (f" ×{mult:.2f}" if isinstance(mult, (int, float)) else ''))
        last = value
    return f"  value {side['name']}: " + ' → '.join(parts) + ' /game'


def text(result):
    """The CLI's plain report: one line per day, then the totals and flags."""
    from . import lead_guard
    if 'when' in result:
        def number(n):
            return f'{n:+.1f}' if isinstance(n, (int, float)) else 'unknown'
        return '\n'.join(f"{r['date']} · drop {(r['drop'] or {}).get('name', '—')} · "
            f"{number(r['lead_guard']['chance_delta_pp'])} pp · {number(r['matchup_points'])} matchup pts · "
            f"{number(r['next_week_points'])} next week pts · {number(r['ros_per_game'])} ROS/game · "
            f"{r['lead_guard']['verdict']} · {r.get('snipe_v1') or 'unknown'}" for r in result['when'])
    def who(side):
        return f"{side['name']} ({', '.join(side['flags']) or 'no flags'})" if side else '—'
    lines = [f"{VERSION} · {result['basis']} basis · Radar {result['as_of']} · through {result['through']}"
             f" · effective {result['effective']}",
             f"add {who(result['add'])} · drop {who(result['drop'])}"
             + (f" · chosen by the engine" if result.get('chosen_by') else '')]
    if result.get('horizon') == 'next_week':
        lines.append(f"Next week · fresh add budget {result['budget'].get('cap')} · conditional pool and health")
        for claim in result.get('assumptions', {}).get('assumed_claims', []):
            lines.append(f"Assume pending claim wins: add {claim['add']}, drop {claim['drop']}")
        for name in result.get('assumptions', {}).get('released', []):
            lines.append(f"Assume healthy IR released: {name}")
    for rule in result.get('no_timeline') or []:
        lines.append(f"unknown: {rule['name']} return (owner no-timeline, no games priced before {rule['until']})")
    for d, names in (result.get('sits') or {}).items():
        lines.append(f"scenario: {', '.join(names)} sits {date.fromisoformat(d).strftime('%a')}")
    if result.get('illegal'):
        # An illegal swap has no gain: print none, so no partial read of this report can find one
        # (owner 2026-11-22, after a +90.7 sat beside "ILLEGAL" and was quoted as a gain).
        lines.append(f"ILLEGAL: {result['illegal']} · no gain shown")
        lines.append("matchup ILLEGAL · next week ILLEGAL · rest of season ILLEGAL: the swap cannot be made as written")
        from .sanity import lines as sanity_lines
        return '\n'.join(lines + sanity_lines(result))
    for r in result['days']:
        weekday = date.fromisoformat(r['date']).strftime('%a')
        lines.append(f"  {weekday} {r['date']}: starts {r['before']['starts']}->{r['after']['starts']} of "
                     f"{r['before']['open']} · pts {r['before']['points']:.1f}->{r['after']['points']:.1f} "
                     f"({r['delta']:+.1f})" + (f" · {'; '.join(r['reasons'])}" if r['reasons'] else ''))
        risk = r.get('rest_risk') or {}
        if risk.get('before') or risk.get('after'):
            shown = {p['id']: p for p in risk.get('before', []) + risk.get('after', [])}
            lines[-1] += ' · rest risk: ' + ', '.join(f"{p['name']} {p['p_sit']:.0%}" for p in shown.values()) + ' (unproven, before/after starters)'
    if result.get('path_blocked'):
        lines.append('Path unavailable: ' + result['path_blocked'])
    elif result.get('path'):
        path = result['path']
        lines.append(f"week path net {path['net']:+.1f} · keep cost spent {path['keep_cost_spent']:.1f}")
        for step in path['steps']:
            lines.append(f"  path {step['effective_date']}: add {step['add']['name']}, drop {step['drop']['name']}"
                         + (' (conditional)' if step.get('conditional') else ''))
    if result.get('keep_cost'):
        d = result.get('keep_durability') or {}
        factor = lambda k: f" (durability ×{d[k]['factor']:.2f}{'' if d[k].get('share') is not None else ' unknown'})" if d.get(k) else ''
        lines.append(f"keep cost next matchup week: drop {result['keep_cost']['drop']}{factor('drop')} · add {result['keep_cost']['add']}{factor('add')}")
    ros = result['ros']
    lines.append(f"matchup {result['matchup_delta']:+.1f} pts · starts {result['starts_delta']:+d}")
    nxt = result.get('next_week')
    if nxt:
        lines.append(f"next week ({nxt['from']}–{nxt['through']}) {nxt['delta']:+.1f} pts · starts "
                     f"{nxt['starts_delta']:+d} (before next week's own streams)")
    if ros['per_game'] is not None:
        espn = f" · ESPN {ros['espn_per_game']:+.1f}" if ros['espn_per_game'] is not None else ''
        bar = f" · hold bar {ros['hold_bar']:.1f}" if ros['hold_bar'] is not None else ''
        drop = result['drop']
        lines.append(f"rest of season {ros['per_game']:+.1f} /game{espn}{bar}"
                     + (f" · {drop['name']} {drop['value']:.1f} ({drop['vs_bar']:+.1f} vs bar)"
                        if drop and drop.get('vs_bar') is not None else ''))
    else:
        lines.append('rest of season unvalued: no projection on one side')
    for side in ('add', 'drop'):
        line = steps_text(result.get(side))
        if line:
            lines.append(line)
    need = result.get('positional_need')
    if need:
        lines.append('positional need: ' + ', '.join(
            f"only {m['slot']} {date.fromisoformat(m['date']).strftime('%a')}" for m in need['marks']))
    for alt in result.get('alternatives') or []:
        lines.append(f"  alt drop {alt['drop']}: matchup {alt['matchup_delta']:+.1f} · "
                     + (f"{alt['per_game']:+.1f} /game" if alt['per_game'] is not None else 'unvalued /game')
                     + (f" ({', '.join(alt['flags'])})" if alt['flags'] else ''))
    if result.get('lead_guard'):
        lines.append(lead_guard.text(result['lead_guard']))
    if result.get('safe_from'):
        safe = result['safe_from']
        lines.append(f"safe from {safe['date']}: drop {safe['drop']['name']}")
    stack = result.get('stacked')
    if stack:
        lines.append('pending, not yet landed: ' + '; '.join(stack['moves']))
        if stack.get('skipped'):
            lines.append(f"if they land: {stack['skipped']}")
        else:
            empty = ', '.join(f"{'/'.join(e['slots'])} {date.fromisoformat(e['date']).strftime('%a')}"
                              for e in stack['emptied'])
            lines.append(f"if they land (stack-v1): matchup {stack['matchup_delta']:+.1f} pts · starts "
                         f"{stack['starts_delta']:+d}" + (f" · empties {empty}" if empty else '')
                         + (f" · ESPN-priced: {', '.join(stack['espn_priced'])}" if stack['espn_priced'] else '')
                         + (f" · unpriced: {', '.join(stack['unpriced'])}" if stack['unpriced'] else ''))
    from .sanity import lines as sanity_lines
    lines += sanity_lines(result)
    return '\n'.join(lines)


def rest_display(result, ctx, risks):
    """Display the single-sit sensitivity beside both rosters. Never changes a plan or rank."""
    if not risks:
        return
    from . import rest_risk
    ctx = {**ctx, 'sits': {d: {p['id'] for p in ctx['roster'] if p['name'] in names}
                            for d, names in (result.get('sits') or {}).items()}}
    add = result.get('add')
    drop = result.get('drop')
    after = [p for p in ctx['roster'] if not drop or p['id'] != drop['id']]
    if add:
        after += [{**p, 'slot': BENCH} for p in ctx['pool'] + ctx['roster'] if p['id'] == add['id']]
    losses_before = rest_risk.display(ctx, risks)
    losses_after = rest_risk.display(ctx, risks, roster=after)
    for row in result['days']:
        # Keep the original index: a later day must not acquire today's lineup locks.
        for side in ('before', 'after'):
            losses = losses_before if side == 'before' or not row['swapped'] else losses_after
            row.setdefault('rest_risk', {})[side] = [r for r in losses if r['date'] == row['date']]


def saved_rest_risks(store, now=None):
    """Read the latest private shadow run by SQL. Missing or >36h-old evidence is unknown."""
    import json
    now = now or datetime.now(timezone.utc)
    if not store.db.execute("SELECT 1 FROM sqlite_master WHERE name='rest_risk_runs'").fetchone():
        return []
    row = store.db.execute('SELECT computed_at,payload FROM rest_risk_runs ORDER BY seq DESC LIMIT 1').fetchone()
    if not row or not timedelta(0) <= now-_stamp(row[0]) <= timedelta(hours=36):
        return []
    result = json.loads(row[1])
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1 or tuple(accounts[0]) != (result['account_id'], result['season']):
        return []
    return result['players']
