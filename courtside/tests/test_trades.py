"""Synthetic trade complementarity and private/read-only integration contracts."""
import ast
import copy
import io
import json
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

from courtside import cli, market_heat, season, trades, trade_lenses
from courtside.forecast_model import ACTIVE_PLAY
from courtside.storage import SQLiteStore

FIRST = date(2026, 10, 20)
NOW = datetime(2026, 10, 23, 12, tzinfo=timezone.utc)
ACCOUNT = {'id': 'fixture', 'season': 2027, 'league_id': 1, 'swid': 'owner', 'espn_s2': 'fake'}
POLICY = {'protected_players': [], 'ir_holds': [{'id': 4709138, 'name': 'Brandin Podziemski', 'until': '2026-10-31'}]}


def player(pid, pos, value=30, *, name=None, slot=12, injury='ACTIVE', pro=1):
    return {'playerId': pid, 'lineupSlotId': slot, 'playerPoolEntry': {'player': {
        'id': pid, 'fullName': name or f'Player {pid}', 'proTeamId': pro, 'injuryStatus': injury,
        'defaultPositionId': pos+1, 'eligibleSlots': [pos, 12, 13], 'stats': [
            {'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': value},
            {'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 5,
             'scoringPeriodId': 4, 'appliedTotal': 99999}]}}}


def league():
    rosters = [[player(1, 0, 40), player(2, 0, 30)],
               [player(3, 4, 40), player(4, 4, 30)],
               [player(5, 0, 35), player(6, 4, 35)],
               [player(7, 0, 35), player(8, 4, 35)]]
    return {'seasonId': 2027, 'scoringPeriodId': 4,
        'status': {'currentMatchupPeriod': 1, 'firstScoringPeriod': 1},
        'settings': {'scheduleSettings': {'matchupPeriodCount': 4, 'playoffTeamCount': 2,
            'playoffMatchupPeriodLength': 1, 'playoffSeedingRule': 'H2H_RECORD'},
            'scoringSettings': {'matchupTieRule': 'NONE'},
            'rosterSettings': {'lineupSlotCounts': {'0': 1, '4': 1, '12': 3, '13': 1}}},
        'teams': [{'id': i, 'name': f'Team {i}', 'owners': ['owner'] if i == 1 else [],
            'record': {'overall': {'wins': 0, 'losses': 0, 'ties': 0, 'pointsFor': i}},
            'roster': {'entries': roster}} for i, roster in enumerate(rosters, 1)],
        'schedule': [{'matchupPeriodId': week,
            'home': {'teamId': i, 'totalPoints': 60, 'pointsByScoringPeriod': {'4': 0}},
            'away': {'teamId': i+1, 'totalPoints': 60, 'pointsByScoringPeriod': {'4': 0}}}
            for week in range(1, 5) for i in (1, 3)]}


def nba_schedule():
    return {'first': FIRST.isoformat(), 'through': '2027-04-30', 'source': 'synthetic schedule',
        'captured_at': NOW.isoformat(), 'days': {(FIRST+timedelta(days=i)).isoformat(): [1, 2]
            for i in range((date(2027, 4, 30)-FIRST).days+1)}}


