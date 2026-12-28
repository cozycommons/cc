import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "cozy_rollback", Path(__file__).with_name("cozy-rollback.py")
)
cozy_rollback = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cozy_rollback)


class CozyRollbackTests(unittest.TestCase):
    def test_pick_rollback_commit_skips_current_and_selects_previous(self):
        rb = {
            "current": "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
            "images": [
                {"tag": "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111", "is_current": True},
                {"tag": "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222", "is_current": False},
            ],
        }
        self.assertEqual(
            cozy_rollback.pick_rollback_commit(rb),
            "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
        )
        self.assertEqual(
            cozy_rollback.pick_rollback_commit(rb, "bbbb2222"),
            "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
        )
        with self.assertRaises(RuntimeError):
            cozy_rollback.pick_rollback_commit({"current": "a", "images": [{"tag": "a", "is_current": True}]})

    def test_guard_triggers_auto_rollback_on_unhealthy_service(self):
        apps = [{"uuid": "u-api", "name": "backend"}]
        rb = {
            "current": "bad0000000000000000000000000000000000000",
            "images": [
                {"tag": "bad0000000000000000000000000000000000000", "is_current": True},
                {"tag": "good111111111111111111111111111111111111", "is_current": False},
            ],
        }
        health_results = [(False, "HTTP 503"), (True, "status=ready")]
        rolled = []

        def fake_coolify(*args):
            return apps if args[:2] == ("app", "list") else rb

        with (
            patch.object(cozy_rollback, "run_coolify", fake_coolify),
            patch.object(cozy_rollback, "wait_for_health", side_effect=health_results),
            patch.object(cozy_rollback, "execute_rollback", lambda u, c: rolled.append((u, c))),
        ):
            code = cozy_rollback.main(["--guard", "backend", "--auto-rollback", "--timeout", "1"])

        self.assertEqual(code, 0)
        self.assertEqual(rolled, [("u-api", "good111111111111111111111111111111111111")])

    def test_rollback_preview_does_not_execute(self):
        apps = [{"uuid": "u-web", "name": "frontend"}]
        rb = {
            "current": "aaaa",
            "images": [{"tag": "aaaa", "is_current": True}, {"tag": "bbbb", "is_current": False}],
        }
        with (
            patch.object(cozy_rollback, "run_coolify", side_effect=[apps, rb]),
            patch.object(cozy_rollback, "execute_rollback") as exec_rb,
        ):
            code = cozy_rollback.main(["--rollback", "frontend"])
        self.assertEqual(code, 0)
        exec_rb.assert_not_called()


if __name__ == "__main__":
    unittest.main()
