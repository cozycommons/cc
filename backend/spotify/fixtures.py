"""Fixture Spotify API payloads for the mock client and tests.

Shapes mirror the real Web API responses (only the fields the backend
reads are populated): recently-played items carry the played object
under "track" whether it is a track or a podcast episode — the object's
own "type" discriminates — and top-items pages are plain item lists.
The names are Warner's actual 2026 Wrapped top 5s for music; podcast
shows are plausible stand-ins. Nothing here is live data.
"""

from __future__ import annotations


def _track(track_id, name, duration_ms, artist_id, artist_name, album_id, album_name):
    return {
        "id": track_id,
        "name": name,
        "duration_ms": duration_ms,
        "type": "track",
        "uri": f"spotify:track:{track_id}",
        "artists": [{"id": artist_id, "name": artist_name, "type": "artist"}],
        "album": {"id": album_id, "name": album_name, "type": "album"},
    }


def _episode(episode_id, name, duration_ms, show_id, show_name):
    return {
        "id": episode_id,
        "name": name,
        "duration_ms": duration_ms,
        "type": "episode",
        "uri": f"spotify:episode:{episode_id}",
        "show": {"id": show_id, "name": show_name, "type": "show"},
    }


def _artist(artist_id, name, genres, popularity):
    return {
        "id": artist_id,
        "name": name,
        "type": "artist",
        "uri": f"spotify:artist:{artist_id}",
        "genres": genres,
        "popularity": popularity,
    }


TRACK_FORBIDDEN = _track(
    "trk-forbidden-voices", "Forbidden Voices", 214_000,
    "art-john-summit", "John Summit", "alb-experts-only", "Experts Only",
)
TRACK_SATA = _track(
    "trk-sata", "SATA", 187_000,
    "art-martin-garrix", "Martin Garrix", "alb-sentinel", "Sentinel",
)
TRACK_CHOOSIN = _track(
    "trk-choosin-texas", "Choosin' Texas", 203_000,
    "art-skrillex", "Skrillex", "alb-fus", "FUS",
)
TRACK_POISON = _track(
    "trk-poison", "Poison", 176_000,
    "art-chris-lake", "Chris Lake", "alb-chemistry", "Chemistry",
)
TRACK_DBI = _track(
    "trk-dont-believe-it", "DON'T BELIEVE IT", 231_000,
    "art-isoxo", "ISOxo", "alb-kidsgonemad", "kidsgonemad!",
)

EP_HUBERMAN_1 = _episode(
    "ep-huberman-101", "How to Improve Your Sleep", 5_400_000,
    "show-huberman", "Huberman Lab",
)
EP_HUBERMAN_2 = _episode(
    "ep-huberman-102", "The Science of Focus", 4_800_000,
    "show-huberman", "Huberman Lab",
)
EP_LEX_1 = _episode(
    "ep-lex-401", "A Conversation About AI", 7_200_000,
    "show-lex", "Lex Fridman Podcast",
)
EP_DAILY_1 = _episode(
    "ep-daily-901", "The Headlines", 1_500_000,
    "show-daily", "The Daily",
)

PROFILE = {"id": "fixture-user", "display_name": "Fixture User", "type": "user"}

# Newest first, as the real endpoint returns them. Two plays of the same
# episode at different times are distinct plays; the poller tests reuse
# this exact page twice to prove re-polling stores nothing twice.
RECENTLY_PLAYED = [
    {"played_at": "2026-12-04T15:02:11.000Z", "track": TRACK_FORBIDDEN,
     "context": {"type": "playlist", "uri": "spotify:playlist:fixture-gym"}},
    {"played_at": "2026-12-04T14:20:00.000Z", "track": EP_HUBERMAN_1,
     "context": {"type": "show", "uri": "spotify:show:show-huberman"}},
    {"played_at": "2026-12-04T13:05:00.000Z", "track": TRACK_SATA,
     "context": {"type": "album", "uri": "spotify:album:alb-sentinel"}},
    {"played_at": "2026-12-03T22:41:00.000Z", "track": EP_HUBERMAN_2,
     "context": {"type": "show", "uri": "spotify:show:show-huberman"}},
    {"played_at": "2026-12-03T09:12:00.000Z", "track": EP_LEX_1,
     "context": {"type": "show", "uri": "spotify:show:show-lex"}},
    {"played_at": "2026-12-02T08:00:00.000Z", "track": EP_DAILY_1,
     "context": {"type": "show", "uri": "spotify:show:show-daily"}},
    {"played_at": "2026-12-02T07:30:00.000Z", "track": TRACK_CHOOSIN,
     "context": {"type": "playlist", "uri": "spotify:playlist:fixture-gym"}},
    {"played_at": "2026-12-01T19:44:00.000Z", "track": TRACK_POISON,
     "context": None},
    {"played_at": "2026-12-01T18:00:00.000Z", "track": TRACK_FORBIDDEN,
     "context": {"type": "playlist", "uri": "spotify:playlist:fixture-gym"}},
]

TOP_TRACKS = [TRACK_FORBIDDEN, TRACK_SATA, TRACK_CHOOSIN, TRACK_POISON, TRACK_DBI]

TOP_ARTISTS = [
    _artist("art-john-summit", "John Summit", ["edm trap", "tech house"], 78),
    _artist("art-martin-garrix", "Martin Garrix", ["edm", "progressive house"], 82),
    _artist("art-skrillex", "Skrillex", ["dubstep", "edm trap"], 80),
    _artist("art-chris-lake", "Chris Lake", ["tech house"], 74),
    _artist("art-isoxo", "ISOxo", ["edm trap"], 66),
]
