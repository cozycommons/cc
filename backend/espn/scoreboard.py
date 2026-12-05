"""NBA schedule client (no auth) — the lineup runner's slate source.

The NBA publishes its full-season schedule as one static JSON
document on its own CDN::

    GET https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json

The document lists every game of the season (preseason included)
under ``leagueSchedule.gameDates[].games[]``, each with a UTC
tip-off (``gameDateTimeUTC``) and home/away teams identified by
NBA tricode (``teamTricode``). This module parses it into per-date
schedule buckets keyed by ESPN's canonical pro-team ids — the
``proTeamId`` space fantasy payloads use — via the tricode
normalization in ``TRICODE_TO_TEAM_ID``.

This client replaced ESPN's public scoreboard (site.api.espn.com)
in December 2026: ESPN's edge began returning 403 Access Denied for
every scoreboard request from the backend's egress IP while the
authenticated fantasy API kept working, and the fantasy payload
publishes no pre-game slate of its own, so the runner's slate —
which pro teams play on a date, and when they tip off — now comes
from the league itself. The fantasy payload's
``proGamesByScoringPeriod`` block is still preferred when present
(see ``espn/lineup.py``); this client is the fallback.

Season types come from the game id prefix, the NBA's own encoding:
``001`` preseason, ``002`` regular season, ``004`` postseason.
That is how the first regular-season date — the anchor for scoring
period 1 — is found without the fantasy payload's help. Games are
bucketed by their tip-off's calendar date in America/New_York, the
same rule the fantasy pro-games block uses.

Defensive like the fantasy client: one attempt per fetch (no retry
hammering), a hard timeout, and every failure mapped onto EspnError
naming this feed — a run that cannot get a trustworthy slate fails
loudly instead of planning from a guessed one. There is no auth
here, so nothing raises EspnAuthError.

The schedule is the same for every account, so the fetched body is
shared process-wide for ``SCOREBOARD_CACHE_TTL_S`` and identical
concurrent fetches share one request. Five minutes is well inside
how fast the schedule or a tip-off time actually changes.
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


class ScoreboardClient:
    """Fetches and parses the NBA schedule for one lineup run.

    Duck-typed exactly like the ESPN scoreboard client it replaced —
    ``get_day`` / ``teams_on`` / ``team_tipoffs_on`` /
    ``first_regular_season_date`` over pro-team-id buckets — so the
    lineup runner, roster edits and the waiver report consume the
    slate unchanged. The whole season arrives in one document, so
    the first lookup loads it and every later lookup in the run is
    served from memory; a failed load is remembered for the life of
    the client (one attempt per run, never a hammer) and re-raised.
    """

    def __init__(self, *, cooldown: RequestCooldown | None = None):
        self._cooldown = cooldown
        self._days: dict[_date, dict] | None = None
        self._load_error: EspnError | None = None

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

    # -- public API -----------------------------------------------------------
    def get_day(self, day: _date) -> dict:
        """{"teams": set[int], "season_types": set[int],
        "tipoffs": {team_id: datetime}} for one date.

        A date absent from a successfully loaded schedule is a real
        no-games day, not a missing fetch.
        """
        bucket = self._schedule().get(day)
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

        Dark days with no games are simply skipped.
        """
        days = self._schedule()
        day = start
        while day <= end:
            bucket = days.get(day)
            if bucket is not None and REGULAR_SEASON in bucket["season_types"]:
                return day
            day += timedelta(days=1)
        return None
