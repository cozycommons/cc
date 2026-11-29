"""Read-time story for watchdog alerts on the Home Attention card.

The watchdog clears recovered failures on its next check. Between checks this
module marks a saved alert resolved for display after a verified recovery. It
is imported by server.py alone and never feeds notifications or autopilot.
"""
import json
from datetime import datetime, timezone

from .watchdog import BAD_STATUSES, PACIFIC, deadline, timestamp

RUN_ALERTS = ("auto-lineup", "lineup-apply")
# Outcomes that leave the lineup right: applied, nothing to move, or already within
# a point of optimal. Other skips (unknown start, lock) and conflicts fix nothing.
FIXED = {"ok", "noop", "skipped_no_gain"}


def _target(run):
    return run.get("date") or ((run.get("plan") or {}).get("requested") or {}).get("date")


def _failed(run):
    return run.get("status") in BAD_STATUSES or bool(run.get("error"))


def resolved_at(store, now=None):
    """ISO time of the success that resolved today's failed live runs, else None.

    Every failed live run since Pacific midnight needs a later live run with a
    FIXED outcome for the same account and target date; a failed apply for another day
    is not fixed by today's success."""
    now = (now or datetime.now(timezone.utc)).astimezone(PACIFIC)
    midnight = deadline(now.date(), "00:00")
    rows = store.db.execute("SELECT payload FROM runs WHERE json_extract(payload,'$.mode')='live' "
                            "AND julianday(json_extract(payload,'$.created_at')) >= julianday(?) ORDER BY seq",
                            (midnight.isoformat(),))
    runs = [json.loads(row[0]) for row in rows]
    runs = [r for r in runs if timestamp(r.get("created_at")) and timestamp(r["created_at"]) <= now]
    failures = [r for r in runs if _failed(r)]
    if not failures:
        return None
    fixes = []
    for failure in failures:
        key = (failure.get("account_id"), _target(failure))
        later = [r for r in runs if (r.get("account_id"), _target(r)) == key
                 and r.get("status") in FIXED and not r.get("error")
                 and timestamp(r["created_at"]) > timestamp(failure["created_at"])]
        if not later:
            return None
        fixes.append(timestamp(later[0]["created_at"]))
    return max(fixes).isoformat()


def annotate(store, alerts, now=None):
    """Alerts with ``resolved_at`` set on run-failure alerts a later success fixed.

    A missing scheduled run is not fixed by a later one, so an auto-lineup
    alert that reports one stays unresolved."""
    resolved = resolved_at(store, now)
    out = []
    for alert in alerts:
        fixed = (resolved if alert["name"] in RUN_ALERTS and "Missing live run" not in alert["message"]
                 else None)
        out.append({**alert, "resolved_at": fixed})
    return out
