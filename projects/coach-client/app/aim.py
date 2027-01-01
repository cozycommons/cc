"""Crosshair placement at first sight, from data/crosshair/<match_id>.json (written by geometry/crosshair.py).

Per game: the median angle between your aim and an enemy's head the first time you could see them,
within NEAR_M, against the lobby (the median of the other players' own medians in the same game).

Per map, "where you got caught": your first sights that ended with that enemy killing you within
COST_S seconds, with your crosshair at least MIN_DEG off. They are grouped by where the enemy stood
(its nearest callout and floor; SPOT_M apart on a map without callouts) and ranked by the total degrees off, so a spot counts for being frequent and for
being far off. Each spot keeps its worst sight for the 3D shot, and the head-height point to hold:
where that enemy stood, 76 cm above the capsule centre.

Spray control (spray_report): aimkit's per-bullet rows for every replay with bullet damage,
you against the lobby by bullet number, and the spray that drifted furthest for the 3D view.

Stdlib only: the server runs this. The ray casting lives in geometry/crosshair.py (numpy + Embree),
which the server starts as a background job (Refresher) after each replay import and at startup.
"""
from __future__ import annotations

import json
import math
import os
import shutil
import statistics
import subprocess
import threading
from pathlib import Path
from typing import Any

import evidence
import meta
from aimkit import spray, valorant
from replay_coach import position

Json = dict[str, Any]
NEAR_M = 30
COST_S = 5.0
MIN_DEG = 5.0
SPOT_M = 6.0
MAX_SPOTS = 5
EYE = 76  # cm, head above capsule centre (geometry/crosshair.EYE)
MIN_LOBBY_SIGHTS = 3  # a lobby player needs this many near first sights to count


def load(data: Path) -> dict[str, Json]:
    out = {}
    for path in sorted((data / "crosshair").glob("*.json")):
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        out[doc["match_id"]] = doc
    return out


def near(doc: Json) -> list[Json]:
    return [s for s in doc["sights"] if s["m"] <= NEAR_M]


def game(doc: Json, mine: set[str]) -> Json | None:
    """{you, lobby, n} median degrees for one game, or None without your own sights."""
    by: dict[str, list[float]] = {}
    for s in near(doc):
        by.setdefault(s["player"], []).append(s["deg"])
    you = [d for p, ds in by.items() if p in mine for d in ds]
    others = [statistics.median(ds) for p, ds in by.items() if p not in mine and len(ds) >= MIN_LOBBY_SIGHTS]
    if not you or not others:
        return None
    return {"you": round(statistics.median(you), 1), "lobby": round(statistics.median(others), 1), "n": len(you)}


def caught(doc: Json, match: Json, mine: set[str]) -> list[Json]:
    """Your first sights in this game that the enemy turned into your death within COST_S."""
    killed = {(k["round"], k["killer"]["puuid"], k["victim"]["puuid"]): k["time_in_round_in_ms"] / 1000
              for k in match.get("kills") or [] if k.get("time_in_round_in_ms") is not None}
    out = []
    for s in near(doc):
        t = killed.get((s["round"], s["enemy"], s["player"]))
        if s["player"] in mine and s["deg"] >= MIN_DEG and t is not None and 0 <= t - s["t"] <= COST_S:
            out.append({**s, "match_id": doc["match_id"], "died_s": round(t - s["t"], 1)})
    return out


