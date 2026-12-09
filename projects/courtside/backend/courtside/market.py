"""Read-only, schedule-aware swap scenarios. Not a transaction executor."""
from collections import Counter
from datetime import datetime, timezone

from .decision_policy import league_format
from .forecast_model import scoring_date, season_mean, availability, play_probability, return_plan, SOURCE
from espn.lineup import STARTING_SLOT_IDS, _match_scheduled, _starting_instances, lineup_slot_counts

VERSION = "schedule-swap-v1"


def player_card(entry, season, injuries=None):
    """injuries: as-of injury-feed reports by player id; None keeps the default rule."""
    p = entry["player"] if "player" in entry else entry["playerPoolEntry"]["player"]
    projection = season_mean(p, season)
    pool = entry.get("playerPoolEntry", entry)
    card = {"id": p["id"], "name": p["fullName"], "team": p.get("proTeamId"),
            "position": p.get("defaultPositionId"), "eligible": p.get("eligibleSlots", []),
            "injury": p.get("injuryStatus", "UNKNOWN"), "projection": projection,
            "droppable": p.get("droppable") is True, "slot": entry.get("lineupSlotId", 12),
            "lineup_locked": bool(pool.get("lineupLocked")), "roster_locked": bool(pool.get("rosterLocked")),
            "status": pool.get("status"), "on_team": pool.get("onTeamId"),
            "waiver_date": pool.get("waiverProcessDate")}
    if injuries and p["id"] in injuries:
        card["injury_report"] = injuries[p["id"]]
    return card


def card_plan(p, slates, as_of):
    """Shared return plan from the card's as-of report and its known schedule.

    season_dates (the team's cached full NBA schedule, set by the capture) lets a
    passed returnDate find its actual first game back; otherwise slates only.
    """
    if not p.get("injury_report"):
        return None
    dates = [s["date"] for s in slates if (s.get("games") or {}).get(p["team"])
             and s["games"][p["team"]].get("state") not in {"post", "final"}]
    return return_plan(p["injury"], p["injury_report"], as_of, dates + list(p.get("season_dates") or ()),
                       full_schedule=bool(p.get("season_dates")))


def availability_labels(players, slates, as_of):
    """availability_source per card for display and evidence; one label per capture date."""
    for p in players:
        plan = card_plan(p, slates, as_of)
        p["availability_source"] = plan["availability_source"] if plan else "default"
        if plan:
            p["availability_plan"] = plan
    return players


def scheduled_day(players, slates, counts, now, index, *, shrink=1.0, as_of=None):
    """Unlocked future production and remaining legal slots, shared with shadow depth."""
    as_of = as_of or scoring_date(now)
    slate = slates[index]
    # A confirmed next-day swap's incoming card holds its spot from `rostered_from`; the player it
    # replaces holds it before then, so his games today still count (docs/roster-swap.md).
    players = [p.get('replaces') if p.get('rostered_from') and slate['date'] < p['rostered_from'] else p
               for p in players]
    players = [p for p in players if p]
    next_games = {p['id']: next((s['date'] for s in slates if p['team'] in s['games']), None) for p in players}
    slots = _starting_instances(counts)
    available = []
    for p in players:
        game = slate["games"].get(p["team"])
        locked = index == 0 and (p["lineup_locked"] or bool(game and
                 (game["state"] != "pre" or datetime.fromisoformat(game["start"].replace("Z", "+00:00")) <= now)))
        if locked:
            if p["slot"] in slots:
                slots.remove(p["slot"])
            continue  # Locked production is identical in both scenarios, not future upside.
        if not game or game["state"] != "pre" or p["projection"] is None:
            continue
        if p["slot"] == 13:
            continue
        if slate["date"] < (p.get("no_timeline_until") or ""):
            continue  # Owner no-timeline override (roster_policy.no_timeline_cards): unknown return, no games.
        chance = availability(p['injury'], slate['date'], as_of, next_game=next_games[p['id']] == slate['date'],
                              plan=card_plan(p, slates, as_of))
        probability = chance['p_play']
        if probability == 0:
            continue
        # Optional per-date rest discounts never alter the card's per-game hold value.
        factor = (p.get('rest_factor') or {}).get(slate['date'], 1.0)
        factor = factor if isinstance(factor, (int, float)) and 0 < factor <= 1 else 1.0
        # role-price-v1 (owner 2026-11-15): a free agent's borrowed role prices lower from the teammate's return.
        role = p.get('role_price')
        if role and slate['date'] >= role['from'] and 0 < role['factor'] <= 1:
            factor *= role['factor']
        available.append({"player_id": p["id"], "eligible_slots": p["eligible"],
                          "value": max(0, p["projection"])*shrink*probability*factor,
                          "mean": max(0, p["projection"])*shrink*factor, "p_play": probability,
                          "availability_source": chance['availability_source']})
    available.sort(key=lambda p: (-p["value"], p["player_id"]))
    return available, slots


