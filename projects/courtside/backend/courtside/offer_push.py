"""Trade-offer inbox on the phone: one ntfy push per incoming offer, its verdict changes and its last hours.

Owner, 2026-11-22: "I just care most that we didn't have an inbox and evaluation by the engine to consider it each
day". The inbox and its evaluation exist (`incoming.refresh` in every Radar capture re-evaluates each pending offer
daily; the Trades tab lists them), but the alert reached only the Mac mini's desktop and Home's banner. Three offers
for Jalen Suggs (Cam Spencer 11-17, Mo Bamba 11-19 and 11-20) expired unseen, the last 13 minutes before the nightly
brief named it accept-worthy.

The out-starter job (every 5 minutes) reads the saved incoming report and pushes, once each:
- a new offer: partner, who we get and give, the engine's verdict and when it expires;
- a changed verdict on a pending offer (Bamba went decline -> accept-worthy overnight);
- EXPIRING_SOON before expiry while still pending.
ntfy.sh is external: names, the verdict word and the expiry time only, never gains or odds. It authorizes nothing;
The owner accepts or declines in ESPN. No decision path reads it.
"""
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

SENT_KEY = 'offer_push'
PACIFIC = ZoneInfo('America/Los_Angeles')
EXPIRING_SOON = timedelta(hours=3)
KEEP = timedelta(days=14)


def _expires(offer):
    ms = offer.get('expires_at')
    return datetime.fromtimestamp(ms / 1000, timezone.utc) if isinstance(ms, (int, float)) else None


def _names(players):
    return ' + '.join(p.get('name', '?') for p in players or []) or '?'


def message(offer, partner, kind):
    """(title, body) with names, verdict and expiry only."""
    expires = _expires(offer)
    when = expires.astimezone(PACIFIC).strftime('%a %-I:%M %p PT') if expires else 'no expiry'
    title = {'new': 'Courtside: trade offer', 'changed': 'Courtside: trade offer verdict changed',
             'expiring': 'Courtside: trade offer expiring'}[kind]
    body = (f"{partner} offers {_names(offer.get('get'))} for {_names(offer.get('give'))}. "
            f"Engine: {offer.get('verdict')}. Expires {when}. Accept or decline in ESPN.")
    return title, body


def due(offer, record, now):
    """Which push this offer needs now, if any: new, changed or expiring."""
    if not record:
        return 'new'
    if record.get('verdict') != offer.get('verdict'):
        return 'changed'
    expires = _expires(offer)
    if expires and not record.get('expiring') and timedelta(0) < expires - now <= EXPIRING_SOON:
        return 'expiring'
    return None


def run(store, now=None, *, push=None):
    """Push what each pending offer needs; a failed send retries on the next out-starter run."""
    from . import incoming, out_starter
    now = now or datetime.now(timezone.utc)
    push = push or out_starter.push
    accounts = store.db.execute('SELECT id, season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'checked_at': now.isoformat(), 'sent': []}
    report = incoming.report(store, {'id': accounts[0][0], 'season': accounts[0][1]}, now)
    if report['incoming_error'] or report['incoming_stale']:
        return {'checked_at': now.isoformat(), 'sent': [], 'skipped': 'offer check stale or failed'}
    teams = {t.get('id'): t.get('name') for t in (out_starter.load(store) or {}).get('teams') or []}
    sent = store.get_preference(SENT_KEY, {}) or {}
    out = []
    for offer in report['incoming_offers']:
        record = sent.get(offer['id'])
        kind = due(offer, record, now)
        if not kind:
            continue
        partner = teams.get(offer.get('partner_team_id')) or f"Team {offer.get('partner_team_id')}"
        if not push(*message(offer, partner, kind), priority='high'):
            out.append({'id': offer['id'], 'kind': kind, 'push': 'failed'})
            continue
        record = {**(record or {}), 'verdict': offer.get('verdict'), 'at': now.isoformat()}
        if kind == 'expiring':
            record['expiring'] = now.isoformat()
        sent[offer['id']] = record
        out.append({'id': offer['id'], 'kind': kind, 'push': 'sent'})
    cutoff = (now - KEEP).isoformat()
    store.set_preference(SENT_KEY, {k: v for k, v in sent.items() if v.get('at', '') >= cutoff})
    return {'checked_at': now.isoformat(), 'sent': out}
