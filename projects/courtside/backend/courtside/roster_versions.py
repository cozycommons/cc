"""League roster membership snapshots; no credentials, lineup slots or network reads."""
import hashlib
import json
from datetime import datetime,timezone


def key(account):
    return f"roster_membership:{account['id']}:{account['season']}"


def observe(store, account, payload, now):
    teams = {str(t['id']): sorted(e.get('playerId', e['playerPoolEntry']['player']['id'])
             for e in t.get('roster', {}).get('entries', [])) for t in payload['teams']}
    version = hashlib.sha256(json.dumps(teams, sort_keys=True).encode()).hexdigest()
    snapshot = {'version': version, 'teams': teams, 'observed_at': now.astimezone(timezone.utc).isoformat()}
    previous = store.get_preference(key(account), {})
    if not previous or datetime.fromisoformat(previous['observed_at']) <= datetime.fromisoformat(snapshot['observed_at']):
        store.set_preference(key(account), snapshot)
        from . import roster_refresh
        roster_refresh.schedule(store, account, version, now)
    return version


def current(store, account_id, year):
    return store.get_preference(key({'id':account_id,'season':year}), {})


def changed(saved, snapshot):
    return bool(snapshot and saved.get('roster_version') != snapshot['version'])
