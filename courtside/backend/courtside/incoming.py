"""Read-only review of ESPN proposals; no transaction submission capability."""
import hashlib
import json
from datetime import datetime, timedelta, timezone

from espn.lineup import find_member_team
from . import autopilot, season, trade_lenses, trades
from .roster_policy import get_policy, protected_ids


def key(account):
    return f"incoming:{account['id']}:{account['season']}"


class MissingCoverage(ValueError):
    """The ESPN read returned without a usable pending-transaction list."""


def proposals(rows, ours, now):
    result = []
    for row in rows:
        if (row.get('type') != 'TRADE_PROPOSAL' or row.get('status') != 'PENDING'
                or row.get('teamId') == ours
                or row.get('expirationDate', float('inf')) <= now.timestamp()*1000):
            continue
        items = row.get('items', [])
        if any(i.get('toTeamId') == ours for i in items) and any(i.get('fromTeamId') == ours for i in items):
            result.append(row)
    return result


def evaluate(store, account, payload, schedule, rows, now, injuries=None, *, role=None):
    if not rows:
        return []
    if role is None:
        role = autopilot.role_read(store.db, now)
    ours = find_member_team(payload, account['swid'])['id']
    lenses = trade_lenses.build_lenses(store, account, payload, now)
    private = trade_lenses.apply_lens(payload, lenses)
    public_check = trades.SeasonConfirmation(store, account, payload, schedule, trials=trades.TRIALS, seed=71,
                                             injuries=injuries, now=now)
    private_check = public_check.with_lens(private)
    start = public_check.today + timedelta(days=1)
    end = min(start + timedelta(days=27), public_check.weeks[-1][1])
    # Playoff dates count double, matching the send-out trade board.
    playoff_weeks = public_check.weeks[public_check.rules['regular']:]
    playoff_days = {day: 2 for day in schedule['days'] if start.isoformat() <= day <= end.isoformat()
                    and any(a.isoformat() <= day <= b.isoformat() for a, b in playoff_weeks)}
    public_value = trades.LineupValue(trades.projection_payload(payload), schedule, start, end, day_weights=playoff_days)
    private_value = trades.LineupValue(trades.projection_payload(private), schedule, start, end, day_weights=playoff_days)
    roster_cap = sum(int(v) for v in payload.get('settings', {}).get('rosterSettings', {}).get('lineupSlotCounts', {}).values()) or None
    owners = {trades._pid(e): t['id'] for t in payload['teams'] for e in t['roster']['entries']}
    entries = {trades._pid(e): e for t in payload['teams'] for e in t['roster']['entries']}
    our_ids = {p for p, tid in owners.items() if tid == ours}
    protected = protected_ids(get_policy(store))
    result = []
    for offer in rows:
        partner = offer['teamId']
        give = {i['playerId'] for i in offer['items'] if i.get('fromTeamId') == ours}
        get = {i['playerId'] for i in offer['items'] if i.get('toTeamId') == ours}
        row = {'id': str(offer['id']), 'partner_team_id': partner,
               'expires_at': offer.get('expirationDate'), 'verdict': 'counter',
               'reason': 'Roster or projection inputs need review.',
               'our_playoff_before': None, 'our_playoff_after': None,
               'public_gain': None, 'private_gain': None, 'partner_public_gain': None,
               'forced_drops': None, 'counter': None,
               'playoff_weighting': {'weight': 2, 'source': 'App rule', 'dates_in_horizon': len(playoff_days),
                                     'horizon': {'start': start.isoformat(), 'end': end.isoformat()}},
               'give': [trades._summary(entries[p]) for p in sorted(give) if p in entries],
               'get': [trades._summary(entries[p]) for p in sorted(get) if p in entries]}
        # Two-team player exchanges only; never guess at picks or stale ownership.
        valid = (give and get and len(give) == len(get) and give.isdisjoint(get)
                 and len(offer['items']) == len(give)+len(get)
                 and all(i.get('type') == 'TRADE' and
                         (i.get('fromTeamId'), i.get('toTeamId')) in {(ours, partner), (partner, ours)}
                         for i in offer['items'])
                 and all(owners.get(p) == ours for p in give)
                 and all(owners.get(p) == partner for p in get)
                 and give|get <= public_value.entries.keys())
        limits = payload.get('settings', {}).get('rosterSettings', {}).get('positionLimits', {})
        if valid:
            from collections import Counter
            for tid, remove, add in ((ours, give, get), (partner, get, give)):
                positions = Counter(trades._player(e).get('defaultPositionId')
                                    for p, e in entries.items() if owners[p] == tid and p not in remove
                                    and e.get('lineupSlotId') != 13)
                positions.update(trades._player(entries[p]).get('defaultPositionId') for p in add)
                valid = valid and all(int(cap) <= 0 or positions[int(pos)] <= int(cap)
                                      for pos, cap in limits.items())
        if valid:
            changed = {ours, partner}
            pieces = autopilot.apply_role(row['give'] + row['get'], role, price=True)
            role_prices = {}
            role_notes = []
            for piece in pieces:
                price = piece.get('role_price')
                if price and price['factor'] < 1 and price['from'] <= end.isoformat():
                    role_prices[piece['id']] = price
                    borrowed = piece['role']['borrowed']
                    role_notes.append(f"{piece['name']}: borrowed from {borrowed['teammate']}, back {price['from'][5:]}")
                elif 'role' not in piece:
                    why = 'stale role data' if role['status'] == 'stale' else 'no saved role'
                    role_notes.append(f"{piece['name']}: unpriced ({why})")
            if role_notes:
                row['role_note'] = ' · '.join(role_notes)
            # The season forecast is an independent odds check. Price the dated
            # role change in the four-week starter comparison that also gates the verdict.
            public_after = public_check.check(trades._swapped(payload, ours, partner, give, get), changed)
            after = private_check.check(trades._swapped(private, ours, partner, give, get), changed)
            for name, value in [('public', public_value), ('private', private_value)]:
                prices = role_prices if name == 'private' else None
                before_points = value.value(our_ids & value.entries.keys(), role_prices=prices)
                after_points = value.value(((our_ids-give)|get) & value.entries.keys(), role_prices=prices)
                row[f'{name}_gain'] = round(after_points-before_points, 3)
            partner_ids = {p for p, tid in owners.items() if tid == partner}
            row['partner_public_gain'] = round(
                public_value.value(((partner_ids-get)|give) & public_value.entries.keys())
                - public_value.value(partner_ids & public_value.entries.keys()), 3)
            row['forced_drops'] = max(0, len(our_ids)-len(give)+len(get)-roster_cap) if roster_cap else None
            i = next(i for i, t in enumerate(payload['teams']) if t['id'] == ours)
            swapped_private = trades._swapped(private, ours, partner, give, get)
            future_after = private_check.expect(swapped_private, private_check.future_windows,
                                                private_check.future_unavailable)
            _, remaining_after = private_check._updated(swapped_private, changed)
            row.update(ros_points_before=round(sum(w[i] for w in private_check.future), 2),
                       ros_points_after=round(sum(w[i] for w in future_after), 2),
                       matchup_points_before=round(private_check.fixed[i]+private_check.remaining[i], 2),
                       matchup_points_after=round(private_check.fixed[i]+remaining_after[i], 2))
            row['ros_gain'] = round(row['ros_points_after']-row['ros_points_before'], 2)
            row['matchup_gain'] = round(row['matchup_points_after']-row['matchup_points_before'], 2)
            row.update(our_playoff_before=round(private_check.before[ours], 3),
                       our_playoff_after=round(after[ours], 3),
                       public_playoff_before=round(public_check.before[ours], 3),
                       public_playoff_after=round(public_after[ours], 3),
                       odds_forecast=public_check.forecast)
            if after[ours] > private_check.before[ours] and row['private_gain'] > 1:
                row.update(verdict='accept-worthy', reason='Improves playoff odds and projected starter value.')
            elif after[ours] < private_check.before[ours] or row['private_gain'] < -1:
                row.update(verdict='decline', reason='Lowers playoff odds or projected starter value.')
            else:
                row['reason'] = 'Too little gain; seek a stronger return.'
            if row['verdict'] != 'accept-worthy':
                row['counter'] = counter_suggestion(entries, owners, lenses, partner, give, get)
        row['numerical_verdict'] = row['verdict']
        row['numerical_reason'] = row['reason']
        if give & protected:
            row.update(verdict='decline', reason='Protected roster player.')
        result.append(row)
    return result


