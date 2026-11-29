"""Creator takes: append-only storage, mechanical labels, prospective scores and the read API. Offline."""
import io
import json
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from courtside import breakouts, pundits
from courtside.storage import SQLiteStore

T0 = datetime(2026, 11, 1, 18, tzinfo=timezone.utc)
SCORING = [{'stat_id': 0, 'points': 1.0}]


@pytest.fixture
def store():
    store = SQLiteStore(':memory:')
    breakouts.init(store)
    pundits.init(store.db)
    yield store
    store.close()


def role(store, pid, captured, *, name='Player', baseline=20.0, opportunity=20.0, recent_minutes=24.0,
         projected_minutes=24.0, shots=(10.0, 10.0), recent_games=3, model_kind='minutes + shots',
         injury='ACTIVE', tipoff=None, actual=None, event=None, settled=None):
    tipoff = tipoff or captured + timedelta(hours=6)
    settled = settled or (tipoff + timedelta(hours=3) if actual is not None else None)
    row = {'player_id': pid, 'name': name, 'captured_at': captured.isoformat(), 'baseline': baseline,
           'opportunity': opportunity, 'recent_minutes': recent_minutes, 'projected_minutes': projected_minutes,
           'recent_games': recent_games, 'model_kind': model_kind, 'injury': injury, 'scoring': SCORING,
           'evidence': [{'label': 'Minutes', 'prior': projected_minutes, 'observed': recent_minutes},
                        {'label': 'Shots', 'prior': shots[0], 'observed': shots[1]}]}
    with store.db:
        store.db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?,?,?,?,?,?)',
                         ('a', 2027, pid, event or f'e{pid}-{captured.timestamp()}', breakouts.VERSION,
                          tipoff.isoformat(), json.dumps(row), actual, settled and settled.isoformat()))


def game(store, pid, event, tipoff, points, observed=None):
    payload = {'stats': {'0': points}, 'dnp': False, 'minutes': 30, 'fga': 10, 'three_pa': 3, 'fta': 2,
               'event_id': event, 'tipoff': tipoff.isoformat(),
               'observed_at': (observed or tipoff + timedelta(hours=3)).isoformat()}
    with store.db:
        store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('a', 2027, pid, event, json.dumps(payload)))


def injuries(store, observed, players):
    with store.db:
        store.db.execute('INSERT INTO injury_feed_snapshots VALUES(?,?,?,?,?,?)',
                         (observed.isoformat(), None, 'h', 'r', json.dumps({'players': players}), b''))


def take(store, name='Player', *, creator='Small Guy', stance='add', published=T0, observed=None, mechanisms=None,
         confidence=0.8, item='youtube:x', reason='Role is growing.', **extra):
    row = {'creator': creator, 'item_key': item, 'platform': 'youtube', 'url': 'https://example.test/v',
           'published_at': published.isoformat(), 'observed_at': (observed or published + timedelta(hours=1)).isoformat(),
           'player_name': name, 'stance': stance, 'horizon': 'days', 'horizon_days': 7, 'reason': reason,
           'mechanisms': mechanisms or [{'id': 'role_minutes'}], 'extraction_confidence': confidence,
           'origin': 'extraction', **extra}
    return pundits.append_take(store.db, row)


def test_take_tables_are_append_only(store):
    role(store, 1, T0 - timedelta(hours=2), name='Ann Able')
    assert take(store, 'Ann Able')
    triggers = {r[0] for r in store.db.execute("SELECT name FROM sqlite_master WHERE type='trigger'")}
    assert all(f'{t}_no_{a}' in triggers for t in pundits.TABLES for a in ('update', 'delete'))
    for statement in ("UPDATE pundit_takes SET creator='x'", 'DELETE FROM pundit_takes'):
        with pytest.raises(sqlite3.DatabaseError, match='append only'):
            store.db.execute(statement)
    assert take(store, 'Ann Able') is None  # Identical take is stored once.


