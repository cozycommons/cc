"""value-read-v1: any player's market price against our corrected value, and what explains the gap.

Per saved player (our roster, the Radar pool, rivals' rosters):
- market: Radar's or the trade board's perceived_ppg (ESPN's projection with bounded market heat), the
  price a partner or the waiver crowd sees;
- ours: autopilot's corrected per-game value (Radar's basis_values for our roster and the pool, the trade
  board's our_prices for rivals);
- over: market - ours - par, where par is the median gap over our roster (tags.market_rows; ESPN rates everyone
  above us; only the part past that offset is about this player);
- luck: how far luck-neutral-v1's value sits from the shipped one (observed-v1.1 on luck-neutral lines);
- minutes: the last-five window's minutes against the player's earlier games.

The read is an app rule, not a fitted model: a gap under GAP is fair; a minutes shift in the gap's
direction is named first (check its cause); then luck in the gap's direction of at least GAP or half the
gap explains it: "mostly luck" when what remains is under GAP, else "part luck". Anything else is a real gap. Unproven and display only: no forecast, lineup,
planner, autopilot, gate, trade or publish path reads this module.
"""
import os
from datetime import datetime, timezone
from pathlib import Path
from statistics import mean

from . import fraud_watch, gap_board, luck, tags
from .minutes_trend import box_lines

VERSION = 'value-read-v1'
GAP = 1.5            # Past par, a smaller gap is a fair price.
MINUTES_SHIFT = 0.15  # Last-five minutes 15% or more off the earlier games' explain a gap in their direction.
EARLIER_MIN = 3       # Earlier played games needed for the minutes comparison.
READS = {
    'fair': 'Fair price',
    'real': {'high': 'Market high: real gap', 'low': 'Market low: real gap'},
    'part_luck': {'high': 'Market high: part shooting luck', 'low': 'Market low: part shooting luck'},
    'luck': {'high': 'Market high: mostly shooting luck', 'low': 'Market low: mostly shooting luck'},
    'minutes': {'high': 'Market high: minutes down, check why', 'low': 'Market low: minutes up, check why'},
    'unchecked': {'high': 'Market high: luck unknown', 'low': 'Market low: luck unknown'},
}


def minutes(lines, now):
    """(last-five window minutes, earlier games' minutes) per played game, or None when either is thin."""
    played = [g for g in lines or () if not g['dnp'] and g['minutes'] and g['minutes'] > 0
              and g['tip'] < now and g['observed'] <= now]
    recent = set(luck.window([g['tip'] for g in played], now))
    earlier = [g['minutes'] for i, g in enumerate(played) if i not in recent]
    if len(recent) < luck.WINDOW_MIN or len(earlier) < EARLIER_MIN:
        return None
    return round(mean(played[i]['minutes'] for i in recent), 1), round(mean(earlier), 1)


def read(over, luck_part, mins):
    """(key, direction) for one player; luck_part is luck-neutral minus shipped value (None when unknown)."""
    if over is None:
        return None, None
    if abs(over) < GAP:
        return 'fair', None
    side = 1 if over > 0 else -1
    direction = 'high' if side > 0 else 'low'
    if mins and mins[1] > 0 and -side * (mins[0] / mins[1] - 1) >= MINUTES_SHIFT:
        return 'minutes', direction
    if luck_part is None:
        return 'unchecked', direction
    explained = side * luck_part
    if explained < GAP and explained < abs(over) / 2:
        return 'real', direction  # Luck is small, or the wrong way: it cannot explain this gap.
    return ('luck' if side * (over - luck_part) < GAP else 'part_luck'), direction


def label(key, direction):
    found = READS.get(key)
    return found if isinstance(found, str) or found is None else found[direction]


def _finite(value):
    return tags._finite(value)


