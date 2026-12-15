"""The question-first report: plain answers about your own play, built from your matches and replays.

Every sentence the page shows is generated from numbers computed here, so it stays specific to the
moments in your replays ("from A Main you blinded 3 at A Root; nobody on your team was within 12 m").
"""

from __future__ import annotations

import bisect
import math
import statistics
from collections import Counter, defaultdict
from typing import Any

import evidence
import meta
from coach import TRADE_MS, attackers_by_round, contexts, is_competitive, loc

Json = dict[str, Any]
SWING_M = 12  # a teammate this close to a blinded enemy could have peeked them before the blind ends
GRACE_MS = 1000
NEAR_M = 15  # coach.NEAR in metres: a teammate dying this close is a trade chance
PEEK_M = 25  # the killer this close to you could be swung on; farther rounds go last in "Watch these rounds"
MIN_BLIND_S = 0.5
PLATINUM_TIER = 15


def sample_at(rows: list[list[float]], t: float) -> list[float] | None:
    """The track row nearest t (tracks are 10 Hz), or None if the player has no sample within 0.6 s."""
    i = bisect.bisect_left(rows, [t])
    near = [r for r in rows[max(0, i - 2): i + 2]]
    best = min(near, key=lambda r: abs(r[0] - t), default=None)
    return best if best and abs(best[0] - t) < 600 else None


def blind_followup(hits: list[Json], kills: list[tuple[int, str, str]], team: dict[str, str], caster: str) -> bool:
    """Only credit a kill on the affected opponent, using that player's blind window."""
    return any(
        victim == h["puuid"] and team.get(killer) == team[caster]
        and h["t"] <= t <= h["t"] + h["seconds"] * 1000 + GRACE_MS
        for h in hits for t, killer, victim in kills
    )


