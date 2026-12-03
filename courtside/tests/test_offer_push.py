import sqlite3
from datetime import datetime, timedelta, timezone

from courtside import incoming, offer_push, out_starter

NOW = datetime(2026, 11, 20, 18, 0, tzinfo=timezone.utc)  # 10 AM PT, the day the Bamba offer flipped


class Store:
    def __init__(self):
        self.db = sqlite3.connect(':memory:')
        self.db.execute('CREATE TABLE accounts(id TEXT, season INTEGER)')
        self.db.execute("INSERT INTO accounts VALUES('a', 2027)")
        self.prefs = {}

    def get_preference(self, key, default=None):
        return self.prefs.get(key, default)

    def set_preference(self, key, value):
        self.prefs[key] = value


def offer(verdict, expires=NOW + timedelta(hours=11, minutes=31)):
    return {'id': 'o1', 'partner_team_id': 11, 'verdict': verdict, 'expires_at': expires.timestamp() * 1000,
            'get': [{'name': 'Mo Bamba'}], 'give': [{'name': 'Jalen Suggs'}], 'private_gain': 4.2}


def inbox(store, *offers, at=NOW):
    store.prefs[incoming.key({'id': 'a', 'season': 2027})] = {'checked_at': at.isoformat(),
                                                             'incoming_offers': list(offers)}


def test_an_offer_reaches_the_phone_when_new_when_its_verdict_flips_and_before_it_expires(monkeypatch):
    store = Store()
    monkeypatch.setattr(out_starter, 'load', lambda s: {'teams': [{'id': 11, 'name': 'Team 11'}]})
    sent = []
    push = lambda title, body, **kw: sent.append((title, body)) or True  # noqa: E731
    inbox(store, offer('decline'))
    assert [s['kind'] for s in offer_push.run(store, NOW, push=push)['sent']] == ['new']
    assert offer_push.run(store, NOW + timedelta(minutes=5), push=push)['sent'] == []  # Once each.
    title, body = sent[0]
    assert body == ('Team 11 offers Mo Bamba for Jalen Suggs. Engine: decline. '
                    'Expires Fri 9:31 PM PT. Accept or decline in ESPN.')
    assert '4.2' not in body  # No values leave the Mac.
    later = NOW + timedelta(hours=1)
    inbox(store, offer('accept-worthy'), at=later)
    assert [s['kind'] for s in offer_push.run(store, later, push=push)['sent']] == ['changed']
    assert 'Engine: accept-worthy' in sent[-1][1]
    close = NOW + timedelta(hours=9)
    inbox(store, offer('accept-worthy'), at=close)
    assert [s['kind'] for s in offer_push.run(store, close, push=push)['sent']] == ['expiring']
    assert offer_push.run(store, close + timedelta(minutes=5), push=push)['sent'] == []
    assert len(sent) == 3


def test_a_stale_offer_check_or_a_failed_send_pushes_nothing_and_retries(monkeypatch):
    store = Store()
    monkeypatch.setattr(out_starter, 'load', lambda s: {})
    inbox(store, offer('decline'), at=NOW - timedelta(hours=1))
    assert offer_push.run(store, NOW, push=lambda *a, **k: True)['sent'] == []
    inbox(store, offer('decline'))
    assert offer_push.run(store, NOW, push=lambda *a, **k: False)['sent'][0]['push'] == 'failed'
    retried = offer_push.run(store, NOW, push=lambda *a, **k: True)['sent']
    assert retried == [{'id': 'o1', 'kind': 'new', 'push': 'sent'}]


def test_offers_are_logged_once_per_verdict_and_a_drop_check_says_trade_first():
    # 2026-11-18: Braun for Suggs was pending 68 minutes, then canceled; Suggs went to waivers four days later.
    from types import SimpleNamespace
    from courtside import sanity
    db = sqlite3.connect(':memory:')
    suggs = {'id': 4432165, 'name': 'Jalen Suggs'}
    braun = {'id': 'o2', 'partner_team_id': 11, 'verdict': 'accept-worthy', 'give': [suggs],
             'get': [{'id': 1, 'name': 'Christian Braun'}]}
    bamba = {'id': 'o3', 'partner_team_id': 11, 'verdict': 'decline', 'give': [suggs],
             'get': [{'id': 2, 'name': 'Mo Bamba'}]}
    assert incoming.log_offers(db, [braun], NOW) == 1
    assert incoming.log_offers(db, [], NOW + timedelta(hours=1)) == 0           # Canceled: the row stays.
    assert incoming.log_offers(db, [bamba], NOW + timedelta(hours=2)) == 1
    assert incoming.log_offers(db, [{**bamba, 'verdict': 'accept-worthy'}], NOW + timedelta(days=1)) == 1
    assert [o['get'] for o in incoming.offers_for(db, 4432165, NOW + timedelta(days=4))] == [
        ['Christian Braun'], ['Mo Bamba']]
    assert incoming.offers_for(db, 4432165, NOW + timedelta(days=20)) == []
    ctx = SimpleNamespace(store=SimpleNamespace(db=db), now=NOW + timedelta(days=4), fraud={'status': 'ok', 'players': {}},
                          news={}, drops={}, days={}, live={}, role=lambda pid: None)
    side = sanity.side(ctx, {**suggs, 'team': 'ORL'}, 'drop', start='2026-11-24', through='2026-11-26')
    assert side['verdict'] == 'caution'
    assert 'offered for 2× in 14 days (Christian Braun, Mo Bamba): trade before you cut' in side['line']


def test_a_drop_check_flags_trade_value_before_a_cut():
    from types import SimpleNamespace
    from courtside import sanity
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE accounts(id TEXT, season INTEGER)')
    db.execute("INSERT INTO accounts VALUES('a', 2027)")
    # Five players priced both ways: par is the median gap (+1); Podziemski's market sits 5/g past it.
    prices = {4709138: (36, 30), 1: (21, 20), 2: (26, 25), 3: (31, 30), 4: (41, 40)}
    radar = {'as_of': (NOW - timedelta(hours=1)).isoformat(),
             'basis_values': {'source': 'autopilot', 'values': {str(pid): ours for pid, (_, ours) in prices.items()}},
             'roster_review': [{'id': pid, 'name': str(pid), 'perceived_ppg': market} for pid, (market, _) in prices.items()]}
    store = SimpleNamespace(db=db, get_preference=lambda key, default=None: radar if key == 'radar:a:2027' else default)
    ctx = SimpleNamespace(store=store, now=NOW, fraud={'status': 'ok', 'players': {}},
                          news={}, drops={}, days={}, live={}, role=lambda pid: None)
    pod = sanity.side(ctx, {'id': 4709138, 'name': 'Brandin Podziemski'}, 'drop', start='2026-11-24', through='2026-11-26')
    assert pod['verdict'] == 'caution' and '+5.0/g over our value past par: trade before you cut' in pod['line']
    other = sanity.side(ctx, {'id': 1, 'name': 'Bench Guy'}, 'drop', start='2026-11-24', through='2026-11-26')
    assert 'trade before you cut' not in other['line']
