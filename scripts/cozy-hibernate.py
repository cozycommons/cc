#!/usr/bin/env python3
"""Stop idle Docker stacks to 0 MiB and start them again on the next visit.

Runs on the VPS as root. Python standard library only. Setup: docs/scale-to-zero.md.

  serve          answer visitors of sleeping stacks; started by cozy-hibernate.socket, exits when unused
  idle-check     stop every stack that has been idle long enough; run by cozy-hibernate-idle.timer
  wake NAME      start a stack and wait until it answers
  hold NAME -- COMMAND   wake a stack and keep it awake while a job such as a backup runs
  sleep NAME     stop a stack now, idle or not
  status         print the state of every stack as JSON

Traefik sends a hostname to this server in two cases. A low-priority route catches requests while the app's own
Docker route does not exist. The same route is raised above the app's own before a stop, so no request can reach a
container that is going away, and is lowered again once Docker reports the app healthy.
"""

import argparse
import contextlib
import fcntl
import html
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import threading
import time
from urllib.parse import quote

CONFIG_DIR = Path(os.environ.get("COZY_HIBERNATE_CONFIG", "/etc/cozy-hibernate"))
# Kept across reboots, so that a stop that was cut short can be finished.
STATE_DIR = Path(os.environ.get("COZY_HIBERNATE_STATE", "/var/lib/cozy-hibernate"))
DOCKER_SOCKET = "/var/run/docker.sock"
NAME_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,40}")
HOST_RE = re.compile(r"[a-z0-9]([a-z0-9.-]{0,250}[a-z0-9])?")
CONTAINER_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
PRIORITY_AWAKE = 1
PRIORITY_ASLEEP = 100_000
WAKE_PATH = "/.cozy-wake"
DRAIN_SECONDS = 4.0  # Traefik applies file changes at most every 2 s; also outlasts READY_SECONDS
READY_SECONDS = 1.0
STOP_SECONDS = 30
EXIT_AFTER_IDLE_SECONDS = 15
MAX_CONNECTIONS = 160  # more wait in the socket's queue
MAX_PER_STACK = 48
UPLOAD_SECONDS = 60
CHUNK = 64 * 1024
HOP_BY_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te",
              "trailer", "transfer-encoding", "upgrade"}


class HibernateError(Exception):
    pass


def log(message):
    print(f"cozy-hibernate: {message}", file=sys.stderr, flush=True)


class Stack:
    """One app container plus the containers it needs, in the order they start."""

    def __init__(self, name, data):
        def need(ok, what):
            if not ok:
                raise HibernateError(f"{name}: invalid {what}")

        need(NAME_RE.fullmatch(name), "name")
        unknown = set(data) - {"title", "hosts", "containers", "network", "port", "health_path", "idle_seconds",
                               "wake_seconds", "open_paths", "route_file", "wake_url", "entrypoint", "cert_resolver"}
        need(not unknown, f"keys {sorted(unknown)}")
        self.name = name
        self.title = data.get("title", name)
        self.hosts = [host.lower() for host in data["hosts"]]
        need(self.hosts and all(HOST_RE.fullmatch(host) for host in self.hosts), "hosts")
        self.containers = list(data["containers"])
        need(self.containers and all(CONTAINER_RE.fullmatch(c) for c in self.containers), "containers")
        self.app = self.containers[-1]
        self.network = data["network"]
        self.port = int(data["port"])
        self.health_path = data.get("health_path", "/health")
        self.idle_seconds = int(data.get("idle_seconds", 600))
        need(self.idle_seconds >= 60, "idle_seconds")
        self.wake_seconds = int(data.get("wake_seconds", 60))
        self.open_paths = tuple(data.get("open_paths", ()))
        need(all(path.startswith("/") and len(path) > 1 for path in self.open_paths), "open_paths")
        self.route_file = Path(data["route_file"])
        self.wake_url = data["wake_url"]
        self.entrypoint = data.get("entrypoint", "https")
        self.cert_resolver = data.get("cert_resolver", "letsencrypt")

    def route(self, asleep):
        # JSON is valid YAML, so Traefik's file provider reads this from a .yaml file.
        key = f"cozy-hibernate-{self.name}"
        router = {
            "rule": " || ".join(f"Host(`{host}`)" for host in self.hosts),
            "entryPoints": [self.entrypoint],
            "service": key,
            "priority": PRIORITY_ASLEEP if asleep else PRIORITY_AWAKE,
        }
        if self.cert_resolver:
            router["tls"] = {"certResolver": self.cert_resolver}
        service = {"loadBalancer": {"servers": [{"url": self.wake_url}]}}
        return json.dumps({"http": {"routers": {key: router}, "services": {key: service}}}, indent=2) + "\n"

    def route_is_asleep(self):
        try:
            return self.route_file.read_text(encoding="utf-8") == self.route(True)
        except OSError:
            return False

    def write_route(self, asleep):
        content = self.route(asleep)
        with contextlib.suppress(OSError):
            if self.route_file.read_text(encoding="utf-8") == content:
                return
        # Traefik reads every .yaml file in the folder, so the partial file must not end in .yaml.
        partial = self.route_file.with_name(f".{self.route_file.name}.{os.getpid()}.tmp")
        partial.write_text(content, encoding="utf-8")
        os.chmod(partial, 0o644)
        os.replace(partial, self.route_file)
        log(f"{self.name}: route is now {'asleep' if asleep else 'awake'}")


