"""Creator comment replies with fake yt-dlp, TikTok pages and claude. No network or model calls."""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from courtside import breakouts, eye_test, pundit_comments, pundit_watch, pundits
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 5, 18, tzinfo=timezone.utc)  # 10:00 Pacific.
TIKTOK = {'id': 'small-guy-tiktok', 'creator': 'Small Guy', 'platform': 'tiktok',
          'url': 'https://www.tiktok.com/@small_guy_32', 'priority': 0}
YOUTUBE = {'id': 'small-guy-youtube', 'creator': 'Small Guy', 'platform': 'youtube', 'channel_id': 'UCx', 'priority': 1}
LOCKED_ON = {'id': 'locked-on', 'creator': 'Locked On Fantasy Basketball', 'platform': 'youtube',
             'channel_id': 'UC1', 'priority': 2}
VIEWER = 'yo bro i traded ann for two guards what do u think'
REPLY = 'I think I would have kept Ann.'
OUTPUT = {'question': 'Was trading Able for two guards a good move?',
          'takes': [{'player_name': 'Ann Able', 'name_inferred': True, 'stance': 'hold', 'horizon': 'ROS',
                     'reason': 'Would rather keep Able than take the two-guard return.',
                     'mechanisms': [{'id': 'other', 'label': 'unstated'}], 'video_timestamp': None,
                     'confidence': 0.8}]}


def youtube_info(timestamp):
    return {'id': 'yt1', 'comments': [
        {'id': 'p1', 'parent': 'root', 'text': VIEWER, 'author_is_uploader': False, 'timestamp': timestamp},
        {'id': 'p1.r1', 'parent': 'p1', 'text': REPLY, 'author_is_uploader': True, 'timestamp': timestamp},
        {'id': 'p1.r2', 'parent': 'p1', 'text': 'agreed', 'author_is_uploader': False, 'timestamp': timestamp},
        {'id': 'p2', 'parent': 'root', 'text': 'Pinned: links below', 'author_is_uploader': True}]}


def tiktok_page(cursor, has_more, replies):
    return json.dumps({'status_code': 0, 'cursor': cursor, 'has_more': has_more, 'comments': [
        {'cid': f'c{cid}', 'text': f'viewer question {cid}', 'reply_comment': [
            {'cid': f'r{cid}', 'text': text, 'create_time': int((NOW - timedelta(hours=age)).timestamp()),
             'user': {'unique_id': user}, 'label_list': labels}]}
        for cid, text, user, labels, age in replies]})


class Fake:
    def __init__(self, *, info=None, output=OUTPUT, cost=0.01):
        self.calls, self.info, self.output, self.cost = [], info, output, cost

    def __call__(self, cmd, **kwargs):
        self.calls.append((cmd, kwargs))
        name = Path(cmd[0]).name
        if name == 'yt-dlp':
            return SimpleNamespace(returncode=0, stdout=json.dumps(self.info), stderr='')
        if name == 'claude':
            result = {'type': 'result', 'subtype': 'success', 'is_error': False, 'total_cost_usd': self.cost,
                      'structured_output': self.output}
            return SimpleNamespace(returncode=0, stdout=json.dumps(result) + '\n', stderr='')
        raise AssertionError(cmd)

    def model_calls(self):
        return [(c, k) for c, k in self.calls if Path(c[0]).name == 'claude']


@pytest.fixture
def store(monkeypatch):
    monkeypatch.setattr(pundit_watch, 'YTDLP', '/opt/homebrew/bin/yt-dlp')
    monkeypatch.setattr(pundit_watch, 'CLAUDE', '/opt/homebrew/bin/claude')
    store = SQLiteStore()
    breakouts.init(store)
    pundits.init(store.db)
    pundit_comments.init(store.db)
    row = {'player_id': 1, 'name': 'Ann Able', 'captured_at': (NOW - timedelta(days=1)).isoformat(), 'baseline': 20.0,
           'opportunity': 20.0, 'scoring': [{'stat_id': 0, 'points': 1.0}], 'recent_games': 3}
    store.db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?,?,?,?,?,?)',
                     ('a', 2027, 1, 'e1', breakouts.VERSION, NOW.isoformat(), json.dumps(row), None, None))
    store.db.commit()
    yield store
    store.close()


