"""Before-queue coaching built from finished matches and imported replays."""

from __future__ import annotations

import bisect
import math
from collections import defaultdict
from dataclasses import dataclass
from datetime import date
from urllib.parse import urlencode

import aim
import evidence
import fights
import meta
import report
from aimkit import spray, valorant
from coach import KAYO, is_competitive
from coaching_reference import Json, median_of, site_contacts, site_kills, site_sample, utility

ENTRY_M = 10
ENTRY_MEASURE_VERSION = 3
CHECK_DEG = 15
CHECK_M = 4
FAR_BURST_M = 20.0
SHORT_BURST = 5
STILL_SHOT_MIN_M = 5.0
TRADE_M = 12.0
TRADE_MS = 4_000
RIFLE_GROUP = "Vandal/Phantom"
RECENT_GAMES = 8
RETENTION_DAYS = 14
FOCUS_GAME_CAP = 3


def short_cue(key: str, instruction: str) -> str:
    if key == "gunfight":
        return f"Past {int(FAR_BURST_M)} m: {SHORT_BURST} bullets or fewer"
    if key == "movement":
        return "Stop before firing bullet 1"
    if key == "advantage":
        return f"Up a man: stay within {int(TRADE_M)} m to be traded"
    if key == "utility":
        return "Flash when a teammate can swing"
    if key == "entry":
        return f"Stay within {ENTRY_M} m of your entry"
    if key.startswith("spot:"):
        parts = key.split(":", 2)
        if len(parts) == 3 and parts[1] and parts[2]:
            return f"At {parts[1]}: check {parts[2]} first"
    return instruction.rstrip(".")


def _parse_iso_day(text: str) -> date | None:
    try:
        return date.fromisoformat((text or "")[:10])
    except ValueError:
        return None


def retention_status(rows: list[Json], retired_date: str | None) -> Json | None:
    """Re-check a graduated habit once games arrive at least RETENTION_DAYS after graduation."""
    base = _parse_iso_day(retired_date or "")
    if base is None:
        return None
    later = [r for r in rows if (d := _parse_iso_day(r.get("date", ""))) is not None and (d - base).days >= RETENTION_DAYS]
    if len(later) < 2:
        return None
    games = games_for(later)
    recent = [r for g in games for r in g]
    done = sum(r["did"] for r in recent)
    total = len(recent)
    holding = 2 * done > total
    return {
        "retired_date": base.isoformat(),
        "did": done,
        "n": total,
        "games": len(games),
        "status": "holding" if holding else "slipped",
    }


def watch(match_id: str, rid: int, t: float) -> str:
    return "/watch3d?" + urlencode({"replay": match_id, "round": rid, "t": t, "eyes": 1, "view": "round"})


def games_for(rows: list[Json]) -> list[list[Json]]:
    games: dict[str, list[Json]] = defaultdict(list)
    for row in sorted(rows, key=lambda r: (r["date"], r["match_id"], r["round"]), reverse=True):
        games[row["match_id"]].append(row)
    return list(games.values())[:RECENT_GAMES]


def grade(rows: list[Json], gap: evidence.Evidence, *, at_benchmark: bool = False) -> bool:
    """Retire a card after a majority of checks over 3+ recent games once the benchmark gap is closed."""
    games = games_for(rows)
    n = sum(len(g) for g in games)
    return (len(games) >= 3 and 2 * sum(r["did"] for g in games for r in g) > n
            and gap["p"] is not None and at_benchmark)


def rate(values: list[Json], key: str) -> float:
    return sum(v[key] for v in values) / len(values)


def summarize(rows: list[Json]) -> Json:
    games = games_for(rows)
    recent = [r for g in games for r in g]
    pairs = []
    for game in games:
        yes = [r for r in game if r["did"] and r["won"] is not None]
        no = [r for r in game if not r["did"] and r["won"] is not None]
        if yes and no:
            pairs.append((rate(yes, "won"), rate(no, "won")))
    outcomes = {}
    for key, did in (("did", True), ("missed", False)):
        group = [r for r in recent if r["did"] == did and r["won"] is not None]
        outcomes[key] = {"n": len(group), "wins": sum(r["won"] for r in group)}
    if all(g["n"] for g in outcomes.values()):
        outcomes["evidence"] = evidence.paired(pairs)
    summaries = []
    for g in games:
        summary = {"date": g[0]["date"][:10], "did": sum(r["did"] for r in g), "n": len(g),
                   "rounds": [{key: r[key] for key in ("round", "did", "won")}
                              for r in sorted(g, key=lambda r: r["round"])]}
        if fallback := sorted(r["round"] for r in g if r.get("at") == "step_on"):
            summary["step_on_rounds"] = fallback
        summaries.append(summary)
    return {
        "games": summaries,
        "outcomes": outcomes,
    }


@dataclass
class Game:
    doc: Json
    match: Json
    me: str

    def __post_init__(self) -> None:
        self.date = (self.match["metadata"].get("started_at") or self.doc.get("started_at") or "")
        self.id = self.doc["match_id"]
        self.team = {p: row["team"] for p, row in self.doc["players"].items()}
        self.tiers = {p["puuid"]: (p.get("tier") or {}).get("id") or 0 for p in self.match["players"]}
        self.winners = {r["id"]: r.get("winning_team") for r in self.match["rounds"]}
        self.deaths = {}
        self.kills: dict[int, list[tuple[int, str, str]]] = defaultdict(list)
        for k in self.match.get("kills") or []:
            rid, t = k["round"], k.get("time_in_round_in_ms")
            if t is None or rid >= len(self.doc["rounds"]):
                continue
            absolute = self.doc["rounds"][rid]["buy_end"] + t
            killer, victim = k["killer"]["puuid"], k["victim"]["puuid"]
            self.kills[rid].append((absolute, killer, victim))
            key = (rid, victim)
            self.deaths[key] = min(self.deaths.get(key, absolute), absolute)

    def alive(self, rid: int, player: str, t: float) -> bool:
        return t < self.deaths.get((rid, player), math.inf)

    def result(self, rid: int, did: bool) -> Json:
        winner = self.winners.get(rid)
        return {"match_id": self.id, "date": self.date, "round": rid + 1, "did": did,
                "won": winner == self.team[self.me] if winner else None}


