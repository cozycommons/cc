"""One fraud-watch add rule on every add selector, next week's waiver steps, and sanity-v1 verdicts.

Owner, 2026-11-14: "is Jordan Poole even good I thought he was known as a fraud?" The Plan tab had added a
0.654-fragility free agent that autopilot itself refuses. Synthetic snapshots only: no ESPN or local data.
"""
import json
from datetime import date, timedelta
from types import SimpleNamespace

import pytest
from pytest import approx

from courtside import autopilot, fraud_watch, next_week, sanity, whatif
from courtside.storage import SQLiteStore
from test_next_week import DAYS as WEEK_DAYS, LATER, saved as week_saved, live as week_live
from test_whatif import AP, DATES, DAYS, LIVE, NOW, PG, card, roster, snapshot


def blocked(pid, projection, team, eligible, fragility=.65, **changes):
    """A free agent as planning_context leaves him: fraud evidence carried on the card."""
    return card(pid, projection, team, eligible, fragility=fragility, fraud_flags=['borrowed_role'],
                fraud_factor=round(1 - autopilot.FRAUD_K * fragility, 4),
                fraud_blocked=fragility >= autopilot.FRAUD_BLOCK, **changes)


def test_the_rule_blocks_at_the_shared_bar_and_missing_evidence_never_blocks():
    assert autopilot.fraud_blocks({'fragility': autopilot.FRAUD_BLOCK})
    assert not autopilot.fraud_blocks({'fragility': .59}) and not autopilot.fraud_blocks({})
    assert autopilot.fraud_blocks({'fraud_blocked': True})
    skipped = autopilot.fraud_skipped([blocked(8, 22, 4, [PG], name='Jordan Poole'), card(9, 30, 4, [PG])])
    assert [(s['name'], s['reason']) for s in skipped] == [('Jordan Poole', 'fraud watch 0.65 ≥ 0.6 (borrowed_role)')]


def test_next_week_never_plans_a_065_add_and_names_him_skipped():
    pool = [blocked(8, 30, 4, [PG], name='Jordan Poole'), card(9, 18, 4, [PG])]
    result = next_week.plan(week_saved(pool), WEEK_DAYS, week_live())
    assert [s['add_id'] for s in result['steps']] == [9]
    assert [s['name'] for s in result['fraud_skipped']] == ['Jordan Poole']
    assert 'skipped Jordan Poole: fraud watch 0.65' in next_week.text(result)
    # A 0.55 add is still planned: the rule discounts below the bar, it does not block.
    lower = next_week.plan(week_saved([blocked(8, 30, 4, [PG], fragility=.55)]), WEEK_DAYS, week_live())
    assert [s['add_id'] for s in lower['steps']] == [8] and lower['fraud_skipped'] == []


def test_plan_tab_pickups_and_whatif_stashes_skip_a_blocked_free_agent():
    days = {'2026-11-09': [1], '2026-11-12': [1]}
    pool = [{'id': 1, 'team': 1, 'value': 20.0, 'injury': 'ACTIVE', 'fraud_blocked': True, 'fragility': .7},
            {'id': 2, 'team': 1, 'value': 10.0, 'injury': 'ACTIVE', 'fragility': .55}]
    now, _ = next_week._pickups(pool, days, '2026-11-08', set(), effective='2026-11-08')
    assert [p['id'] for p, _ in now] == [2]


def test_an_espn_basis_free_agent_is_discounted_below_the_bar():
    pool = [blocked(10, 20, 1, [PG], fragility=.55)]
    values = {str(c['id']): round(c['projection'] * AP, 2) for c in roster()}  # Radar saved no value for him.
    ctx = whatif.context(snapshot(roster(), pool, values=values), DAYS, active_play=AP)
    [fa] = ctx['pool']
    assert fa['basis'] == 'espn' and fa['espn_projection'] == 20
    assert fa['projection'] == approx(20 * (1 - autopilot.FRAUD_K * .55)) and not fa['fraud_blocked']


def seed_fraud(store, players):
    fraud_watch.init(store.db)
    store.db.execute('INSERT INTO fraud_watch_runs(computed_at,digest,payload) VALUES(?,?,?)',
                     (NOW.isoformat(), 'd', json.dumps({'version': fraud_watch.VERSION, 'players': players})))
    store.db.commit()


