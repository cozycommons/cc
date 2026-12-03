"""move-list-v1: this week's candidate moves ranked by the change in our playoff odds.

One objective (docs/move-list.md): every candidate is priced by the same season
simulation the trade board confirms with (trades.SeasonConfirmation, season-v2.1 when it can run), on our private
values, with common random draws, so differences between moves are not draw noise. Title odds sit beside.

Candidates: each of the best free agents by our private value for each of our lowest-valued droppable players, and
the saved trade board's 1-for-1 and package ideas. Display only: nothing here submits to ESPN, and guarded holds,
pins and IR are never offered as drops. Each move is decided by hand.
"""
from __future__ import annotations

import copy
from datetime import datetime, timezone

from espn.lineup import IR_SLOT, find_member_team

VERSION = 'move-list-v1'
FREE_AGENTS = 12
DROPS = 4
TRADES = 12
TRIALS = 2000
SEED = 71
PHANTOM = -1  # A holding team for free agents while their private lenses are built; never simulated.


KEEP = ('core', 'hold')  # card verdicts a listed move never gives up or drops


def card_marks(give, get, verdicts):
    """Names whose player-card verdict a move contradicts: players we would give or drop that are core or holds,
    and players we would get that are avoids."""
    return ([p['name'] for p in give if verdicts.get(p['id']) in KEEP],
            [p['name'] for p in get if verdicts.get(p['id']) == 'avoid'])


def _pid(entry):
    return entry.get('playerId', entry['playerPoolEntry']['player']['id'])


def free_agent_entries(pool, owned):
    """ESPN pool items as roster entries; only free agents and waiver players not already rostered."""
    out = []
    for item in pool:
        player = item.get('player') or {}
        if item.get('status') in ('FREEAGENT', 'WAIVERS') and player.get('id') and player['id'] not in owned:
            out.append({'playerId': player['id'], 'lineupSlotId': 12, 'playerPoolEntry': {'player': player},
                        '_status': item.get('status')})
    return out


def with_free_agents(payload, entries):
    return {**payload, 'teams': payload['teams'] + [{'id': PHANTOM, 'name': 'free agents', 'roster': {'entries': entries}}]}


def without_phantom(payload):
    return {**payload, 'teams': [t for t in payload['teams'] if t['id'] != PHANTOM]}


def swap_in(payload, team_id, out_ids, in_entries):
    """Payload with team_id's out_ids removed and in_entries added to its bench."""
    teams = []
    for t in payload['teams']:
        if t['id'] == team_id:
            entries = [e for e in t['roster']['entries'] if _pid(e) not in out_ids]
            entries += [{**e, 'lineupSlotId': 12} for e in in_entries]
            t = {**t, 'roster': {**t['roster'], 'entries': entries}}
        teams.append(t)
    return {**payload, 'teams': teams}


def droppable(team, lenses, never):
    """Our active players we may offer as drops, lowest private value first."""
    rows = [(lenses[_pid(e)]['private_ppg'] or 0., _pid(e)) for e in team['roster']['entries']
            if e['lineupSlotId'] != IR_SLOT and _pid(e) not in never]
    return [pid for _, pid in sorted(rows)]


def board_trades(board, limit=TRADES):
    """The saved trade board's ideas as (source, row), best our-private gain first, one per package."""
    seen, rows = set(), []
    for source in ('edge_trades', 'trades'):
        for row in board.get(source) or []:
            key = (row['partner_team_id'], frozenset(p['id'] for p in row['give']), frozenset(p['id'] for p in row['get']))
            if key not in seen:
                seen.add(key)
                rows.append((source, row))
    rows.sort(key=lambda r: -(r[1].get('our_private_gain') or r[1].get('our_gain') or 0))
    return rows[:limit]


