import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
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
        self.attestation = (0, "")
        self.digest_output = (DIGEST + "\n", "")
        self.rollback_code = 0
        self.qos = (0, "tier 0\n")
        for name, value in changes.items():
            setattr(self, name, value)

    def run(self, args, timeout=60):
        args = [arg for arg in args if arg not in ("sudo", "-n")]
        self.calls.append(args)
        answer = self.answer(args)
        return answer if len(answer) == 3 else (*answer, "")

    def answer(self, args):
        head = args[:3]
        if head == ["docker", "buildx", "imagetools"]:
            return (0, *self.digest_output) if self.pullable else (1, "", "ERROR: denied\n")
        if head == ["gh", "attestation", "verify"]:
            return self.attestation[0], "", self.attestation[1]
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
        if head[:2] == ["cozy-rollback", "--rollback"]:
            return self.rollback_code, "Post-rollback health: ok (status=ready)\n"
        if head[:1] == ["cozy-rollback"]:
            return self.guard
        if head[:1] == ["timeout"]:
            if isinstance(self.qos, Exception):
                raise self.qos
            return self.qos
        raise AssertionError(args)

    def called(self, *prefix):
        return [call for call in self.calls if call[:len(prefix)] == list(prefix)]


class GhcrDeployTests(unittest.TestCase):
    def run_main(self, host, *argv, qos_script="/nonexistent/cozy-qos-apply.sh"):
        out, err = io.StringIO(), io.StringIO()
        free = iter([5000, 5000, 4800])
        with patch.object(ghcr, "QOS_SCRIPT", qos_script), patch.object(ghcr, "run", host.run), patch.object(ghcr, "fetch_attestation_bundles", lambda _d: [{"mediaType": "application/vnd.dev.sigstore.bundle+json"}]), patch.object(ghcr.time, "sleep"), patch.object(
            ghcr.shutil, "disk_usage", lambda path: SimpleNamespace(free=next(free) * ghcr.MIB)
        ), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = ghcr.main(["backend", *argv])
        return code, out.getvalue(), err.getvalue()

    def assert_unchanged(self, host):
        self.assertEqual(host.called("cozy-env"), [])
        self.assertEqual(host.called("coolify", "deploy"), [])

    def assert_restored(self, host):
        self.assertEqual(
            host.called("cozy-env")[-1],
            ["cozy-env", "configure-registry", "backend", "--image", IMAGE, "--tag", "sha-ba9876543210", "--apply"],
        )
        self.assertEqual(len(host.called("cozy-env")), 2)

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
                self.assertEqual(self.run_main(host, *argv, "--apply")[0], ghcr.UNCHANGED)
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
        self.assertEqual(code, ghcr.UNCHANGED)
        self.assertIn("denied", err)
        self.assertEqual(host.called("coolify"), [])

    def test_unexpected_digest_stops_before_coolify(self):
        host = Host()
        self.assertEqual(self.run_main(host, "--tag", TAG, "--digest", OTHER, "--apply")[0], ghcr.UNCHANGED)
        self.assertEqual(host.called("coolify"), [])

    def test_digest_must_be_the_whole_of_stdout(self):
        for stdout in ("", f"warning {OTHER}\n{DIGEST}\n", f"{DIGEST}0\n"):
            with self.subTest(stdout=stdout):
                host = Host(digest_output=(stdout, DIGEST))
                code, _, err = self.run_main(host, "--tag", TAG, "--apply")
                self.assertEqual(code, ghcr.UNCHANGED)
                self.assertIn("no digest", err)
                self.assertEqual(host.called("coolify"), [])
        host = Host(digest_output=(DIGEST + "\n", f"warning: {OTHER}\n"))
        code, out, _ = self.run_main(host, "--tag", TAG)
        self.assertEqual(code, 0)
        self.assertIn(f"Digest: {DIGEST}\n", out)

    def test_provenance_is_required_before_coolify(self):
        host = Host()
        self.assertEqual(self.run_main(host, "--tag", TAG, "--apply")[0], 0)
        gh_calls = host.called("gh")
        self.assertEqual(len(gh_calls), 1)
        self.assertEqual(gh_calls[0][:5], ["gh", "attestation", "verify", f"oci://{IMAGE}@{DIGEST}", "--bundle"])
        self.assertTrue(gh_calls[0][5].endswith("/bundle.jsonl"))
        self.assertEqual(gh_calls[0][6:], [
            "--repo", "cozycommons/cc",
            "--signer-workflow", "cozycommons/cc/.github/workflows/publish-commons-images.yml",
            "--source-ref", "refs/heads/main",
        ])
        order = [call[0] for call in host.calls]
        self.assertLess(order.index("gh"), order.index("coolify"))
        host = Host(attestation=(1, "Error: no attestations found\n"))
        code, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertEqual(code, ghcr.UNCHANGED)
        self.assertIn("no valid build provenance", err)
        self.assertEqual(host.called("coolify"), [])
        self.assert_unchanged(host)

    def test_skipping_provenance_is_explicit_and_loud(self):
        host = Host(attestation=(1, "Error: no attestations found\n"))
        code, _, err = self.run_main(host, "--tag", TAG, "--apply", "--skip-attestation")
        self.assertEqual(code, 0)
        self.assertIn("provenance was NOT checked", err)
        self.assertEqual(host.called("gh"), [])

    def test_app_that_still_builds_from_source_is_refused(self):
        host = Host(build_pack="dockerfile")
        code, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertEqual(code, ghcr.UNCHANGED)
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

    def qos_script(self, mode=0o700):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = os.path.join(folder.name, "cozy-qos-apply.sh")
        os.close(os.open(path, os.O_CREAT | os.O_WRONLY, mode))
        return path

    def test_healthy_deploy_reapplies_qos_last(self):
        host, script = Host(), self.qos_script()
        code, _, err = self.run_main(host, "--tag", TAG, "--apply", qos_script=script)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(host.calls[-1], ["timeout", "60", script, "--apply"])
        self.assertEqual(len(host.called("timeout")), 1)

    def test_qos_needs_an_installed_script_and_a_healthy_deploy(self):
        for script in ("/nonexistent/cozy-qos-apply.sh", self.qos_script(mode=0o600)):
            host = Host()
            code, _, err = self.run_main(host, "--tag", TAG, "--apply", qos_script=script)
            self.assertEqual((code, err), (0, ""))
            self.assertEqual(host.called("timeout"), [])
        script = self.qos_script()
        for host, argv, expected in (
            (Host(), [], 0),
            (Host(statuses=["failed"]), ["--apply"], 1),
            (Host(running_digest=OTHER), ["--apply"], 1),
        ):
            self.assertEqual(self.run_main(host, "--tag", TAG, *argv, qos_script=script)[0], expected)
            self.assertEqual(host.called("timeout"), [])

    def test_qos_failure_only_warns(self):
        for qos, reason in (
            ((1, "", "cozy-qos: could not write memory.low for abcdefghijklmnopqrstuvwx-1\n"),
             "could not write memory.low for <uuid>-1"),
            ((124, ""), "exit code 124"),
            (ghcr.Failure("sudo -n timeout 60 timed out"), "timed out"),
            (PermissionError("denied"), "PermissionError"),
        ):
            with self.subTest(qos=qos):
                host = Host(qos=qos)
                code, out, err = self.run_main(host, "--tag", TAG, "--apply", qos_script=self.qos_script())
                self.assertEqual(code, 0)
                self.assertIn("backend: healthy on", out)
                self.assertIn("Warning: container QoS was not reapplied", err)
                self.assertIn(reason, err)
                self.assertEqual(host.called("cozy-rollback", "--rollback"), [])
                self.assertEqual(len(host.called("cozy-env")), 1)

    def test_recovered_rollback_is_still_a_failed_deploy(self):
        output = "backend: triggering automatic rollback to sha-ba98765\nbackend: rollback recovery ok\n"
        # cozy-rollback reports the rollback on stderr.
        host = Host(guard=(0, "", output))
        code, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertEqual(code, 1)
        self.assertIn("rollback recovered", err)
        self.assert_restored(host)
        self.assertEqual(host.called("cozy-rollback", "--rollback"), [])

    def test_failed_or_stuck_deployment_is_not_hidden_by_the_old_healthy_release(self):
        host = Host(statuses=["failed"])
        code, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertEqual(code, 1)
        self.assertIn("deployment failed", err)
        self.assert_restored(host)
        host = Host(statuses=["in_progress"])
        code, _, err = self.run_main(host, "--tag", TAG, "--apply", "--deploy-timeout", "0")
        self.assertEqual(code, 1)
        self.assertIn("still in_progress after 0s", err)
        self.assertTrue(host.called("cozy-rollback"))

    def test_tag_that_moved_during_the_deploy_rolls_back_and_restores(self):
        host = Host(running_digest=OTHER)
        code, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertEqual(code, 1)
        self.assertIn("no longer matches", err)
        self.assertEqual(host.called("cozy-rollback", "--rollback"), [[
            "cozy-rollback", "--rollback", "backend", "--commit", "sha-ba9876543210",
            "--apply", "--timeout", "90",
        ]])
        self.assert_restored(host)
        self.assertGreater(len(host.calls) - 1, host.calls.index(host.called("cozy-rollback", "--rollback")[0]))

    def test_mismatch_without_an_immutable_previous_tag_uses_the_newest_other_release(self):
        for previous in ("main", TAG, "", None):
            with self.subTest(previous=previous):
                host = Host(running_digest=OTHER, previous_tag=previous, rollback_code=1)
                code, _, err = self.run_main(host, "--tag", TAG, "--apply")
                self.assertEqual(code, 1)
                self.assertIn("rollback failed", err)
                self.assertNotIn("--commit", host.called("cozy-rollback", "--rollback")[0])

    def test_reference_is_reviewed_by_hand_when_it_cannot_be_restored(self):
        host = Host(statuses=["failed"], previous_tag=TAG)
        _, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertIn(f"Coolify still points at {IMAGE}:{TAG}", err)
        self.assertEqual(len(host.called("cozy-env")), 1)

    def test_unexpected_error_after_the_switch_still_restores(self):
        for error in (ValueError("odd"), KeyboardInterrupt()):
            with self.subTest(error=error):
                host = Host()
                with patch.object(ghcr, "wait_for_deployment", side_effect=error):
                    code, _, err = self.run_main(host, "--tag", TAG, "--apply")
                self.assertEqual(code, 1)
                self.assertIn(type(error).__name__, err)
                self.assert_restored(host)

    def test_errors_hide_service_uuids(self):
        uuid = "abcdefghijklmnopqrstuvwx"
        failed = SimpleNamespace(returncode=1, stdout="", stderr=f"no app {uuid}\n")
        with patch.object(ghcr.subprocess, "run", return_value=failed):
            with self.assertRaises(ghcr.Failure) as caught:
                ghcr.coolify("deploy", "uuid", uuid)
        self.assertNotIn(uuid, str(caught.exception))
        expired = ghcr.subprocess.TimeoutExpired("coolify", 60)
        with patch.object(ghcr.subprocess, "run", side_effect=expired):
            with self.assertRaises(ghcr.Failure) as caught:
                ghcr.coolify("deploy", "uuid", uuid)
        self.assertNotIn(uuid, str(caught.exception))

    def test_refused_configuration_never_deploys(self):
        host = Host(configure_code=1)
        code, _, err = self.run_main(host, "--tag", TAG, "--apply")
        self.assertEqual(code, 1)
        self.assertIn("refused", err)
        self.assertIn(f"--image {IMAGE} --tag sha-ba9876543210 --apply", err)
        self.assertEqual(host.called("coolify", "deploy"), [])


if __name__ == "__main__":
    unittest.main()
