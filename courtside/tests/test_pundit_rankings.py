from datetime import datetime, timezone

from courtside import pundit_feed, pundit_rankings, pundits, pundit_sentiment
from courtside.storage import SQLiteStore


def test_public_rank_table_and_saved_espn_rank_stay_on_their_own_bases():
    public = b"""<table class='modern-stats-table'><tr><th>Round</th><th>Rank</th><th>Name</th></tr>
      <tr><td>1</td><td>8</td><td><a href='/player'>Alpha Jr.</a></td></tr>
      <tr><td>2</td><td>19</td><td>Same Name</td></tr>
      <tr><td>2</td><td>20</td><td>Same Name</td></tr></table>"""
    ranks = pundit_rankings.parse(public)
    our = {'id': 1, 'name': 'Alpha', 'market_inputs': {'total_ranking': 22}}
    add = {'id': 2, 'name': 'Same Name', 'market_inputs': {'total_ranking': 57}, 'status': 'FREEAGENT'}
    saved = {'roster_review': [our], 'available': [add, {'id': 4, 'name': 'Waiver', 'status': 'WAIVERS'}]}
    groups = pundit_feed.subjects(saved, [], [], {'2': 38.5})
    result = pundit_rankings.comparison({'ranks': ranks}, groups, {'2': 38.5})
    assert result['groups'][0]['players'] == [
        {'id': 1, 'name': 'Alpha', 'monster': 8, 'espn': 22, 'corrected': None}]
    assert result['groups'][1]['players'] == [
        {'id': 2, 'name': 'Same Name', 'monster': None, 'espn': 57, 'corrected': 38.5}]


def test_source_coverage_counts_recent_items_and_preserves_scored_only():
    now = datetime(2026, 11, 22, tzinfo=timezone.utc)
    store = SQLiteStore(':memory:')
    pundits.init(store.db)
    source = next(s for s in pundits.DEFAULT_SOURCES if s['id'] == 'josh-lloyd-tiktok')
    for key, published in [('recent', '2026-11-21'), ('old', '2026-11-15')]:
        store.db.execute('INSERT INTO pundit_items VALUES (?,?,?,?,?,?)',
                         (key, source['id'], source['creator'], published, published, '{}'))
    row, = pundits.coverage(store.db, now, sources=[source])
    assert row['items_4d'] == 1 and row['last_poll'] is None and not row['listed']
    store.close()


def test_tab_consensus_counts_josh_once_and_includes_holds():
    now = datetime(2026, 11, 22, tzinfo=timezone.utc)
    sample = {'player_id': 1, 'player_name': 'Player', 'extraction_confidence': 1}
    rows = [
        {**sample, 'creator': creator, 'stance': stance, 'published_at': stamp, 'observed_at': stamp}
        for creator, stance, stamp in [
            ('Locked On Fantasy Basketball', 'add', '2026-11-20T00:00:00+00:00'),
            ('Josh Lloyd', 'hold', '2026-11-21T00:00:00+00:00'),
            ('Old Man Squad', 'drop', '2026-11-21T00:00:00+00:00'),
        ]
    ]
    result = pundit_sentiment.summarize(rows, now, sources=pundits.DEFAULT_SOURCES, include_holds=True,
                                       viewpoints={'Josh Lloyd': 'Locked On Fantasy Basketball'})
    assert [row['stance'] for row in result[1]['hype']] == ['hold']
    assert [row['creator'] for row in result[1]['sell']] == ['Old Man Squad']
    old = pundit_sentiment.summarize(rows, now, sources=pundits.DEFAULT_SOURCES)
    assert [row['stance'] for row in old[1]['hype']] == ['add']
