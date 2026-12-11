"""fraud-watch-v1: each flag, the score, prospective scoring, autopilot protection.
Synthetic box lines and fakes only; no network or model calls."""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

import test_autopilot as ta
from courtside import autopilot, autopilot_live, fraud_watch as fw
from courtside.storage import SQLiteStore

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 11, 6, 18, tzinfo=timezone.utc)
SCORING = [{'stat_id': 0, 'points': 1.0}]
RATES = {'ts': .57, 'three': .35, 'rate_p75': 1.1, 'rate_players': 200}


def game(i, minutes=30, pts=15, fga=12, fta=2, made3=1, att3=3, pid=7, days_ago=None, dnp=False):
    tip = NOW - timedelta(days=days_ago if days_ago is not None else 20 - i)
    return {'event_id': f'e{i}', 'tip': tip, 'observed': tip + timedelta(hours=3), 'day': tip.date().isoformat(),
            'dnp': dnp, 'minutes': 0 if dnp else minutes, 'starter': False, 'pid': pid,
            'stats': {0: pts, 17: made3}, 'fga': fga, 'three_pa': att3, 'fta': fta}


def blowout(minutes, junk, near=0.0, flag=None, team='1', name='Ann Able'):
    return {'name': name, 'team_id': team, 'box_minutes': minutes, 'garbage_minutes': junk, 'near_minutes': near,
            'flag': flag}


# -- flags ------------------------------------------------------------------------------------

def test_garbage_minutes_reuses_garbage_v1_rows_and_caps_at_box_minutes():
    recent = [game(i, minutes=20) for i in range(3)]
    rows = {'e0': {7: blowout(20, 8, 4, 'ambiguous')}, 'e1': {7: blowout(20, 0)}, 'e2': {7: blowout(20, 30, 0, 'garbage')}}
    flag = fw.garbage_flag(recent, rows)
    # e2's play-by-play overshoots: 30 garbage minutes count as its 20 box minutes.
    assert flag['evidence']['garbage_minutes'] == 28 and flag['evidence']['near_minutes'] == 4
    assert flag['evidence']['garbage_games'] == 1 and flag['severity'] == 1.0
    assert flag['evidence']['clean_minutes_per_game'] == round((60 - 32) / 3, 1)
    assert fw.garbage_flag(recent, {'e0': {7: blowout(20, 1)}}) is None
    assert fw.garbage_flag(recent, {}) is None  # No garbage-v1 rows: no evaluation.


def test_shooting_luck_shrinks_small_samples():
    prior = [game(i, pts=13, fga=12, fta=0) for i in range(8)]          # TS .54 on 96 attempts.
    hot = [game(10 + i, pts=24, fga=14, fta=2) for i in range(5)]       # TS ~.81 on ~74 attempts.
    flag = fw.shooting_flag(prior, hot, RATES)
    ts = flag['evidence']['ts']
    assert ts['recent'] > .8 and .53 < ts['baseline'] < .57 and ts['z'] >= fw.LUCK_Z and 0 < flag['severity'] <= 1
    assert fw.shooting_flag(prior, hot[:1], RATES) is None               # 14.9 attempts: too few to call.
    warm = [game(10 + i, pts=16, fga=13, fta=1) for i in range(5)]
    assert fw.shooting_flag(prior, warm, RATES) is None                  # Within noise of his prior.
    threes = [game(10 + i, pts=14, fga=12, fta=0, made3=4, att3=7) for i in range(4)]
    assert set(fw.shooting_flag(prior, threes, RATES)['evidence']) >= {'three'}


def test_low_minutes_high_rate_needs_a_top_quartile_rate_on_thin_or_unstable_minutes():
    thin = [game(i, minutes=12, pts=18) for i in range(4)]
    flag = fw.rate_flag(thin, SCORING, RATES)
    assert flag['evidence']['fpts_per_minute'] == 1.5 and flag['evidence']['minutes_per_game'] == 12 and flag['severity'] == 1
    assert fw.rate_flag([game(i, minutes=32, pts=48) for i in range(4)], SCORING, RATES) is None  # Stable starter.
    unstable = [game(i, minutes=m, pts=m * 1.3) for i, m in enumerate((10, 34, 12, 36))]
    assert fw.rate_flag(unstable, SCORING, RATES)['evidence']['minutes_cv'] > fw.MINUTES_CV
    assert fw.rate_flag([game(i, minutes=12, pts=10) for i in range(4)], SCORING, RATES) is None  # Ordinary rate.


