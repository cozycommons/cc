from __future__ import annotations

import bisect
import gzip
import json
import math
import os
import shutil
import subprocess
import tempfile
import time
from array import array
from collections import Counter, defaultdict
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

Json = dict[str, Any]
EYE = 76
TRACK_HZ = 10
FIGHT_TRACK_HZ = 50
FIGHT_PRE_MS = 3_500
FIGHT_POST_MS = 1_500
EXPORT_TIMEOUT_S = 900
ROUND_RPCS = ("ClientRoundStart", "ClientBuyPhaseEnd", "ClientGamePhaseBegin")
ROUND_STARTING = 3
IN_ROUND = 4
EVENT_TYPES = (
    "valorant_flash_cast", "valorant_flash_player_hit", "valorant_flash_path_updated", "valorant_flash_exploded",
    "valorant_shot_received", "valorant_nearsight_cast", "valorant_nearsight_player_hit",
    "valorant_nearsight_player_effect_ended",
)
UTILITY_ACTORS: tuple[tuple[str, str, str, int, int], ...] = (
    ("gameobject_smonk_newsmoke", "smoke", "Clove", 420, 13_500),
    ("zone_wraith_4_smoke", "smoke", "Omen", 450, 15_000),
    ("gameobject_sarge_4_smoke_production", "smoke", "Brimstone", 420, 19_500),
    ("gameobject_wushu_4_smokezone", "smoke", "Jett", 320, 2_500),
    ("zone_gumshoe_q_cage", "smoke", "Cypher", 320, 7_000),
    ("nebula", "smoke", "Astra", 450, 14_500),
    ("poisoncloud", "smoke", "Viper", 450, 15_000),
    ("smokeorb", "smoke", "Viper", 450, 15_000),
    ("waterdome", "smoke", "Harbor", 420, 15_000),
    ("gameobject_thorne_e_wall_segment", "wall", "Sage", 200, 40_000),
    ("gameobject_nox_wall_c", "wall", "Vyse", 320, 6_500),
    ("patch_sarge_q_molotov", "molly", "Brimstone", 420, 8_000),
    ("patch_phoenix_molotovfire", "molly", "Phoenix", 450, 4_000),
    ("gameobject_killjoy_4_beeswarm_damage", "molly", "Killjoy", 450, 4_000),
    ("patch_nox_barbedwire", "molly", "Vyse", 400, 6_500),
    ("patch_grenadier_q_semtex", "molly", "KAY/O", 400, 4_000),
    ("snakebite", "molly", "Viper", 450, 6_500),
    ("gameobject_grenadier_e_suppressionpulse", "knife", "KAY/O", 1500, 2_000),
)
ABILITY_SPAWNS = {
    "Projectile_Grenadier_Q_SemtexBasic_C": ("KAY/O", "FRAG/ment", "launch"),
    "Gameobject_Grenadier_X_UltPulseManager_C": ("KAY/O", "NULL/cmd", "cast"),
    "Gameobject_Grenadier_X_UltPulse_C": ("KAY/O", "NULL/cmd", "pulse"),
    "Projectile_Clay_4_Projectile_Primary_C": ("Raze", "Paint Shells", "launch"),
    "Projectile_Clay_Q_Satchel_Arming_C": ("Raze", "Blast Pack", "launch"),
    "Projectile_Clay_X_Rocket_C": ("Raze", "Showstopper", "launch"),
    "Projectile_Sarge_E_SpeedStim_C": ("Brimstone", "Stim Beacon", "launch"),
    "Projectile_Sarge_Q_Molotov_Production_C": ("Brimstone", "Incendiary", "launch"),
    "Projectile_Nox_BarbedWire_C": ("Vyse", "Razorvine", "launch"),
    "Gameobject_Nox_DisarmPulse_C": ("Vyse", "Steel Garden", "pulse"),
    "Projectile_Breach_4_FusionBlast_C": ("Breach", "Aftershock", "launch"),
}
NEARSIGHTS = {"reyna_leer": ("Reyna", "Leer"), "omen_paranoia": ("Omen", "Paranoia")}
UTILITY_HINTS = tuple({pat.split("_")[0] for pat, *_ in UTILITY_ACTORS} | {
    "Projectile_", "Gameobject_", "Smoke", "smoke", "Wall", "wall", "Molotov", "BeeSwarm", "BarbedWire",
    "SuppressionPulse", "Cage", "Nebula", "PoisonCloud", "Semtex", "SnakeBite",
})
DAMAGE_RPC = "MulticastNotifyDamage_Point"
PARTS = {"regional_damage__headshot": "head", "regional_damage__normal": "body", "regional_damage__legshot": "leg"}
VICTIM_CM = 100
FLIGHT_M = 50
MIN_IDENTITY_VOTES = 3
IDENTITY_RADIUS_CM = 150

