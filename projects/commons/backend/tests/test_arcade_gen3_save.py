"""Reading the save counter and trainer out of a Generation 3 battery save."""
from struct import pack_into

import pytest

from arcade import gen3_save
from arcade.save_vault import describe


def gen3(count: int, *, trainer_id: int = 0x1234ABCD, played: tuple[int, int, int] = (12, 34, 56), slot: int = 0,
         into: bytes | None = None, fill: int = 0) -> bytes:
    data = bytearray(into or b"\xff" * gen3_save.SAVE_BYTES)
    for index in range(14):
        start = (slot * 14 + index) * 0x1000
        sector = (index + count) % 14
        data[start:start + 0xFF4] = bytes([fill]) * 0xFF4
        pack_into("<HHII", data, start + 0xFF4, sector, 0, 0x08012025, count)
        if sector == 0:
            data[start:start + 8] = bytes([0xCC, 0xD9, 0xD8, 0xFF, 0, 0, 0, 0])
            pack_into("<IHBB", data, start + 0x0A, trainer_id, *played)
    return bytes(data)


def test_reads_the_newest_complete_slot():
    data = gen3(8, slot=1, played=(20, 0, 1), into=gen3(7))
    assert gen3_save.read(data) == gen3_save.Gen3Save(8, 0x1234ABCD, "Red", 72001)


def test_an_unfinished_newer_slot_falls_back_to_the_older_one():
    data = bytearray(gen3(8, slot=1, into=gen3(7)))
    data[27 * 0x1000:28 * 0x1000] = b"\xff" * 0x1000
    assert gen3_save.read(bytes(data)).count == 7


@pytest.mark.parametrize("data", [b"\xff" * gen3_save.SAVE_BYTES, b"\0" * 0x8000, b"", b"\0" * gen3_save.SAVE_BYTES])
def test_other_files_have_no_counter(data):
    assert gen3_save.read(data) is None


def test_the_clock_an_emulator_appends_is_not_progress():
    data = gen3(3)
    assert describe(data)["content_sha256"] == describe(data + b"\x01" * 16)["content_sha256"]
    assert describe(data)["content_sha256"] != describe(gen3(3, fill=1))["content_sha256"]
    assert describe(b"\xff" * 512)["info"] == {"blank": True}
