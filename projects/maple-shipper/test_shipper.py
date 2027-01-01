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
from email.message import Message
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
            ("http://api.cozycommons.dev", None),
            ("http://example.invalid", None),
            ("ftp://api.cozycommons.dev", None),
            ("api.cozycommons.dev", None),
            ("https://", None),
            ("https://api.cozycommons.dev:99999", None),
            ("https://api.cozycommons.dev:x", None),
            ("https://api.cozycommons.dev:", None),
            (f"https://me:{TOKEN}@api.cozycommons.dev", None),
            ("https://api.cozycommons.dev?x=1", None),
            ("https://api.cozycommons.dev#x", None),
            ("https://api.cozycommons.dev\\@example.invalid", None),
            ("https://api cozycommons.dev", None),
        ):
            with self.assertRaises(shipper.ConfigError, msg=(base, choice)) as raised:
                shipper.token_header(base, choice)
            self.assertNotIn(TOKEN, str(raised.exception))


APP_MODE = ("--header", shipper.BRIDGE_HEADER)


class WatchTest(unittest.TestCase):
    """One poll a second against a scripted clock, log and server."""

    def polls(self, outcomes, changes=(), seconds=1):
        clock, shipped, results = [0], [], iter(outcomes)

        def ship(*_args):
            shipped.append(clock[0])
            return next(results)

        def sleep(_seconds):
            clock[0] += 1
            if clock[0] >= seconds:
                raise InterruptedError

        with mock.patch.object(shipper, "ship_pending", ship), mock.patch.object(shipper.time, "sleep", sleep), \
                mock.patch.object(shipper.time, "time", lambda: 1000 + clock[0]), \
                mock.patch.object(shipper, "modified", lambda _path: 1 + sum(clock[0] >= at for at in changes)), \
                self.assertRaises(InterruptedError):
            shipper.watch({"log_path": "x"}, {}, Path("x"), 1)
        return shipped

    def test_ships_again_only_when_the_log_changes(self):
        done = shipper.Outcome(1, False)
        self.assertEqual(self.polls([done, done], changes=[5], seconds=10), [0, 5])

    def test_keeps_trying_after_an_outage_without_a_change(self):
        down = shipper.Outcome(0, True)
        self.assertEqual(self.polls([down, down, shipper.Outcome(1, False)], seconds=10), [0, 1, 2])

    def test_refused_lines_wait_unless_the_log_changes(self):
        refused = shipper.Outcome(1, True, 6)
        self.assertEqual(self.polls([refused] * 3, changes=[2], seconds=12), [0, 2, 8])

    def test_the_servers_own_wait_holds_new_lines_too(self):
        self.assertEqual(self.polls([shipper.Outcome(0, True, 6, True), shipper.Outcome(1, False)], changes=[2], seconds=12), [0, 6])

    def test_retry_after(self):
        for value, wait in (("30", 30), ("999999", 86400), ("soon", 60), (None, 60)):
            headers = Message()
            if value:
                headers["Retry-After"] = value
            error = shipper.urllib.error.HTTPError("https://example.invalid", 429, "no", headers, io.BytesIO())
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(shipper.failed(error), (wait, True))