def test_resolution_requires_exact_or_normalized_unique_match():
    index = {'dayron sharpe': {11: 3}, 'scotty pippen': {12: None}, 'jalen williams': {13: 1, 14: 2},
             'kelel ware': {15: 14}}
    assert pundits.resolve('Day’Ron Sharpe', index)['player_id'] == 11
    assert pundits.resolve('dayron sharpe', index)['resolution'] == 'exact'
    assert pundits.resolve('Scotty Pippen Jr.', index) == {'player_id': 12, 'resolution': 'normalized', 'team': None}
    assert pundits.resolve('Jalen Williams', index)['resolution'] == 'ambiguous'
    # Caption mishearings resolve approximately (owner, 2026-11-06); a near tie or a far name does not.
    heard = pundits.resolve('Khalil Ware', index)
    assert (heard['player_id'], heard['resolution'], heard['matched']) == (15, 'approximate', 'kelel ware')
    assert pundits.resolve('Schroeder', {**index, 'dennis schroder': {16: 5}})['player_id'] == 16
    assert pundits.resolve('Jalen Willis', index)['resolution'] == 'unresolved'  # Closest name is ambiguous.
    assert pundits.resolve('Zed Nobody', index)['resolution'] == 'unresolved'
    assert pundits.resolve('Anyone', index, known_id=99)['resolution'] == 'research_id'


@pytest.mark.parametrize('mechanism,stance,kwargs,label,basis', [
    ('role_minutes', 'add', {'recent_minutes': 30.0}, 'confirming', 'stat_checked'),
    ('role_minutes', 'add', {'recent_minutes': 25.0}, 'ahead', 'stat_checked'),
    ('role_minutes', 'sell', {'recent_minutes': 18.0}, 'confirming', 'stat_checked'),
    ('role_minutes', 'add', {'recent_games': 1, 'recent_minutes': 35.0}, 'ahead', 'stat_checked'),
    ('coach_rotation_quote', 'add', {'recent_minutes': 30.0}, 'confirming', 'stat_checked'),
    ('usage_shots', 'add', {'shots': (8.0, 11.0)}, 'confirming', 'stat_checked'),
    ('usage_shots', 'add', {'shots': (8.0, 9.0)}, 'ahead', 'stat_checked'),
    ('shooting_efficiency_luck', 'buy', {}, 'confirming', 'stat_checked'),
    ('shooting_efficiency_luck', 'buy', {'model_kind': 'minutes only'}, 'ahead', 'stat_checked'),
    ('schedule_volume', 'stream', {}, 'ahead', 'no_coverage'),
    ('matchup', 'stream', {}, 'ahead', 'no_stat'),
    ('skill_film', 'hold', {}, 'ahead', 'no_stat'),
])
def test_mechanism_labels_follow_documented_rules(store, mechanism, stance, kwargs, label, basis):
    role(store, 1, T0 - timedelta(hours=3), name='Ann Able', **kwargs)
    stored = take(store, 'Ann Able', stance=stance, mechanisms=[{'id': mechanism}])
    check, = stored['labels']['mechanisms']
    assert (check['label'], check['basis']) == (label, basis)
    assert stored['labels']['take'] == label


ROLE_TOO_OLD = pundits.ROLE_MAX_AGE + timedelta(hours=1)


def test_labels_use_only_data_captured_by_publication(store):
    role(store, 1, T0 + timedelta(minutes=5), name='Ann Able', recent_minutes=40.0)  # After publication.
    role(store, 1, T0 - ROLE_TOO_OLD, name='Ann Able', recent_minutes=40.0)
    stored = take(store, 'Ann Able')
    assert stored['labels']['mechanisms'][0]['basis'] == 'no_coverage' and stored['frozen'] is None
    role(store, 2, T0 - timedelta(hours=1), name='Bo Bell', baseline=18.0, opportunity=21.5)
    stored = take(store, 'Bo Bell', mechanisms=[{'id': 'other', 'label': 'unstated'}])
    assert stored['labels']['take'] == 'confirming'  # Unstated reasons use the overall role signal.
    assert stored['frozen']['baseline'] == 18.0 and stored['frozen']['opportunity'] == 21.5