def spots(events: list[Json], callouts: list[tuple[str, float, float]] | None) -> list[Json]:
    """Group caught events by the enemy's position and keep the costliest MAX_SPOTS."""
    groups: list[list[Json]] = []

    def where(e: Json) -> str | None:
        return meta.nearest(callouts, {"x": e["foe"][0], "y": e["foe"][1]}) if callouts else None

    # Same callout and floor, or within SPOT_M when the map has no callouts: one plain name per spot.
    for e in sorted(events, key=lambda e: -e["deg"]):
        home = next((g for g in groups if abs(e["foe"][2] - g[0]["foe"][2]) <= 300 and (
            where(e) == where(g[0]) if callouts else
            math.hypot(e["foe"][0] - g[0]["foe"][0], e["foe"][1] - g[0]["foe"][1]) <= SPOT_M * 100)), None)
        if home is None:
            groups.append([e])
        else:
            home.append(e)
    groups.sort(key=lambda g: -sum(e["deg"] for e in g))
    out = []
    for g in groups[:MAX_SPOTS]:
        worst = g[0]
        name = where(worst)
        stood = meta.nearest(callouts, {"x": worst["at"][0], "y": worst["at"][1]}) if callouts else None
        out.append({"callout": name, "from": stood, "times": len(g), "deg": round(statistics.median(e["deg"] for e in g)),
                    "aim": [worst["foe"][0], worst["foe"][1], worst["foe"][2] + EYE],
                    "match_id": worst["match_id"], "round": worst["round"], "t": worst["t"], "me": worst["player"],
                    "enemy": worst["enemy"], "worst_deg": round(worst["deg"]), "m": worst["m"], "view": worst["view"],
                    "positions": {worst["player"]: worst["at"], worst["enemy"]: worst["foe"]}})
    return out


def by_map(docs: dict[str, Json], matches: dict[str, Json], mine: set[str], callouts: meta.Callouts) -> dict[str, list[Json]]:
    events: dict[str, list[Json]] = {}
    for mid, doc in docs.items():
        if mid in matches:
            events.setdefault(doc["map"], []).extend(caught(doc, matches[mid], mine))
    return {m: spots(es, callouts.get(m)) for m, es in events.items() if es}


def sentence(s: Json) -> str:
    where = f"at {s['callout']}" if s["callout"] else "here"
    times = "once" if s["times"] == 1 else f"{s['times']} times"
    return f"An enemy {where} killed you {times} with your crosshair {s['deg']}° off; hold head height there."


class Refresher:
    """Runs geometry/crosshair.py in the background so data/crosshair stays current with no by-hand step.

    The script skips replays whose file is current, so a run with nothing new takes a second or two.
    It needs uv (it brings its own numpy and Embree); without uv the page simply has no crosshair rows."""

    def __init__(self, data: Path, script: Path) -> None:
        self.data, self.script = data, script
        self.lock = threading.Lock()
        self.again = False
        self.worker: threading.Thread | None = None
        self.status = "idle"

    def kick(self) -> None:
        with self.lock:
            if self.worker is not None and self.worker.is_alive():
                self.again = True
                return
            self.worker = threading.Thread(target=self.run, daemon=True)
            self.worker.start()

    def command(self) -> list[str] | None:
        uv = shutil.which("uv") or next((str(p) for p in (Path.home() / ".local" / "bin" / "uv.exe", Path.home() / ".local" / "bin" / "uv") if p.is_file()), None)
        if uv is None:
            return None
        return [uv, "run", "-q", "--no-project", "--python", "3.12", "--with", "embreex>=2.17,<3", "--with", "numpy>=1.24,<2",
                "python", "-I", str(self.script)]

    def run(self) -> None:
        try:
            while True:
                cmd = self.command()
                if cmd is None:
                    self.status = "uv not found"
                    return
                self.status = "running"
                flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)
                try:
                    done = subprocess.run(cmd, cwd=self.script.parent, env={**os.environ, "TAPE_CLIENT_DATA": str(self.data)},
                                          capture_output=True, text=True, timeout=1800, creationflags=flags)
                    self.status = "idle" if done.returncode == 0 else f"failed: {done.stderr.strip()[-300:]}"
                except (OSError, subprocess.TimeoutExpired) as err:
                    self.status = f"failed: {err}"
                with self.lock:
                    if not self.again:
                        return
                    self.again = False
        finally:
            with self.lock:
                self.worker = None


# ---------- spray control (aimkit) ----------

SPRAY_GROUP = "Vandal/Phantom"  # the home page line; the API has every group
FAR = "over 20 m"


