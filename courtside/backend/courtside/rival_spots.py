"""rival-spots-v1 (owner 2026-11-12): rivals' stream spots, holds and streaming patterns. Unproven, private.

Spot chains link each drop to the add in the same transaction and follow one roster spot through the
season, from saved league activity only (no ESPN reads). Patterns per manager come from the same adds,
the saved daily lineups (lineup_history), box lines and schedule, with partial pooling toward the league
for managers with few adds. The prediction places a rival's expected stream points on that team's
actual otherwise-empty starts for the rest of the matchup, bounded by the real add counter.

Display plus one shadow number: `rival_spots_v1` sits beside streaming-v1 on /api/simulation. No
forecast, matchup v2 headline, lineup, autopilot, trade gate or publish path reads it; only the owner
promotes. The out-starter job freezes one prediction per Pacific day and `score` grades the frozen
predictions after each matchup against streaming-v1 (research/rival-spots/protocol.json).
"""
import json
import math
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from statistics import fmean, median
from zoneinfo import ZoneInfo

from . import lineup_history, saved_evidence
from .forecast_model import availability
from espn.lineup import _match_scheduled, _starting_instances

VERSION = 'rival-spots-v1'
TABLE = 'rival_spots_freezes'
PACIFIC = ZoneInfo('America/Los_Angeles')
ADDS = {'ADD', 'WAIVER ADD'}
IR = 13
BENCH = {12, 13}
DAY = timedelta(days=1)
POSITIONS = {1: 'PG', 2: 'SG', 3: 'SF', 4: 'PF', 5: 'C'}
WEEKDAYS = ('Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun')
HOURS = ((0, 3, '<3h'), (3, 12, '3-12h'), (12, 24, '12-24h'), (24, 1e9, '24h+'))
HOLD_EVENTS = 3        # A hold has sat through at least this many of its team's spot turnovers (fewer if
HOLD_DAYS = 7          # the team has made fewer) and been rostered at least HOLD_DAYS.
STREAM_TURNS = 2       # A spot that turned over at least this often within STREAM_DAYS is a stream spot.
STREAM_DAYS = 21
PRIOR_ADDS = 5         # Pseudo-adds pulling a manager's shares toward the league's.
PRIOR_MATCHUPS = 2     # Pseudo-matchups for adds per matchup and cap exhaustion.
PRIOR_DAYS = 7         # Pseudo team-days for add rates on empty-start and full days.
STREAM_WINDOW = 7      # Days after an add whose points per team game price a streamer.
BASIS = ('Rival spots: spot chains from saved league activity; per-manager add rates on days with and without an '
         'otherwise-empty start (saved lineups), pooled toward the league; expected adds bounded by the real counter '
         '(Poisson, capped); points are expected new-stream starts on the team\'s own otherwise-empty starts times '
         'points per team game of that manager\'s past streams. Upgrades over a rostered starter are not counted.')
CAVEAT = 'rival-spots-v1, shadow and unproven: about five weeks of one league. Display only; it changes no odds or decision.'


def pacific_day(ms):
    return datetime.fromtimestamp(ms / 1000, PACIFIC).date().isoformat()


def confidence(n):
    return 'thin' if n < 5 else 'low' if n < 15 else 'moderate'


def pooled(x, n, league, prior):
    """(x + prior × league) / (n + prior): a manager with few observations reads mostly as the league."""
    return None if league is None and not n else (x + prior * (league or 0)) / (n + prior) if n + prior else None


# -- spot chains -------------------------------------------------------------------------------------

def _team_actions(event):
    """{team_id: {adds, drops, out (traded away), into (traded in), ir_in, ir_out}} for one transaction."""
    teams = {}

    def bucket(tid):
        return teams.setdefault(tid, {'adds': [], 'drops': [], 'out': [], 'into': [], 'ir_in': [], 'ir_out': []})
    for a in event.get('actions', []):
        kind = a.get('kind')
        if kind in ADDS:
            bucket(a['team_id'])['adds'].append(a)
        elif kind == 'DROP':
            bucket(a['team_id'])['drops'].append(a)
        elif kind == 'TRADE':
            # ESPN trade rows: team_id gives the player, to_team receives him. None seen in this league yet.
            bucket(a['team_id'])['out'].append(a)
            if type(a.get('to_team')) is int:
                bucket(a['to_team'])['into'].append(a)
        elif kind == 'LINEUP':
            if a.get('to_slot') == IR and a.get('from_slot') != IR:
                bucket(a['team_id'])['ir_in'].append(a)
            elif a.get('from_slot') == IR and a.get('to_slot') != IR:
                bucket(a['team_id'])['ir_out'].append(a)
    return teams


class _Team:
    def __init__(self, tid):
        self.tid, self.spots, self.where, self.vacant, self.owed, self.unknowns = tid, [], {}, [], 0, []
        self.injured = set()  # Players the activity shows in the IR slot.

    def spot(self, player, at=None, link='draft'):
        self.spots.append({'id': len(self.spots) + 1, 'stints': [], 'origin': link})
        return self.enter(len(self.spots) - 1, player, at, link)

    def enter(self, index, player, at, link):
        self.spots[index]['stints'].append({'id': player['player_id'], 'name': player.get('player'), 'start': at,
                                            'end': None, 'link': link, 'end_reason': None})
        self.where[player['player_id']] = index
        return index

    def leave(self, player, at, reason):
        index = self.where.pop(player['player_id'], None)
        if index is None:  # On the roster before the archive (draft) or a gap: the spot starts with him.
            index = self.spot(player)
            self.where.pop(player['player_id'])
        stint = self.spots[index]['stints'][-1]
        stint.update(end=at, end_reason=reason)
        return index

    def fill(self, add, at, event_id):
        """An add with no drop takes the one open spot; with none or several open, its origin is unknown."""
        if len(self.vacant) == 1:
            index, why = self.vacant.pop()
            if index is None:
                return self.spot(add, at, why)
            return self.enter(index, add, at, 'open slot')
        if self.vacant:
            self.vacant.pop(0)
            self.unknowns.append({'event_id': event_id, 'at': at, 'player': add.get('player'),
                                  'reason': f'{len(self.vacant) + 1} open spots; which one it filled is unknown'})
        else:
            self.unknowns.append({'event_id': event_id, 'at': at, 'player': add.get('player'),
                                  'reason': 'add with no drop and no open spot in the activity (an unlogged IR move?)'})
        return self.spot(add, at, 'unknown')


