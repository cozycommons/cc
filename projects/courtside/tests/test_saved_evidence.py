import json
import sqlite3
from datetime import datetime, timezone

import pytest

from courtside import saved_evidence
from courtside.storage import SQLiteStore


NOW = datetime(2026, 11, 1, 12, tzinfo=timezone.utc)
ACCOUNT = {'id': 'fixture', 'season': 2027}


def test_append_only_deduplication_and_account_scope():
    store = SQLiteStore(':memory:')
    for aid, stamp, value in [('fixture', 'a', 1), ('fixture', 'b', 1), ('other', 'b', 1),
                              ('fixture', 'c', 2), ('fixture', 'd', 1)]:
        saved_evidence.append(store.db, 'free_agent_snapshots', {**ACCOUNT, 'id': aid}, stamp,
                              '2026-11-01', 2, {'pool': value}, deduplicate=True)
    assert store.db.execute('SELECT COUNT(*) FROM free_agent_snapshots').fetchone()[0] == 4
    for table in ('season_replays', 'free_agent_snapshots'):
        saved_evidence.append(store.db, table, ACCOUNT, 'z', '2026-11-01', 2, {})
        for sql in (f'UPDATE {table} SET payload=\'{{}}\'', f'DELETE FROM {table}'):
            with pytest.raises(sqlite3.IntegrityError, match='append only'):
                with store.db: store.db.execute(sql)
    store.close()


def test_read_only_visibility_missing_tables_and_finished_distinct_weeks():
    db = sqlite3.connect(':memory:')
    assert saved_evidence.report(db, set(), now=NOW)['season_replays']['rows'] == 0
    saved_evidence.init_evidence(db)
    row = {'scoring_date': '2026-10-23', 'calendar': [
        {'week': 1, 'end': '2026-10-25'}, {'week': 2, 'end': '2026-11-01'}]}
    for stamp in ('a', 'b'):
        saved_evidence.append(db, 'season_replays', ACCOUNT, stamp, '2026-10-23', 1, row)
    db.execute('PRAGMA query_only=ON')
    result = saved_evidence.report(db, {'season_replays'}, now=NOW)
    assert result['season_replays']['rows'] == 2
    assert result['season_replays']['finished_weeks'] == 1
    assert result['season_replays']['first_capture'] == 'a'
    assert result['season_replays']['latest_capture'] == 'b'


def test_realistic_capture_fields_sizes_and_nonblocking_lock(tmp_path, caplog):
    from test_season import league, nba_schedule, player, ACCOUNT as season_account, NOW as season_now
    from courtside import season, radar
    store = SQLiteStore(tmp_path/'fixture.sqlite3')
    payload = league()
    payload['settings']['acquisitionSettings'] = {'matchupAcquisitionLimit': 7}
    for team in payload['teams']:
        team['roster']['entries'] = [player(team['id']*100+i, value=20+i, pro=1+i%30,
                                           slot=11 if i < 10 else 12 if i < 13 else 13)
                                     for i in range(14)]
        team['transactionCounter'] = {'matchupAcquisitionTotals': {'1': 2}}
    result = season.forecast(store, season_account, payload, nba_schedule(), now=season_now, trials=20)
    entries, cards = [], []
    for i in range(100):
        entry = player(10000+i, value=10+i/10)
        p = entry['playerPoolEntry']['player']
        p['ownership'] = {'percentOwned': 40-i/3, 'percentChange': -.5}
        entry['playerPoolEntry'].update(status='WAIVERS' if i%2 else 'FREEAGENT', waiverProcessDate=1793653200000)
        entries.append(entry)
        card = radar.player_card(entry, 2027)
        card['schedule_context'] = {'matchup_remaining': {'games': 2}}
        cards.append(card)
    saved = {'matchup_id': 1, 'through': '2026-10-25'}
    saved_evidence.pool_capture(store, season_account, payload, entries, cards, saved,
                                season_now.date(), season_now, radar.acquisition_rules)
    row = json.loads(store.db.execute('SELECT payload FROM free_agent_snapshots').fetchone()[0])
    assert row['teams'] == [{'id': i, 'cap': 7, 'used_matchup': 2} for i in range(1, 13)]
    assert row['pool'][0]['percent_owned'] == 40
    assert row['pool'][0]['games_remaining_matchup'] == 2
    assert row['coverage']['limit'] == 100
    assert len(row['pool']) == 100
    replay = json.loads(store.db.execute('SELECT payload FROM season_replays').fetchone()[0])
    assert len(replay['teams']) == 12 and len(replay['teams'][0]['players']) == 14
    assert replay['teams'][0]['players'][0]['projection_used'] == 20
    for table in ('season_replays', 'free_agent_snapshots'):
        size = store.db.execute(f'SELECT length(CAST(payload AS BLOB)) FROM {table}').fetchone()[0]
        print(f'{table}: {size} payload bytes (12 teams, 14 roster players/team, 100 available players)')
    blocker = sqlite3.connect(store.path)
    blocker.execute('BEGIN IMMEDIATE')
    timeout = store.db.execute('PRAGMA busy_timeout').fetchone()[0]
    saved_evidence.pool_capture(store, season_account, payload, entries, cards, saved,
                                season_now.date(), NOW, radar.acquisition_rules)
    assert store.db.execute('PRAGMA busy_timeout').fetchone()[0] == timeout
    # Change acquisition state so deduplication does not bypass the locked write.
    payload['teams'][0]['transactionCounter']['matchupAcquisitionTotals']['1'] = 3
    saved_evidence.pool_capture(store, season_account, payload, entries, cards, saved,
                                season_now.date(), NOW, radar.acquisition_rules)
    assert 'Free-agent snapshot unavailable: OperationalError' in caplog.text
    blocker.rollback()
    blocker.close()
    assert store.get_preference('season:fixture') == result
    store.close()
