"""Reads the save counter and trainer from a Generation 3 Pokemon battery save, including CFRU hacks such as Radical Red."""
from __future__ import annotations

from dataclasses import dataclass
from struct import unpack_from

SAVE_BYTES = 128 * 1024
SECTOR_BYTES = 0x1000
SLOT_SECTORS = 14
SECTOR_SIGNATURE = 0x08012025
MAX_COUNT = 0xFFFFFFFE

LETTERS = {
    0x00: " ", 0xAB: "!", 0xAC: "?", 0xAD: ".", 0xAE: "-", 0xB4: "'",
    **{0xA1 + index: str(index) for index in range(10)},
    **{0xBB + index: chr(ord("A") + index) for index in range(26)},
    **{0xD5 + index: chr(ord("a") + index) for index in range(26)},
}


@dataclass(frozen=True)
class Gen3Save:
    count: int
    trainer_id: int
    trainer: str
    play_seconds: int


def _slot(data: bytes, slot: int) -> tuple[int, int] | None:
    """The slot's save counter and the offset of its trainer sector, or None when any sector is missing."""
    counts, offsets = set(), {}
    for index in range(slot * SLOT_SECTORS, (slot + 1) * SLOT_SECTORS):
        start = index * SECTOR_BYTES
        sector, _checksum, signature, count = unpack_from("<HHII", data, start + 0xFF4)
        if signature != SECTOR_SIGNATURE or sector >= SLOT_SECTORS:
            return None
        counts.add(count)
        offsets[sector] = start
    if len(offsets) != SLOT_SECTORS or len(counts) != 1 or max(counts) > MAX_COUNT:
        return None
    return counts.pop(), offsets[0]


def read(data: bytes) -> Gen3Save | None:
    if len(data) < SAVE_BYTES:
        return None
    slots = [found for slot in (0, 1) if (found := _slot(data, slot))]
    if not slots:
        return None
    count, start = max(slots)
    name = data[start:start + 7].split(b"\xff", 1)[0]
    trainer_id, hours, minutes, seconds = unpack_from("<IHBB", data, start + 0x0A)
    return Gen3Save(count, trainer_id, "".join(LETTERS.get(byte, "?") for byte in name).strip(),
                    hours * 3600 + minutes * 60 + seconds)
