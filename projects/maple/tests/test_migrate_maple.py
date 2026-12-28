import contextlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/migrate_maple.py"
spec = importlib.util.spec_from_file_location("migrate_maple", SCRIPT)
migrate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migrate)

USER = "10000000-0000-4000-8000-000000000001"
OTHER = "10000000-0000-4000-8000-000000000002"
ACCOUNT = "20000000-0000-4000-8000-000000000001"
HASH = "f" * 64
TOKEN = "migration-secret"
RELAY = "http://127.0.0.1:8787"


def account(**more):
    # Postgres has no revoked_at.
    return {"id": ACCOUNT, "label": "laptop", "token_hash": HASH, "token_prefix": "ccm_abcdefgh",
            "owner_user_id": None, "created_at": "2026-11-01T00:00:00.123456+00:00", **more}


def run(n, **more):
    return {"id": str(n), "user_id": ACCOUNT, "run_id": f"{n:064x}", "producer": "exp", "map": "Pig\u2028Beach\u0085",
            "seconds": 1800, "received_at": "2026-11-02T00:00:00.5+00:00", **more}


def source(runs=3, **more):
    return {migrate.ACCOUNTS: [account(**more)], migrate.RUNS: [run(n) for n in range(1, runs + 1)]}


class FakeApp:
    """Keeps what it is sent, two runs to a page."""

    def __init__(self):
        self.accounts, self.runs, self.imports = {}, {}, []

    def __call__(self, _worker, _name, path, body=None):
        if body is None:
            after = path.partition("after=")[2]
            rows = [self.runs[key] for key in sorted(self.runs) if key > after]
            return {"version": 1, "user_id": USER, "next": rows[1]["run_id"] if len(rows) > 2 else None,
                    "tables": {migrate.ACCOUNTS: list(self.accounts.values()), migrate.RUNS: rows[:2]}}
        tables, readonly = json.loads(body)["tables"], path.endswith("?readonly=1")
        self.imports.append((readonly, len(tables[migrate.ACCOUNTS]), len(tables[migrate.RUNS])))
        if not readonly:
            for row in tables[migrate.ACCOUNTS]:
                self.accounts.setdefault(row["id"], {
                    **row, "owner_user_id": USER, "revoked_at": None, "created_at": "2026-11-01T00:00:00.123Z"})
            for row in tables[migrate.RUNS]:
                self.runs[row["run_id"]] = {**row, "seconds": 1800.0, "received_at": "2026-11-02T00:00:00.500Z"}
        return {"readonly": readonly, "accounts": {"imported": len(tables[migrate.ACCOUNTS]), "kept": 0},
                "runs": {"imported": len(tables[migrate.RUNS]), "kept": 0}}


class ScriptCase(unittest.TestCase):
    def script(self, *args, url=RELAY, **environment):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, {"MIGRATION_TOKEN": TOKEN, **environment}), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = migrate.main(["--user", USER, "--worker-url", url, *args])
        for secret in (HASH, TOKEN, "Pig", "ccm_"):
            self.assertNotIn(secret, out.getvalue() + err.getvalue())
        return code, json.loads(out.getvalue()) if out.getvalue() else None, err.getvalue()

    def from_file(self, rows, *args, **more):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "maple.json"
            path.write_text(rows if isinstance(rows, str) else json.dumps(rows), encoding="utf-8")
            return self.script("--input", str(path), *args, **more)

    def on(self, app, rows, mode):
        with mock.patch.object(migrate.Worker, "call", lambda *args: app(*args)):
            return self.from_file(rows, mode)


