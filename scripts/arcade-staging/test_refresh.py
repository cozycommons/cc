import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import deploy
import stack


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(cwd), *args],
        text=True, capture_output=True, check=True,
    ).stdout.strip()


def commit_file(repo: Path, rel: str, content: str, message: str) -> str:
    target = repo / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    git(repo, "add", rel)
    git(repo, "commit", "-m", message)
    return git(repo, "rev-parse", "HEAD")


class RefreshHarnessTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.origin = self.root / "origin.git"
        self.author = self.root / "author"
        self.staging = self.root / "staging"
        git(self.root, "init", "--bare", str(self.origin))
        git(self.root, "clone", str(self.origin), str(self.author))
        git(self.author, "config", "user.email", "test@example.com")
        git(self.author, "config", "user.name", "Test")
        git(self.author, "checkout", "-b", "main")
        self.c1 = commit_file(self.author, "scripts/arcade-staging/stack.py", "v1\n", "init")
        git(self.author, "push", "-u", "origin", "main")
        git(self.origin, "symbolic-ref", "HEAD", "refs/heads/main")
        git(self.root, "clone", str(self.origin), str(self.staging))
        git(self.staging, "config", "user.email", "test@example.com")
        git(self.staging, "config", "user.name", "Test")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_detached_clean_fast_forwards_and_detects_script_change(self) -> None:
        git(self.staging, "checkout", "--quiet", "--detach", self.c1)
        c2 = commit_file(self.author, "README.md", "hello\n", "unrelated")
        git(self.author, "push", "origin", "main")

        clean, head, scripts_changed = stack.refresh_harness(str(self.staging), "origin/main")
        self.assertTrue(clean)
        self.assertEqual(head, c2)
        self.assertFalse(scripts_changed)

        c3 = commit_file(self.author, "scripts/arcade-staging/deploy.py", "v2\n", "script update")
        git(self.author, "push", "origin", "main")

        clean, head, scripts_changed = stack.refresh_harness(str(self.staging), "origin/main")
        self.assertTrue(clean)
        self.assertEqual(head, c3)
        self.assertTrue(scripts_changed)

    def test_detached_dirty_worktree_stays_untouched(self) -> None:
        git(self.staging, "checkout", "--quiet", "--detach", self.c1)
        (self.staging / "local.txt").write_text("wip\n", encoding="utf-8")
        commit_file(self.author, "scripts/arcade-staging/stack.py", "v2\n", "script update")
        git(self.author, "push", "origin", "main")

        clean, head, scripts_changed = stack.refresh_harness(str(self.staging), "origin/main")
        self.assertFalse(clean)
        self.assertEqual(head, self.c1)
        self.assertFalse(scripts_changed)
        self.assertTrue((self.staging / "local.txt").exists())

    def test_detached_non_ancestor_is_never_clobbered(self) -> None:
        git(self.staging, "checkout", "--quiet", "--detach", self.c1)
        local_commit = commit_file(self.staging, "experiment.txt", "exp\n", "local detached commit")
        commit_file(self.author, "scripts/arcade-staging/stack.py", "v2\n", "origin move")
        git(self.author, "push", "origin", "main")

        clean, head, scripts_changed = stack.refresh_harness(str(self.staging), "origin/main")
        self.assertTrue(clean)
        self.assertEqual(head, local_commit)
        self.assertFalse(scripts_changed)

    def test_tracked_branch_fast_forwards_and_reports_script_change(self) -> None:
        c2 = commit_file(self.author, "scripts/arcade-staging/stack.py", "v2\n", "script update")
        git(self.author, "push", "origin", "main")

        clean, head, scripts_changed = stack.refresh_harness(str(self.staging), "origin/main")
        self.assertTrue(clean)
        self.assertEqual(head, c2)
        self.assertTrue(scripts_changed)

    def test_deploy_refresh_scripts_reexec_guard(self) -> None:
        state = self.root / "state"
        state.mkdir()
        payload = json.dumps({"harness_clean": True, "harness": "abcdef1234567890", "scripts_changed": True})
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ARCADE_STAGING_REEXEC", None)
            with mock.patch.object(deploy, "run", return_value=payload):
                self.assertTrue(deploy.refresh_scripts(["wsl.exe"], "/stack.py", state))
        with mock.patch.dict(os.environ, {"ARCADE_STAGING_REEXEC": "1"}, clear=False):
            with mock.patch.object(deploy, "run") as mocked_run:
                self.assertFalse(deploy.refresh_scripts(["wsl.exe"], "/stack.py", state))
                mocked_run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
