"""nba-moves-v1: every NBA signing, waiver, trade and G League move that touches this league, as ESPN reports it.

Owner, 2026-11-26, after Kevin Porter Jr. signed with Orlando and two rivals added him before we knew: "I MUST be
able to see that Orlando move. Think about it as I don't follow the NBA I can't even make corrections for moves I
never knew about". ESPN's fantasy news had "Porter is signing a two-year contract with the Magic" at 10:37 PT
Wednesday; the league's free-agent pool still listed him without a team until Thursday 12:54.

Two token-free reads through the shared gateway (ESPN's public bucket, no cookies):

- ESPN's season player list (`view=players_wl`, about 640 KB, every player's NBA team and last-news time), cached
  ten minutes. A changed NBA team is a move by itself.
- One player's fantasy news (`news/players?playerId=`) only when his last-news time moved and he matters here: on a
  roster in this league, 3%+ owned across ESPN, or his NBA team changed. At most PER_RUN a run and PER_DAY a day.

A news item is a move when its headline names a transaction (MOVE). Each move is stored once (`nba_moves`) with the
team it came from and goes to, who has him in this league (ours, a rival by name, free agent, waivers) and ESPN
ownership. A move that touches this league (ours, a rival's, or a free agent 3%+ owned) pushes once: names, teams,
whose he is and ESPN's headline, never model values. Display only: no planner, autopilot, forecast, gate, trade or
publish path reads it. League's "NBA moves" card, `courtside moves`, `/api/field` `nba_moves`.
"""
import json
import re
from datetime import datetime, timedelta, timezone

VERSION = 'nba-moves-v1'
PLAYERS_URL = ('https://lm-api-reads.fantasy.espn.com/apis/v3/games/fba/seasons/{season}/players'
               '?scoringPeriodId=0&view=players_wl')
PLAYERS_FILTER = {'filterActive': None}   # Without it ESPN returns 50 players.
NEWS_URL = 'https://site.api.espn.com/apis/fantasy/v2/games/fba/news/players?limit=10&playerId={pid}'
LIST_TTL = 600
OWNED = 3.0                 # ESPN-wide percent owned that makes a free agent's move worth a page.
PER_RUN, PER_DAY = 30, 200  # News reads.
FIRST_RUN = timedelta(hours=72)   # The first run backfills this much news without pushing it.
MERGE = timedelta(days=3)   # A team change within this long of a news move is the same move.
SHOW = timedelta(days=7)
SHOW_OWNED = 1.0           # Below this ESPN-wide ownership a move outside this league is saved, not shown.
SENT_KEY = 'nba_moves_push'
STATE_KEY = 'nba_moves_state'
KINDS = (('traded', r'\btrad(?:e|ed|es|ing)\b|\bacquir(?:e|ed|es|ing)\b|\bdealt to\b'),
         ('claimed', r'\bclaim(?:s|ed)?\b off waivers|\bclaimed\b'),
         ('waived', r'\bwaiv(?:e|ed|es|ing)\b|\breleas(?:e|ed|es|ing)\b|\bbought out\b|\bbuyout\b'),
         ('signed', r'\bsign(?:s|ed|ing)?\b|\bagree(?:s|d)? to\b|\btwo-way\b|\b10-day\b|\bconvert(?:s|ed)?\b'),
         ('g_league', r'\bG League\b|\bassign(?:s|ed)?\b|\brecall(?:s|ed)?\b'))
MOVE = [(kind, re.compile(rx, re.I)) for kind, rx in KINDS]


def init(db):
    db.execute('CREATE TABLE IF NOT EXISTS nba_player_marks (player_id INTEGER PRIMARY KEY, name TEXT,'
               ' pro_team INTEGER, last_news INTEGER, owned REAL, seen_at TEXT NOT NULL)')
    db.execute('CREATE TABLE IF NOT EXISTS nba_moves (move_id TEXT PRIMARY KEY, player_id INTEGER NOT NULL,'
               ' name TEXT, kind TEXT NOT NULL, from_team INTEGER, to_team INTEGER, headline TEXT, story TEXT,'
               ' published TEXT NOT NULL, seen_at TEXT NOT NULL, source TEXT NOT NULL)')


def kind(headline):
    """The transaction a headline names, or None (injury, box score and role news are not moves)."""
    for name, rx in MOVE:
        if rx.search(headline or ''):
            return name
    return None


