"""Counter-Strike 2 adapter: a .dem file -> Demo (plain lists, Hammer units) -> aimkit.Match.

`read_demo` is the only part that needs demoparser2 (imported inside it); everything after
works on the Demo's plain lists, so the conversion, the crosshair numbers and the round
payload stay stdlib like the rest of aimkit.

What the demo gives, checked on HLTV pro demos (patch 14160):
- Shots: the `fire_bullets` event, one per trigger pull (a shotgun's pellets share one).
  `origin_*` is the eye (Z + 64 units standing, about 46 crouched), `angles_x/y` are where the
  bullet went before random spread with recoil included: in AK-47 sprays they sit 0 degrees off
  the tick's `pitch`/`yaw` on bullet 1 and about 2 x aim punch after (4.8 degrees by bullet 5,
  10 by bullet 12). The tick `pitch`/`yaw` are the player's own aim without recoil, so they
  fill Shot.view_*. Source pitch is positive looking down; it is negated here.
- Hits: `player_hurt` lands on the same tick as its shot (343 of 418 hurts on Mirage; the rest
  were grenades, fire and knives). A hurt joins the attacker's shot on that tick; hurts with no
  shot there are left out. Hitgroups: head is head, legs are leg, everything else is body.
- Kills: `player_death`. Teams: `team_clan_name` (pro demos have it), else the side the player
  started on. Warmup is dropped: everything before the last `round_announce_match_start`.
- Speed is horizontal, from the position 2 ticks earlier. Units are inches (x 0.0254 for metres),
  ticks are 1/64 s.
- Sight: `approximate_spotted_by` is the server's radar spot list per tick. A viewer's first
  sight of an enemy in a round is the first tick the viewer is in that list. It stands in for
  the line-of-sight mesh the Valorant side casts against (geometry/crosshair.py), so it follows
  the game's own visibility (smokes, doors) but how lenient the radar test is was not verified.

Viewer round (`round_payload`, `--round`): the 3D viewer's own round format, defined by
biden/web/replay-round.md (the viewer owns it; this only fills it). The CLI saves it to
data/viewer-rounds/<demo>_r<n>.json for /watch3d?game=cs2&replay=<demo>_r<n>. In short:
metres, +x forward, +y right, +z up, so Source (x, y, z) becomes (x, -y, z) * 0.0254 and
Source yaw and pitch are both negated. Track rows [t, x, y, z, yaw, pitch] are capsule
centres (feet + 36 units standing, + 27 at full duck), 16 Hz while alive. Shot rows
[t, id, eye x, eye y, eye z, bullet yaw, bullet pitch, view yaw, view pitch, hit] start at
the eye; bullet angles include recoil, view angles don't, hit is true when the bullet damaged
an enemy. Times are seconds after the freeze time ends. Kills are {t, killer, victim, weapon,
callout} with the victim's last_place_name as the callout. aimkit's own Match stays in Source
axes (yaw atan2(dy, dx), pitch up positive); only the viewer round mirrors y.

Run (from biden/): uv run --no-project --with "demoparser2>=0.38,<1" python -m aimkit.cs2 <demo.dem ...> --player <name>
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import statistics
import sys
from collections import Counter, defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path

from . import spray
from .model import Hit, Kill, Match, Sample, Shot

TICK_HZ = 64
UNIT_M = 0.0254
EYE = 64.0  # units above the origin, standing
CROUCH_DROP = 18.0  # the eye at full duck is 46 units up
TRACK_EVERY = 4  # ticks between kept track rows: 16 Hz
SPEED_TICKS = 2
NEAR_M = 30.0  # crosshair at first sight counts enemies this close (aim.NEAR_M)

# item_def_index -> (name, aimkit weapon class)
WEAPONS = {
    1: ("Desert Eagle", "pistol"), 2: ("Dual Berettas", "pistol"), 3: ("Five-SeveN", "pistol"), 4: ("Glock-18", "pistol"),
    30: ("Tec-9", "pistol"), 32: ("P2000", "pistol"), 36: ("P250", "pistol"), 61: ("USP-S", "pistol"), 63: ("CZ75-Auto", "pistol"),
    64: ("R8 Revolver", "pistol"),
    7: ("AK-47", "rifle"), 8: ("AUG", "rifle"), 10: ("FAMAS", "rifle"), 13: ("Galil AR", "rifle"), 16: ("M4A4", "rifle"),
    39: ("SG 553", "rifle"), 60: ("M4A1-S", "rifle"),
    9: ("AWP", "sniper"), 11: ("G3SG1", "sniper"), 38: ("SCAR-20", "sniper"), 40: ("SSG 08", "sniper"),
    17: ("MAC-10", "smg"), 19: ("P90", "smg"), 23: ("MP5-SD", "smg"), 24: ("UMP-45", "smg"), 26: ("PP-Bizon", "smg"),
    33: ("MP7", "smg"), 34: ("MP9", "smg"),
    25: ("XM1014", "shotgun"), 27: ("MAG-7", "shotgun"), 29: ("Sawed-Off", "shotgun"), 35: ("Nova", "shotgun"),
    14: ("M249", "mg"), 28: ("Negev", "mg"),
}
PARTS = {"head": "head", "left_leg": "leg", "right_leg": "leg"}  # anything else is body
# The weapon groups the summary shows, in order, as in valorant.GROUPS.
GROUPS = (
    ("AK-47", lambda s: s.weapon == "AK-47"),
    ("M4A4/M4A1-S", lambda s: s.weapon in ("M4A4", "M4A1-S")),
    ("MP9/MAC-10", lambda s: s.weapon in ("MP9", "MAC-10")),
    ("USP-S/P2000/Glock-18", lambda s: s.weapon in ("USP-S", "P2000", "Glock-18")),
)
SIDES = {2: "T", 3: "CT"}


@dataclass
class Demo:
    """What read_demo keeps from a .dem, in Hammer units and ticks, Source angles (pitch down positive)."""

    id: str
    map: str
    players: dict[str, dict]  # steamid -> {"name", "team"}
    rounds: list[dict]  # {"start": freeze-end tick, "end": round-end tick, "winner": "T" | "CT" | None}
    tracks: dict[str, list[list[float]]]  # steamid -> [tick, x, y, z, yaw, pitch, duck, speed, team_num], alive, every TRACK_EVERY ticks
    shots: list[list]  # [tick, steamid, item_def, x, y, z_eye, yaw, pitch, view_yaw, view_pitch, speed]
    hurts: list[list] = field(default_factory=list)  # [tick, attacker, victim, hitgroup, dmg_health]
    deaths: list[list] = field(default_factory=list)  # [tick, attacker or None, victim, weapon, headshot, victim's place]
    sights: list[list] = field(default_factory=list)  # [tick, viewer, enemy, vx, vy, vz_eye, yaw, pitch, ex, ey, ez_eye]


def eye_z(z: float, duck: float) -> float:
    return z + EYE - CROUCH_DROP * duck


class Track(Sequence[Sample]):
    """One player's track rows read as head samples on demand (valorant.Track does the same)."""

    def __init__(self, player: str, rows: list[list[float]]) -> None:
        self.player, self.rows = player, rows

    def __getitem__(self, i):  # type: ignore[override]
        if isinstance(i, slice):
            return [self[j] for j in range(*i.indices(len(self)))]
        r = self.rows[i]
        return Sample(r[0] / TICK_HZ, self.player, (r[1] * UNIT_M, r[2] * UNIT_M, eye_z(r[3], r[6]) * UNIT_M))

    def __len__(self) -> int:
        return len(self.rows)


