"""ESPN Fantasy API client (unofficial).

ESPN Fantasy has no public API. Everything here runs on the unofficial
v3 API the ESPN web app itself uses
(``https://lm-api-reads.fantasy.espn.com/apis/v3/games/fba`` for reads,
``https://lm-api-writes.fantasy.espn.com/apis/v3/games/fba`` for the one
write this module performs), hard-coded to basketball (game code
``fba``). It is undocumented, unsupported, and may change without
notice — this client fails loudly on unexpected shapes rather than
guessing.

Endpoints:
  - League: ``GET /seasons/{season}/segments/0/leagues/{league_id}``
    Views are passed as repeated query params
    (``?view=mSettings&view=mTeam&...``) and the response is one merged
    JSON object. ``season`` is the ENDING year (the 2026-27 season is
    season 2027).
  - Players: ``GET /seasons/{season}/players?view=kona_player_info``
    with an ``X-Fantasy-Filter`` header carrying a JSON filter/sort
    document; the response is a bare JSON list of player entries.
    On the reads host this endpoint ignores filters and returns
    minimal player information. Use league players for stat splits.
  - League players: ``GET /seasons/{season}/segments/0/leagues/{league_id}
    ?view=kona_player_info`` with the same ``X-Fantasy-Filter`` header;
    the response is an object whose ``players`` array carries the rich
    nested entries (stats, ownership, onTeamId). This is the player
    source waiver analytics use — see
    :meth:`EspnClient.get_league_players` for why the seasons-level
    players endpoint above is not.
  - Lineup moves (v2): ``POST .../leagues/{league_id}/transactions/``
    on the write host with a ``ROSTER`` transaction whose items are
    ``LINEUP`` moves (playerId, fromLineupSlotId, toLineupSlotId).
  - Roster edits (approval-gated add/drop): the same transactions
    endpoint with a ``FREEAGENT`` transaction — or ``WAIVER`` (bid 0)
    when the add target is on waivers — whose items are ``ADD`` /
    ``DROP`` moves. Items carry ``fromTeamId`` / ``toTeamId`` with
    team id 0 meaning the free-agent pool, the same shape the
    ``mTransactions2`` read payload reports for executed league
    transactions. A drop with no add is a ``ROSTER`` transaction whose
    ``DROP`` items name only ``fromTeamId``, as ESPN's web app sends it.
  - Trade proposals (approval-gated): the same transactions endpoint
    with a ``TRADE`` transaction whose items are one ``TRADE`` move
    per player, each carrying that player's own ``fromTeamId`` /
    ``toTeamId`` (the two teams, in the direction he moves) — the
    item shape the ``mTransactions2`` read payload reports for an
    executed trade. Submitting a trade OFFERS it; the counterparty
    accepts or declines on ESPN.

Auth is cookie-based: the user's ``espn_s2`` and ``SWID`` cookies are
sent as a single ``Cookie`` header (``SWID`` is passed through verbatim —
it contains braces). There is no refresh flow: when the cookies expire
ESPN answers 401/403, or a 200 whose body is an HTML login page instead
of JSON. Both raise EspnAuthError — the user must re-onboard with fresh
espn_s2/SWID cookies, and the client never returns the HTML as data.

Access pattern (the goal is to stay far below anything ESPN would notice):

  - Pacing is per ACCOUNT, not per client instance: every EspnClient
    built for the same (league, season, SWID) shares one 1-request-per-
    second gate, so concurrent API/MCP requests for an account queue
    behind each other instead of firing together.
  - A 429 starts a cooldown during which requests fail fast instead of
    being sent. Interactive clients share one process-wide cooldown;
    the scheduler passes its own per-tick cooldown.
  - Read-only callers may opt into the shared read cache with
    ``max_age`` (seconds). Within that age a repeated read is served
    from memory, and identical reads in flight at the same time share
    one ESPN request. The default ``max_age=0`` always goes to ESPN
    and never joins another request: lineup, roster-edit, trade and
    write-reconciliation paths read fresh. Any write clears the
    account's cached reads.

Cookies are never logged.
"""

from __future__ import annotations