def spray_report(docs: list[Json], matches: dict[str, Json], mine: set[str]) -> Json | None:
    """Spray numbers from every replay that kept bullet damage: you against the lobby and against
    higher-ranked players (above their own lobby's median rank), per weapon group, plus one bad spray.

    Everyone in the replays counts as lobby, so a player's numbers pool all their bullets."""
    rows: list = []
    rifle_rows: list[list] = []
    rifle_test = dict(valorant.GROUPS)[SPRAY_GROUP]
    above: set[str] = set()
    used = [d for d in docs if valorant.has_damage(d)]
    for doc in used:
        m = valorant.from_replay(doc, matches.get(doc["match_id"]))
        bullets = spray.bullets(m)
        rows += bullets
        rifle_rows.append([b for b in bullets if rifle_test(b.shot)])
        if m.tiers:
            mid = statistics.median(m.tiers.values())
            above |= {p for p, t in m.tiers.items() if t > mid and p not in mine}
    if not rows:
        return None
    groups = []
    for label, test in valorant.GROUPS:
        c = spray.compare(rows, mine, above, keep=lambda r, test=test: test(r.shot))
        if c["you"]["bullets"]:
            groups.append({"label": label, **c})
    rifle = next((g for g in groups if g["label"] == SPRAY_GROUP), None)
    line = None
    if rifle:
        y, lob = rifle["you"], rifle["lobby"]
        pairs: dict[str, list[tuple[float, float]]] = {"early": [], "late": [], "far": [], "early_vs_late": []}
        for bullets in rifle_rows:
            game = spray.compare(bullets, mine)
            y_game, lob_game = game["you"], game["lobby"]
            early, late = (y_game["bands"][band]["hit"] for band in ("1-3", "7+"))
            for key, you, other in (
                ("early", early, lob_game["bands"]["1-3"]["hit"]["median"]),
                ("late", late, lob_game["bands"]["7+"]["hit"]["median"]),
                ("far", y_game["lengths"][FAR]["median"], lob_game["lengths"][FAR]["median"]),
                ("early_vs_late", early, late),
            ):
                if you is not None and other is not None:
                    pairs[key].append((you, other))
        line = {
            "label": SPRAY_GROUP, "early": y["bands"]["1-3"]["hit"], "late": y["bands"]["7+"]["hit"],
            "n_early": y["bands"]["1-3"]["n"], "n_late": y["bands"]["7+"]["n"],
            "early_lobby": lob["bands"]["1-3"]["hit"]["median"], "late_lobby": lob["bands"]["7+"]["hit"]["median"],
            "players": lob["bands"]["7+"]["hit"]["players"],
            "far": y["lengths"][FAR]["median"], "far_n": y["lengths"][FAR]["n"], "far_lobby": lob["lengths"][FAR]["median"],
            "evidence": {key: evidence.paired(pair) for key, pair in pairs.items()},
        }
    worst = spray.worst_spray(rows, mine, keep=lambda r: rifle_test(r.shot))
    return {"replays": len(used), "groups": groups, "line": line, "worst": worst and spray_moment(worst, {d["match_id"]: d for d in used})}


def spray_moment(sp: list, docs: dict[str, Json]) -> Json:
    """One spray as a 3D-view moment: where you and the target stood, and each bullet's line."""
    doc = docs[sp[0].match]
    first = sp[0].shot
    t_ms = round(first.t * 1000)
    rnd = max((i for i, r in enumerate(doc["rounds"]) if r["start"] <= t_ms), default=0)
    me, foe = sp[0].player, sp[0].target
    positions = {p: [row[1], row[2], row[3]] for p in (me, foe) if (row := position(doc, p, t_ms))}
    early = [r for r in sp if r.index <= 3]
    late = [r for r in sp if r.index >= 7]
    rise = statistics.median(r.rise for r in late)
    way = "under" if rise < 0 else "over"
    return {
        "match_id": doc["match_id"], "round": rnd, "t": round((t_ms - doc["rounds"][rnd]["buy_end"]) / 1000, 2),
        "me": me, "enemy": foe, "positions": positions, "weapon": first.weapon, "m": round(sp[0].m),
        "bullets": [[round(r.shot.origin[0] * 100), round(r.shot.origin[1] * 100), round(r.shot.origin[2] * 100),
                     r.shot.yaw, r.shot.pitch, int(r.hit), round(r.m * 100)] for r in sp],
        "sentence": (f"You held a {first.weapon} spray for {sp[0].length} bullets at {round(sp[0].m)} m. Bullets 1-3 hit {sum(r.hit for r in early)} "
                     f"of {len(early)}, and bullets 7+ hit {sum(r.hit for r in late)} of {len(late)}, typically {abs(rise):.1f}° {way} the head."),
    }
