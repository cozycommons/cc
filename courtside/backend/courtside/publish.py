"""Allowlisted public snapshots of saved league estimates; no collection."""
import json
import math
import os
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone
from http.client import HTTPException
from pathlib import Path
from zoneinfo import ZoneInfo

from cryptography.fernet import InvalidToken

from . import season, simulation
from .logos import public_logo
from .managers import first_name
from .acquisitions import public_acquisition

MAX_SNAPSHOT_BYTES = 240*1024


def _number(value):
    if value is not None and (type(value) not in (int, float) or not math.isfinite(value)):
        raise ValueError('Expected a finite number or null')
    return value


def _pair(value):
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise ValueError('Expected a numeric pair')
    return [_number(v) for v in value]


def _timestamp(value):
    if not isinstance(value, str):
        raise ValueError('Expected a capture timestamp')
    stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if stamp.tzinfo is None:
        raise ValueError('Capture needs a timezone')
    return stamp


def _team(team, names, with_managers=False):
    name = team['name']
    if not isinstance(name, str) or not isinstance(team.get('abbrev', ''), str):
        raise ValueError('Expected a team display name')
    initials = ''.join(word[0] for word in name.split())[:3].upper() or 'Team'
    result = {'id': _id(team['id']),
            'name': (name if names == 'real' else initials if names == 'initials' else team.get('abbrev') or initials)[:60],
            'abbrev': team.get('abbrev', '')[:60], 'logo': public_logo(team.get('logo'))}
    if with_managers:
        result['manager'] = first_name(team.get('manager_first')) if names == 'real' else None
    return result


def _id(value):
    if type(value) is not int:
        raise ValueError('Expected a public integer id')
    return value


def _percent(value):
    if _number(value) is None or not 0 <= value <= 100:
        raise ValueError('Expected a percentage')
    return value


def _players(value, with_extras=False):
    if value is None:
        return None
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        raise ValueError('Expected two player lists')
    result = []
    for side in value:
        if not isinstance(side, list) or len(side) > 15:
            raise ValueError('At most 15 counted players per side')
        rows = []
        for player in side:
            if not isinstance(player['name'], str):
                raise ValueError('Expected a player name')
            rows.append({'id': _id(player['id']), 'name': player['name'][:60],
                         'points': _number(player['points'])})
            if with_extras:
                rows[-1]['expected'] = _number(player.get('expected'))
                rows[-1]['acquired'] = public_acquisition(player.get('acquired'))
        result.append(rows)
    return result


def _days(entry, scoring_date, with_extras=False, bounds=None):
    actuals = {date.fromisoformat(d['date']).isoformat(): d for d in entry.get('history', [])}
    projected = {date.fromisoformat(d['date']).isoformat(): d for d in entry['days']}
    days = []
    for day in sorted(actuals.keys() | projected.keys()):
        if bounds and not bounds[0] <= day <= bounds[1]:
            continue
        observed, forecast = actuals.get(day, {}), projected.get(day, {})
        state = ('final' if day < scoring_date else 'projected' if day > scoring_date
                 else forecast.get('state', 'live'))
        if state not in ('final', 'live', 'projected'):
            raise ValueError('Unknown day state')
        row = {'date': day, 'state': state,
               'actual': _pair(observed['actual']) if observed and state != 'projected' else None,
               'expected': _pair(forecast.get('expected', observed.get('expected', [None, None]))),
               'games': _pair(forecast.get('games', observed.get('games', [None, None])))}
        if observed.get('projection') is not None:
            row['projection'] = _pair(observed['projection'])
        basis = observed.get('expectation_basis')
        if basis in ('frozen_counting_starters', 'mixed_counting_starters'):
            row['expectation_basis'] = basis
        if state != 'projected':
            row['players'] = _players(observed.get('players'), with_extras)
        days.append(row)
    return days


MAX_ODDS_POINTS = 168  # one week of hourly points