def test_planning_context_carries_fraud_evidence_onto_the_saved_pool(tmp_path):
    """The Poole leak: Radar's planner pool drops a blocked free agent, so his saved value is missing and
    whatif fell back to ESPN's undiscounted projection. The rebuilt pool now carries the evidence."""
    store = SQLiteStore(tmp_path / 'db.sqlite3')
    store.db.execute("INSERT INTO accounts(id,label,league_id,season,cookies) VALUES('a','test',1,2027,X'00')")
    assert store.db.execute('SELECT COUNT(*) FROM accounts').fetchone()[0] == 1
    seed_fraud(store, {'8': {'fragility': .65, 'flags': ['borrowed_role', 'garbage_minutes']},
                       '10': {'fragility': .55, 'flags': ['tiny_sample']}})
    pool = [card(8, 22, 1, [PG], name='Jordan Poole'), card(10, 20, 1, [PG]), card(11, 18, 1, [PG])]
    values = {str(c['id']): round(c['projection'] * AP, 2) for c in roster()}
    values.update({'10': round(20 * .725 * AP, 2), '11': round(18 * AP, 2)})  # Radar's values carry the discount.
    ctx = whatif.planning_context(store, snapshot(roster(), pool, values=values), DAYS, active_play=AP, now=NOW)
    cards = {c['id']: c for c in ctx['pool']}
    assert cards[8]['fraud_blocked'] and cards[8]['basis'] == 'autopilot'
    assert cards[8]['value'] == approx(22 * (1 - autopilot.FRAUD_K * .65) * AP, abs=.01)  # Not ESPN's 22.
    assert cards[10]['fragility'] == .55 and not cards[10]['fraud_blocked']
    assert cards[10]['value'] == approx(20 * .725 * AP, abs=.01)  # Discounted once, not twice.
    assert not autopilot.fraud_blocks(cards[11]) and cards[11]['fragility'] == 0.0  # No evidence, no block.
    store.close()


def test_whatif_prices_a_named_blocked_add_but_never_plans_him_elsewhere():
    pool = [blocked(8, 30, 1, [PG], name='Jordan Poole'), card(9, 18, 1, [PG])]
    c = whatif.context(snapshot(roster(), pool), DAYS, active_play=AP)
    c['rules'] = {**c['rules'], 'cap': 3, 'remaining_matchup': 3}
    path = whatif.forced_path(c, add=c['pool'][0], effective=DATES[0])
    adds = [s['add']['id'] for s in path['plan']['steps']]
    assert adds[0] == 8 and adds.count(8) == 1  # The owner's named step only.
    free = whatif.forced_path(c, add=c['pool'][1], effective=DATES[0])
    assert 8 not in [s['add']['id'] for s in free['plan']['steps']]


def test_guarded_consider_never_names_a_blocked_add(monkeypatch):
    store = SQLiteStore(':memory:')
    monkeypatch.setattr(autopilot, 'fa_bias', lambda *a: {'status': 'ok', 'bias': 0.0})
    monkeypatch.setattr(autopilot, 'fraud_read', lambda db, now: {
        'status': 'ok', 'players': {2: {'fragility': .65, 'flags': ['borrowed_role']}}})
    held = card(5, 20, 1, [PG], status='ONTEAM', on_team=3, name='Jared McCain')
    result = autopilot.guarded_consider(store, {'id': 'x', 'season': 2027}, {5}, [held], [card(2, 60, 1, [PG])],
                                        [], {}, 1.0, [], NOW)
    assert result['rows'][0]['add'] is None and [s['id'] for s in result['fraud_skipped']] == [2]
    store.close()


def test_waiver_steps_clear_before_the_step_with_terms_and_a_free_agent_fallback():
    pool = [card(9, 18, 4, [PG], status='WAIVERS'), card(7, 12, 4, [PG])]
    base = week_saved(pool)
    base['waivers'].update(our_priority=12, process_days=['SUNDAY'], process_hour=8, type='WAIVERS_TRADITIONAL')
    base['teams'] = [{'id': i} for i in range(1, 13)]
    result = next_week.plan(base, WEEK_DAYS, week_live())
    [step] = result['steps']
    assert step['add_id'] == 9 and step['conditional'] and step['waiver']['priority'] == 12
    # The step falls after his claim period: he is there only if no team claims him, never a claim of ours.
    assert 'a free agent after only if no team claims him' in step['waiver']['note']
    assert 'a claim from us before then ranks 12 of 12, behind 11 teams' in step['waiver']['note']
    assert [f['add_id'] for f in step['if_claim_fails']] == [7]
    plain = next_week.plan(week_saved([card(7, 12, 4, [PG])]), WEEK_DAYS, week_live())
    assert result['claims'] == 1 and result['gain_free_agents_only'] == plain['gain'] < result['gain']
    text = next_week.text(result)
    assert 'if no team claims him' in text and 'if a team claims him, the free-agent-only plan that day: + First P7' in text
    assert '(1 off waivers; free agents only' in text
    assert 'waiver' not in plain['steps'][0] and plain['gain_free_agents_only'] is None


def checks(**changes):
    base = dict(fraud={'status': 'ok', 'players': {}}, news={}, drops={}, days={},
                live={**LIVE, 'guarded': {50}}, role=lambda pid: {'status': 'ok', 'role': 'starter, core', 'trend': 'steady'})
    return SimpleNamespace(**{**base, **changes})


