"""fa-watch-v1: free agents worth a look the moment the market moves (owner, 2026-11-26). Display only.

Owner, after Kevin Porter Jr. went to Team 7 and then Team 2: "we should NOT be losing even observability
on things like this". He signed with Orlando on 2026-11-25 while ESPN still listed him with no NBA team; his
ESPN-wide ownership was up +2.0 by 11:35 PT and Team 7 added him at 18:03. Team 7 dropped him Thu 12:52
after 19 hours, and a player dropped within a day of his add has gone straight to free agency in this league (all
seven such drops this season). Team 2 added him at 14:47. Every planner skipped him (stream-worth-v1.1 needs
85% of his team's recent games), claim watch covers waivers only, news watch our roster only, and League Winner
Sports' "add" sat in the Pundits tab, so nothing told the owner.

The watch keeps every player who is a free agent in the newest saved free-agent snapshot, or whom a rival dropped
within DROP_WINDOW, who is not OUT and is not owner-denied. The value is Radar's autopilot basis for the pool, else
the trade board's `our_prices` for a just-dropped rostered player, else ESPN's projection on the same ros_value
scale (labeled `espn`, without the free-agent bias correction). Two events push, once each: a surge (ESPN-wide ownership up SURGE
points or more in a day: a signing, a return or a role change the market saw first) and a rival's drop, when the
value beats our weakest droppable player (lowest corrected value on our roster, guarded holds and OUT/IR players
excluded). Quiet rows, with no event, are shown only at or above the hold bar (claim watch's bar). KPJ shows why
two bars: as a free agent he was 25.7 (ESPN 33.1, FA bias -3.4) against a 26.0 hold bar, but 2.5 above Kuzma.
Since 2026-11-12 the event bar would have pushed eight players (Hunter, Hachimura, Walter, Poole, Oubre, KPJ,
Burries, Hayes), about four a week. Pushes carry names, teams, ownership, the rival's move and creators' stance words, never model values.
Nothing reads this module back: no planner, autopilot, forecast, gate or publish path. A watch row authorizes
nothing; an add still needs the whatif and the owner's yes.
"""
import json
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .forecast_model import OUT_STATUSES

VERSION = 'fa-watch-v1'
SENT_KEY = 'fa_watch_push'
PACIFIC = ZoneInfo('America/Los_Angeles')
SURGE = 2.0                       # ESPN-wide percent-owned points gained today (KPJ: +2.0 at 11:35 PT, 6.5 h early).
DROP_WINDOW = timedelta(hours=24)
POOL_STALE = timedelta(hours=2)   # The snapshot refreshes about every 15 minutes while Radar runs.
REPUSH_SURGE = timedelta(days=7)
TAKE_DAYS = 4                     # Pundit takes go stale after about four days (grade-inputs, 2026-11-22).
UNSIGNED = 0                      # ESPN's proTeamId for a player with no NBA team.
STANCE_WORDS = {'add': 'add', 'stream': 'stream', 'hold': 'hold', 'buy': 'buy', 'sell': 'sell', 'drop': 'drop'}


def _ms(at):
    return datetime.fromtimestamp(at / 1000, timezone.utc)


def rival_drops(events, ours, now):
    """{player id: drop} for rivals' drops in DROP_WINDOW that nobody has re-added since, newest first.

    held_hours is how long the dropping team had him (None for a drafted player); under a day he skips waivers."""
    found, taken = {}, set()
    for event in sorted(events, key=lambda e: -e['date']):
        at = _ms(event['date'])
        for action in event.get('actions') or []:
            pid = action.get('player_id')
            if action.get('kind') in ('ADD', 'WAIVER ADD') and at <= now:
                taken.add((pid, event['date']))
    for event in sorted(events, key=lambda e: -e['date']):
        at = _ms(event['date'])
        if not now - DROP_WINDOW <= at <= now:
            continue
        for action in event.get('actions') or []:
            pid, team = action.get('player_id'), action.get('team_id')
            if action.get('kind') != 'DROP' or team == ours or pid in found:
                continue
            if any(p == pid and d > event['date'] for p, d in taken):
                continue  # Someone has him again.
            added = max((e['date'] for e in events if e['date'] < event['date'] for a in e.get('actions') or []
                         if a.get('player_id') == pid and a.get('team_id') == team
                         and a.get('kind') in ('ADD', 'WAIVER ADD')), default=None)
            found[pid] = {'event_id': event.get('id'), 'name': action.get('player'), 'team': action.get('team'),
                          'team_id': team, 'at': at.isoformat(),
                          'held_hours': round((event['date'] - added) / 3.6e6, 1) if added else None}
    return found


