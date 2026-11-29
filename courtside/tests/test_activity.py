from datetime import datetime, timedelta, timezone

from courtside import activity
from courtside.radar import acquisition_rules, normalize
from courtside.storage import SQLiteStore

NOW = datetime(2026, 10, 30, 15, tzinfo=timezone.utc)  # Friday 8am Pacific
SETTINGS = {'waiverProcessDays': ['SUNDAY'], 'waiverProcessHour': 8, 'waiverHours': 24,
            'acquisitionType': 'WAIVERS_TRADITIONAL'}
RULES = {'remaining_matchup': 4, 'used_matchup': 3}
DEADLINE = {'deadline': '2026-10-30T23:00:00+00:00', 'state': 'open'}


def card(pid, projection=20, private=None, **changes):
    return {'id': pid, 'name': f'P{pid}', 'team': 1, 'position': 1, 'eligible': [0, 12], 'injury': 'ACTIVE',
            'projection': projection, 'private_ppg': private if private is not None else projection,
            'droppable': True, 'slot': 12, 'roster_locked': False, 'status': 'FREEAGENT', 'on_team': 0,
            'recent_games': 3, 'recent_minutes': 30.0, 'projected_minutes': 30.0, 'protected': False, **changes}


def event(kind, team, pid, when, **changes):
    return {'id': f'{kind}-{team}-{pid}-{when.timestamp()}', 'date': int(when.timestamp()*1000),
            'first_seen': (when+timedelta(minutes=4)).isoformat(),
            'actions': [{'kind': kind, 'team_id': team, 'team': f'Team {team}', 'player_id': pid,
                         'player': f'P{pid}', **changes}], 'lineup_only': False}


def test_normalize_records_position_and_the_dropping_teams_draft_round():
    topic = {'id': 't', 'date': int(NOW.timestamp()*1000), 'messages': [
        {'messageTypeId': 179, 'targetId': 7, 'to': 2, 'from': 12, 'for': 1},
        {'messageTypeId': 178, 'targetId': 8, 'to': 2}]}
    drop, add = normalize(topic, {7: 'Seven', 8: 'Eight'}, {2: 'Them'}, {7: 5, 8: 1}, {(2, 7): 3, (2, 8): 1})['actions']
    assert drop['position'] == 5 and drop['draft_round'] == 3
    assert add['position'] == 1 and add['draft_round'] is None
    assert normalize(topic, {}, {})['actions'][0]['position'] is None


def test_waiver_clear_uses_the_pacific_processing_day_and_league_hour():
    # ESPN names Sunday 2026-11-01 (08:00Z, before the DST change); the league processes at 8am Pacific.
    assert activity.waiver_clear(1793520000000, SETTINGS) == '2026-11-01T16:00:00+00:00'
    assert activity.waiver_clear(None, SETTINGS) is None
    assert activity.waiver_clear(1793520000000, {'waiverProcessHour': None}) is None
    assert activity.next_process(SETTINGS, NOW) == '2026-11-01T16:00:00+00:00'
    assert activity.next_process(SETTINGS, datetime(2026, 11, 1, 16, tzinfo=timezone.utc)) == '2026-11-08T16:00:00+00:00'
    assert activity.next_process({}, NOW) is None


def test_waiver_clock_lists_only_waiver_players_with_priority_from_capture():
    pool = [card(1, 30, status='WAIVERS', waiver_date=1793520000000), card(2, 40), card(3, 10, status='WAIVERS', on_team=0)]
    clock = activity.waiver_clock(pool, SETTINGS, RULES, 7, NOW, DEADLINE)
    assert [p['id'] for p in clock['players']] == [1, 3]
    assert clock['players'][0]['clears_at'] == '2026-11-01T16:00:00+00:00' and clock['players'][1]['clears_at'] is None
    assert clock['our_priority'] == 7 and clock['add_deadline'] == DEADLINE and clock['adds'] == RULES
    assert activity.waiver_clock(pool, SETTINGS, RULES, None, NOW, DEADLINE)['our_priority'] is None


