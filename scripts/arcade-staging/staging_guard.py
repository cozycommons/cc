"""Arcade staging runs only on its tailnet host, against its own loopback Supabase."""
import os
import re
from pathlib import Path
from typing import Mapping, NamedTuple
from urllib.parse import urlsplit

SUPABASE_URL = "http://127.0.0.1:56321"
DATABASE_PORT = 56322
TAILNET_HOST = re.compile(r"^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$")
PRODUCTION_MARKERS = ("cozycommons.dev", "supabase.co", "supabase.com")


class Origins(NamedTuple):
    page: str
    api: str
    player: str
    supabase: str


def tailnet_origin(value: str, host: str) -> str:
    parts = urlsplit(value)
    if (parts.scheme != "https" or parts.hostname != host or not parts.port or parts.path.strip("/")
            or parts.query or parts.fragment or parts.username or parts.password):
        raise SystemExit(f"Arcade staging origin {value!r} must be https://{host}:<port>")
    return f"https://{host}:{parts.port}"


def require_staging(environment: Mapping[str, str] = os.environ) -> Origins:
    if environment.get("ARCADE_STAGING") != "1":
        raise SystemExit("Arcade staging requires ARCADE_STAGING=1")
    host = environment.get("ARCADE_STAGING_TAILNET_HOST", "")
    if not TAILNET_HOST.match(host):
        raise SystemExit("ARCADE_STAGING_TAILNET_HOST must be this machine's tailnet name (*.ts.net)")
    if environment.get("SUPABASE_URL") != SUPABASE_URL:
        raise SystemExit(f"Arcade staging requires SUPABASE_URL={SUPABASE_URL}")
    database = urlsplit(environment.get("SUPABASE_DB_URL", f"postgresql://127.0.0.1:{DATABASE_PORT}/postgres"))
    if database.hostname != "127.0.0.1" or database.port != DATABASE_PORT:
        raise SystemExit(f"Arcade staging requires its loopback database on port {DATABASE_PORT}")
    for name, value in environment.items():
        if any(marker in value for marker in PRODUCTION_MARKERS):
            raise SystemExit(f"{name} names a production service; Arcade staging refuses to start")
    if Path(".env.local").exists():
        raise SystemExit(".env.local is present; Arcade staging never loads dotenv files")
    origins = Origins(*(tailnet_origin(environment.get(name, ""), host) for name in (
        "ARCADE_STAGING_PAGE_ORIGIN", "ARCADE_STAGING_API_ORIGIN", "ARCADE_PLAYER_ORIGIN",
        "ARCADE_STAGING_SUPABASE_ORIGIN")))
    if len(set(origins)) != len(origins):
        raise SystemExit("The page, API, player and Supabase origins must be distinct")
    return origins
