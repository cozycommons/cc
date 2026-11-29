"""How much of our own open-to-close market history exists, by game and time before tip. Read-only."""
from __future__ import annotations

import json
import sqlite3
import zlib
from datetime import date
from pathlib import Path

from . import parse

# Minutes before scheduled tip; labels name the band.
BANDS = (('8h+', 480, None), ('3-8h', 180, 480), ('80m-3h', 80, 180), ('40-80m', 40, 80),
         ('20-40m', 20, 40), ('0-20m', 0, 20))


def band(minutes):
    return next((name for name, low, high in BANDS if minutes >= low and (high is None or minutes < high)), None)


def observations(db):
    """(event, captured_at, start, kind) for every pregame line or props observation we hold."""
    found = set()
    for event, captured, start in db.execute(
            "SELECT event_id, captured_at, start FROM lines WHERE phase='pregame'"):
        found.add((event, captured, start, 'lines'))
    starts = dict(db.execute('SELECT event_id, start FROM games'))
    starts.update(db.execute('SELECT event_id, max(start) FROM lines GROUP BY event_id'))
    for event, captured in db.execute("SELECT DISTINCT event_id, captured_at FROM props WHERE phase='pregame'"):
        found.add((event, captured, starts.get(event), 'props'))
    records = [r for (body,) in db.execute("SELECT body FROM raw WHERE endpoint='market-coverage'")
               for r in json.loads(zlib.decompress(body)).get('events', [])]
    records += [{'event_id': e, 'captured_at': c, 'start': s, 'lines': bool(l), 'props': p}
                for e, c, s, l, p in db.execute(
                    'SELECT event_id, captured_at, start, lines, props FROM market_captures')]
    for r in records:
        if r.get('lines'):
            found.add((r['event_id'], r['captured_at'], r['start'], 'lines'))
        if r.get('props') == 'available':
            found.add((r['event_id'], r.get('props_received_at') or r['captured_at'], r['start'], 'props'))
    return found


def market_coverage(path: Path, since: date) -> dict:
    """Final games since `since` (ESPN summaries stored) and how many have a pregame line or
    props observation in each band before tip. Opens the research store read-only."""
    db = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=30)
    try:
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'market_captures' not in tables:  # Store created before the table; read the rest.
            db.execute('CREATE TEMP TABLE market_captures (event_id, captured_at, start, slot, lines, props)')
        games = {e: s for e, s in db.execute('SELECT event_id, slate_date FROM games WHERE slate_date >= ?',
                                             (since.isoformat(),))}
        seen = {}
        for event, captured, start, kind in observations(db):
            if event not in games or not start:
                continue
            minutes = (parse.instant(start) - parse.instant(captured)).total_seconds() / 60
            name = band(minutes)
            if name:
                seen.setdefault(event, set()).add((kind, name))
        closing = {e for (e,) in db.execute("SELECT DISTINCT event_id FROM lines WHERE phase='closing'")} & set(games)
    finally:
        db.close()
    rows = [{'band': name,
             'lines': sum(('lines', name) in seen.get(e, ()) for e in games),
             'props': sum(('props', name) in seen.get(e, ()) for e in games)} for name, *_ in BANDS]
    by_date = {}
    for event, day in games.items():
        kinds = {k for k, _ in seen.get(event, ())}
        entry = by_date.setdefault(day, {'games': 0, 'any_pregame_line': 0, 'any_pregame_props': 0})
        entry['games'] += 1
        entry['any_pregame_line'] += 'lines' in kinds
        entry['any_pregame_props'] += 'props' in kinds
    return {'since': since.isoformat(), 'final_games': len(games), 'closing_lines': len(closing),
            'no_pregame_observation': sum(not seen.get(e) for e in games), 'bands': rows,
            'by_date': dict(sorted(by_date.items()))}


def markdown(report: dict) -> str:
    out = [f"Final games since {report['since']}: {report['final_games']}; closing line stored: "
           f"{report['closing_lines']}; no pregame observation: {report['no_pregame_observation']}.", '',
           '| Before tip | Games with a pregame line | Games with pregame props |', '| --- | ---: | ---: |']
    out += [f"| {r['band']} | {r['lines']} | {r['props']} |" for r in report['bands']]
    out += ['', '| Slate date | Games | Any pregame line | Any pregame props |', '| --- | ---: | ---: | ---: |']
    out += [f"| {d} | {v['games']} | {v['any_pregame_line']} | {v['any_pregame_props']} |"
            for d, v in report['by_date'].items()]
    return '\n'.join(out) + '\n'
