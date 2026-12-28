"""Run slow, independent work of several tests at once. Each result still belongs to one test."""

import multiprocessing
import os
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from importlib import import_module
from types import GeneratorType

import pytest


@pytest.fixture(scope="session")
def processes():
    """Worker processes for pure Python arithmetic. They import what they need and share no state with the tests."""
    count = min(4, os.cpu_count() or 1)
    pool = ProcessPoolExecutor(count, mp_context=multiprocessing.get_context("spawn"))
    yield pool
    pool.shutdown(cancel_futures=True)


def run_python(programs):
    """Run each named (code, cwd, env) in its own interpreter, all at once. Return the finished processes by name."""
    if not programs:
        return {}

    def run(program):
        code, cwd, env = program
        return subprocess.run([sys.executable, "-c", code], cwd=cwd, env=env, capture_output=True, text=True, check=False, timeout=60)

    with ThreadPoolExecutor(len(programs)) as threads:
        return dict(zip(programs, threads.map(run, programs.values())))


def _call(module, name, args, kwargs):
    # By name, because the test replaces the function in this process before the pool has sent it.
    result = getattr(import_module(module), name)(*args, **kwargs)
    return list(result) if isinstance(result, GeneratorType) else result


class Ahead:
    """Stands in for a pure function in code that calls it in a loop: the listed calls already run in workers.

    A call that was not listed runs the real function here, so the answer never depends on the list.
    """

    def __init__(self, processes, function, calls):
        self.function = function
        self.running = {repr(call): processes.submit(_call, function.__module__, function.__name__, *call) for call in calls}

    def __call__(self, *args, **kwargs):
        future = self.running.get(repr((args, kwargs)))
        return future.result() if future else self.function(*args, **kwargs)
