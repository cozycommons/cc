"""FastAPI routes for Cozy Home (/home).

Completely self-contained (no dependency on Floor Planner). Browser routes
require a verified Supabase Google OAuth JWT and strictly filter every
read/write by `owner_user_id == caller.id`.

The outbound ingest endpoint (`POST /home/ingest`) accepts a per-home bearer
token (`cch_...`) so Home Assistant or the local apartment simulator at home
pushes sanitized snapshots outbound over HTTPS. The VPS never connects back
into any home LAN.
"""
from __future__ import annotations

from datetime import datetime, timezone
import logging
from typing import Annotated, Any

from fastapi import APIRouter, Body, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from gotrue.errors import AuthApiError
from pydantic import BaseModel, ConfigDict, StringConstraints

from . import logic
from .agent_operations import apply_layout_operations
from .logic import HomeAuthError, HomeError

logger = logging.getLogger(__name__)
router = APIRouter(tags=["Smart Home"])
_bearer = HTTPBearer(auto_error=False)
HomeName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]


class UpdateHomeProfile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: HomeName | None = None
    layout: dict[str, Any] | None = None
    device_pins: dict[str, dict[str, float]] | None = None


class ProfileOperationsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operations: list[dict[str, Any]]


def _home_db(request: Request):
    # Must never go through CachedSupabaseClient (app.state.supabase)
    # so rotated/revoked ingest tokens stop working immediately.
    return getattr(request.app.state, "smart_home_supabase", None) or request.app.state.supabase


def _verified_email(user) -> str | None:
    value = getattr(user, "email", None)
    confirmed = getattr(user, "email_confirmed_at", None)
    return value.lower() if value and confirmed else None


def _require_owner(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
):
    if not credentials or not credentials.credentials:
        raise HTTPException(401, "Sign in with Google to view Cozy Home.")
    try:
        user = _home_db(request).auth.get_user(credentials.credentials).user
    except AuthApiError:
        raise HTTPException(401, "Your session expired. Sign in again.")
    if not user:
        raise HTTPException(401, "Sign in with Google to view Cozy Home.")
    if not _verified_email(user):
        raise HTTPException(403, "Verify your account email to use Cozy Home.")
    app_metadata = getattr(user, "app_metadata", None)
    email = getattr(user, "email", None)
    if (
        (isinstance(app_metadata, dict) and app_metadata.get("commons_test_account") is True)
        or (isinstance(email, str) and email.strip().lower().endswith("@testers.cozycommons.invalid"))
    ):
        raise HTTPException(403, "Test accounts cannot use Cozy Home.")
    return user


