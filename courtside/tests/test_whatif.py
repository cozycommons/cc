"""whatif-v1 on synthetic Radar snapshots: no ESPN, credentials, local data or network."""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from pytest import approx

from courtside import whatif
from courtside.learned import value

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 11, 6, 20, tzinfo=timezone.utc)  # Friday noon Pacific; the lock is at the first tip.
DATES = [(NOW.date() + timedelta(days=i)).isoformat() for i in range(7)]
SETTINGS = {'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD', 'lineupSlotCounts': {'0': 1, '4': 1, '11': 1, '12': 0, '13': 1}}
PG, C, UTIL, BENCH = 0, 4, 11, 12
LIVE = {'guarded': set(), 'holds': set(), 'pins_hold': set(), 'pins_droppable': set(), 'same_day': set(),
        'denied': set(), 'active_play': value('active_play')}
AP = value('active_play')  # The lineup engine's ACTIVE play rate; saved values carry it too.


def card(pid, projection, team, eligible, **changes):
    return {'id': pid, 'name': f'First P{pid}', 'projection': projection, 'team': team, 'position': 1,
            'eligible': eligible + [UTIL, BENCH], 'injury': 'ACTIVE', 'droppable': True, 'slot': BENCH,
            'lineup_locked': False, 'roster_locked': False, 'status': 'FREEAGENT', 'on_team': 0, **changes}


def snapshot(roster, pool, *, baseline=None, values=None):
    """Radar's saved shape for the fields whatif reads. Matchup ends Sunday (three days)."""
    values = values or {str(c['id']): round(c['projection'] * AP, 2) for c in roster + pool}
    return {'as_of': NOW.isoformat(), 'date': DATES[0], 'format': 'points', 'our_team': 1,
            'roster_deadline': {'date': DATES[0], 'deadline': (NOW + timedelta(hours=4)).isoformat(), 'state': 'open'},
            'league_settings': {'rosterSettings': {**SETTINGS, 'lineupSlotCounts': {**SETTINGS['lineupSlotCounts'],
                '12': len([p for p in roster if p['slot'] != 13])-3}}}, 'market': {'shrink': 1.0},
            'basis_values': {'source': 'autopilot', 'values': values},
            'add_plan': {'version': 'add-path-v1.5', 'matchup_through': DATES[2], 'basis': {'hold_bar': 15.0},
                         **({'baseline': {'points': baseline}} if baseline is not None else {})},
            'roster_review': roster, 'available': pool,
            'rules': {'cap': 1, 'used_matchup': 0, 'remaining_matchup': 1, 'counter_verified': True}}


# Team 1 plays every day; team 2 (the big) Friday and Sunday; team 3 (the other big) only Saturday.
DAYS = {**{d: [] for d in DATES}, DATES[0]: [1, 2], DATES[1]: [1, 3], DATES[2]: [1, 2]}


def roster():
    return [card(1, 30, 1, [PG]), card(2, 25, 2, [C]), card(3, 20, 3, [C])]


def ctx(**kwargs):
    return whatif.context(snapshot(roster(), [card(9, 18, 1, [PG])], **kwargs), DAYS, active_play=AP)


def test_dropping_the_only_center_with_a_saturday_game_empties_saturdays_c_slot():
    c = ctx()
    rows = whatif.compare(c, drop=c['roster'][2], effective=DATES[0])
    saturday = rows[1]
    assert [r['delta'] for r in rows] == approx([0, -20 * AP, 0])
    assert saturday['emptied'] == ['C'] and saturday['starts_delta'] == -1
    assert 'C slot empty without P3' in saturday['reasons']
    need = whatif.positional_need(c)
    assert need['3']['marks'] == [{'date': DATES[1], 'slot': 'C'}]
    assert [d['state'] for d in need['3']['days']] == ['none', 'only', 'none']
    assert need['2']['marks'] == [{'date': DATES[0], 'slot': 'C'}, {'date': DATES[2], 'slot': 'C'}]
    assert '1' in need  # The only PG every day.


