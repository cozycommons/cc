"""playbook-v1 on synthetic pools, activity and freezes: no ESPN, credentials or local data."""
import json
import sqlite3
import sys
from datetime import datetime, timedelta, timezone

from courtside import analytics_context, cli, minutes_trend, playbook, saved_evidence
from courtside.storage import SQLiteStore

T0 = datetime(2026, 11, 2, 18, tzinfo=timezone.utc)


def card(pid, projection=20, change=0.0, owned=5.0, games=2, status='FREEAGENT', injury='ACTIVE'):
    return {'id': pid, 'name': f'P{pid}', 'projection': projection, 'percent_change': change, 'percent_owned': owned,
            'games_remaining_matchup': games, 'status': status, 'injury': injury}


def test_backtest_ranks_each_rival_add_on_the_last_fresh_pool_and_beats_random_only_if_it_does():
    pool = [card(1, change=3), card(2, change=1), card(3, projection=40), card(4, injury='OUT', change=9)]
    snapshots = [(T0, pool), (T0 + timedelta(hours=10), pool)]
    adds = [{'at': T0 + timedelta(hours=1), 'team_id': 7, 'id': 1, 'name': 'P1', 'kind': 'ADD'},
            {'at': T0 + timedelta(hours=8), 'team_id': 7, 'id': 2, 'name': 'P2', 'kind': 'ADD'},   # Pool 8h old.
            {'at': T0 + timedelta(hours=11), 'team_id': 12, 'id': 99, 'name': 'X', 'kind': 'ADD'}]
    rows = playbook.backtest(snapshots, adds)
    assert [r['status'] for r in rows] == ['ranked', 'no fresh pool', 'outside saved pool']
    assert rows[0]['ranks']['rising % owned'] == 1 and rows[0]['ranks']['projection'] == 2  # OUT players never rank.
    rates = playbook.hit_rates(rows)
    assert rates['adds'] == 1 and rates['random'][1] == round(1 / 3, 3) and rates['rising % owned'][1] == 1.0
    assert playbook.best_rule(rates) == 'rising % owned'
    [top] = playbook.board(pool, 'rising % owned', {1}, k=1)
    assert top['id'] == 1 and top['contested']


def minutes_row(pid, pred, espn=20, recent=20, recent3=22, mean=20, base=16, games=5, availability='FREEAGENT'):
    return {'player_id': pid, 'name': f'P{pid}', 'availability': availability, 'injury_at_capture': 'ACTIVE',
            'projected_minutes': espn, 'minutes_pred': pred, 'recent_minutes': recent, 'recent3_minutes': recent3,
            'recent_games': games, 'mean_if_play': mean, 'baseline_if_play': base}


def test_a_flier_needs_rising_lasting_minutes_and_enough_points():
    minutes = {1: minutes_row(1, 25), 2: minutes_row(2, 25), 3: minutes_row(3, 21),
               4: minutes_row(4, 25, mean=10), 5: minutes_row(5, 25, recent3=15), 6: minutes_row(6, 25, availability='ONTEAM')}
    rows = {r['id']: r for r in playbook.fliers(minutes, {2: ['borrowed_role', 'garbage_minutes']})}
    assert rows[1]['riser'] and rows[1]['edge'] == 4
    assert rows[2]['flags'] == ['borrowed_role'] and not rows[2]['riser']   # Borrowed role: not a lasting rise.
    assert not rows[3]['riser'] and not rows[4]['riser'] and not rows[5]['riser']  # Under 1.1x, under the floor, fading.
    assert 6 not in rows


def test_freezes_score_fliers_against_the_control_after_the_horizon():
    db = sqlite3.connect(':memory:')
    playbook.init(db)
    account = {'id': 'a', 'season': 2027}
    freeze = {'version': playbook.VERSION, 'kind': 'flier', 'horizon_days': 14,
              'fliers': [{'id': 1, 'name': 'Up', 'baseline': 16}], 'control': [{'id': 2, 'name': 'Flat', 'baseline': 16}]}
    saved_evidence.append(db, playbook.TABLE, account, T0.isoformat(), '2026-11-02', 0, freeze)
    tip = lambda d: T0 + timedelta(days=d)
    game = lambda d, pts: {'tip': tip(d), 'dnp': False, 'minutes': 30, 'stats': {0: pts}}
    lines = {1: [game(2, 24), game(4, 20), game(20, 99)], 2: [game(3, 15)]}
    pts = lambda stats, scoring: stats[0]
    early = playbook.score(db, 'a', 2027, T0 + timedelta(days=5), lines, pts, [])
    assert early['scored'] == 0 and not early['freezes'][0]['complete']
    done = playbook.score(db, 'a', 2027, T0 + timedelta(days=15), lines, pts, [])['freezes'][0]
    assert (done['flier_excess'], done['control_excess'], done['control_n']) == (6.0, -1.0, 1)  # Day 20 is past the horizon.