def shot_ids(demo: Demo) -> dict[tuple[int, str], int]:
    """(tick, shooter) -> index in demo.shots, for ticks where the shooter fired exactly once."""
    seen = Counter((s[0], s[1]) for s in demo.shots)
    return {(s[0], s[1]): i for i, s in enumerate(demo.shots) if seen[(s[0], s[1])] == 1}


def from_demo(demo: Demo) -> Match:
    shots = []
    for i, s in enumerate(demo.shots):
        name, cls = WEAPONS.get(s[2], (None, None))
        if name is None:
            continue  # knives, grenades, Zeus
        tick, sid, _, x, y, z, yaw, pitch, vyaw, vpitch, speed = s
        shots.append(Shot(i, tick / TICK_HZ, sid, name, cls, (x * UNIT_M, y * UNIT_M, z * UNIT_M), yaw, -pitch,
                          speed * UNIT_M, vyaw, -vpitch))
    ids = shot_ids(demo)
    hits = [Hit(t / TICK_HZ, a, v, PARTS.get(g, "body"), dmg, ids[(t, a)]) for t, a, v, g, dmg in demo.hurts if (t, a) in ids]
    kills = [Kill(t / TICK_HZ, a, v) for t, a, v, *_ in demo.deaths if a and a != v]
    samples = {p: Track(p, rows) for p, rows in demo.tracks.items()}
    return Match(demo.id, demo.map, {p: info["team"] for p, info in demo.players.items()}, shots, samples, hits, kills)


