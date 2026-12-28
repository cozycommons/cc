import contextlib
import importlib.util
import io
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("migrations", Path(__file__).with_name("migrations.py"))
migrations = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migrations)
runner = migrations.runner

RECEIPT = "create or replace function public.fridge_release_readiness() returns boolean as $$ perform 1 from fridge_schema_migrations where version = %d; %s $$;"


class ShippedMigrationTests(unittest.TestCase):
    def test_repository_is_aligned(self):
        self.assertEqual(migrations.check(), [])

    def test_version_is_the_newest_filename(self):
        for family in runner.FAMILIES:
            with self.subTest(family=family):
                self.assertEqual(runner.latest_version(family), int(runner.migration_files(family)[-1].name[:4]))


class MigrationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        for name, value in (("ROOT", self.root), ("FAMILIES", {
            "dice": ("migrations", ("dice", "analytics"), "dice_a"),
            "beli": ("migrations", ("beli",), "beli_a"),
            "cc_mcp": ("cc_mcp/migrations", ("cc_mcp",), "cc_mcp_a"),
            "fridge": ("fridge/migrations", ("fridge",), "fridge_a"),
        })):
            patcher = patch.object(runner, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.write("migrations/0001_dice_a.sql", "CREATE TABLE public.dice_a (id int);")
        self.write("migrations/0002_beli_a.sql", "create table if not exists beli_a (id int);")
        self.write("migrations/dice_schema_contract.sql", "select 'dice_a';")
        self.write("migrations/beli_schema_contract.sql", "select 'beli_a';")
        self.write("cc_mcp/migrations/0001_cc_mcp_a.sql", """
            create table public.cc_mcp_a (id int);
            alter table public.cc_mcp_a enable row level security;
            revoke all on public.cc_mcp_a from public, anon, authenticated;
            select 1 from public.cc_mcp_schema_migrations where version = 1;""")
        self.write("cc_mcp/migrations/cc_mcp_schema_contract.sql", "select 'cc_mcp_a';")
        self.write("fridge/migrations/0001_fridge_a.sql", "CREATE TABLE public.fridge_a (id int); ALTER TABLE public.fridge_a ENABLE ROW LEVEL SECURITY;" + RECEIPT % (1, "'fridge_a'"))
        self.write("fridge/migrations/fridge_schema_contract.sql", "select public.fridge_release_readiness();")

    def write(self, path, text):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def git(self, *args):
        subprocess.run(["git", "-C", str(self.root), "-c", "user.name=t", "-c", "user.email=t@example.test", *args], check=True, capture_output=True)

    def ship(self):
        self.git("init", "-q", "-b", "main")
        self.git("add", "-A")
        self.git("commit", "-qm", "shipped")

    def assert_error(self, *words, ref=None):
        errors = migrations.check(ref)
        self.assertTrue(any(all(word in error for word in words) for error in errors), errors)

    def test_fixture_is_aligned(self):
        self.assertEqual(migrations.check(), [])

    def test_unowned_and_misnamed_files_fail(self):
        for name in ("0003_chefs_a.sql", "003_dice_short.sql", "0003-dice-dash.sql"):
            with self.subTest(name=name):
                self.write(f"migrations/{name}", "select 1;")
                self.assert_error(name, "no declared owner")
                (self.root / "migrations" / name).unlink()
        self.write("newapp/migrations/0001_newapp_a.sql", "select 1;")
        self.assert_error("newapp/migrations/0001_newapp_a.sql", "no declared owner")

    def test_families_in_one_directory_cannot_share_a_number(self):
        self.write("migrations/0002_dice_b.sql", "select 1;")
        self.assert_error("0002 twice", "0002_beli_a.sql", "0002_dice_b.sql")

    def test_missing_contract_or_migrations_fail(self):
        (self.root / "migrations/beli_schema_contract.sql").unlink()
        (self.root / "migrations/0002_beli_a.sql").unlink()
        self.assert_error("beli_schema_contract.sql is missing")
        self.assert_error("beli has no migrations")

    def test_new_table_needs_the_contract(self):
        self.write("migrations/0003_dice_b.sql", """create table public.dice_b (id int);
            create function public.dice_b_readiness() returns void as $$ begin perform 'dice_b'; end $$;""")
        self.assert_error("0003_dice_b.sql creates dice_b")
        self.write("migrations/dice_schema_contract.sql", "select 'dice_a'; -- select public.dice_b_readiness();")
        self.assert_error("0003_dice_b.sql creates dice_b")
        self.write("migrations/dice_schema_contract.sql", "select 'dice_a'; select public.dice_b_readiness();")
        self.assertEqual(migrations.check(), [])

    def test_contract_follows_renamed_and_redefined_readiness(self):
        self.write("migrations/0003_dice_b.sql", """create table public.dice_b (id int);
            alter function public.dice_readiness() rename to dice_old_readiness;
            create function public.dice_readiness() returns void as $$ perform public.dice_old_readiness(); $$;""")
        self.write("migrations/0001_dice_a.sql", """create table public.dice_a (id int);
            create function public.dice_readiness() returns void as $$ perform 'dice_a', 'dice_b'; $$;""")
        self.write("migrations/dice_schema_contract.sql", "select public.dice_readiness();")
        self.assertEqual(migrations.check(), [])
        self.write("migrations/0004_dice_c.sql", "create or replace function public.dice_old_readiness() returns void as $$ perform 'dice_a'; $$;")
        self.assert_error("0003_dice_b.sql creates dice_b")

    def test_dropped_tables_need_no_attestation(self):
        self.write("migrations/0003_dice_b.sql", "create table public.dice_b (id int);")
        self.write("migrations/0004_dice_c.sql", "drop table if exists public.dice_b;")
        self.assertEqual(migrations.check(), [])

    def test_connector_and_fridge_rules(self):
        self.write("cc_mcp/migrations/0002_cc_mcp_b.sql", "create table public.cc_mcp_b (id int); alter table public.cc_mcp_b enable row level security;")
        self.assert_error("cc_mcp_b must enable RLS and revoke")
        self.assert_error("0002_cc_mcp_b.sql must attest its own receipt, version 2")
        self.write("fridge/migrations/0002_fridge_b.sql", "CREATE TABLE public.fridge_b (id int);" + RECEIPT % (1, "'fridge_a','fridge_b'"))
        self.assert_error("fridge_b has no row level security")
        self.assert_error("0002_fridge_b.sql must attest its own receipt, version 2")

    def test_shipped_files_cannot_change(self):
        self.write("migrations/prerequisites/0001_dice_a.sql", "select 1;")
        self.ship()
        self.write("migrations/0001_dice_a.sql", "create table public.dice_a (id bigint);")
        self.write("migrations/prerequisites/0001_dice_a.sql", "select 2;")
        (self.root / "migrations/0002_beli_a.sql").rename(self.root / "migrations/0003_beli_a.sql")
        for path in ("migrations/0001_dice_a.sql", "migrations/prerequisites/0001_dice_a.sql", "migrations/0002_beli_a.sql"):
            self.assert_error(f"{path} has shipped", ref="main")
        self.assertEqual(migrations.check(), [])

    def test_number_must_follow_what_the_base_shipped_meanwhile(self):
        self.ship()
        self.git("branch", "feature")
        self.write("migrations/0004_dice_other.sql", "select 1;")
        self.git("add", "-A")
        self.git("commit", "-qm", "another pull request")
        self.git("checkout", "-q", "feature")
        self.write("migrations/0003_dice_mine.sql", "select 1;")
        self.assert_error("0003_dice_mine.sql would leave a gap", "Renumber it to 0005", ref="main")
        # Beli keeps its own receipts, so a lower number there leaves no gap.
        (self.root / "migrations/0003_dice_mine.sql").rename(self.root / "migrations/0003_beli_mine.sql")
        self.assertEqual(migrations.check("main"), [])
        self.assertEqual((migrations.next_version("dice"), migrations.next_version("dice", "main")), (4, 5))

    def test_a_family_added_since_the_base_passes(self):
        self.ship()
        runner.FAMILIES["trips"] = ("trips/migrations", ("trips",), "trips_a")
        self.write("trips/migrations/0001_trips_a.sql", "select 1;")
        self.write("trips/migrations/trips_schema_contract.sql", "select 1;")
        self.assertEqual(migrations.check("main"), [])

    def test_next_prints_only_the_number_to_stdout(self):
        out, err = io.StringIO(), io.StringIO()
        with patch("sys.argv", ["migrations.py", "next", "beli"]), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            migrations.main()
        self.assertEqual(out.getvalue(), "0003\n")
        self.assertIn("migrations/beli_schema_contract.sql", err.getvalue())

    def test_an_unknown_base_fails_the_check(self):
        self.ship()
        with patch("sys.argv", ["migrations.py", "check", "--base", "missing"]), contextlib.redirect_stderr(io.StringIO()) as err:
            with self.assertRaises(SystemExit) as exit_:
                migrations.main()
        self.assertEqual(exit_.exception.code, 2)
        self.assertIn("Cannot compare with missing", err.getvalue())


if __name__ == "__main__":
    unittest.main()