def _odds_history(captures, hourly=False):
    # Real saved estimates only: the last one per Los Angeles day, or with
    # extras the last one per UTC hour with its capture time. Never filled in.
    latest = {}
    for capture in captures:
        stamp = _timestamp(capture['captured_at'])
        day = stamp.astimezone(ZoneInfo('America/Los_Angeles')).date().isoformat()
        key = stamp.astimezone(timezone.utc).strftime('%Y-%m-%dT%H') if hourly else day
        if key not in latest or stamp >= latest[key][0]:
            latest[key] = (stamp, day, _percent(capture['chance']))
    points = []
    for key in sorted(latest):
        stamp, day, chance = latest[key]
        point = {'date': day, 'chance': chance}
        if hourly:
            point['at'] = stamp.astimezone(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')
        points.append(point)
    return points[-MAX_ODDS_POINTS:]


def _encode(snapshot):
    return json.dumps(snapshot, allow_nan=False, separators=(',', ':')) + '\n'


def _fit_odds_history(snapshot):
    # Hourly history is the only optional bulk: drop the oldest real points from
    # the longest hourly histories until the snapshot fits. Never resample.
    payload = _encode(snapshot)
    while len(payload.encode('utf-8')) > MAX_SNAPSHOT_BYTES:
        hourly = [m['odds_history'] for m in snapshot['matchups']
                  if len(m.get('odds_history') or []) > 2 and 'at' in m['odds_history'][0]]
        if not hourly:
            break
        longest = max(hourly, key=len)
        del longest[:max(1, len(longest) // 10)]
        payload = _encode(snapshot)
    return payload


def _season(report, teams, names, with_managers=False):
    modes, history = {}, {}
    playoffs = None
    for mode in ('projections', 'balanced', 'hot'):
        rows = report['modes'][mode]['teams']
        modes[mode], history[mode] = [], {}
        for team in rows:
            tid = _id(team['id'])
            teams.setdefault(tid, _team(team, names, with_managers))
            record, places = team['record_now'], team['place_pct']
            if len(record) != 3 or len(places) != len(rows):
                raise ValueError('Invalid season record or places')
            if playoffs is None:
                playoffs = len(team['seed_pct'])
            modes[mode].append({'team': tid, 'record': [_number(v) for v in record],
                'expected_wins': _number(team['expected_wins']),
                'playoff_pct': _percent(team['playoff_pct']), 'title_pct': _percent(team['title_pct']),
                'place_pct': [_percent(v) for v in places]})
            points = report.get('history', {}).get(mode, {}).get(str(tid), [])
            daily = {date.fromisoformat(p['date']).isoformat(): _percent(p['playoff_pct']) for p in points}
            if daily:
                history[mode][str(tid)] = [{'date': day, 'playoff_pct': daily[day]} for day in sorted(daily)]
    return {'weeks_remaining': _id(report['weeks_remaining']), 'playoff_teams': playoffs,
            'trials': _id(report['trials']), 'modes': modes, 'history': history,
            'form_active': any(isinstance(rows, list) and rows for rows in report.get('form_evidence', {}).values())}


class PublishGuardError(ValueError):
    """Safe operator-facing failure; never include raw payloads or credentials."""


MISSING_CALENDAR = ('Saved simulation lacks a verified matchup calendar (matchup_start). '
                    'The simulation worker may be running older code. Restart the updated app, '
                    'refresh simulation with the verified matchup end, then publish again.')


def publish(store, out, *, names='abbrev', allow_stale=False, with_extras=False, with_managers=False):
    with_extras = with_extras or with_managers
    if names not in ('real', 'abbrev', 'initials'):
        raise ValueError('Unknown name mode')
    report = simulation.report(store)
    if report.get('matchup_start'):
        if store.get_preference('publish_status', {}).get('reason') == 'missing_matchup_calendar':
            store.set_preference('publish_status', {})
    if not allow_stale and (report.get('stale', True) or not report.get('league')):
        raise ValueError('A fresh saved league simulation is required')
    if type(report['matchup_id']) is not int:
        raise ValueError('Expected a matchup period id')
    if not report.get('matchup_start'):
        store.set_preference('publish_status', {'failed_at': datetime.now(timezone.utc).isoformat(),
            'reason': 'missing_matchup_calendar', 'message': MISSING_CALENDAR})
        raise PublishGuardError(MISSING_CALENDAR)
    snapshot = {'version': 'public-v2', 'generated_at': datetime.now(timezone.utc).isoformat(),
                'captured_at': _timestamp(report['captured_at']).isoformat(),
                'matchup': {'id': report['matchup_id'], 'ends': date.fromisoformat(report['through']).isoformat()},
                'label': 'Uncalibrated model estimates, not betting odds', 'names': names, 'teams': [], 'matchups': []}
    if with_extras:
        snapshot['season_year'] = _id(report['season'])
    scoring_date = date.fromisoformat(report['date']).isoformat()
    league = report.get('league', [])
    if len(league) > 20:
        raise ValueError('At most 20 matchups per snapshot')
    teams = {}
    for entry in league:
        for side in ('home', 'away'):
            team = _team(entry[side], names, with_extras)
            teams.setdefault(team['id'], team)
        matchup = {'home': _id(entry['home']['id']), 'away': _id(entry['away']['id'])}
        if entry.get('error'):
            matchup['unavailable'] = True
        else:
            matchup.update(scores=_pair(entry['scores']), projected_totals=_pair(entry['projected_totals']),
                chance=_percent(entry['chance']), range=[_percent(entry['low']), _percent(entry['high'])],
                margin_80=_pair(entry['margin_80']), days=_days(entry, scoring_date, with_extras, (report['matchup_start'], report['through']) if report.get('matchup_start') else None),
                odds_history=_odds_history(report.get('league_captures', {}).get(
                    f"{entry['home']['id']}-{entry['away']['id']}", []), hourly=with_extras))
        snapshot['matchups'].append(matchup)
    # A refresh becoming due should not immediately remove the last good forecast.
    season_report = season.report(store, max_age=2 * season.REFRESH_SECONDS, basis='public')
    if season_report.get('modes') and not season_report.get('stale', True):
        snapshot['season'] = _season(season_report, teams, names, with_extras)
    snapshot['teams'] = list(teams.values())
    payload = _fit_odds_history(snapshot)
    if len(payload.encode('utf-8')) > MAX_SNAPSHOT_BYTES:
        raise ValueError('Public snapshot exceeds 240 KB')
    out = Path(out)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=out.parent,
                                         prefix=f'.{out.name}.', suffix='.tmp', delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(payload)
            os.fchmod(handle.fileno(), 0o644)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, out)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return snapshot


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def upload(store, url, out):
    result = {'uploaded': False, 'status': 'invalid_url', 'stored': None,
              'matchup_id': None, 'generated_at': None}
    try:
        target = urllib.parse.urlsplit(url)
        if (not target.hostname or target.username is not None or target.password is not None
                or target.fragment or target.port == 0 or any(char.isspace() for char in url)
                or not (target.scheme == 'https' or
                        target.scheme == 'http' and target.hostname in ('127.0.0.1', 'localhost'))):
            return result
    except ValueError:
        return result
    try:
        token = store.get_publish_token()
    except (InvalidToken, OSError, ValueError, TypeError, AttributeError):
        result['status'] = 'token_unavailable'
        return result
    if not token:
        result['status'] = 'missing_token'
        return result
    try:
        payload = Path(out).read_bytes()
    except OSError:
        result['status'] = 'file_error'
        return result
    opener = urllib.request.build_opener(_NoRedirect())
    for _ in range(2):
        try:
            request = urllib.request.Request(url, data=payload, method='POST',
                headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'})
            with opener.open(request, timeout=20) as response:
                result['status'] = response.status
                if response.status == 200:
                    reply = json.loads(response.read(65537))
                    if (type(reply.get('stored')) is not bool or type(reply.get('matchup_id')) is not int
                            or not isinstance(reply.get('generated_at'), str)):
                        return result
                    _timestamp(reply['generated_at'])
                    public = {key: reply[key] for key in ('stored', 'matchup_id', 'generated_at')}
                    if token not in json.dumps(public):
                        result.update(public, uploaded=True)
                if not 500 <= response.status < 600:
                    return result
        except urllib.error.HTTPError as error:
            result['status'] = error.code
            error.close()
            if not 500 <= error.code < 600:
                return result
        except (OSError, urllib.error.URLError, HTTPException):
            result['status'] = 'connection_error'
        except (ValueError, TypeError, AttributeError):
            return result
    return result
