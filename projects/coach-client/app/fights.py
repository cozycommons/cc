"""Do you win your fights? Gunfight numbers for every corpus player, by rank, and you against them.

A duel is a gun kill between you and an enemy: you won it if you got the kill. Each duel is filed
under the weapon you bought that round (the round's economy weapon, since the corpus keeps no
pickups) and the 2D distance between the two players when it ended. The opening duel is the
round's first kill. Headshot share is headshots over all hits from the per-round hit counts.

Kills are zero-sum inside a lobby (each one is someone's death, and both teams share a rank), so
every duel rate averages about 50% at every lobby rank by construction. Those rates are compared
inside lobbies instead: players whose own tier is two or more divisions above their lobby's median
against players two or more below it. Headshot share isn't zero-sum, so it also has a trend by
lobby rank. The corpus keeps no damage events or shots, so damage per round and first-shot
accuracy can't be measured here.

Run: python fights.py   -> data/meta/fights.json
"""

from __future__ import annotations

import datetime
import json
import math
import os
import statistics
import time
from collections import Counter, defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import evidence as stats
import meta
from coach import dist, is_competitive
from swing import iter_matches, spearman

Json = dict[str, Any]
CLASS = {
    "Vandal": "Rifle", "Phantom": "Rifle", "Bulldog": "Rifle", "Guardian": "Rifle",
    "Operator": "Sniper", "Outlaw": "Sniper", "Marshal": "Sniper",
    "Spectre": "SMG", "Stinger": "SMG", "Odin": "Machine gun", "Ares": "Machine gun",
    "Judge": "Shotgun", "Bucky": "Shotgun",
    "Classic": "Sidearm", "Ghost": "Sidearm", "Sheriff": "Sidearm", "Frenzy": "Sidearm", "Shorty": "Sidearm",
    "Bandit": "Sidearm", "Warden": "Sidearm",
}
BANDS = [(1000, "Under 10 m"), (2000, "10-20 m"), (3000, "20-30 m"), (math.inf, "Over 30 m")]
APART = 2  # divisions between a player's tier and the lobby's median before they count as above or below it
LOW, HIGH = ("Iron", "Bronze", "Silver"), ("Ascendant", "Immortal", "Radiant")
MIN_CELL_GAMES = 50  # player-games before an own-rank-in-lobby rate is shown
MIN_Z = 1.0  # same bar as swing.MIN_Z: your gap must be one standard error of the game-to-game spread


@dataclass(frozen=True)
class Rate:
    key: str
    label: str
    num: str
    den: str
    min_den: int  # a player-game needs this much sample before it enters spreads and correlations
    zero_sum: bool = True


RATES = [
    Rate("headshot", "Headshot share of hits", "hs", "hits", 30, zero_sum=False),
    Rate("duel", "Gunfights won", "won", "duels", 8),
    Rate("opening", "Opening duels won", "open_won", "openings", 3),
    Rate("first_kill", "Rounds you get the first kill", "open_won", "rounds", 13),
    *[Rate(f"class:{c}", f"Gunfights won with a {c.lower()}", f"won:{c}", f"duels:{c}", 4)
      for c in ("Rifle", "Sidearm", "Sniper", "SMG", "Shotgun", "Machine gun")],
    *[Rate(f"band:{b}", f"Gunfights won {b.lower()} away", f"won:{b}", f"duels:{b}", 4) for _, b in BANDS],
]
BY_RATE = {r.key: r for r in RATES}


def band(cm: float) -> str:
    return next(name for edge, name in BANDS if cm < edge)


