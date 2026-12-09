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
    The filter can also scope the returned stat splits to one
    scoring period (``filterStatsForScoringPeriodIds``) — that is
    where per-day projections live when the league payload's roster
    entries carry none (see :meth:`EspnClient.get_players_for_period`).
    In-season this route ignores the filter and returns every player.
  - League players: ``GET /seasons/{season}/segments/0/leagues/{league_id}
    ?view=kona_player_info`` with the same ``X-Fantasy-Filter`` header;
    the response is an object whose ``players`` array carries the rich
    nested entries (stats, ownership, onTeamId). The filter is honoured
    here (see :meth:`EspnClient.get_league_players_for_period`).
  - Lineup moves (v2): ``POST .../leagues/{league_id}/transactions/``
    on the write host with a ``ROSTER`` / ``FUTURE_ROSTER`` transaction whose items are
    ``LINEUP`` moves (playerId, fromLineupSlotId, toLineupSlotId).
  - Free-agent swaps: the same endpoint with a ``FREEAGENT`` transaction
    holding an ``ADD`` and optional ``DROP``; a standalone drop uses ``ROSTER``. Used only by
    ``courtside swap --apply`` after explicit approval. There are no
    trade or waiver-claim methods anywhere in this module.

Auth is cookie-based: the user's ``espn_s2`` and ``SWID`` cookies are
sent as a single ``Cookie`` header (``SWID`` is passed through verbatim —
it contains braces). There is no refresh flow: when the cookies expire
ESPN answers 401/403, or a 200 whose body is an HTML login page instead
of JSON. Both raise EspnAuthError — the user must re-onboard with fresh
espn_s2/SWID cookies, and the client never returns the HTML as data.

