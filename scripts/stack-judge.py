#!/usr/bin/env python3
"""Measure one Docker stack for a fair comparison: RAM plus swap, cold-wake time and clean stops.

Run it as root on a Linux test host, never on production: it stops and starts the stack many times. It starts and
stops containers with the same code as cozy-hibernate.py. Checklist: docs/scale-to-zero.md.

  stack-judge.py run --config game.json --load "./load.sh" --check "session=./session.sh" --out a.json
  stack-judge.py compare a.json b.json
"""

import argparse
import contextlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import signal
import statistics
import subprocess
import sys
import tempfile
import time

spec = importlib.util.spec_from_file_location("cozy_hibernate", Path(__file__).with_name("cozy-hibernate.py"))
hibernate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hibernate)

MIB = 1024 * 1024
STOP_LIMIT = 20
ROWS = (
    ("RAM + swap after load, MiB", "settled"), ("RAM + swap during load, highest, MiB", "loaded"),
    ("RAM + swap after start, MiB", "fresh"), ("RAM + swap asleep, MiB", "asleep"),
    ("Cold wake, median s", "wake_median"), ("Cold wake, slowest s", "wake_max"),
    ("Cold wake, empty disk cache s", "wake_uncached"), ("Failed checks", "failures"),
)


def sample(folder):
    """Memory of one container's cgroup. Disk cache that the kernel can drop at once is reported, not counted."""
    stat = dict(line.split() for line in (folder / "memory.stat").read_text().splitlines())
    ram = int((folder / "memory.current").read_text()) - int(stat["inactive_file"])
    swap_file = folder / "memory.swap.current"  # missing on a host without swap
    swap = int(swap_file.read_text()) if swap_file.exists() else 0
    return {"ram": ram / MIB, "swap": swap / MIB, "total": (ram + swap) / MIB,
            "anon": int(stat["anon"]) / MIB, "disk_cache": int(stat["file"]) / MIB}