def duels(match: Json) -> list[Json]:
    """Every gun kill between enemies, with both players' weapon class and the distance."""
    team = {p["puuid"]: p["team_id"] for p in match.get("players") or []}
    weapon = {(r["id"], s["player"]["puuid"]): CLASS.get(((s.get("economy") or {}).get("weapon") or {}).get("name") or "")
              for r in match.get("rounds") or [] for s in r.get("stats") or []}
    first: dict[int, Json] = {}
    for k in sorted(match.get("kills") or [], key=lambda k: (k["round"], k.get("time_in_round_in_ms") or 0)):
        first.setdefault(k["round"], k)
    out = []
    for k in match.get("kills") or []:
        a, b = k["killer"]["puuid"], k["victim"]["puuid"]
        if (k.get("weapon") or {}).get("type") != "Weapon" or a == b or team.get(a) is None or team.get(a) == team.get(b):
            continue
        at = next((pl["location"] for pl in k.get("player_locations") or [] if pl["player"]["puuid"] == a), None)
        out.append({"round": k["round"], "t": k.get("time_in_round_in_ms"), "killer": a, "victim": b,
                    "opening": first.get(k["round"]) is k, "cm": dist(at, k["location"]) if at and k.get("location") else None,
                    "weapons": {a: weapon.get((k["round"], a)), b: weapon.get((k["round"], b))}, "raw": k})
    return out


def tally(match: Json, puuid: str, ds: list[Json] | None = None) -> Counter[str]:
    """Numerators and denominators for every Rate, for one player in one match."""
    c: Counter[str] = Counter()
    c["rounds"] = len(match.get("rounds") or [])
    for d in duels(match) if ds is None else ds:
        if puuid not in (d["killer"], d["victim"]):
            continue
        won = d["killer"] == puuid
        c["duels"] += 1
        c["won"] += won
        if d["opening"]:
            c["openings"] += 1
            c["open_won"] += won
        if cls := d["weapons"][puuid]:
            c[f"duels:{cls}"] += 1
            c[f"won:{cls}"] += won
        if d["cm"] is not None:
            c[f"duels:{band(d['cm'])}"] += 1
            c[f"won:{band(d['cm'])}"] += won
    for r in match.get("rounds") or []:
        for s in r.get("stats") or []:
            if s["player"]["puuid"] == puuid:
                st = s.get("stats") or {}
                c["hs"] += st.get("headshots") or 0
                c["hits"] += sum(st.get(k) or 0 for k in ("headshots", "bodyshots", "legshots"))
    return c


def rounds_won(match: Json, team_id: str) -> tuple[int, int]:
    rs = [r for r in match.get("rounds") or [] if r.get("winning_team")]
    return sum(r["winning_team"] == team_id for r in rs), len(rs)


def pooled(cs: Iterable[Counter[str]], r: Rate) -> tuple[float | None, int]:
    num = den = 0
    for c in cs:
        num += c[r.num]
        den += c[r.den]
    return (num / den if den else None), den


def pearson(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) < 30:
        return None
    mx, my = statistics.mean(xs), statistics.mean(ys)
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    den = math.sqrt(sum((x - mx) ** 2 for x in xs) * sum((y - my) ** 2 for y in ys))
    return round(num / den, 3) if den else None


