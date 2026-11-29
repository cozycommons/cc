import json
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest

from courtside import breakouts, minutes_trend
from courtside.minutes_trend import PRIOR_WEIGHTS, capture, features, fit, history, predicted_minutes
from courtside.outcomes import parse_outcomes
from courtside.storage import SQLiteStore

ACCOUNT = {'id': 'private-account', 'season': 2027}
SCORING = [{'stat_id': 0, 'points': 1}]
TIP = datetime(2026, 11, 5, 0, tzinfo=timezone.utc)  # Nov 4 ET evening game


def player(pid=1, status='ACTIVE', base=30.0, minutes=30.0):
    return {'id': pid, 'fullName': f'Player {pid}', 'proTeamId': 5, 'injuryStatus': status,
            'stats': [{'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': base,
                       'averageStats': {'28': minutes}}]}


def game(state='pre', start=TIP, event='9'):
    return {'event_id': event, 'state': state, 'start': start.isoformat()}


def line(store, pid, days_before, minutes, *, dnp=False, observed_lag=3, pts=20.0):
    tip = TIP-timedelta(days=days_before)
    row = {'stats': {} if dnp else {'0': pts}, 'dnp': dnp, 'minutes': 0 if dnp else minutes, 'fga': 0,
           'three_pa': 0, 'fta': 0, 'event_id': f'e{pid}-{days_before}', 'tipoff': tip.isoformat(),
           'observed_at': (tip+timedelta(hours=observed_lag)).isoformat(), 'starter': not dnp}
    store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)',
                     (ACCOUNT['id'], ACCOUNT['season'], pid, row['event_id'], json.dumps(row)))


@pytest.fixture
def store():
    result = SQLiteStore(':memory:')
    breakouts.init(result)
    yield result
    result.close()


def frozen(store):
    return {pid: json.loads(raw) for pid, raw in store.db.execute(
        'SELECT player_id,payload FROM minutes_trend_forecasts')}


def panel_row(minutes, recent, projected, settled, *, returning=False):
    return {'played': True, 'minutes': minutes, 'recent_minutes': recent, 'projected_minutes': projected,
            'returning': returning, 'settled': settled, 'tip': settled-timedelta(hours=3)}


def test_fit_starts_at_prior_and_uses_only_rows_settled_before_capture():
    cutoff = TIP
    assert (fit([], cutoff)['a'], fit([], cutoff)['b']) == PRIOR_WEIGHTS
    early = [panel_row(36, 34, 20, cutoff-timedelta(days=d)) for d in range(1, 40)]
    late = [panel_row(5, 34, 20, cutoff+timedelta(minutes=1))]*500
    assert fit(early+late, cutoff) == fit(early, cutoff)
    assert fit(early, cutoff)['n'] == 39 and fit(early, cutoff)['a'] > PRIOR_WEIGHTS[0]
    # A row whose outcome was observed after the capture is excluded even if its game tipped earlier.
    straddle = dict(panel_row(5, 34, 20, cutoff+timedelta(hours=1)), tip=cutoff-timedelta(hours=2))
    assert fit(early+[straddle]*50, cutoff) == fit(early, cutoff)


def test_returner_flag_counts_trailing_missed_games_and_scales_minutes(store):
    for days, minutes, dnp in ((5, 30, False), (4, 32, False), (3, 0, True), (2, 0, True)):
        line(store, 1, days, minutes, dnp=dnp)
    for days in (3, 2):
        line(store, 2, days, 0, dnp=True)
    lines = minutes_trend.box_lines(store.db, ACCOUNT['id'], ACCOUNT['season'])
    back = features(history(lines[1], TIP))
    assert back['games_missed'] == 2 and back['returning'] and back['recent_minutes'] == 31
    never = features(history(lines[2], TIP))
    assert never['games_missed'] == 2 and not never['returning'] and never['recent_minutes'] is None
    fitted = {'a': .75, 'b': .2, 'return_ratio': .8}
    assert predicted_minutes(fitted, back, 30)[0] == pytest.approx((.75*31+.2*30)*.8)
    assert predicted_minutes(fitted, never, 30) == (30, 'projection_only')
    rows = [panel_row(20, 30, 30, TIP-timedelta(days=d), returning=True) for d in range(1, 30)]
    assert fit(rows, TIP)['return_ratio'] < 1 and fit(rows, TIP)['return_n'] == 29


def team_seed(store, pid, *, at=TIP-timedelta(days=10)):
    minutes_trend.init(store)
    store.db.execute('INSERT INTO minutes_trend_forecasts VALUES(?,?,?,?,?,?,?)',
                     (ACCOUNT['id'], 2027, pid, f'seed{pid}', TIP.isoformat(), at.isoformat(),
                      json.dumps({'pro_team_id': 5, 'captured_at': at.isoformat()})))


