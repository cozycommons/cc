"""garbage-v1: minutes each player spent on the floor in blowout time, from stored ESPN play-by-play.

Pure over a saved ESPN summary; read-only over the research store. A player's on-court stints come
from the box starters and the play-by-play substitutions; each later period's opening five is
inferred from who acts or is subbed out before being subbed in (unseen players carry over from the
previous period's close). Garbage seconds are 4th-quarter or overtime seconds on the floor while
the margin is at least GARBAGE_MARGIN; near seconds are the same at NEAR_MARGIN up to that.
See docs/minutes-trend.md#garbage-time. Research and display only, like the rest of nbastats.
"""
from __future__ import annotations

import json
import os
import sqlite3
import zlib
from pathlib import Path

VERSION = 'garbage-v1'
GARBAGE_MARGIN, NEAR_MARGIN = 20, 15
GARBAGE_SHARE = .5  # garbage minutes / minutes at or above this: 'garbage'.
AMBIGUOUS_SHARE = .2  # (garbage + near) / minutes at or above this, below GARBAGE_SHARE: 'ambiguous'.
AMBIGUOUS_MINUTES = 3.0  # and at least this many such minutes: a few seconds never earn a question.


def _clock(value, period):
    """Seconds elapsed in the period from ESPN's remaining clock ('8:11' or '45.3')."""
    length = 720 if period <= 4 else 300
    text = str(value or '0')
    try:
        left = int(text.split(':')[0])*60+float(text.split(':')[1]) if ':' in text else float(text)
    except ValueError:
        return None
    return max(0.0, min(length, length-left))


def _participants(play):
    return [str((p.get('athlete') or {}).get('id')) for p in play.get('participants') or [] if (p.get('athlete') or {}).get('id')]


def flag(minutes, garbage, near):
    if not minutes or minutes <= 0:
        return None
    if garbage/minutes >= GARBAGE_SHARE:
        return 'garbage'
    if garbage+near >= AMBIGUOUS_MINUTES and (garbage+near)/minutes >= AMBIGUOUS_SHARE:
        return 'ambiguous'
    return None