def test_role_security_levels():
    assert activity.role_security(card(1))['level'] == 'secure'
    assert activity.role_security(card(1, recent_minutes=12.0))['level'] == 'thin'
    assert activity.role_security(card(1, recent_games=1))['level'] == 'unverified'
    assert activity.role_security(card(1, injury_opening=['Star']))['level'] == 'dependent'


def test_blunders_rank_other_managers_drops_against_our_worst_unprotected_slot():
    roster = [card(10, 40), card(11, 15), card(12, 5, protected=True), card(13, 2, slot=13), card(4683778, 1, protected=True),
              card(14, 3, lineup_locked=True), card(15, 4, roster_locked=True)]
    pool = [card(20, 30), card(21, 25, status='WAIVERS', waiver_date=1793520000000), card(22, 12), card(23, 50)]
    events = [event('DROP', 2, 20, NOW-timedelta(hours=1)), event('DROP', 5, 21, NOW-timedelta(hours=2)),
              event('DROP', 6, 22, NOW-timedelta(hours=3)), event('DROP', 3, 23, NOW-timedelta(hours=1)),
              event('DROP', 7, 99, NOW-timedelta(hours=1)), event('DROP', 8, 20, NOW-timedelta(days=9))]
    candidates = [{'add': {'id': 20}, 'drop': {'id': 11, 'name': 'P11'}, 'assessment': {'chance_delta_pp': 1.5, 'points_delta': 4}}]
    result = activity.blunders(events, pool, roster, NOW, our_id=3, settings=SETTINGS, rules=RULES,
                               deadline=DEADLINE, candidates=candidates)
    assert result['worst']['id'] == 11  # configured protections, IR and locks exclude weak slots
    rows = result['rows']
    assert [r['player']['id'] for r in rows] == [20, 21]  # 22 is worse than our worst, 23 was our own drop
    other = [{**candidates[0], 'drop': {'id': 10, 'name': 'P10'}}]
    assessed = activity.blunders(events, pool, roster, NOW, our_id=3, settings=SETTINGS, rules=RULES,
                                 deadline=DEADLINE, candidates=other)['rows'][0]
    assert assessed['assessment']['drop'] == 'P10' and '· drop P10 ·' in assessed['claim_plan']
    hurting = [{**candidates[0], 'assessment': {'chance_delta_pp': -2.0, 'points_delta': -3}}]
    order = activity.blunders(events, pool, roster, NOW, our_id=3, settings=SETTINGS, rules=RULES,
                              deadline=DEADLINE, candidates=hurting)['rows']
    assert [r['player']['id'] for r in order] == [21, 20]  # a negative paired gain trails unassessed value
    assert rows[0]['role_delta'] == 15 and rows[0]['assessment']['chance_delta_pp'] == 1.5
    assert rows[0]['availability'] == {'state': 'free_agent', 'clears_at': None}
    assert rows[1]['availability'] == {'state': 'waivers', 'clears_at': '2026-11-01T16:00:00+00:00'}
    assert 'waivers' in rows[1]['assessment']['blocked_reason']
    assert rows[0]['dropped_by'] == 'Team 2' and rows[0]['role_security']['level'] == 'secure'
    assert rows[0]['claim_plan'] == ('Plan: add P20 (free agent now) · drop P11 · adds left 4 · '
                                     'lock Fri 4:00 PM PT · needs approval; no ESPN write')
    assert 'clears Sun 8:00 AM PT' in rows[1]['claim_plan']
    assert 'ESPN write' not in result['basis'] and result['blocked_reason'] is None


def test_blunders_block_without_a_droppable_slot_and_never_silently_show_no_gain():
    result = activity.blunders([], [], [card(1, protected=True)], NOW, our_id=3, settings=SETTINGS,
                               rules=RULES, deadline=DEADLINE)
    assert result['rows'] == [] and 'No droppable' in result['blocked_reason']
    plan = activity.claim_plan(card(1), card(2), {'state': 'waivers', 'clears_at': None}, {'used_matchup': 3}, {})
    assert 'clear time unverified' in plan and 'cap unverified' in plan and 'lock unverified' in plan


