"""Deterministic Arcade recipe registry with TTL-expiring build artifacts.

Recipes follow schema v1 shared with `cozycommons/arcade-games` (`sdk/recipe.py`
and `rust/rstris-core`): `recipe_id` is the first 16 lowercase hex chars of the
SHA-256 of canonical UTF-8 sorted-key JSON of `core`.

Stable builds keep `ttl_days = None` and stay pinned indefinitely. Preview and
mod builds carry a positive `ttl_days`; once `expires_at` passes, the cached
artifact is reported as `expired` while the permanent `recipe_id` and `core`
remain readable and shareable.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
import re
import threading
import time
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from postgrest.exceptions import APIError
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user
from commons_roles import user_role
from .controls import GAME_ID
from .package_store import DIGEST

RECIPE_ID = re.compile(r"^[0-9a-f]{16}$")
CHANNELS = ("stable", "preview", "mod")
MAX_RECIPE_BYTES = 128 * 1024
MAX_RECIPES_PER_USER = 100
_insert_lock = threading.Lock()
PORTAL_LISTING_SECONDS = 30.0
_portal_lock = threading.Lock()
_portal_generation = 0
_portal_listing: tuple[object, float, list[dict]] | None = None

router = APIRouter()


def canonical_json(obj: object) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")


def compute_recipe_id(core: dict) -> str:
    return hashlib.sha256(canonical_json(core)).hexdigest()[:16]


def validate_recipe_doc(doc: dict) -> dict:
    if not isinstance(doc, dict):
        raise ValueError("Recipe must be a JSON object")
    if doc.get("v") != 1:
        raise ValueError(f"Unsupported recipe version: {doc.get('v')!r}")
    channel = doc.get("channel")
    if channel not in CHANNELS:
        raise ValueError(f"Invalid channel: {channel!r}")
    ttl_days = doc.get("ttl_days")
    if channel == "stable":
        if ttl_days is not None:
            raise ValueError("Stable recipes must have ttl_days=null")
    else:
        if not isinstance(ttl_days, int) or isinstance(ttl_days, bool) or ttl_days <= 0 or ttl_days > 365:
            raise ValueError(f"{channel} recipes require ttl_days between 1 and 365")
    title = doc.get("title")
    if not isinstance(title, str) or not 1 <= len(title.strip()) <= 120:
        raise ValueError("Recipe title must be 1..120 characters")
    core = doc.get("core")
    if not isinstance(core, dict):
        raise ValueError("Recipe missing core object")
    if len(canonical_json(core)) > MAX_RECIPE_BYTES:
        raise ValueError("Recipe core exceeds size limit")
    game_id = core.get("game_id")
    if not isinstance(game_id, str) or not GAME_ID.match(game_id):
        raise ValueError(f"Invalid core.game_id: {game_id!r}")
    expected_id = compute_recipe_id(core)
    provided_id = doc.get("recipe_id")
    if provided_id != expected_id:
        raise ValueError(f"recipe_id mismatch: {provided_id!r} != {expected_id!r}")
    digest = doc.get("package_digest")
    if digest is not None and (not isinstance(digest, str) or not DIGEST.fullmatch(digest)):
        raise ValueError("Invalid package_digest")
    return {
        "recipe_id": expected_id,
        "game_id": game_id,
        "title": title.strip(),
        "channel": channel,
        "ttl_days": ttl_days,
        "core": core,
        "package_digest": digest,
    }


def annotate_recipe(row: dict, now: int | None = None) -> dict:
    now_s = int(time.time()) if now is None else int(now)
    expires_at = row.get("expires_at")
    digest = row.get("package_digest")
    channel = row.get("channel")
    if digest:
        if channel == "stable" or expires_at is None or expires_at > now_s:
            status = "ready"
        else:
            status = "expired"
    elif expires_at is not None and expires_at <= now_s:
        status = "expired"
    else:
        status = "recipe_only"
    remaining = None if expires_at is None else max(0, int(expires_at) - now_s)
    return {
        "v": 1,
        "recipe_id": row["recipe_id"],
        "game_id": row["game_id"],
        "title": row["title"],
        "channel": channel,
        "ttl_days": row.get("ttl_days"),
        "expires_at": expires_at,
        "seconds_remaining": remaining,
        "status": status,
        "package_digest": digest if status == "ready" else None,
        "created_at": row.get("created_at"),
        "updated_at": row.get("updated_at"),
        "core": row["core"],
    }


class RecipeStore:
    def __init__(self, client):
        self.client = client

    def list(self, *, game_id: str | None = None, channel: str | None = None, include_expired: bool = True) -> list[dict]:
        query = self.client.table("arcade_recipes").select("*").order("updated_at", desc=True).limit(100)
        if game_id:
            query = query.eq("game_id", game_id)
        if channel:
            query = query.eq("channel", channel)
        rows = query.execute().data or []
        now_s = int(time.time())
        annotated = [annotate_recipe(row, now=now_s) for row in rows]
        if not include_expired:
            annotated = [r for r in annotated if r["status"] != "expired"]
        return annotated

    def _row(self, recipe_id: str) -> dict | None:
        if not RECIPE_ID.fullmatch(recipe_id or ""):
            return None
        rows = (self.client.table("arcade_recipes").select("*")
                .eq("recipe_id", recipe_id).limit(1).execute().data or [])
        return rows[0] if rows else None

    def get(self, recipe_id: str) -> dict | None:
        row = self._row(recipe_id)
        return annotate_recipe(row) if row else None

    def _editable(self, recipe_id: str, actor_id: str | None) -> dict | None:
        row = self._row(recipe_id)
        if row and actor_id is not None and row.get("created_by") != actor_id:
            if user_role(self.client, actor_id) != "admin":
                raise HTTPException(403, "Only the recipe author or an admin can change this recipe")
        return row

    def _require_package(self, digest: str) -> None:
        versions = (self.client.table("arcade_package_versions").select("digest")
                    .eq("digest", digest).limit(1).execute().data)
        if not versions:
            raise ValueError("Unknown package digest")

    def _insert(self, payload: dict, actor_id: str | None) -> dict:
        with _insert_lock:
            if actor_id is not None:
                owned = (self.client.table("arcade_recipes").select("recipe_id")
                         .eq("created_by", actor_id).limit(MAX_RECIPES_PER_USER).execute().data or [])
                if len(owned) >= MAX_RECIPES_PER_USER:
                    raise HTTPException(429, "Recipe limit reached")
            try:
                return self.client.table("arcade_recipes").insert({**payload, "created_by": actor_id}).execute().data[0]
            except APIError as err:
                if err.code == "23505":
                    raise HTTPException(409, "Recipe already exists") from None
                raise

    def _update(self, row: dict, changes: dict) -> dict:
        query = self.client.table("arcade_recipes").update(changes).eq("recipe_id", row["recipe_id"])
        if row.get("created_by") is not None:
            query = query.eq("created_by", row["created_by"])
        rows = query.execute().data
        if not rows:
            raise HTTPException(409, "Recipe changed while saving")
        return rows[0]

    def upsert(self, doc: dict, *, actor_id: str | None) -> dict:
        clean = validate_recipe_doc(doc)
        existing = self._editable(clean["recipe_id"], actor_id)
        if clean["package_digest"]:
            self._require_package(clean["package_digest"])
        now_s = int(time.time())
        now_iso = datetime.fromtimestamp(now_s, tz=timezone.utc).isoformat()
        ttl_days = clean["ttl_days"]
        expires_at = None if clean["channel"] == "stable" else now_s + int(ttl_days) * 86400
        payload = {**clean, "expires_at": expires_at, "updated_at": now_iso}
        row = self._update(existing, payload) if existing else self._insert(payload, actor_id)
        forget_portal_recipes()
        return annotate_recipe(row, now=now_s)

    def attach(self, recipe_id: str, package_digest: str, *, actor_id: str | None,
               ttl_days: int | None = None) -> dict | None:
        if not RECIPE_ID.fullmatch(recipe_id or "") or not DIGEST.fullmatch(package_digest or ""):
            raise ValueError("Invalid recipe_id or package_digest")
        existing = self._editable(recipe_id, actor_id)
        if not existing:
            return None
        self._require_package(package_digest)
        now_s = int(time.time())
        now_iso = datetime.fromtimestamp(now_s, tz=timezone.utc).isoformat()
        eff_ttl = existing["ttl_days"] if ttl_days is None else ttl_days
        if existing["channel"] == "stable":
            expires_at = None
        else:
            if not isinstance(eff_ttl, int) or eff_ttl <= 0 or eff_ttl > 365:
                raise ValueError("ttl_days must be between 1 and 365")
            expires_at = now_s + eff_ttl * 86400
        row = self._update(existing, {
            "package_digest": package_digest,
            "ttl_days": eff_ttl if existing["channel"] != "stable" else None,
            "expires_at": expires_at,
            "updated_at": now_iso,
        })
        forget_portal_recipes()
        return annotate_recipe(row, now=now_s)

    def delete(self, recipe_id: str, *, actor_id: str) -> bool:
        existing = self._editable(recipe_id, actor_id)
        if not existing:
            return False
        query = self.client.table("arcade_recipes").delete().eq("recipe_id", recipe_id)
        if existing.get("created_by") is not None:
            query = query.eq("created_by", existing["created_by"])
        deleted = bool(query.execute().data)
        forget_portal_recipes()
        return deleted


def portal_recipes(client) -> list[dict]:
    global _portal_listing
    now = time.monotonic()
    with _portal_lock:
        cached, generation = _portal_listing, _portal_generation
    if cached is not None and cached[0] is client and cached[1] > now:
        return cached[2]
    items = RecipeStore(client).list()
    with _portal_lock:
        if generation == _portal_generation:
            _portal_listing = (client, now + PORTAL_LISTING_SECONDS, items)
    return items


def forget_portal_recipes() -> None:
    global _portal_listing, _portal_generation
    with _portal_lock:
        _portal_generation += 1
        _portal_listing = None


def recipe_store(request: Request) -> RecipeStore:
    return RecipeStore(request.app.state.mcp_supabase)


def _preview_token_ok(request: Request) -> bool:
    expected = (os.environ.get("ARCADE_PREVIEW_TOKEN") or "").strip()
    if not expected:
        return False
    auth = request.headers.get("authorization") or ""
    if not auth.lower().startswith("bearer "):
        return False
    supplied = auth[7:].strip()
    return bool(supplied) and hmac.compare_digest(supplied, expected)


_bearer = HTTPBearer(auto_error=False)


def recipe_publisher(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
):
    """Accept either a valid CI ARCADE_PREVIEW_TOKEN bearer or a signed-in Commons user."""
    if _preview_token_ok(request):
        return None
    override = request.app.dependency_overrides.get(current_user)
    if override is not None:
        return override()
    if credentials is None or not credentials.credentials:
        raise HTTPException(401, "Sign in to publish an arcade recipe")
    return current_user(request, credentials)


class AttachRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    package_digest: str = Field(pattern=DIGEST.pattern)
    ttl_days: int | None = Field(default=None, ge=1, le=365)


@router.get("/recipes")
def list_recipes(
    game_id: str | None = None,
    channel: Literal["stable", "preview", "mod"] | None = None,
    include_expired: bool = True,
    recipes: RecipeStore = Depends(recipe_store),
):
    if game_id is not None and not GAME_ID.match(game_id):
        raise HTTPException(400, "Invalid game_id")
    return {"recipes": recipes.list(game_id=game_id, channel=channel, include_expired=include_expired)}


@router.get("/recipes/{recipe_id}")
def get_recipe(recipe_id: str, recipes: RecipeStore = Depends(recipe_store)):
    if not RECIPE_ID.fullmatch(recipe_id):
        raise HTTPException(400, "Invalid recipe_id")
    found = recipes.get(recipe_id)
    if not found:
        raise HTTPException(404, "Unknown recipe")
    return found


@router.post("/recipes")
async def publish_recipe(request: Request, user=Depends(recipe_publisher),
                         recipes: RecipeStore = Depends(recipe_store)):
    body = await request.body()
    if len(body) > MAX_RECIPE_BYTES:
        raise HTTPException(413, "Recipe exceeds size limit")
    try:
        doc = json.loads(body.decode("utf-8"))
        saved = await run_in_threadpool(recipes.upsert, doc, actor_id=str(user.id) if user else None)
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise HTTPException(400, "Invalid JSON recipe") from None
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    return saved


@router.post("/recipes/{recipe_id}/attach")
def attach_recipe_package(recipe_id: str, payload: AttachRequest, user=Depends(recipe_publisher),
                          recipes: RecipeStore = Depends(recipe_store)):
    if not RECIPE_ID.fullmatch(recipe_id):
        raise HTTPException(400, "Invalid recipe_id")
    try:
        updated = recipes.attach(recipe_id, payload.package_digest, actor_id=str(user.id) if user else None,
                                 ttl_days=payload.ttl_days)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    if not updated:
        raise HTTPException(404, "Unknown recipe")
    return updated


@router.delete("/recipes/{recipe_id}")
def delete_recipe(recipe_id: str, user=Depends(current_user),
                  recipes: RecipeStore = Depends(recipe_store)):
    if not RECIPE_ID.fullmatch(recipe_id):
        raise HTTPException(400, "Invalid recipe_id")
    if not recipes.delete(recipe_id, actor_id=str(user.id)):
        raise HTTPException(404, "Unknown recipe")
    return {"ok": True, "recipe_id": recipe_id}