def build(store, account, payload, schedule, *, pool, injuries, now, board=None, verdicts=None, trials=TRIALS,
          seed=SEED):
    from . import autopilot, trade_lenses
    from .roster_policy import get_policy, guarded_ids, protected_ids
    from .trades import SeasonConfirmation
    ours = find_member_team(payload, account['swid'])['id']
    owned = {_pid(e) for t in payload['teams'] for e in t['roster']['entries']}
    fa_entries = free_agent_entries(pool, owned)
    augmented = with_free_agents(payload, fa_entries)
    lenses = trade_lenses.build_lenses(store, account, augmented, now)
    players = {_pid(e): e['playerPoolEntry']['player'] for t in augmented['teams'] for e in t['roster']['entries']}
    private_all = trade_lenses.apply_lens(augmented, lenses)
    private = without_phantom(private_all)
    private_fa = {_pid(e): e for t in private_all['teams'] if t['id'] == PHANTOM for e in t['roster']['entries']}

    confirmation = SeasonConfirmation(store, account, payload, schedule, trials=trials, seed=seed,
                                      injuries=injuries, now=now).with_lens(private)
    before = confirmation.outcomes_before()

    policy = get_policy(store)
    never = guarded_ids(policy) | protected_ids(policy) | set(autopilot.config(store)['pins']['hold'])
    team = next(t for t in private['teams'] if t['id'] == ours)
    drops = droppable(team, lenses, never)[:DROPS]
    adds = sorted((pid for pid in private_fa if lenses[pid].get('private_ppg') is not None
                   and players[pid].get('injuryStatus') not in ('OUT', 'SUSPENSION')),
                  key=lambda pid: (-lenses[pid]['private_ppg'], pid))[:FREE_AGENTS]

    verdicts = verdicts or {}
    skipped = []

    def priced(kind, swapped, changed, **row):
        after = confirmation.check_outcomes(swapped, changed)
        ob, oa = before[ours], after[ours]
        return {'kind': kind, **row,
                'playoff_before': round(ob['playoff_pct'], 2), 'playoff_after': round(oa['playoff_pct'], 2),
                'playoff_change': round(oa['playoff_pct'] - ob['playoff_pct'], 2),
                'title_before': round(ob['title_pct'], 2), 'title_after': round(oa['title_pct'], 2),
                'title_change': round(oa['title_pct'] - ob['title_pct'], 2)}

    def card(pid):
        lens = lenses[pid]
        return {'id': pid, 'name': lens['name'], 'private_ppg': lens.get('private_ppg'),
                'public_ppg': lens.get('public_ppg'), 'injury': players[pid].get('injuryStatus')}

    moves = []
    for drop in drops:
        for add in adds:
            holds, avoids = card_marks([card(drop)], [card(add)], verdicts)
            if holds:
                skipped.append({'kind': 'add', 'add': lenses[add]['name'], 'holds': holds})
                continue
            swapped = swap_in(private, ours, {drop}, [private_fa[add]])
            moves.append(priced('add', swapped, {ours}, add=card(add), drop=card(drop),
                                waivers=private_fa[add].get('_status') == 'WAIVERS', avoids=avoids))
    for source, row in board_trades(board or {}):
        partner = row['partner_team_id']
        give, get = {p['id'] for p in row['give']}, {p['id'] for p in row['get']}
        if give & never or not give <= {_pid(e) for e in team['roster']['entries']}:
            continue
        theirs = next((t for t in private['teams'] if t['id'] == partner), None)
        if theirs is None or not get <= {_pid(e) for e in theirs['roster']['entries']}:
            continue
        holds, avoids = card_marks([card(p) for p in give], [card(p) for p in get], verdicts)
        if holds:
            skipped.append({'kind': 'trade', 'partner': theirs.get('name'), 'holds': holds,
                            'get': [lenses[p]['name'] for p in sorted(get)]})
            continue
        get_entries = [e for e in theirs['roster']['entries'] if _pid(e) in get]
        give_entries = [e for e in team['roster']['entries'] if _pid(e) in give]
        swapped = swap_in(swap_in(private, ours, give, get_entries), partner, get, give_entries)
        moves.append(priced('trade', swapped, {ours, partner}, source=source, partner_id=partner,
                            partner=theirs.get('name'), give=[card(p) for p in sorted(give)],
                            get=[card(p) for p in sorted(get)],
                            partner_public_gain=row.get('partner_public_gain', row.get('their_gain')),
                            partner_perceived_gain=row.get('partner_perceived_gain'), avoids=avoids))
    moves.sort(key=lambda m: (-m['playoff_change'], -m['title_change']))
    return {'version': VERSION, 'generated_at': now.isoformat(), 'forecast': confirmation.forecast,
            'trials': trials, 'seed': seed, 'our_team_id': ours,
            'before': {'playoff_pct': round(before[ours]['playoff_pct'], 2), 'title_pct': round(before[ours]['title_pct'], 2)},
            'considered': {'adds': len(adds), 'drops': len(drops), 'trades': sum(m['kind'] == 'trade' for m in moves)},
            'moves': moves, 'skipped_holds': skipped}


def capture(*, now=None, trials=TRIALS, seed=SEED):
    """Read-only ESPN reads, then build and save the list under move_list:{account}:{season}."""
    from espn.espn_client import EspnClient
    from . import injury_feed, season
    from .storage import SQLiteStore
    now = now or datetime.now(timezone.utc)
    store = SQLiteStore()
    try:
        account = store.get_account()
        client = EspnClient(account['espn_s2'], account['swid'], account['league_id'], account['season'])
        payload = client.get_league(['mSettings', 'mTeam', 'mRoster', 'mMatchupScore', 'mScoreboard', 'mDraftDetail'])
        schedule = season.load_schedule(store, payload, account['season'], now=now)
        board = store.get_preference(f"trades:{account['id']}:{account['season']}", {})
        from . import player_card
        result = build(store, account, payload, schedule, pool=client.get_available_players(limit=300),
                       injuries=injury_feed.capture(store.db, now), now=now, board=board,
                       verdicts=player_card.verdicts(), trials=trials, seed=seed)
        store.set_preference(f"move_list:{account['id']}:{account['season']}", result)
        return result
    finally:
        store.close()


