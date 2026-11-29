"""Pundit detection and extraction with fixture feeds and a fake subprocess. No network or model calls."""
import json
import plistlib
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from courtside import breakouts, pundit_watch, pundits, watchdog
from courtside.storage import SQLiteStore, data_dir

NOW = datetime(2026, 11, 3, 18, tzinfo=timezone.utc)  # 10:00 Pacific.
RSS = """<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <entry><yt:videoId>new1</yt:videoId><title>Stream Ann Able While Hot</title>
  <link rel="alternate" href="https://www.youtube.com/shorts/new1"/><published>2026-11-03T15:00:00+00:00</published>
  <media:group><media:description>Ann Able has a bigger role with the starter out.</media:description></media:group></entry>
 <entry><yt:videoId>old1</yt:videoId><title>Old episode</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=old1"/><published>2026-10-20T15:00:00+00:00</published>
  <media:group><media:description>Old.</media:description></media:group></entry>
</feed>"""
TIKTOK = {'id': 'small-guy-tiktok', 'creator': 'Small Guy', 'platform': 'tiktok',
          'url': 'https://www.tiktok.com/@small_guy_32', 'priority': 0}
YOUTUBE = {'id': 'locked-on', 'creator': 'Locked On Fantasy Basketball', 'platform': 'youtube',
           'channel_id': 'UC1', 'priority': 2}
OUTPUT = {'takes': [{'player_name': 'Ann Able', 'stance': 'stream', 'horizon': 'days', 'horizon_days': 4,
                     'reason': 'Bigger role while the starter sits.', 'mechanisms': [{'id': 'teammate_injury'}],
                     'video_timestamp': '0:12', 'confidence': 0.9}]}


class Fake:
    """Records commands; simulates yt-dlp, ffmpeg and claude."""
    def __init__(self, *, tiktok_ok=True, cost=0.04, output=OUTPUT, captions=False, model='ok', download_ok=True,
                 delay=0.0):
        self.calls, self.tiktok_ok, self.cost, self.output, self.captions = [], tiktok_ok, cost, output, captions
        self.model, self.download_ok, self.delay = model, download_ok, delay

    def __call__(self, cmd, **kwargs):
        self.calls.append((cmd, kwargs))
        name = Path(cmd[0]).name
        if name == 'yt-dlp' and '--flat-playlist' in cmd:
            if not self.tiktok_ok:
                return SimpleNamespace(returncode=1, stdout='', stderr='blocked')
            return SimpleNamespace(returncode=0, stdout=json.dumps({'entries': [
                {'id': '771', 'url': 'https://www.tiktok.com/@small_guy_32/video/771',
                 'timestamp': (NOW - timedelta(hours=2)).timestamp(), 'duration': 30, 'description': ''},
                {'id': '770', 'duration': 30}]}), stderr='')
        if name == 'yt-dlp' and '--skip-download' not in cmd and not self.download_ok:
            return SimpleNamespace(returncode=1, stdout='', stderr='blocked')
        if name == 'yt-dlp':
            folder = Path(cmd[cmd.index('-o') + 1]).parent
            if '--skip-download' not in cmd:
                (folder / '771.mp4').write_bytes(b'video')
                (folder / '771.info.json').write_text(json.dumps({'duration': 30, 'description': 'list'}))
            if self.captions or '--skip-download' not in cmd:
                (folder / 'x.en.vtt').write_text('WEBVTT\n\n00:00:12.000 --> 00:00:14.000\nann able stream\n')
            return SimpleNamespace(returncode=0, stdout='', stderr='')
        if name == 'ffmpeg':
            Path(cmd[-1].replace('%02d', '01')).write_bytes(b'\xff\xd8jpeg')
            return SimpleNamespace(returncode=0, stdout='', stderr='')
        if name == 'claude' and self.model == 'timeout':
            raise subprocess.TimeoutExpired(cmd, kwargs.get('timeout'))
        if name == 'claude' and self.model == 'silent':  # Killed before printing a result event.
            return SimpleNamespace(returncode=1, stdout='{"type":"system"}\n', stderr='')
        if name == 'claude':
            time.sleep(self.delay)
            result = {'type': 'result', 'subtype': 'success', 'is_error': False, 'total_cost_usd': self.cost,
                      'structured_output': self.output}
            return SimpleNamespace(returncode=0, stdout='{"type":"system"}\n' + json.dumps(result) + '\n', stderr='')
        raise AssertionError(cmd)

    def model_calls(self):
        return [(c, k) for c, k in self.calls if Path(c[0]).name == 'claude']

    def budgets(self):
        return [c[c.index('--max-budget-usd') + 1] for c, _ in self.model_calls()]


