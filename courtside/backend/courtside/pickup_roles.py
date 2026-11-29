"""Private pickup evidence only: no projection, ranking, or availability inputs."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
import json
import math
import re
from zoneinfo import ZoneInfo

from espn.depth_charts import DepthChartClient, DEPTH_URL, INJURIES_URL

VERSION = 'nba-depth-role-v1'
STORAGE_VERSION = 'pickup-role-row-v2'
INJURY_REFRESH_SECONDS = 1800
ET = ZoneInfo('America/New_York')
WEEKDAYS = ('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday')


def init(store):
    store.db.executescript('''
        CREATE TABLE IF NOT EXISTS pickup_role_cache (
            kind TEXT, season INTEGER, team_id INTEGER, day TEXT,
            fetched_at TEXT NOT NULL, source TEXT NOT NULL, payload TEXT,
            PRIMARY KEY(kind,season,team_id,day));
        CREATE TABLE IF NOT EXISTS pickup_role_rows (
            account_id TEXT, season INTEGER, captured_at TEXT, surface TEXT, row_key TEXT,
            payload TEXT NOT NULL,
            PRIMARY KEY(account_id,season,captured_at,surface,row_key));
        CREATE INDEX IF NOT EXISTS pickup_role_rows_latest
            ON pickup_role_rows(account_id,season,surface,row_key,captured_at DESC);
    ''')


def refresh(store, season, teams, now, *, client=None):
    """Worker-only. One depth attempt/team/ET day; injury refresh at most twice/hour.

    Failed attempts are cached too. Reserve before IO to deduplicate overlapping
    collectors; a crash leaves unavailable evidence until the next allowed attempt.
    """
    init(store)
    client = client or DepthChartClient()
    day, stamp = now.astimezone(ET).date().isoformat(), now.isoformat()

    def cached(kind, team):
        row = store.db.execute('SELECT fetched_at,source,payload FROM pickup_role_cache '
                               'WHERE kind=? AND season=? AND team_id=? AND day=?',
                               (kind, season, team, day)).fetchone()
        return {'fetched_at': row[0], 'source': row[1], 'data': json.loads(row[2]) if row[2] else None} if row else None

    def reserve(kind, team, source, cutoff=None):
        with store.db:
            cursor = store.db.execute('INSERT INTO pickup_role_cache VALUES(?,?,?,?,?,?,NULL) '
                'ON CONFLICT(kind,season,team_id,day) DO UPDATE SET fetched_at=excluded.fetched_at, '
                'source=excluded.source,payload=NULL WHERE pickup_role_cache.fetched_at <= ?',
                (kind, season, team, day, stamp, source, cutoff or ''))
        return cursor.rowcount > 0

    def save(kind, team, data):
        with store.db:
            store.db.execute('UPDATE pickup_role_cache SET payload=? WHERE kind=? AND season=? '
                'AND team_id=? AND day=? AND fetched_at=?',
                (json.dumps(data) if data is not None else None, kind, season, team, day, stamp))

    pending = [team for team in sorted(teams) if reserve('depth', team, DEPTH_URL.format(season=season, team=team))]

    def fetch_depth(team):
        try:
            return team, client.depth(season, team)
        except Exception:
            return team, None

    with ThreadPoolExecutor(max_workers=4, thread_name_prefix='pickup-roles') as executor:
        for team, data in executor.map(fetch_depth, pending):
            save('depth', team, data)
    cutoff = (now-timedelta(seconds=INJURY_REFRESH_SECONDS)).isoformat()
    pending = [team for team in sorted(teams) if reserve('injuries', team, INJURIES_URL, cutoff)]
    if pending:
        try:
            injuries = client.injuries(set(pending))
        except Exception:
            injuries = {}
        for team in pending:
            save('injuries', team, injuries.get(team))
    return {team: {'depth': cached('depth', team), 'injuries': cached('injuries', team)} for team in teams}


def _date(value):
    try:
        return date.fromisoformat(value)
    except (TypeError, ValueError):
        return None


def injury_on(injury, game_day, observed_day):
    """Copy a reported designation only onto its reported game date.

    Weekdays in shortComment are explicit data (nearest to the report, within
    three days); no causal prose, minutes or return date is inferred. An ESPN
    estimated return date is only a 'may return' hint, never a healthy designation.
    """
    comment = injury['short_comment'].lower()
    raw = injury['status'].lower().replace('-', '_')
    designation = {'out': 'out', 'doubtful': 'doubtful', 'questionable': 'questionable',
                   'day_to_day': 'day_to_day', 'active': 'active'}.get(raw, 'unknown')
    # The structured feed often says Day-To-Day even when the comment says out/Q.
    stated = re.search(r'\b(?:is|remains|listed as|listed|ruled|will be|was)\s+'
                       r'(?:listed\s+as\s+)?(out|doubtful|questionable|probable)\b', comment[:220])
    if stated:
        designation = stated[1]
    if re.search(r"\b(?:won't play|will not play|ruled out)\b", comment[:220]):
        designation = 'out'
    try:
        moment = datetime.fromisoformat(injury['reported_at'].replace('Z', '+00:00'))
        if moment.tzinfo is None:
            return 'unknown', None
        reported = moment.astimezone(ET).date()
    except (ValueError, TypeError):
        return 'unknown', None
    if reported > observed_day:
        return 'unknown', None
    weekdays = [i for i, word in enumerate(WEEKDAYS) if re.search(r'\b'+word+r'\b', comment)]
    report_day = reported
    if len(weekdays) == 1:
        offset = (weekdays[0]-reported.weekday()+3) % 7-3
        report_day += timedelta(days=offset)
    elif len(weekdays) > 1:
        return 'unknown', None
    return_day = _date(injury.get('return_date'))
    if game_day == report_day:
        return designation, report_day.isoformat()
    if return_day and game_day >= return_day and game_day >= observed_day:
        return 'may_return', report_day.isoformat()
    # Undated ongoing reports apply only to the day captured, never the whole window.
    if not weekdays and game_day == observed_day and return_day and game_day < return_day:
        return designation, report_day.isoformat()
    return 'unknown', report_day.isoformat()


def unknown(reason='Role feeds unavailable'):
    return {'version': VERSION, 'status': 'unknown', 'reason': reason, 'positions': [], 'games': [],
            'source': {}, 'fetched_at': {}, 'evidence_only': True}


def minutes_evidence(card):
    """Observed workload step, not forecast minutes. Fall back to the existing lens.

    Two latest games versus up to three preceding games catches an emerging role
    even when a preseason projection already assumes a large role (e.g. LaRavia).
    """
    history = [g for g in card.get('minutes_history', []) if not g.get('dnp')
               and isinstance(g.get('minutes'), (int, float)) and math.isfinite(g['minutes'])
               and 0 < g['minutes'] <= 70]
    if len(history) >= 4:
        recent, prior = history[-2:], history[-5:-2]
        return {'recent_minutes': sum(g['minutes'] for g in recent)/len(recent),
                'prior_minutes': sum(g['minutes'] for g in prior)/len(prior),
                'recent_games': len(recent), 'prior_games': len(prior),
                'basis': 'Last two observed games vs preceding up to three',
                'recent_dates': [g.get('tipoff') for g in recent], 'prior_dates': [g.get('tipoff') for g in prior]}
    return {'recent_minutes': card.get('recent_minutes'), 'prior_minutes': card.get('projected_minutes'),
            'recent_games': card.get('recent_games', 0), 'prior_games': None,
            'basis': 'Cached recent minutes vs projected minutes prior'}


def role_context(card, slates, feeds, now, names=None):
    names = names or {}
    team = feeds.get(card.get('team'), {})
    depth, injuries = team.get('depth') or {}, team.get('injuries') or {}
    context = unknown()
    context['source'] = {k: v.get('source') for k, v in [('depth', depth), ('injuries', injuries)]}
    context['fetched_at'] = {k: v.get('fetched_at') for k, v in [('depth', depth), ('injuries', injuries)]}
    chart, reports = depth.get('data'), injuries.get('data')
    if chart:
        context['positions'] = [{'position': pos, 'rank': row['rank']} for pos, rows in chart.items()
                                for row in rows if row['id'] == card['id']]
    if not context['positions']:
        context['reason'] = 'Athlete absent from available depth chart' if chart else 'Depth chart unavailable'
        return context
    if reports is None:
        context['reason'] = 'Injury feed unavailable'
        return context
    by_id = {p['id']: p for p in reports}
    minutes = context['minutes_evidence'] = minutes_evidence(card)
    recent, prior = minutes['recent_minutes'], minutes['prior_minutes']
    high_minutes = (minutes['recent_games'] >= 2 and all(isinstance(v, (int, float)) and math.isfinite(v)
                    for v in (recent, prior)) and prior > 0 and recent >= max(20, prior+5))
    for slate in slates:
        if card.get('team') not in slate['games']:
            continue
        day = _date(slate['date'])
        ahead = []
        for position in context['positions']:
            for row in chart[position['position']]:
                if row['rank'] >= position['rank']:
                    continue
                report = by_id.get(row['id'])
                status, report_day = injury_on(report, day, now.astimezone(ET).date()) if report else ('unlisted', None)
                ahead.append({'id': row['id'], 'name': (report or {}).get('name') or names.get(row['id']) or f"Player #{row['id']}",
                    'short_name': (report or {}).get('short_name'), 'position': position['position'], 'rank': row['rank'],
                    'directly_ahead': row['rank'] == position['rank']-1, 'status': status,
                    'reported_status': (report or {}).get('status'), 'report_game_date': report_day,
                    'reported_at': (report or {}).get('reported_at'), 'short_comment': (report or {}).get('short_comment'),
                    'return_date': (report or {}).get('return_date')})
        direct = [p for p in ahead if p['directly_ahead']]
        status = ('opening' if any(p['status'] == 'out' for p in direct) else
                  'role_dependent' if high_minutes and any(p['status'] in {'questionable', 'day_to_day', 'may_return', 'probable'} for p in direct) else
                  'unknown' if any(p['status'] == 'unknown' for p in direct) else 'stable')
        context['games'].append({'date': slate['date'], 'event_id': slate['games'][card['team']].get('event_id'),
                                 'game_state': slate['games'][card['team']].get('state'),
                                 'status': status, 'ahead': ahead})
    # Summary describes the next game only. Future dates retain independent evidence.
    next_game = next((g for g in context['games'] if g['date'] >= now.astimezone(ET).date().isoformat()
                      and g['game_state'] != 'post'), None)
    context['game_date'] = next_game['date'] if next_game else None
    context['status'] = next_game['status'] if next_game else 'unknown'
    context['reason'] = None if context['status'] != 'unknown' else 'Game-date role evidence unavailable'
    return context


def cards_in(result):
    cards = result['available']+result['roster_review']
    for surface in ('market', 'pickup_assessment', 'future_watch'):
        for row in (result.get(surface) or {}).get('candidates', []):
            cards += (row.get('adds') or [row['add']])+(row.get('drops') or [row['drop']])
    return cards


def annotate(store, account, result, slates, now, *, client=None, scoring=None):
    """Called after every numerical assessment; cards are never forecast inputs."""
    cards = cards_in(result)
    teams = {p['team'] for p in cards if p.get('team') and any(p['team'] in s['games'] for s in slates)}
    feeds = refresh(store, account['season'], teams, now, client=client)
    names = {p['id']: p['name'] for p in cards}
    for card in cards:
        card['role_context'] = role_context(card, slates, feeds, now, names)
    for row in (result.get('future_watch') or {}).get('candidates', []):
        for card in [row['add'], row['drop']]:
            card['role_context'] = role_context(card, slates[1:], feeds, now, names)
    freeze(store, account, result, slates, now, scoring=scoring)


def _compact_row(row):
    def player(card):
        return {key: card[key] for key in ('id', 'name', 'team', 'role_context',
                                             'rest_risk', 'injury_opening') if key in card}

    fields = ('kind', 'tier', 'gain', 'matchup_gain', 'after_matchup_gain', 'ppg_change',
              'added_starts', 'lost_starts', 'displaced_points', 'acquisitions',
              'depth_value', 'depth_change', 'days', 'assessment')
    compact = {key: row[key] for key in fields if key in row}
    for key in ('add', 'drop'):
        if key in row:
            compact[key] = player(row[key])
        if key+'s' in row:
            compact[key+'s'] = [player(card) for card in row[key+'s']]
    return compact


def freeze(store, account, result, slates, now, *, scoring=None):
    """Append changed compact evidence for later player/event outcome joins.

    Legacy payloads remain untouched. Capture time is not content; compare decoded
    records so serialization order cannot turn unchanged evidence into new rows.
    """
    init(store)
    with store.db:
        for surface in ('market', 'pickup_assessment', 'future_watch'):
            block = result.get(surface) or {}
            for row in block.get('candidates', []):
                adds, drops = row.get('adds') or [row['add']], row.get('drops') or [row['drop']]
                row_key = json.dumps([sorted(p['id'] for p in adds), sorted(p['id'] for p in drops)])
                teams = {p.get('team') for p in adds+drops}
                games = [{'date': slate['date'], 'games': {
                    str(team): {key: game[key] for key in ('event_id', 'state') if key in game}
                    for team, game in slate['games'].items() if team in teams}}
                    for slate in slates]
                frozen = {'storage_version': STORAGE_VERSION, 'version': VERSION,
                          'forecast_version': block.get('version'), 'row': _compact_row(row),
                          'slates': games, 'evidence_only': True, 'scoring': scoring}
                latest = store.db.execute(
                    'SELECT payload FROM pickup_role_rows WHERE account_id=? AND season=? '
                    'AND surface=? AND row_key=? ORDER BY captured_at DESC LIMIT 1',
                    (account['id'], account['season'], surface, row_key)).fetchone()
                if latest:
                    previous = json.loads(latest[0])
                    previous.pop('captured_at', None)
                    if previous == frozen:
                        continue
                frozen['captured_at'] = now.isoformat()
                store.db.execute('INSERT OR IGNORE INTO pickup_role_rows VALUES(?,?,?,?,?,?)',
                    (account['id'], account['season'], now.isoformat(), surface, row_key,
                     json.dumps(frozen, separators=(',', ':'))))
