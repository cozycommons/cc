import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


SCRIPT_PATH = Path(__file__).resolve().with_name('cozy-tester.py')
SPEC = importlib.util.spec_from_file_location('cozy_tester', SCRIPT_PATH)
cozy_tester = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cozy_tester)


class CozyTesterKeyResolutionTests(unittest.TestCase):
    def test_key_env_reads_valid_cct_key(self):
        with patch.dict(os.environ, {'COZYCOMMONS_TESTER_KEY': 'cct_example_secret_123456'}, clear=True):
            key = cozy_tester._resolve_key(
                key_file=Path('/nonexistent/tester.key'),
                key_env='COZYCOMMONS_TESTER_KEY',
                explicit_key_file=False,
                has_account=False,
            )
        self.assertEqual(key, 'cct_example_secret_123456')

    def test_key_env_rejects_missing_or_invalid_value(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(SystemExit):
                cozy_tester._resolve_key(
                    key_file=Path('/nonexistent/tester.key'),
                    key_env='COZYCOMMONS_TESTER_KEY',
                    explicit_key_file=False,
                    has_account=False,
                )
        with patch.dict(os.environ, {'COZYCOMMONS_TESTER_KEY': 'not-a-tester-key'}, clear=True):
            with self.assertRaises(SystemExit) as ctx:
                cozy_tester._resolve_key(
                    key_file=Path('/nonexistent/tester.key'),
                    key_env='COZYCOMMONS_TESTER_KEY',
                    explicit_key_file=False,
                    has_account=False,
                )
            self.assertNotIn('not-a-tester-key', str(ctx.exception))

    def test_falls_back_to_default_env_when_default_file_absent(self):
        with patch.dict(os.environ, {'COZYCOMMONS_TESTER_KEY': 'cct_fallback_123456'}, clear=True):
            key = cozy_tester._resolve_key(
                key_file=Path('/nonexistent/tester.key'),
                key_env=None,
                explicit_key_file=False,
                has_account=False,
            )
        self.assertEqual(key, 'cct_fallback_123456')

    def test_prefers_existing_file_over_default_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'tester.key'
            path.write_text('cct_from_file_123456\n', encoding='utf-8')
            path.chmod(0o600)
            with patch.dict(os.environ, {'COZYCOMMONS_TESTER_KEY': 'cct_from_env_123456'}, clear=True):
                key = cozy_tester._resolve_key(
                    key_file=path,
                    key_env=None,
                    explicit_key_file=False,
                    has_account=False,
                )
        self.assertEqual(key, 'cct_from_file_123456')

    def test_named_account_does_not_fall_back_to_default_env(self):
        with patch.dict(os.environ, {'COZYCOMMONS_TESTER_KEY': 'cct_from_env_123456'}, clear=True):
            with self.assertRaises(SystemExit):
                cozy_tester._resolve_key(
                    key_file=Path('/nonexistent/player-1.key'),
                    key_env=None,
                    explicit_key_file=False,
                    has_account=True,
                )


class CozyTesterPoolAndWindowsTests(unittest.TestCase):
    def test_persona_roster_has_at_least_20_unique_names(self):
        self.assertGreaterEqual(len(cozy_tester.FUN_PERSONA_NAMES), 20)
        self.assertEqual(len({n.casefold() for n in cozy_tester.FUN_PERSONA_NAMES}), len(cozy_tester.FUN_PERSONA_NAMES))

    def test_connect_pool_saves_key_and_never_prints_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool_file = Path(tmp) / 'tester-pool.key'
            calls = []

            def fake_post(api_url, path, payload, key=None):
                calls.append((path, payload))
                if path == '/account/test-accounts/connect':
                    return {
                        'code': 'ABCD-2345', 'secret': 'ccp_secret', 'approve_url': 'https://cozycommons.dev/admin',
                        'expires_in_seconds': 60, 'poll_seconds': 0,
                    }
                if path == '/account/test-accounts/connect/poll':
                    return {'status': 'connected', 'pool': True, 'name': 'Air', 'pool_key': 'cctp_super_secret_pool_key_123'}
                raise AssertionError(path)

            stdout = io.StringIO()
            with (
                patch.object(cozy_tester, 'DEFAULT_POOL_KEY_FILE', pool_file),
                patch.object(cozy_tester, '_post', side_effect=fake_post),
                patch.object(cozy_tester.time, 'sleep'),
                patch('sys.stdout', stdout),
            ):
                rc = cozy_tester.main(['connect', '--pool', '--name', 'Air'])
            self.assertEqual(rc, 0)
            self.assertEqual(calls[0], ('/account/test-accounts/connect', {'name': 'Air', 'pool': True}))
            self.assertEqual(pool_file.read_text(encoding='utf-8').strip(), 'cctp_super_secret_pool_key_123')
            self.assertNotIn('cctp_super_secret_pool_key_123', stdout.getvalue())

    def test_connect_count_picks_fun_personas(self):
        with tempfile.TemporaryDirectory() as tmp:
            accounts_dir = Path(tmp) / 'testers'
            seen = []

            def fake_post(api_url, path, payload, key=None):
                seen.append((path, payload))
                if path == '/account/test-accounts/connect':
                    return {
                        'code': 'ABCD-2345', 'secret': 'ccp_secret', 'approve_url': 'https://cozycommons.dev/admin',
                        'expires_in_seconds': 60, 'poll_seconds': 0,
                    }
                return {
                    'status': 'connected',
                    'accounts': [{'label': name, 'agent_key': f'cct_key_{i}_123456789012'} for i, name in enumerate(cozy_tester.FUN_PERSONA_NAMES[:3])],
                }

            with (
                patch.object(cozy_tester, 'ACCOUNTS_DIR', accounts_dir),
                patch.object(cozy_tester, '_post', side_effect=fake_post),
                patch.object(cozy_tester.time, 'sleep'),
                patch('sys.stdout', io.StringIO()),
            ):
                rc = cozy_tester.main(['connect', '--count', '3', '--name', 'Air'])
            self.assertEqual(rc, 0)
            self.assertEqual(seen[0][1]['accounts'], list(cozy_tester.FUN_PERSONA_NAMES[:3]))

    def test_account_signin_auto_uses_pool_key_when_no_per_account_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool_file = Path(tmp) / 'tester-pool.key'
            pool_file.write_text('cctp_pool_secret_1234567890\n', encoding='utf-8')
            pool_file.chmod(0o600)
            calls = []

            def fake_request(api_url, method, path, payload=None, key=None):
                calls.append((method, path, payload, key))
                return {
                    'access_token': 'tok-1', 'expires_in': 3600, 'token_type': 'bearer',
                    'test_user_id': 'u-1', 'label': 'Crispy Mango', 'created': True,
                }

            stdout = io.StringIO()
            with (
                patch.object(cozy_tester, 'ACCOUNTS_DIR', Path(tmp) / 'testers'),
                patch.object(cozy_tester, 'DEFAULT_POOL_KEY_FILE', pool_file),
                patch.object(cozy_tester, '_request', side_effect=fake_request),
                patch('sys.stdout', stdout),
            ):
                rc = cozy_tester.main(['--account', 'Crispy Mango', '--mode', 'token'])
            self.assertEqual(rc, 0)
            self.assertEqual(stdout.getvalue().strip(), 'tok-1')
            self.assertEqual(calls[0][1], '/account/test-accounts/pool/exchange')
            self.assertEqual(calls[0][2]['label'], 'Crispy Mango')
            self.assertEqual(calls[0][3], 'cctp_pool_secret_1234567890')

    def test_roster_outputs_json_array_without_leaking_pool_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool_file = Path(tmp) / 'tester-pool.key'
            pool_file.write_text('cctp_never_leak_me_1234567890\n', encoding='utf-8')
            pool_file.chmod(0o600)

            def fake_request(api_url, method, path, payload=None, key=None):
                label = payload['label']
                return {
                    'access_token': f'tok-{label}', 'expires_in': 3600, 'token_type': 'bearer',
                    'test_user_id': f'u-{label}', 'label': label, 'created': True,
                }

            stdout = io.StringIO()
            with (
                patch.object(cozy_tester, 'DEFAULT_POOL_KEY_FILE', pool_file),
                patch.object(cozy_tester, '_request', side_effect=fake_request),
                patch('sys.stdout', stdout),
            ):
                rc = cozy_tester.main(['--roster', '3', '--mode', 'token'])
            self.assertEqual(rc, 0)
            raw = stdout.getvalue()
            self.assertNotIn('cctp_', raw)
            parsed = json.loads(raw)
            self.assertEqual([item['label'] for item in parsed], list(cozy_tester.FUN_PERSONA_NAMES[:3]))

    def test_pool_list_and_delete(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool_file = Path(tmp) / 'tester-pool.key'
            pool_file.write_text('cctp_pool_secret_1234567890\n', encoding='utf-8')
            pool_file.chmod(0o600)
            calls = []

            def fake_request(api_url, method, path, payload=None, key=None):
                calls.append((method, path, key))
                if method == 'GET':
                    return {'test_accounts': [{'id': 'acc-1', 'label': 'Crispy Mango', 'test_user_id': 'u-1'}]}
                return None

            stdout = io.StringIO()
            with (
                patch.object(cozy_tester, 'DEFAULT_POOL_KEY_FILE', pool_file),
                patch.object(cozy_tester, '_request', side_effect=fake_request),
                patch('sys.stdout', stdout),
            ):
                self.assertEqual(cozy_tester.main(['pool', 'list']), 0)
                self.assertEqual(cozy_tester.main(['pool', 'delete', 'acc-1']), 0)
            self.assertIn('Crispy Mango', stdout.getvalue())
            self.assertEqual(calls[0][:2], ('GET', '/account/test-accounts/pool/accounts'))
            self.assertEqual(calls[1][:2], ('DELETE', '/account/test-accounts/pool/accounts/acc-1'))

    def test_windows_suppresses_chmod_warning_and_guards_fchmod(self):
        with tempfile.TemporaryDirectory() as tmp:
            key_file = Path(tmp) / 'tester.key'
            key_file.write_text('cct_windows_key_123456\n', encoding='utf-8')
            key_file.chmod(0o666)
            stderr = io.StringIO()
            with patch.object(cozy_tester.os, 'name', 'nt'), patch('sys.stderr', stderr):
                self.assertEqual(cozy_tester._read_key(key_file), 'cct_windows_key_123456')
            self.assertEqual(stderr.getvalue(), '')

            out_file = Path(tmp) / 'out.txt'
            real_hasattr = hasattr

            def fake_hasattr(obj, name):
                if obj is cozy_tester.os and name == 'fchmod':
                    return False
                return real_hasattr(obj, name)

            with patch('builtins.hasattr', side_effect=fake_hasattr):
                cozy_tester._write_output(out_file, 'hello-token')
                cozy_tester._save_private(Path(tmp) / 'saved.key', 'cctp_saved_1234567890')
            self.assertEqual(out_file.read_text(encoding='utf-8').strip(), 'hello-token')
            self.assertEqual((Path(tmp) / 'saved.key').read_text(encoding='utf-8').strip(), 'cctp_saved_1234567890')


if __name__ == '__main__':
    unittest.main()
