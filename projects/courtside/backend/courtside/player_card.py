"""player-card-v1: one value and one verdict per player, with the other reads as reasons.

The value is autopilot's corrected per-game value (value-read's `ours`). Every other number (market price, shooting
luck, the upside-v1 band, career year on a losing NBA team) is a reason on the card, never a second answer. The
verdict comes from the written rules in `verdict`; every surface that names a player reads it (`courtside card`,
`courtside move-list`). Display only: no forecast, lineup, planner, autopilot or gate reads this module.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3

VERSION = 'player-card-v1'
LUCK = 1.5          # value-read's fair-price band, FPTS/g
SELL_GAP = 1.5      # market over our value past par, FPTS/g
DROP_CHANCE = 0.25  # upside-v1 chance of finishing at or above replacement
LOSING = 10         # bottom NBA teams by win percentage
RISER_YEARS = (1, 2)
FADER_YEARS = 7
CORE = 5            # our top players by value: they move only for a concrete sell reason of yours

VERDICTS = ('core', 'hold', 'stream', 'shop', 'drop candidate', 'buy', 'avoid', 'fair')


def verdict(card: dict) -> tuple[str, list[str]]:
    """(verdict, reasons) from one card. First matching rule wins; the order is the policy.

    The market is compared with the luck-free value (`gap` = over − luck), so a streak of shooting luck is never read
    as a mispricing. Ours, in order: drop candidate (under DROP_CHANCE of finishing above replacement, unless a young
    player on a losing NBA team); stream (an autopilot rotating spot, or a market price net of par under replacement,
    so no one trades for him: keep until a better add); core (our top CORE by value: a market premium only means a
    trade must return more); hold (cold shooting, a young riser, or a market below his luck-free value: we never sell
    low); shop (hot shooting, a market past his luck-free value, or a veteran on a losing team: listen to offers that
    return more); fair. Others: hot shooting is avoid; cold shooting, a cheap market or a young riser is buy; else
    fair. Guards never change the verdict; they are named so the decision stays a manual one.
    """
    luck, over, year = card.get('luck'), card.get('over'), card.get('year')
    losing, chance = card.get('losing_team'), card.get('p_replacement')
    gap = None if over is None else over - (luck or 0.)
    riser = bool(losing) and year in RISER_YEARS
    fader = bool(losing) and year is not None and year >= FADER_YEARS
    cold, hot = luck is not None and luck >= LUCK, luck is not None and luck <= -LUCK
    cheap, dear = gap is not None and gap <= -SELL_GAP, gap is not None and gap >= SELL_GAP
    replacement, market_net = card.get('replacement'), card.get('market_net')
    no_market = replacement is not None and market_net is not None and market_net < replacement
    reasons = []
    if card.get('guarded'):
        reasons.append('guarded: your call')
    if card.get('rotating'):
        reasons.append('autopilot stream slot')
    if cold:
        reasons.append(f'cold shooting: {luck:+.1f}/g hidden by luck')
    if hot:
        reasons.append(f'hot shooting: {-luck:.1f}/g of his value is luck')
    if dear and card.get('core'):
        reasons.append(f'market premium {gap:.1f}/g: a trade must return more')
    elif cheap or dear:
        reasons.append(f"market {'over' if dear else 'under'} his luck-free value by {abs(gap):.1f}/g")
    if no_market and card['owner'] == 'ours' and not card.get('core'):
        reasons.append(f'no trade market: priced {market_net:.1f}/g, under replacement {replacement:.1f}')
    if riser:
        reasons.append(f'year {year} on a losing NBA team: rises by March')
    if fader:
        reasons.append(f'year {year} on a losing NBA team: fades by March')
    if chance is not None:
        reasons.append(f'{chance:.0%} chance above replacement through the season')
    if card['owner'] == 'ours':
        if chance is not None and chance < DROP_CHANCE and not riser:
            return 'drop candidate', reasons
        if card.get('rotating') or (no_market and not card.get('core')):
            return 'stream', reasons
        if card.get('core'):
            return 'core', reasons
        if cold or riser or cheap:
            return 'hold', reasons
        if hot or dear or fader:
            return 'shop', reasons
        return 'fair', reasons
    if hot:
        return 'avoid', reasons
    if cold or cheap or riser:
        return 'buy', reasons
    return 'fair', reasons


def build(db, now: datetime, doc: dict, replacement: float | None, pro_team: dict[int, int],
          losing: set[int], guarded: set[int] = frozenset(), rotating: set[int] = frozenset()) -> dict:
    from . import upside, value_read
    vr = value_read.build(db, now)
    if vr.get('status') != 'ok':
        return {'version': VERSION, 'status': vr.get('status'), 'reason': vr.get('reason'), 'rows': []}
    up = {r['id']: r for r in upside.build(db, now, doc, replacement, vr=vr).get('rows') or []}
    par = vr.get('par') or 0.0
    ours = sorted((r for r in vr['rows'] if r['owner'] == 'ours'), key=lambda r: -r['ours'])
    core = {r['id'] for r in ours[:CORE]}
    rows = []
    for r in vr['rows']:
        u = up.get(r['id'], {})
        card = {'id': r['id'], 'name': r['name'], 'owner': r['owner'], 'team_id': r['team_id'],
                'injury': r.get('injury'), 'value': r['ours'], 'market': r['market'], 'over': r['over'],
                'luck': r.get('luck_part'), 'season': r.get('season'), 'last5': r.get('last'),
                'year': u.get('year'), 'nba_team': pro_team.get(r['id']),
                'losing_team': pro_team.get(r['id']) in losing if r['id'] in pro_team else None,
                'median': u.get('median'), 'p10': u.get('p10'), 'p90': u.get('p90'),
                'p_replacement': u.get('p_replacement'), 'guarded': r['id'] in guarded,
                'rotating': r['id'] in rotating, 'core': r['id'] in core, 'replacement': replacement,
                'market_net': round(r['market'] - par, 1)}
        card['verdict'], card['reasons'] = verdict(card)
        rows.append(card)
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'radar_as_of': vr.get('radar_as_of'),
            'par': vr.get('par'), 'replacement': replacement, 'losing_teams': sorted(losing), 'rows': rows}


def pro_teams(path, account) -> dict[int, int]:
    """Each player's newest NBA team from minutes-trend captures."""
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=5)
    try:
        if not src.execute("SELECT 1 FROM sqlite_master WHERE name='minutes_trend_forecasts'").fetchone():
            return {}
        rows = src.execute("SELECT player_id, json_extract(payload,'$.pro_team_id') FROM minutes_trend_forecasts "
                           "WHERE account_id=? AND season=? ORDER BY captured_at", (account['id'], account['season']))
        return {pid: int(team) for pid, team in rows if team}
    finally:
        src.close()


