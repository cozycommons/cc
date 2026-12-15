"""Grade KAY/O flashes in a replay round and suggest forgiving 3D pop-flash alternatives.

Teammate blind duration thresholds (validated on real replays):
- < 0.60 s: harmless behind-the-back graze (not counted as a team-flash)
- 0.60 - 1.24 s: minor partial graze
- >= 1.25 s: real full team-flash
"""

from __future__ import annotations

import math
from typing import Any

import flash_sim
import report

Json = dict[str, Any]

ENEMY_FULL_BLIND_S = 1.50
ENEMY_PARTIAL_BLIND_S = 0.60
MATE_GRAZE_S = 0.60
MATE_FULL_BLIND_S = 1.25
CURVEBALL_MS = 600
NEAR_ENEMY_M = 35.0
EYE_Z_CM = 76.0  # track z is capsule centre, 76 cm below eye (same as aim.EYE / crosshair.EYE)


def _player_eye(tracks: dict[str, list[list[float]]], puuid: str, t_ms: float) -> tuple[tuple[float, float, float], float] | None:
    pos = report.sample_at(tracks.get(puuid, []), t_ms)
    if pos is None or len(pos) < 5:
        return None
    return ((float(pos[1]), float(pos[2]), float(pos[3]) + EYE_Z_CM), float(pos[4]))


def _friendly_kind(kind_raw: str, agent: str) -> str:
    k = kind_raw.lower()
    if "kayo_flash" in k:
        return "KAY/O Right-click" if "underhand" in k else "KAY/O Left-click"
    if "phoenix_curveball" in k:
        if "left" in k:
            return "Phoenix Curveball (Left)"
        if "right" in k:
            return "Phoenix Curveball (Right)"
        return "Phoenix Curveball"
    if "skye" in k:
        return "Skye Bird"
    return f"{agent} flash" if agent else (kind_raw or "Flash")


def _synth_curveball_path(
    eye_cm: tuple[float, float, float],
    yaw_deg: float,
    pitch_deg: float,
    turn_sign: float,
    throw_tir: float,
    fuse_s: float,
    mesh: flash_sim.CollisionMesh | None,
) -> list[list[float]]:
    """Synthesize a realistic 0.6 s Phoenix Curveball arc when replay projectile ticks are absent."""
    steps = 12
    dt = max(0.02, fuse_s / steps)
    speed_mps = 12.5
    px, py, pz = eye_cm[0] * 0.01, eye_cm[1] * 0.01, eye_cm[2] * 0.01
    p_rad = math.radians(max(-35.0, min(35.0, pitch_deg)))
    pts: list[list[float]] = [[round(max(0.0, throw_tir), 3), round(px * 100, 1), round(py * 100, 1), round(pz * 100, 1)]]
    for i in range(1, steps + 1):
        frac = i / steps
        # Straight out first ~25%, then smooth 85-degree curve left or right
        cur_yaw = math.radians(yaw_deg + turn_sign * 85.0 * max(0.0, (frac - 0.15) / 0.85) ** 1.45)
        cp = math.cos(p_rad)
        dx = math.cos(cur_yaw) * cp * speed_mps * dt
        dy = math.sin(cur_yaw) * cp * speed_mps * dt
        dz = math.sin(p_rad) * speed_mps * dt * 0.65
        if mesh is not None:
            hit = mesh.raycast((px, py, pz), (dx, dy, dz))
            if hit is not None:
                _, hpos, nrm = hit
                px = hpos[0] + 0.08 * nrm[0]
                py = hpos[1] + 0.08 * nrm[1]
                pz = hpos[2] + 0.08 * nrm[2]
                pts.append([round(max(0.0, throw_tir + i * dt), 3), round(px * 100, 1), round(py * 100, 1), round(pz * 100, 1)])
                break
        px += dx
        py += dy
        pz += dz
        pts.append([round(max(0.0, throw_tir + i * dt), 3), round(px * 100, 1), round(py * 100, 1), round(pz * 100, 1)])
    return pts


