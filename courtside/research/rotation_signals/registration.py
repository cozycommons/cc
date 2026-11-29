"""Stamp the shared ledger before reading outcomes, including repeated executions."""

from courtside.research_looks import record
from pathlib import Path

SPLITS = {
    "rotation": ("box-history:2013-2025", "box-form:2026"),
    "heat": ("box-history:2013-2025", "box-form:2026"),
    "slots": ("league-sim:2020-2025", "league-sim:2026"),
    "flags": ("fraud-freezes:2027",),
    "waivers": ("league-activity:2027",),
}


def register(*studies):
    ledger = Path(__file__).resolve().parents[1] / "looks.jsonl"
    for study in studies:
        for split in SPLITS[study]:
            record(
                f"rotation-{study}-v1",
                split,
                reused=True,
                path=ledger,
                note="Registered studies. Box runner uses the shipped observed-v1 15-day window.",
            )
