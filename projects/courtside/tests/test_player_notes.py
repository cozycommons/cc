"""RotoWire notes for whatif's sanity block: synthetic notes, no network."""
from datetime import datetime, timezone


def test_note_tags_his_own_sentences_and_skips_stale_notes(monkeypatch):
    from courtside import player_notes
    now = datetime(2026, 11, 29, 6, tzinfo=timezone.utc)
    raw = {'headline': "Hayes is not in the starting lineup for Friday's game against the Nuggets.",
           'story': "Hayes is back after a one-game absence due to a knee injury. Nurkic (hip) will start.",
           'published': 'Fri Nov 27 18:17:41 PST 2026'}
    monkeypatch.setattr(player_notes, 'fetch', lambda pid: raw)
    note = player_notes.note(1, now, 'Jaxson Hayes')
    assert note['published'] == datetime(2026, 11, 28, 2, 17, 41, tzinfo=timezone.utc)
    assert note['tags'] == ['injury', 'availability', 'role']
    teammate = {**raw, 'headline': 'Smith scored 20 points.', 'story': 'Jones (knee) did not return.'}
    monkeypatch.setattr(player_notes, 'fetch', lambda pid: teammate)
    assert player_notes.note(1, now, 'Joe Smith')['tags'] == []
    monkeypatch.setattr(player_notes, 'fetch', lambda pid: {**raw, 'published': 'Mon Nov 23 10:00:00 PST 2026'})
    assert player_notes.note(1, now, 'Jaxson Hayes') is None


def test_sanity_shows_notes_only_when_asked_and_a_tagged_add_is_caution(monkeypatch):
    from datetime import timedelta
    from courtside import player_notes, sanity
    now = datetime(2026, 11, 29, 6, tzinfo=timezone.utc)
    note = {'headline': 'Hayes is not in the starting lineup.', 'published': now - timedelta(days=1), 'tags': ['role']}
    monkeypatch.setattr(player_notes, 'note', lambda pid, at, name=None: note)
    ctx = object.__new__(sanity.Context)
    ctx.now, ctx._notes = now, {}
    assert ctx.note(5, 'Jaxson Hayes') == note
    ctx._notes = None
    assert ctx.note(5, 'Jaxson Hayes') is None
