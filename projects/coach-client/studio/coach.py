"""Replay coach: rules over HenrikDev v4 match data that point at specific rounds.

The data has positions and facing only at kill moments (`player_locations`), plus
per-round ability-cast and hit-zone counts. Every rule below is limited to what
those samples can prove; anything that needs a continuous timeline (exact rotate
speed, spray timing) is phrased as a cue to rewatch, not a verdict.
World units are centimetres, so 100 units is one metre.
"""

from __future__ import annotations

import math
import statistics
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Any

Json = dict[str, Any]

TRADE_MS = 3000  # a death avenged within this window counts as traded
NEAR = 1500  # 15 m: close enough that a teammate could have traded
FAR_FROM_TEAM = 2000  # 20 m from the nearest living teammate counts as isolated
LONG_RANGE = 2500  # duels beyond 25 m
LATE_ROTATE = 3000  # more than 30 m from the plant when it lands
HALF = 12
SMGS_AND_SHOTGUNS = {"SMG", "Shotgun"}
# HenrikDev names Riot's slots: ability_1 = Q, ability_2 = E, grenade = C.
# For KAY/O that is Q FLASH/drive, E ZERO/point, C FRAG/ment.
KAYO = "KAY/O"


@dataclass
class Finding:
    key: str
    title: str
    fix: str
    stat: str
    severity: int  # rounds affected; used for ordering
    evidence: list[Json] = field(default_factory=list)
    meta: Json | None = None  # the matching Immortal+ benchmark row from meta.compare, if any


def wrap(angle: float) -> float:
    return (angle + math.pi) % (2 * math.pi) - math.pi


def is_competitive(match: Json) -> bool:
    """True for competitive matches and legacy fixtures that omit queue metadata."""
    qid = (((match.get("metadata") or {}).get("queue") or {}).get("id") or "").lower()
    return qid in ("", "competitive")


def dist(a: Json, b: Json) -> float:
    return math.hypot(a["x"] - b["x"], a["y"] - b["y"])


def casts(match: Json, round_id: int, puuid: str) -> Json | None:
    """Per-round ability casts, or None when the API didn't record them.

    As of Nov 2026 HenrikDev returns every per-round count as null (checked on 3
    real matches), so rules must treat None as unknown, never as zero casts.
    """
    for r in match.get("rounds") or []:
        if r["id"] != round_id:
            continue
        for s in r.get("stats") or []:
            if s["player"]["puuid"] == puuid:
                c = s.get("ability_casts") or {}
                keys = ("ability_1", "ability_2", "grenade", "ultimate")
                if all(c.get(k) is None for k in keys):
                    return None
                return {k: c.get(k) or 0 for k in keys}
    return None


def round_orientation(round_id: int) -> int:
    if round_id < HALF:
        return 0
    if round_id < 2 * HALF:
        return 1
    return (round_id - 2 * HALF) % 2


def attackers_by_round(match: Json) -> dict[int, str]:
    """Attacking team per round, anchored on the first plant (planter attacks)."""
    teams = [t["team_id"] for t in match.get("teams", [])]
    if len(teams) != 2:
        return {}
    other = {teams[0]: teams[1], teams[1]: teams[0]}
    rounds = match.get("rounds") or []
    for r in rounds:
        plant = r.get("plant")
        if plant and plant.get("player"):
            team = plant["player"]["team"]
            first = team if round_orientation(r["id"]) == 0 else other[team]
            ids = {r["id"] for r in rounds} | {k["round"] for k in match.get("kills", [])}
            return {i: first if round_orientation(i) == 0 else other[first] for i in ids}
    return {}


def fmt_ms(ms: int | None) -> str:
    if ms is None:
        return "?"
    s = ms // 1000
    return f"{s // 60}:{s % 60:02d}"


@dataclass
class Ctx:
    """One match seen from one of your accounts."""

    match: Json
    me: Json
    team: set[str]
    enemies: set[str]
    kills: list[Json]
    attackers: dict[int, str]

    @property
    def puuid(self) -> str:
        return self.me["puuid"]

    @property
    def kayo(self) -> bool:
        return self.me["agent"]["name"] == KAYO

    def side(self, round_id: int) -> str | None:
        a = self.attackers.get(round_id)
        return None if a is None else ("attack" if a == self.me["team_id"] else "defense")

    def evidence(self, kill_or_round: Json, text: str, at: Json | None = None, other: Json | None = None) -> Json:
        md = self.match["metadata"]
        round_id = kill_or_round.get("round", kill_or_round.get("id"))
        return {
            "match_id": md["match_id"],
            "map": md["map"]["name"],
            "started_at": md.get("started_at"),
            "agent": self.me["agent"]["name"],
            "round": round_id + 1,
            "time": fmt_ms(kill_or_round.get("time_in_round_in_ms")),
            "text": text,
            "at": at,
            "other": other,
        }


