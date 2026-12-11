"""Every team's actual daily lineups from finished ESPN scoring periods; read-only, token-free.

The streaming forecast scores old swaps against what managers actually started
when no frozen pre-swap capture exists. Rows are written once per finished day.
"""
import json
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from espn.lineup import _applied_total, pro_teams_playing, scoring_items

ET = ZoneInfo('America/New_York')
SETTLE = timedelta(hours=12)  # Past the day's ET midnight, so overnight stat corrections land.


def init(db):
    db.execute('''CREATE TABLE IF NOT EXISTS lineup_days (
        account_id TEXT, season INTEGER, date TEXT, period INTEGER, captured_at TEXT, payload TEXT,
        PRIMARY KEY (account_id, season, date))''')


def teams(payload, period):
    """{team_id: [{id, slot, eligible, game, points}]} for one scoring period."""
    weights = scoring_items(payload)
    playing = pro_teams_playing(payload, period)
    out = {}
    for team in payload.get('teams', []):
        rows = []
        for entry in (team.get('roster') or {}).get('entries', []):
            player = entry['playerPoolEntry']['player']
            daily = [s for s in player.get('stats', []) if s.get('statSourceId') == 0 and s.get('statSplitTypeId') == 5
                     and s.get('scoringPeriodId') == period and s.get('seasonId') == payload.get('seasonId')]
            points = sum(_applied_total(s, weights) for s in daily) if daily else None
            game = player.get('proTeamId') in playing if playing is not None else bool(daily)
            rows.append({'id': player['id'], 'slot': entry['lineupSlotId'], 'eligible': player.get('eligibleSlots', []),
                         'game': game, 'points': points if game else 0.})
        out[str(team['id'])] = rows
    return out


def collect(store, client, account, *, days=28, now=None):
    """Fetch each finished, uncaptured day in the trailing window once. Returns dates written."""
    now = now or datetime.now(timezone.utc)
    init(store.db)
    base = client.get_league(['mSettings', 'mTeam', 'mRoster'])
    current, today = base['scoringPeriodId'], now.astimezone(ET).date()
    have = {r[0] for r in store.db.execute('SELECT date FROM lineup_days WHERE account_id=? AND season=?',
                                           (account['id'], account['season']))}
    written = []
    for back in range(1, days + 1):
        period, day = current - back, today - timedelta(days=back)
        if period < 1 or day.isoformat() in have or now < datetime.combine(day + timedelta(days=1), datetime.min.time(), ET) + SETTLE:
            continue
        payload = client.get_final_league(['mSettings', 'mTeam', 'mRoster'], scoring_period_id=period)
        if payload.get('scoringPeriodId') != period or payload.get('seasonId') != account['season']:
            raise ValueError('ESPN returned the wrong historical scoring period or season')
        with store.db:
            store.db.execute('INSERT OR IGNORE INTO lineup_days VALUES(?,?,?,?,?,?)',
                             (account['id'], account['season'], day.isoformat(), period, now.isoformat(),
                              json.dumps(teams(payload, period))))
        written.append(day.isoformat())
    return written


def load(db, aid, season):
    """{date: {team_id: rows}}; empty when nothing was collected."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='lineup_days'").fetchone():
        return {}
    return {d: {int(k): v for k, v in json.loads(p).items()} for d, p in
            db.execute('SELECT date,payload FROM lineup_days WHERE account_id=? AND season=?', (aid, season))}


def credited_delta(rows, add_id, drop):
    """One day's net gain of a swap on the lineup the manager actually set.

    The added player's credited points, minus what the dropped player would have
    scored in that slot if eligible with a game; otherwise the average bench player
    eligible for that slot with a game; otherwise nothing. None when unknowable.
    """
    added = next((r for r in rows if r['id'] == add_id), None)
    if added is None:
        return None
    if added['slot'] in (12, 13) or not added['game']:
        return 0.
    if added['points'] is None:
        return None
    if drop['game'] and added['slot'] in drop['eligible']:
        return None if drop['points'] is None else added['points'] - drop['points']
    bench = [r['points'] for r in rows if r['slot'] == 12 and r['game'] and added['slot'] in r['eligible']]
    if any(p is None for p in bench):
        return None
    return added['points'] - (sum(bench) / len(bench) if bench else 0.)


def worker():
    """Collect yesterday's settled lineups a few times a day; failures retry next wake."""
    import logging
    import time
    from cryptography.fernet import InvalidToken
    from espn.espn_client import EspnClient, EspnError
    from .storage import SQLiteStore
    while True:
        store = SQLiteStore()
        try:
            account = store.get_account()
            collect(store, EspnClient(account['espn_s2'], account['swid'], account['league_id'], account['season']), account)
        except (EspnError, InvalidToken, OSError, ValueError, KeyError, TypeError) as error:
            logging.getLogger(__name__).warning('Lineup history skipped: %s', type(error).__name__)
        finally:
            store.close()
        time.sleep(6 * 3600)
