import contextlib
from email.message import Message
import importlib.util
import io
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import urllib.error

spec = importlib.util.spec_from_file_location(
    "cozy_rollback", Path(__file__).with_name("cozy-rollback.py")
)
cozy_rollback = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cozy_rollback)

UUID = "abcdefghijklmnopqrstuvwx"
OLD, CURRENT = "b" * 40, "a" * 40
IMAGES = {
    "current": CURRENT,
    "images": [{"tag": CURRENT, "is_current": True}, {"tag": OLD, "is_current": False}],
}


class PickTests(unittest.TestCase):
    pick = staticmethod(cozy_rollback.pick_rollback_commit)

    def test_skips_current_and_selects_previous(self):
        self.assertEqual(self.pick(IMAGES), OLD)
        with self.assertRaises(RuntimeError):
            self.pick({"current": CURRENT, "images": IMAGES["images"][:1]})
        # Either sign that an image is current is enough.
        self.assertEqual(self.pick({"current": CURRENT, "images": [{"tag": CURRENT}, {"tag": OLD}]}), OLD)

    def test_moving_and_malformed_tags_are_never_chosen(self):
        images = [{"tag": tag} for tag in ("main", "latest", f"{OLD}-build", "--force", "", None, "sha-0123456789ab")]
        self.assertEqual(self.pick({"current": CURRENT, "images": images}), "sha-0123456789ab")

    def test_explicit_commit_needs_one_exact_match_that_is_not_current(self):
        self.assertEqual(self.pick(IMAGES, OLD), OLD)
        twice = {"current": CURRENT, "images": [{"tag": OLD}, {"tag": OLD}]}
        for data, commit in (
            (IMAGES, OLD[:12]), (IMAGES, CURRENT), (IMAGES, "c" * 40), (IMAGES, "main"),
            (IMAGES, "--help"), (IMAGES, OLD + "\n"), (twice, OLD),
        ):
            with self.subTest(commit=commit), self.assertRaises(RuntimeError):
                self.pick(data, commit)


class HealthTests(unittest.TestCase):
    def check(self, app, body, content_type):
        response = io.BytesIO(body)
        response.status, response.headers = 200, Message()
        response.headers["Content-Type"] = content_type
        with patch.object(cozy_rollback.HTTP, "open", return_value=response):
            return cozy_rollback.check_health(app)[0]

    def test_each_endpoint_accepts_only_its_own_answer(self):
        page = b"<!doctype html>"
        for app, body, content_type, healthy in (
            ("frontend", b"ok\n", "text/plain", True),
            ("frontend", page, "text/html", False),
            ("frontend", b"ok", "text/html", False),
            ("frontend", b"down", "text/plain", False),
            ("Crowdset", b'{"status": "ok"}', "application/json", True),
            ("Crowdset", b'{"status": "down"}', "application/json", False),
            ("Crowdset", page, "text/html", False),
            ("backend", b'{"status": "ready"}', "application/json", True),
            ("backend", b'{"status": "ok"}', "application/json", False),
            ("Compute", b'{"ok": true}', "application/json", True),
            ("Compute", b"[]", "application/json", False),
        ):
            with self.subTest(app=app, body=body, content_type=content_type):
                self.assertIs(self.check(app, body, content_type), healthy)

    def test_unregistered_apps_and_redirects_fail(self):
        self.assertEqual(cozy_rollback.check_health("other"), (False, "no health endpoint registered"))
        self.assertIsNone(cozy_rollback.NoRedirect().redirect_request(None, None, 302, "", {}, "https://x.example"))
        error = urllib.error.HTTPError("https://x.example", 302, "", Message(), io.BytesIO())
        with patch.object(cozy_rollback.HTTP, "open", side_effect=error):
            self.assertEqual(cozy_rollback.check_health("frontend"), (False, "HTTP 302"))