def test_teammate_and_health_checks_read_the_injury_feed(store):
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    injuries(store, T0 - timedelta(hours=2), {'1': {'name': 'Ann Able', 'status': 'Day-To-Day', 'team': 5},
                                              '7': {'name': 'Cy Cole', 'status': 'Out', 'team': 5}})
    store.db.execute("INSERT INTO season_replays VALUES('a',2027,?,?,1,'h',?)",
                     ((T0 - timedelta(days=1)).isoformat(), '2026-10-31',
                      json.dumps({'teams': [{'players': [{'id': 1, 'name': 'Ann Able', 'pro_team': 5}]}]})))
    named = take(store, 'Ann Able', mechanisms=[{'id': 'teammate_injury', 'teammate': 'Cy Cole'}])
    assert named['labels']['mechanisms'][0]['label'] == 'confirming'
    other = take(store, 'Ann Able', item='youtube:y', mechanisms=[{'id': 'teammate_injury', 'teammate': 'Di Dunn'}])
    assert other['labels']['mechanisms'][0]['label'] == 'ahead'
    same_team = take(store, 'Ann Able', item='youtube:z', mechanisms=[{'id': 'teammate_injury'}, {'id': 'own_health'}])
    assert [c['label'] for c in same_team['labels']['mechanisms']] == ['confirming', 'confirming']
    assert same_team['team'] == 5


def test_scores_use_frozen_baseline_games_after_publication_and_pool_control(store):
    role(store, 1, T0 - timedelta(hours=2), name='Ann Able', baseline=20.0, opportunity=22.0)
    role(store, 1, T0 + timedelta(days=1), name='Ann Able', baseline=40.0, opportunity=40.0)  # Never used.
    stored = take(store, 'Ann Able')
    game(store, 1, 'before', T0 - timedelta(hours=1), 99)
    game(store, 1, 'g1', T0 + timedelta(days=1), 30)
    game(store, 1, 'g2', T0 + timedelta(days=3), 24)
    game(store, 1, 'g3', T0 + timedelta(days=10), 10)
    for i in range(pundits.CONTROL_MIN_GAMES):  # Other players miss their role signal by 2 on average.
        role(store, 100 + i, T0 + timedelta(days=1), opportunity=20.0, baseline=21.0, actual=18.0,
             tipoff=T0 + timedelta(days=2), event=f'c{i}')
    assert pundits.settle(store.db, T0 + timedelta(days=7, hours=23)) == 0  # Window plus grace not over.
    assert pundits.settle(store.db, T0 + timedelta(days=8, hours=1)) == 1
    score = json.loads(store.db.execute('SELECT payload FROM pundit_take_scores').fetchone()[0])
    assert score['events'] == ['g1', 'g2'] and score['mean_actual'] == 27.0
    assert (score['effect'], score['residual'], score['control']['residual'], score['excess']) == (7.0, 5.0, -2.0, 7.0)
    assert stored['frozen']['captured_at'] == (T0 - timedelta(hours=2)).isoformat()
    assert pundits.settle(store.db, T0 + timedelta(days=15, hours=1)) == 1
    assert pundits.settle(store.db, T0 + timedelta(days=30)) == 0


def test_clustered_interval_matches_hand_computation():
    result = pundits.clustered([(1, 1.0), (1, 3.0), (2, 5.0), (3, -1.0)])
    # mean 2; cluster sums 0, 3, -3; V = 3/2 * 18/16 = 1.6875; t(2) = 4.303.
    assert result['mean'] == 2.0 and result['players'] == 3
    assert result['low'] == round(2 - 4.303 * 1.6875 ** .5, 2) and result['high'] == round(2 + 4.303 * 1.6875 ** .5, 2)
    assert pundits.clustered([(1, 2.0), (1, 4.0)])['low'] is None


def test_later_take_supersedes_only_the_same_creator(store):
    role(store, 1, T0 - timedelta(hours=2), name='Ann Able')
    take(store, 'Ann Able', stance='add')
    take(store, 'Ann Able', creator='Locked On Fantasy Basketball', stance='hold', item='youtube:b')
    take(store, 'Ann Able', stance='drop', published=T0 + timedelta(days=1), item='youtube:c')
    rows = pundits.takes(store.db)
    assert [(r['creator'][:5], r['stance'], r['superseded']) for r in rows] == [
        ('Small', 'add', True), ('Locke', 'hold', False), ('Small', 'drop', False)]
    as_of = pundits.takes(store.db, as_of=T0 + timedelta(hours=3))
    assert not any(r['superseded'] for r in as_of)


