import json
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest

from courtside import autopilot, news_signals, pundit_minutes as pm, signal_gate as sg

START = sg.GATE_START + timedelta(hours=8)


def base_db():
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE accounts(id TEXT, season INTEGER)')
    db.execute("INSERT INTO accounts VALUES('a', 2027)")
    db.execute('CREATE TABLE breakout_games(account_id, season, player_id, event_id, payload)')
    db.execute('CREATE TABLE minutes_trend_forecasts(account_id, season, player_id, event_id, tipoff, captured_at, payload)')
    db.execute('CREATE TABLE preferences(key TEXT PRIMARY KEY, payload TEXT)')
    pm.init(db)
    return db


def box(db, pid, event, tip, minutes):
    db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('a', 2027, pid, event, json.dumps(
        {'event_id': event, 'tipoff': tip.isoformat(), 'observed_at': (tip + timedelta(hours=3)).isoformat(),
         'dnp': False, 'minutes': minutes, 'stats': {}})))


def core_freeze(db, pid, event, at, pred):
    db.execute('INSERT INTO minutes_trend_forecasts VALUES(?,?,?,?,?,?,?)', (
        'a', 2027, pid, event, (at + timedelta(hours=10)).isoformat(), (at + timedelta(hours=1)).isoformat(),
        json.dumps({'minutes_pred': pred, 'day': at.date().isoformat()})))


def shifted_db(sign, players=45, days=12):
    """Pundit runs shifting each player +2.5; each plays 2 more (or fewer) minutes than the core predicted."""
    db = base_db()
    for d in range(days):
        at = START + timedelta(days=d)
        db.execute('INSERT INTO pundit_minutes_runs VALUES(?,?,?)', (f'day{d}', at.isoformat(), json.dumps(
            {'players': {str(p): {'shift': 2.5} for p in range(players)}})))
        for p in range(players):
            core_freeze(db, p, f'e{d}-{p}', at, 25.0)
            box(db, p, f'e{d}-{p}', at + timedelta(hours=10), 25.0 + sign * 2 + (p % 3 - 1))
    return db, START + timedelta(days=days + 1)


def only(db, now, name, **kw):
    return sg.settle(db, now, only={name}, **kw)[name]


def test_a_signal_with_edge_promotes_once_and_reaches_the_core_capped():
    db, now = shifted_db(+1)
    pushed = []
    first = only(db, now, 'pundit-minutes', push=lambda *a, **k: pushed.append(a) or True)
    assert first['state'] == 'promoted' and first['flip'] and first['evidence']['gain']['low'] > 0
    assert len(pushed) == 1 and 'Pundit minutes now feed the core model' in pushed[0][1]
    assert only(db, now, 'pundit-minutes', push=lambda *a, **k: pushed.append(a))['flip'] is False and len(pushed) == 1
    recent = now - timedelta(hours=36)  # within 36 hours of the latest daily freeze
    assert set(pm.core_shifts(db, recent).values()) == {pm.CORE_CAP}  # 2.5 capped at 2.0
    assert pm.core_shifts(db, now) == {}  # a stale freeze applies nothing


def test_no_edge_or_thin_evidence_never_promotes():
    db, now = shifted_db(-1)
    assert only(db, now, 'pundit-minutes', push=lambda *a, **k: True)['state'] == 'shadow'
    thin, later = shifted_db(+1, players=10)
    result = only(thin, later, 'pundit-minutes', push=lambda *a, **k: True)
    assert result['state'] == 'shadow' and result['evidence']['players'] == 10


def test_the_tripwire_demotes_and_the_owner_switch_overrides_the_gate():
    db, now = shifted_db(-1, days=6)
    sg.init(db)
    db.execute("INSERT INTO signal_promotions(signal, at, state, payload) VALUES('pundit-minutes', ?, 'promoted', '{}')",
               (sg.GATE_START.isoformat(),))
    assert sg.enabled(db, 'pundit-minutes')
    db.execute("INSERT INTO preferences VALUES('autopilot', ?)", (json.dumps({'signals_off': ['pundit-minutes']}),))
    assert not sg.enabled(db, 'pundit-minutes')  # owner off wins over a promoted gate
    result = only(db, now, 'pundit-minutes', push=lambda *a, **k: True)
    assert result['state'] == 'demoted' and result['evidence']['rows'] >= 60


def test_owner_switch_is_validated_and_toggles():
    assert autopilot.parse({'signals_off': ['news-limit']})['signals_off'] == ['news-limit']
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'signals_off': ['made-up']})