def angle_off(origin: tuple, yaw: float, pitch_up: float, target: tuple) -> float:
    return spray.angle_between(yaw, pitch_up, *spray.angles_to(origin, target))


def crosshair(demo: Demo, near_m: float = NEAR_M) -> dict[str, list[float]]:
    """Per viewer, the angle between their own aim and each enemy's head at first sight, within near_m."""
    out: dict[str, list[float]] = defaultdict(list)
    for _, viewer, _, vx, vy, vz, yaw, pitch, ex, ey, ez in demo.sights:
        a, b = (vx * UNIT_M, vy * UNIT_M, vz * UNIT_M), (ex * UNIT_M, ey * UNIT_M, ez * UNIT_M)
        if 1.0 <= math.dist(a, b) <= near_m:
            out[viewer].append(angle_off(a, yaw, -pitch, b))
    return dict(out)


def capsule_z(z: float, duck: float) -> float:
    return z + 36.0 - 9.0 * duck  # the standing hull is 72 units tall, the ducked one 54


def round_payload(demo: Demo, n: int, me: set[str] = frozenset()) -> dict:
    """One round in the viewer's format (biden/web/replay-round.md); see the module docstring."""
    r = demo.rounds[n]
    t0 = r["start"]
    lo = max(t0 - 3 * TICK_HZ, demo.rounds[n - 1]["end"] if n else 0)
    hi = r["end"] + 3 * TICK_HZ
    rel = lambda tick: round((tick - t0) / TICK_HZ, 3)  # noqa: E731
    m = lambda v: round(v * UNIT_M, 4)  # noqa: E731
    tracks, sides = {}, {}
    for p, rows in demo.tracks.items():
        keep = [row for row in rows if lo <= row[0] <= hi]
        tracks[p] = [[rel(t), m(x), m(-y), m(capsule_z(z, duck)), round(-yaw, 2), round(-pitch, 2), duck]
                     for t, x, y, z, yaw, pitch, duck, _, _ in keep]
        side = next((row[8] for row in keep if row[0] >= t0), keep[0][8] if keep else None)
        sides[p] = SIDES.get(side, demo.players[p]["team"]) if p in demo.players else None
    ids = shot_ids(demo)
    hit = {ids[(t, a)] for t, a, v, *_ in demo.hurts if (t, a) in ids}
    head = {ids[(t, a)] for t, a, _, part, _ in demo.hurts if (t, a) in ids and part == "head"}
    shots = [[rel(tick), sid, m(x), m(-y), m(z), round(-yaw, 3), round(-pitch, 3), round(-vyaw, 3), round(-vpitch, 3), i in hit, WEAPONS[item][0], i in head]
             for i, (tick, sid, item, x, y, z, yaw, pitch, vyaw, vpitch, _) in enumerate(demo.shots) if lo <= tick <= hi and item in WEAPONS]
    kills = [{"t": rel(t), "killer": a, "victim": v, "weapon": w, "callout": place or None}
             for t, a, v, w, _, place in demo.deaths if lo <= t <= hi]
    return {
        "map": demo.map, "round": n, "start": rel(lo), "end": rel(hi),
        "players": {p: {"name": info["name"], "team": sides.get(p) or info["team"], "me": p in me} for p, info in demo.players.items()},
        "tracks": tracks, "shots": shots, "kills": kills,
    }


