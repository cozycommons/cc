"""Shared ESPN injury-feed availability rule, snapshots and the return-date scorer."""
import json
import sqlite3
from copy import deepcopy
from datetime import date, datetime, timezone
from pathlib import Path

import pytest

from courtside import forecast_model as model, injury_feed, market, publish, season, season_v2 as v2, simulation
from courtside.forecast_model import availability, return_plan, return_plans
from courtside.storage import SQLiteStore
from espn import injuries
from test_season import league, nba_schedule, ACCOUNT, NOW
from test_season_v2 import fixture_inputs, parameters
from test_simulation import add_league_matchup, forecast_setup  # noqa: F401 - pytest fixture

AS_OF = '2026-11-03'


def report(status='Out', kind='Ankle', returns=None, team=23, when='2026-11-02T22:33Z'):
    return {'status': status, 'type': kind, 'return_date': returns, 'date': when, 'team': team, 'name': 'Fixture'}


def feed_row(pid, status='Out', kind='Ankle', returns=None, when='2026-11-02T22:33Z', **extra):
    details = {'type': kind, **({'returnDate': returns} if returns is not None else {})}
    return {'id': '1', 'status': status, 'date': when, 'details': details, 'longComment': 'text stays data',
            'athlete': {'displayName': f'Player {pid}',
                        'links': [{'href': f'https://www.espn.com/nba/player/_/id/{pid}/fixture'}]}, **extra}


def raw_feed(*rows, team='23', stamp='2026-11-03T14:46:48Z'):
    return {'timestamp': stamp, 'status': 'success', 'injuries': [{'id': team, 'injuries': list(rows)}]}


def p(status, day, *, plan=None, next_game=False):
    return availability(status, day, AS_OF, next_game=next_game, plan=plan)


def test_feed_parse_maps_athlete_ids_type_return_date_and_newest_report():
    parsed = injuries.parse(raw_feed(
        feed_row(3907497, kind='Personal', returns='2026-11-04'),
        feed_row(4594327, returns='2026-11-10', when='2026-10-26T22:01Z'),
        feed_row(4594327, returns='2026-11-12', when='2026-10-20T22:01Z'),
        feed_row(5, returns='soon'),
        {'status': 'Out', 'athlete': {'displayName': 'No id'}}))
    assert set(parsed) == {3907497, 4594327, 5}
    assert parsed[3907497] == {'status': 'Out', 'type': 'Personal', 'return_date': '2026-11-04',
                               'return_date_raw': '2026-11-04', 'date': '2026-11-02T22:33Z', 'team': 23,
                               'name': 'Player 3907497'}
    assert parsed[4594327]['return_date'] == '2026-11-10'  # Newest report wins.
    assert parsed[5]['return_date'] is None and parsed[5]['return_date_raw'] == 'soon'
    with pytest.raises(ValueError):
        injuries.parse({'injuries': None})


def test_return_date_before_on_and_after_with_off_day_first_game():
    # Reported return Wednesday; the team is off that day and next plays Thursday.
    games = ['2026-11-03', '2026-11-05', '2026-11-07']
    plan = return_plan('OUT', report(returns='2026-11-04'), AS_OF, games)
    assert plan['first_back'] == '2026-11-05' and plan['availability_source'] == 'espn_return_date'
    assert p('OUT', '2026-11-03', plan=plan, next_game=True) == {'p_play': 0.0, 'availability_source': 'espn_return_date',
                                                                 'availability_rule': 'return_date_before'}
    assert p('OUT', '2026-11-05', plan=plan)['availability_rule'] == 'return_date_first_game'
    assert p('OUT', '2026-11-07', plan=plan)['availability_rule'] == 'return_date_after'
    assert p('OUT', '2026-11-05', plan=plan)['p_play'] == model.DTD_PLAY
    assert p('OUT', '2026-11-07', plan=plan)['p_play'] == model.ACTIVE_PLAY
    # A game on the reported date is the first game back.
    plan = return_plan('INJURY_RESERVE', report(returns='2026-11-05'), AS_OF, games)
    assert [p('INJURY_RESERVE', d, plan=plan)['p_play'] for d in games] == [0, model.DTD_PLAY, model.ACTIVE_PLAY]
    # Beyond the known schedule: every known game is before the return.
    plan = return_plan('OUT', report(returns='2026-11-10'), AS_OF, games)
    assert plan['first_back'] is None
    assert [p('OUT', d, plan=plan)['p_play'] for d in games] == [0, 0, 0]
    # Default OUT for the same dates: wait window, then the provisional .15.
    assert [p('OUT', d)['p_play'] for d in games] == [0, 0, model.OUT_RETURN]