def flash_review(docs: list[Json], mine: set[str], matches: dict[str, Json], callouts: meta.Callouts) -> Json:
    """Review each flash you threw and show examples from Platinum+ players in those replays."""
    by_agent: dict[str, Counter[str]] = defaultdict(Counter)
    closest: dict[str, list[float]] = defaultdict(list)
    blind_s: dict[str, list[float]] = defaultdict(list)
    moments: list[Json] = []
    casts: list[Json] = []
    examples: list[Json] = []
    for doc in docs:
        me = next((p for p in doc["players"] if p in mine), None)
        match = matches.get(doc["match_id"])
        cs = callouts.get(doc["map"])
        if not me or not match or not cs:
            continue
        tiers = {p["puuid"]: p.get("tier") or {} for p in match.get("players") or []}
        team = {p: i["team"] for p, i in doc["players"].items()}
        buy_end = [r["buy_end"] for r in doc["rounds"]]
        kills = [
            (buy_end[k["round"]] + (k.get("time_in_round_in_ms") or 0), k["killer"]["puuid"], k["victim"]["puuid"])
            for k in match.get("kills") or []
            if k["round"] < len(buy_end)
        ]
        shot_hits: dict[str, list[Json]] = defaultdict(list)
        for hit in doc.get("damage") or []:
            if hit.get("shot") is not None:
                shot_hits[hit["victim"]].append(hit)
        where = lambda r: meta.nearest(cs, {"x": r[1], "y": r[2]})  # noqa: E731
        name = lambda p: doc["players"][p]["agent"]  # noqa: E731
        for f in doc["flashes"]:
            caster = f["puuid"]
            tier = tiers.get(caster, {})
            own = caster in mine
            if caster not in team or f.get("tir") is None or (not own and (tier.get("id") or 0) < PLATINUM_TIER):
                continue
            agent = name(caster)
            c = by_agent[agent] if own else Counter()
            c["thrown"] += 1
            hits = [h for h in f["hits"] if h["seconds"] >= MIN_BLIND_S]
            enemies = [h for h in hits if team.get(h["puuid"]) not in (team[caster], None)]
            friends = [h for h in hits if team.get(h["puuid"]) == team[caster] and h["puuid"] != caster]
            tracks = doc["tracks"]
            launch = sample_at(tracks.get(caster, []), f["t"])
            pop = f.get("pop")
            at = pop[0] if pop else (min(h["t"] for h in hits) if hits else None)
            pos = {p: sample_at(rows, at) for p, rows in tracks.items()} if at is not None else {}
            ours = [r for p, r in pos.items() if r and team.get(p) == team[caster]]
            moment = {
                "match_id": doc["match_id"],
                "map": doc["map"],
                "round": f["round"] + 1,
                "t": round(f["tir"] / 1000, 2),
                "clock": max(0.0, 100 - f["tir"] / 1000),
                "from": where(launch) if launch else None,
                "pop": where(pop) if pop else None,
                "agent": agent,
                "caster": caster,
                "rank": (tier.get("name") or "Platinum+") if not own else None,
                "self_blind": next((h["seconds"] for h in hits if h["puuid"] == caster), None),
                "enemies": [],
                "teammates": [],
            }
            if enemies:
                c["hit_enemy"] += 1
                blind_s[agent].append(max(h["seconds"] for h in enemies))
                converted = blind_followup(enemies, kills, team, caster)
                c["converted"] += converted
                moment["converted"] = converted
                followup = {
                    (hit["shot"], hit["victim"]): hit
                    for blind in enemies
                    for hit in shot_hits[blind["puuid"]]
                    if team.get(hit["puuid"]) == team[caster]
                    and blind["t"] <= hit["t"] < blind["t"] + blind["seconds"] * 1000
                }
                if followup:
                    moment["shot_followup"] = {
                        "shooters": sorted({name(hit["puuid"]) for hit in followup.values()}),
                        "damage": sum(hit["damage"] for hit in followup.values()),
                    }
                moment["has_damage_data"] = "damage" in doc
                dists = []
                for h in enemies:
                    r = pos.get(h["puuid"])
                    d = min((math.dist(rr[1:3], r[1:3]) / 100 for rr in ours), default=None) if r else None
                    if d is not None:
                        dists.append(d)
                    moment["enemies"].append({"agent": name(h["puuid"]), "at": where(r) if r else None, "seconds": h["seconds"], "closest_m": None if d is None else round(d)})
                if dists:
                    closest[agent].append(min(dists))
                    c["enemy_with_pos"] += 1
                    c["someone_close"] += min(dists) <= SWING_M
                    moment["closest_m"] = round(min(dists))
            if friends:
                c["hit_mate"] += 1
                for h in friends:
                    r = pos.get(h["puuid"])
                    caster_pos = pos.get(caster)
                    d = math.dist(r[1:3], caster_pos[1:3]) / 100 if r and caster_pos else None
                    c["mate_far"] += d is not None and d > 5
                    moment["teammates"].append({"agent": name(h["puuid"]), "at": where(r) if r else None, "seconds": h["seconds"], "from_you_m": None if d is None else round(d)})
            (casts if own else examples).append(moment)
            if own and ((enemies and not moment.get("converted") and moment.get("closest_m", 0) > SWING_M) or friends):
                moment["score"] = sum(e["seconds"] for e in moment["enemies"]) + sum(t["seconds"] for t in moment["teammates"])
                moments.append(moment)
    agents = {}
    for agent, c in by_agent.items():
        agents[agent] = {
            **c,
            "median_blind_s": round(statistics.median(blind_s[agent]), 2) if blind_s[agent] else None,
            "median_closest_m": round(statistics.median(closest[agent])) if closest[agent] else None,
        }
    moments.sort(key=lambda m: -m["score"])
    key = lambda m: ((matches[m["match_id"]].get("metadata") or {}).get("started_at") or "", m["round"], m["t"])  # noqa: E731
    casts.sort(key=key, reverse=True)
    examples.sort(key=lambda m: (bool(m.get("converted")), *key(m)), reverse=True)
    return {"agents": agents, "moments": moments[:8], "casts": casts, "examples": examples}