def load_stacks(folder=None):
    stacks = {}
    hosts = set()
    for path in sorted(Path(folder or CONFIG_DIR).glob("*.json")):
        try:
            stack = Stack(path.stem, json.loads(path.read_text(encoding="utf-8")))
            if hosts & set(stack.hosts):
                raise HibernateError(f"{stack.name}: a host is listed twice")
        except (HibernateError, KeyError, TypeError, ValueError) as error:
            # One bad file must not keep the other stacks asleep.
            log(f"skipped {path.name}: {error!r}")
            continue
        hosts |= set(stack.hosts)
        stacks[stack.name] = stack
    return stacks


class DockerConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(DOCKER_SOCKET)


class Docker:
    """Docker's own API. A docker command per request would need more memory than this whole server."""

    def _call(self, method, path, body=None, timeout=30):
        connection = DockerConnection("docker", timeout=timeout)
        try:
            connection.request(method, path, json.dumps(body) if body is not None else None,
                               {"Content-Type": "application/json"})
            reply = connection.getresponse()
            data = reply.read()
        except (OSError, http.client.HTTPException) as error:
            raise HibernateError(f"Docker did not answer {method} {path}: {error!r}") from error
        finally:
            connection.close()
        if reply.status >= 400:
            raise HibernateError(f"Docker refused {method} {path}: {data[:200].decode(errors='replace').strip()}")
        return data

    def inspect(self, container):
        return json.loads(self._call("GET", f"/containers/{quote(container)}/json"))

    def start(self, container):
        self._call("POST", f"/containers/{quote(container)}/start")

    def stop(self, container):
        self._call("POST", f"/containers/{quote(container)}/stop?t={STOP_SECONDS}", timeout=STOP_SECONDS + 30)

    def check(self, container, test):
        """Run the container's own health command now instead of waiting for Docker's next interval."""
        command = ["sh", "-c", test[1]] if test[0] == "CMD-SHELL" else test[1:]
        job = json.loads(self._call("POST", f"/containers/{quote(container)}/exec",
                                    {"Cmd": command, "AttachStdout": True, "AttachStderr": True}))["Id"]
        self._call("POST", f"/exec/{job}/start", {"Detach": False}, timeout=15)
        return json.loads(self._call("GET", f"/exec/{job}/json"))["ExitCode"] == 0


