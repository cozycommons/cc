import hashlib
import hmac
import re
from dataclasses import dataclass
from datetime import datetime, timezone

from fastapi import HTTPException

from commons_roles import user_role

SCOPES = frozenset({"arcade:release", "arcade:stage", "perf:read"})


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def now():
    return datetime.now(timezone.utc)


def require_admin(db, owner):
    if user_role(db, owner) != "admin":
        raise HTTPException(403, "These permissions require a Commons admin.")


@dataclass(frozen=True)
class CliIdentity:
    id: str
    token_id: str
    label: str
    token_prefix: str
    scopes: list[str]
    expires_at: str | None


def authenticate_cli_token(db, raw_token: str, required_scope: str | None) -> CliIdentity:
    refused = HTTPException(401, "Invalid or expired CLI key.")
    if not re.fullmatch(r"czc_[A-Za-z0-9_-]{43}", raw_token):
        raise refused
    hashed = digest(raw_token)
    rows = db.table("cli_tokens").select("*").eq("token_hash", hashed).limit(1).execute().data
    if not rows or not hmac.compare_digest(rows[0]["token_hash"], hashed):
        raise refused
    row = rows[0]
    expires = row.get("expires_at")
    if row.get("revoked_at") or (expires and datetime.fromisoformat(expires) <= now()):
        raise refused
    scopes = row["scopes"]
    if not scopes or not set(scopes) <= SCOPES:
        raise refused
    if required_scope and required_scope not in scopes and not (
        required_scope == "arcade:stage" and "arcade:release" in scopes
    ):
        raise HTTPException(403, "Missing CLI permission.")
    owner = row["owner_user_id"]
    require_admin(db, owner)
    updated = (db.table("cli_tokens").update({"last_used_at": now().isoformat()})
               .eq("id", row["id"]).eq("owner_user_id", owner).is_("revoked_at", "null").execute())
    if not updated.data:
        raise refused
    return CliIdentity(owner, row["id"], row["label"], row["token_prefix"], scopes, expires)
