"""Spotify tracker logic: play normalization, idempotent ingest, stats.

A "play" is one item of Spotify's recently-played feed. Its identity is
(user, played_at, item_id) — the feed returns the last 50 plays on every
poll, so the same play is re-seen constantly; ingest upserts on that key
and a re-poll stores nothing twice. Tracks and podcast episodes share
the play log: an episode play carries its show, which is what makes the
top-podcasts stat computable from our own data (Spotify's top-items
endpoint has no podcast equivalent).

Top tracks/artists are NOT derived from the play log: they come from
Spotify's /me/top endpoint, snapshotted daily by the poller, and the
read path serves the newest snapshot. The headline window is
medium_term (~six months), per the v1 spec.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

MAX_ROWS_PER_USER_READ = 5000
HEADLINE_TIME_RANGE = "medium_term"


class PlayError(ValueError):
    pass


def _parse_played_at(value) -> datetime | None:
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


def normalize_play(item) -> dict | None:
    """Shape one recently-played item for storage; None when unusable.

    The played object rides under "track" for both tracks and episodes;
    its "type" discriminates. Local files and anything without a stable
    id or timestamp cannot be deduped, so they are skipped.
    """
    if not isinstance(item, dict):
        return None
    played_at = _parse_played_at(item.get("played_at"))
    played = item.get("track")
    if played_at is None or not isinstance(played, dict):
        return None
    item_id = played.get("id")
    name = played.get("name")
    if not item_id or not isinstance(name, str) or not name:
        return None
    context = item.get("context") or {}
    row = {
        "played_at": played_at.isoformat(),
        "item_id": item_id,
        "item_name": name,
        "duration_ms": int(played.get("duration_ms") or 0),
        "context_uri": context.get("uri") if isinstance(context, dict) else None,
        "artist_id": None,
        "artist_name": None,
        "album_id": None,
        "album_name": None,
        "show_id": None,
        "show_name": None,
    }
    if played.get("type") == "episode":
        show = played.get("show") or {}
        row["item_type"] = "episode"
        row["show_id"] = show.get("id")
        row["show_name"] = show.get("name")
        if not row["show_id"]:
            return None
    else:
        artists = played.get("artists") or []
        first = artists[0] if artists and isinstance(artists[0], dict) else {}
        album = played.get("album") or {}
        row["item_type"] = "track"
        row["artist_id"] = first.get("id")
        row["artist_name"] = first.get("name")
        row["album_id"] = album.get("id")
        row["album_name"] = album.get("name")
    return row


def ingest_plays(supabase, user_id, items) -> dict:
    """Upsert a batch of recently-played items for one account.

    Returns {"seen": valid items in the batch, "stored": newly stored}.
    Re-polling the same feed page is a no-op: every key already exists.
    """
    if not isinstance(items, list):
        raise PlayError("recently-played items must be a list")
    existing = {
        (str(r.get("played_at")), r.get("item_id"))
        for r in _all_plays(supabase, user_id)
    }
    seen = 0
    stored = 0
    now = datetime.now(timezone.utc).isoformat()
    for item in items:
        row = normalize_play(item)
        if row is None:
            continue
        seen += 1
        key = (row["played_at"], row["item_id"])
        if key not in existing:
            stored += 1
            existing.add(key)
        supabase.table("spotify_plays").upsert(
            {"user_id": user_id, "received_at": now, **row},
            on_conflict="user_id,played_at,item_id",
        ).execute()
    return {"seen": seen, "stored": stored}


def _all_plays(supabase, user_id) -> list:
    return (
        supabase.table("spotify_plays")
        .select("*")
        .eq("user_id", user_id)
        .order("played_at", desc=True)
        .limit(MAX_ROWS_PER_USER_READ)
        .execute()
        .data
        or []
    )


def _plays_in_window(supabase, user_id, days) -> list:
    cutoff = datetime.now(timezone.utc) - timedelta(days=max(1, int(days)))
    rows = []
    for row in _all_plays(supabase, user_id):
        played_at = _parse_played_at(row.get("played_at"))
        if played_at is not None and played_at >= cutoff:
            rows.append(row)
    return rows


# --- top-items snapshots -------------------------------------------------


def _snapshot_item(kind: str, rank: int, raw: dict) -> dict | None:
    if not isinstance(raw, dict) or not raw.get("id") or not raw.get("name"):
        return None
    if kind == "tracks":
        artists = raw.get("artists") or []
        first = artists[0] if artists and isinstance(artists[0], dict) else {}
        album = raw.get("album") or {}
        return {
            "rank": rank,
            "id": raw["id"],
            "name": raw["name"],
            "artist_name": first.get("name"),
            "album_name": album.get("name"),
            "duration_ms": int(raw.get("duration_ms") or 0),
        }
    return {
        "rank": rank,
        "id": raw["id"],
        "name": raw["name"],
        "genres": list(raw.get("genres") or []),
    }


def snapshot_top_items(supabase, user_id, kind, time_range, raw_items, captured_on=None) -> dict:
    """Store one day's top-items page for an account (idempotent per day)."""
    if kind not in ("tracks", "artists"):
        raise PlayError(f"unknown snapshot kind: {kind}")
    items = []
    for rank, raw in enumerate(raw_items or [], start=1):
        view = _snapshot_item(kind, rank, raw)
        if view is not None:
            items.append(view)
    day = captured_on or date.today().isoformat()
    supabase.table("spotify_top_snapshots").upsert(
        {
            "user_id": user_id,
            "kind": kind,
            "time_range": time_range,
            "captured_on": day,
            "items": items,
        },
        on_conflict="user_id,kind,time_range,captured_on",
    ).execute()
    return {"kind": kind, "time_range": time_range, "captured_on": day, "count": len(items)}


