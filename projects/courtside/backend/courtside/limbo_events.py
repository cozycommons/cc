"""limbo-events-v1: the events a limbo player's hold-or-drop question turns on (docs/news-watch.md#limbo-events).

Owner, 2026-11-14, after Dejounte Murray asked for a trade while ESPN kept him OUT in our IR slot. Three
events, each recorded append-only and pushed once through the out-starter path, names and teams only:

- `team_change`: one of our players or a trade watch's get player changes NBA team in a structured source
  (Radar's roster card, the saved league rosters, the injury feed, the official report). A news summary
  that reports a trade is only a hint: recorded and shown, never pushed.
- `ir_ineligible`: a player in our IR slot whom ESPN no longer lists OUT (free-moves' IR rule). Runs inside
  out_starter.run_ir, which folds it into its own IR-return push when that one fires in the same run.
- `override_expiry`: the day before an owner no-timeline override's `until`, while news-watch still calls
  him indefinite or away from team.

Unproven and display only. No forecast, lineup, gate, autopilot or publish path reads it; it never changes
the owner's policy (a team change suggests `--clear-no-timeline`, it does not run it).
"""
import json
import re
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

VERSION = 'limbo-events-v1'
TABLES = ('limbo_teams', 'limbo_events', 'limbo_pushes')
PACIFIC = ZoneInfo('America/Los_Angeles')
SHOW_FOR = timedelta(days=7)
STILL_OUT = ('indefinite', 'away_from_team')  # news-watch classes that keep an override reminder alive
# ESPN proTeamId -> abbreviation and official-report name (frontend/roster-view.js keeps the same ids).
TEAMS = {1: ('ATL', 'Atlanta Hawks'), 2: ('BOS', 'Boston Celtics'), 3: ('NOP', 'New Orleans Pelicans'),
         4: ('CHI', 'Chicago Bulls'), 5: ('CLE', 'Cleveland Cavaliers'), 6: ('DAL', 'Dallas Mavericks'),
         7: ('DEN', 'Denver Nuggets'), 8: ('DET', 'Detroit Pistons'), 9: ('GSW', 'Golden State Warriors'),
         10: ('HOU', 'Houston Rockets'), 11: ('IND', 'Indiana Pacers'), 12: ('LAC', 'LA Clippers'),
         13: ('LAL', 'Los Angeles Lakers'), 14: ('MIA', 'Miami Heat'), 15: ('MIL', 'Milwaukee Bucks'),
         16: ('MIN', 'Minnesota Timberwolves'), 17: ('BKN', 'Brooklyn Nets'), 18: ('NYK', 'New York Knicks'),
         19: ('ORL', 'Orlando Magic'), 20: ('PHI', 'Philadelphia 76ers'), 21: ('PHX', 'Phoenix Suns'),
         22: ('POR', 'Portland Trail Blazers'), 23: ('SAC', 'Sacramento Kings'), 24: ('SAS', 'San Antonio Spurs'),
         25: ('OKC', 'Oklahoma City Thunder'), 26: ('UTA', 'Utah Jazz'), 27: ('WAS', 'Washington Wizards'),
         28: ('TOR', 'Toronto Raptors'), 29: ('MEM', 'Memphis Grizzlies'), 30: ('CHA', 'Charlotte Hornets')}
# The official report spells the Clippers both ways; the nickname is the stable join.
NICKNAMES = {full.rsplit(' ', 1)[-1].lower(): tid for tid, (_, full) in TEAMS.items()}
NICKNAMES['blazers'] = 22
# "has been traded to" is a trade; "wants to be traded to" and "until he is traded to" are not.
TRADE_WORDS = re.compile(r'(?<!\bbe )(?<!\bis )\b(traded|dealt) to\b|\bacquired by\b', re.I)