def card(key: str, title: str, instruction: str, own: str, reference: list[Json],
         gap: evidence.Evidence, link: str | None, rows: list[Json], measure: str,
         context: str | None = None) -> Json:
    return {"id": key, "title": title, "instruction": instruction, "cue": short_cue(key, instruction),
            "own": own, "context": context or own, "reference": reference, "evidence": gap,
            "watch": link, "measure": measure, **summarize(rows)}


def comparison(text: str, result: evidence.Evidence, **chart: object) -> Json:
    return {"text": text, "evidence": result, "chart": chart}


def aim_angle(row: list[float], point: list[float]) -> float:
    x, y, z = (point[i] - row[i + 1] for i in range(3))
    z -= aim.EYE
    yaw, pitch = map(math.radians, row[4:6])
    d = math.hypot(x, y, z)
    if d == 0:
        return 180
    dot = x * math.cos(pitch) * math.cos(yaw) + y * math.cos(pitch) * math.sin(yaw) + z * math.sin(pitch)
    return math.degrees(math.acos(max(-1, min(1, dot / d))))


def spot_check(game: Game, player: str, spot: Json, cs: list[tuple[str, float, float]]) -> list[tuple[int, bool]]:
    """The first second near the replay position, whether or not an enemy is there."""
    anchor = spot["positions"][spot["me"]]
    rows = game.doc["tracks"].get(player, [])

    def in_place(row: list[float]) -> bool:
        return abs(row[3] - anchor[2]) <= 150 and math.dist(row[1:3], anchor[:2]) <= CHECK_M * 100 and (
            meta.nearest(cs, {"x": row[1], "y": row[2]}) == spot["from"])

    out = []
    rounds = game.doc["rounds"]
    for rid, rnd in enumerate(rounds):
        start = rnd["buy_end"] + 3_000  # same spawn-barrier exclusion as crosshair.py
        end = rounds[rid + 1]["start"] if rid + 1 < len(rounds) else math.inf
        end = min(end, game.deaths.get((rid, player), math.inf))
        first = None
        best = math.inf
        for i in range(bisect.bisect_left(rows, [start]), bisect.bisect_left(rows, [end])):
            row = rows[i]
            if len(row) < 6 or not in_place(row):
                if first is not None:
                    break
                continue
            if first is None:
                first = row[0]
            if row[0] > first + 1000:
                break
            best = min(best, aim_angle(row, spot["aim"]))
        if first is not None:
            out.append((rid, best <= CHECK_DEG))
    return out


def spot_cards(games: list[Game], sights: dict[str, Json], cs: list[tuple[str, float, float]],
               anchors: dict[str, Json]) -> list[tuple[Json, list[Json], bool]]:
    if not cs:
        return []
    events = [event for g in games if g.id in sights for event in aim.caught(sights[g.id], g.match, {g.me})]
    out = []
    for spot in aim.spots(events, cs):
        source, target = spot["from"], spot["callout"]
        if not source or not target or source == target:
            continue  # The callout needs to tell you which direction to check.
        key = f"spot:{source}:{target}"
        anchor = anchors.setdefault(key, spot)
        foes = [e for e in events if abs(e["foe"][2] + aim.EYE - anchor["aim"][2]) <= 300
                and meta.nearest(cs, {"x": e["foe"][0], "y": e["foe"][1]}) == target]
        if not foes or any(c["id"] == key for c, _, _ in out):
            continue
        results, pairs, own_checks, peer_checks = [], [], [], []
        for g in sorted(games, key=lambda g: g.date, reverse=True):
            # Exclude the exact discovery round that picked this spot so it does not double-dip into scoring.
            own = [(rid, did) for rid, did in spot_check(g, g.me, anchor, cs)
                   if not (g.id == anchor["match_id"] and rid == anchor["round"])]
            results.extend(g.result(rid, did) for rid, did in own)
            if not own or len(pairs) >= RECENT_GAMES:
                continue
            peer = [did for p, tier in g.tiers.items() if p != g.me and tier > g.tiers.get(g.me, 0)
                    for _, did in spot_check(g, p, anchor, cs)]
            if peer:
                own_checks.extend(did for _, did in own)
                peer_checks.extend(peer)
                pairs.append((sum(did for _, did in own) / len(own), sum(peer) / len(peer)))
        gap = evidence.paired(pairs)
        ref = (f"Higher-ranked players in your replays checked this angle in {sum(peer_checks)} of {len(peer_checks)} nearby rounds."
               if peer_checks else "No higher-ranked player in these replays had a comparable visit yet.")
        degrees = round(median_of(e["deg"] for e in foes))
        times = "once" if len(foes) == 1 else f"{len(foes)} times"
        places = sorted({meta.nearest(cs, {"x": e["at"][0], "y": e["at"][1]}) for e in foes})
        at = f" at {places[0]}" if len(places) == 1 else f" across {' and '.join(places)}" if len(places) == 2 else ""
        enemy = "An enemy" if len(foes) == 1 else "Enemies"
        own = f"{enemy} at {target} killed you {times}{at}. Your typical crosshair error was {degrees}°."
        checked = own_checks if peer_checks else [r["did"] for g in games_for(results) for r in g]
        own_rate = sum(checked) / len(checked) if checked else None
        peer_rate = sum(peer_checks) / len(peer_checks) if peer_checks else None
        at_benchmark = own_rate is not None and peer_rate is not None and own_rate >= peer_rate
        ref_chart = comparison(ref, gap, label="Angle checks on comparable visits" if peer_checks else "Rounds with an angle check",
                               unit="%", limit=100,
                               you=100 * own_rate if own_rate is not None else None,
                               peer=100 * peer_rate if peer_rate is not None else None,
                               peer_label="Higher rank")
        out.append((card(key, "Check this angle", f"At {source}, check {target} first.", own,
                         [ref_chart], gap, watch(anchor["match_id"], anchor["round"], anchor["t"]),
                         results, f"A check counts when your crosshair comes within {CHECK_DEG}° of where the enemy stood "
                         f"in your first second within {CHECK_M} m of this replay position. "
                         "The round that picked this spot is excluded from your check score.",
                         f"Your crosshair was typically {degrees}° off."), results, at_benchmark))
    return out