def _name(cards):
    return ' + '.join(c['name'] for c in cards)


def text(result, limit=15):
    b = result['before']
    forecast = result.get('forecast') or {}
    head = [f"Move list · {VERSION} · {result['generated_at'][:16]} · {result['trials']} trials, common draws · "
            f"{forecast.get('label') or forecast.get('version') or forecast.get('reason') or ''}",
            f"Now: playoff {b['playoff_pct']:.1f}% · title {b['title_pct']:.2f}% · "
            f"{result['considered']['adds']} free agents × {result['considered']['drops']} drops, "
            f"{result['considered']['trades']} trades priced. Display only; you decide.",
            f"  {'playoff':>8} {'title':>7}  move"]
    for m in result['moves'][:limit]:
        if m['kind'] == 'add':
            what = (f"add {m['add']['name']} ({m['add']['private_ppg']:.1f}/g), drop {m['drop']['name']} "
                    f"({m['drop']['private_ppg']:.1f}/g){' · waiver claim' if m['waivers'] else ''}")
        else:
            gain = m.get('partner_public_gain')
            accept = ('' if gain is None else f" · they {gain:+.1f} ESPN/wk" +
                      (' (likely no)' if gain < 0 else ''))
            what = f"trade {_name(m['give'])} for {_name(m['get'])} with {m['partner']}{accept}"
        flag = ' · title down' if m['playoff_change'] > 0 and m['title_change'] < 0 else ''
        if m.get('avoids'):
            flag += f" · gets {', '.join(m['avoids'])}, an avoid on his card"
        head.append(f"  {m['playoff_change']:+7.2f}pp {m['title_change']:+6.2f}pp  {what}{flag}")
    holds = sorted({n for s in result.get('skipped_holds') or [] for n in s['holds']})
    if holds:
        head.append(f"Not listed: {len(result['skipped_holds'])} moves that give up {', '.join(holds)}, "
                    f"core or hold on their cards (`courtside card`).")
    return '\n'.join(head)


# -- decision and offer log ------------------------------------------------------------------------
# Every move acted on (an offer sent, a swap made, a move passed) and how it ended: the league's only
# acceptance evidence. Rows are never rewritten; an outcome is a new row pointing at the move it settles.

ACTIONS = ('sent', 'made', 'passed')
ENDINGS = ('accepted', 'declined', 'countered', 'expired')


def init_log(db):
    from .saved_evidence import append_only
    db.execute('CREATE TABLE IF NOT EXISTS move_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, '
               'move_id INTEGER REFERENCES move_log(id), outcome TEXT NOT NULL, text TEXT NOT NULL, '
               'list_generated_at TEXT)')
    append_only(db, 'move_log')


def log(db, outcome, text, *, now, move_id=None, list_generated_at=None):
    allowed = ENDINGS if move_id else ACTIONS
    if outcome not in allowed:
        raise ValueError(f'outcome must be one of {", ".join(allowed)}')
    if not text.strip():
        raise ValueError('describe the move')
    init_log(db)
    if move_id and not db.execute('SELECT 1 FROM move_log WHERE id=? AND move_id IS NULL', (move_id,)).fetchone():
        raise ValueError(f'no logged move #{move_id}')
    with db:
        cur = db.execute('INSERT INTO move_log(at,move_id,outcome,text,list_generated_at) VALUES(?,?,?,?,?)',
                         (now.isoformat(), move_id, outcome, text.strip(), list_generated_at))
    return cur.lastrowid


def log_rows(db):
    init_log(db)
    return [dict(zip(('id', 'at', 'move_id', 'outcome', 'text', 'list_generated_at'), r))
            for r in db.execute('SELECT id,at,move_id,outcome,text,list_generated_at FROM move_log ORDER BY id')]


def log_text(rows):
    if not rows:
        return 'move log: empty. Record one with `courtside move-list --log sent "Turner for Acuff to a rival\'s"`.'
    settled = {r['move_id']: r for r in rows if r['move_id']}
    lines = ['move log · newest last']
    for r in rows:
        if r['move_id']:
            continue
        end = settled.get(r['id'])
        lines.append(f"  #{r['id']} {r['at'][:10]} {r['outcome']:9} {r['text']}"
                     + (f" → {end['outcome']} {end['at'][:10]}{' · ' + end['text'] if end['text'] != end['outcome'] else ''}"
                        if end else ''))
    return '\n'.join(lines)