def viewer_dir() -> Path:
    data = os.environ.get("KAYO_LAB_DATA") or Path(os.environ.get("LOCALAPPDATA", Path.home())) / "kayo-lab" / "data"
    return Path(data) / "viewer-rounds"


# ---------- reading a .dem (needs demoparser2) ----------

def _sid(v) -> str | None:
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return None
    s = str(v).split(".")[0]
    return s if s.isdigit() and s != "0" else None


def read_demo(path: Path) -> Demo:
    from demoparser2 import DemoParser  # the only third-party import; keeps the rest stdlib

    p = DemoParser(str(path))
    header = p.parse_header()

    def event(name: str):
        df = p.parse_event(name)
        return df if hasattr(df, "columns") and len(df) else None

    starts = event("round_announce_match_start")
    match_start = int(starts["tick"].max()) if starts is not None else 0
    fe, re_ = event("round_freeze_end"), event("round_end")
    freeze = sorted(int(t) for t in fe["tick"] if t >= match_start) if fe is not None else []
    ends = sorted((int(t), w) for t, w in zip(re_["tick"], re_["winner"])) if re_ is not None else []
    rounds = []
    for i, t in enumerate(freeze):
        nxt = freeze[i + 1] if i + 1 < len(freeze) else math.inf
        end = next(((et, w) for et, w in ends if t < et <= nxt), None)
        # A round with no round_end (the demo stopped) runs to the next freeze end or 160 s.
        rounds.append({"start": t, "end": end[0] if end else int(min(nxt, t + 160 * TICK_HZ)),
                       "winner": end[1] if end and isinstance(end[1], str) else None})

    tk = p.parse_ticks(["X", "Y", "Z", "yaw", "pitch", "duck_amount", "is_alive", "team_num", "team_clan_name", "approximate_spotted_by"])
    tk = tk[tk["tick"] >= match_start].sort_values(["steamid", "tick"])
    tk["sid"] = tk["steamid"].astype(str)
    g = tk.groupby("sid")
    dt = g["tick"].diff(SPEED_TICKS) / TICK_HZ
    tk["speed"] = ((g["X"].diff(SPEED_TICKS) ** 2 + g["Y"].diff(SPEED_TICKS) ** 2) ** 0.5 / dt).fillna(0.0)
    alive = tk[tk["is_alive"]]

    players = {}
    for sid, rows in tk.groupby("sid"):
        clan = rows["team_clan_name"].mode()
        first = rows[rows["team_num"].isin((2, 3))]["team_num"]
        team = clan.iloc[0] if len(clan) and clan.iloc[0] else f"started {SIDES.get(int(first.iloc[0]), '?')}" if len(first) else "?"
        players[sid] = {"name": rows["name"].iloc[0], "team": team}
    players = {s: v for s, v in players.items() if s in set(alive["sid"])}  # drops casters and SourceTV

    cols = ["tick", "X", "Y", "Z", "yaw", "pitch", "duck_amount", "speed", "team_num"]
    kept = alive[alive["tick"] % TRACK_EVERY == 0]
    tracks = {sid: rows[cols].to_numpy(dtype=float).tolist() for sid, rows in kept.groupby("sid")}
    for rows in tracks.values():
        for r in rows:
            r[0], r[8] = int(r[0]), int(r[8])

    by_tick = alive.set_index(["tick", "sid"])[["X", "Y", "Z", "yaw", "pitch", "duck_amount", "speed"]]
    fb = event("fire_bullets")
    shots = []
    if fb is not None:
        fb = fb[fb["tick"] >= match_start].sort_values("tick")
        fb["sid"] = [_sid(v) for v in fb["user_steamid"]]
        view = by_tick.reindex(list(zip(fb["tick"], fb["sid"])))
        for (tick, sid, item, x, y, z, ax, ay), (_, vrow) in zip(
                fb[["tick", "sid", "item_def_index", "origin_x", "origin_y", "origin_z", "angles_x", "angles_y"]].itertuples(index=False),
                view.iterrows()):
            if sid is None or math.isnan(vrow["yaw"]):
                continue
            shots.append([int(tick), sid, int(item), float(x), float(y), float(z), float(ay), float(ax),
                          float(vrow["yaw"]), float(vrow["pitch"]), float(vrow["speed"])])

    hurts = []
    if (h := event("player_hurt")) is not None:
        for t, a, v, grp, dmg in h[h["tick"] >= match_start][["tick", "attacker_steamid", "user_steamid", "hitgroup", "dmg_health"]].itertuples(index=False):
            if (a := _sid(a)) and (v := _sid(v)):
                hurts.append([int(t), a, v, str(grp), float(dmg)])
    deaths = []
    d = p.parse_event("player_death", player=["last_place_name"])
    if hasattr(d, "columns") and len(d):
        cols = ["tick", "attacker_steamid", "user_steamid", "weapon", "headshot", "user_last_place_name"]
        for t, a, v, w, hs, place in d[d["tick"] >= match_start][cols].itertuples(index=False):
            if v := _sid(v):
                deaths.append([int(t), _sid(a), v, str(w), bool(hs), place if isinstance(place, str) else ""])

    sights = []
    seen: set[tuple[int, str, str]] = set()
    spotted = alive[alive["approximate_spotted_by"].map(len) > 0]
    team_of = {s: info["team"] for s, info in players.items()}
    starts_ = [r["start"] for r in rounds]
    for tick, enemy, spotters in spotted[["tick", "sid", "approximate_spotted_by"]].itertuples(index=False):
        n = next((i for i in range(len(rounds) - 1, -1, -1) if starts_[i] <= tick <= rounds[i]["end"]), None)
        if n is None:
            continue
        for v in spotters:
            viewer = _sid(v)
            if viewer is None or (n, viewer, enemy) in seen or team_of.get(viewer) in (None, team_of.get(enemy)):
                continue
            seen.add((n, viewer, enemy))
            try:
                a, b = by_tick.loc[(tick, viewer)], by_tick.loc[(tick, enemy)]
            except KeyError:
                continue
            sights.append([int(tick), viewer, enemy, float(a["X"]), float(a["Y"]), eye_z(float(a["Z"]), float(a["duck_amount"])),
                           float(a["yaw"]), float(a["pitch"]), float(b["X"]), float(b["Y"]), eye_z(float(b["Z"]), float(b["duck_amount"]))])

    return Demo(Path(path).stem, header.get("map_name", "?"), players, rounds, tracks, shots, hurts, deaths, sights)


