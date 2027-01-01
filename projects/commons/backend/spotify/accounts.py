"""Per-user Spotify account storage.

Each user onboards by connecting their own Spotify account (OAuth
authorization code flow against the one shared Spotify app). The OAuth
refresh token is encrypted at rest with Fernet (key from
SPOTIFY_CREDENTIALS_KEY, via credential_keys.py) and only ever leaves
the server inside Spotify token calls made by the poller. Spotify
rotates refresh tokens on some grants, so the poller persists whatever
token set a refresh returns — that write is this module's store_tokens.

API access is per-account: onboarding mints a personal bearer token
("ccs_..."), shown once. Only its sha256 hash is stored. Every /spotify
request resolves the token to exactly one account, so one person's
token can never read another person's listening.

Each account belongs to the signed-in Commons user who connected it
(owner_user_id). Reconnecting the same Spotify login replaces that
row's credentials and token in place, so the old token stops working
and the play history stays; a different Spotify login starts a fresh
row.
"""

from __future__ import annotations

import secrets
from datetime import datetime, timedelta, timezone

from cryptography.fernet import InvalidToken, MultiFernet

from connector_auth import hash_bearer_token, resolve_row_by_token
from credential_keys import credentials_fernet


class AccountError(Exception):
    pass


def _fernet() -> MultiFernet:
    return credentials_fernet("SPOTIFY_CREDENTIALS_KEY", AccountError)


def encrypt_secret(plaintext: str) -> str:
    return _fernet().encrypt(plaintext.encode("utf-8")).decode("utf-8")


def decrypt_secret(ciphertext: str) -> str:
    try:
        return _fernet().decrypt(ciphertext.encode("utf-8")).decode("utf-8")
    except InvalidToken:
        raise AccountError(
            "Could not decrypt stored credentials (SPOTIFY_CREDENTIALS_KEY mismatch?)"
        )


def hash_token(token: str) -> str:
    return hash_bearer_token(token)


def mint_token() -> str:
    return "ccs_" + secrets.token_urlsafe(32)


def access_expiry(expires_in) -> str:
    """ISO timestamp for an access token living `expires_in` seconds."""
    try:
        seconds = int(expires_in)
    except (TypeError, ValueError):
        seconds = 3600
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()


def create_account(
    supabase,
    owner_user_id,
    label,
    spotify_user_id,
    refresh_token,
    access_token=None,
    expires_in=None,
    scopes="",
) -> dict:
    """Store a freshly connected Spotify account and mint its API token.

    One account per Commons user. Reconnecting the same Spotify login
    replaces that row's credentials and token in place (retiring the old
    token) and keeps its history. Connecting a different Spotify login
    deletes the user's old row and its history first.

    Returns {"id", "label", "spotify_user_id", "token"} — the token
    plaintext is shown ONCE here and never again.
    """
    if not owner_user_id:
        raise AccountError("a signed-in Commons user is required")
    label = (label or "").strip()[:80] or "spotify"
    if not refresh_token:
        raise AccountError("a Spotify refresh token is required")
    token = mint_token()
    row = {
        "label": label,
        "spotify_user_id": spotify_user_id,
        "refresh_token_enc": encrypt_secret(refresh_token),
        "access_token_enc": encrypt_secret(access_token) if access_token else None,
        "access_expires_at": access_expiry(expires_in) if access_token else None,
        "scopes": scopes or "",
        "token_hash": hash_token(token),
        "token_prefix": token[:12],
        "owner_user_id": str(owner_user_id),
    }
    owned = (
        supabase.table("spotify_accounts")
        .select("id,spotify_user_id")
        .eq("owner_user_id", str(owner_user_id))
        .execute()
    ).data or []
    keep = next(
        (r for r in owned if spotify_user_id and r.get("spotify_user_id") == spotify_user_id),
        None,
    )
    # History follows the Spotify login, not the Commons user: a row for a
    # different Spotify account (or a duplicate) is deleted with its plays,
    # so connecting someone else's Spotify can never inherit or expose theirs.
    for old in owned:
        if keep is None or old["id"] != keep["id"]:
            supabase.table("spotify_accounts").delete().eq("id", old["id"]).execute()
    if keep:
        res = (
            supabase.table("spotify_accounts")
            .update(row)
            .eq("id", keep["id"])
            .execute()
        )
        created = (res.data or [{}])[0] or {"id": keep["id"]}
    else:
        res = supabase.table("spotify_accounts").insert(row).execute()
        created = (res.data or [{}])[0]
    if not created.get("id"):
        raise AccountError("could not create the Spotify account")
    return {
        "id": created["id"],
        "label": label,
        "spotify_user_id": spotify_user_id,
        "token": token,
    }