class Controller:
    def __init__(self, stack, docker=None, sleep=time.sleep, clock=time.monotonic):
        self.stack = stack
        self.docker = docker or Docker()
        self.sleep = sleep
        self.clock = clock
        self.slots = threading.BoundedSemaphore(MAX_PER_STACK)
        self._guard = threading.Lock()
        self._ready = (None, 0.0)
        self._proven = None
        self.unfinished = STATE_DIR / f"{stack.name}.stopping"

    @contextlib.contextmanager
    def lock(self, exclusive, wait=True):
        """Shared: requests are being passed on. Exclusive: the stack is starting or stopping."""
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        # Every caller opens its own file, so threads of one process exclude each other too.
        with open(STATE_DIR / f"{self.stack.name}.lock", "a", encoding="utf-8") as handle:
            mode = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
            try:
                fcntl.flock(handle, mode if wait else mode | fcntl.LOCK_NB)
            except BlockingIOError:
                yield False
                return
            yield True

    def _running(self):
        """The running app's address on its network and when it started, or (None, None)."""
        state = self.docker.inspect(self.stack.app)
        network = state["NetworkSettings"]["Networks"].get(self.stack.network) or {}
        address = network.get("IPAddress") if state["State"]["Running"] else None
        return (address, state["State"]["StartedAt"]) if address else (None, None)

    def address(self):
        return self._running()[0]

    def health(self, address):
        """The app's health answer, asked directly so that it includes idleSeconds. None if it is not ready."""
        connection = http.client.HTTPConnection(address, self.stack.port, timeout=5)
        try:
            connection.request("GET", self.stack.health_path, headers={"Host": self.stack.hosts[0]})
            reply = connection.getresponse()
            body = reply.read(CHUNK)
            if reply.status != 200:
                return None
            try:
                data = json.loads(body)
            except ValueError:
                return {}
            return data if isinstance(data, dict) else {}
        except (OSError, http.client.HTTPException):
            return None
        finally:
            connection.close()

    def ready_address(self):
        running = self._running()
        address = running[0]
        # An app that has answered once since it started stays ready: a busy one may be slow to answer again.
        if address and running != self._proven:
            if self.health(address) is None:
                address = None
            else:
                self._proven = running
        self._ready = (address, self.clock() + READY_SECONDS)
        return address

    def connect(self):
        """A connection to the ready app, or None. One page asks for many files, so the answer is kept for 1 s."""
        for _ in range(2):
            with self._guard:
                address, until = self._ready
                if self.clock() >= until:
                    address = self.ready_address()
            if not address:
                return None
            connection = http.client.HTTPConnection(address, self.stack.port, timeout=90)
            try:
                connection.connect()
                return connection
            except OSError:
                self._proven, self._ready = None, (None, 0.0)
        return None

    def docker_healthy(self):
        health = self.docker.inspect(self.stack.app)["State"].get("Health")
        return health is None or health["Status"] == "healthy"

    def wake(self):
        """Start everything and wait for the app. The caller holds the exclusive lock."""
        if self.ready_address():
            return
        began = self.clock()
        deadline = began + self.stack.wake_seconds
        started = []
        self.unfinished.unlink(missing_ok=True)
        # Until the app is healthy again, its visitors belong here.
        self.stack.write_route(asleep=True)
        try:
            for container in self.stack.containers:
                state = self.docker.inspect(container)
                if not state["State"]["Running"]:
                    self.docker.start(container)
                    started.append(container)
                if container != self.stack.app:
                    self._wait(lambda c=container, s=state: self._dependency_ready(c, s), deadline, container)
            self._wait(self.ready_address, deadline, self.stack.app)
        except HibernateError:
            # Leave nothing half started. A container that was already running is not ours to stop.
            for container in reversed(started):
                with contextlib.suppress(HibernateError):
                    self.docker.stop(container)
            raise
        log(f"{self.stack.name}: awake after {self.clock() - began:.1f} s")

    def _dependency_ready(self, container, state):
        test = (state["Config"].get("Healthcheck") or {}).get("Test") or ["NONE"]
        return test[0] == "NONE" or self.docker.check(container, test)

    def ensure_awake(self):
        """Return once the app is ready, starting it if needed."""
        deadline = time.monotonic() + self.stack.wake_seconds + STOP_SECONDS
        while time.monotonic() < deadline:
            # Polled, because flock lets steady traffic keep a waiting exclusive lock out for ever. A stop that is
            # under way refuses the shared lock too, so nobody is sent to an app that is about to go away.
            with self.lock(exclusive=False, wait=False) as held:
                if held and self.ready_address():
                    return
            with self.lock(exclusive=True, wait=False) as held:
                if held:
                    self.wake()
                    return
            time.sleep(0.1)
        raise HibernateError("still starting or stopping")

    def hold(self, command):
        """Run a job while the stack is kept awake."""
        for _ in range(3):
            self.ensure_awake()
            with self.lock(exclusive=False) as held:
                if held and self.ready_address():
                    return subprocess.run(command, check=False).returncode
        raise HibernateError(f"{self.stack.name} did not stay awake")

    def need_health_checks(self):
        """Without them Traefik would send visitors to an app that is still starting, and the app would start
        before its database."""
        for container in self.stack.containers:
            test = (self.docker.inspect(container)["Config"].get("Healthcheck") or {}).get("Test") or ["NONE"]
            if test[0] == "NONE":
                raise HibernateError(f"{container} has no Docker health check, so {self.stack.name} is not stopped")

    def _wait(self, ready, deadline, what):
        while not ready():
            if self.clock() >= deadline:
                raise HibernateError(f"{what} was not ready in time")
            if not self.docker.inspect(what)["State"]["Running"]:
                raise HibernateError(f"{what} exited while starting")
            self.sleep(0.1)

    def settle_route(self):
        """Give visitors back to the app's own route once Docker, and so Traefik, calls it healthy."""
        if not self.stack.route_is_asleep() and self.stack.route_file.exists():
            return True
        # Shared, so that it cannot undo the raised route of a stop that is under way.
        with self.lock(exclusive=False, wait=False) as held:
            if not held or not self.address() or not self.docker_healthy():
                return False
            self.stack.write_route(asleep=False)
            return True

    def idle_for(self):
        """Seconds without a player, or None if the app must not be stopped."""
        address = self.address()
        health = self.health(address) if address else None
        if not health or health.get("busy"):
            return None
        idle = health.get("idleSeconds")
        return idle if isinstance(idle, (int, float)) and not isinstance(idle, bool) else None

    def stop_if_idle(self):
        """Returns what happened, for the journal and for tests."""
        with self.lock(exclusive=True, wait=False) as held:
            if not held:
                return "in use"
            if not self.address():
                self.stack.write_route(asleep=True)
                if self.unfinished.exists():
                    self._stop()
                    return "stopped"
                # Also the state an operator leaves for maintenance, so touch nothing but the route.
                return "asleep"
            idle = self.idle_for()
            if idle is not None and idle >= self.stack.idle_seconds:
                self.need_health_checks()
                self.stack.write_route(asleep=True)
                self.sleep(DRAIN_SECONDS)
                # A player may have arrived while Traefik was switching over.
                idle = self.idle_for()
                if idle is not None and idle >= self.stack.idle_seconds:
                    self._stop()
                    return "stopped"
        self.settle_route()
        return "not reporting idleSeconds" if idle is None else "awake"

    def stop_now(self):
        with self.lock(exclusive=True):
            self.need_health_checks()
            self.stack.write_route(asleep=True)
            self.sleep(DRAIN_SECONDS)
            self._stop()

    def _stop(self):
        self.unfinished.touch()
        for container in reversed(self.stack.containers):
            if not self.docker.inspect(container)["State"]["Running"]:
                continue
            self.docker.stop(container)
            code = self.docker.inspect(container)["State"]["ExitCode"]
            if code:
                log(f"{self.stack.name}: {container} did not stop cleanly, exit code {code}")
        self.unfinished.unlink(missing_ok=True)
        log(f"{self.stack.name}: stopped")