def agent_rows(matches: list[Json], mine: set[str], baseline: Json, rank: str | None, kayo: Json | None = None) -> Json:
    """You on each agent you played vs players on that agent in lobbies of your rank."""
    ctxs = contexts(matches, mine)
    by_agent: dict[str, Counter[str]] = defaultdict(Counter)
    first_fight: dict[str, list[float]] = defaultdict(list)
    game_counts: dict[str, list[Counter[str]]] = defaultdict(list)
    game_times: dict[str, list[float]] = defaultdict(list)
    for ctx in ctxs:
        if not is_competitive(ctx.match) or len(ctx.match.get("rounds") or []) <= 12:  # Swiftplay and non-ranked aren't comparable
            continue
        agent = ctx.me["agent"]["name"]
        counts = meta.counts(ctx)
        game_counts[agent].append(counts)
        by_agent[agent].update(counts)
        attack = meta.timings(ctx).get("first_fight_attack", [])
        first_fight[agent] += attack
        if attack:
            game_times[agent].append(statistics.median(attack))
    out = {}
    for agent, c in by_agent.items():
        group, used = None, None
        for r in ([rank] if rank else []) + ["*"]:
            group = meta.group(baseline, f"agent:{agent}", "*", r)
            if group:
                used = r
                break
        everyone = meta.group(baseline, f"agent:{agent}", "*", "*")
        rows = []
        for m in meta.METRICS:
            if not c[m.den]:
                continue
            # Some metrics need a big per-player sample (headshot: 150 hits), so a rank group can
            # lack them; fall back to the agent across all ranks and say so.
            g = (group or {}).get("metrics", {}).get(m.key)
            scope = used
            if g is None and everyone:
                g, scope = everyone["metrics"].get(m.key), "*"
            rates = [c[m.num] / c[m.den] for c in game_counts[agent] if c[m.den]]
            peers = g and g["q"][10]
            rows.append({"key": m.key, "label": m.label, "you": round(c[m.num] / c[m.den], 3), "sample": [c[m.num], c[m.den]],
                         "peers": peers, "peer_scope": "all ranks" if scope == "*" else scope,
                         "higher_is_better": m.higher_is_better, "lobby_relative": m.lobby_relative,
                         "evidence": evidence.against(rates, peers) if peers is not None else None})
            if agent == "KAY/O" and kayo:
                for row in kayo["rows"]:
                    if row["key"] == m.key:
                        row["evidence"] = {r: evidence.against(rates, val) for r, val in row["values"].items() if val is not None}
        peer_ff = ((group or {}).get("timing", {}).get("first_fight_attack") or {}).get("q", [None] * 21)[10]
        if agent == "KAY/O" and kayo and game_times[agent]:
            kayo["timing_evidence"] = {r: evidence.against(game_times[agent], val)
                                       for r, val in kayo["first_fight_attack"].items() if val is not None}
        out[agent] = {"games": len(game_counts[agent]), "rounds": c["rounds"],
                      "peer_group": None if not group else f"{agent} players in {'all' if used == '*' else used} lobbies",
                      "peer_players": group and group["players"], "rows": rows,
                      "first_fight_attack": {"you": round(statistics.median(first_fight[agent]), 1) if first_fight[agent] else None, "peers": peer_ff}}
    return out


def trade_report(matches: list[Json], mine: set[str], baseline: Json, rank: str | None, callouts: meta.Callouts) -> Json | None:
    """Every time a teammate died within 15 m of you in a ranked game, what followed, one row per game
    (oldest first, so the rows read as a trend), against players in lobbies of your rank and in
    Immortal lobbies; plus the rounds most worth watching: nobody traded and the round was lost."""
    games, chances = [], []
    for ctx in contexts(matches, mine):
        m = ctx.match
        if not is_competitive(m) or len(m.get("rounds") or []) <= 12:  # Swiftplay and non-ranked aren't comparable
            continue
        md = m["metadata"]
        players = {p["puuid"]: p for p in m["players"]}
        winners = {r["id"]: r.get("winning_team") for r in m["rounds"]}
        cs = callouts.get(md["map"]["name"])
        rows = meta.trade_chances(ctx)
        games.append({"match_id": md["match_id"], "map": md["map"]["name"], "date": (md.get("started_at") or "")[:10],
                      "started_at": md.get("started_at") or "", "agent": ctx.me["agent"]["name"], "kinds": [r["kind"] for r in rows]})
        for r in rows:
            chances.append({**r, "match_id": md["match_id"], "map": md["map"]["name"], "date": (md.get("started_at") or "")[:10],
                            "started_at": md.get("started_at") or "",
                            "won": winners.get(r["round"]) == ctx.me["team_id"],
                            "mate_agent": players.get(r["mate"], {}).get("agent", {}).get("name"),
                            "killer_agent": players.get(r["killer"], {}).get("agent", {}).get("name"),
                            "mate_callout": meta.nearest(cs, r["mate_at"]) if cs else None,
                            "me_callout": meta.nearest(cs, r["me_at"]) if cs else None})
    if not chances:
        return None
    games.sort(key=lambda g: g["started_at"])
    you = {k: sum(c["kind"] == k for c in chances) for k in meta.TRADE_KINDS}
    won = {k: sum(c["won"] for c in chances if c["kind"] == k) for k in meta.TRADE_KINDS}

    def peers(r: str | None) -> Json | None:
        g = meta.group(baseline, "all", "*", r) if r else None
        summary = g and g.get("trades")
        if not summary:
            return None
        # Test per-game trade shares so multiple chances in one round or game aren't treated as independent trials.
        per_game = {k: [sum(kind == k for kind in game["kinds"]) / len(game["kinds"])
                        for game in games if game["kinds"]] for k in meta.TRADE_KINDS}
        return {**summary, "evidence": {k: evidence.against(per_game[k], summary["share"][k])
                                        for k in meta.TRADE_KINDS}}

    peer, top = peers(rank), peers("Immortal")
    habit_evidence = None
    if peer and (traded := peer["won"]["you"]) is not None and (untraded := peer["won"]["none"]) is not None:
        habit_evidence = evidence.rate_gap(traded, round(peer["n"] * peer["share"]["you"]),
                                           untraded, round(peer["n"] * peer["share"]["none"]),
                                           "Counting each trade chance separately")

    # One round per game, newest games first, the closest you were in that game: the easiest trade to see.
    # Rounds where the killer was within PEEK_M of you come first; a 48 m Operator shot isn't a trade you could take.
    reachable = lambda c: c["killer_d"] is not None and c["killer_d"] <= PEEK_M  # noqa: E731
    watch = []
    for c in sorted((c for c in chances if c["kind"] == "none" and not c["won"]), key=lambda c: (reachable(c), c["started_at"], -c["d"]), reverse=True):
        if all(w["match_id"] != c["match_id"] for w in watch):
            watch.append(c)
    watch = watch[:3]
    return {
        "near_m": NEAR_M, "chances": len(chances), "you": you, "won": won,
        "games": [{k: g[k] for k in ("match_id", "map", "date", "agent", "kinds")} for g in games],
        "peers": peer, "peer_rank": rank if peer else None, "top": top, "habit_evidence": habit_evidence,
        "examples": [{"match_id": c["match_id"], "map": c["map"], "date": c["date"], "round": c["round"] + 1,
                      "clock": max(0.0, 100 - c["t_ms"] / 1000), "t": round(c["t_ms"] / 1000, 1), "d": round(c["d"]), "mate_agent": c["mate_agent"],
                      "killer_agent": c["killer_agent"], "mate_at": c["mate_callout"], "me_at": c["me_callout"]} for c in watch],
    }


