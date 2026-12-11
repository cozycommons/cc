import json
import sqlite3
from datetime import datetime, timedelta, timezone

from courtside import field

NOW = datetime(2026, 11, 22, 18, tzinfo=timezone.utc)


def test_trending_and_leaders_read_ownership_and_last_five_points():
    pool = [{'id': 1, 'name': 'Riser', 'status': 'FREEAGENT', 'injury': 'ACTIVE', 'percent_owned': 12.0, 'percent_change': 2.5},
            {'id': 2, 'name': 'Faller', 'status': 'FREEAGENT', 'injury': 'ACTIVE', 'percent_owned': 30.0, 'percent_change': -2.0},
            {'id': 3, 'name': 'Hurt', 'status': 'FREEAGENT', 'injury': 'OUT', 'percent_owned': 5.0, 'percent_change': 0.0},
            {'id': 4, 'name': 'Claim', 'status': 'WAIVERS', 'injury': 'ACTIVE', 'percent_owned': 8.0, 'percent_change': 0.4}]
    form = {1: (31.0, 5), 2: (18.0, 4), 3: (40.0, 5), 4: (26.0, 2)}
    t = field.trending(pool, form, {})
    assert [r['name'] for r in t['up']] == ['Riser', 'Claim'] and [r['name'] for r in t['down']] == ['Faller']
    rows = field.leaders(pool, form, {1: 30.2}, claims={4}, dropped={2}, fraud={1: {'fragility': 0.7, 'flags': ['tiny_sample']}})
    # Hurt is out; Claim has only 2 recent games, so no last-five figure and no leader row.
    assert [r['name'] for r in rows] == ['Riser', 'Faller']
    assert rows[0]['minutes'] == 30.2 and rows[0]['fragile'] == 0.7 and rows[1]['dropped_by_us']


def test_feed_counts_points_scored_after_each_move():
    at = NOW - timedelta(days=2)
    events = [{'date': at.timestamp() * 1000, 'actions': [
        {'kind': 'ADD', 'team_id': 5, 'player_id': 1, 'player': 'In'},
        {'kind': 'DROP', 'team_id': 5, 'player_id': 2, 'player': 'Out'}]},
              {'date': at.timestamp() * 1000, 'lineup_only': True, 'actions': [{'kind': 'ADD', 'team_id': 5}]}]
    games = {1: [(at - timedelta(days=1), 50.0), (at + timedelta(days=1), 30.0)], 2: [(at + timedelta(hours=5), 12.0)]}
    [row] = field.feed(events, games, {5: {'manager_first': 'Kit', 'name': 'Hoop Dreamers'}}, NOW)
    assert row['manager'] == 'Kit'
    assert [(m['name'], m['points'], m['games']) for m in row['moves']] == [('In', 30, 1), ('Out', 12, 1)]


def test_next_opponent_reads_the_season_pairings_for_the_next_matchup():
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE season_replays (account_id TEXT, season INTEGER, matchup_id INTEGER, payload TEXT)')
    db.execute('INSERT INTO season_replays VALUES (?,?,?,?)', ('a', 2027, 5, json.dumps(
        {'teams': [{'id': 3}, {'id': 2}, {'id': 12}], 'pairings': {'5': [[0, 2]], '6': [[1, 0]]}})))
    assert field.next_opponent(db, {'id': 'a', 'season': 2027}, 3) == 2


def test_an_opponent_shows_who_runs_hot_or_cold_against_espn():
    bench = {'teams': [{'id': 12, 'name': 'Hoop Dreamers'}], 'players': [
        {'id': 1, 'name': 'Hot', 'team_id': 12, 'public_ppg': 40.0, 'public_source': 'season_projection_average'},
        {'id': 2, 'name': 'Cold', 'team_id': 12, 'public_ppg': 30.0, 'public_source': 'season_projection_average'},
        {'id': 3, 'name': 'Other', 'team_id': 4, 'public_ppg': 30.0}]}
    o = field.opponent(12, 'This week', bench, {1: (52.0, 5), 2: (20.0, 5)}, [], {}, {12: {'manager_first': 'Kit'}},
                       [{'id': 12, 'style': 'streamer', 'adds_per_week': 4.9}], NOW)
    assert (o['manager'], o['style']) == ('Kit', 'streamer')
    assert [(p['name'], p['read']) for p in o['roster']] == [('Hot', 'hot'), ('Cold', 'cold')]


def test_field_corrected_values_lead_and_text_matches_report():
    pool = [{'id': 1, 'name': 'Hot', 'team': 5},
            {'id': 2, 'name': 'Better', 'team': 3, 'schedule_context': {'this_week': {'games': 2}}}]
    rows = field.leaders(pool, {1: (40, 5), 2: (30, 5)}, {}, values={'2': 34.0, '1': 20.0})
    assert [(r['id'], r['team'], r['games_left']) for r in rows] == [(2, 3, 2), (1, 5, None)]
    data = {'opponents': [], 'leaders': rows, 'trending': {'up': [], 'down': []}, 'feed': []}
    out = field.text(data)
    assert 'Better · NOP · Autopilot 34.0 · last 5 30.0 · 2 games this week' in out
    assert out.index('Better') < out.index('Hot')
    assert 'Latest 3 moves · FP since' in out
    assert 'Latest 25 moves · FP since' in field.text(data, full=True)