def test_personal_undated_misses_next_game_only_and_default_rules_are_labelled():
    games = ['2026-11-04', '2026-11-05']
    plan = return_plan('OUT', report(kind='Personal'), AS_OF, games)
    assert plan['rule'] == 'personal_undated' and plan['missed_game'] == '2026-11-04'
    assert p('OUT', '2026-11-04', plan=plan, next_game=True) == {
        'p_play': 0.0, 'availability_source': 'default', 'availability_rule': 'personal_next_game'}
    assert p('OUT', '2026-11-05', plan=plan) == {
        'p_play': model.ACTIVE_PLAY, 'availability_source': 'default', 'availability_rule': 'personal_after'}
    # Non-personal undated OUT keeps the existing rule; only it is labelled the default rule.
    assert return_plan('OUT', report(), AS_OF, games) is None
    assert p('OUT', '2026-11-05') == {'p_play': 0, 'availability_source': 'default', 'availability_rule': 'default'}


@pytest.mark.parametrize('kind', ['Ankle', 'Personal'])
def test_passed_return_date_keeps_the_dated_plan_never_the_default(kind):
    """A valid returnDate before the forecast date still means DTD at the first game back, then ACTIVE."""
    remaining = ['2026-11-04', '2026-11-06']
    stale = report(kind=kind, returns='2026-11-01')
    # Remaining games only: the first remaining game is conservatively the first game back.
    plan = return_plan('OUT', stale, AS_OF, remaining)
    assert plan['rule'] == 'return_date' and plan['return_date_passed'] and plan['schedule_basis'] == 'remaining'
    assert plan['first_back'] == '2026-11-04'
    assert [p('OUT', d, plan=plan, next_game=d == remaining[0])['p_play'] for d in remaining] == [
        model.DTD_PLAY, model.ACTIVE_PLAY]
    # Full schedule: the first game back (Nov 2) already passed, so every remaining game is ACTIVE.
    plan = return_plan('OUT', stale, AS_OF, ['2026-10-31', '2026-11-02'] + remaining, full_schedule=True)
    assert plan['first_back'] == '2026-11-02' and plan['schedule_basis'] == 'season'
    assert [p('OUT', d, plan=plan, next_game=d == remaining[0]) for d in remaining] == [
        {'p_play': model.ACTIVE_PLAY, 'availability_source': 'espn_return_date', 'availability_rule': 'return_date_after'}]*2
    # Full schedule whose first game back is today: DTD today, ACTIVE afterwards.
    plan = return_plan('OUT', stale, AS_OF, ['2026-10-31', AS_OF] + remaining, full_schedule=True)
    assert plan['first_back'] == AS_OF
    assert [p('OUT', d, plan=plan)['p_play'] for d in [AS_OF] + remaining] == [model.DTD_PLAY] + [model.ACTIVE_PLAY]*2
    # Never the .15 default because the date passed.
    assert all(p('OUT', d, plan=plan)['p_play'] != model.OUT_RETURN for d in remaining)


def test_fantasy_status_gates_the_feed_dtd_and_active_stay_default():
    dated = report(status='Day-To-Day', returns='2026-11-04')
    assert return_plan('DAY_TO_DAY', dated, AS_OF, ['2026-11-04']) is None
    assert p('DAY_TO_DAY', '2026-11-04') == {'p_play': model.DTD_PLAY, 'availability_source': 'default',
                                             'availability_rule': 'default'}
    assert return_plan('ACTIVE', report(returns='2026-11-10'), AS_OF, ['2026-11-04']) is None
    assert p('ACTIVE', '2026-11-04', plan={'rule': 'return_date', 'return_date': '2026-11-10'})['p_play'] == model.ACTIVE_PLAY
    assert model.play_probability('OUT', '2026-11-05', AS_OF,
                                  plan=return_plan('OUT', report(returns='2026-11-04'), AS_OF, ['2026-11-05'])) == model.DTD_PLAY


