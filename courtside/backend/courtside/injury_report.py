"""`courtside injuries`: ESPN's injury feed joined to fantasy rosters, with what changed. Read-only.

Radar's saved capture names the feed snapshot it used (injury_feed.resolve); the previous view is the
newest archived snapshot at least `since` older. Owners come from the caller (tags.owners), so this
module reads nothing a forecast does not already save. Display only: no decision path imports it, and
the play chances that matter stay in forecast_model.availability() and whatif's per-day rows.
"""
import json
from datetime import datetime, timedelta

from . import injury_feed


def _previous(db, before):
    injury_feed.init(db)
    row = db.execute(f'SELECT observed_at,payload FROM {injury_feed.TABLE} WHERE observed_at<=? '
                     'ORDER BY observed_at DESC LIMIT 1', (before.isoformat(),)).fetchone()
    return (row[0], injury_feed.reports(json.loads(row[1]))) if row else (None, {})


def change(now, before):
    """One word or phrase for how a report moved: new, cleared, OUT → Day-To-Day, return Nov 8 → Nov 10."""
    if not before:
        return 'new'
    if not now:
        return 'cleared'
    if now['status'] != before['status']:
        return f"{before['status']} → {now['status']}"
    if now.get('return_date') != before.get('return_date'):
        return f"return {before.get('return_date')} → {now.get('return_date')}"
    return ''


def report(store, saved, owners, teams, *, since=timedelta(hours=20)):
    """{as_of, previous_at, teams: [{id, name, label, rows}]} for the team ids in `teams` (label → id)."""
    feed = injury_feed.resolve(store.db, saved.get('injury_feed'))
    if feed is None:
        raise ValueError('Radar capture has no resolvable injury feed snapshot.')
    current = injury_feed.reports(feed)
    observed = (saved.get('injury_feed') or {}).get('observed_at') or saved['as_of']
    previous_at, previous = _previous(store.db, datetime.fromisoformat(observed) - since)
    out = []
    for label, tid in teams:
        ids = {pid for pid, o in owners.items() if o['team_id'] == tid}
        rows = []
        for pid in sorted(ids & (set(current) | set(previous)), key=lambda p: (p not in current, p)):
            now, before = current.get(pid), previous.get(pid)
            r = now or before
            rows.append({'id': pid, 'name': r['name'], 'status': now['status'] if now else 'cleared',
                         'type': r.get('type'), 'return_date': now.get('return_date') if now else None,
                         'updated': r.get('date'), 'change': change(now, before)})
        name = next((o['team'] for o in owners.values() if o['team_id'] == tid and o.get('team')), f'Team {tid}')
        out.append({'id': tid, 'name': name, 'label': label, 'rows': rows})
    return {'as_of': observed, 'previous_at': previous_at, 'teams': out}


def text(result):
    lines = [f"ESPN injury feed {result['as_of'][:16]} · changes since {(result['previous_at'] or 'none')[:16]}"]
    for team in result['teams']:
        lines.append(f"{team['label']}: {team['name']}" + ('' if team['rows'] else ' · nobody listed'))
        for r in team['rows']:
            lines.append(f"  {r['name'][:22]:22} {r['status']:12} {(r['type'] or '')[:12]:12} "
                         f"return {r['return_date'] or '—':10}" + (f"  ← {r['change']}" if r['change'] else ''))
    return '\n'.join(lines)
