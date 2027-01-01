import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager


class Bell:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._listeners: dict[str, list[Callable[[], object]]] = {}
        self._generation = 0

    @property
    def generation(self) -> int:
        return self._generation

    @contextmanager
    def listening(self, key: str, notify: Callable[[], object]) -> Iterator[None]:
        with self._lock:
            self._listeners.setdefault(key, []).append(notify)
        try:
            yield
        finally:
            with self._lock:
                remaining = self._listeners[key]
                remaining.remove(notify)
                if not remaining:
                    del self._listeners[key]

    def ring(self, key: str) -> None:
        with self._lock:
            self._generation += 1
            listeners = tuple(self._listeners.get(key, ()))
        for notify in listeners:
            notify()


thaw_queued = Bell()
bytes_landed = Bell()
