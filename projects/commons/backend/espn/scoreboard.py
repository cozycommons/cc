"""Schedule client (no auth) — the lineup runner's slate source.

The runner's slate — which pro teams play on a date, and when they
tip off — comes, in order, from:

1. **Relayed ESPN scoreboard payloads** (when a ``store`` is
   configured). ESPN's public site API publishes the NBA schedule
   without credentials::

       GET https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=YYYYMMDD

   but ESPN's edge returns 403 Access Denied for every request from
   the backend's egress IP, so the backend cannot fetch it itself.
   A relay on a differently-egressed host fetches the day and month
   payloads and pushes them to POST /espn/scoreboard/relay; they
   are stored server-side (espn/scoreboard_store.py) and parsed
   here with ``parse_espn_scoreboard``. Event competitor ids live
   in ESPN's canonical NBA team-id space — the same space as
   fantasy ``proTeamId`` — and each event carries a season type
   (1 = preseason, 2 = regular season, 3 = postseason). A stored
   DAY payload is served only while fresh
   (``STORED_PAYLOAD_TTL_S``); the relay pushes every 6 hours, so
   the steady-state age is well inside that. Month payloads are
   the exception: a month payload lists the full month's games,
   and a scheduled game's date and tip-off are effectively
   immutable, so when no fresh day payload covers a date, the
   date's stored month payload serves it at any age — the same
   principle the season-start scan (see
   ``_stored_first_regular_season_date``) applies to its
   historical months. A stale month slate beats no slate: the
   alternative is a hard failure whenever the relay is down for
   longer than the TTL.

2. **The NBA's own schedule feed** (fallback). The NBA publishes
   its full-season schedule as one static JSON document on its
   own CDN (scheduleLeagueV2 — see ``NBA_SCHEDULE_URL``), listing
   every game under ``leagueSchedule.gameDates[].games[]`` with a
   UTC tip-off (``gameDateTimeUTC``) and teams identified by NBA
   tricode, normalized into the pro-team-id space via
   ``TRICODE_TO_TEAM_ID``. Season types come from the game id
   prefix, the NBA's own encoding: ``001`` preseason, ``002``
   regular season, ``004`` postseason. (Akamai also 403s this CDN
   from the backend's egress today, which is why the relay is
   primary; the fallback stays for any environment that can reach
   it, and for the season-start scan when the relay has not
   covered the window's months.)

The first regular-season date — the anchor for scoring period 1 —
is found from either source without the fantasy payload's help.
Games are bucketed by their tip-off's calendar date in
America/New_York, the same rule the fantasy pro-games block uses.
The fantasy payload's ``proGamesByScoringPeriod`` block is still
preferred when present (see ``espn/lineup.py``); this client is
the fallback.

Defensive like the fantasy client: one attempt per fetch (no retry
hammering), a hard timeout, and every failure mapped onto EspnError
naming the sources tried — a run that cannot get a trustworthy
slate fails loudly instead of planning from a guessed one. There
is no auth here, so nothing raises EspnAuthError.

The NBA schedule is the same for every account, so the fetched
body is shared process-wide for ``SCOREBOARD_CACHE_TTL_S`` and
identical concurrent fetches share one request. Five minutes is
well inside how fast the schedule or a tip-off time actually
changes.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from datetime import date as _date
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .errors import scrub
from .espn_client import EspnError, ReadCache, RequestCooldown, USER_AGENT
from .scoreboard_store import relay_configured

NBA_SCHEDULE_URL = (
    "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json"
)

PRESEASON = 1
REGULAR_SEASON = 2
POSTSEASON = 3

_ET = ZoneInfo("America/New_York")
_TIMEOUT_S = 30  # the full-season document runs a few MB
SCOREBOARD_CACHE_TTL_S = 300.0
_CACHE = ReadCache(max_chars=8_000_000)


def reset_cache() -> None:
    """Forget the cached schedule body (tests only)."""
    _CACHE.clear()

# ESPN pro team id -> abbreviation, in the canonical NBA team-id
# space fantasy ``proTeamId`` uses. This is the backend's single
# source of truth for pro-team labels: display code (espn/waivers.py,
# espn/roster_edits.py) reads the map from here instead of keeping
# its own copy. Waivers once kept its own, with 26/27/28 rotated
# (TOR/UTA/WAS), which mislabeled Utah players as Toronto's in the
# waiver digest. Anchors verified against live fantasy roster
# payloads (Oct 2026): 26 = Utah (Mo Bamba, Lauri Markkanen, Keyonte
# George), 27 = Washington (Bilal Coulibaly), 28 = Toronto (Scottie
# Barnes).
PRO_TEAM_ABBR = {
    1: "ATL", 2: "BOS", 3: "NOP", 4: "CHI", 5: "CLE", 6: "DAL",
    7: "DEN", 8: "DET", 9: "GSW", 10: "HOU", 11: "IND", 12: "LAC",
    13: "LAL", 14: "MIA", 15: "MIL", 16: "MIN", 17: "BKN", 18: "NYK",
    19: "ORL", 20: "PHI", 21: "PHX", 22: "POR", 23: "SAC", 24: "SAS",
    25: "OKC", 26: "UTA", 27: "WAS", 28: "TOR", 29: "MEM", 30: "CHA",
}

# NBA feeds do not spell every tricode the way ESPN does. The
# canonical spellings are PRO_TEAM_ABBR's values (GSW, NOP, UTA,
# WAS, PHX, ...); the aliases below are the variants other NBA
# surfaces use (stats pages and older feeds print GS, NO, UTAH,
# WSH, PHO, NY, SA). The map is built by inverting PRO_TEAM_ABBR —
# never maintained as a second hand-typed id table — and the aliases
# resolve through the canonical abbreviation, so an alias can only
# ever point at the id its canonical spelling already owns.
_TRICODE_ALIASES = {
    "GS": "GSW",
    "NO": "NOP",
    "NY": "NYK",
    "SA": "SAS",
    "PHO": "PHX",
    "UTAH": "UTA",
    "WSH": "WAS",
}


def _build_tricode_map() -> dict:
    mapping = {abbr: team_id for team_id, abbr in PRO_TEAM_ABBR.items()}
    for alias, canonical in _TRICODE_ALIASES.items():
        mapping[alias] = mapping[canonical]
    return mapping


TRICODE_TO_TEAM_ID = _build_tricode_map()


def team_id_for_tricode(tricode) -> int | None:
    """Pro team id for an NBA tricode, or None when unrecognized."""
    if not isinstance(tricode, str):
        return None
    return TRICODE_TO_TEAM_ID.get(tricode.strip().upper())


# NBA game ids open with a three-digit season-type prefix.
_GAME_ID_SEASON_TYPES = {
    "001": PRESEASON,
    "002": REGULAR_SEASON,
    "004": POSTSEASON,
}


def _game_season_type(game: dict) -> int | None:
    game_id = game.get("gameId")
    if isinstance(game_id, str) and len(game_id) >= 3:
        return _GAME_ID_SEASON_TYPES.get(game_id[:3])
    return None


def _parse_utc(raw) -> datetime | None:
    """An aware datetime from an ISO-8601 feed timestamp, or None."""
    if not isinstance(raw, str) or not raw:
        return None
    try:
        moment = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment


def _game_tipoff(game: dict):
    """The game's tip-off as an aware datetime, or None.

    ``gameDateTimeUTC`` is the true UTC instant. (The feed's
    ``gameDateTimeEst`` is Eastern wall-clock wearing a Z suffix —
    never parse it as an instant.)
    """
    return _parse_utc(game.get("gameDateTimeUTC"))


def _game_date(game: dict, tipoff) -> _date | None:
    """The game's calendar date in America/New_York, or None.

    A 7:30pm ET tip-off is already the next day in UTC, so the
    conversion matters. Games whose tip-off is not yet scheduled
    (postponed, TBD) fall back to the feed's own Eastern date
    fields, whose date part is already the ET calendar date.
    """
    if tipoff is not None:
        return tipoff.astimezone(_ET).date()
    for field in ("gameDateEst", "gameDateTimeEst"):
        raw = game.get(field)
        if isinstance(raw, str) and len(raw) >= 10:
            try:
                return _date.fromisoformat(raw[:10])
            except ValueError:
                continue
    raw = game.get("gameDate")
    if isinstance(raw, str) and raw:
        for fmt in ("%m/%d/%Y %H:%M:%S", "%m/%d/%Y"):
            try:
                return datetime.strptime(raw.strip(), fmt).date()
            except ValueError:
                continue
    return None


def _game_team_ids(game: dict) -> list:
    """Pro team ids for the game's home and away teams.

    A team whose tricode is unrecognized is skipped, never guessed:
    a slate missing a team fails the runner's schedule gate loudly
    rather than silently mis-seating a player.
    """
    ids = []
    for side in ("homeTeam", "awayTeam"):
        team = game.get(side)
        if not isinstance(team, dict):
            continue
        team_id = team_id_for_tricode(team.get("teamTricode"))
        if team_id is not None:
            ids.append(team_id)
    return ids


def parse_schedule(payload) -> dict:
    """Parse an NBA schedule payload into per-date schedule buckets.

    Returns ``{date: {"teams": set[int], "season_types": set[int],
    "tipoffs": {team_id: datetime}}}`` — tipoffs are the earliest
    tip-off per team that day (the lineup runner's per-player lock
    source when the fantasy payload has no pro-games block).
    Malformed games are skipped rather than guessed at.
    """
    days: dict[_date, dict] = {}
    if not isinstance(payload, dict):
        return days
    schedule = payload.get("leagueSchedule")
    if not isinstance(schedule, dict):
        return days
    for date_block in schedule.get("gameDates") or []:
        if not isinstance(date_block, dict):
            continue
        for game in date_block.get("games") or []:
            if not isinstance(game, dict):
                continue
            tipoff = _game_tipoff(game)
            day = _game_date(game, tipoff)
            if day is None:
                continue
            bucket = days.setdefault(
                day, {"teams": set(), "season_types": set(), "tipoffs": {}}
            )
            season_type = _game_season_type(game)
            if season_type is not None:
                bucket["season_types"].add(season_type)
            for team_id in _game_team_ids(game):
                bucket["teams"].add(team_id)
                if tipoff is not None and (
                    team_id not in bucket["tipoffs"]
                    or tipoff < bucket["tipoffs"][team_id]
                ):
                    bucket["tipoffs"][team_id] = tipoff
    return days


# --- relayed ESPN scoreboard payloads -------------------------------------
#
# The parser below is the pre-relay ESPN scoreboard parser, kept
# byte-for-byte in behavior: it turns one scoreboard response (a day
# payload, or a month payload fetched with limit=1000) into the same
# per-date buckets parse_schedule produces for the NBA feed.

# How old a relayed DAY payload may be and still serve as the
# slate. The relay pushes every 6 hours; 12 hours tolerates one
# missed push. Month payloads are exempt (see _stored_fetch_day):
# they backstop the day payload at any age, because a scheduled
# game's date and tip-off do not move.
STORED_PAYLOAD_TTL_S = 12 * 3600.0
# Clock skew tolerated for a relayed fetch time ahead of ours.
STORED_PAYLOAD_FUTURE_SKEW_S = 5 * 60


def _empty_bucket() -> dict:
    return {"teams": set(), "season_types": set(), "tipoffs": {}}


def _espn_event_moment(event: dict):
    """The event's tip-off as an aware datetime, or None."""
    raw = event.get("date")
    if not isinstance(raw, str) or not raw:
        return None
    try:
        moment = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment


def _espn_competitor_team_id(competitor: dict) -> int | None:
    raw = competitor.get("id")
    if raw is None:
        team = competitor.get("team")
        if isinstance(team, dict):
            raw = team.get("id")
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


def parse_espn_scoreboard(payload) -> dict:
    """Parse an ESPN scoreboard payload into per-date buckets.

    Returns ``{date: {"teams": set[int], "season_types": set[int],
    "tipoffs": {team_id: datetime}}}`` — the same shape
    ``parse_schedule`` returns for the NBA feed. An event's date is
    its tip-off's calendar date in America/New_York. Malformed
    events are skipped rather than guessed at.
    """
    days: dict[_date, dict] = {}
    if not isinstance(payload, dict):
        return days
    for event in payload.get("events") or []:
        if not isinstance(event, dict):
            continue
        tipoff = _espn_event_moment(event)
        if tipoff is None:
            continue
        day = tipoff.astimezone(_ET).date()
        bucket = days.setdefault(day, _empty_bucket())
        season = event.get("season")
        if isinstance(season, dict):
            stype = season.get("type")
            if isinstance(stype, int):
                bucket["season_types"].add(stype)
        for competition in event.get("competitions") or []:
            if not isinstance(competition, dict):
                continue
            for competitor in competition.get("competitors") or []:
                if not isinstance(competitor, dict):
                    continue
                team_id = _espn_competitor_team_id(competitor)
                if team_id is not None:
                    bucket["teams"].add(team_id)
                    if team_id not in bucket["tipoffs"] or (
                        tipoff < bucket["tipoffs"][team_id]
                    ):
                        bucket["tipoffs"][team_id] = tipoff
    return days