def rows(pool, values, bar, drops, takes, *, event_bar=None, pool_at=None, denied=(), our_prices=None, scale=None):
    """Watch rows, events first then best value: free agents and rival drops, not OUT.

    A row with an event (surge, drop) needs event_bar (our weakest droppable; the hold bar when None); a quiet
    row needs the hold bar. pool: newest free-agent snapshot cards; values: Radar's autopilot basis by str(id);
    drops: rival_drops(); takes: {player id: [take]}; our_prices: the trade board's autopilot values for rostered
    players; scale: ros_value's factor for an ESPN-only value (None leaves such players unpriced)."""
    our_prices = our_prices or {}
    event_bar = bar if event_bar is None else min(bar, event_bar)
    cards = {c['id']: c for c in pool or []}
    found = []
    for pid in list(cards) + [p for p in drops if p not in cards]:
        card, drop = cards.get(pid) or {}, drops.get(pid)
        if card and card.get('status') != 'FREEAGENT':
            continue  # Waivers belong to claim watch.
        if pool_at and drop and not card and datetime.fromisoformat(drop['at']) < datetime.fromisoformat(pool_at):
            continue  # Dropped before the snapshot and missing from it: already re-added.
        if pid in denied or card.get('injury') in OUT_STATUSES:
            continue
        value, source = values.get(str(pid)), 'autopilot'
        if value is None and str(pid) in our_prices:
            value = our_prices[str(pid)]
        projection = card.get('projection')
        if value is None and scale is not None and isinstance(projection, (int, float)) and projection > 0:
            value, source = projection * scale, 'espn'
        surge = isinstance(card.get('percent_change'), (int, float)) and card['percent_change'] >= SURGE
        if value is None or value < (event_bar if surge or drop else bar):
            continue
        found.append({
            'id': pid, 'name': card.get('name') or drop['name'], 'pro_team': card.get('team'),
            'unsigned': card.get('team') == UNSIGNED, 'injury': card.get('injury'),
            'value': round(value, 1), 'value_source': source, 'bar': bar, 'event_bar': event_bar,
            'owned': card.get('percent_owned'), 'change': card.get('percent_change'),
            'surge': surge, 'drop': drop, 'takes': takes.get(pid) or [],
            'events': [e for e, on in (('drop', bool(drop)), ('surge', surge)) if on]})
    found.sort(key=lambda r: (not r['events'], -r['value'], r['id']))
    return found


def _takes(db, ids, now):
    """{player id: newest usable points take per creator in TAKE_DAYS}, display words only."""
    from . import pundit_sentiment, pundits
    if not ids or not pundits.has_tables(db, ('pundit_takes',)):
        return {}
    since = now - timedelta(days=TAKE_DAYS)
    found = {}
    for t in pundit_sentiment.resolve_for_display(db, pundits.takes(db, as_of=now, player_ids=ids)):
        if (t.get('player_id') not in ids or not pundits.usable(t) or pundit_sentiment.category_only(t)
                or t.get('origin') == 'seed' or not since < pundits.utc(t['published_at']) <= now):
            continue
        per = found.setdefault(t['player_id'], {})
        if t['creator'] not in per or per[t['creator']]['published_at'] < t['published_at']:
            per[t['creator']] = {'creator': t['creator'], 'stance': t['stance'], 'published_at': t['published_at'],
                                 'reason': (t.get('reason') or '')[:160]}
    return {pid: sorted(v.values(), key=lambda t: t['published_at'], reverse=True) for pid, v in found.items()}


