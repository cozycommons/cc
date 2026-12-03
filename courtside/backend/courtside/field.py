"""field-v1: the league at a glance, the way ESPN's app shows trending, top free agents and the transaction feed
(owner, 2026-11-21: "We also want to really understand the field better including our opponents ... seeing trending
and suggested and the feed of who dropped what and FP FA scores"). Display only: no decision path reads it.

Every number is a saved local read: the newest free-agent snapshot (ownership and its change), settled box lines
(fantasy points per played game, last five within 15 days), league activity (who added and dropped whom, and what
each player scored since), the workbench rosters and Radar's manager profiles, and the season forecast's pairings
for next week's opponent.
"""
import json
from datetime import datetime, timedelta, timezone

VERSION = 'field-v1'
TRENDING = 8
LEADERS = 12
FEED = 25
FORM_MIN = 3        # Played games in the last 15 days before a last-five figure is shown.
HOT = 6.0           # Last five vs ESPN's projection, per game: gap-board-v1's threshold.


def _account(db):
    rows = db.execute('SELECT id,season FROM accounts').fetchall()
    return {'id': rows[0][0], 'season': rows[0][1]} if len(rows) == 1 else None


def _pool(db, account):
    """The newest saved free-agent pool and its capture time (ownership and its daily change)."""
    row = db.execute('SELECT captured_at,payload FROM free_agent_snapshots WHERE account_id=? AND season=? '
                     'ORDER BY captured_at DESC LIMIT 1', (account['id'], account['season'])).fetchone()
    return (row[0], json.loads(row[1]).get('pool') or []) if row else (None, [])


def _form(games):
    """{player id: (last-five mean, games)} from settled (tip, points) rows, newest five within the window."""
    out = {}
    for pid, rows in games.items():
        last = sorted(rows)[-5:]
        out[pid] = (round(sum(p for _, p in last) / len(last), 1), len(last))
    return out


def player_row(card, form, minutes=None):
    ppg, n = form.get(card['id'], (None, 0))
    return {'id': card['id'], 'name': card.get('name'), 'status': card.get('status'),
            'injury': card.get('injury'), 'owned': card.get('percent_owned'), 'change': card.get('percent_change'),
            'last5': ppg if n >= FORM_MIN else None, 'games': n, 'minutes': minutes,
            'team': card.get('team', card.get('proTeamId')),
            'games_next_week': ((card.get('schedule_context') or {}).get('next_week') or {}).get('games'),
            'games_left': ((card.get('schedule_context') or {}).get('this_week') or {}).get(
                'games', card.get('games_remaining_matchup'))}


