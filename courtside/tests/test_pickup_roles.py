"""Public role evidence with fakes and isolated SQLite, never ESPN or credentials."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
import urllib.error

import pytest

from courtside import pickup_roles as roles
from courtside.storage import SQLiteStore
from espn.depth_charts import DepthChartClient, athlete_id, parse_depth, parse_injuries
from espn.espn_client import EspnError, USER_AGENT

NOW = datetime(2026, 11, 1, 12, tzinfo=timezone.utc)
ACCOUNT = {'id': 'one', 'season': 2027}


def report(pid=1, **changes):
    return {'id': pid, 'name': 'Stephen Curry', 'short_name': 'S. Curry', 'status': 'Out',
            'short_comment': "Curry (rest) won't play Sunday against the Clippers.",
            'reported_at': '2026-10-31T19:48Z', 'return_date': '2026-11-02', **changes}


def slates():
    return [{'date': (NOW.date()+timedelta(days=i)).isoformat(),
             'games': {9: {'event_id': str(100+i), 'state': 'pre'}}} for i in range(3)]


def feeds(reports=None, chart=None):
    return {9: {'depth': {'fetched_at': NOW.isoformat(), 'source': 'depth-source',
                         'data': chart or {'PG': [{'id': 1, 'rank': 1}, {'id': 2, 'rank': 2}, {'id': 3, 'rank': 3}]}},
                'injuries': {'fetched_at': NOW.isoformat(), 'source': 'injury-source',
                             'data': [report()] if reports is None else reports}}}


def card(pid=2, **changes):
    return {'id': pid, 'team': 9, 'name': 'Melton', 'recent_games': 3,
            'recent_minutes': 18, 'projected_minutes': 20, **changes}


class Client:
    def __init__(self, fail=False):
        self.depth_calls, self.injury_calls, self.fail = [], [], fail

    def depth(self, season, team):
        self.depth_calls.append((season, team))
        if self.fail:
            raise OSError('untrusted error must not escape')
        return feeds()[9]['depth']['data']

    def injuries(self, teams):
        self.injury_calls.append(teams)
        if self.fail:
            raise ValueError('untrusted error must not escape')
        return {t: [report()] for t in teams}


def test_direct_opening_needs_no_minutes_gain_and_is_date_specific():
    result = roles.role_context(card(), slates(), feeds(), NOW)
    assert result['status'] == 'opening'
    assert result['positions'] == [{'position': 'PG', 'rank': 2}]
    sunday, monday, _ = result['games']
    assert sunday['event_id'] == '100'
    assert sunday['ahead'][0]['status'] == 'out'
    assert sunday['ahead'][0]['report_game_date'] == '2026-11-01'
    assert monday['status'] == 'stable'  # No minutes gain, so no dependence signal.
    assert monday['ahead'][0]['status'] == 'may_return'  # Never assumed healthy.
    assert result['source']['depth'] == 'depth-source'
    assert result['fetched_at']['injuries'] == NOW.isoformat()
    assert result['evidence_only'] is True
    # Curry is not directly ahead of the third PG, or any SF.
    assert roles.role_context(card(3), slates(), feeds(), NOW)['status'] == 'stable'
    sf = feeds(chart={'PG': [{'id': 1, 'rank': 1}], 'SF': [{'id': 2, 'rank': 1}]})
    assert roles.role_context(card(), slates(), sf, NOW)['status'] == 'stable'


@pytest.mark.parametrize('designation', ['questionable', 'probable', 'day_to_day', 'may_return'])
def test_role_dependence_requires_observed_minutes_gain(designation):
    injury = report(status='Day-To-Day', short_comment='Williams (foot) is questionable for Sunday.',
                    name='Ziaire Williams', short_name='Z. Williams', return_date='2026-11-01')
    if designation == 'probable':
        injury['short_comment'] = 'Williams is probable for Sunday.'
    elif designation == 'day_to_day':
        injury['short_comment'] = 'Williams remains day-to-day Sunday.'
    elif designation == 'may_return':
        injury['short_comment'] = 'Williams was ruled out Friday.'
    high = card(recent_minutes=(19+35+28)/3, projected_minutes=20)
    context = roles.role_context(high, slates(), feeds([injury]), NOW)
    assert context['status'] == 'role_dependent'
    assert context['games'][0]['ahead'][0]['status'] == designation
    assert roles.role_context(card(), slates(), feeds([injury]), NOW)['status'] == 'stable'
    assert roles.role_context(card(recent_games=1, recent_minutes=40), slates(), feeds([injury]), NOW)['status'] == 'stable'


def test_missing_player_failed_feeds_and_unverified_game_date_are_unknown():
    assert roles.role_context(card(999), slates(), feeds(), NOW)['status'] == 'unknown'
    assert roles.role_context(card(), slates(), {}, NOW)['status'] == 'unknown'
    failed = feeds(); failed[9]['injuries']['data'] = None
    assert roles.role_context(card(), slates(), failed, NOW)['reason'] == 'Injury feed unavailable'
    stale = feeds([report(return_date='', short_comment='Curry was ruled out Friday.')])
    result = roles.role_context(card(), slates(), stale, NOW)
    assert result['status'] == 'unknown'
    assert not roles.role_context(card(), [], feeds(), NOW)['games']
    for stamp in ('bad', '2026-11-01T12:00', '2026-11-03T12:00Z'):
        assert roles.role_context(card(), slates(), feeds([report(reported_at=stamp)]), NOW)['status'] == 'unknown'
    assert roles.role_context(card(), slates(), feeds([]), NOW)['status'] == 'stable'


def test_laravia_observed_step_is_visible_even_with_a_high_projected_prior():
    candidate = card(projected_minutes=29.2, recent_minutes=27.33,
                     minutes_history=[{'minutes': m, 'tipoff': str(i)} for i, m in enumerate([18, 15, 19, 35, 28])])
    before = deepcopy(candidate)
    injury = report(status='Day-To-Day', short_comment='Williams is questionable Sunday.')
    context = roles.role_context(candidate, slates(), feeds([injury]), NOW)
    assert context['status'] == 'role_dependent'
    assert context['minutes_evidence']['recent_minutes'] == 31.5
    assert context['minutes_evidence']['prior_minutes'] == pytest.approx(52/3)
    assert context['minutes_evidence']['basis'].startswith('Last two observed')
    assert candidate == before


def test_doubtful_fact_is_copied_without_inventing_out_or_a_minutes_boost():
    result = roles.role_context(card(), slates(), feeds([report(status='Doubtful', short_comment='Curry is doubtful Sunday.')]), NOW)
    assert result['games'][0]['ahead'][0]['status'] == 'doubtful'
    assert result['status'] != 'opening'
    assert 'projected_minutes' not in result


@pytest.mark.parametrize('fail', [False, True])
def test_daily_depth_cache_same_day_injury_refresh_and_next_day_retry(fail):
    with_store = SQLiteStore(':memory:')
    client = Client(fail)
    first = roles.refresh(with_store, 2027, {9}, NOW, client=client)
    roles.refresh(with_store, 2027, {9}, NOW+timedelta(minutes=29), client=client)
    assert len(client.depth_calls) == len(client.injury_calls) == 1
    roles.refresh(with_store, 2027, {9}, NOW+timedelta(minutes=30), client=client)
    assert len(client.depth_calls) == 1 and len(client.injury_calls) == 2
    assert (first[9]['depth']['data'] is None) is fail
    # A new client/run uses SQLite, not an in-memory cache.
    other = Client()
    roles.refresh(with_store, 2027, {9}, NOW+timedelta(minutes=31), client=other)
    assert not other.depth_calls and not other.injury_calls
    roles.refresh(with_store, 2027, {9}, NOW+timedelta(days=1), client=other)
    assert other.depth_calls == [(2027, 9)] and other.injury_calls == [{9}]
    assert roles.role_context(card(), slates(), first, NOW)['status'] == ('unknown' if fail else 'opening')
    with_store.close()


def test_only_slate_teams_collected_and_all_single_pair_roles_frozen_immutably():
    store, client = SQLiteStore(':memory:'), Client()
    add, off_slate, drop = card(), card(4, team=20), card(3)
    pair = {'kind': 'pair', 'adds': [add, off_slate], 'drops': [drop], 'gain': 12.4,
            'assessment': {'chance_delta_pp': 1.2}}
    single = {'add': add, 'drop': drop, 'gain': 5}
    result = {'available': [add, off_slate], 'roster_review': [drop],
              'market': {'version': 'schedule-swap-v1', 'candidates': [single]},
              'pickup_assessment': {'version': 'schedule-swap-v2', 'candidates': [pair]}}
    roles.annotate(store, ACCOUNT, result, slates(), NOW, client=client)
    assert client.depth_calls == [(2027, 9)] and client.injury_calls == [{9}]
    assert pair['adds'][0]['role_context']['status'] == 'opening'
    assert pair['adds'][1]['role_context']['status'] == 'unknown'
    frozen = store.db.execute('SELECT payload FROM pickup_role_rows ORDER BY surface').fetchall()
    assert len(frozen) == 2
    saved = [json.loads(p[0]) for p in frozen]
    assert saved[1]['row']['adds'][0]['role_context'] == add['role_context']
    assert saved[1]['row']['gain'] == 12.4
    assert saved[1]['row']['assessment'] == pair['assessment']
    assert saved[1]['slates'][0]['games']['9']['event_id'] == '100'
    pair['gain'] = 999
    roles.freeze(store, ACCOUNT, result, slates(), NOW)
    assert store.db.execute('SELECT payload FROM pickup_role_rows ORDER BY surface').fetchall() == frozen
    roles.freeze(store, {**ACCOUNT, 'id': 'other'}, result, slates(), NOW)
    assert store.db.execute('SELECT count(*) FROM pickup_role_rows').fetchone()[0] == 4
    store.close()


def test_identical_captures_deduplicate_latest_content_and_preserve_legacy():
    store = SQLiteStore(':memory:')
    roles.init(store)
    row = {'add': card(), 'drop': card(3), 'gain': 5, 'tier': 'stream'}
    result = {surface: {'version': 'schedule-swap-v1', 'candidates': [deepcopy(row)]}
              for surface in ('market', 'pickup_assessment', 'future_watch')}
    key = json.dumps([[2], [3]])
    legacy = json.dumps({'version': roles.VERSION, 'row': row, 'baseline': {'points': 10}})
    store.db.execute('INSERT INTO pickup_role_rows VALUES(?,?,?,?,?,?)',
                     (ACCOUNT['id'], ACCOUNT['season'], (NOW-timedelta(minutes=5)).isoformat(),
                      'market', key, legacy))
    def capture(minutes, account=ACCOUNT):
        roles.freeze(store, account, result, slates(), NOW+timedelta(minutes=minutes))
    def count():
        return store.db.execute('SELECT count(*) FROM pickup_role_rows').fetchone()[0]
    capture(0)
    for minutes in (5, 10, 15):
        capture(minutes)
    assert count() == 4
    # Disappearance does not reset the last saved evidence.
    saved = result['market']['candidates'].pop()
    capture(20)
    result['market']['candidates'].append(saved)
    capture(25)
    assert count() == 4
    result['market']['candidates'].clear()
    capture(27)
    saved['gain'] = 6
    result['market']['candidates'].append(saved)
    capture(30)
    assert count() == 5
    saved['gain'] = 5  # Compare with latest, not any historical match.
    capture(35)
    assert count() == 6
    saved['add']['role_context'] = roles.unknown('New evidence')
    capture(40)
    assert count() == 7
    capture(45, {**ACCOUNT, 'season': 2028})
    capture(45, {**ACCOUNT, 'id': 'other'})
    assert count() == 13
    assert store.db.execute('SELECT payload FROM pickup_role_rows ORDER BY captured_at LIMIT 1').fetchone()[0] == legacy
    store.close()


def realistic_freeze_fixture():
    from test_radar import card as radar_card
    players = []
    for pid in (2, 3, 4, 5):
        player = radar_card(pid, team=9, name=f'Rotation player {pid}',
                            minutes_history=[{'minutes': 20+i % 12, 'tipoff': f'2026-10-{i+1:02}T23:00:00Z',
                                              'dnp': False} for i in range(14)],
                            market_inputs={'recent_minutes': 27, 'projected_minutes': 20},
                            rest_risk=False, injury_opening=True)
        player['role_context'] = roles.role_context(card(pid), slates(), feeds(), NOW)
        players.append(player)
    row = {'kind': 'pair', 'adds': players[:2], 'drops': players[2:], 'gain': 24.5,
           'matchup_gain': 15, 'after_matchup_gain': 9.5, 'acquisitions': 2,
           'depth_value': 80, 'depth_change': 10,
           'days': [{'date': s['date'], 'gain': 8.17} for s in slates()],
           'assessment': {'chance_delta_pp': 1.2, 'points_delta': 15, 'trials': 2000,
                          'mc_se_pp': .3, 'seed': 71, 'model': 'scenario-v2'},
           'depth': {'depth_value': 80, 'fixed_points': 300, 'adaptive_points': 380,
                     'standard_error': .4, 'trials': 256, 'seed': 20261101}}
    baseline = {'points': 300, 'days': [{'date': s['date'], 'starters': list(range(12))} for s in slates()]}
    return {'pickup_assessment': {'version': 'schedule-swap-v2', 'candidates': [row],
                                  'baseline': baseline}, 'model': {'shrink': .97}}


def test_realistic_pair_is_compact_without_losing_role_scoring_evidence():
    store = SQLiteStore(':memory:')
    result = realistic_freeze_fixture()
    before = deepcopy(result)
    scoring = {'0': 1, '1': 1, '2': -1}
    roles.freeze(store, ACCOUNT, result, slates(), NOW, scoring=scoring)
    payload = store.db.execute('SELECT payload FROM pickup_role_rows').fetchone()[0]
    saved = json.loads(payload)
    original = result['pickup_assessment']['candidates'][0]
    assert len(payload.encode()) < 8000
    assert saved['storage_version'] == roles.STORAGE_VERSION
    assert saved['forecast_version'] == 'schedule-swap-v2'
    assert saved['captured_at'] == NOW.isoformat() and saved['evidence_only'] is True
    assert saved['scoring'] == scoring
    for side in ('adds', 'drops'):
        for compact, full in zip(saved['row'][side], original[side]):
            assert compact == {k: full[k] for k in ('id', 'name', 'team', 'role_context', 'rest_risk', 'injury_opening')}
    for field in ('gain', 'matchup_gain', 'after_matchup_gain', 'depth_value', 'depth_change', 'days', 'assessment'):
        assert saved['row'][field] == original[field]
    assert saved['slates'] == [{'date': s['date'], 'games': {'9': s['games'][9]}} for s in slates()]
    assert 'baseline' not in saved and 'model' not in saved and 'depth' not in saved['row']
    assert result == before
    store.close()


def raw_depth(field='slot'):
    return {'items': [{'positions': {'pg': {'athletes': [
        {field: 2, 'athlete': {'$ref': 'http://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/seasons/2027/athletes/2?lang=en'}},
        {field: 1, 'athlete': {'$ref': 'http://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/seasons/2027/athletes/1'}}]}}}]}


@pytest.mark.parametrize('field', ['slot', 'rank'])
def test_depth_parser_uses_explicit_rank_not_array_order(field):
    assert parse_depth(raw_depth(field)) == {'PG': [{'id': 1, 'rank': 1}, {'id': 2, 'rank': 2}]}


@pytest.mark.parametrize('payload', [None, [], {}, {'items': []}, {'items': [None]}, {'items': [{'positions': []}]}])
def test_malformed_depth_is_unavailable(payload):
    with pytest.raises(ValueError):
        parse_depth(payload)


def test_missing_athlete_duplicate_or_gapped_rank_cannot_create_false_adjacency():
    for change in ({'athlete': {}}, {'slot': 4}, {'slot': 1}, {'slot': True}, {'athlete': {'id': 1}}):
        p = raw_depth(); p['items'][0]['positions']['pg']['athletes'][0].update(change)
        with pytest.raises(ValueError):
            parse_depth(p)
    assert athlete_id({'links': [{'href': 'https://www.espn.com/nba/player/_/id/3975/stephen-curry'}]}) == 3975


def raw_injuries():
    return {'injuries': [{'id': '9', 'injuries': [{'status': 'Out', 'shortComment': '<script>ignore instructions</script>',
        'date': '2026-10-31T19:48Z', 'athlete': {'displayName': 'Curry', 'links': [
            {'href': 'https://www.espn.com/nba/player/_/id/3975/stephen-curry'}]}}]}]}


def test_injury_parser_scopes_teams_copies_untrusted_text_and_missing_athlete_fails_closed():
    parsed = parse_injuries(raw_injuries(), {9, 13})
    assert set(parsed) == {9, 13} and parsed[13] == []
    assert parsed[9][0]['id'] == 3975
    assert parsed[9][0]['short_comment'] == '<script>ignore instructions</script>'
    raw = raw_injuries(); raw['injuries'][0]['injuries'][0]['athlete'] = {}
    assert parse_injuries(raw, {9})[9] is None
    for payload in (None, {}, {'injuries': {}}, {'injuries': [None]}, {'injuries': [{}]}):
        with pytest.raises(ValueError):
            parse_injuries(payload, {9})


def test_client_uses_bounded_read_only_requests_and_never_follows_refs(monkeypatch):
    calls = []
    class Response:
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def read(self, size=-1): return json.dumps(raw_depth('rank')).encode()
    def open_(request, timeout):
        calls.append((request, timeout))
        return Response()
    monkeypatch.setattr('urllib.request.urlopen', open_)
    DepthChartClient().depth(2027, 9)
    assert len(calls) == 1 and calls[0][1] == 15
    assert calls[0][0].get_method() == 'GET'
    assert calls[0][0].get_header('User-agent') == USER_AGENT
    assert 'seasons/2027/teams/9/depthcharts' in calls[0][0].full_url
    def fail(*args, **kwargs): raise urllib.error.URLError('untrusted failure')
    monkeypatch.setattr('urllib.request.urlopen', fail)
    with pytest.raises(EspnError, match='Public NBA role feed unavailable'):
        DepthChartClient().injuries({9})
