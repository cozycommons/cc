"""Stdlib-only tests for shipper.py. Run: python3 -m unittest test_shipper -v

Covers what the backend contract depends on: the run_id computation (must
match projects/commons/backend/maple/logic.py), first-run backfill (an empty
checkpoint makes every existing log line pending), and which address, header
and batch size each backend gets.
"""

import contextlib
import hashlib
import io
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

import shipper

ENTRY = {
    "date": "2026-11-24",
    "map": "Cave of Evil Eye III",
    "map_read": "The Cave of Evil Eye III",
    "level": 37,
    "party": 2,
    "class": "Assassin",
    "exp": 109994,
    "seconds": 3600.0,
    "mesos": 78650,
    "mesos_seconds": 3600.0,
}


def write_log(folder: Path, entries, install="0aa101ab55d142a8"):
    path = folder / "exp_log.json"
    path.write_text(
        json.dumps({"version": 4, "install": install, "entries": entries, "aliases": {}, "runs": []}),
        encoding="utf-8",
    )
    return path


class ShipperTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name)
        self.log_path = write_log(self.folder, [dict(ENTRY), dict(ENTRY, map="Line 2 <Area 1>")])
        self.config = {
            "api_base": "https://api.cozycommons.dev",
            "token": "ccm_test",
            "log_path": str(self.log_path),
            "checkpoint_path": str(self.folder / "checkpoint.json"),
            "poll_seconds": 20,
        }

    def tearDown(self):
        self.tmp.cleanup()

    def test_run_id_matches_backend_formula(self):
        canonical = {
            "producer": "exp",
            "install": "0aa101ab55d142a8",
            "date": "2026-11-24",
            "map": "Cave of Evil Eye III",
            "level": 37,
            "party": 2,
            "class": "Assassin",
        }
        expected = hashlib.sha256(
            json.dumps(canonical, separators=(",", ":"), sort_keys=True).encode("utf-8")
        ).hexdigest()
        self.assertEqual(shipper.run_id_for(ENTRY, "0aa101ab55d142a8"), expected)

    def test_first_run_backfills_entire_history(self):
        checkpoint = {"shipped": {}}
        pending = shipper.pending_entries(self.config, checkpoint)
        self.assertEqual(len(pending), 2)  # both existing lines, not zero
        self.assertTrue(all(p["install"] == "0aa101ab55d142a8" for _, _, p in pending))

    def test_confirmed_lines_are_not_resent_until_totals_change(self):
        checkpoint = {"shipped": {}}
        pending = shipper.pending_entries(self.config, checkpoint)
        for rid, fp, _ in pending:
            checkpoint["shipped"][rid] = fp
        self.assertEqual(shipper.pending_entries(self.config, checkpoint), [])
        # The line grows during the day: exactly that line becomes pending.
        entries = [dict(ENTRY, exp=220000, seconds=7200.0), dict(ENTRY, map="Line 2 <Area 1>")]
        write_log(self.folder, entries)
        pending = shipper.pending_entries(self.config, checkpoint)
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0][2]["exp"], 220000)

    def test_unreadable_log_is_none_not_crash(self):
        self.config["log_path"] = str(self.folder / "missing.json")
        self.assertIsNone(shipper.pending_entries(self.config, {"shipped": {}}))


APP = "https://maple.cozycommons.dev"
LEGACY = "https://api.cozycommons.dev"
TOKEN = "ccm_test"


class TokenHeaderTest(unittest.TestCase):
    def test_the_address_picks_the_header(self):
        for base, header in (
            (APP, shipper.BRIDGE_HEADER),
            ("https://MAPLE.cozycommons.dev:443", shipper.BRIDGE_HEADER),
            (LEGACY, shipper.AUTHORIZATION),
            ("http://localhost:8000", shipper.AUTHORIZATION),
            ("https://maple.cozycommons.dev.example.invalid", shipper.AUTHORIZATION),
        ):
            self.assertEqual(shipper.token_header(base), header, base)

    def test_a_choice_is_kept_where_the_host_accepts_it(self):
        for base, choice, header in (
            (APP, "x-cozy-bridge-token", shipper.BRIDGE_HEADER),
            (LEGACY, " authorization ", shipper.AUTHORIZATION),
            ("http://localhost:8787", shipper.BRIDGE_HEADER, shipper.BRIDGE_HEADER),
            (APP, "", shipper.BRIDGE_HEADER),
        ):
            self.assertEqual(shipper.token_header(base, choice), header, (base, choice))

    def test_impossible_combinations_are_refused(self):
        for base, choice in (
            (APP, shipper.AUTHORIZATION),
            (LEGACY, shipper.BRIDGE_HEADER),
            (LEGACY, "X-Api-Key"),
            (LEGACY, TOKEN),
            ("http://maple.cozycommons.dev", None),
            ("http://example.invalid", shipper.BRIDGE_HEADER),
            ("https://[broken", None),
        ):
            with self.assertRaises(shipper.ConfigError, msg=(base, choice)) as raised:
                shipper.token_header(base, choice)
            self.assertNotIn(TOKEN, str(raised.exception))