def test_return_plans_skip_finished_games_and_read_the_full_schedule():
    schedule = {'2026-11-03': {23: {'state': 'post'}}, '2026-11-04': {23: {'state': 'pre'}}, '2026-11-05': {}}
    players = [(7, 23, 'OUT'), (8, 23, 'ACTIVE'), (9, 23, 'OUT')]
    reports = {7: report(returns='2026-11-03'), 8: report(returns='2026-11-04'), 9: report()}
    plans = return_plans(players, reports, AS_OF, schedule)
    assert set(plans) == {7} and plans[7]['first_back'] == '2026-11-04'
    # With the cached season schedule, today's finished game was the first game back.
    plans = return_plans(players, reports, AS_OF, schedule, {'2026-11-03': [23], '2026-11-04': [23]})
    assert plans[7]['first_back'] == '2026-11-03' and plans[7]['schedule_basis'] == 'season'
    assert p('OUT', '2026-11-04', plan=plans[7])['p_play'] == model.ACTIVE_PLAY


def card(pid, value, injury='ACTIVE', report_=None, slot=0):
    entry = {'lineupSlotId': slot, 'playerPoolEntry': {'player': {
        'id': pid, 'fullName': f'P{pid}', 'proTeamId': 23, 'injuryStatus': injury, 'eligibleSlots': [0, 12],
        'stats': [{'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': value}]}}}
    return market.player_card(entry, 2027, {pid: report_} if report_ else None)


def test_market_day_lineup_uses_card_report_and_labels_availability():
    now = datetime(2026, 11, 3, 12, tzinfo=timezone.utc)
    slates = [{'date': d, 'games': {23: {'state': 'pre', 'start': f'{d}T23:00:00Z'}} if d != '2026-11-04' else {}}
              for d in ('2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06')]
    roster = [card(1, 40, 'OUT', report(returns='2026-11-04')), card(2, 10)]
    counts = {0: 1, 12: 1}
    days = [market.day_lineup(roster, slates, counts, now, i, as_of=AS_OF) for i in range(4)]
    assert [d['starters'] for d in days] == [[2], [], [1], [1]]
    assert days[2]['points'] == round(40*model.DTD_PLAY, 2) and days[3]['points'] == round(40*model.ACTIVE_PLAY, 2)
    available, _ = market.scheduled_day(roster, slates, counts, now, 2, as_of=AS_OF)
    assert {r['player_id']: r['availability_source'] for r in available} == {1: 'espn_return_date', 2: 'default'}
    # A passed return date reaches market cards through their cached season dates.
    stale = card(1, 40, 'OUT', report(returns='2026-11-01'))
    assert market.day_lineup([stale, card(2, 10)], slates, counts, now, 0, as_of=AS_OF)['points'] == round(40*model.DTD_PLAY, 2)
    stale['season_dates'] = ['2026-11-01', '2026-11-03']
    assert market.day_lineup([stale, card(2, 10)], slates, counts, now, 0, as_of=AS_OF)['points'] == round(40*model.ACTIVE_PLAY, 2)
    labelled = market.availability_labels(roster, slates, AS_OF)
    assert [c['availability_source'] for c in labelled] == ['espn_return_date', 'default']
    assert labelled[0]['availability_plan']['first_back'] == '2026-11-05'
    # Without the report the same OUT player follows the default rule.
    plain = [card(1, 40, 'OUT'), card(2, 10)]
    assert market.day_lineup(plain, slates, counts, now, 2, as_of=AS_OF)['starters'] == [2]


def test_projected_lineup_shares_return_plans():
    payload = {'seasonId': 2027, 'teams': [{'id': 1, 'roster': {'entries': [
        {'lineupSlotId': 0, 'playerPoolEntry': {'player': {'id': 7, 'fullName': 'K', 'proTeamId': 23,
            'injuryStatus': 'OUT', 'eligibleSlots': [0, 12],
            'stats': [{'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': 30}]}}}]}}],
        'settings': {'rosterSettings': {'lineupSlotCounts': {'0': 1, '12': 1}}}}
    games = {23: {'state': 'pre', 'start': '2026-11-05T23:00:00Z'}}
    plans = {7: return_plan('OUT', report(returns='2026-11-04'), AS_OF, ['2026-11-05'])}
    players, expected, _ = simulation.projected_lineup(payload, [1], 3, games, True, day='2026-11-05', as_of=AS_OF,
                                                       next_games={7: '2026-11-05'}, returns=plans)
    assert players[0][0]['p_play'] == model.DTD_PLAY and players[0][0]['availability_source'] == 'espn_return_date'
    assert expected == [round(30*model.DTD_PLAY, 1)]
    players, _, _ = simulation.projected_lineup(payload, [1], 3, games, True, day='2026-11-05', as_of=AS_OF,
                                                next_games={7: '2026-11-05'})
    assert players == [[]]  # Default: OUT next game.


