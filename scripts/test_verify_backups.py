import importlib.util
import io
import os
from pathlib import Path
import sqlite3
import tarfile
import tempfile
import unittest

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
            self.assertEqual(res["sqlite_integrity"].get("board.sqlite"), "ok")


if __name__ == "__main__":
    unittest.main()