def test_herd_compares_each_rules_top_five_with_the_rest_of_the_same_pool():
    pool = [card(i, projection=20, change=10 - i) for i in range(1, 9)] + [card(99, change=50, injury='OUT')]
    tip = T0 + timedelta(days=1)
    lines = {i: [{'tip': tip, 'dnp': False, 'minutes': 30, 'stats': {0: 30 if i <= 5 else 10}}] for i in range(1, 9)}
    points = lambda stats, scoring: stats[0]
    result = playbook.herd([(T0, pool), (T0 + timedelta(hours=1), pool)], lines, points, [], T0 + timedelta(days=3))
    assert len(result['days']) == 1                               # One pool per Pacific day.
    x = result['summary']['rising % owned']
    assert (x['top_ppg'], x['rest_ppg'], x['top_excess'], x['top_wins']) == (30, 10, 10, 1)
    assert playbook.herd([(T0, pool)], lines, points, [], T0 + timedelta(days=1))['days'] == []   # Too young.


def test_a_role_borrowed_from_a_teammate_out_for_weeks_can_be_a_flier():
    def teammate(back, minutes=30):
        return {'name': 'Starter', 'return_date': back, 'minutes_when_playing': minutes}
    day = '2026-11-08'
    long = {'gain': 10.0, 'teammates': [teammate('2026-12-20')]}
    short = {'gain': 10.0, 'teammates': [teammate('2026-11-10')]}
    thin = {'gain': 10.0, 'teammates': [teammate('2026-12-20', minutes=6), teammate('2026-11-10')]}
    assert playbook.lasting(day, long) and not playbook.lasting(day, short) and not playbook.lasting(day, thin)
    assert not playbook.lasting(day, {'gain': 10.0, 'teammates': [teammate(None)]})        # Undated: not known to last.
    minutes = {1: minutes_row(1, 25), 2: minutes_row(2, 25)}
    flags = {1: ['borrowed_role'], 2: ['borrowed_role']}
    rows = {r['id']: r for r in playbook.fliers(minutes, flags, {1: (day, long), 2: (day, short)})}
    assert rows[1]['riser'] and rows[1]['lasting_borrow'] and rows[2]['flags'] == ['borrowed_role']


def test_pundit_lead_says_whether_the_league_added_after_or_before_the_take():
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE league_activity (account_id, season, occurred_at, event_id, payload)')
    db.execute('CREATE TABLE pundit_takes (creator, player_id, published_at, payload)')
    def add(hours, pid):
        at = T0 + timedelta(hours=hours)
        db.execute('INSERT INTO league_activity VALUES (?,?,?,?,?)', ('a', 2027, at.isoformat(), str(hours), json.dumps(
            {'date': at.timestamp() * 1000, 'actions': [{'kind': 'ADD', 'team_id': 5, 'player_id': pid}]})))
    def take(hours, pid, stance='add'):
        db.execute('INSERT INTO pundit_takes VALUES (?,?,?,?)', ('Pundit', pid, (T0 + timedelta(hours=hours)).isoformat(),
                                                               json.dumps({'stance': stance, 'player_name': f'P{pid}'})))
    add(10, 1), take(0, 1)            # League followed 10h later.
    add(0, 2), take(30, 2)            # Pundit 30h late.
    take(0, 3)                        # Nobody followed.
    take(0, 4, stance='drop'), add(5, 4)   # Not an add take.
    result = playbook.pundit_lead(db, 'a', 2027, T0 - timedelta(days=1))
    assert {r['player_id']: r['verdict'] for r in result['takes']} == {1: 'ahead', 2: 'behind', 3: 'not followed'}
    assert result['creators']['Pundit'] == {'takes': 3, 'ahead': 1, 'behind': 1, 'not followed': 1, 'median_lead_hours': -10.0}