def add_item(store, key, source, published, url='https://www.youtube.com/watch?v=yt1'):
    store.db.execute('INSERT INTO pundit_items VALUES(?,?,?,?,?,?)',
                     (key, source['id'], source['creator'], published.isoformat(), published.isoformat(),
                      json.dumps({'item_key': key, 'platform': source['platform'], 'url': url, 'title': 'Roster help',
                                  'published_at': published.isoformat()})))
    store.db.commit()


def poll(store, fake, now=NOW, fetch=None, **kwargs):
    kwargs.setdefault('clock', lambda: now)
    return pundit_comments.poll(store, now, sources=[TIKTOK, YOUTUBE, LOCKED_ON], run=fake, sleep=lambda s: None,
                                fetch=fetch or (lambda url: pytest.fail(url)), **kwargs)


def test_youtube_uploader_replies_are_stored_once_with_their_parent(store):
    add_item(store, 'youtube:yt1', YOUTUBE, NOW - timedelta(days=1))
    add_item(store, 'youtube:lo1', LOCKED_ON, NOW - timedelta(days=1))  # Not Small Guy: never polled by default.
    fake = Fake(info=youtube_info((NOW - timedelta(hours=3)).timestamp()))
    result = poll(store, fake, extract=False)
    assert result['checked'] == [{'item': 'youtube:yt1', 'replies': 1, 'new': 1}]
    (cmd, _), = fake.calls
    assert {'--ignore-config', '--no-cookies', '--no-cookies-from-browser', '--write-comments', '--skip-download'} <= set(cmd)
    (key, published, raw), = store.db.execute('SELECT comment_key,published_at,payload FROM pundit_comments')
    payload = json.loads(raw)
    assert key == 'ytcomment:p1.r1' and payload['viewer_comment'] == VIEWER and payload['creator_reply'] == REPLY
    assert published == NOW.isoformat()  # YouTube times are approximate: first seen, never earlier.
    assert payload['url'] == 'https://www.youtube.com/watch?v=yt1&lc=p1.r1'
    assert poll(store, fake, now=NOW + timedelta(hours=3), extract=False)['checked'][0]['new'] == 0
    with pytest.raises(Exception, match='append only'):
        store.db.execute('DELETE FROM pundit_comments')


def test_tiktok_replies_come_from_public_thread_previews_without_cookies(store):
    add_item(store, 'tiktok:771', TIKTOK, NOW - timedelta(days=1), url='https://www.tiktok.com/@small_guy_32/video/771')
    pages = {0: tiktok_page(50, 1, [(1, 'I am holding', 'small_guy_32', None, 2),
                                    (2, 'yes', 'someone_else', None, 2)]),
             50: tiktok_page(51, 0, [(3, 'Old take', 'renamed', [{'text': 'Creator', 'type': 1}], 72)])}
    urls = []

    def fetch(url):
        urls.append(url)
        return pages[int(url.rsplit('cursor=', 1)[1])]
    result = poll(store, Fake(), fetch=fetch, extract=False)
    assert result['checked'] == [{'item': 'tiktok:771', 'replies': 2, 'new': 2}] and len(urls) == 2
    assert all('aweme_id=771' in u and 'cookie' not in u.lower() for u in urls)
    rows = dict(store.db.execute('SELECT comment_key,published_at FROM pundit_comments'))
    assert rows == {'ttcomment:r1': (NOW - timedelta(hours=2)).isoformat(),  # TikTok times are exact.
                    'ttcomment:r3': (NOW - timedelta(hours=72)).isoformat()}
    assert store.db.execute("SELECT item_key FROM pundit_attempts WHERE status='skipped_old'").fetchall() == [('ttcomment:r3',)]
    assert [r['comment_key'] for r in pundit_comments.pending(store.db, NOW)] == ['ttcomment:r1']


