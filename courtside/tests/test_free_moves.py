from copy import deepcopy
from datetime import timedelta

import pytest
from courtside import free_moves, out_starter
from test_add_path import card, payload, plan, rules, schedule, NOW


def fixture():
    roster = [card(4395628, 40, name='Zion Williamson', injury='OUT', eligible=[0,12,13],
                   injury_report={'return_date': '2026-10-23'}), card(2, 30, protected=True)]
    base = payload(roster)
    base['settings']['rosterSettings']['lineupSlotCounts']['13'] = 1
    return roster, [card(3, 21, name='Andrew Wiggins'), card(4, 17, name='Kyle Kuzma')], schedule([3,4], [3,4], [1,3,4]), base


def test_ir_route_retains_incumbents_counts_only_before_return():
    roster, pool, days, base = fixture()
    result = plan(roster, pool, days, payload=base, budget=3)
    assert result['status'] == 'shadow'
    step = result['plan']['free_steps'][0]
    assert step['add']['id'] == 3 and step['drop'] is None
    assert step['ir']['id'] == 4395628 and step['credited_games'] == ['2026-10-21','2026-10-22']
    assert result['today_action']['execution'] == 'shadow'
    assert roster[0]['slot'] == 12


@pytest.mark.parametrize('case,reason', [('dtd','DAY_TO_DAY'), ('occupied','occupied'), ('no_adds','No adds'),
 ('reserve','reserve'), ('no_game','No healthy'), ('positions','No healthy'), ('unknown','unknown'), ('count','count')])
def test_refusals(case, reason):
    roster, pool, days, base = fixture()
    budget, reserve = 3, 0
    if case == 'dtd': roster[0]['injury'] = 'DAY_TO_DAY'
    if case == 'occupied': roster.append(card(9, injury='OUT', slot=13))
    if case == 'no_adds': budget = 0
    if case == 'reserve': reserve = 3
    if case == 'no_game': pool = [card(10)]
    if case == 'positions': base['settings']['rosterSettings']['positionLimits'] = {'1': 1}
    if case == 'unknown': roster[0].pop('injury_report')
    if case == 'count': roster.pop()
    counts = {int(k):v for k,v in base['settings']['rosterSettings']['lineupSlotCounts'].items()}
    result = free_moves.plan(roster, pool, days, base, NOW, counts, rules=rules(budget), reserve=reserve)
    assert result['kind'] == 'blocked' and reason in result['reason']


def test_after_lock_never_proposes_future_ir_submission():
    roster, pool, days, base = fixture()
    result = plan(roster, pool, days, payload=base, now=NOW+timedelta(hours=9))
    assert all(s['conditional'] and s['effective_date'] > '2026-10-21' for s in result['free_move']['steps'])
    assert result['today_action']['kind'] != 'free_move'


def test_healthy_ir_plus_out_is_lineup_only():
    roster, pool, days, base = fixture()
    roster.append(card(9, slot=13))
    counts = {0:1,12:1,13:1}
    route = free_moves.plan(roster, pool, days, base, NOW, counts, rules=rules())
    assert route['kind'] == 'lineup' and route['activate']['id'] == 9 and not route['steps']


def test_return_only_drops_own_placeholder_and_improvement_requires_owner():
    roster = [card(1, 40, slot=13), card(2, 20), card(3, 10)]
    life = {'out_id':1, 'placeholder_id':3}
    kw = dict(today='2026-11-11', playing={1})
    assert free_moves.return_decision(roster, life, **kw)['drop']['id'] == 3
    roster[2]['projection'] = 21
    assert free_moves.return_decision(roster, life, **kw)['kind'] == 'owner_call'
    roster[2]['projection'] = 10
    assert free_moves.return_decision(roster, life, held={3}, **kw)['kind'] == 'owner_call'
    assert free_moves.return_decision(roster, life, acquired_today={3}, **kw)['kind'] == 'owner_call'


def test_deny_fraud_waiver_and_same_day_incumbent():
    roster, pool, days, base = fixture()
    for flag in [{'denied':True}, {'fraud_blocked':True}, {'status':'WAIVERS'}, {'readded':True}]:
        candidate = {**pool[0], **flag}
        result = plan(roster, [candidate,pool[1]], days, payload=base, budget=3)
        assert result['plan']['free_steps'][0]['add']['id'] == 4


