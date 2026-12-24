import time

import pytest

from fridge import routes as fridge_routes
from fridge.routes import FridgeError


class FillingStore:
    def __init__(self, rows: dict[str, dict]):
        self.rows = rows

    def item(self, item_id: str) -> dict | None:
        return self.rows.get(item_id)


def test_waiting_on_a_thaw_is_bounded_and_answers_retry_when_full(monkeypatch):
    monkeypatch.setattr(fridge_routes, "WAITERS", fridge_routes.threading.BoundedSemaphore(2))
    monkeypatch.setattr(fridge_routes, "WAIT_SECONDS", 30.0)
    store = FillingStore({
        "filling": {"item_id": "filling", "state": "filling", "bytes_ready": 10, "size": 100},
        "hot": {"item_id": "hot", "state": "hot", "bytes_ready": 100, "size": 100},
    })
    assert fridge_routes.WAITERS.acquire(blocking=False)
    assert fridge_routes.WAITERS.acquire(blocking=False)

    started = time.monotonic()
    with pytest.raises(FridgeError) as refused:
        fridge_routes.wait_for(store, "filling", 50)
    assert time.monotonic() - started < 1
    assert refused.value.status == 503
    assert (refused.value.code, refused.value.headers) == ("thawing", {"Retry-After": "5"})

    assert fridge_routes.wait_for(store, "hot", 50)["state"] == "hot"
    assert fridge_routes.wait_for(store, "filling", 5)["bytes_ready"] == 10


def test_a_short_range_waits_for_its_last_byte_so_it_is_never_cut_off(monkeypatch):
    monkeypatch.setattr(fridge_routes, "WAIT_SECONDS", 0.0)
    store = FillingStore({"filling": {"item_id": "filling", "state": "filling", "bytes_ready": 10, "size": 100}})

    assert fridge_routes.wait_for_range(store, "filling", 0, 9)["bytes_ready"] == 10
    with pytest.raises(FridgeError) as refused:
        fridge_routes.wait_for_range(store, "filling", 0, 10)
    assert refused.value.status == 503


def test_a_long_range_starts_as_soon_as_its_first_byte_lands():
    size = fridge_routes.WHOLE_REPLY_BYTES * 2
    store = FillingStore({"filling": {"item_id": "filling", "state": "filling", "bytes_ready": 10, "size": size}})

    assert fridge_routes.wait_for_range(store, "filling", 0, size - 1)["bytes_ready"] == 10
