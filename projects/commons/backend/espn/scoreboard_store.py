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

What is stored is the slate projection of the pushed payload, not
the raw response (see ``slim_scoreboard_payload``): the slate layer
reads only each event's date, season and competitor team ids,
while a raw month response runs ~5 MB of odds, broadcasts,
competitor records and other box-score metadata. Storing the
projection keeps every ingest a small, fast upsert — the raw
month upserts took ~12 s and intermittently failed with 500s
(Dec 2026) — and keeps the slate layer's reads small too. Rows
stored before the projection are full responses; the projection
keeps a subset of their shape, so old and new rows parse
identically.
"""

from __future__ import annotations

import os
import re
from datetime import datetime, timedelta, timezone

TABLE = "espn_scoreboard_payloads"

# The environment variable that enables the relay: the relay route
# (espn/routes.py) refuses pushes with a 503 while it is unset, so a
# backend missing it silently stops receiving payloads. The slate
# layer reads this through ``relay_configured`` so a missing-payload
# error can name the disabled relay as its cause instead of only
# reporting that no payload is stored (the Dec 11-12, 2026 drift:
# the token requirement shipped before the variable was set, and
# the failure surfaced a day later as a generic "slate
# unavailable").
RELAY_TOKEN_ENV = "ESPN_SCOREBOARD_RELAY_TOKEN"


def relay_configured() -> bool:
    """True when this backend accepts relay pushes (token is set)."""
    return bool(os.getenv(RELAY_TOKEN_ENV, ""))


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


def slim_scoreboard_payload(payload):
    """The slate projection of an ESPN scoreboard payload.

    Keeps exactly what espn/scoreboard.py's
    ``parse_espn_scoreboard`` reads — each event's ``date``,
    ``season`` and competitions' competitor team ids — and drops
    everything else (odds, broadcasts, records, links: the bulk of
    a month response). Non-dict events are dropped; the parser
    skips them anyway, and an event with no competitions still
    contributes its date's season type, so dict events are kept
    even when their competitions slim to none. A payload without
    an events list passes through unchanged: the relay route
    rejects those before storing, and the store stays total on its
    input.
    """
    if not isinstance(payload, dict):
        return payload
    events = payload.get("events")
    if not isinstance(events, list):
        return payload
    slim_events = []
    for event in events:
        if not isinstance(event, dict):
            continue
        slim = {}
        if "date" in event:
            slim["date"] = event["date"]
        if isinstance(event.get("season"), dict):
            slim["season"] = event["season"]
        competitions = []
        for competition in event.get("competitions") or []:
            if not isinstance(competition, dict):
                continue
            competitors = []
            for competitor in competition.get("competitors") or []:
                if not isinstance(competitor, dict):
                    continue
                entry = {}
                if competitor.get("id") is not None:
                    entry["id"] = competitor["id"]
                team = competitor.get("team")
                if isinstance(team, dict) and team.get("id") is not None:
                    entry["team"] = {"id": team["id"]}
                competitors.append(entry)
            competitions.append({"competitors": competitors})
        slim["competitions"] = competitions
        slim_events.append(slim)
    return {"events": slim_events}


def record_scoreboard_payload(
    supabase, request_key, payload, fetched_at, *, now=None
) -> dict:
    """Upsert one relayed payload; returns the stored row.

    The payload is stored as its slate projection (see
    ``slim_scoreboard_payload``). A re-push of the same key
    replaces the row (newer fetch wins); the relay pushes on a
    fixed cadence, so this is the steady state, not an error path.
    """
    moment = _parse_ts(fetched_at)
    if moment is None:
        raise ValueError("fetched_at must be an ISO-8601 timestamp")
    current = now or datetime.now(timezone.utc)
    if moment > current + MAX_FUTURE_SKEW:
        raise ValueError("fetched_at is in the future")
    row = {
        "request_key": request_key,
        "payload": slim_scoreboard_payload(payload),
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


def latest_scoreboard_payload(supabase) -> dict | None:
    """The most recently fetched stored row, or None.

    Answers "is the relay alive, and when did it last push?" for
    the slate layer's error messages. Only the key and timestamps
    are selected — the payload itself is the bulk of the row and
    nothing here needs it. None means the relay has never pushed.
    """
    res = (
        supabase.table(TABLE)
        .select("request_key, fetched_at, received_at")
        .order("fetched_at", desc=True)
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
    ``latest_fetched_at()`` is the optional diagnostic half of the
    protocol (see its docstring).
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

    def latest_fetched_at(self):
        """The newest stored payload's fetch instant, or None.

        None means the relay has never pushed a payload. The slate
        layer uses this only to name the cause in a missing-payload
        error, so it is an optional part of the store protocol:
        ``ScoreboardClient`` duck-types it and stays silent about
        the last push when a store does not provide it.
        """
        row = latest_scoreboard_payload(self._supabase)
        if row is None:
            return None
        return _parse_ts(row.get("fetched_at"))
