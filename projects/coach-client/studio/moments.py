from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any

import meta
import report
import swing
from coach import contexts

Json = dict[str, Any]


def reviewed_rounds(root: Path | None, match_id: str, player: str) -> list[Json]:
    if root is None:
        return []
    try:
        paths = sorted(root.glob(f"*/*_{match_id[:8]}.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        for path in paths:
            doc = json.loads(path.read_bytes())
            info = doc.get("meta", {})
            if info.get("match_id") == match_id and info.get("player", "").casefold() == player.casefold():
                return doc.get("rounds", [])
    except (OSError, ValueError):
        pass
    return []


MAX_TOP = 5  # the moments shown first: the ones behind this game's main lesson
MIN_TOP = 3  # topped up with the next costliest moments when the lesson has fewer
WINDOW_S = {"Site entry": 5.0}  # what a moment without its own habit event covers; 3 s (a trade) otherwise


def select(match: Json, doc: Json, mine: set[str], callouts: meta.Callouts, reports: Path | None, model: swing.WinModel | None = None) -> Json:
    """Teachable moments for one replayed game. With a win model, each moment carries the change in
    your team's chance to win the round, the game's main lesson is the habit that cost the most, and
    the moments behind it come first (`top` of them)."""
    contexts_here = contexts([match], mine)
    if not contexts_here:
        return {"moments": [], "top": 0, "lesson": None, "costs": []}
    ctx = contexts_here[0]
    me = ctx.puuid
    players = doc["players"]
    cs = callouts.get(doc["map"])
    moments: list[Json] = []
    seen: set[tuple[int, float]] = set()

    def add(n: int, seconds: float, source: str, kill: Json | None, text: str) -> None:
        if not 0 <= n < len(doc["rounds"]):
            return
        t = kill["time_in_round_in_ms"] / 1000 if kill else seconds
        if (n, t) in seen:
            return
        when = doc["rounds"][n]["buy_end"] + t * 1000
        rows = {p: row for p, track in doc["tracks"].items() if (row := report.sample_at(track, when))}
        if kill:
            # Riot includes living players in player_locations and the victim separately.
            xy = {v["player"]["puuid"]: v["location"] for v in kill["player_locations"]}
            killer, victim = kill["killer"]["puuid"], kill["victim"]["puuid"]
            xy[victim] = kill["location"]
            enemy = killer if killer in ctx.enemies else victim
        else:
            dead = {k["victim"]["puuid"] for k in ctx.kills if k["round"] == n and k["time_in_round_in_ms"] < t * 1000}
            xy = {p: {"x": r[1], "y": r[2]} for p, r in rows.items() if p not in dead}
            killer = victim = enemy = None
        if me not in xy:
            return

        def distance(p: str) -> float:
            return math.hypot(xy[p]["x"] - xy[me]["x"], xy[p]["y"] - xy[me]["y"]) / 100

        mate = min((ctx.team - {me}) & xy.keys(), key=distance, default=None)
        enemy = enemy or min(ctx.enemies & xy.keys(), key=distance, default=None)
        ids = {p for p in (me, mate, enemy, killer, victim) if p}
        if not ids <= xy.keys() or not ids <= players.keys():
            return
        # XY at a kill is authoritative even when the victim's last track ends a tick early.
        positions = {}
        for p in ids:
            row = rows.get(p)
            if row is None:
                return
            positions[p] = [xy[p]["x"], xy[p]["y"], row[3]]
        d = distance(mate) if mate else None
        if kill:
            a = "You" if killer == me else players[killer]["agent"]
            b = "you" if victim == me else players[victim]["agent"]
            if me not in (killer, victim):
                a = ("Your " if killer in ctx.team else "Their ") + a
                b = ("your " if victim in ctx.team else "their ") + b
            at = meta.nearest(cs, xy[victim]) if cs else None
            event = f"{a} killed {b}" + (f" at {at}" if at else "")
            previous = [k for k in ctx.kills if k["round"] == n and k["killer"]["puuid"] == me
                        and 0 < t * 1000 - k["time_in_round_in_ms"] <= 3000]
            if previous and victim == me:
                prev = max(previous, key=lambda k: k["time_in_round_in_ms"])
                gap = t - prev["time_in_round_in_ms"] / 1000
                event += f" {gap:.1f} s after you killed {players[prev['victim']['puuid']]['agent']}"
            if text:
                event += f", and {text}"
            else:
                remaining = xy.keys() - {victim}
                allies = ctx.team & remaining
                enemies = ctx.enemies & remaining
                if len(allies) == 1 and enemies and victim == me:
                    last = players[next(iter(allies))]["agent"]
                    event += f", leaving {last} in a 1v{len(enemies)}"
                elif kill is next((k for k in ctx.kills if k["round"] == n), None):
                    event += f", leaving your team in a {len(allies)}v{len(enemies)}"
                elif mate:
                    event += f" with your nearest teammate {d:.1f} m away"
                else:
                    event += " while you were the last player alive on your team"
            text = event + "."
        seen.add((n, t))
        moments.append(dict(round=n, t=t, link_time=seconds, source=source, sentence=text, me=me,
                            mate=mate, enemy=enemy, killer=killer, victim=victim, positions=positions,
                            distance_m=d, trade_m=report.NEAR_M))

    for r in reviewed_rounds(reports, doc["match_id"], players[me]["name"]):
        key = (r.get("feedback") or {}).get("key_moment") or {}
        clock = re.fullmatch(r"(\d+):(\d{2})(?:\.\d+)?", str(key.get("time", "")).strip())
        if not clock:
            continue
        n = r["number"] - 1
        t = int(clock[1]) * 60 + int(clock[2])
        what = key.get("what") or ""
        nearby = [k for k in ctx.kills if k["round"] == n and abs(k["time_in_round_in_ms"] / 1000 - t) <= 1]
        def mentioned(k: Json) -> tuple[int, float]:
            names = [k[role]["name"] for role in ("killer", "victim")]
            agents = [players.get(k[role]["puuid"], {}).get("agent", "") for role in ("killer", "victim")]
            hits = sum(bool(s and s.casefold() in what.casefold()) for s in names + agents)
            return hits, -abs(k["time_in_round_in_ms"] / 1000 - t)
        kill = max(nearby, key=mentioned, default=None)
        if kill and mentioned(kill)[0]:
            add(n, t, "Coach review", kill, "")
        elif what:
            add(n, t, "Coach review", None, what)

    by_time = {(k["round"], k["time_in_round_in_ms"], k["victim"]["puuid"]): k for k in ctx.kills}
    for chance in meta.trade_chances(ctx):
        kill = by_time[chance["round"], chance["t_ms"], chance["mate"]]
        add(chance["round"], chance["t_ms"] / 1000, "Trade chance", kill,
            f"{report.TRADE_WHAT[chance['kind']]} within 3 s")
    entries = report.site_entries([doc], {me}, {doc["match_id"]: match}, callouts)
    for row in (entries or {}).get("rows", []):
        delay = row["first_by_s"]
        detail = (f"{delay:g} s after {row['first_agent']}" if delay is not None else
                  f"{row['next_s']:g} s before {row['next_agent']}" if row["next_s"] is not None else
                  "before any teammate followed")
        add(row["round"] - 1, row["t"], "Site entry", None, f"You entered {row['site']} Site {detail}.")
    if model is None:
        return {"moments": moments, "top": len(moments), "lesson": None, "costs": []}

    rounds = {r.id: r for r in swing.rounds_of(match)}
    events = swing.habit_events(match, list(rounds.values()), me, model, swing.site_alone_rounds(entries).get(doc["match_id"]))
    for e in events:
        if e.kill["victim"]["puuid"] == me and swing.BY_HABIT[e.habit].fixable and e.habit != "site_alone":
            add(e.round, e.t_ms / 1000, "Your death", e.kill, "")
    by_kill = {(e.round, e.t_ms, e.kill["victim"]["puuid"]): e for e in events}
    mine_team = ctx.me["team_id"]

    def team_p(rnd: swing.Round, state: tuple[int, int, bool], t_ms: int) -> float:
        p = model.at(rnd, state, t_ms)
        return p if rnd.attackers == mine_team else 1 - p

    for m in moments:
        m["habit"], m["swing"] = None, 0.0
        rnd = rounds.get(m["round"])
        if rnd is None:
            continue
        t_ms = round(m["t"] * 1000)
        e = by_kill.get((m["round"], t_ms, m["victim"])) if m["victim"] else None
        if e is None and m["source"] == "Site entry":
            e = next((x for x in events if x.habit == "site_alone" and x.round == m["round"] and 0 <= x.t_ms - t_ms <= 5000), None)
        if e is not None:
            m["habit"], before, after = e.habit, e.p_before, e.p_after
        else:
            # Everything that happened in the next few seconds: a trade taken, or a second death.
            window = [k for k in rnd.kills if 0 <= k.t - t_ms <= WINDOW_S.get(m["source"], 3.0) * 1000]
            if not window:
                continue
            before, after = team_p(rnd, window[0].before, window[0].t), team_p(rnd, window[-1].after, window[-1].t)
        m["swing"] = round(after - before, 3)
        if abs(after - before) >= 0.01:
            m["sentence"] += f" Your team's chance to win the round went from {before:.0%} to {after:.0%}."

    costs = swing.per_game(events)
    key = swing.lesson(costs)
    top = sorted((m for m in moments if key and m["habit"] == key), key=lambda m: m["swing"])[:MAX_TOP]
    rest = sorted((m for m in moments if m not in top), key=lambda m: m["swing"])
    while len(top) < MIN_TOP and rest and rest[0]["swing"] < 0:
        top.append(rest.pop(0))
    rows = swing.cost_rows(costs)
    return {"moments": top + rest, "top": len(top), "costs": rows,
            "lesson": next((r for r in rows if r["habit"] == key), None)}
