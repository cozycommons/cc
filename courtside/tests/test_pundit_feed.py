import json
import sqlite3
from datetime import datetime, timedelta, timezone

from courtside import pundit_feed

NOW = datetime(2026, 11, 22, 8, tzinfo=timezone.utc)


def _db():
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE pundit_items (item_key TEXT, source TEXT, creator TEXT, published_at TEXT, detected_at TEXT, payload TEXT)')
    db.execute('CREATE TABLE pundit_attempts (seq INTEGER PRIMARY KEY, item_key TEXT, attempted_at TEXT, status TEXT, cost_usd REAL, payload TEXT)')
    db.execute('CREATE TABLE pundit_takes (seq INTEGER PRIMARY KEY, take_key TEXT, creator TEXT, item_key TEXT, player_id INTEGER, '
               'published_at TEXT, observed_at TEXT, payload TEXT)')
    return db


def item(db, key, hours, title, url, state=None, takes=()):
    at = (NOW - timedelta(hours=hours)).isoformat()
    db.execute('INSERT INTO pundit_items VALUES (?,?,?,?,?,?)', (key, 'src', 'Locked On', at, at, json.dumps(
        {'title': title, 'url': url, 'platform': 'youtube'})))
    if state:
        db.execute('INSERT INTO pundit_attempts (item_key,attempted_at,status,payload) VALUES (?,?,?,?)', (key, at, state, '{}'))
    for pid, name, stance in takes:
        db.execute('INSERT INTO pundit_takes (take_key,creator,item_key,player_id,published_at,observed_at,payload) '
                   'VALUES (?,?,?,?,?,?,?)', (f'{key}:{pid}', 'Locked On', key, pid, at, at,
                                              json.dumps({'player_name': name, 'stance': stance, 'reason': 'minutes up'})))


def test_the_feed_lists_each_video_with_its_link_and_takes_and_counts_other_sports():
    db = _db()
    item(db, 'a', 2, 'Sunday streams', 'https://www.youtube.com/watch?v=a', 'done', [(1, 'Tre Jones', 'add'), (2, 'Oubre', 'stream')])
    item(db, 'b', 3, 'Catcher tiers', 'https://www.youtube.com/shorts/b', 'done')      # Baseball: counted, not listed.
    item(db, 'c', 4, 'Just posted', 'https://www.tiktok.com/@x/video/1')               # Not read yet.
    item(db, 'd', 200, 'Old', 'https://www.youtube.com/watch?v=d', 'done', [(3, 'Old', 'add')])  # Outside four days.
    out = pundit_feed.feed(db, NOW, ours={1}, available={2})
    assert [i['key'] for i in out['items']] == ['a', 'c'] and out['other'] == 1
    assert out['items'][0]['url'] == 'https://www.youtube.com/watch?v=a'
    assert [(t['player'], t['where']) for t in out['items'][0]['takes']] == [('Tre Jones', 'ours'), ('Oubre', 'available')]
    assert out['items'][1]['status'] == 'pending'


def test_takeaway_bullets_ride_the_extraction_attempt_and_keep_a_schedule_only_video():
    db = _db()
    item(db, 'e', 1, 'Week 6 preview', 'https://www.tiktok.com/@x/video/2')
    at = (NOW - timedelta(hours=1)).isoformat()
    db.execute('INSERT INTO pundit_attempts (item_key,attempted_at,status,payload) VALUES (?,?,?,?)',
               ('e', at, 'done', json.dumps({'takes': 0, 'takeaways': ['No NBA games Thursday; plan adds around it']})))
    [row] = pundit_feed.feed(db, NOW)['items']
    assert row['status'] == 'ok' and row['takeaways'] == ['No NBA games Thursday; plan adds around it']


def test_extraction_keeps_four_paraphrased_takeaways_and_drops_copied_ones():
    from courtside import pundit_watch
    source = 'there are zero games on thursday because the nba is leaving thanksgiving for football'
    out = pundit_watch.takeaways({'takeaways': ['"No games Thursday": plan adds for Wednesday and Friday',
                                                'zero games on thursday because the nba is leaving thanksgiving',
                                                'a', 'b', 'c', 'd']}, source)
    assert out == ['No games Thursday: plan adds for Wednesday and Friday', 'a', 'b', 'c']
    assert pundit_watch.takeaways({}) == []