Runner = Callable[..., Any]


class ReplayPrerequisiteError(RuntimeError):
    pass


class Track:
    def __init__(self) -> None:
        self.t = array("i")
        self.x, self.y, self.z = array("f"), array("f"), array("f")
        self.yaw, self.pitch, self.speed = array("f"), array("f"), array("f")

    def add(self, m: Json) -> None:
        p, v = m["position"], m["velocity"]
        self.t.append(m["time_ms"])
        self.x.append(p["x"])
        self.y.append(p["y"])
        self.z.append(p["z"])
        self.yaw.append(m["yaw"])
        self.pitch.append(m["pitch"])
        self.speed.append(math.hypot(v["x"], v["y"]))

    def at(self, t: int, tolerance: int = 250) -> int | None:
        i = bisect.bisect_left(self.t, t)
        best = None
        for j in (i - 1, i):
            if 0 <= j < len(self.t) and abs(self.t[j] - t) <= tolerance:
                if best is None or abs(self.t[j] - t) < abs(self.t[best] - t):
                    best = j
        return best


def background_creationflags() -> int:
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)


def export_replay(parser_command: Sequence[str], vrf: Path, out: Path, runner: Runner = subprocess.run) -> Json:
    result = runner(
        [*parser_command, "export", str(vrf), "-o", str(out)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=EXPORT_TIMEOUT_S, check=False,
        creationflags=background_creationflags(),
    )
    manifest_path = out / "manifest.json"
    if result.returncode or not manifest_path.is_file():
        detail = (result.stderr or result.stdout or "").strip()[-500:]
        raise RuntimeError(f"replay parser failed (rc={result.returncode}): {detail}")
    return json.loads(manifest_path.read_text(encoding="utf-8"))


def _classify_utility(cls_path: str) -> tuple[str, str, int, int] | None:
    short = (cls_path or "").rsplit("/", 1)[-1].lower()
    if not short or short.startswith(("default__ability_", "default__equippable_", "default__item_", "default__projectile_")):
        return None
    if "manager" in short:
        return None
    for pat, kind, agent, radius, dur_ms in UTILITY_ACTORS:
        if pat in short:
            return kind, agent, radius, dur_ms
    return None


def _is_candidate_event_line(line: str, tracking_utility: bool) -> bool:
    if '"actor_spawned"' in line and any(h in line for h in UTILITY_HINTS):
        return True
    if '"actor_closed"' in line and tracking_utility:
        return True
    return (
        any(t in line for t in EVENT_TYPES)
        or any(r in line for r in ROUND_RPCS)
        or DAMAGE_RPC in line
    )


def valid_clocks(starts: list[int], buy_ends: list[int], count: int) -> bool:
    return (
        len(starts) == len(buy_ends) == count
        and all(start < live for start, live in zip(starts, buy_ends))
        and all(live < next_start for live, next_start in zip(buy_ends, starts[1:]))
    )


def read_events(path: Path, expected_rounds: int | None = None) -> tuple[list[int], list[int], list[Json]]:
    starts: list[int] = []
    buy_ends: list[int] = []
    phase_starts: list[int] = []
    phase_live: list[int] = []
    events: list[Json] = []
    tracked_utility: set[int] = set()
    with path.open(encoding="utf-8") as f:
        for line in f:
            if not _is_candidate_event_line(line, bool(tracked_utility)):
                continue
            e = json.loads(line)
            et = e["type"]
            if et == "rpc_received":
                fn = e.get("function_name")
                if fn == DAMAGE_RPC:
                    events.append(e)
                elif fn == "ClientRoundStart":
                    starts.append(e["time_ms"])
                elif fn == "ClientBuyPhaseEnd":
                    buy_ends.append(e["time_ms"])
                elif fn == "ClientGamePhaseBegin":
                    phase = (e.get("payload") or {}).get("NewPhase")
                    if phase == ROUND_STARTING:
                        phase_starts.append(e["time_ms"])
                    elif phase == IN_ROUND:
                        phase_live.append(e["time_ms"])
            elif et == "actor_spawned":
                cls = e.get("archetype_path") or e.get("replication_class_path") or ""
                spawn = ABILITY_SPAWNS.get(cls.rsplit("/", 1)[-1].removeprefix("Default__"))
                if spawn:
                    agent, ability, phase = spawn
                    events.append({"type": "ability_spawn", "time_ms": e["time_ms"], "agent": agent,
                                   "ability": ability, "phase": phase})
                elif _classify_utility(cls) is not None and e.get("location") is not None:
                    gid = e.get("actor_net_guid")
                    if gid is not None:
                        tracked_utility.add(gid)
                        events.append(e)
            elif et == "actor_closed":
                gid = e.get("actor_net_guid")
                if gid in tracked_utility:
                    tracked_utility.discard(gid)
                    events.append(e)
            elif et in EVENT_TYPES:
                events.append(e)
    if expected_rounds is not None and not valid_clocks(starts, buy_ends, expected_rounds):
        if valid_clocks(phase_starts, phase_live, expected_rounds):
            return phase_starts, phase_live, events
        raise ReplayPrerequisiteError(
            f"replay has {len(buy_ends)} buy-phase ends and {len(phase_live)} live phases, "
            f"match has {expected_rounds} rounds without a complete ordered timeline"
        )
    return starts, buy_ends, events


def read_tracks(path: Path) -> dict[int, Track]:
    tracks: dict[int, Track] = defaultdict(Track)
    with path.open(encoding="utf-8") as f:
        for line in f:
            m = json.loads(line)
            if not m.get("error_sentinel"):
                tracks[m["shooter_character_net_guid"]].add(m)
    return tracks


def map_characters(match: Json, buy_ends: list[int], tracks: dict[int, Track]) -> dict[int, str]:
    votes: dict[int, Counter[str]] = defaultdict(Counter)
    for k in match.get("kills") or []:
        if k["round"] >= len(buy_ends):
            continue
        t = buy_ends[k["round"]] + k["time_in_round_in_ms"]
        live = [(c, i) for c, tr in tracks.items() if (i := tr.at(t)) is not None]
        for pl in k.get("player_locations") or []:
            lx, ly = pl["location"]["x"], pl["location"]["y"]

            def gap(ci: tuple[int, int]) -> float:
                return math.hypot(tracks[ci[0]].x[ci[1]] - lx, tracks[ci[0]].y[ci[1]] - ly)

            best = min(live, key=gap, default=None)
            if best and gap(best) < IDENTITY_RADIUS_CM:
                votes[best[0]][pl["player"]["puuid"]] += 1
    return {c: v.most_common(1)[0][0] for c, v in votes.items() if v.most_common(1)[0][1] >= MIN_IDENTITY_VOTES}


def shooter_of(shot: Json, t: int, tracks: dict[int, Track]) -> tuple[int, int] | None:
    loc = shot["location"]
    for c, tr in tracks.items():
        i = tr.at(t, 60)
        if i is not None and math.hypot(tr.x[i] - loc["x"], tr.y[i] - loc["y"]) < 60:
            return c, i
    return None


def signed_pitch(p: float) -> float:
    return p - 360 if p > 180 else p


def in_flight(loc: Json | None, cast: Json) -> list[int] | None:
    if not loc:
        return None
    throw = (cast["x"], cast["y"], cast["z"])
    p = min(([loc[k] * scale for k in "xyz"] for scale in (1, 100)), key=lambda q: math.dist(q, throw))
    return [round(v) for v in p] if math.dist(p, throw) <= FLIGHT_M * 100 else None


def ray_miss(origin: Json, direction: Json, point: Json) -> float:
    o, d, p = [origin[k] for k in "xyz"], [direction[k] for k in "xyz"], [point[k] for k in "xyz"]
    n = math.sqrt(sum(v * v for v in d)) or 1
    d = [v / n for v in d]
    w = [p[i] - o[i] for i in range(3)]
    along = max(sum(w[i] * d[i] for i in range(3)), 0)
    return math.dist(p, [o[i] + along * d[i] for i in range(3)])


def bullet_damage(e: Json, chars: dict[int, str], tracks: dict[int, Track], shot_rows: list[tuple[int, int, Json]]) -> Json | None:
    p = e.get("payload") or {}
    part = PARTS.get(p.get("RegionalDamage"))
    impact = p.get("DamageImpactLocation")
    c = (p.get("EventInstigatorPawn") or {}).get("net_guid")
    if part is None or impact is None or c not in chars:
        return None
    t = e["time_ms"]
    near = []
    for v, tr in tracks.items():
        i = tr.at(t, 60)
        if v != c and v in chars and i is not None:
            near.append((math.hypot(tr.x[i] - impact["x"], tr.y[i] - impact["y"]), v))
    d, victim = min(near, default=(math.inf, None))
    if d > VICTIM_CM:
        return None
    shot, best = None, math.inf
    lo = bisect.bisect_left(shot_rows, t - 50, key=lambda r: r[0])
    for j in range(lo, len(shot_rows)):
        ts, sc, raw = shot_rows[j]
        if ts > t + 50:
            break
        if sc == c:
            for av in raw.get("attack_vectors") or []:
                if (m := ray_miss(raw["location"], av, impact)) < best:
                    shot, best = j, m
    return {"t": t, "puuid": chars[c], "victim": chars[victim], "part": part, "damage": round(p.get("DamageDealt") or 0),
            "killed": bool(p.get("DamageKilledTarget")), "wall": bool(p.get("IsWallPenetration")),
            "shot": shot if best <= 50 else None, "x": round(impact["x"]), "y": round(impact["y"]), "z": round(impact["z"])}


def _merge_windows(points: list[int], pre: int = FIGHT_PRE_MS, post: int = FIGHT_POST_MS) -> list[tuple[int, int]]:
    if not points:
        return []
    spans = sorted((t - pre, t + post) for t in points)
    merged = [spans[0]]
    for lo, hi in spans[1:]:
        if lo <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], hi))
        else:
            merged.append((lo, hi))
    return merged