def test_a_next_day_swap_leaves_today_alone_and_fills_open_starts_after():
    c = ctx()
    add, drop = c['pool'][0], c['roster'][1]
    rows = whatif.compare(c, add=add, drop=drop, effective=DATES[1])
    assert rows[0]['delta'] == 0 and rows[0]['reasons'] == ['before the swap']
    # Saturday: the guard fills the open UTIL (the dropped center had no game); Sunday he takes the center's
    # start but no one else can play C, so the C slot sits empty.
    assert rows[1]['delta'] == approx(18 * AP) and rows[1]['starts_delta'] == 1
    assert rows[2]['emptied'] == ['C'] and rows[2]['delta'] == approx((18 - 25) * AP)
    result = whatif.summarize(c, add, drop, rows, LIVE, effective=DATES[1])
    assert result['matchup_delta'] == approx(11 * AP) and result['ros']['per_game'] == approx(-7 * AP)
    assert result['drop']['vs_bar'] == approx(25 * AP - 15)


def test_add_only_never_lets_a_short_matchup_gain_pick_a_protected_or_valuable_cut():
    c = ctx()
    add = c['pool'][0]
    live = {**LIVE, 'pins_hold': {3}}
    options = whatif.best_drop(c, add, live, effective=DATES[0])
    assert len(options) == 1 and options[0]['drop']['id'] != 3
    assert 'path' in options[0]


def test_named_add_reports_the_actual_tier_exclusion_instead_of_blaming_the_drop():
    c = ctx()
    add = {**c['pool'][0], 'tier': 'drop'}
    c['pool'] = [add]
    with pytest.raises(whatif.Unavailable, match='drop-tier exclusion'):
        whatif.best_drop(c, add, LIVE, effective=DATES[0], explain=True)
    assert whatif.best_drop(c, add, LIVE, effective=DATES[0]) == []


def test_named_add_reports_budget_exhaustion_without_a_hold_verdict(monkeypatch):
    c = ctx()
    monkeypatch.setattr(whatif, 'forced_path', lambda *a, **k: {
        'blocked_reason': 'Required first-step search incomplete within node budget.',
        'truncated': True, 'plan': {'steps': []}, 'pool': {'excluded': []}})
    with pytest.raises(whatif.Unavailable, match='incomplete.*not a hold verdict'):
        whatif.best_drop(c, c['pool'][0], LIVE, effective=DATES[0], explain=True)


def test_saved_values_are_the_basis_and_a_mismatched_baseline_blocks():
    c = ctx(baseline=(55 + 50 + 55) * AP)
    assert c['source'] == 'autopilot'
    with pytest.raises(whatif.Unavailable, match='does not match'):
        ctx(baseline=10)
    corrected = whatif.context(snapshot(roster(), [card(9, 18, 1, [PG])],
                                        values={'1': 15.0, '2': 25.0, '3': 20.0, '9': 18.0}), DAYS, active_play=AP)
    assert corrected['roster'][0]['projection'] == approx(15.0 / AP) and corrected['roster'][0]['espn_projection'] == 30


def test_a_passed_lock_makes_every_swap_next_day():
    c = ctx()
    assert whatif.effective_date(c, next_day=False, now=NOW) == DATES[0]
    assert whatif.effective_date(c, next_day=False, now=NOW + timedelta(hours=5)) == DATES[1]
    assert whatif.effective_date(c, next_day=True, now=NOW) == DATES[1]


def test_after_the_lock_the_baseline_check_skips_today_and_a_next_day_drop_ignores_todays_lock():
    # Radar captured just after the first tip: the planner priced today's games as still 'pre'.
    after = NOW + timedelta(hours=4, minutes=5)
    locked = [{**c, 'roster_locked': True} for c in roster()]
    saved = {**snapshot(locked, [card(9, 18, 1, [PG])]), 'as_of': after.isoformat()}
    saved['add_plan']['baseline'] = {'points': 999.0, 'days': [
        {'date': DATES[0], 'points': 999.0 - 50 * AP - 55 * AP},
        {'date': DATES[1], 'points': 50 * AP}, {'date': DATES[2], 'points': 55 * AP}]}
    c = whatif.context(saved, DAYS, active_play=AP)
    assert whatif.legal(c, c['pool'][0], c['roster'][1], DATES[1]) is None
    assert whatif.legal(c, c['pool'][0], c['roster'][1], DATES[0]) == 'ESPN marks him not droppable now'