import http.client
from .errors import scrub
import json
import math
import threading
from collections import OrderedDict
from concurrent.futures import Future
import time
import urllib.error
import urllib.parse
import urllib.request
from email.utils import parsedate_to_datetime
import zlib

API_BASE = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/fba"
WRITE_API_BASE = "https://lm-api-writes.fantasy.espn.com/apis/v3/games/fba"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MIN_GAP_S = 1.0
RATE_LIMIT_COOLDOWN_S = 60.0
# Read-cache ages for read-only callers. League state (rosters,
# standings, transactions) may change at any moment, so it is cached
# just long enough to absorb an agent or page fanning out over several
# tools. A completed scoring period's stats are settled, so they are
# reused for hours (stat corrections are rare and small).
READ_CACHE_TTL_S = 30.0
SETTLED_PERIOD_TTL_S = 6 * 3600.0
READ_CACHE_MAX_CHARS = 96_000_000
MAX_READ_BYTES = 16 * 1024 * 1024

AUTH_EXPIRED_MESSAGE = (
    "ESPN cookies expired or were rejected; re-onboard with fresh "
    "espn_s2/SWID cookies to continue"
)


class EspnError(Exception):
    """Non-auth ESPN API failure (carries HTTP status when known)."""

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


class EspnWriteUncertain(EspnError):
    """The request may have reached ESPN; callers must reconcile, never retry."""

    uncertain = True


class EspnWriteUnknown(EspnError):
    """An HTTP success did not identify the outcome; callers must reread ESPN."""

    unknown = True


class EspnAuthError(EspnError):
    """The stored cookies are expired/rejected — the user must re-onboard."""


class RequestCooldown:
    """A monotonic 429 deadline shared by clients in one scheduler tick.

    No requests are retried here, especially transaction writes. The
    next request fails fast; absent/invalid Retry-After uses a 60s backoff.
    This is in-process only, not a lock between scheduler processes.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._until = 0.0
        self.triggered = False

    def defer(self, retry_after=None):
        delay = RATE_LIMIT_COOLDOWN_S
        if retry_after is not None:
            try:
                delay = float(retry_after)
            except (TypeError, ValueError):
                try:
                    delay = parsedate_to_datetime(retry_after).timestamp() - time.time()
                except (TypeError, ValueError, OverflowError):
                    delay = RATE_LIMIT_COOLDOWN_S
        if not math.isfinite(delay) or delay < 0:
            delay = RATE_LIMIT_COOLDOWN_S
        with self._lock:
            self.triggered = True
            self._until = max(self._until, time.monotonic() + delay)

    @property
    def remaining_seconds(self):
        with self._lock:
            return max(0.0, self._until - time.monotonic())

    def check(self):
        if self.remaining_seconds > 0:
            raise EspnError("ESPN requests deferred after HTTP 429", status=429)


class ReadCache:
    """Process-wide TTL cache of response bodies with single-flight reads.

    Entries are compressed JSON text, parsed fresh for every caller so no two
    callers share (and could mutate) one object. Only bodies that
    parsed successfully are stored; errors are handed to the requests
    waiting on the same fetch and never cached. Size is bounded by a
    total-characters budget, counted before compression, with
    least-recently-used eviction.
    """

    def __init__(self, max_chars: int = READ_CACHE_MAX_CHARS):
        self._lock = threading.Lock()
        self._entries: OrderedDict = OrderedDict()  # key -> (stored_at, characters, packed)
        self._chars = 0
        self._max_chars = max_chars
        self._inflight: dict = {}  # key -> Future[text]
        self._generations: dict = {}  # scope -> int, bumped on invalidate

    def read(self, scope, key, max_age: float, fetch):
        """Parsed JSON for ``key``; ``fetch()`` returns ``(text, data)``.

        ``scope`` groups keys for :meth:`invalidate`.
        """
        full_key = (scope, key)
        with self._lock:
            hit = self._entries.get(full_key)
            if hit is not None and time.monotonic() - hit[0] <= max_age:
                self._entries.move_to_end(full_key)
                packed = hit[2]
                future = None
            else:
                packed = None
                future = self._inflight.get(full_key)
                leader = future is None
                if leader:
                    future = self._inflight[full_key] = Future()
                    generation = self._generations.get(scope, 0)
        if packed is not None:
            return json.loads(zlib.decompress(packed))
        if not leader:
            return json.loads(future.result())
        try:
            text, data = fetch()
        except BaseException as e:
            with self._lock:
                if self._inflight.get(full_key) is future:
                    del self._inflight[full_key]
            future.set_exception(e)
            raise
        # Level 1 shrinks this JSON several times over and costs far less than parsing it.
        packed = zlib.compress(text.encode("utf-8", "surrogatepass"), 1)
        with self._lock:
            if self._inflight.get(full_key) is future:
                del self._inflight[full_key]
            if generation == self._generations.get(scope, 0):
                self._store(full_key, len(text), packed)
        future.set_result(text)
        return data

    def _store(self, full_key, chars: int, packed: bytes) -> None:
        old = self._entries.pop(full_key, None)
        if old is not None:
            self._chars -= old[1]
        if chars > self._max_chars:
            return
        self._entries[full_key] = (time.monotonic(), chars, packed)
        self._chars += chars
        while self._chars > self._max_chars:
            _, (_, evicted, _) = self._entries.popitem(last=False)
            self._chars -= evicted

    def invalidate(self, scope) -> None:
        """Drop the scope's entries; reads already in flight are not stored."""
        with self._lock:
            self._generations[scope] = self._generations.get(scope, 0) + 1
            for full_key in [k for k in self._entries if k[0] == scope]:
                self._chars -= self._entries.pop(full_key)[1]
            for full_key in [k for k in self._inflight if k[0] == scope]:
                del self._inflight[full_key]

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._inflight.clear()
            self._generations.clear()
            self._chars = 0