def build(manifest: Json, match: Json, starts: list[int], buy_ends: list[int], events: list[Json], tracks: dict[int, Track]) -> Json:
    chars = map_characters(match, buy_ends, tracks)

    def round_of(t: int) -> int:
        return max(bisect.bisect_right(starts, t) - 1, 0)

    def clock(t: int) -> Json:
        r = round_of(t)
        return {"t": t, "round": r, "tir": t - buy_ends[r] if r < len(buy_ends) else None}

    combat_ts = [e["time_ms"] for e in events if e.get("type") == "valorant_shot_received"]
    for k in match.get("kills") or []:
        rid, tir = k.get("round"), k.get("time_in_round_in_ms")
        if rid is not None and tir is not None and 0 <= rid < len(buy_ends):
            combat_ts.append(buy_ends[rid] + tir)
    fight_windows = _merge_windows(combat_ts)

    def in_fight(t: int) -> bool:
        if not fight_windows:
            return False
        i = bisect.bisect_right(fight_windows, (t, math.inf)) - 1
        return i >= 0 and fight_windows[i][0] <= t <= fight_windows[i][1]

    by_puuid: dict[str, list[int]] = defaultdict(list)
    for c, p in chars.items():
        by_puuid[p].append(c)
    out_tracks: dict[str, list[list[float]]] = {}
    slow_step = 1000 // TRACK_HZ
    fast_step = 1000 // FIGHT_TRACK_HZ
    for puuid, cs in by_puuid.items():
        rows = []
        for c in cs:
            tr = tracks[c]
            last = -slow_step
            for i in range(len(tr.t)):
                t_ms = tr.t[i]
                need = fast_step if in_fight(t_ms) else slow_step
                if t_ms - last >= need:
                    last = t_ms
                    rows.append([t_ms, round(tr.x[i]), round(tr.y[i]), round(tr.z[i]), round(tr.yaw[i], 1),
                                 round(signed_pitch(tr.pitch[i]), 2), round(tr.speed[i])])
        out_tracks[puuid] = sorted(rows)

    shots: list[Json] = []
    flashes: dict[Any, Json] = {}
    hits: dict[Any, list[Json]] = defaultdict(list)
    damage_rpcs: list[Json] = []
    shot_rows: list[tuple[int, int, Json]] = []
    flights: dict[Any, list[Json]] = defaultdict(list)
    active_utility: dict[int, Json] = {}
    utility_list: list[Json] = []
    abilities: list[Json] = []
    effects: dict[tuple, Json] = {}
    for e in events:
        et = e["type"]
        if et == "ability_spawn":
            abilities.append({**clock(e["time_ms"]), "agent": e["agent"], "ability": e["ability"], "phase": e["phase"]})
        elif et.startswith("valorant_nearsight_"):
            spec = NEARSIGHTS.get(e["nearsight_kind"])
            if not spec:
                continue
            agent, ability = spec
            event = {**clock(e["time_ms"]), "agent": agent, "ability": ability}
            if et == "valorant_nearsight_cast":
                abilities.append({**event, "phase": "cast",
                                  "player": e.get("caster_subject") or chars.get(e.get("caster_character_net_guid"))})
                continue
            key = (e.get("nearsight_actor_net_guid"), e.get("target_character_net_guid"), e.get("effect_id"))
            if et == "valorant_nearsight_player_hit":
                target = e.get("target_subject") or chars.get(e.get("target_character_net_guid"))
                item = {**event, "phase": "nearsight", "target": target}
                abilities.append(item)
                if None not in key:
                    effects[key] = item
            else:
                hit = effects.get(key)
                if hit and hit["t"] == e.get("applied_time_ms") and hit["t"] < e["time_ms"]:
                    hit["end"] = e["time_ms"]
        elif et == "rpc_received":
            damage_rpcs.append(e)
        elif et == "actor_spawned":
            cls = e.get("archetype_path") or e.get("replication_class_path") or ""
            spec = _classify_utility(cls)
            loc = e.get("location")
            gid = e.get("actor_net_guid")
            if spec and loc and gid is not None:
                kind, agent, radius, dur_ms = spec
                rot = e.get("rotation") or {}
                item = {
                    **clock(e["time_ms"]),
                    "end": e["time_ms"] + dur_ms,
                    "kind": kind,
                    "agent": agent,
                    "x": round(loc["x"]),
                    "y": round(loc["y"]),
                    "z": round(loc["z"]),
                    "radius": radius,
                }
                if rot.get("yaw") is not None:
                    item["yaw"] = round(float(rot["yaw"]), 1)
                active_utility[gid] = item
                utility_list.append(item)
        elif et == "actor_closed":
            item = active_utility.pop(e.get("actor_net_guid"), None)
            if item is not None:
                if item["kind"] == "knife":
                    item["end"] = min(e["time_ms"], item["t"] + 2_500)
                else:
                    item["end"] = max(item["t"] + 250, e["time_ms"])
        elif et == "valorant_shot_received":
            s = e["shot"]
            who = shooter_of(s, e["time_ms"], tracks)
            if who is None or who[0] not in chars:
                continue
            c, i = who
            eq = s.get("equippable") or {}
            shot_rows.append((e["time_ms"], c, s))
            shots.append({
                **clock(e["time_ms"]), "puuid": chars[c], "weapon": eq.get("name"), "category": eq.get("category"),
                "x": s["location"]["x"], "y": s["location"]["y"], "z": s["location"]["z"],
                "yaw": round(s["rotation"]["yaw"], 2), "pitch": round(signed_pitch(s["rotation"]["pitch"]), 2),
                "speed": round(tracks[c].speed[i]), "ammo": s.get("ammo_remaining"),
                "view_yaw": round(tracks[c].yaw[i], 2), "view_pitch": round(signed_pitch(tracks[c].pitch[i]), 2),
            })
        elif et == "valorant_flash_cast":
            flashes[e["flash_actor_net_guid"]] = {
                **clock(e["time_ms"]), "puuid": e.get("caster_subject"), "kind": e["flash_kind"],
                "x": e["location"]["x"], "y": e["location"]["y"], "z": e["location"]["z"],
                "yaw": round(e["rotation"]["yaw"], 1), "hits": [],
            }
        elif et == "valorant_flash_player_hit":
            hits[e["flash_actor_net_guid"]].append({
                "puuid": e.get("target_subject"), "seconds": round(e.get("initial_duration_seconds") or 0, 2), "t": e["time_ms"],
            })
        else:
            flights[e["flash_actor_net_guid"]].append(e)
    for guid, hs in hits.items():
        if guid in flashes:
            flashes[guid]["hits"] = hs
    for guid, es in flights.items():
        f = flashes.get(guid)
        if f is None:
            continue
        path, pop = [], None
        for e in sorted(es, key=lambda e: e["time_ms"]):
            p = in_flight(e.get("location"), f)
            if p is None:
                continue
            if e["type"] == "valorant_flash_exploded":
                pop = pop or [e["time_ms"], *p]
            elif not path or path[-1][1:] != p:
                path.append([e["time_ms"], *p])
        if pop and len(path) <= 1 and math.dist(pop[1:], (f["x"], f["y"], f["z"])) < 100:
            pop = None
        f["path"], f["pop"] = path, pop

    damage = []
    for e in damage_rpcs:
        if (d := bullet_damage(e, chars, tracks, shot_rows)) is not None:
            damage.append({**clock(d.pop("t")), **d})
    for item in utility_list:
        r = item["round"]
        next_start = starts[r + 1] if r + 1 < len(starts) else item["end"]
        item["end"] = min(item["end"], next_start)
        item["end_tir"] = (item["end"] - buy_ends[r]) if r < len(buy_ends) else None
    md = match["metadata"]
    return {
        "match_id": md["match_id"],
        "map": md["map"]["name"],
        "started_at": md.get("started_at"),
        "mode": (md.get("queue") or {}).get("id"),
        "scoreboard": {
            "winners": [r.get("winning_team") for r in match.get("rounds") or []],
            "stats": {
                p["puuid"]: {
                    **{key: stats.get(key) for key in ("score", "kills", "deaths", "assists", "headshots", "bodyshots", "legshots")},
                    "damage": (stats.get("damage") or {}).get("dealt"),
                }
                for p in match["players"] if (stats := p.get("stats"))
            },
            "kills": [
                {
                    "round": k["round"], "t": k.get("time_in_round_in_ms"),
                    "killer": (k.get("killer") or {}).get("puuid"), "victim": (k.get("victim") or {}).get("puuid"),
                    "assists": [a["puuid"] for a in k["assistants"] if a] if k.get("assistants") is not None else None,
                    "weapon_type": (k.get("weapon") or {}).get("type"),
                }
                for k in match.get("kills") or []
            ],
        },
        "build": manifest.get("replay_build"),
        "parser": manifest.get("parser_version"),
        "rounds": [{"start": s, "buy_end": b} for s, b in zip(starts, buy_ends)],
        "players": {
            p["puuid"]: {"name": f"{p['name']}#{p['tag']}", "team": p["team_id"], "agent": p["agent"]["name"],
                         "tracked": p["puuid"] in by_puuid}
            for p in match["players"]
        },
        "tracks": out_tracks,
        "shots": shots,
        "flashes": sorted(flashes.values(), key=lambda f: f["t"]),
        "abilities": sorted(abilities, key=lambda a: a["t"]),
        "utility": sorted(utility_list, key=lambda u: u["t"]),
        "damage": damage,
        "mapped_characters": len(chars),
    }


