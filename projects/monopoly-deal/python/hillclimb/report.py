"""Turns the JSONL logs into `summary.json`, `report.md` and `dashboard.html`."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .air_guard import CommandFailed
from .profiles import Format
from .study import Row, Workdir, read_jsonl

TEMPLATE = Path(__file__).with_name("dashboard_template.html")
TITLES = {"classic": "Classic", "no_mercy": "No Mercy"}
FULL_DECK = "full deck"


def z_score(row: Row) -> float:
    if row["se"] > 0:
        return row["gain"] / row["se"]
    return math.copysign(math.inf, row["gain"]) if row["gain"] else 0.0


def effect(row: Row) -> str:
    return f"{row['gain']:+.2f} ± {1.96 * row['se']:.2f}" if row else "–"


def gather(records: Sequence[Row], experiment: str, label: str) -> List[Row]:
    """Rows of the newest version of a job, joined across the calls it was split into."""
    mine = [r for r in records if r["experiment"] == experiment and r["label"] == label]
    if not mine:
        return []
    newest = mine[-1]
    rows: Dict[str, Row] = {}
    for record in mine:
        if (record["bots"], record["deals"]) == (newest["bots"], newest["deals"]):
            for i, row in enumerate(record["rows"]):
                rows[str(row.get("name", i))] = row
    return list(rows.values())


def effects(rows: Sequence[Row], gain: str = "gain", se: str = "se") -> List[Row]:
    out = [{"name": r["name"], "gain": r[gain], "se": r[se], "deals": r.get("deals")} for r in rows if gain in r]
    return sorted(out, key=lambda r: -r["gain"])


def verdict(fair: Sequence[Row]) -> Optional[str]:
    """Which style a full table should settle on, judged from both invasions."""
    full = {r["direction"]: z_score(r) for r in fair if r["deck"] == FULL_DECK}
    if len(full) < 2:
        return None
    waiter, layer = full["wait_among_players"], full["player_among_waiters"]
    if waiter > 1.96 and layer < 1.96:
        return "Waiting wins"
    if layer > 1.96 and waiter < 1.96:
        return "Laying down wins"
    if waiter > 1.96 and layer > 1.96:
        return "The rarer style wins"
    if waiter < -1.96 and layer < -1.96:
        return "Copying the table wins"
    if waiter < -1.96:
        return "Laying down holds its ground"
    if layer < -1.96:
        return "Waiting holds its ground"
    return "Too close to call"


SCOPES = ("overall", "opening", "behind", "ahead")


def rates(groups: Dict[str, Row]) -> List[Row]:
    out = []
    for name, g in groups.items():
        if g["n"]:
            share = g["wins"] / g["n"]
            error = 100 * math.sqrt(share * (1 - share) / g["n"])
            out.append({"name": name, "gain": 100 * share, "se": error, "deals": g["n"]})
    return out


def share_table(groups: Dict[str, Dict[str, List[int]]], slot: int) -> List[List[Any]]:
    """Share of each row's counts that fall in `slot`, for every scope, most common rows first."""
    out = []
    for name, scopes in sorted(groups.items(), key=lambda kv: -sum(kv[1]["overall"])):
        if sum(scopes["overall"]):
            cells = [f"{100 * scopes[s][slot] / sum(scopes[s]):.0f}%" if sum(scopes[s]) else "–" for s in SCOPES]
            out.append([name, *cells, sum(scopes["overall"])])
    return out


def format_summary(work: Workdir, fmt: Format) -> Row:
    def mine(name: str) -> List[Row]:
        return [r for r in read_jsonl(work.log_file(name)) if r["format"] == fmt.key]

    suite = mine("suite")
    finals = {r["name"]: r for r in mine("finals")}
    telemetry = {}
    for style in ("champion", "play_down", "wait_ambush"):
        rows = gather(suite, "format", style)
        if rows:
            telemetry[style] = rows[0]

    fair: Dict[Tuple[str, str], Row] = {}
    for record in suite:
        if record["experiment"] == "fair":
            row = record["rows"][0]
            fair[row["deck"], row["direction"]] = row
    situations = {r["name"]: r for r in gather(suite, "situations", "champion")}
    comeback = [
        {"my": c["my_sets"], "opp": c["max_opp_sets"], "win": r["gain"], "ci": 1.96 * r["se"], "n": r["deals"]}
        for c in situations.get("state_matrix", {}).get("cells", []) for r in rates({"cell": c})
    ]
    calls = situations.get("tough_luck_calls", {}).get("calls", {})
    tough_luck = [
        [scope, *(f"{100 * n / sum(calls[scope]):.0f}%" for n in calls[scope]), sum(calls[scope])]
        for scope in SCOPES if sum(calls.get(scope, []))
    ]

    matrix = gather(suite, "matrix", "gauntlet")
    invasions = [r for r in matrix if r["experiment"] == "matrix_invasion"]
    mixed = [{**r, "gain": r["wr"] - 100 / fmt.players, "deals": r["games"]}
             for r in matrix if r["experiment"] == "matrix_mixed" and r["games"]]
    rules = effects(gather(suite, "rules", "champion"))
    ideas = [{**r, "name": r["idea"]} for r in mine("ideas")]
    lift = (finals.get("champion", {}).get("vs_start") or {})
    return {
        "key": fmt.key,
        "title": f"{TITLES[fmt.ruleset]}, {fmt.players} players",
        "finals": finals,
        "crown": mine("crown"),
        "comeback_lift": {"gain": lift["comeback"], "se": lift["comeback_se"]} if "comeback" in lift else None,
        "comeback_rates": {k: lift.get(k) for k in ("base_comeback_wr", "cand_comeback_wr")} if lift else None,
        "ideas": effects(ideas),
        "kept_ideas": [r["idea"] for r in mine("picks") if r["kept"]],
        "telemetry": telemetry,
        "fair": list(fair.values()),
        "verdict": verdict(list(fair.values())),
        "comeback": comeback,
        "behind_states": rates(situations.get("salvage_buckets", {}).get("buckets", {})),
        "first_set": sorted(rates(situations.get("first_set_color", {}).get("colors", {})), key=lambda r: -r["gain"]),
        "jsn": share_table(situations.get("jsn_usage", {}).get("effects", {}), 0),
        "usage": share_table(situations.get("card_usage", {}).get("cards", {}), 1),
        "tough_luck": tough_luck,
        "debt_gifts": situations.get("debt_gifts", {}).get("gifts", {}),
        "rules": [r for r in rules if not r["name"].startswith("salvage_")],
        "salvage_rules": [r for r in rules if r["name"].startswith("salvage_")],
        "matrix": {
            "names": list(dict.fromkeys(r["resident"] for r in invasions)),
            "cells": [{"host": r["resident"], "guest": r["invader"], "gain": r["gain"], "se": r["se"]}
                      for r in invasions],
        },
        "mixed": effects(mixed),
        "power": effects(gather(suite, "power", "champion")),
        "remove_all": effects(gather(suite, "remove-all", "champion"), "first_seat_shift", "first_seat_shift_se"),
        "remove_one": effects(gather(suite, "remove-one", "champion"), "first_seat_shift", "first_seat_shift_se"),
    }