def test_absent_box_rows_count_as_missed_and_autopilot_caps_returner(store):
    from courtside import autopilot
    for pid in (1, 2, 3):
        team_seed(store, pid)
    line(store, 1, 5, 34)
    line(store, 1, 4, 34)
    for pid in (2, 3):
        line(store, pid, 2, 30)
        # Teammates share one event, so it counts once even with two stored boxes.
        store.db.execute('UPDATE breakout_games SET payload=json_set(payload,\'$.event_id\',\'shared\') '
                         'WHERE player_id=?', (pid,))
    lines = minutes_trend.box_lines(store.db, ACCOUNT['id'], 2027)
    context = minutes_trend.team_context(store.db, ACCOUNT['id'], 2027, lines)
    f = minutes_trend.player_features(lines, 1, TIP, TIP, context)
    assert f['games_missed'] == 1 and f['returning'] and f['recent_minutes'] == 34
    read = autopilot.minutes_read(store.db, ACCOUNT['id'], 2027, TIP, {1: (30, 26), 2: (30, 26)}, enabled=True)
    assert read['status'] == 'ok'
    assert read['players'][1]['basis'] == 'returning' and read['players'][1]['factor'] == 1
    assert autopilot.apply_minutes([{'id': 1, 'projection': 30}], read)[0]['projection'] == 30
    # With no missed game, the existing blend and factor are unchanged.
    plain = features(history(lines[2], TIP, known_by=TIP))
    assert minutes_trend.player_features(lines, 2, TIP, TIP, context) == plain
    expected, _ = predicted_minutes(read['fit'], plain, 26)
    assert read['players'][2]['factor'] == round(expected/26, 4)
    # A late box is not evidence for a pregame capture made before it arrived.
    early = TIP-timedelta(days=2, hours=1)
    assert not minutes_trend.player_features(lines, 1, TIP, early, context)['returning']


def test_saved_schedule_counts_missing_games_without_double_counting_boxes(store):
    team_seed(store, 1)
    line(store, 1, 5, 34)
    line(store, 1, 3, 0, dnp=True)
    days = {minutes_trend.et_day(TIP-timedelta(days=d)): [5] for d in (3, 2, 1, 0, -1)}
    stamp = TIP-timedelta(hours=1)
    store.db.execute('INSERT INTO season_schedules VALUES(?,?,?,?)',
                     (2027, stamp.isoformat(), stamp.isoformat(), json.dumps({'days': days})))
    lines = minutes_trend.box_lines(store.db, ACCOUNT['id'], 2027)
    context = minutes_trend.team_context(store.db, ACCOUNT['id'], 2027, lines)
    f = minutes_trend.player_features(lines, 1, TIP, TIP, context)
    assert f['games_missed'] == 3 and f['returning']
    early = minutes_trend.player_features(lines, 1, TIP, stamp-timedelta(seconds=1), context)
    assert early['games_missed'] == 1  # The calendar was not yet known.
    # New freezes use the same features; training keeps that exact frozen basis.
    capture(store, ACCOUNT, [(player(), game(), 'ONTEAM', True)], TIP-timedelta(minutes=30), SCORING)
    row = frozen(store)[1]
    assert row['games_missed'] == 3 and row['returning']
    line(store, 1, 0, 20)
    panel = minutes_trend.panel(store.db, ACCOUNT['id'], 2027)
    assert panel[0]['games_missed'] == 3 and panel[0]['returning']


@pytest.mark.parametrize('state,start', [('pre', TIP-timedelta(minutes=1)), ('in', TIP+timedelta(hours=1)),
                                         ('pre', TIP+timedelta(hours=25))])
def test_shadow_freezes_only_before_tip_within_a_day(store, state, start):
    now = TIP
    assert capture(store, ACCOUNT, [(player(), game(state, start), 'ONTEAM', True)], now, SCORING) == 0
    assert frozen(store) == {}


