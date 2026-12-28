import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("vps_watch", Path(__file__).with_name("vps-watch.py"))
vps_watch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vps_watch)


def ok_checks():
    return {
        "connectivity": {"status": "ok", "ms": 10},
        "api_ready": {"status": "ok", "ms": 20},
        "web_healthz": {"status": "ok", "ms": 20},
        "web_version": {"status": "ok", "ms": 20},
        "compute_health": {"status": "ok", "ms": 20},
        "crowdset_health": {"status": "ok", "ms": 20},
    }


class VpsWatchTests(unittest.TestCase):
    def test_stateful_debounce_alerts_on_second_failure_and_recovers(self):
        state = {}
        failing = ok_checks()
        failing["api_ready"] = {"status": "failed", "error": "HTTP 503", "ms": 15}

        # First failure records pending, does not alert yet
        status, msg = vps_watch.decide(state, failing, now=1000, finished=1001)
        self.assertEqual((status, msg), ("failed", None))

        # Second consecutive failure alerts
        status, msg = vps_watch.decide(state, failing, now=1300, finished=1301)
        self.assertEqual(status, "failed")
        self.assertIn("api_ready (HTTP 503)", msg)
        state["active"] = ["api_ready"]
        state["sent"] = 1300

        # Recovery notifies once
        status, msg = vps_watch.decide(state, ok_checks(), now=1600, finished=1601)
        self.assertEqual(status, "ok")
        self.assertIn("recovered", msg.lower())

    def test_offline_connectivity_returns_unknown_without_alert(self):
        state = {"pending": ["api_ready"], "at": 1000}
        checks = ok_checks()
        checks["connectivity"] = {"status": "failed", "error": "request or response error", "ms": 5}
        status, msg = vps_watch.decide(state, checks, now=1200, finished=1201)
        self.assertEqual((status, msg), ("unknown", None))
        self.assertNotIn("pending", state)

    def test_once_mode_notifies_from_env_topic_on_failure(self):
        failing = ok_checks()
        failing["compute_health"] = {"status": "failed", "error": "HTTP 503", "ms": 50}
        sent = []
        with (
            patch.object(vps_watch, "sample", return_value=failing),
            patch.object(vps_watch, "notify", lambda topic, msg: sent.append((topic, msg))),
            patch.dict(os.environ, {"TEST_TOPIC": "cozy-topic-99"}),
        ):
            res = vps_watch.run_watch(
                dry=False, once=True, topic_file=None, topic_env="TEST_TOPIC", state_file="/tmp/unused"
            )
        self.assertEqual(res["status"], "failed")
        self.assertEqual(res["notification"], "sent")
        self.assertEqual(sent[0][0], "cozy-topic-99")
        self.assertIn("compute_health (HTTP 503)", sent[0][1])

    def test_read_topic_rejects_world_readable_file(self):
        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "topic"
            p.write_text("good-topic\n")
            os.chmod(p, 0o644)
            with self.assertRaises(vps_watch.Failure):
                vps_watch.read_topic(topic_file=p)


if __name__ == "__main__":
    unittest.main()