def chains(events, rosters, now_ms, rosters_at=None):
    """{team_id: {spots, unknowns}} from activity oldest first and every team's current roster.

    One add and one drop in a transaction share a spot. A drop with no add leaves the spot open and an
    add with no drop fills the team's single open spot (an IR placement opens one); with none or several
    open the add starts a spot of unknown origin. A return from IR consumes an open spot or the team's
    next unpaired drop. Several adds and drops in one transaction cannot be paired and are unknown.
    Trades move players between teams and are not turnovers. Same-day reversals collapse in `_settle`.
    Activity after `rosters_at` (ms) is newer than the saved roster and wins where they disagree.
    """
    teams = {}
    for event in sorted(events, key=lambda e: (e['date'], e.get('id', ''))):
        at = event['date']
        for tid, acts in _team_actions(event).items():
            team = teams.setdefault(tid, _Team(tid))
            team.injured |= {a['player_id'] for a in acts['ir_in']}
            team.injured -= {a['player_id'] for a in acts['ir_out']}
            net = len(acts['ir_in']) - len(acts['ir_out'])
            for _ in range(max(0, net)):
                names = ', '.join(a.get('player') or '?' for a in acts['ir_in'])
                team.vacant.append((None, f'IR: {names}'))
            for _ in range(max(0, -net)):
                if team.vacant:
                    team.vacant.pop()
                else:
                    team.owed += 1
            for a in acts['out']:
                team.leave(a, at, 'traded')
            for a in acts['into']:
                team.spot(a, at, 'trade')
            adds, drops = acts['adds'], acts['drops']
            if len(adds) == 1 and len(drops) == 1:
                team.enter(team.leave(drops[0], at, 'dropped'), adds[0], at, 'swap')
                continue
            if adds and len(adds) == len(drops):
                for d in drops:
                    team.leave(d, at, 'dropped')
                for a in adds:
                    team.spot(a, at, 'unknown')
                    team.unknowns.append({'event_id': event.get('id'), 'at': at, 'player': a.get('player'),
                                          'reason': f'{len(adds)} adds and {len(drops)} drops in one transaction'})
                continue
            for d in drops:
                index = team.leave(d, at, 'dropped')
                if d['player_id'] in team.injured:  # Dropping an IR player frees the IR slot, not a roster spot.
                    team.injured.discard(d['player_id'])
                    team.spots[index]['stints'][-1]['end_reason'] = 'dropped from IR'
                elif team.owed:
                    team.owed -= 1
                    team.spots[index]['stints'][-1]['end_reason'] = 'dropped for an IR return'
                else:
                    team.vacant.append((index, 'open slot'))
            for a in adds:
                team.fill(a, at, event.get('id'))
    out = {}
    for tid in sorted(set(teams) | set(rosters)):
        players = rosters.get(tid)
        team = teams.setdefault(tid, _Team(tid))
        if players is None:  # No saved roster to reconcile against (the walk-forward replay).
            out[tid] = {'spots': [_settle(s) for s in team.spots], 'unknowns': team.unknowns}
            continue
        on = {p['id']: p for p in players}
        later = rosters_at if rosters_at is not None else now_ms
        moved = {s['id'] for spot in team.spots for s in spot['stints']
                 if (s['start'] or 0) > later or (s['end'] or 0) > later}
        for pid, index in list(team.where.items()):
            if pid not in on and pid not in moved:
                stint = team.spots[index]['stints'][-1]
                team.unknowns.append({'event_id': None, 'at': None, 'player': stint['name'],
                                      'reason': 'chain says rostered; the saved roster disagrees'})
                stint.update(end=now_ms, end_reason='unknown')
                del team.where[pid]
        for pid, p in on.items():
            if pid not in team.where and pid not in moved:
                team.spot({'player_id': pid, 'player': p.get('name')})
        out[tid] = {'spots': [_settle(s) for s in team.spots], 'unknowns': team.unknowns}
    return out


def _settle(spot):
    """Collapse same-Pacific-day reversals. A stint that starts and ends the same day and hands the spot
    back to the player it replaced is a reversal (Poeltl -> Kuzma -> Poeltl): it is dropped and the
    returning player continues his earlier stint. A quick change to someone new (Sharpe for a day, then
    Murray-Boyles) is a real turnover. Turnovers are the kept stints that started with an add."""
    stints, kept = spot['stints'], []
    for i, s in enumerate(stints):
        before, after = (stints[i - 1] if i else None), (stints[i + 1] if i + 1 < len(stints) else None)
        s['same_day'] = bool(before and after and s['start'] is not None and s['end'] is not None
                             and pacific_day(s['start']) == pacific_day(s['end']) == pacific_day(after['start'])
                             and after['id'] == before['id'])
        if s['same_day']:
            continue
        back = kept[-1] if kept else None
        if back and back['id'] == s['id'] and back['end'] is not None and s['start'] is not None \
                and pacific_day(back['end']) == pacific_day(s['start']):
            back.update(end=s['end'], end_reason=s['end_reason'])
            s['merged'] = True
            continue
        kept.append(s)
    for s in kept:
        s['turnover'] = s['start'] is not None and s['link'] not in ('trade', 'draft')
    return {**spot, 'settled': kept}


def classify(team, now_ms, season_start):
    """Stream spots, holds, other occupants and unknowns for one team's chains.

    A spot that turned over STREAM_TURNS+ times in STREAM_DAYS is a stream spot unless its occupant has
    since become a hold (Ingram sat in a churned spot for two weeks)."""
    turns = sorted(s['start'] for spot in team['spots'] for s in spot['settled'] if s['turnover'])
    need = min(HOLD_EVENTS, len(turns))
    recent_cut = now_ms - STREAM_DAYS * 86400000
    spots, holds, others = [], [], []
    for spot in team['spots']:
        settled = spot['settled']
        current = next((s for s in settled if s['end'] is None), None)
        spot_turns = [s['start'] for s in settled if s['turnover']]
        recent = sum(t >= recent_cut for t in spot_turns)
        start = current['start'] if current else None
        since = start if start is not None else season_start
        tenure = round((now_ms - since) / 86400000, 1) if current and since is not None else None
        survived = sum(t > (start or 0) for t in turns)
        held = bool(current) and survived >= need and (tenure or 0) >= HOLD_DAYS
        kind = 'stream' if recent >= STREAM_TURNS and not held else 'swapped' if spot_turns else 'held'
        row = {'spot': spot['id'], 'kind': kind, 'turns': len(spot_turns), 'recent_turns': recent,
               'occupant': current['name'] if current else None, 'occupant_id': current['id'] if current else None,
               'since': pacific_day(start) if start else 'draft' if current else None, 'tenure_days': tenure,
               'chain': [s['name'] for s in settled], 'reversals': sum(s.get('same_day', False) for s in spot['stints']),
               'origin': spot['origin']}
        if spot_turns:
            weeks = max(1.0, (now_ms - spot_turns[0]) / (7 * 86400000))
            row['churn_per_week'] = round(len(spot_turns) / weeks, 2)
        if kind == 'stream':
            spots.append(row)
        elif current:
            entry = {'id': current['id'], 'name': current['name'], 'since': row['since'], 'tenure_days': tenure,
                     'turnovers_survived': survived}
            (holds if held else others).append(entry)
    weeks = max(1.0, (now_ms - (turns[0] if turns else now_ms)) / (7 * 86400000))
    return {'stream_spots': sorted(spots, key=lambda r: -r['recent_turns']),
            'holds': sorted(holds, key=lambda r: -(r['tenure_days'] or 0)), 'recent': others,
            'turnovers': len(turns), 'turnovers_per_week': round(len(turns) / weeks, 2) if turns else 0.,
            'unknowns': team['unknowns'], 'hold_rule': f'sat through {need}+ of the team\'s spot turnovers and {HOLD_DAYS}+ days',
            'stream_rule': f'{STREAM_TURNS}+ turnovers in {STREAM_DAYS} days'}


# -- inputs ------------------------------------------------------------------------------------------

