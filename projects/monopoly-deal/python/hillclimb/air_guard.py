"""Run commands only while the machine is free, as announced in a booking file.

Any non-empty line in the file books the machine unless it carries an end time that has passed.
"""

from __future__ import annotations

import datetime as dt
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Callable, List, Optional

DEFAULT_BOOKING_FILE = Path("~/.t3/AIR-BOOKED").expanduser()
LEAD = dt.timedelta(minutes=5)
DAY = dt.timedelta(days=1)
MAX_SIGNAL_DEATHS = 3

_ZONE = r"(?:Z|[+-]\d{2}:?\d{2})?"
_STAMP = re.compile(
    r"(?P<date>\d{4}-\d{2}-\d{2})[T ](?P<time>\d{1,2}:\d{2}(?::\d{2})?)(?:\.\d+)?(?P<zone>" + _ZONE + r")"
    r"|(?<![\d:])(?P<clock>\d{1,2}:\d{2}(?::\d{2})?)(?P<clock_zone>Z?)(?![\d:])"
)
_ENDS_AT = re.compile(r"(?:\b(?:until|till|to|ends?(?: at)?|through)|-|\u2013)\s*$", re.IGNORECASE)


class SliceOver(Exception):
    """The time limit for this invocation passed. Rerun the same command to continue."""


class CommandFailed(Exception):
    pass


def utcnow() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def _offset(zone: str) -> dt.timedelta:
    if zone == "Z":
        return dt.timedelta(0)
    digits = zone[1:].replace(":", "")
    size = dt.timedelta(hours=int(digits[:2]), minutes=int(digits[2:]))
    return -size if zone[0] == "-" else size


def _clock(text: str) -> dt.timedelta:
    parts = [int(x) for x in text.split(":")] + [0]
    if parts[0] > 23 or parts[1] > 59 or parts[2] > 59:
        raise ValueError(text)
    return dt.timedelta(hours=parts[0], minutes=parts[1], seconds=parts[2])


def _line_books(line: str, now: dt.datetime, written: dt.datetime, lead: dt.timedelta) -> bool:
    stamps = list(_STAMP.finditer(line))
    if not stamps:
        return True
    last_zone = stamps[-1].group("zone") or stamps[-1].group("clock_zone")
    if not last_zone:
        return True

    def absolute(m: "re.Match[str]") -> Optional[dt.datetime]:
        if not m.group("date"):
            return None
        day = dt.datetime.fromisoformat(m.group("date")).replace(tzinfo=dt.timezone.utc)
        return day + _clock(m.group("time")) - _offset(m.group("zone") or last_zone)

    def clock_after(m: "re.Match[str]", after: dt.datetime) -> dt.datetime:
        midnight = after.replace(hour=0, minute=0, second=0, microsecond=0) - DAY
        at = midnight + _clock(m.group("clock")) - _offset(m.group("clock_zone") or last_zone)
        while at <= after:
            at += DAY
        return at

    end_mark = stamps[-1]
    if len(stamps) == 1:
        if not _ENDS_AT.search(line[: end_mark.start()]):
            return True
        return now < (absolute(end_mark) or clock_after(end_mark, written))
    if len(stamps) > 2:
        ends = [absolute(m) or clock_after(m, written) for m in stamps]
        return now < max(ends)

    first = stamps[0]
    start, end = absolute(first), absolute(end_mark)
    if start is not None:
        end = end or clock_after(end_mark, start)
    else:
        # A bare clock range means the first such window still open when the file was written.
        end = end or clock_after(end_mark, written)
        start = clock_after(first, end - DAY)
        if start >= end:
            start -= DAY
    if end <= start:
        return True
    return start - lead <= now < end


def is_booked(
    path: Path = DEFAULT_BOOKING_FILE,
    now: Optional[dt.datetime] = None,
    lead: dt.timedelta = LEAD,
) -> bool:
    now = now or utcnow()
    try:
        text = path.read_text(errors="replace")
        written = dt.datetime.fromtimestamp(path.stat().st_mtime, dt.timezone.utc)
    except FileNotFoundError:
        return False
    except OSError:
        return True
    for line in filter(str.strip, text.splitlines()):
        try:
            if _line_books(line, now, written, lead):
                return True
        except (ValueError, OverflowError):
            return True
    return False


def _check_deadline(deadline: Optional[float]) -> None:
    if deadline is not None and time.monotonic() >= deadline:
        raise SliceOver("time slice over")


def wait_until_free(
    booking_file: Path = DEFAULT_BOOKING_FILE,
    deadline: Optional[float] = None,
    log: Callable[[str], None] = print,
    poll: float = 20.0,
) -> None:
    announced = False
    while is_booked(booking_file):
        _check_deadline(deadline)
        if not announced:
            log("machine booked, waiting")
            announced = True
        time.sleep(poll)
    if announced:
        log("machine free, continuing")


def run_guarded(
    cmd: List[str],
    out: Path,
    stderr: Path,
    booking_file: Path = DEFAULT_BOOKING_FILE,
    deadline: Optional[float] = None,
    log: Callable[[str], None] = print,
    poll: float = 1.0,
) -> None:
    """Runs `cmd` to a clean exit, starting over whenever a booking interrupts it.

    `out` is deleted before each attempt, so it only ever holds one attempt's output.
    `deadline` is a `time.monotonic()` value.
    """
    nice = shutil.which("nice")
    full = ([nice, "-n", "5"] if nice else []) + list(cmd)
    deaths = 0
    while True:
        wait_until_free(booking_file, deadline, log)
        _check_deadline(deadline)
        if out.exists():
            out.unlink()
        interrupted = False
        with open(stderr, "wb") as err:
            process = subprocess.Popen(full, stdout=subprocess.DEVNULL, stderr=err)
            try:
                while True:
                    try:
                        process.wait(timeout=poll)
                        break
                    except subprocess.TimeoutExpired:
                        _check_deadline(deadline)
                        if is_booked(booking_file):
                            interrupted = True
                            log("booking appeared, stopping the current command")
                            break
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
        if interrupted:
            continue
        if process.returncode == 0:
            return
        tail = stderr.read_text(errors="replace")[-800:].strip()
        if process.returncode < 0 and deaths < MAX_SIGNAL_DEATHS:
            deaths += 1
            log(f"command died from signal {-process.returncode}, retry {deaths}/{MAX_SIGNAL_DEATHS}")
            continue
        raise CommandFailed(f"exit {process.returncode}: {' '.join(cmd)}\n{tail}")
