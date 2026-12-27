"""Dice API routes: profiles, matches, and leaderboards."""

from __future__ import annotations

from commons_roles import user_role

import json
import logging
import uuid
from datetime import datetime, timezone
from threading import Lock
from types import SimpleNamespace
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Body, Depends, Header, HTTPException, Query, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import ValidationError

from route_usage import mark_verified_user
from session_auth import confirm_live, local_user, verify_local
from supabase_jwt import InvalidToken, SessionUser, VerificationUnavailable

from dice.rating_deviation import INITIAL_RATING_DEVIATION
from dice.anonymity import anonymizer_for, dump, scrub_live_match
from dice.notifications import notify_ranked_game
from dice.feature_access import DiceFeature, feature_state, feature_states
from dice.duo_repository import duo_ids, get_best_partner, get_duo_detail, list_duo_ladder
from dice.live_probability import MODEL_ID, MODEL_VERSION, project_live_history, project_live_projection
from dice.live_service import append_command, create_live_match, read_live_snapshot, set_membership
from dice.live_types import DiceLiveError, DiceLiveProjection, SavedRules
from dice.live_pregame import pregame_probability as _pregame_probability
from dice.stats_summary import compute_live_ui_hints, compute_stats_summary
from dice.throw_odds import MODEL_ID as THROW_MODEL_ID, MODEL_VERSION as THROW_MODEL_VERSION, current_win_probability
from dice.throw_odds_report import compare_live_odds
from dice.throw_records import throw_history_for_match
from dice.virtual_currency import (
    fixed_winner_selections,
    reconcile_match_winner_markets,
    tournament_virtual_leaderboard,
)
from dice.repository import (
    add_finalist,
    add_scheduled_match,
    create_comment,
    create_game,
    create_tournament,
    delete_comment,
    delete_game,
    delete_live_match,
    sync_live_result_rating,
    delete_scheduled_match,
    delete_tournament,
    enroll_in_tournament,
    get_comment,
    get_game,
    get_head_to_head,
    get_live_result,
    has_pending_live_rating_repair,
    get_game_source_live_match_id,
    get_or_create_profile,
    get_profile,
    get_rating_progress,
    get_tournament,
    list_comments,
    list_elo_leaderboard,
    list_games,
    list_games_for_user,
    list_photos,
    list_self_sink_leaderboard,
    list_sink_leaderboard,
    list_tournaments,
    game_delete_was_committed,
    remove_finalist,
    record_live_rating_repair_failure,
    resolve_bracket_match,
    search_profiles,
    set_bracket_teams,
    unenroll_from_tournament,
    update_game,
    update_profile,
    update_scheduled_match,
    update_tournament,
)
from dice.schemas import (
    AddFinalistRequest,
    CreateCommentRequest,
    CreateGameRequest,
    CreateScheduledMatchRequest,
    CreateTournamentRequest,
    DiceGame,
    DuoDetailOut,
    DuoLadderOut,
    DuoSummary,
    DiceFeatureState,
    DiceFeatures,
    DiceFeatureUpdate,
    DiceProfile,
    DiceStatsSummaryOut,
    DiceTournament,
    EnrollRequest,
    GameComment,
    LeaderboardEntry,
    RatingProgress,
    ResolveBracketMatchRequest,
    SelfSinkEntry,
    SetBracketTeamsRequest,
    SinkEntry,
    UpdateGameRequest,
    UpdateDiceFeatureRequest,
    UpdateMyDiceFeatureRequest,
    UpdateProfileRequest,
    UpdateScheduledMatchRequest,
    UpdateTournamentRequest,
    LiveCommandRequest,
    LiveCommandMetricRequest,
    LiveCreateRequest,
    LiveMatchDetailOut,
    LiveMatchOut,
    LiveSettingsRequest,
    LiveMembershipOut,
    LiveReceiptOut,
    LivePredictionOut,
    LivePulseOut,
    LivePulsePointOut,
    LivePulseVirtualOut,
    ThrowOddsOut,
    ThrowOddsReportOut,
    VirtualBankrollOut,
    VirtualLeaderboardEntry,
    VirtualMarketOut,
    VirtualMarketCreateRequest,
    VirtualPickOut,
    VirtualPickRequest,
)

# Keep the existing 403 contract when FastAPI changes its default bearer errors.
_security = HTTPBearer(auto_error=False)
_live_security = HTTPBearer(auto_error=False)
_optional_security = HTTPBearer(auto_error=False)


class AuthedUser:
    def __init__(self, user_id: str, email: str, metadata: dict, role: str = "member",
                 is_anonymous: bool = False):
        self.user_id = user_id
        self.email = email
        self.metadata = metadata or {}
        self.role = role
        self.is_anonymous = is_anonymous

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"


_BAD_TOKEN = "Invalid authentication token"


def _authed(request: Request, user: SessionUser) -> AuthedUser:
    """The role is read from the database on every request, never from the token."""
    mark_verified_user(request, user)
    return AuthedUser(user.id, user.email or "", user.user_metadata,
                      user_role(request.app.state.supabase, user.id), user.is_anonymous)


def require_authenticated_user(
    request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(_security)
) -> AuthedUser:
    if credentials is None:
        scheme, _, value = request.headers.get("Authorization", "").partition(" ")
        detail = "Invalid authentication credentials" if scheme and value else "Not authenticated"
        raise HTTPException(status_code=403, detail=detail)
    return _authed(request, local_user(request, credentials.credentials, expired=_BAD_TOKEN))


def confirm_live_session(
    request: Request,
    auth: AuthedUser = Depends(require_authenticated_user),
    credentials: HTTPAuthorizationCredentials | None = Depends(_security),
) -> AuthedUser:
    """For admin changes to other people's data, which a revoked session must not make."""
    confirm_live(request.app.state.supabase, credentials.credentials, auth.user_id, expired=_BAD_TOKEN)
    return auth


def get_optional_authenticated_user(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_optional_security),
) -> AuthedUser | None:
    if credentials is None:
        return None
    try:
        user = verify_local(request.app.state, credentials.credentials)
    except (InvalidToken, VerificationUnavailable):
        return None  # These pages are public; show the signed-out view.
    return _authed(request, user)


def _assert_can_edit_game(game: DiceGame, auth: AuthedUser) -> None:
    if auth.is_admin:
        return
    if game.created_by == auth.user_id:
        return
    if any(p.user_id == auth.user_id for p in game.players):
        return
    raise HTTPException(
        status_code=403,
        detail="Only a participant, the creator, or an admin can edit or delete this game",
    )


def _assert_manual_game_mutation_allowed(request: Request, game_id: str) -> None:
    if get_game_source_live_match_id(request.app.state.supabase, game_id):
        raise HTTPException(status_code=409, detail={
            "code": "dice_game.live_result_requires_referee_correction",
            "message": "This game came from the live referee. Correct it from the referee view before changing it.",
        })