def player_games(summary):
    """{athlete_id: row} for one final game; {} when the summary lacks a box or plays.

    Row: name, team_id, starter, box_minutes, pbp_minutes, garbage_minutes, near_minutes,
    final_margin (own team minus opponent), max_margin, period_minutes, period_end_margins
    (own team's view), flag.
    """
    teams, starters, box, names, positions = {}, set(), {}, {}, {}
    for side in (summary.get('boxscore') or {}).get('players') or []:
        team = str((side.get('team') or {}).get('id'))
        for block in side.get('statistics') or []:
            keys = block.get('keys') or []
            for athlete in block.get('athletes') or []:
                aid = str((athlete.get('athlete') or {}).get('id'))
                teams[aid] = team
                names[aid] = (athlete.get('athlete') or {}).get('displayName')
                positions[aid] = ((athlete.get('athlete') or {}).get('position') or {}).get('abbreviation')
                if athlete.get('starter'):
                    starters.add(aid)
                stats = athlete.get('stats') or []
                if 'minutes' in keys and len(stats) > keys.index('minutes'):
                    try:
                        box[aid] = float(stats[keys.index('minutes')])
                    except ValueError:
                        pass
    competitors = (((summary.get('header') or {}).get('competitions') or [{}])[0]).get('competitors') or []
    home = next((str(c.get('id')) for c in competitors if c.get('homeAway') == 'home'), None)
    plays = sorted(summary.get('plays') or [], key=lambda p: int(p.get('sequenceNumber') or 0))
    if not teams or not plays or home is None:
        return {}
    on = {aid: 0.0 for aid in teams}
    garbage, near = dict(on), dict(on)
    quarters = {aid: {} for aid in teams}
    ends = {}
    floor = {t: {a for a in starters if teams[a] == t} for t in set(teams.values())}
    margin = 0  # home minus away, after the last play
    worst = 0
    periods = sorted({int((p.get('period') or {}).get('number') or 0) for p in plays} - {0})
    for period in periods:
        rows = [p for p in plays if int((p.get('period') or {}).get('number') or 0) == period]
        if period > 1:
            seen, opening = set(), {t: set() for t in floor}
            for p in rows:
                parts = [a for a in _participants(p) if a in teams]
                sub = (p.get('type') or {}).get('text') == 'Substitution'
                for i, a in enumerate(parts):
                    if a not in seen:
                        seen.add(a)
                        if not (sub and i == 0):
                            opening[teams[a]].add(a)
            for t in floor:
                carry = [a for a in floor[t] if a not in seen]
                floor[t] = set(list(opening[t])[:5]) | set(carry[:max(0, 5-len(opening[t]))])
        last = 0.0
        for p in rows + [None]:
            at = (720 if period <= 4 else 300) if p is None else _clock((p.get('clock') or {}).get('displayValue'), period)
            if at is None:
                continue
            span = max(0.0, at-last)
            for t, members in floor.items():
                for a in members:
                    on[a] += span
                    quarters[a][period] = quarters[a].get(period, 0.0)+span
                    if period >= 4 and abs(margin) >= GARBAGE_MARGIN:
                        garbage[a] += span
                    elif period >= 4 and abs(margin) >= NEAR_MARGIN:
                        near[a] += span
            last = max(last, at)
            if p is None:
                ends[period] = margin
                break
            if p.get('homeScore') is not None and p.get('awayScore') is not None:
                margin = int(p['homeScore'])-int(p['awayScore'])
                worst = max(worst, abs(margin))
            if (p.get('type') or {}).get('text') == 'Substitution':
                parts = _participants(p)
                if len(parts) >= 2 and parts[0] in teams:
                    team = teams[parts[0]]
                    floor[team].discard(parts[1])
                    floor[team].add(parts[0])
    found = {}
    for aid, team in teams.items():
        minutes = box.get(aid)
        g, n = garbage[aid]/60, near[aid]/60
        sign = 1 if team == home else -1
        found[aid] = {'name': names.get(aid), 'position': positions.get(aid), 'team_id': team, 'starter': aid in starters, 'box_minutes': minutes,
                      'pbp_minutes': round(on[aid]/60, 2), 'garbage_minutes': round(g, 2), 'near_minutes': round(n, 2),
                      'final_margin': sign*margin, 'max_margin': worst,
                      'period_minutes': [round(quarters[aid].get(q, 0.0)/60, 1) for q in periods],
                      'period_end_margins': [sign*ends.get(q, 0) for q in periods],
                      'flag': flag(minutes if minutes is not None else on[aid]/60, g, n)}
    return found


_CACHE: dict[tuple[str, str], dict] = {}


def _store(file=None):
    target = Path(file) if file else Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside')) / 'nba-stats/stats.sqlite3'
    return target if target.is_file() else None


def games(event_ids=None, file=None, *, known_by=None):
    """{event_id: {athlete_id(int): row}} for stored final summaries; {} without the store. Read-only.

    Cached per (event, fetch time): a stored summary is never rewritten, so a row never changes."""
    target = _store(file)
    if target is None:
        return {}
    db = sqlite3.connect(f'file:{target}?mode=ro', uri=True)
    try:
        keys = db.execute("SELECT key,fetched_at FROM raw WHERE source='espn' AND endpoint='summary'").fetchall()
        wanted = None if event_ids is None else {str(e) for e in event_ids}
        found = {}
        for key, fetched in keys:
            if (wanted is not None and key not in wanted) or (known_by is not None and fetched > known_by):
                continue
            if (key, fetched) not in _CACHE:
                body = db.execute("SELECT body FROM raw WHERE source='espn' AND key=? AND endpoint='summary'", (key,)).fetchone()[0]
                summary = json.loads(zlib.decompress(body))
                state = ((((summary.get('header') or {}).get('competitions') or [{}])[0].get('status') or {}).get('type') or {})
                _CACHE[(key, fetched)] = {int(a): r for a, r in player_games(summary).items()} if state.get('completed') else {}
            if _CACHE[(key, fetched)]:
                found[key] = _CACHE[(key, fetched)]
        return found
    finally:
        db.close()


def schedule(file=None):
    """{event_id: {start, home_id, away_id}} for every stored game; {} without the store. Read-only."""
    target = _store(file)
    if target is None:
        return {}
    db = sqlite3.connect(f'file:{target}?mode=ro', uri=True)
    try:
        return {e: {'start': s, 'home_id': h, 'away_id': a}
                for e, s, h, a in db.execute('SELECT event_id,start,home_id,away_id FROM games')}
    finally:
        db.close()