def test_scenario_band_varies_only_the_default_out_rule(monkeypatch):
    seen = []
    monkeypatch.setattr(simulation, 'simulate', lambda days, scores, **kw: seen.append(deepcopy(days)) or {'by_day': [50]})
    def row(pid, status, p_play, rule):
        return {'id': pid, 'mean': 20, 'p_play': p_play, 'status': status, 'availability_rule': rule}
    personal = row(1, 'OUT', model.ACTIVE_PLAY, 'personal_after')
    first_back = row(2, 'OUT', model.DTD_PLAY, 'return_date_first_game')
    after = row(3, 'OUT', model.ACTIVE_PLAY, 'return_date_after')
    fallback = row(4, 'OUT', model.OUT_RETURN, 'default')
    simulation.scenario_band([{'date': '2026-11-05', 'players': [[personal, first_back, after, fallback], []]}], [0, 0], 1.0,
                             trials=10)
    values = {pid: {d[0]['players'][0][pid-1]['p_play'] for d in seen} for pid in (1, 2, 3, 4)}
    assert values[1] == {model.ACTIVE_PLAY} and values[3] == {model.ACTIVE_PLAY}  # Never treated as the .15 fallback.
    assert values[2] == {.4, .8}  # A dated first game back shares the DTD sensitivity.
    assert values[4] == {0, .3}


def test_capture_snapshots_are_append_only_deduplicated_and_unavailable_is_default(tmp_path):
    db = sqlite3.connect(tmp_path/'evidence.sqlite3')
    raw = raw_feed(feed_row(7, returns='2026-11-10'))
    first = injury_feed.capture(db, datetime(2026, 11, 3, 15, tzinfo=timezone.utc), fetch=lambda: raw)
    again = injury_feed.capture(db, datetime(2026, 11, 3, 15, 5, tzinfo=timezone.utc),
                                fetch=lambda: {**raw, 'timestamp': 'later'})
    assert first['sha256'] == again['sha256']  # Response timestamp is not report content.
    changed = injury_feed.capture(db, datetime(2026, 11, 3, 16, tzinfo=timezone.utc),
                                  fetch=lambda: raw_feed(feed_row(7, returns='2026-11-12')))
    rows = injury_feed.history(db)
    assert [r['observed_at'] for r in rows] == [first['observed_at'], changed['observed_at']]
    assert rows[0]['players']['7']['return_date'] == '2026-11-10'
    assert injury_feed.raw_feed(db, first['observed_at']) == raw  # Full raw feed retained.
    with pytest.raises(sqlite3.DatabaseError, match='append only'):
        db.execute(f'DELETE FROM {injury_feed.TABLE}')
    assert injury_feed.reports(changed) == {7: changed['players']['7']}
    # The deduplicated fetch points at the archived row that holds its exact reports.
    assert injury_feed.reference(again) == {'status': 'ok', 'source': injuries.INJURIES_URL,
        'observed_at': again['observed_at'], 'feed_timestamp': 'later', 'sha256': first['sha256'],
        'raw_sha256': again['raw_sha256'], 'players': 1, 'raw_retained': False,
        'archive': {'status': 'saved', 'observed_at': first['observed_at'], 'sha256': first['sha256'],
                    'raw_sha256': first['raw_sha256']}}
    assert injury_feed.reference(first)['raw_retained'] is True

    def broken():
        raise OSError('offline')
    missing = injury_feed.capture(db, datetime(2026, 11, 3, 17, tzinfo=timezone.utc), fetch=broken)
    assert injury_feed.reports(missing) == {}
    assert injury_feed.reference(missing)['status'] == 'unavailable'
    assert injury_feed.resolve(db, injury_feed.reference(missing))['players'] == {}
    assert len(injury_feed.history(db)) == 2