def scored_history(store, creator='Small Guy', excess=3.0, players=40, mechanism='role_minutes', label_minutes=25.0,
                   offset=0):
    """Settled scores whose directional excess is `excess`; the pool control misses by zero."""
    for i in range(pundits.CONTROL_MIN_GAMES):
        role(store, 9000 + offset + i, T0 - timedelta(days=28), opportunity=20.0, baseline=20.0, actual=20.0,
             tipoff=T0 - timedelta(days=27), event=f'ctl{offset}-{i}')
    for i in range(offset, offset + players):
        pid = 1000 + i
        published = T0 - timedelta(days=30) + timedelta(hours=i - offset)
        role(store, pid, published - timedelta(hours=1), name=f'Hist {i}', baseline=20.0, opportunity=20.0,
             recent_minutes=label_minutes)
        take(store, f'Hist {i}', creator=creator, published=published, item=f'youtube:h{i}',
             mechanisms=[{'id': mechanism}])
        game(store, pid, f'h{i}', published + timedelta(days=2), 20.0 + excess)
    pundits.settle(store.db, T0 - timedelta(days=5))


def test_evidence_starts_at_the_capped_owner_prior(store):
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    take(store, 'Ann Able')
    result = pundits.pundit_evidence(store, [1], T0 + timedelta(days=1))
    player = result['players'][1]
    assert player['adjustment'] == pundits.OWNER_PRIOR  # Ahead take, no scored evidence yet.
    assert player['hold_until'] == (T0 + timedelta(days=pundits.HOLD_DAYS)).isoformat()
    assert result['params']['cap'] == pundits.CAP and result['params']['k_creator'] == pundits.K_CREATOR
    confirming = take(store, 'Ann Able', creator='Locked On Fantasy Basketball', item='youtube:c',
                      mechanisms=[{'id': 'shooting_efficiency_luck'}])
    assert confirming['labels']['take'] == 'confirming'
    player = pundits.pundit_evidence(store, [1], T0 + timedelta(days=1))['players'][1]
    assert player['components'][1]['contribution'] == pundits.CONFIRMING_PRIOR
    assert pundits.pundit_evidence(store, [1], T0 + timedelta(days=9))['players'] == {}  # Expired.


def test_evidence_learns_shrinks_and_caps(store):
    scored_history(store, excess=4.0)
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    take(store, 'Ann Able')
    player = pundits.pundit_evidence(store, [1], T0 + timedelta(hours=2))['players'][1]
    expected = (40 * 4.0 + 20 * pundits.OWNER_PRIOR) / 60
    assert player['components'][0]['creator_estimate'] == round(expected, 3)
    assert player['adjustment'] == pundits.CAP  # Clamped.
    # Walk-forward: scores settled after as_of are invisible.
    assert pundits._effects(store.db, T0 - timedelta(days=6)) == ({}, {})
    assert pundits._effects(store.db, T0)[0]['Small Guy'] == (40, 4.0)


def test_negative_history_and_sell_takes_never_create_drop_authority(store):
    scored_history(store, excess=-2.0)
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    take(store, 'Ann Able', stance='drop')
    player = pundits.pundit_evidence(store, [1], T0 + timedelta(hours=2))['players'][1]
    assert player['sell_flag'] is True and player['hold_until'] is None
    assert player['adjustment'] > 0  # Measured negative excess flips the stance; nothing triggers a drop.
    assert any('never triggers a drop' in line for line in pundits.SUGGESTED_POLICY)