def load(db, aid, season, now):
    """Every saved input, read by SQL. Missing tables give empty inputs, never an error."""
    from . import fraud_watch, minutes_trend
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    cutoff = now.timestamp() * 1000
    events = [json.loads(r[0]) for r in db.execute(
        'SELECT payload FROM league_activity WHERE account_id=? AND season=? AND occurred_at<=? ORDER BY occurred_at,event_id',
        (aid, season, cutoff))] if 'league_activity' in tables else []
    replay = {}
    if 'season_replays' in tables:
        for raw, in db.execute('SELECT payload FROM season_replays WHERE account_id=? AND season=? AND captured_at<=? '
                               'ORDER BY captured_at DESC LIMIT 5', (aid, season, now.isoformat())):
            row = json.loads(raw)
            if (row.get('season_v2_inputs') or {}).get('rosters'):
                replay = row
                break
    inputs = replay.get('season_v2_inputs') or {}
    pro, eligible = {}, {}
    if 'free_agent_snapshots' in tables:
        for raw, in db.execute('SELECT payload FROM free_agent_snapshots WHERE account_id=? AND season=? AND captured_at<=? '
                               'ORDER BY captured_at', (aid, season, now.isoformat())):
            for p in json.loads(raw).get('pool') or []:
                if type(p.get('team')) is int:
                    pro[p['id']] = p['team']
                eligible[p['id']] = p.get('eligible') or eligible.get(p['id'])
    counters, used_matchup = {}, inputs.get('used_matchup') or {}
    if 'free_agent_snapshots' in tables:
        row = db.execute('SELECT matchup_id,payload FROM free_agent_snapshots WHERE account_id=? AND season=? AND captured_at<=? '
                         'ORDER BY captured_at DESC LIMIT 1', (aid, season, now.isoformat())).fetchone()
        if row:
            counters = {'matchup_id': row[0], 'teams': {t['id']: t for t in json.loads(row[1]).get('teams') or []}}
    for team in inputs.get('rosters') or []:
        for p in team['players']:
            if type(p.get('pro_team')) is int:
                pro[p['id']] = p['pro_team']
            eligible[p['id']] = p.get('eligible')
    lines = minutes_trend.box_lines(db, aid, season)
    tips = {}
    for games in lines.values():
        for g in games:
            day = g['tip'].astimezone(PACIFIC).date().isoformat()
            tips[day] = min(tips.get(day, g['tip']), g['tip'])
    first_tipoff = {}
    if inputs.get('first_tipoff') and replay.get('scoring_date'):
        first_tipoff[replay['scoring_date']] = datetime.fromisoformat(inputs['first_tipoff'].replace('Z', '+00:00'))
    rosters_at = datetime.fromisoformat(replay['captured_at']).timestamp() * 1000 if replay.get('captured_at') else None
    return {'events': events, 'rosters': {t['id']: t['players'] for t in inputs.get('rosters') or []},
            'rosters_at': rosters_at, 'first_tipoff': first_tipoff,
            'names': {t['id']: t.get('name') for t in replay.get('teams') or inputs.get('rosters') or []},
            'order': [t['id'] for t in replay.get('teams') or inputs.get('rosters') or []],
            'schedule': (inputs.get('schedule') or {}).get('days', {}), 'calendar': replay.get('calendar') or [],
            'pairings': inputs.get('pairings') or replay.get('pairings') or {},
            'slots': _starting_instances({int(k): v for k, v in (inputs.get('slot_counts') or {}).items()}),
            'scoring_date': replay.get('scoring_date'), 'matchup_id': replay.get('matchup_id'),
            'lineups': lineup_history.load(db, aid, season) if 'lineup_days' in tables else {},
            'lines': lines, 'scoring': fraud_watch.league_scoring(db, aid, season), 'points': minutes_trend.points,
            'pro': pro, 'eligible': eligible, 'tips': tips, 'counters': counters, 'used_matchup': used_matchup}


# -- patterns ----------------------------------------------------------------------------------------

def _week(calendar, day):
    return next((w for w in calendar if w['start'] <= day <= w['end']), None)


def _effective(at_ms, tips, schedule):
    """The first Pacific date whose first tip is after the add: what the add can first play."""
    at = datetime.fromtimestamp(at_ms / 1000, timezone.utc)
    day = at.astimezone(PACIFIC).date()
    for _ in range(10):
        d = day.isoformat()
        tip = tips.get(d)
        if tip is not None and tip > at:
            return d, round((tip - at).total_seconds() / 3600, 1)
        if tip is None and d in schedule and d > at.astimezone(PACIFIC).date().isoformat():
            return d, None
        day += DAY
    return None, None


def empty_starts(rows, slots, exclude=()):
    """Starts left empty on one day: slots minus the most players with a game a legal lineup can start."""
    playing = [{'player_id': r['id'], 'eligible_slots': r['eligible'], 'value': 1.}
               for r in rows if r['id'] not in exclude and r.get('slot') != IR and r.get('game') and r.get('available', True)]
    return len(slots) - len(_match_scheduled(playing, slots))


def _played_rows(rows, day, lines):
    """Saved lineup rows marked available when the player had a game and a non-DNP line (realized)."""
    played = {pid for pid, games in lines.items() for g in games
              if g['tip'].astimezone(PACIFIC).date().isoformat() == day and not g['dnp'] and g['minutes'] > 0}
    return [{**r, 'available': r['id'] in played} for r in rows]


def _form(games, at, scoring, points, days=None):
    played = [g for g in games or () if g['tip'] < at and g['observed'] <= at and not g['dnp'] and g['minutes'] > 0
              and (days is None or g['tip'] >= at - timedelta(days=days))]
    scored = [points(g['stats'], scoring) for g in played]
    scored = [s for s in scored if s is not None]
    return round(fmean(scored), 1) if scored else None


def adds(data, now):
    """One row per add (reversals included: ESPN counts them), with timing, empty-start and chase evidence."""
    rows, previous = [], {}
    lines, scoring, points, schedule = data['lines'], data['scoring'], data['points'], data['schedule']
    today = now.astimezone(PACIFIC).date().isoformat()
    played_by_day = {}
    for pid, games in lines.items():
        for g in games:
            if not g['dnp'] and g['minutes'] > 0:
                played_by_day.setdefault(g['tip'].astimezone(PACIFIC).date().isoformat(), set()).add(pid)
    for event in sorted(data['events'], key=lambda e: e['date']):
        for a in event.get('actions', []):
            if a.get('kind') == 'DROP':
                previous.setdefault((a['team_id'], a['player_id']), event['date'])
            if a.get('kind') not in ADDS:
                continue
            at_ms, tid, pid = event['date'], a['team_id'], a['player_id']
            at = datetime.fromtimestamp(at_ms / 1000, timezone.utc)
            day = pacific_day(at_ms)
            eff, hours = _effective(at_ms, data['tips'], schedule)
            week = _week(data['calendar'], day)
            row = {'team_id': tid, 'at': at_ms, 'day': day, 'weekday': WEEKDAYS[date.fromisoformat(day).weekday()],
                   'player_id': pid, 'player': a.get('player'), 'position': POSITIONS.get(a.get('position')),
                   'effective': eff, 'hours_to_tip': hours, 'readd': (tid, pid) in previous,
                   'week': week['week'] if week else None,
                   'day_index': (date.fromisoformat(day) - date.fromisoformat(week['start'])).days + 1 if week else None,
                   'week_days': (date.fromisoformat(week['end']) - date.fromisoformat(week['start'])).days + 1 if week else None}
            games = lines.get(pid)
            row.update(season_avg=_form(games, at, scoring, points), l7=_form(games, at, scoring, points, 7),
                       l15=_form(games, at, scoring, points, 15)) if scoring else None
            team_rows = data['lineups'].get(eff, {}).get(tid) if eff else None
            if team_rows is not None and eff < today:
                rows_av = [{**r, 'available': r['id'] in played_by_day.get(eff, set())} for r in team_rows]
                row['empty_start'] = empty_starts(rows_av, data['slots'], exclude={pid}) > 0
            else:
                row['empty_start'] = None
            pro = data['pro'].get(pid)
            if week and eff and pro is not None and eff <= week['end']:
                span = [d for d in _dates(eff, week['end'])]
                row['games_left'] = sum(pro in (schedule.get(d) or ()) for d in span) if all(d in schedule for d in span) else None
                row['days_left'] = len(span)
            rows.append(row)
    return rows


def _dates(start, end):
    d, last = date.fromisoformat(start), date.fromisoformat(end)
    while d <= last:
        yield d.isoformat()
        d += DAY


def _stream_ppg(row, stints, data, today):
    """Points, team games and days the add gave while held, in its first STREAM_WINDOW days (finished days only)."""
    pro, eff = data['pro'].get(row['player_id']), row['effective']
    if pro is None or eff is None or not data['scoring']:
        return None
    end = next((s['end'] for s in stints if s['id'] == row['player_id'] and s['start'] == row['at']), None)
    last = (date.fromisoformat(eff) + timedelta(days=STREAM_WINDOW - 1)).isoformat()
    if end is not None:
        last = min(last, (date.fromisoformat(pacific_day(end)) - DAY).isoformat())
    last = min(last, (date.fromisoformat(today) - DAY).isoformat())
    held = list(_dates(eff, last)) if eff <= last else []
    days = [d for d in held if pro in (data['schedule'].get(d) or ())]
    if not held:
        return None
    total = 0.
    for d in days:
        g = next((g for g in data['lines'].get(row['player_id'], ()) if g['tip'].astimezone(PACIFIC).date().isoformat() == d), None)
        if g and not g['dnp'] and g['minutes'] > 0:
            p = data['points'](g['stats'], data['scoring'])
            if p is None:
                return None
            total += p
    return {'points': total, 'games': len(days), 'days': len(held)}


