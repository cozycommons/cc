import hmac
import re
import secrets
from datetime import datetime, timedelta
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Security
from postgrest.exceptions import APIError
from pydantic import BaseModel

from commons_account.routes import client, current_user_live, require_live_user
from commons_roles import user_role
from sign_in import client_ip, rate_limit
from test_accounts.routes import commons_origin
from .auth import SCOPES, CliIdentity, digest, now, require_admin

router = APIRouter()
TTL = 600
TOKEN_FIELDS = ("id", "label", "token_prefix", "scopes", "created_at", "last_used_at", "expires_at", "revoked_at")
CHALLENGE_FIELDS = ("user_code", "label", "scopes", "status", "expires_at")


class Start(BaseModel, extra="forbid"):
    label: str
    scopes: list[str]
    poll_token_hash: str


class Decision(BaseModel, extra="forbid"):
    user_code: str


class Poll(BaseModel, extra="forbid"):
    challenge_id: UUID
    poll_secret: str


@router.post("/auth/start")
def start(request: Request, body: Start):
    rate_limit(f"cli-start:{client_ip(request)}", limit=10, window_s=600)
    if not (body.label.strip() and len(body.label) <= 80 and body.label.isascii() and body.label.isprintable()):
        raise HTTPException(400, "Use a printable ASCII machine name of 1 to 80 characters.")
    if not body.scopes or len(body.scopes) > len(SCOPES) or not set(body.scopes) <= SCOPES:
        raise HTTPException(400, "Invalid CLI permissions.")
    if not re.fullmatch("[0-9a-f]{64}", body.poll_token_hash):
        raise HTTPException(400, "Invalid poll hash.")
    db = client(request)
    db.table("cli_login_challenges").delete().lt("expires_at", (now() - timedelta(days=1)).isoformat()).execute()
    letters = "".join(secrets.choice("ABCDEFGHJKLMNPQRSTUVWXYZ23456789") for _ in range(8))
    code = letters[:4] + "-" + letters[4:]
    try:
        row = db.table("cli_login_challenges").insert({
            "user_code": code, "poll_token_hash": body.poll_token_hash, "status": "pending",
            "label": body.label.strip(), "scopes": sorted(set(body.scopes)),
            "expires_at": (now() + timedelta(seconds=TTL)).isoformat(),
        }).execute().data[0]
    except APIError as error:
        if error.code == "23505":
            raise HTTPException(409, "Start a new sign-in.") from None
        raise HTTPException(503, "Sign-in unavailable.") from None
    return {"challenge_id": row["id"], "user_code": code, "expires_in": TTL,
            "verify_url": f"{commons_origin()}/account#cli-approve?code={code}"}


def confirmed(user=Depends(current_user_live)):
    require_live_user(user)
    if not getattr(user, "email_confirmed_at", None):
        raise HTTPException(403, "Confirm your email first.")
    return user


def challenge_for(db, code, user):
    require_live_user(user)
    rate_limit(f"cli-confirm:{user.id}", limit=60, window_s=600)
    if not re.fullmatch("[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}", code):
        raise HTTPException(400, "Invalid sign-in code.")
    rows = (db.table("cli_login_challenges").select("id," + ",".join(CHALLENGE_FIELDS))
            .eq("user_code", code).limit(1).execute().data)
    if not rows:
        raise HTTPException(404, "Unknown sign-in code.")
    if datetime.fromisoformat(rows[0]["expires_at"]) <= now():
        raise HTTPException(410, "Sign-in expired.")
    return rows[0]


@router.get("/auth/challenge")
def challenge(request: Request, code: str, user=Depends(confirmed)):
    row = challenge_for(client(request), code, user)
    return {**{key: row[key] for key in CHALLENGE_FIELDS}, "requires_admin": True}


def decide(db, code, user, approve):
    row = challenge_for(db, code, user)
    change = {"status": "denied"}
    if approve:
        require_admin(db, user.id)
        change = {"status": "approved", "approved_by": str(user.id)}
    changed = (db.table("cli_login_challenges").update(change).eq("id", row["id"])
               .eq("status", "pending").gt("expires_at", now().isoformat()).execute().data)
    if not changed:
        raise HTTPException(409, "Sign-in is no longer pending.")
    return {"status": change["status"]}