class MigrateTest(ScriptCase):
    def test_dry_run_writes_nothing(self):
        app = FakeApp()
        code, result, _ = self.on(app, source(120), "--dry-run")
        self.assertEqual((code, result["missing"], app.accounts, app.runs), (0, 121, {}, {}))
        self.assertEqual(app.imports, [(True, 1, 50), (True, 1, 50), (True, 1, 20)])

    def test_apply_batches_and_reads_everything_back(self):
        app = FakeApp()
        for _ in range(2):
            app.imports.clear()
            code, result, _ = self.on(app, source(120), "--apply")
            self.assertEqual((code, result["same"], result["missing"], result["different"], result["conflicts"]), (0, 121, 0, 0, 0))
            self.assertEqual(app.imports, [(False, 1, 0), (False, 0, 50), (False, 0, 50), (False, 0, 20)])

    def test_an_account_that_differs_stops_before_writing(self):
        for change, message in (
            ({"revoked_at": "2026-11-05T00:00:00.000Z"}, "is revoked in the app"),
            ({"token_hash": "e" * 64}, "has another token"),
            ({"owner_user_id": OTHER}, "belongs to someone else"),
            ({"label": "desktop"}, "has other details"),
        ):
            app = FakeApp()
            self.on(app, source(), "--apply")
            app.accounts[ACCOUNT].update(change)
            app.imports.clear()
            for mode in ("--dry-run", "--apply"):
                code, result, errors = self.on(app, source(), mode)
                self.assertEqual((code, result["conflicts"], result["same"], app.imports), (1, 1, 3, []))
                self.assertIn(f"account {ACCOUNT} {message}", errors)
        app = FakeApp()
        self.on(app, source(), "--apply")
        revoked = source(revoked_at="2026-11-05T00:00:00+00:00")
        self.assertIn("revoked in the export", self.on(app, revoked, "--apply")[2])
        app.accounts[ACCOUNT]["revoked_at"] = "2026-11-06T00:00:00.000Z"
        self.assertEqual(self.on(app, revoked, "--apply")[0], 0)

    def test_a_changed_run_fails_unless_it_is_newer(self):
        app = FakeApp()
        self.on(app, source(), "--apply")
        runs = {(ACCOUNT, key): dict(row) for key, row in app.runs.items()}
        first = runs[(ACCOUNT, f"{1:064x}")]
        first["seconds"] = 1
        self.assertEqual(migrate.compare(source(), app.accounts, runs, USER)[0]["different"], 1)
        first["received_at"] = "2026-11-03T00:00:00.000Z"
        self.assertEqual(migrate.compare(source(), app.accounts, runs, USER)[0]["newer"], 1)

    def test_large_rows_split_by_size(self):
        rows = [{"map": "x" * 60_000} for _ in range(7)]
        self.assertEqual([len(batch) for batch in migrate.batches(rows)], [3, 3, 1])

    def test_a_bad_export_stops_before_the_app_is_asked(self):
        twice, orphan = source(), source()
        twice[migrate.RUNS].append(run(1))
        orphan[migrate.RUNS].append(run(9, user_id=OTHER))
        for rows in ("Pig{", [], {migrate.ACCOUNTS: [], migrate.RUNS: []}, {migrate.ACCOUNTS: ["Pig"], migrate.RUNS: []},
                     source(owner_user_id=OTHER), twice, orphan):
            with mock.patch.object(migrate.Worker, "call") as call:
                self.assertEqual(self.from_file(rows, "--apply")[0], 1)
                call.assert_not_called()

    def test_only_a_local_or_the_apps_own_address_is_used(self):
        for url in ("http://127.0.0.1:8787/", "http://localhost", "http://[::1]:1", "https://maple.cozycommons.dev:443"):
            self.assertEqual(migrate.worker_origin(url), url.rstrip("/"))
        for url in ("http://maple.cozycommons.dev", "https://hunter2.test", "http://127.0.0.1.hunter2.test:1", "http://127.0.0.1:1/x",
                    "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:", "http://127.0.0.1:x", "http://127.0.0.1:\u0661",
                    "http://me:hunter2@127.0.0.1:1", "http://127.0.0.1:1?hunter2", "http://127.0.0.1:1#hunter2", "http://127.0.0.1:1\n",
                    "HTTP://127.0.0.1:1", "http://0x7f.1:1", ""):
            with self.subTest(url=url):
                code, _, errors = self.from_file(source(), "--dry-run", url=url)
                self.assertEqual(code, 1)
                self.assertIn("--worker-url must be", errors)
                self.assertNotIn("hunter2", errors)