def contexts(matches: list[Json], my_puuids: set[str]) -> list[Ctx]:
    out = []
    for m in matches:
        me = next((p for p in m.get("players", []) if p["puuid"] in my_puuids), None)
        if me is None:
            continue
        team = {p["puuid"] for p in m["players"] if p["team_id"] == me["team_id"]}
        enemies = {p["puuid"] for p in m["players"]} - team
        kills = sorted(m.get("kills") or [], key=lambda k: (k["round"], k.get("time_in_round_in_ms") or 0))
        out.append(Ctx(m, me, team, enemies, kills, attackers_by_round(m)))
    return out


def loc(kill: Json, puuid: str) -> Json | None:
    for pl in kill.get("player_locations") or []:
        if pl["player"]["puuid"] == puuid:
            return pl
    return None


def avenged(ctx: Ctx, death: Json) -> bool:
    """Did a teammate kill this death's killer within TRADE_MS?"""
    t0 = death.get("time_in_round_in_ms") or 0
    killer = death["killer"]["puuid"]
    return any(
        k["round"] == death["round"]
        and k["victim"]["puuid"] == killer
        and k["killer"]["puuid"] in ctx.team
        and 0 <= (k.get("time_in_round_in_ms") or 0) - t0 <= TRADE_MS
        for k in ctx.kills
    )


def rounds_played(ctx: Ctx) -> list[int]:
    return sorted({r["id"] for r in ctx.match.get("rounds") or []})


# ---------- facing calibration ----------

# Riot's yaw convention is undocumented, so fit it: a killer is almost always
# facing their victim. Pick the transform that best explains that across all kills.
CANDIDATES = [(sign, off) for sign in (1, -1) for off in (0, math.pi / 2, math.pi, -math.pi / 2)]


def calibrate(ctxs: list[Ctx]) -> tuple[tuple[int, float], float] | None:
    samples = []
    for ctx in ctxs:
        for k in ctx.kills:
            killer = loc(k, k["killer"]["puuid"])
            if killer is None or killer.get("view_radians") is None:
                continue
            d = (k["location"]["x"] - killer["location"]["x"], k["location"]["y"] - killer["location"]["y"])
            if math.hypot(*d) < 200:  # too close for a meaningful direction
                continue
            samples.append((killer["view_radians"], math.atan2(d[1], d[0])))
    if len(samples) < 30:
        return None
    best = min(
        CANDIDATES,
        key=lambda c: statistics.median(abs(wrap(c[0] * v + c[1] - a)) for v, a in samples),
    )
    err = statistics.median(abs(wrap(best[0] * v + best[1] - a)) for v, a in samples)
    return best, math.degrees(err)


# ---------- rules ----------


def opening_deaths(ctxs: list[Ctx]) -> Finding | None:
    total: Counter[str] = Counter()
    opens: Counter[str] = Counter()
    evidence = []
    no_flash = 0
    for ctx in ctxs:
        firsts = {}
        for k in ctx.kills:
            firsts.setdefault(k["round"], k)
        for rid in rounds_played(ctx):
            side = ctx.side(rid) or "unknown"
            total[side] += 1
            k = firsts.get(rid)
            if not k or k["victim"]["puuid"] != ctx.puuid:
                continue
            opens[side] += 1
            c = casts(ctx.match, rid, ctx.puuid)
            unflashed = ctx.kayo and c is not None and c["ability_1"] == 0
            no_flash += unflashed
            mine = k["location"]
            killer = loc(k, k["killer"]["puuid"])
            evidence.append(
                ctx.evidence(
                    k,
                    f"First death of the round ({side}){', flash unused' if unflashed else ''}, {k['weapon'].get('name') or '?'}",
                    mine,
                    killer and killer["location"],
                )
            )
    rounds = sum(total.values())
    if not rounds or sum(opens.values()) < 3:
        return None
    rate = sum(opens.values()) / rounds
    # A player opens about one round in ten on average; 15% is clearly above that.
    if rate < 0.15:
        return None
    parts = ", ".join(f"{s} {opens[s]}/{total[s]}" for s in ("attack", "defense") if total[s])
    fix = "Don't take first contact dry: flash or knife the angle first, or let your duelist enter and trade them."
    if no_flash:
        fix = f"In {no_flash} of these you hadn't thrown a flash yet. Pop-flash the angle before you swing, or let your duelist enter and trade them."
    return Finding(
        "opening_deaths",
        "You die first too often",
        fix,
        f"First death in {rate:.0%} of rounds ({parts}). About 10% is typical.",
        sum(opens.values()),
        evidence,
    )


