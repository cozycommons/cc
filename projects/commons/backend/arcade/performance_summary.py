"""What the performance reports say together: which causes cost the most time, where, and whether a new package is slower."""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from statistics import median
from typing import Any, Callable, Iterable

from .performance import APP, EVENT_NAME, KEEP, LOAD_EVENT_NAME, LOAD_SLO_P99_MS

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


LOAD_EVIDENCE = ("probe", "api_probe_ms", "game_probe_ms", "game_status", "cover", "page_age_s")
LOAD_COLUMNS = "event_id,created_at,user_id,label,metadata"


def load_reports(
    client: Any,
    *,
    game: str | None = None,
    surface: str | None = None,
    user_id: str | None = None,
    days: int = 7,
    trace: str | None = None,
    build: str | None = None,
) -> list[dict]:
    """Newest launch load-time reports first."""
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    query = (
        client.table("analytics_events")
        .select(LOAD_COLUMNS)
        .eq("app", APP)
        .eq("event_name", LOAD_EVENT_NAME)
        .gte("created_at", since)
    )
    for column, value in (("label", game), ("user_id", user_id), ("metadata->>surface", surface)):
        if value is not None:
            query = query.eq(column, value)
    # A photo code holds only the start of a trace, and people shorten a build to 7 characters.
    for column, start in (("metadata->>trace", trace), ("metadata->>build", build)):
        if start is not None:
            query = query.like(column, f"{start}%")
    return query.order("created_at", desc=True).limit(MAX_REPORTS).execute().data


def _percentile(values: list[float], pct: float) -> int | None:
    if not values:
        return None
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int((len(ordered) - 1) * pct + 0.999999)))
    return round(ordered[idx])


COMPLETED_OUTCOMES = {"ready", "painted", "loaded"}
STUCK_OUTCOMES = {"stuck", "unsure"}
ERROR_OUTCOMES = {"session_error", "session_timeout", "shelf_error", "killed"}
ABORTED_OUTCOMES = {"aborted", "reloaded"}
LOAD_SAMPLES_FOR_P99 = 30


def _saw_failure(meta: dict) -> bool:
    """A photo code exists only on a failure screen, so leaving after one is not someone giving up early."""
    outcome = meta.get("outcome")
    return outcome in STUCK_OUTCOMES or (outcome in ABORTED_OUTCOMES and bool(meta.get("photo_code")))


def _load_duration(meta: dict) -> float | None:
    """How long a load that finished took. One that was abandoned or got stuck has no such time."""
    if meta.get("outcome") not in COMPLETED_OUTCOMES:
        return None
    for key in ("first_frame_ms", "ready_ms", "html_ms"):
        value = meta.get(key)
        if isinstance(value, (int, float)):
            return float(value)
    return None


def _load_bucket(rows: list[dict]) -> dict:
    metas = [row.get("metadata") or {} for row in rows]
    durations = [d for m in metas if (d := _load_duration(m)) is not None]
    ready_ms = [float(m["ready_ms"]) for m in metas if isinstance(m.get("ready_ms"), (int, float))]
    first_frame_ms = [float(m["first_frame_ms"]) for m in metas if isinstance(m.get("first_frame_ms"), (int, float))]
    session_ms = [float(m["session_ms"]) for m in metas if isinstance(m.get("session_ms"), (int, float))]
    abandoned_ms = [float(m["abandoned_ms"]) for m in metas if isinstance(m.get("abandoned_ms"), (int, float))]
    transfer = [float(m["transfer_bytes"]) for m in metas if isinstance(m.get("transfer_bytes"), (int, float))]
    ok_count = sum(1 for m in metas if m.get("outcome") in COMPLETED_OUTCOMES)
    stuck_count = sum(1 for m in metas if _saw_failure(m))
    error_count = sum(1 for m in metas if m.get("outcome") in ERROR_OUTCOMES)
    aborted_count = sum(1 for m in metas if m.get("outcome") in ABORTED_OUTCOMES and not _saw_failure(m))
    retried = sum(1 for m in metas if (m.get("retries") or 0) > 0)
    reloaded = sum(
        1 for m in metas
        if m.get("outcome") == "reloaded" or m.get("nav_type") == "reload" or (m.get("reloads") or 0) > 0
    )
    rage_reloads = sum(1 for m in metas if (m.get("reloads") or 0) >= 2)
    cache_known = [m for m in metas if m.get("cache") in {"hit", "partial", "miss"}]
    cache_hits = sum(1 for m in cache_known if m.get("cache") in {"hit", "partial"})
    p99 = _percentile(durations, 0.99)
    failed = stuck_count + error_count + rage_reloads > 0
    sample_sufficient = len(durations) >= LOAD_SAMPLES_FOR_P99
    return {
        "launches": len(rows),
        "players": len({row.get("user_id") for row in rows if row.get("user_id")}),
        "ok_count": ok_count,
        "completed_launches": ok_count,
        "sample_count": len(durations),
        "sample_sufficient": sample_sufficient,
        "low_sample_warning": not sample_sufficient,
        "stuck_count": stuck_count,
        "error_count": error_count,
        "aborted_count": aborted_count,
        "reload_count": reloaded,
        "rage_reload_count": rage_reloads,
        "success_rate_pct": round(100 * ok_count / len(rows), 1) if rows else None,
        "retry_rate_pct": round(100 * retried / len(rows), 1) if rows else None,
        "reload_rate_pct": round(100 * reloaded / len(rows), 1) if rows else None,
        "p50_ms": _percentile(durations, 0.50),
        "p95_ms": _percentile(durations, 0.95),
        "p99_ms": p99,
        "first_frame_p50_ms": _percentile(first_frame_ms, 0.50),
        "first_frame_p99_ms": _percentile(first_frame_ms, 0.99),
        "ready_p50_ms": _percentile(ready_ms, 0.50),
        "median_session_ms": round(median(session_ms)) if session_ms else None,
        "median_abandoned_ms": round(median(abandoned_ms)) if abandoned_ms else None,
        "median_transfer_kb": round(median(transfer) / 1024, 1) if transfer else None,
        "cache_hit_pct": round(100 * cache_hits / len(cache_known), 1) if cache_known else None,
        "slo_p99_target_ms": LOAD_SLO_P99_MS,
        # Someone closing the tab early says nothing about the game, so aborted_count is only shown.
        "slo_met": False if failed else None if p99 is None else p99 <= LOAD_SLO_P99_MS,
    }