@pytest.fixture(autouse=True)
def offline(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    def forbidden(*args, **kwargs): pytest.fail('Trade tests must never access the network')
    monkeypatch.setattr('urllib.request.urlopen', forbidden)


@pytest.fixture
def setup():
    store = SQLiteStore()
    store.save_account(ACCOUNT)
    store.set_preference('policy', POLICY)
    yield store, league(), nba_schedule()
    store.close()


def search(payload, schedule):
    projected = trades.projection_payload(payload)
    value = trades.LineupValue(projected, schedule, date(2026, 10, 24), date(2026, 11, 20))
    return trades.find_candidates(projected, 1, value, POLICY), value


def generate(setup, **kwargs):
    store, payload, schedule = setup
    return trades.generate(store, ACCOUNT, payload, schedule, now=NOW, trials=200, **kwargs)


def test_best_legal_lineup_finds_positional_complementarity_without_mutation(setup):
    _, payload, schedule = setup
    original = copy.deepcopy(payload)
    (rows, _), value = search(payload, schedule)
    # Two PGs vs two centers. Swapping the benched 30-FPTS players fills both vacancies.
    assert value.value({1, 2}) == 7*40
    assert value.value({1, 4}) == 7*70
    candidate = next(r for r in rows if [p['id'] for p in r['give']] == [2]
                     and [p['id'] for p in r['get']] == [4])
    assert candidate['our_gain'] == candidate['their_gain'] == 210
    assert payload == original
    assert value.value(set()) == 0


def test_value_matches_existing_season_lineups_with_schedule_off_days(setup):
    _, payload, schedule = setup
    schedule['days']['2026-10-24'] = []
    (rows, _), value = search(payload, schedule)
    projected = trades.projection_payload(payload)
    expected = season.weekly_expectations(projected, [(value.start, value.end)], schedule, 1)
    assert value.value({1, 2}) == expected[0][0]/4
    assert value.value({1, 2}) == 27*40/4


def test_mccain_eligible_when_policy_omits_protection(setup):
    _, payload, schedule = setup
    payload['teams'][0]['roster']['entries'][1] = player(4683778, 0, name='Jared McCain')
    payload['teams'][0]['roster']['entries'].append(player(999, 0, 29, name='Jared McCain'))
    (rows, _), _ = search(payload, schedule)
    assert rows
    assert any(p['id'] == 4683778 for row in rows for p in row['give'])
    projected = trades.projection_payload(payload)
    value = trades.LineupValue(projected, schedule, date(2026,10,24), date(2026,11,20))
    protected = {**POLICY, 'protected_players': [{'id':4683778}, {'id':999}]}
    guarded, _ = trades.find_candidates(projected, 1, value, protected)
    assert all(p['id'] not in {4683778,999} for row in guarded for p in row['give'])


def test_ir_hold_and_out_never_count_or_become_trade_pieces(setup):
    _, payload, schedule = setup
    payload['teams'][0]['roster']['entries'] += [
        player(4709138, 4, 9999, name='Brandin Podziemski', slot=13),
        player(99, 4, 9999, injury='OUT'), player(98, 4, 9999, injury='INJURY_RESERVE')]
    (rows, _), value = search(payload, schedule)
    assert value.value({1, 2}) == 280
    assert {4709138, 99, 98}.isdisjoint(value.entries)
    assert all(p['id'] not in {4709138, 99, 98} for r in rows for p in r['give']+r['get'])
    assert payload['teams'][0]['roster']['entries'][2]['lineupSlotId'] == 13


def test_missing_or_invalid_season_projection_fails_closed(setup):
    store, payload, _ = setup
    payload['teams'][0]['roster']['entries'][1]['playerPoolEntry']['player']['stats'] = []
    with pytest.raises(ValueError, match='season projection'):
        generate(setup)
    assert store.get_preference('trades:fixture:2027') is None


def test_strict_both_gain_and_partner_floor_filter(setup):
    _, payload, schedule = setup
    # Same positions on both teams: either one side loses or both stay equal.
    payload['teams'][1]['roster']['entries'] = [player(3, 0, 40), player(4, 0, 30)]
    (rows, _), _ = search(payload, schedule)
    assert all(r['partner_team_id'] != 2 for r in rows)
    # A fake value function isolates the precise thresholds, including positive-but-too-small gains.
    class Values:
        start = date(2026, 10, 25)
        entries = {p['playerId']: p for t in payload['teams'] for p in t['roster']['entries']}
        slates = {frozenset({1}): 7}
        weeks = 1
        def value(self, ids):
            table = {frozenset({1, 2}): 100, frozenset({3, 4}): 100,
                     frozenset({1, 4}): 110, frozenset({2, 3}): .5+100}
            return table.get(frozenset(ids), 0)
    rows, _ = trades.find_candidates(payload, 1, Values(), POLICY, pair_limit=0)
    assert not rows


def test_rank_uses_our_gain_instead_of_minimum_mutual_gain(setup):
    _, payload, schedule = setup
    # Give the starting 40 PG for a benched 30 C: ours +20/game, theirs +40/game.
    # Give the benched 30 PG for a starting 40 C: ours +40/game, theirs +20/game.
    (rows, _), _ = search(payload, schedule)
    assert rows == sorted(rows, key=trades._rank)
    assert rows[0]['our_gain'] > rows[-1]['our_gain']
    lopsided = [{'our_gain': 100, 'their_gain': 2}, {'our_gain': 50, 'their_gain': 50}]
    for row in lopsided:
        row.update(partner_team_id=2, give=[{'id': 1}], get=[{'id': 3}])
    assert sorted(lopsided, key=trades._rank)[0]['our_gain'] == 100
    assert all(r['our_gain'] > 1 and r['their_gain'] >= 1 for r in rows)


def test_doubles_are_evaluated_capped_and_limited_per_partner(setup):
    _, payload, schedule = setup
    payload['settings']['rosterSettings']['lineupSlotCounts'].update({'0': 2, '4': 2})
    payload['teams'][0]['roster']['entries'] += [player(9, 0, 28), player(10, 0, 27)]
    payload['teams'][1]['roster']['entries'] += [player(11, 4, 28), player(12, 4, 27)]
    (rows, searched), _ = search(payload, schedule)
    assert any(len(r['give']) == len(r['get']) == 2 for r in rows)
    assert all(r['doubles'] <= trades.PAIR_LIMIT for r in searched.values())
    assert len(rows) <= trades.OVERALL
    assert all(sum(r['partner_team_id'] == tid for r in rows) <= trades.PER_TEAM for tid in range(2, 5))


def test_generated_report_shape_private_partner_context_and_no_history_changes(setup):
    store, payload, schedule = setup
    before = copy.deepcopy(payload)
    result = generate(setup)
    assert result == store.get_preference('trades:fixture:2027')
    assert result['private'] is True and result['generated_at'] == NOW.isoformat()
    assert result['horizon']['weeks'] == 4
    assert result['horizon']['start'] == '2026-10-24'
    assert result['partners'] and len(result['partners']) == 3
    partner = next(p for p in result['partners'] if p['id'] == 2)
    assert 'C' in partner['surplus'] and 'PG' in partner['need']
    assert partner['standing'] == 3 and 0 <= partner['playoff_pct'] <= 100
    rows = result['trades']+result['flagged_trades']
    assert rows and all('why' in r and isinstance(r['confirmed'], bool) for r in rows)
    row = rows[0]
    assert set(row['give'][0]) == {'id', 'name', 'pos'}
    assert row['acceptance']['weakest_slot'] == 'PG'
    assert row['acceptance']['weakest_slot_improves']
    assert all(row[f'{p}_playoff_{when}'] is not None for p in ('our', 'their') for when in ('before', 'after'))
    assert result['trades'] == sorted(result['trades'], key=trades._rank)
    assert payload == before
    assert store.get_preference('season:fixture') is None
    assert not store.db.execute('SELECT * FROM season_baselines').fetchall()
    assert not store.db.execute('SELECT * FROM season_forecasts').fetchall()
    assert not any(json.dumps(k) in json.dumps(result) for k in ('swid', 'espn_s2', 'league_id', 'owners', 'owner'))
    assert trades.report(store, now=NOW)['stale'] is False
    assert trades.report(store, now=NOW+timedelta(days=2))['stale'] is True


def test_confirmation_keeps_form_today_and_live_scores_fixed(setup, monkeypatch):
    store, payload, schedule = setup
    payload['status']['currentMatchupPeriod'] = 2
    payload['scoringPeriodId'] = 8  # Oct 27
    for match in payload['schedule']:
        for side in ('home', 'away'):
            match[side]['pointsByScoringPeriod']['8'] = 0
    original = copy.deepcopy(payload)
    context = trades.SeasonConfirmation(store, ACCOUNT, payload, schedule, trials=100, seed=71)
    seen = []
    def simulate(teams, expected, pairings, rules, current, ratios, k, **kwargs):
        seen.append((expected, ratios, kwargs))
        return [{'id': t['id'], 'playoff_pct': 50} for t in teams]
    monkeypatch.setattr(season, 'simulate_mode', simulate)
    context.check(trades._swapped(payload, 1, 2, {2}, {4}), {1, 2})
    expected, ratios, kwargs = seen[0]
    assert ratios == context.ratios
    assert expected[0] == context.expected[0]  # Completed week unchanged.
    assert kwargs['fixed'] == context.fixed
    # Private season-v1 basis: the incoming ACTIVE player's games carry the shared ACTIVE play rate.
    assert kwargs['current_means'][0] == pytest.approx(context.remaining[0]+5*30*ACTIVE_PLAY)
    assert payload == original


@pytest.mark.parametrize('current,scoring_day', [(1, 4), (1, 6), (2, 8)])
def test_confirmation_full_roster_matches_regular_season_and_swap_availability(
        setup, monkeypatch, current, scoring_day):
    store, payload, schedule = setup
    # Nonsequential IDs and unsorted roster order guard against ID/index mixing.
    mapping = dict(zip([t['id'] for t in payload['teams']], [9, 3, 12, 7]))
    for team in payload['teams']:
        team['id'] = mapping[team['id']]
    for match in payload['schedule']:
        for side in ('home', 'away'):
            match[side]['teamId'] = mapping[match[side]['teamId']]
    payload['teams'][0]['roster']['entries'] += [
        player(90, 4, 65, injury='OUT'),
        player(4709138, 4, 70, slot=13)]
    payload['teams'][1]['roster']['entries'].append(player(91, 0, 65, injury='INJURY_RESERVE'))
    payload['status']['currentMatchupPeriod'] = current
    payload['scoringPeriodId'] = scoring_day
    for match in payload['schedule']:
        for side in ('home', 'away'):
            match[side]['pointsByScoringPeriod'][str(scoring_day)] = 0
    original = copy.deepcopy(payload)
    result = generate(setup)
    context = trades.SeasonConfirmation(store, ACCOUNT, payload, schedule, trials=200, seed=71)
    forecast = season.forecast(store, ACCOUNT, payload, schedule, now=NOW, trials=200, seed=71)
    # Trade odds inherit the private season-v1 basis (shared availability), not the public one.
    balanced = {t['id']: t['playoff_pct'] for t in forecast['private']['modes']['balanced']['teams']}
    assert context.before == balanced
    assert {p['id']: p['playoff_pct'] for p in result['partners']} == {
        tid: pct for tid, pct in balanced.items() if tid != result['our_team_id']}
    public = {t['id']: t['playoff_pct'] for t in forecast['modes']['balanced']['teams']}
    assert 0 < public[9] < 100  # Public basis: the injury-heavy roster retains future production.
    # Private basis: undated INJURY_RESERVE keeps the shared default rule (.15 per later game) all season.
    assert balanced[3] < public[3]
    rows = result['trades']+result['flagged_trades']
    assert all(p['id'] not in {90, 91, 4709138} for r in rows for p in r['give']+r['get'])
    assert all(r['our_playoff_before'] == balanced[9] for r in rows
               if r['confirmation_status'] != 'not_run')
    swapped = trades._swapped(payload, 9, 3, {2}, {4})
    captured = []
    def simulate(teams, expected, *args, **kwargs):
        captured.append(expected)
        return [{'id': t['id'], 'playoff_pct': 50} for t in teams]
    monkeypatch.setattr(season, 'simulate_mode', simulate)
    context.check(swapped, {9, 3})
    full = context.expect(swapped, context.weeks, current)
    # Every subsequent matchup includes OUT players at the shared rule's rate even when tomorrow
    # is already the next matchup; unaffected teams keep their own columns.
    assert captured[0][current:] == full[current:]
    assert payload == original


def test_relative_positions_rank_excess_not_ordinary_vacancies():
    def detail(empty, bench):
        return {'positions': [dict(pos=pos, slots=slots, empty_starts=e,
            benched_eligible_games=b) for pos, slots, e, b in zip(
                ['PG', 'SG', 'SF', 'C', 'UTIL'], [1, 1, 1, 1, 3], empty, bench)]}
    details = {1: detail([10, 10, 10, 10, 30], [1, 1, 1, 1, 3]),
               2: detail([10, 10, 10, 10, 30], [1, 1, 1, 1, 3]),
               3: detail([14, 13, 15, 15, 42], [5, 4, 6, 6, 15])}
    raw = copy.deepcopy(details)
    trades.relative_positions(details, 4)
    assert details[1]['need'] == details[1]['surplus'] == []
    assert details[2]['need'] == details[2]['surplus'] == []
    assert details[3]['need'] == ['C', 'SF']  # cap, descending excess, stable ties
    assert details[3]['surplus'] == ['C', 'SF']
    assert all(d['positions'] == raw[tid]['positions'] for tid, d in details.items())
    # A three-seat UTIL excess of 12 is four per slot, not twelve; at the
    # threshold it ranks with PG. SG's three excess games do not qualify.
    for tid in details:
        details[tid]['positions'] = [p for p in details[tid]['positions'] if p['pos'] not in {'C', 'SF'}]
    trades.relative_positions(details, 4)
    assert details[3]['need'] == details[3]['surplus'] == ['PG', 'UTIL']
    # Above-median alone is insufficient when the proportional margin is small.
    uniform = {tid: detail([n]*5, [n]*5) for tid, n in enumerate([100, 100, 110])}
    trades.relative_positions(uniform, 4)
    assert all(not d['need'] and not d['surplus'] for d in uniform.values())


@pytest.mark.parametrize('after,confirmed,acceptable', [({1: 55, 2: 55}, True, True),
    ({1: 55, 2: 50}, False, True), ({1: 55, 2: 49}, False, False),
    ({1: 49, 2: 55}, False, True)])
def test_confirmation_requires_both_rise_and_flags_partner_decreases(setup, monkeypatch, after, confirmed, acceptable):
    class Confirmation:
        rules = {'regular': 1, 'length': 1}
        today = date(2026, 10, 23)
        weeks = [(FIRST, date(2027, 3, 1))]
        before = {i: 50 for i in range(1, 5)}
        promoted, forecast = None, {'version': 'season-v1', 'fallback': True, 'reason': 'synthetic'}
        def __init__(self, *args, **kwargs): pass
        def check(self, swapped, changed_ids): return {**self.before, **after}
        def with_lens(self, payload): return self
    monkeypatch.setattr(trades, 'SeasonConfirmation', Confirmation)
    result = generate(setup)
    row = next(r for r in result['trades']+result['flagged_trades'] if r['partner_team_id'] == 2)
    assert row['confirmed'] is confirmed
    assert row['acceptance']['acceptable'] is acceptable
    assert (row in result['trades']) is acceptable


def test_capture_one_read_only_league_fetch_and_cli_summary(setup, monkeypatch, capsys):
    _, payload, schedule = setup
    class ReadOnlyClient:
        calls = []
        def get_available_players(self, limit):
            assert limit == 1000
            return []
        def get_league(self, views):
            self.calls.append(views)
            return copy.deepcopy(payload)
    client = ReadOnlyClient()
    monkeypatch.setattr(season, 'load_schedule', lambda *args, **kwargs: schedule)
    monkeypatch.setattr(trade_lenses, 'refresh_history', lambda *args: {'source': 'synthetic'})
    result = trades.capture(now=NOW, client=client, trials=40)
    assert len(client.calls) == 1
    assert {'mSettings', 'mTeam', 'mRoster'} <= set(client.calls[0])
    monkeypatch.setattr(trades, 'capture', lambda **kwargs: result)
    monkeypatch.setattr('sys.argv', ['courtside', 'trades'])
    cli.main()
    assert json.loads(capsys.readouterr().out) == result


def test_cli_failure_is_secret_safe_and_retains_saved_report(setup, monkeypatch, capsys):
    store = setup[0]
    store.set_preference('trades:fixture:2027', {'sentinel': True})
    def fail(**kwargs): raise RuntimeError('SECRET_COOKIE_AND_PRIVATE_URL')
    monkeypatch.setattr(trades, 'capture', fail)
    monkeypatch.setattr('sys.argv', ['courtside', 'trades'])
    with pytest.raises(SystemExit) as error:
        cli.main()
    assert error.value.code == 1
    output = capsys.readouterr()
    assert not output.out and 'SECRET' not in output.err
    assert store.get_preference('trades:fixture:2027') == {'sentinel': True}


def test_api_reads_saved_report_without_account_secrets_or_refresh(setup, monkeypatch):
    from courtside.server import Handler
    store = setup[0]
    generate(setup)
    def forbidden(*args, **kwargs): pytest.fail('GET must only read saved state')
    monkeypatch.setattr(trades, 'capture', forbidden)
    monkeypatch.setattr(trades, 'generate', forbidden)
    monkeypatch.setattr(SQLiteStore, 'get_account', forbidden)
    handler = Handler.__new__(Handler)
    handler.path = '/api/trades'
    handler.wfile = io.BytesIO()
    handler.send_response = lambda code: None
    handler.send_header = lambda *args: None
    handler.end_headers = lambda: None
    handler._respond(False)
    assert json.loads(handler.wfile.getvalue())['generated_at'] == NOW.isoformat()
    codes = []
    handler.send_error = lambda code: codes.append(code)
    handler.do_POST()
    assert codes == [501]  # Trade report itself still has no execution/refresh POST.
    store.db.execute('UPDATE accounts SET season=2028')
    assert trades.report(store)['trades'] == []


def test_module_references_no_espn_write_methods():
    tree = ast.parse(Path(trades.__file__).read_text())
    calls = {n.func.attr for n in ast.walk(tree) if isinstance(n, ast.Call) and
             isinstance(n.func, ast.Attribute) and isinstance(n.func.value, ast.Name) and
             n.func.value.id == 'client'}
    assert calls == {'get_league', 'get_available_players'}
    assert not {'run_lineup', 'submit_lineup', 'post', '_post'} & {
        n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}


def test_labeled_existing_fallback_is_retained_but_never_traded(setup):
    store, payload, schedule = setup
    fallback = player(99, 4, 1, name='Fallback Player')
    fallback['playerPoolEntry']['player']['stats'] = [
        {'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 2, 'appliedTotal': 14}]
    payload['teams'][1]['roster']['entries'].append(fallback)
    result = generate(setup)
    assert result['estimated'] == [{'id': 99, 'name': 'Fallback Player', 'pos': 'C',
                                   'value': 2, 'source': 'recent7'}]
    assert all(p['id'] != 99 for row in result['trades']+result['flagged_trades']
               for p in row['give']+row['get'])


@pytest.mark.parametrize('our_gain,their_gain,passes', [(1, 2, False), (2, .5, False),
                                                      (2, 1, True), (0, 3, False)])
def test_exact_point_floors(setup, our_gain, their_gain, passes):
    payload = setup[1]
    payload['teams'] = payload['teams'][:2]
    class Values:
        start = date(2026, 10, 25)
        entries = {p['playerId']: p for t in payload['teams'] for p in t['roster']['entries']}
        slates = {frozenset({1}): 7}
        weeks = 1
        def value(self, ids):
            table = {frozenset({1, 2}): 100, frozenset({3, 4}): 100,
                     frozenset({1, 4}): 100+our_gain, frozenset({2, 3}): 100+their_gain}
            return table.get(frozenset(ids), 0)
    rows, _ = trades.find_candidates(payload, 1, Values(), POLICY, pair_limit=0)
    found = any([p['id'] for p in r['give']] == [2] and [p['id'] for p in r['get']] == [4] for r in rows)
    assert found is passes


def test_position_caps_count_out_players_but_not_ir(setup):
    _, payload, schedule = setup
    payload['settings']['rosterSettings']['positionLimits'] = {'5': 1}
    # Our OUT center still occupies a non-IR roster position, even though he contributes no points.
    payload['teams'][0]['roster']['entries'].append(player(90, 4, 90, injury='OUT'))
    (rows, _), _ = search(payload, schedule)
    assert not any(r['partner_team_id'] == 2 for r in rows)
    payload['teams'][0]['roster']['entries'][-1]['lineupSlotId'] = 13
    (rows, _), _ = search(payload, schedule)
    assert any(r['partner_team_id'] == 2 for r in rows)


def test_confirmation_walks_the_ranking_until_three_confirm_or_fifteen_checks(setup, monkeypatch):
    _, payload, schedule = setup
    payload['teams'][2]['roster']['entries'] = [player(5, 4, 36), player(6, 4, 32)]
    result = generate(setup)
    rows = sorted(result['trades']+result['flagged_trades'], key=trades._rank)
    checked = [r for r in rows if r['confirmation_status'] != 'not_run']
    assert result['confirmation']['checked'] == len(checked) <= trades.CONFIRM_MAX
    assert result['confirmation']['confirmed'] == sum(r['confirmed'] for r in rows) <= trades.CONFIRM_TARGET
    assert rows[:len(checked)] == checked  # checks run strictly in ranked order
    if len(checked) < min(len(rows), trades.CONFIRM_MAX):
        assert result['confirmation']['confirmed'] == trades.CONFIRM_TARGET  # stopped early only after enough confirmations


def test_connected_owner_selects_our_team_instead_of_team_one(setup):
    store, payload, schedule = setup
    payload['teams'][0]['owners'] = []
    payload['teams'][2]['owners'] = ['{OWNER}']
    assert generate(setup)['our_team_id'] == 3


def role_player(pid=1, minutes=20):
    p = trades._player(player(pid, 0, 20))
    p['stats'][0]['averageStats'] = {'28': minutes}
    return p


def role_game(**changes):
    return {'event_id': 'game', 'minutes': 40, 'fga': 10, 'three_pa': 5, 'fta': 2,
            'dnp': False, 'stats': {}, 'tipoff': (NOW-timedelta(days=1)).isoformat(),
            'observed_at': (NOW-timedelta(hours=12)).isoformat(), **changes}


@pytest.mark.parametrize('count', [0, 1, 2, 3, 4])
def test_private_lens_shrinks_tiny_samples_and_uses_only_last_three(count):
    lens = trade_lenses.player_lens(role_player(), 2027, [role_game()]*count, [])
    n = min(count, 3)
    role = round(20*(3*20+n*40)/(3+n)/20, 2)
    expected = round(20+n/(6+n)*(role-20), 2)
    assert lens['private_ppg'] == expected
    assert lens['recent_games'] == n
    assert lens['public_ppg'] == 20
    assert lens['role_weight'] == n/(6+n)
    # The combined workload weight is at most 1/6; baseline has most weight.
    assert n/(6+n)*n/(3+n) <= 1/6
    assert lens['projected_minutes'] == 20
    if count:
        assert lens['evidence'] == f'40.0 min last {n} vs 20.0 projected'
    else:
        assert lens['private_ppg'] == lens['public_ppg']


def test_private_lens_reuses_shot_logic_ignores_hot_makes_and_labels_missing_priors():
    p = role_player()
    p['stats'][0]['averageStats'].update({'14':10, '13':4, '17':2, '21':.4, '16':2.5, '15':2})
    weights = [{'stat_id': 0, 'points': 1}]
    regular = role_game(minutes=20, fga=16, three_pa=8, fta=4)
    lens = trade_lenses.player_lens(p, 2027, [regular]*3, weights)
    assert lens['private_ppg'] > 20 and lens['model_kind'] == 'minutes + shots'
    hot = {**regular, 'stats': {0: 1000, 13: 200, 17: 100}}
    assert lens == trade_lenses.player_lens(p, 2027, [hot]*3, weights)
    del p['stats'][0]['averageStats']['28']
    fallback = trade_lenses.player_lens(p, 2027, [regular]*3, weights)
    assert fallback['public_ppg'] == fallback['private_ppg'] == 20
    assert fallback['recent_games'] == 3 and fallback['role_weight'] == 0
    assert 'missing role prior' in fallback['evidence']
    assert trade_lenses.player_lens(role_player(), 2027,
        [role_game(minutes=0, fga=0, three_pa=0, fta=0, dnp=True)]*3, [])['private_ppg'] < 20


def test_private_lens_shrinks_toward_the_seasons_realized_per_game():
    # realized-mean-v1 (owner 2026-11-17, Klay Thompson): ESPN 20 but 13 played games at 32.
    lens = trade_lenses.player_lens(role_player(), 2027, [role_game(minutes=20)]*3, [], realized=(416.0, 13))
    role = trade_lenses.player_lens(role_player(), 2027, [role_game(minutes=20)]*3, [])
    assert lens['role_ppg'] == role['private_ppg'] and lens['realized_games'] == 13
    assert lens['private_ppg'] == round((416 + 10 * role['private_ppg']) / 23, 2)
    assert trade_lenses.player_lens(role_player(), 2027, [], [], realized=None) == \
        trade_lenses.player_lens(role_player(), 2027, [], [])


@pytest.mark.parametrize('partner_gain,passes', [(0.999, False), (1, True), (2, True)])
def test_lens_disagreement_creates_edge_with_public_partner_floor(setup, partner_gain, passes):
    payload = setup[1]
    payload['teams'] = payload['teams'][:2]
    class Values:
        start = date(2026, 10, 25)
        entries = {p['playerId']: p for t in payload['teams'] for p in t['roster']['entries']}
        slates = {frozenset({1}): 7}
        weeks = 1
        def __init__(self, private=False): self.private = private
        def value(self, ids):
            table = {frozenset({1, 2}): 100, frozenset({3, 4}): 100,
                     frozenset({1, 4}): 110 if self.private else 95,
                     frozenset({2, 3}): 90 if self.private else 100+partner_gain}
            return table.get(frozenset(ids), 0)
    public, private = Values(), Values(True)
    ordinary, _ = trades.find_candidates(payload, 1, public, POLICY, pair_limit=0)
    edge, _ = trades.find_candidates(payload, 1, public, POLICY, pair_limit=0, private_value=private)
    assert not ordinary
    found = next((r for r in edge if [p['id'] for p in r['give']] == [2]
                  and [p['id'] for p in r['get']] == [4]), None)
    assert bool(found) is passes
    if found:
        assert found['our_public_gain'] == -5 and found['our_private_gain'] == 10
        assert found['edge'] == 15 and found['partner_private_gain'] == -10


@pytest.mark.parametrize('public_gain,perceived_gain,passes', [(-5, 20, False), (-.00001, 1, False), (0, 1, True), (2, .9999, False)])
def test_partner_acceptance_requires_public_floor_and_unrounded_perceived_gain(setup, public_gain, perceived_gain, passes):
    payload = setup[1]
    payload['teams'] = payload['teams'][:2]
    class Values:
        start = date(2026, 10, 25)
        entries = {p['playerId']: p for t in payload['teams'] for p in t['roster']['entries']}
        slates = {frozenset({1}): 7}
        weeks = 1
        def __init__(self, kind): self.kind = kind
        def value(self, ids):
            return {frozenset({1, 2}): 100, frozenset({3, 4}): 100,
                    frozenset({1, 4}): 110,
                    frozenset({2, 3}): 100+(perceived_gain if self.kind == 'market' else public_gain)
                    }.get(frozenset(ids), 0)
    rows, _ = trades.find_candidates(payload, 1, Values('public'), POLICY, pair_limit=0,
                                     private_value=Values('private'), perceived_value=Values('market'))
    row = next((r for r in rows if [p['id'] for p in r['give']] == [2]
                and [p['id'] for p in r['get']] == [4]), None)
    assert bool(row) is passes
    if row:
        assert row['partner_public_gain'] == public_gain and row['partner_perceived_gain'] == perceived_gain


def test_priced_in_penalty_ranks_hot_buy_below_unnoticed_buy(setup):
    payload = setup[1]
    payload['teams'] = payload['teams'][:2]
    class Values:
        start = date(2026, 10, 25)
        entries = {p['playerId']: p for t in payload['teams'] for p in t['roster']['entries']}
        slates = {frozenset({1}): 7}
        weeks = 1
        def __init__(self, kind): self.kind = kind
        def value(self, ids):
            return {frozenset({1, 2}): 100, frozenset({3, 4}): 100,
                    frozenset({1, 3}): {'public': 110, 'private': 120, 'market': 125}[self.kind],
                    frozenset({1, 4}): {'public': 95, 'private': 110, 'market': 94}[self.kind],
                    frozenset({2, 4}): 102, frozenset({2, 3}): 102}.get(frozenset(ids), 0)
    lenses = {pid: {'heat_score': 3 if pid == 3 else -.5,
                    'public_ppg': 10, 'private_ppg': 20 if pid == 3 else 10} for pid in range(1, 5)}
    rows, _ = trades.find_candidates(payload, 1, Values('public'), POLICY, pair_limit=0,
        private_value=Values('private'), perceived_value=Values('market'), lenses=lenses)
    hot = next(r for r in rows if [p['id'] for p in r['get']] == [3])
    unnoticed = next(r for r in rows if [p['id'] for p in r['get']] == [4])
    assert hot['our_private_gain'] > unnoticed['our_private_gain']
    assert hot['priced_in'] is True and unnoticed['priced_in'] is False
    assert hot['edge'] == 10 and unnoticed['edge'] == 15
    assert hot['priced_in_penalty'] == 70 and unnoticed['priced_in_penalty'] == 0
    assert rows.index(unnoticed) < rows.index(hot)


def test_public_pitch_uses_only_raw_market_facts(setup):
    _, payload, _ = setup
    outgoing = payload['teams'][0]['roster']['entries'][1]['playerPoolEntry']
    outgoing['player']['ownership'] = {'percentOwned': 64.16, 'percentChange': 5.42,
        'percentStarted': 51.29, 'private_signal': 'PRIVATE_SENTINEL'}
    outgoing['ratings'] = {'0': {'positionalRanking': 3, 'totalRanking': 21,
                                'private_signal': 'PRIVATE_SENTINEL'}}
    outgoing['player']['private_ppg'] = 'PRIVATE_SENTINEL'
    result = generate(setup)
    row = next(r for r in result['edge_trades'] if any(p['id'] == 2 for p in r['give']))
    assert 'owned 64% · +5.4 this week · #3 at position' in row['pitch']
    pitch = json.dumps(row['pitch_facts'])+row['pitch']
    assert all(word not in pitch for word in ('PRIVATE_SENTINEL', 'private_ppg', 'private_gain',
        'role_weight', 'recent_minutes', 'heat_score', 'priced_in', 'unnoticed', 'heating'))
    facts = next(p for p in row['pitch_facts']['incoming_players'] if p['id'] == 2)
    assert set(facts['market_inputs']) == {'percent_owned', 'percent_change', 'percent_started',
                                          'positional_ranking', 'total_ranking', 'games_played'}


def test_perceived_lens_adjusts_labeled_fallback_without_making_it_a_trade_piece(setup):
    store, payload, schedule = setup
    entry = payload['teams'][0]['roster']['entries'][1]
    entry['playerPoolEntry']['player']['stats'] = [
        {'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 2, 'appliedTotal': 140}]
    for team in payload['teams']:
        for e in team['roster']['entries']:
            e['playerPoolEntry']['player']['ownership'] = {'percentOwned': 50, 'percentChange': 0}
    entry['playerPoolEntry']['player']['ownership'] = {'percentOwned': 50, 'percentChange': 5}
    lenses = market_heat.build_lenses(payload, trade_lenses.build_lenses(store, ACCOUNT, payload, NOW))
    original = copy.deepcopy(payload)
    perceived = trade_lenses.apply_lens(payload, lenses, field='perceived_ppg')
    assert perceived['teams'][0]['roster']['entries'][1]['playerPoolEntry']['player']['stats'][0]['appliedAverage'] > 20
    assert lenses[2]['public_source'] == 'recent7'
    assert payload == original
    result = generate(setup)
    assert all(p['id'] != 2 for r in result['edge_trades'] for p in r['give']+r['get'])


def test_edge_report_public_pitch_schedule_and_protections(setup):
    store, payload, schedule = setup
    payload['teams'][0]['roster']['entries'] += [
        player(4683778, 0, 30, name='Jared McCain'),
        player(999, 0, 29, name='Jared McCain'),
        player(4709138, 4, 50, slot=13), player(101, 4, 50, injury='OUT')]
    result = generate(setup)
    assert result['edge_trades']
    assert len(result['player_lenses']) == sum(len(t['roster']['entries']) for t in payload['teams'])
    assert {p['id'] for p in result['player_lenses']} >= {4709138, 101}
    assert result['edge_trades'] == sorted(result['edge_trades'], key=trades._edge_rank)
    for row in result['edge_trades']:
        assert not {4709138, 101} & {p['id'] for p in row['give']}
        assert row['our_private_gain'] > 1 and row['partner_perceived_gain'] >= 1
        assert row['partner_public_gain'] >= 0
        assert row['edge'] == pytest.approx(row['our_private_gain']-row['our_public_gain'], abs=.002)
        facts = row['pitch_facts']
        assert facts['schedule_start'] == '2026-10-24' and facts['schedule_end'] == '2026-11-06'
        assert facts['starter_games_change'] == facts['starter_games_after']-facts['starter_games_before']
        assert set(facts) == {'partner_public_gain', 'filled_need_positions', 'starter_games_before',
            'starter_games_after', 'starter_games_change', 'schedule_start', 'schedule_end', 'incoming_players'}
        assert {p['id'] for p in facts['incoming_players']} == {p['id'] for p in row['give']}
        assert all(set(p) == {'id', 'name', 'pos', 'public_ppg', 'market_inputs', 'market_evidence'}
                   for p in facts['incoming_players'])
        assert all(word not in json.dumps(facts)+row['pitch'] for word in
                   ('private_ppg', 'recent_minutes', 'role_weight', '"evidence"', 'gap_ppg'))
        assert row['private_rationale']
        assert all(p['market'] in {'unnoticed', 'priced_in', 'heating', 'neutral'}
                   for p in row['private_rationale'])
    checked = result['edge_trades'][:trades.EDGE_CONFIRM]
    assert all(r['public_odds'] is not None and r['private_odds'] is not None for r in checked)
    assert all(r['edge_confirmed'] == (r['private_odds']['our_after'] > r['private_odds']['our_before']
                                       and not r['partner_playoff_loss'])
               for r in checked)


def test_private_confirmation_holds_public_form_today_and_uses_swapped_private_rosters(setup, monkeypatch):
    store, payload, schedule = setup
    payload['status']['currentMatchupPeriod'] = 2
    payload['scoringPeriodId'] = 8
    for match in payload['schedule']:
        for side in ('home', 'away'):
            match[side]['pointsByScoringPeriod']['8'] = 0
    context = trades.SeasonConfirmation(store, ACCOUNT, payload, schedule, trials=80, seed=19)
    private = copy.deepcopy(payload)
    for t in private['teams']:
        for e in t['roster']['entries']:
            e['playerPoolEntry']['player']['stats'][0]['appliedAverage'] *= 1.5
    changed = context.with_lens(private)
    assert changed.ratios == context.ratios and changed.fixed == context.fixed
    assert changed.expected[0] == context.expected[0]
    assert changed.trials == context.trials and changed.seed == context.seed
    assert changed.expected[2:] == context.expect(private, context.weeks, 2)[2:]
    seen = []
    def run(expected, remaining):
        seen.append((expected, remaining))
        return changed.before
    monkeypatch.setattr(changed, '_run', run)
    swap = trades._swapped(private, 1, 2, {2}, {4})
    changed.check(swap, {1, 2})
    expected, _ = seen[0]
    full = context.expect(swap, context.weeks, 2)
    assert expected[2:] == full[2:]
    assert expected[0] == context.expected[0]


def test_history_bounded_cached_scoped_and_missing_is_not_zero(setup):
    store = setup[0]
    events = [{'event_id': str(i), 'start': (NOW-timedelta(days=1)).isoformat()} for i in range(25)]
    calls = []
    def outcomes(event):
        calls.append(event)
        return {1: role_game(event_id=event)}
    coverage = trade_lenses.refresh_history(store, ACCOUNT, NOW.date(), NOW,
        events_for_day=lambda *_: events, outcomes_for_game=outcomes)
    assert len(calls) == 20 and coverage['pending_events'] == 5
    calls.clear()
    trade_lenses.refresh_history(store, ACCOUNT, NOW.date(), NOW,
        events_for_day=lambda *_: pytest.fail('cached event index expected'), outcomes_for_game=outcomes)
    assert len(calls) == 5
    history = trade_lenses.cached_history(store, ACCOUNT, NOW)
    assert len(history[1]) == 25
    assert trade_lenses.cached_history(store, {**ACCOUNT, 'id': 'other'}, NOW) == {}
    assert trade_lenses.cached_history(store, ACCOUNT, NOW-timedelta(days=2)) == {}
    assert trade_lenses.cached_history(store, ACCOUNT, NOW+timedelta(days=15)) == {}
    def fail(*args): raise OSError('SECRET_URL_AND_COOKIE')
    coverage = trade_lenses.refresh_history(store, {**ACCOUNT, 'id': 'other'}, NOW.date(), NOW,
        events_for_day=fail, outcomes_for_game=fail)
    assert coverage['fetch_failed'] and 'SECRET' not in json.dumps(coverage)


@pytest.mark.parametrize('public_gain', [-5, 0, .1, 4.9])
def test_small_partner_gain_pitch_leads_with_public_positives(setup, public_gain):
    _, payload, schedule = setup
    projected = trades.projection_payload(payload)
    value = trades.LineupValue(projected, schedule, date(2026, 10, 24), date(2026, 11, 6))
    ids = {t['id']: {p['playerId'] for p in t['roster']['entries']} for t in payload['teams']}
    details = {tid: value.detail(roster) for tid, roster in ids.items()}
    for detail in details.values():
        detail['need'] = ['PG']
    row = {'partner_team_id': 2, 'partner_public_gain': public_gain,
           'give': [trades._summary(value.entries[2])], 'get': [trades._summary(value.entries[4])]}
    facts, pitch = trades.edge_pitch(row, value, value, ids, details)
    assert pitch.startswith('Fill your PG need.')
    assert 'projection changes by -' not in pitch and 'improves by -' not in pitch
    assert facts['partner_public_gain'] == public_gain


def test_small_gain_pitch_without_fit_or_momentum_leads_with_public_player_values():
    facts = {'partner_public_gain': .5, 'filled_need_positions': [],
             'starter_games_before': 12, 'starter_games_after': 11,
             'schedule_start': '2026-10-24', 'schedule_end': '2026-11-06',
             'incoming_players': [{'name': 'Public Player', 'public_ppg': 30,
                 'market_inputs': {'percent_owned': 100, 'percent_change': .1},
                 'market_evidence': 'owned 100%'}]}
    pitch = trades.public_pitch(facts)
    assert pitch.startswith('Incoming ESPN projected FPTS/game: Public Player 30.0.')
    assert 'Receive' not in pitch  # no ownership-momentum pitch for a saturated star
    assert '12 → 11' in pitch


def test_edge_trades_rank_by_private_gain_before_edge():
    big_edge = {'our_private_gain': 3.0, 'edge': 15.0, 'priced_in_penalty': 0.0, 'partner_perceived_gain': 5.0,
                'partner_team_id': 1, 'give': [{'id': 1}], 'get': [{'id': 2}]}
    real_gain = {'our_private_gain': 9.0, 'edge': 12.0, 'priced_in_penalty': 0.0, 'partner_perceived_gain': 1.1,
                 'partner_team_id': 2, 'give': [{'id': 3}], 'get': [{'id': 4}]}
    hot_buy = {**real_gain, 'priced_in_penalty': 7.0, 'partner_team_id': 3}
    assert sorted([big_edge, hot_buy, real_gain], key=trades._edge_rank) == [real_gain, big_edge, hot_buy]


def test_incoming_offer_engine_public_private_odds_and_mccain(setup):
    from courtside import incoming
    store, payload, schedule = setup
    offer = {'id': 'offer', 'teamId': 2, 'type': 'TRADE_PROPOSAL', 'status': 'PENDING',
             'items': [{'type': 'TRADE', 'playerId': 2, 'fromTeamId': 1, 'toTeamId': 2},
                       {'type': 'TRADE', 'playerId': 4, 'fromTeamId': 2, 'toTeamId': 1}]}
    result = incoming.evaluate(store, ACCOUNT, payload, schedule, [offer], NOW)[0]
    assert result['verdict'] == 'accept-worthy'
    assert result['private_gain'] == result['public_gain'] > 1
    assert result['our_playoff_after'] > result['our_playoff_before']
    offer['items'][0]['playerId'] = 4683778
    payload['teams'][0]['roster']['entries'][1] = player(4683778, 0, 30, name='Jared McCain')
    result = incoming.evaluate(store, ACCOUNT, payload, schedule, [offer], NOW)[0]
    assert result['verdict'] == result['numerical_verdict']
    store.set_preference('policy', {'protected_players': [{'id':4683778}]})
    result = incoming.evaluate(store, ACCOUNT, payload, schedule, [offer], NOW)[0]
    assert result['verdict'] == 'decline' and result['reason'] == 'Protected roster player.'


def test_incoming_filters_expired_outgoing_completed_and_unrelated():
    from courtside import incoming
    offer = {'id': 'x', 'type': 'TRADE_PROPOSAL', 'status': 'PENDING', 'teamId': 2,
             'items': [{'fromTeamId': 1, 'toTeamId': 2}, {'fromTeamId': 2, 'toTeamId': 1}]}
    assert incoming.proposals([offer], 1, NOW) == [offer]
    for change in [{'teamId': 1}, {'status': 'EXECUTED'}, {'expirationDate': 0},
                   {'type': 'WAIVER'}, {'items': [{'fromTeamId': 2, 'toTeamId': 3}]}]:
        assert incoming.proposals([{**offer, **change}], 1, NOW) == []


def test_incoming_cached_poll_does_not_repeat_simulations(setup, monkeypatch):
    from courtside import incoming
    store, payload, schedule = setup
    offer = {'id': 'x', 'type': 'TRADE_PROPOSAL', 'status': 'PENDING', 'teamId': 2,
             'items': [{'fromTeamId': 1, 'toTeamId': 2}, {'fromTeamId': 2, 'toTeamId': 1}]}
    class Client:
        rows = [offer]
        def get_league(self, views):
            assert views == ['mPendingTransactions']
            return {'pendingTransactions': self.rows}
    calls = []
    monkeypatch.setattr(incoming.season, 'load_schedule', lambda *a, **kw: schedule)
    monkeypatch.setattr(incoming, 'evaluate', lambda *a, **kw: calls.append(1) or [{'id': 'x'}])
    client = Client()
    incoming.refresh(store, ACCOUNT, client, payload, NOW)
    incoming.refresh(store, ACCOUNT, client, payload, NOW+timedelta(minutes=5))
    assert len(calls) == 1
    store.set_preference('policy', {'protected_players': [{'id':4683778}]})
    incoming.refresh(store, ACCOUNT, client, payload, NOW+timedelta(minutes=5))
    assert len(calls) == 2  # Same offer must be re-evaluated after a protection change.
    assert not incoming.report(store, ACCOUNT, NOW+timedelta(minutes=6))['incoming_stale']
    store.db.execute('CREATE TABLE role_runs (captured_at TEXT, payload TEXT)')
    store.db.execute('INSERT INTO role_runs VALUES (?,?)', ((NOW-timedelta(hours=35)).isoformat(), '{"players":[]}'))
    incoming.refresh(store, ACCOUNT, client, payload, NOW+timedelta(minutes=6))
    assert len(calls) == 3  # A new role freeze also changes the valuation inputs.
    later = NOW+timedelta(hours=2)
    incoming.refresh(store, ACCOUNT, client, payload, later)
    assert len(calls) == 4  # An expired freeze cannot keep pricing an offer through the cache.
    client.rows = []
    incoming.refresh(store, ACCOUNT, client, payload, later+timedelta(minutes=1))
    assert incoming.report(store, ACCOUNT, later+timedelta(minutes=1))['incoming_offers'] == []


def test_incoming_missing_list_is_different_from_explicit_empty_list(setup):
    from courtside import incoming
    store, payload, _ = setup

    class Client:
        response = {'status': {}}

        def get_league(self, views):
            assert views == ['mPendingTransactions']
            return self.response

    client = Client()
    with pytest.raises(incoming.MissingCoverage):
        incoming.refresh(store, ACCOUNT, client, payload, NOW)
    assert incoming.report(store, ACCOUNT, NOW)['incoming_stale']
    client.response = {'pendingTransactions': []}
    assert incoming.refresh(store, ACCOUNT, client, payload, NOW)['incoming_offers'] == []
    assert not incoming.report(store, ACCOUNT, NOW)['incoming_stale']


def test_incoming_real_pending_brooks_for_mccain_fixture(setup):
    from courtside import incoming
    store, payload, schedule = setup
    fixture = json.loads((Path(__file__).parent/'fixtures/incoming-mccain-brooks.json').read_text())
    offer = fixture['offer']
    # Preserve the observed ESPN teams and player IDs in the synthetic league.
    payload['teams'][0]['owners'] = []
    payload['teams'][2]['owners'] = ['owner']
    payload['teams'][0]['roster']['entries'][0] = player(3155526, 0, 30, name='Dillon Brooks')
    payload['teams'][2]['roster']['entries'][0] = player(4683778, 0, 20, name='Jared McCain')
    observed = datetime.fromisoformat(fixture['observed_at'])
    assert incoming.proposals([offer], fixture['our_team_id'], observed) == [offer]
    result = incoming.evaluate(store, ACCOUNT, payload, schedule, [offer], NOW)[0]
    assert result['verdict'] == result['numerical_verdict']
    assert 'Protected' not in result['reason']
    assert result['give'][0]['name'] == 'Jared McCain'
    assert result['get'][0]['name'] == 'Dillon Brooks'
    assert result['our_playoff_before'] is not None and result['our_playoff_after'] is not None
    assert result['ros_gain'] == round(result['ros_points_after']-result['ros_points_before'], 2)
    assert result['matchup_gain'] == round(result['matchup_points_after']-result['matchup_points_before'], 2)
    assert result['ros_gain'] > 0 and result['matchup_gain'] > 0
    assert result['numerical_verdict'] == 'accept-worthy'
    expiry = datetime.fromtimestamp(offer['expirationDate']/1000, timezone.utc)
    assert incoming.proposals([offer], fixture['our_team_id'], expiry) == []


def test_daily_refresh_is_persisted_across_restarts_and_jittered(setup, monkeypatch):
    store, payload, schedule = setup
    calls = []
    monkeypatch.setattr(trades, 'capture', lambda **kw: calls.append(kw['now']) or {'ok': True})
    monkeypatch.setattr(trades, 'jittered', lambda n: 30)
    assert trades.run_once(now=NOW) == {'ok': True}
    assert trades.next_delay(now=NOW) == trades.MAX_AGE+30
    assert trades.run_once(now=NOW+timedelta(hours=23)) is None
    assert trades.run_once(now=NOW+timedelta(days=1)) == {'ok': True}
    assert len(calls) == 2


def test_daily_failure_retains_previous_ideas_and_backs_off(setup, monkeypatch):
    store, payload, schedule = setup
    key = f"trades:{ACCOUNT['id']}:{ACCOUNT['season']}"
    store.set_preference(key, {'generated_at': (NOW-timedelta(days=4)).isoformat(), 'trades': [{'id': 'old'}]})
    def fail(**kw): raise RuntimeError('do not expose raw error')
    monkeypatch.setattr(trades, 'capture', fail)
    trades.run_once(now=NOW)
    result = trades.report(store, now=NOW)
    assert result['trades'] == [{'id': 'old'}] and result['stale']
    assert 'do not expose' not in json.dumps(result)
    assert trades.next_delay(now=NOW) >= trades.MAX_AGE
    assert trades.run_once(now=NOW+timedelta(hours=1)) is None


def test_trade_ideas_reject_thin_minutes_and_wait_on_expensive_draft_slumps(setup):
    store, payload, schedule = setup
    projected = trades.projection_payload(payload)
    value = trades.LineupValue(projected, schedule, NOW.date()+timedelta(days=1), NOW.date()+timedelta(days=28))
    lenses = trade_lenses.build_lenses(store, ACCOUNT, payload, NOW)
    original, _ = trades.find_candidates(projected, 1, value, POLICY, lenses=lenses)
    assert any(4 in {p['id'] for p in r['get']} for r in original)
    lenses[4].update(recent_games=3, recent_minutes=13, projected_minutes=30)
    filtered, _ = trades.find_candidates(projected, 1, value, POLICY, lenses=lenses)
    assert all(4 not in {p['id'] for p in r['get']} for r in filtered)
    projected['teams'][0]['roster']['entries'][1]['acquisitionType'] = 'DRAFT'
    projected['draftDetail'] = {'picks': [{'playerId': 2, 'teamId': 1, 'roundId': 1, 'overallPickNumber': 2}]}
    lenses[2].update(public_ppg=30, private_ppg=25, observed_games=3)
    filtered, _ = trades.find_candidates(projected, 1, value, POLICY, lenses=lenses)
    assert all(2 not in {p['id'] for p in r['give']} for r in filtered)
    projected['draftDetail']['picks'][0]['roundId'] = 11
    filtered, _ = trades.find_candidates(projected, 1, value, POLICY, lenses=lenses)
    assert any(2 in {p['id'] for p in r['give']} for r in filtered)


def send_out_fixture(setup):
    store, payload, schedule = setup
    payload['teams'] = payload['teams'][:2]
    payload['settings']['rosterSettings']['lineupSlotCounts'] = {'0': 2, '4': 1, '12': 3, '13': 1}
    payload['teams'][1]['roster']['entries'] = [player(3, 4, 60), player(4, 4, 5)]
    for team in payload['teams']:
        for entry in team['roster']['entries']:
            entry['playerPoolEntry']['player']['droppable'] = True
    projected = trades.projection_payload(payload)
    value = trades.LineupValue(projected, schedule, date(2026, 10, 24), date(2026, 11, 20))
    lenses = market_heat.build_lenses(payload, trade_lenses.build_lenses(store, ACCOUNT, payload, NOW))
    free = {'id': 90, 'onTeamId': 0, 'status': 'FREEAGENT', 'player': player(90, 0, 80)['playerPoolEntry']['player']}
    return projected, value, lenses, free


def test_send_out_forced_drop_and_legal_stream_value(setup):
    payload, value, lenses, free = send_out_fixture(setup)
    original = copy.deepcopy(payload)
    rows, counts = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[free])
    row = next(r for r in rows if r['shape'] == '2-for-1')
    assert row['partner_drop']['id'] == 4
    assert row['partner_public_gain'] == row['partner_perceived_gain'] == 70
    assert row['our_public_gain'] == row['our_private_gain'] == 70
    assert row['stream_slot']['public_value'] == 140
    assert row['stream_slot']['starter_games'] == 7
    assert row['stream_slot']['max_days'] == 7
    assert row['stream_slot']['acquisitions'] == 1
    assert row['stream_slot']['ppg'] == 80
    assert 'after dropping Player 4' in row['pitch']
    assert payload == original
    assert counts['2:2-for-1']['accepted'] == 1


@pytest.mark.parametrize('change', ['protected', 'leaving', 'ir', 'out', 'fallback', 'thin', 'no_drop', 'center_cap', 'acceptance'])
def test_send_out_guards(setup, change):
    payload, value, lenses, free = send_out_fixture(setup)
    policy = {**POLICY, 'protected_players': [{'id':1}]} if change == 'protected' else POLICY
    if change == 'leaving':  # already dropped in a confirmed next-day swap
        policy = {**POLICY, 'leaving': {1}}
    if change == 'ir':
        payload['teams'][0]['roster']['entries'][0]['lineupSlotId'] = 13
    elif change == 'out':
        trades._player(payload['teams'][1]['roster']['entries'][0])['injuryStatus'] = 'OUT'
    elif change == 'fallback':
        trades._player(payload['teams'][1]['roster']['entries'][0])['stats'] = [{'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 2, 'appliedTotal': 420}]
    elif change == 'thin':
        lenses[3].update(recent_games=3, recent_minutes=10, projected_minutes=30)
    elif change == 'no_drop':
        trades._player(payload['teams'][1]['roster']['entries'][1])['droppable'] = False
    elif change == 'center_cap':
        payload['settings']['rosterSettings']['positionLimits'] = {'5': 1}
        extra = player(99, 4, 5, injury='OUT')
        payload['teams'][0]['roster']['entries'].append(extra)
        payload['teams'][0]['_position_counts'][5] += 1
    elif change == 'acceptance':
        trades._player(payload['teams'][1]['roster']['entries'][0])['stats'][0]['appliedAverage'] = 80
    payload = trades.projection_payload(payload)
    # Preserve the count of OUT roster seats for the position-cap case.
    if change == 'center_cap':
        payload['teams'][0]['_position_counts'][5] = 1
    value = trades.LineupValue(payload, value.schedule, value.start, value.end)
    rows, _ = trades.send_out_candidates(payload, 1, value, policy, lenses, pool=[free])
    assert not [r for r in rows if r['shape'] == '2-for-1']


def test_send_out_no_stream_credit_on_full_lineup_or_unavailable_pool(setup):
    payload, value, lenses, free = send_out_fixture(setup)
    free['player']['eligibleSlots'] = [4, 12, 13]  # Incoming center already fills this only starting seat.
    rows, counts = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[free])
    assert not rows
    assert counts['2:2-for-1']['our_gain'] == 1
    for field, bad in [('status', 'WAIVERS'), ('onTeamId', 3)]:
        unavailable = {**free, field: bad}
        rows, _ = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[unavailable])
        assert not rows


def test_send_out_doubles_have_no_drop_or_stream_and_gate_counts_balance(setup):
    store, payload, schedule = setup
    payload['teams'][0]['roster']['entries'].append(player(91, 0, 20))
    payload['teams'][1]['roster']['entries'].append(player(92, 4, 20))
    projected = trades.projection_payload(payload)
    value = trades.LineupValue(projected, schedule, date(2026, 10, 24), date(2026, 11, 20))
    lenses = market_heat.build_lenses(payload, trade_lenses.build_lenses(store, ACCOUNT, payload, NOW))
    rows, counts = trades.send_out_candidates(projected, 1, value, POLICY, lenses)
    doubles = [r for r in rows if r['shape'] == '2-for-2']
    assert doubles
    assert all(r['stream_slot'] is None and r['partner_drop'] is None and r['pitch'] for r in doubles)
    for gates in counts.values():
        diagnostics = {'possible', 'final_limit', 'star_premium', 'acceptance_unknown'}
        assert gates['possible'] == sum(v for k, v in gates.items() if k not in diagnostics)
    _, bounded = trades.send_out_candidates(projected, 1, value, POLICY, lenses, pair_limit=0)
    assert all(c['accepted'] == 0 for c in bounded.values())
    assert any(c['budget'] > 0 for c in bounded.values())


def test_send_out_market_floor_applies_after_drop(setup):
    payload, value, lenses, free = send_out_fixture(setup)
    lenses[3]['perceived_ppg'] = 80
    rows, counts = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[free])
    assert not rows
    assert counts['2:2-for-1']['partner_perceived'] == 1


def test_send_out_can_drop_out_non_ir_but_never_ir(setup):
    payload, value, lenses, free = send_out_fixture(setup)
    raw = copy.deepcopy(payload)
    out = player(99, 4, 1, injury='OUT')
    out['playerPoolEntry']['player']['droppable'] = True
    raw['teams'][1]['roster']['entries'].append(out)
    rows, _ = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[free], source_payload=raw)
    assert next(r for r in rows if r['shape'] == '2-for-1')['partner_drop']['id'] == 99
    # An injured star is not the assumed cut: the drop ranks on healthy season value.
    star = copy.deepcopy(raw)
    star['teams'][1]['roster']['entries'][-1] = player(99, 4, 50, injury='OUT')
    star['teams'][1]['roster']['entries'][-1]['playerPoolEntry']['player']['droppable'] = True
    rows, _ = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[free], source_payload=star)
    assert next(r for r in rows if r['shape'] == '2-for-1')['partner_drop']['id'] == 4
    out['lineupSlotId'] = 13
    rows, _ = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[free], source_payload=raw)
    assert next(r for r in rows if r['shape'] == '2-for-1')['partner_drop']['id'] == 4
    assert 99 not in value.entries  # Caller caches and entries are untouched.