def kayo_by_rank(baseline: Json) -> Json:
    """How KAY/O players' habits change across ranks (median per rank)."""
    keys = ["in_first_fight", "near_entry", "traded_death", "trade_rate", "kills_per_round"]
    ranks = [r for r in meta.RANKS if meta.group(baseline, "kayo", "*", r)]
    rows = []
    for key in keys:
        m = meta.BY_KEY[key]
        rows.append({"key": key, "label": m.label, "per_round": key == "kills_per_round",
                     "values": {r: (meta.group(baseline, "kayo", "*", r)["metrics"].get(key) or {}).get("q", [None] * 21)[10] for r in ranks}})
    timing = {r: (meta.group(baseline, "kayo", "*", r)["timing"].get("first_fight_attack") or {}).get("q", [None] * 21)[10] for r in ranks}
    return {"ranks": ranks, "rows": rows, "first_fight_attack": timing,
            "games": {r: meta.group(baseline, "kayo", "*", r)["matches"] for r in ranks}}


EARLY_MS = 20_000  # a fight this soon after barriers drop is part of how a player opens rounds
MIN_SPOT = 3  # kills or deaths at one callout before it counts as a habit


def _median(xs: list[float]) -> float | None:
    return round(statistics.median(xs), 1) if xs else None


def _peer_timing(baseline: Json, agent: str, rank: str | None, side: str) -> float | None:
    for r in ([rank] if rank else []) + ["*"]:
        g = meta.group(baseline, f"agent:{agent}", "*", r)
        if g:
            return ((g.get("timing") or {}).get(f"first_fight_{side}") or {}).get("q", [None] * 21)[10]
    return None


