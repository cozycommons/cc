from contextlib import redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("offsite-backup.py")
spec = importlib.util.spec_from_file_location("offsite_backup", SCRIPT)
offsite = importlib.util.module_from_spec(spec)
spec.loader.exec_module(offsite)

TEST_FIXTURE_INPUT = "synthetic-test-fixture-value-only"


def database(path, table):
    connection = sqlite3.connect(path)
    connection.execute(f"CREATE TABLE {table} (id TEXT)")
    connection.execute(f"INSERT INTO {table} VALUES ('one')")
    connection.commit()
    connection.close()


class OffsiteBackupTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.umask, os.umask(0o077))
        self.root = Path(folder.name).resolve()
        self.out = self.root / "out"
        self.input_file = self.root / "fixture"
        self.input_file.write_text(TEST_FIXTURE_INPUT + "\n")
        self.input_file.chmod(0o600)
        self.compute = self.root / "jobs.sqlite3"
        database(self.compute, "jobs")
        self.volumes = self.root / "volumes"
        self.chat = self.archive("volume-abc-board-data-200.tar.gz")

    def archive(self, name, content=None):
        path = self.volumes / "team-0" / "abc" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        board = self.root / "board.sqlite"
        if content is None:
            board.unlink() if board.exists() else None
            database(board, "messages")
        else:
            board.write_bytes(content)
        with tarfile.open(path, "w:gz") as tar:
            tar.add(board, arcname="board.sqlite")
        return path

    def run_cli(self, *args):
        out = io.StringIO()
        with redirect_stdout(out):
            code = offsite.main([
                "--passphrase-file", str(self.input_file), "--out-dir", str(self.out),
                "--compute-db", str(self.compute), "--volume-dir", str(self.volumes), *args,
            ])
        self.assertNotIn(TEST_FIXTURE_INPUT, out.getvalue())
        return code, json.loads(out.getvalue())

    def refused(self, text, *args):
        code, report = self.run_cli(*args)
        self.assertEqual(code, 1, report)
        self.assertIn(text, report["error"])

    def bundles(self):
        return sorted(path.name for path in self.out.iterdir()) if self.out.exists() else []

    def test_bundle_round_trip(self):
        old = self.archive("volume-abc-board-data-100.tar.gz")
        os.utime(old, (1, 1))
        self.archive("volume-other-app-300.tar.gz")
        code, report = self.run_cli("--verify-decrypt")
        self.assertEqual(code, 0, report)
        self.assertTrue(report["decrypt_verified"])
        bundle = Path(report["bundle"])
        self.assertEqual(self.bundles(), [bundle.name])
        self.assertEqual(bundle.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.out.stat().st_mode & 0o777, 0o700)
        self.assertEqual(report["sha256"], hashlib.sha256(bundle.read_bytes()).hexdigest())
        chat, compute = sorted(report["files"])
        self.assertEqual(chat, f"chat/{self.chat.name}")
        self.assertRegex(compute, r"^compute/compute-jobs-\w+\.sqlite3$")
        self.assertEqual(report["files"][chat]["sha256"], hashlib.sha256(self.chat.read_bytes()).hexdigest())
        for plaintext in (b"CREATE TABLE", b"compute-jobs", b"manifest.json", TEST_FIXTURE_INPUT.encode()):
            self.assertNotIn(plaintext, bundle.read_bytes())

        code, report = self.run_cli("--verify-decrypt", str(bundle))
        self.assertEqual((code, len(report["files"])), (0, 2))
        self.assertEqual(self.bundles(), [bundle.name])

    def test_documented_manual_restore(self):
        bundle = self.run_cli()[1]["bundle"]
        folder = self.root / "restore"
        folder.mkdir()
        subprocess.run(["tar", "-xf", bundle, "-C", str(folder)], check=True)
        subprocess.run(
            ["openssl", "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "600000", "-md", "sha256",
             "-in", str(folder / "payload.tar.gz.enc"), "-out", str(folder / "payload.tar.gz"),
             "-pass", f"file:{self.input_file}"], check=True,
        )
        with tarfile.open(folder / "payload.tar.gz") as tar:
            self.assertEqual(tar.extractfile(f"chat/{self.chat.name}").read(), self.chat.read_bytes())

    def test_changed_bundle_or_wrong_passphrase_is_refused(self):
        bundle = Path(self.run_cli()[1]["bundle"])
        good = bundle.read_bytes()
        with tarfile.open(bundle) as tar:
            offset = tar.getmember(offsite.PAYLOAD).offset_data
        broken = bytearray(good)
        broken[offset + 100] ^= 1
        bundle.write_bytes(broken)
        self.refused("wrong passphrase, or the bundle was changed", "--verify-decrypt", str(bundle))
        bundle.write_bytes(good[: offset + 10])
        self.refused("not readable", "--verify-decrypt", str(bundle))
        bundle.write_bytes(good)
        self.input_file.write_text("another-synthetic-fixture-value\n")
        self.refused("wrong passphrase", "--verify-decrypt", str(bundle))

    def test_passphrase_file_must_be_private(self):
        self.input_file.chmod(0o640)
        self.refused("mode-0600")
        self.input_file.chmod(0o600)
        for text in ("short\n", "", TEST_FIXTURE_INPUT + "\nsecond line\n", TEST_FIXTURE_INPUT + "\r\n"):
            self.input_file.write_text(text)
            self.refused("one line")
        self.input_file.write_text(TEST_FIXTURE_INPUT)
        with patch.object(offsite.os, "geteuid", return_value=os.geteuid() + 1):
            self.refused("owned by")
        target = self.root / "real"
        self.input_file.rename(target)
        self.refused("cannot open")
        self.input_file.symlink_to(target)
        self.refused("cannot open")
        self.assertEqual(self.bundles(), [])

    def test_passphrase_never_reaches_argv_or_environment(self):
        calls = []
        real = subprocess.Popen

        def spy(command, **options):
            calls.append((command, options.get("env")))
            return real(command, **options)

        with patch.object(offsite.subprocess, "Popen", spy):
            self.assertEqual(self.run_cli("--verify-decrypt")[0], 0)
        self.assertEqual(len(calls), 2)
        self.assertNotIn(TEST_FIXTURE_INPUT, repr(calls))

    def test_keeps_seven_bundles_and_other_files(self):
        self.out.mkdir(mode=0o700)
        for day in range(1, 10):
            (self.out / f"cozy-offsite-2020010{day}T000000Z.tar").write_bytes(b"old")
        (self.out / "notes.tar").write_bytes(b"keep")
        code, report = self.run_cli()
        self.assertEqual((code, report["pruned"]), (0, 3))
        names = self.bundles()
        self.assertEqual(len(names), 8)
        self.assertIn("notes.tar", names)
        self.assertIn("cozy-offsite-20200104T000000Z.tar", names)
        self.assertNotIn("cozy-offsite-20200103T000000Z.tar", names)
        for keep in ("0", "8", "-1"):
            with self.assertRaises(SystemExit), patch("sys.stderr", io.StringIO()):
                self.run_cli("--keep", keep)

    def test_coolify_database_is_never_a_source(self):
        dumps = self.root / "coolify-db-hostdockerinternal"
        dumps.mkdir()
        shutil.copy(self.chat, dumps / self.chat.name)
        self.refused("Coolify's database", "--volume-dir", str(dumps))
        self.archive("volume-coolify-db-board-data-900.tar.gz")
        self.refused("Coolify's database")
        self.refused("Coolify's database", "--chat-glob", "*coolify-db*")
        self.assertEqual(self.bundles(), [])

    def test_unusable_sources_leave_no_bundle(self):
        self.refused("Compute database was not found", "--compute-db", str(self.root / "missing"))
        self.refused("no Cozy Chat volume archive", "--chat-glob", "nothing-*")
        os.utime(self.chat, (1, 1))
        self.refused("old, the limit is 192h")
        # Raising the limit must also reach the restore check, which has its own default.
        weeks = time.time() - 300 * 3600
        os.utime(self.chat, (weeks, weeks))
        checked = offsite.load_verify_backups().verify_volume_archive
        self.assertFalse(checked(self.chat.parent, self.chat.name)["ok"])
        self.assertEqual(self.run_cli("--max-chat-age-hours", "400")[0], 0)
        for bundle in self.bundles():
            (self.out / bundle).unlink()
        self.chat.unlink()
        self.archive(self.chat.name, content=b"")
        empty = self.root / "empty.sqlite3"
        database(empty, "other")
        self.refused("integrity check", "--compute-db", str(empty))
        self.assertEqual(self.bundles(), [])

    def test_open_output_directory_is_refused(self):
        self.out.mkdir()
        self.out.chmod(0o755)
        self.refused("open to other users")

    def test_upload_hook(self):
        copy = f"import shutil, sys; shutil.copy(sys.argv[1], {str(self.root / 'uploaded')!r})"
        code, report = self.run_cli("--fridge-cmd", f'{sys.executable} -c "{copy}"')
        self.assertEqual((code, report["uploaded"]), (0, True))
        self.assertEqual((self.root / "uploaded").read_bytes(), Path(report["bundle"]).read_bytes())

    def test_upload_is_not_a_shell_and_failure_keeps_the_bundle(self):
        marker = self.root / "marker"
        self.refused("local bundle was kept", "--fridge-cmd", f"false {{bundle}} ; touch {marker}")
        self.assertFalse(marker.exists())
        self.assertEqual(len(self.bundles()), 1)

    def test_encryption_failure_leaves_no_bundle(self):
        with patch.object(offsite, "CIPHER", ("enc", "-not-a-cipher")):
            self.refused("encryption failed")
        self.assertEqual(self.bundles(), [])

    def test_works_under_the_installed_names(self):
        installed = self.root / "sbin"
        installed.mkdir()
        shutil.copy(SCRIPT, installed / "cozy-offsite-backup")
        shutil.copy(SCRIPT.with_name("verify-backups.py"), installed / "cozy-verify-backups")
        result = subprocess.run(
            [sys.executable, str(installed / "cozy-offsite-backup"), "--passphrase-file", str(self.input_file),
             "--out-dir", str(self.out), "--compute-db", str(self.compute), "--volume-dir", str(self.volumes)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(sorted(path.name for path in installed.iterdir()),
                         ["cozy-offsite-backup", "cozy-verify-backups"])


if __name__ == "__main__":
    unittest.main()