class Judge:
    def __init__(self, stack):
        self.stack = stack
        self.controller = hibernate.Controller(stack)
        self.failures = []
        self.started = {}
        self.folders = {}

    def expect(self, ok, what):
        print(f"{'ok  ' if ok else 'FAIL'} {what}", flush=True)
        if not ok:
            self.failures.append(what)

    def identity(self, container):
        """Changes when a container crashes, even if Docker starts it again at once."""
        data = self.controller.docker.inspect(container)
        state = data["State"]
        return state["Running"] and (data["Id"], state["StartedAt"], data["RestartCount"])

    def still_running(self, when):
        for container, identity in self.started.items():
            if self.identity(container) != identity:
                self.expect(False, f"{container} keeps running {when}")

    def memory(self):
        parts = {}
        for container, folder in self.folders.items():
            # A container that is gone is reported by still_running.
            with contextlib.suppress(FileNotFoundError, ProcessLookupError):
                parts[container] = sample(folder)
        return {"total": sum(part["total"] for part in parts.values()), "containers": parts}

    def stop(self):
        self.still_running("until it is stopped")
        for container in reversed(self.stack.containers):
            if container not in self.started and not self.identity(container):
                continue  # stopped before this run, so its exit code says nothing about this candidate
            began = time.monotonic()
            self.controller.docker.stop(container)
            seconds = time.monotonic() - began
            state = self.controller.docker.inspect(container)["State"]
            if state["ExitCode"] or state["OOMKilled"] or seconds > STOP_LIMIT:
                self.expect(False, f"{container} stops cleanly (exit code {state['ExitCode']}, {seconds:.0f} s)")
        self.started, self.folders = {}, {}

    def wake(self, empty_cache=False):
        self.stop()
        if empty_cache:
            subprocess.run(["sync"], check=True)
            Path("/proc/sys/vm/drop_caches").write_text("3")
        began = time.monotonic()
        self.controller.wake()
        seconds = time.monotonic() - began
        for container in self.stack.containers:
            self.started[container] = self.identity(container)
            pid = self.controller.docker.inspect(container)["State"]["Pid"]
            groups = Path(f"/proc/{pid}/cgroup").read_text().splitlines()
            group = next(line[3:] for line in groups if line.startswith("0::"))
            self.folders[container] = Path("/sys/fs/cgroup") / group.lstrip("/")
        return seconds

    def contract(self):
        idle = self.controller.idle_for()
        self.expect(isinstance(idle, int), "health reports a whole number of idleSeconds")
        time.sleep(2)
        later = self.controller.idle_for()
        self.expect(None not in (idle, later) and later > idle, "a health check does not count as a player")
        connection = http.client.HTTPConnection(self.controller.address(), self.stack.port, timeout=5)
        with contextlib.closing(connection):
            connection.request("GET", self.stack.health_path,
                               headers={"Host": self.stack.hosts[0], "X-Forwarded-For": "192.0.2.1"})
            reply = connection.getresponse()
            body = reply.read()
            self.expect(reply.status == 200 and b"idleSeconds" not in body and b"busy" not in body,
                        "visitors from outside do not see idleSeconds or busy")

    def load(self, command):
        highest = self.memory()
        began = time.monotonic()
        with subprocess.Popen(command, shell=True) as process:
            while process.poll() is None:
                now = self.memory()
                highest = max(highest, now, key=lambda memory: memory["total"])
                time.sleep(0.1)
        idle = self.controller.idle_for()
        self.expect(process.returncode == 0, "the load script succeeds")
        self.expect(idle is not None and idle < time.monotonic() - began, "players reset idleSeconds")
        self.still_running("during the load")
        return highest

    def stop_during_load(self, command):
        """The load is expected to fail here. What matters is a clean stop and what survives it."""
        with subprocess.Popen(command, shell=True, stderr=subprocess.DEVNULL, start_new_session=True) as process:
            time.sleep(1)
            self.expect(process.poll() is None, "the load is long enough to be stopped halfway")
            # Traefik keeps finished connections open for reuse. An app that waits for them is killed by Docker.
            idle = http.client.HTTPConnection(self.controller.address(), self.stack.port, timeout=5)
            with contextlib.closing(idle):
                idle.request("GET", self.stack.health_path, headers={"Host": self.stack.hosts[0]})
                idle.getresponse().read()
                self.stop()
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)

    def run(self, load, checks, wakes, settle):
        uncached = self.wake(empty_cache=True)
        times = [self.wake() for _ in range(wakes)]
        time.sleep(5)
        memory = {"fresh": self.memory()}
        self.contract()
        memory["loaded"] = self.load(load)
        time.sleep(settle)
        memory["settled"] = self.memory()
        self.still_running("after the load")
        self.stop_during_load(load)
        self.wake()
        for name, command in checks:
            self.expect(subprocess.run(command, shell=True, check=False).returncode == 0, name)
        self.stop()
        running = [name for name in self.stack.containers if self.identity(name)]
        memory["asleep"] = self.memory()
        self.expect(not running, "asleep means no container is running")
        return {**{key: round(value["total"], 1) for key, value in memory.items()},
                "wake_median": round(statistics.median(times), 2), "wake_max": round(max(times), 2),
                "wake_uncached": round(uncached, 2), "wakes": [round(value, 2) for value in times],
                "failures": len(self.failures), "failed": self.failures, "memory": memory}


def compare(results):
    names = list(results)
    lines = ["| | " + " | ".join(names) + " |", "| --- |" + " ---: |" * len(names)]
    for title, key in ROWS:
        lines.append(f"| {title} | " + " | ".join(str(results[name][key]) for name in names) + " |")
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Measure one Docker stack, or compare measurements.")
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run")
    run.add_argument("--config", required=True, type=Path, help="the stack's cozy-hibernate settings")
    run.add_argument("--load", required=True, help="shell command that plays; the same one for every candidate")
    run.add_argument("--check", action="append", default=[], metavar="NAME=COMMAND", help="runs after the load and a restart, must exit 0")
    run.add_argument("--wakes", type=int, default=10)
    run.add_argument("--settle", type=float, default=30, help="seconds between the load and the main reading")
    run.add_argument("--out", required=True, type=Path)
    table = commands.add_parser("compare")
    table.add_argument("results", nargs="+", type=Path)
    args = parser.parse_args(argv)
    if args.command == "compare":
        print(compare({path.stem: json.loads(path.read_text(encoding="utf-8")) for path in args.results}))
        return 0
    with tempfile.TemporaryDirectory() as folder:
        # The route file goes to a folder that no proxy reads.
        settings = json.loads(args.config.read_text(encoding="utf-8")) | {"route_file": f"{folder}/route.yaml"}
        judge = Judge(hibernate.Stack(args.config.stem, settings))
        result = judge.run(args.load, [check.split("=", 1) for check in args.check], args.wakes, args.settle)
    args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(compare({args.out.stem: result}))
    return 1 if judge.failures else 0


if __name__ == "__main__":
    sys.exit(main())