def rival_report(matches: list[Json], rival: str, mine: set[str], baseline: Json, callouts: meta.Callouts,
                 my_matches: list[Json] | None = None) -> Json:
    """A rival's last ranked games: who they are, how early they fight, where they take and lose
    early fights, and the games you shared. Callouts are the nearest named spot to the kill."""
    ranked = sorted((m for m in matches if is_competitive(m) and len(m.get("rounds") or []) > 12),
                    key=lambda m: m["metadata"].get("started_at") or "")
    ctxs = contexts(ranked, {rival})
    rank = meta.your_rank(ranked)
    tiers = [c.me.get("tier") or {} for c in ctxs]
    agents: dict[str, Json] = {}
    maps: dict[str, Counter[str]] = defaultdict(Counter)
    first_blood: Counter[str] = Counter()
    rates: Counter[str] = Counter()
    spots: dict[tuple[str, str, str, str], Json] = {}
    shared = []
    for ctx in ctxs:
        m, me = ctx.match, ctx.me
        won = any(t["team_id"] == me["team_id"] and t.get("won") for t in m.get("teams") or [])
        name, mp = me["agent"]["name"], m["metadata"]["map"]["name"]
        a = agents.setdefault(name, {"agent": name, "games": 0, "wins": 0, "kills": 0, "deaths": 0, "rounds": 0, "score": 0,
                                     "attack": [], "defense": [], "c": Counter(), "samples": {}})
        s = me.get("stats") or {}
        a["games"] += 1
        a["wins"] += won
        a["kills"] += s.get("kills", 0)
        a["deaths"] += s.get("deaths", 0)
        a["score"] += s.get("score", 0)
        a["rounds"] += len(m["rounds"])
        t = meta.timings(ctx)
        a["attack"] += t.get("first_fight_attack", [])
        a["defense"] += t.get("first_fight_defense", [])
        c = meta.counts(ctx)
        first_fight = meta.BY_KEY["in_first_fight"]
        a["samples"][m["metadata"]["match_id"]] = (_median(t.get("first_fight_attack", [])),
                                                   c[first_fight.num] / c[first_fight.den] if c[first_fight.den] else None)
        a["c"].update(c)
        rates.update(c)
        maps[mp]["games"] += 1
        maps[mp]["wins"] += won
        winners = {r["id"]: r.get("winning_team") for r in m["rounds"]}
        firsts: dict[int, Json] = {}
        for k in ctx.kills:
            firsts.setdefault(k["round"], k)
        for rid, k in firsts.items():
            role = "kill" if k["killer"]["puuid"] == rival else "death" if k["victim"]["puuid"] == rival else None
            if role:
                first_blood[f"{role}_rounds"] += 1
                first_blood[f"{role}_won"] += winners.get(rid) == me["team_id"]
        for k in ctx.kills:
            t_ms = k.get("time_in_round_in_ms")
            side = ctx.side(k["round"])
            if t_ms is None or t_ms > EARLY_MS or not side or mp not in callouts:
                continue
            if k["killer"]["puuid"] == rival and k["victim"]["puuid"] in ctx.enemies:
                pl = loc(k, rival)
                if not pl:
                    continue
                key = (mp, side, "kill", meta.nearest(callouts[mp], pl["location"]))
            elif k["victim"]["puuid"] == rival:
                key = (mp, side, "death", meta.nearest(callouts[mp], k["location"]))
            else:
                continue
            sp = spots.setdefault(key, {"map": mp, "side": side, "kind": key[2], "at": key[3], "times": [], "games": set(), "from": Counter()})
            sp["times"].append(t_ms / 1000)
            sp["games"].add(m["metadata"]["match_id"])
            other = loc(k, k["victim"]["puuid"] if key[2] == "kill" else k["killer"]["puuid"])
            if key[2] == "kill":
                sp["from"][meta.nearest(callouts[mp], k["location"])] += 1
            elif other:
                sp["from"][meta.nearest(callouts[mp], other["location"])] += 1
        you = next((p for p in m["players"] if p["puuid"] in mine), None)
        if you:
            duels = [k for k in ctx.kills if {k["killer"]["puuid"], k["victim"]["puuid"]} == {rival, you["puuid"]}]
            shared.append({"match_id": m["metadata"]["match_id"], "map": mp, "started_at": m["metadata"].get("started_at"),
                           "teammates": you["team_id"] == me["team_id"],
                           "you_won": any(t["team_id"] == you["team_id"] and t.get("won") for t in m.get("teams") or []),
                           "you": {"agent": you["agent"]["name"], "k": you["stats"]["kills"], "d": you["stats"]["deaths"]},
                           "them": {"agent": name, "k": s.get("kills", 0), "d": s.get("deaths", 0)},
                           "they_killed_you": sum(k["killer"]["puuid"] == rival for k in duels),
                           "you_killed_them": sum(k["killer"]["puuid"] == you["puuid"] for k in duels)})

    def rate(c: Counter[str], key: str) -> float | None:
        mt = meta.BY_KEY[key]
        return round(c[mt.num] / c[mt.den], 3) if c[mt.den] else None

    def peer(agent: str, key: str) -> float | None:
        g = meta.group(baseline, f"agent:{agent}", "*", rank) if rank else None
        return ((g or {}).get("metrics", {}).get(key) or {}).get("q", [None] * 21)[10]

    agent_rows = []
    for a in sorted(agents.values(), key=lambda a: (-a["games"], a["agent"])):
        attack_peer = _peer_timing(baseline, a["agent"], rank, "attack")
        opening_peer = peer(a["agent"], "in_first_fight")
        agent_rows.append({
            "agent": a["agent"], "games": a["games"], "wins": a["wins"],
            "kd": round(a["kills"] / max(a["deaths"], 1), 2), "acs": round(a["score"] / max(a["rounds"], 1)),
            "attack_s": _median(a["attack"]), "peer_attack_s": attack_peer,
            "defense_s": _median(a["defense"]), "peer_defense_s": _peer_timing(baseline, a["agent"], rank, "defense"),
            "in_first_fight": rate(a["c"], "in_first_fight"), "peer_in_first_fight": opening_peer,
            "evidence": {"attack": evidence.against((s[0] for s in a["samples"].values() if s[0] is not None), attack_peer),
                         "opening": evidence.against((s[1] for s in a["samples"].values() if s[1] is not None), opening_peer)},
        })
    target = next((a for a in agent_rows if a["attack_s"] is not None and a["peer_attack_s"] is not None and a["games"] >= 3), None)
    compare_you = {}
    if target and my_matches:
        own = [ctx for ctx in contexts(my_matches, mine) if len(ctx.match.get("rounds") or []) > 12]
        main = Counter(ctx.me["agent"]["name"] for ctx in own).most_common(1)
        mine_ids = {ctx.match["metadata"]["match_id"] for ctx in own}
        rival_ids = {m["metadata"]["match_id"] for m in ranked}
        their_samples = [s for mid, s in agents[target["agent"]]["samples"].items() if mid not in mine_ids]
        my_attack, my_opening = [], []
        for ctx in own:
            if ctx.me["agent"]["name"] != main[0][0] or ctx.match["metadata"]["match_id"] in rival_ids:
                continue
            if attack := meta.timings(ctx).get("first_fight_attack"):
                my_attack.append(statistics.median(attack))
            c = meta.counts(ctx)
            m = meta.BY_KEY["in_first_fight"]
            if c[m.den]:
                my_opening.append(c[m.num] / c[m.den])
        compare_you = {
            "attack": evidence.rank_sum(my_attack, [s[0] for s in their_samples if s[0] is not None]),
            "opening": evidence.rank_sum(my_opening, [s[1] for s in their_samples if s[1] is not None]),
        }
    blood_evidence = (evidence.label(evidence.fisher(first_blood["kill_won"], first_blood["kill_rounds"],
                                                    first_blood["death_won"], first_blood["death_rounds"]),
                                     first_blood["kill_rounds"] + first_blood["death_rounds"],
                                     test="Counting each round separately")
                      if first_blood["kill_rounds"] and first_blood["death_rounds"] else None)
    habit = [
        {"map": sp["map"], "side": sp["side"], "kind": sp["kind"], "at": sp["at"], "count": len(sp["times"]),
         "games": len(sp["games"]), "median_s": _median(sp["times"]), "from": sp["from"].most_common(1)[0][0] if sp["from"] else None}
        for sp in spots.values() if len(sp["times"]) >= MIN_SPOT and len(sp["games"]) >= 2
    ]
    habit.sort(key=lambda h: (-h["count"], h["median_s"] or 0))
    return {
        "rank": rank, "games": len(ctxs), "wins": sum(a["wins"] for a in agents.values()),
        "first_game": ranked[0]["metadata"].get("started_at") if ranked else None,
        "last_game": ranked[-1]["metadata"].get("started_at") if ranked else None,
        "tier_first": tiers[0].get("name") if tiers else None, "tier_now": tiers[-1].get("name") if tiers else None,
        "tier_peak": max(tiers, key=lambda t: t.get("id") or 0).get("name") if tiers else None,
        "agents": agent_rows,
        "maps": sorted(({"map": k, "games": v["games"], "wins": v["wins"]} for k, v in maps.items()), key=lambda x: -x["games"]),
        "first_blood": {**first_blood, **({"evidence": blood_evidence} if blood_evidence else {})},
        "you_evidence": compare_you,
        "isolated_death": rate(rates, "isolated_death"), "far_at_plant": rate(rates, "far_at_plant"),
        "trade_rate": rate(rates, "trade_rate"),
        "spots": habit[:10],
        "shared": sorted(shared, key=lambda s: s["started_at"] or "", reverse=True),
    }


