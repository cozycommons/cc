import contextlib
from email.message import Message
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import threading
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

    def test_read_topic_rejects_non_0600_file(self):
        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "topic"
            p.write_text("good-topic\n")
            os.chmod(p, 0o700)
            with self.assertRaises(vps_watch.Failure):
                vps_watch.read_topic(topic_file=p)

    def test_read_topic_handles_missing_linked_pipe_and_long_files(self):
        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "topic"
            self.assertIsNone(vps_watch.read_topic(topic_file=p))
            p.write_text("good-topic\n")
            os.chmod(p, 0o600)
            self.assertEqual(vps_watch.read_topic(topic_file=p), "good-topic")
            link = Path(folder) / "link"
            link.symlink_to(p)
            with self.assertRaises(OSError):
                vps_watch.read_topic(topic_file=link)
            pipe = Path(folder) / "pipe"
            os.mkfifo(pipe, 0o600)
            # Without O_NONBLOCK this would wait forever for a writer.
            with self.assertRaises(vps_watch.Failure):
                vps_watch.read_topic(topic_file=pipe)
            p.write_text("x" * 100_000)
            with self.assertRaises(vps_watch.Failure):
                vps_watch.read_topic(topic_file=p)

    def test_new_failure_alerts_during_another_outage(self):
        checks = ok_checks()
        checks["api_ready"] = {"status": "failed", "error": "HTTP 503", "ms": 1}
        checks["web_healthz"] = {"status": "failed", "error": "HTTP 502", "ms": 1}
        state = {"active": ["api_ready"], "sent": 1000, "pending": ["api_ready"], "at": 1000}
        # The second probe has failed once, so nothing new is confirmed yet.
        self.assertEqual(vps_watch.decide(state, checks, now=1300, finished=1301), ("failed", None))
        _, msg = vps_watch.decide(state, checks, now=1600, finished=1601)
        self.assertIn("web_healthz (HTTP 502)", msg)
        self.assertEqual(state["alerting"], ["api_ready", "web_healthz"])


class StatefulRunTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name) / "state.json"
        self.now = 10_000
        self.sent = []

    def run_once(self, *failing, topic="topic", deliver=True):
        checks = ok_checks()
        for name in failing:
            checks[name] = {"status": "failed", "error": "HTTP 503", "ms": 1}

        def notify(topic, message):
            if not deliver:
                raise OSError("offline")
            self.sent.append(message)

        self.now += 300
        with (
            patch.object(vps_watch, "sample", return_value=checks),
            patch.object(vps_watch, "notify", notify),
            patch.object(vps_watch, "read_topic", return_value=topic),
            patch.object(vps_watch.time, "time", return_value=self.now),
        ):
            result = vps_watch.run_watch(False, False, "unused", None, self.state)
        return result.get("notification"), json.loads(self.state.read_text())

    def test_undelivered_alerts_and_recoveries_are_tried_again(self):
        self.run_once("api_ready")
        for options, expected in (({"topic": None}, None), ({"deliver": False}, "failed")):
            outcome, state = self.run_once("api_ready", **options)
            self.assertEqual(outcome, expected)
            self.assertNotIn("active", state)
            self.assertNotIn("sent", state)
        outcome, state = self.run_once("api_ready")
        self.assertEqual((outcome, state["active"]), ("sent", ["api_ready"]))
        self.assertEqual(self.run_once(deliver=False)[1]["active"], ["api_ready"])
        outcome, state = self.run_once()
        self.assertEqual((outcome, state["active"]), ("sent", []))
        self.assertIn("recovered", self.sent[-1])

    def test_unconfirmed_failure_is_not_marked_as_alerted(self):
        self.run_once("api_ready")
        _, state = self.run_once("api_ready", "web_healthz")
        self.assertEqual(state["active"], ["api_ready"])
        self.assertNotIn("web_healthz", self.sent[-1])
        _, state = self.run_once("api_ready", "web_healthz")
        self.assertEqual(state["active"], ["api_ready", "web_healthz"])
        self.assertIn("web_healthz", self.sent[-1])
        self.assertEqual(len(self.sent), 2)


