"""fa-watch-v1: free agents the market moved on, or a rival just dropped, above our weakest droppable player.

The scenario is Kevin Porter Jr., 2026-11-25/26 (synthetic ids, real shape): unsigned and +2.0 ESPN-wide ownership
on Wednesday at 25.7 against a 26.0 hold bar, then dropped by a rival after 19 hours on Thursday.
"""
import json
import sqlite3
from datetime import datetime, timedelta, timezone

from courtside import fa_watch, out_starter

WED = datetime(2026, 11, 25, 19, 35, tzinfo=timezone.utc)      # 11:35 PT
THU = datetime(2026, 11, 26, 20, 54, tzinfo=timezone.utc)      # 12:54 PT
ACCOUNT, SEASON, OURS = 'acct', 2027, 3
KPJ, KUZMA, MCCAIN, BAM = 10, 20, 21, 22
BAR = 25.98


def card(pid, name, *, team=19, change=0.0, owned=30.0, injury='ACTIVE', status='FREEAGENT', projection=30.0):
    return {'id': pid, 'name': name, 'team': team, 'percent_change': change, 'percent_owned': owned,
            'injury': injury, 'status': status, 'projection': projection}


def ms(at):
    return int(at.timestamp() * 1000)


def event(eid, at, *actions):
    return {'id': eid, 'date': ms(at), 'actions': [dict(zip(('kind', 'team_id', 'team', 'player_id', 'player'), a))
                                                   for a in actions], 'lineup_only': False}


class Store:
    def __init__(self, radar, board=None, autopilot=None):
        self.db = sqlite3.connect(':memory:')
        self.db.execute('CREATE TABLE accounts(id TEXT, season INTEGER, league_id INTEGER)')
        self.db.execute('INSERT INTO accounts VALUES(?,?,?)', (ACCOUNT, SEASON, 99))
        self.db.execute('CREATE TABLE free_agent_snapshots(account_id TEXT, season INTEGER, captured_at TEXT, payload TEXT)')
        self.db.execute('CREATE TABLE league_activity(account_id TEXT, season INTEGER, event_id TEXT, occurred_at INTEGER,'
                        ' payload TEXT, first_seen TEXT)')
        self.prefs = {f'radar:{ACCOUNT}:{SEASON}': radar, f'trades:{ACCOUNT}:{SEASON}': board or {},
                      'autopilot': autopilot or {'pins': {'hold': [MCCAIN]}}}

    def snapshot(self, at, pool):
        self.db.execute('INSERT INTO free_agent_snapshots VALUES(?,?,?,?)',
                        (ACCOUNT, SEASON, at.isoformat(), json.dumps({'pool': pool})))

    def activity(self, e):
        self.db.execute('INSERT INTO league_activity VALUES(?,?,?,?,?,?)',
                        (ACCOUNT, SEASON, e['id'], e['date'], json.dumps(e), None))

    def get_preference(self, key, default=None):
        return self.prefs.get(key, default)

    def set_preference(self, key, value):
        self.prefs[key] = value


def radar(values):
    roster = [{'id': KUZMA, 'name': 'Kyle Kuzma', 'injury': 'ACTIVE'},
              {'id': MCCAIN, 'name': 'Jared McCain', 'injury': 'ACTIVE'},   # Autopilot pin: never the weakest.
              {'id': BAM, 'name': 'Bam Adebayo', 'injury': 'ACTIVE'}]
    return {'as_of': WED.isoformat(), 'our_team': OURS, 'claim_watch': {'status': 'ok', 'bar': BAR},
            'roster_review': roster, 'available': [], 'denylist': [],
            'basis_values': {'source': 'autopilot', 'values': {**{str(KUZMA): 23.2, str(MCCAIN): 21.3, str(BAM): 40.9},
                                                                **values}, 'steps': {}}}


def test_kpj_wed_surge_then_thu_rival_drop_each_push_once_without_values(monkeypatch):
    store = Store(radar({str(KPJ): 25.69}), board={'our_prices': {str(KPJ): 26.45}})
    store.snapshot(WED - timedelta(minutes=5), [card(KPJ, 'Kevin Porter Jr.', team=0, change=2.03, owned=31.7)])
    sent = []
    monkeypatch.setattr(out_starter, 'load', lambda s: s.prefs[f'radar:{ACCOUNT}:{SEASON}'])
    monkeypatch.setattr(out_starter, 'push', lambda title, body, **kw: sent.append((body, kw)) or True)

    # Wednesday: below the 26.0 hold bar, above Kuzma's 23.2 (McCain's pin keeps him out), unsigned, surging.
    assert fa_watch.run(store, WED) == {'checked_at': WED.isoformat(), 'new': ['Kevin Porter Jr.'], 'push': 'sent'}
    body, kw = sent[-1]
    assert 'ownership +2.0 today' in body and 'no NBA team' in body and '25.7' not in body and '23.2' not in body
    assert kw['priority'] == 'default' and 'rosterfix' in kw['espn_url'] and 'outgoingPlayers' not in kw['espn_url']
    assert fa_watch.run(store, WED + timedelta(minutes=5))['new'] == []

    # Wednesday 18:03 a rival adds him; Thursday 12:52 he drops him and the pool lists him again.
    store.activity(event('add', WED + timedelta(hours=6, minutes=28), ('ADD', 7, 'Team 7', KPJ, 'Kevin Porter Jr.')))
    store.activity(event('drop', THU - timedelta(minutes=2), ('DROP', 7, 'Team 7', KPJ, 'Kevin Porter Jr.'),
                         ('ADD', 7, 'Team 7', 30, 'Jordan Poole')))
    store.snapshot(THU, [card(KPJ, 'Kevin Porter Jr.', change=5.85, owned=38.1)])
    store.prefs[f'radar:{ACCOUNT}:{SEASON}'] = radar({})  # Rostered by then: valued from the trade board's our_prices.
    assert fa_watch.run(store, THU)['new'] == ['Kevin Porter Jr.']
    body, kw = sent[-1]
    assert 'Team 7 dropped him Thu 12:52 PM PT after 19 h' in body and 'skipped waivers' in body
    assert kw['priority'] == 'high' and '26.4' not in body
    assert fa_watch.run(store, THU + timedelta(minutes=5))['new'] == []

    # Re-added by another rival: the drop is spent and the next snapshot no longer lists him.
    store.activity(event('readd', THU + timedelta(hours=1, minutes=53), ('ADD', 2, 'Team 2', KPJ, 'Kevin Porter Jr.')))
    store.snapshot(THU + timedelta(hours=2), [])
    assert fa_watch.build(store, THU + timedelta(hours=2))['rows'] == []
    assert len(sent) == 2