def borrowed_data(*, teammate_played_last=False, status='Out', returns='2026-11-08', absences=None):
    """Team '1': teammate 9 averaged 30 minutes, then sat the last two games while 7's minutes rose."""
    blowouts, schedule = {}, {}
    for i in range(6):
        e = f'e{i}'
        schedule[e] = {'start': (NOW - timedelta(days=12 - 2 * i)).isoformat(), 'home_id': '1', 'away_id': '2'}
        rows = {7: blowout(14 if i < 4 else 26, 0)}
        if i < 4 or (i == 5 and teammate_played_last):
            rows[9] = blowout(30, 0, name='Bo Big')
        blowouts[e] = rows
    feed = {9: {'name': 'Bo Big', 'team': 1, 'status': status, 'return_date': returns}} if status else {}
    return {'garbage': blowouts, 'schedule': schedule, 'feed': feed, 'absences': absences or {}}


def borrowed(data):
    games = [{**game(i, minutes=14 if i < 4 else 26), 'event_id': f'e{i}'} for i in range(6)]
    return fw.borrowed_flag(7, games[4:], games[:4], {'projected_minutes': 15}, data, '2026-11-06')


def test_borrowed_role_needs_an_absent_regular_teammate_and_expires_when_he_returns():
    flag = borrowed(borrowed_data())
    mate, = flag['evidence']['teammates']
    assert mate['id'] == 9 and mate['minutes_when_playing'] == 30 and mate['missed_recent_games'] == 2
    assert flag['evidence']['days_to_return'] == 2 and flag['severity'] == 1.0  # Back within 3 days.
    assert borrowed(borrowed_data(teammate_played_last=True)) is None            # He is back.
    assert borrowed(borrowed_data(status='Day-To-Day')) is None                  # Not out.
    assert borrowed(borrowed_data(returns='2026-11-30'))['severity'] == .4        # A long absence: less fragile.
    absence = {9: {'absence_kind': 'personal', 'start_date': '2026-11-03', 'expected_games': 3}}
    via_answer = borrowed(borrowed_data(status=None, absences=absence))
    assert via_answer['evidence']['teammates'][0]['absence_kind'] == 'personal'
    limited = {9: {'absence_kind': 'minutes_limit', 'start_date': '2026-11-03', 'expected_games': 0}}
    assert borrowed(borrowed_data(status=None, absences=limited)) is None


def vacated_row(state='borrowed', *, gain=8.0, rotation_share=0.25, end='2026-11-08'):
    return {'gain': gain, 'state': state, 'rotation_share': rotation_share, 'ends': {'date': end, 'basis': 'ESPN'},
            'sources': [{'id': 9, 'name': 'Bo Big', 'share': 1 - rotation_share, 'kind': 'injury',
                         'return_date': end, 'basis': 'ESPN'}] if state != 'rotation' else [],
            'line': 'shown'}


def role(data, pid=7):
    games = [{**game(i, minutes=14 if i < 4 else 26), 'event_id': f'e{i}'} for i in range(6)]
    return fw.role_flag(pid, games[4:], games[:4], {'projected_minutes': 15}, data, '2026-11-06')


def test_v11_borrowed_role_reads_vacated_and_falls_back_to_its_own_pick(monkeypatch):
    monkeypatch.delenv('COURTSIDE_FRAUD_WEIGHTS', raising=False)
    # Vacated calls the gain a rotation change: no borrowed role, though v1's pick finds an absent regular.
    assert role({**borrowed_data(), 'vacated': {7: vacated_row('rotation', rotation_share=1.0)}}) is None
    flag = role({**borrowed_data(), 'vacated': {7: vacated_row()}})
    # Only the attributed 6 of 8 minutes count, and Bo Big is back in 2 days: full timing.
    assert flag['evidence']['basis'] == 'vacated-v1' and flag['evidence']['borrowed_minutes'] == 6.0
    assert flag['severity'] == .75 and 'back 2026-11-08' in flag['reason']
    assert role({**borrowed_data(), 'vacated': {7: vacated_row(end=None)}})['severity'] == round(.6 * .75, 3)
    # Not evaluated by vacated (or no fresh freeze at all): v1's own pick, labeled.
    assert role({**borrowed_data(), 'vacated': {}})['evidence']['basis'] == 'legacy'
    assert role({**borrowed_data(), 'vacated': None})['evidence']['basis'] == 'legacy'
    monkeypatch.setenv('COURTSIDE_FRAUD_WEIGHTS', 'v1')  # Rollback: v1's pick even with a vacated row.
    assert role({**borrowed_data(), 'vacated': {7: vacated_row('rotation', rotation_share=1.0)}})['severity'] == 1.0


