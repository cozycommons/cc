import contextlib
import fcntl
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ghcr_sync", Path(__file__).with_name("ghcr-sync.py"))
ghcr_sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ghcr_sync)

DIGEST_A = "sha256:" + "a" * 64
DIGEST_B = "sha256:" + "b" * 64


DIGEST_C = "sha256:" + "c" * 64
SHA = "711f9a9b27b839034cf1393cd6d9173f3488caf8"
TAG = "sha-711f9a9b27b8"


class LatestReleaseTests(unittest.TestCase):
    def resolve(self, manifest=None, env=f"IMAGE_SHA={SHA}", tag_digest=DIGEST_A, child=None):
        self.urls = []

        def fake_ghcr(url, token=None, accept=None):
            self.urls.append(url)
            if "ghcr.io/token" in url:
                return {}, {"token": "tok"}
            if url.endswith("/manifests/main"):
                return {"Docker-Content-Digest": DIGEST_A}, manifest or {"config": {"digest": DIGEST_C}}
            if url.endswith(f"/manifests/{DIGEST_B}"):
                return {}, child
            if url.endswith(f"/blobs/{DIGEST_C}"):
                return {}, {"config": {"Env": [env]}}
            if url.endswith(f"/manifests/{TAG}"):
                return {"Docker-Content-Digest": tag_digest}, {}
            raise AssertionError(f"unexpected {url}")

        with patch.object(ghcr_sync, "ghcr_json", fake_ghcr):
            return ghcr_sync.latest_release("commons-web")

    def test_resolves_immutable_sha_tag_from_image_config(self):
        self.assertEqual(self.resolve(), (TAG, DIGEST_A))
        index = {"manifests": [{"digest": DIGEST_B, "platform": {"architecture": "amd64"}}]}
        self.assertEqual(self.resolve(index, child={"config": {"digest": DIGEST_C}}), (TAG, DIGEST_A))

    def test_never_falls_back_to_the_moving_main_tag(self):
        for problem, changes in (
            ("does not match", {"tag_digest": DIGEST_B}),
            ("does not match", {"tag_digest": None}),
            ("does not name the commit", {"env": "IMAGE_SHA=unknown"}),
            ("invalid commons-web config digest", {"manifest": {"layers": []}}),
        ):
            with self.subTest(changes=changes), self.assertRaisesRegex(RuntimeError, problem):
                self.resolve(**changes)

    def test_digests_are_checked_before_they_reach_a_url(self):
        for bad in ("sha256:short", f"{DIGEST_B}/../../other", DIGEST_B + "\n", None, 7):
            index = {"manifests": [{"digest": bad, "platform": {"architecture": "amd64"}}]}
            for manifest in (index, {"config": {"digest": bad}}):
                with self.subTest(manifest=manifest), self.assertRaisesRegex(RuntimeError, "invalid"):
                    self.resolve(manifest)
                self.assertEqual(len(self.urls), 2)