def day_lineup(players, slates, counts, now, index, *, shrink=1.0, as_of=None):
    """One shared legal daily lineup; no additional forecast assumptions."""
    available, slots = scheduled_day(players, slates, counts, now, index,
                                    shrink=shrink, as_of=as_of)
    chosen = _match_scheduled(available, slots)
    return {"date": slates[index]["date"],
            "points": round(sum(p["value"] for p in available if p["player_id"] in chosen), 2),
            "starters": list(chosen), "credited_starts": len(chosen),
            "empty_starts": len(slots)-len(chosen),
            "benched_games": len(available)-len(chosen)}


def evaluate(players, slates, counts, now, *, shrink=1.0, as_of=None):
    days = []
    for index in range(len(slates)):
        daily = day_lineup(players, slates, counts, now, index, shrink=shrink, as_of=as_of)
        # Preserve the existing schedule-swap-v1/v2 result contract exactly.
        days.append({key: daily[key] for key in ("date", "points", "starters")})
    return {"points": round(sum(d["points"] for d in days), 2), "days": days}


def eligible_drops(roster, slates, now):
    """Transaction locks, health and owner protections apply to every search."""
    drop_pool = []
    for drop in roster:
        first_game = slates[0]["games"].get(drop["team"]) if slates else None
        if (drop.get("protected") or drop.get("patient_hold") or not drop["droppable"] or drop["roster_locked"] or
                drop["lineup_locked"] or drop["injury"] != "ACTIVE" or drop["slot"] == 13 or
                first_game and (first_game["state"] != "pre" or
                datetime.fromisoformat(first_game["start"].replace("Z", "+00:00")) <= now)):
            continue
        drop_pool.append(drop)
    return drop_pool


def eligible_add(add, owned):
    if (add.get("tier") == "drop" or add["id"] in owned or add["on_team"] != 0 or add["status"] != "FREEAGENT" or
            add["injury"] != "ACTIVE" or add["projection"] is None or add["projection"] <= 0 or
            add["roster_locked"] or not (set(add["eligible"]) & STARTING_SLOT_IDS)):
        return False
    return True


def positions_legal(players, payload):
    limits = payload.get("settings", {}).get("rosterSettings", {}).get("positionLimits", {})
    positions = Counter(p["position"] for p in players if p["slot"] != 13)
    return not any(int(cap) > 0 and positions[int(pos)] > int(cap) for pos, cap in limits.items())


