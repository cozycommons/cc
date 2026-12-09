"""upside-v1: a player's rest-of-season FPTS per game from historical analogs.

Unproven, display only (research/upside/protocol.json). No forecast, lineup, planner, autopilot,
gate, trade or publish path reads it. The model is pure functions over played games and the packaged pool
(upside_pool.json, built by scripts/upside_pool.py); the live read joins value-read's market prices.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import json
from pathlib import Path

import numpy as np

MIN_GAMES = 10
MIN_MPG = 15.0
MIN_BASE = 10.0
MIN_PRIOR_GAMES = 20
RECENT = 5
PRIOR_WEIGHT = 10
UP = 3.0
K = 200
BUCKETS = (15, 20, 25, 30, 35, 40)
YEAR_GROUPS = ((1, 1, '1'), (2, 2, '2'), (3, 3, '3'), (4, 6, '4-6'), (7, 10, '7-10'), (11, 99, '11+'))


def year_group(year: int) -> str:
    return next(name for lo, hi, name in YEAR_GROUPS if lo <= year <= hi)


def season_line(fpts: list[float]) -> tuple[float, int] | None:
    """Last season as (FPTS per played game, played games); None without a game."""
    return (float(np.mean(fpts)), len(fpts)) if fpts else None


def features(fpts: list[float], minutes: list[float], year: int,
             last: tuple[float, int] | None = None) -> dict | None:
    """As-of features from this season's played games (oldest first) and last season's line; None if ineligible."""
    if len(fpts) < MIN_GAMES:
        return None
    base, mpg = float(np.mean(fpts)), float(np.mean(minutes))
    if mpg < MIN_MPG or base < MIN_BASE:
        return None
    prior = last[0] if last and last[1] >= MIN_PRIOR_GAMES else None
    return {'g': len(fpts), 'base': base, 'mpg': mpg,
            'trend': float(np.mean(minutes[-RECENT:]) - np.mean(minutes[:-RECENT])),
            'rate': float(sum(fpts)/sum(minutes)), 'year': year, 'group': year_group(year),
            'prior': prior, 'gap': None if prior is None else base - prior}


def center(x: dict) -> float:
    """Baseline: season-to-date average blended with last season at a fixed 10-game weight."""
    if x['prior'] is None:
        return x['base']
    return (x['g']*x['base'] + PRIOR_WEIGHT*x['prior'])/(x['g'] + PRIOR_WEIGHT)


def bucket(base: float) -> int:
    return int(np.searchsorted(BUCKETS, base, side='right'))


@dataclass(frozen=True)
class Forecast:
    center: float
    median: float
    p10: float
    p90: float
    p_up: float
    n: int
    resid_median: float


def _columns(x: dict) -> tuple[str, ...]:
    return ('base', 'trend', 'rate') + (('gap',) if x['prior'] is not None else ())


def analogs(x: dict, pool: list[dict], k: int = K) -> list[dict]:
    """The k nearest pool rows in x's career-year group with the same prior status, on standardized features."""
    same = [r for r in pool if r['group'] == x['group'] and (r['prior'] is None) == (x['prior'] is None)]
    if not same:
        return []
    cols = _columns(x)
    m = np.array([[r[c] for c in cols] for r in same], dtype=float)
    sd = m.std(axis=0)
    sd[sd == 0] = 1.
    d = (((m - np.array([x[c] for c in cols]))/sd)**2).sum(axis=1)
    return [same[i] for i in np.argsort(d, kind='stable')[:k]]


def forecast(x: dict, pool: list[dict], k: int = K) -> Forecast | None:
    """Analog forecast: x's baseline center plus the analogs' residuals (their ros minus their center)."""
    near = analogs(x, pool, k)
    if not near:
        return None
    c = center(x)
    resid = np.array([r['ros'] - center(r) for r in near])
    ros = c + resid
    return Forecast(c, float(np.median(ros)), float(np.quantile(ros, .1)), float(np.quantile(ros, .9)),
                    float(np.mean(ros >= x['base'] + UP)), len(near), float(np.median(resid)))


def baseline(x: dict, pool: list[dict]) -> dict:
    """Baseline spread: residuals of pool rows in x's base bucket around x's center."""
    b = bucket(x['base'])
    resid = np.array([r['ros'] - center(r) for r in pool if bucket(r['base']) == b])
    c = center(x)
    if not len(resid):
        return {'center': c, 'p_up': float(c >= x['base'] + UP)}
    return {'center': c, 'p_up': float(np.mean(c + resid >= x['base'] + UP))}


# -- live read (display only) ----------------------------------------------------------------------

VERSION = 'upside-v1'
POOL_PATH = Path(__file__).with_name('upside_pool.json')


def load_pool(path: Path | None = None) -> dict:
    doc = json.loads(Path(path or POOL_PATH).read_text())
    return {**doc, 'first_season': {int(k): v for k, v in doc['first_season'].items()},
            'last_line': {int(k): tuple(v) for k, v in doc['last_line'].items()}}


def played(lines: list[dict], scoring: list[dict]) -> tuple[list[float], list[float]]:
    """FPTS and minutes of played games under league scoring, oldest first; lines missing a scored stat are skipped."""
    fpts, minutes = [], []
    for g in lines:
        if g['dnp'] or not g['minutes'] or any(i['stat_id'] not in g['stats'] for i in scoring):
            continue
        fpts.append(sum(g['stats'][i['stat_id']]*i['points'] for i in scoring))
        minutes.append(float(g['minutes']))
    return fpts, minutes