def test_every_capture_reference_resolves_to_retained_evidence(tmp_path):
    """Same normalized players, changed raw timestamp/comment: the reference resolves the archived raw."""
    db = sqlite3.connect(tmp_path/'evidence.sqlite3')
    raw = raw_feed(feed_row(7, returns='2026-11-10'))
    edited = raw_feed(feed_row(7, returns='2026-11-10', longComment='edited comment'), stamp='2026-11-03T15:30:00Z')
    first = injury_feed.capture(db, datetime(2026, 11, 3, 15, tzinfo=timezone.utc), fetch=lambda: raw)
    second = injury_feed.capture(db, datetime(2026, 11, 3, 15, 30, tzinfo=timezone.utc), fetch=lambda: edited)
    assert second['sha256'] == first['sha256'] and second['raw_sha256'] != first['raw_sha256']
    ref = injury_feed.reference(second)
    assert ref['observed_at'] == second['observed_at'] and ref['raw_retained'] is False
    assert injury_feed.raw_feed(db, ref['observed_at']) is None  # This fetch's own body was not archived...
    resolved = injury_feed.resolve(db, ref)  # ...but its exact forecast input was.
    assert resolved['players'] == second['players'] and resolved['raw'] == raw and resolved['raw_retained'] is False
    assert injury_feed.resolve(db, injury_feed.reference(first))['raw_retained'] is True
    # A tampered or missing archive row is not claimed as evidence.
    assert injury_feed.resolve(db, {**ref, 'sha256': 'other'}) is None

    # Archive failure: the reports travel inline and nothing claims a saved row.
    class Broken:
        def execute(self, *a):
            raise sqlite3.OperationalError('database is locked')
    failed = injury_feed.capture(Broken(), datetime(2026, 11, 3, 16, tzinfo=timezone.utc), fetch=lambda: edited)
    ref = injury_feed.reference(failed)
    assert ref['archive'] == {'status': 'unavailable', 'error': 'OperationalError'} and ref['raw_retained'] is False
    assert injury_feed.resolve(db, ref) == {'players': failed['players'], 'raw': None, 'raw_retained': False,
                                            'source': 'inline'}


def tip(day, hour=0):
    return f'{day}T{hour:02d}:30:00Z'  # 00:30Z is the previous evening in New York.


def test_scorer_is_as_of_and_honest_about_insufficient_history():
    assert injury_feed.score([], {}, today=AS_OF)['status'] == 'insufficient_history'
    snaps = [
        {'observed_at': '2026-11-01T12:00:00+00:00', 'players': {
            '1': report(returns='2026-11-04'), '2': report(returns='2026-11-04'), '3': report(returns='2026-11-10'),
            '4': report(returns='2026-11-04'), '5': report(returns='2026-10-30'), '6': report(status='Day-To-Day', returns='2026-11-02')}},
        # A later identical report is not a new prediction; a moved date is.
        {'observed_at': '2026-11-02T12:00:00+00:00', 'players': {
            '1': report(returns='2026-11-04'), '2': report(returns='2026-11-06')}}]
    games = {1: [(tip('2026-11-03'), False), (tip('2026-11-05'), True)],
             2: [(tip('2026-11-03'), False), (tip('2026-11-05'), False), (tip('2026-11-06'), False),
                 (tip('2026-11-08'), True)],
             5: [(tip('2026-11-02'), True)]}
    schedule = {'days': {'2026-11-02': [23], '2026-11-04': [23], '2026-11-05': [23], '2026-11-07': [23]}}
    result = injury_feed.score(snaps, games, today='2026-11-08', schedule=schedule)
    outcomes = {(c['player_id'], c['return_date']): c['outcome'] for c in result['cases']}
    assert outcomes == {(1, '2026-11-04'): 'on_or_before', (2, '2026-11-04'): 'after', (3, '2026-11-10'): 'pending',
                        (4, '2026-11-04'): 'no_coverage', (2, '2026-11-06'): 'on_or_before'}
    by_key = {(c['player_id'], c['return_date']): c for c in result['cases']}
    assert by_key[(1, '2026-11-04')]['first_played'] == '2026-11-04' and by_key[(1, '2026-11-04')]['deadline'] == '2026-11-04'
    # The moved date's first scheduled game on/after it (Nov 7) was his first game back.
    assert by_key[(2, '2026-11-06')]['deadline'] == '2026-11-07'
    assert result['settled'] == 3 and result['status'] == 'insufficient_history'
    assert result['on_or_before_rate'] == pytest.approx(1/3)
    assert result['deadline_on_or_before_rate'] == pytest.approx(2/3)
    assert by_key[(2, '2026-11-06')]['return_date_outcome'] == 'after'
    assert result['first_scheduled_game_rate'] == pytest.approx(2/3)
    assert 'not an' in result['claim'] and 'Descriptive' in result['claim']