def test_v11_garbage_minutes_is_shown_without_weight_and_v1_restores_it(monkeypatch):
    flags = {'garbage_minutes': {'severity': 1.0}, 'tiny_sample': {'severity': 1.0}}
    monkeypatch.delenv('COURTSIDE_FRAUD_WEIGHTS', raising=False)
    assert fw.fragility(flags) == fw.WEIGHTS_V1['tiny_sample']
    row = {'name': 'Ann', 'fragility': fw.fragility(flags), 'flags': flags}
    assert fw.summary({7: row})['7']['flags'] == ['tiny_sample']  # Autopilot never sees an unweighted flag.
    assert fw.summary({7: {**row, 'fragility': 0, 'flags': {'garbage_minutes': {}}}}) == {}
    monkeypatch.setenv('COURTSIDE_FRAUD_WEIGHTS', 'v1')
    assert fw.fragility(flags) == round(1 - (1 - .45) * (1 - .35), 3)
    assert fw.summary({7: {**row, 'fragility': .6}})['7']['flags'] == ['garbage_minutes', 'tiny_sample']


def test_tiny_sample_counts_the_games_behind_the_uptick():
    steady = [game(i, pts=15) for i in range(8)]
    two = steady[:6] + [game(6, pts=26), game(7, pts=28)]
    flag = fw.tiny_flag(two[-5:], two, 15.0, SCORING)
    assert flag['evidence']['uptick_games'] == 2 and flag['severity'] == .8
    sustained = steady[:3] + [game(3 + i, pts=26) for i in range(5)]
    assert fw.tiny_flag(sustained[-5:], sustained, 15.0, SCORING) is None   # Five games: not tiny.
    assert fw.tiny_flag(steady[-5:], steady, 15.0, SCORING) is None          # No uptick at all.
    rookie = [game(0, pts=20), game(1, pts=22)]
    assert fw.tiny_flag(rookie, rookie, None, SCORING)['evidence']['uptick_games'] == 2
    assert fw.tiny_flag([game(0, pts=4)], [game(0, pts=4)], None, SCORING) is None


def test_fragility_combines_weighted_severities_between_zero_and_one():
    assert fw.fragility({}) == 0
    one = fw.fragility({'borrowed_role': {'severity': 1.0}})
    assert one == fw.WEIGHTS['borrowed_role']
    every = fw.fragility({name: {'severity': 1.0} for name in fw.FLAGS})
    assert one < every < 1


# -- runs, the saved table and prospective scoring ---------------------------------------------------

@pytest.fixture
def store(tmp_path):
    from courtside import breakouts, minutes_trend
    store = SQLiteStore(tmp_path / 'courtside.sqlite3')
    store.db.execute("INSERT INTO accounts VALUES('a','ESPN',1,2027,x'00')")
    breakouts.init(store)
    minutes_trend.init(store)
    store.db.execute('INSERT INTO breakout_forecasts(account_id,season,player_id,event_id,tipoff,payload) '
                     'VALUES(?,?,?,?,?,?)', ('a', 2027, 1, 'x', NOW.isoformat(), json.dumps({'scoring': SCORING})))
    store.db.commit()
    yield store
    store.close()


def box(store, pid, i, tip, *, minutes=30, pts=15, fga=12, fta=2):
    row = {'event_id': f'{pid}-{i}', 'tipoff': tip.isoformat(), 'observed_at': (tip + timedelta(hours=3)).isoformat(),
           'dnp': False, 'minutes': minutes, 'fga': fga, 'three_pa': 3, 'fta': fta, 'stats': {'0': pts, '17': 1}}
    store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('a', 2027, pid, row['event_id'], json.dumps(row)))
    store.db.commit()