def chance_at_least(x: dict, pool: list[dict], level: float, k: int = K) -> float | None:
    """Analog share finishing the season at or above level (center plus each analog's residual)."""
    near = analogs(x, pool, k)
    if not near:
        return None
    c = center(x)
    return float(np.mean([c + r['ros'] - center(r) >= level for r in near]))


def build(db, now: datetime, doc: dict, replacement: float | None, vr: dict | None = None) -> dict:
    """Every saved player with a market price (value-read's rows, built here unless given) plus his analog band."""
    from . import fraud_watch, gap_board, value_read
    from .minutes_trend import box_lines
    vr = vr or value_read.build(db, now)
    if vr.get('status') != 'ok':
        return {'version': VERSION, 'status': vr.get('status'), 'reason': vr.get('reason'), 'rows': []}
    account = gap_board._account(db)
    season = account['season']
    scoring = [{'stat_id': int(i['stat_id']), 'points': i['points']}
               for i in fraud_watch.league_scoring(db, account['id'], season) or []]
    lines = box_lines(db, account['id'], season)
    pool = doc['pool']
    prior_ok = doc['last_season'] == season - 1
    rows = []
    for r in vr['rows']:
        pid = r['id']
        fpts, minutes = played(lines.get(pid, []), scoring)
        first = doc['first_season'].get(pid)
        year = season - first + 1 if first else 1
        x = features(fpts, minutes, year, doc['last_line'].get(pid) if prior_ok else None)
        row = {k: r[k] for k in ('id', 'name', 'owner', 'team_id', 'injury', 'market', 'ours')}
        row.update({'games': len(fpts), 'year': year, 'eligible': x is not None})
        f = forecast(x, pool) if x else None
        if f:
            row.update({'now': round(x['base'], 1), 'minutes': round(x['mpg'], 1), 'trend': round(x['trend'], 1),
                        'last_season': None if x['prior'] is None else round(x['prior'], 1),
                        'median': round(f.median, 1), 'p10': round(f.p10, 1), 'p90': round(f.p90, 1),
                        'p_up3': round(f.p_up, 2), 'analogs': f.n,
                        'p_replacement': None if replacement is None else
                        round(chance_at_least(x, pool, replacement), 2)})
        rows.append(row)
    # The market and the analogs sit on different levels; only a gap past the league-wide median gap is about the player.
    gaps = [r['market'] - r['median'] for r in rows if 'median' in r]
    par = float(np.median(gaps)) if gaps else 0.0
    for r in rows:
        if 'median' in r:
            r['edge'] = round(r['median'] - r['market'] + par, 1)
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'radar_as_of': vr.get('radar_as_of'),
            'par': par, 'replacement': replacement, 'pool_rows': len(pool), 'last_season': doc['last_season'],
            'rows': rows}


def _replacement(path) -> float | None:
    import sqlite3
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=5)
    try:
        if not src.execute("SELECT 1 FROM sqlite_master WHERE name='autopilot_hold_lists'").fetchone():
            return None
        row = src.execute('SELECT payload FROM autopilot_hold_lists ORDER BY seq DESC LIMIT 1').fetchone()
    finally:
        src.close()
    level = (json.loads(row[0]).get('replacement') or {}).get('level') if row else None
    return float(level) if isinstance(level, (int, float)) else None


def read_only_report(path=None) -> dict:
    import os
    from . import luck
    path = path or Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    replacement = _replacement(path)
    mem = luck.snapshot(path, keys=('radar', 'workbench', 'trades'))
    try:
        return build(mem, datetime.now(timezone.utc), load_pool(), replacement)
    finally:
        mem.close()


def _n(v, fmt='{:.1f}'):
    return fmt.format(v) if isinstance(v, (int, float)) else '—'


def text(result: dict, rows: list[dict]) -> str:
    if result.get('status') != 'ok':
        return f"upside: {result.get('status')} {result.get('reason') or ''}".strip()
    head = (f"Upside · {VERSION} · unproven, display only · radar {str(result.get('radar_as_of'))[:16]} · "
            f"{result['pool_rows']} analog seasons 2010-{result['last_season']}\n"
            f"rest-of-season FPTS/g: median [P10, P90] from 200 analogs (same career year); repl = chance of finishing "
            f">= replacement {_n(result.get('replacement'))}; up3 = chance of gaining 3+/g; edge = median − market "
            f"+ par {_n(result['par'], '{:+.1f}')} (the league's median gap); + means the market underrates him\n")
    table = [f"  {'player':22} {'owner':14} {'yr':>2} {'now':>5} {'min':>4} {'trend':>5} {'last':>5} "
             f"{'market':>6} {'median':>6} {'band':>13} {'repl':>4} {'up3':>4} {'edge':>5}"]
    for r in rows:
        if 'median' not in r:
            table.append(f"  {r['name'][:22]:22} {r['owner'][:14]:14} {r['year']:>2} — {r['games']} games, too few to "
                         f"rate (10+ games, 15+ min, 10+ FPTS)")
            continue
        thin = ' thin' if r['analogs'] < 50 else ''
        table.append(f"  {r['name'][:22]:22} {r['owner'][:14]:14} {r['year']:>2} {r['now']:5.1f} {r['minutes']:4.0f} "
                     f"{r['trend']:+5.1f} {_n(r['last_season']):>5} {r['market']:6.1f} {r['median']:6.1f} "
                     f"{'[' + _n(r['p10']) + ', ' + _n(r['p90']) + ']':>13} {_n(r['p_replacement'], '{:.0%}'):>4} "
                     f"{r['p_up3']:4.0%} {r['edge']:+5.1f}{thin}"
                     f"{' · ' + r['injury'] if r.get('injury') not in (None, 'ACTIVE') else ''}")
    return head + '\n'.join(table)
