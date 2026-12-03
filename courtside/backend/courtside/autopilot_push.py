"""ntfy pushes for finished autopilot runs, so shadow mode keeps the owner in the loop.

Autopilot runs every 15 minutes (owner, 2026-11-13: "Agreed with all"), so a run pushes only when what
it would say differs from the run before it; a verified move always pushes, and a halt or error pushes
when it starts or its reason changes.

Reads `autopilot_journal` run rows only (no ESPN reads, no model calls) and reuses out_starter's
private topic. ntfy.sh is external, so the text is built from the run's status, mode, step names and
guard names; the journal's `reason` and guard details carry gains and bars and are never forwarded.
A run whose step is still the owner's to make links ESPN's add/drop page for it (espn_links: league,
team and player ids from radar's snapshot and the account row, never cookies or values).
Nothing in autopilot's decision path imports this module; the out-starter job calls it.
"""
import json
import urllib.request
from datetime import datetime, timedelta, timezone

from . import espn_links, out_starter

SENT_KEY = "autopilot_push"
# A failed send retries on later out-starter runs until the run is this old; older runs never push,
# so the first deploy sends at most the last few runs instead of the whole journal.
MAX_AGE = timedelta(hours=12)

GUARDS = {
    "hold_list_fresh": "hold-list freshness", "one_for_one": "one-for-one",
    "positions_legal": "position limits", "drop_not_held": "hold list", "same_day_cooldown": "same-day cooldown",
    "add_free_agent": "free-agent", "not_readded": "no re-add", "not_retried": "no retry",
    "acquisitions": "acquisitions reserve", "lock_open": "roster lock", "min_gain": "minimum gain",
    "pool_x08": "80% pool", "without_pundit": "without-pundit", "fa_bias": "FA bias",
    "run_cap": "run cap", "daily_cap": "daily cap", "fraud_watch": "fraud watch",
    "not_recent_drop": "dropped-by-us-recently", "stream_healthy": "healthy-stream", "stream_starts": "two-starts",
    "espn_projection_available": "ESPN projection", "risk_budget": "keep-cost budget",
}
# Runs whose step the owner may still want to make by hand; a tap opens ESPN's add/drop page for it.
ACTIONABLE = {"shadow_swap", "skip", "free_move_shadow"}
# A skip is the owner's to make by hand only when the guard that stopped it limits unattended action, not the
# move's worth. Any other skip names the move as rejected, with no tap (owner 2026-11-22: a two-starts skip of
# Oubre for Turner read as "drop Turner").
BY_HAND = {"daily_cap", "run_cap", "acquisitions"}
# Fixed text per status; the journal's own reason may hold numbers or error detail.
OUTCOMES = {
    "hold": "no swap. Planner says hold.",
    "blocked": "no swap. Planner inputs need review.",
    "no_hold_list": "no swap. Hold list unavailable.",
    "busy": "no swap. Another run or transaction held the lock.",
    "off": "mode is off; no reads.",
    "killed": "kill switch on; nothing done.",
    "error": "run failed; nothing done. Check Courtside.",
    "halted": "autopilot is halted; nothing submitted. Check Courtside.",
    "skip": "no swap; nothing submitted.",
}


def _pair(step):
    return f"add {step['add']['name']}, drop {step['drop']['name']}"


# Verified roster changes push even when the run before said the same thing.
VERIFIED = {"swapped", "plan_swap", "free_move_ok"}


def message(run):
    """(title, text, priority) for one journal run row: decision and names only, never values."""
    started = datetime.fromisoformat(run["started_at"]).astimezone(out_starter.VIEWER)
    mode = {"shadow": "Shadow", "live": "Live"}.get(run.get("mode"), "Autopilot")
    text, priority = _decision(run)
    return "Courtside autopilot", f"{mode} {started:%-I:%M %p} ET: {text}", priority


