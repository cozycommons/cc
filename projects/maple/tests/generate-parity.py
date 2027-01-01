"""Record what the shared API's Maple logic answers, for tests/runs.test.ts to compare.

Run from the repository root: python3 projects/maple/tests/generate-parity.py
"""
import json
import random
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "commons" / "backend"))

from maple import logic  # noqa: E402

ENTRY = {
    "date": "2026-11-24", "map": "Cave of Evil Eye III", "map_read": "The Cave of Evil Eye III", "level": 37, "party": 2,
    "class": "Assassin", "exp": 109994, "seconds": 3600.0, "mesos": 78650, "mesos_seconds": 3600.0, "potion_cost": 12000,
    "potion_seconds": 3600.0, "install": "0aa101ab55d142a8", "updated": 1792821863.86,
}
CHANGES = [
    {}, {"exp": 220000, "seconds": 7200.0}, {"map": "Line 2 <Area 1>"}, {"map": "메이플 \"나무\" \\ 🍁\t\x7f\u2028"}, {"map": "🍁" * 200},
    {"map": "🍁" * 201}, {"map": "x" * 201}, {"map": " "}, {"map": ""}, {"map": 5}, {"map_read": "🍁" * 201}, {"class": "é" * 81},
    {"install": "i" * 65}, {"class": None, "level": None, "party": None, "install": None}, {"class": ""}, {"class": 3},
    {"exp": 0.5}, {"exp": 1.5}, {"exp": 2.5}, {"exp": -0.5}, {"exp": -1.5}, {"exp": 1e15}, {"exp": 1.1e15}, {"exp": "lots"},
    {"exp": True}, {"exp": None}, {"seconds": 0}, {"seconds": -5}, {"seconds": None}, {"mesos": None}, {"mesos_seconds": 0},
    {"mesos_seconds": -1}, {"potion_cost": None}, {"potion_cost": -1}, {"potion_cost": 2.5}, {"potion_seconds": None},
    {"potion_seconds": 0}, {"potion_seconds": -1}, {"estimated": True}, {"estimated": None}, {"estimated": "yes"},
    {"level": 0}, {"level": 301}, {"level": 37.5}, {"level": True}, {"party": 7}, {"updated": "now"}, {"updated": None},
    {"date": "24/11/2026"}, {"date": "2026-02-30"}, {"date": "2028-02-29"}, {"date": "0000-01-01"}, {"date": None},
    # Rates that end in an exact quarter, where Python rounds to the even tenth.
    {"exp": 1000.25, "seconds": 3600}, {"exp": 4001, "seconds": 14400}, {"exp": 4003, "seconds": 14400},
]


def answer(entry):
    try:
        run = logic.normalize_run(entry)
    except logic.RunError as error:
        return {"entry": entry, "error": str(error)}
    return {"entry": entry, "run": run, "view": logic.run_view({**run, "received_at": "2026-11-24T00:00:00.000Z"})}


def main():
    chance = random.Random(37)
    # Quarter seconds add up exactly in any order, so map totals can be compared to the last digit.
    entries = [{**ENTRY, **change} for change in CHANGES]
    entries += [{
        **ENTRY, "map": f"Map {chance.randrange(6)}", "date": f"2026-11-{chance.randrange(1, 29):02}", "level": chance.randrange(1, 300),
        "exp": chance.randrange(10**7), "seconds": chance.randrange(36000) / 4, "mesos": chance.randrange(10**6),
        "mesos_seconds": chance.randrange(36000) / 4, "potion_cost": chance.randrange(10**5),
    } for _ in range(50)]

    class Rows:
        """Just enough of the Supabase client for map_stats."""
        data = [logic.normalize_run(entry) for entry in entries[-50:]]

        def __getattr__(self, _name):
            return lambda *_args, **_kwargs: self

    fixture = {"cases": [answer(entry) for entry in entries], "maps": logic.map_stats(Rows(), "user"),
               "bad": [{"entry": entry, "error": answer(entry)["error"]} for entry in ([], "run", None, {})]}
    text = json.dumps(fixture, indent=1, sort_keys=True) + "\n"
    (HERE / "parity.json").write_text(text, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
