"""nba-moves-v1: Kevin Porter Jr.'s Orlando signing (2026-11-25) must page us while he is a free agent here."""
import json
import sqlite3
from datetime import datetime, timedelta, timezone

from courtside import nba_moves, out_starter

WED = datetime(2026, 11, 25, 19, 0, tzinfo=timezone.utc)       # 11:00 PT, 23 minutes after ESPN's item.
NEWS_AT = datetime(2026, 11, 25, 18, 37, 59, tzinfo=timezone.utc)
KPJ, OURS, RIVAL = 4397140, 3, 7


class Store:
    def __init__(self):
        self.db = sqlite3.connect(':memory:')
        self.db.execute('CREATE TABLE accounts(id TEXT, season INTEGER)')
        self.db.execute("INSERT INTO accounts VALUES('acct', 2027)")
        self.db.execute('CREATE TABLE free_agent_snapshots(account_id TEXT, season INTEGER, captured_at TEXT,'
                        ' payload TEXT)')
        self.prefs = {'radar:acct:2027': {'our_team': OURS},
                      'workbench:acct:2027': {'teams': [{'id': OURS, 'name': 'Us'}, {'id': RIVAL, 'name': 'Team 7'}],
                                              'players': [{'id': 1, 'team_id': OURS}, {'id': 2, 'team_id': RIVAL}]}}

    def pool(self, at, cards):
        self.db.execute('INSERT INTO free_agent_snapshots VALUES(?,?,?,?)',
                        ('acct', 2027, at.isoformat(), json.dumps({'pool': cards})))

    def get_preference(self, key, default=None):
        return self.prefs.get(key, default)

    def set_preference(self, key, value):
        self.prefs[key] = value


def player(pid, name, team, news=None, owned=30.0):
    return {'id': pid, 'fullName': name, 'proTeamId': team, 'ownership': {'percentOwned': owned},
            **({'lastNewsDate': int(news.timestamp() * 1000)} if news else {})}


def item(nid, at, headline):
    return {'id': nid, 'published': at.strftime('%Y-%m-%dT%H:%M:%SZ'), 'headline': headline, 'story': ''}


def test_kpj_signing_pages_once_as_a_free_agent_and_the_team_flip_joins_it(monkeypatch):
    store = Store()
    store.pool(WED, [{'id': KPJ, 'status': 'FREEAGENT'}])
    sent = []
    monkeypatch.setattr(out_starter, 'push', lambda title, body, **kw: sent.append((title, body, kw)) or True)
    old = WED - timedelta(days=10)
    players = [player(KPJ, 'Kevin Porter Jr.', 0, old), player(1, 'Ours', 5, old), player(9, 'Nobody', 4, None, 0.1)]
    news = {KPJ: [item(1, NEWS_AT, 'Porter is signing a two-year contract with the Magic, Shams Charania reports.'),
                  item(2, NEWS_AT - timedelta(days=37), 'Porter was waived by the Bucks on Monday.')]}

    def read_news(url):
        return {'feed': news.get(int(url.rsplit('=', 1)[1]), [])}

    run = lambda now: nba_moves.run(store, now, read_players=lambda url: players, read_news=read_news)
    assert run(WED - timedelta(hours=2))['push'] == 'backfill'       # Seeds marks; old news is outside 72 h.
    players[0] = player(KPJ, 'Kevin Porter Jr.', 0, NEWS_AT, 31.7)     # ESPN posts the item; still no NBA team.
    result = run(WED)
    assert result['push'] == 'sent' and result['news_reads'] == 1
    title, body, kw = sent[-1]
    assert title == 'Courtside: NBA move' and kw['priority'] == 'high'
    assert body.startswith('Kevin Porter Jr. (no team) signing · free agent here, 32% owned: Porter is signing')

    # Thursday ESPN attaches Orlando: the same move, now with its team, and no second page.
    players[0] = player(KPJ, 'Kevin Porter Jr.', 19, NEWS_AT, 38.1)
    assert run(WED + timedelta(hours=26)).get('push') is None
    rows = nba_moves.build(store, WED + timedelta(hours=26))['rows']
    assert [(r['name'], r['kind'], r['to_team']) for r in rows] == [('Kevin Porter Jr.', 'signed', 19)]
    assert len(sent) == 1


def test_a_rival_trade_pages_and_injury_news_does_not(monkeypatch):
    store = Store()
    sent = []
    monkeypatch.setattr(out_starter, 'push', lambda title, body, **kw: sent.append(body) or True)
    start = WED - timedelta(days=1)
    players = [player(2, 'Rival Guy', 5, start - timedelta(days=5), 60.0), player(1, 'Our Guy', 6, start, 80.0)]
    feeds = {2: [item(5, WED, 'Rival Guy was traded to the Hawks on Wednesday.')],
             1: [item(6, WED, 'Our Guy (ankle) is questionable for Thursday.')]}
    run = lambda now: nba_moves.run(store, now, read_players=lambda url: players,
                                    read_news=lambda url: {'feed': feeds[int(url.rsplit('=', 1)[1])]})
    run(start)
    players[:] = [player(2, 'Rival Guy', 1, WED, 60.0), player(1, 'Our Guy', 6, WED, 80.0)]
    assert run(WED + timedelta(minutes=30))['push'] == 'sent'
    assert sent == ['Rival Guy (CLE → ATL) traded · on Team 7, 60% owned: Rival Guy was traded to the Hawks on '
                    'Wednesday.']


def test_the_news_cap_retries_unread_players_next_run(monkeypatch):
    store = Store()
    monkeypatch.setattr(nba_moves, 'PER_RUN', 1)
    monkeypatch.setattr(out_starter, 'push', lambda *a, **kw: True)
    players = [player(10 + i, f'P{i}', 3, WED - timedelta(hours=1), 50.0 - i) for i in range(3)]
    reads = []
    read = lambda url: reads.append(int(url.rsplit('=', 1)[1])) or {'feed': []}
    for k in range(3):
        nba_moves.run(store, WED + timedelta(minutes=k), read_players=lambda url: players, read_news=read)
    assert reads == [10, 11, 12]
    assert store.prefs[nba_moves.STATE_KEY]['backfill'] is False


def test_kinds():
    assert nba_moves.kind('Porter is signing a two-year contract with the Magic') == 'signed'
    assert nba_moves.kind('Smith signs a two-year deal to remain with Utah') == 'signed'
    assert nba_moves.kind('Brown was dealt to Phoenix') == 'traded'
    assert nba_moves.kind('Jones was waived by Chicago on Monday') == 'waived'
    assert nba_moves.kind('Detroit recalled Duren from the G League') == 'g_league'
    assert nba_moves.kind('Porter throws down big dunk vs. Cleveland') is None
    assert nba_moves.kind('Green (ankle) out Wednesday') is None
