"""claim-watch-v1: waiver players worth a claim before rivals take them (owner, 2026-11-21). Display only.

"we need to do better on pick ups invest in that." Every planner here prices a waiver player only after he
clears (next_week, add-path, pickup rows), so the engine never proposed a claim while rivals took Christian Braun,
Cam Spencer, Rui Hachimura, Kel'el Ware, Tari Eason and Sandro Mamukelashvili uncontested (waiver-report-v1).
Our three claims netted +36.7 an add against +16.0 for our free-agent adds (waivers-v1).

Radar's capture keeps every healthy waiver player whose corrected per-game value (autopilot's planner basis:
FA bias, realized shrink, minutes trend, fraud and re-add filters) reaches our hold bar, i.e. a player the hold
list would keep if he were ours. The out-starter job pushes each one once per waiver period, names and clear time
only. It authorizes nothing: a claim still needs the owner's yes on the exact `courtside waiver --add --drop`, and
the whatif on it comes first. No decision path reads it.
"""
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .forecast_model import OUT_STATUSES

VERSION = 'claim-watch-v1'
SENT_KEY = 'claim_watch_push'
PACIFIC = ZoneInfo('America/Los_Angeles')
STALE_AFTER = timedelta(hours=6)  # Radar captures hourly; an older list may name players already claimed.


def rows(pool, basis, waivers, shrink):
    """Waiver players at or above the hold bar on corrected per-game value, best first.

    The bar is on autopilot's ros_value scale (projection x live shrink x ACTIVE play rate), so each player is
    measured on that scale too; the raw projection overstated Neemias Queta 29.2 against a 26.7 bar on 2026-11-22
    when his value on the bar's scale was 25.5."""
    from .autopilot import ros_value
    bar = (basis or {}).get('hold_bar')
    if not isinstance(bar, (int, float)):
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'No hold bar in the planner basis.', 'players': []}
    clears = {w['id']: w.get('clears_at') for w in (waivers or {}).get('players') or []}
    found = []
    for p in pool:
        value = ros_value(p, shrink)
        if (p.get('status') != 'WAIVERS' or p.get('on_team') or p.get('injury') in OUT_STATUSES
                or value is None or value < bar):
            continue
        found.append({'id': p['id'], 'name': p.get('name'), 'value': round(value, 1),
                      'espn': p.get('espn_projection'), 'price_label': p.get('price_label'),
                      'injury': p.get('injury'), 'clears_at': clears.get(p['id'])})
    found.sort(key=lambda r: -r['value'])
    return {'version': VERSION, 'status': 'ok', 'bar': bar, 'our_priority': (waivers or {}).get('our_priority'),
            'players': found,
            'basis': "Waiver players whose corrected per-game value reaches the hold bar (the hold list would keep "
                     "them). A claim moves us to the back of the rolling order; most claims here were uncontested."}


def when(stamp):
    """'Sun 1:00 AM PT' for a clear time; 'unknown' without one."""
    if not stamp:
        return 'unknown'
    at = datetime.fromisoformat(stamp).astimezone(PACIFIC)
    return at.strftime('%a %-I:%M %p PT')


def text(watch):
    if not watch or watch.get('status') != 'ok':
        return f"{VERSION} · {(watch or {}).get('reason') or 'not in the saved Radar capture'}"
    lines = [f"{VERSION} · waiver players at or above our hold bar {watch['bar']:.1f}/g · our priority "
             f"{watch.get('our_priority') or '?'}"]
    if not watch['players']:
        lines.append('  none right now')
    for p in watch['players']:
        espn = f"ESPN {p['espn']:.1f}" if isinstance(p.get('espn'), (int, float)) else 'no ESPN projection'
        label = ' (recent-games price, unproven)' if p.get('price_label') else ''
        lines.append(f"  {p['name']:<24} {p['value']:>5.1f}/g  {espn:<20} clears {when(p['clears_at'])}{label}")
    lines.append(f"  {watch['basis']} Run `courtside whatif --add NAME` (`--next-week` when he clears after this matchup) before any claim; claims need the owner's yes.")
    return '\n'.join(lines)


def message(players):
    """(title, text): names and clear times only; ntfy is external, so no values or bars."""
    names = '; '.join(f"{p['name']} (clears {when(p['clears_at'])})" for p in players)
    return ('Courtside: claim watch',
            f"On waivers and worth a look before rivals claim: {names}. Check the whatif in Courtside; "
            "a claim needs your yes.")


def run(store, now=None, *, opener=None):
    """One push per player per waiver period; a failed send retries on the next out-starter run."""
    from . import out_starter
    now = now or datetime.now(timezone.utc)
    radar = out_starter.load(store)
    stamp = out_starter._stamp(radar.get('as_of'))
    watch = radar.get('claim_watch') or {}
    if not stamp or now - stamp > STALE_AFTER or watch.get('status') != 'ok':
        return {'checked_at': now.isoformat(), 'new': []}
    sent = store.get_preference(SENT_KEY, {}) or {}
    new = [p for p in watch['players'] if f"{p['id']}:{p.get('clears_at')}" not in sent]
    if not new:
        return {'checked_at': now.isoformat(), 'new': []}
    title, body = message(new)
    pushed = out_starter.push(title, body, priority='default', **({'opener': opener} if opener else {}))
    if not pushed:
        return {'checked_at': now.isoformat(), 'new': [p['name'] for p in new], 'push': 'failed'}
    cutoff = (now - timedelta(days=14)).isoformat()
    kept = {k: v for k, v in sent.items() if v >= cutoff}
    store.set_preference(SENT_KEY, {**kept, **{f"{p['id']}:{p.get('clears_at')}": now.isoformat() for p in new}})
    return {'checked_at': now.isoformat(), 'new': [p['name'] for p in new], 'push': 'sent'}