class ProbeTests(unittest.TestCase):
    def probe(self, kind, body, content_type):
        headers = Message()
        if content_type:
            headers["Content-Type"] = content_type
        response = io.BytesIO(body)
        response.status, response.headers = 200, headers
        with patch.object(vps_watch.HTTP, "open", return_value=response):
            vps_watch.probe_url("https://example.com/x", kind)

    def test_probe_kinds_match_the_production_endpoints(self):
        kinds = {name: kind for name, _, kind in vps_watch.PROBES}
        self.assertEqual((kinds["web_healthz"], kinds["crowdset_health"]), ("text_ok", "json_status_ok"))
        for kind, body, content_type in (
            ("text_ok", b"ok\n", "text/plain"),
            ("text_ok", b"ok", "Text/Plain; charset=utf-8"),
            ("json_status_ok", b'{"status": "ok"}', "application/json"),
            ("json_ready", b'{"status": "ready"}', "application/json"),
            ("json_ok", b'{"ok": true}', "application/json; charset=utf-8"),
            ("json_sha", b'{"git_sha": "abc"}', "application/json"),
        ):
            with self.subTest(kind=kind, content_type=content_type):
                self.probe(kind, body, content_type)

    def test_fallback_pages_and_wrong_bodies_fail(self):
        page = b"<!doctype html><title>Cozy</title>"
        for kind, body, content_type in (
            ("text_ok", page, "text/html"),
            ("text_ok", b"ok", "text/html"),
            ("text_ok", b"ok", None),
            ("text_ok", b"not ok", "text/plain"),
            ("text_ok", b"", "text/plain"),
            ("json_status_ok", page, "text/html"),
            ("json_status_ok", b'{"status": "ok"}', "text/html"),
            ("json_status_ok", b'{"status": "down"}', "application/json"),
            ("json_ok", b'{"ok": true}', "text/plain"),
        ):
            with self.subTest(kind=kind, body=body, content_type=content_type):
                with self.assertRaises(vps_watch.Failure):
                    self.probe(kind, body, content_type)

    def test_probes_run_at_the_same_time_and_keep_their_order(self):
        together = threading.Barrier(len(vps_watch.PROBES), timeout=5)

        def probe_url(url, kind, timeout=10):
            if kind != "online":
                together.wait()  # Breaks unless every probe is running at once.
            if kind == "json_ok":
                raise vps_watch.Failure("not ok")

        with patch.object(vps_watch, "probe_url", probe_url):
            checks = vps_watch.sample()
        self.assertEqual(list(checks), ["connectivity", *(name for name, _, _ in vps_watch.PROBES)])
        self.assertEqual({k for k, r in checks.items() if r["status"] == "failed"}, {"compute_health"})

    def test_the_alarm_is_long_enough_and_does_not_wait_for_a_stuck_probe(self):
        release = threading.Event()
        self.addCleanup(release.set)

        def probe_url(url, kind, timeout=10):
            if kind != "online":
                release.wait(20)

        alarms = []

        def alarm(seconds):
            alarms.append(seconds)
            if seconds:
                real_alarm(1)

        real_alarm = vps_watch.signal.alarm
        out = io.StringIO()
        started = vps_watch.time.monotonic()
        with patch.object(vps_watch, "probe_url", probe_url), patch.object(vps_watch.signal, "alarm", alarm), \
                contextlib.redirect_stdout(out):
            code = vps_watch.main(["--once", "--dry-run", "--json"])
        real_alarm(0)
        self.assertEqual((code, alarms), (1, [180, 0]))
        self.assertIn("run timed out", out.getvalue())
        self.assertLess(vps_watch.time.monotonic() - started, 10)


if __name__ == "__main__":
    unittest.main()
