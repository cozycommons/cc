import csv
import gzip
from bisect import bisect_right
from collections import defaultdict, deque
from dataclasses import dataclass
from pathlib import Path

from .calibration import HORIZONS
from .wait import NEEDS, STALE_S, Dock


@dataclass(frozen=True, slots=True)
class Report:
    recorded_at: int
    last_reported: int
    station_id: str
    bikes: int
    ebikes: int
    docks: int
    renting: bool
    returning: bool

    def dock(self, place):
        return Dock(self.station_id, *place, self.docks, self.returning, self.bikes,
                    self.renting, self.ebikes, self.last_reported)

    def count(self, need):
        return getattr(self, NEEDS[need][0])


def reports(directory, first=None, last=None):
    for path in sorted(Path(directory).glob('status-????-??-??.csv.gz')):
        day = path.name[7:17]
        if (first and day < first) or (last and day > last):
            continue
        with gzip.open(path, 'rt', encoding='utf8', newline='') as stream:
            for row in csv.DictReader(stream):
                try:
                    report = Report(int(row['recorded_at']), int(row['last_reported']), row['station_id'],
                                    int(row['bikes']), int(row['ebikes']), int(row['docks']),
                                    bool(int(row['renting'])), bool(int(row['returning'])))
                except (ValueError, TypeError, KeyError):
                    continue
                if (report.station_id and 0 < report.last_reported <= report.recorded_at
                        and 0 <= report.ebikes <= report.bikes and report.docks >= 0):
                    yield report


@dataclass(frozen=True)
class Label:
    availability: dict
    wait: float | None
    observed_min: float
    censor: str | None

    def passage(self, minute):
        if self.wait is not None:
            return int(self.wait <= minute)
        return 0 if minute <= self.observed_min else None


class Timeline:
    def __init__(self, rows, end):
        by_time = {}
        latest = -1
        for row in sorted(rows, key=lambda r: (r.recorded_at, r.last_reported)):
            if row.last_reported > latest and row.last_reported <= row.recorded_at:
                by_time[row.recorded_at] = row
                latest = row.last_reported
        self.rows = list(by_time.values())
        self.times = list(by_time)
        self.end = end

    def at(self, stamp):
        i = bisect_right(self.times, stamp) - 1
        if i < 0 or stamp > self.end:
            return None
        row = self.rows[i]
        return row if stamp - row.last_reported <= STALE_S else None

    def label(self, stamp, need):
        current = self.at(stamp)
        serving = 'returning' if need == 'dock' else 'renting'
        if not current or not getattr(current, serving):
            return None
        stop = stamp + 3600
        limit = min(stop, self.end)
        reason = 'truncated' if limit < stop else None
        wait = 0.0 if current.count(need) else None
        last = current
        for i in range(bisect_right(self.times, stamp), bisect_right(self.times, limit)):
            row = self.rows[i]
            if row.recorded_at > last.last_reported + STALE_S:
                break
            if not getattr(row, serving) or row.recorded_at - row.last_reported > STALE_S:
                limit = row.recorded_at - 1
                reason = 'closure' if not getattr(row, serving) else 'gap'
                break
            if wait is None and row.count(need):
                wait = (row.recorded_at - stamp) / 60
            last = row
        if last.last_reported + STALE_S < limit:
            limit = last.last_reported + STALE_S
            reason = 'gap'
        values = {}
        for h in HORIZONS:
            at = stamp + h * 60
            values[h] = int(self.at(at).count(need) > 0) if at <= limit else None
        return Label(values, wait, (limit - stamp) / 60, reason if wait is None else None)


def windows(rows, stamps, end):
    pending = iter(rows)
    row = next(pending, None)
    history = defaultdict(deque)
    for stamp in stamps:
        while row and row.recorded_at <= stamp + 75 * 60:
            history[row.station_id].append(row)
            row = next(pending, None)
        for key in list(history):
            buffer = history[key]
            while buffer and buffer[0].recorded_at < stamp - 1800:
                buffer.popleft()
            if not buffer:
                del history[key]
        yield stamp, {key: Timeline(buffer, end) for key, buffer in history.items()}
