"""Config-driven external Arcade services with HMAC-SHA256 SSO launch tickets.

Configured purely via environment variables (never hardcoded in public source):
  ARCADE_EXTERNAL_GAMES_JSON='[
    {
      "id": "example-world",
      "title": "Example World",
      "group": "Hosted Worlds",
      "description": "Self-hosted social game server.",
      "url": "https://world.example.test",
      "sso_path": "/auth/cozy",
      "sso_secret_env": "ARCADE_EXT_EXAMPLE_SECRET"
    }
  ]'

Ticket format matches both private self-hosted servers:
  <base64url(json_payload)>.<base64url(hmac_sha256(secret, payload_b64))>
"""
from __future__ import annotations

import base64
from dataclasses import dataclass
import hashlib
import hmac
import json
import os
import re
import time
from urllib.parse import urlencode, urlsplit
from uuid import UUID

SERVICE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,47}$")
SSO_PATH_RE = re.compile(r"^/[A-Za-z0-9/_\-]{1,120}$")
ALLOWED_SECRET_ENV_RE = re.compile(r"^(?:ARCADE_EXT_[A-Z0-9_]+_SECRET|(?:RC|FV)_COZY_SSO_SECRET)$")
MIN_SECRET_LENGTH = 16
DEFAULT_TICKET_TTL_SECONDS = 120
MAX_SERVICES = 24
FRIDGE_REQUEST_PURPOSE = "fridge-ticket"
MAX_FRIDGE_REQUEST_TTL_SECONDS = 300


@dataclass(frozen=True)
class ExternalService:
    id: str
    title: str
    group: str
    description: str
    url: str
    sso_path: str
    sso_secret_env: str | None
    thumb_url: str | None = None


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _validate_url(raw: str) -> str | None:
    cleaned = raw.strip().rstrip("/")
    if not cleaned or len(cleaned) > 256:
        return None
    parsed = urlsplit(cleaned)
    if parsed.query or parsed.fragment or not parsed.netloc:
        return None
    if parsed.scheme == "https":
        return cleaned
    if parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1"}:
        return cleaned
    return None


def load_services(raw_json: str | None = None) -> list[ExternalService]:
    text = os.environ.get("ARCADE_EXTERNAL_GAMES_JSON", "") if raw_json is None else raw_json
    if not text or not text.strip():
        return []
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return []
    if not isinstance(parsed, list):
        return []

    services: list[ExternalService] = []
    seen: set[str] = set()
    for item in parsed[:MAX_SERVICES]:
        if not isinstance(item, dict):
            continue
        sid = str(item.get("id") or "").strip().lower()
        title = str(item.get("title") or "").strip()[:80]
        url = _validate_url(str(item.get("url") or ""))
        if not sid or not SERVICE_ID_RE.match(sid) or sid in seen or not title or not url:
            continue
        group = str(item.get("group") or "Hosted Worlds").strip()[:48] or "Hosted Worlds"
        description = str(item.get("description") or "").strip()[:240]
        sso_path = str(item.get("sso_path") or "/auth/cozy").strip()
        if not SSO_PATH_RE.match(sso_path) or ".." in sso_path or "//" in sso_path:
            continue
        raw_env = item.get("sso_secret_env")
        sso_secret_env: str | None = None
        if raw_env is not None and str(raw_env).strip():
            cand = str(raw_env).strip()
            if not ALLOWED_SECRET_ENV_RE.match(cand):
                continue
            sso_secret_env = cand
        raw_thumb = item.get("thumb_url")
        thumb_url = _validate_url(str(raw_thumb)) if raw_thumb is not None and str(raw_thumb).strip() else None
        seen.add(sid)
        services.append(
            ExternalService(
                id=sid,
                title=title,
                group=group,
                description=description,
                url=url,
                sso_path=sso_path,
                sso_secret_env=sso_secret_env,
                thumb_url=thumb_url,
            )
        )
    return services