def _assert_can_delete_comment(comment_user_id: str, auth: AuthedUser) -> None:
    if auth.is_admin or comment_user_id == auth.user_id:
        return
    raise HTTPException(status_code=403, detail="Only the author or an admin can delete this comment")


def _assert_can_edit_tournament(tournament: DiceTournament, auth: AuthedUser) -> None:
    if auth.is_admin:
        return
    if any(h.user_id == auth.user_id for h in tournament.hosts):
        return
    raise HTTPException(status_code=403, detail="Only a host or an admin can edit or delete this tournament")


router = APIRouter()
logger = logging.getLogger(__name__)
_live_settings_lock = Lock()


def require_live_authenticated_user(
    request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(_live_security)
) -> AuthedUser:
    if credentials is None:
        raise HTTPException(status_code=401, detail=_BAD_TOKEN)
    return _authed(request, local_user(request, credentials.credentials, expired=_BAD_TOKEN))


def _require_live(request: Request, auth: AuthedUser) -> None:
    if not get_profile(request.app.state.supabase, auth.user_id):
        raise HTTPException(status_code=403, detail="dice_live.profile_required")


def _live_row(request: Request, match_id: str) -> dict:
    rows = request.app.state.supabase_admin.table("dice_live_matches").select("*").eq("id", match_id).limit(1).execute().data or []
    rows = [row for row in rows if not row.get("deleted_at")]
    if not rows:
        raise HTTPException(status_code=404, detail="dice_live.match_not_found")
    return rows[0]


def _live_snapshot(request: Request, match_id: str) -> dict:
    row = read_live_snapshot(request.app.state.supabase_admin, match_id)
    if row is None:
        raise HTTPException(status_code=404, detail="dice_live.match_not_found")
    return row


def _set_live_ranked(request: Request, match_id: str, ranked: bool) -> str:
    client = request.app.state.supabase_admin
    clear_cache = getattr(client, "clear_cache", None)
    try:
        result = client.rpc(
            "dice_live_set_ranked", {"p_match_id": match_id, "p_ranked": ranked}
        ).execute().data
    finally:
        if callable(clear_cache):
            clear_cache()
    return result.get("status") if isinstance(result, dict) else "missing"


def _live_settings_conflict(error: Exception) -> bool:
    raw = str(error)
    code = str(getattr(error, "code", ""))
    return code in {"40001", "55P03", "504"} or any(marker in raw for marker in (
        "dice_rating.source_changed", "lock timeout", "upstream server is timing out", "'code': 504",
    ))


def _repair_pending_live_rating(request: Request, match_id: str) -> None:
    try:
        if not has_pending_live_rating_repair(request.app.state.supabase_admin, match_id):
            return
        sync_live_result_rating(request.app.state.supabase_admin, match_id, bounded=True)
    except Exception as error:  # noqa: BLE001 - transport errors vary
        logger.exception("Dice live rating repair failed for match %s", match_id)
        _note_live_rating_repair_failure(request, match_id, error)


def _note_live_rating_repair_failure(request: Request, match_id: str, error: Exception) -> None:
    try:
        record_live_rating_repair_failure(request.app.state.supabase_admin, match_id, error)
    except Exception:  # noqa: BLE001 - the durable queue already exists
        logger.exception("Could not annotate Dice live rating repair for match %s", match_id)


def _live_pulse_virtual(request: Request, match_id: str, user_id: str) -> LivePulseVirtualOut | None:
    markets = (
        request.app.state.supabase_admin.table("dice_virtual_markets")
        .select("*")
        .eq("live_match_id", match_id)
        .eq("kind", "match_winner")
        .limit(1)
        .execute()
        .data
        or []
    )
    if not markets:
        return None
    market = VirtualMarketOut.model_validate(markets[0])
    picks = (
        request.app.state.supabase_admin.table("dice_virtual_picks")
        .select("*")
        .eq("market_id", market.id)
        .eq("user_id", user_id)
        .limit(1)
        .execute()
        .data
        or []
    )
    pick = VirtualPickOut.model_validate(picks[0]) if picks else None
    standing = None
    field_size = None
    try:
        leaderboard = tournament_virtual_leaderboard(request.app.state.supabase_admin, market.tournament_id)
        field_size = len(leaderboard)
        standing = next((entry for entry in leaderboard if entry["user_id"] == user_id), None)
    except Exception:
        logger.warning("Live pulse standings unavailable", exc_info=True)
    return LivePulseVirtualOut(
        tournament_id=market.tournament_id,
        market=market,
        pick=pick,
        balance=standing["balance"] if standing else None,
        rank=standing["rank"] if standing else None,
        field_size=field_size,
    )


def _live_output(request: Request, row: dict, *, detail: bool = False):
    refs = request.app.state.supabase_admin.table("dice_live_referees").select("*").eq("match_id", row["id"]).execute().data or []
    data = {key: row[key] for key in ("id", "created_by", "created_at", "team_order", "teams", "rules_snapshot", "version", "status", "score", "detail_coverage", "projection")}
    data["ranked"] = row.get("ranked", False)
    roster_ids = list(dict.fromkeys(
        player_id for team_id in row["team_order"] for player_id in row["teams"][team_id]
    ))
    profiles = (request.app.state.supabase_admin.table("dice_profiles")
        .select("user_id, display_name, avatar_url, elo_rating, games_played, wins, losses, sinks, self_sinks")
        .in_("user_id", roster_ids).execute().data or [])
    data["player_names"] = {
        profile["user_id"]: profile["display_name"] for profile in profiles
        if profile.get("display_name")
    }
    data["player_avatars"] = {
        profile["user_id"]: profile["avatar_url"] for profile in profiles
        if profile.get("avatar_url")
    }
    data["player_stats"] = {
        profile["user_id"]: {
            key: profile.get(key, 0)
            for key in ("elo_rating", "games_played", "wins", "losses", "sinks", "self_sinks")
        }
        for profile in profiles
    }
    data["referees"] = refs
    if detail:
        events = row["events"]
        data["events"] = events
        data["ui_hints"] = compute_live_ui_hints(row, events)
        return LiveMatchDetailOut.model_validate(data)
    return LiveMatchOut.model_validate(data)


def _command_error(error: Exception) -> HTTPException:
    if isinstance(error, ValidationError):
        detail = error.errors()[0]
        message = detail.get("msg", "invalid command")
        if message.startswith("Value error, "):
            message = message.removeprefix("Value error, ")
        return HTTPException(status_code=422, detail={
            "code": "dice_live.invalid_command", "message": message
        })
    raw = getattr(error, "message", str(error))
    if "stale_version" in raw:
        details = getattr(error, "details", "") or ""
        try:
            details = json.loads(details)
        except (TypeError, json.JSONDecodeError):
            details = {}
        return HTTPException(status_code=409, detail={"code": "dice_live.stale_version", **details})
    if "command_id_conflict" in raw:
        return HTTPException(status_code=409, detail={"code": "dice_live.command_id_conflict"})
    if "referee_not_joined" in raw:
        return HTTPException(status_code=403, detail={"code": "dice_live.referee_not_joined"})
    if "match_not_found" in raw:
        return HTTPException(status_code=404, detail={"code": "dice_live.match_not_found"})
    return HTTPException(status_code=422, detail={"code": getattr(error, "code", "dice_live.invalid_command"), "message": str(error)})


