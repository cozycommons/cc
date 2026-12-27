"""Server-side poller for the Spotify listening tracker.

A dumb frequent tick (Coolify Scheduled Task, ``*/15 * * * *``) runs
``python -m spotify.poller`` in the backend container; all logic lives
here, in code:

  - For every connected account: make sure the stored access token is
    fresh (refreshing through Spotify when it is expired or close to
    it, and persisting any rotated refresh token), pull the last 50
    recently-played items, and ingest them. Ingest dedupes on
    (user, played_at, item_id), so the 15-minute cadence can overlap
    the 50-play window generously — cadence is what keeps plays from
    scrolling off the feed unseen, dedupe is what makes overlap free.
  - Once a day per account, snapshot top tracks and top artists for
    all three time ranges. The snapshot row is keyed by day, so extra
    ticks the same day skip the calls entirely.
  - Isolation: a per-account failure (revoked grant, a Spotify error)
    is caught, logged and counted; it never stops the fan-out. An
    account whose refresh is refused is left alone until the user
    re-onboards — every later tick retries and fails the same way,
    which is the visible signal.

Exit codes: 0 when the tick completes (even with per-account failures);
non-zero only on systemic failure before account work (missing service
credentials, account list unreadable). Logs go to stdout under the
``spotify.poller`` logger — one line per account and one summary line
per tick — which is the audit trail Coolify's container logs show.
"""

from __future__ import annotations

import logging
import os
from datetime import date, datetime, timedelta, timezone

from dotenv import load_dotenv
from supabase_http import create_resilient_supabase_client

from . import accounts, logic
from .spotify_client import SpotifyAuthError, SpotifyError, TIME_RANGES, get_client

logger = logging.getLogger("spotify.poller")

RECENTLY_PLAYED_LIMIT = 50
REFRESH_SKEW = timedelta(seconds=60)


def _parse_ts(value) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def ensure_access_token(supabase, account: dict, client) -> str:
    """The account's usable access token, refreshing (and persisting
    any rotation) when the stored one is missing or near expiry."""
    expires_at = _parse_ts(account.get("access_expires_at"))
    if (
        account.get("access_token")
        and expires_at is not None
        and expires_at > datetime.now(timezone.utc) + REFRESH_SKEW
    ):
        return account["access_token"]
    refreshed = client.refresh(account["refresh_token"])
    access_token = refreshed.get("access_token")
    if not access_token:
        raise SpotifyError("Spotify refresh returned no access token")
    accounts.store_tokens(
        supabase,
        account["id"],
        refresh_token=refreshed.get("refresh_token"),
        access_token=access_token,
        expires_in=refreshed.get("expires_in"),
    )
    return access_token


def _snapshot_due(supabase, account_id, today: str) -> bool:
    rows = (
        supabase.table("spotify_top_snapshots")
        .select("id")
        .eq("user_id", account_id)
        .eq("captured_on", today)
        .limit(1)
        .execute()
        .data
        or []
    )
    return not rows


def poll_account(supabase, account: dict, client, today: str | None = None) -> dict:
    """One account's poll: recent plays in, daily top snapshots if due."""
    today = today or date.today().isoformat()
    access_token = ensure_access_token(supabase, account, client)
    result = logic.ingest_plays(
        supabase, account["id"], client.recently_played(access_token, RECENTLY_PLAYED_LIMIT)
    )
    snapshots = 0
    if _snapshot_due(supabase, account["id"], today):
        for kind, fetch in (("tracks", client.top_tracks), ("artists", client.top_artists)):
            for time_range in TIME_RANGES:
                logic.snapshot_top_items(
                    supabase, account["id"], kind, time_range,
                    fetch(access_token, time_range), captured_on=today,
                )
                snapshots += 1
    accounts.mark_polled(supabase, account["id"])
    return {"account_id": account["id"], **result, "snapshots": snapshots}


def run_tick(supabase, client) -> dict:
    """Poll every connected account; one failure never stops the rest."""
    summary = {"accounts": 0, "polled": 0, "auth_failed": 0, "failed": 0, "stored": 0}
    for account in accounts.list_poll_accounts(supabase):
        summary["accounts"] += 1
        try:
            result = poll_account(supabase, account, client)
        except SpotifyAuthError:
            summary["auth_failed"] += 1
            logger.warning("spotify poll skipped account %s: grant refused", account["id"])
            continue
        except Exception:
            summary["failed"] += 1
            logger.exception("spotify poll failed for account %s", account["id"])
            continue
        summary["polled"] += 1
        summary["stored"] += result["stored"]
        logger.info(
            "spotify polled account %s: seen=%s stored=%s snapshots=%s",
            account["id"], result["seen"], result["stored"], result["snapshots"],
        )
    logger.info("spotify poll tick complete: %s", summary)
    return summary


def main() -> int:
    logging.basicConfig(level=logging.INFO)
    load_dotenv(dotenv_path=".env.local", override=True)
    url = os.environ.get("SUPABASE_URL")
    key = os.environ.get("SUPABASE_SERVICE_KEY")
    if not url or not key:
        logger.error("SUPABASE_URL / SUPABASE_SERVICE_KEY are required")
        return 1
    try:
        client = get_client()
    except SpotifyError as e:
        logger.error("%s", e)
        return 1
    supabase = create_resilient_supabase_client(url, key)
    run_tick(supabase, client)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