def test_reminder_intervals_last_call_quiet_hours():
    from datetime import datetime, timezone
    now = datetime(2026,11,9,17,tzinfo=timezone.utc)
    for minutes,interval in [(180,30),(100,15),(25,5)]:
        deadline = now+timedelta(minutes=minutes)
        previous = {'state':'a','sent_at':now.isoformat()}
        assert not out_starter.reminder_due(previous,'a',deadline.isoformat(),now+timedelta(minutes=interval-1))
        assert out_starter.reminder_due(previous,'a',deadline.isoformat(),now+timedelta(minutes=interval))
        assert out_starter.reminder_due(previous,'news',deadline.isoformat(),now)
    midnight = now.replace(hour=6)  # 1 AM Eastern
    assert not out_starter.reminder_due(None,'a',(midnight+timedelta(hours=10)).isoformat(),midnight)
    assert out_starter.reminder_due(None,'a',(midnight+timedelta(hours=1)).isoformat(),midnight)
    assert out_starter.reminder_due({'state':'a','sent_at':now.isoformat()},'a',(now+timedelta(minutes=10)).isoformat(),now)


def test_new_injury_news_changes_reminder_state_without_private_values():
    from test_out_starter import radar, NOW as PUSH_NOW, PLAYING
    before = radar()
    after = deepcopy(before)
    after['roster_review'][0]['injury_report'] = {'status':'Out','return_date':'2026-11-07'}
    first = out_starter.hole(before,PUSH_NOW,PLAYING)
    second = out_starter.hole(after,PUSH_NOW,PLAYING)
    assert first['injury_state'] != second['injury_state']
    assert '24.92' not in out_starter.summary(second,PUSH_NOW)


def test_week_path_keeps_later_target_available_instead_of_greedy_free_fill():
    # Wiggins wins Tuesday alone, but the no-readd rule would lose his Saturday.
    roster, pool, days, base = fixture()
    roster[1].update(protected=True, drop_after='2026-10-22T14:00:00+00:00')
    pool = [card(3, 21, name='Greedy'), card(4, 18, name='Week first'), card(5, 19, name='Thursday')]
    days = schedule([3,4], [1], [1], [1,5], [1], [3], [1])
    greedy = plan(roster, pool, days, payload=base, budget=5, through='2026-10-27')
    # The first step and all later adds are in one budget and one scored path.
    assert greedy['plan']['path_steps'][0]['kind'] == 'ir_add'
    assert greedy['plan']['path_steps'][0]['add']['id'] == 4
    forced = plan(roster, pool, days, payload=base, budget=5, first_free_add=3)
    assert greedy['plan']['gain'] > forced['plan']['gain']
    assert sum(1 for s in greedy['plan']['steps'] if s.get('add')) <= 5
    assert greedy['plan']['gain'] == round(sum(d['points'] for d in greedy['plan']['days']) - greedy['baseline']['points'], 2)
    assert greedy['free_move']['gain'] == greedy['plan']['gain']


def test_expiring_hold_is_conditional_and_owner_protection_never_expires():
    roster, pool, days, base = fixture()
    roster[0].update(injury='ACTIVE', injury_report=None, protected=True)
    roster[1].update(protected=True, drop_after='2026-10-22T14:00:00+00:00')
    result = plan(roster, pool, days, payload=base, budget=3)
    assert all(s['drop']['id'] == 2 and s['effective_date'] >= '2026-10-22' for s in result['plan']['steps'] if s['drop']['id'] in {2,4395628})


def test_return_paths_price_whole_matchup_and_prefer_own_placeholder_on_ties():
    roster = [card(1, 40, slot=13), card(2, 20, protected=True), card(3, 10)]
    base = payload(roster)
    base['settings']['rosterSettings']['lineupSlotCounts'].update({'12': 1, '13': 1})
    days = schedule([1,2,3], [1,2,3], [1,2,3])
    paths = free_moves.return_paths(roster, {'out_id':1, 'placeholder_id':3}, [], days, base, NOW,
                                    rules(0), days[-1]['date'])
    assert paths and paths[0]['drop_id'] == 3
    assert paths[0]['matchup_gain'] > 0
    assert not paths[0]['truncated']
