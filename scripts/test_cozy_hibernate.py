import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import http.client
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("cozy_hibernate", Path(__file__).with_name("cozy-hibernate.py"))
hib = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hib)

HOST = "game.example"
HTML = {"Accept": "text/html"}
COOKIE = {"Cookie": "session=1"}


class App(ThreadingHTTPServer):
    """A game server that can be switched off without giving up its port."""

    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), AppHandler)
        self.up = False
        self.health = {"idleSeconds": 5000}
        self.seen = []
        threading.Thread(target=self.serve_forever, args=(0.01,), daemon=True).start()


class AppHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if not self.server.up:
            status, answer = 500, b"down"
        elif self.path == "/health":
            status, answer = 200, json.dumps(self.server.health).encode()
        else:
            self.server.seen.append((self.command, self.path, body, dict(self.headers)))
            status, answer = (404 if self.path == "/missing" else 200), b"app:" + body
        self.send_response(status)
        self.send_header("Set-Cookie", "a=1")
        self.send_header("Set-Cookie", "b=2")
        if self.path == "/stream":
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.write(b"3\r\none\r\n3\r\ntwo\r\n0\r\n\r\n")
            return
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(answer)

    do_GET = do_POST = do_HEAD = reply


class FakeDocker:
    def __init__(self, app):
        self.app = app
        self.running = {"db": False, "web": False}
        self.healthy = True
        self.calls = []
        self.exit_codes = {}
        self.broken = set()
        self.db_checks_needed = 2
        self.starts = 0
        self.test = ["CMD-SHELL", "ready"]

    def inspect(self, name):
        if name not in self.running:
            raise hib.HibernateError("no such container")
        state = {"Running": self.running[name], "ExitCode": self.exit_codes.get(name, 0),
                 "StartedAt": str(self.starts)}
        if name == "web":
            state["Health"] = {"Status": "healthy" if self.healthy else "starting"}
        return {"State": state, "Config": {"Healthcheck": {"Test": self.test}},
                "NetworkSettings": {"Networks": {"proxy": {"IPAddress": "127.0.0.1"}}}}

    def start(self, name):
        self.calls.append(f"start {name}")
        if name in self.broken:
            return
        self.running[name] = True
        self.starts += 1
        if name == "web":
            if not self.running["db"] or self.db_checks_needed:
                raise AssertionError("the app was started before its database was ready")
            self.app.up = True

    def stop(self, name):
        self.calls.append(f"stop {name}")
        self.running[name] = False
        if name == "web":
            self.app.up = False

    def check(self, name, test):
        self.db_checks_needed = max(0, self.db_checks_needed - 1)
        return not self.db_checks_needed

    def all_up(self):
        self.running = {"db": True, "web": True}
        self.db_checks_needed = 0
        self.app.up = True


class HibernateTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.app = App()
        self.addCleanup(self.app.server_close)
        self.addCleanup(self.app.shutdown)
        self.docker = FakeDocker(self.app)
        self.config = {
            "title": "Game <One>", "hosts": [HOST], "containers": ["db", "web"], "network": "proxy",
            "port": self.app.server_port, "route_file": str(self.root / "game.yaml"),
            "wake_url": "http://192.0.2.1:18090", "open_paths": ["/avatar/"], "wake_seconds": 5,
        }
        self.stack = hib.Stack("game", self.config)
        for patcher in (patch.object(hib, "STATE_DIR", self.root / "state"), patch.object(hib, "DRAIN_SECONDS", 0),
                        contextlib.redirect_stderr(io.StringIO())):
            patcher.__enter__()
            self.addCleanup(patcher.__exit__, None, None, None)
        self.server = hib.WakeServer({"game": self.stack}, make=self.make)
        self.addCleanup(self.server.server_close)
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.eventually, lambda: self.server.unused(0))

    def make(self, stack=None, sleep=lambda seconds: time.sleep(0.001)):
        return hib.Controller(stack or self.stack, self.docker, sleep=sleep)

    def ask(self, method, path, body=None, headers=None, host=HOST):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=10)
        self.addCleanup(connection.close)
        connection.request(method, path, body, {"Host": host, **(headers or {})})
        reply = connection.getresponse()
        return reply.status, reply.read(), reply

    def priority(self):
        return json.loads(self.stack.route_file.read_text())["http"]["routers"]["cozy-hibernate-game"]["priority"]

    def eventually(self, check):
        deadline = time.monotonic() + 5
        while not check():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.01)

    # Waking

    def test_looking_at_a_sleeping_game_does_not_start_it(self):
        status, body, reply = self.ask("GET", "/auth?ticket=1", headers=HTML)
        self.assertEqual((status, reply.getheader("Cache-Control"), reply.getheader("Referrer-Policy")),
                         (200, "no-store", "no-referrer"))
        self.assertIn(b"Waking up Game &lt;One&gt;", body)
        self.assertEqual(self.ask("GET", "/health")[:2], (200, b'{"status":"asleep"}'))
        self.assertEqual(self.ask("GET", "/robots.txt")[0], 200)
        self.assertEqual(self.ask("GET", "/wp-login.php")[0], 503)
        self.assertEqual(self.ask("POST", "/gateway", b"x")[0], 503)
        self.assertEqual(self.ask("GET", hib.WAKE_PATH)[0], 404)
        self.assertEqual(self.ask("POST", hib.WAKE_PATH)[0], 404)
        self.assertEqual(self.ask("GET", "/", host="other.example")[0], 404)
        self.assertEqual(self.docker.calls, [])

    def test_the_waiting_page_wakes_the_database_first_and_then_the_game(self):
        self.assertEqual(self.ask("POST", hib.WAKE_PATH, headers={"X-Cozy-Wake": "1"})[0], 204)
        self.assertEqual(self.docker.calls, ["start db", "start web"])
        self.assertEqual(self.ask("GET", "/auth?ticket=1", headers=HTML)[1], b"app:")
        self.assertEqual(self.app.seen[0][1], "/auth?ticket=1")
        self.eventually(lambda: self.priority() == hib.PRIORITY_AWAKE)

    def test_an_open_game_client_continues_without_an_error(self):
        status, body, reply = self.ask("POST", "/gateway", b"plant" * 50_000, {**COOKIE, "X-Forwarded-For": "192.0.2.9"})
        self.assertEqual((status, body), (200, b"app:" + b"plant" * 50_000))
        self.assertEqual(reply.headers.get_all("Set-Cookie"), ["a=1", "b=2"])
        method, path, _, headers = self.app.seen[0]
        self.assertEqual((method, path, headers["Host"], headers["X-Forwarded-For"]), ("POST", "/gateway", HOST, "192.0.2.9"))
        self.assertEqual(len(self.app.seen), 1)

    def test_many_visitors_at_once_start_it_once(self):
        answers = []
        threads = [threading.Thread(target=lambda n=n: answers.append(self.ask("POST", "/gateway", b"%d" % n, COOKIE)[:2]))
                   for n in range(20)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(answers), sorted((200, b"app:%d" % n) for n in range(20)))
        self.assertEqual(self.docker.calls, ["start db", "start web"])

    def test_steady_traffic_does_not_keep_a_visitor_waiting(self):
        self.docker.all_up()
        with self.make().lock(exclusive=True):
            visit = threading.Thread(target=self.ask, args=("POST", "/gateway", b"x", COOKIE))
            visit.start()
            time.sleep(0.05)
        with self.make().lock(exclusive=False):  # somebody else's long download
            visit.join(3)
            self.assertFalse(visit.is_alive())

    def test_pictures_on_other_pages_wake_it_only_where_allowed(self):
        self.assertEqual(self.ask("GET", "/other/a.png")[0], 503)
        self.assertEqual(self.ask("GET", "/avatar/a.png")[0], 200)

    def test_answers_are_passed_on_unchanged(self):
        self.docker.all_up()
        self.assertEqual(self.ask("GET", "/stream")[:2], (200, b"onetwo"))
        self.assertEqual(self.ask("GET", "/missing")[:2], (404, b"app:"))
        self.assertEqual(self.ask("HEAD", "/page")[:2], (200, b""))
        self.assertEqual(self.ask("POST", "/x", headers={"Content-Length": "-5"})[0], 400)

    def test_a_game_that_does_not_start_leaves_nothing_running(self):
        self.docker.broken.add("web")
        status, _, reply = self.ask("POST", "/gateway", b"x", COOKIE)
        self.assertEqual((status, reply.getheader("Retry-After")), (503, "5"))
        self.assertEqual(self.docker.running, {"db": False, "web": False})

    def test_a_failed_start_keeps_a_database_that_was_already_running(self):
        self.docker.running["db"] = True
        self.docker.broken.add("web")
        self.ask("POST", "/gateway", b"x", COOKIE)
        self.assertTrue(self.docker.running["db"])

    def test_visitors_stay_here_until_docker_calls_the_game_healthy(self):
        self.docker.healthy = False
        self.assertEqual(self.ask("POST", "/gateway", b"x", COOKIE)[0], 200)
        self.assertEqual(self.priority(), hib.PRIORITY_ASLEEP)
        self.assertFalse(self.server.unused(0))
        self.docker.healthy = True
        self.eventually(lambda: self.priority() == hib.PRIORITY_AWAKE)
        self.eventually(lambda: self.server.unused(0))

    # Stopping

    def test_an_idle_game_stops_before_its_database(self):
        self.docker.all_up()
        self.assertEqual(self.make().stop_if_idle(), "stopped")
        self.assertEqual(self.docker.calls, ["stop web", "stop db"])
        self.assertEqual(self.priority(), hib.PRIORITY_ASLEEP)
        self.assertEqual(self.make().stop_if_idle(), "asleep")
        self.assertEqual(len(self.docker.calls), 2)

    def test_it_stays_awake_unless_it_reports_being_idle(self):
        self.docker.all_up()
        for health, result in (({"idleSeconds": 599}, "awake"), ({}, "not reporting idleSeconds"),
                               ({"idleSeconds": None}, "not reporting idleSeconds"),
                               ({"idleSeconds": True}, "not reporting idleSeconds"),
                               ({"idleSeconds": 5000, "busy": True}, "not reporting idleSeconds")):
            self.app.health = health
            self.assertEqual(self.make().stop_if_idle(), result)
        self.assertEqual(self.docker.calls, [])
        self.assertEqual(self.priority(), hib.PRIORITY_AWAKE)

    def test_a_player_who_arrives_during_the_switch_keeps_it_awake(self):
        self.docker.all_up()

        def arrive(seconds):
            self.assertEqual(self.priority(), hib.PRIORITY_ASLEEP)
            self.app.health = {"idleSeconds": 0}

        self.assertEqual(self.make(sleep=arrive).stop_if_idle(), "awake")
        self.assertEqual(self.docker.calls, [])
        self.assertEqual(self.priority(), hib.PRIORITY_AWAKE)

    def test_it_is_not_stopped_while_a_request_is_passed_on(self):
        self.docker.all_up()
        with self.make().lock(exclusive=False):
            self.assertEqual(self.make().stop_if_idle(), "in use")
        self.assertEqual(self.docker.calls, [])

    def test_a_visitor_during_a_stop_waits_and_then_wakes_it(self):
        self.docker.all_up()
        stopping, go_on = threading.Event(), threading.Event()

        def drain(seconds):
            stopping.set()
            go_on.wait(5)

        stop = threading.Thread(target=self.make(sleep=drain).stop_if_idle)
        stop.start()
        stopping.wait(5)
        answers = []
        visit = threading.Thread(
            target=lambda: answers.append(self.ask("POST", hib.WAKE_PATH, headers={"X-Cozy-Wake": "1"})[0]))
        visit.start()
        time.sleep(0.1)
        self.assertEqual(answers, [])  # an early answer would make the page reload in a loop
        go_on.set()
        stop.join()
        visit.join()
        self.assertEqual(answers, [204])
        self.assertEqual(self.docker.calls, ["stop web", "stop db", "start db", "start web"])

    def test_a_stop_that_was_cut_short_is_finished_later(self):
        self.docker.all_up()
        with patch.object(self.docker, "stop", side_effect=[self.docker.stop("web"), hib.HibernateError("busy")]):
            self.docker.running["web"] = True
            with self.assertRaises(hib.HibernateError):
                self.make().stop_now()
        self.docker.running["web"] = False
        self.assertEqual(self.make().stop_if_idle(), "stopped")
        self.assertFalse(self.docker.running["db"])

    def test_a_database_left_on_by_an_operator_is_not_touched(self):
        self.docker.running["db"] = True
        self.assertEqual(self.make().stop_if_idle(), "asleep")
        self.assertTrue(self.docker.running["db"])

    def test_a_stack_without_health_checks_is_never_stopped(self):
        self.docker.all_up()
        self.docker.test = ["NONE"]
        with self.assertRaisesRegex(hib.HibernateError, "no Docker health check"):
            self.make().stop_if_idle()
        self.assertEqual(self.docker.calls, [])
        self.assertFalse(self.stack.route_is_asleep())

    def test_a_job_keeps_it_awake_until_it_ends(self):
        controller = self.make()

        def job(command, check):
            self.assertEqual(self.make().stop_if_idle(), "in use")
            return type("Done", (), {"returncode": 3})

        with patch.object(hib.subprocess, "run", side_effect=job):
            self.assertEqual(controller.hold(["backup"]), 3)
        self.assertEqual(self.make().stop_if_idle(), "stopped")

    def test_a_busy_app_is_not_taken_for_a_sleeping_one(self):
        self.docker.all_up()
        controller = self.make()
        self.assertTrue(controller.ready_address())
        with patch.object(controller, "health", return_value=None):
            self.assertTrue(controller.ready_address())
            self.docker.starts += 1  # a restarted app has to prove itself again
            self.assertIsNone(controller.ready_address())

    def test_an_unclean_stop_is_reported(self):
        self.docker.all_up()
        self.docker.exit_codes["web"] = 137
        with contextlib.redirect_stderr(io.StringIO()) as journal:
            self.make().stop_if_idle()
        self.assertIn("web did not stop cleanly, exit code 137", journal.getvalue())

    def test_one_broken_stack_does_not_keep_the_others_awake(self):
        self.docker.all_up()
        gone = hib.Stack("gone", {**self.config, "hosts": ["gone.example"], "containers": ["gone"]})
        self.assertEqual(hib.idle_check({"gone": gone, "game": self.stack}, self.make), 1)
        self.assertIn("stop web", self.docker.calls)

    def test_repeated_sleep_and_wake_ends_in_the_same_state(self):
        self.docker.all_up()
        for _ in range(5):
            self.assertEqual(self.make().stop_if_idle(), "stopped")
            self.server.controllers[HOST]._ready = (None, 0.0)  # the real drain outlasts this 1 s memory
            self.assertEqual(self.ask("POST", "/gateway", b"x", COOKIE)[:2], (200, b"app:x"))
            self.eventually(lambda: self.server.unused(0))  # the lock is released after the route is lowered
            self.assertEqual(self.priority(), hib.PRIORITY_AWAKE)
        self.assertEqual(len(self.app.seen), 5)

    # Process and settings

    def test_the_server_exits_when_unused(self):
        server = hib.WakeServer({"game": self.stack}, make=self.make)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_until_unused, args=(0.05,))
        thread.start()
        thread.join(5)
        self.assertFalse(thread.is_alive())

    def test_a_thread_that_cannot_start_does_not_keep_the_server_running(self):
        with patch.object(hib.ThreadingHTTPServer, "process_request", side_effect=RuntimeError), \
                self.assertRaises(RuntimeError):
            self.server.process_request(None, None)
        self.assertTrue(self.server.unused(0))

    def test_bad_settings_are_skipped_and_the_rest_still_load(self):
        bad = {"no-hosts": {"hosts": []}, "odd-key": {"typo": 1}, "bad-host": {"hosts": ["a`) || Host(`b"]},
               "bad-container": {"containers": ["--privileged"]}, "too-eager": {"idle_seconds": 5},
               "same-host": {}, "wakes-on-everything": {"hosts": ["z.example"], "open_paths": ["/"]}}
        (self.root / "game.json").write_text(json.dumps(self.config))
        (self.root / "broken.json").write_text("{")
        for name, change in bad.items():
            (self.root / f"z-{name}.json").write_text(json.dumps({**self.config, **change}))
        self.assertEqual(list(hib.load_stacks(self.root)), ["game"])


if __name__ == "__main__":
    unittest.main()
