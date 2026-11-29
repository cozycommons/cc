"""Player birth dates from ESPN's public NBA team rosters, cached in SQLite.

ESPN's fantasy player objects carry no birth date, so every card's age read 0 and
decision_policy's age-32+ rest rule never fired. Team roster athlete ids are the
fantasy player ids. Token-free, no cookies; the pundit-watch job refreshes weekly.
Radar and autopilot read the table by SQL (decision_policy.saved_birthdates), never
this module, so autopilot's import closure is unchanged.
"""
from datetime import datetime, timedelta

ROSTER_URL = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/{team}/roster'
TEAM_IDS = range(1, 31)
REFRESH = timedelta(days=7)
REFRESHED_KEY = 'birthdates:refreshed_at'


def init(store):
    store.db.execute('CREATE TABLE IF NOT EXISTS player_birthdates ('
                     'player_id INTEGER PRIMARY KEY, born TEXT NOT NULL, observed_at TEXT NOT NULL)')


def parse(payload):
    """{player_id: 'YYYY-MM-DD'} from one team roster; malformed athletes are skipped."""
    result = {}
    for athlete in (payload or {}).get('athletes') or []:
        try:
            pid = int(athlete['id'])
            born = datetime.fromisoformat(athlete['dateOfBirth'].replace('Z', '+00:00')).date().isoformat()
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        if pid > 0:
            result[pid] = born
    return result


def fetch_roster(team):
    from espn.reads import public_json
    return public_json(ROSTER_URL.format(team=team), endpoint='team-roster')


def refresh(store, now):
    """Re-read all 30 rosters at most weekly; a failed team keeps its saved rows."""
    from espn.espn_client import EspnError
    init(store)
    last = store.get_preference(REFRESHED_KEY, None)
    if last and now - datetime.fromisoformat(last) < REFRESH:
        return 0
    rows = {}
    for team in TEAM_IDS:
        try:
            rows.update(parse(fetch_roster(team)))
        except (EspnError, ValueError):
            continue
    with store.db:
        store.db.executemany('INSERT INTO player_birthdates VALUES (?,?,?) ON CONFLICT(player_id) '
                             'DO UPDATE SET born=excluded.born, observed_at=excluded.observed_at',
                             [(pid, born, now.isoformat()) for pid, born in rows.items()])
    if rows:
        store.set_preference(REFRESHED_KEY, now.isoformat())
    return len(rows)