def _load_line(row: dict) -> dict:
    meta = row.get("metadata") or {}
    duration = _load_duration(meta)
    return {
        "launch_id": row.get("event_id"),
        "at": row.get("created_at"),
        "game": row.get("label"),
        "surface": meta.get("surface"),
        "entry_source": meta.get("entry_source"),
        "group": meta.get("group"),
        "outcome": meta.get("outcome"),
        "duration_ms": round(duration) if duration is not None else None,
        "session_ms": round(meta["session_ms"]) if isinstance(meta.get("session_ms"), (int, float)) else None,
        "html_ms": round(meta["html_ms"]) if isinstance(meta.get("html_ms"), (int, float)) else None,
        "ready_ms": round(meta["ready_ms"]) if isinstance(meta.get("ready_ms"), (int, float)) else None,
        "first_frame_ms": round(meta["first_frame_ms"]) if isinstance(meta.get("first_frame_ms"), (int, float)) else None,
        "abandoned_ms": round(meta["abandoned_ms"]) if isinstance(meta.get("abandoned_ms"), (int, float)) else None,
        "retries": meta.get("retries", 0),
        "reloads": meta.get("reloads", 0),
        "nav_type": meta.get("nav_type"),
        "cache": meta.get("cache"),
        "transfer_kb": round(meta["transfer_bytes"] / 1024, 1) if isinstance(meta.get("transfer_bytes"), (int, float)) else None,
        "connection": meta.get("connection"),
        "browser": meta.get("browser"),
        "package": meta.get("package"),
        "request_id": meta.get("request_id"),
        "trace": meta.get("trace"),
        "photo_code": meta.get("photo_code"),
        "build": meta.get("build"),
        "error": meta.get("error"),
        **{name: meta[name] for name in LOAD_EVIDENCE if name in meta},
    }


def _load_alerts(by_game: dict[str, dict]) -> dict:
    slo_breached = [
        {"game": game, "p99_ms": stats["p99_ms"], "launches": stats["launches"],
         "sample_count": stats["sample_count"], "low_sample_warning": stats["low_sample_warning"]}
        for game, stats in by_game.items()
        if stats["p99_ms"] is not None and stats["p99_ms"] > LOAD_SLO_P99_MS
    ]
    high_reload = [
        {
            "game": game,
            "reload_rate_pct": stats["reload_rate_pct"],
            "reload_count": stats["reload_count"],
            "rage_reload_count": stats["rage_reload_count"],
            "launches": stats["launches"],
        }
        for game, stats in by_game.items()
        if stats["rage_reload_count"] > 0
        or (stats["launches"] >= 2 and (stats["reload_rate_pct"] or 0) >= 15.0)
    ]
    high_stuck = [
        {
            "game": game,
            "stuck_count": stats["stuck_count"],
            "error_count": stats["error_count"],
            "aborted_count": stats["aborted_count"],
            "launches": stats["launches"],
        }
        for game, stats in by_game.items()
        if stats["stuck_count"] > 0 or stats["error_count"] > 0
    ]
    return {
        # One slow load is a p99 too, so a slow game is only listed until it has enough loads to judge.
        "needs_attention": bool(high_reload or high_stuck or any(not game["low_sample_warning"] for game in slo_breached)),
        "slo_breached_games": sorted(slo_breached, key=lambda item: item["p99_ms"], reverse=True),
        "high_reload_games": sorted(high_reload, key=lambda item: (item["rage_reload_count"], item["reload_rate_pct"] or 0), reverse=True),
        "high_stuck_games": sorted(high_stuck, key=lambda item: item["stuck_count"] + item["error_count"], reverse=True),
    }


def summarize_loads(rows: list[dict], shown: int = SHOWN) -> dict:
    overall = _load_bucket(rows)
    by_game = {
        game: _load_bucket(part)
        for game, part in _groups(rows, lambda row: row.get("label") or "unknown").items()
    }
    by_connection = [
        {"connection": conn, **_load_bucket(part)}
        for conn, part in _groups(rows, lambda row: (row.get("metadata") or {}).get("connection") or "unknown").items()
    ]
    by_entry_source = [
        {"entry_source": source, **_load_bucket(part)}
        for source, part in _groups(rows, lambda row: (row.get("metadata") or {}).get("entry_source") or "unknown").items()
    ]
    lines = [_load_line(row) for row in rows]
    completed = [line for line in lines if line["duration_ms"] is not None]
    slowest = sorted(completed, key=lambda line: line["duration_ms"], reverse=True)[:SHOWN]
    return {
        "overall": overall,
        "alerts": _load_alerts(by_game),
        "more_reports_exist": len(rows) == MAX_REPORTS,
        "games": dict(sorted(by_game.items(), key=lambda kv: kv[1]["p99_ms"] or 0, reverse=True)),
        "by_connection": sorted(by_connection, key=lambda item: item["p99_ms"] or 0, reverse=True),
        "by_entry_source": sorted(by_entry_source, key=lambda item: item["launches"], reverse=True),
        "slowest": slowest,
        "newest": lines[:shown],
    }