def test_sits_scenario_removes_a_player_on_both_sides():
    c = ctx()
    c['sits'] = {DATES[1]: {3}}
    rows = whatif.compare(c, add=c['pool'][0], drop=c['roster'][1], effective=DATES[1])
    assert rows[1]['before']['starts'] == 1  # P3 sits Saturday, so only the PG starts before the swap.
    assert rows[1]['delta'] == approx(18 * AP)


def test_next_week_prices_the_same_swap_over_the_following_matchup_week():
    days = {**{d: [] for d in DATES}, DATES[0]: [1, 2], DATES[1]: [1, 3], DATES[2]: [1, 2]}
    later = [(NOW.date() + timedelta(days=i)).isoformat() for i in range(3, 10)]
    days.update({d: [2] for d in later})  # Next week only the big (team 2) plays, every day.
    c = whatif.context(snapshot(roster(), [card(9, 18, 1, [PG])]), days, active_play=AP)
    assert [s['date'] for s in c['later']] == later
    nxt = whatif.next_week(c, add=c['pool'][0], drop=c['roster'][1])
    assert nxt['delta'] == approx(-7 * 25 * AP) and nxt['starts_delta'] == -7
    assert whatif.next_week({**c, 'later': []}, add=c['pool'][0], drop=c['roster'][1]) is None


def test_radar_route_block_and_cli_run_read_the_saved_snapshot(tmp_path, monkeypatch):
    from courtside import radar
    from courtside.storage import SQLiteStore
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    store = SQLiteStore(tmp_path / 'db.sqlite3')
    assert whatif.annotate(store, {})['blocked_reason'] == 'Radar not captured.'
    store.save_account({'id': 'acct', 'label': 'test', 'league_id': 1, 'season': 2027,
                        'espn_s2': 'x', 'swid': '{Y}'})
    saved = snapshot(roster(), [card(9, 18, 1, [PG])])
    saved['add_plan']['plan'] = {'steps': [{'add': {'id': 9}, 'drop': {'id': 2}, 'effective_date': DATES[1]}]}
    store.set_preference(radar.key({'id': 'acct', 'season': 2027}), saved)
    with store.db:
        store.db.execute('INSERT OR REPLACE INTO season_schedules(season,attempted_at,payload) VALUES(?,?,?)',
                         (2027, NOW.isoformat(), json.dumps({'days': DAYS})))
    block = whatif.annotate(store, radar.report(store), now=NOW)
    assert block['blocked_reason'] is None and block['need']['3']['marks'][0]['slot'] == 'C'
    assert block['swaps'][f'9:2:{DATES[1]}']['matchup_delta'] == approx(11 * AP)
    result = whatif.run(store, drop='P3', now=NOW)
    assert result['days'][1]['emptied'] == ['C'] and 'only C' in whatif.text(result)
    # A healthy IR player moves to the bench in place of an add; before, he does not play.
    ir = [*roster(), card(4, 22, 3, [C], slot=13)]
    saved = {**snapshot(ir, [card(9, 18, 1, [PG])]), 'add_plan': {**saved['add_plan']}}
    saved['add_plan'].pop('baseline', None)
    store.set_preference(radar.key({'id': 'acct', 'season': 2027}), saved)
    moved = whatif.run(store, activate='P4', drop='P3', now=NOW)
    assert moved['add']['name'] == 'First P4' and moved['matchup_delta'] == approx((22 - 20) * AP)
    with pytest.raises(whatif.Unavailable):
        whatif.run(store, activate='P1', drop='P3', now=NOW)       # Not in IR.


def test_a_waiver_add_counts_only_from_the_day_he_clears():
    assert whatif.clears({'status': 'WAIVERS', 'waiver_date': 1794297600000}) == '2026-11-10'   # Midnight Pacific.
    assert whatif.clears({'status': 'FREEAGENT', 'waiver_date': 1794297600000}) is None
    c = ctx()
    stamp = datetime.fromisoformat(DATES[2] + 'T08:00:00+00:00').timestamp() * 1000
    add = {**c['pool'][0], 'status': 'WAIVERS', 'waiver_date': stamp}
    assert whatif.clears(add) == DATES[2]


