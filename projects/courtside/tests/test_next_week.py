"""next-week-v1 on synthetic Radar snapshots: no ESPN, credentials, local data or network."""
import pytest
import json
import sqlite3
from datetime import timedelta

from pytest import approx

from courtside import next_week, saved_evidence
from test_whatif import AP, DATES, LIVE, NOW, PG, C, card, snapshot

LATER = [(NOW.date() + timedelta(days=i)).isoformat() for i in range(3, 10)]
FULL = {'lineupSlotCounts': {'0': 1, '4': 1, '11': 1, '12': 3, '13': 1},
        'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD'}
# Our team 1 plays this week and the first three days of next week; team 4 only next Thu–Sun.
DAYS = {**{d: [1] for d in DATES[:3]}, **{d: [1] for d in LATER[:3]}, **{d: [4] for d in LATER[3:]}}


def saved(pool=None, **changes):
    roster = [card(1, 30, 1, [PG]), card(2, 25, 1, [C]), card(3, 24, 1, [PG]), card(4, 22, 1, [PG]),
              card(5, 21, 1, [C]), card(6, 10, 5, [PG])]
    for p in roster:
        p.update(status='ONTEAM', on_team=1)
    pool = pool if pool is not None else [card(9, 18, 4, [PG], status='WAIVERS')]
    result = snapshot(roster, pool)
    result['league_settings'] = {'rosterSettings': FULL}
    result['rules'] = {'scaled_by_matchup_days': True, 'per_scoring_day_rate': 1.0, 'standard_week_cap': 7}
    result['waivers'] = {'players': [{'id': p['id'], 'clears_at': f'{LATER[0]}T07:59:00+00:00'}
                                     for p in pool if p.get('status') == 'WAIVERS']}
    return {**result, **changes}


def live(**changes):
    return {**LIVE, 'holds': {1, 2, 3, 4, 5}, **changes}


def test_plans_streams_into_next_weeks_empty_days_and_drops_only_unheld_players():
    result = next_week.plan(saved(), DAYS, live())
    assert result['week'] == {'from': LATER[0], 'through': LATER[-1]}
    assert result['budget']['cap'] == 7  # ESPN's rate x seven game days, fresh for next week.
    assert result['droppable'] == ['First P6']
    [step] = result['steps']
    assert step['date'] <= LATER[3] and (step['add_id'], step['drop_id'], step['waivers']) == (9, 6, True)
    assert result['gain'] == approx(4 * 18 * AP, abs=.05)  # Thu–Sun starts nobody of ours could fill.
    assert [d['starts'] for d in result['planned']] == [3, 3, 3, 1, 1, 1, 1]


def test_a_recent_drop_is_planned_back_only_at_or_above_the_hold_bar():
    # Owner 2026-11-21: re-adding a good player is fine; adding bums is not. No bar or ESPN-only value blocks.
    good = next_week.plan(saved(), DAYS, live(recent_drops={9}))  # Above the snapshot's 15.0 hold bar.
    assert [s['add_id'] for s in good['steps']] == [9]
    snapshot = saved()
    snapshot['add_plan'] = {**snapshot['add_plan'], 'basis': {**snapshot['add_plan']['basis'], 'hold_bar': 30.0}}
    assert next_week.plan(snapshot, DAYS, live(recent_drops={9}))['steps'] == []


def test_a_full_hold_list_plans_nothing_and_a_pending_claim_is_assumed():
    held = next_week.plan(saved(), DAYS, live(holds={1, 2, 3, 4, 5, 6}))
    assert held['steps'] == [] and held['droppable'] == [] and 'none' in next_week.text(held)
    claim = {'kind': 'waiver_claim', 'attempt_id': 'a', 'status': 'pending',
             'add': {'id': 8, 'name': 'First P8', 'waiver_process_date': (NOW + timedelta(days=1)).timestamp() * 1000},
             'drop': {'id': 6, 'name': 'First P6'}}
    pool = [card(8, 19, 4, [PG], status='WAIVERS'), card(9, 18, 4, [PG], status='WAIVERS')]
    result = next_week.plan(saved(pool), DAYS, live(), [claim])
    assert result['assumed_claims'] == [{'add': 'First P8', 'drop': 'First P6'}]
    assert result['steps'] == [] and result['droppable'] == ['First P8']  # He already fills Thu–Sun.
    stale = {**claim, 'add': {**claim['add'], 'waiver_process_date': 0}}
    assert next_week.plan(saved(pool), DAYS, live(), [stale])['assumed_claims'] == []