STAY_MS = 2000  # on the site this long (or die there) before stepping on counts as going in
FLASH_LEAD_MS = 3000  # a teammate's flash popping this soon before you step on was part of your entry
FLASH_LATE_MS = 500  # or just after: a pop as you swing still covers the swing
DIED_MS = 5000  # dying this soon after stepping on counts as dying on the entry
TOGETHER_S = 3  # the trade window: a teammate on site within 3 s of you can still trade you


def on_site(cs: list[tuple[str, float, float]], row: list[float]) -> str | None:
    """"A" when the nearest named callout is "A Site"; approaches like "A Main" don't count."""
    name = meta.nearest(cs, {"x": row[1], "y": row[2]})
    head, _, rest = name.partition(" ")
    return head if rest == "Site" else None


def stepped_on(rows: list[list[float]], cs: list[tuple[str, float, float]], start: float, end: float) -> tuple[float, str] | None:
    """The first time a player reaches a site and stays STAY_MS, or is still there when the track ends (death)."""
    live = [r for r in rows if start <= r[0] <= end]
    for i, r in enumerate(live):
        site = on_site(cs, r)
        if site and all(on_site(cs, x) == site for x in live[i:] if x[0] <= r[0] + STAY_MS):
            return r[0], site
    return None


def site_entries(docs: list[Json], mine: set[str], matches: dict[str, Json], callouts: meta.Callouts) -> Json | None:
    """Each attack round where you stepped onto a site before the plant: were you first, how long until
    the next teammate stepped on, how close the nearest teammate was, and whether a teammate's flash
    popped just before. Sites are the map's own "A Site" callouts, so nothing is marked by hand."""
    rows_out = []
    for doc in docs:
        me = next((p for p in doc["players"] if p in mine), None)
        match = matches.get(doc["match_id"])
        cs = callouts.get(doc["map"])
        if not me or not match or not cs:
            continue
        team = {p: i["team"] for p, i in doc["players"].items()}
        attackers = attackers_by_round(match)
        plants = {r["id"]: r["plant"]["round_time_in_ms"] for r in match.get("rounds") or [] if r.get("plant")}
        won = {r["id"]: r.get("winning_team") == team[me] for r in match.get("rounds") or []}
        name = lambda p: doc["players"][p]["agent"]  # noqa: E731
        for rid, rnd in enumerate(doc["rounds"]):
            if attackers.get(rid) != team[me]:
                continue
            t0 = rnd["buy_end"]
            end = doc["rounds"][rid + 1]["start"] if rid + 1 < len(doc["rounds"]) else t0 + 145_000
            if rid in plants:
                end = min(end, t0 + plants[rid])
            kills = sorted((t0 + (k.get("time_in_round_in_ms") or 0), k["killer"]["puuid"], k["victim"]["puuid"])
                           for k in match.get("kills") or [] if k["round"] == rid)
            died = {v: t for t, _, v in reversed(kills)}
            entries = {}
            for p, rows in doc["tracks"].items():
                if team.get(p) == team[me]:
                    e = stepped_on(rows, cs, t0, min(end, died.get(p, end)))
                    if e:
                        entries[p] = e
            if me not in entries:
                continue
            t, site = entries[me]
            same = sorted((et, p) for p, (et, s) in entries.items() if s == site and p != me)
            before = [(et, p) for et, p in same if et < t]
            after = [(et, p) for et, p in same if et >= t]
            pos = {p: sample_at(rows, t) for p, rows in doc["tracks"].items() if team.get(p) == team[me] and p != me and died.get(p, end + 1) > t}
            mine_row = sample_at(doc["tracks"][me], t)
            near = min(((math.dist(r[1:3], mine_row[1:3]) / 100, p) for p, r in pos.items() if r), default=None) if mine_row else None
            flash = None
            for f in doc["flashes"]:
                pop = (f.get("pop") or [None])[0] or min((h["t"] for h in f["hits"]), default=None)
                if team.get(f["puuid"]) == team[me] and f["round"] == rid and pop and t - FLASH_LEAD_MS <= pop <= t + FLASH_LATE_MS:
                    enemies = sum(1 for h in f["hits"] if h["seconds"] >= MIN_BLIND_S and team.get(h["puuid"]) not in (team[me], None))
                    flash = {"by": "you" if f["puuid"] == me else name(f["puuid"]), "lead_s": round((t - pop) / 1000, 1), "enemies": enemies}
            my_death = died.get(me)
            dead = my_death is not None and my_death - t <= DIED_MS
            killer = next((k for tt, k, v in kills if v == me), None)
            traded = dead and any(v == killer and my_death < tt <= my_death + DIED_MS for tt, _, v in kills)
            gap = (after[0][0] - t) / 1000 if not before and after else (t - before[0][0]) / 1000 if before else None
            kind = ("first" if not before else "behind") + ("_close" if gap is not None and gap <= TOGETHER_S else "_far")
            rows_out.append({
                "kind": kind, "agent": doc["players"][me]["agent"],
                "match_id": doc["match_id"], "map": doc["map"], "started_at": doc.get("started_at") or "",
                "round": rid + 1, "site": site, "entry_ms": t,
                "t": round((t - t0) / 1000, 1), "clock": max(0.0, round(100 - (t - t0) / 1000, 1)),
                "order": len(before) + 1, "of": len(same) + 1,
                "first_by_s": round((t - before[0][0]) / 1000, 1) if before else None, "first_agent": name(before[0][1]) if before else None,
                "next_s": round((after[0][0] - t) / 1000, 1) if after else None, "next_agent": name(after[0][1]) if after else None,
                "nearest_m": round(near[0]) if near else None, "nearest_agent": name(near[1]) if near else None,
                "flash": flash, "died": dead, "traded": bool(traded), "won": won.get(rid, False),
            })
    if not rows_out:
        return None
    rows_out.sort(key=lambda r: (r["started_at"], r["round"]), reverse=True)
    first = [r for r in rows_out if r["order"] == 1]
    return {
        "entries": len(rows_out), "first": len(first), "together_s": TOGETHER_S,
        "kinds": {k: sum(r["kind"] == k for r in rows_out) for k in ("first_close", "first_far", "behind_close", "behind_far")},
        "median_behind_s": _median([r["first_by_s"] for r in rows_out if r["first_by_s"] is not None]),
        "median_next_s": _median([r["next_s"] for r in first if r["next_s"] is not None]), "flashed": sum(1 for r in rows_out if r["flash"]),
        "died": sum(1 for r in rows_out if r["died"]), "died_first": sum(1 for r in first if r["died"]),
        "stay_s": STAY_MS / 1000, "flash_lead_s": FLASH_LEAD_MS / 1000, "died_s": DIED_MS / 1000,
        "rows": rows_out,
    }