def test_freeze_is_pregame_first_wins_immutable_and_uses_only_observed_history(store):
    line(store, 1, 1, 40)  # observed 3 hours after a tip one day earlier
    line(store, 1, 2, 40)
    line(store, 1, 1.2, 10, observed_lag=40)  # tipped before capture, observed after it: not yet known
    now = TIP-timedelta(hours=2)
    out = [(player(2, 'OUT'), game(), 'ONTEAM', False)]
    assert capture(store, ACCOUNT, [(player(1), game(), 'ONTEAM', True)]+out, now, SCORING) == 1
    row = frozen(store)[1]
    assert row['captured_at'] < row['tipoff'] and row['version'] == 'minutes-trend-v1'
    assert row['recent_games'] == 2 and row['recent_minutes'] == 40
    assert row['mean_if_play'] == pytest.approx(row['minutes_pred']*1.0*row['shrink'], abs=.02)
    assert capture(store, ACCOUNT, [(player(1, base=10), game(), 'ONTEAM', True)], now+timedelta(minutes=5), SCORING) == 0
    assert frozen(store)[1]['baseline'] == 30
    with pytest.raises(sqlite3.DatabaseError):
        store.db.execute('UPDATE minutes_trend_forecasts SET payload=?', ('{}',))


def test_free_agent_bias_comes_off_the_projection_before_shrink():
    f = {'recent_minutes': 30, 'returning': False}
    fitted = {'a': .75, 'b': .2, 'return_ratio': 1}
    corrected = minutes_trend.estimate(30, 30, f, fitted, .9, 3)
    assert corrected['baseline_if_play'] == pytest.approx(27*.9)
    assert corrected['mean_if_play'] == pytest.approx((.75*30+.2*30)*27/30*.9, abs=.01)


def test_settled_scoring_pairs_with_baseline_and_excludes_dnp(store):
    now = TIP-timedelta(hours=2)
    capture(store, ACCOUNT, [(player(1), game(event='9'), 'ONTEAM', True), (player(2), game(event='9'), 'ONTEAM', True)],
            now, SCORING)
    for pid, dnp in ((1, False), (2, True)):
        row = {'stats': {} if dnp else {'0': 25.0}, 'dnp': dnp, 'minutes': 0 if dnp else 33, 'event_id': '9',
               'tipoff': TIP.isoformat(), 'observed_at': (TIP+timedelta(hours=3)).isoformat(), 'starter': True}
        store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', (ACCOUNT['id'], 2027, pid, '9', json.dumps(row)))
    rows, dnp = minutes_trend.frozen_rows(store.db, ACCOUNT['id'], 2027)
    assert dnp == 1 and [r['player_id'] for r in rows] == [1] and rows[0]['actual'] == 25
    report = minutes_trend.report(store.db)
    assert report['promote'] is False and not report['ready']
    assert report['leagues'][0]['frozen']['rows'] == 1


def test_starter_flag_is_parsed_from_public_box():
    payload = {'header': {'competitions': [{'status': {'type': {'completed': True}}}]},
               'boxscore': {'players': [{'statistics': [{'labels': ['PTS', 'FG', '3PT', 'FT', 'REB', 'AST', 'TO', 'STL', 'BLK', 'MIN'],
                   'athletes': [{'athlete': {'id': '1'}, 'starter': True, 'stats': ['20', '7-9', '1-2', '0-0', '2', '2', '2', '1', '0', '30']},
                                {'athlete': {'id': '2'}, 'starter': False, 'stats': ['2', '1-2', '0-0', '0-0', '0', '0', '0', '0', '0', '8']},
                                {'athlete': {'id': '3'}, 'starter': False, 'didNotPlay': True},
                                {'athlete': {'id': '4'}, 'stats': ['2', '1-2', '0-0', '0-0', '0', '0', '0', '0', '0', '8']}]}]}]}}
    result = parse_outcomes(payload)
    assert [result[i]['starter'] for i in (1, 2, 3, 4)] == [True, False, False, None]


def test_breakout_collector_freezes_free_agents_with_their_availability():
    import test_breakouts as tb
    s = SQLiteStore(':memory:')
    breakouts.init(s)
    class Client:
        def get_league(self, views): return tb.payload()
        def get_available_players(self, **kwargs): return [tb.entry(1), tb.entry(2)]
    games = lambda day: {5: {'event_id': '20', 'start': (tb.NOW+timedelta(hours=8)).isoformat(), 'state': 'pre'}} if day == tb.DAY else {}
    breakouts.collect(s, tb.ACCOUNT, Client(), now=tb.NOW, events_for_day=lambda *a: [], outcomes_for_game=lambda e: {},
                      games_for_day=games)
    saved = frozen(s)
    assert set(saved) == {1, 2, 99} and saved[1]['availability'] == 'FREEAGENT' and saved[99]['availability'] == 'ONTEAM'
    assert saved[1]['fa_bias_status'] == 'thin' and saved[1]['fa_bias'] == 0 and saved[99]['fa_bias_status'] is None
    s.close()


