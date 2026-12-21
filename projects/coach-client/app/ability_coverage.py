"""Audit imported replay evidence without exposing player names or account IDs."""

from __future__ import annotations

import gzip
import json
import os
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

Json = dict[str, Any]


def audit(data: Path) -> Json:
    agents: dict[str, Counter[str]] = defaultdict(Counter)
    my_flashes: dict[str, Counter[str]] = defaultdict(Counter)
    totals: Counter[str] = Counter()
    warnings = []
    mine = {a["puuid"] for a in json.loads((data / "accounts.json").read_text(encoding="utf-8"))}
    for path in sorted((data / "replays").glob("*.json.gz")):
        with gzip.open(path, "rt", encoding="utf-8") as stream:
            doc = json.load(stream)
        totals["replays"] += 1
        totals["rounds"] += len(doc["rounds"])
        label = f'{doc["map"]} ({len(doc["rounds"])} rounds)'
        match_path = data / "matches" / path.stem
        match = {}
        if match_path.exists():
            match = json.loads(match_path.read_text(encoding="utf-8"))
        else:
            warnings.append(f"{label} has no match summary.")
        names = {pid: p["agent"] for pid, p in doc["players"].items()}
        for player in match.get("players", []):
            agent = player["agent"]["name"]
            names[player["puuid"]] = agent
            for slot, count in (player.get("ability_casts") or {}).items():
                if count is not None:
                    agents[agent][slot] += count
                    totals["reported_casts"] += count
        for kill in match.get("kills", []):
            weapon = kill.get("weapon") or {}
            if weapon.get("type") == "Ability":
                agent = names.get(kill["killer"]["puuid"], "Unknown")
                agents[agent]["kill/" + (weapon.get("name") or weapon.get("id") or "unknown")] += 1
                totals["ability_kills"] += 1
        if "utility" not in doc:
            warnings.append(f"{label} has no utility stream.")
        if "abilities" not in doc:
            warnings.append(f"{label} predates ability event tracking.")
        for a in doc.get("abilities", []):
            agents[a["agent"]][a["phase"] + "/" + a["ability"]] += 1
            if a["phase"] == "nearsight" and "end" not in a:
                warnings.append(f"{label} has nearsight with no recorded end.")
        for effect in doc.get("utility", []):
            agents[effect["agent"]]["effect/" + effect["kind"]] += 1
        for flash in doc["flashes"]:
            caster = flash.get("puuid")
            agent = names.get(caster, "Unknown")
            agents[agent]["flash/" + flash["kind"]] += 1
            totals["flashes"] += 1
            if caster not in names:
                warnings.append(f"{label} has unassigned flash casts.")
            if caster in mine:
                row = my_flashes[agent]
                row["casts"] += 1
                row["recorded_path"] += int(len(flash.get("path") or []) >= 2)
                row["recorded_pop"] += int(bool(flash.get("pop")))
                row["timed_hits"] += int(any(h.get("t") is not None for h in flash.get("hits", [])))
    return {"totals": totals, "my_flashes": my_flashes, "agents": agents, "warnings": sorted(set(warnings))}


if __name__ == "__main__":
    root = Path(os.environ.get("TAPE_CLIENT_DATA", Path(__file__).parent / "data"))
    print(json.dumps(audit(root), indent=2, sort_keys=True))