TRADE_WHAT = {"you": "you traded it", "team": "another teammate traded it", "died": "you died too", "none": "nobody traded it"}


def _mmss(seconds: float) -> str:
    s = max(0, int(seconds))
    return f"{s // 60}:{s % 60:02d}"


def match_facts(match: Json, docs: list[Json], mine: set[str], callouts: meta.Callouts) -> dict[int, list[str]]:
    ctxs = contexts([match], mine)
    if not ctxs:
        return {}
    ctx = ctxs[0]
    md = match["metadata"]
    cs = callouts.get(md["map"]["name"])
    agent = {p["puuid"]: p.get("agent", {}).get("name") or "a player" for p in match.get("players", [])}
    out: dict[int, list[str]] = {}
    for c in meta.trade_chances(ctx):
        at = meta.nearest(cs, c["mate_at"]) if cs else None
        out.setdefault(c["round"] + 1, []).append(
            f"{_mmss(c['t_ms'] / 1000)} your {agent.get(c['mate'], 'teammate')} died {c['d']:.0f} m from you"
            f"{f' at {at}' if at else ''} to {agent.get(c['killer'], 'an enemy')}; {TRADE_WHAT[c['kind']]} within {TRADE_MS / 1000:g} s.")
    docs = [d for d in docs if d.get("match_id") == md["match_id"]]
    entries = site_entries(docs, mine, {md["match_id"]: match}, callouts) if docs else None
    for r in (entries or {}).get("rows", []):
        lead = (f", {r['first_by_s']:g} s after {r['first_agent']}" if r["first_by_s"] is not None
                else f", first in; {r['next_agent']} followed {r['next_s']:g} s later" if r["next_s"] is not None else ", alone")
        near = f"; nearest teammate {r['nearest_agent']} {r['nearest_m']} m away" if r["nearest_m"] is not None else ""
        fl = r["flash"]
        flash = (f"; {fl['by']} flashed {fl['lead_s']:g} s before, blinding {fl['enemies']} enem{'y' if fl['enemies'] == 1 else 'ies'}"
                 if fl else "; no teammate flash in the 3 s before")
        died = ("; you died within 5 s" + (" and were traded" if r["traded"] else ", not traded")) if r["died"] else ""
        out.setdefault(r["round"], []).append(
            f"{_mmss(r['t'])} you stepped onto {r['site']} Site, {r['order']} of {r['of']} attackers{lead}{near}{flash}{died}.")
    return out