@pytest.fixture
def store(monkeypatch):
    monkeypatch.setattr(pundit_watch, 'YTDLP', '/opt/homebrew/bin/yt-dlp')
    monkeypatch.setattr(pundit_watch, 'FFMPEG', '/opt/homebrew/bin/ffmpeg')
    monkeypatch.setattr(pundit_watch, 'CLAUDE', '/opt/homebrew/bin/claude')
    store = SQLiteStore()
    breakouts.init(store)
    pundits.init(store.db)
    row = {'player_id': 1, 'name': 'Ann Able', 'captured_at': (NOW - timedelta(days=1)).isoformat(), 'baseline': 20.0,
           'opportunity': 20.0, 'scoring': [{'stat_id': 0, 'points': 1.0}], 'recent_games': 3}
    store.db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?,?,?,?,?,?)',
                     ('a', 2027, 1, 'e1', breakouts.VERSION, NOW.isoformat(), json.dumps(row), None, None))
    store.db.commit()
    yield store
    store.close()


def poll(store, fake, **kwargs):
    return pundit_watch.poll(store, NOW, sources=[TIKTOK, YOUTUBE], fetch=lambda url: RSS, run=fake, seed=False, **kwargs)


def test_detection_records_new_items_and_never_extracts_old_ones(store):
    fake = Fake()
    result = poll(store, fake, extract=False)
    assert result['new_items'] == 3 and not fake.model_calls()
    items = {k: p for k, p in store.db.execute('SELECT item_key,published_at FROM pundit_items')}
    assert set(items) == {'tiktok:771', 'youtube:new1', 'youtube:old1'}  # TikTok entry without a timestamp skipped.
    assert store.db.execute("SELECT item_key FROM pundit_attempts WHERE status='skipped_old'").fetchall() == [('youtube:old1',)]
    assert [p['item_key'] for p in pundit_watch.pending(store.db, NOW, sources=[TIKTOK, YOUTUBE])] == ['tiktok:771', 'youtube:new1']
    assert poll(store, fake, extract=False)['new_items'] == 0


def test_extraction_is_capped_isolated_and_uses_vision_only_for_frames(store):
    fake = Fake()
    result = poll(store, fake)
    assert [r['status'] for r in result['extracted']] == ['done', 'done'] and result['spent_today'] == 0.08
    calls = fake.model_calls()
    for cmd, kwargs in calls:
        assert cmd[cmd.index('--model') + 1] == 'claude-sonnet-5-5'
        assert cmd[cmd.index('--max-budget-usd') + 1] == '0.25'
        assert cmd[cmd.index('--tools') + 1] == '' and cmd[cmd.index('--setting-sources') + 1] == ''
        assert {'--no-chrome', '--strict-mcp-config', '--safe-mode', '--no-session-persistence'} <= set(cmd)
        assert Path(kwargs['cwd']) == data_dir() / 'pundits/run' and not any(Path(kwargs['cwd']).iterdir())
    tiktok, youtube = (json.loads(k['input'])['message']['content'] for _, k in calls)
    assert tiktok[0]['type'] == 'image' and all(block['type'] == 'text' for block in youtube)
    context = json.loads(youtube[-1]['text'].split('\n\n', 1)[1])
    assert context['caption_status'] == 'unavailable' and 'starter out' in context['description']
    for cmd, _ in fake.calls:
        assert not any(str(part).startswith(('--cookies', '--username', '--password')) for part in cmd)
    rows = pundits.takes(store.db)
    assert {(r['item_key'], r['player_id'], r['stance'], r['labels']['take']) for r in rows} == {
        ('tiktok:771', 1, 'stream', 'ahead'), ('youtube:new1', 1, 'stream', 'ahead')}
    assert (data_dir() / 'pundits/media/tiktok/771/771.mp4').is_file()  # Raw media stays private.
    assert poll(store, fake)['extracted'] == []  # Done items are never re-extracted.


