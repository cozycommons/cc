import contextlib
import hashlib
import http.client
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch


spec = importlib.util.spec_from_file_location("wait_apps_manifest", Path(__file__).with_name("wait-apps-manifest.py"))
wait = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wait)

EXPECTED = "a" * 64
MATCH = {"ok": True, "manifest_sha256": EXPECTED}


class WaitForManifestTests(unittest.TestCase):
    def setUp(self):
        self.elapsed = 0.0
        self.stdout = io.StringIO()
        self.stderr = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.stdout))
        self.enterContext(contextlib.redirect_stderr(self.stderr))
        self.enterContext(patch.object(wait.time, "monotonic", lambda: self.elapsed))
        self.sleep = self.enterContext(patch.object(wait.time, "sleep", side_effect=self.advance))

    def advance(self, seconds):
        self.elapsed += seconds

    def test_matching_digest_succeeds_on_first_poll(self):
        fetch = Mock(return_value=MATCH)
        self.assertEqual(wait.wait_for_manifest(EXPECTED, 10, 2, 5, fetch), 0)
        fetch.assert_called_once_with(5)
        self.sleep.assert_not_called()

    def test_retries_http_network_and_stale_responses(self):
        fetch = Mock(side_effect=[
            http.client.HTTPException("HTTP 503"),
            ConnectionResetError(),
            RecursionError("maximum recursion depth exceeded"),
            {"ok": True, "manifest_sha256": "stale"},
            MATCH,
        ])
        self.assertEqual(wait.wait_for_manifest(EXPECTED, 12, 2, 5, fetch), 0)
        self.assertEqual(fetch.call_count, 5)
        self.assertEqual(self.elapsed, 8)
        self.assertIn("HTTP 503", self.stdout.getvalue())
        self.assertIn("RecursionError", self.stdout.getvalue())

    def test_unready_payload_times_out(self):
        for payload in (
            {"ok": True, "manifest_sha256": "stale"},
            {"ok": True},
            {**MATCH, "ok": False},
            {**MATCH, "ok": 1},
        ):
            with self.subTest(payload=payload):
                self.elapsed = 0
                self.stderr.truncate(0)
                self.stderr.seek(0)
                fetch = Mock(return_value=payload)
                self.assertEqual(wait.wait_for_manifest(EXPECTED, 5, 2, 3, fetch), 1)
                self.assertEqual(self.elapsed, 5)
                self.assertEqual([call.args for call in fetch.call_args_list], [(3,), (3,), (1,)])
                self.assertIn("Timed out after 5s", self.stderr.getvalue())

    def test_cli_hashes_exact_file_bytes(self):
        raw_bytes = b'{ "apps": [] }\r\n'
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "apps.json"
            path.write_bytes(raw_bytes)
            with patch.object(wait, "wait_for_manifest", return_value=0) as poll:
                self.assertEqual(wait.main(["--manifest", str(path)]), 0)
            poll.assert_called_once_with(hashlib.sha256(raw_bytes).hexdigest(), 480, 5, 5)

    def test_fetch_uses_fixed_https_endpoint_and_rejects_redirects(self):
        with patch.object(wait.http.client, "HTTPSConnection") as https:
            connection = https.return_value
            response = connection.getresponse.return_value.__enter__.return_value
            response.status = 302
            response.getheader.return_value = "https://other.example/health"
            with self.assertRaisesRegex(http.client.HTTPException, "HTTP 302"):
                wait.fetch_health(3)

        https.assert_called_once_with("apps.cozycommons.dev", timeout=3)
        connection.request.assert_called_once_with(
            "GET", "/health", headers={"Accept": "application/json", "Cache-Control": "no-cache"},
        )
        connection.close.assert_called_once()

    def test_fetch_rejects_oversized_response_before_parsing(self):
        with patch.object(wait.http.client, "HTTPSConnection") as https:
            response = https.return_value.getresponse.return_value.__enter__.return_value
            response.status = 200
            response.read.return_value = (b'{"ok":true,"manifest_sha256":"' + EXPECTED.encode() + b'"}' + b" " * 4096)[:4097]
            with self.assertRaisesRegex(http.client.HTTPException, "response too large"):
                wait.fetch_health(3)
        response.read.assert_called_once_with(4097)


if __name__ == "__main__":
    unittest.main()