def trending(pool, form, minutes):
    """ESPN's trending lists on our saved pool: biggest daily ownership gains and losses."""
    moving = [c for c in pool if isinstance(c.get('percent_change'), (int, float))]
    up = sorted((c for c in moving if c['percent_change'] > 0), key=lambda c: -c['percent_change'])[:TRENDING]
    down = sorted((c for c in moving if c['percent_change'] < 0), key=lambda c: c['percent_change'])[:TRENDING // 2]
    return {'up': [player_row(c, form, minutes.get(c['id'])) for c in up],
            'down': [player_row(c, form, minutes.get(c['id'])) for c in down]}


def leaders(pool, form, minutes, claims=(), dropped=(), fraud=None, values=None):
    """Healthy free agents and waiver players by saved corrected value, with their last five beside it; fraud watch's flags
    (a fragile stretch: borrowed minutes, garbage time, shooting luck) beside them, as autopilot's add rule reads them."""
    rows = [player_row(c, form, minutes.get(c['id'])) for c in pool
            if c.get('injury') not in ('OUT', 'INJURY_RESERVE', 'SUSPENSION')]
    rows = [r for r in rows if r['last5'] is not None]
    values = values or {}
    rows.sort(key=lambda r: (values.get(str(r['id'])) is None, -(values.get(str(r['id'])) or 0), -r['last5']))
    fraud = fraud or {}
    return [{**r, 'autopilot': values.get(str(r['id'])), 'claim': r['id'] in claims, 'dropped_by_us': r['id'] in dropped,
             'fragile': (fraud.get(r['id']) or {}).get('fragility'),
             'flags': (fraud.get(r['id']) or {}).get('flags') or []} for r in rows[:LEADERS]]


def feed(events, games, teams, now, limit=FEED):
    """The newest moves, each player with the fantasy points he has scored since (played games only)."""
    out = []
    for event in events:
        moves = [a for a in event.get('actions') or () if a.get('kind') in ('ADD', 'WAIVER ADD', 'DROP', 'TRADE')]
        if not moves or event.get('lineup_only'):
            continue
        at = datetime.fromtimestamp(event['date'] / 1000, timezone.utc)
        team = moves[0].get('team_id')

        def since(pid):
            scored = [p for tip, p in games.get(pid, ()) if tip > at]
            return {'points': round(sum(scored)), 'games': len(scored)}
        out.append({'at': at.isoformat(), 'team_id': team, 'manager': (teams.get(team) or {}).get('manager_first'),
                    'team': (teams.get(team) or {}).get('name') or moves[0].get('team'),
                    'moves': [{'kind': a['kind'], 'id': a.get('player_id'), 'name': a.get('player'),
                               **since(a.get('player_id'))} for a in moves]})
        if len(out) == limit:
            break
    return out


def opponent(team_id, label, bench, form, events, games, teams, managers, now):
    """One opponent: manager style, roster players running hot or cold against ESPN, and his last moves."""
    team = next((t for t in (bench or {}).get('teams') or [] if t['id'] == team_id), None)
    if not team:
        return None
    from .gap_board import espn_projection
    roster = []
    for p in (bench or {}).get('players') or []:
        if p.get('team_id') != team_id:
            continue
        ppg, n = form.get(p['id'], (None, 0))
        espn = espn_projection(p)
        gap = round(ppg - espn, 1) if n >= FORM_MIN and isinstance(espn, (int, float)) else None
        roster.append({'id': p['id'], 'name': p['name'], 'injury': p.get('injury'), 'espn': espn,
                       'last5': ppg if n >= FORM_MIN else None, 'games': n, 'gap': gap,
                       'read': 'hot' if gap is not None and gap >= HOT else 'cold' if gap is not None and gap <= -HOT
                       else None})
    roster.sort(key=lambda r: -(r['last5'] or 0))
    style = next((m for m in managers if m.get('id') == team_id), {})
    return {'label': label, 'team_id': team_id, 'team': team.get('name'),
            'manager': (teams.get(team_id) or {}).get('manager_first'),
            'style': style.get('style'), 'adds_per_week': style.get('adds_per_week'),
            'roster': roster, 'moves': [e for e in feed(events, games, teams, now, limit=200) if e['team_id'] == team_id][:4]}


def next_opponent(db, account, ours):
    """Next matchup's opponent from the newest season capture's pairings ({week: [[i, j]]} over its team list)."""
    row = db.execute('SELECT matchup_id,payload FROM season_replays WHERE account_id=? AND season=? '
                     'ORDER BY rowid DESC LIMIT 1', (account['id'], account['season'])).fetchone()
    if not row:
        return None
    payload = json.loads(row[1])
    ids = [t.get('id') for t in payload.get('teams') or []]
    for a, b in (payload.get('pairings') or {}).get(str(row[0] + 1)) or []:
        pair = (ids[a], ids[b]) if a < len(ids) and b < len(ids) else ()
        if ours in pair:
            return pair[1] if pair[0] == ours else pair[0]
    return None


def report(store, now=None):
    from . import radar as radar_module
    from .fraud_watch import league_scoring
    from .autopilot import fraud_read
    from .market_heat import settled_games
    from .sanity import our_drops
    now = now or datetime.now(timezone.utc)
    db = store.db
    account = _account(db)
    if not account:
        return {'version': VERSION, 'error': 'One connected account is required.'}
    radar = store.get_preference(radar_module.key(account), {}) or {}
    bench = store.get_preference(f"workbench:{account['id']}:{account['season']}", {}) or {}
    scoring = league_scoring(db, account['id'], account['season'])
    events = radar_module.history(store, account)
    oldest = min((datetime.fromtimestamp(e['date'] / 1000, timezone.utc) for e in events[:200]),
                 default=now - timedelta(days=15))
    games = settled_games(db, account, min(oldest, now - timedelta(days=15)), now, now, scoring)
    form = _form({pid: [(t, p) for t, p in rows if t >= now - timedelta(days=15)] for pid, rows in games.items()})
    form = {pid: v for pid, v in form.items() if v[1]}
    captured, pool = _pool(db, account)
    cards = {c['id']: c for c in radar.get('available') or []}
    minutes = {pid: c.get('recent_minutes') for pid, c in cards.items()}
    pool = [{**c, 'schedule_context': cards.get(c['id'], {}).get('schedule_context') or {}} for c in pool]
    basis = radar.get('basis_values') or {}
    values = (basis.get('values') or {}) if basis.get('source') == 'autopilot' else {}
    teams = {t['id']: t for t in radar.get('teams') or []}
    ours = radar.get('our_team')
    claims = {p['id'] for p in (radar.get('claim_watch') or {}).get('players') or []}
    dropped = set(our_drops(store, radar, now, 14)) if ours is not None else set()
    managers = radar.get('managers') or []
    rivals = [(radar.get('opponent_id'), 'This week')]
    try:
        rivals.append((next_opponent(db, account, ours), 'Next week'))
    except (KeyError, TypeError, ValueError):
        pass
    through = (radar.get('add_plan') or {}).get('matchup_through')
    from . import fa_watch
    try:
        watch = fa_watch.build(store, now)
    except (KeyError, TypeError, ValueError) as exc:  # The watch must never blank the rest of the field.
        watch = {'version': fa_watch.VERSION, 'status': 'error', 'reason': type(exc).__name__, 'rows': []}
    from . import nba_moves
    try:
        moves = nba_moves.build(store, now, account)
    except (KeyError, TypeError, ValueError) as exc:  # Same rule: never blank the field.
        moves = {'version': nba_moves.VERSION, 'status': 'error', 'reason': type(exc).__name__, 'rows': []}
    return {'version': VERSION, 'fa_watch': watch, 'nba_moves': moves, 'as_of': now.isoformat(), 'pool_at': captured,
            'radar_as_of': radar.get('as_of'), 'standings': radar.get('standings'),
            'last_day': bool(through and radar.get('date') == through),
            'trending': trending(pool, form, minutes), 'leaders': leaders(pool, form, minutes, claims, dropped, fraud_read(db, now)['players'], values),
            'feed': feed(events, games, teams, now),
            'opponents': [o for tid, label in rivals if tid is not None and tid != ours
                          and (o := opponent(tid, label, bench, form, events, games, teams, managers, now))],
            'basis': 'Fantasy points per played game over the last five within 15 days (3+ games); ownership and its '
                     'daily change from the newest saved free-agent pool; points since a move count games after it. '
                     'Display only.'}


def read_only_report(path=None):
    from contextlib import closing
    from .backtest import read_only_db
    from .games_missed import ReadView

    with closing(read_only_db(path)) as db:
        return report(ReadView(db))


def text(result, *, full=False):
    from .limbo_events import TEAMS

    if result.get('error'):
        return f"Field unavailable · {result['error']}"

    def fp(value):
        return '—' if value is None else f'{value:.1f}'

    def move_line(event):
        team = event.get('team') or event.get('manager') or f"Team {event['team_id']}"
        moves = []
        for move in event['moves']:
            since = f"{move['points']} FP in {move['games']} g" if move['games'] else 'no game yet'
            moves.append(f"{move['kind']} {move['name']} ({since})")
        when = datetime.fromisoformat(event['at']).astimezone().strftime('%a %I:%M %p')
        return f"  {team} · {when} · {' · '.join(moves)}"

    from .fa_watch import text as watch_text
    from .nba_moves import text as moves_text
    lines = [moves_text(result['nba_moves']), ''] if result.get('nba_moves') else []
    lines += [watch_text(result['fa_watch']), ''] if result.get('fa_watch') else []
    size = None if full else 3
    window = 'next week' if result.get('last_day') else 'this week'
    for rival in result['opponents']:
        style = f" · {rival['style']}" if rival['style'] else ''
        rate = f" · {rival['adds_per_week']} adds/wk" if rival['adds_per_week'] is not None else ''
        read = next((f"{p['name']} {p['read']}, last 5 {fp(p['last5'])} FP"
                     for p in rival['roster'] if p['read']), None)
        headline = f"{rival['label']} · {rival['team']}{style}{rate}"
        lines.append(f"{headline} · {read}" if read and not full else headline)
        if not full:
            continue
        for player in [p for p in rival['roster'] if p['last5'] is not None][:5]:
            read = f" · {player['read']}" if player['read'] else ''
            lines.append(f"  {player['name']} · last 5 {fp(player['last5'])} FP · ESPN {fp(player['espn'])} FP{read}")
        lines.extend(move_line(event) for event in rival['moves'])
    lines += ['', 'Top free agents · FP/game']
    for p in result['leaders'][:size]:
        games = p.get('games_next_week' if result.get('last_day') else 'games_left')
        tags = []
        if p['claim']:
            tags.append('worth a claim')
        elif p['status'] == 'WAIVERS':
            tags.append('waivers')
        if p['dropped_by_us']:
            tags.append('we dropped him')
        if p['fragile'] is not None and p['fragile'] >= .6:
            tags.append('fraud watch: fragile (unproven)')
        unit = 'game' if games == 1 else 'games'
        team = TEAMS.get(p['team'])
        club = f' · {team[0]}' if team else ''
        lines.append(f"  {p['name']}{club} · Autopilot {fp(p['autopilot'])} · last 5 {fp(p['last5'])} · "
                     f"{games if games is not None else '—'} {unit} {window}" + ''.join(f' · {tag}' for tag in tags))
    lines += ['', 'Trending · ownership change today']
    for p in (result['trending']['up'] + result['trending']['down'])[:size]:
        owned = f"{p['owned']:.1f}% owned" if p['owned'] is not None else 'ownership unknown'
        lines.append(f"  {p['name']} · {p['change']:+.1f} today · {owned} · last 5 {fp(p['last5'])} FP")
    lines += ['', f'Latest {FEED if full else size} moves · FP since']
    lines.extend(move_line(event) for event in result['feed'][:size])
    return '\n'.join(lines).strip()
