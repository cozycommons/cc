"""Measure the local replay service without restarting it or clearing live caches.

Windows: uv run --no-project --with psutil python replay_perf.py MATCH_ID ROUND [--flash INDEX]
Run just after activation or idle eviction. Round and optional KAY/O flash are zero based.
The simulation request is read-only. Close other clients during the idle check.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import statistics
import time
import urllib.parse
import urllib.request
import uuid

import psutil


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("match", type=uuid.UUID)
    parser.add_argument("round", type=int)
    parser.add_argument("--flash", type=int)
    parser.add_argument("--port", type=int, default=8777)
    parser.add_argument("--idle", type=int, default=180, help="Seconds to observe, minimum 120")
    args = parser.parse_args()
    if args.idle < 120:
        parser.error("need at least 120 seconds for eviction and idle CPU")
    pid = next(c.pid for c in psutil.net_connections("tcp") if c.status == "LISTEN"
               and c.laddr.port == args.port and c.laddr.ip == "127.0.0.1" and c.pid)
    process = psutil.Process(pid)
    root = f"http://127.0.0.1:{args.port}"
    base = f"/api/replays/{args.match}/rounds/{args.round}"
    times: dict[str, list[float]] = {}
    hashes: dict[str, str] = {}

    def memory() -> float:
        return round(process.memory_info().private / 2**20, 1)

    def fetch(label: str, path: str, body: dict | None = None) -> dict:
        request = urllib.request.Request(root + path, headers={"Accept-Encoding": "gzip"},
                                         data=json.dumps(body).encode() if body else None)
        start = time.perf_counter()
        with urllib.request.urlopen(request, timeout=90) as response:
            raw = response.read()
            if response.headers.get("Content-Encoding") == "gzip":
                raw = gzip.decompress(raw)
        times.setdefault(label, []).append(round((time.perf_counter() - start) * 1000, 1))
        digest = hashlib.sha256(raw).hexdigest()[:12]
        if hashes.setdefault(label, digest) != digest:
            raise SystemExit(f"{label} changed across identical requests")
        return json.loads(raw)

    print("PID", pid, "initial private MiB", memory(), flush=True)
    active = []
    for _ in range(6):
        world = fetch("round", base + "?world=1")
        fetch("map", "/api/maps3d/" + urllib.parse.quote(world["map"]))
        if args.round + 1 < len(world["rounds"]):
            fetch("switch", base.rsplit("/", 1)[0] + f"/{args.round + 1}?world=1")
        if args.flash is not None:
            fetch("throw", base + "/flashes", {"index": args.flash, "yaw": 12, "pitch": 0, "kind": "overhand"})
        active.append(memory())
    print("private MiB after each cycle", active, "lifetime peak", round(process.memory_info().peak_pagefile / 2**20, 1))
    for key, values in times.items():
        print(key, hashes[key], "first ms", values[0], "warm median ms", statistics.median(values[1:]), flush=True)

    time.sleep(100)
    start = time.monotonic()
    process.cpu_percent()
    idle = [memory()]
    while (remaining := args.idle - 100 - (time.monotonic() - start)) > 0:
        time.sleep(min(15, remaining))
        idle.append(memory())
    cpu = process.cpu_percent()
    print("idle private MiB", idle, "idle CPU % of one core", cpu)
    if max(idle) >= 500 or cpu > 1 or idle[-1] > idle[0] + 16 or active[-1] > active[1] + 32:
        raise SystemExit("Replay resource regression or competing requests during measurement")


if __name__ == "__main__":
    main()