def fetch_players(season, *, read=None):
    from espn.reads import gateway
    from espn.espn_client import USER_AGENT
    if read:
        return read(PLAYERS_URL.format(season=season))
    return gateway().get(PLAYERS_URL.format(season=season), host='public', endpoint='players-wl', ttl=LIST_TTL,
                         headers={'User-Agent': USER_AGENT, 'Accept': 'application/json',
                                  'X-Fantasy-Filter': json.dumps(PLAYERS_FILTER)})


def fetch_news(pid, *, read=None):
    from espn.reads import public_json
    url = NEWS_URL.format(pid=int(pid))
    return read(url) if read else public_json(url, endpoint='player-news')


def _ms(value):
    return value if type(value) is int and value > 0 else None


def _at(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc)


def league_owners(store, account):
    """{player id: (fantasy team id, team name)} from the workbench rosters, our team id, and the newest saved pool's
    {player id: status} (FREEAGENT or WAIVERS)."""
    from . import radar as radar_module
    bench = store.get_preference(f"workbench:{account['id']}:{account['season']}", {}) or {}
    names = {t['id']: t.get('name') for t in bench.get('teams') or [] if isinstance(t, dict)}
    owners = {p['id']: (p.get('team_id'), names.get(p.get('team_id'))) for p in bench.get('players') or []
              if isinstance(p, dict) and type(p.get('id')) is int and p.get('team_id') is not None}
    radar = store.get_preference(radar_module.key(account), {}) or {}
    row = store.db.execute('SELECT payload FROM free_agent_snapshots WHERE account_id=? AND season=? '
                           'ORDER BY captured_at DESC LIMIT 1', (account['id'], account['season'])).fetchone()
    pool = {c['id']: c.get('status') for c in (json.loads(row[0]).get('pool') or [])} if row else {}
    return owners, radar.get('our_team'), pool


def here(pid, owners, ours, pool):
    """Who has him in this league: ('ours'|'rival'|'free_agent'|'waivers'|'unknown', team name or None)."""
    if pid in owners:
        team_id, name = owners[pid]
        return ('ours' if team_id == ours else 'rival'), name
    status = pool.get(pid)
    return {'FREEAGENT': ('free_agent', None), 'WAIVERS': ('waivers', None)}.get(status, ('unknown', None))


