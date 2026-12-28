import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/migrate_maple.py"
spec = importlib.util.spec_from_file_location("migrate_maple", SCRIPT)
migrate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migrate)

USER = "10000000-0000-4000-8000-000000000001"
ACCOUNT = "20000000-0000-4000-8000-000000000001"
SECRET = "f" * 64


def account():
    return {"id": ACCOUNT, "label": "laptop", "token_hash": SECRET, "token_prefix": "ccm_abcdefgh",
            "owner_user_id": None, "created_at": "2026-11-01T00:00:00.123456+00:00"}


def run(n):
    return {"id": str(n), "user_id": ACCOUNT, "run_id": f"{n:064x}", "producer": "exp", "map": "Pig Beach",
            "seconds": 1800, "received_at": "2026-11-02T00:00:00.5+00:00"}


class FakeApp:
    """Keeps what it is sent, two runs to a page."""

    def __init__(self):
        self.accounts, self.runs, self.imports = {}, {}, []

    def __call__(self, base, user, token, path, body=None):
        assert (user, token) == (USER, "secret")
        if body is not None:
            self.imports.append((path, body["tables"]))
            if "readonly=1" not in path:
                for row in body["tables"].get(migrate.ACCOUNTS, []):
                    self.accounts[row["id"]] = {**row, "owner_user_id": user, "revoked_at": None,
                                                "created_at": "2026-11-01T00:00:00.123Z"}
                for row in body["tables"].get(migrate.RUNS, []):
                    self.runs[row["run_id"]] = {**row, "seconds": 1800.0, "received_at": "2026-11-02T00:00:00.500Z"}
            return {}
        after = path.partition("after=")[2]
        rows = [self.runs[key] for key in sorted(self.runs) if key > after]
        return {"tables": {migrate.ACCOUNTS: list(self.accounts.values()), migrate.RUNS: rows[:2]},
                "next": rows[1]["run_id"] if len(rows) > 2 else None}


class MigrateTest(unittest.TestCase):
    def migrate(self, app, source, mode):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "maple.json"
            path.write_text(json.dumps(source), encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with mock.patch.object(migrate, "call", app), mock.patch.dict(os.environ, {"MIGRATION_TOKEN": "secret"}), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = migrate.main(["--input", str(path), "--user", USER, "--worker-url", "http://127.0.0.1:8787", mode])
        self.assertNotIn(SECRET, out.getvalue() + err.getvalue())
        return code, json.loads(out.getvalue()) if out.getvalue() else err.getvalue()

    def source(self, runs=120):
        return {migrate.ACCOUNTS: [account()], migrate.RUNS: [run(n) for n in range(1, runs + 1)]}

    def test_dry_run_writes_nothing(self):
        app = FakeApp()
        code, result = self.migrate(app, self.source(), "--dry-run")
        self.assertEqual((code, result["missing"], app.accounts, app.runs), (0, 121, {}, {}))
        self.assertTrue(all(path.endswith("?readonly=1") and tables[migrate.ACCOUNTS] for path, tables in app.imports))

    def test_apply_batches_and_reads_everything_back(self):
        app = FakeApp()
        code, result = self.migrate(app, self.source(), "--apply")
        self.assertEqual((code, result["same"], result["missing"], result["different"]), (0, 121, 0, 0))
        self.assertEqual([len(tables.get(migrate.RUNS, [])) for _, tables in app.imports], [0, 50, 50, 20])

    def test_a_changed_run_fails_unless_it_is_newer(self):
        app = FakeApp()
        self.migrate(app, self.source(3), "--apply")
        accounts, runs = app.accounts, {(ACCOUNT, key): dict(row) for key, row in app.runs.items()}
        first = runs[(ACCOUNT, f"{1:064x}")]
        first["seconds"] = 1
        self.assertEqual(migrate.compare(self.source(3), accounts, runs)["different"], 1)
        first["received_at"] = "2026-11-03T00:00:00.000Z"
        self.assertEqual(migrate.compare(self.source(3), accounts, runs)["newer"], 1)

    def test_large_rows_split_by_size(self):
        rows = [{"map": "x" * 60_000} for _ in range(7)]
        self.assertEqual([len(batch) for batch in migrate.batches(rows)], [3, 3, 1])

    def test_only_a_local_address_is_used(self):
        for url in ("https://maple.cozycommons.dev", "http://127.0.0.1.evil.test:1", "http://127.0.0.1:1/x"):
            with self.assertRaises(migrate.argparse.ArgumentTypeError):
                migrate.local_url(url)

    def test_refuses_an_empty_export(self):
        self.assertEqual(self.migrate(FakeApp(), {migrate.ACCOUNTS: [], migrate.RUNS: []}, "--apply")[0], 1)


if __name__ == "__main__":
    unittest.main()
