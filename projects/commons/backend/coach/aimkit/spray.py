"""Spray control from normalized shots: one row per bullet fired at an enemy, then per-player numbers.

A spray is one player's run of shots with one weapon, each within GAP_S of the last. Its
target is the enemy it hit most; a spray that hit nobody keeps the enemy it was fighting
(one of the two killed the other within FIGHT_S of the first bullet) if that enemy's head
was within CONE_DEG of the first bullet. Sprays with no target (wall spam, shooting
utility) are left out of every number, for everyone alike. Bullets fired after the target
died are dropped: the body's track can outlive the kill and isn't aimed at any more.

Per bullet:
- hit: the bullet damaged an enemy.
- drift: degrees between where the bullet went (before random spread) and the target's head.
- rise: the vertical part of that, positive when the bullet went over the head.
- kick and pull, when the game records the player's own aim apart from recoil:
  kick is how far recoil had lifted the bullet above that aim, pull is how far the
  player had dragged their aim down since the first bullet.
"""
from __future__ import annotations

import bisect
import math
import statistics
from collections import defaultdict
from dataclasses import dataclass
from typing import Callable, Iterable, Sequence

from .model import Match, Sample, Shot

GAP_S = 0.35
FIGHT_S = 3.0
CONE_DEG = 10.0
MAX_M = 60.0
MOVING = 1.5  # m/s; Valorant and CS rifles are accurate only well under this
BANDS = (("1", 1, 1), ("2-3", 2, 3), ("4-6", 4, 6), ("7+", 7, 10_000))
SPANS = BANDS + (("1-3", 1, 3),)  # the table shows BANDS; "1-3" is the home page's early-bullet number
RANGES = (("under 10 m", 0, 10), ("10-20 m", 10, 20), ("over 20 m", 20, 10_000))
MIN_BULLETS = 8  # a player needs this many bullets in a band to have a value there
MIN_SPRAYS = 3


@dataclass(frozen=True)
class Bullet:
    match: str
    player: str
    target: str
    spray: int  # index of the spray in the match's spray list
    index: int  # 1 for the first bullet
    length: int  # bullets in the spray
    shot: Shot
    m: float  # distance to the target's head
    hit: bool
    head: bool
    drift: float
    rise: float
    moving: bool
    kick: float | None
    pull: float | None


def sprays(shots: Iterable[Shot], gap: float = GAP_S) -> list[list[Shot]]:
    out: list[list[Shot]] = []
    last: dict[str, list[Shot]] = {}
    for s in sorted(shots, key=lambda s: s.t):
        cur = last.get(s.player)
        if cur and s.t - cur[-1].t <= gap and s.weapon == cur[-1].weapon:
            cur.append(s)
        else:
            cur = [s]
            out.append(cur)
            last[s.player] = cur
    return out


def head_at(samples: Sequence[Sample], t: float, tolerance: float = 0.25) -> tuple[float, float, float] | None:
    """The head position at t, linear between samples; None across a gap (dead, or not tracked)."""
    i = bisect.bisect_left(samples, t, key=lambda s: s.t)
    if i < len(samples) and samples[i].t == t:
        return samples[i].head
    if 0 < i < len(samples) and samples[i].t - samples[i - 1].t <= 2 * tolerance:
        a, b = samples[i - 1], samples[i]
        f = (t - a.t) / (b.t - a.t)
        return tuple(a.head[k] + (b.head[k] - a.head[k]) * f for k in range(3))  # type: ignore[return-value]
    near = [s for s in samples[max(i - 1, 0):i + 1] if abs(s.t - t) <= tolerance]
    return min(near, key=lambda s: abs(s.t - t)).head if near else None


def angles_to(origin: tuple[float, float, float], point: tuple[float, float, float]) -> tuple[float, float]:
    dx, dy, dz = (point[k] - origin[k] for k in range(3))
    return math.degrees(math.atan2(dy, dx)), math.degrees(math.atan2(dz, math.hypot(dx, dy)))