def test_daily_budget_and_time_window_bound_model_spend(store):
    fake = Fake(cost=0.1)
    result = poll(store, fake, daily_budget=0.30)
    assert len(result['extracted']) == 1 and result['budget_exhausted'] and result['spent_today'] == 0.1
    night = pundit_watch.poll(store, datetime(2026, 11, 4, 7, tzinfo=timezone.utc), sources=[TIKTOK], run=fake)
    assert night['skipped'] and len(fake.model_calls()) == 1


def test_failed_model_runs_are_retried_once_and_logged_with_cost(store):
    fake = Fake(output={'unexpected': True})
    first = poll(store, fake)
    assert {r['status'] for r in first['extracted']} == {'invalid_output'}
    poll(store, fake)
    assert poll(store, fake)['extracted'] == []  # Two attempts, then stop.
    assert pundits.spent(store.db, NOW.astimezone(pundits.PACIFIC).date()) == 0.16
    assert fake.budgets() == ['0.25', '0.25', '0.21', '0.21']  # Retries get only what each item has left.


def many_items(count):
    entries = ''.join(f'''<entry><yt:videoId>v{i}</yt:videoId><title>Item {i}</title>
      <link rel="alternate" href="https://www.youtube.com/watch?v=v{i}"/>
      <published>{(NOW - timedelta(minutes=i + 1)).isoformat()}</published>
      <media:group><media:description>d</media:description></media:group></entry>''' for i in range(count))
    return RSS.split('<entry>', 1)[0] + entries + '</feed>'


@pytest.mark.parametrize('mode', ['timeout', 'silent'])
def test_calls_with_unknown_cost_keep_their_reservation_against_the_daily_cap(store, mode):
    fake = Fake(model=mode)
    result = pundit_watch.poll(store, NOW, sources=[YOUTUBE], fetch=lambda url: many_items(8), run=fake, seed=False,
                               daily_budget=1.0)
    assert len(fake.model_calls()) == 4 and result['budget_exhausted']  # 4 x $0.25 reserved = $1.00.
    assert result['spent_today'] == 1.0 and {r['cost'] for r in result['extracted']} == {0.25}
    again = pundit_watch.poll(store, NOW + timedelta(hours=1), sources=[YOUTUBE], fetch=lambda url: many_items(8),
                              run=Fake(), seed=False, daily_budget=1.0)
    assert again['extracted'] == [] and again['budget_exhausted']
    tomorrow = pundit_watch.poll(store, NOW + timedelta(days=1), sources=[YOUTUBE], fetch=lambda url: many_items(8),
                                 run=Fake(), seed=False, max_age=timedelta(days=3), daily_budget=1.0)
    # Items whose first call cost an unknown amount have no allowance left; only fresh items run.
    assert sorted(r['item'] for r in tomorrow['extracted']) == [f'youtube:v{i}' for i in range(4, 8)]


def test_a_reservation_without_outcome_counts_as_spend_and_attempt(store):
    poll(store, Fake(), extract=False)
    pundit_watch.record_attempt(store.db, 'tiktok:771', NOW, 'reserved', 0.25, {'model': 'm'})  # Crashed mid-call.
    assert pundits.spent(store.db, NOW.astimezone(pundits.PACIFIC).date()) == 0.25
    assert pundit_watch.attempt_count(['reserved']) == 1 and pundit_watch.attempt_count(['reserved', 'done']) == 1
    assert pundit_watch.attempt_count(['reserved', 'reserved', 'model_error']) == 2
    fake = Fake()
    result = poll(store, fake)
    assert [r['item'] for r in result['extracted']] == ['youtube:new1'] and fake.budgets() == ['0.25']