def team_days(data, add_rows, now):
    """{team_id: [(day, empty, adds effective that day)]} over finished days with saved lineups."""
    today = now.astimezone(PACIFIC).date().isoformat()
    first = min((r['day'] for r in add_rows), default=today)
    by = Counter((r['team_id'], r['effective']) for r in add_rows)
    added = {}
    for r in add_rows:
        added.setdefault((r['team_id'], r['effective']), set()).add(r['player_id'])
    played = {}
    for pid, games in data['lines'].items():
        for g in games:
            if not g['dnp'] and g['minutes'] > 0:
                played.setdefault(g['tip'].astimezone(PACIFIC).date().isoformat(), set()).add(pid)
    out = {}
    for day, teams in data['lineups'].items():
        if not first <= day < today or not _week(data['calendar'], day):
            continue
        for tid, rows in teams.items():
            rows_av = [{**r, 'available': r['id'] in played.get(day, set())} for r in rows]
            empty = empty_starts(rows_av, data['slots'], exclude=added.get((tid, day), set())) > 0
            out.setdefault(tid, []).append((day, empty, by[(tid, day)]))
    return out


def patterns(data, chain, now):
    """Per manager, pooled toward the league where few adds exist. Returns ({team_id: pattern}, league)."""
    today = now.astimezone(PACIFIC).date().isoformat()
    rows = adds(data, now)
    stints = {tid: [s for spot in c['spots'] for s in spot['settled']] for tid, c in chain.items()}
    for r in rows:
        r['stream'] = _stream_ppg(r, stints.get(r['team_id'], []), data, today)
        stint = next((s for s in stints.get(r['team_id'], []) if s['id'] == r['player_id'] and s['start'] == r['at']), None)
        r['tenure_days'] = round(((stint['end'] or now.timestamp() * 1000) - stint['start']) / 86400000, 1) if stint else 0.
        r['held'] = bool(stint and stint['end'] is None)
        r['reversal'] = stint is None
    days = team_days(data, rows, now)
    # Matchups that started before the archive's first event would undercount adds.
    first = min((pacific_day(e['date']) for e in data['events']), default=today)
    weeks = [w for w in data['calendar'] if w['end'] < today and w['start'] >= first]
    cap = {tid: (t.get('cap') if type(t.get('cap')) is int else None) for tid, t in (data['counters'].get('teams') or {}).items()}
    teams = sorted(set(data['rosters']) | {r['team_id'] for r in rows})

    def raw(tid):
        mine = [r for r in rows if r['team_id'] == tid]
        per_week = [sum(r['week'] == w['week'] for r in mine) for w in weeks]
        td = days.get(tid, [])
        streams = [r['stream'] for r in mine if r['stream'] and not r['reversal']]
        return {'adds': mine, 'per_week': per_week, 'exhausted': sum(c >= (cap.get(tid) or 7) for c in per_week),
                'empty_days': sum(e for _, e, _ in td), 'adds_empty': sum(n for _, e, n in td if e),
                'full_days': sum(not e for _, e, _ in td), 'adds_full': sum(n for _, e, n in td if not e),
                'stream_points': sum(s['points'] for s in streams), 'stream_games': sum(s['games'] for s in streams),
                'stream_days': sum(s['days'] for s in streams),
                'tenures': [min(STREAM_WINDOW, a['tenure_days']) for a in mine if not a['held'] and not a['reversal']]}
    raws = {tid: raw(tid) for tid in teams}
    total = lambda key: sum(r[key] for r in raws.values())
    n_adds = len(rows)
    league = {
        'adds_per_matchup': fmean([c for r in raws.values() for c in r['per_week']]) if weeks else None,
        'exhaust_share': total('exhausted') / (len(weeks) * len(raws)) if weeks and raws else None,
        'rate_empty': total('adds_empty') / total('empty_days') if total('empty_days') else None,
        'rate_full': total('adds_full') / total('full_days') if total('full_days') else None,
        'stream_ppg': total('stream_points') / total('stream_games') if total('stream_games') else None,
        'game_share': total('stream_games') / total('stream_days') if total('stream_days') else None,
        'tenure_mean': fmean([t for r in raws.values() for t in r['tenures']]) if any(r['tenures'] for r in raws.values()) else None,
        'weekday': {d: sum(r['weekday'] == d for r in rows) / n_adds for d in WEEKDAYS} if n_adds else {},
        'day_index': {i: sum(r['day_index'] == i for r in rows) / n_adds for i in range(1, 8)} if n_adds else {},
        'front_share': sum((r['day_index'] or 9) <= 3 for r in rows) / n_adds if n_adds else None,
        'empty_share': _share([r['empty_start'] for r in rows]),
        'readd_share': sum(r['readd'] for r in rows) / n_adds if n_adds else None,
        'tenure_median': _median([r['tenure_days'] for r in rows if not r['held'] and not r['reversal']]),
        'chase': _chase(rows), 'adds': n_adds, 'matchups': len(weeks), 'team_days': sum(len(v) for v in days.values())}
    out = {}
    for tid in teams:
        r = raws[tid]
        mine = r['adds']
        n = len(mine)
        done = [a['tenure_days'] for a in mine if not a['held'] and not a['reversal']]
        hours = Counter(next(label for lo, hi, label in HOURS if lo <= a['hours_to_tip'] < hi)
                        for a in mine if a['hours_to_tip'] is not None)
        empties = [a['empty_start'] for a in mine if a['empty_start'] is not None]
        out[tid] = {
            'team_id': tid, 'adds': n, 'confidence': confidence(n), 'matchups': len(r['per_week']),
            'pooling': 'pooled toward the league' if n < 15 else 'mostly own history',
            'adds_per_matchup': {'own': round(fmean(r['per_week']), 2) if r['per_week'] else None, 'n': len(r['per_week']),
                                 'pooled': _round(pooled(sum(r['per_week']), len(r['per_week']), league['adds_per_matchup'], PRIOR_MATCHUPS))},
            'exhausts_cap': {'matchups': r['exhausted'], 'of': len(r['per_week']),
                             'pooled': _round(pooled(r['exhausted'], len(r['per_week']), league['exhaust_share'], PRIOR_MATCHUPS))},
            'weekday': {d: {'n': sum(a['weekday'] == d for a in mine),
                            'pooled': _round(pooled(sum(a['weekday'] == d for a in mine), n, league['weekday'].get(d), PRIOR_ADDS))}
                        for d in WEEKDAYS},
            'hours_to_tip': {label: hours[label] for _, _, label in HOURS},
            'hours_median': _median([a['hours_to_tip'] for a in mine if a['hours_to_tip'] is not None]),
            'day_index': {i: {'n': sum(a['day_index'] == i for a in mine),
                              'pooled': _round(pooled(sum(a['day_index'] == i for a in mine), n, league['day_index'].get(i), PRIOR_ADDS))}
                          for i in range(1, 8)},
            'front_loaded': {'n': n, 'first_3_days': sum((a['day_index'] or 9) <= 3 for a in mine),
                             'pooled': _round(pooled(sum((a['day_index'] or 9) <= 3 for a in mine), n, league['front_share'], PRIOR_ADDS))},
            'empty_start_adds': {'yes': sum(empties), 'of': len(empties),
                                 'pooled': _round(pooled(sum(empties), len(empties), league['empty_share'], PRIOR_ADDS))},
            'daily_rate': {'empty_days': r['empty_days'], 'adds_on_empty': r['adds_empty'],
                           'full_days': r['full_days'], 'adds_on_full': r['adds_full'],
                           'empty': _round(pooled(r['adds_empty'], r['empty_days'], league['rate_empty'], PRIOR_DAYS)),
                           'full': _round(pooled(r['adds_full'], r['full_days'], league['rate_full'], PRIOR_DAYS))},
            'chase': _chase(mine), 'positions': dict(Counter(a['position'] for a in mine if a['position'])),
            'tenure': {'median_days': _median(done), 'n': len(done), 'still_held': sum(a['held'] for a in mine),
                       'reversals': sum(a['reversal'] for a in mine),
                       'window_days': max(1, round(pooled(sum(r['tenures']), len(r['tenures']), league['tenure_mean'], PRIOR_ADDS) or 1))},
            'readds': {'n': sum(a['readd'] for a in mine), 'of': n},
            'stream_ppg': {'own': _round(r['stream_points'] / r['stream_games']) if r['stream_games'] else None,
                           'games': r['stream_games'],
                           'pooled': _round(pooled(r['stream_points'], r['stream_games'], league['stream_ppg'], PRIOR_ADDS * 3))},
            'game_share': {'games': r['stream_games'], 'days': r['stream_days'],
                           'pooled': _round(pooled(r['stream_games'], r['stream_days'], league['game_share'], PRIOR_ADDS * 3))}}
    league = {k: (_round(v) if isinstance(v, float) else v) for k, v in league.items()}
    return out, league, rows