def test_scorer_never_settles_a_failure_from_incomplete_coverage():
    schedule = {'days': {d: [23] for d in ('2026-11-02', '2026-11-04', '2026-11-07')}}
    snaps = [{'observed_at': '2026-11-01T12:00:00+00:00', 'players': {
        '1': report(returns='2026-11-04'), '2': report(returns='2026-11-04'), '3': report(returns='2026-11-04')}}]
    games = {
        # Gap before a late observed play: Nov 4 unknown, so Nov 7 cannot show a late return.
        1: [(tip('2026-11-08'), True)],
        # A recorded DNP after an unknown earlier game proves nothing about that game.
        2: [(tip('2026-11-03'), None), (tip('2026-11-05'), False), (tip('2026-11-08'), True)],
        # Complete DNP coverage through the deadline settles a late return.
        3: [(tip('2026-11-02', 23), False), (tip('2026-11-05'), False)]}
    result = injury_feed.score(snaps, games, today='2026-11-09', schedule=schedule)
    by_player = {c['player_id']: c for c in result['cases']}
    assert by_player[1]['outcome'] == 'no_coverage' and by_player[1]['missing_games'] == ['2026-11-02', '2026-11-04']
    assert by_player[2]['outcome'] == 'no_coverage' and by_player[2]['missing_games'] == ['2026-11-02']
    assert by_player[3]['outcome'] == 'after' and by_player[3]['played_first_scheduled'] is False
    # Before the deadline game is final the same gap is pending, not a miss.
    assert {c['outcome'] for c in injury_feed.score(snaps, {1: games[1]}, today='2026-11-04',
                                                    schedule=schedule)['cases']} == {'pending'}


def test_scorer_ignores_a_same_day_game_before_the_report():
    schedule = {'days': {'2026-11-03': [23], '2026-11-05': [23]}}
    # Reported 2026-11-03 at 20:00 ET, after a 7pm ET tipoff that the player played.
    snaps = [{'observed_at': '2026-11-04T01:00:00+00:00', 'players': {'1': report(returns='2026-11-03')}}]
    games = {1: [('2026-11-04T00:00:00Z', True), (tip('2026-11-06'), False)]}
    case = injury_feed.score(snaps, games, today='2026-11-07', schedule=schedule)['cases'][0]
    assert case['deadline'] == '2026-11-05'  # The same-day game was not prospective.
    assert case['outcome'] == 'after' and case['first_played'] is None
    # Without a box row, an unknown same-day tipoff is a coverage gap, not a return.
    case = injury_feed.score(snaps, {1: [(tip('2026-11-06'), False)]}, today='2026-11-07', schedule=schedule)['cases'][0]
    assert case['outcome'] == 'no_coverage' and case['missing_games'] == ['2026-11-03']


def test_season_v2_current_week_and_future_return_follow_shared_plan():
    _, inputs, result = fixture_inputs()
    for team in inputs['rosters']:
        team['players'][0]['injury'] = 'OUT'
        team['players'][0]['injury_report'] = report(returns='2026-10-29')  # Week two, Thursday.
    params = parameters()
    params['noise']['sd_scale'] = 0
    draws, metadata = v2.simulate_scores(inputs, params, result['calendar'], 1, result['scoring_date'],
                                         trials=80, seed=71, absence=0, out_later=0)
    assert all(v == 0 for team in draws[0] for v in team)
    # No hazard: the dated return happens in week two despite out_return=0.
    assert all(v > 0 for team in draws[1] for v in team)
    plans = metadata['availability_inputs'][0]['return_plans']
    assert list(plans.values())[0]['first_back'] == '2026-10-29'
    assert metadata['availability_inputs'][0]['current'] == model.SEASON_V2_CURRENT_AVAILABILITY


def season_feed(when=NOW):
    return injury_feed.snapshot(raw_feed(feed_row(1, returns='2026-10-25'), team='1'), when.isoformat())