def test_score_reads_only_plans_frozen_before_the_week_opened(monkeypatch):
    db = sqlite3.connect(':memory:')
    next_week.init(db)
    account = {'id': 'acct', 'season': 2027}
    plan = next_week.plan(saved(), DAYS, live())
    saved_evidence.append(db, next_week.TABLE, account, NOW.isoformat(), DATES[0], 4, plan)
    late = {**plan, 'gain': 99.0}  # Captured on the week's first day: not frozen, never scored.
    saved_evidence.append(db, next_week.TABLE, account, f'{LATER[0]}T20:00:00+00:00', LATER[0], 4, late)
    from courtside import stream_audit
    monkeypatch.setattr(stream_audit, 'report', lambda *a: {
        'final_days': 7, 'acquisitions': [{'id': 9}], 'adds_used_observed': 3, 'credited_games': 50,
        'post_acquisition_points': 60.0, 'post_acquisition_credited_games': 4})
    result = next_week.score(db, 'acct', 2027)
    [row] = result['weeks']
    assert row['frozen_at'] == NOW.isoformat() and row['planned_gain'] == plan['gain']
    assert (row['complete'], row['planned_adds_acquired'], row['adds_used']) == (True, 1, 3)
    assert result['finished'] == 1 and 'week 4 final' in next_week.score_text(result)
    assert json.loads(db.execute('SELECT payload FROM next_week_plans LIMIT 1').fetchone()[0])['version'] == 'next-week-v1'


def test_rotate_lifts_a_hold_for_the_scenario_but_never_a_guarded_hold_or_pin():
    held = live(holds={1, 2, 3, 4, 5, 6})
    result = next_week.plan(saved(), DAYS, held, rotate=['First P6'])
    assert result['rotate'] == ['First P6'] and [s['drop_id'] for s in result['steps']] == [6]
    assert 'off the hold list' in next_week.text(result)
    import pytest
    from courtside import whatif
    with pytest.raises(whatif.Unavailable, match='guarded'):
        next_week.plan(saved(), DAYS, {**held, 'guarded': {6}}, rotate=['First P6'])


def test_waiver_players_plan_only_when_they_clear_before_the_week_opens():
    late = saved(waivers={'players': [{'id': 9, 'clears_at': f'{LATER[1]}T16:00:00+00:00'}]})
    result = next_week.plan(late, DAYS, live())
    assert result['steps'] == [] and result['waivers_excluded'] == ['First P9']
    unknown = saved(waivers={'players': []})  # No clearance on record fails closed.
    assert next_week.plan(unknown, DAYS, live())['waivers_excluded'] == ['First P9']


def test_a_sunday_evening_pacific_plan_is_still_frozen_for_the_week(monkeypatch):
    db = sqlite3.connect(':memory:')
    next_week.init(db)
    account = {'id': 'acct', 'season': 2027}
    plan = next_week.plan(saved(), DAYS, live())
    sunday_night = f'{LATER[0]}T04:00:00+00:00'  # 8 p.m. Pacific the evening before the week opens.
    saved_evidence.append(db, next_week.TABLE, account, NOW.isoformat(), DATES[0], 4, {**plan, 'gain': 1.0})
    saved_evidence.append(db, next_week.TABLE, account, sunday_night, DATES[0], 4, plan)
    from courtside import stream_audit
    monkeypatch.setattr(stream_audit, 'report', lambda *a: {
        'final_days': 7, 'acquisitions': [], 'adds_used_observed': 0, 'credited_games': 0,
        'post_acquisition_points': 0, 'post_acquisition_credited_games': 0, 'unknown_credited_results': [{'id': 1}]})
    [row] = next_week.score(db, 'acct', 2027)['weeks']
    assert row['frozen_at'] == sunday_night and row['complete'] is False  # An unknown box score keeps it open.


