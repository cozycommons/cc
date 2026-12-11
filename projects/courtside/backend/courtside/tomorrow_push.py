"""Tonight, for tomorrow: one ntfy push after today's roster lock naming add-path's step for tomorrow.

Overnight is when free agents get taken (Coulibaly went at 9:59 PM on 2026-11-05), and ESPN accepts a
free-agent move after the lock, effective the next scoring period (docs/roster-swap.md, next-day
mode). This reads radar's saved snapshot only (no ESPN reads, no model calls) and reuses
out_starter's private topic. ntfy.sh is external, so the text carries names only: never the step's
gain, values or reasons. Once per scoring date. It authorizes nothing; the owner still confirms on ESPN
or runs the `--next-day` preview and `--apply` himself. No decision-path module imports it.
"""
import shlex
import urllib.request
from datetime import date, datetime, timedelta, timezone

from . import espn_links, out_starter, pending_moves

SENT_KEY = "tomorrow_push"


def tomorrow_step(radar, now, swaps=()):
    """add-path's step effective tomorrow, from a fresh capture planned after today's lock; else None.

    swaps: our journaled swap events. One paid move a night: a confirmed next-day swap already effective
    tomorrow silences the step, as does a drop that is no longer ours tomorrow (2026-11-12, Oso Ighodaro)."""
    lock = radar.get("roster_deadline") or {}
    day, as_of = radar.get("date"), out_starter._stamp(radar.get("as_of"))
    plan = radar.get("add_plan") or {}
    if not day or not as_of or now - as_of > out_starter.STALE_AFTER:
        return None
    if now.astimezone(out_starter.PACIFIC).date().isoformat() != day:
        return None  # past Pacific midnight the snapshot's "tomorrow" is today
    if lock.get("state") != "locked" or (plan.get("lock") or {}).get("state") != "locked":
        return None  # the plan was searched before the lock; its first step may still be today's
    tomorrow = (date.fromisoformat(day) + timedelta(days=1)).isoformat()
    step = next((s for s in (plan.get("plan") or {}).get("steps") or []
                 if s.get("effective_date") == tomorrow and s.get("add") and s.get("drop")), None)
    if not step:
        return None
    ours = {p.get("id") for p in radar.get("roster_review") or []}
    pool = {p.get("id") for p in radar.get("available") or []}
    if step["add"].get("id") in ours or step["add"].get("id") not in pool:
        return None  # already ours, or gone from the pool
    swapped = [m["effective_date"] for m in radar.get("pending_next_day") or []]
    swapped += [e["effective"]["date"] for e in pending_moves.confirmed(swaps)]
    gone = {m["drop"]["id"] for m in radar.get("pending_next_day") or []}
    if tomorrow in swapped or step["drop"].get("id") not in ours - gone:
        return None  # tonight's move is made, or the drop is already swapped out for tomorrow
    return {"date": tomorrow, "add": {k: step["add"].get(k) for k in ("id", "name", "status")},
            "drop": {k: step["drop"].get(k) for k in ("id", "name")}}


def command(step):
    """The preview; --apply only after the owner's yes on the exact swap."""
    return (f"courtside swap --add {shlex.quote(step['add']['name'])} "
            f"--drop {shlex.quote(step['drop']['name'])} --next-day")


def message(step):
    """(title, text): names and the deadline only."""
    weekday = date.fromisoformat(step["date"]).strftime("%A")
    return ("Courtside: tonight, for tomorrow",
            f"Tomorrow: add {step['add']['name']}, drop {step['drop']['name']}. "
            f"Do it tonight, before {weekday}'s first tip; ESPN makes it effective {weekday} "
            f"and today's roster stays. Preview: {command(step)}")


def run(store, now=None, *, opener=urllib.request.urlopen):
    """At most one push per scoring date; a failed send retries on the next out-starter run."""
    now = now or datetime.now(timezone.utc)
    radar = out_starter.load(store)
    accounts = store.db.execute("SELECT id FROM accounts").fetchall()
    step = tomorrow_step(radar, now, store.list_swaps(accounts[0][0]) if len(accounts) == 1 else ())
    if not step:
        return {"checked_at": now.isoformat(), "step": None}
    # Autopilot runs no swap tonight, so the push names tomorrow's step only when it is the owner's approved plan
    # step that autopilot itself will run (owner 2026-11-22: notifications never disagree with autopilot).
    approval = store.get_preference(f"approved_plan:{accounts[0][0]}") if len(accounts) == 1 else None
    if not any(s.get("date") == step["date"] and s.get("status") == "pending" and s.get("add_id") == step["add"]["id"]
               and s.get("drop_id") == step["drop"]["id"] for s in (approval or {}).get("steps") or ()):
        return {"checked_at": now.isoformat(), "step": None, "unapproved": True}
    if store.get_preference(SENT_KEY, {}).get("date") == radar.get("date"):
        return {"checked_at": now.isoformat(), "step": step, "push": "already_sent"}
    title, text = message(step)
    url = espn_links.step_url(store, radar, step)
    if not out_starter.push(title, text, priority="default", espn_url=url, opener=opener):
        return {"checked_at": now.isoformat(), "step": step, "push": "failed"}
    store.set_preference(SENT_KEY, {"date": radar.get("date"), "sent_at": now.isoformat(),
                                    "step": [step["add"]["id"], step["drop"]["id"]]})
    return {"checked_at": now.isoformat(), "step": step, "push": "sent"}