def test_existing_double_diagnostics_account_for_every_candidate(setup):
    store, payload, schedule = setup
    payload['teams'][0]['roster']['entries'].append(player(91, 0, 20))
    payload['teams'][1]['roster']['entries'].append(player(92, 4, 20))
    projected = trades.projection_payload(payload)
    value = trades.LineupValue(projected, schedule, date(2026, 10, 24), date(2026, 11, 20))
    lenses = market_heat.build_lenses(payload, trade_lenses.build_lenses(store, ACCOUNT, payload, NOW))
    rows, counts = trades.find_candidates(projected, 1, value, POLICY, lenses=lenses)
    for counts in counts.values():
        gates = counts['double_gates']
        assert gates['possible'] == sum(v for k, v in gates.items() if k not in ('possible', 'final_limit'))
    # A tight offer budget still spends its evaluations on mutually improving doubles.
    rows, _ = trades.send_out_candidates(projected, 1, value, POLICY, lenses, pair_limit=1)
    assert any(r['shape'] == '2-for-2' for r in rows)


def test_send_out_rows_saved_and_served_only_for_current_owner_season(setup):
    store, payload, schedule = setup
    _, _, _, free = send_out_fixture(setup)
    payload['schedule'] = [m for m in payload['schedule'] if m['home']['teamId'] == 1]
    result = trades.generate(store, ACCOUNT, payload, schedule, now=NOW, trials=20, pool=[free])
    served = trades.report(store, now=NOW)
    assert served['private'] is True
    assert served['send_out_trades'] == result['send_out_trades']
    assert served['send_out_trades'][0]['shape'] == '2-for-1'
    assert served['send_out_trades'][0]['odds_scope'] == 'points_only'
    assert 'seven dates' in served['send_out_trades'][0]['odds_reason']
    store.db.execute('UPDATE accounts SET season=2028')
    store.db.commit()
    assert trades.report(store, now=NOW)['send_out_trades'] == []


