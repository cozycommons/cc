"""Private, manually researched player notes; never an input to trade scoring."""

import json
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

KEY = 'scouting'
MAX_AGE = timedelta(days=7)
FIELDS = {'player_id', 'name', 'researched_at', 'verdict', 'role_change',
          'injury_risk', 'summary', 'evidence'}
EVIDENCE_FIELDS = {'source_type', 'title', 'url', 'published', 'quote_or_paraphrase'}
CHOICES = {
    'verdict': {'supports_buy', 'supports_sell', 'neutral', 'contradicts'},
    'role_change': {'structural', 'temporary', 'none', 'unclear'},
    'injury_risk': {'none', 'low', 'elevated', 'high'},
    'source_type': {'youtube', 'tiktok', 'news', 'official'},
}


def _text(value, limit):
    if (not isinstance(value, str) or not value.strip() or len(value) > limit
            or any(ord(c) < 32 or ord(c) == 127 for c in value)):
        raise ValueError('Invalid scouting text')
    return value


def _timestamp(value):
    _text(value, 40)
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})', value):
        raise ValueError('Scouting timestamp requires ISO datetime with timezone')
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def _choice(field, value):
    if not isinstance(value, str) or value not in CHOICES[field]:
        raise ValueError('Invalid scouting choice')


def validate(note):
    """Reject unknown/missing fields and unsafe evidence before any store write."""
    if not isinstance(note, dict) or set(note) != FIELDS:
        raise ValueError('Invalid scouting fields')
    if type(note['player_id']) is not int or not 0 < note['player_id'] <= 2**63-1:
        raise ValueError('Invalid scouting player ID')
    _text(note['name'], 120)
    _timestamp(note['researched_at'])
    for field in ('verdict', 'role_change', 'injury_risk'):
        _choice(field, note[field])
    _text(note['summary'], 240)
    evidence = note['evidence']
    if not isinstance(evidence, list) or len(evidence) > 20:
        raise ValueError('Invalid scouting evidence')
    for item in evidence:
        if not isinstance(item, dict) or set(item) != EVIDENCE_FIELDS:
            raise ValueError('Invalid scouting evidence fields')
        _choice('source_type', item['source_type'])
        _text(item['title'], 240)
        _text(item['quote_or_paraphrase'], 200)
        url = _text(item['url'], 2048)
        parsed = urlsplit(url)
        if (parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None
                or parsed.password is not None or any(c.isspace() for c in url)
                or '\\' in url):
            raise ValueError('Scouting sources require HTTPS URLs without credentials')
        parsed.port  # Reject malformed ports too.
        published = item['published']
        if published is not None:
            if not isinstance(published, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', published):
                raise ValueError('Invalid scouting publication date')
            date.fromisoformat(published)
    return note


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate scouting JSON field')
        result[key] = value
    return result


def import_file(store, path):
    """Atomically upsert a JSON array; retain notes absent from this import."""
    with Path(path).open('rb') as source:
        raw = source.read(2_000_001)
    if len(raw) > 2_000_000:
        raise ValueError('Scouting import is too large')
    notes = json.loads(raw, object_pairs_hook=_unique_object)
    if not isinstance(notes, list) or len(notes) > 1000:
        raise ValueError('Scouting import requires an array of at most 1000 notes')
    incoming = {}
    for note in notes:
        validate(note)
        pid = str(note['player_id'])
        if pid in incoming:
            raise ValueError('Duplicate scouting player ID')
        incoming[pid] = note
    # Serialize read/merge/write so simultaneous imports cannot lose notes.
    with store.db:
        store.db.execute('BEGIN IMMEDIATE')
        saved = store.get_preference(KEY, {})
        saved.update(incoming)
        store.db.execute('INSERT INTO preferences VALUES(?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload',
                         (KEY, json.dumps(saved)))
    return {'imported': len(incoming)}


def report(store, *, player_ids=None, now=None):
    now = now or datetime.now(timezone.utc)
    allowed = None if player_ids is None else {str(pid) for pid in player_ids}
    result = {}
    for pid, note in store.get_preference(KEY, {}).items():
        if allowed is not None and pid not in allowed:
            continue
        validate(note)
        result[pid] = {**note, 'stale': now - _timestamp(note['researched_at']) > MAX_AGE}
    return result


def trade_player_ids(saved):
    """Only actual player entries, never arbitrary nested/team IDs."""
    players = list(saved.get('player_lenses', [])) + list(saved.get('estimated', []))
    for field in ('trades', 'flagged_trades', 'edge_trades', 'send_out_trades'):
        for trade in saved.get(field, []):
            players.extend(trade.get('give', []))
            players.extend(trade.get('get', []))
    return {p['id'] for p in players if type(p.get('id')) is int}