def _account_from_row(row: dict) -> dict:
    return {
        "id": row["id"],
        "label": row.get("label"),
        "spotify_user_id": row.get("spotify_user_id"),
        "refresh_token": decrypt_secret(row["refresh_token_enc"]),
        "access_token": (
            decrypt_secret(row["access_token_enc"]) if row.get("access_token_enc") else None
        ),
        "access_expires_at": row.get("access_expires_at"),
        "scopes": row.get("scopes") or "",
        "last_polled_at": row.get("last_polled_at"),
    }


_ACCOUNT_COLUMNS = (
    "id,label,spotify_user_id,refresh_token_enc,access_token_enc,"
    "access_expires_at,scopes,token_hash,last_polled_at"
)


def _row_by_token(supabase, token: str, columns: str) -> dict:
    return resolve_row_by_token(
        supabase,
        "spotify_accounts",
        token,
        prefix="ccs_",
        columns=columns,
        error_type=AccountError,
    )


def get_account_by_token(supabase, token: str) -> dict:
    """Resolve a bearer token to its account, with tokens decrypted.

    Raises AccountError when the token is unknown.
    """
    return _account_from_row(_row_by_token(supabase, token, _ACCOUNT_COLUMNS))


def get_account_row_by_token(supabase, token: str) -> dict:
    """Resolve a bearer token to its account without decrypting anything.

    What the read routes need: they act on the account id only, so the
    Spotify tokens stay encrypted on every request.
    """
    row = _row_by_token(
        supabase, token, "id,label,spotify_user_id,last_polled_at,token_hash"
    )
    return {
        "id": row["id"],
        "label": row.get("label"),
        "spotify_user_id": row.get("spotify_user_id"),
        "last_polled_at": row.get("last_polled_at"),
    }


def list_poll_accounts(supabase) -> list[dict]:
    """Every owned account (tokens decrypted), for the poller.

    Server-side only: the poller runs with the service key and acts for
    every onboarded account, exactly like ESPN's lineup automation list.
    Rows without an owner_user_id predate Commons sign-in at onboarding
    (anyone could create one) and are not polled; their owner reconnects.
    """
    res = (
        supabase.table("spotify_accounts")
        .select(_ACCOUNT_COLUMNS + ",owner_user_id")
        .execute()
    )
    return [_account_from_row(row) for row in res.data or [] if row.get("owner_user_id")]


def store_tokens(
    supabase, account_id, *, refresh_token=None, access_token=None, expires_in=None
) -> None:
    """Persist a token set after a refresh (Spotify may rotate both).

    Only the fields actually returned are written; a refresh response
    without a new refresh token leaves the stored one in place.
    """
    update = {}
    if refresh_token:
        update["refresh_token_enc"] = encrypt_secret(refresh_token)
    if access_token:
        update["access_token_enc"] = encrypt_secret(access_token)
        update["access_expires_at"] = access_expiry(expires_in)
    if update:
        supabase.table("spotify_accounts").update(update).eq("id", account_id).execute()


def mark_polled(supabase, account_id) -> None:
    supabase.table("spotify_accounts").update(
        {"last_polled_at": datetime.now(timezone.utc).isoformat()}
    ).eq("id", account_id).execute()


def linked_account_summary(supabase, owner_user_id) -> dict | None:
    """Non-secret summary of the Commons user's connected Spotify account, or None."""
    rows = (
        supabase.table("spotify_accounts")
        .select("id,label,spotify_user_id,last_polled_at")
        .eq("owner_user_id", str(owner_user_id))
        .limit(1)
        .execute()
        .data
        or []
    )
    if not rows:
        return None
    row = rows[0]
    return {
        "id": row["id"],
        "label": row.get("label"),
        "spotify_user_id": row.get("spotify_user_id"),
        "last_polled_at": row.get("last_polled_at"),
    }


def get_account_by_owner(supabase, owner_user_id) -> dict:
    """Resolve the signed-in Commons user's Spotify account without decrypting secrets."""
    summary = linked_account_summary(supabase, owner_user_id)
    if summary is None:
        raise AccountError("no linked account")
    return summary


def delete_account_for_owner(supabase, owner_user_id) -> bool:
    """Delete the Commons user's Spotify account row (cascades plays and snapshots)."""
    res = (
        supabase.table("spotify_accounts")
        .delete()
        .eq("owner_user_id", str(owner_user_id))
        .execute()
    )
    return bool(res.data)


def delete_account(supabase, account_id) -> str:
    """Delete one account row (self-service disconnect).

    The caller's token resolved to this account, so an account can only
    ever delete itself. spotify_plays and spotify_top_snapshots declare
    ``user_id ... references spotify_accounts(id) on delete cascade``
    (migration 0100), so the account's listening history goes with it.
    Once the row is gone the token hash is gone too, so the token
    resolves to nothing and every later request with it is a 401.
    """
    supabase.table("spotify_accounts").delete().eq("id", account_id).execute()
    return account_id
