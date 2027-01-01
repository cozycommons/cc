from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from supabase_cache import CachedSupabaseClient
from . import commands, logic

router = APIRouter(tags=["Smart Home"])
_bearer = HTTPBearer(auto_error=False)
Entity = Annotated[str, Field(max_length=120, pattern=r"^(light|switch)\.[a-z][a-z0-9_]*$")]
Outcome = Literal["on", "off", "refused", "unreachable", "error"]


class Result(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: UUID
    outcomes: dict[Entity, Outcome] = Field(max_length=10)


class Sync(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    mode: Literal["simulated", "live"]
    results: list[Result] = Field(default_factory=list, max_length=10)


def bridge_home(request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(_bearer)):
    db = getattr(request.app.state, "smart_home_supabase", None)
    if db is None or isinstance(db, CachedSupabaseClient):
        raise HTTPException(503, "Home service unavailable.")
    try:
        home = logic.resolve_home_by_token(db, credentials.credentials if credentials else "")
    except logic.HomeAuthError:
        raise HTTPException(401, "Invalid bridge credentials.") from None
    allowed, retry = logic.check_ingest_rate_limit(f"bridge:{home['id']}", limit=60)
    if not allowed:
        raise HTTPException(429, "Bridge rate limit exceeded.", headers={"Retry-After": str(retry)})
    return db, home["id"]


def exchange(db, home_id, body):
    def claimed(query, result_id):
        return (query.eq("home_id", home_id).eq("source_mode", body.mode)
                .eq("id", str(result_id)).eq("state", "claimed"))

    for result in body.results:
        query = db.table(commands.TABLE).select("entity_ids,desired,claimed_at,state")
        rows = claimed(query, result.id).execute().data
        current = commands.now()
        if not rows or commands.status(rows[0], current) == "unconfirmed":
            continue
        row = rows[0]
        outcomes = {k: v for k, v in result.outcomes.items() if k in row["entity_ids"]}
        claimed(db.table(commands.TABLE).update({
            "state": "done" if commands.successful(row, outcomes) else "failed",
            "outcomes": outcomes, "finished_at": current.isoformat(),
        }), result.id).execute()

    stamp = commands.now().isoformat()
    rows = (db.table(commands.TABLE).update({"state": "claimed", "claimed_at": stamp})
            .eq("home_id", home_id).eq("source_mode", body.mode).eq("state", "queued")
            .gt("expires_at", stamp).execute().data)
    return {"commands": [
        {"id": row["id"], "entity_ids": row["entity_ids"], "state": row["desired"],
         "brightness_pct": row.get("brightness_pct")} for row in rows
    ]}


@router.post("/bridge/sync")
async def sync(request: Request, connection=Depends(bridge_home)):
    raw = bytearray()
    async for part in request.stream():
        if len(raw) + len(part) > 8192:
            raise HTTPException(413, "Bridge body too large.")
        raw.extend(part)
    try:
        body = Sync.model_validate_json(raw)
    except ValidationError:
        raise HTTPException(422, "Invalid bridge sync body.") from None
    return await run_in_threadpool(exchange, *connection, body)