class GhcrSyncTests(unittest.TestCase):
    def sync(self, state_dir, digest, code=0, current="sha-000000000000", now=1000):
        """Run one sync and return (exit code, the deployments it started)."""
        deployed = []
        app = {"build_pack": "dockerimage", "docker_registry_image_tag": current}
        with (
            patch.object(ghcr_sync, "coolify_app", return_value=app),
            patch.object(ghcr_sync, "latest_release", return_value=(TAG, digest)),
            patch.object(ghcr_sync, "run_deploy", lambda a, t, d: deployed.append(d) or code),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            return ghcr_sync.sync_app("frontend", state_dir, apply=True, now=now), deployed

    def test_failed_digest_is_not_retried_until_a_newer_release_succeeds(self):
        with tempfile.TemporaryDirectory() as folder:
            state_file = Path(folder) / "frontend.json"
            self.assertEqual(self.sync(folder, DIGEST_A), (0, [DIGEST_A]))
            self.assertEqual(self.sync(folder, DIGEST_B, code=1), (1, [DIGEST_B]))
            state = json.loads(state_file.read_text())
            self.assertEqual((state["digest"], state["failed_digest"]), (DIGEST_A, DIGEST_B))
            for _ in range(3):
                self.assertEqual(self.sync(folder, DIGEST_B, code=1), (0, []))
            self.assertEqual(self.sync(folder, DIGEST_C), (0, [DIGEST_C]))
            self.assertEqual(json.loads(state_file.read_text()), {"tag": TAG, "digest": DIGEST_C})

    def test_a_check_that_failed_before_any_change_backs_off_and_retries(self):
        with tempfile.TemporaryDirectory() as folder:
            state_file = Path(folder) / "frontend.json"
            # First pre-deploy check failure sets a 60s backoff
            self.assertEqual(
                self.sync(folder, DIGEST_B, code=ghcr_sync.DEPLOY_UNCHANGED, now=1000),
                (3, [DIGEST_B]),
            )
            state = json.loads(state_file.read_text())
            self.assertEqual(state["unchanged_digest"], DIGEST_B)
            self.assertEqual(state["unchanged_attempts"], 1)
            self.assertEqual(state["unchanged_until"], 1060)
            # Inside backoff window: skipped cleanly without hammering GitHub API
            self.assertEqual(
                self.sync(folder, DIGEST_B, code=ghcr_sync.DEPLOY_UNCHANGED, now=1030),
                (0, []),
            )
            # After backoff expires: retried with doubled backoff (120s)
            self.assertEqual(
                self.sync(folder, DIGEST_B, code=ghcr_sync.DEPLOY_UNCHANGED, now=1060),
                (3, [DIGEST_B]),
            )
            state = json.loads(state_file.read_text())
            self.assertEqual(state["unchanged_attempts"], 2)
            self.assertEqual(state["unchanged_until"], 1180)
            # A newer digest bypasses the backoff immediately and clears it on success
            self.assertEqual(self.sync(folder, DIGEST_C, code=0, now=1070), (0, [DIGEST_C]))
            self.assertEqual(json.loads(state_file.read_text()), {"tag": TAG, "digest": DIGEST_C})

    def test_second_run_exits_cleanly_while_the_lock_is_held(self):
        with tempfile.TemporaryDirectory() as folder:
            state_dir = Path(folder) / "state"
            out = io.StringIO()
            with patch.object(ghcr_sync, "sync_app", return_value=0) as sync, contextlib.redirect_stdout(out):
                with ghcr_sync.take_lock(state_dir):
                    self.assertEqual(ghcr_sync.main(["frontend", "--state-dir", str(state_dir), "--apply"]), 0)
                    sync.assert_not_called()
                    self.assertIn("another run holds the lock", out.getvalue())
                self.assertEqual(ghcr_sync.main(["frontend", "--state-dir", str(state_dir)]), 0)
                sync.assert_called_once()
            # The lock is released afterwards and is private.
            with open(state_dir / "lock") as handle:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual((state_dir / "lock").stat().st_mode & 0o777, 0o600)

    def test_app_list_survives_an_update_banner_with_brackets(self):
        output = "[notice] version {1.2} is available\n" + json.dumps([{"name": "frontend"}])
        with patch.object(ghcr_sync.subprocess, "check_output", return_value=output):
            self.assertEqual(ghcr_sync.coolify_app("frontend"), {"name": "frontend"})
        with self.assertRaises(RuntimeError):
            ghcr_sync.parse_cli_json("no payload [here]")

    def test_sync_skips_non_dockerimage_and_up_to_date_and_deploys_new_digest(self):
        with tempfile.TemporaryDirectory() as folder:
            state_dir = Path(folder)
            # Non-dockerimage app is skipped cleanly
            with patch.object(ghcr_sync, "coolify_app", return_value={"build_pack": "dockerfile"}):
                self.assertEqual(ghcr_sync.sync_app("frontend", state_dir, apply=True), 0)

            # New release triggers deploy and writes state
            deployed = []
            app = {"build_pack": "dockerimage", "docker_registry_image_tag": "sha-000000000000"}
            with (
                patch.object(ghcr_sync, "coolify_app", return_value=app),
                patch.object(ghcr_sync, "latest_release", return_value=("sha-711f9a9b27b8", DIGEST_B)),
                patch.object(ghcr_sync, "run_deploy", lambda a, t, d: deployed.append((a, t, d)) or 0),
            ):
                self.assertEqual(ghcr_sync.sync_app("frontend", state_dir, apply=True), 0)
            self.assertEqual(deployed, [("frontend", "sha-711f9a9b27b8", DIGEST_B)])
            self.assertEqual(json.loads((state_dir / "frontend.json").read_text())["digest"], DIGEST_B)

            # Same tag + digest is a no-op
            deployed.clear()
            app["docker_registry_image_tag"] = "sha-711f9a9b27b8"
            with (
                patch.object(ghcr_sync, "coolify_app", return_value=app),
                patch.object(ghcr_sync, "latest_release", return_value=("sha-711f9a9b27b8", DIGEST_B)),
                patch.object(ghcr_sync, "run_deploy", lambda a, t, d: deployed.append((a, t, d)) or 0),
            ):
                self.assertEqual(ghcr_sync.sync_app("frontend", state_dir, apply=True), 0)
            self.assertEqual(deployed, [])


if __name__ == "__main__":
    unittest.main()