class DeliveryTest(unittest.TestCase):
    """Ships through real HTTP to a server on loopback."""

    def setUp(self):
        self.requests = []
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                test.requests.append((self.path, dict(self.headers), body))
                status, location = test.reply
                accepted = [shipper.run_id_for(run, run["install"]) for run in body["runs"]]
                answer = json.dumps({"accepted": accepted, "rejected": []}).encode()
                self.send_response(status)
                if location:
                    self.send_header("Location", location)
                self.send_header("Content-Length", str(len(answer)))
                self.end_headers()
                self.wfile.write(answer)

            def do_GET(self):
                test.requests.append((self.path, dict(self.headers), None))
                self.send_response(404)
                self.end_headers()

            def log_message(self, *_args):
                pass

        self.reply = (200, None)
        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        environment = mock.patch.dict(os.environ, {"no_proxy": "*"})
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("MAPLE_BRIDGE_HEADER", None)

    def run_once(self, *args, entries=1, **config):
        log_path = write_log(self.folder, [dict(ENTRY, map=f"Map {n}") for n in range(entries)])
        config_path = self.folder / "config.json"
        config_path.write_text(
            json.dumps({"api_base": self.base, "token": TOKEN, "log_path": str(log_path), **config}), encoding="utf-8")
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = shipper.main(["--config", str(config_path), "--once", *args])
        return code, out.getvalue()

    def test_the_shared_api_gets_what_it_always_did(self):
        self.assertEqual(self.run_once(entries=501)[0], 0)
        self.assertEqual([len(body["runs"]) for _, _, body in self.requests], [500, 1])
        path, headers, _ = self.requests[0]
        self.assertEqual(path, "/telemetry/ingest/exp-runs")
        self.assertEqual(headers["Authorization"], f"Bearer {TOKEN}")
        self.assertNotIn(shipper.BRIDGE_HEADER.lower(), {name.lower() for name in headers})
        self.assertTrue(headers["User-Agent"].startswith("Python-urllib"))

    def test_the_app_gets_its_own_header_path_and_batches(self):
        self.assertEqual(self.run_once("--header", shipper.BRIDGE_HEADER, entries=51)[0], 0)
        self.assertEqual([len(body["runs"]) for _, _, body in self.requests], [50, 1])
        path, headers, _ = self.requests[0]
        sent = {name.lower(): value for name, value in headers.items()}
        self.assertEqual(path, "/api/maple/ingest/exp-runs")
        self.assertEqual(sent["x-cozy-bridge-token"], TOKEN)
        self.assertNotIn("authorization", sent)
        self.assertEqual(sent["user-agent"], "maple-shipper")
        self.assertEqual(len(shipper.load_checkpoint(self.folder / "checkpoint.json")["shipped"]), 51)

    def test_the_environment_can_choose_the_header(self):
        with mock.patch.dict(os.environ, {"MAPLE_BRIDGE_HEADER": shipper.BRIDGE_HEADER}):
            self.run_once()
            self.run_once("--header", shipper.AUTHORIZATION, checkpoint_path=str(self.folder / "other.json"))
        self.assertEqual([path for path, _, _ in self.requests], ["/api/maple/ingest/exp-runs", "/telemetry/ingest/exp-runs"])

    def test_the_app_token_never_follows_a_redirect(self):
        self.reply = (302, self.base + "/elsewhere")
        code, output = self.run_once("--header", shipper.BRIDGE_HEADER)
        self.assertEqual((code, len(self.requests)), (0, 1))
        self.assertIn("ingest failed", output)
        self.assertFalse((self.folder / "checkpoint.json").exists())

    def test_an_impossible_choice_stops_before_sending(self):
        code, output = self.run_once("--header", shipper.AUTHORIZATION, api_base=APP)
        self.assertEqual((code, self.requests), (2, []))
        self.assertIn(shipper.BRIDGE_HEADER, output)
        self.assertNotIn(TOKEN, output)

    def test_dry_run_names_the_real_address(self):
        self.assertIn(f"sent to {APP}/api/maple/ingest/exp-runs", self.run_once("--dry-run", api_base=APP)[1])
        self.assertIn(f"sent to {LEGACY}/telemetry/ingest/exp-runs", self.run_once("--dry-run", api_base=LEGACY)[1])


if __name__ == "__main__":
    unittest.main()