def test_a_named_waiver_add_gets_the_engines_drop_from_the_day_he_clears():
    c = ctx()
    stamp = datetime.fromisoformat(DATES[1] + 'T08:00:00+00:00').timestamp() * 1000
    add = {**c['pool'][0], 'status': 'WAIVERS', 'waiver_date': stamp}
    c['pool'] = [add]
    options = whatif.best_drop(c, add, LIVE, effective=DATES[1])
    assert len(options) == 1 and options[0]['effective'] == DATES[1]
    assert options[0]['path']['steps'][0]['effective_date'] == DATES[1]
    # Before he clears there is no path for him: the waiver rule still holds for an earlier date.
    with pytest.raises(whatif.Unavailable, match='free agents only'):
        whatif.best_drop(c, add, LIVE, effective=DATES[0], explain=True)


def test_text_prints_an_unvalued_add_instead_of_crashing():
    # A free agent with no ESPN projection (Hezonja, 2026-11-08) has no rest-of-season value on any drop.
    result = {'basis': 'autopilot', 'as_of': NOW.isoformat(), 'through': DATES[-1], 'effective': DATES[0],
              'add': {'name': 'No Projection', 'flags': ['ESPN value only']}, 'drop': {'name': 'P3', 'flags': []},
              'days': [], 'matchup_delta': 0.0, 'starts_delta': 0,
              'ros': {'per_game': None, 'espn_per_game': None, 'hold_bar': None},
              'alternatives': [{'drop': 'P2', 'matchup_delta': 0.0, 'per_game': None, 'flags': ['hold list']}]}
    out = whatif.text(result)
    assert 'rest of season unvalued' in out and 'alt drop P2: matchup +0.0 · unvalued /game (hold list)' in out


def test_an_illegal_swap_prints_no_gain_anywhere():
    # 2026-11-22: Goodwin for Murray (IR) printed +90.7 beside "ILLEGAL" and was quoted as a gain.
    result = {'basis': 'autopilot', 'as_of': NOW.isoformat(), 'through': DATES[-1], 'effective': DATES[0],
              'add': {'name': 'A', 'flags': []}, 'drop': {'name': 'IR Guy', 'flags': ['IR']},
              'illegal': 'Dropping an IR player for an add overfills the active roster',
              'days': [{'date': DATES[0], 'before': {'starts': 7, 'open': 10, 'points': 184.2},
                        'after': {'starts': 8, 'points': 207.5}, 'delta': 23.3, 'reasons': []}],
              'matchup_delta': 90.7, 'starts_delta': 4, 'path': {'net': 90.7, 'keep_cost_spent': 0, 'steps': []},
              'ros': {'per_game': 3.1, 'espn_per_game': None, 'hold_bar': 26.7}}
    out = whatif.text(result)
    assert 'ILLEGAL' in out and '90.7' not in out and '+23.3' not in out and '+3.1' not in out
    assert [l for l in out.splitlines() if l.startswith('matchup')] == [
        'matchup ILLEGAL · next week ILLEGAL · rest of season ILLEGAL: the swap cannot be made as written']


def test_value_steps_show_each_link_of_autopilots_chain():
    from courtside import radar
    # Free agent: ESPN 20 → bias 16 → minutes ×0.9 = 14.4 → pundit +0 → fraud ×0.5 (apply_fraud also discounts
    # the pre-pundit projection, which the steps undo).
    card = {'espn_projection': 20.0, 'projection_raw': 20.0, 'projection_pre_minutes': 16.0, 'minutes_factor': 0.9,
            'projection_pre_pundit': 7.2, 'pundit_adjustment': 0.0, 'fraud_flags': ['tiny_sample'], 'fraud_factor': 0.5,
            'projection': 7.2}
    steps = radar.value_steps(card, 1.0)
    scale = steps['espn'] / 20.0                                    # ros_value's shared active-play rate.
    assert [round(steps[k] / scale, 1) for k in ('fa_bias', 'minutes', 'pundit', 'fraud')] == [16.0, 14.4, 14.4, 7.2]
    line = whatif.steps_text({'name': 'FA', 'steps': steps})
    assert 'FA bias' in line and 'minutes ×0.90' in line and 'fraud ×0.50' in line and 'pundit' not in line
    assert whatif.steps_text({'name': 'Old snapshot', 'steps': None}) is None
    # fa-realized-v1: ESPN 22 → bias 18 → minutes ×0.8 = 14.4 → realized shrink 12 (13 played games).
    shrunk = {'espn_projection': 22.0, 'projection_raw': 22.0, 'projection_pre_minutes': 18.0, 'minutes_factor': 0.8,
              'projection_pre_realized': 14.4, 'realized_games': 13, 'projection_pre_pundit': 12.0, 'projection': 12.0}
    steps = radar.value_steps(shrunk, 1.0)
    assert [round(steps[k] / scale, 1) for k in ('fa_bias', 'minutes', 'realized')] == [18.0, 14.4, 12.0]
    line = whatif.steps_text({'name': 'FA', 'steps': steps})
    assert line.index('FA bias →') < line.index(' minutes ×0.80 →') < line.index(' realized (13 g)')


