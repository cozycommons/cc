import importlib.util
import io
import os
from pathlib import Path
import sqlite3
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "verify_backups", Path(__file__).with_name("verify-backups.py")
)
verify_backups = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify_backups)


class VerifyBackupsTests(unittest.TestCase):
    def test_coolify_dump_freshness_and_size_checks_metadata_only(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            self.assertFalse(verify_backups.check_coolify_dumps(root)["ok"])
            dump = root / "pg-dump-coolify-1000-test.dmp"
            dump.write_bytes(b"0" * (2 * 1024 * 1024))
            os.utime(dump, (10000, 10000))
            fresh = verify_backups.check_coolify_dumps(root, max_age_hours=24, now=10000 + 3600)
            self.assertTrue(fresh["ok"])
            self.assertEqual(fresh["count"], 1)
            stale = verify_backups.check_coolify_dumps(root, max_age_hours=24, now=10000 + 40 * 3600)
            self.assertFalse(stale["ok"])

    def test_sqlite_snapshot_restore_drill_and_retention(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            db = root / "jobs.sqlite3"
            con = sqlite3.connect(db)
            con.execute("CREATE TABLE jobs (id TEXT PRIMARY KEY, state TEXT)")
            con.execute("INSERT INTO jobs VALUES ('j1', 'succeeded')")
            con.commit()
            con.close()

            snap_dir = root / "snaps"
            for i in range(4):
                p = snap_dir / f"compute-jobs-2026120{i}T000000Z.sqlite3"
                snap_dir.mkdir(exist_ok=True)
                p.write_bytes(b"old")
                os.utime(p, (1000 + i, 1000 + i))

            res = verify_backups.snapshot_and_verify_sqlite(db, snapshot_dir=snap_dir, keep=3)
            self.assertTrue(res["ok"])
            self.assertEqual(res["integrity"], "ok")
            self.assertEqual(res["tables"]["jobs"], 1)
            self.assertEqual(len(list(snap_dir.glob("compute-jobs-*.sqlite3"))), 3)

    def test_volume_archive_restore_drill_checks_sqlite(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            db = root / "board.sqlite"
            con = sqlite3.connect(db)
            con.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY)")
            con.commit()
            con.close()

            archive = root / "volume-board-data-1.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                tar.add(db, arcname="data/board.sqlite")
                info = tarfile.TarInfo("data/readme.txt")
                payload = b"ok"
                info.size = len(payload)
                tar.addfile(info, io.BytesIO(payload))

            res = verify_backups.verify_volume_archive(root)
            self.assertTrue(res["ok"])
            self.assertEqual(res["sqlite_integrity"], {"data/board.sqlite": "ok"})

    def test_find_compute_db_prefers_host_bind_mount_and_fails_on_ambiguity(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            bind_db = root / "bind" / "jobs.sqlite3"
            bind_db.parent.mkdir()
            bind_db.write_bytes(b"db")
            vol_root = root / "volumes"
            vol_root.mkdir()
            with (
                patch.object(verify_backups, "DEFAULT_COMPUTE_DB", bind_db),
                patch.object(verify_backups, "DEFAULT_VOLUMES_ROOT", vol_root),
            ):
                self.assertEqual(verify_backups.resolve_compute_db(), (bind_db, None))
                self.assertEqual(verify_backups.find_compute_db(), bind_db)
                # If both bind mount and old Docker volume exist, fail closed until cleaned up or --compute-db passed
                vol_db = vol_root / "abc-compute-data" / "_data" / "jobs.sqlite3"
                vol_db.parent.mkdir(parents=True)
                vol_db.write_bytes(b"old")
                path, err = verify_backups.resolve_compute_db()
                self.assertIsNone(path)
                self.assertIn("ambiguous", err)
                self.assertIsNone(verify_backups.find_compute_db())
                self.assertEqual(verify_backups.resolve_compute_db(str(bind_db)), (bind_db, None))


def make_db(path, *statements):
    con = sqlite3.connect(path)
    for statement in statements or ("CREATE TABLE jobs (id INTEGER)",):
        con.execute(statement)
    con.commit()
    con.close()
    return path


class Folder(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()


class HostileArchiveTests(Folder):
    def archive(self, *members, name="volume.tar.gz"):
        """Write an archive from (name, bytes) pairs and ready-made TarInfo objects."""
        path = self.root / name
        with tarfile.open(path, "w:gz") as tar:
            for member in members:
                if isinstance(member, tarfile.TarInfo):
                    tar.addfile(member)
                    continue
                info = tarfile.TarInfo(member[0])
                info.size = len(member[1])
                info.mode = 0o777
                tar.addfile(info, io.BytesIO(member[1]))
        return path

    @staticmethod
    def special(name, kind, target=""):
        info = tarfile.TarInfo(name)
        info.type, info.linkname, info.mode = kind, target, 0o777
        return info

    def extract(self, *members):
        target = self.root / "extracted"
        target.mkdir()
        count = verify_backups.extract_regular_files(self.archive(*members), target)
        return target, count

    def test_only_regular_files_are_written_and_they_are_private(self):
        target, count = self.extract(
            self.special(".", tarfile.DIRTYPE), self.special("open", tarfile.DIRTYPE),
            ("a/b/file", b"data"), self.special("link", tarfile.SYMTYPE, "/etc/passwd"),
            self.special("hard", tarfile.LNKTYPE, "a/b/file"), self.special("pipe", tarfile.FIFOTYPE),
            self.special("device", tarfile.CHRTYPE), self.special("../outside", tarfile.SYMTYPE, "/etc"),
        )
        self.assertEqual(count, 8)
        found = {str(path.relative_to(target)): path.lstat().st_mode & 0o777 for path in target.rglob("*")}
        self.assertEqual(found, {"open": 0o700, "a": 0o700, "a/b": 0o700, "a/b/file": 0o600})

    def test_unsafe_paths_are_refused_without_writing_outside(self):
        for name in ("../escape", "a/../../escape", str(self.root / "absolute"), "../extracted-sibling/x", "."):
            with self.subTest(name=name):
                self.archive((name, b"x"))
                result = verify_backups.verify_volume_archive(self.root)
                self.assertFalse(result["ok"])
                self.assertIn("unsafe archive member", result["error"])
        self.assertEqual([path.name for path in self.root.iterdir()], ["volume.tar.gz"])

    def test_a_file_through_a_link_or_over_another_file_cannot_escape(self):
        victim = self.root / "victim"
        victim.mkdir()
        target, _ = self.extract(self.special("link", tarfile.SYMTYPE, str(victim)), ("link/file", b"x"))
        self.assertEqual(list(victim.iterdir()), [])
        self.assertTrue((target / "link/file").is_file())
        self.archive(("same", b"one"), ("same", b"two"))
        result = verify_backups.verify_volume_archive(self.root)
        self.assertEqual((result["ok"], result["error"]), (False, "archive could not be unpacked (FileExistsError)"))

    def test_member_and_size_limits(self):
        self.assertEqual(verify_backups.MAX_MEMBERS, 50_000)
        self.assertEqual(verify_backups.MAX_EXTRACTED_BYTES, 2 * 1024**3)
        self.archive(("a", b"x" * 60), ("b", b"x" * 60))
        for limit, value in (("MAX_MEMBERS", 1), ("MAX_EXTRACTED_BYTES", 100), ("MAX_EXTRACTED_BYTES", 200)):
            with self.subTest(limit=limit), patch.object(verify_backups, limit, value):
                result = verify_backups.verify_volume_archive(self.root)
                self.assertFalse(result["ok"])
                self.assertIn(f"more than {value}", result["error"])
        self.assertTrue(verify_backups.verify_volume_archive(self.root)["ok"])

    def test_truncated_archive_and_broken_database_are_reported(self):
        path = self.archive(("data/a/x.db", b"not a database" * 100), ("data/b/x.db", b""))
        result = verify_backups.verify_volume_archive(self.root)
        self.assertFalse(result["ok"])
        self.assertEqual(
            result["sqlite_integrity"], {"data/a/x.db": "unreadable (DatabaseError)", "data/b/x.db": "ok"}
        )
        path.write_bytes(path.read_bytes()[:-20])
        self.assertIn("could not be unpacked", verify_backups.verify_volume_archive(self.root)["error"])

    def test_old_or_linked_archives_fail(self):
        path = self.archive(("a", b"x"))
        os.utime(path, (1000, 1000))
        now = 1000 + 193 * 3600
        result = verify_backups.verify_volume_archive(self.root, now=now)
        self.assertFalse(result["ok"])
        self.assertIn("193.0h > 192.0h", result["error"])
        self.assertTrue(verify_backups.verify_volume_archive(self.root, now=now, max_age_hours=200)["ok"])
        links = self.root / "links"
        links.mkdir()
        (links / "volume.tar.gz").symlink_to(path)
        self.assertFalse(verify_backups.verify_volume_archive(links, now=2000)["ok"])


class SqliteTests(Folder):
    def test_odd_paths_and_table_names(self):
        folder = self.root / "a?mode=rwc#b%20c"
        folder.mkdir()
        db = make_db(folder / "jobs?x.sqlite3", "CREATE TABLE jobs (id INTEGER)",
                     'CREATE TABLE "odd"" name; --" (id INTEGER)')
        result = verify_backups.snapshot_and_verify_sqlite(db)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["tables"], {"jobs": 0, 'odd" name; --': 0})
        self.assertEqual([path.name for path in folder.iterdir()], ["jobs?x.sqlite3"])

    def test_untrusted_connections_are_read_only(self):
        con = verify_backups.open_untrusted_sqlite(make_db(self.root / "jobs.sqlite3"))
        self.addCleanup(con.close)
        self.assertEqual(con.execute("PRAGMA query_only").fetchone()[0], 1)
        self.assertEqual(con.execute("PRAGMA trusted_schema").fetchone()[0], 0)
        with self.assertRaises(sqlite3.OperationalError):
            con.execute("INSERT INTO jobs VALUES (1)")

    def test_symlinked_and_broken_databases_are_refused(self):
        link = self.root / "link.sqlite3"
        link.symlink_to(make_db(self.root / "jobs.sqlite3"))
        self.assertIsNone(verify_backups.find_compute_db(link))
        self.assertEqual(verify_backups.find_compute_db(self.root / "jobs.sqlite3"), self.root / "jobs.sqlite3")
        self.assertFalse(verify_backups.snapshot_and_verify_sqlite(link)["ok"])
        broken = self.root / "broken.sqlite3"
        broken.write_bytes(b"not a database" * 100)
        self.assertIn("restore failed", verify_backups.snapshot_and_verify_sqlite(broken)["error"])

    def test_snapshots_are_private_and_leave_no_partial_file(self):
        db = make_db(self.root / "jobs.sqlite3")
        snaps = self.root / "snaps"
        name = verify_backups.snapshot_and_verify_sqlite(db, snapshot_dir=snaps, keep=1)["snapshot"]
        self.assertEqual((snaps / name).stat().st_mode & 0o777, 0o600)
        self.assertEqual([path.name for path in snaps.iterdir()], [name])
        with patch.object(verify_backups.os, "replace", side_effect=OSError), self.assertRaises(OSError):
            verify_backups.snapshot_and_verify_sqlite(db, snapshot_dir=snaps)
        self.assertEqual([path.name for path in snaps.iterdir()], [name])

    def test_keep_must_leave_at_least_one_snapshot(self):
        db = make_db(self.root / "jobs.sqlite3")
        for keep in (0, -1):
            with self.assertRaises(ValueError):
                verify_backups.snapshot_and_verify_sqlite(db, snapshot_dir=self.root / "snaps", keep=keep)
            with patch("sys.stderr", io.StringIO()), self.assertRaises(SystemExit):
                verify_backups.main([f"--keep={keep}"])


if __name__ == "__main__":
    unittest.main()