def test_borrowed_role_rows_score_minutes_after_the_named_teammate_returns():
    db = base_db()
    p = {'shift': 1.0, 'l5': 30.0, 'prior': 20.0,
         'borrowed': [{'teammate': 'Mate', 'teammate_id': 99, 'return_date': '2026-11-27', 'back': False}]}
    db.execute('INSERT INTO pundit_minutes_runs VALUES(?,?,?)', ('d0', START.isoformat(), json.dumps({'players': {'1': p}})))
    back = START + timedelta(days=4)
    box(db, 99, 'm1', back, 30.0)
    for i in range(3):
        box(db, 1, f'g{i}', back + timedelta(days=i), 21.0)
    rows = pm.borrowed_rows(db, sg.lines_for(db), sg.GATE_START, START + timedelta(days=10))
    assert rows == [{'pid': 1, 'day': START.date().isoformat(), 'teammate': 'Mate', 'gain': pytest.approx(8.0, abs=.02)}]
    assert pm.borrow_factor(p) == round(20/30, 3) and pm.borrow_factor({**p, 'prior': 31.0}) is None
    sg.init(db)
    db.execute("INSERT INTO signal_promotions(signal, at, state, payload) VALUES('borrowed-role', ?, 'promoted', '{}')",
               (START.isoformat(),))
    prices = pm.borrowed_prices(db, START + timedelta(hours=2))
    assert prices == {1: {'from': '2026-11-27', 'factor': 0.667, 'why': 'borrowed (pundits): Mate back 11-27'}}
    cards = [{'id': 1}, {'id': 2, 'role_price': {'from': 'x'}}]
    priced = autopilot.apply_signals(cards, db, START + timedelta(hours=2), price=True)
    assert priced[0]['role_price']['factor'] == 0.667 and priced[1]['role_price'] == {'from': 'x'}
    assert 'role_price' not in autopilot.apply_signals(cards, db, START + timedelta(hours=2), price=False)[0]


def news_db():
    db = base_db()
    db.execute('CREATE TABLE news_classifications(seq INTEGER PRIMARY KEY, player_id, classified_at, payload)')
    db.execute('CREATE TABLE news_scores(classification_seq INTEGER PRIMARY KEY, settled_at, payload)')
    return db


def test_news_minutes_limits_are_graded_on_the_core_forecast_and_cap_it_when_promoted():
    db = news_db()
    db.execute('INSERT INTO news_classifications(player_id, classified_at, payload) VALUES(?,?,?)',
               (5, START.isoformat(), json.dumps({'status_class': 'day_to_day', 'minutes_limit': 20})))
    core_freeze(db, 5, 'g1', START + timedelta(hours=2), 30.0)
    box(db, 5, 'g1', START + timedelta(hours=12), 19.0)
    later = START + timedelta(days=1)
    assert news_signals.limit_rows(db, sg.lines_for(db), sg.GATE_START, later) == \
        [{'pid': 5, 'day': START.date().isoformat(), 'gain': 11.0 - 1.0}]
    assert news_signals.limits(db, later) == {}  # not promoted
    sg.init(db)
    db.execute("INSERT INTO signal_promotions(signal, at, state, payload) VALUES('news-limit', ?, 'promoted', '{}')",
               (START.isoformat(),))
    assert news_signals.limits(db, later) == {5: 20}
    assert news_signals.limits(db, START + timedelta(days=4)) == {}  # older than three days


def test_news_return_dates_are_graded_against_espn_and_replace_it_when_promoted():
    db = news_db()
    row = {'status_class': 'out_short', 'expected_return': '2026-11-27', 'return_basis': 'reported',
           'espn': {'feed': {'return_date': '2026-12-05'}}}
    db.execute('INSERT INTO news_classifications(seq, player_id, classified_at, payload) VALUES(1,?,?,?)',
               (6, START.isoformat(), json.dumps(row)))
    db.execute('INSERT INTO news_scores VALUES(1, ?, ?)',
               (START.isoformat(), json.dumps({'status': 'scored', 'first_back': '2026-11-28'})))
    assert news_signals.return_rows(db, {}, sg.GATE_START, START + timedelta(days=20)) == \
        [{'pid': 6, 'day': START.date().isoformat(), 'gain': 7 - 1}]
    sg.init(db)
    db.execute("INSERT INTO signal_promotions(signal, at, state, payload) VALUES('news-returns', ?, 'promoted', '{}')",
               (START.isoformat(),))
    now = START + timedelta(hours=3)
    cards = [{'id': 6, 'injury': 'OUT', 'injury_report': {'status': 'Out', 'return_date': '2026-12-05'}}, {'id': 7}]
    out = autopilot.apply_signals(cards, db, now, price=False)
    assert out[0]['injury_report']['return_date'] == '2026-11-27'
    assert out[0]['injury_report']['espn_return_date'] == '2026-12-05' and out[1] == {'id': 7}


def test_status_lists_every_signal_for_the_ui():
    db, now = shifted_db(+1, players=5, days=2)
    result = sg.status(db, now)
    assert [s['name'] for s in result['signals']] == ['pundit-minutes', 'borrowed-role', 'news-limit', 'news-returns']
    first = result['signals'][0]
    assert first['state'] == 'shadow' and first['evidence']['rows'] == 10 and first['evidence']['need']['rows'] == 150
    assert first['target'].startswith('adds each player')
