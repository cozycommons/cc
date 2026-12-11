"""One observed streamer, one acquisition, at most seven dates of legal marginal starts."""
from datetime import timedelta

DAYS = 7
VERSION = 'bounded-stream-v1'


def window(context):
    from .trades import LineupValue
    key = (context.start, context.end, tuple(sorted(context.entries)))
    saved = getattr(context, '_stream_window', None)
    if saved is None or saved[0] != key:
        end = through(context.start, context.end)
        short = LineupValue(context.payload, context.schedule, context.start, end,
                           day_weights=context.day_weights, health=context.health)
        short.entries = context.entries
        context._stream_window = (key, short)
    return context._stream_window[1]


def credit(context, roster, pid):
    short = window(context)
    return max(0, short.value(roster | {pid})-short.value(roster))*short.weeks/context.weeks


def assumptions(context, roster, pid, player, ppg, minutes=None):
    short = window(context)
    return {'model': VERSION, 'player': player, 'ppg': ppg, 'minutes': minutes,
            'from_date': short.start.isoformat(), 'through': short.end.isoformat(),
            'max_days': DAYS, 'acquisitions': 1,
            'starter_games': short.started_games(roster | {pid}, pid),
            'extra_starter_games': short.detail(roster | {pid})['starter_games']-short.detail(roster)['starter_games'],
            'description': 'App rule: one observed ACTIVE streamer, one acquisition, at most seven dates; marginal legal starts after displacement.'}


def detail(context, roster, pid):
    base = context.detail(roster)
    short = window(context)
    before, after = short.detail(roster), short.detail(roster | {pid})
    positions = []
    for old, a, b in zip(base['positions'], before['positions'], after['positions']):
        row = dict(old)
        for key in ('eligible_players', 'empty_starts', 'benched_eligible_games'):
            row[key] += b[key]-a[key]
        row['points_per_slot_week'] += (b['points_per_slot_week']-a['points_per_slot_week'])*short.weeks/context.weeks
        positions.append(row)
    return {**base, 'positions': positions,
            'starter_games': base['starter_games']+after['starter_games']-before['starter_games'],
            'weakest': min(positions, key=lambda p:(p['points_per_slot_week'],p['pos'])) if positions else None}


def through(start, end):
    """Last date one bounded-stream-v1 acquisition counts."""
    return min(end, start + timedelta(days=DAYS - 1))
