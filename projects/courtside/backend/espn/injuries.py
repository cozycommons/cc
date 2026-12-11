"""Public ESPN NBA injury report: per-player status, type and return date. No auth.

One league-wide GET through the shared read gateway (300 s cache, public host
pacing and daily budget). Players are keyed by ESPN athlete id, the same id
space as fantasy player ids. Feed text stays data; URLs are never followed.
"""
from datetime import date

from .depth_charts import INJURIES_URL, athlete_id, positive_id, text
from .espn_client import EspnError
from .reads import public_json


def fetch(*, opener=None):
    try:
        return public_json(INJURIES_URL, timeout=15, opener=opener)
    except (EspnError, OSError, ValueError) as error:
        raise EspnError('Public NBA injury feed unavailable') from error


def iso_date(value):
    try:
        return date.fromisoformat(value).isoformat() if isinstance(value, str) else None
    except ValueError:
        return None


def parse(payload):
    """{athlete id: report}; the newest report wins if a player appears twice."""
    if not isinstance(payload, dict) or not isinstance(payload.get('injuries'), list):
        raise ValueError('Injury feed unavailable')
    players = {}
    for team in payload['injuries']:
        if not isinstance(team, dict) or not isinstance(team.get('injuries'), list):
            raise ValueError('Malformed injury team')
        team_id = positive_id(team.get('id'))
        for injury in team['injuries']:
            pid = athlete_id(injury.get('athlete')) if isinstance(injury, dict) else None
            if pid is None:
                continue  # Unattributable rows cannot change any player's availability.
            details = injury.get('details') if isinstance(injury.get('details'), dict) else {}
            raw_return = details.get('returnDate')
            report = {'status': text(injury.get('status'), 40), 'type': text(details.get('type'), 60) or None,
                      'return_date': iso_date(raw_return),
                      'return_date_raw': text(raw_return, 40) or None if raw_return is not None else None,
                      'date': text(injury.get('date'), 40) or None, 'team': team_id,
                      'name': text(injury['athlete'].get('displayName'), 100)}
            old = players.get(pid)
            if old is None or (report['date'] or '') >= (old['date'] or ''):
                players[pid] = report
    return players
