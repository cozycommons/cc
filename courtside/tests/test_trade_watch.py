import json
import re
import sys
from datetime import datetime, timedelta, timezone

import pytest

from courtside import cli, out_starter, trade_watch
from courtside.storage import SQLiteStore

T0 = datetime(2026, 11, 13, 8, 0, tzinfo=timezone.utc)
MOBLEY, LILLARD = 4432158, 6606


class Response:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): return False


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    (tmp_path / 'ntfy.json').write_text(json.dumps({'server': 'https://ntfy.invalid', 'topic': 't'}))
    s = SQLiteStore()
    s.db.execute("INSERT INTO accounts VALUES('acct','ESPN',1,2027,x'00')")
    s.db.execute('CREATE TABLE IF NOT EXISTS breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, '
                 'event_id TEXT, payload TEXT, PRIMARY KEY(account_id,season,player_id,event_id))')
    s.set_preference('workbench:acct:2027', {'our_team_id': 3, 'captured_at': 'wb1',
                                              'teams': [{'id': 1, 'name': 'Lake Show'}, {'id': 3, 'name': 'Ours'}]})
    rosters(s, T0, 'OUT')
    for i, minutes in enumerate((32, 33, 31)):  # Pre-absence average 32.
        box(s, T0 - timedelta(days=6 - 2 * i), minutes)
    s.db.commit()
    yield s
    s.close()


def rosters(s, at, injury, mobley_team=1, give_on_ours=True):
    teams = [{'id': 1, 'name': 'Lake Show', 'players': [{'id': 99, 'name': 'Someone Else', 'injury': 'ACTIVE'}]},
             {'id': 3, 'name': 'Ours', 'players': [{'id': LILLARD, 'name': 'Damian Lillard', 'injury': 'ACTIVE'}]
              if give_on_ours else []}]
    if mobley_team:
        next(t for t in teams if t['id'] == mobley_team)['players'].append(
            {'id': MOBLEY, 'name': 'Evan Mobley', 'injury': injury})
    s.db.execute('INSERT INTO season_replays VALUES(?,?,?,?,?,?,?)',
                 ('acct', 2027, at.isoformat(), at.date().isoformat(), 1, at.isoformat(),
                  json.dumps({'season_v2_inputs': {'rosters': teams}})))
    s.db.commit()


def box(s, tip, minutes, dnp=False):
    s.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)',
                 ('acct', 2027, MOBLEY, tip.isoformat(), json.dumps(
                     {'tipoff': tip.isoformat(), 'observed_at': (tip + timedelta(hours=3)).isoformat(),
                      'minutes': minutes, 'dnp': dnp})))
    s.db.commit()


def run(s, now, sent, ok=True):
    def opener(request, timeout):
        sent.append(request.data.decode())
        if not ok:
            raise OSError('down')
        return Response()
    return trade_watch.run(s, now, opener=opener)


def test_injured_then_minutes_then_ready_then_gone_one_push_each(store, monkeypatch):
    calls = []
    monkeypatch.setattr(trade_watch, '_whatif', lambda s, w: calls.append(w['id']) or
                        {'comparison': 'us +5/week', 'caveats': [], 'captured_at': 'wb1', 'lines': ['us +5/week']})
    watch = trade_watch.add(store, partner='lake', give='Lillard', get='Mobley', now=T0)
    assert watch['status'] == 'waiting: injured' and watch['notified'] == 'waiting: injured'
    sent = []
    run(store, T0 + timedelta(minutes=5), sent)
    assert sent == []  # No change, no push.

    rosters(store, T0 + timedelta(days=1), 'ACTIVE')
    box(store, T0 + timedelta(days=1, hours=2), 30)
    run(store, T0 + timedelta(days=1, hours=6), sent)
    assert trade_watch.watches(store)[0]['status'] == 'waiting: injured' and sent == []  # 1 of 2 games back.

    box(store, T0 + timedelta(days=2, hours=2), 20)  # Mean 25 < 90% of 32.
    run(store, T0 + timedelta(days=2, hours=6), sent)
    run(store, T0 + timedelta(days=2, hours=7), sent)
    assert trade_watch.watches(store)[0]['status'] == 'waiting: minutes' and len(sent) == 1

    for d in (3, 4):
        box(store, T0 + timedelta(days=d, hours=2), 34)  # Mean 29.5 ≥ 28.8.
    run(store, T0 + timedelta(days=4, hours=6), sent)
    run(store, T0 + timedelta(days=4, hours=7), sent)
    row = trade_watch.view(store)['rows'][0]
    assert row['status'] == 'ready' and row['games_back'] == 4 and row['comparison'] == 'us +5/week' and calls == [1]
    assert sent[-1] == ('Trade watch: Evan Mobley is back on normal minutes. '
                        'Lillard for Mobley is ready to review.') and len(sent) == 2

    rosters(store, T0 + timedelta(days=5), 'ACTIVE', mobley_team=None)
    run(store, T0 + timedelta(days=5, hours=1), sent)
    assert trade_watch.watches(store)[0]['status'] == 'gone' and len(sent) == 3 and calls == [1, 1]
    assert all(not re.search(r'\d', text) for text in sent)  # Names and status only, never values.


def test_give_player_leaving_us_is_gone_and_a_failed_push_retries(store, monkeypatch):
    monkeypatch.setattr(trade_watch, '_whatif', lambda s, w: {'comparison': 'unavailable', 'lines': []})
    trade_watch.add(store, partner='1', give='Damian Lillard', get='Evan Mobley', now=T0)
    rosters(store, T0 + timedelta(hours=1), 'OUT', give_on_ours=False)
    sent = []
    assert run(store, T0 + timedelta(hours=2), sent, ok=False)['push'] == 'failed'
    run(store, T0 + timedelta(hours=3), sent)
    run(store, T0 + timedelta(hours=4), sent)
    assert sent == ['Trade watch: Damian Lillard left our roster. Lillard for Mobley is off.'] * 2


def test_cli_adds_lists_and_removes(store, capsys, monkeypatch):
    for argv in (['--watch', '--partner', 'Lake Show', '--give', 'Lillard', '--get', 'Mobley'], ['--watches']):
        monkeypatch.setattr(sys, 'argv', ['courtside', 'trades', *argv])
        cli.main()
        assert '#1 Damian Lillard for Evan Mobley (Lake Show): waiting: injured · Evan Mobley is OUT' \
            in capsys.readouterr().out
    monkeypatch.setattr(sys, 'argv', ['courtside', 'trades', '--unwatch', '1'])
    cli.main()
    assert capsys.readouterr().out.startswith('No trade watches.')
    monkeypatch.setattr(sys, 'argv', ['courtside', 'trades', '--unwatch', '1'])
    assert cli.main() == 1 and 'No trade watch 1' in capsys.readouterr().out