class _Pacer:
    """The 1-request-per-second gate shared by one account's clients."""

    def __init__(self):
        self.lock = threading.Lock()
        self.last_call_at = 0.0


_READ_CACHE = ReadCache()
_PROCESS_COOLDOWN = RequestCooldown()
_PACERS: dict = {}
_PACERS_LOCK = threading.Lock()


def _pacer_for(scope) -> _Pacer:
    with _PACERS_LOCK:
        pacer = _PACERS.get(scope)
        if pacer is None:
            pacer = _PACERS[scope] = _Pacer()
        return pacer


def reset_shared_state() -> None:
    """Forget all pacing, cooldown and cached reads (tests only)."""
    global _PROCESS_COOLDOWN
    _READ_CACHE.clear()
    with _PACERS_LOCK:
        _PACERS.clear()
    _PROCESS_COOLDOWN = RequestCooldown()


REQUIRED_SETTINGS = ('acquisitionSettings', 'rosterSettings', 'scoringSettings')


def complete_settings(data):
    settings = data.get('settings') if isinstance(data, dict) else None
    return isinstance(settings, dict) and all(isinstance(settings.get(k), dict) for k in REQUIRED_SETTINGS)


class EspnClient:
    """Authenticated ESPN Fantasy access for a single league.

    Reads plus three transaction writes on the same endpoint: lineup
    moves, approval-gated roster add/drop edits, and approval-gated
    trade offers (see the module docstring, espn/roster_edits.py and
    espn/trades.py).
    """

    def __init__(self, espn_s2: str, swid: str, league_id: int, season: int,
                 *, cooldown: RequestCooldown | None = None):
        self._espn_s2 = (espn_s2 or "").strip()
        self._swid = (swid or "").strip()
        self.league_id = league_id
        self.season = season
        # Pacing and cached reads belong to the account, not to this
        # instance: routes build a fresh client per request.
        self._scope = (league_id, season, self._swid)
        self._pacer = _pacer_for(self._scope)
        self._cooldown = cooldown if cooldown is not None else _PROCESS_COOLDOWN

    # -- internals ---------------------------------------------------------
    def _pace(self) -> None:
        with self._pacer.lock:
            self._cooldown.check()
            wait = MIN_GAP_S - (time.monotonic() - self._pacer.last_call_at)
            if wait > 0:
                time.sleep(wait)
            self._cooldown.check()
            self._pacer.last_call_at = time.monotonic()

    def _headers(self, extra: dict | None = None) -> dict:
        headers = {
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
            "Cookie": f"espn_s2={self._espn_s2}; SWID={self._swid}",
        }
        if extra:
            headers.update(extra)
        return headers

    def _get(
        self,
        url: str,
        headers: dict | None = None,
        what: str = "ESPN request",
        max_age: float = 0,
    ):
        """One GET; returns the parsed JSON body.

        ``max_age > 0`` reads through the shared cache (see the module
        docstring); otherwise this is always one paced round-trip.
        """
        if max_age <= 0:
            return self._parse_get(self._get_text(url, headers, what), what)
        key = (url, (headers or {}).get("X-Fantasy-Filter"))

        def fetch():
            text = self._get_text(url, headers, what)
            return text, self._parse_get(text, what)

        return _READ_CACHE.read(self._scope, key, max_age, fetch)

    def _get_text(self, url: str, headers: dict | None, what: str) -> str:
        """One paced GET round-trip; returns the raw body.

        Maps HTTP failures onto EspnError / EspnAuthError: 401/403 are
        auth failures (re-onboard), other HTTP errors carry their status.
        """
        self._pace()
        req = urllib.request.Request(url, method="GET")
        for k, v in self._headers(headers).items():
            req.add_header(k, v)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                body = resp.read(MAX_READ_BYTES + 1)
                if len(body) > MAX_READ_BYTES:
                    raise EspnError("ESPN read response exceeds size limit")
                raw = body.decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            if e.code == 429 and self._cooldown is not None:
                self._cooldown.defer(e.headers.get("Retry-After") if e.headers else None)
            if e.code in (401, 403):
                raise EspnAuthError(
                    f"{what} -> {e.code}: {AUTH_EXPIRED_MESSAGE}", status=e.code
                ) from e
            try:
                detail = scrub(e.read(4096).decode("utf-8", errors="replace"))
            except Exception:
                detail = ""
            raise EspnError(f"{what} -> {e.code} {detail}", status=e.code) from e
        except urllib.error.URLError as e:
            raise EspnError(f"{what}: network error {scrub(e)}") from None
        return raw

    @staticmethod
    def _parse_get(raw: str, what: str):
        """Parse a GET body; HTML-login bodies are auth failures and
        non-JSON bodies are never returned as data."""
        text = raw.strip()
        try:
            return json.loads(text)
        except json.JSONDecodeError as e:
            lowered = text.lower()
            if (
                text.startswith("<")
                or "<html" in lowered
                or "login" in lowered
            ):
                raise EspnAuthError(
                    f"{what}: {AUTH_EXPIRED_MESSAGE}"
                ) from e
            raise EspnError(f"ESPN returned non-JSON: {e}") from e

    def _post(self, url: str, body: dict, what: str = "ESPN write"):
        """One paced POST round-trip; returns the parsed JSON body.

        The account's cached reads are dropped before and after the
        write, so neither a read that raced the write nor one from
        before it is served afterwards.
        """
        _READ_CACHE.invalidate(self._scope)
        try:
            return self._post_once(url, body, what)
        finally:
            _READ_CACHE.invalidate(self._scope)

    def _post_once(self, url: str, body: dict, what: str):
        """The write round-trip behind :meth:`_post`.

        401/403 and HTML-login responses are auth failures. Lost responses
        and server errors are uncertain writes; malformed success
        acknowledgments are unknown. Empty responses stay empty: callers
        must verify by rereading ESPN.
        """
        self._pace()
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(url, data=data, method="POST")
        headers = self._headers({"Content-Type": "application/json"})
        for k, v in headers.items():
            req.add_header(k, v)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            if e.code == 429 and self._cooldown is not None:
                self._cooldown.defer(e.headers.get("Retry-After") if e.headers else None)
            if e.code in (401, 403):
                raise EspnAuthError(
                    f"{what} -> {e.code}: {AUTH_EXPIRED_MESSAGE}", status=e.code
                ) from e
            try:
                # Keep the existing excerpt length for lineup lock detection.
                detail = scrub(e.read(4096).decode("utf-8", errors="replace"), limit=200)
            except Exception:
                detail = ""
            error_type = EspnWriteUncertain if e.code >= 500 or e.code == 408 else EspnError
            raise error_type(f"{what} -> {e.code} {detail}", status=e.code) from e
        except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
            raise EspnWriteUncertain(f"{what}: network error {scrub(e)}") from None
        text = raw.strip()
        if not text:
            return {}
        try:
            return json.loads(text)
        except json.JSONDecodeError as e:
            lowered = text.lower()
            if text.startswith("<") or "<html" in lowered or "login" in lowered:
                raise EspnAuthError(f"{what}: {AUTH_EXPIRED_MESSAGE}") from e
            raise EspnWriteUnknown(f"ESPN returned non-JSON: {e}") from e

    # -- public read API ----------------------------------------------------
    def league_url(self) -> str:
        return (
            f"{API_BASE}/seasons/{self.season}/segments/0"
            f"/leagues/{self.league_id}"
        )

    def get_league(
        self,
        views: list[str],
        scoring_period_id: int | None = None,
        *,
        max_age: float = 0,
    ) -> dict:
        """League payload merged across the requested views.

        ``views`` are sent as repeated ``view`` query params; ESPN
        returns one merged JSON object for all of them. When
        ``scoring_period_id`` is given it rides along as a query param
        and ESPN scopes the roster to that day — that is how lineups
        for future days are read (and verified) in advance.

        ``max_age`` opts a read-only caller into the shared read cache
        (see the module docstring); the default always reads fresh.
        """
        url = self.league_url()
        params = [("view", view) for view in views]
        if scoring_period_id is not None:
            params.append(("scoringPeriodId", scoring_period_id))
        if params:
            url += "?" + urllib.parse.urlencode(params)
        data = self._get(url, what="ESPN league", max_age=max_age)
        if not isinstance(data, dict):
            raise EspnError("ESPN league: unexpected response (expected object)")
        if 'mSettings' in views and 'mRoster' in views and not complete_settings(data):
            # Roster views can truncate settings; refresh rules without roster views.
            alone = self._get(self.league_url()+'?view=mSettings', what="ESPN league settings", max_age=max_age)
            if isinstance(alone, dict) and isinstance(alone.get('settings'), dict):
                data = {**data, 'settings': {**(data.get('settings') or {}), **alone['settings']}}
        return data

    def _fetch_players(self, players_filter: dict, max_age: float = 0) -> list:
        """One kona_player_info fetch with the given filter document."""
        url = (
            f"{API_BASE}/seasons/{self.season}/players"
            "?view=kona_player_info"
        )
        data = self._get(
            url,
            headers={"X-Fantasy-Filter": json.dumps(players_filter)},
            what="ESPN players",
            max_age=max_age,
        )
        if not isinstance(data, list):
            raise EspnError("ESPN players: unexpected response (expected list)")
        return data

    def get_waiver_transactions(self, scoring_period_id: int, *, max_age: float = 0) -> list:
        """Every waiver claim ESPN keeps for one scoring period, other teams' once processed:
        EXECUTED for the winner, FAILED_* for losing bids, PENDING only for the caller's own
        unprocessed claims. A claim can appear in more than one period; callers dedupe by id."""
        filters = {"transactions": {"filterType": {"value": ["WAIVER", "WAIVER_ERROR"]}}}
        data = self._get(self.league_url() + f"?view=mTransactions2&scoringPeriodId={int(scoring_period_id)}",
                         headers={"X-Fantasy-Filter": json.dumps(filters)},
                         what="ESPN waiver transactions", max_age=max_age)
        if not isinstance(data, dict):
            raise EspnError("ESPN waiver transactions: unexpected response (expected object)")
        return [t for t in data.get("transactions") or [] if isinstance(t, dict)]

    def get_activity(self, offset: int = 0, limit: int = 100, *, max_age: float = 0) -> list:
        """One page of the league's recent-activity feed (adds, drops, trades), newest first."""
        filters = {"topics": {"filterType": {"value": ["ACTIVITY_TRANSACTIONS"]},
                   "limit": limit, "offset": offset, "limitPerMessageSet": {"value": 25},
                   "sortMessageDate": {"sortPriority": 1, "sortAsc": False},
                   "sortFor": {"sortPriority": 2, "sortAsc": False},
                   "filterIncludeMessageTypeIds": {"value": [178, 180, 179, 181, 188, 239, 244]}}}
        data = self._get(self.league_url() + "/communication/?view=kona_league_communication",
                         headers={"X-Fantasy-Filter": json.dumps(filters)}, what="ESPN activity", max_age=max_age)
        if not isinstance(data, dict) or not isinstance(data.get("topics"), list):
            raise EspnError("ESPN activity: missing topics")
        return data["topics"]

    def get_available_players(self, limit: int = 100, offset: int = 0, ids=None, *,
                              max_age: float = 0) -> list:
        """One page of the league's free agents and waiver players, most owned first;
        ``ids`` narrows it to those players."""
        filters = {"players": {"filterStatus": {"value": ["FREEAGENT", "WAIVERS"]},
                   "limit": limit, "offset": offset,
                   "sortPercOwned": {"sortPriority": 1, "sortAsc": False}}}
        if ids:
            filters["players"]["filterIds"] = {"value": list(ids)}
        data = self._get(self.league_url() + "?view=kona_player_info",
                         headers={"X-Fantasy-Filter": json.dumps(filters)},
                         what="ESPN available players", max_age=max_age)
        if not isinstance(data, dict) or not isinstance(data.get("players"), list):
            raise EspnError("ESPN available players: missing players")
        return data["players"]

    def get_players(self, limit: int = 300, *, max_age: float = 0) -> list:
        """Player entries for the season, sorted by percent owned (desc).

        The filter/sort document travels in the ``X-Fantasy-Filter``
        header; the response is a bare JSON list.
        """
        return self._fetch_players(
            {
                "players": {
                    "limit": limit,
                    "sortPercOwned": {"sortPriority": 1, "sortAsc": False},
                }
            },
            max_age=max_age,
        )

    def get_players_for_period(
        self, scoring_period_id: int, limit: int = 1000
    ) -> list:
        """Compatibility name for league-scoped per-period kona stats.

        The seasons-level players endpoint ignores filters (#175),
        so it cannot supply the lineup schedule gate's projections.
        """
        return self.get_league_players_for_period(scoring_period_id, limit=limit)

    def _fetch_league_players(self, players_filter: dict, max_age: float = 0) -> list:
        """One league-scoped kona_player_info fetch with the given filter.

        The kona view rides on the LEAGUE URL; the response is the
        league object (in practice just a ``players`` key) whose
        ``players`` array holds the nested entries.
        """
        limit = (players_filter.get("players") or {}).get("limit")
        url = self.league_url() + "?view=kona_player_info"
        data = self._get(
            url,
            headers={"X-Fantasy-Filter": json.dumps(players_filter)},
            what="ESPN league players",
            max_age=max_age,
        )
        if not isinstance(data, dict):
            raise EspnError(
                "ESPN league players: unexpected response (expected object)"
            )
        players = data.get("players")
        if not isinstance(players, list):
            raise EspnError(
                "ESPN league players: unexpected response "
                "(expected players list)"
            )
        return players[:limit] if limit is not None else players

    def get_league_players(self, limit: int = 1000, *, max_age: float = 0) -> list:
        """Player entries for THIS league, sorted by percent owned (desc).

        The league-scoped kona view is the rich player source: entries
        are nested (``{id, onTeamId, player}``) and each ``player``
        carries ``stats``, ``ownership`` and ``eligibleSlots``. The
        ``X-Fantasy-Filter`` header is honoured here — limit and sort
        actually apply (live-verified Oct 2026, PRs #172-#174: a limit
        of 1500 returned the full ~1,099-player pool). Without a
        filter the view serves only a 50-entry default page, so the
        filter is not optional.

        Do NOT "simplify" this back to :meth:`get_players`: on this
        host the seasons-level players endpoint IGNORES the filter
        header and returns a flat, minimal list — name, position and
        injury status only, with no nested player object, no stats,
        no ownership and no onTeamId — which silently emptied the
        waiver report. The lineup schedule gate also uses this
        league-scoped endpoint (see :meth:`get_players_for_period`).
        """
        return self._fetch_league_players(
            {
                "players": {
                    "limit": limit,
                    "sortPercOwned": {"sortPriority": 1, "sortAsc": False},
                }
            },
            max_age=max_age,
        )

    def get_league_players_for_period(
        self, scoring_period_id: int, limit: int = 1000, *, max_age: float = 0
    ) -> list:
        """League-kona entries with stat splits for ONE scoring period.

        ``filterStatsForScoringPeriodIds`` on the league URL scopes
        each player's ``stats`` to exactly that day: live-verified
        (PRs #172-#174) to return a single actual split
        (statSplitTypeId 5, statSourceId 0) per player who recorded a
        game that day, keyed by the requested scoringPeriodId. Note
        the ``scoringPeriodId`` QUERY PARAM does not scope kona stats
        — its stat distribution is identical to the unscoped fetch —
        so the filter document is the only scoping mechanism here.
        """
        return self._fetch_league_players(
            {
                "players": {
                    "filterStatsForScoringPeriodIds": {
                        "value": [int(scoring_period_id)]
                    },
                    "limit": limit,
                    "sortPercOwned": {"sortPriority": 1, "sortAsc": False},
                }
            },
            max_age=max_age,
        )

    # -- writes: transactions (lineup moves, roster edits, trades) ---------
    def transactions_url(self) -> str:
        return (
            f"{WRITE_API_BASE}/seasons/{self.season}/segments/0"
            f"/leagues/{self.league_id}/transactions/"
        )

    def post_lineup_transaction(
        self, member_id: str, team_id: int, scoring_period_id: int, items: list
    ) -> dict:
        """Submit one ROSTER transaction made only of LINEUP moves.

        ``items`` are dicts with ``playerId``, ``fromLineupSlotId`` and
        ``toLineupSlotId``; the ``type: "LINEUP"`` marker is stamped
        here so callers cannot smuggle in any other move type. Roster
        add/drop edits go through :meth:`post_roster_transaction`,
        never through here.

        Returns ESPN's transaction response. Raises EspnAuthError when
        the cookies are dead (callers record that as a conflict-level
        event and stop) and EspnError on any other failure.
        """
        stamped = []
        for item in items:
            stamped.append(
                {
                    "playerId": item["playerId"],
                    "type": "LINEUP",
                    "fromLineupSlotId": item["fromLineupSlotId"],
                    "toLineupSlotId": item["toLineupSlotId"],
                }
            )
        body = {
            "isLeagueManager": False,
            "memberId": member_id,
            "scoringPeriodId": scoring_period_id,
            "teamId": team_id,
            "type": "ROSTER",
            "items": stamped,
        }
        data = self._post(
            self.transactions_url(), body, what="ESPN lineup transaction"
        )
        if not isinstance(data, dict):
            raise EspnError(
                "ESPN lineup transaction: unexpected response (expected object)"
            )
        return data

    def post_roster_transaction(
        self,
        member_id: str,
        team_id: int,
        scoring_period_id: int,
        moves: list,
        on_waivers: bool = False,
    ) -> dict:
        """Submit ONE add/drop transaction (an approval-gated roster edit).

        ``moves`` are dicts ``{"action": "ADD" | "DROP", "playerId":
        int}``; the wire items are stamped here — ADD moves run pool
        (team 0) -> ``team_id``, DROP moves run ``team_id`` -> pool —
        so callers cannot smuggle in any other move type. The
        transaction ``type`` is ``FREEAGENT`` for a straight free-agent
        edit and ``WAIVER`` (with ``bidAmount`` 0; FAAB bidding is not
        supported) when the add target is on waivers, mirroring the
        transaction types the ``mTransactions2`` read payload reports
        for these moves. A drop with no add is ``ROSTER``, which is also
        how ``mTransactions2`` reports it once executed. This method only ever runs behind the
        propose -> approve gate in espn/roster_edits.py.

        Returns ESPN's transaction response. Raises EspnAuthError when
        the cookies are dead and EspnError on any other failure.
        """
        items = []
        for move in moves:
            action = move.get("action")
            player_id = move.get("playerId")
            if action == "ADD":
                items.append(
                    {
                        "playerId": player_id,
                        "type": "ADD",
                        "fromTeamId": 0,
                        "toTeamId": team_id,
                    }
                )
            elif action == "DROP":
                items.append(
                    {
                        "playerId": player_id,
                        "type": "DROP",
                        "fromTeamId": team_id,
                        "toTeamId": 0,
                    }
                )
            else:
                raise EspnError(
                    f"unsupported roster move action: {action!r}"
                )
        if not items:
            raise EspnError("roster transaction has no moves")
        drop_only = all(item["type"] == "DROP" for item in items)
        body = {
            "isLeagueManager": False,
            "memberId": member_id,
            "scoringPeriodId": scoring_period_id,
            "teamId": team_id,
            "type": "WAIVER" if on_waivers else "FREEAGENT",
            "items": items,
        }
        if drop_only:
            # ESPN rejects a FREEAGENT transaction with no ADD. Its web
            # app's dropPlayers sends ROSTER / EXECUTE, and its DROP items
            # name only the dropping team.
            body["type"] = "ROSTER"
            body["executionType"] = "EXECUTE"
            for item in items:
                del item["toTeamId"]
        elif on_waivers:
            body["bidAmount"] = 0
        data = self._post(
            self.transactions_url(), body, what="ESPN roster transaction"
        )
        if not isinstance(data, dict):
            raise EspnWriteUnknown(
                "ESPN roster transaction: unexpected response (expected object)"
            )
        return data

    def post_trade_transaction(
        self,
        member_id: str,
        team_id: int,
        counterparty_team_id: int,
        scoring_period_id: int,
        give_player_ids: list,
        receive_player_ids: list,
    ) -> dict:
        """Submit ONE trade offer (an approval-gated trade proposal).

        The wire items are stamped here — one ``TRADE`` item per
        player moved, give players running ``team_id`` ->
        ``counterparty_team_id`` and receive players running back —
        so callers cannot smuggle in any other move type. The item
        shape mirrors what the ``mTransactions2`` read payload
        reports for an executed trade, and the envelope mirrors
        :meth:`post_roster_transaction`'s. Submitting OFFERS the
        trade: ESPN parks it for the counterparty to accept or
        decline, so an accepted submission is an open offer, not an
        executed swap. This method only ever runs behind the
        propose -> approve gate in espn/trades.py.

        ASSUMPTION (flagged for live verification): the read payload
        proves the item shape and the transaction ``type``, but no
        captured fixture shows a trade SUBMISSION envelope — if ESPN
        requires a trade-specific envelope field beyond the shared
        one, the first live offer will surface it as a rejection,
        recorded on the proposal. Do not "fix" this by guessing
        fields here.

        Returns ESPN's transaction response. Raises EspnAuthError
        when the cookies are dead and EspnError on any other failure.
        """
        items = []
        for player_id in give_player_ids or []:
            items.append(
                {
                    "playerId": player_id,
                    "type": "TRADE",
                    "fromTeamId": team_id,
                    "toTeamId": counterparty_team_id,
                }
            )
        for player_id in receive_player_ids or []:
            items.append(
                {
                    "playerId": player_id,
                    "type": "TRADE",
                    "fromTeamId": counterparty_team_id,
                    "toTeamId": team_id,
                }
            )
        if not items:
            raise EspnError("trade transaction has no players")
        body = {
            "isLeagueManager": False,
            "memberId": member_id,
            "scoringPeriodId": scoring_period_id,
            "teamId": team_id,
            "type": "TRADE",
            "items": items,
        }
        data = self._post(
            self.transactions_url(), body, what="ESPN trade transaction"
        )
        if not isinstance(data, dict):
            raise EspnWriteUnknown(
                "ESPN trade transaction: unexpected response (expected object)"
            )
        return data

    # -- onboarding (static; no account state) ------------------------------
    @staticmethod
    def probe(espn_s2, swid, league_id, season) -> dict:
        """Validate cookies against a league before storing them.

        Constructs a client and returns ``get_league(["mSettings",
        "mTeam"])``; raises EspnAuthError / EspnError if the cookies
        don't work, so only working credentials are ever stored.
        """
        client = EspnClient(espn_s2, swid, league_id, season)
        return client.get_league(["mSettings", "mTeam"])
