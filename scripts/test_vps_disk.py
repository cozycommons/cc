import unittest

from types import SimpleNamespace
from unittest.mock import patch

from scripts import vps_disk
from scripts.vps_disk import GIB, obsolete


def row(number, repo="a" * 24):
    return f"{repo}:{number:040x} image{number} 2026-01-{number:02d} 00:00:00 +0000 UTC"


class PressureTests(unittest.TestCase):
    def run_guard(self, used, free, flag="--guard"):
        disk = SimpleNamespace(used=used * GIB, free=free * GIB)
        with (
            patch("sys.argv", ["cozy-disk", flag]),
            patch.object(vps_disk.shutil, "disk_usage", return_value=disk),
            patch.object(vps_disk.os.path, "ismount", return_value=True),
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
        import json
        import subprocess
        import tempfile
        from pathlib import Path

        web = Path(__file__).resolve().parents[1] / "projects/commons/web"
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            pages = [root / page for page in ("index.html", "fantasy.html")]
            for page in pages:
                page.write_text((web / page.name).read_text())
            for commit in ("", "runtime"):
                subprocess.run(
                    ["sh", web / "stamp-version.sh"],
                    cwd=root,
                    env={"IMAGE_SHA": "built", "SOURCE_COMMIT": commit},
                    check=True,
                )
                version = json.loads((root / "version.json").read_text())
                self.assertEqual(version["git_sha"], commit or "built")
                for page in pages:
                    self.assertIn(
                        f'name="cozy-build" content="{commit or "built"}"',
                        page.read_text(),
                    )
            result = subprocess.run(
                ["sh", web / "stamp-version.sh"],
                cwd=root,
                env={"SOURCE_COMMIT": 'bad"markup'},
                capture_output=True,
            )
            self.assertNotEqual(result.returncode, 0)
