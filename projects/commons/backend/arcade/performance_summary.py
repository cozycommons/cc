"""What the performance reports say together: which causes cost the most time, where, and whether a new package is slower."""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from statistics import median
from typing import Any, Callable, Iterable

from .performance import APP, EVENT_NAME, KEEP

MAX_DAYS = KEEP.days
MAX_REPORTS = 500
SHOWN = 8
LEAST_TO_COMPARE = 3
FACTS = ("map", "gpu", "package")
PARTS = ("summary", "causes", "scripts")
# Everything but the frames around the slow moments: 500 reports with those would be megabytes.
COLUMNS = ",".join(["event_id", "created_at", "user_id", "label", *(f"{name}:metadata->>{name}" for name in FACTS),
                    *(f"{name}:metadata->{name}" for name in PARTS)])


def reports(client: Any, *, game: str | None, map_id: str | None, user_id: str | None, days: int) -> list[dict]:
    """The newest first."""
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    query = client.table("analytics_events").select(COLUMNS).eq("app", APP).eq("event_name", EVENT_NAME).gte("created_at", since)
    for column, value in (("label", game), ("user_id", user_id), ("metadata->>map", map_id)):
        if value is not None:
            query = query.eq(column, value)
    return query.order("created_at", desc=True).limit(MAX_REPORTS).execute().data


def one_report(client: Any, report_id: str) -> dict | None:
    rows = (client.table("analytics_events").select("event_id,created_at,metadata").eq("app", APP).eq("event_name", EVENT_NAME)
            .eq("event_id", report_id).limit(1).execute().data)
    return {"report_id": rows[0]["event_id"], "at": rows[0]["created_at"], **rows[0]["metadata"]} if rows else None


def _number(row: dict, name: str) -> float:
    return (row["summary"] or {}).get(name) or 0


def _lost_ms(rows: Iterable[dict]) -> float:
    return sum(cause["lostMs"] for row in rows for cause in row["causes"] or [])


def _a_minute(ms: float, rows: Iterable[dict]) -> int | None:
    seconds = sum(_number(row, "seconds") for row in rows)
    return round(ms / seconds * 60) if seconds else None


def _middle(rows: Iterable[dict], name: str) -> float | None:
    values = [value for row in rows if (value := (row["summary"] or {}).get(name)) is not None]
    return round(median(values), 1) if values else None


def _totals(rows: list[dict]) -> dict:
    return {"reports": len(rows), "minutes": round(sum(_number(row, "seconds") for row in rows) / 60, 1),
            "avg_fps": _middle(rows, "avgFps"), "one_percent_low_fps": _middle(rows, "onePctLowFps"),
            "lost_ms_per_minute": _a_minute(_lost_ms(rows), rows)}


def _causes(rows: list[dict]) -> list[dict]:
    lost, frames = Counter(), Counter()
    for row in rows:
        for cause in row["causes"] or []:
            lost[cause["cause"]] += cause["lostMs"]
            frames[cause["cause"]] += cause["frames"]
    return [{"cause": name, "lost_ms": round(ms), "lost_ms_per_minute": _a_minute(ms, rows), "frames": frames[name]}
            for name, ms in lost.most_common(SHOWN)]


def _scripts(rows: list[dict]) -> list[dict]:
    spent = Counter()
    for row in rows:
        for script in row["scripts"] or []:
            spent[script["name"]] += script["ms"]
    return [{"name": name, "ms": ms} for name, ms in spent.most_common(5)]


def _groups(rows: list[dict], key: Callable[[dict], Any]) -> dict[Any, list[dict]]:
    groups = defaultdict(list)
    for row in rows:
        groups[key(row)].append(row)
    return groups


def _by(rows: list[dict], name: str) -> list[dict]:
    parts = [{name: value or "unknown", **_totals(part), "top_cause": next((cause["cause"] for cause in _causes(part)), None)}
             for value, part in _groups(rows, lambda row: row[name]).items()]
    return sorted(parts, key=lambda part: part["lost_ms_per_minute"] or 0, reverse=True)[:SHOWN]


def compare_packages(rows: list[dict]) -> dict | None:
    """The newest package against the last one before it, only over maps and graphics cards that both were played on."""
    packages = _groups([row for row in rows if row["package"]], lambda row: row["package"])
    order = sorted(packages, key=lambda digest: min(row["created_at"] for row in packages[digest]))
    if len(order) < 2:
        return None
    newest = order.pop()
    where = lambda row: (row["map"], row["gpu"])  # noqa: E731
    for digest in reversed(order):
        shared = {where(row) for row in packages[newest]} & {where(row) for row in packages[digest]}
        new, old = ([row for row in packages[name] if where(row) in shared] for name in (newest, digest))
        if min(len(new), len(old)) < LEAST_TO_COMPARE:
            continue
        after, before = _totals(new), _totals(old)
        lost, was_lost = after["lost_ms_per_minute"] or 0, before["lost_ms_per_minute"] or 0
        low, was_low = after["one_percent_low_fps"], before["one_percent_low_fps"]
        slower = lost >= was_lost * 1.5 and lost - was_lost >= 100 or bool(low and was_low and low < was_low * 0.85)
        return {"newest": newest, "previous": digest, "slower": slower, "after": after, "before": before,
                "causes_after": _causes(new)[:3], "causes_before": _causes(old)[:3]}
    return {"newest": newest, "slower": None,
            "note": f"Needs {LEAST_TO_COMPARE} reports from both packages on the same maps and graphics cards."}


def _line(row: dict) -> dict:
    return {"report_id": row["event_id"], "at": row["created_at"], "game": row["label"], "map": row["map"], "gpu": row["gpu"],
            **{key: value for key, value in _totals([row]).items() if key != "reports"},
            "top_cause": next((cause["cause"] for cause in _causes([row])), None)}


def _game(rows: list[dict]) -> dict:
    slow = sum(_number(row, "steadySlowSeconds") for row in rows)
    seconds = sum(_number(row, "seconds") for row in rows)
    return {**_totals(rows), "players": len({row["user_id"] for row in rows}),
            # Time lost counts only frames that stand out. A PC that is always slow shows here instead.
            "covered_minutes": round(sum(_number(row, "throttledSeconds") for row in rows) / 60, 1),
            "always_slow_percent": round(100 * slow / seconds) if seconds else None,
            "causes": _causes(rows), "scripts": _scripts(rows), "by_map": _by(rows, "map"), "by_graphics_card": _by(rows, "gpu"),
            "packages": compare_packages(rows)}


def summarize(rows: list[dict]) -> dict:
    games = {game: _game(part) for game, part in _groups(rows, lambda row: row["label"]).items()}
    lost = lambda name: games[name]["lost_ms_per_minute"] or 0  # noqa: E731
    lines = [_line(row) for row in rows]
    return {"reports": len(rows), "more_reports_exist": len(rows) == MAX_REPORTS,
            "slower_since_last_package": [name for name, game in games.items() if (game["packages"] or {}).get("slower")],
            "games": {name: games[name] for name in sorted(games, key=lost, reverse=True)},
            "newest": lines[:SHOWN],
            "worst": sorted(lines, key=lambda line: line["lost_ms_per_minute"] or 0, reverse=True)[:SHOWN]}