def test_lab_collector_freezes_rostered_non_out_players():
    import test_opportunity as to
    from courtside.lab import collect
    base = {'scoringPeriodId': 2, 'status': {'currentMatchupPeriod': 1}, 'seasonId': 2027,
            'proGamesByScoringPeriod': {'2': [{'date': int(to.START.timestamp()*1000)}]},
            'settings': {'scoringSettings': {'scoringItems': [{'statId': 0, 'points': 1}]}},
            'teams': [{'id': 3, 'name': 'Us', 'owners': ['private-owner'], 'roster': {'entries': [
                          {'playerId': 1, 'lineupSlotId': 0, 'playerPoolEntry': {'player': to.player(1)}}]}},
                      {'id': 8, 'name': 'Other', 'owners': ['other'], 'roster': {'entries': [
                          {'playerId': 2, 'lineupSlotId': 13, 'playerPoolEntry': {'player': to.player(2, 'OUT')}},
                          {'playerId': 3, 'lineupSlotId': 0, 'playerPoolEntry': {'player': to.player(3)}}]}}],
            'schedule': []}
    class Client:
        def get_league(self, views, scoring_period_id=None):
            return {**base, 'scoringPeriodId': scoring_period_id or 2}
    day = datetime.fromtimestamp(to.START.timestamp(), timezone.utc).date()
    s = SQLiteStore(':memory:')
    collect(s, to.ACCOUNT, Client(), now=to.START-timedelta(hours=2), games_for_day=lambda d: to.slate() if d == day else {})
    saved = frozen(s)
    assert set(saved) == {1, 3} and saved[1]['ours'] and not saved[3]['ours']
    s.close()


@pytest.mark.parametrize('late_by', [timedelta(days=1), timedelta(days=3)])  # after the row's capture; after the cutoff
def test_a_late_observed_earlier_game_cannot_change_training_features_or_fit(late_by):
    def build(with_late):
        s = SQLiteStore(':memory:')
        breakouts.init(s)
        minutes_trend.init(s)
        line(s, 1, 6, 30)
        line(s, 1, 2, 38)  # the training game: tipped TIP-2d, settled TIP-2d+3h
        if with_late:
            captured = TIP-timedelta(days=2, hours=2)
            for days, minutes, dnp in ((4, 10, False), (3, 0, True)):
                tip = TIP-timedelta(days=days)
                line(s, 1, days, minutes, dnp=dnp, observed_lag=(captured+late_by-tip).total_seconds()/3600)
        tip = TIP-timedelta(days=2)
        row = {'captured_at': (tip-timedelta(hours=2)).isoformat(), 'baseline': 30, 'projected_minutes': 30,
               'scoring': SCORING, 'availability': 'ONTEAM'}
        s.db.execute('INSERT INTO minutes_trend_forecasts VALUES(?,?,?,?,?,?,?)',
                     (ACCOUNT['id'], 2027, 1, 'e1-2', tip.isoformat(), row['captured_at'], json.dumps(row)))
        rows = minutes_trend.panel(s.db, ACCOUNT['id'], 2027)
        s.close()
        return rows
    clean, leaky = build(False), build(True)
    keys = ('recent_minutes', 'recent_games', 'games_missed', 'returning', 'inputs')
    assert [{k: r[k] for k in keys} for r in leaky] == [{k: r[k] for k in keys} for r in clean]
    assert leaky[0]['recent_minutes'] == 30 and not leaky[0]['returning']
    cutoff = TIP-timedelta(hours=2)
    assert fit(leaky, cutoff) == fit(clean, cutoff) and fit(leaky, cutoff)['n'] == 1


def test_autopilot_minutes_factor_scales_projection_and_owner_switch_disables_it(store):
    from courtside import autopilot
    for days in range(1, 6):
        line(store, 1, days, 20)
    base = {1: (30.0, 30.0), 2: (25.0, 30.0), 3: None}  # 2 has no box history; 3 has no ESPN minutes.
    read = autopilot.minutes_read(store.db, ACCOUNT['id'], ACCOUNT['season'], TIP, base, enabled=True)
    assert read['status'] == 'ok' and read['version'] == 'minutes-trend-v1.1'
    assert read['players'][1]['factor'] == pytest.approx((.75*20+.2*30)/30, abs=1e-3)
    assert read['players'][2]['factor'] == 1.0 and 3 not in read['players']
    cards = autopilot.apply_minutes([{'id': 1, 'projection': 27.0}, {'id': 3, 'projection': 20.0}], read)
    assert cards[0]['projection'] == pytest.approx(27*.7, abs=.05) and cards[0]['projection_pre_minutes'] == 27
    assert cards[1]['projection'] == 20 and cards[1]['minutes_factor'] == 1.0
    off = autopilot.minutes_read(store.db, ACCOUNT['id'], ACCOUNT['season'], TIP, base, enabled=False)
    assert off['status'] == 'off' and autopilot.apply_minutes(cards[:1], off)[0]['projection'] == cards[0]['projection']


