"""Shared read-only roster policy and lock evidence."""
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from . import analytics_context
from .today import fetch_games

POLICY = {"protected_players": [],
          "ir_holds": [], "guarded_holds": [],
          "roster_transactions": "explicit_approval_required", "lineup_moves": "preauthorized",
          "ir": "OUT_or_INJURY_RESERVE_only"}


def get_policy(store):
    policy = store.get_preference("policy", POLICY)
    return {**policy, "ir_holds": policy.get("ir_holds", [])}


DATED = ("ir_holds", "no_timeline")


def expired(policy, today):
    """Dated entries whose `until` is before `today`; every reader already ignores them for later days."""
    return {key: [e for e in policy.get(key, []) if str(e.get("until", "")) < today.isoformat()] for key in DATED}


def prune_expired(store, today):
    """Removes expired dated entries from the stored policy. Local preference only."""
    policy = get_policy(store)
    gone = expired(policy, today)
    if any(gone.values()):
        store.set_preference("policy", {**policy, **{k: [e for e in policy.get(k, []) if e not in gone[k]]
                                                     for k in DATED}})
    return {"removed": gone, "espn_write": False}


def protected_ids(policy):
    return {p["id"] for p in policy.get("protected_players", [])}


def guarded_ids(policy):
    """Owner guarded holds: no planner or ranked pickup drops them; Moves may only warn (docs/roster-swap.md)."""
    return {p["id"] for p in policy.get("guarded_holds", [])}


def set_guarded(store, player_id, guarded):
    """Explicit local preference change; never contacts ESPN. Idempotent."""
    policy = get_policy(store)
    before = sorted(guarded_ids(policy))
    kept = [p for p in policy.get("guarded_holds", []) if p["id"] != player_id]
    updated = {**policy, "guarded_holds": kept + ([{"id": player_id}] if guarded else [])}
    if before != sorted(guarded_ids(updated)):
        store.set_preference("policy", updated)
    return {"before": before, "after": sorted(guarded_ids(updated)), "espn_write": False}


def unprotect(store, player_id):
    """Explicit local preference change; never contacts ESPN or resets policy."""
    policy = get_policy(store)
    before = sorted(protected_ids(policy))
    updated = {**policy, "protected_players": [p for p in policy.get("protected_players", [])
                                              if p["id"] != player_id]}
    if before != sorted(protected_ids(updated)):
        store.set_preference("policy", updated)
    return {"before": before, "after": sorted(protected_ids(updated)),
            "policy": updated, "espn_write": False}


def no_timeline(policy):
    """Owner no-timeline overrides by player id: {id: {id, name, until, set_at}} (docs/news-watch.md)."""
    return {p["id"]: p for p in policy.get("no_timeline", [])}


def set_no_timeline(store, player_id, name, until, now=None):
    """Owner rule, never the news watch: the planners treat this player's return as unknown before `until`.
    Local preference only; it lives in the policy store, outside autopilot's config fingerprint."""
    policy = get_policy(store)
    kept = [p for p in policy.get("no_timeline", []) if p["id"] != player_id]
    entry = {"id": player_id, "name": name, "until": until,
             "set_at": (now or datetime.now(timezone.utc)).isoformat()}
    store.set_preference("policy", {**policy, "no_timeline": kept + [entry]})
    return {"no_timeline": kept + [entry], "espn_write": False}


def clear_no_timeline(store, player_id):
    policy = get_policy(store)
    kept = [p for p in policy.get("no_timeline", []) if p["id"] != player_id]
    if len(kept) != len(policy.get("no_timeline", [])):
        store.set_preference("policy", {**policy, "no_timeline": kept})
    return {"no_timeline": kept, "espn_write": False}


def no_timeline_cards(cards, policy):
    """Planner cards with the owner's no-timeline overrides applied; others unchanged.

    The card carries `no_timeline_until`: market.scheduled_day prices none of his games before it, whatever
    ESPN's status. An injury report's return date moves to `until` when ESPN's is earlier or missing, so the
    shared return plan and the free lane's IR placeholder both run to `until`; ESPN's date stays beside it.
    forecast_model.availability() is unchanged and forecasts never see these cards."""
    rules = no_timeline(policy)
    out = []
    for card in cards:
        rule = rules.get(card.get("id"))
        if not rule:
            out.append(card)
            continue
        report = dict(card.get("injury_report") or {"status": "Out", "type": None, "date": None})
        espn = report.get("return_date")
        report.update(espn_return_date=espn, return_date=max(espn or "", rule["until"]), no_timeline=True)
        out.append({**card, "no_timeline_until": rule["until"], "injury_report": report})
    return out


def roster_lock(client, now=None):
    now = now or datetime.now(timezone.utc)
    day = now.astimezone(ZoneInfo("America/Los_Angeles")).date()
    return analytics_context.deadline(client.get_league(["mSettings"]),
                                      [{"date": day.isoformat(), "games": fetch_games(day, strict=True)}], now)