# Markdown --------------------------------------------------------------------------------------


def md_table(head: Sequence[str], rows: Sequence[Sequence[Any]]) -> str:
    lines = [head, ["---"] + ["---:"] * (len(head) - 1), *rows]
    return "\n".join("| " + " | ".join(str(c).replace("|", "\\|") for c in line) + " |" for line in lines)


def markdown(formats: Sequence[Row]) -> str:
    parts = ["# Monopoly Deal hill climb", "Gains are win-rate points on paired deals, with 95% confidence intervals."]
    for f in formats:
        parts.append(f"## {f['title']}")
        if f["finals"]:
            parts.append(md_table(["Bot", "Gain over its start", "Gain over untuned", "Changes kept", "Games"], [
                [k, effect(r["vs_start"]), effect(r["vs_untuned"]), r.get("accepted", "–"), r.get("games", "–")]
                for k, r in f["finals"].items()
            ]))
        if f["comeback_lift"]:
            parts.append(f"Comeback lift from salvage tuning: {effect(f['comeback_lift'])}")
        if f["verdict"]:
            parts.append(f"Laying down or waiting: **{f['verdict'].lower()}**")
        if f["fair"]:
            parts.append(md_table(["Deck", "Who switches", "Gain"],
                                  [[r["deck"], r["direction"].replace("_", " "), effect(r)] for r in f["fair"]]))
        if f["telemetry"]:
            parts.append(md_table(
                ["Style", "Turns", "First player wins", "Cards held", "Turns ending empty", "Winner's bank"],
                [[k, f"{r['turns']:.1f}", f"{r['seat_wins'][0]:.1f}%", f"{r['cards_kept']:.2f}",
                  f"{r['ended_empty']:.1f}%", f"${r['winner_bank']:.1f}M"] for k, r in f["telemetry"].items()],
            ))
        if f["comeback"]:
            cells = {(c["my"], c["opp"]): f"{c['win']:.1f}% ± {c['ci']:.1f}" for c in f["comeback"]}
            parts.append(md_table(["Your sets \\ best opponent", "0", "1", "2"],
                                  [[my, *(cells.get((my, opp), "–") for opp in range(3))] for my in range(3)]))
        if f["behind_states"]:
            parts.append(md_table(["Position when first behind", "Win rate", "Players"], [
                [r["name"], f"{r['gain']:.1f}% ± {1.96 * r['se']:.1f}", r["deals"]] for r in f["behind_states"]
            ]))
        for title, rows in (("Rule while behind", f["salvage_rules"]), ("Rule", f["rules"]),
                            ("Style at mixed tables, against an even share", f["mixed"]),
                            ("Card held at the start", f["power"]),
                            ("All copies removed: first player's wins", f["remove_all"]),
                            ("One copy removed: first player's wins", f["remove_one"])):
            if rows:
                parts.append(md_table([title, "Gain"], [[r["name"], effect(r)] for r in rows]))
        if f["matrix"]["names"]:
            names = f["matrix"]["names"]
            cells = {(c["host"], c["guest"]): effect(c) for c in f["matrix"]["cells"]}
            parts.append(md_table(["Table \\ one player switches to", *names],
                                  [[host, *(cells.get((host, guest), "–") for guest in names)] for host in names]))
        if f["ideas"]:
            kept = ", ".join(f["kept_ideas"]) or "none"
            parts.append(md_table(["Idea alone", "Gain"], [[r["name"], effect(r)] for r in f["ideas"]]))
            parts.append(f"Kept: {kept}")
    return "\n\n".join(parts) + "\n"


def write_report(work: Workdir, formats: Sequence[Format]) -> List[Path]:
    summaries = [format_summary(work, fmt) for fmt in formats]
    summaries = [s for s in summaries if s["finals"] or s["ideas"]]
    if not summaries:
        raise CommandFailed(f"no results in {work.root}")
    data = json.dumps({"formats": summaries})
    page = TEMPLATE.read_text().replace("__DATA__", data.replace("<", "\\u003c"))
    outputs = {"summary.json": json.dumps({"formats": summaries}, indent=1), "report.md": markdown(summaries),
               "dashboard.html": page}
    paths = []
    for name, text in outputs.items():
        path = work.root / name
        path.write_text(text)
        paths.append(path)
    return paths