def test_injury_status_wins_and_unlisted_or_low_confidence_takes_are_ignored(store):
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    role(store, 2, T0 - timedelta(hours=1), name='Bo Bell')
    take(store, 'Ann Able')
    take(store, 'Bo Bell', creator='Random Channel', item='youtube:r')
    take(store, 'Bo Bell', item='youtube:s', confidence=0.3)
    result = pundits.pundit_evidence(store, [1, 2], T0 + timedelta(hours=2), injuries={1: 'OUT'})
    assert set(result['players']) == {1}
    assert result['players'][1]['adjustment'] == 0.0 and result['players'][1]['hold_until'] is None
    assert result['players'][1]['injury_override'] == 'OUT'


def test_ahead_mechanism_support_outweighs_confirming(store, monkeypatch):
    scored_history(store, excess=3.0, players=30)  # Ahead role_minutes takes beat the pool.
    scored_history(store, creator='Locked On Fantasy Basketball', excess=0.0, players=30, label_minutes=30.0, offset=100)
    rows = {r['mechanism']: r for r in pundits.backlog(store.db, as_of=T0)}
    assert rows['role_minutes']['status'] == 'supported' and rows['role_minutes']['ahead'] == 30
    assert rows['role_minutes']['proposed_stat'].startswith('Starter flag')
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able', recent_minutes=25.0)
    role(store, 2, T0 - timedelta(hours=1), name='Bo Bell', recent_minutes=30.0)
    take(store, 'Ann Able', creator='Locked On Fantasy Basketball')
    take(store, 'Bo Bell', creator='Locked On Fantasy Basketball', item='youtube:bb')
    result = pundits.pundit_evidence(store, [1, 2], T0 + timedelta(hours=2))['players']
    assert result[1]['components'][0]['label'] == 'ahead' and result[2]['components'][0]['label'] == 'confirming'
    assert result[1]['adjustment'] > result[2]['adjustment'] >= 0


def test_backlog_statuses(store, monkeypatch):
    monkeypatch.setattr(pundits, 'MIN_PLAYERS', 3)
    scored_history(store, excess=-1.0, players=4, mechanism='matchup')
    rows = {r['mechanism']: r for r in pundits.backlog(store.db, as_of=T0)}
    assert rows['matchup']['status'] == 'not supported' and rows['matchup']['no_stat'] == 4
    assert rows['skill_film']['status'] == 'untested' and rows['skill_film']['cited'] == 0


def test_seed_file_is_paraphrased_dated_and_idempotent(store):
    seed = json.loads((pundits.RESEARCH / 'pundit-seed-2026-11-03.json').read_text())
    for entry in seed['takes']:
        snapshot = json.loads((pundits.RESEARCH / entry['snapshot']).read_text())
        source = next(s for s in snapshot['sources'] if s['id'] == entry['source'])
        assert source['published_at'] and source['url'].startswith('https://')
        assert entry['creator'] in pundits.listed_creators(pundits.DEFAULT_SOURCES)
        assert entry['stance'] in pundits.STANCES and len(entry['reason'].split()) <= 25
        assert not set('"“”') & set(entry['reason'])
        assert all(m['id'] in pundits.MECHANISMS for m in entry['mechanisms'])
    index = {pundits.normalize(e['player']): {i: None} for i, e in enumerate(seed['takes'], 1)}
    first = pundits.seed_research(store.db, index=index)
    assert first == len(seed['takes']) and pundits.seed_research(store.db, index=index) == 0
    rows = pundits.takes(store.db)
    assert all(r['origin'] == 'seed' and r['observed_at'] >= r['published_at'] for r in rows)


def test_report_and_api_are_read_only_views(store, monkeypatch):
    monkeypatch.setattr(pundits, 'now_utc', lambda: T0 + timedelta(hours=2))
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    take(store, 'Ann Able')
    report = pundits.report(store, T0 + timedelta(hours=2))
    assert report['read_only'] and report['recent'][0]['player_name'] == 'Ann Able'
    assert {c['source'] for c in report['coverage']} == {s['id'] for s in pundits.DEFAULT_SOURCES}
    from courtside import server
    monkeypatch.setattr(server, 'SQLiteStore', lambda: SimpleStore(store))
    handler = object.__new__(server.Handler)
    handler.path, handler.wfile = '/api/pundits', io.BytesIO()
    handler.send_response = handler.send_header = lambda *a: None
    handler.end_headers = lambda: None
    handler._respond(False)
    assert json.loads(handler.wfile.getvalue())['recent'][0]['stance'] == 'add'