def test_season_v1_public_basis_ignores_the_feed_and_private_basis_uses_the_shared_rule():
    golden = json.loads((Path(__file__).parent/'fixtures'/'season-v1-golden.json').read_text())
    payload = league()
    payload['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']['injuryStatus'] = 'OUT'
    outputs = []
    for feed in (None, season_feed()):
        store = SQLiteStore(':memory:')
        store.save_account(ACCOUNT)
        saved = season.forecast(store, ACCOUNT, deepcopy(payload), nba_schedule(), now=NOW, trials=200, seed=71,
                                injuries=feed)
        outputs.append((saved, json.dumps(season.report(store, now=NOW, basis='public'), sort_keys=True),
                        season.report(store, now=NOW)))
        store.close()
    (without, public_without, private_without), (with_feed, public_with, private_with) = outputs
    # The frozen public basis, its report and its history are identical.
    assert {k: v for k, v in without.items() if k != 'private'} == {k: v for k, v in with_feed.items() if k != 'private'}
    assert public_with == public_without and 'private' not in json.loads(public_with)
    plain = SQLiteStore(':memory:')
    forecast = season.forecast(plain, ACCOUNT, league(), nba_schedule(), now=NOW, trials=200, seed=71)
    assert {k: v for k, v in forecast.items() if k != 'private'} == golden
    plain.close()
    # The private basis reads the feed through forecast_model.availability().
    assert with_feed['private']['modes'] != without['private']['modes']
    assert with_feed['private']['modes'] != with_feed['modes']
    (dated,), (default,) = with_feed['private']['availability'], without['private']['availability']
    assert dated['availability_source'] == 'espn_return_date' and dated['plan']['first_back'] == '2026-10-25'
    assert [g['p_play'] for g in dated['next_games'][:4]] == [0, 0, model.DTD_PLAY, model.ACTIVE_PLAY]
    assert default['availability_source'] == 'default'
    assert [g['p_play'] for g in default['next_games'][:4]] == [0, 0, 0, model.OUT_RETURN]
    assert with_feed['private']['injury_feed']['sha256'] == season_feed()['sha256']
    # Our team's expected private points move with the feed; the public basis does not.
    ours = lambda r: next(t for t in r['modes']['projections']['teams'] if t['id'] == 1)['expected_wins']
    assert ours(with_feed['private']) > ours(without['private'])
    assert private_with['modes'] == with_feed['private']['modes'] and private_with['model']['basis'] == season.PRIVATE_BASIS
    assert set(private_with['history']) == set(season.MODES) and private_with['public_basis']['modes'] == with_feed['modes']


def test_season_private_basis_passed_and_personal_returns_and_trade_confirmation_share_it():
    from courtside import trades
    payload = league()
    team = payload['teams'][0]['roster']['entries']
    team[0]['playerPoolEntry']['player']['injuryStatus'] = 'OUT'
    feed = injury_feed.snapshot(raw_feed(feed_row(1, kind='Personal', returns='2026-10-21'), team='1'), NOW.isoformat())
    store = SQLiteStore(':memory:')
    store.save_account(ACCOUNT)
    result = season.forecast(store, ACCOUNT, deepcopy(payload), nba_schedule(), now=NOW, trials=200, seed=71, injuries=feed)
    (row,) = result['private']['availability']
    # Passed Personal date, full schedule: his first game back (Oct 21) is behind us, so every game is ACTIVE.
    assert row['plan']['rule'] == 'return_date' and row['plan']['first_back'] == '2026-10-21'
    assert {g['p_play'] for g in row['next_games']} == {model.ACTIVE_PLAY}
    # Trade season confirmation uses the same private basis and snapshot.
    confirmation = trades.SeasonConfirmation(store, ACCOUNT, deepcopy(payload), nba_schedule(), trials=200, seed=71,
                                             injuries=feed)
    assert confirmation.health[1]['plan'] == row['plan']
    week = next(i for i, w in enumerate(result['calendar']) if w['start'] == '2026-10-26')
    expected = season.private_weekly_expectations(payload, [season.matchup_calendar(
        date(2026, 10, 20), 19, 2, 4)[week]], nba_schedule(), set(), as_of='2026-10-23', health=confirmation.health)
    assert expected[0][0] == pytest.approx(7*30*model.ACTIVE_PLAY)
    assert confirmation.expected[week][0] == pytest.approx(expected[0][0])
    store.close()