def test_stream_replacement_requires_a_scheduled_nba_team(setup):
    payload, value, lenses, free = send_out_fixture(setup)
    unsigned = copy.deepcopy(free)
    unsigned['id'] = unsigned['player']['id'] = 95
    unsigned['player']['proTeamId'] = 0
    unsigned['player']['stats'][0]['appliedAverage'] = 100
    rows, _ = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[unsigned, free])
    assert next(r for r in rows if r['shape'] == '2-for-1')['stream_slot']['player']['id'] == 90


def test_trade_lenses_expose_existing_role_flag_without_changing_values(setup, monkeypatch):
    store,payload,schedule=setup
    payload['teams'][0]['roster']['entries'][1]['playerPoolEntry']['player']['injuryStatus']='OUT'
    monkeypatch.setattr(trade_lenses,'cached_history',lambda *args:{})
    original=trade_lenses.player_lens
    def observed(player,*args):
        return {**original(player,*args),'recent_games':3,'recent_minutes':30,'projected_minutes':24}
    monkeypatch.setattr(trade_lenses,'player_lens',observed)
    before=copy.deepcopy(payload)
    result=trade_lenses.build_lenses(store,ACCOUNT,payload,NOW)
    assert result[1]['injury_opening']==['Player 2']
    assert result[1]['public_ppg']==result[1]['private_ppg']==40
    assert payload==before