def test_plan_page_needs_one_account_and_a_radar_capture(tmp_path, monkeypatch):
    from courtside.storage import SQLiteStore
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    store = SQLiteStore(tmp_path / 'db.sqlite3')
    assert next_week.page(store)['blocked_reason'] == 'One connected account is required.'
    store.save_account({'id': 'acct', 'label': 'test', 'league_id': 1, 'season': 2027, 'espn_s2': 'x', 'swid': '{Y}'})
    assert next_week.page(store)['blocked_reason'] == 'Radar not captured.'


def test_pickups_price_games_from_the_start_day_and_split_long_absences_into_stashes():
    days = {'2026-11-09': [1, 2], '2026-11-12': [1, 2], '2026-12-30': [2], '2027-01-05': [2], '2027-04-20': [2]}
    pool = [{'id': 1, 'team': 1, 'value': 20.0, 'injury': 'ACTIVE'},
            {'id': 2, 'team': 2, 'value': 30.0, 'injury': 'OUT', 'injury_report': {'return_date': '2027-01-02'}},
            {'id': 3, 'team': None, 'value': 40.0, 'injury': 'ACTIVE'},           # No team: never a pickup.
            {'id': 4, 'team': 2, 'value': 50.0, 'injury': 'OUT'},                 # Undated: no start, left out.
            {'id': 5, 'team': 2, 'value': 25.0, 'injury': 'OUT', 'injury_report': {'return_date': '2026-11-11'}}]
    now, stash = next_week._pickups(pool, days, '2026-11-08', {'2027-04-20'}, effective='2026-11-08')
    assert [(p['id'], r['games'], r['points']) for p, r in now] == [(5, 4, 100.0), (1, 2, 40.0)]
    assert [(p['id'], r['start'], r['games'], r['playoff_games'], r['points']) for p, r in stash] == \
        [(2, '2027-01-02', 2, 1, 60.0)]


def test_a_healthy_player_left_in_ir_is_planned_as_dropped_not_a_stop():
    base = saved()
    held = {**base['roster_review'][0], 'id': 7, 'name': 'First P7', 'slot': 13, 'injury': 'ACTIVE'}
    result = next_week.plan({**base, 'roster_review': base['roster_review'] + [held]}, DAYS, live())
    assert result['status'] != 'blocked' and result['released'] == ['First P7']
    assert [s['add_id'] for s in result['steps']] == [9]