def _kill_times(doc: Json, match: Json | None, rid: int) -> list[tuple[int, str, str]]:
    out: list[tuple[int, str, str]] = []
    rounds = doc.get("rounds") or []
    if not match or rid >= len(rounds):
        return out
    buy_end = rounds[rid]["buy_end"]
    for k in match.get("kills") or []:
        if k.get("round") != rid:
            continue
        t = k.get("time_in_round_in_ms")
        if t is None:
            continue
        out.append((buy_end + t, k["killer"]["puuid"], k["victim"]["puuid"]))
    out.sort()
    return out


def grade_round_flashes(
    doc: Json,
    match: Json | None,
    rid: int,
    me: str | None,
    mesh: flash_sim.CollisionMesh | None,
    *,
    solve_alternatives: bool = True,
) -> list[Json]:
    """Grade all flashes thrown by `me` in round `rid` (0-indexed)."""
    if not me:
        return []
    rounds = doc.get("rounds") or []
    if rid < 0 or rid >= len(rounds):
        return []
    buy_end = rounds[rid]["buy_end"]
    players = doc.get("players") or {}
    my_team = (players.get(me) or {}).get("team")
    if not my_team:
        return []
    tracks = doc.get("tracks") or {}
    team = {pid: player.get("team") for pid, player in players.items()}
    kills = _kill_times(doc, match, rid)
    deaths: dict[str, int] = {}
    for kt, _, victim in kills:
        deaths[victim] = min(deaths.get(victim, kt), kt)

    graded: list[Json] = []
    for f in doc.get("flashes") or []:
        if f.get("round") != rid or f.get("puuid") != me:
            continue
        kind_raw = f.get("kind") or ""
        t_throw = float(f.get("t") or 0)
        pop = f.get("pop") or []
        path = f.get("path") or []
        curveball = "phoenix_curveball" in kind_raw.lower()
        onset = min((h["t"] for h in f.get("hits") or [] if h.get("t") is not None), default=None)
        # A blind can be recorded even when no projectile or explosion was captured.
        t_pop = pop[0] if pop else onset
        if t_pop is None:
            t_pop = t_throw + (CURVEBALL_MS if curveball else 1200)
        path_recorded = len(path) >= 2
        throw_tir = round((t_throw - buy_end) / 1000.0, 2)
        pop_tir = round((t_pop - buy_end) / 1000.0, 3)

        # Classify hits by enemy / teammate / self with verified duration thresholds
        enemy_full: list[Json] = []
        enemy_partial: list[Json] = []
        mate_full: list[Json] = []
        mate_graze: list[Json] = []
        self_full = False
        for h in f.get("hits") or []:
            pid = h.get("puuid")
            sec = float(h.get("seconds") or 0.0)
            p_info = players.get(pid) or {}
            agent = p_info.get("agent") or "Player"
            if pid == me:
                if sec >= MATE_FULL_BLIND_S:
                    self_full = True
            elif p_info.get("team") == my_team:
                if sec >= MATE_FULL_BLIND_S:
                    mate_full.append({"puuid": pid, "agent": agent, "seconds": round(sec, 2)})
                elif sec >= MATE_GRAZE_S:
                    mate_graze.append({"puuid": pid, "agent": agent, "seconds": round(sec, 2)})
            else:
                if sec >= ENEMY_FULL_BLIND_S:
                    enemy_full.append({"puuid": pid, "agent": agent, "seconds": round(sec, 2)})
                elif sec >= ENEMY_PARTIAL_BLIND_S:
                    enemy_partial.append({"puuid": pid, "agent": agent, "seconds": round(sec, 2)})

        # Gather living enemies and teammates at pop time
        enemies_at_pop: list[Json] = []
        mates_at_pop: list[Json] = []
        for pid, p_info in players.items():
            if deaths.get(pid, math.inf) <= t_pop:
                continue
            eye_yaw = _player_eye(tracks, pid, t_pop)
            if eye_yaw is None:
                continue
            entry = {"puuid": pid, "agent": p_info.get("agent") or "Player", "eye": eye_yaw[0], "yaw": eye_yaw[1]}
            if pid == me:
                continue
            if p_info.get("team") == my_team:
                mates_at_pop.append(entry)
            else:
                enemies_at_pop.append(entry)

        # Measure enemy dodge window (earliest cue across the checked viewpoints)
        dodge_ms: int | None = None
        if len(pop) >= 4 and path:
            hit_ids = {e["puuid"] for e in enemy_full + enemy_partial}
            check_targets = [e for e in enemies_at_pop if e["puuid"] in hit_ids] or enemies_at_pop
            dws = []
            for en in check_targets:
                dw = flash_sim.dodge_window_ms(mesh, path, pop, en["eye"], en["yaw"], times_are_ms=True)
                if dw is not None:
                    dws.append(dw)
            if dws:
                dodge_ms = max(dws)

        if dodge_ms is None:
            dodge_label = "Dodge time unknown"
        elif dodge_ms <= flash_sim.POP_FLASH_MS:
            dodge_label = "Pop-flash"
        elif dodge_ms <= flash_sim.TIGHT_FLASH_MS:
            dodge_label = "Tight"
        else:
            dodge_label = "Telegraphed"

        blinds = [
            {**h, "t": h["t"] if h.get("t") is not None else t_pop}
            for h in f.get("hits") or []
            if team.get(h.get("puuid")) not in (None, my_team)
            and float(h.get("seconds") or 0) >= report.MIN_BLIND_S
            and (h.get("t") is not None or pop)
        ]
        converted = report.blind_followup(blinds, kills, team, me)
        swing_ready = converted
        if not swing_ready and (enemy_full or enemy_partial):
            for ef in enemy_full + enemy_partial:
                epos = report.sample_at(tracks.get(ef["puuid"], []), t_pop)
                if epos is None:
                    continue
                for pid, p_info in players.items():
                    if p_info.get("team") != my_team or deaths.get(pid, math.inf) <= t_pop:
                        continue
                    if any(m["puuid"] == pid for m in mate_full):
                        continue
                    mpos = report.sample_at(tracks.get(pid, []), t_pop)
                    if mpos is not None and math.dist(mpos[1:4], epos[1:4]) <= report.SWING_M * 100:
                        swing_ready = True
                        break
                if swing_ready:
                    break

        # Score A-F
        score = 60
        if enemy_full:
            score += 25 + min(10, (len(enemy_full) - 1) * 8)
        elif enemy_partial:
            score += 8
        else:
            score -= 22
        if dodge_ms is not None:
            if dodge_ms <= flash_sim.POP_FLASH_MS:
                score += 12
            elif dodge_ms > flash_sim.TIGHT_FLASH_MS:
                score -= 14
        if converted:
            score += 10
        elif swing_ready and (enemy_full or enemy_partial):
            score += 4
        elif enemy_full or enemy_partial:
            score -= 8
        if mate_full:
            score -= 25 * len(mate_full)
        elif mate_graze and not enemy_full:
            score -= 6
        if self_full:
            score -= 16
        score = max(0, min(100, score))
        grade = "A" if score >= 85 else "B" if score >= 70 else "C" if score >= 52 else "D" if score >= 35 else "F"

        # Plain-English reason (copylint-safe)
        notes: list[str] = []
        if enemy_full:
            names = ", ".join(e["agent"] for e in enemy_full[:2])
            notes.append(f"Full-blinded {names} ({enemy_full[0]['seconds']:.1f} s).")
        elif enemy_partial:
            names = ", ".join(e["agent"] for e in enemy_partial[:2])
            notes.append(f"Partial blind on {names} ({enemy_partial[0]['seconds']:.1f} s).")
        else:
            notes.append("No enemy blind lasting at least 0.6 s was recorded.")
        if dodge_ms is not None:
            if dodge_ms <= flash_sim.POP_FLASH_MS:
                notes.append(f"First visible about {dodge_ms} ms before the pop from an estimated viewpoint.")
            elif dodge_ms > flash_sim.TIGHT_FLASH_MS:
                notes.append(f"First visible about {dodge_ms} ms before the pop, potentially giving opponents time to turn.")
        if mate_full:
            names = ", ".join(m["agent"] for m in mate_full[:2])
            notes.append(f"Full-blinded teammate {names} ({mate_full[0]['seconds']:.1f} s).")
        if self_full:
            notes.append("Blinded yourself on the pop.")
        if (enemy_full or enemy_partial) and not swing_ready:
            notes.append(f"Check whether anyone on your team could peek from within {report.SWING_M} m.")

        # Solve a forgiving 3D pop-flash alternative for C/D/F KAY/O flashes when an enemy was within 35 m
        alternative: Json | None = None
        is_kayo = "kayo_flash" in kind_raw
        needs_fix = is_kayo and (grade in ("C", "D", "F") or bool(mate_full) or (dodge_ms is not None and dodge_ms > flash_sim.TIGHT_FLASH_MS))
        if solve_alternatives and needs_fix and mesh is not None:
            thrower = _player_eye(tracks, me, t_throw)
            if thrower is not None:
                me_eye, me_yaw = thrower
                nearby_enemies = [e for e in enemies_at_pop if math.dist(me_eye, e["eye"]) <= NEAR_ENEMY_M * 100]
                if nearby_enemies:
                    alternative = flash_sim.find_alternative_flash(
                        mesh, me_eye, me_yaw, nearby_enemies, mates_at_pop,
                        actual_dodge_ms=dodge_ms if (enemy_full and not mate_full) else None,
                    )

        my_agent = (players.get(me) or {}).get("agent") or "Agent"
        throw_kind = _friendly_kind(kind_raw, my_agent)
        actual_path = [[round((pt[0] - buy_end) / 1000.0, 3), pt[1], pt[2], pt[3]] for pt in path if len(pt) >= 4]
        actual_pop = [max(0.0, pop_tir), pop[1], pop[2], pop[3]] if len(pop) >= 4 else None
        if len(actual_path) < 2:
            if curveball:
                row = report.sample_at(tracks.get(me, []), t_throw)
                if row is not None and len(row) >= 6:
                    eye_cm = (float(row[1]), float(row[2]), float(row[3]) + EYE_Z_CM)
                    turn_sign = -1.0 if "left" in kind_raw.lower() else 1.0
                    actual_path = _synth_curveball_path(eye_cm, float(row[4]), float(row[5]), turn_sign, (t_throw - buy_end) / 1000, (t_pop - t_throw) / 1000, mesh)
                    if actual_path:
                        # A modeled wall contact cannot change the recorded blind time.
                        if actual_path[-1][0] < pop_tir:
                            actual_path.append([pop_tir, *actual_path[-1][1:]])
                        if actual_pop is None:
                            actual_pop = actual_path[-1]
            elif actual_pop is not None:
                thrower_pt = _player_eye(tracks, me, t_throw)
                if thrower_pt is not None:
                    te = thrower_pt[0]
                    actual_path = [[max(0.0, throw_tir), te[0], te[1], te[2]], actual_pop]
        graded.append({
            "t": max(0.0, throw_tir),
            "pop_t": max(0.0, pop_tir),
            "path_source": "recorded" if path_recorded else "estimated" if len(actual_path) >= 2 else "missing",
            "agent": my_agent,
            "is_kayo": is_kayo,
            "kind": throw_kind,
            "grade": grade,
            "score": score,
            "dodge_ms": dodge_ms,
            "dodge_label": dodge_label,
            "enemy_full": len(enemy_full),
            "enemy_partial": len(enemy_partial),
            "mate_full": len(mate_full),
            "mate_graze": len(mate_graze),
            "self_full": self_full,
            "converted": converted,
            "swing_ready": swing_ready,
            "reason": " ".join(notes),
            "actual_path": actual_path,
            "actual_pop": actual_pop,
            "alternative": alternative,
        })

    return graded
