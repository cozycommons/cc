"""Logic tests for the Spotify tracker: play normalization, dedupe on
ingest, podcast aggregation from episode plays, snapshot reads and the
summary — all against the fixture client payloads and a fake Supabase.
"""

from datetime import datetime, timedelta, timezone

import pytest

from spotify import fixtures, logic
from tests.spotify_fakes import FakeSupabase


@pytest.fixture()
def db():
    return FakeSupabase()


def _episode_play(show_id, show_name, episode_id, played_at, duration_ms=1_800_000):
    return {
        "played_at": played_at,
        "track": {
            "id": episode_id,
            "name": f"{show_name} episode",
            "duration_ms": duration_ms,
            "type": "episode",
            "show": {"id": show_id, "name": show_name},
        },
        "context": {"type": "show", "uri": f"spotify:show:{show_id}"},
    }


def _iso(dt):
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def test_normalize_track_play():
    row = logic.normalize_play(fixtures.RECENTLY_PLAYED[0])
    assert row["item_type"] == "track"
    assert row["item_id"] == "trk-forbidden-voices"
    assert row["artist_name"] == "John Summit"
    assert row["album_name"] == "Experts Only"
    assert row["show_id"] is None
    assert row["context_uri"] == "spotify:playlist:fixture-gym"


def test_normalize_episode_play():
    row = logic.normalize_play(fixtures.RECENTLY_PLAYED[1])
    assert row["item_type"] == "episode"
    assert row["show_id"] == "show-huberman"
    assert row["show_name"] == "Huberman Lab"
    assert row["artist_name"] is None


def test_normalize_skips_unusable_items():
    assert logic.normalize_play({"played_at": "not-a-date", "track": {"id": "x", "name": "y"}}) is None
    assert logic.normalize_play({"played_at": "2026-12-04T00:00:00Z", "track": {"name": "no id"}}) is None
    assert logic.normalize_play({"played_at": "2026-12-04T00:00:00Z"}) is None
    assert logic.normalize_play("junk") is None


def test_ingest_dedupes_repeated_polls(db):
    first = logic.ingest_plays(db, "user-1", fixtures.RECENTLY_PLAYED)
    assert first == {"seen": 9, "stored": 9}
    second = logic.ingest_plays(db, "user-1", fixtures.RECENTLY_PLAYED)
    assert second == {"seen": 9, "stored": 0}
    assert len(db.stores["spotify_plays"]) == 9


def test_ingest_is_per_account(db):
    logic.ingest_plays(db, "user-1", fixtures.RECENTLY_PLAYED)
    other = logic.ingest_plays(db, "user-2", fixtures.RECENTLY_PLAYED)
    assert other["stored"] == 9
    assert len(db.stores["spotify_plays"]) == 18


def test_top_podcasts_aggregates_episode_plays(db):
    logic.ingest_plays(db, "user-1", fixtures.RECENTLY_PLAYED)
    body = logic.top_podcasts(db, "user-1", days=3660)
    shows = body["shows"]
    assert [s["show_name"] for s in shows] == [
        "Huberman Lab",
        "Lex Fridman Podcast",
        "The Daily",
    ]
    assert shows[0]["plays"] == 2
    assert shows[0]["minutes"] == 170.0  # (5_400_000 + 4_800_000) ms
    assert shows[1]["plays"] == 1


def test_top_podcasts_respects_window(db):
    now = datetime.now(timezone.utc)
    recent = _episode_play("show-a", "Show A", "ep-a1", _iso(now - timedelta(days=2)))
    old = _episode_play("show-b", "Show B", "ep-b1", _iso(now - timedelta(days=400)))
    logic.ingest_plays(db, "user-1", [recent, old])
    body = logic.top_podcasts(db, "user-1", days=180)
    assert [s["show_name"] for s in body["shows"]] == ["Show A"]
    body = logic.top_podcasts(db, "user-1", days=500)
    assert [s["show_name"] for s in body["shows"]] == ["Show A", "Show B"]


def test_summary_counts(db):
    logic.ingest_plays(db, "user-1", fixtures.RECENTLY_PLAYED)
    body = logic.summary(db, "user-1", days=3660)
    assert body["total_plays"] == 9
    assert body["track_plays"] == 5
    assert body["episode_plays"] == 4
    assert body["unique_tracks"] == 4  # Forbidden Voices plays twice
    assert body["unique_artists"] == 4
    assert body["unique_shows"] == 3
    total_ms = sum(i["track"]["duration_ms"] for i in fixtures.RECENTLY_PLAYED)
    assert body["total_minutes"] == round(total_ms / 60000, 1)


def test_top_snapshot_round_trip(db):
    logic.snapshot_top_items(
        db, "user-1", "tracks", "medium_term", fixtures.TOP_TRACKS, captured_on="2026-12-04"
    )
    logic.snapshot_top_items(
        db, "user-1", "artists", "medium_term", fixtures.TOP_ARTISTS, captured_on="2026-12-04"
    )
    tracks = logic.latest_top(db, "user-1", "tracks")
    assert tracks["captured_on"] == "2026-12-04"
    assert [i["name"] for i in tracks["items"]] == [
        "Forbidden Voices", "SATA", "Choosin' Texas", "Poison", "DON'T BELIEVE IT",
    ]
    assert tracks["items"][0]["artist_name"] == "John Summit"
    artists = logic.latest_top(db, "user-1", "artists", limit=5)
    assert [i["name"] for i in artists["items"]] == [
        "John Summit", "Martin Garrix", "Skrillex", "Chris Lake", "ISOxo",
    ]
    assert artists["items"][0]["genres"] == ["edm trap", "tech house"]


def test_latest_top_empty_without_snapshot(db):
    body = logic.latest_top(db, "user-1", "tracks")
    assert body == {"time_range": "medium_term", "captured_on": None, "items": []}