def test_healthy_ir_cost_counts_only_our_ir_points_since_latest_out_and_uses_final_corrections():
    from courtside.lineup_history import init
    db = sqlite3.connect(':memory:')
    init(db)
    saved_evidence.init_evidence(db)
    for at, status in [('2026-11-03T15:00:00+00:00', 'Out'),
                       ('2026-11-04T15:00:00+00:00', 'Day-To-Day'),
                       ('2026-11-06T15:00:00+00:00', 'Out'),
                       ('2026-11-08T15:00:00+00:00', None)]:
        reports = {'7': {'status': status}} if status else {}
        db.execute('INSERT INTO injury_feed_snapshots VALUES(?,?,?,?,?,?)',
                   (at, None, at, at, json.dumps({'players': reports}), b''))
    for day, slot, points in [('2026-11-03', 13, 50), ('2026-11-04', 13, 30),
                              ('2026-11-06', 13, 20), ('2026-11-08', 12, 40)]:
        db.execute('INSERT INTO lineup_days VALUES(?,?,?,?,?,?)',
                   ('acct', 2027, day, 1, day, json.dumps({'1': [{'id': 7, 'slot': slot, 'game': True, 'points': points}],
                                                         '2': [{'id': 8, 'slot': 13, 'game': True, 'points': 99}]})))
    # Historical bench production is not IR loss, even when today's player is in IR.
    roster = [{'id': 7, 'slot': 13, 'injury': 'ACTIVE'}, {'id': 8, 'slot': 13, 'injury': 'OUT'}]
    args = (db, 'acct', 2027, 1, roster, '2026-11-08', '2026-11-09T05:00:00+00:00')
    assert next_week.healthy_ir_costs(*args) == {}
    db.execute("DELETE FROM lineup_days WHERE date='2026-11-08'")
    account = {'id': 'acct', 'season': 2027}
    for minute, points in [(30, 22), (35, 23)]:
        saved_evidence.append(db, 'credited_day_snapshots', account, f'2026-11-09T04:{minute}:00+00:00',
                              '2026-11-08', 4, {'days': [{'date': '2026-11-08', 'team_id': 1, 'players': [
                                  {'id': 7, 'slot': None, 'credited': False, 'game_final': True,
                                   'actual': points, 'tipoff': '2026-11-09T02:00:00+00:00'}]}]})
    assert next_week.healthy_ir_costs(*args) == {7: 23.0}
    # Yesterday's unknown slot cannot be inferred from today's roster.
    assert next_week.healthy_ir_costs(*args[:-2], '2026-11-09', args[-1]) == {}


def test_ir_cost_needs_saved_health_and_known_points():
    from courtside.lineup_history import init
    db = sqlite3.connect(':memory:')
    init(db)
    roster = [{'id': 7, 'slot': 13, 'injury': 'ACTIVE'}]
    args = (db, 'acct', 2027, 1, roster, '2026-11-08', '2026-11-09T05:00:00+00:00')
    assert next_week.healthy_ir_costs(*args) == {}
    saved_evidence.init_evidence(db)
    db.execute('INSERT INTO injury_feed_snapshots VALUES(?,?,?,?,?,?)',
               ('2026-11-08T15:00:00+00:00', None, 'h', 'h', '{"players":{}}', b''))
    db.execute('INSERT INTO lineup_days VALUES(?,?,?,?,?,?)', ('acct', 2027, '2026-11-08', 1, '', json.dumps(
        {'1': [{'id': 7, 'slot': 13, 'game': True, 'points': None}]})))
    assert next_week.healthy_ir_costs(*args) == {}



def test_pickups_after_first_tip_start_tomorrow_and_waivers_wait_for_pacific_clear_day():
    from courtside import whatif
    ctx = whatif.context(saved(), DAYS, active_play=AP)
    # Recheck the clock even when Radar was captured with an open lock.
    effective = whatif.effective_date(ctx, next_day=False, now=NOW + timedelta(hours=4))
    assert effective == DATES[1]
    days = {DATES[0]: [1], DATES[1]: [1], DATES[2]: [1]}
    clear = (NOW + timedelta(days=2)).timestamp() * 1000
    pool = [{'id': 1, 'team': 1, 'value': 20., 'injury': 'ACTIVE'},
            {'id': 2, 'team': 1, 'value': 30., 'injury': 'ACTIVE', 'status': 'WAIVERS', 'waiver_date': clear},
            {'id': 3, 'team': 1, 'value': 40., 'injury': 'ACTIVE', 'status': 'WAIVERS'},
            {'id': 4, 'team': 1, 'value': 25., 'injury': 'OUT', 'injury_report': {'return_date': DATES[0]}}]
    before, _ = next_week._pickups(pool, days, DATES[0], set(), effective=DATES[0])
    after, _ = next_week._pickups(pool, days, DATES[0], set(), effective=effective)
    assert {p['id']: r['games'] for p, r in before} == {1: 3, 2: 1, 4: 3}
    assert {p['id']: (r['start'], r['games'], r['points']) for p, r in after} == {
        1: (DATES[1], 2, 40.), 2: (DATES[2], 1, 30.), 4: (DATES[1], 2, 50.)}
    # 04:00 UTC clears on the previous Pacific day, not the UTC day.
    pool[1]['waiver_date'] = whatif._stamp(DATES[2] + 'T04:00:00+00:00').timestamp() * 1000
    after, _ = next_week._pickups(pool, days, DATES[0], set(), effective=effective)
    assert next(r['games'] for p, r in after if p['id'] == 2) == 2


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")


