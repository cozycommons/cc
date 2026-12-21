from datetime import datetime, timedelta, timezone
from functools import lru_cache
import hmac
from itertools import count
import secrets
import time
from typing import Literal, NamedTuple
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from commons_account.routes import current_user, current_user_live, require_live_user
from connector_auth import hash_bearer_token, resolve_row_by_token

router = APIRouter(prefix="/devices")
TABLE = "coach_devices"
PREFIX = "tape_"


class Enrollment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_. -]{0,63}$")
    platform: Literal["windows", "linux", "darwin"]


class Poll(BaseModel):
    model_config = ConfigDict(extra="forbid")
    poll_secret: str = Field(min_length=1, max_length=256)


class Device(NamedTuple):
    user_id: str
    device_id: str


def database(request: Request):
    return getattr(request.app.state, "coach_supabase", None) or request.app.state.mcp_supabase


def now() -> datetime:
    return datetime.now(timezone.utc)


@lru_cache(maxsize=4096)
def attempts(address: str, action: str, minute: int) -> count:
    return count()


def limit(request: Request, action: str, maximum: int, *, key: str | None = None) -> None:
    bucket = key if key is not None else (request.client.host if request.client else "unknown")
    if next(attempts(bucket, action, int(time.monotonic() // 60))) >= maximum:
        raise HTTPException(429, "Try again in a minute.")


@router.post("/enroll", status_code=201)
def enroll(payload: Enrollment, request: Request, response: Response):
    limit(request, "enroll", 10)
    db = database(request)
    stamp = now()
    (db.table(TABLE).delete().in_("state", ["pending", "approved", "denied"])
     .lt("expires_at", (stamp - timedelta(hours=1)).isoformat()).execute())
    enrollment_id = str(uuid4())
    secret = secrets.token_urlsafe(32)
    code = f"{secrets.token_hex(2)}-{secrets.token_hex(2)}".upper()
    db.table(TABLE).insert({
        **payload.model_dump(), "id": enrollment_id, "user_code": code,
        "poll_hash": hash_bearer_token(secret), "state": "pending",
        "expires_at": (stamp + timedelta(minutes=10)).isoformat(),
    }).execute()
    response.headers["Cache-Control"] = "no-store"
    return {
        "enrollment_id": enrollment_id, "user_code": code, "poll_secret": secret,
        "approve_url": f"https://cozycommons.dev/tape/connect?enrollment={enrollment_id}",
    }


def visible_state(row: dict) -> str:
    if row["state"] in ("pending", "approved") and datetime.fromisoformat(row["expires_at"]) <= now():
        return "expired"
    return row["state"]


@router.post("/enroll/{enrollment_id}/poll")
def poll(enrollment_id: UUID, payload: Poll, request: Request, response: Response):
    limit(request, "poll", 120)
    db = database(request)
    response.headers["Cache-Control"] = "no-store"
    digest = hash_bearer_token(payload.poll_secret)
    rows = (db.table(TABLE).select("state,poll_hash,expires_at")
            .eq("id", str(enrollment_id)).eq("poll_hash", digest).execute().data)
    if not rows or not hmac.compare_digest(rows[0]["poll_hash"], digest):
        raise HTTPException(401, "Invalid or used enrollment.")
    state = visible_state(rows[0])
    if state != "approved":
        return {"state": state}
    token = PREFIX + secrets.token_urlsafe(32)
    claimed = (db.table(TABLE).update({
        "state": "active", "token_hash": hash_bearer_token(token), "poll_hash": None,
    }).eq("id", str(enrollment_id)).eq("state", "approved").eq("poll_hash", digest)
        .gt("expires_at", now().isoformat()).execute().data)
    if not claimed:
        raise HTTPException(401, "Invalid or used enrollment.")
    return {"state": "approved", "device_token": token}


@router.get("/enrollments/{enrollment_id}")
def enrollment(enrollment_id: UUID, request: Request, user=Depends(current_user)):
    rows = (database(request).table(TABLE).select("name,platform,user_code,state,expires_at,user_id")
            .eq("id", str(enrollment_id)).execute().data)
    if not rows or rows[0].get("user_id") not in (None, str(user.id)):
        raise HTTPException(404, "No such enrollment.")
    row = rows[0]
    return {key: row[key] for key in ("name", "platform", "user_code", "expires_at")} | {
        "state": visible_state(row),
    }


def decide(request: Request, enrollment_id: UUID, user, state: str):
    require_live_user(user)
    rows = (database(request).table(TABLE).update({"state": state, "user_id": str(user.id)})
            .eq("id", str(enrollment_id)).eq("state", "pending")
            .gt("expires_at", now().isoformat()).execute().data)
    if not rows:
        raise HTTPException(409, "This request expired or was already answered.")
    return {"state": state}


@router.post("/enrollments/{enrollment_id}/approve")
def approve(enrollment_id: UUID, request: Request, user=Depends(current_user_live)):
    return decide(request, enrollment_id, user, "approved")


@router.post("/enrollments/{enrollment_id}/deny")
def deny(enrollment_id: UUID, request: Request, user=Depends(current_user_live)):
    return decide(request, enrollment_id, user, "denied")


@router.get("")
def devices(request: Request, user=Depends(current_user)):
    fields = ("id", "name", "platform", "last_seen_at")
    rows = (database(request).table(TABLE).select(",".join(fields))
            .eq("user_id", str(user.id)).eq("state", "active").execute().data)
    return {"devices": [{key: row.get(key) for key in fields} for row in rows]}


@router.post("/{device_id}/revoke")
def revoke(device_id: UUID, request: Request, user=Depends(current_user_live)):
    require_live_user(user)
    rows = (database(request).table(TABLE).update({"state": "revoked", "token_hash": None})
            .eq("id", str(device_id)).eq("user_id", str(user.id)).eq("state", "active").execute().data)
    if not rows:
        raise HTTPException(404, "No such PC.")
    return {"state": "revoked"}


def current_coach_device(request: Request) -> Device:
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    db = database(request)
    try:
        row = resolve_row_by_token(
            db, TABLE, token if scheme.lower() == "bearer" else "",
            prefix=PREFIX, columns="id,user_id,token_hash", error_type=ValueError,
        )
    except ValueError:
        limit(request, "upload_invalid", 60)
        raise HTTPException(401, "Reconnect this PC.") from None
    limit(request, "upload", 120, key=f"dev:{row['id']}")
    seen = (db.table(TABLE).update({"last_seen_at": now().isoformat()})
            .eq("id", row["id"]).eq("state", "active").eq("token_hash", row["token_hash"]).execute().data)
    if not seen:
        limit(request, "upload_invalid", 60)
        raise HTTPException(401, "Reconnect this PC.")
    return Device(row["user_id"], row["id"])
