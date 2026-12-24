"""Coach rules that need a replay: flashes, movement while shooting, aim height,
spray length and rotation timing. Input is replay_ingest's per-match documents.

Thresholds are starting points, stated in each finding so they can be argued with.
World units are centimetres.
"""

from __future__ import annotations

import bisect
import math
import statistics
from typing import Any

from coach import Finding

Json = dict[str, Any]

BLIND = 0.5  # seconds; shorter hits are glances that barely matter
BURST_GAP = 350  # ms between shots that still counts as one burst
MOVING = 150  # units/s; run speed is about 675, so this is well past a counter-strafe
AIM_CONE = 6  # degrees of yaw within which an enemy counts as the target
EYE = 76
RUN_SPEED = 675
SITE_RADIUS = 1500
GUN_CATEGORIES = {"rifle", "sidearm", "sniper", "heavy", "smg"}


def fmt(ms: int | None) -> str:
    if ms is None:
        return "?"
    s = max(ms, 0) // 1000
    return f"{s // 60}:{s % 60:02d}"


def evidence(doc: Json, me: str, item: Json, text: str, at: Json | None = None, other: Json | None = None) -> Json:
    return {
        "match_id": doc["match_id"],
        "map": doc["map"],
        "started_at": doc.get("started_at"),
        "agent": doc["players"][me]["agent"],
        "round": item["round"] + 1,
        "time": fmt(item.get("tir")),
        "text": text,
        "at": at,
        "other": other,
    }


def my_puuid(doc: Json, mine: set[str]) -> str | None:
    return next((p for p in doc["players"] if p in mine), None)


def position(doc: Json, puuid: str, t: int, tolerance: int = 200) -> list | None:
    rows = doc["tracks"].get(puuid) or []
    i = bisect.bisect_left(rows, [t])
    best = None
    for j in (i - 1, i):
        if 0 <= j < len(rows) and abs(rows[j][0] - t) <= tolerance:
            if best is None or abs(rows[j][0] - t) < abs(rows[best][0] - t):
                best = j
    return None if best is None else rows[best]


def xy(row: list | Json) -> Json:
    return {"x": row[1], "y": row[2]} if isinstance(row, list) else {"x": row["x"], "y": row["y"]}


# ---------- flashes ----------


def flash_review(docs: list[Json], mine: set[str]) -> Finding | None:
    total = team = whiff = 0
    evidence_list = []
    for doc in docs:
        me = my_puuid(doc, mine)
        if not me:
            continue
        my_team = doc["players"][me]["team"]
        for f in doc["flashes"]:
            if f["puuid"] != me:
                continue
            total += 1
            enemies = [h for h in f["hits"] if h["seconds"] >= BLIND and doc["players"].get(h["puuid"], {}).get("team") not in (None, my_team)]
            mates = [h for h in f["hits"] if h["seconds"] >= BLIND and h["puuid"] != me and doc["players"].get(h["puuid"], {}).get("team") == my_team]
            selfie = [h for h in f["hits"] if h["seconds"] >= BLIND and h["puuid"] == me]
            team += bool(mates or selfie)
            whiff += not enemies
            if mates or selfie or not enemies:
                parts = []
                if mates:
                    parts.append(f"blinded {len(mates)} teammate{'s' if len(mates) > 1 else ''} ({max(h['seconds'] for h in mates):.1f}s)")
                if selfie:
                    parts.append(f"blinded yourself ({selfie[0]['seconds']:.1f}s)")
                parts.append(f"{len(enemies)} enemies blinded" if enemies else "no enemy blinded")
                mate_pos = position(doc, mates[0]["puuid"], mates[0]["t"]) if mates else None
                evidence_list.append(
                    evidence(doc, me, f, f"{f['kind'].replace('_', ' ')}: " + ", ".join(parts), xy(f), mate_pos and xy(mate_pos))
                )
    if total < 5:
        return None
    team_rate, whiff_rate = team / total, whiff / total
    if team_rate < 0.15 and whiff_rate < 0.4:
        return None
    fix = []
    if team_rate >= 0.15:
        fix.append("Call your flash before you throw it, and throw it so it pops past your teammates' line of sight (bounce it off a wall, or right-click it around the corner they're about to swing).")
    if whiff_rate >= 0.4:
        fix.append("Flashes that blind nobody are wasted: aim them at where defenders stand (the heatmap's red spots), not just at the entrance.")
    return Finding(
        "flash_review",
        "Your flashes hit teammates or nobody",
        " ".join(fix),
        f"{total} flashes: {team} blinded a teammate or you, {whiff} blinded no enemy for {BLIND}s or more.",
        team + whiff,
        evidence_list,
    )


# ---------- gunplay ----------


def bursts(doc: Json, me: str) -> list[list[Json]]:
    out: list[list[Json]] = []
    for s in doc["shots"]:
        if s["puuid"] != me or (s.get("category") or "") not in GUN_CATEGORIES:
            continue
        if out and s["t"] - out[-1][-1]["t"] <= BURST_GAP and s["weapon"] == out[-1][-1]["weapon"]:
            out[-1].append(s)
        else:
            out.append([s])
    return out


