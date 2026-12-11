"""Storage for relayed ESPN public-scoreboard payloads.

ESPN's edge 403s the backend's egress IP for site.api.espn.com (and
Akamai 403s cdn.nba.com from the same egress), so the public
scoreboard the lineup runner needs as its slate is fetched by a
relay running on a differently-egressed host — a Muse cron on this
project's VM — and pushed here through POST /espn/scoreboard/relay.
Rows are keyed by the ESPN ``dates`` request parameter the relay
fetched: a day (``YYYYMMDD``) or a month (``YYYYMM``, fetched with
``limit=1000``). The payloads are public schedule data, identical
for every account, so nothing here is per-account and nothing is a
secret.

``fetched_at`` is the relay's fetch instant (sent in the push body);
``received_at`` is stamped by the database on insert. The slate
layer (espn/scoreboard.py) judges freshness on ``fetched_at``, so a
``fetched_at`` in the future is refused: it would never go stale.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

TABLE = "espn_scoreboard_payloads"

# A day key (YYYYMMDD) or a month key (YYYYMM) — the two `dates`
# forms ESPN's scoreboard accepts for a bounded fetch.
_REQUEST_KEY_RE = re.compile(r"^\d{6}(\d{2})?$")

# Clock skew tolerated between the relay host and this backend.
MAX_FUTURE_SKEW = timedelta(minutes=5)


def valid_request_key(key) -> bool:
    """True when ``key`` is a well-formed scoreboard request key."""
    if not isinstance(key, str) or not _REQUEST_KEY_RE.match(key):
        return False
    if len(key) == 8:
        try:
            datetime.strptime(key, "%Y%m%d")
        except ValueError:
            return False
    else:
        month = int(key[4:6])
        if not 1 <= month <= 12:
            return False
    return True


def _parse_ts(value) -> datetime | None:
    """An aware datetime from a stored/POSTed timestamp, or None."""
    if isinstance(value, datetime):
        moment = value
    elif isinstance(value, str) and value:
        try:
            moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment


def record_scoreboard_payload(
    supabase, request_key, payload, fetched_at, *, now=None
) -> dict:
    """Upsert one relayed payload; returns the stored row.

    A re-push of the same key replaces the row (newer fetch wins);
    the relay pushes on a fixed cadence, so this is the steady state,
    not an error path.
    """
    moment = _parse_ts(fetched_at)
    if moment is None:
        raise ValueError("fetched_at must be an ISO-8601 timestamp")
    current = now or datetime.now(timezone.utc)
    if moment > current + MAX_FUTURE_SKEW:
        raise ValueError("fetched_at is in the future")
    row = {
        "request_key": request_key,
        "payload": payload,
        "fetched_at": moment.astimezone(timezone.utc).isoformat(),
    }
    res = (
        supabase.table(TABLE)
        .upsert(row, on_conflict="request_key")
        .execute()
    )
    return (res.data or [row])[0]


def get_scoreboard_payload(supabase, request_key) -> dict | None:
    """The stored row for one request key, or None."""
    res = (
        supabase.table(TABLE)
        .select("request_key, payload, fetched_at, received_at")
        .eq("request_key", request_key)
        .limit(1)
        .execute()
    )
    rows = res.data or []
    return rows[0] if rows else None


class SupabaseScoreboardStore:
    """The ScoreboardClient store protocol over Supabase.

    ``get_payload(request_key)`` returns ``(payload, fetched_at)``
    with ``fetched_at`` an aware datetime, or None when no row is
    stored. Storage errors propagate to the client, which treats
    them as "stored slate unavailable" and falls back.
    """

    def __init__(self, supabase):
        self._supabase = supabase

    def get_payload(self, request_key):
        row = get_scoreboard_payload(self._supabase, request_key)
        if row is None:
            return None
        fetched_at = _parse_ts(row.get("fetched_at"))
        payload = row.get("payload")
        if fetched_at is None or not isinstance(payload, dict):
            return None
        return payload, fetched_at