def build(data: Path) -> Json:
    t0 = time.time()
    rows: list[tuple[str, int | None, Counter[str], float, str | None]] = []  # (lobby rank, own tier - lobby median, counts, team round share, own rank)
    opening_link = Counter()  # opening duels, and how often the winner's team took the round
    matches = 0
    for source, m in iter_matches(data):
        if source != "corpus" or (rank := meta.lobby_rank(m)) is None:
            continue
        matches += 1
        lobby = meta.lobby_tier(m)
        ds = duels(m)
        winner = {r["id"]: r.get("winning_team") for r in m.get("rounds") or []}
        team = {p["puuid"]: p["team_id"] for p in m["players"]}
        for d in ds:
            if d["opening"] and winner.get(d["round"]):
                opening_link["won_open"] += 1
                opening_link["won_open_round"] += winner[d["round"]] == team[d["killer"]]
        for p in m["players"]:
            tier = (p.get("tier") or {}).get("id") or 0
            won, played = rounds_won(m, p["team_id"])
            rows.append((rank, round(tier - lobby) if tier >= 3 else None, tally(m, p["puuid"], ds), won / played if played else 0.5,
                         meta.rank_of_tier(tier)))
    order = [r for r in meta.RANKS if any(x[0] == r for x in rows)]
    out = {}
    for r in RATES:
        by_rank = {}
        for rank in order:
            cs = [c for rk, _, c, _, _ in rows if rk == rank]
            v, n = pooled(cs, r)
            by_rank[rank] = {"value": None if v is None else round(v, 4), "n": n, "games": len(cs)}
        game = [(rk, gap, c[r.num] / c[r.den], share) for rk, gap, c, share, _ in rows if c[r.den] >= r.min_den]
        sd = statistics.pstdev([g[2] for g in game]) if len(game) > 1 else 0.0
        mean = lambda xs: statistics.mean(xs) if xs else None  # noqa: E731
        low, high = mean([g[2] for g in game if g[0] in LOW]), mean([g[2] for g in game if g[0] in HIGH])
        below = [c for _, gap, c, _, _ in rows if gap is not None and gap <= -APART]
        above = [c for _, gap, c, _, _ in rows if gap is not None and gap >= APART]
        (vb, nb), (va, na) = pooled(below, r), pooled(above, r)
        sd_b = [c[r.num] / c[r.den] for c in below if c[r.den] >= r.min_den]
        sd_a = [c[r.num] / c[r.den] for c in above if c[r.den] >= r.min_den]
        within = (statistics.mean(sd_a) - statistics.mean(sd_b)) / sd if sd and sd_a and sd_b else None
        # Players of each own rank inside lobbies of each rank: "Platinum players in Gold lobbies".
        cells: dict[tuple[str, str], list[Counter[str]]] = defaultdict(list)
        for rk, _, c, _, own in rows:
            if own:
                cells[(rk, own)].append(c)
        in_lobby: dict[str, Json] = defaultdict(dict)
        for (rk, own), cs in cells.items():
            v, n = pooled(cs, r)
            if v is not None and len(cs) >= MIN_CELL_GAMES:
                in_lobby[rk][own] = {"value": round(v, 4), "n": n, "games": len(cs)}
        out[r.key] = {
            "label": r.label, "zero_sum": r.zero_sum, "sd": round(sd, 4),
            "by_rank": by_rank, "in_lobby": in_lobby,
            "sd_by_rank": {k: round(statistics.pstdev(xs), 4) for k in order if len(xs := [g[2] for g in game if g[0] == k]) > 1},
            "rank_rho": spearman([float(meta.RANKS.index(k)) for k in order], [by_rank[k]["value"] or 0 for k in order]),
            # Effect sizes in player-game standard deviations: by lobby rank (Ascendant-Radiant minus
            # Iron-Silver), and inside lobbies (players above their lobby minus players below it).
            "d_rank": round((high - low) / sd, 3) if sd and low is not None and high is not None else None,
            "below": {"value": None if vb is None else round(vb, 4), "n": nb, "games": len(below)},
            "above": {"value": None if va is None else round(va, 4), "n": na, "games": len(above)},
            "d_within": None if within is None else round(within, 3),
            "round_share_r": pearson([g[2] for g in game], [g[3] for g in game]),
            "games": len(game),
        }
    return {
        "version": 1,
        "built_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "seconds": round(time.time() - t0), "matches": matches, "apart": APART,
        "opening_round_won": round(opening_link["won_open_round"] / opening_link["won_open"], 3) if opening_link["won_open"] else None,
        "rates": out,
    }


# ---------- you ----------


