import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from scripts import vps_disk
from scripts.vps_disk import GIB, obsolete


def row(number, repo="a" * 24):
    return f"{repo}:{number:040x} image{number} 2026-01-{number:02d} 00:00:00 +0000 UTC"


class PressureTests(unittest.TestCase):
    def run_guard(self, used, free, flag="--guard", avail_mem=4 * GIB, unhealthy=()):
        disk = SimpleNamespace(used=used * GIB, free=free * GIB)
        with (
            patch("sys.argv", ["cozy-disk", flag, "--ntfy-topic-file", "/nonexistent"]),
            patch.object(vps_disk.shutil, "disk_usage", return_value=disk),
            patch.object(vps_disk.os.path, "ismount", return_value=True),
            patch.object(vps_disk, "available_memory_bytes", return_value=avail_mem),
            patch.object(vps_disk, "unhealthy_containers", return_value=list(unhealthy)),
            patch.object(vps_disk, "syslog"),
            patch.object(vps_disk, "docker") as docker,
        ):
            vps_disk.main()
            return docker

    def test_guard_only_reclaims_build_cache_under_pressure(self):
        self.run_guard(52, 20).assert_not_called()
        self.run_guard(60, 12, "--check").assert_not_called()
        for used, free in [(53, 19), (80, 20)]:
            self.run_guard(used, free).assert_called_once_with(
                "buildx", "prune", "-af", "--max-used-space", "2gb"
            )


class AlertingTests(unittest.TestCase):
    def test_dispatch_deduplicates_cools_down_and_recovers(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            topic_file = root / "topic"
            topic_file.write_text("cozy-test-topic-123\n")
            os.chmod(topic_file, 0o600)
            state_file = root / "state.json"
            sent = []

            def fake_send(topic, message, priority="high", title=""):
                sent.append((topic, message, priority, title))

            with patch.object(vps_disk, "send_ntfy", fake_send), patch.object(vps_disk, "syslog"):
                # Initial alert fires immediately
                self.assertEqual(
                    vps_disk.dispatch_alerts({"memory": "512 MiB"}, topic_file, state_file, now=1000),
                    "sent",
                )
                # Same alert within cooldown is suppressed
                self.assertIsNone(
                    vps_disk.dispatch_alerts({"memory": "512 MiB"}, topic_file, state_file, now=2000)
                )
                # Additional new alert breaks cooldown immediately
                self.assertEqual(
                    vps_disk.dispatch_alerts(
                        {"memory": "512 MiB", "containers": "unhealthy: api"},
                        topic_file,
                        state_file,
                        now=2500,
                    ),
                    "sent",
                )
                # Same alerts after cooldown re-notify
                self.assertEqual(
                    vps_disk.dispatch_alerts(
                        {"memory": "512 MiB", "containers": "unhealthy: api"},
                        topic_file,
                        state_file,
                        now=6200,
                    ),
                    "sent",
                )
                # Recovery clears active set and notifies once
                self.assertEqual(
                    vps_disk.dispatch_alerts({}, topic_file, state_file, now=6500),
                    "recovered",
                )
                self.assertIsNone(
                    vps_disk.dispatch_alerts({}, topic_file, state_file, now=7000)
                )

            self.assertEqual(len(sent), 4)
            self.assertIn("recovered", sent[-1][1].lower())
            self.assertEqual(json.loads(state_file.read_text())["active"], [])

    def test_topic_file_rejects_non_0600_permissions(self):
        with tempfile.TemporaryDirectory() as folder:
            topic_file = Path(folder) / "topic"
            topic_file.write_text("valid-topic\n")
            os.chmod(topic_file, 0o700)
            with self.assertRaises(ValueError):
                vps_disk.read_private_topic(topic_file)

    def test_available_memory_parses_proc_meminfo(self):
        with tempfile.TemporaryDirectory() as folder:
            meminfo = Path(folder) / "meminfo"
            meminfo.write_text("MemTotal:        8000000 kB\nMemAvailable:    1500000 kB\n")
            self.assertEqual(vps_disk.available_memory_bytes(meminfo), 1500000 * 1024)


class BackupRetentionTests(unittest.TestCase):
    def test_prune_old_backups_keeps_newest_and_respects_preview(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for idx in range(6):
                p = root / f"pg-dump-coolify-{1000 + idx}-abc.dmp"
                p.write_bytes(b"x")
                os.utime(p, (1000 + idx, 1000 + idx))
            (root / "unrelated.txt").write_text("keep")

            preview = vps_disk.prune_old_backups(root, keep=4, apply=False)
            self.assertEqual(len(preview), 2)
            self.assertEqual(len(list(root.glob("pg-dump-coolify-*.dmp"))), 6)

            pruned = vps_disk.prune_old_backups(root, keep=4, apply=True)
            self.assertEqual(len(pruned), 2)
            remaining = sorted(p.name for p in root.glob("pg-dump-coolify-*.dmp"))
            self.assertEqual(len(remaining), 4)
            self.assertIn("pg-dump-coolify-1005-abc.dmp", remaining)
            self.assertTrue((root / "unrelated.txt").exists())


class RetentionTests(unittest.TestCase):
    def test_keep_newer_active_previous_and_stopped(self):
        rows = [row(i) for i in (3, 1, 5, 4, 2)]
        self.assertEqual(
            list(obsolete(rows, {"image4", "image1"})), [row(2).split()[0]]
        )

    def test_skip_unmanaged_and_unreferenced_repositories(self):
        rows = [row(i, repo) for repo in ("postgres", "a" * 24) for i in range(1, 5)]
        self.assertEqual(list(obsolete(rows, set())), [])
        self.assertEqual(len(list(obsolete(rows, {"image4"}))), 2)

    def test_compose_services_have_separate_histories(self):
        rows = [
            row(i, "b" * 24 + suffix)
            for suffix in ("_web", "_api")
            for i in range(1, 4)
        ]
        self.assertEqual(len(list(obsolete(rows, {"image3"}))), 2)


class ReleaseStampTests(unittest.TestCase):
    def test_stamp_replaces_baked_version_and_rejects_markup(self):
        import subprocess

        web = Path(__file__).resolve().parents[1] / "projects/commons/web"
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            pages = [root / page for page in ("index.html", "fantasy.html")]
            for page in pages:
                page.write_text((web / page.name).read_text())
            for commit in ("", "HEAD", "runtime"):
                subprocess.run(
                    ["sh", web / "stamp-version.sh"],
                    cwd=root,
                    env={"IMAGE_SHA": "built", "SOURCE_COMMIT": commit},
                    check=True,
                )
                expected = "built" if commit in ("", "HEAD") else commit
                version = json.loads((root / "version.json").read_text())
                self.assertEqual(version["git_sha"], expected)
                for page in pages:
                    self.assertIn(
                        f'name="cozy-build" content="{expected}"',
                        page.read_text(),
                    )
            result = subprocess.run(
                ["sh", web / "stamp-version.sh"],
                cwd=root,
                env={"SOURCE_COMMIT": 'bad"markup'},
                capture_output=True,
            )
            self.assertNotEqual(result.returncode, 0)