def moving_shots(docs: list[Json], mine: set[str]) -> Finding | None:
    n = moving = 0
    ev = []
    for doc in docs:
        me = my_puuid(doc, mine)
        if not me:
            continue
        for b in bursts(doc, me):
            first = b[0]
            if first["category"] == "smg":
                continue  # SMGs are built to be fired on the move
            n += 1
            if first["speed"] > MOVING:
                moving += 1
                ev.append(evidence(doc, me, first, f"First {first['weapon']} shot at {first['speed'] / 100:.1f} m/s", xy(first)))
    if n < 15 or moving / n < 0.2:
        return None
    return Finding(
        "moving_shots",
        "You shoot while moving",
        "Rifles and pistols are only accurate when you've stopped. Counter-strafe (tap the opposite key) before the first bullet, or stop, then shoot.",
        f"{moving} of {n} non-SMG bursts started while moving faster than {MOVING / 100:.1f} m/s (running is about {RUN_SPEED / 100:.2f} m/s).",
        moving,
        ev,
    )


DUEL_WINDOW = 3000  # a burst counts as part of a duel if one of you dies within 3 s


def duels(doc: Json, me: str, match: Json | None) -> dict[str, list[int]]:
    """Enemy puuid -> replay times when you killed them or they killed you."""
    out: dict[str, list[int]] = {}
    for k in (match or {}).get("kills") or []:
        if k["round"] >= len(doc["rounds"]):
            continue
        a, b = k["killer"]["puuid"], k["victim"]["puuid"]
        if me in (a, b) and a != b:
            out.setdefault(b if a == me else a, []).append(doc["rounds"][k["round"]]["buy_end"] + k["time_in_round_in_ms"])
    return out


def duel_targets(doc: Json, me: str, match: Json | None) -> list[tuple[list[Json], str, list]]:
    """Bursts aimed at an enemy you were actually dueling.

    Without line-of-sight data, "an enemy within the aim cone" could be behind a
    wall, so the enemy must also kill you or die to you within DUEL_WINDOW.
    """
    linked = duels(doc, me, match)
    out = []
    for b in bursts(doc, me):
        s = b[0]
        best = None
        for e, times in linked.items():
            if not any(0 <= t - s["t"] <= DUEL_WINDOW for t in times):
                continue
            row = position(doc, e, s["t"])
            if not row:
                continue
            dx, dy = row[1] - s["x"], row[2] - s["y"]
            dist = math.hypot(dx, dy)
            if dist < 300 or dist > 6000:
                continue
            # Unreal yaw: degrees, 0 = +x, increasing toward +y.
            off = abs((math.degrees(math.atan2(dy, dx)) - s["yaw"] + 180) % 360 - 180)
            if off <= AIM_CONE and (best is None or off < best[0]):
                best = (off, e, row)
        if best:
            out.append((b, best[1], best[2]))
    return out


def first_shot_misses(doc: Json, player: str, match: Json | None) -> list[tuple[float, Json, list, float]]:
    """(vertical miss in cm at the target, first shot, target row, distance) for each dueling burst.

    Negative means below head height. On a 24-round Bind match the per-player
    medians tracked headshot rate: 0 to -7 cm for the 33-43% HS players, -11 to
    -29 cm for the 9-18% ones.
    """
    out = []
    for b, _enemy, row in duel_targets(doc, player, match):
        s = b[0]
        dist = math.hypot(row[1] - s["x"], row[2] - s["y"])
        # Shot z is the shooter's camera; track z is the enemy's capsule centre, so add EYE for their head.
        need = math.degrees(math.atan2(row[3] + EYE - s["z"], dist))
        out.append((math.tan(math.radians(s["pitch"] - need)) * dist, s, row, dist))
    return out


def aim_height(docs: list[Json], mine: set[str], matches: dict[str, Json]) -> Finding | None:
    misses = []
    lobby: list[float] = []  # every other player's median, one per player per match
    ev = []
    for doc in docs:
        me = my_puuid(doc, mine)
        if not me:
            continue
        match = matches.get(doc["match_id"])
        for miss, s, row, dist in first_shot_misses(doc, me, match):
            misses.append(miss)
            if miss < -20:
                ev.append((miss, evidence(doc, me, s, f"First shot {abs(miss):.0f} cm below head height at {dist / 100:.0f} m", xy(s), xy(row))))
        for p in doc["players"]:
            if p != me and (m := [r[0] for r in first_shot_misses(doc, p, match)]) and len(m) >= 5:
                lobby.append(statistics.median(m))
    if len(misses) < 10:
        return None
    med = statistics.median(misses)
    if med > -10:
        return None
    ev.sort(key=lambda r: r[0])
    compare = ""
    if lobby:
        better = sum(1 for x in lobby if x > med)
        compare = f" {better} of {len(lobby)} other players in your matches aimed higher (lobby median {abs(statistics.median(lobby)):.0f} cm below)."
    return Finding(
        "aim_height",
        "Your crosshair sits below head height",
        "Pre-aim where a head will appear, not the floor or the chest. Before you peek, line your crosshair up with a head-height mark on the wall.",
        f"Your first shot in a duel lands a median {abs(med):.0f} cm below head height ({len(misses)} duels).{compare}",
        sum(1 for m in misses if m < -20),
        [e for _, e in ev],
    )