class HttpTest(ScriptCase):
    def test_a_refusal_shows_the_status_and_never_the_answer(self):
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append(dict(self.headers))
                status, body = replies[0]
                self.send_response(status)
                if status == 302:
                    self.send_header("Location", "/elsewhere")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        for reply, message in (
            ((409, f'{{"detail":"{HASH} Pig"}}'.encode()), "Export failed: HTTP 409"),
            ((302, b""), "Export failed: HTTP 302"),
            ((500, HASH.encode()), "Export failed: HTTP 500"),
            ((200, b"Pig"), "Export failed: JSONDecodeError"),
            ((200, b'{"Pig":1}'), "unexpected answer"),
        ):
            replies = [reply]
            requests.clear()
            code, _, errors = self.from_file(source(), "--apply", url=f"http://127.0.0.1:{server.server_port}",
                                             http_proxy="http://127.0.0.1:1")
            self.assertEqual((code, len(requests)), (1, 1))
            self.assertIn(message, errors)
            self.assertEqual((requests[0]["Authorization"], requests[0]["X-Migration-User"]), (f"Bearer {TOKEN}", USER))


class DatabaseTest(ScriptCase):
    URL = "postgresql://reader:p%40ss@db.example:6543/postgres?sslmode=require"

    def from_db(self, *args, stdout="", status=0, stderr="", url=URL, **environment):
        completed = subprocess.CompletedProcess([], status, stdout, stderr)
        with mock.patch.object(migrate.subprocess, "run", return_value=completed) as psql, \
                mock.patch.object(migrate.Worker, "call", lambda *args: self.app(*args)):
            result = self.script("--from-db", *(args or ["--account", ACCOUNT]), "--apply", MAPLE_DB_URL=url, **environment)
        return *result, psql

    def setUp(self):
        self.app = FakeApp()

    def test_the_connection_reaches_psql_only_through_its_environment(self):
        lines = [{"table": name, "row": row} for name, rows in source().items() for row in rows]
        stdout = "".join(json.dumps(line, ensure_ascii=False) + "\n" for line in lines)
        code, result, errors, psql = self.from_db(stdout=stdout, PGHOSTADDR="192.0.2.1", PGSERVICE="other")
        self.assertEqual((code, result and result["same"]), (0, 4), errors)
        arguments, environment = psql.call_args.args[0], psql.call_args.kwargs["env"]
        for secret in ("p@ss", "p%40ss", "postgresql://", "db.example", "reader", TOKEN):
            self.assertNotIn(secret, " ".join(arguments))
        self.assertEqual({key: value for key, value in environment.items() if key.startswith("PG")},
                         {"PGHOST": "db.example", "PGPORT": "6543", "PGUSER": "reader", "PGPASSWORD": "p@ss",
                          "PGDATABASE": "postgres", "PGSSLMODE": "require", "PGCLIENTENCODING": "UTF8"})
        self.assertFalse(environment.keys() & migrate.SECRETS)
        self.assertFalse([value for value in environment.values() if TOKEN in value or "p%40ss" in value])
        self.assertTrue(arguments[-1].startswith("BEGIN READ ONLY; SET LOCAL row_security = off; SELECT"))
        self.assertEqual(arguments[-1].count(f"IN ('{ACCOUNT}')"), 2)

    def test_psql_errors_are_not_repeated(self):
        code, _, errors, _ = self.from_db(status=2, stderr=f"could not connect: {self.URL}")
        self.assertEqual(code, 1)
        self.assertIn("psql exited with status 2", errors)
        self.assertNotIn("could not connect", errors)

    def test_a_missing_account_stops_the_run(self):
        self.assertIn("does not have every --account", self.from_db()[2])
        self.assertEqual(self.app.imports, [])

    def test_a_bad_database_url_is_refused_without_repeating_it(self):
        for url in ("", "mysql://db.example/hunter2", "postgresql:///hunter2", self.URL + "&service=hunter2",
                    "postgresql://reader:hunter2?x@db.example/postgres", "postgresql://reader@db.example:hunter2/postgres"):
            code, _, errors, psql = self.from_db(url=url)
            self.assertEqual(code, 1)
            self.assertIn("MAPLE_DB_URL", errors)
            self.assertNotIn("hunter2", errors)
            psql.assert_not_called()

    def test_wrong_arguments_are_refused_without_repeating_them(self):
        for args in ([self.URL], ["--db-url", self.URL], ["--account", "x' or 1=1"]):
            output = io.StringIO()
            with contextlib.redirect_stderr(output), self.assertRaises(SystemExit):
                migrate.main(["--from-db", "--user", USER, "--worker-url", RELAY, "--dry-run", *args])
            self.assertNotIn("p%40ss", output.getvalue())


if __name__ == "__main__":
    unittest.main()