def died_with_utility(ctxs: list[Ctx]) -> Finding | None:
    evidence = []
    deaths = 0
    for ctx in ctxs:
        if not ctx.kayo:
            continue
        for k in ctx.kills:
            if k["victim"]["puuid"] != ctx.puuid:
                continue
            c = casts(ctx.match, k["round"], ctx.puuid)
            if c is None:
                continue
            deaths += 1
            if c["ability_1"] == 0 and c["ability_2"] == 0:
                killer = loc(k, k["killer"]["puuid"])
                evidence.append(ctx.evidence(k, "Died with flash and knife both unused", k["location"], killer and killer["location"]))
    if deaths < 5 or len(evidence) / deaths < 0.25:
        return None
    return Finding(
        "died_with_utility",
        "You die holding KAY/O utility",
        "Utility you take to the grave did nothing. Before you peek, ask what your knife or a flash can clear first.",
        f"{len(evidence)} of {deaths} KAY/O deaths with neither flash nor knife used that round.",
        len(evidence),
        evidence,
    )


def isolated_deaths(ctxs: list[Ctx]) -> Finding | None:
    evidence = []
    deaths = untraded = 0
    for ctx in ctxs:
        for k in ctx.kills:
            if k["victim"]["puuid"] != ctx.puuid:
                continue
            deaths += 1
            if avenged(ctx, k):
                continue
            untraded += 1
            mates = [
                dist(pl["location"], k["location"])
                for pl in k.get("player_locations") or []
                if pl["player"]["puuid"] in ctx.team and pl["player"]["puuid"] != ctx.puuid
            ]
            nearest = min(mates) if mates else None
            if nearest is None or nearest > FAR_FROM_TEAM:
                killer = loc(k, k["killer"]["puuid"])
                where = "no teammate alive" if nearest is None else f"nearest teammate {nearest / 100:.0f} m away"
                evidence.append(ctx.evidence(k, f"Untraded death, {where}", k["location"], killer and killer["location"]))
    if deaths < 5 or len(evidence) < 3:
        return None
    return Finding(
        "isolated_deaths",
        "You die alone where nobody can trade",
        "Play within about 15 m of a teammate, or use your knife and flash to get info before taking a solo fight.",
        f"{untraded}/{deaths} deaths untraded; {len(evidence)} of them more than {FAR_FROM_TEAM // 100} m from the nearest teammate.",
        len(evidence),
        evidence,
    )


def missed_trades(ctxs: list[Ctx]) -> Finding | None:
    evidence = []
    chances = traded = 0
    for ctx in ctxs:
        for k in ctx.kills:
            victim = k["victim"]["puuid"]
            if victim == ctx.puuid or victim not in ctx.team:
                continue
            me = loc(k, ctx.puuid)
            if me is None or dist(me["location"], k["location"]) > NEAR:
                continue
            chances += 1
            if avenged(ctx, k):
                traded += 1
                continue
            killer = loc(k, k["killer"]["puuid"])
            evidence.append(
                ctx.evidence(
                    k,
                    f"Teammate died {dist(me['location'], k['location']) / 100:.0f} m from you; their killer lived",
                    me["location"],
                    killer and killer["location"],
                )
            )
    if chances < 5 or traded / chances > 0.5:
        return None
    return Finding(
        "missed_trades",
        "You don't trade teammates near you",
        "When a teammate swings, be ready to swing right after, or flash for them. Hold a crosshair on where their killer has to be.",
        f"Traded {traded} of {chances} teammates who died within {NEAR // 100} m of you.",
        chances - traded,
        evidence,
    )