def build(store, now=None):
    """The watch from saved local reads only: {version, status, bar, pool_at, rows}."""
    from . import radar as radar_module
    from .field import _account, _pool
    now = now or datetime.now(timezone.utc)
    db = store.db
    account = _account(db)
    if not account:
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'One connected account is required.', 'rows': []}
    radar = store.get_preference(radar_module.key(account), {}) or {}
    bar = (radar.get('claim_watch') or {}).get('bar')
    if not isinstance(bar, (int, float)):
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'No hold bar in the saved Radar capture.',
                'rows': []}
    basis = radar.get('basis_values') or {}
    values = (basis.get('values') or {}) if basis.get('source') == 'autopilot' else {}
    board = store.get_preference(f"trades:{account['id']}:{account['season']}", {}) or {}
    pool_at, pool = _pool(db, account)
    if not pool_at or now - datetime.fromisoformat(pool_at) > POOL_STALE:
        pool = []  # A stale pool may list players already added; rival drops still count.
    drops = rival_drops(radar_module.history(store, account)[:400], radar.get('our_team'), now)
    denied = {d.get('id') if isinstance(d, dict) else d for d in radar.get('denylist') or []}
    weakest = weakest_droppable(radar, values, store)
    found = rows(pool, values, bar, drops, {}, event_bar=weakest and weakest['value'], pool_at=pool_at,
                 denied=denied, our_prices=board.get('our_prices'), scale=_scale(radar, basis))
    takes = _takes(db, {r['id'] for r in found}, now)
    for r in found:
        r['takes'] = takes.get(r['id']) or []
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'pool_at': pool_at,
            'radar_as_of': radar.get('as_of'), 'bar': bar, 'weakest': weakest, 'surge': SURGE, 'rows': found,
            'basis': 'Free agents and rivals\' fresh drops, not OUT. A surge (ESPN-wide ownership +2 points today) '
                     'or a rival\'s drop pushes once when he beats our weakest droppable player; quiet rows show at '
                     'the hold bar. Display only: run the whatif first; an add needs your yes.'}


def weakest_droppable(radar, values, store):
    """{id, name, value}: our lowest corrected value, guarded holds, autopilot's pinned holds and OUT/IR players
    excluded, or None. Pins are read from autopilot's saved config (McCain is pinned there, not policy-guarded)."""
    from .roster_policy import get_policy, guarded_ids
    pins = ((store.get_preference('autopilot', {}) or {}).get('pins') or {}).get('hold') or []
    guarded = guarded_ids(get_policy(store)) | {p.get('id') if isinstance(p, dict) else p for p in pins}
    mine = [(values[str(c['id'])], c) for c in radar.get('roster_review') or []
            if str(c['id']) in values and c['id'] not in guarded and c.get('injury') not in OUT_STATUSES
            and c.get('droppable', True)]
    if not mine:
        return None
    value, card = min(mine, key=lambda m: (m[0], m[1]['id']))
    return {'id': card['id'], 'name': card.get('name'), 'value': round(value, 1)}


def _scale(radar, basis):
    """ros_value's factor (live shrink x ACTIVE play rate) from a saved card: its ESPN step over its projection."""
    steps = basis.get('steps') or {}
    for card in (radar.get('available') or []) + (radar.get('roster_review') or []):
        step, projection = steps.get(str(card['id'])) or {}, card.get('projection')
        if isinstance(step.get('espn'), (int, float)) and isinstance(projection, (int, float)) and projection > 0:
            return step['espn'] / projection
    return None


def when(stamp):
    return datetime.fromisoformat(stamp).astimezone(PACIFIC).strftime('%a %-I:%M %p PT')