def verdict(ctx, c, kind='add'):
    return sanity.side(ctx, c, kind, start=DATES[0], through=DATES[2])['verdict']


def test_sanity_verdicts_blocked_caution_and_clean():
    fa = {**card(9, 20, 1, [PG]), 'basis': 'autopilot'}
    assert verdict(checks(), fa) == 'clean'
    fraud = {'status': 'ok', 'players': {9: {'fragility': .65, 'flags': ['borrowed_role', 'garbage_minutes']}}}
    side = sanity.side(checks(fraud=fraud), fa, 'add', start=DATES[0], through=DATES[2])
    assert side['verdict'] == 'blocked' and 'fraud 0.65 ≥ 0.6 (borrowed_role, garbage_minutes)' in side['line']
    soft = {'status': 'ok', 'players': {9: {'fragility': .3, 'flags': ['tiny_sample']}}}
    assert verdict(checks(fraud=soft), fa) == 'caution'
    assert verdict(checks(), {**fa, 'status': 'WAIVERS'}) == 'caution'
    # Next week's step after his claim period: still uncertain, but no claim of ours.
    cleared = sanity.side(checks(), {**fa, 'waivers': True, 'clears_at': f'{date.fromisoformat(DATES[0]) - timedelta(days=1)}T08:00:00-08:00'}, 'add',
                          start=DATES[0], through=DATES[2])
    assert cleared['verdict'] == 'caution' and 'off waivers by then: a free agent only if no team claims him' in cleared['line']
    assert verdict(checks(drops={9: DATES[0]}), fa) == 'caution'
    assert verdict(checks(), {**fa, 'price_label': autopilot.FALLBACK_LABEL}) == 'caution'
    assert verdict(checks(), {**fa, 'basis': 'espn'}) == 'caution'
    assert verdict(checks(news={9: {'status_class': 'out_extended', 'label': 'out >7d'}}), fa) == 'caution'
    assert verdict(checks(role=lambda pid: {'status': 'ok', 'role': 'bench', 'trend': 'shrinking'}), fa) == 'caution'
    # Missing evidence never blocks.
    assert verdict(checks(fraud={'status': 'unavailable', 'reason': 'stale', 'players': {}}), fa) == 'clean'
    # A drop: a guarded hold is a hard rule; his own fraud flags are information, not a reason to keep him.
    ours = {**card(50, 25, 1, [PG], status='ONTEAM', on_team=1), 'basis': 'autopilot'}
    assert verdict(checks(), ours, 'drop') == 'blocked'
    flagged = {'status': 'ok', 'players': {51: {'fragility': .7, 'flags': ['shooting_luck']}}}
    assert verdict(checks(fraud=flagged), {**ours, 'id': 51}, 'drop') == 'clean'
    assert verdict(checks(role=lambda pid: {'status': 'ok', 'role': 'starter', 'trend': 'growing', 'cause': 'rotation'}),
                   {**ours, 'id': 51}, 'drop') == 'caution'


def test_sanity_shows_second_nights_without_flagging_them():
    fa = {**card(9, 20, 1, [PG]), 'basis': 'autopilot'}
    side = sanity.side(checks(days={DATES[0]: [1], DATES[1]: [1]}), fa, 'add', start=DATES[0], through=DATES[2])
    assert '1 second night' in side['line'] and side['verdict'] == 'clean'


def test_sanity_shows_pundit_minutes_and_cautions_a_borrowed_role_ending_soon():
    from datetime import datetime, timezone
    fa = {**card(9, 20, 1, [PG]), 'basis': 'autopilot'}
    now = datetime(2026, 11, 22, 20, tzinfo=timezone.utc)
    shift = {'shift': 2.4, 'calls': [{'creator': 'Locked On', 'stance': 'add', 'age_days': 0.4, 'claims': {}}],
             'borrowed': [{'teammate': 'Tyrese Haliburton', 'status': 'Out', 'return_date': '2026-11-28', 'back': False}]}
    side = sanity.side(checks(now=now, pundit_minutes=lambda: {9: shift}), fa, 'add', start=DATES[0], through=DATES[2])
    assert side['verdict'] == 'caution'
    assert 'pundits +2.4 min (Locked On add 0d) · take cites Tyrese Haliburton out, ESPN return 11-28 · ' \
           'borrowed role may end soon' in side['line']
    later = {**shift, 'borrowed': [{**shift['borrowed'][0], 'return_date': '2027-01-20'}]}
    assert verdict(checks(now=now, pundit_minutes=lambda: {9: later}), fa) == 'clean'
    assert verdict(checks(now=now, pundit_minutes=lambda: {9: later}), fa, 'drop') == 'caution'  # minutes called up
    assert verdict(checks(now=now), fa, 'drop') == 'clean'
