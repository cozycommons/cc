"""Public NBA role facts. Never follow feed URLs or execute fetched text."""
import re

from .espn_client import EspnError
from .reads import public_json

DEPTH_URL = 'https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/seasons/{season}/teams/{team}/depthcharts'
INJURIES_URL = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries'
POSITIONS = ('pg', 'sg', 'sf', 'pf', 'c')


def text(value, limit=600):
    # All text remains data, rendered by React as escaped text, never HTML.
    return ''.join(c for c in value if c.isprintable())[:limit] if isinstance(value, str) else ''


def positive_id(value):
    if isinstance(value, bool) or not re.fullmatch(r'[1-9]\d*', str(value)):
        return None
    return int(value)


def athlete_id(athlete):
    if not isinstance(athlete, dict):
        return None
    direct = positive_id(athlete.get('id'))
    if direct:
        return direct
    refs = [athlete.get('$ref', '')]
    links = athlete.get('links')
    if isinstance(links, list):
        refs += [link.get('href', '') for link in links if isinstance(link, dict)]
    for ref in refs:
        match = re.search(r'/(?:athletes/|player/(?:[^?#]*/)?id/)(\d+)(?:[/?#]|$)', ref) if isinstance(ref, str) else None
        if match:
            return positive_id(match[1])
    return None


def parse_depth(payload):
    try:
        positions = payload['items'][0]['positions']
    except (KeyError, TypeError, IndexError):
        raise ValueError('Depth chart unavailable') from None
    if not isinstance(positions, dict):
        raise ValueError('Depth chart unavailable')
    result = {}
    for pos in POSITIONS:
        rows = positions.get(pos, {}).get('athletes') if isinstance(positions.get(pos), dict) else None
        if not isinstance(rows, list) or not rows:
            continue
        parsed = []
        for row in rows:
            if not isinstance(row, dict):
                break
            rank = positive_id(row.get('slot', row.get('rank')))
            pid = athlete_id(row.get('athlete'))
            if rank is None or pid is None:
                break
            parsed.append({'id': pid, 'rank': rank})
        else:
            ranks = [p['rank'] for p in parsed]
            ids = [p['id'] for p in parsed]
            if len(set(ranks)) == len(ranks) and len(set(ids)) == len(ids) and sorted(ranks) == list(range(1, len(ranks)+1)):
                result[pos.upper()] = sorted(parsed, key=lambda p: p['rank'])
    if not result:
        raise ValueError('Depth chart unavailable')
    return result


def parse_injuries(payload, teams):
    if not isinstance(payload, dict) or not isinstance(payload.get('injuries'), list):
        raise ValueError('Injuries unavailable')
    # Missing teams mean no reported injuries only in a structurally valid feed.
    result = {team: [] for team in teams}
    for team in payload['injuries']:
        if not isinstance(team, dict):
            raise ValueError('Malformed injury team')
        tid = positive_id(team.get('id'))
        if tid is None:
            raise ValueError('Malformed injury team')
        if tid not in result:
            continue
        if not isinstance(team.get('injuries'), list):
            result[tid] = None
            continue
        for injury in team['injuries']:
            if not isinstance(injury, dict) or not athlete_id(injury.get('athlete')):
                # Cannot establish which player is missing; never silently call stable.
                result[tid] = None
                break
            athlete = injury['athlete']
            details = injury.get('details') if isinstance(injury.get('details'), dict) else {}
            result[tid].append({'id': athlete_id(athlete),
                'name': text(athlete.get('displayName'), 100), 'short_name': text(athlete.get('shortName'), 100),
                'status': text(injury.get('status'), 40), 'short_comment': text(injury.get('shortComment')),
                'reported_at': text(injury.get('date'), 40), 'return_date': text(details.get('returnDate'), 20)})
    return result


class DepthChartClient:
    def _get(self, url):
        try:
            return public_json(url, timeout=15)
        except (EspnError, OSError, ValueError) as error:
            # Feed text/URLs never become errors displayed to users or logs.
            raise EspnError('Public NBA role feed unavailable') from error

    def depth(self, season, team):
        return parse_depth(self._get(DEPTH_URL.format(season=int(season), team=int(team))))

    def injuries(self, teams):
        return parse_injuries(self._get(INJURIES_URL), teams)
