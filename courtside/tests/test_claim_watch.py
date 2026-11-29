from datetime import datetime, timedelta, timezone

from courtside import claim_watch, out_starter

NOW = datetime(2026, 11, 22, 5, tzinfo=timezone.utc)
CLEARS = '2026-11-23T09:00:00+00:00'


def test_waiver_players_at_the_hold_bar_are_kept_best_first():
    pool = [{'id': 1, 'name': 'Braun', 'status': 'WAIVERS', 'on_team': 0, 'injury': 'ACTIVE', 'projection': 25.0},
            {'id': 2, 'name': 'Thin', 'status': 'WAIVERS', 'on_team': 0, 'injury': 'ACTIVE', 'projection': 20.0},
            {'id': 3, 'name': 'Hurt', 'status': 'WAIVERS', 'on_team': 0, 'injury': 'OUT', 'projection': 30.0},
            {'id': 4, 'name': 'Free', 'status': 'FREEAGENT', 'on_team': 0, 'injury': 'ACTIVE', 'projection': 30.0},
            {'id': 5, 'name': 'Spencer', 'status': 'WAIVERS', 'on_team': 0, 'injury': 'DAY_TO_DAY', 'projection': 27.0,
             'price_label': 'no ESPN projection'}]
    watch = claim_watch.rows(pool, {'hold_bar': 23.7}, {'players': [{'id': 1, 'clears_at': CLEARS}], 'our_priority': 10}, 1.0)
    assert [p['name'] for p in watch['players']] == ['Spencer', 'Braun']
    # The bar is on ros_value's scale: a shrink that takes Braun's 25.0 under 23.7 drops him.
    assert [p['name'] for p in claim_watch.rows(pool, {'hold_bar': 23.7}, {}, 0.92)['players']] == ['Spencer']
    assert watch['players'][1]['clears_at'] == CLEARS and watch['our_priority'] == 10
    assert claim_watch.rows(pool, {}, {}, 1.0)['status'] == 'unavailable'
    assert 'Mon 1:00 AM PT' in claim_watch.text(watch)


class Store:
    def __init__(self, radar):
        self.prefs = {'radar': radar}

    def get_preference(self, key, default=None):
        return self.prefs.get(key, default)

    def set_preference(self, key, value):
        self.prefs[key] = value


def test_each_player_is_pushed_once_per_waiver_period_names_only(monkeypatch):
    watch = {'status': 'ok', 'bar': 23.7, 'players': [{'id': 1, 'name': 'Braun', 'value': 25.0, 'clears_at': CLEARS}]}
    store = Store({'as_of': NOW.isoformat(), 'claim_watch': watch})
    monkeypatch.setattr(out_starter, 'load', lambda s: s.prefs['radar'])
    sent = []
    monkeypatch.setattr(out_starter, 'push', lambda title, text, **kw: sent.append(text) or True)
    assert claim_watch.run(store, NOW)['new'] == ['Braun']
    assert claim_watch.run(store, NOW + timedelta(minutes=5))['new'] == []
    assert len(sent) == 1 and 'Braun' in sent[0] and '25' not in sent[0]  # No values leave the Mac.
    stale = Store({'as_of': (NOW - timedelta(hours=7)).isoformat(), 'claim_watch': watch})
    assert claim_watch.run(stale, NOW)['new'] == []
