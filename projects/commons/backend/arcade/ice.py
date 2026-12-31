"""Optional Cloudflare Calls TURN ICE server provisioning with STUN-only fallback.

Zero hardcoded secrets: activates only when both CLOUDFLARE_TURN_TOKEN_ID and
CLOUDFLARE_TURN_API_TOKEN are set in the environment. Any configuration gap or
upstream failure falls back cleanly to STUN-only without logging credentials.
"""
from __future__ import annotations

import hmac
import logging
import os
import re
import threading
import time

import httpx

logger = logging.getLogger(__name__)

DEFAULT_ICE_SERVERS: list[dict] = [{"urls": ["stun:stun.cloudflare.com:3478"]}]
CLOUDFLARE_TURN_BASE = "https://rtc.live.cloudflare.com/v1/turn/keys"
TURN_TOKEN_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")
ICE_URL_PREFIXES = ("stun:", "stuns:", "turn:", "turns:")
TURN_TTL_S = 3600
TURN_CACHE_MARGIN_RATIO = 0.5
TURN_TIMEOUT_S = 2.5

_cache_lock = threading.Lock()
_cache_entry: tuple[str, str, float, list[dict]] | None = None


def _clone_servers(servers: list[dict]) -> list[dict]:
    return [
        {**server, "urls": list(server["urls"])}
        for server in servers
    ]


def _sanitize_ice_servers(raw: object) -> list[dict]:
    items = raw if isinstance(raw, list) else [raw] if isinstance(raw, dict) else []
    servers: list[dict] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        raw_urls = item.get("urls")
        if isinstance(raw_urls, str):
            candidates = [raw_urls]
        elif isinstance(raw_urls, list):
            candidates = raw_urls
        else:
            candidates = []
        urls = [
            url for url in candidates
            if isinstance(url, str) and url.lower().startswith(ICE_URL_PREFIXES)
        ]
        if not urls:
            continue
        entry: dict = {"urls": urls}
        username = item.get("username")
        credential = item.get("credential")
        if isinstance(username, str) and username:
            entry["username"] = username
        if isinstance(credential, str) and credential:
            entry["credential"] = credential
        servers.append(entry)
    return servers


def clear_ice_cache() -> None:
    """Reset the in-process TURN credential cache (primarily for tests)."""
    global _cache_entry
    with _cache_lock:
        _cache_entry = None


def get_ice_servers(*, ttl: int = TURN_TTL_S, now: float | None = None) -> list[dict]:
    """Return short-lived TURN+STUN ICE servers when configured, else STUN-only."""
    global _cache_entry
    token_id = os.environ.get("CLOUDFLARE_TURN_TOKEN_ID", "").strip()
    api_token = os.environ.get("CLOUDFLARE_TURN_API_TOKEN", "").strip()
    if not token_id or not api_token:
        return _clone_servers(DEFAULT_ICE_SERVERS)
    if not TURN_TOKEN_ID_RE.fullmatch(token_id):
        logger.warning("CLOUDFLARE_TURN_TOKEN_ID format invalid; falling back to STUN-only")
        return _clone_servers(DEFAULT_ICE_SERVERS)

    current = time.monotonic() if now is None else now
    with _cache_lock:
        if (
            _cache_entry is not None
            and hmac.compare_digest(_cache_entry[0], token_id)
            and hmac.compare_digest(_cache_entry[1], api_token)
            and _cache_entry[2] > current
        ):
            return _clone_servers(_cache_entry[3])

    safe_ttl = max(60, min(int(ttl), 86400))
    url = f"{CLOUDFLARE_TURN_BASE}/{token_id}/credentials/generate-ice-servers"
    try:
        with httpx.Client(timeout=TURN_TIMEOUT_S, follow_redirects=False) as client:
            resp = client.post(
                url,
                headers={"Authorization": f"Bearer {api_token}", "Content-Type": "application/json"},
                json={"ttl": safe_ttl},
            )
        if resp.status_code not in (200, 201):
            logger.warning("Cloudflare TURN credential mint failed (HTTP %s); falling back to STUN-only", resp.status_code)
            return _clone_servers(DEFAULT_ICE_SERVERS)
        data = resp.json()
        servers = _sanitize_ice_servers(data.get("iceServers") if isinstance(data, dict) else None)
        if not servers:
            logger.warning("Cloudflare TURN credential mint returned no usable ICE servers; falling back to STUN-only")
            return _clone_servers(DEFAULT_ICE_SERVERS)
    except (httpx.HTTPError, ValueError, TypeError) as err:
        logger.warning("Cloudflare TURN credential mint failed (%s); falling back to STUN-only", type(err).__name__)
        return _clone_servers(DEFAULT_ICE_SERVERS)

    expires_at = current + max(30.0, safe_ttl * TURN_CACHE_MARGIN_RATIO)
    with _cache_lock:
        _cache_entry = (token_id, api_token, expires_at, _clone_servers(servers))
    return _clone_servers(servers)