# ---------- CLI ----------

def find_player(demos: list[Demo], name: str) -> set[str]:
    want = name.casefold()
    exact = {s for d in demos for s, i in d.players.items() if i["name"].casefold() == want}
    return exact or {s for d in demos for s, i in d.players.items() if want in i["name"].casefold()}


def pct(v: float | None) -> str:
    return "  -  " if v is None else f"{v * 100:4.0f}%"


def num(v: float | None, fmt: str = "{:4.1f}") -> str:
    return "  -  " if v is None else fmt.format(v)


def print_summary(label: str, c: dict, out) -> None:
    """The /api/spray table for one weapon group: you, the lobby median, by bullet band and range."""
    y, lob = c["you"], c["lobby"]
    print(f"\n{label}: {y['bullets']} bullets in {y['sprays']} sprays at enemies", file=out)
    print("  bullets  n     hit  lobby   head  lobby   drift  lobby   pull  lobby", file=out)
    for b, _, _ in spray.SPANS:
        yb, lb = y["bands"][b], lob["bands"][b]
        print(f"  {b:6} {yb['n']:4}   {pct(yb['hit'])}  {pct(lb['hit']['median'])}  {pct(yb['head'])}  {pct(lb['head']['median'])}"
              f"   {num(yb['drift'])}°  {num(lb['drift']['median'])}°  {num(yb['pull'], '{:4.2f}')}  {num(lb['pull']['median'], '{:4.2f}')}", file=out)
    print("  range       sprays  median length  lobby   6+ bullets  lobby", file=out)
    for g, _, _ in spray.RANGES:
        yl = y["lengths"][g]
        print(f"  {g:11} {yl['n']:5}   {num(yl['median'], '{:5.1f}')}        {num(lob['lengths'][g]['median'], '{:5.1f}')}"
              f"   {pct(yl['long'])}       {pct(lob['long'][g]['median'])}", file=out)
    print(f"  moving at the first shot: {pct(y['moving_first'])} (lobby {pct(lob['moving_first']['median'])})", file=out)


