import contextlib
import importlib.util
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ghcr_deploy", Path(__file__).with_name("ghcr-deploy.py"))
ghcr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ghcr)

IMAGE = "ghcr.io/cozycommons/commons-backend"
TAG = "sha-0123456789ab"
DIGEST = "sha256:" + "a" * 64
OTHER = "sha256:" + "b" * 64


class Host:
    """Answers the commands ghcr-deploy runs and records them in order."""

    def __init__(self, **changes):
        self.calls = []
        self.pullable = True
        self.build_pack = "dockerimage"
        self.previous_tag = "sha-ba9876543210"
        self.statuses = ["queued", "finished"]
        self.guard = (0, "backend: healthy (status=ready)\n")
        self.running_digest = DIGEST
        self.configure_code = 0
        for name, value in changes.items():
            setattr(self, name, value)

    def run(self, args, timeout=60):
        args = [arg for arg in args if arg not in ("sudo", "-n")]
        self.calls.append(args)
        head = args[:3]
        if head == ["docker", "buildx", "imagetools"]:
            return (0, DIGEST + "\n") if self.pullable else (1, "ERROR: denied\n")
        if head == ["docker", "manifest", "inspect"]:
            return 0, "{}"
        if head == ["docker", "image", "ls"]:
            return 0, f"{TAG}\n{self.previous_tag}\n<none>\n"
        if head == ["docker", "image", "inspect"]:
            return 0, json.dumps([f"{IMAGE}@{self.running_digest}"])
        if head == ["coolify", "app", "list"]:
            app = {
                "uuid": "live-id", "name": "backend", "build_pack": self.build_pack,
                "docker_registry_image_name": IMAGE, "docker_registry_image_tag": self.previous_tag,
            }
            return 0, "A new version is available\n" + json.dumps([app])
        if head == ["coolify", "deploy", "uuid"]:
            return 0, json.dumps({"deployments": [{"message": "queued", "deployment_uuid": "run-2"}]})
        if head == ["coolify", "app", "deployments"]:
            status = self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]
            if status == "error":
                return 1, "connection reset"
            return 0, json.dumps([
                {"deployment_uuid": "run-1", "status": "finished"},
                {"deployment_uuid": "run-2", "status": status},
            ])
        if head[:2] == ["cozy-env", "configure-registry"]:
            return self.configure_code, "cozy-env: refused\n" if self.configure_code else "Verified\n"
        if head[:1] == ["cozy-rollback"]:
            return self.guard
        raise AssertionError(args)

    def called(self, *prefix):
        return [call for call in self.calls if call[:len(prefix)] == list(prefix)]