def test_rows_keep_only_players_who_could_help_and_quiet_rows_need_the_hold_bar():
    pool = [card(1, 'Surge', change=2.5), card(2, 'Quiet', change=0.1), card(3, 'Quiet high', change=0.0),
            card(4, 'Hurt', change=4.0, injury='OUT'), card(5, 'Waivers', change=3.0, status='WAIVERS'),
            card(6, 'Denied', change=3.0), card(7, 'Low', change=3.0), card(8, 'No value', change=3.0, projection=34.0)]
    values = {'1': 24.0, '2': 24.0, '3': 27.0, '4': 30.0, '5': 30.0, '6': 30.0, '7': 22.0}
    found = fa_watch.rows(pool, values, BAR, {}, {}, event_bar=23.2, denied={6}, scale=0.877)
    assert [(r['name'], r['events'], r['value_source']) for r in found] == [
        ('No value', ['surge'], 'espn'), ('Surge', ['surge'], 'autopilot'), ('Quiet high', [], 'autopilot')]
    assert fa_watch.rows(pool, values, BAR, {}, {}, event_bar=23.2)[0]['name'] == 'Denied'  # Not denied: shown.
    # Without an event bar every row needs the hold bar: surges under it drop out.
    assert [r['name'] for r in fa_watch.rows(pool, values, BAR, {}, {}, denied={6})] == ['Quiet high']


def test_rival_drops_skip_our_drops_re_adds_and_old_drops():
    now = THU
    events = [event('a', now - timedelta(hours=30), ('ADD', 7, 'R', 1, 'Quick')),
              event('b', now - timedelta(hours=2), ('DROP', 7, 'R', 1, 'Quick')),
              event('c', now - timedelta(hours=3), ('DROP', OURS, 'Us', 2, 'Ours')),
              event('d', now - timedelta(hours=5), ('DROP', 7, 'R', 3, 'Taken')),
              event('e', now - timedelta(hours=4), ('ADD', 2, 'Other', 3, 'Taken')),
              event('f', now - timedelta(hours=30), ('DROP', 7, 'R', 4, 'Old'))]
    drops = fa_watch.rival_drops(events, OURS, now)
    assert list(drops) == [1] and drops[1]['held_hours'] == 28.0 and drops[1]['team'] == 'R'


def test_weakest_droppable_skips_pins_guarded_holds_and_out_players():
    store = Store(radar({}), autopilot={'pins': {'hold': [MCCAIN]}})
    saved = store.prefs[f'radar:{ACCOUNT}:{SEASON}']
    values = saved['basis_values']['values']
    assert fa_watch.weakest_droppable(saved, values, store) == {'id': KUZMA, 'name': 'Kyle Kuzma', 'value': 23.2}
    store.prefs['policy'] = {'guarded_holds': [{'id': KUZMA}]}
    assert fa_watch.weakest_droppable(saved, values, store)['name'] == 'Bam Adebayo'


def test_a_surge_repushes_only_after_a_week_and_a_failed_send_retries(monkeypatch):
    store = Store(radar({str(KPJ): 25.7}))
    store.snapshot(WED - timedelta(minutes=5), [card(KPJ, 'Kevin Porter Jr.', team=0, change=2.03)])
    monkeypatch.setattr(out_starter, 'load', lambda s: s.prefs[f'radar:{ACCOUNT}:{SEASON}'])
    monkeypatch.setattr(out_starter, 'push', lambda *a, **kw: False)
    assert fa_watch.run(store, WED)['push'] == 'failed'
    monkeypatch.setattr(out_starter, 'push', lambda *a, **kw: True)
    assert fa_watch.run(store, WED)['push'] == 'sent'
    later = WED + timedelta(days=7)
    store.snapshot(later - timedelta(minutes=5), [card(KPJ, 'Kevin Porter Jr.', change=2.5)])
    assert fa_watch.run(store, later - timedelta(hours=1))['new'] == []   # Still inside the week: no repush.
    assert fa_watch.run(store, later)['new'] == ['Kevin Porter Jr.']


def test_a_stale_pool_lists_nobody_but_a_fresh_rival_drop_still_counts():
    store = Store(radar({}), board={'our_prices': {str(KPJ): 26.45}})
    store.snapshot(THU - timedelta(hours=3), [card(9, 'Stale', change=5.0)])
    store.activity(event('drop', THU - timedelta(minutes=2), ('DROP', 7, 'Team 7', KPJ, 'Kevin Porter Jr.')))
    watch = fa_watch.build(store, THU)
    assert [(r['name'], r['events']) for r in watch['rows']] == [('Kevin Porter Jr.', ['drop'])]
    assert 'Kevin Porter Jr.' in fa_watch.text(watch) and 'Kyle Kuzma 23.2' in fa_watch.text(watch)