@router.post("/auth/approve")
def approve(request: Request, body: Decision, user=Depends(confirmed)):
    return decide(client(request), body.user_code, user, True)


@router.post("/auth/deny")
def deny(request: Request, body: Decision, user=Depends(current_user_live)):
    return decide(client(request), body.user_code, user, False)


@router.post("/auth/poll")
def poll(request: Request, body: Poll):
    rate_limit(f"cli-poll:{client_ip(request)}", limit=120, window_s=60)
    db = client(request)
    challenge_id = str(body.challenge_id)
    if not 32 <= len(body.poll_secret) <= 128:
        raise HTTPException(401, "Invalid sign-in.")
    rows = db.table("cli_login_challenges").select("*").eq("id", challenge_id).limit(1).execute().data
    if not rows or not hmac.compare_digest(rows[0]["poll_token_hash"], digest(body.poll_secret)):
        raise HTTPException(401, "Invalid sign-in.")
    row = rows[0]
    gone = HTTPException(410, "Sign-in expired or already used.")
    if datetime.fromisoformat(row["expires_at"]) <= now() or row["status"] == "consumed":
        raise gone
    if row["status"] in ("pending", "denied"):
        return {"status": row["status"]}
    changed = (db.table("cli_login_challenges").update({"status": "consumed"})
               .eq("id", challenge_id).eq("status", "approved").gt("expires_at", now().isoformat())
               .execute().data)
    if not changed:
        raise gone
    approved = changed[0]
    owner = approved["approved_by"]
    require_admin(db, owner)
    token = "czc_" + secrets.token_urlsafe(32)
    issued = db.table("cli_tokens").insert({
        "owner_user_id": owner, "token_hash": digest(token), "token_prefix": token[:10],
        "label": approved["label"], "scopes": approved["scopes"],
    }).execute().data[0]
    return {"status": "approved", "token": token, "id": issued["id"], "label": issued["label"],
            "token_prefix": issued["token_prefix"], "scopes": issued["scopes"], "expires_at": issued.get("expires_at")}


def account(user=Security(current_user_live, scopes=["cli:self"])):
    return user if isinstance(user, CliIdentity) else require_live_user(user)


@router.get("/auth/whoami")
def whoami(request: Request, user=Depends(account)):
    cli = isinstance(user, CliIdentity)
    return {"auth_type": "cli" if cli else "jwt", "user_id": str(user.id),
            "role": "admin" if cli else user_role(client(request), user.id),
            "label": user.label if cli else None, "token_prefix": user.token_prefix if cli else None,
            "scopes": user.scopes if cli else [], "expires_at": user.expires_at if cli else None}


@router.get("/tokens")
def keys(request: Request, user=Depends(account)):
    tokens = []
    while True:
        query = (client(request).table("cli_tokens").select(",".join(TOKEN_FIELDS))
                 .eq("owner_user_id", str(user.id)).order("id").limit(100))
        if tokens:
            query = query.gt("id", tokens[-1]["id"])
        rows = query.execute().data
        tokens.extend({k: row.get(k) for k in TOKEN_FIELDS} for row in rows)
        if len(rows) < 100:
            tokens.sort(key=lambda row: (not row["revoked_at"], row["created_at"]), reverse=True)
            return {"tokens": tokens}


@router.post("/tokens/{token_id}/revoke")
def revoke(request: Request, token_id: UUID, user=Depends(account)):
    if isinstance(user, CliIdentity) and user.token_id != str(token_id):
        raise HTTPException(403, "CLI keys can only revoke themselves.")
    changed = (client(request).table("cli_tokens").update({"revoked_at": now().isoformat()})
               .eq("owner_user_id", str(user.id)).eq("id", str(token_id)).is_("revoked_at", "null").execute().data)
    if not changed:
        raise HTTPException(404, "No such active CLI key.")
    return {"revoked": True}