def test_run_saves_flagged_players_append_only_and_autopilot_reads_them(store, tmp_path):
    for i in range(8):
        box(store, 1, i, NOW - timedelta(days=20 - i), minutes=12, pts=20)  # Top-rate bench minutes.
        box(store, 2, i, NOW - timedelta(days=20 - i), minutes=34, pts=30)
    result = fw.run(store, NOW, stats_file=tmp_path / 'absent.sqlite3')
    assert result['status'] == 'ok' and result['evaluated'] == 2 and result['flagged'] >= 1 and result['appended']
    read = autopilot.fraud_read(store.db, NOW + timedelta(hours=1))
    assert read['status'] == 'ok' and 'low_minutes_high_rate' in read['players'][1]['flags']
    assert 0 < read['players'][1]['fragility'] < 1
    again = fw.run(store, NOW + timedelta(minutes=30), stats_file=tmp_path / 'absent.sqlite3')
    assert not again['appended'] and again['frozen'] == 0  # Same result, same day: nothing new.
    assert fw.run(store, NOW + fw.HEARTBEAT, stats_file=tmp_path / 'absent.sqlite3')['appended']  # Heartbeat.
    assert autopilot.fraud_read(store.db, NOW + timedelta(hours=autopilot.FRAUD_FRESH_HOURS + 7))['status'] == 'unavailable'
    assert autopilot.fraud_read(store.db, NOW - timedelta(hours=1))['reason'] == 'no fraud-watch run yet'
    for table in ('fraud_watch_runs', 'fraud_watch_freezes'):  # Outcomes share the same triggers (init).
        for sql in (f'DELETE FROM {table}', f'UPDATE {table} SET computed_at=1'):
            with pytest.raises(Exception, match='append only'):
                store.db.execute(sql)


def test_missing_table_means_no_protection_and_no_block(tmp_path):
    store = SQLiteStore(tmp_path / 'empty.sqlite3')
    read = autopilot.fraud_read(store.db, NOW)
    assert read['status'] == 'unavailable' and read['players'] == {}
    pool = [ta.card(10, 24)]
    assert autopilot.apply_fraud(pool, read)[0]['projection'] == 24 and not autopilot.apply_fraud(pool, read)[0]['fraud_blocked']
    store.close()


def test_flags_are_scored_prospectively_against_unflagged_players(store, tmp_path):
    for i in range(8):
        box(store, 1, i, NOW - timedelta(days=20 - i), minutes=12, pts=20)
        box(store, 2, i, NOW - timedelta(days=20 - i), minutes=34, pts=30)
    fw.run(store, NOW, stats_file=tmp_path / 'absent.sqlite3')
    assert fw.settle(store.db, NOW + timedelta(days=1)) == 0  # No later games yet.
    for i in range(3):
        tip = NOW + timedelta(days=1 + i)
        box(store, 1, 10 + i, tip, minutes=10, pts=10)   # Faded.
        box(store, 2, 10 + i, tip, minutes=34, pts=30)   # Held.
    assert fw.settle(store.db, NOW + timedelta(days=5)) == 2
    outcomes = {pid: json.loads(raw) for pid, raw in store.db.execute('SELECT player_id,payload FROM fraud_watch_outcomes')}
    assert outcomes[1]['fade'] == 1 and outcomes[1]['delta'] == -10 and outcomes[2]['fade'] == 0
    card = fw.scorecard(store.db)
    rate = card['flags']['low_minutes_high_rate']
    assert card['control'] == 1 and rate['scored'] == 1 and rate['fade_rate'] == 1 and rate['control_fade_rate'] == 0
    assert rate['gap']['mean'] == -10 and rate['predicts_fades'] is False and rate['status'] == 'unproven'


def test_a_freeze_without_later_games_voids_after_the_settle_window():
    freeze = {'recent': {'last_tip': NOW.isoformat(), 'fpts': 20.0}, 'flags': {}, 'fragility': 0}
    assert fw.outcome(freeze, [], SCORING, NOW + timedelta(days=3)) is None
    assert fw.outcome(freeze, [], SCORING, NOW + timedelta(days=fw.SETTLE_DAYS + 1))['status'] == 'void'


# -- autopilot: protection only --------------------------------------------------------------------

def fraud(rows, status='ok'):
    return {'version': autopilot.FRAUD_VERSION, 'status': status, 'players': rows}