def reasons(row):
    """Plain facts for one row: no model values (the push is external)."""
    parts = []
    if row['drop']:
        d = row['drop']
        held = f" after {d['held_hours']:.0f} h" if d.get('held_hours') is not None else ''
        quick = ('; dropped within a day of his add, so he has likely skipped waivers'
                 if d.get('held_hours') is not None and d['held_hours'] < 24 else '')
        parts.append(f"{d['team']} dropped him {when(d['at'])}{held}{quick}")
    if row['surge']:
        parts.append(f"ESPN-wide ownership {row['change']:+.1f} today ({row['owned']:.0f}% owned)")
    if row['unsigned']:
        parts.append('ESPN lists no NBA team yet')
    for t in row['takes'][:3]:
        parts.append(f"{t['creator']}: {STANCE_WORDS.get(t['stance'], t['stance'])}")
    return parts


def message(rows_):
    from .limbo_events import TEAMS
    lines = []
    for r in rows_:
        team = (TEAMS.get(r['pro_team']) or ('',))[0]
        lines.append(f"{r['name']}{f' ({team})' if team else ''}: " + '; '.join(reasons(r)) + '.')
    return ('Courtside: free agent watch',
            ' '.join(lines) + ' He beats our weakest droppable player on our values. Run the whatif in Courtside; '
            'an add needs your yes.')


def _key(row):
    return f"drop:{row['drop']['event_id']}:{row['id']}" if row['drop'] else f"surge:{row['id']}"


def run(store, now=None, *, opener=None):
    """Push each event once (a surge again after REPUSH_SURGE); a failed send retries next run."""
    from . import espn_links, out_starter
    now = now or datetime.now(timezone.utc)
    watch = build(store, now)
    if watch['status'] != 'ok':
        return {'checked_at': now.isoformat(), 'new': [], 'status': watch['status']}
    sent = store.get_preference(SENT_KEY, {}) or {}

    def due(row):
        if not row['events']:
            return False
        last = sent.get(_key(row))
        return last is None or (not row['drop'] and now - datetime.fromisoformat(last) >= REPUSH_SURGE)
    new = [r for r in watch['rows'] if due(r)]
    if not new:
        return {'checked_at': now.isoformat(), 'new': []}
    title, body = message(new)
    url = None
    if len(new) == 1:
        found = espn_links.league(store)
        radar = out_starter.load(store)
        if found:
            url = espn_links.add_url(found['league_id'], found['season'], radar.get('our_team'), new[0]['id'])
    pushed = out_starter.push(title, body, priority='high' if any(r['drop'] for r in new) else 'default',
                              espn_url=url, **({'opener': opener} if opener else {}))
    if not pushed:
        return {'checked_at': now.isoformat(), 'new': [r['name'] for r in new], 'push': 'failed'}
    cutoff = (now - timedelta(days=14)).isoformat()
    kept = {k: v for k, v in sent.items() if v >= cutoff}
    store.set_preference(SENT_KEY, {**kept, **{_key(r): now.isoformat() for r in new}})
    return {'checked_at': now.isoformat(), 'new': [r['name'] for r in new], 'push': 'sent'}


def text(watch):
    from .limbo_events import TEAMS
    if watch.get('status') != 'ok':
        return f"{VERSION} · {watch.get('reason') or watch.get('status')}"
    weakest = watch.get('weakest') or {}
    lines = [f"{VERSION} · events (surge, rival drop) above our weakest droppable "
             f"{weakest.get('name', '?')} {weakest.get('value', float('nan')):.1f}/g, quiet rows at the hold bar "
             f"{watch['bar']:.1f}/g, not OUT · pool {str(watch.get('pool_at'))[:16]} · unproven, display only"]
    if not watch['rows']:
        lines.append('  none right now')
    for r in watch['rows']:
        team = (TEAMS.get(r['pro_team']) or ('—',))[0]
        label = ' (ESPN projection, uncorrected)' if r['value_source'] == 'espn' else ''
        event = ', '.join(r['events']) or 'quiet'
        lines.append(f"  {r['name']:<24} {team:<4} {r['value']:>5.1f}/g{label}  [{event}]  " + '; '.join(reasons(r)))
    lines.append('  Run `courtside whatif --add NAME` before any add; adds need the owner\'s yes.')
    return '\n'.join(lines)