class CommandTests(unittest.TestCase):
    """Drives main() with a stand-in for the Coolify CLI and records everything in order."""

    def run_main(self, *argv, health=((True, "ok"),), images=IMAGES, name="backend", uuid=UUID, fail=()):
        self.events = []
        health = iter(health)

        def run(args, **options):
            self.assertEqual(options["timeout"], 60)
            self.events.append(args)
            if tuple(args[1:4]) in fail:
                return SimpleNamespace(returncode=1, stdout="", stderr="")
            payload = [{"uuid": uuid, "name": name}] if args[1:3] == ["app", "list"] else images
            return SimpleNamespace(returncode=0, stdout="[update] {1.2}\n" + json.dumps(payload), stderr="")

        def wait(app, deadline_seconds):
            self.events.append("wait")
            return next(health)

        out = io.StringIO()
        with (
            patch.object(cozy_rollback.subprocess, "run", run),
            patch.object(cozy_rollback, "wait_for_health", wait),
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(out),
        ):
            code = cozy_rollback.main(list(argv))
        self.assertNotIn(UUID, out.getvalue())
        return code, out.getvalue()

    def rollbacks(self):
        return [event for event in self.events if event[1:4] == ["app", "rollback", "run"]]

    def test_guard_reads_images_only_after_health_fails(self):
        code, out = self.run_main(
            "--guard", "backend", "--auto-rollback", health=[(False, "HTTP 503"), (True, "status=ready")]
        )
        self.assertEqual(code, 0)
        # ghcr-deploy looks for these words to tell a recovery from a healthy release.
        self.assertIn("triggering automatic rollback", out)
        self.assertEqual(self.events, [
            ["coolify", "app", "list", "--format", "json"],
            "wait",
            ["coolify", "app", "rollback", "images", UUID, "--format", "json"],
            ["coolify", "app", "rollback", "run", UUID, "--commit", OLD],
            "wait",
        ])
        self.assertEqual(self.run_main("--guard", "backend", "--auto-rollback")[0], 0)
        self.assertEqual(len(self.events), 2)
        self.assertEqual(self.run_main("--guard", "backend", health=[(False, "HTTP 503")])[0], 1)
        self.assertEqual(self.rollbacks(), [])

    def test_failed_recovery_has_its_own_exit_code(self):
        code, _ = self.run_main("--guard", "backend", "--auto-rollback", health=[(False, "x"), (False, "x")])
        self.assertEqual(code, 2)

    def test_rollback_previews_then_applies(self):
        code, out = self.run_main("--rollback", "backend")
        self.assertEqual((code, self.rollbacks()), (0, []))
        self.assertIn(f"rollback target {OLD}", out)
        self.assertEqual(self.run_main("--rollback", "backend", "--commit", OLD, "--apply")[0], 0)
        self.assertEqual(len(self.rollbacks()), 1)
        self.assertEqual(self.run_main("--rollback", "backend", "--commit", CURRENT, "--apply")[0], 1)
        self.assertEqual(self.rollbacks(), [])

    def test_unregistered_app_or_invalid_id_changes_nothing(self):
        for argv in (["--guard", "other", "--auto-rollback"], ["--rollback", "other", "--apply"]):
            code, out = self.run_main(*argv, name="other")
            self.assertEqual((code, self.rollbacks()), (1, []))
            self.assertNotIn("wait", self.events)
            self.assertIn("No health endpoint", out)
        for uuid in ("--help", "short", None):
            self.assertEqual(self.run_main("--rollback", "backend", "--apply", uuid=uuid)[0], 1)
            self.assertEqual(len(self.events), 1)
        for uuid, commit in (("--help", OLD), (UUID, "--force"), (UUID, "main")):
            with self.assertRaises(RuntimeError):
                cozy_rollback.execute_rollback(uuid, commit)

    def test_failures_never_show_the_service_id(self):
        for step in (("app", "rollback", "images"), ("app", "rollback", "run")):
            code, out = self.run_main("--rollback", "backend", "--apply", fail=[step])
            self.assertEqual(code, 1)
            self.assertIn(f"coolify {' '.join(step)} failed with exit code 1", out)
        code, out = self.run_main("--rollback", UUID[::-1])
        self.assertEqual(code, 1)
        self.assertNotIn(UUID[::-1], out)
        expired = subprocess.TimeoutExpired(["coolify", UUID], 60)
        with patch.object(cozy_rollback.subprocess, "run", side_effect=expired):
            with self.assertRaisesRegex(RuntimeError, "^coolify app rollback images timed out after 60s$"):
                cozy_rollback.rollback_images(UUID)


if __name__ == "__main__":
    unittest.main()