def test_send_out_board_caps_partners_and_each_incoming_target():
    rows=[{'partner_team_id':partner,'get':[{'id':target}],'shape':'2-for-1',**{key:gain for key in ('our_private_gain','our_public_gain','partner_public_gain','partner_private_gain','partner_perceived_gain','our_gain','partner_gain')}}
          for partner,target,gain in [(1,99,10),(1,99,9),(1,99,8),(1,98,7),(1,97,6),(2,96,5),(2,95,4)]]
    kept=trades.diverse_send_out_rows(rows)
    assert [r['our_private_gain'] for r in kept]==[10,9,7,5,4]
    assert sum(r['partner_team_id']==1 for r in kept)==3
    assert sum(any(p['id']==99 for p in r['get']) for r in kept)==2


def test_explicit_playoff_day_weights_change_only_scheduled_value(setup):
    store,payload,schedule=setup
    start=NOW.date()+timedelta(days=1);end=start+timedelta(days=6)
    base=trades.LineupValue(payload,schedule,start,end)
    weighted=trades.LineupValue(payload,schedule,start,end,day_weights={start.isoformat():2})
    first=trades.LineupValue(payload,schedule,start,start)
    assert weighted.value({1})==pytest.approx(base.value({1})+first.value({1})/7)


def test_private_roster_health_uses_same_probability_and_fit_as_market(setup):
    store,payload,schedule=setup
    start=NOW.date()+timedelta(days=1);end=start+timedelta(days=6)
    base=trades.LineupValue(payload,schedule,start,end)
    health=trades.LineupValue(payload,schedule,start,end,health={'factor':.95,'as_of':NOW.isoformat()})
    assert health.value({1})==pytest.approx(base.value({1})*.97*.95,abs=.02)
    health.entries[1]['playerPoolEntry']['player']['injuryStatus']='DAY_TO_DAY'
    health.cache.clear()
    # DAY_TO_DAY discounts the first three days after as_of (offsets 1-3), then plays at ACTIVE.
    window=trades.LineupValue(payload,schedule,start,start+timedelta(days=2)).value({1})*3/7
    later=trades.LineupValue(payload,schedule,start+timedelta(days=3),end).value({1})*4/7
    assert health.value({1})==pytest.approx((window*.60+later*.97)*.95,abs=.02)