def _share(values):
    known = [v for v in values if v is not None]
    return sum(known) / len(known) if known else None


def _median(values):
    values = [v for v in values if v is not None]
    return round(median(values), 1) if values else None


def _round(value, digits=3):
    return round(value, digits) if isinstance(value, (int, float)) and math.isfinite(value) else None


def _chase(rows):
    """What a manager's adds looked like as of the add: medians with n."""
    pick = lambda k: [r[k] for r in rows if r.get(k) is not None]
    hot = [r['l7'] - r['season_avg'] for r in rows if r.get('l7') is not None and r.get('season_avg') is not None]
    return {'season_avg': _median(pick('season_avg')), 'l7': _median(pick('l7')), 'l15': _median(pick('l15')),
            'l7_minus_season': _median(hot), 'games_left': _median(pick('games_left')),
            'days_left': _median(pick('days_left')), 'n': len(pick('season_avg'))}


# -- prediction --------------------------------------------------------------------------------------

def _poisson_tail(lam, k):
    """P(N > k) for N ~ Poisson(lam)."""
    term = cdf = math.exp(-lam)
    for i in range(1, k + 1):
        term *= lam / i
        cdf += term
    return max(0., 1 - cdf)


def capped_mean(lam, cap, limit=None):
    """E[min(N, cap, limit)] for N ~ Poisson(lam)."""
    top = cap if limit is None else min(cap, limit)
    return sum(_poisson_tail(lam, k) for k in range(max(0, top)))


def roster_day(players, schedule, day, as_of):
    """Saved roster rows for one future day: game from the schedule, availability from the shared rule."""
    teams = schedule.get(day) or ()
    return [{'id': p['id'], 'eligible': p.get('eligible') or [], 'slot': p.get('slot'),
             'game': p.get('pro_team') in teams,
             'available': availability(p.get('injury') or 'UNKNOWN', day, as_of)['p_play'] >= .5} for p in players]


def predict(pattern, days, cap_left, players=None, spots=None, pro=None, schedule=None):
    """days: [{date, empty_starts}] still open to an add. Expected adds, first-add day, next spot and points.

    Adds arrive on each day at the manager's pooled rate for a day with or without an otherwise-empty
    start (Poisson). Expected adds are E[min(N, adds left)]. A new streamer stays the manager's pooled
    tenure window (whole days) and, on each of those days with an empty start, has a game at the pooled
    game share and scores the pooled points per team game; adds beyond the counter are scaled away.
    """
    rate = pattern['daily_rate']
    ppg = pattern['stream_ppg']['pooled'] or 0.
    share = pattern['game_share']['pooled'] or 0.
    window = pattern['tenure']['window_days']
    cap_left = max(0, cap_left) if type(cap_left) is int else None
    rates = [(rate['empty'] if d['empty_starts'] > 0 else rate['full']) or 0. for d in days]
    lam = sum(rates)
    expected = capped_mean(lam, cap_left) if cap_left is not None else None
    scale = expected / lam if lam and expected else 0.
    rows, survive = [], 1.
    for i, (d, r) in enumerate(zip(days, rates)):
        first = survive * (1 - math.exp(-r)) if cap_left else 0.
        survive *= math.exp(-r)
        fresh = sum(rates[max(0, i - window + 1):i + 1])
        filled = share * scale * capped_mean(fresh, d['empty_starts'])
        rows.append({'date': d['date'], 'empty_starts': d['empty_starts'], 'rate': _round(r),
                     'p_first_add': _round(first), 'expected_points': round(filled * ppg, 1)})
    best = max(rows, key=lambda r: r['p_first_add'], default=None)
    result = {'expected_adds': _round(expected, 2), 'cap_left': cap_left,
              'chance_any_add': _round(1 - math.exp(-lam)) if cap_left else 0. if cap_left == 0 else None,
              'most_likely_day': best['date'] if best and best['p_first_add'] else None,
              'points': round(sum(r['expected_points'] for r in rows), 1) if cap_left is not None else None,
              'days': rows}
    if spots is not None:
        result['next_turnover'] = next_turnover(spots, players or [], days, pro or {}, schedule or {})
    return result


def next_turnover(classified, players, days, pro, schedule):
    """The occupant most likely to go next: an OUT stream occupant, else the stream occupant with the fewest
    games left, longest tenure first; with no stream spot, the newest add still rostered."""
    injured = {p['id'] for p in players if p.get('injury') in ('OUT', 'INJURY_RESERVE', 'SUSPENSION')}
    left = lambda pid: sum(pro.get(pid) in (schedule.get(d['date']) or ()) for d in days)
    pool = [s for s in classified['stream_spots'] if s['occupant_id']]
    if pool:
        pick = min(pool, key=lambda s: (s['occupant_id'] not in injured, left(s['occupant_id']), -(s['tenure_days'] or 0)))
        return {'player': pick['occupant'], 'id': pick['occupant_id'], 'spot': pick['spot'], 'basis': 'stream spot',
                'games_left': left(pick['occupant_id']), 'out': pick['occupant_id'] in injured}
    recent = [r for r in classified['recent'] if r['since'] not in (None, 'draft')]
    if recent:
        pick = max(recent, key=lambda r: r['since'])
        return {'player': pick['name'], 'id': pick['id'], 'spot': None, 'basis': 'newest add (no stream spot)',
                'games_left': left(pick['id']), 'out': pick['id'] in injured}
    return None


# -- live report -------------------------------------------------------------------------------------

def _matchups(data, today):
    current = _week(data['calendar'], today)
    nxt = next((w for w in data['calendar'] if w['start'] > today), None)
    return current, nxt


def _opponent(data, week, tid):
    pairs = data['pairings'].get(str(week['week'])) or data['pairings'].get(week['week']) or []
    order = data['order']
    for a, b in pairs:
        ids = (order[a], order[b]) if a < len(order) and b < len(order) else (None, None)
        if tid in ids:
            return ids[1] if ids[0] == tid else ids[0]
    return None


