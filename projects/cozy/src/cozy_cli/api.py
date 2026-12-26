"""Thin stdlib HTTP client for Cozy Commons Smart Home endpoints."""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any

from .keystore import get_api_url, get_secret

SMART_HOME_ACCOUNT = "smart-home-token"
SMART_HOME_ENV_VARS = ("COZY_HOME_TOKEN", "COZY_HOME_INGEST_TOKEN")


class ApiError(RuntimeError):
    """Raised on HTTP or network errors talking to Cozy Commons."""


def resolve_home_token() -> tuple[str, str]:
    token, source = get_secret(SMART_HOME_ACCOUNT, SMART_HOME_ENV_VARS)
    if not token:
        raise ApiError("Not authenticated. Run `cozy home login` to store a revocable Cozy Home key.")
    return token, source


def home_request(
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    *,
    token: str | None = None,
    api_url: str | None = None,
) -> dict[str, Any]:
    bearer = token
    if bearer is None:
        bearer, _ = resolve_home_token()
    base = (api_url or get_api_url()).rstrip("/")
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        f"{base}/smart-home{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {bearer}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "cozy-cli/0.1",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", errors="replace")
        detail = raw
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and parsed.get("detail"):
                detail = str(parsed["detail"])
        except json.JSONDecodeError:
            pass
        raise ApiError(f"HTTP {error.code}: {detail[:200]}") from error
    except urllib.error.URLError as error:
        raise ApiError(f"Could not reach {base}: {error.reason}") from error