def test_videos_are_rechecked_while_replies_keep_arriving(store):
    add_item(store, 'youtube:new', YOUTUBE, NOW - timedelta(days=1))
    add_item(store, 'youtube:quiet', YOUTUBE, NOW - timedelta(days=6))
    add_item(store, 'youtube:old', YOUTUBE, NOW - timedelta(days=15))
    due = lambda at: [i['item_key'] for i, _ in pundit_comments.due(store.db, at, [YOUTUBE])]
    assert due(NOW) == ['youtube:new', 'youtube:quiet']  # Never-checked first, newest first; 15 days is too old.
    for key, new in (('youtube:new', 0), ('youtube:quiet', 0)):
        store.db.execute('INSERT INTO pundit_comment_polls(item_key,polled_at,ok,payload) VALUES(?,?,1,?)',
                         (key, NOW.isoformat(), json.dumps({'new': new})))
    assert due(NOW + timedelta(hours=1)) == []
    assert due(NOW + timedelta(hours=2)) == ['youtube:new']  # Active: young video, every two hours.
    assert due(NOW + timedelta(hours=24)) == ['youtube:new', 'youtube:quiet']  # Quiet: daily.
    store.db.execute('INSERT INTO pundit_comment_polls(item_key,polled_at,ok,payload) VALUES(?,?,1,?)',
                     ('youtube:quiet', (NOW + timedelta(hours=1)).isoformat(), json.dumps({'new': 1})))
    assert due(NOW + timedelta(hours=3)) == ['youtube:new', 'youtube:quiet']  # A new reply makes it active again.


def test_extraction_is_text_only_shares_the_caps_and_stores_paraphrases(store):
    add_item(store, 'youtube:yt1', YOUTUBE, NOW - timedelta(days=1))
    fake = Fake(info=youtube_info((NOW - timedelta(hours=3)).timestamp()))
    result = poll(store, fake)
    assert [r['status'] for r in result['extracted']] == ['done'] and result['spent_today'] == 0.01
    (cmd, kwargs), = fake.model_calls()
    assert cmd[cmd.index('--system-prompt') + 1] == pundit_comments.PROMPT
    assert 'question' in json.loads(cmd[cmd.index('--json-schema') + 1])['required']
    assert cmd[cmd.index('--max-budget-usd') + 1] == '0.05' and cmd[cmd.index('--tools') + 1] == ''
    assert {'--no-chrome', '--strict-mcp-config', '--safe-mode'} <= set(cmd)
    content = json.loads(kwargs['input'])['message']['content']
    assert [b['type'] for b in content] == ['text']
    assert json.loads(content[0]['text'].split('\n\n', 1)[1])['viewer_comment'] == VIEWER
    take, = pundits.takes(store.db)
    assert (take['player_id'], take['stance'], take['kind'], take['creator']) == (1, 'hold', 'comment_reply', 'Small Guy')
    assert take['question'] == OUTPUT['question'] and take['published_at'] == NOW.isoformat()
    assert take['frozen']['baseline'] == 20.0  # Same prospective freeze as video takes.
    assert VIEWER not in json.dumps(take) and REPLY not in json.dumps(take)
    shown, = eye_test.current_takes(store.db, NOW + timedelta(minutes=1))[1]
    assert shown['kind'] == 'comment_reply' and shown['question'] == OUTPUT['question']
    assert poll(store, fake, now=NOW + timedelta(hours=3))['extracted'] == []  # Done replies never rerun.


def test_reply_spend_stops_short_of_the_video_reserve(store):
    add_item(store, 'youtube:yt1', YOUTUBE, NOW - timedelta(days=1))
    spent = round(pundit_comments.DAILY_LIMIT_USD - 0.04, 2)
    pundit_watch.record_attempt(store.db, 'tiktok:spent', NOW, 'done', spent, {})
    fake = Fake(info=youtube_info((NOW - timedelta(hours=3)).timestamp()))
    result = poll(store, fake)
    # One more $0.05 reservation passes the daily cap minus the video reserve and one reply's overrun margin.
    assert result['budget_exhausted'] and not fake.model_calls()
    assert pundit_watch.claim(store.db, 'tiktok:video', NOW) == 0.25  # Videos still fit under the full cap.