def collect(store, account, now, *, read_players=None, read_news=None):
    """One poll: update marks, record new moves. Returns {'moves': [new rows], 'news_reads': n, 'first': bool}."""
    from espn.espn_client import EspnError
    db = store.db
    init(db)
    players = fetch_players(account['season'], read=read_players)
    if not isinstance(players, list):
        raise ValueError('ESPN player list: expected a list')
    marks = {r[0]: {'team': r[1], 'news': r[2]} for r in
             db.execute('SELECT player_id,pro_team,last_news FROM nba_player_marks')}
    owners, ours, pool = league_owners(store, account)
    state = store.get_preference(STATE_KEY, {}) or {}
    # Backfill: the first runs read the last FIRST_RUN of news without paging, until one run reads its whole queue.
    first = bool(state.get('backfill', True)) if marks else True
    day = now.date().isoformat()
    used = state.get('reads', 0) if state.get('day') == day else 0
    queue, new, rows = [], [], []
    for p in players:
        pid = p.get('id') if isinstance(p, dict) else None
        if type(pid) is not int:
            continue
        team, news = p.get('proTeamId'), _ms(p.get('lastNewsDate'))
        owned = (p.get('ownership') or {}).get('percentOwned')
        owned = owned if isinstance(owned, (int, float)) else None
        rows.append((pid, p.get('fullName'), team, news, owned, now.isoformat()))
        old = marks.get(pid)
        moved = old is not None and type(team) is int and type(old['team']) is int and team != old['team']
        if moved:
            new.append({'move_id': f'team:{pid}:{old["team"]}:{team}', 'player_id': pid, 'name': p.get('fullName'),
                        'kind': 'team', 'from_team': old['team'], 'to_team': team, 'headline': None, 'story': None,
                        'published': now.isoformat(), 'source': 'team'})
        matters = pid in owners or (owned or 0) >= OWNED or moved
        seen = (old or {}).get('news')
        fresh = news is not None and (news > seen if seen else _at(news) >= now - FIRST_RUN)
        if fresh and matters:   # League players first, then by ESPN ownership.
            queue.append((pid not in owners and not moved, -(owned or 0), pid, team, (old or {}).get('team'), seen))
    reads, unread = 0, set()
    for _, _, pid, team, before, seen in sorted(queue):
        if reads >= PER_RUN or used + reads >= PER_DAY:
            unread.add(pid)   # Keeps its old last-news mark, so the next run reads it.
            continue
        reads += 1
        try:
            feed = (fetch_news(pid, read=read_news) or {}).get('feed') or []
        except (EspnError, OSError, ValueError):   # One player's news failing never stops the others.
            continue
        name = next((r[1] for r in rows if r[0] == pid), None)
        floor = _at(seen) if seen else now - FIRST_RUN
        for item in feed:
            try:
                published = datetime.fromisoformat(item['published'].replace('Z', '+00:00'))
            except (KeyError, TypeError, ValueError, AttributeError):
                continue
            label = kind(item.get('headline'))
            if published <= floor or label is None:
                continue
            new.append({'move_id': f"news:{item.get('id')}", 'player_id': pid, 'name': name, 'kind': label,
                        'from_team': before if before != team else None, 'to_team': team,
                        'headline': item.get('headline'), 'story': item.get('story'),
                        'published': published.isoformat(), 'source': 'news'})
    rows = [(pid, name, team, (marks.get(pid) or {}).get('news') if pid in unread else news, owned, at)
            for pid, name, team, news, owned, at in rows]
    with db:
        db.executemany('INSERT INTO nba_player_marks VALUES (?,?,?,?,?,?) ON CONFLICT(player_id) DO UPDATE SET '
                       'name=excluded.name, pro_team=excluded.pro_team, last_news=excluded.last_news, '
                       'owned=excluded.owned, seen_at=excluded.seen_at', rows)
        kept = []
        for m in sorted(new, key=lambda m: m['source'] != 'news'):   # News first: a team flip then joins it.
            if m['source'] == 'news' and m['from_team'] is None:
                m['from_team'] = next((t['from_team'] for t in new if t['source'] == 'team'
                                       and t['player_id'] == m['player_id']), None)
            if m['source'] == 'team' and db.execute(
                    "SELECT 1 FROM nba_moves WHERE player_id=? AND source='news' AND published>=?",
                    (m['player_id'], (now - MERGE).isoformat())).fetchone():
                db.execute("UPDATE nba_moves SET to_team=?, from_team=coalesce(from_team, ?) WHERE player_id=? AND "
                           "source='news' AND published>=?", (m['to_team'], m['from_team'], m['player_id'],
                                                               (now - MERGE).isoformat()))
                continue
            cur = db.execute('INSERT OR IGNORE INTO nba_moves VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                             (m['move_id'], m['player_id'], m['name'], m['kind'], m['from_team'], m['to_team'],
                              m['headline'], m['story'], m['published'], now.isoformat(), m['source']))
            if cur.rowcount:
                kept.append(m)
    store.set_preference(STATE_KEY, {'day': day, 'reads': used + reads, 'polled_at': now.isoformat(),
                                     'backfill': first and bool(unread)})
    return {'moves': kept, 'news_reads': reads, 'first': first}


def build(store, now, account=None):
    """Moves seen in the last SHOW, newest first, each with who has him here and ESPN ownership."""
    from .field import _account
    db = store.db
    account = account or _account(db)
    if not account:
        return {'version': VERSION, 'status': 'no_account', 'rows': []}
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nba_moves'").fetchone():
        return {'version': VERSION, 'status': 'not_polled', 'polled_at': None, 'rows': []}
    owners, ours, pool = league_owners(store, account)
    owned = dict(db.execute('SELECT player_id,owned FROM nba_player_marks').fetchall())
    rows = []
    for r in db.execute('SELECT move_id,player_id,name,kind,from_team,to_team,headline,story,published,seen_at,'
                        'source FROM nba_moves WHERE published>=? ORDER BY published DESC',
                        ((now - SHOW).isoformat(),)):
        m = dict(zip(('move_id', 'player_id', 'name', 'kind', 'from_team', 'to_team', 'headline', 'story',
                      'published', 'seen_at', 'source'), r))
        where, team = here(m['player_id'], owners, ours, pool)
        m.update({'here': where, 'fantasy_team': team, 'owned': owned.get(m['player_id']),
                  'matters': matters(where, owned.get(m['player_id']), m['kind'])})
        if m['matters'] or (m['owned'] or 0) >= SHOW_OWNED:   # Two-way and camp signings stay saved, not shown.
            rows.append(m)
    polled = (store.get_preference(STATE_KEY, {}) or {}).get('polled_at')
    return {'version': VERSION, 'status': 'ok' if polled else 'not_polled', 'polled_at': polled, 'rows': rows,
            'basis': f"ESPN's fantasy news and NBA team on its season player list, read every 30 minutes; a page when "
                     f"a move touches this league (ours, a rival's, or a free agent {OWNED:.0f}%+ owned). "
                     'Display only.'}