def latest_top(supabase, user_id, kind, time_range=HEADLINE_TIME_RANGE, limit=5) -> dict:
    """The newest snapshot's items for one kind/range, cut to `limit`."""
    rows = (
        supabase.table("spotify_top_snapshots")
        .select("*")
        .eq("user_id", user_id)
        .eq("kind", kind)
        .eq("time_range", time_range)
        .order("captured_on", desc=True)
        .limit(1)
        .execute()
        .data
        or []
    )
    if not rows:
        return {"time_range": time_range, "captured_on": None, "items": []}
    limit = max(1, min(int(limit), 50))
    return {
        "time_range": time_range,
        "captured_on": rows[0].get("captured_on"),
        "items": (rows[0].get("items") or [])[:limit],
    }


# --- stats over the play log ----------------------------------------------


def top_podcasts(supabase, user_id, days=180, limit=5) -> dict:
    """Top shows by episode plays in the window, from our own play log."""
    by_show: dict[str, dict] = {}
    for row in _plays_in_window(supabase, user_id, days):
        if row.get("item_type") != "episode" or not row.get("show_id"):
            continue
        agg = by_show.setdefault(
            row["show_id"],
            {
                "show_id": row["show_id"],
                "show_name": row.get("show_name"),
                "plays": 0,
                "total_duration_ms": 0,
                "last_played_at": None,
            },
        )
        agg["plays"] += 1
        agg["total_duration_ms"] += row.get("duration_ms") or 0
        played_at = str(row.get("played_at"))
        if agg["last_played_at"] is None or played_at > agg["last_played_at"]:
            agg["last_played_at"] = played_at
    shows = sorted(
        by_show.values(),
        key=lambda a: (a["plays"], a["total_duration_ms"]),
        reverse=True,
    )
    limit = max(1, min(int(limit), 50))
    for agg in shows:
        agg["minutes"] = round(agg.pop("total_duration_ms") / 60000, 1)
    return {"window_days": int(days), "shows": shows[:limit]}


def summary(supabase, user_id, days=180) -> dict:
    """Headline totals over the window: plays and minutes, split by type."""
    rows = _plays_in_window(supabase, user_id, days)
    total_ms = sum(r.get("duration_ms") or 0 for r in rows)
    tracks = [r for r in rows if r.get("item_type") == "track"]
    episodes = [r for r in rows if r.get("item_type") == "episode"]
    return {
        "window_days": int(days),
        "total_plays": len(rows),
        "track_plays": len(tracks),
        "episode_plays": len(episodes),
        "total_minutes": round(total_ms / 60000, 1),
        "unique_tracks": len({r["item_id"] for r in tracks}),
        "unique_artists": len({r["artist_id"] for r in tracks if r.get("artist_id")}),
        "unique_shows": len({r["show_id"] for r in episodes if r.get("show_id")}),
    }