class ScoreboardClient:
    """Serves the slate for one lineup run.

    Duck-typed ``get_day`` / ``teams_on`` / ``team_tipoffs_on`` /
    ``first_regular_season_date`` over pro-team-id buckets, so the
    lineup runner, roster edits and the waiver report consume the
    slate unchanged.

    With a ``store`` (espn.scoreboard_store's protocol), dates are
    served first from relayed ESPN scoreboard payloads — a fresh
    day payload, then the date's month payload at any age; the NBA
    schedule feed is the fallback, loaded whole (the season
    arrives in one document) and remembered for the life of the
    client — a failed load is remembered too (one attempt per run,
    never a hammer) and re-raised. Without a store, only the NBA
    feed is used, exactly as before the relay existed.
    """

    def __init__(
        self,
        *,
        cooldown: RequestCooldown | None = None,
        store=None,
        now=None,
    ):
        self._cooldown = cooldown
        self._days: dict[_date, dict] | None = None
        self._load_error: EspnError | None = None
        self._store = store
        self._now = now or (lambda: datetime.now(timezone.utc))
        self._stored_days: dict[_date, dict] = {}
        self._stored_covered_days: set[_date] = set()
        self._stored_covered_months: set[tuple[int, int]] = set()
        self._stored_note: str | None = None
        self._stored_span_covered = False

    # -- wire ---------------------------------------------------------------
    def _fetch(self, _params=None) -> dict:
        """Parsed per-date buckets, through the process-wide cache.

        ``_params`` is accepted (and ignored) for compatibility with
        the old per-day client: the NBA feed is a single full-season
        document, so there is nothing to parameterize.
        """
        payload = _CACHE.read(
            "nba_schedule",
            ("scheduleLeagueV2",),
            SCOREBOARD_CACHE_TTL_S,
            self._fetch_text,
        )
        days = parse_schedule(payload)
        if not days:
            raise EspnError(
                "NBA schedule feed returned no parseable games; "
                "the slate is unavailable"
            )
        return days

    def _fetch_text(self):
        """One GET round-trip; returns ``(raw body, parsed JSON)``."""
        if self._cooldown is not None:
            self._cooldown.check()
        req = urllib.request.Request(NBA_SCHEDULE_URL, method="GET")
        req.add_header("Accept", "application/json")
        req.add_header("User-Agent", USER_AGENT)
        try:
            with urllib.request.urlopen(req, timeout=_TIMEOUT_S) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            if e.code == 429 and self._cooldown is not None:
                self._cooldown.defer(e.headers.get("Retry-After") if e.headers else None)
            try:
                detail = scrub(e.read(4096).decode("utf-8", errors="replace"))
            except Exception:
                detail = ""
            raise EspnError(
                f"NBA schedule feed -> {e.code} {detail}", status=e.code
            ) from e
        except urllib.error.URLError as e:
            raise EspnError(f"NBA schedule feed: network error {scrub(e)}") from None
        try:
            return raw, json.loads(raw)
        except json.JSONDecodeError as e:
            raise EspnError(f"NBA schedule feed returned non-JSON: {e}") from e

    def _schedule(self) -> dict:
        """The parsed schedule, loading it on first use."""
        if self._days is None:
            if self._load_error is not None:
                raise self._load_error
            try:
                self._days = self._fetch()
            except EspnError as e:
                self._load_error = e
                raise
        return self._days

    # -- relayed payloads ---------------------------------------------------
    def _stored_payload(self, request_key: str, max_age=STORED_PAYLOAD_TTL_S):
        """A stored payload for one request key, or None.

        A payload older than ``max_age`` seconds counts as stale
        and is rejected; ``max_age=None`` accepts a payload of any
        age (the season-start scan — see
        ``_stored_first_regular_season_date``). Records why not in
        ``self._stored_note`` (no row, stale, or a storage error)
        for the combined error message when the NBA fallback also
        fails. Storage errors never propagate: a broken store
        degrades to the fallback, not to a failed run — unless the
        fallback fails too.
        """
        try:
            got = self._store.get_payload(request_key)
        except Exception as e:  # storage boundary: degrade, don't raise
            self._stored_note = (
                f"stored ESPN scoreboard read failed for {request_key}: {e}"
            )
            return None
        if got is None:
            self._stored_note = self._missing_note(request_key)
            return None
        payload, fetched_at = got
        age = (self._now() - fetched_at).total_seconds()
        # A future fetch time is untrustworthy, not fresh: the relay
        # route refuses one, and a row stored before that check must
        # not dodge the TTL forever.
        if age < -STORED_PAYLOAD_FUTURE_SKEW_S or (
            max_age is not None and age > max_age
        ):
            self._stored_note = (
                f"relayed ESPN scoreboard payload for {request_key} is "
                f"stale (fetched {fetched_at.isoformat()}, "
                f"{age / 3600:.1f}h old)"
            )
            return None
        return payload

    def _last_relay_push(self):
        """``(known, fetched_at)`` for the newest stored payload.

        ``known`` is False when the answer is unavailable — the
        store does not offer the diagnostic (``latest_fetched_at``
        is an optional part of the duck-typed store protocol) or
        the read failed — so the caller stays silent about the last
        push rather than guessing. When ``known`` is True,
        ``fetched_at`` is the newest payload's fetch instant, or
        None when the relay has never pushed. Storage errors
        degrade to unknown: a diagnostic must never become a
        failure of its own.
        """
        getter = getattr(self._store, "latest_fetched_at", None)
        if getter is None:
            return False, None
        try:
            return True, getter()
        except Exception:  # storage boundary: degrade, don't raise
            return False, None

    def _missing_note(self, request_key: str) -> str:
        """Why no stored payload covers ``request_key``, naming the cause.

        A missing row is a symptom; the actionable causes are the
        relay being disabled on this backend (its token unset, so
        pushes are refused — the Dec 11-12, 2026 drift, which
        surfaced only as this missing row a day later) and the
        relay simply not having pushed. Name whichever applies,
        with the last successful push when the store knows it.
        """
        note = (
            f"no relayed ESPN scoreboard payload stored for {request_key}"
        )
        if not relay_configured():
            return (
                f"{note}: the scoreboard relay is disabled on the "
                "backend (ESPN_SCOREBOARD_RELAY_TOKEN is not set), "
                "so relay pushes are refused"
            )
        known, last = self._last_relay_push()
        if not known:
            return note
        if last is None:
            return f"{note}; the relay has never pushed a payload"
        return f"{note}; last relay push was {last.isoformat()}"

    def _stored_fetch_month(
        self, year: int, month: int, max_age=STORED_PAYLOAD_TTL_S
    ) -> bool:
        """Load a stored month payload; True when the month is covered."""
        if (year, month) in self._stored_covered_months:
            return True
        payload = self._stored_payload(f"{year:04d}{month:02d}", max_age=max_age)
        if payload is None:
            return False
        for day, bucket in parse_espn_scoreboard(payload).items():
            self._stored_days[day] = bucket
        self._stored_covered_months.add((year, month))
        return True

    def _stored_fetch_day(self, day: _date) -> bool:
        """Ensure stored coverage for one date; True when covered.

        A fresh day payload covers its own date (absent from the
        parsed buckets = a real no-games day); failing that, the
        date's month payload covers it the same way — at any age.
        The month payload lists the full month's games, and a
        scheduled game's date and tip-off are effectively
        immutable, so a stale month slate is a trustworthy
        backstop. The day payload stays TTL-bound: the relay
        pushes every 6 hours, so a day payload older than the TTL
        means the relay is down now, and the month payload from
        its last good batch is the better source anyway. (Before
        this, the month backstop was TTL-bound too, and a relay
        outage longer than 12 hours failed every run outright —
        Dec 12, 2026.)
        """
        if day in self._stored_covered_days or (
            (day.year, day.month) in self._stored_covered_months
        ):
            return True
        payload = self._stored_payload(day.strftime("%Y%m%d"))
        if payload is not None:
            for parsed_day, bucket in parse_espn_scoreboard(payload).items():
                self._stored_days.setdefault(parsed_day, bucket)
            self._stored_days.setdefault(day, _empty_bucket())
            self._stored_covered_days.add(day)
            return True
        return self._stored_fetch_month(day.year, day.month, max_age=None)

    def _stored_first_regular_season_date(self, start: _date, end: _date):
        """The stored-data season-start scan.

        Returns the earliest regular-season date in the span, or
        None. None is ambiguous — a covered span with no
        regular-season game, or a span the stored months do not
        fully cover — so the caller checks
        ``self._stored_span_covered``: only a covered span's None
        (or date) is a trustworthy answer; an uncovered span falls
        back to the NBA feed.

        The scan fetches its months with no age limit: the span is
        historical, a month payload lists the full month's games
        (played and scheduled), and past game dates and season
        types do not change — so a stale stored month payload is a
        trustworthy answer here. (``_stored_fetch_day`` applies
        the same any-age rule to its month backstop; only day
        payloads keep the 12h TTL.)"""
        months = []
        year, month = start.year, start.month
        while (year, month) <= (end.year, end.month):
            months.append((year, month))
            year, month = (year + 1, 1) if month == 12 else (year, month + 1)
        covered = all(
            self._stored_fetch_month(y, m, max_age=None) for y, m in months
        )
        if not covered:
            self._stored_span_covered = False
            return None
        self._stored_span_covered = True
        day = start
        while day <= end:
            bucket = self._stored_days.get(day)
            if bucket is not None and REGULAR_SEASON in bucket["season_types"]:
                return day
            day += timedelta(days=1)
        return None

    def _fallback_error(self, source: str, error: EspnError) -> EspnError:
        """The error for a failed NBA fallback, naming both sources."""
        if self._store is None:
            return error
        note = self._stored_note or "no relayed ESPN scoreboard payload"
        return EspnError(
            f"slate unavailable for {source}: {note}; "
            f"NBA schedule feed fallback also failed: {error}"
        )

    # -- public API -----------------------------------------------------------
    def get_day(self, day: _date) -> dict:
        """{"teams": set[int], "season_types": set[int],
        "tipoffs": {team_id: datetime}} for one date.

        A date absent from a successfully loaded schedule is a real
        no-games day, not a missing fetch.
        """
        if self._store is not None and self._stored_fetch_day(day):
            return self._stored_days.get(day) or _empty_bucket()
        try:
            bucket = self._schedule().get(day)
        except EspnError as e:
            raise self._fallback_error(f"date {day.isoformat()}", e) from e
        if bucket is None:
            return {"teams": set(), "season_types": set(), "tipoffs": {}}
        return bucket

    def teams_on(self, day: _date) -> set:
        """Pro team ids with a game on the date (any season type)."""
        return set(self.get_day(day)["teams"])

    def team_tipoffs_on(self, day: _date) -> dict:
        """{pro team id: earliest tip-off datetime} for the date."""
        return dict(self.get_day(day).get("tipoffs") or {})

    def first_regular_season_date(self, start: _date, end: _date):
        """Earliest date in the span with a regular-season game, or None.

        Dark days with no games are simply skipped. Relayed month
        payloads answer the scan when they cover the whole span;
        otherwise the NBA feed answers it.
        """
        if self._store is not None:
            found = self._stored_first_regular_season_date(start, end)
            if self._stored_span_covered:
                return found
        try:
            days = self._schedule()
        except EspnError as e:
            raise self._fallback_error(
                f"the {start.isoformat()}..{end.isoformat()} season-start "
                "window",
                e,
            ) from e
        day = start
        while day <= end:
            bucket = days.get(day)
            if bucket is not None and REGULAR_SEASON in bucket["season_types"]:
                return day
            day += timedelta(days=1)
        return None