def build(data, now, our_team=None):
    """Chains, patterns and both matchups' predictions for every team. Read-only."""
    now_ms = now.timestamp() * 1000
    today = now.astimezone(PACIFIC).date().isoformat()
    first_day = min(data['schedule'], default=None)
    season_start = datetime.fromisoformat(first_day).replace(tzinfo=PACIFIC).timestamp() * 1000 if first_day else None
    chain = chains(data['events'], data['rosters'], now_ms, data.get('rosters_at'))
    pats, league, add_rows = patterns(data, chain, now)
    current, nxt = _matchups(data, today)
    # An add after today's first tip plays tomorrow (ESPN's daily roster lock).
    tip = data['tips'].get(today) or data.get('first_tipoff', {}).get(today)
    open_from = today if tip is None or tip > now else (date.fromisoformat(today) + DAY).isoformat()
    as_of = data.get('scoring_date') or today
    counters = data['counters'].get('teams') or {}
    counter_current = data['counters'].get('matchup_id') == (current or {}).get('week')
    teams = {}
    for tid in sorted(pats):
        classified = classify(chain.get(tid, {'spots': [], 'unknowns': []}), now_ms, season_start)
        players = data['rosters'].get(tid, [])
        row = {'team_id': tid, 'name': data['names'].get(tid), **classified, 'pattern': pats[tid]}
        for label, week in (('this_matchup', current), ('next_matchup', nxt)):
            if not week or not players:
                row[label] = None
                continue
            start = max(open_from, week['start'])
            days = [{'date': d, 'empty_starts': empty_starts(roster_day(players, data['schedule'], d, as_of), data['slots'])}
                    for d in _dates(start, week['end']) if d in data['schedule']]
            counter = counters.get(tid, {})
            cap = counter.get('cap') if type(counter.get('cap')) is int else None
            if label == 'this_matchup':
                used = counter.get('used_matchup') if counter_current else None
                observed = sum(r['team_id'] == tid and week['start'] <= r['day'] <= today for r in add_rows)
                used = max(used, observed) if type(used) is int else None
            else:
                used = 0
            cap_left = cap - used if cap is not None and used is not None else None
            pred = predict(pats[tid], days, cap_left, players, classified, data['pro'], data['schedule'])
            row[label] = {'week': week['week'], 'start': week['start'], 'end': week['end'], 'used': used, 'cap': cap,
                          'opponent': _opponent(data, week, tid), **pred}
        teams[tid] = row
    return {'version': VERSION, 'as_of': now.isoformat(), 'our_team': our_team, 'today': today, 'open_from': open_from,
            'matchup': current, 'next': nxt, 'teams': teams, 'league': league, 'basis': BASIS, 'caveat': CAVEAT,
            'activity_events': len(data['events']), 'lineup_days': len(data['lineups'])}


def overlay(spots, streaming, simulation):
    """rival_spots_v1 beside streaming-v1: our side keeps streaming-v1's own row; rivals read rival spots."""
    from .streaming_forecast import shifted
    teams = spots['teams']
    out = {'version': VERSION, 'status': 'unavailable', 'shadow': True, 'basis': BASIS, 'caveat': CAVEAT, 'league': {}}
    ids = simulation.get('team_ids') or []
    rows = (streaming or {}).get('teams') or []
    if len(ids) == 2 and ids[1] in teams and (teams[ids[1]].get('this_matchup') or {}).get('points') is not None and rows:
        rival = teams[ids[1]]['this_matchup']
        ours = rows[0].get('points')
        if ours is not None:
            totals = (streaming or {}).get('roster_totals') or [simulation['days'][-1]['ours'], simulation['days'][-1]['theirs']]
            from .simulation import _trial_totals
            _, margins = _trial_totals(simulation['days'], simulation['scores'], trials=5000, cv=simulation.get('cv', .5),
                                       bias=simulation.get('bias', .1), seed=simulation.get('seed', 71))
            shift = ours - rival['points']
            out.update(status='estimate', projected_totals=[round(totals[0] + ours), round(totals[1] + rival['points'])],
                       chance=round(sum(m + shift > 0 for m in margins) / len(margins) * 100),
                       teams=[{'team_id': ids[0], 'points': ours, 'basis': 'streaming-v1 (ours)'},
                              _brief(teams[ids[1]])], roster_totals=totals)
    for entry in simulation.get('league', []):
        model = entry.get('v2') or {}
        if entry.get('ours') or entry.get('error') or not model.get('projected_totals') or not model.get('margin_80'):
            continue
        pair = [teams.get(entry['home']['id']), teams.get(entry['away']['id'])]
        ok = all(p and (p.get('this_matchup') or {}).get('points') is not None for p in pair)
        base = model['projected_totals']
        pts = [p['this_matchup']['points'] for p in pair] if ok else None
        out['league'][f"{entry['home']['id']}-{entry['away']['id']}"] = {
            'version': VERSION, 'shadow': True, 'status': 'estimate' if ok else 'unavailable',
            'teams': [_brief(p) for p in pair if p], 'roster_totals': base,
            'projected_totals': [round(t + p) for t, p in zip(base, pts)] if ok else None,
            'chance': shifted(base, model['margin_80'], pts[0] - pts[1]) if ok else None}
    if ids:
        nxt = next((t for t in teams.values() if (t.get('next_matchup') or {}).get('opponent') == ids[0]), None)
        out['next_rival'] = _brief(nxt, 'next_matchup') if nxt else None
    return out


def _brief(team, key='this_matchup'):
    m = team.get(key) or {}
    return {'team_id': team['team_id'], 'name': team.get('name'), 'points': m.get('points'),
            'expected_adds': m.get('expected_adds'), 'cap_left': m.get('cap_left'), 'chance_any_add': m.get('chance_any_add'),
            'most_likely_day': m.get('most_likely_day'), 'next_turnover': m.get('next_turnover'),
            'days': [{k: d[k] for k in ('date', 'empty_starts', 'p_first_add', 'expected_points')} for d in m.get('days') or []],
            'stream_spots': len(team.get('stream_spots') or []), 'holds': len(team.get('holds') or []),
            'confidence': team['pattern']['confidence'], 'adds_seen': team['pattern']['adds']}


def attach(store, simulation, streaming, aid, season, now=None):
    """The display-only overlay; any failure leaves the streaming payload untouched."""
    import logging
    import sqlite3
    try:
        now = now or datetime.now(timezone.utc)
        return overlay(build(load(store.db, aid, season, now), now), streaming, simulation)
    except (KeyError, TypeError, ValueError, ZeroDivisionError, sqlite3.Error) as error:
        logging.getLogger(__name__).warning('Rival spots unavailable: %s', type(error).__name__)
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'Saved rival evidence incomplete.'}


# -- freeze and grade --------------------------------------------------------------------------------