def your_fights(matches: list[Json], mine: set[str], evidence: Json, rank: str | None, replays: set[str],
                focus_z: float | None = None) -> Json | None:
    """Your gunfight win rate game by game, against players of your rank and the next one up in lobbies
    of your rank, with one gunfight you lost to watch.

    lead is true when your gap to your rank is clear (MIN_Z) and wider, in standard errors, than the
    habit focus's (focus_z). Gunfights separate players inside a lobby (d_within about 0.65) more than
    any habit separates ranks, so the gap decides which one the home page leads with."""
    ev = (evidence.get("rates") or {}).get("duel")
    if not ev or rank is None:
        return None
    lobby = ev["in_lobby"].get(rank) or {}
    up = meta.RANKS[meta.RANKS.index(rank) + 1] if rank in meta.RANKS[:-1] else None
    if rank not in lobby:
        return None
    games, lost = [], []
    for m in sorted((m for m in matches if is_competitive(m) and len(m.get("rounds") or []) > 12),
                    key=lambda m: m["metadata"].get("started_at") or ""):
        me = next((p for p in m["players"] if p["puuid"] in mine), None)
        if me is None:
            continue
        ds = duels(m)
        c = tally(m, me["puuid"], ds)
        md = m["metadata"]
        games.append({"match_id": md["match_id"], "map": md["map"]["name"], "date": (md.get("started_at") or "")[:10],
                      "agent": me["agent"]["name"], "duels": c["duels"], "won": c["won"]})
        if md["match_id"] in replays:
            lost += [(d, md) for d in ds if d["victim"] == me["puuid"] and d["t"] is not None]
    duels_n, won = sum(g["duels"] for g in games), sum(g["won"] for g in games)
    if not duels_n:
        return None
    you, peers = won / duels_n, lobby[rank]["value"]
    sd = (ev.get("sd_by_rank") or {}).get(rank) or ev["sd"]
    z = (peers - you) / (sd / math.sqrt(len(games))) if sd else 0.0

    def comparison(rate: float | None) -> stats.Evidence:
        if rate is None or not sd:
            return stats.label(None, len(games))
        return stats.normal((rate - you) / (sd / math.sqrt(len(games))), len(games),
                            "Using the spread in gunfight win rates across games")

    # The newest lost opening duel you have a replay of, else the newest lost gunfight.
    pick = max(lost, key=lambda x: (x[0]["opening"], x[1].get("started_at") or "", -x[0]["round"]), default=None)
    watch = None
    if pick:
        d, md = pick
        watch = {"match_id": md["match_id"], "map": md["map"]["name"], "round": d["round"], "t": round(d["t"] / 1000, 1),
                 "opening": d["opening"], "m": None if d["cm"] is None else round(d["cm"] / 100)}
    return {
        "games": len(games), "duels": duels_n, "won": won, "you": round(you, 3),
        "rank": rank, "peers": peers, "up_rank": up if up in lobby else None, "up": (lobby.get(up) or {}).get("value"),
        "z": round(z, 2), "lead": z >= MIN_Z and (focus_z is None or z > focus_z),
        "evidence": comparison(peers), "up_evidence": comparison(lobby[up]["value"]) if up in lobby else None,
        "trend": games, "watch": watch,
        "corpus": {"matches": evidence.get("matches"), "d_within": ev["d_within"]},
    }


def write(data: Path) -> Json:
    out = build(data)
    tmp = data / "meta" / "fights.tmp"
    tmp.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    tmp.replace(data / "meta" / "fights.json")
    return out


def load(data: Path) -> Json:
    path = data / "meta" / "fights.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


if __name__ == "__main__":
    out = write(Path(os.environ.get("TAPE_CLIENT_DATA", Path(__file__).resolve().parent / "data")))
    print(out["matches"], "matches,", out["seconds"], "s; opening winner's team takes the round", out["opening_round_won"])
    for k, v in out["rates"].items():
        trend = " ".join(f"{x['value']:.3f}" if x["value"] is not None else "-" for x in v["by_rank"].values())
        print(f"{k:22} d_rank={v['d_rank']} d_within={v['d_within']} r_round={v['round_share_r']} "
              f"below={v['below']['value']} above={v['above']['value']} games={v['games']} | {trend}")