def test_whatif_next_week_uses_fresh_budget_and_full_per_day_starts(monkeypatch):
    from courtside import whatif
    from types import SimpleNamespace
    import sqlite3
    snapshot = saved(pool=[card(9, 18, 4, [PG])])
    snapshot['rules'].update(remaining_matchup=0, used_matchup=7)
    snapshot['roster_review'][-1].update(never_drop=False, drop_locked_today=True, roster_locked=True)
    ctx = whatif.context(snapshot, DAYS, active_play=AP)
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE accounts(id TEXT)')
    db.execute("INSERT INTO accounts VALUES('one')")
    assert db.execute('SELECT count(*) FROM accounts').fetchone()[0] == 1
    store = SimpleNamespace(db=db, list_swaps=lambda _: [])
    # A player we dropped last week is still priced when the owner names him; the block is for the engine's picks.
    monkeypatch.setattr(whatif, '_load', lambda _: (snapshot, live(recent_drops={9}), ctx))
    result = whatif.run(store, add='First P9', next_matchup=True, now=NOW)
    assert result['horizon'] == 'next_week'
    assert result['effective'] == LATER[0]
    assert result['through'] == LATER[-1]
    assert result['budget']['remaining_matchup'] == 7
    assert result['drop']['id'] == 6
    assert [r['date'] for r in result['days']] == LATER
    assert sum(r['starts_delta'] for r in result['days']) == 4
    assert 'fresh add budget 7' in whatif.text(result)


def test_shared_next_week_context_retains_approved_pending_roster_step():
    from courtside import whatif
    snapshot = saved(pool=[card(9, 18, 4, [PG])])
    snapshot['roster_review'][-1].update(rostered_from=LATER[0], replaces=card(7, 12, 5, [PG]))
    ctx, _ = next_week.prepare(snapshot, DAYS, live())
    assert ctx['roster'][-1]['rostered_from'] == LATER[0]
    assert ctx['slates'][0]['date'] == LATER[0]


def test_required_deep_reserve_beyond_ownership_100_reaches_planner():
    from courtside import whatif
    pool = [card(i, 1, 5, [PG]) for i in range(100, 200)] + [card(9, 18, 4, [PG])]
    ctx, _ = next_week.prepare(saved(pool=pool), DAYS, live())
    result = whatif.best_drop(ctx, ctx['pool'][-1], live(), effective=LATER[0])
    assert result and result[0]['add']['id'] == 9
    assert result[0]['drop']['id'] == 6


def test_replacements_rank_next_weeks_lineup_delta_for_one_named_drop_and_name_fraud_skips():
    # `next-week --for NAME`: team 4 plays Thu–Sun when our roster is idle, team 1 only on our full days.
    from courtside import whatif
    pool = [card(9, 18, 4, [PG]), card(10, 26, 1, [PG]), card(11, 40, 4, [PG], fragility=.7)]
    ctx = whatif.context(saved(pool=pool), DAYS, active_play=AP)
    result = next_week.replacements(ctx, 'P6', live())
    assert result['drop']['id'] == 6
    best, idle = result['rows']
    assert best['id'] == 9 and best['starts_delta'] > 0 and best['gains'] == LATER[3:] and not best['losses']
    # The better player per game upgrades a start on our full days but adds none: he ranks below.
    assert idle['id'] == 10 and idle['starts_delta'] == 0 and 0 < idle['delta'] < best['delta']
    assert idle['ros_per_game'] > best['ros_per_game']
    assert [f['id'] for f in result['fraud_skipped']] == [11]
    assert 'P11' not in next_week.replacements_text(result).split('skipped')[0]