def check_match(match: Json, match_id: str) -> None:
    md = match.get("metadata") if isinstance(match, dict) else None
    if not isinstance(md, dict) or not isinstance(match.get("players"), list) or not isinstance(match.get("rounds"), list):
        raise ReplayPrerequisiteError("match JSON must be a match object with metadata, players and rounds")
    if md.get("match_id") != match_id:
        raise ReplayPrerequisiteError(f"match JSON is for {md.get('match_id')!r}, replay is {match_id!r}")
    if not any(k.get("player_locations") for k in match.get("kills") or []):
        raise ReplayPrerequisiteError("match JSON has no kills with player_locations; replay characters cannot be identified")


def compact_from_export(export_dir: Path, match: Json) -> Json:
    manifest = json.loads((export_dir / "manifest.json").read_text(encoding="utf-8"))
    starts, buy_ends, events = read_events(export_dir / "events.ndjson", len(match["rounds"]))
    tracks = read_tracks(export_dir / "movement.ndjson")
    doc = build(manifest, match, starts, buy_ends, events, tracks)
    if not doc["mapped_characters"]:
        raise ReplayPrerequisiteError("no replay character matched a player in the match JSON")
    return doc


def compact_replay(
    vrf: Path,
    match: Json,
    parser_command: Sequence[str],
    *,
    match_id: str | None = None,
    work_root: Path | None = None,
    runner: Runner = subprocess.run,
    log: Callable[[str], None] = lambda _msg: None,
) -> Json:
    expected_id = match_id or vrf.stem
    check_match(match, expected_id)
    if work_root is not None:
        work_root.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=f"{expected_id}-", dir=work_root))
    try:
        log(f"parsing {vrf.name}")
        export_replay(parser_command, vrf, work, runner)
        log("reading export")
        return compact_from_export(work, match)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _atomic_replace(tmp: Path, out: Path, *, attempts: int = 8, delay: float = 0.05) -> None:
    for attempt in range(attempts):
        try:
            tmp.replace(out)
            return
        except PermissionError:
            if attempt + 1 == attempts:
                raise
            time.sleep(delay * (attempt + 1))


