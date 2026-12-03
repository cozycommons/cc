"""Score saved league decisions using short, timed, read-only SQLite queries."""

from collections import defaultdict
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from time import monotonic
import json
import sqlite3

import numpy as np
from research.league_sim.data import _query
from .boxes import STATS, save

AS_OF = datetime(2026, 11, 23, 9, tzinfo=timezone.utc)
FORTNIGHT = timedelta(days=14)
FLAGS = (
    "tiny_sample",
    "low_minutes_high_rate",
    "garbage_minutes",
    "borrowed_role",
    "block",
)


def read(sql, params=()):
    uri = (
        Path.home() / ".local/share/courtside/courtside.sqlite3"
    ).as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=0.5)) as db:
        deadline = monotonic() + 2
        db.set_progress_handler(lambda: int(monotonic() > deadline), 1000)
        return db.execute(sql, params).fetchall()


def load():
    [(account, season)] = read("SELECT id,season FROM accounts")
    args = (account, season)
    [(raw,)] = read(
        "SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=? ORDER BY tipoff DESC LIMIT 1",
        args,
    )
    scoring = [(str(i["stat_id"]), i["points"]) for i in json.loads(raw)["scoring"]]
    lines = defaultdict(dict)
    box = STATS / "clean/box/season=2027/*.parquet"
    clean = _query(f"""SELECT game_id,espn_athlete_id pid, start,minutes,
        pts+reb+2*ast+4*stl+4*blk-2*tov+2*fgm-fga+ftm-fta+fg3m fp
        FROM read_parquet('{box}') WHERE season_type=2""")
    complete = {str(r["game_id"]) for r in clean}
    for r in clean:
        if (
            r["pid"] != "NULL"
            and r["fp"] != "NULL"
            and r["minutes"] not in ("NULL", "")
            and float(r["minutes"]) > 0
        ):
            tip = datetime.fromisoformat(r["start"])
            lines[int(r["pid"])][r["game_id"]] = (
                tip,
                float(r["fp"]),
                tip + timedelta(hours=4),
            )
    complete.update(
        str(row[0])
        for row in read(
            "SELECT event_id FROM breakout_events WHERE account_id=? AND season=?", args
        )
    )
    for pid, raw in read(
        "SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?",
        args,
    ):
        g = json.loads(raw)
        seen = datetime.fromisoformat(g["observed_at"])
        if seen > AS_OF or g.get("unreadable") or not g["minutes"] or g["dnp"]:
            continue
        if all(key in g["stats"] for key, _ in scoring):
            event = str(g["event_id"])
            tip = datetime.fromisoformat(g["tipoff"])
            # Clean historical box rows use the settled-game approximation for publication time.
            prev = lines[pid].get(event)
            lines[pid][event] = (
                tip,
                sum(g["stats"][k] * v for k, v in scoring),
                min(prev[2], seen) if prev else seen,
            )
    sched = STATS / "clean/schedule_espn/season=2027/*.parquet"
    missing = [
        datetime.fromisoformat(r["start"])
        for r in _query(
            f"SELECT game_id,start FROM read_parquet('{sched}') WHERE season_type=2"
        )
        if r["game_id"] not in complete
    ]
    return args, {p: sorted(rows.values()) for p, rows in lines.items()}, missing