WAITING_PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex"><title>Waking up {title}</title>
<style>
body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f1e7;color:#3b332a;
font:18px/1.5 system-ui,sans-serif;text-align:center}}
main{{padding:24px}}h1{{font-size:24px;margin:16px 0 4px}}p{{margin:0}}
.dot{{display:inline-block;width:12px;height:12px;margin:0 4px;border-radius:50%;background:#c8743c;
animation:b 1s infinite alternate}}.dot:nth-child(2){{animation-delay:.2s}}.dot:nth-child(3){{animation-delay:.4s}}
@keyframes b{{to{{opacity:.25}}}}
@media(prefers-reduced-motion:reduce){{.dot{{animation:none}}}}
@media(prefers-color-scheme:dark){{body{{background:#221d18;color:#f1e7d8}}}}
</style></head><body><main>
<div aria-hidden="true"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
<h1>Waking up {title}</h1><p id="s" role="status">This takes a few seconds.</p>
<noscript><p>Please turn on JavaScript to play.</p></noscript></main>
<script>
(async () => {{
  for (let n = 0; n < 4; n++) {{
    try {{
      const r = await fetch("{wake_path}", {{method: "POST", headers: {{"X-Cozy-Wake": "1"}}, cache: "no-store"}});
      // Without the header the app itself answered, so it is already awake.
      if (r.ok || (r.status < 500 && !r.headers.get("X-Cozy-Hibernate"))) return location.reload();
    }} catch (e) {{}}
    await new Promise(done => setTimeout(done, 2000));
  }}
  document.getElementById("s").textContent = "It is not answering right now. Please try again in a minute.";
}})();
</script></body></html>
"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 60

    def log_message(self, *args):
        pass  # addresses can hold sign-in tickets

    def answer(self, status, body=b"", content_type="text/plain; charset=utf-8", **headers):
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Connection", "close")
        self.send_header("X-Cozy-Hibernate", "1")
        for key, value in headers.items():
            self.send_header(key.replace("_", "-"), value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def unavailable(self):
        self.answer(503, b"Starting. Please try again in a few seconds.", Retry_After="5")

    def handle_request(self):
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        controller = self.server.controllers.get(host)
        if controller is None:
            return self.answer(404, b"not found")
        if not controller.slots.acquire(timeout=30):
            return self.unavailable()
        try:
            return self.visit(controller)
        except HibernateError as error:
            log(f"{controller.stack.name}: {error}")
            return self.unavailable()
        finally:
            controller.slots.release()

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = handle_request

    def visit(self, controller):
        stack = controller.stack
        path = self.path.split("?", 1)[0]
        if path == WAKE_PATH:
            # Other sites cannot send this header, and crawlers do not run the page's script.
            if self.command != "POST" or self.headers.get("X-Cozy-Wake") != "1":
                return self.answer(404, b"not found")
            self.server.start(controller)
            return self.answer(204)
        if self.pass_on(controller, wait=False):
            return None
        reading = self.command in ("GET", "HEAD")
        if reading and path == stack.health_path:
            return self.answer(200, b'{"status":"asleep"}', "application/json")
        if reading and path == "/robots.txt":
            return self.answer(200, b"User-agent: *\nDisallow: /\n")
        if reading and "text/html" in self.headers.get("Accept", ""):
            page = WAITING_PAGE.format(title=html.escape(stack.title), wake_path=WAKE_PATH)
            return self.answer(200, page.encode(), "text/html; charset=utf-8", X_Robots_Tag="noindex")
        # A game client that was open across the sleep. Hold its request instead of showing it a page.
        if not self.headers.get("Cookie") and not (reading and path.startswith(stack.open_paths)):
            return self.unavailable()
        for _ in range(3):
            self.server.start(controller)
            if self.pass_on(controller, wait=True):
                return None
        return self.unavailable()

    def pass_on(self, controller, wait):
        """Send the request to the app if it is ready. The shared lock keeps it from being stopped meanwhile."""
        with controller.lock(exclusive=False, wait=wait) as held:
            upstream = controller.connect() if held else None
            if upstream is None:
                return False
            try:
                self.proxy(upstream)
            finally:
                upstream.close()
        self.server.settle(controller)
        return True

    def proxy(self, upstream):
        self.close_connection = True
        if self.headers.get("Upgrade") or self.headers.get("Transfer-Encoding"):
            return self.unavailable()
        try:
            left = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self.answer(400, b"bad length")
        if left < 0:
            return self.answer(400, b"bad length")
        sent = False
        try:
            upstream.putrequest(self.command, self.path, skip_host=True, skip_accept_encoding=True)
            for key, value in self.headers.items():
                if key.lower() not in HOP_BY_HOP:
                    upstream.putheader(key, value)
            upstream.putheader("Connection", "close")
            upstream.endheaders()
            deadline = time.monotonic() + UPLOAD_SECONDS
            while left:
                data = self.rfile.read1(min(left, CHUNK))
                if not data or time.monotonic() > deadline:
                    return None  # the visitor left, or sends too slowly to keep the stack awake for
                upstream.send(data)
                left -= len(data)
            reply = upstream.getresponse()
            has_body = self.command != "HEAD" and reply.status >= 200 and reply.status not in (204, 304)
            chunked = has_body and reply.getheader("Content-Length") is None
            sent = True
            self.send_response_only(reply.status, reply.reason)
            for key, value in reply.getheaders():
                if key.lower() not in HOP_BY_HOP:
                    self.send_header(key, value)
            if chunked:
                self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            while has_body and (data := reply.read1(CHUNK)):
                self.wfile.write(b"%x\r\n%b\r\n" % (len(data), data) if chunked else data)
            if chunked:
                self.wfile.write(b"0\r\n\r\n")
        except (OSError, http.client.HTTPException) as error:
            log(f"upstream: {type(error).__name__}")
            # Never repeat the request: the app may already have acted on it.
            if not sent:
                self.unavailable()
        return None


class WakeServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128

    def __init__(self, stacks, sock=None, address=("127.0.0.1", 0), make=Controller):
        super().__init__(address, Handler, bind_and_activate=sock is None)
        if sock is not None:
            self.socket.close()
            self.socket = sock
            self.server_address = sock.getsockname()
        self.controllers = {}
        for stack in stacks.values():
            controller = make(stack)
            for host in stack.hosts:
                self.controllers[host] = controller
        self.open = 0
        self.last_used = time.monotonic()
        self.settling = set()
        self.guard = threading.Lock()

    def process_request(self, request, client_address):
        # Counted before the thread exists, so the exit below cannot overlook a new visitor.
        with self.guard:
            self.open += 1
        try:
            super().process_request(request, client_address)
        except RuntimeError:  # no thread could be started
            with self.guard:
                self.open -= 1
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            with self.guard:
                self.open -= 1
                self.last_used = time.monotonic()

    def start(self, controller):
        controller.ensure_awake()
        self.settle(controller)

    def settle(self, controller):
        """Lower the route in the background, once per stack."""
        with self.guard:
            if controller.stack.name in self.settling:
                return
            self.settling.add(controller.stack.name)

        def run():
            try:
                for _ in range(240):
                    if controller.settle_route():
                        return
                    time.sleep(0.5)
            except (HibernateError, OSError) as error:
                log(f"{controller.stack.name}: {error}")  # idle-check tries again
            finally:
                with self.guard:
                    self.settling.discard(controller.stack.name)
                    self.last_used = time.monotonic()

        threading.Thread(target=run, daemon=True).start()

    def unused(self, seconds):
        with self.guard:
            return not self.open and not self.settling and time.monotonic() - self.last_used >= seconds

    def serve_until_unused(self, seconds):
        # Checked between visitors on the thread that accepts them, so it never stops accepting while one is being
        # served. systemd keeps listening after this process exits, so the next visitor starts it again.
        self.timeout = min(0.5, seconds)
        while not self.unused(seconds):
            if self.open >= MAX_CONNECTIONS:
                time.sleep(0.05)
            else:
                self.handle_request()


def systemd_socket():
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        raise HibernateError("serve must be started by cozy-hibernate.socket")
    sock = socket.socket(fileno=3)
    sock.setblocking(True)
    return sock


def idle_check(stacks, make=Controller):
    failed = False
    for stack in stacks.values():
        try:
            result = make(stack).stop_if_idle()
            if result == "not reporting idleSeconds":
                log(f"{stack.name}: {result}, so it stays awake")
        except (HibernateError, OSError) as error:
            log(f"{stack.name}: {error}")
            failed = True
    return 1 if failed else 0


def status(stacks):
    report = {}
    for stack in stacks.values():
        controller = Controller(stack)
        report[stack.name] = {
            "running": {c: controller.docker.inspect(c)["State"]["Running"] for c in stack.containers},
            "route": "asleep" if stack.route_is_asleep() else "awake",
            "idleSeconds": controller.idle_for(),
        }
    print(json.dumps(report, indent=2))


def main(argv=None):
    parser = argparse.ArgumentParser(description="Stop idle Docker stacks and wake them on the next visit.")
    parser.add_argument("command", choices=["serve", "idle-check", "wake", "hold", "sleep", "status"])
    parser.add_argument("name", nargs="?")
    parser.add_argument("job", nargs=argparse.REMAINDER, help="for hold: -- COMMAND")
    args = parser.parse_args(argv)
    stacks = load_stacks()
    if args.command in ("wake", "hold", "sleep"):
        if args.name not in stacks:
            parser.error(f"unknown stack, choose from: {', '.join(stacks) or 'none configured'}")
        controller = Controller(stacks[args.name])
        if args.command == "sleep":
            controller.stop_now()
            return 0
        if args.command == "hold":
            job = args.job[1:] if args.job[:1] == ["--"] else args.job
            if not job:
                parser.error("hold needs a command")
            return controller.hold(job)
        controller.ensure_awake()
        deadline = time.monotonic() + controller.stack.wake_seconds
        while not controller.settle_route() and time.monotonic() < deadline:
            time.sleep(0.5)
        return 0
    if args.command == "idle-check":
        return idle_check(stacks)
    if args.command == "status":
        status(stacks)
        return 0
    WakeServer(stacks, systemd_socket()).serve_until_unused(EXIT_AFTER_IDLE_SECONDS)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except HibernateError as error:
        log(str(error))
        sys.exit(1)