def test_an_overrunning_last_reply_still_leaves_the_video_reserve(store):
    add_item(store, 'youtube:yt1', YOUTUBE, NOW - timedelta(days=1))
    pundit_watch.record_attempt(store.db, 'tiktok:spent', NOW, 'done', round(pundit_comments.DAILY_LIMIT_USD - 0.05, 2), {})
    result = poll(store, Fake(info=youtube_info((NOW - timedelta(hours=3)).timestamp()), cost=0.10))
    assert [r['status'] for r in result['extracted']] == ['done']  # Spent $0.10 against a $0.05 allowance.
    assert pundit_watch.claim(store.db, 'tiktok:video', NOW) == 0.25


def test_publication_is_read_after_the_listing_returns(store):
    add_item(store, 'tiktok:771', TIKTOK, NOW - timedelta(days=1), url='https://www.tiktok.com/@small_guy_32/video/771')
    add_item(store, 'youtube:yt1', YOUTUBE, NOW - timedelta(days=1))
    returned = NOW + timedelta(minutes=5)
    page = tiktok_page(50, 0, [(1, 'Written mid-poll', 'small_guy_32', None, -2 / 60)])
    poll(store, Fake(info=youtube_info(NOW.timestamp())), fetch=lambda url: page, extract=False, clock=lambda: returned)
    rows = dict(store.db.execute('SELECT comment_key,published_at FROM pundit_comments'))
    assert rows['ttcomment:r1'] == (NOW + timedelta(minutes=2)).isoformat()  # Exact, not clamped to the poll start.
    assert rows['ytcomment:p1.r1'] == returned.isoformat()  # Approximate: when the listing came back.


def test_copied_wording_is_withheld(store):
    add_item(store, 'youtube:yt1', YOUTUBE, NOW - timedelta(days=1))
    copied = {'question': 'I traded ann for two guards what do u think',
              'takes': [{**OUTPUT['takes'][0], 'reason': 'He says I think I would have kept Ann.'}]}
    poll(store, Fake(info=youtube_info((NOW - timedelta(hours=3)).timestamp()), output=copied))
    take, = pundits.takes(store.db)
    assert take['question'].startswith('Question withheld') and take['reason'].startswith('Paraphrase withheld')


def test_comment_extraction_uses_sol_fallback_with_the_comment_schema(store):
    class Fallback(Fake):
        def __call__(self,cmd,**kwargs):
            if Path(cmd[0]).name=='claude':
                self.calls.append((cmd,kwargs))
                return SimpleNamespace(returncode=0,stderr='',stdout=json.dumps({'type':'result','subtype':'success',
                    'is_error':False,'total_cost_usd':0.,'result':"You've hit your limit"})+'\n')
            if Path(cmd[0]).name=='codex':
                self.calls.append((cmd,kwargs))
                assert 'viewer comment' in kwargs['input']
                fixed=json.loads(Path(cmd[cmd.index('--output-schema')+1]).read_text())
                assert 'question' in fixed['properties']
                return SimpleNamespace(returncode=0,stderr='',stdout=json.dumps({'type':'item.completed',
                    'item':{'type':'agent_message','text':json.dumps(self.output)}})+'\n')
            return super().__call__(cmd,**kwargs)
    add_item(store,'youtube:yt1',YOUTUBE,NOW-timedelta(days=1))
    fake=Fallback(info=youtube_info((NOW-timedelta(hours=3)).timestamp()))
    result=poll(store,fake)
    assert result['extracted'][0]['status']=='done'
    row=pundits.takes(store.db)[0]
    assert row['model']=='gpt-6.1-sol' and row['kind']=='comment_reply'
    assert any(Path(c[0]).name=='codex' for c,_ in fake.calls)
