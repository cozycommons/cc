"""The Chefs cutover script against synthetic rows and a local stand-in for the Worker."""
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("migrate_chefs_cooks", Path(__file__).with_name("migrate_chefs_cooks.py"))
cutover = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cutover)

TOKEN = "synthetic-token"
ALICE = "10000000-0000-4000-8000-00000000000a"
BOB = "10000000-0000-4000-8000-00000000000b"


def cook_id(number):
    return f"00000000-0000-4000-8000-{number:012d}"


def row(number, user=ALICE, **changes):
    return {"id": cook_id(number), "user_id": user, "technique": "roast", "equipment": "oven:still",
            "started_at": "2026-12-01T12:00:00+00:00", "setup": {"fan": False, "lb": 2.5},
            "readings": [[0, 4], [10, 19.5]], "created_at": "2026-12-01T13:00:00+00:00"} | changes


class FakeWorker(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status, payload=None, headers=()):
        self.send_response(status)
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())

    def handle_request(self):
        state = self.server.state
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        user = self.headers["X-Migration-User"]
        state["requests"].append((self.command, self.path, user))
        if self.headers["Authorization"] != f"Bearer {TOKEN}":
            return self.reply(404)
        if state["redirect"]:
            return self.reply(302, headers=[("Location", "/elsewhere")])
        if user in state["broken"]:
            return self.reply(503, {"detail": "Could not load\nsaved cooks."})
        if user in state["hangs_up"]:
            self.close_connection = True
            return self.wfile.write(b"not http\r\n\r\n")
        cooks = state["cooks"].setdefault(user, {})
        if self.command == "GET":
            return self.reply(200, {"version": 1, "user_id": user, "cooks": [cooks[key] for key in sorted(cooks)]})
        state["sizes"].append(len(body))
        incoming = json.loads(body)["cooks"]
        before = len(cooks)
        forgotten = [cook["id"] for cook in incoming if cook["id"] in state["forgotten"]]
        if len(incoming) > 50 or len(body) > 256 * 1024:
            return self.reply(413)
        for cook in incoming:
            if set(cook) != set(cutover.FIELDS):
                return self.reply(422)
            if cook["id"] not in state["dropped"] | state["forgotten"]:
                cooks.setdefault(cook["id"], cook)
        imported = len(cooks) - before
        return self.reply(200, {"imported": imported, "skipped": len(incoming) - imported - len(forgotten), "total": len(cooks),
                                "forgotten": len(forgotten), "forgotten_ids": forgotten, "conflicts": state["conflicts"]})

    do_GET = do_POST = handle_request


class CutoverTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), FakeWorker)
        self.state = self.server.state = {
            "requests": [], "cooks": {}, "broken": set(), "hangs_up": set(), "dropped": set(),
            "forgotten": set(), "conflicts": [], "sizes": [], "redirect": False}
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.source = Path(directory.name) / "cooks.json"

    def run_script(self, rows, *args, token=TOKEN):
        self.source.write_text(json.dumps(rows), encoding="utf-8")
        output = io.StringIO()
        with patch.dict(os.environ, {"MIGRATION_TOKEN": token}), redirect_stdout(output), redirect_stderr(output):
            status = cutover.main(["--input", str(self.source), *args])
        return status, output.getvalue()

    def writes(self):
        return [request for request in self.state["requests"] if request[0] == "POST"]

    def test_the_default_is_a_dry_run_without_any_requests(self):
        for args in ([], ["--dry-run"]):
            status, output = self.run_script([row(1), row(2, BOB), row(3)], *args)
            self.assertEqual(status, 0)
            self.assertIn("dry run: users=2 failed=0 source=3", output)
        self.assertEqual(self.state["requests"], [])

    def test_a_dry_run_with_a_worker_only_reads_and_reports_what_is_missing(self):
        self.run_script([row(1)], "--worker-url", self.url, "--apply")
        self.state["requests"].clear()
        status, output = self.run_script([row(1), row(2)], "--worker-url", self.url)
        self.assertEqual(status, 0)
        self.assertIn("source=2 stored=1 missing=1 different=0", output)
        self.assertEqual(self.state["requests"], [("GET", "/_admin/export?readonly=1", ALICE)])

    def test_apply_imports_each_user_separately_and_is_repeatable(self):
        rows = [row(2), row(1, started_at="2026-12-01 07:00:00.123456-05"), row(3, BOB, setup={"note": "é"})]
        status, output = self.run_script(rows, "--worker-url", self.url, "--apply")
        self.assertEqual(status, 0, output)
        self.assertIn(f"{ALICE} source=2 imported=2 skipped=0 forgotten=0 stored=2 missing=0 different=0 ok", output)
        self.assertEqual({user: sorted(cooks) for user, cooks in self.state["cooks"].items()},
                         {ALICE: [cook_id(1), cook_id(2)], BOB: [cook_id(3)]})
        self.assertEqual(self.state["cooks"][ALICE][cook_id(1)]["started_at"], "2026-12-01T12:00:00.123Z")
        self.assertNotIn("é", output)
        self.assertNotIn(TOKEN, output)
        status, output = self.run_script(rows, "--worker-url", self.url, "--apply")
        self.assertEqual(status, 0, output)
        self.assertIn("applied: users=2 failed=0 source=3 imported=0 skipped=3 forgotten=0 stored=3", output)

    def test_a_second_pass_can_take_only_newer_rows(self):
        rows = [row(1), row(2, created_at="2026-12-05T00:00:00.5+00:00")]
        args = ["--worker-url", self.url, "--apply", "--created-after", "2026-12-05T00:00:00Z"]
        status, output = self.run_script(rows, *args)
        self.assertEqual(status, 0, output)
        self.assertEqual(list(self.state["cooks"][ALICE]), [cook_id(2)])
        del rows[0]["created_at"]
        self.assertEqual(self.run_script(rows, *args)[0], 1)

    def test_cooks_already_in_the_worker_are_kept(self):
        native = {field: row(9)[field] for field in cutover.FIELDS}
        self.state["cooks"][ALICE] = {native["id"]: native}
        status, output = self.run_script([row(1)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 0, output)
        self.assertIn("source=1 imported=1 skipped=0 forgotten=0 stored=2", output)

    def test_batches_stay_within_the_worker_limits(self):
        with patch.object(cutover, "BATCH_BYTES", 2000):
            status, output = self.run_script([row(n) for n in range(1, 251)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 0, output)
        self.assertLessEqual(max(self.state["sizes"]), 2000 + len('{"cooks":[]}'))
        self.state["requests"].clear()
        self.run_script([row(n) for n in range(1, 251)], "--worker-url", self.url, "--apply")
        self.assertEqual(len(self.writes()), 5)

    def test_a_cook_missing_or_changed_after_import_fails_verification(self):
        self.state["dropped"].add(cook_id(2))
        status, output = self.run_script([row(1), row(2)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 1)
        self.assertIn(f"FAILED not verified: {cook_id(2)}", output)
        for args in (["--apply"], []):
            status, output = self.run_script([row(1, readings=[])], "--worker-url", self.url, *args)
            self.assertEqual(status, 1)
            self.assertIn("different=1", output)

    def test_one_failing_user_does_not_stop_the_others(self):
        self.state["broken"].add(ALICE)
        status, output = self.run_script([row(1), row(2, BOB)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 1)
        self.assertIn(r"/_admin/export?readonly=1 returned HTTP 503: Could not load\nsaved cooks.", output)
        self.assertEqual(list(self.state["cooks"][BOB]), [cook_id(2)])

    def test_wrong_token_and_redirects_fail(self):
        status, output = self.run_script([row(1)], "--worker-url", self.url, "--apply", token="wrong")
        self.assertEqual(status, 1)
        self.assertIn("HTTP 404", output)
        self.state["redirect"] = True
        self.state["requests"].clear()
        status, output = self.run_script([row(1)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 1)
        self.assertEqual([path for _, path, _ in self.state["requests"]], ["/_admin/export?readonly=1"])

    def test_bad_input_stops_before_any_request(self):
        for rows in ({}, [None], [row(1, id="x")], [row(1, user_id=None)], [row(1, started_at="2026-12-01T12:00:00")],
                     [row(1, setup="{}")], [row(1), row(1, BOB)]):
            self.assertEqual(self.run_script(rows, "--worker-url", self.url, "--apply")[0], 1)
        self.assertEqual(self.run_script([row(1)], "--worker-url", self.url, token="")[0], 1)
        self.assertEqual(self.state["requests"], [])

    def test_a_row_the_worker_would_refuse_stops_before_any_request(self):
        refused = [{"readings": [reading]} for reading in (
            [0, 301], [0, -21], [1441, 4], [-1, 4], [0], [0, 4, 5], ["0", 4], [True, 4], [0, None], [0, float("nan")], 5)]
        refused += [{"readings": [[0, 4]] * 1441}, {"readings": {}}, {"technique": "sousvide"}, {"equipment": "Oven"},
                    {"equipment": "oven:still\n"}, {"equipment": None}, {"setup": {"note": "é" * 2000}},
                    {"setup": {"n": float("inf")}}, {"id": "00000000-0000-0000-8000-000000000001"},
                    {"started_at": "0001-01-01T00:00:00+05:00"}]
        for changes in refused:
            with self.subTest(changes=str(changes)[:60]):
                status, output = self.run_script([row(1), row(2, BOB, **changes)], "--worker-url", self.url, "--apply")
                self.assertEqual(status, 1)
                self.assertIn("Invalid chefs_cooks row: 00000000-", output)
        self.assertEqual(self.state["requests"], [])
        limits = row(1, readings=[[0, -20], [1440, 300]] * 720, setup={"note": "é" * 1994})
        self.assertEqual(self.run_script([limits], "--worker-url", self.url, "--apply")[0], 0)

    def test_worker_urls_are_checked_without_repeating_them(self):
        for url in ("http://chefs.example", "https://chefs.example/path", "https://chefs.example?q=1", "ftp://127.0.0.1",
                    "https://", "https://:443", "https://chefs.example:", "https://chefs.example:port", "https://chefs.example:0",
                    "https://chefs.example:70000", "https://user:hunter2@chefs.example", "https://@chefs.example",
                    "https://hunter2 chefs.example", "https://[hunter2", "http://127.0.0.1:1@chefs.example"):
            with self.subTest(url=url):
                status, output = self.run_script([row(1)], "--worker-url", url)
                self.assertEqual(status, 1)
                self.assertIn("--worker-url", output)
                self.assertNotIn("hunter2", output)
        for url in ("https://chefs.example", "https://chefs.example:8443/", "http://localhost:8787", "http://[::1]:8787"):
            self.assertEqual(cutover.worker_origin(url), url.rstrip("/"))

    def test_a_user_over_the_cap_fails_alone_and_before_any_write(self):
        too_many = [row(n) for n in range(1, cutover.MAX_COOKS + 2)]
        for args in ([], ["--worker-url", self.url, "--apply"]):
            status, output = self.run_script([*too_many, row(2000, BOB)], *args)
            self.assertEqual(status, 1)
            self.assertIn(f"{ALICE} source=1001 FAILED has 1001 cooks; the Worker keeps 1000", output)
            self.assertIn("users=2 failed=1", output)
        self.assertEqual({user for _, _, user in self.state["requests"]}, {BOB})
        self.assertEqual(list(self.state["cooks"][BOB]), [cook_id(2000)])

    def test_stored_and_missing_cooks_over_the_cap_fail_before_any_write(self):
        self.state["cooks"][ALICE] = {
            cook_id(n): {field: row(n)[field] for field in cutover.FIELDS} for n in range(1, cutover.MAX_COOKS + 1)}
        self.run_script([row(1), row(2)], "--worker-url", self.url, "--apply")
        self.state["requests"].clear()
        status, output = self.run_script([row(1), row(2000), row(2001, BOB)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 1)
        self.assertIn("FAILED has 1000 stored and 1 missing cooks", output)
        self.assertEqual({user for _, _, user in self.writes()}, {BOB})

    def test_a_broken_answer_or_text_fails_only_that_user(self):
        self.state["hangs_up"].add(ALICE)
        status, output = self.run_script([row(1), row(2, BOB)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 1)
        self.assertIn(f"{ALICE} source=1 FAILED /_admin/export?readonly=1 failed: BadStatusLine", output)
        self.assertIn("users=2 failed=1", output)
        self.state["hangs_up"].clear()
        status, output = self.run_script([row(1, setup={"note": "\ud800"}), row(3, BOB)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 1)
        self.assertIn(f"{ALICE} source=1 FAILED has a cook with text that is not valid Unicode", output)
        self.assertEqual(list(self.state["cooks"][BOB]), [cook_id(2), cook_id(3)])

    def test_cooks_forgotten_in_the_worker_are_not_missing(self):
        self.state["forgotten"].add(cook_id(2))
        status, output = self.run_script([row(1), row(2)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 0, output)
        self.assertIn("imported=1 skipped=0 forgotten=1 stored=1 missing=0 different=0 ok", output)

    def test_a_conflict_the_worker_reports_fails_verification(self):
        self.state["conflicts"] = [cook_id(1)]
        status, output = self.run_script([row(1)], "--worker-url", self.url, "--apply")
        self.assertEqual(status, 1)
        self.assertIn(f"different=1 FAILED not verified: {cook_id(1)}", output)


class DatabaseTests(unittest.TestCase):
    URL = "postgresql://reader:p%40ss@db.example:6543/postgres?sslmode=require"

    def run_script(self, *args, stdout="", status=0, stderr="", **environment):
        output = io.StringIO()
        completed = subprocess.CompletedProcess([], status, stdout, stderr)
        with patch.object(cutover.subprocess, "run", return_value=completed) as run, patch.dict(os.environ, environment), \
                redirect_stdout(output), redirect_stderr(output):
            if "CHEFS_DB_URL" not in environment:
                os.environ.pop("CHEFS_DB_URL", None)
            result = cutover.main(["--from-db", *args])
        return result, output.getvalue(), run

    def test_the_connection_reaches_psql_only_through_its_environment(self):
        rows = [row(1), row(2, setup={"note": "a\u2028b\u0085c"})]
        stdout = "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in rows)
        status, output, run = self.run_script(
            stdout=stdout, CHEFS_DB_URL=self.URL + "&options=-c%20statement_timeout%3D5s+x", MIGRATION_TOKEN=TOKEN,
            PGHOSTADDR="192.0.2.1", PGSERVICE="other")
        self.assertEqual(status, 0, output)
        self.assertIn("users=1 failed=0 source=2", output)
        arguments, environment = run.call_args.args[0], run.call_args.kwargs["env"]
        for secret in ("p@ss", "p%40ss", "postgresql://", "db.example", "reader", TOKEN):
            self.assertNotIn(secret, " ".join(arguments))
        self.assertEqual({key: value for key, value in environment.items() if key.startswith("PG")},
                         {"PGHOST": "db.example", "PGPORT": "6543", "PGUSER": "reader", "PGPASSWORD": "p@ss",
                          "PGDATABASE": "postgres", "PGSSLMODE": "require", "PGCLIENTENCODING": "UTF8",
                          "PGOPTIONS": "-c statement_timeout=5s+x"})
        self.assertFalse(environment.keys() & cutover.SECRETS)
        self.assertFalse([value for value in environment.values() if TOKEN in value or "p%40ss" in value])
        self.assertIn("PATH", {key.upper() for key in environment})
        self.assertTrue(cutover.QUERY.startswith("BEGIN READ ONLY; SET LOCAL row_security = off; SELECT"))

    def test_psql_errors_are_not_repeated(self):
        status, output, _ = self.run_script(status=2, stderr=f"could not connect: {self.URL} p@ss", CHEFS_DB_URL=self.URL)
        self.assertEqual(status, 1)
        self.assertIn("psql exited with status 2", output)
        for secret in ("p@ss", "p%40ss", "db.example", "could not connect"):
            self.assertNotIn(secret, output)

    def test_a_bad_or_missing_database_url_stops_the_run_without_repeating_it(self):
        for url in ("", "mysql://db.example/hunter2", "postgresql:///hunter2", self.URL + "&service=hunter2",
                    "postgresql://reader:hunter2?x@db.example/postgres", "postgresql://reader:hunter2#x@db.example/postgres",
                    "postgresql://reader@db.example:hunter2/postgres", self.URL + "&hunter2"):
            with self.subTest(url=url):
                status, output, run = self.run_script(CHEFS_DB_URL=url)
                self.assertEqual(status, 1)
                self.assertIn("CHEFS_DB_URL", output)
                self.assertNotIn("hunter2", output)
                run.assert_not_called()
        self.assertIn("Set CHEFS_DB_URL", self.run_script()[1])

    def test_a_database_url_is_refused_as_an_argument(self):
        for args in ([self.URL], ["--db-url", self.URL]):
            output = io.StringIO()
            with redirect_stderr(output), self.assertRaises(SystemExit):
                cutover.main(["--from-db", *args])
            self.assertNotIn("p%40ss", output.getvalue())


if __name__ == "__main__":
    unittest.main()