def long_sprays(docs: list[Json], mine: set[str], matches: dict[str, Json]) -> Finding | None:
    far = sprayed = 0
    ev = []
    for doc in docs:
        me = my_puuid(doc, mine)
        if not me:
            continue
        for b, enemy, row in duel_targets(doc, me, matches.get(doc["match_id"])):
            if b[0]["category"] != "rifle":
                continue
            dist = math.hypot(row[1] - b[0]["x"], row[2] - b[0]["y"])
            if dist < 2000:
                continue
            far += 1
            if len(b) >= 6:
                sprayed += 1
                ev.append(evidence(doc, me, b[0], f"{len(b)}-bullet {b[0]['weapon']} spray at {dist / 100:.0f} m", xy(b[0]), xy(row)))
    if far < 8 or sprayed / far < 0.3:
        return None
    return Finding(
        "long_sprays",
        "You spray at long range",
        "Past 20 m a rifle spray goes everywhere. Tap or burst 2–3 bullets, let the crosshair reset, then fire again.",
        f"{sprayed} of {far} rifle fights beyond 20 m were 6+ bullet sprays.",
        sprayed,
        ev,
    )


# ---------- rotations ----------


def rotation_timing(docs: list[Json], mine: set[str], matches: dict[str, Json]) -> Finding | None:
    delays = []
    ev = []
    for doc in docs:
        me = my_puuid(doc, mine)
        match = matches.get(doc["match_id"])
        if not me or not match:
            continue
        my_team = doc["players"][me]["team"]
        for r in match.get("rounds") or []:
            plant = r.get("plant")
            if not plant or r["id"] >= len(doc["rounds"]) or plant["player"]["team"] == my_team:
                continue  # only rounds you defended
            t0 = doc["rounds"][r["id"]]["buy_end"] + plant["round_time_in_ms"]
            row = position(doc, me, t0)
            if not row:
                continue  # dead at plant
            site = plant["location"]
            d0 = math.hypot(row[1] - site["x"], row[2] - site["y"])
            if d0 < 3000:
                continue
            expected = (d0 - SITE_RADIUS) / RUN_SPEED * 1000
            end = doc["rounds"][r["id"] + 1]["start"] if r["id"] + 1 < len(doc["rounds"]) else t0 + 45000
            died = next(
                (doc["rounds"][r["id"]]["buy_end"] + k["time_in_round_in_ms"]
                 for k in match.get("kills") or [] if k["round"] == r["id"] and k["victim"]["puuid"] == me),
                None,
            )
            if died is not None:
                if died <= t0:
                    continue  # dead before the plant; tracks can outlive the death briefly
                end = min(end, died)
            arrived = None
            for rr in doc["tracks"][me]:
                if t0 <= rr[0] <= end and math.hypot(rr[1] - site["x"], rr[2] - site["y"]) <= SITE_RADIUS:
                    arrived = rr[0]
                    break
            extra = ((arrived - t0) - expected) if arrived else None
            if extra is not None:
                delays.append(extra)
            if extra is None or extra > 4000:
                item = {"round": r["id"], "tir": plant["round_time_in_ms"]}
                if extra is not None:
                    what = f"reached site {extra / 1000:.0f}s slower than a straight run"
                elif died is not None and died <= end:
                    what = f"died {(died - t0) / 1000:.0f}s after the plant without reaching site"
                else:
                    what = "never reached the site before the round ended"
                ev.append(evidence(doc, me, item, f"{d0 / 100:.0f} m from site {plant.get('site')} at plant; {what}", xy(row), site))
    if len(delays) + len(ev) < 3 or len(ev) < 2:
        return None
    med = statistics.median(delays) if delays else None
    return Finding(
        "rotation_timing",
        "Your rotations are slow",
        "When the spike goes down elsewhere, take the shortest route and run, holding your knife out. Rewatch these rounds from the plant and note what you were doing.",
        f"{len(ev)} defense rounds where you were slow or never arrived" + (f"; median extra time over a straight run {med / 1000:.1f}s." if med is not None else "."),
        len(ev),
        ev,
    )


def replay_findings(docs: list[Json], mine: set[str], matches: dict[str, Json]) -> list[Finding]:
    found = [
        flash_review(docs, mine),
        moving_shots(docs, mine),
        aim_height(docs, mine, matches),
        long_sprays(docs, mine, matches),
        rotation_timing(docs, mine, matches),
    ]
    return [f for f in found if f]