def test_ir_moves_price_an_activation_and_a_stash_with_the_best_drop():
    later = [(NOW.date() + timedelta(days=i)).isoformat() for i in range(3, 10)]
    days = {**DAYS, **{d: [1, 2, 3] for d in later}}
    back = card(4, 22, 3, [C], slot=13, injury='OUT', injury_report={'return_date': DATES[2]})
    far = card(5, 40, 3, [C], slot=13, injury='OUT', injury_report={'return_date': '2027-01-01'})
    c = whatif.context(snapshot([*roster(), back], [card(9, 18, 1, [PG])]), days, active_play=AP)
    [row] = whatif.ir_moves(c, LIVE, effective=DATES[0])
    assert row['kind'] == 'activate' and row['add']['name'] == 'First P4' and row['drop']['name'] == 'First P3'
    assert row['ros']['per_game'] == approx((22 - 20) * AP)
    c = whatif.context(snapshot([*roster(), far], [card(9, 18, 1, [PG])]), days, active_play=AP)
    assert whatif.ir_moves(c, LIVE, effective=DATES[0]) == []                 # Out past next week: no row.
    # IR open: an OUT free agent listed back Sunday is stashed; the drop waits for his return.
    stash = card(8, 30, 3, [C], injury='OUT', injury_report={'return_date': DATES[2]})
    c = whatif.context(snapshot(roster(), [card(9, 18, 1, [PG]), stash]), days, active_play=AP)
    [row] = whatif.ir_moves(c, LIVE, effective=DATES[0])
    assert row['kind'] == 'stash' and row['espn_only'] and row['effective'] == DATES[2]
    assert [d['delta'] for d in row['days'][:2]] == [0, 0]                    # Nothing changes before he is back.


def test_rest_risk_single_sit_loss_includes_cover_and_scenario_sits():
    from courtside import rest_risk
    c = ctx()
    risk = [{'id': 3, 'name': 'First P3', 'date': DATES[1], 'p_sit': .25}]
    rows = rest_risk.display(c, risk)
    assert rows[0]['sit_loss'] == approx(20*AP)
    assert rows[0]['points_at_risk'] == approx(round(20*AP*.25, 2))
    covered = {**c, 'counts': {**c['counts'], UTIL: 0},
               'roster': c['roster'] + [card(10, 18, 3, [C])]}
    rows = rest_risk.display(covered, risk)
    assert rows[0]['sit_loss'] < 20*AP
    sitting = {**c, 'sits': {DATES[1]: {3}}}
    assert rest_risk.display(sitting, risk) == []


def test_saved_rest_run_is_scoped_and_stale_is_unknown(tmp_path):
    from courtside import rest_risk
    from courtside.storage import SQLiteStore
    store = SQLiteStore(tmp_path/'db.sqlite3')
    store.db.execute("INSERT INTO accounts(id,label,league_id,season,cookies) VALUES ('a','a',1,2027,X'00')")
    result = {'computed_at': NOW.isoformat(), 'account_id': 'a', 'season': 2027,
              'players': [{'id': 1, 'date': DATES[1], 'p_sit': .2}]}
    rest_risk.save(store.db, result)
    assert whatif.saved_rest_risks(store, NOW) == result['players']
    assert whatif.saved_rest_risks(store, NOW+timedelta(days=2)) == []
    assert whatif.saved_rest_risks(store, NOW-timedelta(seconds=1)) == []
    store.close()