def rotating_players(path) -> set[int]:
    """Autopilot's rotating stream spots from the newest hold list."""
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=5)
    try:
        if not src.execute("SELECT 1 FROM sqlite_master WHERE name='autopilot_hold_lists'").fetchone():
            return set()
        row = src.execute('SELECT payload FROM autopilot_hold_lists ORDER BY seq DESC LIMIT 1').fetchone()
    finally:
        src.close()
    return set(((json.loads(row[0]).get('rotating') or {}).get('players') or []) if row else [])


def guarded_players(path) -> set[int]:
    """Guarded holds, protected players and hold pins from the saved policy and autopilot config."""
    from .roster_policy import POLICY, guarded_ids, protected_ids
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=5)
    try:
        rows = dict(src.execute("SELECT key, payload FROM preferences WHERE key IN ('policy', 'autopilot')"))
    finally:
        src.close()
    policy = json.loads(rows['policy']) if 'policy' in rows else POLICY
    pins = (json.loads(rows['autopilot']).get('pins') or {}).get('hold', []) if 'autopilot' in rows else []
    return guarded_ids(policy) | protected_ids(policy) | set(pins)


def losing_teams(path, first_day: str) -> set[int]:
    """Bottom LOSING NBA teams by win percentage from the NBA stats store's finished regular-season games."""
    if not Path(path).exists():
        return set()
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=5)
    try:
        games = src.execute('SELECT home_id, away_id, home_score, away_score FROM games WHERE season_type=2 '
                            'AND slate_date>=? AND home_score IS NOT NULL AND away_score IS NOT NULL '
                            'AND home_score != away_score', (first_day,)).fetchall()
    finally:
        src.close()
    record: dict[int, list[int]] = {}
    for home, away, hs, as_ in games:
        for team, won in ((int(home), hs > as_), (int(away), as_ > hs)):
            record.setdefault(team, [0, 0])[0 if won else 1] += 1
    ranked = sorted(record, key=lambda t: (record[t][0]/sum(record[t]), t))
    return set(ranked[:LOSING])


def read_only_report(path=None) -> dict:
    from . import gap_board, luck, upside
    data = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))
    path = path or data/'courtside.sqlite3'
    replacement = upside._replacement(path)
    mem = luck.snapshot(path, keys=('radar', 'workbench', 'trades'))
    try:
        account = gap_board._account(mem)
        teams = pro_teams(path, account) if account else {}
        first = f"{account['season'] - 1}-10-01" if account else '0000'
        return build(mem, datetime.now(timezone.utc), upside.load_pool(), replacement, teams,
                     losing_teams(data/'nba-stats'/'stats.sqlite3', first), guarded_players(path),
                     rotating_players(path))
    finally:
        mem.close()


def text(result: dict, rows: list[dict]) -> str:
    if result.get('status') != 'ok':
        return f"card: {result.get('status')} {result.get('reason') or ''}".strip()
    head = [f"Player card · {VERSION} · display only · radar {str(result.get('radar_as_of'))[:16]} · value = autopilot "
            f"corrected FPTS/g; replacement {result.get('replacement')}"]
    for r in rows:
        band = f"80% range {r['p10']}-{r['p90']}" if r.get('p10') is not None else ''
        head.append(f"  {r['name'][:22]:22} {r['owner'][:14]:14} {r['verdict'].upper():15} value {r['value']:5.1f}"
                    f"  {band}"
                    f"{' · ' + r['injury'] if r.get('injury') not in (None, 'ACTIVE') else ''}")
        if r['reasons']:
            head.append(f"  {'':22} {'':14} {'':15} {' · '.join(r['reasons'])}")
    return '\n'.join(head)


def verdicts(path=None) -> dict[int, str]:
    """{player id: verdict} for every carded player, for other surfaces to obey."""
    return {r['id']: r['verdict'] for r in read_only_report(path).get('rows') or []}
