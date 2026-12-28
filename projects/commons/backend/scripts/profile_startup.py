"""Measure what importing an ASGI app costs: memory, CPU time and the heaviest modules.

    python scripts/profile_startup.py main:app
    python scripts/profile_startup.py crowdset.app:app --runs 5 --serve --no-bytecode

Each run is a fresh process. Settings come from the environment; `main:app` gets placeholder Supabase settings.
Module figures include everything a module is the first to import, so read them as "removing this import could save".
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import ctypes
import gc
import importlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import time

BACKEND = Path(__file__).resolve().parents[1]
MIB = 1024 * 1024


def memory() -> tuple[int, int]:
    """Resident bytes, and the private dirty bytes that no other process can share."""
    if sys.platform == "darwin":
        info = (ctypes.c_uint64 * 64)()
        if ctypes.CDLL(None).proc_pid_rusage(os.getpid(), 2, ctypes.byref(info)):
            raise OSError("proc_pid_rusage failed")
        # rusage_info_v2: a 16-byte UUID, then user, system, 2 wakeup counts, pageins, wired, resident, footprint.
        return info[8], info[9]
    fields = {}
    for line in Path("/proc/self/smaps_rollup").read_text().splitlines()[1:]:
        name, value = line.split(":", 1)
        fields[name] = int(value.split()[0]) * 1024
    return fields["Rss"], fields["Private_Dirty"]


def trace_imports(records: dict) -> None:
    """Record inclusive and exclusive memory and CPU for every module body that runs."""
    from importlib.machinery import ExtensionFileLoader, SourceFileLoader

    children = [[0, 0.0]]

    def wrap(loader):
        original = loader.exec_module

        def exec_module(self, module):
            children.append([0, 0.0])
            dirty, cpu = memory()[1], time.process_time()
            try:
                return original(self, module)
            finally:
                used, spent = memory()[1] - dirty, time.process_time() - cpu
                nested, nested_cpu = children.pop()
                children[-1][0] += used
                children[-1][1] += spent
                records[module.__name__] = (used, used - nested, spent, spent - nested_cpu)

        loader.exec_module = exec_module

    wrap(SourceFileLoader)
    wrap(ExtensionFileLoader)


def serve(app) -> None:
    """Start the app, as uvicorn would, and answer one liveness request."""
    from starlette.testclient import TestClient

    path = "/crowdset/health" if app.title == "Crowdset" else "/health"
    with TestClient(app, base_url="http://localhost", client=("127.0.0.1", 1)) as client:
        client.get(path).raise_for_status()
        report("serving")


def report(stage: str, **extra) -> None:
    gc.collect()
    resident, dirty = memory()
    print(json.dumps({"stage": stage, "rss": resident, "dirty": dirty, "modules": len(sys.modules), **extra}), flush=True)


def child(target: str, also: list[str], trace: bool, with_server: bool) -> None:
    sys.path.insert(0, str(BACKEND))
    records: dict = {}
    report("interpreter")
    if trace:
        trace_imports(records)
    wall, cpu = time.perf_counter(), time.process_time()
    module, attribute = target.split(":")
    app = getattr(importlib.import_module(module), attribute)
    for name in also:
        importlib.import_module(name)
    timing = {"wall_ms": (time.perf_counter() - wall) * 1000, "cpu_ms": (time.process_time() - cpu) * 1000}
    report("imported", **timing, records=records, loaded=sorted(sys.modules))
    if with_server:
        serve(app)


def run(target: str, also: list[str], *, trace: bool, with_server: bool, bytecode: bool = True) -> dict:
    with tempfile.TemporaryDirectory() as data:
        defaults = {"SUPABASE_URL": "http://127.0.0.1:54321", "SUPABASE_SERVICE_KEY": "placeholder",
                    "DICE_LOCAL_HARNESS": "1", "CROWDSET_DATA_DIR": data, "PYTHONDONTWRITEBYTECODE": "1"}
        if not bytecode:
            defaults["PYTHONPYCACHEPREFIX"] = str(Path(data) / "none")
        command = [sys.executable, __file__, target, "--child", *(f"--also={name}" for name in also)]
        command += ["--trace"] * trace + ["--serve"] * with_server
        result = subprocess.run(command, env={**defaults, **os.environ}, cwd=data, capture_output=True, text=True)
    if result.returncode:
        raise SystemExit(result.stderr)
    stages = [json.loads(line) for line in result.stdout.splitlines() if line.startswith('{"stage"')]
    return {stage["stage"]: stage for stage in stages}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("target", help="module:attribute, such as main:app")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--top", type=int, default=25)
    parser.add_argument("--also", action="append", default=[], metavar="MODULE",
                        help="import this after the app, as startup does with some settings; repeatable")
    parser.add_argument("--serve", action="store_true", help="also start the app and answer one health request")
    parser.add_argument("--no-bytecode", action="store_true",
                        help="ignore every __pycache__, as an image without them does")
    parser.add_argument("--jobs", type=int, default=2, help="processes at once; memory and CPU time barely change")
    parser.add_argument("--json", type=Path, help="write the raw figures here")
    parser.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--trace", action="store_true", help=argparse.SUPPRESS)
    options = parser.parse_args()
    if options.child:
        return child(options.target, options.also, options.trace, options.serve)

    with ThreadPoolExecutor(max_workers=max(1, options.jobs)) as pool:
        plain = [pool.submit(run, options.target, options.also, trace=False, with_server=options.serve, bytecode=not options.no_bytecode)
                 for _ in range(options.runs)]
        tracing = pool.submit(run, options.target, options.also, trace=True, with_server=False)
        samples, traced = [job.result() for job in plain], tracing.result()["imported"]
    for stage in samples[0]:
        print(f"{stage:12}", *(f"{name} {statistics.median(s[stage][name] for s in samples) / MIB:6.1f} MiB"
                               for name in ("rss", "dirty")), f"{samples[0][stage]['modules']} modules")
    for name in ("cpu_ms", "wall_ms"):
        values = [s["imported"][name] for s in samples]
        print(f"import {name[:-3]:5} min {min(values):.0f} ms, median {statistics.median(values):.0f} ms")

    records = traced["records"]
    print(f"\n{'inclusive':>9} {'own':>7} {'cpu ms':>7}  module (MiB, private dirty)")
    for name, (total, own, spent, _) in sorted(records.items(), key=lambda item: -item[1][0])[:options.top]:
        print(f"{total / MIB:9.1f} {own / MIB:7.1f} {spent * 1000:7.0f}  {name}")
    packages: dict = {}
    for name, (_, own, _, spent) in records.items():
        entry = packages.setdefault(name.split(".")[0], [0, 0.0, 0])
        entry[0] += own
        entry[1] += spent
        entry[2] += 1
    print(f"\n{'own':>7} {'cpu ms':>7} {'modules':>7}  package (MiB, private dirty)")
    for name, (own, spent, count) in sorted(packages.items(), key=lambda item: -item[1][0])[:options.top]:
        print(f"{own / MIB:7.1f} {spent * 1000:7.0f} {count:7}  {name}")
    if options.json:
        options.json.write_text(json.dumps({"samples": samples, "traced": traced}))


if __name__ == "__main__":
    main()