class SimpleStore:
    def __init__(self, store):
        self.db = store.db

    def close(self):
        pass


def test_brief_lists_fresh_takes_roster_first_and_skips_quiet_days(store):
    assert pundits.brief(store.db, T0) == ''
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    role(store, 2, T0 - timedelta(hours=1), name='Bo Bell')
    take(store, 'Ann Able')
    take(store, 'Bo Bell', item='youtube:b', video_timestamp='1:02')
    text = pundits.brief(store.db, T0 + timedelta(hours=3), roster_names=['Bo Bell'])
    assert text.startswith('## Pundit takes')
    assert text.index('Bo Bell (rostered)') < text.index('Ann Able') and 'source at 1:02' in text


def test_nightly_brief_appends_pundit_section_without_model_cost(tmp_path, monkeypatch):
    import importlib.util
    from types import SimpleNamespace
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    disk = SQLiteStore()
    breakouts.init(disk)
    pundits.init(disk.db)
    role(disk, 1, T0 - timedelta(hours=1), name='Ann Able')
    take(disk, 'Ann Able', observed=datetime.now(timezone.utc))
    disk.close()
    spec = importlib.util.spec_from_file_location('nightly_pundits', Path(__file__).parents[1] / 'scripts/nightly_report.py')
    nightly = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(nightly)
    calls = []
    monkeypatch.setattr(nightly.subprocess, 'run', lambda *a, **k: calls.append(a) or SimpleNamespace(
        returncode=0, stdout=json.dumps({'result': 'Brief body', 'total_cost_usd': .1})))
    out = tmp_path / 'brief.md'
    nightly.run_model({'date': '2026-11-02', 'generated_at': T0.isoformat(),
                       'today': {'players': [{'name': 'Ann Able'}]}}, out)
    text = out.read_text()
    assert len(calls) == 1 and text.index('Brief body') < text.index('## Pundit takes')
    assert 'Ann Able (rostered)' in text


def test_low_confidence_take_never_supersedes_and_role_threshold_matches_breakouts(store):
    assert pundits.ROLE_UP == breakouts.WATCH_UPLIFT
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    take(store, 'Ann Able', stance='add')
    take(store, 'Ann Able', stance='drop', published=T0 + timedelta(hours=1), item='youtube:late', confidence=0.2)
    assert [r['superseded'] for r in pundits.takes(store.db)] == [False, False]
    player = pundits.pundit_evidence(store, [1], T0 + timedelta(hours=2), injuries={'1': 'INJURY_RESERVE'})['players'][1]
    assert [t['stance'] for t in player['takes']] == ['add'] and player['injury_override'] == 'INJURY_RESERVE'


def control_rows(store, tipoff, residual, count=pundits.CONTROL_MIN_GAMES, settled=None, first=500):
    for i in range(count):
        role(store, first + i, tipoff - timedelta(hours=6), opportunity=20.0, baseline=20.0, actual=20.0 + residual,
             tipoff=tipoff, event=f'ctl{first}-{i}', settled=settled)


def test_a_take_never_feeds_its_own_weight(store):
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    take(store, 'Ann Able', horizon='ROS', horizon_days=None)
    game(store, 1, 'a1', T0 + timedelta(days=2), 30.0)
    control_rows(store, T0 + timedelta(days=3), 0.0)
    assert pundits.settle(store.db, T0 + timedelta(days=8, hours=1)) == 1
    assert pundits.scored(store.db)[0]['score']['excess'] == 10.0
    later = T0 + timedelta(days=9)
    own = pundits.pundit_evidence(store, [1], later)['players'][1]
    assert own['adjustment'] == pundits.OWNER_PRIOR  # Its own +10 outcome is not evidence for itself.
    role(store, 2, later - timedelta(hours=1), name='Bo Bell')
    take(store, 'Bo Bell', published=later, item='youtube:later')
    newer = pundits.pundit_evidence(store, [1, 2], later + timedelta(hours=2))['players']
    expected = round((1 * 10.0 + pundits.K_CREATOR * pundits.OWNER_PRIOR) / (1 + pundits.K_CREATOR), 2)
    assert newer[2]['adjustment'] == expected and newer[1]['adjustment'] == pundits.OWNER_PRIOR