def list_public_services(raw_json: str | None = None) -> list[dict]:
    return [
        {
            "id": svc.id,
            "title": svc.title,
            "group": svc.group,
            "description": svc.description,
            "sso_enabled": svc.sso_secret_env is not None,
            **({"thumb_url": svc.thumb_url} if svc.thumb_url else {}),
        }
        for svc in load_services(raw_json)
    ]


def mint_sso_ticket(
    *,
    sub: str,
    username: str,
    first_name: str,
    last_name: str,
    is_admin: bool,
    secret: str,
    ttl_seconds: int = DEFAULT_TICKET_TTL_SECONDS,
    now_seconds: int | None = None,
) -> str:
    if len(secret) < MIN_SECRET_LENGTH:
        raise ValueError("SSO secret must be at least 16 characters.")
    now = int(time.time()) if now_seconds is None else int(now_seconds)
    payload = {
        "sub": str(sub).strip(),
        "username": str(username).strip(),
        "firstName": str(first_name).strip(),
        "lastName": str(last_name).strip(),
        "isAdmin": bool(is_admin),
        "exp": now + max(15, min(int(ttl_seconds), 300)),
    }
    encoded_payload = _b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = _b64url(
        hmac.new(secret.encode("utf-8"), encoded_payload.encode("ascii"), hashlib.sha256).digest()
    )
    return f"{encoded_payload}.{sig}"


def build_launch_payload(
    service_id: str,
    *,
    sub: str,
    username: str,
    first_name: str,
    last_name: str,
    is_admin: bool,
    raw_json: str | None = None,
    now_seconds: int | None = None,
) -> dict:
    service = next((svc for svc in load_services(raw_json) if svc.id == service_id), None)
    if service is None:
        raise KeyError(service_id)
    if service.sso_secret_env is None:
        return {"id": service.id, "title": service.title, "url": service.url}
    secret = os.environ.get(service.sso_secret_env, "").strip()
    if len(secret) < MIN_SECRET_LENGTH:
        raise RuntimeError(f"SSO secret environment variable {service.sso_secret_env} is not configured.")
    ticket = mint_sso_ticket(
        sub=sub,
        username=username,
        first_name=first_name,
        last_name=last_name,
        is_admin=is_admin,
        secret=secret,
        now_seconds=now_seconds,
    )
    query = urlencode({"ticket": ticket})
    return {
        "id": service.id,
        "title": service.title,
        "url": f"{service.url}{service.sso_path}?{query}",
    }


def verify_fridge_request(service_id: str, ticket: str, *, now_seconds: int | None = None) -> str:
    service = next((svc for svc in load_services() if svc.id == service_id), None)
    if service is None:
        raise KeyError(service_id)
    secret = os.environ.get(service.sso_secret_env, "").strip() if service.sso_secret_env else ""
    if len(secret) < MIN_SECRET_LENGTH:
        raise RuntimeError(f"External service {service_id} has no signing secret.")
    encoded_payload, _, signature = ticket.partition(".")
    expected = _b64url(hmac.new(secret.encode("utf-8"), encoded_payload.encode("utf-8"), hashlib.sha256).digest())
    if not hmac.compare_digest(signature.encode("utf-8"), expected.encode("utf-8")):
        raise PermissionError("signature")
    try:
        claims = json.loads(base64.urlsafe_b64decode(encoded_payload + "=" * (-len(encoded_payload) % 4)))
        expires_at = int(claims["exp"])
        library_id = str(UUID(claims["library_id"]))
        purpose = claims["purpose"]
    except (ValueError, TypeError, KeyError, AttributeError):
        raise PermissionError("claims") from None
    now = int(time.time()) if now_seconds is None else int(now_seconds)
    if purpose != FRIDGE_REQUEST_PURPOSE or not now < expires_at <= now + MAX_FRIDGE_REQUEST_TTL_SECONDS:
        raise PermissionError("claims")
    return library_id
