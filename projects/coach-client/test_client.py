"""Unit tests for the credential-free Cozy Coach thin client."""
from __future__ import annotations

import gzip
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

CLIENT_DIR = Path(__file__).resolve().parent
if str(CLIENT_DIR) not in sys.path:
    sys.path.insert(0, str(CLIENT_DIR))

import client  # noqa: E402
import replay_ingest  # noqa: E402
from test_replay_ingest import MATCH_ID, FakeExportRunner, fixture_match  # noqa: E402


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

    def test_parse_vrf_writes_compact_recording(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            vrf = root / f"{MATCH_ID}.vrf"
            vrf.write_bytes(b"fake-vrf")
            cli_dir = root / "vrf-cli"
            cli_dir.mkdir()
            (cli_dir / "CliReader.dll").write_bytes(b"dll")
            (root / "dotnet").mkdir()
            dotnet = root / "dotnet" / "dotnet.exe"
            dotnet.write_bytes(b"exe")
            match_path = root / "match.json"
            match_path.write_text(json.dumps({"status": 200, "data": fixture_match()}), encoding="utf-8")
            runner = FakeExportRunner()

            parsed = client.parse_demo_to_gz(
                vrf,
                out_path=root / "out" / f"{MATCH_ID}.json.gz",
                parser_path=cli_dir,
                match_json=match_path,
                runner=runner,
            )

            self.assertEqual(runner.commands[0][:4], [str(dotnet), str(cli_dir / "CliReader.dll"), "export", str(vrf)])
            self.assertEqual(parsed["match_id"], MATCH_ID)
            self.assertEqual(parsed["sha256"], client.sha256_file(Path(parsed["output_path"])))
            self.assertEqual(parsed["summary"]["players_tracked"], 2)
            doc = json.loads(gzip.decompress(Path(parsed["output_path"]).read_bytes()).decode("utf-8"))
            self.assertEqual((doc["match_id"], doc["map"], len(doc["shots"]), len(doc["damage"])), (MATCH_ID, "Ascent", 1, 1))

    def test_parse_vrf_requires_match_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            vrf = Path(tmp) / f"{MATCH_ID}.vrf"
            vrf.write_bytes(b"fake-vrf")
            with self.assertRaisesRegex(replay_ingest.ReplayPrerequisiteError, "--match-json"):
                client.parse_demo_to_gz(vrf, out_path=Path(tmp) / "out.json.gz", runner=FakeExportRunner())

    def test_parse_json_and_json_gz(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw = root / "match-abc.json"
            raw.write_text(json.dumps({"match_id": "match-abc", "map": "Bind"}), encoding="utf-8")
            parsed = client.parse_demo_to_gz(raw, out_path=root / "a" / "match-abc.json.gz")
            doc = json.loads(gzip.decompress(Path(parsed["output_path"]).read_bytes()))
            self.assertEqual(doc["map"], "Bind")
            again = client.parse_demo_to_gz(Path(parsed["output_path"]), out_path=root / "b" / "match-abc.json.gz")
            self.assertEqual(again["sha256"], parsed["sha256"])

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

    def test_upload_raw_bytes_skips_disk_reread_and_blocks_redirects(self) -> None:
        received: list[bytes] = []

        class Handler(BaseHTTPRequestHandler):
            def do_PUT(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                if self.path.startswith("/redirect"):
                    self.send_response(302)
                    self.send_header("Location", "/upload")
                    self.end_headers()
                    return
                received.append(body)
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
                original_bytes = gzip.compress(b'{"match_id":"match-1","v":1}')
                mutated_bytes = gzip.compress(b'{"match_id":"match-1","v":2}')
                # Disk file already has mutated bytes, while caller passes original raw_bytes.
                payload_path.write_bytes(mutated_bytes)
                digest = hashlib.sha256(original_bytes).hexdigest()

                url = f"http://127.0.0.1:{server.server_port}/upload"
                res = client.upload_to_presigned_url(
                    payload_path,
                    url,
                    expected_sha256=digest,
                    raw_bytes=original_bytes,
                )
                self.assertTrue(res["ok"])
                self.assertEqual(received, [original_bytes])

                redirect_url = f"http://127.0.0.1:{server.server_port}/redirect"
                with self.assertRaises(client.UploadError) as ctx:
                    client.upload_to_presigned_url(
                        payload_path,
                        redirect_url,
                        expected_sha256=digest,
                        raw_bytes=original_bytes,
                    )
                self.assertEqual(ctx.exception.status, 302)
                self.assertEqual(len(received), 1)
        finally:
            server.shutdown()
            server.server_close()

    def test_parse_validates_max_size_before_replacing_target(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "out" / "match-big.json.gz"
            target.parent.mkdir(parents=True)
            target.write_bytes(b"existing-good-replay")
            src = root / "match-big.json"
            src.write_text(json.dumps({"match_id": "match-big", "blob": "x" * 200}), encoding="utf-8")
            with patch.object(client, "MAX_REPLAY_BYTES", 10):
                with self.assertRaises(ValueError):
                    client.parse_demo_to_gz(src, out_path=target)
            self.assertEqual(target.read_bytes(), b"existing-good-replay")
            self.assertEqual(list(target.parent.iterdir()), [target])


if __name__ == "__main__":
    unittest.main()