def entry_checks(game: Game, rows: list[Json], cs: list[tuple[str, float, float]]) -> list[Json]:
    fights = {(k["round"] + 1, site): (k, dead)
              for k, site, dead in site_kills(game.match, cs)}
    tracks = game.doc["tracks"]
    my_team = game.team[game.me]
    mates = {p for p, team in game.team.items() if team == my_team and p != game.me}
    results = []
    for r in rows:
        rid = r["round"] - 1
        t0 = game.doc["rounds"][rid]["buy_end"]
        fight = fights.get((r["round"], r["site"]))
        if fight is None:
            t, dead = r["entry_ms"], {p for p in mates if not game.alive(rid, p, r["entry_ms"])}
            in_fight = False
            fighter = None
        else:
            k, dead = fight
            t = t0 + k["time_in_round_in_ms"]
            if game.me in dead:
                continue
            killer, victim = k["killer"]["puuid"], k["victim"]["puuid"]
            fighter = killer if game.team.get(killer) == my_team else victim
            in_fight = fighter == game.me
        pos = report.sample_at(tracks.get(game.me, []), t)
        if pos is None:
            continue
        if fight is not None and not in_fight:
            fighter_pos = report.sample_at(tracks.get(fighter, []), t) if fighter else None
            if fighter_pos is None:
                continue
            nearest = math.dist(pos[1:3], fighter_pos[1:3]) / 100
            did = nearest <= ENTRY_M
        else:
            living = mates - dead
            distances = [math.dist(pos[1:3], near[1:3]) / 100 for p in living
                         if (near := report.sample_at(tracks.get(p, []), t)) is not None]
            nearest = min(distances, default=None)
            did = nearest is not None and nearest <= ENTRY_M
            if not did and len(distances) < len(living):
                continue  # A missing teammate track could still contain a pass.
        results.append({**game.result(rid, did), "at": "first_kill" if fight else "step_on",
                        "in_fight": in_fight, "site": r["site"], "t": (t - t0) / 1000, "nearest": nearest})
    return results


