"""Unit tests for the credential-free Cozy Coach thin client."""
from __future__ import annotations

import gzip
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest

CLIENT_DIR = Path(__file__).resolve().parent
if str(CLIENT_DIR) not in sys.path:
    sys.path.insert(0, str(CLIENT_DIR))

import client  # noqa: E402


class CoachClientTests(unittest.TestCase):
    def test_list_local_demos_filters_excluded(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "match-1.vrf").write_bytes(b"vrf1")
            (root / "match-2.vrf").write_bytes(b"vrf22")
            (root / "ignore.txt").write_text("nope", encoding="utf-8")

            all_demos = client.list_local_demos(root)
            self.assertEqual({d["match_id"] for d in all_demos}, {"match-1", "match-2"})

            filtered = client.list_local_demos(root, exclude_match_ids={"match-1"})
            self.assertEqual([d["match_id"] for d in filtered], ["match-2"])

    def test_parse_vrf_with_runner_and_parse_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            vrf = root / "match-abc.vrf"
            vrf.write_bytes(b"fake-vrf")
            fake_cli = root / "ValorantReplayParser.Cli.exe"
            fake_cli.write_bytes(b"exe")

            def fake_runner(cmd, **kwargs):
                out_json = Path(cmd[3])
                out_json.write_text(json.dumps({"map": "bind", "rounds": [1, 2]}), encoding="utf-8")

                class Proc:
                    returncode = 0
                    stdout = ""
                    stderr = ""

                return Proc()

            parsed = client.parse_demo_to_gz(
                vrf,
                out_path=root / "out" / "match-abc.json.gz",
                parser_path=fake_cli,
                runner=fake_runner,
            )
            self.assertEqual(parsed["match_id"], "match-abc")
            self.assertEqual(len(parsed["sha256"]), 64)
            doc = json.loads(gzip.decompress(Path(parsed["output_path"]).read_bytes()).decode("utf-8"))
            self.assertEqual(doc["match_id"], "match-abc")
            self.assertEqual(doc["map"], "bind")

    def test_upload_sends_zero_credentials_and_verifies_sha(self) -> None:
        received: dict = {}

        class Handler(BaseHTTPRequestHandler):
            def do_PUT(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                received["path"] = self.path
                received["body"] = self.rfile.read(length)
                received["content_type"] = self.headers.get("Content-Type")
                received["authorization"] = self.headers.get("Authorization")
                received["cookie"] = self.headers.get("Cookie")
                self.send_response(200)
                self.end_headers()

            def log_message(self, format, *args):  # noqa: A002
                return

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                payload_path = Path(tmp) / "match-1.json.gz"
                payload_bytes = gzip.compress(b'{"match_id":"match-1","map":"lotus"}')
                payload_path.write_bytes(payload_bytes)
                digest = client.sha256_file(payload_path)
                url = f"http://127.0.0.1:{server.server_port}/upload/abc?token=ephemeral"

                res = client.upload_to_presigned_url(payload_path, url, expected_sha256=digest)
                self.assertTrue(res["ok"])
                self.assertEqual(res["status"], 200)
                self.assertEqual(received["body"], payload_bytes)
                self.assertEqual(received["content_type"], "application/gzip")
                self.assertIsNone(received["authorization"])
                self.assertIsNone(received["cookie"])

                with self.assertRaises(ValueError):
                    client.upload_to_presigned_url(payload_path, url, expected_sha256="0" * 64)

                with self.assertRaises(ValueError):
                    client.upload_to_presigned_url(payload_path, "http://example.com/not-https")
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