class GhcrDeployTests(unittest.TestCase):
    def run_main(self, host, *argv):
        out, err = io.StringIO(), io.StringIO()
        free = iter([5000, 5000, 4800])
        with patch.object(ghcr, "run", host.run), patch.object(ghcr.time, "sleep"), patch.object(
            ghcr.shutil, "disk_usage", lambda path: SimpleNamespace(free=next(free) * ghcr.MIB)
        ), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = ghcr.main(["backend", *argv])
        return code, out.getvalue(), err.getvalue()

    def assert_unchanged(self, host):
        self.assertEqual(host.called("cozy-env"), [])
        self.assertEqual(host.called("coolify", "deploy"), [])

    def test_app_names_map_to_their_images(self):
        self.assertEqual(ghcr.app_name("CROWDSET"), "Crowdset")
        self.assertEqual(ghcr.IMAGES["frontend"], "ghcr.io/cozycommons/commons-web")
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            ghcr.main(["other", "--tag", "main"])

    def test_bad_references_run_nothing(self):
        for argv in (
            ["--tag", "latest"],
            ["--tag", "sha-xyz1234"],
            ["--tag", "main\n"],
            ["--tag", TAG, "--image", "ghcr.io/cozycommons/commons-web"],
            ["--tag", TAG, "--image", "ghcr.io/other/commons-backend"],
            ["--tag", TAG, "--digest", "sha256:short"],
        ):
            with self.subTest(argv=argv):
                host = Host()
                self.assertEqual(self.run_main(host, *argv, "--apply")[0], 1)
                self.assertEqual(host.calls, [])

    def test_preview_is_the_default_and_changes_nothing(self):
        for argv in ([], ["--preview"]):
            host = Host()
            code, out, _ = self.run_main(host, "--tag", TAG, *argv)
            self.assertEqual(code, 0)
            self.assertIn(DIGEST, out)
            self.assertIn("Preview only", out)
            self.assertIn("sha-ba9876543210", out)
            self.assert_unchanged(host)

    def test_unpullable_image_stops_before_coolify(self):
        host = Host(pullable=False)
        code, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertEqual(code, 1)
        self.assertIn("denied", err)
        self.assertEqual(host.called("coolify"), [])

    def test_unexpected_digest_stops_before_coolify(self):
        host = Host()
        self.assertEqual(self.run_main(host, "--tag", TAG, "--digest", OTHER, "--apply")[0], 1)
        self.assertEqual(host.called("coolify"), [])

    def test_app_that_still_builds_from_source_is_refused(self):
        host = Host(build_pack="dockerfile")
        code, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertEqual(code, 1)
        self.assertIn("nothing changed", err)
        self.assert_unchanged(host)

    def test_apply_waits_for_the_release_before_the_health_gate(self):
        host = Host(statuses=["queued", "error", "in_progress", "finished"])
        code, out, err = self.run_main(host, "--tag", TAG, "--digest", DIGEST, "--apply")
        self.assertEqual((code, err), (0, ""))
        order = [call[0] + " " + call[1] for call in host.calls]
        self.assertLess(order.index("docker manifest"), order.index("coolify app"))
        self.assertLess(order.index("cozy-env configure-registry"), order.index("coolify deploy"))
        self.assertEqual(len(host.called("coolify", "app", "deployments")), 4)
        self.assertEqual(
            host.calls[-2],
            ["cozy-rollback", "--guard", "backend", "--auto-rollback", "--timeout", "90"],
        )
        self.assertIn(["--image", IMAGE, "--tag", TAG, "--apply"], [host.called("cozy-env")[0][3:]])
        self.assertIn("5000 -> 4800 MiB (-200 MiB)", out)
        self.assertRegex(out, r"Elapsed: \d+s")

    def test_recovered_rollback_is_still_a_failed_deploy(self):
        output = "backend: triggering automatic rollback to sha-ba98765\nbackend: rollback recovery ok\n"
        code, _, err = self.run_main(Host(guard=(0, output)), "--tag", TAG, "--apply")
        self.assertEqual(code, 1)
        self.assertIn("rollback recovered", err)
        self.assertIn(f"--image {IMAGE} --tag sha-ba9876543210 --apply", err)

    def test_failed_or_stuck_deployment_is_not_hidden_by_the_old_healthy_release(self):
        code, _, err = self.run_main(Host(statuses=["failed"]), "--tag", TAG, "--apply")
        self.assertEqual(code, 1)
        self.assertIn("deployment failed", err)
        host = Host(statuses=["in_progress"])
        code, _, err = self.run_main(host, "--tag", TAG, "--apply", "--deploy-timeout", "0")
        self.assertEqual(code, 1)
        self.assertIn("still in_progress after 0s", err)
        self.assertTrue(host.called("cozy-rollback"))

    def test_tag_that_moved_during_the_deploy_fails(self):
        code, _, err = self.run_main(Host(running_digest=OTHER), "--tag", "main", "--apply")
        self.assertEqual(code, 1)
        self.assertIn("no longer matches", err)

    def test_refused_configuration_never_deploys(self):
        host = Host(configure_code=1)
        code, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertEqual(code, 1)
        self.assertIn("refused", err)
        self.assertEqual(host.called("coolify", "deploy"), [])


if __name__ == "__main__":
    unittest.main()