def test_board_freezes_score_rival_takes_and_the_players_our_engine_passed_on():
    db = sqlite3.connect(':memory:')
    playbook.init(db)
    account = {'id': 'a', 'season': 2027}
    # The engine's own saved plans: player 1 planned, player 2 weighed and passed.
    db.execute('CREATE TABLE add_path_plans (account_id, season, captured_at, payload)')
    db.execute('CREATE TABLE next_week_plans (account_id, season, captured_at, payload)')
    db.execute('INSERT INTO add_path_plans VALUES (?,?,?,?)', ('a', 2027, T0.isoformat(), json.dumps(
        {'plan': {'steps': []}, 'pool': {'candidates': [1, 2]}})))
    db.execute('INSERT INTO next_week_plans VALUES (?,?,?,?)', ('a', 2027, T0.isoformat(), json.dumps({'steps': [{'add_id': 1}]})))
    assert playbook.engine_view(db, 'a', 2027) == ({1}, {1, 2})
    freeze = {'version': playbook.VERSION, 'kind': 'board', 'rule': 'rising % owned', 'horizon_days': 7,
              'board': [{'id': 1, 'name': 'Ours', 'projection': 20, 'verdict': 'planned'},
                        {'id': 2, 'name': 'Burries', 'projection': 20, 'verdict': 'passed'}],
              'control': [{'id': 3, 'name': 'Rest', 'projection': 20, 'verdict': 'not weighed'}]}
    saved_evidence.append(db, playbook.BOARD_TABLE, account, T0.isoformat(), '2026-11-02', 0, freeze)
    game = lambda d, pts: {'tip': T0 + timedelta(days=d), 'dnp': False, 'minutes': 30, 'stats': {0: pts}}
    lines = {1: [game(1, 22)], 2: [game(1, 30), game(9, 99)], 3: [game(2, 18)]}
    adds = [{'at': T0 + timedelta(hours=5), 'id': 2}, {'at': T0 + timedelta(days=8), 'id': 1}]   # Day 8: too late.
    pts = lambda stats, scoring: stats[0]
    assert not playbook.score_board(db, 'a', 2027, T0 + timedelta(days=6), lines, pts, [], adds)['freezes'][0]['complete']
    f = playbook.score_board(db, 'a', 2027, T0 + timedelta(days=7), lines, pts, [], adds)['freezes'][0]
    assert (f['taken'], f['board_excess'], f['passed_excess'], f['control_excess']) == (1, 6.0, 10.0, -2.0)
    # pick-quality-v1: our plan's adds (planned at or before the freeze) against the board, same pool.
    assert (f['ours_ppg'], f['board_ppg'], f['control_ppg']) == (22.0, 26.0, 18.0)
    assert [r['name'] for r in f['ours']] == ['Ours']


def test_pick_quality_pairs_freezes_and_waits_for_twenty():
    row = lambda day, board, ours: {'complete': True, 'frozen_at': f'2026-{day}T13:00:00+00:00',
                                    'board_ppg': board, 'ours_ppg': ours}
    few = playbook.pick_quality([row('11-08', 24.0, 20.0), row('11-09', 22.0, 23.0),
                                 row('11-10', 25.0, None), row('12-22', 30.0, 10.0)])
    assert (few['paired'], few['board_minus_ours'], few['ours_better_days'], few['verdict']) == \
        (2, 1.5, 1, 'too few paired freezes')
    many = playbook.pick_quality([row(f'11-{d:02d}', 24.0, 20.0 + (d % 3)) for d in range(1, 26)])
    assert many['verdict'] == 'crowd beats ours' and many['interval_90'][0] > 0