def init(db):
    db.execute(f'''CREATE TABLE IF NOT EXISTS {TABLE} (
        account_id TEXT NOT NULL, season INTEGER NOT NULL, captured_at TEXT NOT NULL,
        scoring_date TEXT NOT NULL, matchup_id INTEGER NOT NULL,
        content_hash TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(account_id,season,captured_at))''')
    for action in ('UPDATE', 'DELETE'):
        db.execute(f'''CREATE TRIGGER IF NOT EXISTS {TABLE}_no_{action.lower()}
            BEFORE {action} ON {TABLE} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def grade_on(week_end):
    """Two days after the matchup ends: the last day's lineups settle and are collected by then."""
    return (date.fromisoformat(week_end) + 2 * DAY).isoformat()


def freeze_payload(spots, streaming_rows, now):
    """Every team's current-matchup prediction beside streaming-v1's, and the naive spot baseline."""
    week = spots['matchup']
    teams = {}
    for tid, t in spots['teams'].items():
        m = t.get('this_matchup')
        if not m:
            continue
        newest = max((a for a in t['recent'] + t['holds'] + [{'id': s['occupant_id'], 'since': s['since']} for s in t['stream_spots']]
                      if a.get('since') not in (None, 'draft')), key=lambda a: a['since'], default=None)
        sv1 = streaming_rows.get(tid) or {}
        teams[str(tid)] = {'expected_adds': m['expected_adds'], 'points': m['points'], 'cap_left': m['cap_left'],
                           'used': m['used'], 'next_turnover_id': (m.get('next_turnover') or {}).get('id'),
                           'newest_add_id': newest['id'] if newest else None,
                           'streaming_v1': {'future_adds': sv1.get('future_adds'), 'points': sv1.get('points'),
                                            'basis': sv1.get('forecast_basis')}}
    ours = next((tid for tid, r in streaming_rows.items() if r.get('ours')), None)
    return {'version': VERSION, 'frozen_at': now.isoformat(), 'open_from': spots['open_from'], 'our_team': ours,
            'matchup': week['week'], 'through': week['end'], 'grade_on': grade_on(week['end']), 'teams': teams}


def streaming_rows(store, aid, season):
    """streaming-v1's per-team rows for the current matchup, as the API shows them; {} when unavailable."""
    from . import simulation, streaming_forecast
    sim = simulation.report(store)
    result = streaming_forecast.attach(store, sim, aid, season) if sim else {}
    rows = {}
    for pairing in (result.get('league') or {}).values():
        rows.update({r['team_id']: r for r in pairing.get('teams') or []})
    teams = result.get('teams') or []
    rows.update({r['team_id']: {**r, 'ours': i == 0} for i, r in enumerate(teams)})
    return rows


def capture(store, now=None, *, streaming=None):
    """One freeze per Pacific day (out-starter job). Display only."""
    now = now or datetime.now(timezone.utc)
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'status': 'skipped', 'reason': 'one connected account is required'}
    account = {'id': accounts[0][0], 'season': accounts[0][1]}
    init(store.db)
    day = now.astimezone(PACIFIC).date().isoformat()
    if store.db.execute(f'SELECT 1 FROM {TABLE} WHERE account_id=? AND season=? AND scoring_date=?',
                        (account['id'], account['season'], day)).fetchone():
        return {'status': 'current', 'day': day}
    spots = build(load(store.db, account['id'], account['season'], now), now)
    if not spots['matchup'] or not spots['teams']:
        return {'status': 'skipped', 'reason': 'no current matchup or rosters captured'}
    rows = streaming if streaming is not None else streaming_rows(store, account['id'], account['season'])
    payload = freeze_payload(spots, rows, now)
    saved_evidence.append(store.db, TABLE, account, now.isoformat(), day, spots['matchup']['week'], payload)
    return {'status': 'saved', 'day': day, 'teams': len(payload['teams']), 'grade_on': payload['grade_on']}


def realized(data, tid, after_ms, through):
    """Adds, first drop and credited points of players added after a freeze, through matchup end.

    Credited points are the added players' points in starting slots on the team's saved lineups. None
    when a day's lineup is missing."""
    added, first_drop, n = set(), None, 0
    for e in sorted(data['events'], key=lambda e: e['date']):
        if e['date'] <= after_ms or pacific_day(e['date']) > through:
            continue
        for a in e.get('actions', []):
            if a.get('team_id') != tid:
                continue
            if a.get('kind') in ADDS:
                n += 1
                added.add(a['player_id'])
            elif a.get('kind') == 'DROP' and first_drop is None:
                first_drop = a['player_id']
    start = pacific_day(after_ms)
    points = 0.
    for d in _dates(start, through):
        rows = data['lineups'].get(d, {}).get(tid)
        if rows is None:
            return {'adds': n, 'first_drop': first_drop, 'points': None}
        points += sum(r['points'] or 0. for r in rows if r['id'] in added and r['slot'] not in BENCH and r.get('game'))
    return {'adds': n, 'first_drop': first_drop, 'points': round(points, 1)}


def score(db, aid, season, now=None, data=None):
    """Graded freezes whose grading date has come: MAE of adds and points for both models, spot hit rates."""
    now = now or datetime.now(timezone.utc)
    today = now.astimezone(PACIFIC).date().isoformat()
    graded, pending = [], 0
    if not db.execute('SELECT 1 FROM sqlite_master WHERE name=?', (TABLE,)).fetchone():  # Read-only: no freeze yet.
        return {'version': VERSION, 'pending_freezes': 0, 'rows': 0, 'graded': [], **summary([]), 'by_matchup': {}}
    data = data or load(db, aid, season, now)
    for stamp, raw in db.execute(f'SELECT captured_at,payload FROM {TABLE} WHERE account_id=? AND season=? ORDER BY captured_at',
                                 (aid, season)):
        p = json.loads(raw)
        if p['grade_on'] > today:
            pending += 1
            continue
        at_ms = datetime.fromisoformat(p['frozen_at']).timestamp() * 1000
        for tid, t in p['teams'].items():
            if int(tid) == p.get('our_team'):  # Rivals only: our streaming-v1 row may be our own plan.
                continue
            actual = realized(data, int(tid), at_ms, p['through'])
            graded.append({'freeze': stamp[:10], 'matchup': p['matchup'], 'team_id': int(tid), **{f'pred_{k}': t[k] for k in ('expected_adds', 'points')},
                           'v1_adds': t['streaming_v1']['future_adds'], 'v1_points': t['streaming_v1']['points'],
                           'spot_hit': None if actual['first_drop'] is None else actual['first_drop'] == t['next_turnover_id'],
                           'naive_hit': None if actual['first_drop'] is None else actual['first_drop'] == t['newest_add_id'],
                           **{f'actual_{k}': v for k, v in actual.items()}})
    return {'version': VERSION, 'pending_freezes': pending, 'rows': len(graded), 'graded': graded, **summary(graded),
            'by_matchup': {m: summary([r for r in graded if r['matchup'] == m]) for m in sorted({r['matchup'] for r in graded})}}


def summary(rows):
    """Paired comparison: each quantity only on rows where both models and the outcome are known."""
    def paired(ours, baseline, actual):
        both = [r for r in rows if None not in (r.get(ours), r.get(baseline), r.get(actual))]
        error = lambda key: _round(fmean(abs(r[key] - r[actual]) for r in both), 2) if both else None
        return {'rival_spots_v1': error(ours), 'streaming_v1': error(baseline), 'n': len(both)}
    spot = [r for r in rows if r['spot_hit'] is not None]
    return {'team_matchups': len({(r['matchup'], r['team_id']) for r in rows}),
            'adds_mae': paired('pred_expected_adds', 'v1_adds', 'actual_adds'),
            'points_mae': paired('pred_points', 'v1_points', 'actual_points'),
            'spot_hits': {'rival_spots_v1': sum(r['spot_hit'] for r in spot), 'naive_newest_add': sum(r['naive_hit'] for r in spot),
                          'of': len(spot)}}


# -- walk-forward replay (descriptive) ---------------------------------------------------------------

def replay(data, now):
    """Predict each finished matchup k from activity before k, at k's first day, on the rosters saved that
    morning (lineup_history) and the schedule. Injuries are not replayed: every rostered player with a game
    counts as available. streaming-v1's adds part (trailing 28-day completed-matchup mean) is the baseline;
    its points part needs frozen captures that most early weeks lack, so it is not replayed."""
    today = now.astimezone(PACIFIC).date().isoformat()
    first = min((pacific_day(e['date']) for e in data['events']), default=today)
    rows = []
    for week in data['calendar']:
        if week['end'] >= today or not any(w['end'] < week['start'] and w['start'] >= first for w in data['calendar']):
            continue
        start = datetime.fromisoformat(week['start']).replace(tzinfo=PACIFIC)
        cut = start.timestamp() * 1000
        before = {**data, 'events': [e for e in data['events'] if e['date'] < cut],
                  'lineups': {d: v for d, v in data['lineups'].items() if d < week['start']}}
        chain = chains(before['events'], {}, cut)
        pats, league, _ = patterns(before, chain, start)
        rosters = data['lineups'].get(week['start'])
        if not rosters:
            continue
        prior_weeks = [w for w in data['calendar'] if w['end'] < week['start'] and w['start'] >= first
                       and date.fromisoformat(w['start']) >= date.fromisoformat(week['start']) - timedelta(days=28)]
        for tid, lineup in rosters.items():
            pat = pats.get(tid)
            if pat is None:
                continue
            players = [{'id': r['id'], 'eligible': r['eligible'], 'slot': r['slot'], 'pro_team': data['pro'].get(r['id']),
                        'injury': 'ACTIVE'} for r in lineup]
            days = []
            for d in _dates(week['start'], week['end']):
                day_rows = []
                for p in players:
                    if p['pro_team'] is None:   # Fall back to the saved lineup's game flag for that day.
                        saved = next((r for r in data['lineups'].get(d, {}).get(tid, []) if r['id'] == p['id']), None)
                        game = bool(saved and saved['game'])
                    else:
                        game = p['pro_team'] in (data['schedule'].get(d) or ())
                    day_rows.append({**p, 'game': game, 'available': True})
                days.append({'date': d, 'empty_starts': empty_starts(day_rows, data['slots'])})
            pred = predict(pat, days, 7)
            actual = realized(data, tid, cut - 1, week['end'])
            counts = [sum(a.get('kind') in ADDS and a['team_id'] == tid for e in before['events']
                          if w['start'] <= pacific_day(e['date']) <= w['end'] for a in e['actions']) for w in prior_weeks]
            rows.append({'week': week['week'], 'team_id': tid, 'pred_adds': pred['expected_adds'], 'pred_points': pred['points'],
                         'v1_adds': _round(min(7, fmean(counts)), 2) if counts else None, 'prior_matchups': len(counts),
                         'actual_adds': actual['adds'], 'actual_points': actual['points']})
    def mae(key, target):
        pairs = [(r[key], r[target]) for r in rows if r[key] is not None and r[target] is not None]
        return {'mae': _round(fmean(abs(a - b) for a, b in pairs), 2) if pairs else None, 'n': len(pairs)}
    paired = [r for r in rows if r['v1_adds'] is not None]
    return {'version': VERSION, 'kind': 'walk-forward replay, descriptive', 'rows': rows,
            'weeks': sorted({r['week'] for r in rows}),
            'adds': {'rival_spots_v1': mae('pred_adds', 'actual_adds'), 'streaming_v1_adds_part': mae('v1_adds', 'actual_adds'),
                     'paired_rival_spots_v1': {'mae': _round(fmean(abs(r['pred_adds'] - r['actual_adds']) for r in paired), 2) if paired else None,
                                               'n': len(paired)}},
            'points': {**mae('pred_points', 'actual_points'),
                       'mean_predicted': _round(fmean(r['pred_points'] for r in rows if r['actual_points'] is not None), 1) if rows else None,
                       'mean_actual': _round(fmean(r['actual_points'] for r in rows if r['actual_points'] is not None), 1) if rows else None,
                       'baseline': 'none: streaming-v1 points need frozen pre-swap captures (from 2026-11-01)'},
            'caveat': 'Descriptive only: a handful of finished matchups in one league; rows repeat the same 12 managers.'}


# -- text --------------------------------------------------------------------------------------------

def text(result, focus):
    lines = [f"{VERSION} · shadow, unproven · as of {result['as_of'][:16]} · matchup {(result['matchup'] or {}).get('week')}"]
    league = result['league']
    lines.append(f"League: {league['adds']} adds over {league['matchups']} finished matchups · add rate per team-day "
                 f"{league['rate_empty']} with an empty start vs {league['rate_full']} without · stream {league['stream_ppg']} pts/team game")
    for tid in focus:
        t = result['teams'].get(tid)
        if not t:
            lines.append(f'Team {tid}: no saved roster or activity')
            continue
        p = t['pattern']
        lines += ['', f"{t['name']} (team {tid}) · {p['adds']} adds · {p['confidence']} confidence · {p['pooling']}",
                  f"Stream spots ({len(t['stream_spots'])}; {t['stream_rule']}):"]
        for s in t['stream_spots']:
            lines.append(f"  spot {s['spot']}: {s['turns']} turns, {s.get('churn_per_week')}/wk · now {s['occupant'] or 'open'} "
                         f"({s['tenure_days']}d) · {' -> '.join(s['chain'])}")
        lines.append(f"Holds ({len(t['holds'])}; {t['hold_rule']}):")
        for h in t['holds']:
            lines.append(f"  {h['name']}: since {h['since']}, {h['tenure_days']}d, survived {h['turnovers_survived']}")
        if t['recent']:
            lines.append('Recent, not yet holds: ' + ', '.join(f"{r['name']} ({r['since']}, {r['turnovers_survived']})" for r in t['recent']))
        lines.append(f"Unknowns: {len(t['unknowns'])}" + ''.join(f"\n  {u['player']}: {u['reason']}" for u in t['unknowns']))
        apm, rate = p['adds_per_matchup'], p['daily_rate']
        lines += [
            'Pattern (raw, pooled):',
            f"  adds/matchup {apm['own']} over {apm['n']} → {apm['pooled']} · cap used up {p['exhausts_cap']['matchups']}/{p['exhausts_cap']['of']} → {p['exhausts_cap']['pooled']}",
            f"  add rate/day: empty-start days {rate['adds_on_empty']}/{rate['empty_days']} → {rate['empty']} · full days {rate['adds_on_full']}/{rate['full_days']} → {rate['full']}",
            f"  adds landing on an otherwise-empty start {p['empty_start_adds']['yes']}/{p['empty_start_adds']['of']} → {p['empty_start_adds']['pooled']}",
            '  weekday ' + ' '.join(f"{d}:{v['n']}" for d, v in p['weekday'].items()),
            '  matchup day ' + ' '.join(f"{i}:{v['n']}" for i, v in p['day_index'].items()) +
            f" · first 3 days {p['front_loaded']['first_3_days']}/{p['front_loaded']['n']} → {p['front_loaded']['pooled']}",
            '  hours before first tip ' + ' '.join(f"{k}:{v}" for k, v in p['hours_to_tip'].items()) + f" · median {p['hours_median']}",
            f"  chase (median at add): season {p['chase']['season_avg']} · L7 {p['chase']['l7']} · L15 {p['chase']['l15']} · "
            f"L7−season {p['chase']['l7_minus_season']} · games left {p['chase']['games_left']} of {p['chase']['days_left']} days (n {p['chase']['n']})",
            f"  positions {p['positions']} · tenure median {p['tenure']['median_days']}d (n {p['tenure']['n']}, {p['tenure']['still_held']} held, "
            f"{p['tenure']['reversals']} same-day reversals) · re-adds {p['readds']['n']}/{p['readds']['of']}",
            f"  stream pts/team game {p['stream_ppg']['own']} over {p['stream_ppg']['games']} games → {p['stream_ppg']['pooled']}"]
        for label in ('this_matchup', 'next_matchup'):
            m = t.get(label)
            if not m:
                continue
            nxt = m.get('next_turnover') or {}
            lines.append(f"{'This' if label == 'this_matchup' else 'Next'} matchup {m['week']} (vs team {m['opponent']}): "
                         f"≈{m['expected_adds']} adds of {m['cap_left']} left · any add {m['chance_any_add']} · "
                         f"likeliest first add {m['most_likely_day']} · +{m['points']} pts · next out: "
                         f"{nxt.get('player') or '?'} ({nxt.get('basis', '-')}, {nxt.get('games_left', '?')} games left)")
            lines.append('  ' + ' '.join(f"{d['date'][5:]} e{d['empty_starts']} p{d['p_first_add']} +{d['expected_points']}" for d in m['days']))
        if t.get('streaming_v1'):
            s = t['streaming_v1']
            lines.append(f"streaming-v1 this matchup: ≈{_round(s.get('future_adds'), 2)} adds × {_round(s.get('remaining_gain_per_add'), 1)} = "
                         f"+{s.get('points')} ({s.get('forecast_basis')})")
    return '\n'.join(lines)