def off_angle_deaths(ctxs: list[Ctx]) -> Finding | None:
    cal = calibrate(ctxs)
    if cal is None or cal[1] > 20:
        return None  # facing data too noisy to judge
    (sign, off), _err = cal
    evidence = []
    judged = 0
    for ctx in ctxs:
        for k in ctx.kills:
            if k["victim"]["puuid"] != ctx.puuid:
                continue
            me, killer = loc(k, ctx.puuid), loc(k, k["killer"]["puuid"])
            if me is None or killer is None or me.get("view_radians") is None:
                continue
            judged += 1
            d = (killer["location"]["x"] - me["location"]["x"], killer["location"]["y"] - me["location"]["y"])
            miss = abs(wrap(sign * me["view_radians"] + off - math.atan2(d[1], d[0])))
            if miss > math.radians(70):
                evidence.append(ctx.evidence(k, f"Killed from {math.degrees(miss):.0f}° off where you were facing", me["location"], killer["location"]))
    if judged < 5 or len(evidence) / judged < 0.25:
        return None
    return Finding(
        "off_angle_deaths",
        "You get killed from angles you aren't watching",
        "Clear one angle at a time and keep your back covered. A knife reveals the angles you can't check yourself.",
        f"{len(evidence)}/{judged} deaths came from more than 70° off your crosshair direction.",
        len(evidence),
        evidence,
    )


def aim_height(ctxs: list[Ctx]) -> Finding | None:
    hs = bs = ls = 0
    for ctx in ctxs:
        for r in ctx.match.get("rounds") or []:
            for s in r.get("stats") or []:
                if s["player"]["puuid"] == ctx.puuid:
                    st = s.get("stats") or {}
                    hs += st.get("headshots") or 0
                    bs += st.get("bodyshots") or 0
                    ls += st.get("legshots") or 0
    hits = hs + bs + ls
    if hits < 100:
        return None
    hs_rate, leg_rate = hs / hits, ls / hits
    if leg_rate > 0.10:
        title, fix = "Your crosshair sits too low", "Too many hits land on legs. Keep your crosshair at head height as you clear angles, and walk your spray upward less."
    elif hs_rate < 0.20:
        title, fix = "Few of your hits are headshots", "Practice crosshair placement: pre-aim head height on every corner, and tap or burst at range instead of spraying."
    else:
        return None
    return Finding(
        "aim_height",
        title,
        fix,
        f"Head {hs_rate:.0%}, body {bs / hits:.0%}, legs {leg_rate:.0%} over {hits} hits. Rough guide: about 25% head and under 10% legs at high ranks.",
        round(hits * max(leg_rate - 0.10, 0.20 - hs_rate)),
    )


def held_weapon(ctx: Ctx, round_id: int) -> Json:
    for r in ctx.match.get("rounds") or []:
        if r["id"] == round_id:
            for s in r.get("stats") or []:
                if s["player"]["puuid"] == ctx.puuid:
                    return (s.get("economy") or {}).get("weapon") or {}
    return {}


def long_range_duels(ctxs: list[Ctx]) -> Finding | None:
    won = lost = 0
    smg_losses = 0
    evidence = []
    for ctx in ctxs:
        for k in ctx.kills:
            mine = k["killer"]["puuid"] == ctx.puuid
            if not mine and k["victim"]["puuid"] != ctx.puuid:
                continue
            other = k["victim"]["puuid"] if mine else k["killer"]["puuid"]
            if other not in ctx.enemies:
                continue
            me = loc(k, ctx.puuid) if mine else {"location": k["location"]}
            them = {"location": k["location"]} if mine else loc(k, other)
            if not me or not them:
                continue
            d = dist(me["location"], them["location"])
            if d < LONG_RANGE:
                continue
            if mine:
                won += 1
                continue
            lost += 1
            weapon = held_weapon(ctx, k["round"])
            short = weapon.get("type") in SMGS_AND_SHOTGUNS
            smg_losses += short
            evidence.append(
                ctx.evidence(
                    k,
                    f"Lost a {d / 100:.0f} m duel holding {weapon.get('name') or '?'}" + (" (short-range gun)" if short else ""),
                    me["location"],
                    them["location"],
                )
            )
    if won + lost < 8 or won / (won + lost) >= 0.45:
        return None
    fix = "At long range, stop and tap or burst 2–3 bullets; a full spray at that distance misses. Or don't take the fight and reposition."
    if smg_losses >= 3:
        fix += f" {smg_losses} of these losses were with an SMG or shotgun, which can't win those fights."
    return Finding(
        "long_range_duels",
        "You lose long-range fights",
        fix,
        f"Won {won} of {won + lost} duels beyond {LONG_RANGE // 100} m.",
        lost,
        evidence,
    )


