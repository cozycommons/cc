"""Confirmed next-day swaps (docs/roster-swap.md, next-day mode) that today's ESPN roster cannot show yet.

ESPN applies a move sent after the lock from the next scoring period, so the current period's roster
still lists the dropped player until midnight. Radar overlays these journaled swaps on its planning
roster so add-path, whatif, next-week and pickup rows plan on the roster we will actually have.
Only a swap whose latest journal row is `ok` counts: unknown, failed or mismatched outcomes never do.
"""
from espn.lineup import find_member_team


def confirmed(events):
    """Latest journal row per attempt that is an `ok` next-day swap with an effective period and date."""
    latest = {}
    for e in events:
        if e.get('attempt_id'):
            latest[e['attempt_id']] = e
    return [e for e in latest.values()
            if e.get('status') == 'ok' and (e.get('effective') or {}).get('mode') == 'next_day'
            and (e.get('effective') or {}).get('scoring_period_id') is not None
            and (e.get('effective') or {}).get('date')]


def leaving(events, period):
    """Ids we already dropped in a confirmed next-day swap that takes effect after `period`."""
    return {int(e['drop']['id']) for e in confirmed(events)
            if period is not None and e['effective']['scoring_period_id'] > period and e.get('drop')}


def overlay(store, account, client, base, ours):
    """Replace each pending swap's drop entry in `ours` with the add's entry from the effective period.

    Reads ESPN (read-only) once per effective period, and only when a swap is pending. A swap applies
    only when that read confirms it (add on our roster, drop gone). Returns
    {add_id: {'add', 'drop', 'effective_date', 'scoring_period_id', 'replaces': today's drop entry}}.
    """
    period = base.get('scoringPeriodId')
    pending = [e for e in confirmed(store.list_swaps(account['id']))
               if period is not None and e['effective']['scoring_period_id'] > period
               and e.get('add') and e.get('drop')]
    applied, reads = {}, {}
    entries = (ours.get('roster') or {}).get('entries') or []
    for e in pending:
        effective = e['effective']['scoring_period_id']
        if effective not in reads:
            later = client.get_league(['mTeam', 'mRoster'], scoring_period_id=effective) or {}
            reads[effective] = {x['playerId']: x for x in
                                (find_member_team(later, account['swid']).get('roster') or {}).get('entries') or []}
        roster = reads[effective]
        add_id, drop_id = e['add']['id'], e['drop']['id']
        index = next((i for i, x in enumerate(entries) if x['playerId'] == drop_id), None)
        if add_id not in roster or drop_id in roster or index is None:
            continue
        applied[add_id] = {'add': e['add'], 'drop': e['drop'], 'effective_date': e['effective']['date'],
                           'scoring_period_id': effective, 'replaces': entries[index]}
        entries[index] = roster[add_id]
    return applied


def espn_ids(saved):
    """Radar's saved roster ids as ESPN's current period lists them: pending swaps undone."""
    ids = {int(c['id']) for c in saved.get('roster_review') or []}
    for move in saved.get('pending_next_day') or []:
        ids = (ids - {int(move['add']['id'])}) | {int(move['drop']['id'])}
    return sorted(ids)


# ---- stack-v1: uncertain pending moves (owner 2026-11-16: "We should catch ourselves messing up with the
# stacking moves") ------------------------------------------------------------------------------------------
# A waiver claim can lose to a higher priority and a trade offer can be declined, so these are never applied to
# plans. whatif prices each move a second time as if they all landed, and sanity-v1 flags a drop that would leave
# a position with one healthy player or none (Draymond Green 11-10, then Gafford, Zion and Turner on 11-16).

POSITIONS = {0: 'PG', 1: 'SG', 2: 'SF', 3: 'PF', 4: 'C'}
IR_SLOT = 13


def uncertain(base, team_id):
    """Our PENDING ESPN waiver claims and the trade offers we sent, from a league read with mPendingTransactions.

    Returns [{'kind': 'claim'|'trade', 'id', 'process_date', 'expires', 'out': [ids], 'in': [ids]}]. An offer
    another team sent us is not ours to stack until we accept it, so it is left out.
    """
    moves = []
    for row in base.get('pendingTransactions') or []:
        if not isinstance(row, dict) or row.get('status') != 'PENDING' or row.get('teamId') != team_id:
            continue
        if row.get('type') == 'WAIVER':
            kind = 'claim'
        elif row.get('type') == 'TRADE_PROPOSAL' and (row.get('teamActions') or {}).get(str(team_id)) == 'ACCEPTED':
            kind = 'trade'
        else:
            continue
        items = row.get('items') or []
        moves.append({'kind': kind, 'id': row.get('id'), 'process_date': row.get('processDate'),
                      'expires': row.get('expirationDate'),
                      'out': [i['playerId'] for i in items if i.get('fromTeamId') == team_id and i.get('playerId')],
                      'in': [i['playerId'] for i in items if i.get('toTeamId') == team_id and i.get('playerId')]})
    return moves


def label(move):
    """'claim + Jalen Suggs − Daniel Gafford' from a saved move's names."""
    names = lambda key: ', '.join(move.get(f'{key}_names') or [str(i) for i in move.get(key) or []])
    return f"{move['kind']} + {names('in')} − {names('out')}"


def thin_positions(roster, pending, add=None, drop=None):
    """{position: [(name, ESPN status)]} for each of PG/SG/SF/PF/C left with at most one eligible player who is
    not OUT, once every pending move lands and this add/drop is made. IR occupants do not count."""
    gone = {p for m in pending or () for p in m.get('out') or ()} | ({drop['id']} if drop else set())
    cards = [c for c in roster if c['id'] not in gone and c.get('slot') != IR_SLOT]
    seen = {c['id'] for c in cards}
    for c in [c for m in pending or () for c in m.get('in_cards') or ()] + ([add] if add else []):
        if c and c['id'] not in seen and c['id'] not in gone:
            cards.append(c)
            seen.add(c['id'])
    thin = {}
    for slot, name in POSITIONS.items():
        able = [c for c in cards if slot in (c.get('eligible') or ()) and (c.get('injury') or 'ACTIVE') != 'OUT']
        if len(able) <= 1:
            thin[name] = [(c['name'], c.get('injury') or 'ACTIVE') for c in able]
    return thin