def test_rest_plan_total_prices_the_planned_roster_not_the_original():
    from courtside import rest_risk
    c = ctx()
    risks = [{'id': 3, 'name': 'First P3', 'date': DATES[1], 'p_sit': .5}]
    original = rest_risk.plan_display(c, risks, [])
    changed = rest_risk.plan_display(c, risks, [{'date': DATES[1], 'add_id': 9, 'drop_id': 3}])
    assert len(original['rows']) == 1
    assert changed['rows'] == []
    assert 'adjusted_total' not in changed
    assert 'adjusted_total' not in original


def test_add_only_and_exact_pair_show_shared_path_and_keep_cost(monkeypatch):
    c = ctx()
    monkeypatch.setattr(whatif, '_load', lambda store: ({}, LIVE, c))
    chosen = whatif.run(None, add='P9', now=NOW)
    exact = whatif.run(None, add='P9', drop=str(chosen['drop']['id']), now=NOW)
    assert chosen['path']['net'] == exact['path']['net']
    assert chosen['days'] == exact['days'] and len(chosen['days']) == 3
    assert 'week path net' in whatif.text(chosen) and 'keep cost spent' in whatif.text(exact)


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")


def test_named_unknown_add_is_fetched_once_and_not_saved(monkeypatch):
    from types import SimpleNamespace
    from courtside import analytics_context
    from espn.espn_client import EspnClient
    saved = snapshot(roster(), [])
    c = whatif.context(saved, DAYS, active_play=AP)
    entry = {'status': 'FREEAGENT', 'onTeamId': 0, 'player': {'id': 9, 'fullName': 'Deep Reserve',
        'proTeamId': 1, 'eligibleSlots': [0, 11, 12], 'stats': []}}
    calls = []
    monkeypatch.setattr(EspnClient, 'get_available_players', lambda self, limit: calls.append(limit) or [entry])
    monkeypatch.setattr(analytics_context, 'cached_schedule', lambda *a: {'days': DAYS})
    monkeypatch.setattr(whatif, 'planning_context', lambda store, snapshot, *a, **kw: snapshot)
    store = SimpleNamespace(get_account=lambda: {'espn_s2': 'fake', 'swid': 'fake', 'league_id': 1, 'season': 2027})
    amended, _ = whatif.named_context(store, saved, LIVE, c, 'Deep Reserve')
    assert calls == [1000] and amended['available'][0]['id'] == 9
    assert saved['available'] == []
    whatif.named_context(store, saved, LIVE, {**c, 'pool': [card(9, 20, 1, [PG])]}, 'First P9')
    assert calls == [1000]


def test_stacked_prices_the_move_as_if_pending_claims_and_offers_landed():
    """stack-v1: today P2 and P4 both cover C on Friday and Sunday, so dropping P2 costs nothing at C; with a
    pending offer sending P4 away, the same drop empties C on both days."""
    team = roster() + [card(4, 22, 2, [C])]
    saved = snapshot(team, [card(9, 18, 1, [PG])])
    c = whatif.context(saved, DAYS, active_play=AP)
    drop = next(p for p in c['roster'] if p['id'] == 2)
    plain = whatif.compare(c, drop=drop, effective=DATES[0])
    assert not any(r['emptied'] for r in plain)
    saved['pending_offers'] = [{'kind': 'trade', 'out': [4], 'in': [], 'in_cards': [], 'out_names': ['First P4'],
                                'in_names': []}]
    stack = whatif.stacked(c, saved, None, drop, LIVE, effective=DATES[0])
    assert [e['slots'] for e in stack['emptied']] == [['C'], ['C']]
    assert stack['moves'] == ['trade +  − First P4'] and stack['matchup_delta'] < 0
    leaving = next(p for p in c['roster'] if p['id'] == 4)
    assert 'already leaves' in whatif.stacked(c, saved, None, leaving, LIVE, effective=DATES[0])['skipped']
    assert whatif.stacked(c, {**saved, 'pending_offers': []}, None, drop, LIVE, effective=DATES[0]) is None
