import importlib.util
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


if __name__ == '__main__':
    unittest.main()
