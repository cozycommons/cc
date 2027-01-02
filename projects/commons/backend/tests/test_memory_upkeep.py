import asyncio
import gc
import weakref

import memory_upkeep


class Node:
    pass


def _cycle():
    node = Node()
    node.itself = node
    return weakref.ref(node)


def test_release_collects_cycles_and_trims(monkeypatch):
    trims = []
    monkeypatch.setattr(memory_upkeep, "_malloc_trim", trims.append)
    gc.disable()
    try:
        gone = _cycle()
        assert gone() is not None
        memory_upkeep.release_memory()
    finally:
        gc.enable()
    assert gone() is None
    assert trims == [0]


def test_release_works_without_glibc(monkeypatch):
    monkeypatch.setattr(memory_upkeep, "_malloc_trim", None)
    memory_upkeep.release_memory()


def test_upkeep_goes_on_after_a_failure(monkeypatch):
    async def run():
        calls, done = [], asyncio.Event()
        loop = asyncio.get_running_loop()

        def release():
            calls.append(1)
            if len(calls) == 1:
                raise RuntimeError("once")
            loop.call_soon_threadsafe(done.set)

        monkeypatch.setattr(memory_upkeep, "release_memory", release)
        task = asyncio.create_task(memory_upkeep.run_memory_upkeep(interval=0))
        await asyncio.wait_for(done.wait(), 5)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        assert len(calls) >= 2

    asyncio.run(run())


def test_freeze_keeps_later_garbage_collectable():
    try:
        memory_upkeep.freeze_startup_objects()
        assert gc.get_freeze_count() > 0
        gone = _cycle()
        gc.collect()
        assert gone() is None
    finally:
        gc.unfreeze()