def build(db, now):
    """Every saved player with a market price and our value: {version, status, par, rows}."""
    account = gap_board._account(db)
    if not account:
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'no single account', 'rows': []}
    key = f"{account['id']}:{account['season']}"
    radar = gap_board._preference(db, f'radar:{key}') or {}
    bench = gap_board._preference(db, f'workbench:{key}') or {}
    board = gap_board._preference(db, f'trades:{key}') or {}
    basis = radar.get('basis_values') or {}
    if basis.get('source') != 'autopilot':
        return {'version': VERSION, 'status': 'unavailable', 'reason': "autopilot's corrected values not captured",
                'rows': []}
    par = None
    if radar.get('as_of'):
        par = tags.market_rows(radar, fraud_watch.utc(radar['as_of'])).get('par')
    market, ours, injury = {}, {}, {}
    for p in board.get('player_lenses') or []:
        market[p['id']] = p.get('perceived_ppg') if _finite(p.get('perceived_ppg')) else p.get('public_ppg')
    for c in (radar.get('available') or []) + (radar.get('roster_review') or []):
        market[c['id']] = c.get('perceived_ppg') if _finite(c.get('perceived_ppg')) else c.get('public_ppg')
        injury[c['id']] = c.get('injury')
    for pid, v in (board.get('our_prices') or {}).items():
        ours[int(pid)] = v
    for pid, v in (basis.get('values') or {}).items():
        ours[int(pid)] = v  # Radar's capture is the fresher autopilot read for our roster and the pool.
    ledger = {r['id']: r for r in luck.build(db, now).get('rows') or []}
    lines = box_lines(db, account['id'], account['season'])
    rows = []
    for pid, who in gap_board.players(radar, bench).items():
        m, o = market.get(pid), ours.get(pid)
        if not (_finite(m) and _finite(o)):
            continue
        over = round(m - o - (par or 0.0), 2)
        ledger_row = ledger.get(pid)
        luck_part = ledger_row['shift'] if ledger_row else None
        mins = minutes(lines.get(pid), now)
        key_, direction = read(over, luck_part, mins)
        rows.append({
            'id': pid, 'name': who['name'], 'owner': who['owner'], 'team_id': who['team_id'],
            'injury': injury.get(pid) or who.get('injury'),
            'market': round(m, 1), 'ours': round(o, 1), 'over': over,
            'luck_part': luck_part, 'neutral_ours': round(o + luck_part, 1) if luck_part is not None else None,
            'season': ledger_row['season'] if ledger_row else None,
            'last': ledger_row['last'] if ledger_row else None,
            'last_luck': ledger_row['last_luck'] if ledger_row else None,
            'window_games': ledger_row['window_games'] if ledger_row else None,
            'cold': ledger_row['cold'] if ledger_row else None,
            'minutes_last': mins[0] if mins else None, 'minutes_before': mins[1] if mins else None,
            'read': key_, 'direction': direction, 'label': label(key_, direction)})
    rows.sort(key=lambda r: (-abs(r['over']), r['id']))
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'radar_as_of': radar.get('as_of'),
            'trades_as_of': board.get('generated_at'), 'par': par, 'gap': GAP, 'minutes_shift': MINUTES_SHIFT,
            'history': luck.HISTORY, 'rows': rows}


def select(result, names=None, who='all'):
    rows = result.get('rows') or []
    if who == 'ours':
        rows = [r for r in rows if r['owner'] == 'ours']
    elif who == 'free':
        rows = [r for r in rows if r['team_id'] == 0]
    elif who == 'rivals':
        rows = [r for r in rows if r['owner'] != 'ours' and r['team_id'] != 0]
    if names:
        wanted = [n.lower() for n in names]
        rows = [r for r in rows if any(n in r['name'].lower() for n in wanted)]
    return rows


def _num(v, fmt='{:.1f}'):
    return fmt.format(v) if isinstance(v, (int, float)) else '—'


def text(result, names=None, who='all', limit=25):
    if result.get('status') != 'ok':
        return f"value read: {result.get('status')} {result.get('reason') or ''}".strip()
    rows = select(result, names, who)
    head = (f"Value read · {VERSION} · unproven, display only · radar {str(result.get('radar_as_of'))[:16]} · "
            f"trades {str(result.get('trades_as_of'))[:16]}\n"
            f"over = market − ours − par ({_num(result.get('par'), '{:+.2f}')}/g, our roster's median gap); luck = ours "
            f"on luck-neutral lines − ours; fair under ±{result['gap']}/g; minutes = last 5 vs earlier games.\n")
    table = [f"  {'player':22} {'owner':14} {'market':>6} {'ours':>5} {'over':>5} {'luck':>5} {'no-luck':>7} "
             f"{'season':>6} {'last5':>5} {'min':>11}  read"]
    for r in (rows if names else rows[:limit]):
        mins = f"{_num(r['minutes_last'])}/{_num(r['minutes_before'])}"
        table.append(f"  {r['name'][:22]:22} {r['owner'][:14]:14} {r['market']:6.1f} {r['ours']:5.1f} {r['over']:+5.1f} "
                     f"{_num(r['luck_part'], '{:+.1f}'):>5} {_num(r['neutral_ours']):>7} {_num(r['season']):>6} "
                     f"{_num(r['last']):>5} {mins:>11}  {r['label']}"
                     f"{' · ' + r['injury'] if r.get('injury') not in (None, 'ACTIVE') else ''}")
    if len(table) == 1:
        table.append('  no saved player with a market price and our value matches')
    return head + '\n'.join(table)


def read_only_report(path=None):
    path = path or Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside')) / 'courtside.sqlite3'
    mem = luck.snapshot(path, keys=('radar', 'workbench', 'trades'))
    try:
        return build(mem, datetime.now(timezone.utc))
    finally:
        mem.close()