def test_day_to_day_star_is_not_given_away_for_lesser_players_over_four_weeks(setup, monkeypatch):
    # Jalen Johnson, 2026-11-06: DAY_TO_DAY (questionable tonight), ~50/game, offered for two ~37s.
    store,payload,schedule=setup
    ours=payload['teams'][0]['roster']['entries']
    ours[0]=player(1, 0, 50, injury='DAY_TO_DAY'); ours[1]=player(2, 4, 30)
    payload['teams'][1]['roster']['entries']=[player(3, 0, 38), player(4, 4, 36)]
    start=NOW.date()+timedelta(days=1);end=start+timedelta(days=27)
    def gain():
        lens=trades.LineupValue(payload,schedule,start,end,health={'factor':1.0,'as_of':NOW.isoformat()})
        return lens.value({3,4})-lens.value({1,2})
    assert gain() < 0
    monkeypatch.setattr('courtside.forecast_model.DTD_WINDOW_DAYS', 10**6)  # The old every-game rule.
    assert gain() > 0


def test_playoff_weights_never_activate_ir_or_out_players(setup):
    store,payload,schedule=setup
    payload['teams'][0]['roster']['entries'][0]['lineupSlotId']=13
    payload['teams'][0]['roster']['entries'][1]['playerPoolEntry']['player']['injuryStatus']='OUT'
    start=NOW.date()+timedelta(days=1);end=start+timedelta(days=6)
    weighted=trades.LineupValue(payload,schedule,start,end,day_weights={start.isoformat():2})
    assert weighted.value({1,2})==0