def _decision(run):
    status, step = run.get("status"), run.get("step")
    guards = run.get("guards") or []
    failed = next((g["name"] for g in guards if not g.get("ok") and g.get("blocks", True)), None)
    priority = "high" if status in {"swapped", "halted", "error"} else "default"
    if status == "free_move_ok":
        free = run.get('free_move') or {}
        out, placeholder = free.get('out_name'), free.get('placeholder_name')
        text = (f"Free move done: {out} → IR; added {placeholder}." if free.get('phase') == 'fill'
                else f"Free move done: dropped {placeholder}; activated {out}.")
        gain = free.get('matchup_gain')
        if gain is not None:
            text += f" {gain:+.1f} this matchup."
        priority = "high"
    elif status in {"free_move_owner_call", "free_move_blocked"}:
        text = "Free move needs owner review. Check Courtside; no automatic retry."
        gain = (run.get('free_move') or {}).get('matchup_gain')
        text += f" Best legal reactivation path: {gain:+.1f} this matchup." if gain is not None else " Week effect unknown."
        priority = "high"
    elif status == "free_move_hold":
        text = "Free-move absence still active; no transaction needed."
    elif status == "free_move_shadow":
        route = run.get('free_move') or {}
        free = (route.get('steps') or [None])[0]
        text = (f"Free move needs action (execution shadow): {free['ir']['name']} → IR, add {free['add']['name']}; no drop."
                if free else "Free move needs a lineup change; execution remains shadow.")
        if free:
            import shlex
            text += f" Back {free['return_date']}: drop {free['add']['name']} to reactivate. After IR placement, preview: courtside swap --add {shlex.quote(free['add']['name'])}."
    elif status == "blocked":
        reason = (run.get('plan') or {}).get('blocked_reason')
        # Closed vocabulary: never forward arbitrary journal reasons or guard details.
        allowed = {'No adds remaining.': 'No adds remaining.',
                   'Roster capacity or IR conflict requires review.': 'Roster count or IR placement needs review.',
                   'Remaining matchup acquisition counter unverified or invalid.': 'Acquisition counter unverified.',
                   'Complete matchup calendar and schedule required (one to seven days).': 'Matchup schedule incomplete.',
                   'Roster position limits require review.': 'Roster position limits need review.'}
        text = 'Free move blocked: ' + allowed.get(reason, 'Planner inputs need review; no move submitted.')
    elif status == "shadow_swap" and step:
        text = f"would {_pair(step)}."
        if any(g["name"] == "fa_bias" and not g.get("ok") for g in guards):
            text += " Live would refuse: FA bias history thin."
    elif status in {"swapped", "plan_swap"} and step:
        text = f"added {step['add']['name']}, dropped {step['drop']['name']}. ESPN reread confirmed it."
    elif status == "skip" and run.get("would_halt"):
        text = "no swap. ESPN's preview refused it; live would halt."
    elif status == "skip" and failed:
        guard = GUARDS.get(failed, failed.replace('_', ' '))
        if failed in BY_HAND:
            considered = f" ({_pair(step)})" if step else ""
            text = f"no swap{considered}. Blocked by the {guard} guard."
        else:
            text = (f"no swap. Rejected {_pair(step)}: fails the {guard} check; don't make it by hand." if step
                    else f"no swap. Blocked by the {guard} guard.")
    elif status == "skip" and run.get("gate"):
        text = "no swap. The pre-POST gate saw a change; nothing submitted."
    else:
        text = OUTCOMES.get(status, f"no swap ({status}).")
    shop = [p["name"] for p in run.get("shop") or [] if p.get("name")]
    if shop:
        text += f" Shop before dropping: {', '.join(shop)}."
    return text, priority


def _says(run):
    """What a push for this run would say, without its time. A halt or error also compares its
    journaled reason (never sent), so a different failure pushes and a standing one does not."""
    status = run.get("status")
    return run.get("mode"), _decision(run)[0], run.get("reason") if status in {"halted", "error"} else None


def actionable(row):
    """Whether the push taps through to ESPN's add/drop page for the run's step."""
    if row.get("status") != "skip":
        return row.get("status") in ACTIONABLE
    guards = row.get("guards") or []
    failed = next((g["name"] for g in guards if not g.get("ok") and g.get("blocks", True)), None)
    return failed in BY_HAND and not row.get("would_halt") and not row.get("gate")


def latest_today(store, now):
    """Autopilot's latest finished run on today's Pacific scoring date, or None."""
    day = now.astimezone(out_starter.PACIFIC).date()
    today = [row for row, _ in runs(store, now)
             if datetime.fromisoformat(row["started_at"]).astimezone(out_starter.PACIFIC).date() == day]
    return today[-1] if today else None


# Every push that names a paid swap speaks for autopilot (owner 2026-11-22: "I don't want notifications to ever
# disagree with the auto pilot"): the swap is its latest run's step when that push would tap through to ESPN, and
# the words are that run's own push text.
def agreed_step(run):
    return run.get("step") if run and run.get("step") and run.get("status") != "free_move_shadow" and actionable(run) else None


def verdict(run):
    return "Autopilot: " + _decision(run)[0] if run else "Autopilot has not run yet today; any paid swap is its call."


def news(row, previous):
    return (row.get("status") in VERIFIED or row.get("verified") or previous is None
            or _says(row) != _says(previous))


def runs(store, now):
    """(run, the run journaled before it) for runs within MAX_AGE, oldest first. A run row is written once,
    when it finishes. Twelve hours hold at most 48 runs at the 15-minute cadence."""
    rows = store.db.execute(
        "SELECT recorded_at,payload FROM autopilot_journal WHERE kind='run' ORDER BY seq DESC LIMIT 60").fetchall()
    ordered = [(datetime.fromisoformat(at), json.loads(raw)) for at, raw in reversed(rows)]
    return [(row, ordered[i - 1][1] if i else None) for i, (at, row) in enumerate(ordered) if now - at <= MAX_AGE]


def run(store, now=None, *, opener=urllib.request.urlopen):
    """Push each recent unsent run once, oldest first; stop at a failed send so it retries next time."""
    now = now or datetime.now(timezone.utc)
    recent = runs(store, now)
    sent = set(store.get_preference(SENT_KEY, {}).get("run_ids", []))
    radar = out_starter.load(store)  # our team id for the ESPN link; ids only
    pushed, result = [], "none"
    for row, previous in recent:
        if row["run_id"] in sent or row.get("plan_push_suppressed"):
            continue
        if not news(row, previous):
            continue  # Says what the run before it said; the journal decides this the same way every time.
        title, text, priority = message(row)
        step = row.get("step") or (((row.get("free_move") or {}).get("steps") or [None])[0])
        url = espn_links.step_url(store, radar, step) if actionable(row) else None
        if not out_starter.push(title, text, priority=priority, espn_url=url, opener=opener):
            result = "failed"
            break
        sent.add(row["run_id"])
        pushed.append(row["run_id"])
        result = "sent"
        # Checkpoint each accepted push so a crash later in the batch cannot resend it.
        # Keep only ids still inside the window; older runs are never read again.
        keep = [r["run_id"] for r, _ in recent if r["run_id"] in sent]
        store.set_preference(SENT_KEY, {"run_ids": keep, "sent_at": now.isoformat()})
    return {"checked_at": now.isoformat(), "pushed": pushed, "push": result}