def test_scores_use_only_data_available_at_the_scoring_cutoff(store):
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    take(store, 'Ann Able')
    game(store, 1, 'on-time', T0 + timedelta(days=2), 30.0)
    game(store, 1, 'late-box', T0 + timedelta(days=5), 0.0, observed=T0 + timedelta(days=20))
    control_rows(store, T0 + timedelta(days=3), -2.0)
    control_rows(store, T0 + timedelta(days=4), 20.0, settled=T0 + timedelta(days=30), first=600)  # 22 days late.
    assert pundits.settle(store.db, T0 + timedelta(days=31)) == 2
    score = next(r['score'] for r in pundits.scored(store.db))
    assert score['cutoff'] == (T0 + timedelta(days=8)).isoformat()
    assert score['events'] == ['on-time'] and score['control'] == {'games': 10, 'effect': -2.0, 'residual': -2.0}
    assert score['excess'] == 12.0


def test_schedule_label_uses_only_a_schedule_captured_by_publication(store):
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    store.db.execute('INSERT INTO season_schedules VALUES(?,?,?,?)',
                     (2027, (T0 + timedelta(hours=1)).isoformat(), (T0 + timedelta(hours=1)).isoformat(),
                      json.dumps({'first': '2026-10-20', 'through': '2027-04-30', 'days': {}})))
    store.db.commit()
    before = take(store, 'Ann Able', mechanisms=[{'id': 'schedule_volume'}])
    after = take(store, 'Ann Able', published=T0 + timedelta(hours=2), item='youtube:after',
                 mechanisms=[{'id': 'schedule_volume'}])
    assert (before['labels']['mechanisms'][0]['label'], before['labels']['mechanisms'][0]['basis']) == ('ahead', 'no_coverage')
    assert after['labels']['mechanisms'][0]['label'] == 'confirming'


def test_ai_source_labels_do_not_change_prior_or_merge_viewpoints(store):
    from courtside import eye_test
    role(store, 1, T0 - timedelta(hours=2), name='Ann Able')
    take(store, 'Ann Able', creator='League Winner Sports')
    take(store, 'Ann Able', creator='Small Guy', item='youtube:other')
    labels = ['AI-scripted', 'Aggregator']
    current = eye_test.current_takes(store.db, T0 + timedelta(hours=2))[1]
    league = next(t for t in current if t['creator'] == 'League Winner Sports')
    assert league['source_labels'] == labels
    evidence = pundits.pundit_evidence(store, [1], T0 + timedelta(hours=2))['players'][1]
    assert len(evidence['components']) == 2  # Two shows, not two episodes of one viewpoint.
    assert all(c['contribution'] == pundits.OWNER_PRIOR for c in evidence['components'])
    assert next(t for t in evidence['takes'] if t['creator'] == 'League Winner Sports')['source_labels'] == labels
    from courtside.autopilot import pundit_holds
    league_takes = [t for t in evidence['takes'] if t['creator'] == 'League Winner Sports']
    holds = pundit_holds({'players': {1: {**evidence, 'takes': league_takes}}})
    assert 'AI-scripted, Aggregator' in holds[1]['reason']
    report = pundits.report(store, T0 + timedelta(hours=2))
    assert next(t for t in report['recent'] if t['creator'] == 'League Winner Sports')['source_labels'] == labels
    assert 'League Winner Sports (AI-scripted, Aggregator)' in pundits.brief(store.db, T0 + timedelta(hours=2))
    note = eye_test._note(None, [league])
    assert note['takes'][0]['source_labels'] == labels
    assert 'AI-scripted' in eye_test.verdict(note, eye_test._note(None, []))['support'][0]