def counter_suggestion(entries, owners, lenses, partner, give, get):
    """Lowball reply: swap the weakest incoming piece for the cheapest partner piece that pays."""
    def value(pid):
        v = (lenses.get(pid) or {}).get('private_ppg')
        return v if isinstance(v, (int, float)) else None
    if any(value(p) is None for p in give | get):
        return None
    weakest = min(get, key=lambda p: (value(p), p))
    need = sum(value(p) for p in give) + 1 - (sum(value(p) for p in get) - value(weakest))
    options = sorted((p for p, tid in owners.items() if tid == partner and p not in get
                      and entries[p].get('lineupSlotId') != 13 and value(p) is not None and value(p) >= need
                      and trades._player(entries[p]).get('injuryStatus') == 'ACTIVE'),
                     key=lambda p: (value(p), p))
    if not options:
        return None
    return {'replace': trades._summary(entries[weakest]), 'with': trades._summary(entries[options[0]]),
            'gain_per_game': round(value(options[0])-value(weakest), 2),
            'basis': 'App rule · one piece swapped on Courtside per-game sums; not lineup-evaluated'}


LOG_DAYS = 14


def init_log(db):
    with db:
        db.execute('CREATE TABLE IF NOT EXISTS incoming_offer_log(seq INTEGER PRIMARY KEY, offer_id TEXT NOT NULL, '
                   'seen_at TEXT NOT NULL, verdict TEXT, payload TEXT NOT NULL)')