def test_a_borrowed_role_never_raises_a_value_free_agent_or_ours():
    from courtside import autopilot
    read = {'status': 'ok', 'players': {1: {'factor': 1.4, 'borrowed_role': True}, 2: {'factor': 1.4, 'borrowed_role': False},
                                        3: {'factor': .8, 'borrowed_role': True}}}
    cards = [{'id': i, 'projection': 20.0} for i in (1, 2, 3)]
    values = {c['id']: c['projection'] for c in autopilot.apply_minutes(cards, read)}
    assert values == {1: 20.0, 2: pytest.approx(28.0), 3: pytest.approx(16.0)}  # Capped up, never down.
    read['players'][1]['lasting_borrow'] = '+6 min while Chet out (official date)'
    assert autopilot.apply_minutes(cards[:1], read)[0]['projection'] == pytest.approx(28.0)  # A lasting borrow keeps it.


def test_a_borrow_lasts_only_while_its_teammate_stays_out(store):
    from courtside import autopilot, fraud_watch
    fraud_watch.init(store.db)
    now = datetime(2026, 11, 8, 20, tzinfo=timezone.utc)
    def freeze(pid, back):
        flag = {'evidence': {'gain': 6.0, 'teammates': [{'id': 99, 'name': 'Chet', 'return_date': back,
                                                         'minutes_when_playing': 30.0}]}}
        store.db.execute('INSERT INTO fraud_watch_freezes VALUES(?,?,?,?)',
                         ('2026-11-08', pid, now.isoformat(), json.dumps({'flags': {'borrowed_role': flag}})))
    freeze(1, '2026-12-31'); freeze(2, '2026-11-10')
    evidence = autopilot.borrowed_evidence(store.db, [1, 2, 3], now)
    assert set(evidence) == {1, 2}
    assert autopilot.lasting('2026-11-08', evidence[1]) and not autopilot.lasting('2026-11-08', evidence[2])


def test_autopilot_minutes_tripwire_demotes_on_positive_trailing_gap(store):
    from courtside import autopilot
    minutes_trend.init(store)

    def frozen_row(pid, trend, baseline, actual):
        tip = TIP-timedelta(days=1+pid % 5)
        row = {'version': minutes_trend.VERSION, 'player_id': pid, 'captured_at': (tip-timedelta(hours=2)).isoformat(),
               'tipoff': tip.isoformat(), 'event_id': f'f{pid}', 'day': minutes_trend.et_day(tip), 'scoring': SCORING,
               'mean_if_play': trend, 'baseline_if_play': baseline, 'baseline': 30, 'projected_minutes': 30}
        store.db.execute('INSERT INTO minutes_trend_forecasts VALUES(?,?,?,?,?,?,?)',
                         (ACCOUNT['id'], 2027, pid, row['event_id'], row['tipoff'], row['captured_at'], json.dumps(row)))
        box = {'stats': {'0': actual}, 'dnp': False, 'minutes': 30, 'event_id': f'f{pid}', 'tipoff': tip.isoformat(),
               'observed_at': (tip+timedelta(hours=3)).isoformat(), 'starter': True}
        store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', (ACCOUNT['id'], 2027, pid, f'f{pid}', json.dumps(box)))

    for pid in range(100, 100+autopilot.MINUTES_TRIP_ROWS-1):
        frozen_row(pid, 15.0, 20.0, 20.0)  # Trend misses by 5, baseline is exact.
    base = {1: (30.0, 30.0)}
    thin = autopilot.minutes_read(store.db, ACCOUNT['id'], 2027, TIP, base, enabled=True)
    assert thin['status'] == 'ok' and thin['tripwire']['rows'] == autopilot.MINUTES_TRIP_ROWS-1
    frozen_row(999, 15.0, 20.0, 20.0)
    demoted = autopilot.minutes_read(store.db, ACCOUNT['id'], 2027, TIP, base, enabled=True)
    assert demoted['status'] == 'demoted' and demoted['players'] == {}
    assert autopilot.apply_minutes([{'id': 1, 'projection': 27.0}], demoted)[0]['projection'] == 27.0


def test_autopilot_config_accepts_only_on_or_off_minutes_trend():
    from courtside import autopilot
    assert autopilot.parse({})['minutes_trend'] == 'on'
    assert autopilot.parse({'minutes_trend': 'off'})['minutes_trend'] == 'off'
    with pytest.raises(autopilot.ConfigError):
        autopilot.parse({'minutes_trend': 'maybe'})