def main(argv: list[str] | None = None, out=sys.stdout) -> int:
    ap = argparse.ArgumentParser(prog="python -m aimkit.cs2", description="Spray and crosshair numbers from CS2 demos.")
    ap.add_argument("demos", nargs="+", type=Path)
    ap.add_argument("--player", help="player name (exact, else substring); omit to pool everyone")
    ap.add_argument("--round", type=int, help="save this round of the first demo for the 3D viewer (0 is the first round)")
    ap.add_argument("--out", type=Path, help="where --round writes (default data/viewer-rounds/<demo>_r<n>.json)")
    args = ap.parse_args(argv)

    demos = [read_demo(p) for p in args.demos]
    rows = [r for d in demos for r in spray.bullets(from_demo(d))]
    mine = find_player(demos, args.player) if args.player else set()
    if args.player and not mine:
        names = sorted({i["name"] for d in demos for i in d.players.values()})
        print(f"no player named {args.player!r}; players: {', '.join(names)}", file=out)
        return 2
    who = args.player or "everyone"
    print(f"{len(demos)} demo(s): {', '.join(f'{d.id} ({d.map}, {len(d.rounds)} rounds)' for d in demos)}", file=out)
    print(f"you = {who}" + ("" if args.player else " (pooled; lobby = every player's own value)"), file=out)
    for label, test in GROUPS:
        if args.player:
            c = spray.compare(rows, mine, keep=lambda r, test=test: test(r.shot))
        else:  # everyone pooled as "you"; the lobby is the median of each player's own numbers
            c = spray.compare(rows, {r.player for r in rows}, keep=lambda r, test=test: test(r.shot))
            c["lobby"] = spray.compare(rows, set(), keep=lambda r, test=test: test(r.shot))["lobby"]
        if c["you"]["bullets"]:
            print_summary(label, c, out)

    angles: dict[str, list[float]] = defaultdict(list)
    for d in demos:
        for p, a in crosshair(d).items():
            angles[p] += a
    meds = {p: statistics.median(a) for p, a in angles.items() if len(a) >= 10}
    others = [v for p, v in meds.items() if p not in mine]
    yours = [a for p in mine for a in angles.get(p, [])]
    print(f"\nCrosshair at first sight (radar spot, enemies within {NEAR_M:.0f} m):", file=out)
    if yours:
        print(f"  you: median {statistics.median(yours):.1f}° over {len(yours)} sights", file=out)
    if others:
        print(f"  lobby: median of {len(others)} players' medians {statistics.median(others):.1f}°", file=out)

    if args.round is not None:
        d = demos[0]
        if not 0 <= args.round < len(d.rounds):
            print(f"no round {args.round}; {d.id} has {len(d.rounds)}", file=out)
            return 2
        rid = re.sub(r"[^A-Za-z0-9_-]", "_", f"{d.id}_r{args.round}")
        path = args.out or viewer_dir() / f"{rid}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(round_payload(d, args.round, mine), separators=(",", ":")), encoding="utf-8")
        print(f"\nwrote round {args.round} of {d.id} to {path}; open /watch3d?game=cs2&replay={rid}", file=out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