def compare(rows):
    """Poststratify both arms to treated cell counts, resampling whole players."""
    if not rows:
        return {"cells": {}, "delta": None}
    pids = sorted({r[0] for r in rows})
    cells = sorted({r[1] for r in rows})
    matrix = np.zeros((len(pids), len(cells), 2, 3))
    pidx = {p: i for i, p in enumerate(pids)}
    cidx = {c: i for i, c in enumerate(cells)}
    for p, c, flag, y, hit in rows:
        matrix[pidx[p], cidx[c], int(flag)] += (1, y, hit)

    def result(total):
        common = np.all(total[:, :, 0] > 0, axis=1)
        t = total[common]
        if not len(t):
            return None
        return float(
            np.average(
                t[:, 1, 1] / t[:, 1, 0] - t[:, 0, 1] / t[:, 0, 0], weights=t[:, 1, 0]
            )
        )

    total = matrix.sum(axis=0)
    keep = np.all(total[:, :, 0] > 0, axis=1)
    delta = result(total)
    rng = np.random.default_rng(1112)
    draws = []
    if delta is not None:
        for _ in range(1000):
            d = result(matrix[rng.integers(len(pids), size=len(pids))].sum(axis=0))
            if d is not None:
                draws.append(d)
    return dict(
        delta=delta,
        ci=np.quantile(draws, [0.025, 0.975]).tolist() if draws else None,
        players=[int(np.any(matrix[:, keep, f, 0] > 0, axis=1).sum()) for f in (0, 1)],
        matched=[int(total[keep, f, 0].sum()) for f in (0, 1)],
        retained=[
            float(total[keep, f, 2].sum() / total[keep, f, 0].sum())
            if keep.any()
            else None
            for f in (0, 1)
        ],
        cells={
            str(c): [[int(n), round(s / n, 2) if n else None] for n, s, _ in total[i]]
            for i, c in enumerate(cells)
        },
    )


def flags(lines, missing):
    grouped = defaultdict(list)
    cutoff = (AS_OF - FORTNIGHT).isoformat()
    for pid, stamp, raw in read(
        "SELECT player_id,computed_at,payload FROM fraud_watch_freezes WHERE computed_at<=?",
        (cutoff,),
    ):
        stamp = datetime.fromisoformat(stamp)
        row = json.loads(raw)
        next3 = [x for x in lines.get(pid, []) if stamp < x[0] and x[2] <= AS_OF][:3]
        if len(next3) < 3 or any(stamp < t <= next3[-1][0] for t in missing):
            continue
        recent = row["recent"]
        y = sum(x[1] for x in next3) / 3 - recent["fpts"]
        cell = (
            stamp.date().isoformat(),
            int(recent["fpts"] // 5),
            int(recent["minutes"] // 5),
        )
        for f in FLAGS:
            flag = row["fragility"] >= 0.6 if f == "block" else f in row["flags"]
            grouped[f].append((pid, cell, flag, y, y >= 0))
    results = {f: compare(grouped[f]) for f in FLAGS}
    for r in results.values():
        del r["cells"]
    save("flags", results)


def waivers(args, lines, missing):
    events = []
    for (raw,) in read(
        "SELECT payload FROM league_activity WHERE account_id=? AND season=? ORDER BY occurred_at,event_id",
        args,
    ):
        e = json.loads(raw)
        events.append(
            (datetime.fromtimestamp(e["date"] / 1000, timezone.utc), e["actions"])
        )
    drops = {}
    rows = []
    for at, actions in events:
        for a in actions:
            pid = a.get("player_id")
            if a["kind"] == "DROP":
                drops[pid] = at
            if a["kind"] not in ("ADD", "WAIVER ADD") or pid not in drops:
                continue
            drop = drops.pop(pid)
            if at - drop > timedelta(days=7) or at + FORTNIGHT > AS_OF:
                continue
            if any(
                drop - FORTNIGHT < t < drop or at < t <= at + FORTNIGHT for t in missing
            ):
                continue
            hist = lines.get(pid, [])
            prior = [
                fp
                for tip, fp, known in hist
                if drop - FORTNIGHT < tip < drop and known <= drop
            ]
            if not prior:
                continue
            after = sum(
                fp
                for tip, fp, known in hist
                if at < tip <= at + FORTNIGHT and known <= AS_OF
            )
            form = np.mean(prior)
            cell = "under15" if form < 15 else "15-25" if form < 25 else "25+"
            rows.append((pid, cell, a["kind"] == "WAIVER ADD", after, False))
    r = compare(rows)
    r.pop("retained", None)
    save("waivers", r)


if __name__ == "__main__":
    from .registration import register

    register("flags", "waivers")

    args, lines, missing = load()
    flags(lines, missing)
    waivers(args, lines, missing)
