"""Valorant adapter: replay_ingest's per-match document plus the HenrikDev match -> aimkit.Match.

Replay units are centimetres and milliseconds. Shot z is the camera; track z is the capsule
centre, 76 cm below a standing player's camera, which is where we put the head. Shot
yaw/pitch include recoil and view_yaw/view_pitch don't (verified in replay_ingest's
docstring). Damage rows already name their shot, so hits join exactly.
"""
from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from .model import Hit, Kill, Match, Sample, Shot

Json = dict[str, Any]
EYE_CM = 76
CLASSES = {"rifle": "rifle", "smg": "smg", "sidearm": "pistol", "sniper_rifle": "sniper", "shotgun": "shotgun", "machine_gun": "mg"}
SEMI_RIFLES = {"Guardian"}  # a rifle by Riot's category, but tapped like a DMR
# The weapon groups the report shows, in order: (label, test on a bullet's shot).
GROUPS = (
    ("Vandal/Phantom", lambda s: s.weapon in ("Vandal", "Phantom")),
    ("Spectre", lambda s: s.weapon == "Spectre"),
    ("Sheriff/Ghost", lambda s: s.weapon in ("Sheriff", "Ghost")),
)
TIERS = ("Iron", "Bronze", "Silver", "Gold", "Platinum", "Diamond", "Ascendant", "Immortal", "Radiant")


def tier_number(name: str | None) -> int | None:
    """'Gold 2' -> 11; None for unranked."""
    if not name:
        return None
    word, _, div = name.partition(" ")
    if word not in TIERS:
        return None
    return TIERS.index(word) * 3 + (int(div) if div.isdigit() else 3)


def tier_name(n: int) -> str:
    return f"{TIERS[(n - 1) // 3]} {(n - 1) % 3 + 1}" if n < 25 else "Radiant"


class Track(Sequence[Sample]):
    """One player's replay track read as head samples, converting only the rows the engine looks at.

    A match has about 240,000 track rows and the engine needs a few around each shot, so building
    every Sample up front cost most of the analysis time."""

    def __init__(self, player: str, rows: list[list[float]]) -> None:
        self.player, self.rows = player, rows

    def __getitem__(self, i):  # type: ignore[override]
        if isinstance(i, slice):
            return [self[j] for j in range(*i.indices(len(self)))]
        r = self.rows[i]
        return Sample(r[0] / 1000, self.player, (r[1] / 100, r[2] / 100, (r[3] + EYE_CM) / 100))

    def __len__(self) -> int:
        return len(self.rows)


def from_replay(doc: Json, match: Json | None = None) -> Match:
    teams = {p: info["team"] for p, info in doc["players"].items()}
    shots = []
    for i, s in enumerate(doc["shots"]):
        cls = CLASSES.get(s.get("category") or "")
        if cls is None or not s.get("weapon"):
            continue  # abilities (Overdrive, Bladestorm, ...) and unknown equippables
        if s["weapon"] in SEMI_RIFLES:
            cls = "dmr"
        vy, vp = s.get("view_yaw"), s.get("view_pitch")
        shots.append(Shot(i, s["t"] / 1000, s["puuid"], s["weapon"], cls, (s["x"] / 100, s["y"] / 100, s["z"] / 100),
                          s["yaw"], s["pitch"], s.get("speed", 0) / 100, vy, vp))
    samples = {p: Track(p, rows) for p, rows in doc["tracks"].items()}
    hits = [Hit(d["t"] / 1000, d["puuid"], d["victim"], d["part"], d.get("damage", 0), d.get("shot"))
            for d in doc.get("damage") or []]
    kills, tiers = [], {}
    if match:
        rounds = doc["rounds"]
        for k in match.get("kills") or []:
            if k["round"] < len(rounds) and k.get("time_in_round_in_ms") is not None:
                kills.append(Kill((rounds[k["round"]]["buy_end"] + k["time_in_round_in_ms"]) / 1000, k["killer"]["puuid"], k["victim"]["puuid"]))
        for p in match.get("players") or []:
            tier = p.get("tier")
            if (n := tier_number(tier.get("name") if isinstance(tier, dict) else tier)) is not None:
                tiers[p["puuid"]] = n
    return Match(doc["match_id"], doc["map"], teams, shots, samples, hits, kills, tiers)


def has_damage(doc: Json) -> bool:
    """Replays imported before damage was kept have no hits, so no spray numbers."""
    return "damage" in doc