def entry_card(games: list[Game], cs: list[tuple[str, float, float]], refs: list[Json],
               own_matches: list[tuple[Json, str]] | None = None) -> tuple[Json, list[Json], bool]:
    matches = {g.id: g.match for g in games}
    me = {g.me for g in games}
    entries = report.site_entries([g.doc for g in games], me, matches, {g.doc["map"]: cs for g in games})
    rows = (entries or {}).get("rows", [])
    results = [check for g in games for check in entry_checks(g, [r for r in rows if r["match_id"] == g.id], cs)]
    recent_checks = games_for(results)
    # Compare apples-to-apples with Immortal+ site_contacts: only rounds where you were the attacking fighter
    # in the first kill on site. Prefer replay tracks when available, and include non-replay competitive games.
    replay_in_fight: dict[str, Json] = {}
    for g in recent_checks:
        in_fight_rows = [r for r in g if r["at"] == "first_kill" and r.get("in_fight")]
        if in_fight_rows:
            replay_in_fight[g[0]["match_id"]] = site_sample(in_fight_rows)
    own_games: list[Json] = []
    seen_ids: set[str] = set()
    for match, player_id in (own_matches if own_matches is not None else [(g.match, g.me) for g in sorted(games, key=lambda g: g.date, reverse=True)]):
        mid = match["metadata"]["match_id"]
        if mid in seen_ids or len(own_games) >= RECENT_GAMES:
            continue
        seen_ids.add(mid)
        if mid in replay_in_fight:
            own_games.append(replay_in_fight[mid])
        elif cs:
            contacts = [c for c in site_contacts(match, cs) if c["player"] == player_id]
            if contacts:
                own_games.append(site_sample(contacts))
    benchmark = median_of(r["nearest"] for r in refs)
    timing = median_of(r["t"] for r in refs)
    distance_samples = [r["nearest"] for r in own_games if r["nearest"] is not None]
    time_samples = [r["t"] for r in own_games if r["t"] is not None]
    gap = evidence.against(distance_samples, benchmark)
    compare_time = evidence.against(time_samples, timing)
    distance = median_of(distance_samples)
    at_benchmark = distance is not None and benchmark is not None and distance <= benchmark
    if benchmark is not None:
        yours = f" Your closest living teammate was typically {distance:.1f} m away when you took that fight." if distance is not None else ""
        distance_text = (f"In Immortal+ lobbies, attackers were typically {benchmark:.1f} m from their "
                         f"closest living teammate at the first kill on site.{yours}")
    else:
        distance_text = "There is no Immortal+ site fight to compare on this map yet."
    reference = [comparison(distance_text, gap, label="Distance to a teammate at first kill", unit=" m",
                            digits=1, you=distance, peer=benchmark, target=ENTRY_M)]
    if timing is not None:
        yours = f" Yours came at {median_of(time_samples):.1f} s." if time_samples else ""
        reference.append(comparison(f"That first kill typically came {timing:.1f} s after barriers fell.{yours}", compare_time))

    url = None
    own = "No replay shows you stepping onto a site before the plant on attack yet."
    context = own
    if rows:
        recent = [r for match_id in list(dict.fromkeys(r["match_id"] for r in rows))[:RECENT_GAMES]
                  for r in rows if r["match_id"] == match_id]
        order = sorted(r["order"] for r in recent)[(len(recent) - 1) // 2]
        behind = median_of(r["first_by_s"] for r in recent)
        context = own = f"You usually went in {['first', 'second', 'third', 'fourth', 'fifth'][min(order, 5) - 1]}."
        if behind is not None:
            own += f" When you followed, you were {behind:.1f} s behind the first teammate."
        examples = [r for g in recent_checks for r in g]
        r = (max(examples, key=lambda r: (r["at"] == "first_kill", not r["did"],
                                          r["nearest"] if r["nearest"] is not None else math.inf))
             if examples else recent[0])
        url = watch(r["match_id"], r["round"] - 1, r["t"])
    return card("entry", "Enter with a teammate",
                f"Stay within {ENTRY_M} m of a living teammate at the first kill on your site.", own,
                reference, gap, url, results,
                "We check attack rounds where you entered before the plant. If you took the first kill or death on site, "
                "we check your nearest living teammate; otherwise we check your distance to the teammate in that fight. "
                "If nobody dies on that site, we check when you stepped on. "
                "The Immortal+ comparison uses only rounds where you were the attacker in that first site fight.", context), results, at_benchmark


def flash_rounds(games: list[Game]) -> tuple[list[Json], str | None, int]:
    results, example, kills = [], None, set()
    best_example = -1
    for g in sorted(games, key=lambda g: g.date, reverse=True):
        rounds = {}
        for f in g.doc.get("flashes") or []:
            rid, tir = f["round"], f.get("tir")
            if f["puuid"] != g.me or tir is None or tir < 0:
                continue
            friends = {p for p, team in g.team.items() if team == g.team[g.me] and p != g.me}
            hits = [h for h in f["hits"] if h["seconds"] >= report.MIN_BLIND_S]
            blinded = {h["puuid"] for h in hits}
            enemies = [h for h in hits if h["puuid"] in g.team and g.team[h["puuid"]] != g.team[g.me]]
            ready = False
            for h in enemies:
                target, t = h["puuid"], h["t"]
                pos = report.sample_at(g.doc["tracks"].get(target, []), t)
                ready |= bool(pos) and any(
                    p not in blinded and g.alive(rid, p, t)
                    and (near := report.sample_at(g.doc["tracks"].get(p, []), t)) is not None
                    and math.dist(near[1:4], pos[1:4]) <= report.SWING_M * 100 for p in friends
                )
                kills.update((g.id, rid, at, v) for at, k, v in g.kills[rid]
                             if k in friends and v == target and t <= at <= t + h["seconds"] * 1000 + report.GRACE_MS)
            rounds[rid] = rounds.get(rid, False) or ready
            quality = 2 if enemies and not ready else int(ready)
            if quality > best_example:
                example = watch(g.id, rid, round(tir / 1000, 2))
                best_example = quality
        results.extend(g.result(rid, ready) for rid, ready in rounds.items())
    return results, example, len(kills)


def utility_card(games: list[Game], personal: list[Json], refs: list[Json]) -> tuple[Json, list[Json], bool]:
    rows, moment, kills = flash_rounds(games)
    reference = []
    labels = {}
    assist_at_benchmark = False
    for key, unit, scale in (("flash", "flashes per round", 1), ("knife", "knives per round", 1),
                             ("assist", "teammate kill assists without damage per 10 rounds", 10)):
        typical = median_of(r[key] for r in refs)
        n = sum(r[key] is not None for r in refs)
        own = [r[key] for r in personal[:RECENT_GAMES] if r[key] is not None]
        own_med = median_of(own)
        result = labels[key] = evidence.against(own, typical)
        you = f" Your typical rate was {own_med * scale:.2f}." if own_med is not None else ""
        line = (f"Across maps, the typical Immortal+ KAY/O game had {typical * scale:.2f} {unit} ({n} games).{you}"
                if typical is not None else f"No Immortal+ KAY/O reference for {unit} is ready yet.{you}")
        if key == "assist":
            assist_at_benchmark = own_med is not None and typical is not None and own_med >= typical
            reference.append(comparison(line, result, label="No-damage assists per 10 rounds", unit="", digits=2,
                                        note="Across maps",
                                        you=own_med * scale if own_med is not None else None,
                                        peer=typical * scale if typical is not None else None))
        else:
            reference.append(comparison(line, result))
    own = (f"Your replays show {kills} teammate kills during your flash blind or within 1 s after it ended."
           if rows else "No imported KAY/O flash on this map yet.")
    return card("utility", "Set up a teammate with your flash",
                "Throw your flash when a teammate is close enough to swing the blinded enemy.", own, reference,
                labels["assist"], moment, rows,
                f"In rounds where you flashed, a check counts if an enemy was blinded and an unblinded teammate "
                f"was within {report.SWING_M} m of that enemy. The corpus has no cast times, so its no-damage assists are an estimate "
                "and cannot separate flashes from knives."), rows, assist_at_benchmark


def _rifle_firsts(g: Game, *, include_guardian: bool = False) -> list[spray.Bullet]:
    cache_attr = "_rifle_guardian_firsts_cache" if include_guardian else "_rifle_firsts_cache"
    cached = getattr(g, cache_attr, None)
    if cached is not None:
        return cached
    if not valorant.has_damage(g.doc):
        out: list[spray.Bullet] = []
    else:
        rifle_test = dict(valorant.GROUPS)[RIFLE_GROUP]
        vm = valorant.from_replay(g.doc, g.match)
        firsts: dict[tuple[str, int], spray.Bullet] = {}
        for b in spray.bullets(vm):
            if rifle_test(b.shot) or (include_guardian and b.shot.weapon == "Guardian"):
                firsts.setdefault((b.match, b.spray), b)
        out = list(firsts.values())
    setattr(g, cache_attr, out)
    return out


def gunfight_card(games: list[Game]) -> tuple[Json, list[Json], bool]:
    """Check whether Vandal/Phantom fights past 20 m stay in short bursts (<= 5 bullets)."""
    results: list[Json] = []
    pairs: list[tuple[float, float]] = []
    own_sprays: list[bool] = []
    lobby_sprays: list[bool] = []
    worst: tuple[int, str, int, float] | None = None
    worst_match = ""
    for g in sorted(games, key=lambda g: g.date, reverse=True):
        firsts = _rifle_firsts(g)
        if not firsts:
            continue
        far_me = [b for b in firsts if b.player == g.me and b.m >= FAR_BURST_M]
        far_lob = [b for b in firsts if b.player != g.me and b.m >= FAR_BURST_M]
        if not far_me:
            continue
        by_round: dict[int, list[spray.Bullet]] = defaultdict(list)
        rounds_meta = g.doc["rounds"]
        for b in far_me:
            t_ms = round(b.shot.t * 1000)
            rid = max((i for i, r in enumerate(rounds_meta) if r["start"] <= t_ms), default=0)
            by_round[rid].append(b)
            tir_s = round((t_ms - rounds_meta[rid]["buy_end"]) / 1000, 2)
            if worst is None or (b.length, g.date) > (worst[0], worst[1]):
                worst = (b.length, g.date, rid, tir_s)
                worst_match = g.id
        for rid in sorted(by_round):
            did = all(b.length <= SHORT_BURST for b in by_round[rid])
            results.append(g.result(rid, did))
        if len(pairs) < RECENT_GAMES:
            me_ok = [b.length <= SHORT_BURST for b in far_me]
            own_sprays.extend(me_ok)
            if far_lob:
                lob_ok = [b.length <= SHORT_BURST for b in far_lob]
                lobby_sprays.extend(lob_ok)
                pairs.append((sum(me_ok) / len(me_ok), sum(lob_ok) / len(lob_ok)))
    gap = evidence.paired(pairs)
    own_rate = sum(own_sprays) / len(own_sprays) if own_sprays else None
    peer_rate = sum(lobby_sprays) / len(lobby_sprays) if lobby_sprays else None
    at_benchmark = own_rate is not None and peer_rate is not None and own_rate >= peer_rate
    if own_sprays:
        own = (f"With Vandal or Phantom past {int(FAR_BURST_M)} m, you stayed at {SHORT_BURST} bullets or fewer "
               f"in {sum(own_sprays)} of {len(own_sprays)} sprays.")
        context = f"{sum(own_sprays)} of {len(own_sprays)} far rifle sprays stayed at {SHORT_BURST} bullets or fewer."
    else:
        own = context = f"No replay shows a Vandal or Phantom fight past {int(FAR_BURST_M)} m on this map yet."
    ref = (f"Other players in the same games stayed at {SHORT_BURST} bullets or fewer in "
           f"{sum(lobby_sprays)} of {len(lobby_sprays)} far rifle sprays."
           if lobby_sprays else "No lobby rifle sprays past 20 m to compare yet.")
    ref_chart = comparison(ref, gap, label=f"Short bursts past {int(FAR_BURST_M)} m", unit="%", limit=100,
                           you=100 * own_rate if own_rate is not None else None,
                           peer=100 * peer_rate if peer_rate is not None else None,
                           peer_label="Lobby")
    link = watch(worst_match, worst[2], max(0.0, worst[3])) if worst is not None else None
    return card("gunfight", "Keep far bursts short",
                f"Burst {SHORT_BURST} bullets or fewer past {int(FAR_BURST_M)} m with Vandal or Phantom.",
                own, [ref_chart], gap, link, results,
                f"In rounds with a Vandal or Phantom fight past {int(FAR_BURST_M)} m, a check counts when every spray "
                f"stays at {SHORT_BURST} bullets or fewer. The chart compares your sprays with other players in the same games.",
                context), results, at_benchmark


def movement_card(games: list[Game]) -> tuple[Json, list[Json], bool]:
    """Solo micro: check whether bullet #1 in Vandal/Phantom/Guardian fights >= 5 m is fired while stopped."""
    results: list[Json] = []
    pairs: list[tuple[float, float]] = []
    own_shots: list[bool] = []
    lobby_shots: list[bool] = []
    worst: tuple[float, str, int, float] | None = None
    worst_match = ""
    for g in sorted(games, key=lambda g: g.date, reverse=True):
        firsts = _rifle_firsts(g, include_guardian=True)
        if not firsts:
            continue
        me_shots = [b for b in firsts if b.player == g.me and b.m >= STILL_SHOT_MIN_M]
        lob_shots = [b for b in firsts if b.player != g.me and b.m >= STILL_SHOT_MIN_M]
        if not me_shots:
            continue
        by_round: dict[int, list[spray.Bullet]] = defaultdict(list)
        rounds_meta = g.doc["rounds"]
        for b in me_shots:
            t_ms = round(b.shot.t * 1000)
            rid = max((i for i, r in enumerate(rounds_meta) if r["start"] <= t_ms), default=0)
            by_round[rid].append(b)
            tir_s = round((t_ms - rounds_meta[rid]["buy_end"]) / 1000, 2)
            if b.moving and (worst is None or (b.shot.speed, g.date) > (worst[0], worst[1])):
                worst = (b.shot.speed, g.date, rid, tir_s)
                worst_match = g.id
        for rid in sorted(by_round):
            did = all(not b.moving for b in by_round[rid])
            results.append(g.result(rid, did))
        if len(pairs) < RECENT_GAMES:
            me_ok = [not b.moving for b in me_shots]
            own_shots.extend(me_ok)
            if lob_shots:
                lob_ok = [not b.moving for b in lob_shots]
                lobby_shots.extend(lob_ok)
                pairs.append((sum(me_ok) / len(me_ok), sum(lob_ok) / len(lob_ok)))
    gap = evidence.paired(pairs)
    own_rate = sum(own_shots) / len(own_shots) if own_shots else None
    peer_rate = sum(lobby_shots) / len(lobby_shots) if lobby_shots else None
    at_benchmark = own_rate is not None and peer_rate is not None and own_rate >= peer_rate
    if own_shots:
        moved = len(own_shots) - sum(own_shots)
        own = (f"In {sum(own_shots)} of {len(own_shots)} Vandal, Phantom, or Guardian fights past {int(STILL_SHOT_MIN_M)} m, "
               f"you were stopped on bullet 1 ({moved} started while moving).")
        context = f"{sum(own_shots)} of {len(own_shots)} rifle fights started stopped on bullet 1."
    else:
        own = context = f"No replay shows a Vandal, Phantom, or Guardian fight past {int(STILL_SHOT_MIN_M)} m on this map yet."
    ref = (f"Other players in the same games were stopped on bullet 1 in "
           f"{sum(lobby_shots)} of {len(lobby_shots)} rifle fights."
           if lobby_shots else "No lobby rifle fights past 5 m to compare yet.")
    ref_chart = comparison(ref, gap, label="Stopped on bullet 1", unit="%", limit=100,
                           you=100 * own_rate if own_rate is not None else None,
                           peer=100 * peer_rate if peer_rate is not None else None,
                           peer_label="Lobby")
    link = watch(worst_match, worst[2], max(0.0, round(worst[3] - 1.0, 2))) if worst is not None else None
    return card("movement", "Stop before shot 1",
                f"Stop moving before firing your first rifle or Guardian bullet past {int(STILL_SHOT_MIN_M)} m.",
                own, [ref_chart], gap, link, results,
                f"In rounds with a Vandal, Phantom, or Guardian fight past {int(STILL_SHOT_MIN_M)} m, a check counts when every "
                f"first bullet is fired at {spray.MOVING:.1f} m/s or slower. The chart compares your fights with other players in the same games.",
                context), results, at_benchmark


def advantage_card(games: list[Game]) -> tuple[Json, list[Json], bool]:
    """Solo macro: when your team is up a man, stay within trade distance (12 m) or get traded within 4 s."""
    results: list[Json] = []
    pairs: list[tuple[float, float]] = []
    own_deaths: list[bool] = []
    lobby_deaths: list[bool] = []
    worst: tuple[float, str, int, float] | None = None
    worst_match = ""
    for g in sorted(games, key=lambda g: g.date, reverse=True):
        tracks = g.doc.get("tracks") or {}
        rounds_meta = g.doc.get("rounds") or []
        me_game: list[bool] = []
        lob_game: list[bool] = []
        by_round: dict[int, list[bool]] = defaultdict(list)
        for rid, raw_ks in g.kills.items():
            if rid >= len(rounds_meta):
                continue
            ks = sorted(raw_ks)
            dead: set[str] = set()
            buy_end = rounds_meta[rid]["buy_end"]
            for t, killer, victim in ks:
                if victim not in g.team or killer not in g.team or g.team[victim] == g.team[killer]:
                    dead.add(victim)
                    continue
                v_team = g.team[victim]
                mates_alive = [p for p, tm in g.team.items() if tm == v_team and p != victim and p not in dead]
                enemies_alive = [p for p, tm in g.team.items() if tm != v_team and p not in dead]
                man_adv = bool(mates_alive) and (len(mates_alive) + 1) > len(enemies_alive)
                if man_adv:
                    traded = any(kt >= t and kt - t <= TRADE_MS and kv == killer for kt, _, kv in ks)
                    vpos = report.sample_at(tracks.get(victim, []), t)
                    nearest_m = math.inf
                    if vpos is not None:
                        for mp in mates_alive:
                            mpos = report.sample_at(tracks.get(mp, []), t)
                            if mpos is not None:
                                nearest_m = min(nearest_m, math.dist(vpos[1:3], mpos[1:3]) / 100)
                    ok = traded or nearest_m <= TRADE_M
                    if victim == g.me:
                        me_game.append(ok)
                        by_round[rid].append(ok)
                        if not ok:
                            score_m = nearest_m if math.isfinite(nearest_m) else 999.0
                            tir_s = round((t - buy_end) / 1000, 2)
                            if worst is None or (score_m, g.date) > (worst[0], worst[1]):
                                worst = (score_m, g.date, rid, tir_s)
                                worst_match = g.id
                    else:
                        lob_game.append(ok)
                dead.add(victim)
        for rid in sorted(by_round):
            results.append(g.result(rid, all(by_round[rid])))
        if me_game and len(pairs) < RECENT_GAMES:
            own_deaths.extend(me_game)
            if lob_game:
                lobby_deaths.extend(lob_game)
                pairs.append((sum(me_game) / len(me_game), sum(lob_game) / len(lob_game)))
    gap = evidence.paired(pairs)
    own_rate = sum(own_deaths) / len(own_deaths) if own_deaths else None
    peer_rate = sum(lobby_deaths) / len(lobby_deaths) if lobby_deaths else None
    at_benchmark = own_rate is not None and peer_rate is not None and own_rate >= peer_rate
    if own_deaths:
        isolated = len(own_deaths) - sum(own_deaths)
        own = (f"When your team was up a man, {sum(own_deaths)} of {len(own_deaths)} deaths were tradeable "
               f"({isolated} isolated).")
        context = f"{sum(own_deaths)} of {len(own_deaths)} deaths while up a man had a teammate in trade range."
    else:
        own = context = "No replay shows a death while up a man on this map yet."
    ref = (f"Other players in the same games were tradeable in {sum(lobby_deaths)} of {len(lobby_deaths)} "
           f"deaths while up a man."
           if lobby_deaths else "No lobby man-advantage deaths to compare yet.")
    ref_chart = comparison(ref, gap, label="Tradeable deaths when up a man", unit="%", limit=100,
                           you=100 * own_rate if own_rate is not None else None,
                           peer=100 * peer_rate if peer_rate is not None else None,
                           peer_label="Lobby")
    link = watch(worst_match, worst[2], max(0.0, round(worst[3] - 2.0, 2))) if worst is not None else None
    return card("advantage", "Stay tradeable up a man",
                f"When your team is up a man, stay within {int(TRADE_M)} m of a teammate so your death can be traded.",
                own, [ref_chart], gap, link, results,
                f"In rounds where you died while your team had more players alive, a check counts when a living "
                f"teammate stood within {int(TRADE_M)} m or traded your killer within {TRADE_MS // 1000} s.",
                context), results, at_benchmark


def _match_score(match: Json, my_team: str) -> tuple[int, int, bool | None]:
    for team in match.get("teams") or []:
        if team.get("team_id") == my_team and isinstance(team.get("rounds"), dict):
            won = team["rounds"].get("won")
            lost = team["rounds"].get("lost")
            if isinstance(won, int) and isinstance(lost, int):
                return won, lost, team.get("won")
    rs = [r for r in match.get("rounds") or [] if r.get("winning_team")]
    won = sum(r["winning_team"] == my_team for r in rs)
    lost = len(rs) - won
    return won, lost, (won > lost if won != lost else None)


def _general_focus(comp_matches: list[Json], all_comp_games: list[Game], kayo_games: list[Game], mine: set[str],
                   fights_evidence: Json | None, rank: str | None) -> tuple[Json, dict[str, list[Json]]]:
    replay_ids = {g.id for g in all_comp_games}
    yf = fights.your_fights(comp_matches, mine, fights_evidence or {}, rank, replay_ids) if fights_evidence and rank else None
    duels_won = duels_total = 0
    for m in comp_matches:
        me = next((p["puuid"] for p in m["players"] if p["puuid"] in mine), None)
        if me is None:
            continue
        c = fights.tally(m, me)
        duels_won += c["won"]
        duels_total += c["duels"]
    gun_card, gun_rows, _ = gunfight_card(all_comp_games)
    move_card, move_rows, _ = movement_card(all_comp_games)
    adv_card, adv_rows, _ = advantage_card(all_comp_games)
    gun_chart = gun_card["reference"][0]["chart"]
    move_chart = move_card["reference"][0]["chart"]
    adv_chart = adv_card["reference"][0]["chart"]
    flash_rows_all, flash_watch, _ = flash_rounds(kayo_games)
    duel_pct = round(100 * duels_won / duels_total) if duels_total else None
    peer_pct = round(100 * yf["peers"]) if yf and yf.get("peers") is not None else None
    duel_ev = yf["evidence"] if yf else evidence.label(None)
    headline = f"Burst {SHORT_BURST} bullets or fewer past {int(FAR_BURST_M)} m."
    detail_parts = []
    if duel_pct is not None:
        peer_str = f" against {peer_pct}% for {yf['rank']}" if peer_pct is not None else ""
        detail_parts.append(f"You won {duel_pct}% of {duels_total} ranked gunfights{peer_str}.")
    if gun_chart["you"] is not None and gun_chart["peer"] is not None:
        detail_parts.append(f"Past {int(FAR_BURST_M)} m, {round(gun_chart['you'])}% of your rifle sprays stayed short "
                            f"against {round(gun_chart['peer'])}% in your lobbies.")
    if move_chart["you"] is not None and move_chart["peer"] is not None:
        detail_parts.append(f"You stopped before bullet 1 in {round(move_chart['you'])}% of rifle fights "
                            f"against {round(move_chart['peer'])}% in your lobbies.")
    if adv_chart["you"] is not None and adv_chart["peer"] is not None:
        detail_parts.append(f"When up a man, {round(adv_chart['you'])}% of your deaths were tradeable "
                            f"against {round(adv_chart['peer'])}% in your lobbies.")
    return {
        "title": "Solo micro & macro across all maps",
        "headline": headline,
        "cue": short_cue("gunfight", headline),
        "detail": " ".join(detail_parts) if detail_parts else "Play a ranked game and warm up in the range to track your gunfights.",
        "evidence": duel_ev if duel_ev["p"] is not None else gun_card["evidence"],
        "duels": {"won": duels_won, "total": duels_total, "pct": duel_pct,
                  "peer_pct": peer_pct, "rank": yf["rank"] if yf else rank},
        "bursts": {"you_pct": round(gun_chart["you"]) if gun_chart["you"] is not None else None,
                   "peer_pct": round(gun_chart["peer"]) if gun_chart["peer"] is not None else None,
                   "rounds_done": sum(r["did"] for r in gun_rows), "rounds_total": len(gun_rows),
                   "watch": gun_card["watch"]},
        "movement": {"you_pct": round(move_chart["you"]) if move_chart["you"] is not None else None,
                     "peer_pct": round(move_chart["peer"]) if move_chart["peer"] is not None else None,
                     "rounds_done": sum(r["did"] for r in move_rows), "rounds_total": len(move_rows),
                     "watch": move_card["watch"], "evidence": move_card["evidence"]},
        "advantage": {"you_pct": round(adv_chart["you"]) if adv_chart["you"] is not None else None,
                      "peer_pct": round(adv_chart["peer"]) if adv_chart["peer"] is not None else None,
                      "rounds_done": sum(r["did"] for r in adv_rows), "rounds_total": len(adv_rows),
                      "watch": adv_card["watch"], "evidence": adv_card["evidence"]},
        "watch": gun_card["watch"] or move_card["watch"] or flash_watch,
    }, {"gunfight": gun_rows, "movement": move_rows, "advantage": adv_rows}


def _card_receipt_label(key: str, title: str) -> str:
    if key.startswith("spot:"):
        parts = key.split(":", 2)
        if len(parts) == 3 and parts[2]:
            return f"Check {parts[2]}"
    return title


def _last_game_receipt(comp_matches: list[Json], all_comp_games: list[Game], mine: set[str],
                       maps: dict[str, Json], history: dict[str, dict[str, list[Json]]],
                       baseline_duel_pct: int | None,
                       global_rows: dict[str, list[Json]] | None = None) -> Json | None:
    if not comp_matches:
        return None
    latest = max(comp_matches, key=lambda m: m["metadata"].get("started_at") or "")
    me = next((p for p in latest["players"] if p["puuid"] in mine), None)
    if me is None:
        return None
    md = latest["metadata"]
    mid = md["match_id"]
    map_name = md["map"]["name"]
    won_r, lost_r, won = _match_score(latest, me["team_id"])
    ds = fights.duels(latest)
    c = fights.tally(latest, me["puuid"], ds)
    duel_pct = round(100 * c["won"] / c["duels"]) if c["duels"] else None
    active_cards = (maps.get(map_name) or {}).get("cards") or []
    checks = []
    seen_ids: set[str] = set()
    for active in active_cards:
        key = active["id"]
        rows = (history.get(map_name) or {}).get(key) or []
        mine_rows = [r for r in rows if r["match_id"] == mid]
        if mine_rows:
            seen_ids.add(key)
            checks.append({"id": key, "title": _card_receipt_label(key, active["title"]),
                           "did": sum(r["did"] for r in mine_rows), "n": len(mine_rows)})
    for key, label in (("gunfight", "Keep far bursts short"),
                       ("movement", "Stop before shot 1"),
                       ("advantage", "Stay tradeable up a man")):
        if key not in seen_ids and global_rows and global_rows.get(key):
            g_mine = [r for r in global_rows[key] if r["match_id"] == mid]
            if g_mine:
                seen_ids.add(key)
                checks.append({"id": key, "title": label,
                               "did": sum(r["did"] for r in g_mine), "n": len(g_mine)})
    p_done = sum(ch["did"] for ch in checks)
    p_total = sum(ch["n"] for ch in checks)
    p_pct = round(100 * p_done / p_total) if p_total else None
    p_passed: bool | None = None
    p_verdict: str | None = None
    p_note: str | None = None
    if p_total:
        if 2 * p_done > p_total:
            p_passed = True
            p_verdict = "Process win"
            if won is False:
                p_note = "Scores often dip while a new habit is taking hold. Keep the same cue next game."
        elif 2 * p_done == p_total:
            p_passed = False
            p_verdict = "Split"
        else:
            p_passed = False
            p_verdict = "Still building"
            p_note = "Pick one cue for the next game so it stays top of mind before the barrier drops."
    has_replay = any(g.id == mid for g in all_comp_games)
    watch_url = None
    if has_replay:
        lost_duels = [d for d in ds if d["victim"] == me["puuid"] and d["t"] is not None]
        pick = max(lost_duels, key=lambda d: (d["opening"], -d["round"]), default=None)
        if pick:
            watch_url = watch(mid, pick["round"], round(pick["t"] / 1000, 1))
    return {
        "match_id": mid,
        "map": map_name,
        "date": (md.get("started_at") or "")[:10],
        "agent": me["agent"]["name"],
        "score": f"{won_r}-{lost_r}",
        "won": won,
        "has_replay": has_replay,
        "duels": {"won": c["won"], "total": c["duels"], "pct": duel_pct, "baseline_pct": baseline_duel_pct},
        "checks": checks,
        "process": {"done": p_done, "total": p_total, "pct": p_pct,
                    "passed": p_passed, "verdict": p_verdict, "note": p_note},
        "watch": watch_url,
    }


def build(matches: list[Json], docs: list[Json], sights: dict[str, Json], mine: set[str], callouts: meta.Callouts,
          references: tuple[dict[str, list[Json]], list[Json]], anchors: dict[str, Json],
          retired: dict[str, list[str]], entry_measure_version: int | None = None,
          fights_evidence: Json | None = None, rank: str | None = None,
          retired_at: dict[str, dict[str, str]] | None = None,
          today: date | None = None) -> Json:
    if entry_measure_version != ENTRY_MEASURE_VERSION:
        retired = {name: [key for key in keys if key != "entry"] for name, keys in retired.items()}
    retired_dates: dict[str, dict[str, str]] = {
        name: dict(dates) for name, dates in (retired_at or {}).items() if isinstance(dates, dict)
    }
    by_id = {m["metadata"]["match_id"]: m for m in matches}
    by_map: dict[str, list[Game]] = defaultdict(list)
    own_util: dict[str, list[Json]] = defaultdict(list)
    own_matches: dict[str, list[tuple[Json, str]]] = defaultdict(list)
    comp_matches: list[Json] = []
    for m in sorted(matches, key=lambda m: m["metadata"].get("started_at") or "", reverse=True):
        if not is_competitive(m):
            continue
        if len(m.get("rounds") or []) > 12:
            comp_matches.append(m)
        player = next((p for p in m["players"] if p["puuid"] in mine and p["agent"]["name"] == KAYO), None)
        if player:
            map_name = m["metadata"]["map"]["name"]
            own_util[map_name].append(utility(m, player))
            own_matches[map_name].append((m, player["puuid"]))
    all_comp_games: list[Game] = []
    for doc in docs:
        match = by_id.get(doc["match_id"])
        player = next((p for p in doc["players"] if p in mine), None)
        if match and player and is_competitive(match):
            game = Game(doc, match, player)
            all_comp_games.append(game)
            if doc["players"][player]["agent"] == KAYO:
                by_map[doc["map"]].append(game)

    maps = {}
    history = {}
    entry_refs, utility_refs = references
    for name in sorted(callouts.keys() | by_map.keys() | own_util.keys()):
        games = by_map[name]
        cs = callouts.get(name, [])
        spots = spot_cards(games, sights, cs, anchors.setdefault(name, {}))
        entry = entry_card(games, cs, entry_refs.get(name, []), own_matches[name])
        util = utility_card(games, own_util[name], utility_refs)
        gun = gunfight_card(games)
        move = movement_card(games)
        adv = advantage_card(games)
        front = []
        tail = []
        if gun[1] and not gun[2]:
            front.append(gun)
        else:
            tail.append(gun)
        for item in (move, adv):
            chart = item[0]["reference"][0]["chart"]
            trailing = bool(item[1]) and chart["peer"] is not None and not item[2]
            if trailing:
                front.append(item)
            elif item[1]:
                tail.append(item)
        ordered = [*front, *spots[:1], entry, util, *tail, *spots[1:]]
        cards = []
        retention_checks = []
        history[name] = {}
        done = retired.setdefault(name, [])
        done_dates = retired_dates.setdefault(name, {})
        for c, rounds, at_benchmark in ordered:
            key = c["id"]
            history[name][key] = rounds
            if key not in done and grade(rounds, c["evidence"], at_benchmark=at_benchmark):
                done.append(key)
                latest_round_date = max((r.get("date", "")[:10] for r in rounds if r.get("date")), default="")
                if latest_round_date:
                    done_dates[key] = latest_round_date
            if key in done:
                ret = retention_status(rounds, done_dates.get(key))
                if ret:
                    retention_checks.append({"id": key, "title": c["title"], "cue": c["cue"], **ret})
                    if ret["status"] == "slipped" and len(cards) < 3:
                        cards.append({**c, "retention": ret})
            elif len(cards) < 3:
                cards.append(c)
        maps[name] = {"cards": cards, "retired": len(done), "retention_checks": retention_checks}
    replay_games = [g for games in by_map.values() for g in games]
    latest = max(replay_games, key=lambda g: g.date, default=None)
    general, global_rows = _general_focus(comp_matches, all_comp_games, replay_games, mine, fights_evidence, rank)
    last_game = _last_game_receipt(comp_matches, all_comp_games, mine, maps, history,
                                   general["duels"]["pct"], global_rows=global_rows)
    today_iso = (today or date.today()).isoformat()
    games_today = sum(1 for m in comp_matches if (m["metadata"].get("started_at") or "")[:10] == today_iso)
    return {"maps": maps, "rounds": history, "anchors": anchors, "retired": retired,
            "retired_at": retired_dates,
            "last_map": latest.doc["map"] if latest else None,
            "replay_maps": sorted(name for name, games in by_map.items() if games and name in maps),
            "general": general, "last_game": last_game,
            "session_today": {"date": today_iso, "games_today": games_today, "cap": FOCUS_GAME_CAP},
            "entry_measure_version": ENTRY_MEASURE_VERSION}
