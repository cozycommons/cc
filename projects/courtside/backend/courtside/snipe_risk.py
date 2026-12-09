"""Snipe risk: how likely a free agent we want is taken first. App rule, display only.

Nothing prices the chance a planned or suggested add is claimed before we make it, and ESPN
accepts adds after the lock, effective the next scoring day, so rivals claim tomorrow's
streamers tonight. This reads radar's saved pool cards (ESPN % owned and % change) and the
league's saved activity; it makes no reads, and no planner, gate or autopilot path reads it.
"""
from datetime import datetime, timedelta

RULE = 'snipe-v1'
RISING = 1.0       # ESPN percentChange at or above this is rising.
COOLING = -1.0
BUSY = 2           # Rival adds in the last day at or above this mark a busy league.
WINDOW = timedelta(hours=24)
BASIS = (f'App rule {RULE}: ESPN % change {RISING:+g} or more is rising; with {BUSY}+ rival adds in the '
         'last 24 hours, rising in an active league: interest, not a measured chance of a claim. '
         'Not validated; display only.')
ADDS = {'ADD', 'WAIVER ADD'}


def rival_adds(events, ours, now):
    """Adds by other managers in the 24 hours before now, from saved league activity."""
    since, until = (now - WINDOW).timestamp()*1000, now.timestamp()*1000
    return sum(a.get('kind') in ADDS and a.get('team_id') != ours
               for e in events if since <= e.get('date', 0) <= until for a in e.get('actions', []))


def label(change, busy):
    if change is None:
        return 'unknown'
    if change >= RISING:
        return 'rising · active league' if busy else 'rising'
    return 'cooling' if change <= COOLING else 'steady'


def report(saved, events):
    """Per available player: % owned, % change and the label; plus the league's rival adds."""
    try:
        now = datetime.fromisoformat(saved['as_of'])
    except (KeyError, TypeError, ValueError):
        return {'rule': RULE, 'basis': BASIS, 'rival_adds_24h': None, 'players': {}}
    adds = rival_adds(events, saved.get('our_team'), now)
    players = {}
    for card in saved.get('available') or []:
        market = card.get('market_inputs') or {}
        change = market.get('percent_change')
        players[str(card['id'])] = {'percent_owned': market.get('percent_owned'), 'percent_change': change,
                                    'label': label(change, adds >= BUSY)}
    return {'rule': RULE, 'basis': BASIS, 'as_of': saved['as_of'], 'rival_adds_24h': adds, 'players': players}