def test_retry_allowance_never_exceeds_the_item_cap(store):
    fake = Fake(output={'unexpected': True}, cost=0.24)
    poll(store, fake)
    poll(store, fake)
    assert fake.budgets() == ['0.25', '0.25']  # $0.01 left per item: below the minimum, so no retry.
    assert pundit_watch.item_spent(store.db, 'tiktok:771') == pytest.approx(0.24)


def test_every_yt_dlp_call_ignores_config_and_cookies(store):
    fake = Fake(captions=True)
    poll(store, fake)
    calls = [c for c, _ in fake.calls if Path(c[0]).name == 'yt-dlp']
    assert len(calls) == 3  # Listing, TikTok download, YouTube captions.
    for cmd in calls:
        assert cmd[1:4] == ['--ignore-config', '--no-cookies', '--no-cookies-from-browser']
        assert not any(part.startswith('--cookies') for part in cmd)


def test_validate_enforces_schema_and_paraphrase():
    source = 'he is going to keep getting all of the minutes with the starter out for weeks'
    takes, rejected = pundit_watch.validate({'takes': [
        {'player_name': 'Ann Able', 'stance': 'ADD', 'horizon': 'days', 'horizon_days': 99,
         'reason': '"Keeps getting all of the minutes with the starter out for weeks"',
         'mechanisms': [{'id': 'vibes'}, {'id': 'teammate_injury', 'teammate': 'Cy Cole'}],
         'video_timestamp': 'later', 'confidence': 4},
        {'player_name': 'Bo Bell', 'stance': 'start', 'reason': 'x'},
        {'player_name': 'Cy Cole', 'stance': 'hold', 'horizon': 'ROS', 'reason': ' '.join(['word'] * 40),
         'mechanisms': [], 'video_timestamp': '1:02:03', 'confidence': 0.4}]}, source)
    assert rejected == 1
    first, second = takes
    assert first['stance'] == 'add' and first['horizon_days'] == pundits.DEFAULT_HORIZON_DAYS
    assert first['reason'].startswith('Paraphrase withheld') and first['video_timestamp'] is None
    assert first['mechanisms'] == [{'id': 'other', 'label': 'vibes'}, {'id': 'teammate_injury', 'teammate': 'Cy Cole'}]
    assert first['extraction_confidence'] == 1.0
    assert len(second['reason'].split()) == 30 and second['video_timestamp'] == '1:02:03'
    assert second['mechanisms'] == [{'id': 'other', 'label': 'unstated'}] and second['horizon_days'] is None
    with pytest.raises(ValueError):
        pundit_watch.validate({'nothing': []})


def test_vtt_text_keeps_cue_times_and_drops_rolling_repeats(tmp_path):
    path = tmp_path / 'a.vtt'
    path.write_text('WEBVTT\nKind: captions\n\n00:00:01.000 --> 00:00:02.000\n<c>hold</c> him\n\n'
                    '00:00:02.000 --> 00:00:03.000\nhold him\n\n01:02:03.500 --> 01:02:04.000\ndrop the other\n')
    assert pundit_watch.vtt_text(path) == '[0:01] hold him\n[1:02:03] drop the other'


def test_tiktok_misses_are_coverage_gaps_and_watchdog_alerts(store, tmp_path, monkeypatch):
    monkeypatch.setattr(Path, 'home', classmethod(lambda cls: tmp_path))
    fake = Fake(tiktok_ok=False)
    for minutes in range(0, 120, 30):
        poll(store, fake, extract=False) if minutes == 0 else pundit_watch.poll(
            store, NOW + timedelta(minutes=minutes), sources=[TIKTOK, YOUTUBE], fetch=lambda url: RSS, run=fake,
            seed=False, extract=False)
    rows = {r['source']: r for r in pundits.coverage(store.db, NOW + timedelta(hours=2), sources=[TIKTOK, YOUTUBE])}
    assert rows['small-guy-tiktok']['consecutive_misses'] == 4 and rows['small-guy-tiktok']['alert']
    assert rows['small-guy-tiktok']['last_error'] == 'yt-dlp-exit-1' and not rows['locked-on']['alert']
    monkeypatch.setattr(pundits, 'load_sources', lambda path=None: [TIKTOK, YOUTUBE])
    check = lambda now: watchdog.check_expectations(store, now=now, root=tmp_path)
    assert 'pundit-coverage' not in check(NOW + timedelta(hours=2))  # Template not installed.
    agents = tmp_path / 'Library/LaunchAgents'
    agents.mkdir(parents=True)
    (agents / 'local.fantasy-lab-pundit-watch.plist').touch()
    failure = check(NOW + timedelta(hours=2))['pundit-coverage']
    assert 'small-guy-tiktok missed 4 polls' in failure['message'] and 'pundits poll' in failure['fix']
    poll(store, Fake(), extract=False)
    assert 'pundit-coverage' not in check(NOW + timedelta(minutes=10))
    assert 'no pundit poll' in check(NOW + timedelta(hours=4))['pundit-coverage']['message']