def test_month_long_replacement_cannot_make_a_losing_trade_pass(setup):
    payload,value,lenses,free=send_out_fixture(setup)
    free['player']['stats'][0]['appliedAverage']=20
    rows,_=trades.send_out_candidates(payload,1,value,POLICY,lenses,pool=[free])
    assert not [r for r in rows if r['shape']=='2-for-1']


@pytest.mark.parametrize('bad',[None,float('nan'),float('inf'),True])
def test_send_out_rejects_invalid_gains(bad):
    row={key:5 for key in ('our_private_gain','our_public_gain','partner_public_gain','partner_private_gain','partner_perceived_gain','our_gain','partner_gain')}
    row.update(partner_team_id=2,get=[{'id':3}],our_private_gain=bad)
    assert trades.diverse_send_out_rows([row])==[]


def test_playoff_weighting_metadata_uses_the_captured_calendar(setup):
    result=generate(setup)
    rules=season.league_rules(setup[1])
    weeks=season.matchup_calendar(FIRST,rules['regular'],rules['length'],rules['playoffs'])
    assert result['playoff_weighting']['windows']==[{'start':weeks[-1][0].isoformat(),'end':weeks[-1][1].isoformat()}]
    assert result['playoff_weighting']['weight']==2
    assert result['playoff_weighting']['source']=='App rule'
    assert result['stream_model']=='bounded-stream-v1'