def matters(where, owned, kind_):
    """A move worth a page: our player or a rival's (G League moves too), or a free agent OWNED%+ owned."""
    if where in ('ours', 'rival'):
        return True
    return where in ('free_agent', 'waivers') and kind_ != 'g_league' and (owned or 0) >= OWNED


WORDS = {'signed': 'signing', 'waived': 'waived', 'traded': 'traded', 'claimed': 'claimed', 'g_league': 'G League',
         'team': 'new team'}


def describe(row):
    """'Kevin Porter Jr. (ORL) signing · free agent here, 31% owned: Porter is signing ...'."""
    from .limbo_events import TEAMS
    to = TEAMS.get(row.get('to_team'), ('no team',))[0] if row.get('to_team') else 'no team'
    frm = TEAMS.get(row.get('from_team'), (None,))[0] if row.get('from_team') else None
    who = {'ours': 'ours', 'rival': f"on {row.get('fantasy_team') or 'a rival'}", 'free_agent': 'free agent here',
           'waivers': 'on waivers here'}.get(row['here'], 'not in the pool')
    owned = f", {row['owned']:.0f}% owned" if isinstance(row.get('owned'), (int, float)) else ''
    teams = f"{frm} → {to}" if frm else to
    line = f"{row['name']} ({teams}) {WORDS.get(row['kind'], row['kind'])} · {who}{owned}"
    return line + (f": {row['headline']}" if row.get('headline') else '')


def run(store, now=None, *, read_players=None, read_news=None, opener=None):
    """Collect, then push every new move that matters here once. Backfill runs record without pushing."""
    from . import out_starter
    from .field import _account
    now = now or datetime.now(timezone.utc)
    account = _account(store.db)
    if not account:
        return {'version': VERSION, 'status': 'no_account'}
    got = collect(store, account, now, read_players=read_players, read_news=read_news)
    view = build(store, now, account)
    sent = store.get_preference(SENT_KEY, {}) or {}
    due = [r for r in view['rows'] if r['matters'] and r['move_id'] not in sent]
    result = {'version': VERSION, 'new': [m['name'] for m in got['moves']], 'news_reads': got['news_reads']}
    if got['first']:
        store.set_preference(SENT_KEY, {**sent, **{r['move_id']: now.isoformat() for r in view['rows']}})
        return {**result, 'push': 'backfill'}
    if not due:
        return result
    title = 'Courtside: NBA move' + ('s' if len(due) > 1 else '')
    body = '\n'.join(describe(r) for r in due[:6]) + (f'\n+{len(due) - 6} more in League' if len(due) > 6 else '')
    pushed = out_starter.push(title, body, priority='high' if any(r['here'] == 'ours' or r['kind'] == 'signed'
                                                                 for r in due) else 'default',
                              **({'opener': opener} if opener else {}))
    if not pushed:
        return {**result, 'push': 'failed'}
    cutoff = (now - timedelta(days=30)).isoformat()
    kept = {k: v for k, v in sent.items() if v >= cutoff}
    store.set_preference(SENT_KEY, {**kept, **{r['move_id']: now.isoformat() for r in due}})
    return {**result, 'push': 'sent', 'pushed': [r['name'] for r in due]}


def text(view):
    if view.get('status') not in ('ok', 'not_polled'):
        return f"{VERSION} · {view.get('status')}"
    lines = [f"{VERSION} · NBA moves in 7 days, newest first (polled {view.get('polled_at') or 'never'})"]
    for r in view['rows']:
        mark = '!' if r['matters'] else ' '
        lines.append(f"{mark} {r['published'][:16].replace('T', ' ')}Z  {describe(r)}")
    if len(lines) == 1:
        lines.append('  none')
    return '\n'.join(lines)