@router.post("/live/games", response_model=LiveMatchOut)
def post_live_game(
    request: Request,
    payload: LiveCreateRequest,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    auth: AuthedUser = Depends(require_live_authenticated_user),
):
    _require_live(request, auth)
    try:
        row = create_live_match(
            request.app.state.supabase_admin, auth.user_id, payload.team_order,
            payload.teams, payload.rules_snapshot, payload.ranked,
            creation_id=idempotency_key or str(uuid.uuid4()),
        )
    except DiceLiveError as error:
        raise HTTPException(status_code=422, detail={"code": error.code, "message": error.message})
    except ValueError as error:
        status = 409 if "idempotency key conflicts" in str(error) else 400
        raise HTTPException(status_code=status, detail=str(error))
    return _live_output(request, row)


@router.get("/live/games", response_model=list[LiveMatchOut])
def get_live_games(request: Request, state: Literal["ongoing"] = Query("ongoing"), auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    rows = request.app.state.supabase_admin.table("dice_live_matches").select("*").in_("status", ["active", "awaiting_replay", "ready_to_finish"]).order("updated_at", desc=True).execute().data or []
    rows = [row for row in rows if not row.get("deleted_at")]
    return [_live_output(request, row) for row in rows]


@router.get("/live/games/{match_id}", response_model=LiveMatchDetailOut)
def get_live_game(request: Request, match_id: str, auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    _repair_pending_live_rating(request, match_id)
    row = _live_snapshot(request, match_id)
    return _finished_live_out(request, auth, row, _live_output(request, row, detail=True))


@router.put("/live/games/{match_id}/settings", response_model=LiveMatchOut)
def update_live_settings(request: Request, match_id: str, payload: LiveSettingsRequest,
                         auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    # The Supabase sync client is shared by route workers. Keep this multi-call
    # mutation serialized in-process; the database lock timeout remains the
    # cross-process backstop.
    with _live_settings_lock:
        row = _live_row(request, match_id)
        active_referee = (request.app.state.supabase_admin.table("dice_live_referees").select("user_id")
                          .eq("match_id", match_id).eq("user_id", auth.user_id).is_("left_at", "null")
                          .limit(1).execute().data or [])
        if not auth.is_admin and row["created_by"] != auth.user_id and not active_referee:
            raise HTTPException(status_code=403, detail="Only the creator, an active referee, or an admin can change result settings")
        try:
            settings_status = _set_live_ranked(request, match_id, payload.ranked)
        except Exception as error:
            if _live_settings_conflict(error):
                raise HTTPException(
                    status_code=409,
                    detail={"code": "dice_live.settings_conflict", "message": "Game settings changed; reload and try again"},
                ) from error
            raise
        if settings_status == "missing":
            raise HTTPException(status_code=404, detail="Live game not found")
        if settings_status == "official":
            try:
                sync_live_result_rating(
                    request.app.state.supabase_admin,
                    match_id,
                    payload.ranked,
                    bounded=True,
                )
            except Exception as error:
                if _live_settings_conflict(error):
                    raise HTTPException(
                        status_code=409,
                        detail={"code": "dice_live.settings_conflict", "message": "Game settings changed; reload and try again"},
                    ) from error
                raise
            # The canonical mutation updates the source match in the same database
            # transaction, so a rating change and its UI setting cannot diverge.
            updated = _live_row(request, match_id)
            return _finished_live_out(request, auth, updated, _live_output(request, updated))
        updated = _live_row(request, match_id)
        return _finished_live_out(request, auth, updated, _live_output(request, updated))


@router.get("/live/games/{match_id}/prediction", response_model=LivePredictionOut)
def get_live_prediction(request: Request, match_id: str, auth: AuthedUser = Depends(require_live_authenticated_user)):
    """Return an optional score-derived estimate from the canonical live snapshot."""
    _require_live(request, auth)
    row = _live_row(request, match_id)
    try:
        pregame_probability, pregame_source, pregame_model_id, pregame_model_version, input_timestamp = _pregame_probability(row)
        result = project_live_projection(
            DiceLiveProjection.model_validate(row["projection"]),
            SavedRules.model_validate(row["rules_snapshot"]),
            match_version=row["version"],
            # Ratings are intentionally not inferred from client input. Until the
            # versioned rating snapshot is wired, the honest prior is neutral.
            pregame_team1_probability=pregame_probability,
        )
    except (ValidationError, DiceLiveError) as error:
        raise HTTPException(status_code=422, detail={"code": "dice_live.prediction_unavailable", "message": str(error)})
    return LivePredictionOut(
        status="available",
        match_version=result.match_version,
        model_id=result.model_id,
        model_version=result.model_version,
        team1_win_probability=result.team1,
        team2_win_probability=result.team2,
        pregame_source=pregame_source,
        pregame_model_id=pregame_model_id,
        pregame_model_version=pregame_model_version,
        input_timestamp=input_timestamp,
    )


@router.get("/live/games/{match_id}/pulse", response_model=LivePulseOut)
def get_live_pulse(request: Request, match_id: str, auth: AuthedUser = Depends(require_live_authenticated_user)):
    """Return the correction-aware game story and optional personal pick context."""
    _require_live(request, auth)
    row = _live_snapshot(request, match_id)
    events = row["events"]
    try:
        pregame_probability, pregame_source, pregame_model_id, pregame_model_version, input_timestamp = _pregame_probability(row)
        match = {"match_id": row["id"], "team_order": row["team_order"], "teams": row["teams"]}
        history = project_live_history(
            match,
            row["rules_snapshot"],
            events,
            pregame_team1_probability=pregame_probability,
        )
    except (ValidationError, DiceLiveError) as error:
        raise HTTPException(
            status_code=422,
            detail={"code": "dice_live.pulse_unavailable", "message": str(error)},
        )
    try:
        virtual = _live_pulse_virtual(request, match_id, auth.user_id)
    except Exception:
        logger.warning("Live pulse pick context unavailable", exc_info=True)
        virtual = None
    throw_odds = _throw_odds(request, row, events, pregame_probability)
    return _finished_live_out(request, auth, row, LivePulseOut(
        match_version=row["version"],
        model_id=MODEL_ID,
        model_version=MODEL_VERSION,
        pregame_source=pregame_source,
        pregame_model_id=pregame_model_id,
        pregame_model_version=pregame_model_version,
        input_timestamp=input_timestamp,
        points=[LivePulsePointOut(
            match_version=point.match_version,
            score=list(point.score),
            team1_win_probability=point.team1,
            team2_win_probability=point.team2,
            swing=point.swing,
            kind=point.kind,
            outcome=point.outcome,
            thrower_id=point.thrower_id,
            fifa_finish=point.fifa_finish,
            fifa_actor_id=point.fifa_actor_id,
        ) for point in history],
        throw_odds=throw_odds,
        virtual=virtual,
    ))


def _throw_odds(request: Request, row: dict, events: list[dict], pregame: float) -> ThrowOddsOut | None:
    if row.get("status") == "completed":
        return None
    try:
        history = throw_history_for_match(request.app.state.supabase_admin, row["id"], row["created_at"])
        probability = current_win_probability(row, events, history, pregame)
    except Exception:
        logger.warning("Throw-by-throw odds unavailable", exc_info=True)
        return None
    if probability is None:
        return None
    return ThrowOddsOut(
        model_id=THROW_MODEL_ID, model_version=THROW_MODEL_VERSION, team1_win_probability=probability
    )


@router.get("/admin/live-odds-report", response_model=ThrowOddsReportOut)
def get_live_odds_report(
    request: Request, auth: AuthedUser = Depends(require_live_authenticated_user)
) -> ThrowOddsReportOut:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admins only")
    return ThrowOddsReportOut(**compare_live_odds(request.app.state.supabase_admin))


def _finished_live_out(request: Request, auth: AuthedUser, row: dict, payload):
    """Live games show real names while they are played. Once finished they are
    a recorded result: anyone who did not play in or start it, other than an
    admin, sees anonymous players aliased."""
    if row.get("status") != "completed" or auth.is_admin:
        return payload
    players = {user_id for team in (row.get("teams") or {}).values() for user_id in team or []}
    if auth.user_id in players or auth.user_id == row.get("created_by"):
        return payload
    return scrub_live_match(anonymizer_for(request, auth.user_id), dump(payload))


@router.post("/virtual/tournaments/{tournament_id}/bankroll", response_model=VirtualBankrollOut)
def open_virtual_bankroll(request: Request, tournament_id: str, auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    try:
        balance = request.app.state.supabase_admin.rpc("dice_virtual_open_bankroll", {
            "p_tournament_id": tournament_id, "p_user_id": auth.user_id, "p_amount": 1000,
        }).execute().data
    except Exception as error:
        code = "dice_virtual.not_enrolled" if "not_enrolled" in str(error) else "dice_virtual.bankroll_unavailable"
        raise HTTPException(status_code=403 if code.endswith("not_enrolled") else 422, detail={"code": code})
    clear_cache = getattr(request.app.state.supabase_admin, "clear_cache", None)
    if callable(clear_cache):
        clear_cache()
    return VirtualBankrollOut(tournament_id=tournament_id, balance=balance)


@router.get(
    "/virtual/tournaments/{tournament_id}/leaderboard",
    response_model=list[VirtualLeaderboardEntry],
)
def get_virtual_leaderboard(
    request: Request,
    tournament_id: str,
    auth: AuthedUser = Depends(require_live_authenticated_user),
):
    _require_live(request, auth)
    entries = tournament_virtual_leaderboard(request.app.state.supabase_admin, tournament_id)
    return anonymizer_for(request, auth.user_id).scrub(entries)


@router.get("/virtual/tournaments/{tournament_id}/markets", response_model=list[VirtualMarketOut])
def get_virtual_markets(request: Request, tournament_id: str, auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    return (request.app.state.supabase_admin.table("dice_virtual_markets").select("*")
        .eq("tournament_id", tournament_id).order("created_at", desc=True).execute().data or [])


@router.get("/virtual/tournaments/{tournament_id}/eligible-games", response_model=list[str])
def get_virtual_eligible_games(request: Request, tournament_id: str, auth: AuthedUser = Depends(require_live_authenticated_user)):
    """Unstarted live games whose players are all enrolled in the tournament.

    Decided here because the browser only has aliased ids for anonymous
    entrants, while live rosters carry real ids.
    """
    _require_live(request, auth)
    admin = request.app.state.supabase_admin
    enrolled = {row["user_id"] for row in (admin.table("dice_tournament_enrollments").select("user_id")
                                          .eq("tournament_id", tournament_id).execute().data or [])}
    rows = admin.table("dice_live_matches").select("*").eq("status", "active").execute().data or []
    return [
        row["id"] for row in rows
        if not row.get("deleted_at") and row.get("version") == 0
        and all(player in enrolled for team in row.get("team_order") or [] for player in (row.get("teams") or {}).get(team) or [])
    ]


@router.get("/virtual/tournaments/{tournament_id}/picks", response_model=list[VirtualPickOut])
def get_virtual_picks(request: Request, tournament_id: str, auth: AuthedUser = Depends(require_live_authenticated_user)):
    """Return only the caller's locked picks for a refresh-safe portfolio."""
    _require_live(request, auth)
    return (request.app.state.supabase_admin.table("dice_virtual_picks").select("*")
        .eq("tournament_id", tournament_id).eq("user_id", auth.user_id)
        .order("created_at", desc=True).execute().data or [])


@router.post("/virtual/tournaments/{tournament_id}/markets", response_model=VirtualMarketOut)
def create_virtual_market(request: Request, tournament_id: str, payload: VirtualMarketCreateRequest,
                          auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    row = _live_row(request, payload.live_match_id)
    if row["version"] != 0 or row["status"] != "active":
        raise HTTPException(status_code=409, detail={"code": "dice_virtual.market_already_started"})
    enrolled = (request.app.state.supabase_admin.table("dice_tournament_enrollments")
        .select("user_id").eq("tournament_id", tournament_id).execute().data or [])
    enrolled_ids = {item["user_id"] for item in enrolled}
    roster_ids = {player for team_id in row["team_order"] for player in row["teams"][team_id]}
    if auth.user_id not in enrolled_ids or not roster_ids.issubset(enrolled_ids):
        raise HTTPException(status_code=403, detail={"code": "dice_virtual.not_enrolled"})
    try:
        probability, source, model_id, model_version, _ = _pregame_probability(row)
        if source == "neutral_fallback":
            raise ValueError("versioned prediction snapshot required")
        selections = fixed_winner_selections(row["team_order"], probability)
    except (KeyError, TypeError, ValueError, DiceLiveError):
        raise HTTPException(status_code=422, detail={"code": "dice_virtual.prediction_snapshot_required"})
    created = request.app.state.supabase_admin.table("dice_virtual_markets").insert({
        "tournament_id": tournament_id, "live_match_id": row["id"], "kind": "match_winner",
        "model_id": model_id, "model_version": model_version,
        "match_version": row["version"], "selections": selections,
    }).execute().data
    return created[0]


@router.post("/virtual/tournaments/{tournament_id}/markets/{market_id}/picks", response_model=VirtualPickOut)
def place_virtual_pick(request: Request, tournament_id: str, market_id: int, payload: VirtualPickRequest,
                       auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    try:
        pick = request.app.state.supabase_admin.rpc("dice_virtual_place_pick", {
            "p_tournament_id": tournament_id, "p_market_id": market_id,
            "p_user_id": auth.user_id, "p_client_pick_id": payload.client_pick_id,
            "p_selection": payload.selection, "p_stake": payload.stake,
        }).execute().data
    except Exception as error:
        raw = str(error)
        for code, status in (("insufficient_balance", 409), ("pick_id_conflict", 409),
                             ("market_closed", 409), ("market_not_found", 404),
                             ("invalid_selection", 422)):
            if code in raw:
                raise HTTPException(status_code=status, detail={"code": f"dice_virtual.{code}"})
        raise HTTPException(status_code=422, detail={"code": "dice_virtual.pick_rejected"})
    clear_cache = getattr(request.app.state.supabase_admin, "clear_cache", None)
    if callable(clear_cache):
        clear_cache()
    return pick


@router.put("/live/games/{match_id}/referees/me", response_model=LiveMembershipOut)
def join_live_game(request: Request, match_id: str, auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    _live_row(request, match_id)
    set_membership(request.app.state.supabase_admin, match_id, auth.user_id, True)
    return LiveMembershipOut(match_id=match_id, user_id=auth.user_id, joined=True)


@router.delete("/live/games/{match_id}/referees/me", response_model=LiveMembershipOut)
def leave_live_game(request: Request, match_id: str, auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    _live_row(request, match_id)
    set_membership(request.app.state.supabase_admin, match_id, auth.user_id, False)
    return LiveMembershipOut(match_id=match_id, user_id=auth.user_id, joined=False)


@router.post("/live/games/{match_id}/commands", response_model=LiveReceiptOut)
def post_live_command(request: Request, match_id: str, payload: dict = Body(...), auth: AuthedUser = Depends(require_live_authenticated_user)):
    _require_live(request, auth)
    _live_row(request, match_id)
    try:
        command = LiveCommandRequest.model_validate(payload)
        receipt = append_command(request.app.state.supabase_admin, match_id, auth.user_id, command)
    except ValidationError as error:
        raise _command_error(error)
    except DiceLiveError as error:
        raise HTTPException(status_code=422, detail={"code": error.code, "message": error.message, "event_id": error.event_id, "sequence": error.sequence})
    except Exception as error:
        raise _command_error(error)
    current_row = None
    current_result = None
    current_state_loaded = False
    try:
        current_row = _live_row(request, match_id)
        current_result = get_live_result(request.app.state.supabase_admin, match_id)
        current_state_loaded = True
        if current_result and current_row.get("ranked"):
            sync_live_result_rating(request.app.state.supabase_admin, match_id)
    except Exception as error:  # noqa: BLE001 - command is already durable
        logger.exception("Dice live rating replay deferred for match %s", match_id)
        _note_live_rating_repair_failure(request, match_id, error)
    if current_state_loaded:
        try:
            reconcile_match_winner_markets(
                request.app.state.supabase_admin,
                match_id,
                current_row["team_order"],
                current_row["version"],
                current_result,
            )
        except Exception:
            # The command is already durable. Betting must never make scoring look
            # failed or tempt the client to submit the same event again.
            logger.exception("Virtual Dice reconciliation failed for live match %s", match_id)
    return receipt


@router.post("/live/games/{match_id}/command-metrics", status_code=202)
def post_live_command_metric(
    request: Request,
    match_id: str,
    payload: LiveCommandMetricRequest,
    auth: AuthedUser = Depends(require_live_authenticated_user),
):
    """Persist best-effort client command latency telemetry once per operation."""
    _require_live(request, auth)
    _live_row(request, match_id)
    request.app.state.supabase_admin.table("dice_live_command_metrics").upsert(
        {
            **payload.model_dump(),
            "match_id": match_id,
            "referee_id": auth.user_id,
        },
        on_conflict="match_id,referee_id,operation_id",
    ).execute()
    return {"accepted": True}


@router.get("/me", response_model=DiceProfile)
def get_my_profile(
    request: Request, auth: AuthedUser = Depends(require_authenticated_user)
) -> DiceProfile:
    user = SimpleNamespace(id=auth.user_id, email=auth.email, user_metadata=auth.metadata,
                           is_anonymous=auth.is_anonymous)
    profile = get_or_create_profile(request.app.state.supabase, user)

    return profile.model_copy(update={"is_admin": auth.is_admin})


@router.get("/me/features", response_model=DiceFeatures, deprecated=True)
def get_my_features(
    request: Request, auth: AuthedUser = Depends(require_authenticated_user)
) -> DiceFeatures:
    if not get_profile(request.app.state.supabase, auth.user_id):
        raise HTTPException(status_code=404, detail="Profile not found")
    return DiceFeatures.model_validate(feature_states())


@router.put("/me/features/{feature}", response_model=DiceFeatures, deprecated=True)
def put_my_feature(
    request: Request,
    feature: DiceFeature,
    payload: UpdateMyDiceFeatureRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceFeatures:
    if not get_profile(request.app.state.supabase, auth.user_id):
        raise HTTPException(status_code=404, detail="Profile not found")
    # Compatibility for cached clients: the retired flag cannot disable the
    # released experience, even if an old UI sends ``enabled: false``.
    return DiceFeatures.model_validate(feature_states())


@router.put("/admin/features/{user_id}", response_model=DiceFeatureUpdate, deprecated=True)
def put_profile_feature(
    request: Request,
    user_id: str,
    payload: UpdateDiceFeatureRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceFeatureUpdate:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Only an admin can manage feature access")
    if not get_profile(request.app.state.supabase, user_id):
        raise HTTPException(status_code=404, detail="Profile not found")
    state = feature_state(payload.feature)
    return DiceFeatureUpdate(
        user_id=user_id,
        feature=payload.feature,
        state=DiceFeatureState.model_validate(state),
    )


@router.put("/me", response_model=DiceProfile)
def put_my_profile(
    request: Request,
    payload: UpdateProfileRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
    credentials: HTTPAuthorizationCredentials | None = Depends(_security),
) -> DiceProfile:
    target_user_id = auth.user_id
    if payload.user_id and payload.user_id != auth.user_id:
        if not auth.is_admin:
            raise HTTPException(status_code=403, detail="Only an admin can edit another profile")
        confirm_live_session(request, auth, credentials)
        target_user_id = payload.user_id
    clear_phone_number = (
        "phone_number" in payload.model_fields_set and payload.phone_number is None
    )
    try:
        updated = update_profile(
            request.app.state.supabase,
            target_user_id,
            payload.display_name,
            payload.avatar_url,
            payload.is_anonymous,
            payload.phone_number,
            payload.sms_notifications_enabled,
            clear_phone_number=clear_phone_number,
        )
        if target_user_id == auth.user_id:
            return updated.model_copy(update={"is_admin": auth.is_admin})
        return updated
    except ValueError as exc:
        status_code = 404 if "not found" in str(exc).lower() else 400
        raise HTTPException(status_code=status_code, detail=str(exc))


def _without_contact(profile: DiceProfile) -> DiceProfile:
    # Phone numbers and SMS settings are visible only to the profile owner and admins.
    return profile.model_copy(update={"phone_number": None, "sms_notifications_enabled": False})


@router.get("/profiles/search", response_model=list[DiceProfile])
def get_profiles_search(
    request: Request, q: str = Query(default=""), limit: int = Query(default=20, ge=1, le=500)
) -> list[DiceProfile]:
    return [_picker_profile(_without_contact(profile)) for profile in search_profiles(request.app.state.supabase, q, limit)]


def _picker_profile(profile: DiceProfile) -> DiceProfile:
    """Pickers show anonymous players by name, so they must not also carry the
    stats that would match them to their aliased leaderboard rows."""
    if not profile.is_anonymous:
        return profile
    return DiceProfile(
        user_id=profile.user_id,
        display_name=profile.display_name,
        avatar_url=profile.avatar_url,
        rating_deviation=INITIAL_RATING_DEVIATION,
        elo_model_version=profile.elo_model_version,
    )


def _can_see_profile(profile: DiceProfile, viewer: AuthedUser | None) -> bool:
    """Anonymous players' profiles are visible only to themselves and admins."""
    if not profile.is_anonymous:
        return True
    return viewer is not None and (viewer.user_id == profile.user_id or viewer.is_admin)


def _require_visible_profile(request: Request, user_id: str, viewer: AuthedUser | None) -> DiceProfile:
    profile = get_profile(request.app.state.supabase, user_id)
    if not profile or not _can_see_profile(profile, viewer):
        raise HTTPException(status_code=404, detail="Profile not found")
    return profile


def _viewer_id(viewer: AuthedUser | None) -> str | None:
    return viewer.user_id if viewer is not None else None


@router.get("/profiles/{user_id}", response_model=DiceProfile)
def get_profile_by_id(
    request: Request,
    user_id: str,
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> DiceProfile:
    profile = _require_visible_profile(request, user_id, viewer)
    if viewer is not None and viewer.user_id != user_id:
        head_to_head = get_head_to_head(request.app.state.supabase, viewer.user_id, user_id)
        profile = profile.model_copy(update={"head_to_head": head_to_head})
    if viewer is None or (viewer.user_id != user_id and not viewer.is_admin):
        profile = _without_contact(profile)
    return profile


@router.get("/profiles/{user_id}/games", response_model=list[DiceGame])
def get_profile_games(
    request: Request,
    user_id: str,
    limit: int = Query(default=50, ge=1, le=200),
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> list[DiceGame]:
    _require_visible_profile(request, user_id, viewer)
    games = list_games_for_user(request.app.state.supabase, user_id, limit)
    return anonymizer_for(request, _viewer_id(viewer)).scrub(dump(games))


@router.get("/profiles/{user_id}/rating-progress", response_model=RatingProgress)
def get_profile_rating_progress(
    request: Request,
    user_id: str,
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> RatingProgress:
    _require_visible_profile(request, user_id, viewer)
    try:
        progress = get_rating_progress(request.app.state.supabase, user_id)
    except (RuntimeError, ValueError):
        raise HTTPException(status_code=503, detail="Rating progress is being refreshed") from None
    if progress is None:
        raise HTTPException(status_code=404, detail="Profile not found")
    return progress


def _require_duo_access(request: Request, auth: AuthedUser) -> None:
    if not get_profile(request.app.state.supabase, auth.user_id):
        raise HTTPException(status_code=404, detail="Dice stats are not available")


@router.get("/profiles/{user_id}/best-partner", response_model=DuoSummary | None)
def get_profile_best_partner(
    request: Request, user_id: str,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DuoSummary | None:
    _require_duo_access(request, auth)
    _require_visible_profile(request, user_id, auth)
    partner = get_best_partner(request.app.state.supabase, user_id)
    return anonymizer_for(request, auth.user_id).scrub(dump(partner))


@router.get("/stats/duos", response_model=DuoLadderOut)
def get_duo_ladder(
    request: Request,
    limit: int = Query(default=100, ge=1, le=200),
    homepage_eligible: bool = Query(default=False),
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DuoLadderOut:
    _require_duo_access(request, auth)
    ladder = list_duo_ladder(request.app.state.supabase, limit, homepage_eligible)
    return anonymizer_for(request, auth.user_id).scrub(dump(ladder))


@router.get("/stats/duos/{duo_id}", response_model=DuoDetailOut)
def get_duo_detail_by_id(
    request: Request,
    duo_id: str,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DuoDetailOut:
    _require_duo_access(request, auth)
    anonymizer = anonymizer_for(request, auth.user_id)
    # Links carry the aliased id; map it back to the real duo for this seed.
    real_duo_id = anonymizer.real_duo_id(duo_id, duo_ids(request.app.state.supabase)) if anonymizer.active else duo_id
    detail = get_duo_detail(request.app.state.supabase, real_duo_id) if real_duo_id else None
    if detail is None:
        raise HTTPException(status_code=404, detail="Duo not found")
    return anonymizer.scrub(dump(detail))


@router.get("/stats/summary", response_model=DiceStatsSummaryOut)
def get_stats_summary(
    request: Request,
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> DiceStatsSummaryOut:
    all_games = []
    offset = 0
    page_size = 200
    while True:
        page = list_games(request.app.state.supabase, page_size, offset)
        all_games.extend(page)
        if len(page) < page_size:
            break
        offset += page_size
    summary = compute_stats_summary(all_games)
    return anonymizer_for(request, _viewer_id(viewer)).scrub(summary)


@router.get("/leaderboard/elo", response_model=list[LeaderboardEntry])
def get_elo_leaderboard(
    request: Request,
    limit: int = Query(default=5, ge=1, le=500),
    include_provisional: bool = Query(default=False),
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> list[LeaderboardEntry]:
    return anonymizer_for(request, _viewer_id(viewer)).scrub(dump(list_elo_leaderboard(request.app.state.supabase, limit, include_provisional)))


@router.get("/leaderboard/self-sinks", response_model=list[SelfSinkEntry])
def get_self_sink_leaderboard(
    request: Request,
    limit: int = Query(default=5, ge=1, le=500),
    nonzero_only: bool = Query(default=True),
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> list[SelfSinkEntry]:
    return anonymizer_for(request, _viewer_id(viewer)).scrub(dump(list_self_sink_leaderboard(request.app.state.supabase, limit, nonzero_only)))


@router.get("/leaderboard/sinks", response_model=list[SinkEntry])
def get_sink_leaderboard(
    request: Request,
    limit: int = Query(default=5, ge=1, le=500),
    nonzero_only: bool = Query(default=True),
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> list[SinkEntry]:
    return anonymizer_for(request, _viewer_id(viewer)).scrub(dump(list_sink_leaderboard(request.app.state.supabase, limit, nonzero_only)))


@router.get("/games", response_model=list[DiceGame])
def get_games(
    request: Request,
    limit: int = Query(default=5, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> list[DiceGame]:
    return anonymizer_for(request, _viewer_id(viewer)).scrub(dump(list_games(request.app.state.supabase, limit, offset)))


@router.get("/games/{game_id}", response_model=DiceGame)
def get_game_by_id(
    request: Request,
    game_id: str,
    auth: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> DiceGame:
    include_duo_only = request.query_params.get("duo") == "1"
    if include_duo_only:
        if auth is None:
            raise HTTPException(status_code=401, detail="Authentication required")
        _require_duo_access(request, auth)
    game = get_game(
        request.app.state.supabase,
        game_id,
        include_duo_only=include_duo_only,
    )
    if not game:
        raise HTTPException(status_code=404, detail="Game not found")
    # Editing needs the real players; only someone allowed to edit gets them.
    if request.query_params.get("reveal") == "1":
        if auth is None:
            raise HTTPException(status_code=401, detail="Authentication required")
        _assert_can_edit_game(game, auth)
        return game
    return anonymizer_for(request, _viewer_id(auth)).scrub(dump(game))


@router.post("/games", response_model=DiceGame)
def post_game(
    request: Request,
    payload: CreateGameRequest,
    background_tasks: BackgroundTasks,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceGame:
    try:
        created = create_game(
            request.app.state.supabase, auth.user_id, payload, mutation_id=idempotency_key
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if not created.replayed:
        background_tasks.add_task(
            notify_ranked_game,
            request.app.state.supabase,
            created.game,
            request.app.state.runtime_policy,
        )
    return created.game


@router.put("/games/{game_id}", response_model=DiceGame)
def put_game(
    request: Request,
    game_id: str,
    payload: UpdateGameRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceGame:
    supabase = request.app.state.supabase
    existing = get_game(supabase, game_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Game not found")
    _assert_can_edit_game(existing, auth)
    _assert_manual_game_mutation_allowed(request, game_id)
    try:
        return update_game(supabase, game_id, payload)
    except ValueError as exc:
        if str(exc) == "dice_game.stale_update":
            raise HTTPException(
                status_code=409,
                detail={"code": "dice_game.stale_update"},
            ) from exc
        raise HTTPException(status_code=400, detail=str(exc))


@router.delete("/games/{game_id}")
def delete_game_by_id(
    request: Request,
    game_id: str,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    auth: AuthedUser = Depends(require_authenticated_user),
) -> dict:
    supabase = request.app.state.supabase
    existing = get_game(supabase, game_id)
    if not existing:
        if idempotency_key:
            try:
                if game_delete_was_committed(
                    request.app.state.supabase_admin, idempotency_key, game_id, auth.user_id
                ):
                    return {"deleted": True}
            except ValueError as exc:
                status = 409 if "idempotency key conflicts" in str(exc) else 400
                raise HTTPException(status_code=status, detail=str(exc))
        raise HTTPException(status_code=404, detail="Game not found")
    _assert_can_edit_game(existing, auth)
    try:
        if existing.source_live_match_id:
            delete_live_match(
                request.app.state.supabase_admin, existing.source_live_match_id,
                game_id, auth.user_id, mutation_id=idempotency_key,
            )
        else:
            delete_game(
                supabase, game_id, auth.user_id, mutation_id=idempotency_key
            )
    except ValueError as exc:
        if idempotency_key:
            try:
                if game_delete_was_committed(
                    request.app.state.supabase_admin,
                    idempotency_key,
                    game_id,
                    auth.user_id,
                ):
                    return {"deleted": True}
            except ValueError as receipt_error:
                status = 409 if "idempotency key conflicts" in str(receipt_error) else 400
                raise HTTPException(status_code=status, detail=str(receipt_error))
        status = 409 if "idempotency key conflicts" in str(exc) else 400
        raise HTTPException(status_code=status, detail=str(exc))
    return {"deleted": True}


@router.get("/photos", response_model=list[GameComment])
def get_photos(
    request: Request, limit: int = Query(default=100, ge=1, le=500)
) -> list[GameComment]:
    return list_photos(request.app.state.supabase, limit)


@router.get("/games/{game_id}/comments", response_model=list[GameComment])
def get_game_comments(request: Request, game_id: str) -> list[GameComment]:
    supabase = request.app.state.supabase
    if not get_game(supabase, game_id):
        raise HTTPException(status_code=404, detail="Game not found")
    return list_comments(supabase, game_id)


@router.post("/games/{game_id}/comments", response_model=GameComment)
def post_game_comment(
    request: Request,
    game_id: str,
    payload: CreateCommentRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> GameComment:
    supabase = request.app.state.supabase
    if not get_game(supabase, game_id):
        raise HTTPException(status_code=404, detail="Game not found")
    return create_comment(supabase, game_id, auth.user_id, payload.body, payload.image_url)


@router.delete("/comments/{comment_id}")
def delete_game_comment(
    request: Request, comment_id: str, auth: AuthedUser = Depends(require_authenticated_user)
) -> dict:
    supabase = request.app.state.supabase
    comment = get_comment(supabase, comment_id)
    if not comment:
        raise HTTPException(status_code=404, detail="Comment not found")
    _assert_can_delete_comment(comment["user_id"], auth)
    delete_comment(supabase, comment_id)
    return {"deleted": True}


@router.get("/tournaments", response_model=list[DiceTournament])
def get_tournaments(
    request: Request,
    limit: int = Query(default=20, ge=1, le=200),
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> list[DiceTournament]:
    tournaments = list_tournaments(request.app.state.supabase, limit)
    return [_tournament_out(request, viewer, tournament) for tournament in tournaments]


@router.get("/tournaments/{tournament_id}", response_model=DiceTournament)
def get_tournament_by_id(
    request: Request,
    tournament_id: str,
    viewer: AuthedUser | None = Depends(get_optional_authenticated_user),
) -> DiceTournament:
    tournament = get_tournament(request.app.state.supabase, tournament_id)
    if not tournament:
        raise HTTPException(status_code=404, detail="Tournament not found")
    return _tournament_out(request, viewer, tournament)


def _tournament_out(request: Request, viewer: AuthedUser | None, tournament: DiceTournament):
    """Every tournament response goes through here.

    Organizers (admins, hosts, the creator) see real names so they can run the
    event. Everyone else gets the whole tournament aliased with one visit's
    aliases — roster, schedule, bracket and results together — so standings
    built from enrollment and games still line up.
    """
    if viewer is not None and (
        viewer.is_admin
        or viewer.user_id == tournament.created_by
        or any(host.user_id == viewer.user_id for host in tournament.hosts)
    ):
        return tournament
    return anonymizer_for(request, _viewer_id(viewer)).scrub(dump(tournament))


@router.post("/tournaments", response_model=DiceTournament)
def post_tournament(
    request: Request,
    payload: CreateTournamentRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Only an admin can create a tournament")
    try:
        return _tournament_out(request, auth, create_tournament(request.app.state.supabase, auth.user_id, payload))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.put("/tournaments/{tournament_id}", response_model=DiceTournament)
def put_tournament(
    request: Request,
    tournament_id: str,
    payload: UpdateTournamentRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    supabase = request.app.state.supabase
    existing = get_tournament(supabase, tournament_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Tournament not found")
    _assert_can_edit_tournament(existing, auth)
    try:
        return _tournament_out(request, auth, update_tournament(supabase, tournament_id, payload))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.delete("/tournaments/{tournament_id}")
def delete_tournament_by_id(
    request: Request, tournament_id: str, auth: AuthedUser = Depends(require_authenticated_user)
) -> dict:
    supabase = request.app.state.supabase
    existing = get_tournament(supabase, tournament_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Tournament not found")
    _assert_can_edit_tournament(existing, auth)
    delete_tournament(supabase, tournament_id)
    return {"deleted": True}


@router.post("/tournaments/{tournament_id}/enroll", response_model=DiceTournament)
def post_tournament_enroll(
    request: Request,
    tournament_id: str,
    payload: EnrollRequest = EnrollRequest(),
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    supabase = request.app.state.supabase
    tournament = get_tournament(supabase, tournament_id)
    if not tournament:
        raise HTTPException(status_code=404, detail="Tournament not found")
    target_user_id = auth.user_id
    if payload.user_id and payload.user_id != auth.user_id:
        # Adding someone else requires host/admin; self-enroll needs no check.
        _assert_can_edit_tournament(tournament, auth)
        target_user_id = payload.user_id
    try:
        return _tournament_out(request, auth, enroll_in_tournament(supabase, tournament_id, target_user_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.delete("/tournaments/{tournament_id}/enroll", response_model=DiceTournament)
def delete_tournament_enroll(
    request: Request,
    tournament_id: str,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    supabase = request.app.state.supabase
    if not get_tournament(supabase, tournament_id):
        raise HTTPException(status_code=404, detail="Tournament not found")
    try:
        return _tournament_out(request, auth, unenroll_from_tournament(supabase, tournament_id, auth.user_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/tournaments/{tournament_id}/matches", response_model=DiceTournament)
def post_scheduled_match(
    request: Request,
    tournament_id: str,
    payload: CreateScheduledMatchRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    supabase = request.app.state.supabase
    tournament = get_tournament(supabase, tournament_id)
    if not tournament:
        raise HTTPException(status_code=404, detail="Tournament not found")
    _assert_can_edit_tournament(tournament, auth)
    try:
        return _tournament_out(request, auth, add_scheduled_match(supabase, tournament_id, payload))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.put("/tournaments/{tournament_id}/matches/{match_id}", response_model=DiceTournament)
def put_scheduled_match(
    request: Request,
    tournament_id: str,
    match_id: str,
    payload: UpdateScheduledMatchRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    supabase = request.app.state.supabase
    tournament = get_tournament(supabase, tournament_id)
    if not tournament:
        raise HTTPException(status_code=404, detail="Tournament not found")
    _assert_can_edit_tournament(tournament, auth)
    try:
        return _tournament_out(request, auth, update_scheduled_match(supabase, tournament_id, match_id, payload))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.delete("/tournaments/{tournament_id}/matches/{match_id}", response_model=DiceTournament)
def delete_scheduled_match_by_id(
    request: Request,
    tournament_id: str,
    match_id: str,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    supabase = request.app.state.supabase
    tournament = get_tournament(supabase, tournament_id)
    if not tournament:
        raise HTTPException(status_code=404, detail="Tournament not found")
    _assert_can_edit_tournament(tournament, auth)
    try:
        return _tournament_out(request, auth, delete_scheduled_match(supabase, tournament_id, match_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/tournaments/{tournament_id}/finalists", response_model=DiceTournament)
def post_finalist(
    request: Request,
    tournament_id: str,
    payload: AddFinalistRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    supabase = request.app.state.supabase
    tournament = get_tournament(supabase, tournament_id)
    if not tournament:
        raise HTTPException(status_code=404, detail="Tournament not found")
    _assert_can_edit_tournament(tournament, auth)
    try:
        return _tournament_out(request, auth, add_finalist(supabase, tournament_id, payload.user_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.delete("/tournaments/{tournament_id}/finalists/{user_id}", response_model=DiceTournament)
def delete_finalist(
    request: Request,
    tournament_id: str,
    user_id: str,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    supabase = request.app.state.supabase
    tournament = get_tournament(supabase, tournament_id)
    if not tournament:
        raise HTTPException(status_code=404, detail="Tournament not found")
    _assert_can_edit_tournament(tournament, auth)
    try:
        return _tournament_out(request, auth, remove_finalist(supabase, tournament_id, user_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.put("/tournaments/{tournament_id}/bracket/teams", response_model=DiceTournament)
def put_bracket_teams(
    request: Request,
    tournament_id: str,
    payload: SetBracketTeamsRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    supabase = request.app.state.supabase
    tournament = get_tournament(supabase, tournament_id)
    if not tournament:
        raise HTTPException(status_code=404, detail="Tournament not found")
    _assert_can_edit_tournament(tournament, auth)
    try:
        return _tournament_out(request, auth, set_bracket_teams(supabase, tournament_id, payload))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/tournaments/{tournament_id}/bracket/{slot_id}/resolve", response_model=DiceTournament)
def post_resolve_bracket_match(
    request: Request,
    tournament_id: str,
    slot_id: str,
    payload: ResolveBracketMatchRequest,
    auth: AuthedUser = Depends(require_authenticated_user),
) -> DiceTournament:
    # Same permission model as logging a game itself (see post_game): any
    # signed-in user can record a bracket result, not just the tournament's
    # host or an admin — a player reporting their own bracket match is the
    # common case, mirroring how entering a group-stage result works.
    supabase = request.app.state.supabase
    tournament = get_tournament(supabase, tournament_id)
    if not tournament:
        raise HTTPException(status_code=404, detail="Tournament not found")
    try:
        return _tournament_out(request, auth, resolve_bracket_match(supabase, tournament_id, slot_id, payload.game_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