def test_playoff_weight_never_inflates_copyable_public_pitch(setup):
    payload,value,lenses,free=send_out_fixture(setup)
    weighted=trades.LineupValue(payload,value.schedule,value.start,value.end,day_weights={d:2 for d in value.schedule['days']})
    rows,_=trades.send_out_candidates(payload,1,weighted,POLICY,lenses,pool=[free])
    row=next(r for r in rows if r['shape']=='2-for-1')
    assert row['partner_public_gain']==140
    assert 'gains 70.0 FPTS/week' in row['pitch']
    assert 'gains 140.0' not in row['pitch']


def test_incoming_offer_reports_partner_gain_forced_drops_playoff_weight_and_counter(setup):
    from courtside import incoming
    store, payload, schedule = setup
    payload['teams'][1]['roster']['entries'] = [player(3, 4, 41), player(4, 0, 30)]
    offer = {'id': 'low', 'teamId': 2, 'type': 'TRADE_PROPOSAL', 'status': 'PENDING',
             'items': [{'type': 'TRADE', 'playerId': 1, 'fromTeamId': 1, 'toTeamId': 2},
                       {'type': 'TRADE', 'playerId': 4, 'fromTeamId': 2, 'toTeamId': 1}]}
    result = incoming.evaluate(store, ACCOUNT, payload, schedule, [offer], NOW)[0]
    assert result['verdict'] == 'decline' and result['forced_drops'] == 0
    assert result['public_gain'] == -result['partner_public_gain'] == -82.5  # one PG slot each side, 40 ↔ 30 per game
    assert result['partner_public_gain'] > 0 > result['public_gain']
    assert result['playoff_weighting']['weight'] == 2 and 'dates_in_horizon' in result['playoff_weighting']
    assert result['counter']['replace']['id'] == 4 and result['counter']['with']['id'] == 3
    assert result['counter']['basis'].startswith('App rule')
    fair = {**offer, 'items': [{'type': 'TRADE', 'playerId': 2, 'fromTeamId': 1, 'toTeamId': 2},
                               {'type': 'TRADE', 'playerId': 3, 'fromTeamId': 2, 'toTeamId': 1}]}
    good = incoming.evaluate(store, ACCOUNT, payload, schedule, [fair], NOW)[0]
    assert good['verdict'] == 'accept-worthy' and good['counter'] is None


def test_incoming_prices_borrowed_games_on_both_sides_and_keeps_steady_roles(setup):
    from courtside import incoming
    store, payload, schedule = setup
    payload['teams'][1]['roster']['entries'].extend([
        player(9, 0, 45, name='Mo Bamba'), player(10, 0, 45, name='Christian Braun')])
    payload['teams'][2]['roster']['entries'].append(player(11, 4, 45))
    payload['teams'][0]['roster']['entries'].append(player(12, 4, 45))

    def offer(partner, give, get):
        return {'id': str(get), 'teamId': partner,
                'items': [{'type': 'TRADE', 'playerId': give, 'fromTeamId': 1, 'toTeamId': partner},
                          {'type': 'TRADE', 'playerId': get, 'fromTeamId': partner, 'toTeamId': 1}]}

    rows = [offer(2, 1, 9), offer(2, 1, 10), offer(3, 12, 11)]
    unpriced = incoming.evaluate(store, ACCOUNT, payload, schedule, rows, NOW)
    assert [r['verdict'] for r in unpriced[:2]] == ['accept-worthy', 'accept-worthy']
    assert 'Mo Bamba: unpriced (no saved role)' in unpriced[0]['role_note']

    borrowed = {'trend': 'growing', 'cause': 'teammate out', 'minutes': 30, 'prior_minutes': 15,
                'covering': ['Jaxson Hayes'], 'returns': {'Jaxson Hayes': '2026-10-26'}}
    store.db.execute('CREATE TABLE role_runs (captured_at TEXT, payload TEXT)')
    store.db.execute('INSERT INTO role_runs VALUES (?,?)', (NOW.isoformat(), json.dumps({'players': [
        {'id': pid, 'trend': 'steady'} for pid in (1, 10, 11)] + [
        {**borrowed, 'id': 9}, {**borrowed, 'id': 12}]})))
    bamba, braun, outgoing = incoming.evaluate(store, ACCOUNT, payload, schedule, rows, NOW)
    # Bamba still starts at full price Oct 24–25. From Oct 26 the 30-point
    # bench guard takes those starts, ahead of Bamba's adjusted 22.5.
    assert bamba['private_gain'] == round((2*5 - 26*10 - 5*10)/4, 3)
    assert bamba['verdict'] == 'decline'
    assert bamba['public_gain'] == unpriced[0]['public_gain']
    assert bamba['role_note'] == 'Mo Bamba: borrowed from Jaxson Hayes, back 10-26'
    assert braun == {k: v for k, v in unpriced[1].items() if k != 'role_note'}
    assert outgoing['private_gain'] == unpriced[2]['private_gain'] + (26+5)*22.5/4
    assert outgoing['role_note'] == 'Player 12: borrowed from Jaxson Hayes, back 10-26'

    stale = incoming.evaluate(store, ACCOUNT, payload, schedule, rows[:1], NOW+timedelta(hours=37))[0]
    assert stale['private_gain'] == unpriced[0]['private_gain']
    assert 'Mo Bamba: unpriced (stale role data)' in stale['role_note']


def test_existing_points_only_capture_declares_scope_without_recalculation(setup):
    store, _, _ = setup
    row = {'give': [], 'get': [], 'confirmation_status': 'not_run', 'stream_slot': {'model': 'bounded-stream-v1'}}
    saved = {'version': trades.VERSION, 'generated_at': NOW.isoformat(), 'send_out_trades': [row]}
    store.set_preference('trades:fixture:2027', saved)
    served = trades.report(store, now=NOW)
    assert served['send_out_trades'][0]['odds_scope'] == 'points_only'
    assert 'seven dates' in served['send_out_trades'][0]['odds_reason']
    assert store.get_preference('trades:fixture:2027') == saved


def test_send_out_star_premium_is_context_for_legal_gains(setup):
    payload, value, lenses, free = send_out_fixture(setup)
    # Same legal lineup gain, but public name ranks make the incoming player a star.
    for pid in (1, 2):
        lenses[pid]['market_inputs'] = {'total_ranking': 1000}
    lenses[3]['market_inputs'] = {'total_ranking': 1}
    rows, counts = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[free])
    assert any(r['shape'] == '2-for-1' and r['acceptance_estimate']['label'] == 'long shot' for r in rows)
    assert counts['2:2-for-1']['star_premium'] == 1
    assert counts['2:2-for-1']['accepted'] == 1
    lenses[3]['market_inputs'] = {'total_ranking': 75}
    rows, counts = trades.send_out_candidates(payload, 1, value, POLICY, lenses, pool=[free])
    assert any(r['shape'] == '2-for-1' and r['acceptance_estimate']['label'] == 'plausible' for r in rows)
    assert counts['2:2-for-1']['star_premium'] == 0


@pytest.mark.parametrize('protection', [None, 'guarded_holds', 'hold_pins'])
def test_throw_in_dropped_with_one_bounded_stream_and_no_guarded_piece(setup, protection):
    payload, value, lenses, free = send_out_fixture(setup)
    policy = copy.deepcopy(POLICY)
    if protection:
        policy[protection] = [4] if protection == 'hold_pins' else [{'id': 4}]
    rows, counts = trades.send_out_candidates(payload, 1, value, policy, lenses, pool=[free])
    drops = [r for r in rows if r['shape'] == '2-for-2-drop']
    if protection:
        assert drops == []
        assert counts['2:2-for-2-drop']['protected_throw_in'] == 1
    else:
        row = drops[0]
        assert row['our_drop']['id'] == 4
        assert row['shape_label'] == '2-for-2, drop Player 4'
        assert row['stream_slot']['acquisitions'] == 1
        assert row['stream_slot']['max_days'] == 7
        after = (set([1, 2]) - {p['id'] for p in row['give']}) | {3}
        assert row['our_public_gain'] == pytest.approx(value.value(after) - value.value({1, 2}) + row['stream_slot']['public_value'])
    # Guarding one of our pieces also excludes both the ordinary and drop shapes.
    policy['guarded_holds'] = [{'id': 1}]
    rows, _ = trades.send_out_candidates(payload, 1, value, policy, lenses, pool=[free])
    assert not rows


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")


def test_leaving_names_only_confirmed_next_day_drops_not_yet_effective():
    from courtside import pending_moves
    swap = lambda attempt, status, period: {'attempt_id': attempt, 'status': status, 'add': {'id': 10}, 'drop': {'id': attempt},
                                           'effective': {'mode': 'next_day', 'scoring_period_id': period, 'date': '2026-11-13'}}
    events = [swap(1, 'ok', 25), swap(2, 'unknown', 25), swap(3, 'ok', 24)]
    assert pending_moves.leaving(events, 24) == {1}
    assert pending_moves.leaving(events, 25) == set()