def test_a_placeholder_date_can_still_mean_a_long_absence():
    assert playbook.reevaluation_days("He'll be re-evaluated in two weeks due to a right hamstring strain") == 14
    assert playbook.reevaluation_days('will be re-evaluated by medical staff in 3-to-4 months') == 90
    assert playbook.reevaluation_days('re-evaluated over the weekend') is None
    day = '2026-11-08'
    soon = {'gain': 10.0, 'teammates': [{'id': 7, 'name': 'Duren', 'return_date': '2026-11-09', 'minutes_when_playing': 30}]}
    assert playbook.lasting(day, soon) is None                                              # ESPN's next-game placeholder.
    assert playbook.lasting(day, soon, {7: {'rolled': 0, 'reevaluation_by': '2026-11-22'}})[1] == ['re-evaluation']
    assert playbook.lasting(day, soon, {7: {'rolled': 2, 'reevaluation_by': None}})[1] == ['date rolled']
    # 'Re-evaluated in two weeks' said on Oct 25 ends Nov 8: the window has run out, not restarted.
    assert playbook.lasting(day, soon, {7: {'rolled': 1, 'reevaluation_by': '2026-11-08'}}) is None


def test_severity_and_a_stated_timeline_count_but_only_where_allowed():
    from courtside import autopilot
    assert autopilot.timeline_days('Morant was given a four-week timetable after a Grade 2 strain') == 28
    assert autopilot.timeline_days('He is expected to miss four-to-six weeks') == autopilot.timeline_days('miss 4-6 weeks') == 28
    assert autopilot.timeline_days('Williams will be out for the rest of the season') == 180
    assert autopilot.timeline_days('He returned two weeks ago') is None
    day = '2026-11-08'
    soon = {'gain': 10.0, 'teammates': [{'id': 7, 'name': 'Chet', 'return_date': '2026-11-09', 'minutes_when_playing': 30}]}
    assert playbook.lasting(day, soon, {7: {'detail': 'Fracture'}})[1] == ['severity']
    assert playbook.lasting(day, soon, {7: {'detail': 'Strain'}}) is None                     # A strain is a 1-in-3 bet.
    assert playbook.lasting(day, soon, {7: {'timeline_by': '2026-12-06'}})[1] == ['timeline']
    # Autopilot counts only promoted triggers: the new two are display only.
    assert autopilot.lasting(day, soon, {7: {'detail': 'Fracture', 'timeline_by': '2026-12-06'}}, autopilot.PROMOTED) is None


def test_absence_signals_count_pushes_later_and_read_the_raw_comment():
    import zlib
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE injury_feed_snapshots (observed_at, payload, raw)')
    for hours, back in ((0, '2026-11-06'), (1, '2026-11-07'), (2, '2026-11-07'), (3, '2026-11-09')):
        raw = {'injuries': [{'injuries': [{'athlete': {'id': '7', 'links': [{'href': 'https://www.espn.com/nba/player/_/id/7/x'}]},
                                           'date': '2026-10-25T14:56Z',
                                           'shortComment': 'Out.', 'longComment': 'He will be re-evaluated in two weeks.'}]}]}
        db.execute('INSERT INTO injury_feed_snapshots VALUES (?,?,?)', ((T0 + timedelta(hours=hours)).isoformat(),
                   json.dumps({'players': {'7': {'status': 'Out', 'return_date': back}}}), zlib.compress(json.dumps(raw).encode())))
    assert playbook.absence_signals(db, T0 + timedelta(hours=5)) == {7: {'rolled': 2, 'reevaluation_by': '2026-11-08',
                                                                        'detail': None, 'timeline_by': None}}
    assert playbook.absence_signals(db, T0 + timedelta(hours=1, minutes=30))[7]['rolled'] == 1     # As of then.


def test_playbook_cli_uses_last_30_days_when_schedule_is_empty(monkeypatch, capsys):
    store = SQLiteStore()
    store.save_account({'id': 'a', 'season': 2027, 'league_id': 1, 'espn_s2': '', 'swid': ''})
    minutes_trend.init(store)
    playbook.init(store.db)
    store.close()
    monkeypatch.setattr(analytics_context, 'cached_schedule', lambda store, season: {})
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return T0

    monkeypatch.setattr(cli, 'datetime', Clock)
    starts = []

    def rival_adds(db, account_id, season, team, start):
        starts.append(start)
        return []

    monkeypatch.setattr(playbook, 'rival_adds', rival_adds)
    monkeypatch.setattr(sys, 'argv', ['courtside', 'playbook', '--json'])
    assert cli.main() == 0
    assert starts == [T0 - timedelta(days=30)] * 2
    assert 'form_rank' in json.loads(capsys.readouterr().out)
