"""waiver-report-v1 (owner 2026-11-17: "do we have a way to see who else wanted him", then "Ok fix forward").

Every processed waiver night from ESPN's own transaction log: each claimed player, the winner, the teams whose
bids lost, and the waiver order before and after. ESPN hides other teams' claims until they process, so this is
hindsight: who wanted whom, and what our priority bought. Read-only and display only; no decision path reads it.

The league uses rolling waivers without a reset (acquisitionSettings.waiverOrderReset false): a winning claim
sends the team to the back. ESPN gives no order history, so the order is replayed from reverse draft order
through every executed claim, and checked two ways: the replay must land on ESPN's current waiverRank, and on
each contested player the winner must sit ahead of every losing bidder.
"""
from datetime import datetime
from zoneinfo import ZoneInfo

VERSION = 'waiver-report-v1'
PACIFIC = ZoneInfo('America/Los_Angeles')


def collect(client, current_period):
    """Every waiver transaction of the season, deduped by id (a claim shows in more than one period)."""
    seen = {}
    for period in range(1, current_period + 1):
        for t in client.get_waiver_transactions(period):
            if t.get('id') and t.get('processDate'):
                seen[t['id']] = t
    return list(seen.values())


def _items(t):
    add = next((i.get('playerId') for i in t.get('items') or [] if i.get('type') == 'ADD'), None)
    drop = next((i.get('playerId') for i in t.get('items') or [] if i.get('type') == 'DROP'), None)
    return add, drop


def report(transactions, league, names, our_team):
    """league: ESPN mTeam + mDraftDetail payload. names: {player_id: name}."""
    teams = {t['id']: t.get('name') or f"team {t['id']}" for t in league.get('teams') or []}
    espn_rank = {t['id']: t.get('waiverRank') for t in league.get('teams') or []}
    round1 = [p['teamId'] for p in (league.get('draftDetail') or {}).get('picks') or [] if p.get('roundId') == 1]
    order = round1[::-1]
    nights = {}
    for t in transactions:
        if t.get('type') != 'WAIVER' or t.get('status') == 'PENDING' or t.get('status') == 'CANCELED':
            continue
        # Losing bids carry their own processDate, seconds or minutes off the winner's: group by Pacific night.
        night = datetime.fromtimestamp(t['processDate'] / 1000, PACIFIC).date().isoformat()
        nights.setdefault(night, []).append(t)
    rows, inconsistent = [], 0
    for when in sorted(nights):
        claims = nights[when]
        before = list(order)
        players = {}
        for t in claims:
            add, _ = _items(t)
            players.setdefault(add, {'winner': None, 'lost': []})
            if t['status'] == 'EXECUTED':
                players[add]['winner'] = t['teamId']
            else:
                players[add]['lost'].append(t['teamId'])
        # ESPN awards in priority order; the replay moves each winner to the back as it wins.
        for add, p in sorted(players.items(), key=lambda kv: before.index(kv[1]['winner']) if kv[1]['winner'] in before else 99):
            rank = {team: i for i, team in enumerate(order)}
            if p['winner'] in rank and any(team in rank and rank[team] < rank[p['winner']] for team in p['lost'] if team != p['winner']):
                inconsistent += 1
            if p['winner'] in order:
                order.remove(p['winner'])
                order.append(p['winner'])
        first = min(t['processDate'] for t in claims)
        rows.append({'processed': datetime.fromtimestamp(first / 1000, PACIFIC).isoformat(timespec='minutes'),
                     'claims': [{'player': names.get(add, str(add)), 'player_id': add,
                                 'winner': teams.get(p['winner']) if p['winner'] else None,
                                 'lost': [teams.get(team, str(team)) for team in sorted(set(p['lost']) - {p['winner']})],
                                 'ours': our_team == p['winner'] or our_team in p['lost'], 'won': our_team == p['winner'],
                                 'contested': bool(set(p['lost']) - {p['winner']})}
                                for add, p in players.items()],
                     'our_rank_before': before.index(our_team) + 1 if our_team in before else None,
                     'our_rank_after': order.index(our_team) + 1 if our_team in order else None})
    now = sorted((r, team) for team, r in espn_rank.items() if r is not None)
    return {'version': VERSION, 'nights': rows, 'our_rank_now': espn_rank.get(our_team), 'teams': len(teams),
            'replay_matches_espn': [team for _, team in now] == order,
            'inconsistent_contests': inconsistent,
            'basis': 'rolling waivers from reverse draft order through every executed claim; ESPN shows other teams\' '
                     'claims only after they process, so contested/uncontested is hindsight'}


def text(result):
    lines = [f"{result['version']} · every processed waiver claim · our priority now {result['our_rank_now']} of {result['teams']}",
             f"{'processed (PT)':<17} {'our rank':>8}  {'player':<24} {'winner':<28} lost bids"]
    for night in result['nights']:
        for i, c in enumerate(night['claims']):
            us = f"{night['our_rank_before']}→{night['our_rank_after']}" if i == 0 else ''
            lost = ', '.join(c['lost']) or 'uncontested'
            mark = '▸' if c['ours'] else ' '
            lines.append(f"{mark}{night['processed'][5:16].replace('T', ' '):<16} {us:>8}  {c['player'][:23]:<24} "
                         f"{(c['winner'] or '—')[:27]:<28} {lost}")
    ours = [c for n in result['nights'] for c in n['claims'] if c['won']]
    lost_ours = [c['player'] for n in result['nights'] for c in n['claims'] if c['ours'] and not c['won']]
    won_alone = [c for c in ours if not c['contested']]
    lines.append(f"our claims won: {len(ours)}, uncontested: {len(won_alone)}"
                 + (f" ({', '.join(c['player'] for c in won_alone)})" if won_alone else '')
                 + (f" · lost: {', '.join(lost_ours)}" if lost_ours else ''))
    check = 'matches' if result['replay_matches_espn'] else 'does NOT match'
    lines.append(f"order replay {check} ESPN's current waiver order · contests out of replayed order: {result['inconsistent_contests']}")
    lines.append(result['basis'])
    return '\n'.join(lines)