def _require_ingest_home(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> dict:
    if not credentials or not credentials.credentials:
        raise HTTPException(401, "Missing ingest bearer token.")
    try:
        return logic.resolve_home_by_token(_home_db(request), credentials.credentials)
    except HomeAuthError:
        raise HTTPException(401, "Invalid ingest bearer token.")


def _require_home_caller(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> str:
    """Resolve owner_user_id from either a verified Google JWT or a revocable cch_ key."""
    if not credentials or not credentials.credentials:
        raise HTTPException(401, "Sign in with Google or provide a Cozy Home key.")
    token = credentials.credentials
    if token.startswith(logic.TOKEN_PREFIX):
        try:
            home = logic.resolve_home_by_token(_home_db(request), token)
        except HomeAuthError:
            raise HTTPException(401, "Invalid or revoked Cozy Home key.")
        return str(home["owner_user_id"])
    user = _require_owner(request, credentials)
    return str(user.id)


def _build_state_payload(db, owner_user_id: str) -> tuple[dict[str, Any], str]:
    profile = logic.get_or_create_profile(db, owner_user_id)
    pins = profile.get("device_pins") if isinstance(profile.get("device_pins"), dict) else {}
    snapshot = logic.apply_pin_overrides(logic.get_latest_snapshot(db, profile["id"]), pins)
    etag = logic.compute_state_etag(profile, snapshot)
    payload = {
        "profile": {
            "id": profile["id"],
            "name": profile.get("name") or "My Home",
            "layout": profile.get("layout") or logic.DEFAULT_LAYOUT,
            "device_pins": pins,
            "has_ingest_token": bool(profile.get("ingest_token_prefix")),
            "ingest_token_prefix": profile.get("ingest_token_prefix"),
        },
        "snapshot": snapshot,
        "room_summary": logic.compute_room_summary(snapshot),
    }
    return payload, etag


@router.get("/state")
def get_home_state(request: Request, owner_user_id: str = Depends(_require_home_caller)):
    db = _home_db(request)
    payload, etag = _build_state_payload(db, owner_user_id)
    headers = {"ETag": etag, "Cache-Control": "private, no-store"}
    if logic.etag_matches(request.headers.get("if-none-match"), etag):
        return Response(status_code=304, headers=headers)
    return JSONResponse(content=payload, headers=headers)


@router.put("/profile")
def update_home_profile(
    request: Request,
    body: UpdateHomeProfile,
    owner_user_id: str = Depends(_require_home_caller),
):
    db = _home_db(request)
    profile = logic.get_or_create_profile(db, owner_user_id)
    updates: dict[str, Any] = {"updated_at": datetime.now(timezone.utc).isoformat()}

    if body.name is not None:
        updates["name"] = body.name

    if body.layout is not None:
        try:
            updates["layout"] = logic.normalize_layout(body.layout)
        except HomeError:
            raise HTTPException(422, "Invalid apartment room layout.")

    if body.device_pins is not None:
        try:
            cleaned = logic.normalize_device_pins(body.device_pins)
        except HomeError:
            raise HTTPException(422, "Invalid device pin coordinates.")
        updates["device_pins"] = {**(profile.get("device_pins") or {}), **cleaned}

    db.table("smart_home_profiles").update(updates).eq("id", profile["id"]).eq(
        "owner_user_id", owner_user_id
    ).execute()
    payload, etag = _build_state_payload(db, owner_user_id)
    return JSONResponse(content=payload, headers={"ETag": etag, "Cache-Control": "private, no-store"})


@router.post("/profile/ops")
def apply_home_profile_operations(
    request: Request,
    body: ProfileOperationsRequest,
    owner_user_id: str = Depends(_require_home_caller),
):
    db = _home_db(request)
    profile = logic.get_or_create_profile(db, owner_user_id)
    current_layout = profile.get("layout") or logic.DEFAULT_LAYOUT
    current_pins = profile.get("device_pins") if isinstance(profile.get("device_pins"), dict) else {}
    try:
        next_layout, next_pins = apply_layout_operations(current_layout, current_pins, body.operations)
    except HomeError as error:
        raise HTTPException(422, str(error))
    db.table("smart_home_profiles").update(
        {
            "layout": next_layout,
            "device_pins": next_pins,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
    ).eq("id", profile["id"]).eq("owner_user_id", owner_user_id).execute()
    payload, etag = _build_state_payload(db, owner_user_id)
    return JSONResponse(content=payload, headers={"ETag": etag, "Cache-Control": "private, no-store"})


@router.post("/token")
def mint_token(request: Request, user=Depends(_require_owner)):
    return logic.rotate_ingest_token(_home_db(request), str(user.id))


@router.delete("/token")
def delete_token(request: Request, user=Depends(_require_owner)):
    return logic.revoke_ingest_token(_home_db(request), str(user.id))


@router.post("/ingest")
def ingest_snapshot(
    request: Request,
    body: dict = Body(...),
    home: dict = Depends(_require_ingest_home),
):
    allowed, retry_after = logic.check_ingest_rate_limit(home["id"])
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail="Ingest rate limit exceeded.",
            headers={"Retry-After": str(retry_after)},
        )
    try:
        validated = logic.validate_ingest_payload(body)
    except HomeError:
        logger.warning("smart_home ingest payload rejected")
        raise HTTPException(422, "Invalid home telemetry payload.")
    return logic.save_snapshot(_home_db(request), home["id"], validated)
