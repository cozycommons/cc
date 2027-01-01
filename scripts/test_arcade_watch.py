import importlib.util
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().with_name('arcade-watch.py')
SPEC = importlib.util.spec_from_file_location('arcade_watch', SCRIPT)
watch = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(watch)
OLD, NEW = 'a1b2c3d4' * 5, 'e5f60718' * 5


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        server = self.server
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        server.requests.append((self.path, self.headers.get('Authorization'), body))
        entry = server.routes.get(self.path, (404, 'text/plain', b'private-error'))
        status, mime, data = entry[:3]
        extra = entry[3] if len(entry) > 3 else {}
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', mime)
        for name, value in extra.items():
            self.send_header(name, value)
        if status == 307:
            self.send_header('Location', data.decode())
        self.end_headers()
        self.wfile.write(data)

    do_POST = do_GET


class WatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(('127.0.0.1', 0), Handler)
        cls.base = f'http://127.0.0.1:{cls.server.server_port}'
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.topic = self.root / 'arcade-watch.topic'
        self.topic.write_text('local-only')
        self.topic.chmod(0o600)
        self.state = self.root / 'state.json'
        config = patch.multiple(watch, SITE=self.base, API=self.base, INGEST=self.base, PLAYER=self.base,
                                ONLINE=self.base + '/online', NTFY=self.base + '/ntfy', COMPARE=self.base + '/compare/',
                                STATE=self.state, CONFIG=self.root)
        config.start()
        self.addCleanup(config.stop)
        self.server.requests = []
        self.routes = self.server.routes = {
            '/arcade/kids': (200, 'text/html', b'<script type="module" src="/assets/index-first.js"></script>'),
            '/assets/index-first.js': (200, 'application/javascript', b'import("./KidsArcade-abc_123.js")'),
            '/assets/KidsArcade-abc_123.js': (200, 'text/javascript', b'run()'),
            '/online': (204, 'text/plain', b''),
            '/ready': self.json({'status': 'ready'}),
            '/v1/health': self.json({'ok': True}),
            '/ntfy': self.json({'event': 'message', 'topic': 'local-only'}),
            '/health': self.json({'git_sha': OLD, 'uptime_seconds': 86400}),
            '/': self.page(OLD),
        }

    def page(self, sha):
        return 200, 'text/html', f'<!doctype html><meta name="cozy-build" content="{sha}">'.encode()

    def compare(self, old, new, files=(), status='ahead', at='2027-01-15T07:00:00Z', before=()):
        self.routes[f'/compare/{old}...{new}'] = self.json({
            'status': status, 'files': [dict(filename=name) for name in files], 'commits': [
                {'sha': sha, 'parents': parents, 'commit': {'committer': {'date': date}}} for sha, parents, date in [*before, (new, [1, 2], at)]],
        })

    def json(self, obj):
        return 200, 'application/json', obj

    def sample(self, minute, dry=False):
        with patch.object(watch.time, 'time', return_value=1800000000 + minute * 60):
            result = watch.watch(dry)
        output = json.dumps(result) + (self.state.read_text() if self.state.exists() else '')
        for secret in ('private-', 'local-only', 'cct_', '/arcade/w/'):
            self.assertNotIn(secret, output)
        return result

    def notices(self):
        messages = [json.loads(body) for path, _, body in self.server.requests if path == '/ntfy']
        for message in messages:
            self.assertEqual(message['topic'], 'local-only')
        return [message['message'] for message in messages]

    def test_launch_rotation_redirects_and_asset_failures(self):
        (self.root / 'tester.key').write_text('cct_private-key')
        (self.root / 'tester.key').chmod(0o600)
        games = [dict(id=i, kind='web_bundle', group='Kids', thumb_url='/cover') for i in ('a', 'b')]
        self.routes.update({
            '/account/test-accounts/exchange': self.json({'access_token': 'private-token'}),
            '/arcade/package': self.json({'games': games, 'version': '1'}),
            '/arcade/sessions': self.json({'launch_url': self.base + '/arcade/w/private-ticket/'}),
            '/arcade/w/private-ticket/': (200, 'text/html', b'<script src="game.js"></script>'
                                         b'<link rel="modulepreload" href="/engine.js">'
                                         b'<link rel="stylesheet" href="/style">'
                                         b'<script src="https://example.invalid/x"></script>'),
            '/arcade/w/private-ticket/game.js': (307, 'text/plain', b'/shared'),
            '/engine.js': (200, 'text/javascript', b'export {}'),
            '/shared': (200, 'text/javascript', b'run()'),
            '/style': (200, 'text/css', b'body{}'),
            '/cover': (200, 'image/png', b'image'),
        })
        game = self.sample(0)['checks']['game']
        self.assertEqual(game['status'], 'ok')
        self.assertTrue({'script', 'style', 'cover', 'document'} <= game['ms'].keys())
        self.assertEqual([(path, key) for path, key, _ in self.server.requests if key], [
            ('/account/test-accounts/exchange', 'Bearer cct_private-key'),
            ('/arcade/package', 'Bearer private-token'), ('/arcade/sessions', 'Bearer private-token')])
        for minute, path, response, stage in [
            (5, '/shared', (200, 'text/html', b'fallback'), 'script'),
            (10, '/style', (200, 'text/css', b''), 'style'),
            (15, '/cover', (500, 'image/png', b'private-error'), 'cover'),
            (20, '/shared', (307, 'text/plain', b'https://example.invalid/x'), 'script'),
            (25, '/engine.js', (503, 'text/plain', b'busy'), 'script'),
        ]:
            with patch.dict(self.routes, {path: response}):
                self.assertEqual(self.sample(minute)['checks']['game']['stage'], stage)
        choices = [json.loads(body)['game'] for p, _, body in self.server.requests if p == '/arcade/sessions']
        self.assertEqual(choices, ['a', 'b', 'b', 'b', 'b', 'b'])

    def test_shelf_rollout_checks_the_advertised_files_without_credentials(self):
        self.assertEqual(self.sample(0)['checks']['shelf']['status'], 'ok')
        del self.routes['/assets/index-first.js']
        self.assertEqual(self.sample(5)['checks']['shelf']['stage'], 'entry')
        self.assertIn('shelf entry HTTP 404', self.sample(10)['message'])
        self.routes['/assets/index-first.js'] = (200, 'text/javascript', b'["assets/KidsArcade-new.js"]')
        self.assertEqual(self.sample(15)['checks']['shelf']['stage'], 'kids bundle')
        self.routes['/assets/KidsArcade-new.js'] = (200, 'text/html', b'fallback')
        self.assertEqual(self.sample(20)['checks']['shelf']['error'], 'wrong content type')
        self.routes['/assets/KidsArcade-new.js'] = (200, 'text/javascript', b'run()')
        self.assertIn('recovered', self.sample(25)['message'])
        self.assertFalse(any(auth for _, auth, _ in self.server.requests))

    def test_shelf_checks_shared_assets_before_the_kids_bundle(self):
        self.routes['/arcade/kids'] = (200, 'text/html', b'<script src="/assets/index-first.js"></script>'
                                       b'<script defer src="/assets/boot.js"></script>'
                                       b'<link rel="modulepreload" href="/assets/react-vendor.js">'
                                       b'<link rel="stylesheet" href="/assets/app.css">')
        for name, kind, mime in [('boot.js', 'script', 'text/javascript'),
                                 ('react-vendor.js', 'script', 'text/javascript'),
                                 ('app.css', 'style', 'text/css')]:
            shelf = self.sample(0, dry=True)['checks']['shelf']
            self.assertEqual((shelf['stage'], shelf['error']), (kind, 'HTTP 404'))
            self.routes['/assets/' + name] = (200, mime, b'content')
        self.assertEqual(self.sample(0, dry=True)['checks']['shelf']['status'], 'ok')

    def test_shelf_checks_lazy_styles_and_sign_in_when_listed(self):
        self.routes['/assets/index-first.js'] = (200, 'text/javascript', b'["assets/KidsArcade-abc_123.js",'
                                                 b'"assets/KidsArcade-style.css","assets/LazySupabaseProvider-first.js",'
                                                 b'"assets/LazySupabaseProvider-first.js","assets/Unrelated-other.js"]')
        self.assertEqual(self.sample(0, dry=True)['checks']['shelf']['stage'], 'kids style')
        self.routes['/assets/KidsArcade-style.css'] = (200, 'text/css', b'body{}')
        self.assertEqual(self.sample(0, dry=True)['checks']['shelf']['stage'], 'sign-in module')
        self.routes['/assets/LazySupabaseProvider-first.js'] = (200, 'text/javascript', b'run()')
        self.server.requests.clear()
        self.assertEqual(self.sample(0, dry=True)['checks']['shelf']['status'], 'ok')
        self.assertEqual(sum('LazySupabaseProvider' in path for path, _, _ in self.server.requests), 1)

    def test_shelf_requires_a_local_entry_and_a_bundle_reference(self):
        self.routes['/assets/index-first.js'] = (200, 'text/javascript', b'run()')
        self.assertEqual(self.sample(0, dry=True)['checks']['shelf']['error'], 'missing Kids bundle reference')
        self.routes['/arcade/kids'] = (200, 'text/html', b'<link rel="modulepreload" href="/assets/index-first.js">'
                                        b'<script src="https://example.invalid/assets/index-first.js"></script>')
        self.assertEqual(self.sample(5, dry=True)['checks']['shelf']['error'], 'missing shelf entry')

    def test_pager_and_missing_keys(self):
        checks = self.sample(0, dry=True)['checks']
        self.assertFalse(self.state.exists())
        for name in ('pager', 'game'):
            self.assertEqual(checks[name]['status'], 'not covered')
        (self.root / 'perf.key').write_text('private-read')
        page = dict(count=2, told=1, failed_sends=0, closed_at=None, opened_at='2027-01-15T07:00:00Z')
        pager = dict(configured=True, pages=[page])
        self.routes['/v1/pager'] = self.json(pager)
        self.assertEqual(self.sample(0)['status'], 'failed')
        page['launches'] = [{'at': '2027-01-15T08:00:00Z'}]
        self.assertEqual(self.sample(45)['status'], 'ok')
        self.assertEqual(self.sample(46)['status'], 'failed')
        page.update(failed_sends=1)
        self.assertIn('delivery failed', self.sample(51)['message'])
        self.assertIn(('/v1/pager', 'Bearer private-read', b''), self.server.requests)
        (self.root / 'perf.key').unlink()
        self.assertEqual(self.sample(26)['status'], 'unknown')
        (self.root / 'perf.key').write_text('private-read')
        page['closed_at'] = 'closed'
        self.assertIn('recovered', self.sample(31)['message'])
        pager['configured'] = False
        self.assertEqual(self.sample(36)['status'], 'failed')

    def test_failed_pager_relays_only_pending_count_and_photo_code(self):
        (self.root / 'perf.key').write_text('private-read')
        launch = dict(name='private-name', code='CZ-TT6H-CYW2')
        page = dict(count=8, told=2, failed_sends=4, closed_at=None, launches=[launch])
        self.routes['/v1/pager'] = self.json(dict(configured=True, pages=[page]))
        self.assertIsNone(self.sample(0)['message'])
        self.sample(5)
        self.assertEqual(self.notices(), ['Arcade watchdog: pager delivery failed, 6 unreported, latest CZ-TT6H-CYW2'])
        launch['code'] = 'private-data'
        self.assertEqual(self.sample(10)['checks']['pager']['error'], 'delivery failed, 6 unreported')
        self.assertEqual(len(self.notices()), 1)

    def test_delivery_error_alone_triggers_fallback_and_is_scrubbed(self):
        (self.root / 'perf.key').write_text('private-read')
        page = dict(id=8, count=5, told=3, failed_sends=0, closed_at=None, delivery_error='http_429_relay_http_502')
        self.routes['/v1/pager'] = self.json(dict(configured=True, relay_configured=True, pages=[page]))
        first = self.sample(0)
        self.assertEqual(first['notification'], 'sent')
        self.assertTrue(first['checks']['pager']['relay_configured'])
        self.assertEqual(first['checks']['pager']['delivery_error'], 'http_429_relay_http_502')
        page['delivery_error'] = 'http_429_relay_private-topic'
        self.assertEqual(self.sample(5)['checks']['pager']['delivery_error'], 'unknown')
        self.assertEqual(self.notices(), ['Arcade watchdog: pager delivery failed, 2 unreported'])

    def test_delivered_loads_and_closed_pages_never_trigger_a_fallback(self):
        (self.root / 'perf.key').write_text('private-read')
        page = dict(id=1, count=2, told=2, failed_sends=0, closed_at=None, delivery_error=None)
        self.routes['/v1/pager'] = self.json(dict(configured=True, relay_configured=False, pages=[page]))
        self.assertFalse(self.sample(0)['checks']['pager']['relay_configured'])
        page.update(delivery_error='timeout', failed_sends=1)
        self.assertEqual(self.sample(5)['checks']['pager']['delivery_error'], 'timeout')
        self.assertEqual(self.sample(10)['status'], 'ok')
        page.update(told=0, closed_at='closed')
        self.assertIsNone(self.sample(15)['checks']['pager']['delivery_error'])
        self.assertFalse(self.notices())

    def test_missing_primary_topic_and_wrong_watchdog_receipt_do_not_lose_a_batch(self):
        (self.root / 'perf.key').write_text('private-read')
        page = dict(id=1, count=2, told=0, failed_sends=1, closed_at=None, delivery_error='topic_missing')
        self.routes['/v1/pager'] = self.json(dict(configured=False, pages=[page]))
        with patch.dict(self.routes, {'/ntfy': self.json(dict(event='message', topic='wrong'))}):
            self.assertEqual(self.sample(0)['notification'], 'failed')
        self.assertEqual(self.sample(5)['notification'], 'sent')
        self.assertIsNone(self.sample(10)['message'])

    def test_new_failed_batch_bypasses_hourly_reminder_only_until_accepted(self):
        (self.root / 'perf.key').write_text('private-read')
        page = dict(id=1, count=2, told=0, failed_sends=1, closed_at=None)
        self.routes['/v1/pager'] = self.json(dict(configured=True, pages=[page]))
        self.assertIn('2 unreported', self.sample(0, dry=True)['message'])
        self.assertFalse(self.notices())
        with patch.dict(self.routes, {'/ntfy': (502, 'text/plain', b'failed')}):
            self.assertEqual(self.sample(0)['notification'], 'failed')
        self.assertEqual(self.sample(5)['notification'], 'sent')
        self.assertIsNone(self.sample(10)['message'])
        page.update(count=3)
        self.assertIn('3 unreported', self.sample(15)['message'])
        self.assertIsNone(self.sample(20)['message'])
        page.update(id=2)
        self.assertEqual(self.sample(25)['notification'], 'sent')

    def test_offline_sleep_confirmation_repeat_and_recovery(self):
        with patch.dict(self.routes, {'/ready': (503, 'text/plain', b'private-error')}):
            self.sample(0)
            with patch.dict(self.routes, {'/online': (200, 'text/html', b'portal')}):
                self.assertEqual(self.sample(5)['status'], 'unknown')
            self.sample(10)
            self.sample(30)
            previous = self.state.read_bytes()
            self.assertIn('HTTP 503', self.sample(35, dry=True)['message'])
            self.assertEqual(previous, self.state.read_bytes())
            self.assertFalse(self.notices())
            for minute in range(35, 95, 5):
                self.sample(minute)
            self.assertEqual(len(self.notices()), 1)
            self.sample(95)
            self.assertEqual(len(self.notices()), 2)
        self.sample(100)
        self.sample(105)
        self.assertEqual(len(self.notices()), 3)
        self.assertIn('recovered', self.notices()[-1])

    def test_disconnect_during_probe_and_sleep_during_sample(self):
        del self.routes['/ready']
        self.sample(0)
        original = watch.fetch

        def disconnect(url, *args, **kwargs):
            if url.endswith('/ready'):
                self.routes['/online'] = (503, 'text/plain', b'')
            return original(url, *args, **kwargs)

        with patch.object(watch, 'fetch', disconnect):
            self.assertEqual(self.sample(5)['status'], 'unknown')
        self.routes['/online'] = (204, 'text/plain', b'')
        self.sample(10)
        with patch.object(watch.time, 'time', return_value=1800001500):
            self.assertEqual(watch.decide({}, watch.sample(1800000900, 0), 1800000900, 0),
                             ('unknown', None))
        self.assertFalse(self.notices())

    def test_retry_unsent_alert_and_recovery(self):
        self.topic.chmod(0o644)
        with patch.dict(self.routes, {'/v1/health': self.json({'ok': False})}):
            self.sample(0)
            self.assertEqual(self.sample(5)['notification'], 'failed')
            self.assertFalse(self.notices())
            self.topic.chmod(0o600)
            self.assertEqual(self.sample(10)['notification'], 'sent')
        with patch.dict(self.routes, {'/ntfy': (503, 'text/plain', b'private-error')}):
            self.assertEqual(self.sample(15)['notification'], 'failed')
        self.assertIn('recovered', self.sample(20)['message'])

    def test_game_check_covers_pokemon_and_rejects_blocked_frame_ancestors(self):
        (self.root / 'tester.key').write_text('cct_private-key')
        (self.root / 'tester.key').chmod(0o600)
        games = [
            dict(id='pokemon-gen1', kind='web_bundle', group='Handheld Games', thumb_url='/cover'),
            dict(id='halo-ce', kind='web_bundle', group='Xbox Games', thumb_url='/cover'),
        ]
        self.routes.update({
            '/account/test-accounts/exchange': self.json({'access_token': 'private-token'}),
            '/arcade/package': self.json({'games': games, 'version': '1'}),
            '/arcade/sessions': self.json({'launch_url': self.base + '/arcade/w/private-ticket/'}),
            '/arcade/w/private-ticket/': (
                200, 'text/html', b'<script src="play.js"></script>',
                {'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"},
            ),
            '/arcade/w/private-ticket/play.js': (200, 'text/javascript', b'run()'),
            '/cover': (200, 'image/png', b'image'),
        })
        failed = self.sample(0, dry=True)['checks']['game']
        self.assertEqual((failed['status'], failed['stage'], failed['error']),
                         ('failed', 'frame policy', 'frame-ancestors blocks Kids'))
        choices = [json.loads(body)['game'] for p, _, body in self.server.requests if p == '/arcade/sessions']
        self.assertEqual(choices, ['pokemon-gen1'])

        self.routes['/arcade/w/private-ticket/'] = (
            200, 'text/html', b'<script src="play.js"></script>',
            {'Content-Security-Policy': f"default-src 'none'; frame-ancestors {self.base}"},
        )
        self.assertEqual(self.sample(5, dry=True)['checks']['game']['status'], 'ok')

    def drift(self, minute=0):
        return self.sample(minute, dry=True)['checks']['drift']

    def test_drift_is_a_missed_deploy_and_not_just_another_commit(self):
        self.assertEqual(self.drift()['status'], 'ok')
        self.assertFalse([path for path, _, _ in self.server.requests if path.startswith('/compare')])

        # Only the frontend had to be deployed.
        self.routes['/'] = self.page(NEW)
        self.compare(OLD, NEW, ['projects/commons/web/src/arcade/KidsArcade.jsx', 'docs/cozy-arcade.md'])
        self.compare(NEW, OLD, status='behind')
        self.assertEqual(self.drift()['status'], 'ok')

        self.compare(OLD, NEW, ['projects/commons/backend/arcade/game_web/cozy-toy.mjs'])
        failed = self.drift()
        self.assertEqual((failed['status'], failed['error']), ('failed', 'backend missed a deploy (a1b2c3d and e5f6071)'))
        # A build that is still on its way is no failure, however long the old process has been up.
        self.compare(OLD, NEW, ['projects/commons/backend/app.py'], at='2027-01-15T07:45:00Z')
        self.assertEqual(self.drift()['status'], 'ok')
        # It does not hide an older one that never came, however often main moves. A commit within a branch is not on main yet.
        merged, branch = 'c' * 40, 'd' * 40
        self.compare(OLD, NEW, ['projects/commons/backend/app.py'], at='2027-01-15T07:45:00Z',
                     before=[(merged, [1, 2], '2027-01-15T05:00:00Z'), (branch, [1], '2027-01-15T06:00:00Z')])
        self.compare(OLD, merged, ['docs/cozy-arcade.md'])
        self.assertEqual(self.drift()['status'], 'ok')
        self.compare(OLD, merged, ['projects/commons/backend/app.py'])
        self.assertEqual(self.drift()['status'], 'failed')
        self.compare(OLD, NEW, [f'docs/{n}.md' for n in range(300)])
        self.assertEqual(self.drift()['status'], 'failed')

    def test_drift_the_other_way_waits_for_the_new_backend_to_settle(self):
        self.compare(NEW, OLD, status='behind')
        self.compare(OLD, NEW, ['packages/cozy-perf/src/client.mjs'])
        self.routes['/health'] = self.json({'git_sha': NEW, 'uptime_seconds': 1800})
        self.assertEqual(self.drift()['status'], 'ok')
        self.routes['/health'] = self.json({'git_sha': NEW, 'uptime_seconds': 1801})
        self.assertIn('frontend missed a deploy', self.drift()['error'])
        self.sample(5)
        self.assertIn('Arcade watchdog: drift frontend missed a deploy', self.sample(10)['message'])

    def test_drift_needs_both_builds_and_no_answer_from_github_is_no_alarm(self):
        self.routes['/'] = self.page(NEW)
        for answer in [(403, 'text/plain', b'limit'), self.json({'status': 'ahead'}), (200, 'application/json', b'[]'), (200, 'application/json', b'{"cut')]:
            self.routes[f'/compare/{OLD}...{NEW}'] = answer
            drift = self.drift()
            self.assertEqual((drift['status'], drift['compared']), ('ok', False))
        self.routes['/'] = (200, 'text/html', b'<!doctype html>')
        self.assertEqual((self.drift()['stage'], self.drift()['error']), ('frontend build', 'missing'))
        self.routes['/health'] = self.json({'git_sha': None, 'uptime_seconds': 1})
        self.assertEqual(self.drift()['stage'], 'backend build')
        self.routes['/ready'] = (503, 'text/plain', b'')
        self.assertEqual(self.drift()['status'], 'not covered')

    def test_the_paths_of_each_service_are_the_documented_ones(self):
        documented = SCRIPT.parents[1].joinpath('docs/deployment.md').read_text()
        for paths in watch.WATCHED.values():
            for path in paths:
                self.assertIn(path.rstrip('/').split('/')[-1], documented)

    def test_a_game_with_the_loading_screen_must_serve_its_meadow(self):
        (self.root / 'tester.key').write_text('cct_private-key')
        (self.root / 'tester.key').chmod(0o600)
        self.routes.update({
            '/account/test-accounts/exchange': self.json({'access_token': 'private-token'}),
            '/arcade/package': self.json({'games': [dict(id='a', kind='web_bundle', group='Kids', thumb_url='/cover')], 'version': '1'}),
            '/arcade/sessions': self.json({'launch_url': self.base + '/arcade/w/private-ticket/'}),
            '/arcade/w/private-ticket/': (200, 'text/html', b'<script src="cozy-load.js" data-game="a"></script>'),
            '/arcade/w/private-ticket/cozy-load.js': (200, 'text/javascript', b'run()'),
            '/cover': (200, 'image/png', b'image'),
        })
        game = self.sample(0, dry=True)['checks']['game']
        self.assertEqual((game['stage'], game['error']), ('meadow', 'HTTP 404'))
        self.routes['/arcade/w/private-ticket/cozy-toy.mjs'] = (200, 'text/javascript', b'export {}')
        self.assertEqual(self.sample(0, dry=True)['checks']['game']['status'], 'ok')
        del self.routes['/arcade/w/private-ticket/cozy-load.js']
        self.assertEqual(self.sample(0, dry=True)['checks']['game']['stage'], 'script')

    def test_plist(self):
        plist = plistlib.loads(subprocess.check_output([sys.executable, SCRIPT, '--print-launchd']))
        self.assertEqual(plist['StartInterval'], 300)
        self.assertEqual(plist['ProgramArguments'], [sys.executable, str(SCRIPT), '--json'])