def write_compact(doc: Json, out: Path) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    fd, tmp_name = tempfile.mkstemp(prefix=f".{out.name}.", suffix=".tmp", dir=out.parent)
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as raw:
            with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0, compresslevel=6) as gz:
                gz.write(payload)
        _atomic_replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)


def summary(doc: Json) -> Json:
    return {"match_id": doc["match_id"], "map": doc["map"], "players_tracked": doc["mapped_characters"],
            "shots": len(doc["shots"]), "hits": len(doc["damage"]), "flashes": len(doc["flashes"])}


def ingest(
    vrf: Path,
    data: Path,
    parser_command: Sequence[str],
    fetch_match: Callable[[str], Json],
    log: Callable[[str], None] = print,
    runner: Runner = subprocess.run,
) -> Json:
    doc = compact_replay(vrf, fetch_match(vrf.stem), parser_command, work_root=data / "tmp", runner=runner, log=log)
    write_compact(doc, data / "replays" / f"{doc['match_id']}.json.gz")
    return summary(doc)


def load_replays(data: Path, map_name: str | None = None) -> list[Json]:
    docs = []
    for path in sorted((data / "replays").glob("*.json.gz")):
        with gzip.open(path, "rt", encoding="utf-8") as f:
            doc = json.load(f)
        if not map_name or doc["map"] == map_name:
            docs.append(doc)
    return docs