class DeliveryTest(unittest.TestCase):
    """Ships through real HTTP to a server on loopback."""

    def setUp(self):
        self.requests = []
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                test.requests.append((self.path, dict(self.headers), body))
                status, headers = test.reply
                if callable(status):
                    status = status(body["runs"])
                good = [run for run in body["runs"] if run["map"] not in test.refused]
                answer = {"accepted": [shipper.run_id_for(run, run["install"]) for run in good],
                          "rejected": [{"index": n, "error": "no"} for n, run in enumerate(body["runs"]) if run not in good]}
                if self.path.startswith("/api/"):
                    answer["account_id"] = test.accounts[self.headers[shipper.BRIDGE_HEADER]]
                answer = json.dumps(answer).encode()
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(answer)))
                self.end_headers()
                self.wfile.write(answer)

            def do_GET(self):
                test.requests.append((self.path, dict(self.headers), None))
                self.send_response(404)
                self.end_headers()

            def log_message(self, *_args):
                pass

        self.reply = (200, {})
        self.refused = set()
        self.accounts = {TOKEN: "one"}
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

    def sent(self):
        return [len(body["runs"]) for _, _, body in self.requests]

    def shipped(self):
        return len(shipper.load_checkpoint(self.folder / "checkpoint.json")["shipped"])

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
        self.assertEqual(self.sent(), [0, 50, 1])  # the first asks which account this is
        path, headers, _ = self.requests[1]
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
        self.assertEqual([path for path, _, _ in self.requests], ["/api/maple/ingest/exp-runs"] * 2 + ["/telemetry/ingest/exp-runs"])

    def test_no_token_follows_a_redirect(self):
        self.reply = (302, {"Location": self.base + "/elsewhere"})
        for header in (shipper.BRIDGE_HEADER, shipper.AUTHORIZATION):
            self.requests.clear()
            code, output = self.run_once("--header", header)
            self.assertEqual((code, len(self.requests)), (1, 1))
            self.assertIn("ingest failed (HTTP 302)", output)
            self.assertEqual(self.shipped(), 0)

    def test_a_refused_line_does_not_stop_the_others(self):
        self.refused = {"Map 0", "Map 60"}
        code, output = self.run_once(*APP_MODE, entries=120)
        self.assertEqual((code, self.sent(), self.shipped()), (1, [0, 50, 50, 20], 118))
        self.assertIn("2 log line(s) not shipped yet", output)
        self.requests.clear()
        self.refused = set()
        self.assertEqual((self.run_once(*APP_MODE, entries=120)[0], self.sent()), (0, [2]))

    def test_a_refused_batch_does_not_stop_the_next(self):
        self.reply = (lambda runs: 413 if len(runs) == 50 else 200, {})
        self.assertEqual(self.run_once(*APP_MODE, entries=60)[0], 1)
        self.assertEqual((self.sent(), self.shipped()), ([0, 50, 10], 10))

    def test_a_limit_or_an_outage_stops_the_pass(self):
        for status in (429, 503, 401):
            self.requests.clear()
            self.reply = (status, {"Retry-After": "7"})
            self.assertEqual(self.run_once(entries=501)[0], 1)
            self.assertEqual((self.sent(), self.shipped()), ([500], 0))

    def test_a_missing_log_is_a_failure(self):
        self.assertEqual(self.run_once(log_path=str(self.folder / "none.json"))[0], 1)

    def test_another_account_or_address_gets_the_whole_log(self):
        self.run_once(entries=3)
        self.requests.clear()
        self.run_once(*APP_MODE, entries=3)
        self.assertEqual(self.sent(), [0, 3])
        # A replaced token is the same account, so nothing is sent again.
        self.accounts = {"ccm_replaced": "one", "ccm_other": "two"}
        self.requests.clear()
        self.run_once(*APP_MODE, entries=3, token="ccm_replaced")
        self.assertEqual(self.sent(), [0])
        self.run_once(*APP_MODE, entries=3, token="ccm_replaced")
        self.assertEqual(self.sent(), [0])
        self.assertIn("3 line(s)", self.run_once(*APP_MODE, "--dry-run", entries=3, token="ccm_other")[1])
        self.assertEqual(self.sent(), [0])
        self.run_once(*APP_MODE, entries=3, token="ccm_other")
        self.assertEqual(self.sent(), [0, 0, 3])
        # Each token of the shared API is its own account.
        self.requests.clear()
        self.run_once(entries=3)
        self.run_once(entries=3, token="ccm_other")
        self.assertEqual(self.sent(), [3, 3])
        self.assertNotIn("ccm_", (self.folder / "checkpoint.json").read_text(encoding="utf-8"))

    def test_an_older_checkpoint_counts_only_for_the_shared_api(self):
        self.run_once(entries=3)
        path = self.folder / "checkpoint.json"
        old = json.dumps({"shipped": json.loads(path.read_text(encoding="utf-8"))["shipped"]})
        self.requests.clear()
        path.write_text(old, encoding="utf-8")
        self.assertEqual((self.run_once(entries=3)[0], self.sent()), (0, []))
        path.write_text(old, encoding="utf-8")
        self.assertEqual((self.run_once(*APP_MODE, entries=3)[0], self.sent()), (0, [0, 3]))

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