def test_manager_profiles_are_labelled_inferences_with_style_positions_and_signals():
    teams = {1: 'A', 2: 'B', 3: 'C'}
    events = []
    for i in range(6):
        events.append(event('ADD', 1, 100+i, NOW-timedelta(days=i), position=5))
        events.append(event('DROP', 1, 200+i, NOW-timedelta(days=i), draft_round=2+i))
    events.append(event('WAIVER ADD', 2, 300, NOW-timedelta(days=10), position=1))
    events.append(event('ADD', 2, 301, NOW-timedelta(days=12), position=None))
    events.append(event('TRADE', 3, 400, NOW-timedelta(days=13)))
    events.append(event('ADD', 3, 401, NOW+timedelta(days=1), position=1))  # future-dated rows never count
    rows = activity.manager_profiles(events, teams, {1: [5, 5, 5, 5], 2: [1, 5], 3: [1]}, NOW, {1: {'abbrev': 'AAA'}})
    a, b, c = rows
    assert a['id'] == 1 and a['abbrev'] == 'AAA' and a['style'] == 'streamer' and a['positions_chased'] == ['C']
    assert a['draft_cuts'] == 6 and {s['label'] for s in a['signals']} == {'Cuts picks', 'Hoards C'}
    assert a['recent_adds'] == 6 and a['basis'].startswith('Inference')
    assert b['style'] == 'balanced' and b['positions_known'] == 1 and [s['label'] for s in b['signals']] == ['Works waivers']
    assert c['adds'] == 0 and c['style'] == 'holder' and c['trades'] == 1 and c['signals'][0]['label'] == 'Trades'
    assert c['last_activity'] == int((NOW-timedelta(days=13)).timestamp()*1000)


def test_team_meta_uses_cached_public_logos_and_first_names_only():
    store = SQLiteStore(':memory:')
    store.set_preference('team_logo:https://example.com/x.png', {'logo': 'data:image/png;base64,bad', 'date': '2026-10-30'})
    base = {'members': [{'id': '{OWNER}', 'firstName': 'Jordan', 'lastName': 'Secret'}],
            'teams': [{'id': 3, 'abbrev': 'MMB', 'logo': 'https://g.espncdn.com/a.svg', 'primaryOwner': '{OWNER}'},
                      {'id': 4, 'abbrev': 'X', 'logo': 'https://example.com/x.png', 'owners': ['{other}']}]}
    meta = activity.team_meta(base, store)
    assert meta[3] == {'abbrev': 'MMB', 'logo': 'https://g.espncdn.com/a.svg', 'manager_first': 'Jordan'}
    assert meta[4] == {'abbrev': 'X', 'logo': None, 'manager_first': None}
    assert 'Secret' not in str(meta)
    store.close()


def test_scaled_acquisition_cap_comes_from_the_verified_matchup_calendar_not_matchup_ids():
    store = SQLiteStore(':memory:')
    payload = {'status': {'currentMatchupPeriod': 2}, 'settings': {'acquisitionSettings': {
        'matchupAcquisitionLimit': 1.0, 'matchupLimitPerScoringPeriod': True}}}
    ours = {'transactionCounter': {'acquisitions': 5, 'matchupAcquisitionTotals': {'2': 3}}}
    saved = {'matchup_id': 2, 'matchup_start': '2026-10-26', 'through': '2026-11-01',
             'game_days': {f'2026-{d}': True for d in ('10-26', '10-27', '10-28', '10-29', '10-30', '10-31', '11-01')}}
    rules = acquisition_rules(store, {'id': 'ours', 'season': 2027}, payload, ours, saved)
    assert rules['cap'] == 7 and rules['remaining_matchup'] == 4 and '7 game days' in rules['source']
    assert acquisition_rules(store, {'id': 'ours', 'season': 2027}, payload, ours, {**saved, 'matchup_id': 1})['cap'] is None
    assert acquisition_rules(store, {'id': 'ours', 'season': 2027}, payload, ours, {**saved, 'through': '2026-12-01'})['cap'] is None
    store.set_preference('radar_limits:ours:2027', {'matchup_id': 1, 'cap': 6, 'rate': 1.0, 'scaled': True, 'verified_at': '2026-10-21T15:15:11+00:00'})
    rules = acquisition_rules(store, {'id': 'ours', 'season': 2027}, payload, ours, saved)
    assert rules['cap'] == 7 and rules['last_verified'] == '2026-10-21T15:15:11+00:00'
    store.close()
