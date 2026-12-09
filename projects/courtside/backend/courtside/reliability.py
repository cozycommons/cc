"""reliability-v1: descriptive scoring floors and spread from settled played games."""
import json
import os
import sqlite3
from collections.abc import Sequence
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from statistics import fmean, pstdev, quantiles

from .fraud_watch import league_scoring
from .market_heat import settled_games

VERSION = 'reliability-v1'
GAMES = 15
HIT = 25


def summarize(games: Sequence[tuple[datetime, float]]) -> dict:
    points = [p for _, p in sorted(games)[-GAMES:]]
    if not points:
        return {'games': 0, 'mean': None, 'sd': None, 'floor': None, 'hit_rate': None}
    return {'games': len(points), 'mean': round(fmean(points), 2), 'sd': round(pstdev(points), 2),
            'floor': round(quantiles(points, n=5, method='inclusive')[0] if len(points) > 1 else points[0], 2),
            'hit_rate': round(sum(p >= HIT for p in points) / len(points), 4)}


def _saved(db: sqlite3.Connection, key: str) -> dict:
    row = db.execute('SELECT payload FROM preferences WHERE key=?', (key,)).fetchone()
    return json.loads(row[0]) if row else {}


def _targets(db: sqlite3.Connection, account: dict, names: Sequence[str], team_id: int | None,
             now: datetime) -> list[dict]:
    from .fraud_watch import roles
    from .whatif import Unavailable, find

    suffix = f"{account['id']}:{account['season']}"
    radar = _saved(db, f'radar:{suffix}')
    bench = _saved(db, f'workbench:{suffix}')
    ours = radar.get('our_team')
    if team_id is None and not names:
        targets = radar.get('roster_review') or []
        if not targets:
            raise Unavailable('Our roster has not been saved yet.')
        return targets
    if team_id is not None:
        if team_id == ours and radar.get('roster_review'):
            cards = {p['id']: p for p in radar['roster_review']}
        else:
            cards = {p['id']: p for p in bench.get('players') or [] if p.get('team_id') == team_id}
        if not cards:
            raise Unavailable(f'No saved roster for team {team_id}.')
    else:
        cards = {p['id']: p for p in (radar.get('available') or []) + (radar.get('roster_review') or [])}
        for p in bench.get('players') or []:
            cards.setdefault(p['id'], p)
        for pid, row in roles(db, account['id'], account['season'], now).items():
            if row.get('name'):
                cards.setdefault(pid, {'id': pid, 'name': row['name']})
    players = list(cards.values())
    return [find(players, name) for name in names] if names else players


def report(db: sqlite3.Connection, now: datetime,
           names: Sequence[str] = (), team_id: int | None = None, *, all_players: bool = False) -> dict:
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    meta = {'version': VERSION, 'as_of': now.isoformat(), 'unproven': True, 'read_only': True}
    if len(accounts) != 1:
        return {**meta, 'error': 'One connected account is required.', 'players': {}}
    aid, season = accounts[0]
    account = {'id': aid, 'season': season}
    scoring = league_scoring(db, aid, season)
    if not scoring:
        return {**meta, 'error': 'League scoring has not been saved yet.', 'players': {}}
    targets = None if all_players else _targets(db, account, names, team_id, now)
    games = settled_games(db, account, datetime.min.replace(tzinfo=timezone.utc), now, now, scoring)
    if targets is None:
        players = {pid: summarize(rows) for pid, rows in games.items()}
    else:
        players = {p['id']: {'name': p['name'], **summarize(games.get(p['id'], ()))}
                   for p in targets}
    return {**meta, 'players': players}


def read_only_report(names: Sequence[str] = (), team_id: int | None = None, *,
                     all_players: bool = False, path: Path | None = None) -> dict:
    if path is None:
        root = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside'))
        path = root / 'courtside.sqlite3'
    if not path.is_file():
        return {'version': VERSION, 'error': 'No local Courtside database.', 'players': {}}
    with closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=1)) as db:
        return report(db, datetime.now(timezone.utc), names, team_id, all_players=all_players)


def text(result: dict) -> str:
    if result.get('error'):
        return f"{VERSION} unavailable · {result['error']}"
    lines = [f'{VERSION} · unproven · last {GAMES} played games · floor = 20th percentile']
    for row in result['players'].values():
        if not row['games']:
            lines.append(f"{row['name']} · no settled played games")
        else:
            lines.append(f"{row['name']} · {row['games']} g · mean {row['mean']:.1f} FP · "
                         f"SD {row['sd']:.1f} · floor {row['floor']:.1f} · {row['hit_rate']:.0%} ≥{HIT} FP")
    return '\n'.join(lines)