def angle_between(yaw1: float, pitch1: float, yaw2: float, pitch2: float) -> float:
    y1, p1, y2, p2 = map(math.radians, (yaw1, pitch1, yaw2, pitch2))
    c = math.sin(p1) * math.sin(p2) + math.cos(p1) * math.cos(p2) * math.cos(y1 - y2)
    return math.degrees(math.acos(max(-1.0, min(1.0, c))))


def bullets(match: Match, gap: float = GAP_S) -> list[Bullet]:
    hit_by_shot: dict[int, list] = defaultdict(list)
    loose = defaultdict(list)  # hits the adapter couldn't tie to a shot, by shooter
    for h in match.hits:
        if match.teams.get(h.victim) not in (None, match.teams.get(h.shooter)):
            (hit_by_shot[h.shot] if h.shot is not None else loose[h.shooter]).append(h)
    fights = defaultdict(list)  # (player, enemy) -> kill times
    deaths: dict[str, list[float]] = defaultdict(list)
    for k in match.kills:
        deaths[k.victim].append(k.t)
        fights[(k.killer, k.victim)].append(k.t)
        fights[(k.victim, k.killer)].append(k.t)

    out: list[Bullet] = []
    for n, sp in enumerate(sprays(match.shots, gap)):
        me = sp[0].player
        hits = {s.id: hit_by_shot.get(s.id, []) + [h for h in loose.get(me, []) if abs(h.t - s.t) <= 0.05] for s in sp}
        counts: dict[str, int] = defaultdict(int)
        for hs in hits.values():
            for h in hs:
                counts[h.victim] += 1
        target = max(counts, key=counts.get) if counts else None  # type: ignore[arg-type]
        if target is None:
            first = sp[0]
            best = None
            for (a, enemy), times in fights.items():
                if a != me or not any(0 <= t - first.t <= FIGHT_S for t in times):
                    continue
                head = head_at(match.samples.get(enemy, []), first.t)
                if head is None:
                    continue
                off = angle_between(first.yaw, first.pitch, *angles_to(first.origin, head))
                if off <= CONE_DEG and (best is None or off < best[0]):
                    best = (off, enemy)
            target = best and best[1]
        if target is None:
            continue
        samples = match.samples.get(target, [])
        died = min((t for t in deaths.get(target, []) if t >= sp[0].t), default=math.inf)
        rows = []
        for i, s in enumerate(sp, 1):
            head = head_at(samples, s.t) if s.t <= died else None
            if head is None:
                continue
            m = math.dist(s.origin, head)
            if m > MAX_M or m < 1:
                continue
            yaw, pitch = angles_to(s.origin, head)
            kick = pull = None
            if s.view_pitch is not None and sp[0].view_pitch is not None:
                kick = s.pitch - s.view_pitch
                pull = sp[0].view_pitch - s.view_pitch
            hs = hits[s.id]
            rows.append((i, s, m, bool(hs), any(h.part == "head" for h in hs), angle_between(s.yaw, s.pitch, yaw, pitch),
                         s.pitch - pitch, s.speed > MOVING, kick, pull))
        out.extend(Bullet(match.id, me, target, n, i, len(sp), s, m, hit, head, drift, rise, moving, kick, pull)
                   for i, s, m, hit, head, drift, rise, moving, kick, pull in rows)
    return out


def band_of(index: int) -> str:
    return next(name for name, lo, hi in BANDS if lo <= index <= hi)


def range_of(m: float) -> str:
    return next(name for name, lo, hi in RANGES if lo <= m < hi)