def swap_scenarios(roster, pool, slates, payload, now=None, *, shrink=1.0, as_of=None):
    now = now or datetime.now(timezone.utc)
    counts = lineup_slot_counts(payload)
    baseline = evaluate(roster, slates, counts, now, shrink=shrink, as_of=as_of)
    missing = [p["name"] for p in roster if p["projection"] is None]
    result = {"version": VERSION, "baseline": baseline, "candidates": [], "missing_projections": missing,
              "pool_size": len(pool), "protected": [p["id"] for p in roster if p.get("protected")], "horizon_trap": None,
              "blocked_reason": None, "mean_source": SOURCE, "shrink": shrink,
              "ir_review": [p for p in roster if p["injury"] == "OUT" and 13 in p["eligible"] and p["slot"] != 13]
              if sum(p["slot"] == 13 for p in roster) < counts.get(13, 0) else []}
    if missing:
        return result  # Never treat an unknown roster projection as zero opportunity cost.
    if league_format(payload) != 'points':
        result['blocked_reason'] = 'Category review needed.'
        return result
    if sum(p["slot"] != 13 or p["injury"] not in {"OUT", "INJURY_RESERVE"} for p in roster) > len(_starting_instances(counts))+counts.get(12, 0):
        result["blocked_reason"] = "An IR return would exceed active roster capacity. Resolve that roster decision before an unconditional swap assessment."
        return result
    owned = {p["id"] for p in roster}
    drop_pool = eligible_drops(roster, slates, now)
    fringe = {p["id"] for p in sorted(drop_pool, key=lambda p: (p["projection"], p["id"]))[:3]}
    result["drop_pool"] = [p["name"] for p in drop_pool if p["id"] in fringe]
    unrestricted = []
    for add in pool:
        if not eligible_add(add, owned):
            continue
        options = []
        for drop in drop_pool:
            changed = [p for p in roster if p["id"] != drop["id"]] + [add]
            if not positions_legal(changed, payload):
                continue
            alternative = evaluate(changed, slates, counts, now, shrink=shrink, as_of=as_of)
            added = sum(add["id"] in d["starters"] for d in alternative["days"])
            lost = sum(drop["id"] in d["starters"] for d in baseline["days"])
            net = round(alternative["points"]-baseline["points"], 2)
            options.append({"add": add, "drop": drop, "tier": add.get("tier", "stream") if net > 0 else "hold",
                            "decision_reason": add.get("decision_reason", "Schedule value.") if net > 0 else "Keep the roster; no net gain.", "gain": net,
                            "ppg_change": round(add["projection"]-drop["projection"], 2),
                            "added_starts": added, "lost_starts": lost,
                            "displaced_points": round(sum(drop["projection"]*shrink*play_probability(
                                drop["injury"], d["date"], as_of or slates[0]["date"],
                                plan=card_plan(drop, slates, as_of or slates[0]["date"]))
                                for d in baseline["days"] if drop["id"] in d["starters"]), 2),
                            "days": [{"date": d["date"], "gain": round(d["points"]-b["points"], 2),
                                      "added": add["id"] in d["starters"], "lost": drop["id"] in b["starters"]}
                                     for b, d in zip(baseline["days"], alternative["days"])]})
        if options:
            unrestricted.append(max(options, key=lambda o: (o["gain"], o["ppg_change"])))
            practical = [o for o in options if o["drop"]["id"] in fringe]
            if practical:
                upgrades = [o for o in practical if o["gain"] > 0 and o["ppg_change"] >= 0]
                result["candidates"].append(max(upgrades or practical, key=lambda o: (o["gain"], o["ppg_change"])))
    rejected = [o for o in unrestricted if o["drop"]["id"] not in fringe and o["gain"] > 0]
    result["horizon_trap"] = max(rejected, key=lambda o: o["gain"]) if rejected else None
    result["candidates"].sort(key=lambda o: (not (o["gain"] > 0 and o["ppg_change"] >= 0),
                                          bool(o["add"].get("rest_risk")), not bool(o["add"].get("injury_opening")),
                                          -o["gain"], -o["ppg_change"], o["add"]["id"]))
    result["candidates"] = result["candidates"][:12]
    return result


def future_watch(roster, pool, slates, payload, now, matchup_through=None, *, shrink=1.0):
    """Conditional scouting only: current locks must not erase tomorrow's opportunities."""
    future = slates[1:]
    ir = [p['name'] for p in roster if p['slot'] == 13]
    # A future legal-lineup comparison, not a claim that a transaction can execute now.
    players = [dict(p, lineup_locked=False, roster_locked=False) for p in roster if p['slot'] != 13]
    available = [dict(p, lineup_locked=False, roster_locked=False) for p in pool]
    schedule_missing = not future or any(not isinstance(s.get('games'), dict) or s.get('schedule_error') for s in future)
    safe_future = [{**s, 'games': s.get('games') or {}} for s in future]
    result = swap_scenarios(players, available, safe_future, payload, now, shrink=shrink,
                            as_of=scoring_date(now))
    result.update(conditional_ir=ir, from_date=future[0]['date'] if future else None,
                  through=future[-1]['date'] if future else None, executable=False,
                  matchup_through=matchup_through)
    for candidate in result['candidates']:
        candidate['matchup_gain'] = round(sum(d['gain'] for d in candidate['days']
                                              if d['date'] <= matchup_through), 2) if matchup_through else None
    if schedule_missing:
        result['candidates'] = []
        result['blocked_reason'] = 'Future schedule unavailable; no net benefit priced.'
    counts = lineup_slot_counts(payload)
    if len(ir) >= counts.get(13, 0):
        result['ir_review'] = []
    if result['ir_review'] or len(players) < len(_starting_instances(counts)) + counts.get(12, 0):
        result['candidates'] = []
        result['blocked_reason'] = 'Review open roster capacity or eligible IR placement first; a pickup may not require dropping anyone.'
    return result