def late_rotations(ctxs: list[Ctx]) -> Finding | None:
    evidence = []
    plants = 0
    for ctx in ctxs:
        for r in ctx.match.get("rounds") or []:
            plant = r.get("plant")
            if not plant or ctx.side(r["id"]) != "defense":
                continue
            me = next((pl for pl in plant.get("player_locations") or [] if pl["player"]["puuid"] == ctx.puuid), None)
            if me is None:
                continue  # already dead
            plants += 1
            d = dist(me["location"], plant["location"])
            if d > LATE_ROTATE and r.get("winning_team") != ctx.me["team_id"]:
                evidence.append(
                    ctx.evidence(
                        {"id": r["id"], "time_in_round_in_ms": plant.get("round_time_in_ms")},
                        f"{d / 100:.0f} m from site {plant.get('site') or '?'} at plant; round lost",
                        me["location"],
                        plant["location"],
                    )
                )
    if plants < 4 or len(evidence) < 2:
        return None
    return Finding(
        "late_rotations",
        "You're far away when the spike goes down",
        "Rotate on the first real info (util dump, two or more enemies seen, a teammate calling it) instead of waiting for the plant. Rewatch these rounds from the first enemy contact.",
        f"In {len(evidence)} lost defense rounds you were over {LATE_ROTATE // 100} m from the plant ({plants} plants where you were alive).",
        len(evidence),
        evidence,
    )


def kayo_utility_usage(ctxs: list[Ctx]) -> Finding | None:
    rounds = knife = flashes = 0
    for ctx in ctxs:
        if not ctx.kayo:
            continue
        for rid in rounds_played(ctx):
            c = casts(ctx.match, rid, ctx.puuid)
            if c is None:
                continue
            rounds += 1
            knife += c["ability_2"] > 0
            flashes += c["ability_1"]
    if rounds < 20:
        return None
    knife_rate, flash_avg = knife / rounds, flashes / rounds
    if knife_rate >= 0.6 and flash_avg >= 1.0:
        return None
    return Finding(
        "kayo_utility",
        "You under-use KAY/O's kit",
        "Knife is free every 50 s: throw it every round, early on attack, to start a retake on defense. Flashes win the first fight; use at least one per round.",
        f"Knife in {knife_rate:.0%} of rounds, {flash_avg:.1f} flashes per round over {rounds} KAY/O rounds.",
        round(rounds * max(0.6 - knife_rate, 0) + max(rounds - flashes, 0) / 2),
    )


RULES = [
    opening_deaths,
    died_with_utility,
    isolated_deaths,
    missed_trades,
    off_angle_deaths,
    aim_height,
    long_range_duels,
    late_rotations,
    kayo_utility_usage,
]


def coach(
    matches: list[Json],
    my_puuids: set[str],
    extra: list[Finding] | None = None,
    benchmarks: dict[str, Json] | None = None,
) -> Json:
    """Run the match-data rules, merge any replay findings, and build the rewatch queue.

    `benchmarks` maps a rule's key to your Immortal+ comparison (meta.compare row).
    A rule's fixed threshold only says a habit is common; if you already do at least
    as well as the median Immortal+ player, the finding is moved to `normal_for_meta`.
    """
    ctxs = contexts(matches, my_puuids)
    findings: list[Finding] = []
    normal: list[Json] = []
    for rule in RULES:
        f = rule(ctxs)
        if f is None:
            continue
        f.meta = (benchmarks or {}).get(f.key)
        if f.meta and f.meta["enough"] and f.meta["better_than"] >= 0.5:
            normal.append({"key": f.key, "title": f.title, "stat": f.stat, "meta": f.meta})
            continue
        findings.append(f)
    findings += extra or []
    findings.sort(key=lambda f: -f.severity)
    cal = calibrate(ctxs)
    # A round that several rules flag is worth rewatching first.
    queue: dict[tuple[str, int], Json] = {}
    hits: defaultdict[tuple[str, int], list[str]] = defaultdict(list)
    for f in findings:
        for e in f.evidence:
            key = (e["match_id"], e["round"])
            queue.setdefault(key, e)
            if f.title not in hits[key]:
                hits[key].append(f.title)
    review = sorted(
        ({**queue[k], "why": hits[k]} for k in queue),
        key=lambda e: (-len(e["why"]), e["started_at"] or "", e["round"]),
    )
    return {
        "matches": len(ctxs),
        "facing_calibration_deg": None if cal is None else round(cal[1], 1),
        "findings": [f.__dict__ for f in findings],
        "normal_for_meta": normal,
        "review_queue": review[:15],
    }