def summary(rows: list[Bullet]) -> dict:
    """One player's (or a group's) spray numbers. A value is None when its sample is too small."""
    bands = {}
    for name, lo, hi in SPANS:
        b = [r for r in rows if lo <= r.index <= hi]
        ok = len(b) >= MIN_BULLETS
        kicks = [r for r in b if r.kick is not None and r.kick > 1]
        bands[name] = {
            "n": len(b),
            "hit": round(sum(r.hit for r in b) / len(b), 3) if ok else None,
            "head": round(sum(r.head for r in b) / len(b), 3) if ok else None,
            "drift": round(statistics.median(r.drift for r in b), 2) if ok else None,
            "rise": round(statistics.median(r.rise for r in b), 2) if ok else None,
            # Share of the recoil the player dragged back down, where recoil had lifted the shot over 1 degree.
            "pull": round(statistics.median(r.pull / r.kick for r in kicks), 2) if len(kicks) >= MIN_BULLETS else None,
        }
    firsts = {}
    for r in rows:
        firsts.setdefault((r.match, r.spray), r)
    lengths = {}
    for name, lo, hi in RANGES:
        sp = [r for r in firsts.values() if lo <= r.m < hi]
        lengths[name] = {"n": len(sp), "median": statistics.median(r.length for r in sp) if len(sp) >= MIN_SPRAYS else None,
                         "long": round(sum(r.length >= 6 for r in sp) / len(sp), 3) if len(sp) >= MIN_SPRAYS else None}
    return {
        "bullets": len(rows),
        "sprays": len(firsts),
        "bands": bands,
        "lengths": lengths,
        "moving": round(sum(r.moving for r in rows) / len(rows), 3) if len(rows) >= MIN_BULLETS else None,
        "moving_first": round(sum(r.moving for r in firsts.values()) / len(firsts), 3) if len(firsts) >= MIN_SPRAYS else None,
    }


def compare(rows: list[Bullet], mine: set[str], above: set[str] = frozenset(), keep: Callable[[Bullet], bool] = lambda r: True) -> dict:
    """You (every account in `mine`, pooled) against the median of the other players' own values.

    `above` names players ranked higher than you; they get their own median as well.
    """
    rows = [r for r in rows if keep(r)]
    by: dict[str, list[Bullet]] = defaultdict(list)
    for r in rows:
        by["you" if r.player in mine else r.player].append(r)
    you = summary(by.pop("you", []))
    others = {p: summary(rs) for p, rs in by.items()}

    def median_of(players: dict[str, dict], get: Callable[[dict], float | None]) -> dict:
        vals = [v for s in players.values() if (v := get(s)) is not None]
        return {"median": round(statistics.median(vals), 3) if vals else None, "players": len(vals)}

    out: dict = {"you": you, "lobby": {}, "above": {}}
    for scope, players in (("lobby", others), ("above", {p: s for p, s in others.items() if p in above})):
        out[scope] = {
            "bands": {b: {k: median_of(players, lambda s, b=b, k=k: s["bands"][b][k]) for k in ("hit", "head", "drift", "rise", "pull")} for b, _, _ in SPANS},
            "lengths": {g: median_of(players, lambda s, g=g: s["lengths"][g]["median"]) for g, _, _ in RANGES},
            "long": {g: median_of(players, lambda s, g=g: s["lengths"][g]["long"]) for g, _, _ in RANGES},
            "moving": median_of(players, lambda s: s["moving"]),
            "moving_first": median_of(players, lambda s: s["moving_first"]),
        }
    return out


def worst_spray(rows: list[Bullet], mine: set[str], keep: Callable[[Bullet], bool] = lambda r: True, min_len: int = 8) -> list[Bullet] | None:
    """Your spray that drifted furthest off the target's head by its late bullets (7+), for the 3D view.

    It must have hit with one of its first three bullets, so the start was on target."""
    by: dict[tuple[str, int], list[Bullet]] = defaultdict(list)
    for r in rows:
        if r.player in mine and keep(r):
            by[(r.match, r.spray)].append(r)
    best, score = None, 0.0
    for sp in by.values():
        late = [r.drift for r in sp if r.index >= 7]
        if len(sp) < min_len or len(late) < 2 or not any(r.hit for r in sp if r.index <= 3):
            continue
        if (s := statistics.median(late)) > score:
            best, score = sp, s
    return best