def test_display_recovers_pool_baseline_and_filters_category_takes_without_changing_evidence(store):
    from courtside import pundit_sentiment

    role(store, 1, T0 - timedelta(hours=2), name='Ann Able')
    category = take(store, 'Ann Able', reason='Buy in a punt-FT build.')
    uncovered = take(store, 'Deuce McBride', item='youtube:mcbride')
    assert uncovered['player_id'] is None
    for at, value in [(T0 - timedelta(hours=1), 20), (T0 + timedelta(days=1), 50)]:
        store.db.execute('INSERT INTO free_agent_snapshots VALUES (?,?,?,?,?,?,?)',
                         ('a', 2027, at.isoformat(), at.date().isoformat(), 1, at.isoformat(), json.dumps({'pool': [
                             {'id': 2, 'name': 'Miles McBride', 'projection': value}]})))
    game(store, 1, 'a', T0 + timedelta(days=1), 25)
    game(store, 2, 'b', T0 + timedelta(days=1), 25)
    control_rows(store, T0 + timedelta(days=1), -2)
    near = T0 + timedelta(hours=3)
    assert pundits.pundit_evidence(store, [1], near)['players'][1]['hold_until']
    sentiment = pundit_sentiment.report(store.db, near)
    assert set(sentiment) == {2}
    assert sentiment[2]['name'] == 'Miles McBride'
    now = T0 + timedelta(days=9)
    assert pundits.settle(store.db, now) == 1  # The stored evidence uses the legacy rule.
    report = pundits.report(store, now)
    assert report['score_coverage']['scored_7d_recovered'] == 1
    assert report['score_coverage']['resolved_again'] == 1
    assert report['unscored'] == {'category_only': 1}
    assert next(t for t in report['recent'] if t['take_key'] == category['take_key'])['filtered'] == 'category-only'
    creator = next(r for r in report['scorecard']['7'] if r['group'] == 'creator')
    assert creator['effect']['mean'] == 5
    assert creator['pool_relative_effect']['mean'] == 7
    assert [row['player_id'] for row in pundits.scored(store.db, as_of=now)] == [1]


def test_sentiment_uses_one_recent_call_per_creator_and_only_information_known_at_origin(store):
    from courtside import pundit_sentiment

    role(store, 1, T0 - timedelta(hours=2), name='Ann Able')
    take(store, 'Ann Able')
    take(store, 'Ann Able', stance='sell', item='tiktok:new', published=T0 + timedelta(hours=1))
    take(store, 'Ann Able', creator='Hoop Snacks', stance='buy', item='tiktok:hoop',
         reason='Strong points-league pickup even with a weaker 9-cat rank.')
    take(store, 'Ann Able', creator='The Fantasy Snob', stance='buy', item='tiktok:snob',
         reason='Three steals a game and 30 minutes.')
    take(store, 'Ann Able', creator='The Fantasy Snob', stance='hold', item='tiktok:neutral',
         published=T0 + timedelta(hours=2))
    take(store, 'Ann Able', creator='League Winner Sports', item='youtube:late', observed=T0 + timedelta(days=1))
    now = T0 + timedelta(hours=3)
    row = pundit_sentiment.report(store.db, now)[1]
    assert [(c['creator'], c['unlisted']) for c in row['hype']] == [('Hoop Snacks', True)]
    assert [c['creator'] for c in row['sell']] == ['Small Guy']
    assert 0 < row['weighted_hype'] < row['weighted_sell'] < 1
    assert row['net'] < 0


def test_scored_only_new_sources_cannot_recalibrate_listed_takes(store):
    role(store, 1, T0 - timedelta(hours=1), name='Ann Able')
    take(store, 'Ann Able')
    as_of = T0 + timedelta(hours=2)
    before = pundits.pundit_evidence(store, [1], as_of)
    for i, creator in enumerate(('Josh Lloyd', 'Old Man Squad')):
        scored_history(store, creator=creator, excess=10.0, players=3, offset=i * 10)
        take(store, 'Ann Able', creator=creator, item=f'youtube:new{i}')
    assert len(pundits.scored(store.db, as_of=as_of, window=pundits.WEIGHT_WINDOW)) == 6
    assert pundits.pundit_evidence(store, [1], as_of) == before