def test_source_override_always_keeps_small_guy(tmp_path):
    path = tmp_path / 'sources.json'
    path.write_text(json.dumps([YOUTUBE]))
    assert [s['id'] for s in pundits.load_sources(path)] == ['small-guy-tiktok', 'locked-on']
    path.write_text(json.dumps([{'id': 'x', 'platform': 'tiktok', 'creator': 'X'}]))
    with pytest.raises(ValueError):
        pundits.load_sources(path)


def test_launchd_template_polls_every_half_hour_without_restart_loop():
    path = Path(__file__).parents[1] / 'deploy/launchd/local.fantasy-lab-pundit-watch.plist'
    data = plistlib.loads(path.read_bytes())
    assert data['Label'] == 'local.fantasy-lab-pundit-watch' and data['StartInterval'] == 1800
    assert data['ProgramArguments'][1:4] == ['pundits', 'poll', '--jitter'] and data['RunAtLoad'] is False
    assert 'KeepAlive' not in data


def test_caption_refusals_back_off_for_a_day(store):
    fake = Fake()
    for i in range(4):
        item = {'item_key': f'youtube:v{i}', 'platform': 'youtube', 'url': f'https://www.youtube.com/watch?v=v{i}',
                'published_at': NOW.isoformat(), 'creator': 'Locked On Fantasy Basketball', 'description': 'd'}
        pundit_watch.extract_item(store.db, item, NOW + timedelta(minutes=i), run=fake)
    tries = [c for c, _ in fake.calls if Path(c[0]).name == 'yt-dlp' and '--skip-download' in c]
    statuses = [json.loads(r)['caption_status'] for r, in store.db.execute(
        "SELECT payload FROM pundit_attempts WHERE status!='reserved' ORDER BY seq")]
    assert len(tries) == 3 and statuses == ['unavailable'] * 3 + ['backoff']
    assert not pundit_watch.caption_backoff(store.db, NOW + timedelta(days=1, minutes=5))


def test_feed_urls_are_pinned_to_platform_hosts():
    evil = RSS.replace('https://www.youtube.com/shorts/new1', 'javascript:alert(1)')
    item = pundit_watch.list_youtube(YOUTUBE, lambda url: evil)[0]
    assert item['url'] == 'https://www.youtube.com/watch?v=new1'