def test_public_snapshot_bytes_unchanged_by_injury_feed(forecast_setup, monkeypatch, tmp_path):
    base, client, entry, now, games, capture = forecast_setup
    add_league_matchup(base, entry)
    base['teams'][0]['roster']['entries'].append(entry(7, 'Out player', 60, 12, 'OUT'))

    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 10, 23, 15, 1, tzinfo=timezone.utc)
    monkeypatch.setattr(publish, 'datetime', FrozenDatetime)
    monkeypatch.setattr(season, 'datetime', FrozenDatetime)
    raw = raw_feed(feed_row(7, returns='2026-10-24'), feed_row(23, returns='2026-10-24'), team='5')
    account = {'id': 'test', 'season': 2027, 'league_id': 1, 'swid': 'owner', 'espn_s2': 'fixture'}
    season_payload = league()
    season_payload['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']['injuryStatus'] = 'OUT'
    outputs, seasons = [], []
    for name, fetch in (('without', None), ('with', lambda **kwargs: raw)):
        monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path/name))
        store = SQLiteStore()
        store.save_account({'id': 'test', 'season': 2027, 'league_id': 1, 'swid': 'owner', 'espn_s2': 'fixture'})
        store.close()
        if fetch:
            monkeypatch.setattr(injuries, 'fetch', fetch)
        result = capture()
        store = SQLiteStore()
        # Season export: the frozen public season-v1 basis beside a private basis that reads the feed.
        # After the matchup capture's roster observation, so the season export is fresh.
        seasons.append(season.forecast(store, account, deepcopy(season_payload), nba_schedule(),
                                       now=datetime(2026, 10, 23, 15, 0, 30, tzinfo=timezone.utc), trials=200,
                                       seed=71, injuries=season_feed() if fetch else None))
        out = tmp_path/f'{name}.json'
        publish.publish(store, out, allow_stale=True, with_extras=True)
        store.close()
        outputs.append((result, out.read_bytes()))
    (without, public_without), (with_feed, public_with) = outputs
    assert public_with == public_without
    assert 'season' in json.loads(public_with) and json.loads(public_with)['season']['modes']['balanced']
    # The private season basis changed with the feed; the published season export did not.
    assert seasons[1]['private']['modes'] != seasons[0]['private']['modes']
    assert seasons[1]['modes'] == seasons[0]['modes']
    assert with_feed['injury_feed']['status'] == 'ok' and without['injury_feed']['status'] == 'unavailable'
    assert with_feed['injury_returns']['7']['first_back'] == '2026-10-24'
    rows = {(r['id'], r['date']): r for r in with_feed['inputs'] if r['id'] == 7}
    assert rows[(7, '2026-10-24')]['p_play'] == model.DTD_PLAY
    assert rows[(7, '2026-10-24')]['availability_source'] == 'espn_return_date'
    assert rows[(7, '2026-10-24')]['p_play_default'] == 0
    assert rows[(7, '2026-10-25')]['p_play'] == model.ACTIVE_PLAY
    # The private v2 projection changed while the published scenario-v1 basis did not.
    assert with_feed['days'][-1]['ours'] != without['days'][-1]['ours']
    other = next(e for e in with_feed['league'] if not e['ours'])
    assert other['v2'] != next(e for e in without['league'] if not e['ours'])['v2']


def test_season_v2_availability_stays_pinned_to_hand_set_values():
    from courtside import learned
    _, inputs, result = fixture_inputs()
    for team in inputs['rosters']:
        team['players'][0]['injury'] = 'DAY_TO_DAY'
    runs = []
    for values in (None, {'values': {**learned.DEFAULTS, 'dtd_play': .1, 'active_play': .2}}):
        token = learned.CURRENT.set(values)
        try:
            runs.append(v2.simulate_scores(inputs, parameters(), result['calendar'], 1, result['scoring_date'],
                                           trials=40, seed=71, absence=0, out_later=0)[0])
        finally:
            learned.CURRENT.reset(token)
    assert runs[0] == runs[1]


def test_read_only_scorer_cli_report(tmp_path):
    path = tmp_path/'courtside.sqlite3'
    store = SQLiteStore(path)
    store.save_account({'id': 'test', 'season': 2027, 'league_id': 1, 'swid': 'owner', 'espn_s2': 'fixture'})
    injury_feed.capture(store.db, datetime(2026, 11, 3, 15, tzinfo=timezone.utc),
                        fetch=lambda: raw_feed(feed_row(7, returns='2026-11-10')))
    store.close()
    result = injury_feed.read_only_report(path, today='2026-11-04')
    assert result['snapshots'] == 1 and result['status'] == 'insufficient_history'
    assert result['counts']['no_coverage'] == 0 and result['counts']['pending'] == 1


def test_scorer_distinguishes_off_day_return_date_from_first_game():
    snaps = [{'observed_at': '2026-11-01T12:00:00Z',
              'players': {'1': report(returns='2026-11-04')}}]
    schedule = {'days': {'2026-11-02': [23], '2026-11-05': [23]}}
    games = {1: [('2026-11-02T23:00:00Z', False), ('2026-11-05T23:00:00Z', True)]}
    result = injury_feed.score(snaps, games, today='2026-11-07', schedule=schedule)
    assert result['on_or_before_rate'] == 0
    assert result['first_scheduled_game_rate'] == 1
    assert result['cases'][0]['return_date_outcome'] == 'after'
    assert result['cases'][0]['outcome'] == 'on_or_before'


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")