def test_apply_fraud_discounts_and_blocks_free_agents_only():
    pool = [{**ta.card(10, 24), 'projection_pre_pundit': 22}, ta.card(11, 22), ta.card(12, 20)]
    out = {c['id']: c for c in autopilot.apply_fraud(pool, fraud({10: {'fragility': .4, 'flags': ['tiny_sample']},
                                                                 12: {'fragility': .7, 'flags': ['borrowed_role']}}))}
    assert out[10]['projection'] == pytest.approx(24 * .8) and out[10]['projection_pre_pundit'] == pytest.approx(22 * .8)
    assert out[10]['fraud_factor'] == .8 and not out[10]['fraud_blocked']
    assert out[11]['projection'] == 22 and out[11]['fraud_factor'] == 1.0
    assert out[12]['fraud_blocked'] and out[12]['projection'] == pytest.approx(20 * .65)
    assert autopilot.apply_fraud(pool, fraud({10: {'fragility': .4, 'flags': []}}, status='unavailable'))[0]['projection'] == 24


def seed(store, rows, at=ta.NOW):
    fw.init(store.db)
    store.db.execute('INSERT INTO fraud_watch_runs(computed_at,digest,payload) VALUES(?,?,?)',
                     ((at - timedelta(hours=1)).isoformat(), 'd', json.dumps({'version': fw.VERSION, 'players': rows})))
    store.db.commit()


