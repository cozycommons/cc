"""RotoWire's latest note on a player (ESPN's public athlete overview), tagged for health and role. Display only.

A note older than MAX_AGE_DAYS is ignored. Tags are plain keyword matches on the headline and story, so a tag
says "read this note", not what it means for his minutes.
"""
from datetime import datetime, timedelta, timezone
import re

URL = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/{pid}/overview'
MAX_AGE_DAYS = 4
TAGS = {
    'injury': r'injur|sprain|strain|sore|soreness|illness|surgery|concussion|fracture|knee|ankle|hamstring|calf'
              r'|achilles|groin|hip|wrist|shoulder|back spasms',
    'availability': r"\bout\b|questionable|doubtful|probable|day-to-day|game-time decision|ruled out|will miss"
                    r"|won't play|didn't play|did not play|inactive|absence",
    'role': r"not in the starting lineup|off the bench|won't start|will start|bench role|reserve role"
            r"|minutes restriction|minutes limit|limited minutes|demoted|out of the rotation",
    'rest': r'\brest\b|rested|load management|maintenance',
}


def fetch(pid):
    """The overview's RotoWire block, or None when ESPN has none or the read fails."""
    from espn.espn_client import EspnError
    from espn.reads import public_json
    try:
        return (public_json(URL.format(pid=pid), endpoint='athlete-overview') or {}).get('rotowire')
    except EspnError:
        return None


def published_at(text):
    """ESPN's 'Fri Nov 27 18:17:41 PST 2026' as UTC, or None."""
    match = re.fullmatch(r'\w{3} (\w{3} \d{1,2} \d\d:\d\d:\d\d) (PST|PDT) (\d{4})', (text or '').strip())
    if not match:
        return None
    local = datetime.strptime(f'{match[1]} {match[3]}', '%b %d %H:%M:%S %Y')
    return (local + timedelta(hours=8 if match[2] == 'PST' else 7)).replace(tzinfo=timezone.utc)


def tags(text):
    return [name for name, pattern in TAGS.items() if re.search(pattern, text or '', re.I)]


def about(raw, name):
    """The headline and the story sentences about him (his surname or a sentence opening on 'He'): notes often
    mention a teammate's injury, which is not his."""
    surname = (name or '').replace(' Jr.', '').replace(' III', '').replace(' II', '').split()[-1:] or ['']
    sentences = re.split(r'(?<=[.!?])\s+', raw.get('story') or '')
    own = [s for s in sentences if (surname[0] and surname[0] in s) or s.startswith(('He ', "He'"))]
    return ' '.join([raw.get('headline') or '', *own])


def note(pid, now, name=None):
    """{'headline', 'published', 'tags'} for a note at most MAX_AGE_DAYS old, else None."""
    raw = fetch(pid)
    if not isinstance(raw, dict) or not raw.get('headline'):
        return None
    when = published_at(raw.get('published'))
    if when is None or when < now - timedelta(days=MAX_AGE_DAYS):
        return None
    return {'headline': raw['headline'], 'published': when,
            'tags': tags(about(raw, name))}