def log_offers(db, offers, now):
    """Append each evaluated offer once per verdict. Pending offers vanish from ESPN's list when canceled or
    expired; this keeps them (owner 2026-11-22: Braun for Suggs lived 68 minutes on 11-18 and left no trace)."""
    init_log(db)
    seen = {(r[0], r[1]) for r in db.execute('SELECT offer_id, verdict FROM incoming_offer_log')}
    new = [o for o in offers if (o['id'], o.get('verdict')) not in seen]
    with db:
        db.executemany('INSERT INTO incoming_offer_log(offer_id, seen_at, verdict, payload) VALUES(?,?,?,?)',
                       [(o['id'], now.isoformat(), o.get('verdict'), json.dumps(o)) for o in new])
    return len(new)


def offers_for(db, pid, now, days=LOG_DAYS):
    """Distinct logged offers in `days` that ask for our player pid: [{'id', 'partner_team_id', 'get', 'seen_at'}]."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='incoming_offer_log'").fetchone():
        return []
    out = {}
    for offer_id, seen, raw in db.execute('SELECT offer_id, seen_at, payload FROM incoming_offer_log WHERE seen_at>=? '
                                          'ORDER BY seq', ((now - timedelta(days=days)).isoformat(),)):
        row = json.loads(raw)
        if any(p.get('id') == pid for p in row.get('give') or []):
            out.setdefault(offer_id, {'id': offer_id, 'partner_team_id': row.get('partner_team_id'),
                                      'get': [p.get('name') for p in row.get('get') or []], 'seen_at': seen})
    return list(out.values())


def refresh(store, account, client, payload, now):
    data = client.get_league(['mPendingTransactions'])
    if not isinstance(data.get('pendingTransactions'), list):
        raise MissingCoverage('ESPN did not return a pending-transaction list')
    ours = find_member_team(payload, account['swid'])['id']
    rows = proposals(data['pendingTransactions'], ours, now)
    role = autopilot.role_read(store.db, now) if rows else None
    inputs = {'offers': rows, 'protected_ids': sorted(protected_ids(get_policy(store))),
              'role': (role['version'], role['status'], role['as_of']) if role else None}
    fingerprint = hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()
    saved = store.get_preference(key(account), {})
    age = now-datetime.fromisoformat(saved['evaluated_at']) if saved.get('evaluated_at') else timedelta(days=2)
    if saved.get('fingerprint') == fingerprint and timedelta(0) <= age < timedelta(hours=24):
        result = {**saved, 'checked_at': now.isoformat(), 'error': None}
    else:
        schedule = season.load_schedule(store, payload, account['season'], now=now) if rows else None
        from . import injury_feed
        offers = evaluate(store, account, payload, schedule, rows, now,
                          injury_feed.capture(store.db, now), role=role) if rows else []
        result = {'incoming_offers': offers, 'checked_at': now.isoformat(),
                  'evaluated_at': now.isoformat(), 'fingerprint': fingerprint, 'error': None}
    store.set_preference(key(account), result)
    log_offers(store.db, result.get('incoming_offers') or [], now)
    return result


def report(store, account, now=None):
    now = now or datetime.now(timezone.utc)
    saved = store.get_preference(key(account), {})
    checked = datetime.fromisoformat(saved['checked_at']) if saved.get('checked_at') else None
    offers = [r for r in saved.get('incoming_offers', [])
              if r.get('expires_at') is None or r['expires_at'] > now.timestamp()*1000]
    return {'incoming_offers': offers, 'incoming_checked_at': saved.get('checked_at'),
            'incoming_stale': bool(saved.get('error')) or not checked or not timedelta(0) <= now-checked < timedelta(minutes=15),
            'incoming_error': saved.get('error')}
