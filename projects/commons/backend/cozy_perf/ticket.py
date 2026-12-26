"""A signed pass for sending perf events. It says which player without saying who: a hash, not an id or an email."""
from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import time

PREFIX = "pt1."
TTL_SECONDS = 24 * 3600
MIN_SECRET_LENGTH = 32
TICKET = re.compile(r"^pt1\.([A-Za-z0-9_-]{1,256})\.([A-Za-z0-9_-]{43})$")


class TicketsUnavailable(Exception):
    pass


def ticket_secret() -> str:
    secret = os.environ.get("PERF_TICKET_SECRET", "")
    if len(secret) < MIN_SECRET_LENGTH:
        raise TicketsUnavailable("PERF_TICKET_SECRET is not set or is shorter than 32 characters")
    return secret


def _encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _sign(secret: str, payload: str) -> str:
    return _encode(hmac.new(secret.encode(), f"{PREFIX}{payload}".encode(), hashlib.sha256).digest())


def pseudonym(secret: str, user_id: str) -> str:
    return hmac.new(secret.encode(), user_id.encode(), hashlib.sha256).hexdigest()[:16]


def mint_ticket(user_id: str, *, now: float | None = None) -> dict:
    secret = ticket_secret()
    expires_at = int(time.time() if now is None else now) + TTL_SECONDS
    payload = _encode(json.dumps({"u": pseudonym(secret, user_id), "e": expires_at}, separators=(",", ":")).encode())
    return {"ticket": f"{PREFIX}{payload}.{_sign(secret, payload)}", "expires_at": expires_at}


def verify_ticket(ticket: str, *, now: float | None = None) -> str | None:
    """The pseudonym in a good ticket, or None."""
    found = TICKET.fullmatch(ticket) if isinstance(ticket, str) else None
    if not found:
        return None
    payload, signature = found.groups()
    if not hmac.compare_digest(signature, _sign(ticket_secret(), payload)):
        return None
    try:
        claims = json.loads(_decode(payload))
        user, expires_at = claims["u"], claims["e"]
    except (binascii.Error, ValueError, KeyError, TypeError):
        return None
    if not isinstance(expires_at, int) or expires_at <= (time.time() if now is None else now):
        return None
    return user if isinstance(user, str) and re.fullmatch(r"[0-9a-f]{16}", user) else None