@pytest.fixture
def store_ap(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr(Path, 'home', classmethod(lambda cls: tmp_path))
    monkeypatch.setattr(autopilot.subprocess, 'run', lambda *a, **k: (_ for _ in ()).throw(AssertionError('no notify')))
    db = SQLiteStore()
    db.save_account({'id': 'acct', 'label': 'test', 'league_id': 1, 'season': ta.SEASON,
                     'swid': ta.SWID, 'espn_s2': 'secret-cookie'})
    db.set_preference(autopilot.CONFIG_KEY, ta.FIXTURE)
    db.db.execute('INSERT INTO season_schedules VALUES(?,?,?,?)', (ta.SEASON, ta.NOW.isoformat(), ta.NOW.isoformat(),
        json.dumps({'days': {(ta.NOW.date()+timedelta(days=i)).isoformat(): [] for i in range(30)}})))
    db.db.commit()
    yield db
    db.close()


@pytest.fixture
def account_ap(store_ap):
    return store_ap.get_account()


def test_blocked_add_leaves_the_planner_pool_and_the_run_journals_it(store_ap, account_ap):
    seed(store_ap, {'10': {'name': 'Streamer', 'fragility': .75, 'flags': ['borrowed_role', 'tiny_sample']}})
    result = ta.run(store_ap, account_ap, ta.FakeClient())
    assert (result['step'] or {}).get('add', {}).get('id') != 10
    assert result['status'] == 'skip'  # FA Two is next best and falls short of min_gain: nothing forced.
    journal = result['fraud_watch']
    assert journal['status'] == 'ok' and journal['players']['10']['blocked'] and journal['block'] == autopilot.FRAUD_BLOCK
    # Protection only: no drop was forced and the hold list kept every hold it had without fraud evidence.
    assert {1, 2, 4, 5} <= set(autopilot.latest_hold_list(store_ap, 'acct')['holds'])


def test_discounted_add_still_needs_to_clear_every_guard_on_the_discounted_value(store_ap, account_ap):
    seed(store_ap, {'10': {'name': 'Streamer', 'fragility': .3, 'flags': ['tiny_sample']}})
    result = ta.run(store_ap, account_ap, ta.FakeClient())
    guard = next(g for g in result['guards'] if g['name'] == 'fraud_watch')
    assert guard['ok'] and 'x 0.85' in guard['detail']
    assert result['status'] == 'shadow_swap' and result['step']['add']['id'] == 10  # Still clears at 0.85.
    assert result['step']['add']['fraud_factor'] == .85 and result['step']['add']['projection'] == pytest.approx(24 * .85)


def test_decide_guard_refuses_a_blocked_add_even_if_the_planner_offers_it():
    step = {'add': {**ta.card(10, 24), 'fragility': .8, 'fraud_blocked': True}, 'drop': ta.card(3, 12, on_team=3),
            'effective_date': '2026-11-03'}
    from courtside import add_path
    plan = {'version': add_path.VERSION, 'status': 'shadow', 'today_action': {'kind': 'add', 'steps': [step]},
            'budget': {'remaining': 5, 'reserve_adds': 0}, 'lock': {}, 'plan': {'gain': 30, 'pool_x08_gain': 10}}
    decision = autopilot.decide(plan, [], roster=[ta.card(3, 12, on_team=3)], pool=[step['add']], days=[],
                                payload={'settings': {'rosterSettings': {'lineupSlotCounts': {'0': 1, '12': 1}}}},
                                now=ta.NOW, shrink=1.0, cfg=ta.CFG, history={k: set() for k in (
                                    'live_dropped', 'shadow_dropped', 'live_adds', 'shadow_adds')} | {
                                    'shadow_today': 0, 'live_today': 0}, mode='shadow', hold_fresh=True,
                                fa_bias={'status': 'ok', 'bias': 0, 'n': 30, 'dates': 3}, cooldown=set())
    guard = next(g for g in decision['guards'] if g['name'] == 'fraud_watch')
    assert not guard['ok'] and guard['blocks'] and decision['action'] != 'swap'


def test_final_gate_aborts_when_fraud_evidence_for_the_add_changes(store_ap, account_ap):
    ta.live(store_ap)
    client = ta.FakeClient()
    result = ta.gated_run(store_ap, account_ap, client,
                          lambda fake: seed(store_ap, {'10': {'name': 'Streamer', 'fragility': .9, 'flags': ['garbage_minutes']}},
                                            at=ta.NOW + timedelta(minutes=1)))
    assert result['status'] == 'skip' and 'Fraud-watch evidence' in result['reason'], result['reason']
    assert client.posts == []


def test_push_names_the_guard_only():
    from courtside import autopilot_push
    run = {'status': 'skip', 'mode': 'shadow', 'started_at': ta.NOW.isoformat(), 'step': {'add': {'name': 'Streamer'}, 'drop': {'name': 'Fringe'}},
           'guards': [{'name': 'fraud_watch', 'ok': False, 'blocks': True, 'detail': 'Add fragility 0.8 (block at 0.6)'}],
           'reason': 'fraud_watch: Add fragility 0.8'}
    text = json.dumps(autopilot_push.message(run))
    assert 'fraud watch check' in text and '0.8' not in text and '0.6' not in text

def test_eye_test_route_shows_fraud_watch_beside_the_player(store, tmp_path):
    from courtside import eye_test, pundits
    pundits.init(store.db)
    for i in range(8):
        box(store, 1, i, NOW - timedelta(days=20 - i), minutes=12, pts=20)
    report = eye_test.report(store, NOW, lines_file=tmp_path / 'absent.sqlite3')
    note = report['players']['1']['fraud_watch']
    assert 'low_minutes_high_rate' in note['flags'] and note['reasons']['low_minutes_high_rate'].endswith(')')
    assert report['fraud_watch']['read_only'] and report['fraud_watch']['players'][0]['id'] == 1
    assert 'by_id' not in report['fraud_watch']


def test_replay_scores_the_low_minutes_flag_against_steady_minutes_at_the_same_rate():
    def player(pid, minutes, before, after):
        return [game(i, minutes=minutes, pts=before, pid=pid, days_ago=15 - i) for i in range(10)] + \
               [game(10 + i, minutes=minutes, pts=after, pid=pid, days_ago=4 - i) for i in range(3)]
    lines = {1: player(1, 12, 24, 12),           # Top rate on 12 minutes: flagged; then halves.
             2: player(2, 30, 45, 40),           # Same top-quartile rate on steady minutes: the fair control.
             **{pid: player(pid, 30, 15, 15) for pid in range(3, 7)}}
    r = fw.replay_rate(lines, SCORING, [NOW - timedelta(days=5)], NOW)
    assert (r['flagged']['rows'], r['high_rate_control']['rows'], r['control']['rows']) == (1, 1, 5)
    assert (r['flagged']['mean_delta'], r['high_rate_control']['mean_delta']) == (-12.0, -5.0)
    assert r['flagged']['fade_rate'] == 1.0 and r['gap_vs_high_rate']['mean'] == -7.0
    # Games after the replay day never shape the flag: the window ends before it.
    assert fw.replay_days('2026-10-20', NOW)[0] == datetime(2026, 10, 27, 10, tzinfo=timezone.utc)