def test_concurrent_runs_claim_each_item_once(store, monkeypatch):
    """Both runs pass the pre-filter before either claims; only one may reserve and call the model."""
    pundit_watch.poll(store, NOW, sources=[YOUTUBE], fetch=lambda url: RSS, run=Fake(), seed=False, extract=False)
    barrier, original = threading.Barrier(2, timeout=5), pundit_watch.pending

    def pending(*args, **kwargs):
        rows = original(*args, **kwargs)
        barrier.wait()
        return rows
    monkeypatch.setattr(pundit_watch, 'pending', pending)
    fake, results = Fake(delay=0.2), []

    def run():
        local = SQLiteStore()
        try:
            results.append(pundit_watch.poll(local, NOW, sources=[YOUTUBE], fetch=lambda url: RSS, run=fake, seed=False))
        finally:
            local.close()
    threads = [threading.Thread(target=run) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert len(fake.model_calls()) == 1 and fake.budgets() == ['0.25']
    assert sorted(len(r['extracted']) for r in results) == [0, 1]
    assert pundit_watch.item_spent(store.db, 'youtube:new1') == pytest.approx(0.04)


def test_claim_checks_both_caps_inside_one_transaction(store):
    poll(store, Fake(), extract=False)
    other = SQLiteStore()
    try:
        assert pundit_watch.claim(store.db, 'tiktok:771', NOW, item_budget=0.25, daily_budget=0.30) == 0.25
        assert pundit_watch.claim(other.db, 'tiktok:771', NOW, item_budget=0.25, daily_budget=0.30) == 0.0  # In flight.
        assert pundit_watch.claim(other.db, 'youtube:new1', NOW, item_budget=0.25, daily_budget=0.30) is None  # Daily cap.
    finally:
        other.close()


def test_terminal_media_failures_alert_even_when_listing_is_healthy(store, tmp_path, monkeypatch):
    monkeypatch.setattr(Path, 'home', classmethod(lambda cls: tmp_path))
    monkeypatch.setattr(pundits, 'load_sources', lambda path=None: [TIKTOK])
    agents = tmp_path / 'Library/LaunchAgents'
    agents.mkdir(parents=True)
    (agents / 'local.fantasy-lab-pundit-watch.plist').touch()
    fake = Fake(download_ok=False)
    first = pundit_watch.poll(store, NOW, sources=[TIKTOK], run=fake, seed=False)
    assert [r['status'] for r in first['extracted']] == ['media_error'] and first['spent_today'] == 0.0
    row, = pundits.coverage(store.db, NOW, sources=[TIKTOK])
    assert row['consecutive_misses'] == 0 and not row['alert']  # Still retriable.
    pundit_watch.poll(store, NOW + timedelta(minutes=30), sources=[TIKTOK], run=fake, seed=False)
    row, = pundits.coverage(store.db, NOW + timedelta(minutes=30), sources=[TIKTOK])
    assert row['consecutive_misses'] == 0 and row['extraction_failures'] == 1 and row['alert']
    assert row['extraction_error'] == 'media_error: yt-dlp-exit-1' and not fake.model_calls()
    failure = watchdog.check_expectations(store, now=NOW + timedelta(minutes=40), root=tmp_path)['pundit-coverage']
    assert 'small-guy-tiktok extraction failed for 1 item(s)' in failure['message']
    store.db.execute("INSERT INTO pundit_items VALUES('tiktok:772','small-guy-tiktok','Small Guy',?,?,'{}')",
                     (NOW.isoformat(), NOW.isoformat()))
    store.db.commit()
    pundit_watch.record_attempt(store.db, 'tiktok:772', NOW + timedelta(hours=1), 'reserved', 0.25, {})
    pundit_watch.record_attempt(store.db, 'tiktok:772', NOW + timedelta(hours=1), 'done', -0.2, {})
    row, = pundits.coverage(store.db, NOW + timedelta(hours=1), sources=[TIKTOK])
    assert row['extraction_failures'] == 0 and not row['alert']  # A later success clears it.


def test_youtube_falls_back_to_ytdlp_when_rss_404s():
    import urllib.error
    def gone(url):
        raise urllib.error.HTTPError(url, 404, 'Not Found', {}, None)
    calls = []
    def run(cmd, **kwargs):
        calls.append(cmd)
        return SimpleNamespace(returncode=0, stderr='', stdout=json.dumps({'entries': [
            {'id': 'v1', 'title': 'Waiver Wire', 'description': 'adds', 'timestamp': (NOW - timedelta(hours=1)).timestamp()},
            {'id': 'v0', 'title': 'No time'}]}))
    items = pundit_watch.list_youtube(YOUTUBE, gone, run)
    assert [i['item_key'] for i in items] == ['youtube:v1'] and items[0]['url'] == 'https://www.youtube.com/watch?v=v1'
    assert '--no-cookies' in calls[0] and calls[0][-1] == 'https://www.youtube.com/channel/UC1/videos'


@pytest.mark.parametrize('captions', [True, False])
def test_caption_first_tiktok_sources_skip_frames_only_when_captions_exist(store, captions):
    fake = Fake(captions=captions)
    talk = {**TIKTOK, 'id': 'hoop-snacks-tiktok', 'creator': 'Hoop Snacks', 'frames': 'fallback'}
    result = pundit_watch.poll(store, NOW, sources=[talk], run=fake, seed=False)
    assert [r['status'] for r in result['extracted']] == ['done']
    (cmd, kwargs), = fake.model_calls()
    content = json.loads(kwargs['input'])['message']['content']
    downloads = [c for c, _ in fake.calls if Path(c[0]).name == 'yt-dlp' and '--flat-playlist' not in c]
    assert '--skip-download' in downloads[0] and len(downloads) == (1 if captions else 2)
    assert any(block['type'] == 'image' for block in content) is not captions
    assert any(Path(c[0]).name == 'ffmpeg' for c, _ in fake.calls) is not captions
    context = json.loads(content[-1]['text'].split('\n\n', 1)[1])
    assert context['caption_status'] == 'ok' and '[0:12] ann able stream' in context['captions']
    assert pundits.takes(store.db)[0]['creator'] == 'Hoop Snacks'


def test_hoop_snacks_is_its_own_viewpoint_without_comment_replies():
    from courtside import pundit_comments
    hoop, = [s for s in pundits.DEFAULT_SOURCES if s['creator'] == 'Hoop Snacks']
    assert hoop['platform'] == 'tiktok' and hoop['frames'] == 'fallback'
    assert not pundit_comments.enabled(hoop)


def test_fantasy_snob_is_caption_first_scored_only_and_without_comment_replies():
    from courtside import pundit_comments
    snob, = [s for s in pundits.DEFAULT_SOURCES if s['creator'] == 'The Fantasy Snob']
    assert snob['platform'] == 'tiktok' and snob['url'].endswith('/@thefantasysnob')
    assert snob['frames'] == 'fallback' and snob['listed'] is False
    assert not pundit_comments.enabled(snob)


class ClientBlocked(Fake):
    def __call__(self, cmd, **kwargs):
        if Path(cmd[0]).name == 'claude':
            self.calls.append((cmd, kwargs))
            return SimpleNamespace(returncode=0, stderr='', stdout=json.dumps({
                'type':'result','subtype':'success','is_error':False,'total_cost_usd':0.0,
                'result':"You've hit your limit; resets tomorrow"})+'\n')
        if Path(cmd[0]).name == 'codex':
            self.calls.append((cmd, kwargs))
            raise FileNotFoundError('fixture Codex unavailable')
        return super().__call__(cmd, **kwargs)


def test_zero_cost_provider_block_defers_queue_without_spending_model_retries(store):
    fake = ClientBlocked()
    result = poll(store, fake)
    assert len(fake.model_calls()) == 1
    assert result['extracted'][0]['status'] == 'client_unavailable'
    assert result['extracted'][0]['error'] == 'FileNotFoundError'
    assert result['model_retry_after'] == (NOW+timedelta(minutes=30)).isoformat()
    assert pundits.spent(store.db,NOW.astimezone(pundits.PACIFIC).date()) == 0
    assert poll(store,fake)['extracted'] == [] and len(fake.model_calls()) == 1
    key=result['extracted'][0]['item']
    assert pundit_watch.claim(store.db,key,NOW+timedelta(minutes=5)) == 0
    row=next(r for r in pundits.coverage(store.db,NOW,sources=[TIKTOK,YOUTUBE]) if r['source']=='small-guy-tiktok')
    assert row['alert'] and row['extraction_error']=='client_unavailable: FileNotFoundError'
    successful=Fake()
    after=pundit_watch.poll(store,NOW+timedelta(minutes=30),sources=[TIKTOK,YOUTUBE],fetch=lambda url:RSS,run=successful,seed=False)
    assert all(r['status']=='done' for r in after['extracted']) and len(successful.model_calls()) == 2


def test_legacy_success_without_output_recovers_without_erasing_history(store):
    poll(store,Fake(),extract=False)
    for minute in (60,30):
        at=NOW-timedelta(minutes=minute)
        pundit_watch.record_attempt(store.db,'youtube:new1',at,'reserved',.25,{})
        pundit_watch.record_attempt(store.db,'youtube:new1',at,'model_error',-.25,{'cost_usd':0.,'error':'success'})
    pending=pundit_watch.pending(store.db,NOW,sources=[YOUTUBE])
    assert any(p['item_key']=='youtube:new1' for p in pending)
    assert pundit_watch.claim(store.db,'youtube:new1',NOW) == .25
    assert store.db.execute("select count(*) from pundit_attempts where status='model_error'").fetchone()[0]==2


def test_missing_structured_output_has_an_honest_error_and_paid_failures_still_count(store):
    def run(cmd,**kwargs):
        return SimpleNamespace(returncode=0,stderr='',stdout=json.dumps({'type':'result','subtype':'success',
                'is_error':False,'total_cost_usd':.04,'result':'No schema object'})+'\n')
    output,cost,status=pundit_watch.run_model({'type':'user'},run=run)
    assert output is None and cost == .04 and status == 'missing-structured-output'
    assert pundit_watch.attempt_count(['reserved','model_error','reserved','model_error'])==2
    assert pundit_watch.attempt_count(['reserved','client_unavailable','reserved','model_error'])==1


class SolFallback(ClientBlocked):
    def __call__(self,cmd,**kwargs):
        if Path(cmd[0]).name=='codex':
            self.calls.append((cmd,kwargs))
            events=[{'type':'item.completed','item':{'type':'agent_message','text':json.dumps(self.output)}},
                    {'type':'turn.completed','usage':{'input_tokens':100,'output_tokens':50}}]
            return SimpleNamespace(returncode=0,stderr='',stdout='\n'.join(json.dumps(x) for x in events))
        return super().__call__(cmd,**kwargs)


def test_claude_quota_falls_back_to_sol_and_reserves_the_whole_allowance(store):
    fake=SolFallback()
    result=pundit_watch.poll(store,NOW,sources=[TIKTOK],run=fake,seed=False)
    assert result['extracted'][0]['status']=='done'
    assert result['spent_today']==.25
    assert len(fake.model_calls())==1
    codex=[(c,k) for c,k in fake.calls if Path(c[0]).name=='codex']
    assert len(codex)==1
    cmd,kw=codex[0]
    assert cmd[cmd.index('-m')+1]=='gpt-6.1-sol'
    assert '--ignore-user-config' in cmd and '--ignore-rules' in cmd and '--ephemeral' in cmd
    assert 'shell_tool' in cmd and 'web_search="disabled"' in cmd and 'forced_login_method="chatgpt"' in cmd
    assert '--image' in cmd and cmd[cmd.index('-s')+1]=='read-only'
    row=json.loads(store.db.execute("select payload from pundit_attempts where status='done'").fetchone()[0])
    assert row['provider']=='codex' and row['model']=='gpt-6.1-sol'
    assert row['cost_usd'] is None and row['accounted_cost_usd']==.25 and row['usage']['output_tokens']==50
    assert pundits.takes(store.db)[0]['model']=='gpt-6.1-sol'


def test_codex_schema_is_strict_without_changing_the_claude_schema():
    fixed=pundit_watch.strict_schema(pundit_watch.SCHEMA)
    take=fixed['properties']['takes']['items']
    assert set(take['required'])==set(take['properties'])
    assert take['properties']['name_inferred']['type']==['boolean','null']
    assert pundit_watch.SCHEMA['properties']['takes']['items']['properties']['name_inferred']['type']=='boolean'


def test_error_flag_with_success_subtype_and_zero_cost_also_falls_back(store):
    class OddQuota(SolFallback):
        def __call__(self,cmd,**kwargs):
            if Path(cmd[0]).name=='claude':
                self.calls.append((cmd,kwargs))
                return SimpleNamespace(returncode=0,stderr='',stdout=json.dumps({'type':'result',
                    'subtype':'success','is_error':True,'total_cost_usd':0.})+'\n')
            return super().__call__(cmd,**kwargs)
    fake=OddQuota()
    result=pundit_watch.poll(store,NOW,sources=[TIKTOK],run=fake,seed=False)
    assert result['extracted'][0]['status']=='done'
    assert any(Path(c[0]).name=='codex' for c,_ in fake.calls)