def init(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS limbo_teams (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, player_id INTEGER NOT NULL, source TEXT NOT NULL,
            team INTEGER NOT NULL, observed_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS limbo_events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
            player_id INTEGER NOT NULL, observed_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS limbo_pushes (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, attempted_at TEXT NOT NULL,
            status TEXT NOT NULL);
    ''')
    for table in TABLES:
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
                BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def has_tables(db):
    return set(TABLES) <= {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def abbrev(team):
    return TEAMS.get(team, (None,))[0] or (f'team {team}' if team is not None else '?')


def official_team(name):
    """'New Orleans Pelicans' -> 3; None for anything unrecognized."""
    words = (name or '').lower().split()
    return NICKNAMES.get(words[-1]) if words else None


def record(db, key, kind, player_id, now, payload):
    """Append one event; False when its key is already recorded."""
    with db:
        cursor = db.execute('INSERT OR IGNORE INTO limbo_events(event_key,kind,player_id,observed_at,payload) '
                            'VALUES(?,?,?,?,?)', (key, kind, player_id, now.isoformat(), json.dumps(payload)))
    return cursor.rowcount == 1


def sent(db):
    return {k for k, in db.execute("SELECT event_key FROM limbo_pushes WHERE status='sent'")}


def mark(db, key, now, ok):
    with db:
        db.execute('INSERT INTO limbo_pushes(event_key,attempted_at,status) VALUES(?,?,?)',
                   (key, now.isoformat(), 'sent' if ok else 'failed'))


def unsent(db, kind, now):
    """Events of this kind with no successful push yet; a failed send retries for SHOW_FOR, then lapses."""
    done = sent(db)
    since = (now - SHOW_FOR).isoformat()
    return [{'key': key, 'player_id': pid, **json.loads(raw)} for key, pid, raw in db.execute(
        'SELECT event_key,player_id,payload FROM limbo_events WHERE kind=? AND observed_at>=? ORDER BY seq',
        (kind, since)) if key not in done]


# -- team change -----------------------------------------------------------------------------------

def observations(store, subjects):
    """{(player id, source): team id} from every structured source we already save. No network."""
    from . import absence, news_watch, out_starter, wire_watch
    db = store.db
    wanted = {s['id'] for s in subjects}
    seen = {}
    for card in out_starter.load(store).get('roster_review') or []:
        if card.get('id') in wanted and isinstance(card.get('team'), int):
            seen[(card['id'], 'espn_roster')] = card['team']
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) == 1:
        _, rosters = wire_watch.rosters(db, *accounts[0])
        for team in rosters or []:
            for p in team.get('players') or []:
                if p.get('id') in wanted and isinstance(p.get('pro_team'), int):
                    seen[(p['id'], 'espn_league')] = p['pro_team']
    _, feed = news_watch.latest_feed(db)
    for pid in wanted:
        if isinstance((feed.get(pid) or {}).get('team'), int):
            seen[(pid, 'espn_feed')] = feed[pid]['team']
    if absence.has_tables(db):
        row = db.execute('SELECT payload FROM absence_official ORDER BY report_at DESC LIMIT 1').fetchone()
        names = {absence.name_key(s['name']): s['id'] for s in subjects}
        for r in json.loads(row[0]) if row else []:
            pid, team = names.get(absence.name_key(r.get('player'))), official_team(r.get('team'))
            if pid is not None and team is not None:
                seen[(pid, 'official')] = team
    return seen


def team_changes(db, seen, names, now):
    """Append each source's new value; a value that differs from that source's last one is a change.
    Two sources reporting the same move share one event (keyed by player and the two teams)."""
    last = {(pid, source): team for pid, source, team in db.execute(
        'SELECT player_id,source,team FROM limbo_teams ORDER BY seq')}
    found = []
    for (pid, source), team in sorted(seen.items()):
        before = last.get((pid, source))
        if before == team:
            continue
        with db:
            db.execute('INSERT INTO limbo_teams(player_id,source,team,observed_at) VALUES(?,?,?,?)',
                       (pid, source, team, now.isoformat()))
        if before is None:
            continue  # First sighting: a baseline, not a change.
        payload = {'name': names.get(pid, str(pid)), 'from': before, 'to': team,
                   'from_abbrev': abbrev(before), 'to_abbrev': abbrev(team), 'source': source}
        if record(db, f'team:{pid}:{before}:{team}', 'team_change', pid, now, payload):
            found.append({'player_id': pid, **payload})
    return found


def trade_hints(db, news, now):
    """A news summary that reports a completed trade, before any structured source moves: shown, not pushed."""
    found = []
    for pid, row in news.items():
        if TRADE_WORDS.search(row.get('summary') or ''):
            payload = {'name': row['name'], 'summary': row['summary'], 'classified_at': row.get('classified_at')}
            if record(db, f"trade_hint:{pid}:{row['seq']}", 'trade_hint', pid, now, payload):
                found.append({'player_id': pid, **payload})
    return found


def team_message(event, override):
    text = f"{event['name']} traded to {event['to_abbrev']} (was {event['from_abbrev']})."
    if override:
        text += (f" No-timeline override set until {override['until']}; consider: "
                 f"courtside policy --clear-no-timeline \"{event['name']}\"")
    return 'Courtside: team change', text


# -- override expiry -------------------------------------------------------------------------------

def expiring(overrides, news, now):
    """Overrides whose `until` is tomorrow (Pacific) while news-watch still calls him indefinite or away."""
    tomorrow = (now.astimezone(PACIFIC).date() + timedelta(days=1)).isoformat()
    found = []
    for pid, rule in overrides.items():
        row = news.get(pid)
        if rule.get('until') == tomorrow and row and row['status_class'] in STILL_OUT:
            found.append({'player_id': pid, 'name': rule['name'], 'until': rule['until'],
                          'status_class': row['status_class']})
    return found


def expiry_message(event):
    still = 'still away' if event['status_class'] == 'away_from_team' else 'still indefinite'
    return 'Courtside: override ends', f"{event['name']} override ends tomorrow, {still}."


# -- IR eligibility (called from out_starter.run_ir) -----------------------------------------------

def ir_eligible(card):
    """ESPN's IR rule as free-moves applies it: only an OUT player may sit in IR; DAY_TO_DAY never does.
    None when ESPN's status is missing, which is unknown rather than a change."""
    status = card.get('injury')
    return None if not status else status == 'OUT'


def ir_ineligible(store, radar, now):
    """Record one event per spell in which a player in our IR slot stops being IR-eligible.

    The spell's key is the first capture that saw him ineligible, so a later OUT listing and a second
    clearance make a second event. Returns the unsent events."""
    from espn.lineup import IR_SLOT
    db = store.db
    init(db)
    state = store.get_preference('limbo_ir_state', {})
    for card in radar.get('roster_review') or []:
        if card.get('slot') != IR_SLOT or ir_eligible(card) is None:
            continue
        key, eligible = str(card['id']), ir_eligible(card)
        if not eligible and state.get(key, {}).get('eligible', True):
            record(db, f"ir_ineligible:{card['id']}:{radar.get('as_of')}", 'ir_ineligible', card['id'], now,
                   {'name': card['name'], 'status': card['injury'], 'as_of': radar.get('as_of')})
        state[key] = {'eligible': eligible, 'as_of': radar.get('as_of')}
    store.set_preference('limbo_ir_state', state)
    return unsent(db, 'ir_ineligible', now)


def ir_message(event):
    return ('Courtside: IR eligibility',
            f"{event['name']} no longer IR-eligible (ESPN {event['status'].replace('_', '-').lower()}), "
            "needs a roster decision.")


# -- the run ---------------------------------------------------------------------------------------

def run(store, now=None, *, opener=urllib.request.urlopen):
    """One step in the pundit-watch job, before news-watch: team changes and override reminders.

    Returns `targeted`: players whose team changed, for news-watch's targeted call in the same run."""
    from . import news_watch, out_starter
    from .roster_policy import get_policy, no_timeline
    now = now or datetime.now(timezone.utc)
    db = store.db
    init(db)
    subjects = news_watch.subjects(store)
    names = {s['id']: s['name'] for s in subjects}
    news = news_watch.latest(db) if news_watch.has_tables(db) else {}
    overrides = no_timeline(get_policy(store))
    changes = team_changes(db, observations(store, subjects), names, now)
    hints = trade_hints(db, {pid: r for pid, r in news.items() if pid in names}, now)
    live = set()
    for event in expiring(overrides, news, now):
        live.add(f"override_expiry:{event['player_id']}:{event['until']}")
        record(db, f"override_expiry:{event['player_id']}:{event['until']}", 'override_expiry',
               event['player_id'], now, {k: v for k, v in event.items() if k != 'player_id'})
    pushes = []
    for kind in ('team_change', 'override_expiry'):
        for event in unsent(db, kind, now):
            if kind == 'override_expiry' and event['key'] not in live:
                continue  # "Ends tomorrow" is true only on the day before; a missed day lapses.
            title, text = (team_message(event, overrides.get(event['player_id'])) if kind == 'team_change'
                           else expiry_message(event))
            ok = out_starter.push(title, text, priority='default', opener=opener)
            mark(db, event['key'], now, ok)
            pushes.append({'kind': kind, 'player': event['name'], 'push': 'sent' if ok else 'failed'})
    return {'version': VERSION, 'as_of': now.isoformat(), 'team_changes': changes, 'trade_hints': hints,
            'pushes': pushes, 'targeted': sorted({c['player_id'] for c in changes})}


# -- display ---------------------------------------------------------------------------------------

def display(db, now=None):
    """{player id: [event]} from the last SHOW_FOR, newest first, for one tag beside news and absence."""
    now = now or datetime.now(timezone.utc)
    if not has_tables(db):
        return {}
    shown = {}
    since = (now - SHOW_FOR).isoformat()
    for kind, pid, stamp, raw in db.execute('SELECT kind,player_id,observed_at,payload FROM limbo_events '
                                            'WHERE observed_at>=? ORDER BY seq DESC', (since,)):
        shown.setdefault(pid, []).append({'kind': kind, 'observed_at': stamp, **json.loads(raw)})
    return shown


def reminders(store, now=None):
    """Plan's list: overrides ending tomorrow while news still calls him out, and team changes on an
    override, with the clear command. Suggestions only; the owner runs the command or not."""
    from . import news_watch
    from .roster_policy import get_policy, no_timeline
    now = now or datetime.now(timezone.utc)
    overrides = no_timeline(get_policy(store))
    news = news_watch.latest(store.db) if news_watch.has_tables(store.db) else {}
    rows = [{'kind': 'override_expiry', 'id': e['player_id'], 'name': e['name'], 'until': e['until'],
             'text': expiry_message(e)[1], 'command': None} for e in expiring(overrides, news, now)]
    for pid, events in display(store.db, now).items():
        moved = next((e for e in events if e['kind'] == 'team_change'), None)
        if moved and pid in overrides:
            rows.append({'kind': 'team_change', 'id': pid, 'name': moved['name'], 'until': overrides[pid]['until'],
                         'text': team_message(moved, None)[1],
                         'command': f'courtside policy --clear-no-timeline "{moved["name"]}"'})
    return rows
