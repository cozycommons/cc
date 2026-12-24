"""Nightly rebuild of the derived files the server rereads when they change.

  swing.py              -> data/meta/swing.json   (about 1.5 min on the 3,600-match corpus)
  fights.py             -> data/meta/fights.json  (about 40 s)
  geometry/crosshair.py -> data/crosshair/<match>.json (seconds when nothing is new; via uv)

Each step writes a temp file and renames it only after it finishes,
so a failed step leaves its previous output in place; the other steps still run. Crosshair also
reruns after every replay import and at server startup (aim.Refresher); swing and fights read the
match corpus, not replays, so an import doesn't change them. Exits 1 if any step failed.
"""

from __future__ import annotations

import os
import subprocess
import sys
import time
import traceback
from collections.abc import Callable
from pathlib import Path

import _shared
import aim
import fights
import swing

ROOT = Path(__file__).resolve().parent
BELOW_NORMAL = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)


def crosshair(data: Path) -> None:
    cmd = aim.Refresher(data, ROOT / "geometry" / "crosshair.py").command()
    if cmd is None:
        raise RuntimeError("uv not found")
    done = subprocess.run(cmd, cwd=ROOT / "geometry", env={**os.environ, "TAPE_CLIENT_DATA": str(data)},
                          capture_output=True, text=True, timeout=3600, creationflags=BELOW_NORMAL)
    if done.returncode:
        raise RuntimeError(f"crosshair.py exited {done.returncode}: {done.stderr.strip()[-500:]}")


STEPS: list[tuple[str, Callable[[Path], object]]] = [("swing", swing.write), ("fights", fights.write), ("crosshair", crosshair)]


def refresh(data: Path, steps: list[tuple[str, Callable[[Path], object]]] = STEPS) -> list[str]:
    """Run every step; return the names of the ones that failed."""
    failed = []
    for name, step in steps:
        start = time.monotonic()
        try:
            step(data)
        except Exception:  # noqa: BLE001 - one broken step must not stop the others; the traceback goes to the log
            failed.append(name)
            print(f"{time.strftime('%F %T')} {name} FAILED, previous output kept:\n{traceback.format_exc()}", flush=True)
        else:
            print(f"{time.strftime('%F %T')} {name} ok in {time.monotonic() - start:.0f} s", flush=True)
    return failed


if __name__ == "__main__":
    sys.exit(1 if refresh(Path(os.environ.get("TAPE_CLIENT_DATA", ROOT / "data"))) else 0)