One EspnClient instance = one ESPN account / one league. GETs share a
credential-scoped persistent cache and host limiter. Cookies are never logged.
"""

from __future__ import annotations

import json
from contextlib import contextmanager
import random
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

API_BASE = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/fba"
WRITE_API_BASE = "https://lm-api-writes.fantasy.espn.com/apis/v3/games/fba"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MIN_GAP_S = 1.0

# Seconds a non-fresh reader may reuse today's league snapshot; matches roster_watch.POLL_SECONDS.
LEAGUE_TTL = 240
AUTH_EXPIRED_MESSAGE = (
    "ESPN cookies expired or were rejected; re-onboard with fresh "
    "espn_s2/SWID cookies to continue"
)


class EspnError(Exception):
    """Non-auth ESPN API failure (carries HTTP status when known)."""

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


class EspnAuthError(EspnError):
    """The stored cookies are expired/rejected — the user must re-onboard."""


REQUIRED_SETTINGS = ('acquisitionSettings', 'rosterSettings', 'scoringSettings')


def complete_settings(data):
    settings = data.get('settings') if isinstance(data, dict) else None
    return isinstance(settings, dict) and all(isinstance(settings.get(k), dict) for k in REQUIRED_SETTINGS)


class EspnClient:
    """Authenticated ESPN Fantasy access for a single league.

    Reads plus lineup moves and approved free-agent swaps; see the
    module docstring.
    """

    def __init__(self, espn_s2: str, swid: str, league_id: int, season: int):
        self._espn_s2 = (espn_s2 or "").strip()
        self._swid = (swid or "").strip()
        self.league_id = league_id
        self.season = season
        self._lock = threading.Lock()
        self._last_call_at = 0.0
        self._read_state = threading.local()

    # -- internals ---------------------------------------------------------
    def _pace(self) -> None:
        with self._lock:
            # Never below MIN_GAP_S; up to 50% extra so calls don't land on a fixed beat.
            gap = MIN_GAP_S + random.uniform(0, MIN_GAP_S / 2)
            wait = gap - (time.monotonic() - self._last_call_at)
            if wait > 0:
                time.sleep(wait)
            self._last_call_at = time.monotonic()

    def _headers(self, extra: dict | None = None) -> dict:
        headers = {
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
            "Cookie": f"espn_s2={self._espn_s2}; SWID={self._swid}",
        }
        if extra:
            headers.update(extra)
        return headers

    def _get(self, url: str, headers: dict | None = None, what: str = "ESPN request"):
        """One paced GET round-trip; returns the parsed JSON body.

        Maps every failure mode onto EspnError / EspnAuthError: 401/403
        and HTML-login 200s are auth failures (re-onboard), other HTTP
        errors carry their status, and non-JSON bodies are never
        returned as data.
        """
        from .reads import fantasy_json
        ttl = 900 if what == 'ESPN available players' else 300 if what == 'ESPN activity' else 60
        return fantasy_json(url, self._headers(headers), fresh=self.read_fresh, ttl=ttl)

    @property
    def read_fresh(self):
        return getattr(self._read_state, 'fresh', False)

    @read_fresh.setter
    def read_fresh(self, value):
        self._read_state.fresh = value

    @contextmanager
    def fresh_reads(self):
        """Bypass cached/coalesced GETs for transaction preview and verification."""
        previous = self.read_fresh
        self.read_fresh = True
        try:
            yield self
        finally:
            self.read_fresh = previous

    def _post(self, url: str, body: dict, what: str = "ESPN write"):
        from .reads import gateway, auth_scope
        scope = auth_scope(self._headers()['Cookie'])
        gateway().invalidate(scope)
        try:
            return self._post_once(url, body, what)
        finally:
            gateway().invalidate(scope)

    def _post_once(self, url: str, body: dict, what: str = "ESPN write"):
        """One paced POST round-trip; returns the parsed JSON body.

        Same failure mapping as :meth:`_get`: 401/403 and HTML-login
        200s are auth failures (re-onboard), other HTTP errors carry
        their status, and non-JSON bodies are never returned as data.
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
            if e.code in (401, 403):
                raise EspnAuthError(
                    f"{what} -> {e.code}: {AUTH_EXPIRED_MESSAGE}", status=e.code
                ) from e
            try:
                detail = e.read().decode("utf-8", errors="replace")[:200]
            except Exception:
                detail = ""
            raise EspnError(f"{what} -> {e.code} {detail}", status=e.code) from e
        except urllib.error.URLError as e:
            raise EspnError(f"{what}: network error {e}") from e
        text = raw.strip()
        if not text:
            return {}
        try:
            return json.loads(text)
        except json.JSONDecodeError as e:
            lowered = text.lower()
            if text.startswith("<") or "<html" in lowered or "login" in lowered:
                raise EspnAuthError(f"{what}: {AUTH_EXPIRED_MESSAGE}") from e
            raise EspnError(f"ESPN returned non-JSON: {e}") from e

    # -- public read API ----------------------------------------------------
    def get_image(self, url: str) -> bytes:
        """Fetch a bounded HTTPS image; never forward ESPN cookies on redirects."""
        target = urllib.parse.urlsplit(url)
        if (target.scheme != 'https' or not target.hostname or target.username is not None
                or target.password is not None):
            raise ValueError('Invalid image URL')

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        from .reads import gateway
        headers = self._headers({'Accept': '*/*'})
        if not (target.hostname == 'espn.com' or target.hostname.endswith('.espn.com')):
            headers.pop('Cookie')
        from .read_gateway import GatewayError
        try:
            return gateway().get(url, headers=headers, host='image', endpoint='image', ttl=86400,
                scope='', timeout=20, decode=lambda raw: raw, result_type='bytes',
                max_bytes=2*1024*1024, opener=urllib.request.build_opener(NoRedirect()).open)
        except GatewayError as error:
            if 'size limit' in str(error):
                raise ValueError('Image too large') from error
            raise OSError('Image read unavailable') from error

    def league_url(self) -> str:
        return (
            f"{API_BASE}/seasons/{self.season}/segments/0"
            f"/leagues/{self.league_id}"
        )

    def get_league(self, views: list[str], scoring_period_id: int | None = None, *, final=False,
                   refresh=False) -> dict:
        """League payload merged across the requested views.

        ``views`` are sent as repeated ``view`` query params; ESPN
        returns one merged JSON object for all of them. When
        ``scoring_period_id`` is given it rides along as a query param
        and ESPN scopes the roster to that day — that is how lineups
        for future days are read (and verified) in advance.
        """
        if not self.read_fresh and 'mRoster' in views and 'mSettings' in views:
            from .reads import fantasy_json
            # The monitoring base snapshot is identical across all four workers
            # and /today. Static views travel separately once per day.
            static = fantasy_json(self.league_url()+'?view=mSettings&view=mDraftDetail',
                                  self._headers(), ttl=86400)
            dynamic_views = ['mTeam', 'mRoster', 'mMatchupScore', 'mScoreboard']
            params = [('view', view) for view in dynamic_views]
            if scoring_period_id is not None:
                params.append(('scoringPeriodId', scoring_period_id))
            def validate_period(data):
                if final and (not isinstance(data, dict) or data.get('scoringPeriodId') != scoring_period_id
                              or data.get('seasonId') != self.season):
                    raise EspnError('ESPN returned the wrong historical scoring period or season')
            # Today's snapshot lives LEAGUE_TTL: the roster watcher rereads it (refresh=True) every
            # four minutes, every minute while the app is open, so workers share its read instead of
            # each spending one. Transaction paths read fresh and never see it.
            dynamic = fantasy_json(self.league_url()+'?'+urllib.parse.urlencode(params), self._headers(),
                                   refresh=refresh and scoring_period_id is None,
                                   ttl=None if final else 900 if scoring_period_id is not None else LEAGUE_TTL,
                                   validate=validate_period)
            if not isinstance(dynamic, dict) or not isinstance(static, dict):
                raise EspnError('ESPN league: unexpected response (expected object)')
            static_fields = {k: static[k] for k in ('settings', 'draftDetail') if k in static}
            # ESPN's dynamic views carry a partial settings object; it must not replace the full one.
            settings = {**(dynamic.get('settings') or {}), **(static.get('settings') or {})}
            return {**dynamic, **static_fields, **({'settings': settings} if settings else {})}
        url = self.league_url()
        params = [("view", view) for view in views]
        if scoring_period_id is not None:
            params.append(("scoringPeriodId", scoring_period_id))
        if params:
            url += "?" + urllib.parse.urlencode(params)
        data = self._get(url, what="ESPN league")
        if not isinstance(data, dict):
            raise EspnError("ESPN league: unexpected response (expected object)")
        if 'mSettings' in views and 'mRoster' in views and not complete_settings(data):
            # Combined with roster views, ESPN returns settings without acquisition/roster rules.
            alone = self._get(self.league_url()+'?view=mSettings', what="ESPN league settings")
            if isinstance(alone, dict) and isinstance(alone.get('settings'), dict):
                data = {**data, 'settings': {**(data.get('settings') or {}), **alone['settings']}}
        return data

    def get_final_league(self, views, scoring_period_id):
        """Only callers with a verified finalized past slate use permanence."""
        return self.get_league(views, scoring_period_id, final=True)

    def _fetch_players(self, players_filter: dict) -> list:
        """One kona_player_info fetch with the given filter document."""
        url = (
            f"{API_BASE}/seasons/{self.season}/players"
            "?view=kona_player_info"
        )
        data = self._get(
            url,
            headers={"X-Fantasy-Filter": json.dumps(players_filter)},
            what="ESPN players",
        )
        if not isinstance(data, list):
            raise EspnError("ESPN players: unexpected response (expected list)")
        return data

    def get_waiver_transactions(self, scoring_period_id: int) -> list:
        """Every waiver claim ESPN keeps for one scoring period, other teams' included once processed:
        EXECUTED for the winner, FAILED_* for the losing bids, PENDING only for our own unprocessed claims.
        Read-only. A claim can appear in more than one period; callers dedupe by its id."""
        filters = {"transactions": {"filterType": {"value": ["WAIVER", "WAIVER_ERROR"]}}}
        data = self._get(self.league_url() + f"?view=mTransactions2&scoringPeriodId={int(scoring_period_id)}",
                         headers={"X-Fantasy-Filter": json.dumps(filters)}, what="ESPN waiver transactions")
        if not isinstance(data, dict):
            raise EspnError("ESPN waiver transactions: unexpected response (expected object)")
        return [t for t in data.get("transactions") or [] if isinstance(t, dict)]

    def get_activity(self, offset=0, limit=100):
        filters = {"topics": {"filterType": {"value": ["ACTIVITY_TRANSACTIONS"]},
                   "limit": limit, "offset": offset, "limitPerMessageSet": {"value": 25},
                   "sortMessageDate": {"sortPriority": 1, "sortAsc": False},
                   "sortFor": {"sortPriority": 2, "sortAsc": False},
                   "filterIncludeMessageTypeIds": {"value": [178, 180, 179, 181, 188, 239, 244]}}}
        data = self._get(self.league_url()+"/communication/?view=kona_league_communication",
                         headers={"X-Fantasy-Filter": json.dumps(filters)}, what="ESPN activity")
        if not isinstance(data, dict) or not isinstance(data.get("topics"), list):
            raise EspnError("ESPN activity: missing topics")
        return data["topics"]

    def get_available_players(self, limit=100, offset=0, ids=None):
        filters = {"players": {"filterStatus": {"value": ["FREEAGENT", "WAIVERS"]},
                   "limit": limit, "offset": offset,
                   "sortPercOwned": {"sortPriority": 1, "sortAsc": False}}}
        if ids:
            filters["players"]["filterIds"] = {"value": list(ids)}
        data = self._get(self.league_url()+"?view=kona_player_info",
                         headers={"X-Fantasy-Filter": json.dumps(filters)}, what="ESPN available players")
        if not isinstance(data, dict) or not isinstance(data.get("players"), list):
            raise EspnError("ESPN available players: missing players")
        return data["players"]

    def get_players(self, limit: int = 300) -> list:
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
            }
        )

    def get_players_for_period(
        self, scoring_period_id: int, limit: int = 1000
    ) -> list:
        """Kona player entries with stat splits for ONE scoring period.

        ``filterStatsForScoringPeriodIds`` scopes each player's
        ``stats`` to the requested day, so projected splits
        (statSourceId 1) come back keyed by that scoringPeriodId.
        This is the lineup schedule gate's projection source when the
        period-scoped roster payload carries no per-period projected
        splits (the preseason shape: ESPN publishes none there). The
        gate only needs pro-team coverage — one projected player per
        team registers the team — so a generous ownership-sorted limit
        suffices: every team's most-owned players sit far inside it.
        """
        return self._fetch_players(
            {
                "players": {
                    "filterStatsForScoringPeriodIds": {
                        "value": [int(scoring_period_id)]
                    },
                    "limit": limit,
                    "sortPercOwned": {"sortPriority": 1, "sortAsc": False},
                }
            }
        )

    # League-scoped kona reads, ported from Cozy Commons 24c7a63 (#175,
    # warnerktsang). Courtside's read gateway owns caching, so upstream's
    # later max_age parameter (e979f8a) is not carried.
    def _fetch_league_players(self, players_filter: dict) -> list:
        """One league-scoped kona_player_info fetch with the given filter.

        The kona view rides on the LEAGUE URL; the response is the
        league object (in practice just a ``players`` key) whose
        ``players`` array holds the nested entries.
        """
        url = self.league_url() + "?view=kona_player_info"
        data = self._get(
            url,
            headers={"X-Fantasy-Filter": json.dumps(players_filter)},
            what="ESPN league players",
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
        return players

    def get_league_players(self, limit: int = 1000) -> list:
        """Player entries for THIS league, sorted by percent owned (desc).

        The league-scoped kona view is the rich player source: entries
        are nested (``{id, onTeamId, player}``) and each ``player``
        carries ``stats``, ``ownership`` and ``eligibleSlots``. The
        ``X-Fantasy-Filter`` header is honoured here, so limit and sort
        apply. Without a filter the view serves only a 50-entry default
        page, so the filter is not optional.

        Do NOT "simplify" this back to :meth:`get_players`: the
        season-wide players route ignores the filter header in-season.
        """
        return self._fetch_league_players(
            {
                "players": {
                    "limit": limit,
                    "sortPercOwned": {"sortPriority": 1, "sortAsc": False},
                }
            }
        )

    def get_league_players_for_period(
        self, scoring_period_id: int, limit: int = 1000
    ) -> list:
        """League-kona entries with stat splits for ONE scoring period.

        ``filterStatsForScoringPeriodIds`` on the league URL scopes each
        player's ``stats`` to that day. The ``scoringPeriodId`` query
        param does not scope kona stats, so the filter document is the
        only scoping mechanism. The season-wide ``/players`` route
        stopped honoring ``limit`` and this filter in-season (Nov 2026:
        every player with every daily split, ~27 MB, past the read
        gateway's 16 MiB cap), so the lineup schedule gate reads here.
        Learned backfill keeps the season route.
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
            }
        )

    # -- writes: lineup moves and approved free-agent swaps ----------------
    def transactions_url(self) -> str:
        return (
            f"{WRITE_API_BASE}/seasons/{self.season}/segments/0"
            f"/leagues/{self.league_id}/transactions/"
        )

    def post_lineup_transaction(
        self, member_id: str, team_id: int, scoring_period_id: int, items: list, future: bool = False
    ) -> dict:
        """Submit one current/future roster transaction made only of LINEUP moves.

        ``items`` are dicts with ``playerId``, ``fromLineupSlotId`` and
        ``toLineupSlotId``; the ``type: "LINEUP"`` marker is stamped
        here so callers cannot smuggle in any other move type.

        Returns ESPN's transaction response. Raises EspnAuthError when
        the cookies are dead (callers record that as a conflict-level
        event and stop) and EspnError on any other failure.
        """
        if not isinstance(future, bool):
            raise ValueError("future must be a boolean")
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
            "type": "FUTURE_ROSTER" if future else "ROSTER",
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

    def post_free_agent_swap(
        self, member_id: str, team_id: int, scoring_period_id: int, add_id: int | None, drop_id: int | None
    ) -> dict:
        """Submit a free-agent add, drop, or paired move (never a waiver claim)."""
        body = {
            "isLeagueManager": False,
            "memberId": member_id,
            "scoringPeriodId": scoring_period_id,
            "teamId": team_id,
            "type": "ROSTER" if add_id is None else "FREEAGENT",
            "executionType": "EXECUTE",
            # Keep paired/add-only bodies unchanged. ESPN's dropPlayers uses ROSTER and
            # only fromTeamId on its DROP item (docs/roster-swap.md#drop-only-wire-evidence).
            "items": [
                {"playerId": add_id, "type": "ADD", "fromTeamId": 0, "toTeamId": team_id},
                {"playerId": drop_id, "type": "DROP", "fromTeamId": team_id, "toTeamId": 0},
            ],
        }
        body["items"] = [item for item in body["items"] if item["playerId"] is not None]
        if not body["items"]:
            raise ValueError("at least one add or drop is required")
        if add_id is None:
            del body["items"][0]["toTeamId"]
        data = self._post(
            self.transactions_url(), body, what="ESPN free-agent swap"
        )
        if not isinstance(data, dict):
            raise EspnError(
                "ESPN free-agent swap: unexpected response (expected object)"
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
        with client.fresh_reads():
            return client.get_league(["mSettings", "mTeam"])
