"""luck-neutral-v1: how much of a player's fantasy output is shooting luck. Unproven, display only.

Owner, 2026-11-26 (edge hunt): "find edge that is not already within this model". Strategy bet 3 says
"Never rank on raw recent form", yet observed-v1.1, the value autopilot ranks on, is raw FPTS: halfway
between the last five and the season. Under this league's scoring a made two is worth 4 FPTS more than a
miss, a three 6, a free throw 2, so makes over expectation are the biggest noise term in a five-game mean.

The ledger keeps every attempt, rebound, assist, steal, block and turnover as played and replaces only the
makes with expected makes at the player's own long-run rate (two earlier seasons from luck_prior.json plus
this season, shrunk toward last season's league rate). It shows the luck in FPTS per game, the luck-neutral
last five and season, and observed-v1.1 recomputed on luck-neutral lines beside the shipped rule.

Evidence (docs/luck.md, research/luck): on 2020-2025 boxes 5% of last-five shooting luck carried into the
next two weeks against 29% of everything else; the luck-neutral value forecast better by 0.19 RMSE (below
the 0.25 bar) and its league-sim decision replay was unclear. So it prices nothing. No forecast, lineup,
planner, autopilot, gate, trade or publish path reads this module; `courtside luck` is its only surface.
"""
import json
import math
import random
from datetime import datetime, timedelta, timezone
from pathlib import Path

VERSION = 'luck-neutral-v1'
KINDS = ('two', 'three', 'ft')
PRIOR = {'two': 100.0, 'three': 300.0, 'ft': 30.0}   # Pseudo-attempts at last season's league rate.
PTS, FGM, FTM, FG3M = 0, 13, 15, 17                    # ESPN stat ids in the saved league scoring.
# observed-v1.1 as shipped (autopilot.py); tests/test_luck.py holds this copy to autopilot.apply_realized.
WINDOW_GAMES, WINDOW_MIN, WINDOW_DAYS = 5, 3, 15
COLD_GAMES, COLD_TRAILING, COLD_FLOOR, COLD_SHARE, COLD_PERSIST = 10, 5, 20.0, 0.8, 0.25
TAG = 1.5              # FPTS per game between the luck-neutral and shipped values that tags a row.
MIN_MEAN = 10.0        # Season FPTS per played game below this is not a row (the scored population).
THIN = 300             # Field-goal attempts behind the skill rates under this are marked thin.
SCORE_DAYS, MIN_SCORED = 14, 3
ORIGIN_HOUR = 17       # Scorecard origins: Mondays 17:00 UTC.
REGISTERED = '2026-11-26'
JUDGE = '2027-01-25'
BAR, MIN_TAGGED, MIN_PLAYERS = 0.25, 150, 60
HISTORY = ('2020-25 boxes: 5% of last-five shooting luck carried into the next two weeks, 29% of everything else. '
           'Forecast gain 0.19 RMSE (bar 0.25, fail); sim replay +115 ± 170 pts/season (unclear).')


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def packaged():
    """The packaged skill history, {season, league, players}; read once per call site."""
    return json.loads((Path(__file__).with_name('luck_prior.json')).read_text())


# -- the rule (pure) -------------------------------------------------------------------------------

def swings(scoring):
    """FPTS a make adds over a miss per shot kind (the attempt is charged either way)."""
    w = {int(i['stat_id']): i['points'] for i in scoring}
    return {'two': 2 * w.get(PTS, 0) + w.get(FGM, 0), 'three': 3 * w.get(PTS, 0) + w.get(FGM, 0) + w.get(FG3M, 0),
            'ft': w.get(PTS, 0) + w.get(FTM, 0)}


def shots(game):
    """(2PM, 2PA, 3PM, 3PA, FTM, FTA) from a saved box line, or None when a count is missing."""
    stats = game.get('stats') or {}
    made = [stats.get(FGM), stats.get(FG3M), stats.get(FTM)]
    tried = [game.get('fga'), game.get('three_pa'), game.get('fta')]
    if any(type(v) not in (int, float) or not math.isfinite(v) for v in made + tried):
        return None
    return (made[0] - made[1], tried[0] - tried[1], made[1], tried[1], made[2], tried[2])


def played(lines, now, scoring):
    """[(tip, FPTS, shots)] for played, readable games known by `now`, oldest first."""
    from .minutes_trend import points
    out = []
    for g in lines or ():
        if g['dnp'] or not g['minutes'] or g['minutes'] <= 0 or not g['tip'] < now or g['observed'] > now:
            continue
        fp, line = points(g['stats'], scoring), shots(g)
        if fp is not None and line is not None:
            out.append((g['tip'], fp, line))
    return sorted(out, key=lambda g: g[0])


def skill(totals, league):
    """{kind: rate}: makes and attempts shrunk toward the league rate at PRIOR pseudo-attempts."""
    return {kind: (totals[2 * k] + PRIOR[kind] * league[kind]) / (totals[2 * k + 1] + PRIOR[kind])
            for k, kind in enumerate(KINDS)}


def luck(line, rates, swing):
    """{kind: FPTS} from makes over expectation on one box line."""
    return {kind: swing[kind] * (line[2 * k] - rates[kind] * line[2 * k + 1]) for k, kind in enumerate(KINDS)}


def window(tips, now):
    """Indexes of observed-v1's window: the last WINDOW_GAMES played games tipping in the WINDOW_DAYS before now."""
    return [i for i, tip in enumerate(tips) if tip >= now - timedelta(days=WINDOW_DAYS)][-WINDOW_GAMES:]


def observed(values, recent):
    """observed-v1.1 per played game on any per-game values; `recent` indexes the window. Returns
    (value, cold): cold says the cold-slump rule priced it. None under 3 games."""
    if len(recent) < WINDOW_MIN:
        return None
    n, total, last = len(values), sum(values), sum(values[i] for i in recent)
    trailing_games = n - len(recent)
    if n >= COLD_GAMES and trailing_games >= COLD_TRAILING:
        trailing, now = (total - last) / trailing_games, last / len(recent)
        if trailing >= COLD_FLOOR and now <= COLD_SHARE * trailing:
            return max(0.0, trailing - COLD_PERSIST * (trailing - now)), True
    return max(0.0, (last / len(recent) + total / n) / 2), False


def read(games, history, league, swing, now):
    """One player's ledger from `played` games, or None under observed-v1's 3-game window."""
    recent = window([g[0] for g in games], now)
    raw = [g[1] for g in games]
    got = observed(raw, recent)
    if got is None:
        return None
    shipped, cold = got
    totals = [float(v) for v in history or [0] * 6]
    for _, _, line in games:
        totals = [a + b for a, b in zip(totals, line)]
    rates = skill(totals, league)
    parts = [luck(line, rates, swing) for _, _, line in games]
    lucky = [sum(p.values()) for p in parts]
    neutral, neutral_cold = observed([fp - x for fp, x in zip(raw, lucky)], recent)
    n, k = len(games), len(recent)
    shift = neutral - shipped
    # The cold-slump test can apply on one basis and not the other; that shift is the threshold, not luck.
    flip = cold != neutral_cold
    return {'games': n, 'season': round(sum(raw) / n, 2), 'season_luck': round(sum(lucky) / n, 2),
            'window_games': k, 'last': round(sum(raw[i] for i in recent) / k, 2),
            'last_luck': round(sum(lucky[i] for i in recent) / k, 2),
            'last_parts': {kind: round(sum(parts[i][kind] for i in recent) / k, 2) for kind in KINDS},
            'observed': round(shipped, 2), 'neutral': round(neutral, 2), 'shift': round(shift, 2),
            'cold': cold, 'flip': flip,
            'read': 'flip' if flip else 'lucky' if shift <= -TAG else 'unlucky' if shift >= TAG else 'level',
            'rates': {kind: round(v, 3) for kind, v in rates.items()},
            'thin': totals[1] + totals[3] < THIN}


# -- the board ---------------------------------------------------------------------------------------

def _context(db):
    from . import fraud_watch, gap_board, minutes_trend
    account = gap_board._account(db)
    if not account:
        return None, {'version': VERSION, 'status': 'unavailable', 'reason': 'no single account'}
    scoring = fraud_watch.league_scoring(db, account['id'], account['season'])
    if not scoring:
        return None, {'version': VERSION, 'status': 'unavailable', 'reason': 'league scoring not saved yet'}
    prior = packaged()
    return {'account': account, 'scoring': scoring, 'swing': swings(scoring), 'prior': prior,
            'lines': minutes_trend.box_lines(db, account['id'], account['season'])}, None


def build(db, now, names=None):
    """Every saved player's ledger: rostered players and the Radar pool. `names` filters by substring."""
    from . import gap_board
    ctx, problem = _context(db)
    if problem:
        return problem
    account, prior = ctx['account'], ctx['prior']
    radar = gap_board._preference(db, f"radar:{account['id']}:{account['season']}")
    bench = gap_board._preference(db, f"workbench:{account['id']}:{account['season']}")
    rows = []
    for pid, who in gap_board.players(radar, bench).items():
        got = read(played(ctx['lines'].get(pid), now, ctx['scoring']), prior['players'].get(str(pid)),
                   prior['league'], ctx['swing'], now)
        if got and got['season'] >= MIN_MEAN:
            rows.append({'id': pid, 'name': who['name'], 'owner': who['owner'], 'team_id': who['team_id'], **got})
    pool = [r for r in rows if r['team_id'] == 0]
    for key in ('observed', 'neutral'):
        for rank, r in enumerate(sorted(pool, key=lambda r: (-r[key], r['id'])), 1):
            r[f'pool_rank_{key}'] = rank
    if names:
        wanted = [n.lower() for n in names]
        rows = [r for r in rows if any(n in r['name'].lower() for n in wanted)]
    rows.sort(key=lambda r: (-abs(r['shift']), r['id']))
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'tag': TAG, 'swing': ctx['swing'],
            'radar_as_of': (radar or {}).get('as_of'), 'workbench_as_of': (bench or {}).get('captured_at'),
            'prior_season': prior['season'], 'history': HISTORY, 'named': bool(names), 'rows': rows}


# -- prospective scorecard (research/luck/protocol-prospective.json) ---------------------------------

def _rmse(errors):
    return math.sqrt(sum(e * e for e in errors) / len(errors))


def _gain(rows, draws=999, seed=1126):
    """RMSE(observed) - RMSE(neutral) with a player-cluster bootstrap 95% interval."""
    if not rows:
        return None
    def gain(sample):
        return _rmse([r['observed'] - r['actual'] for r in sample]) - _rmse([r['neutral'] - r['actual'] for r in sample])
    by_player = {}
    for r in rows:
        by_player.setdefault(r['id'], []).append(r)
    players, rng, boots = sorted(by_player), random.Random(seed), []
    for _ in range(draws if len(players) > 1 else 0):
        boots.append(gain([r for p in rng.choices(players, k=len(players)) for r in by_player[p]]))
    boots.sort()
    return {'n': len(rows), 'players': len(players), 'gain': round(gain(rows), 3),
            'low': round(boots[int(.025 * len(boots))], 3) if boots else None,
            'high': round(boots[int(.975 * len(boots)) - 1], 3) if boots else None,
            'observed_rmse': round(_rmse([r['observed'] - r['actual'] for r in rows]), 3),
            'neutral_rmse': round(_rmse([r['neutral'] - r['actual'] for r in rows]), 3)}


def _bias(rows):
    return round(sum(r['observed'] - r['actual'] for r in rows) / len(rows), 2) if rows else None


def origins(first_tip, now):
    """Mondays 17:00 UTC from the first box line to the last origin whose 14-day window has settled a day."""
    day = first_tip.astimezone(timezone.utc).replace(hour=ORIGIN_HOUR, minute=0, second=0, microsecond=0)
    day += timedelta(days=(7 - day.weekday()) % 7)
    if day < first_tip:
        day += timedelta(days=7)
    out = []
    while day + timedelta(days=SCORE_DAYS + 1) <= now:
        out.append(day)
        day += timedelta(days=7)
    return out


def scorecard(db, now):
    ctx, problem = _context(db)
    if problem:
        return problem
    prior, scoring = ctx['prior'], ctx['scoring']
    games = {pid: played(lines, now, scoring) for pid, lines in ctx['lines'].items()}
    games = {pid: g for pid, g in games.items() if g}
    result = {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'judge': JUDGE, 'registered': REGISTERED,
              'bar': {'tagged_gain': BAR, 'tagged_rows': MIN_TAGGED, 'players': MIN_PLAYERS}, 'groups': {}}
    if not games:
        return {**result, 'verdict': 'pending'}
    rows = {'retrospective': [], 'prospective': []}
    seen = {'retrospective': [], 'prospective': []}
    for origin in origins(min(g[0][0] for g in games.values()), now):
        group = 'prospective' if origin.date().isoformat() >= REGISTERED else 'retrospective'
        seen[group].append(origin.date().isoformat())
        end = origin + timedelta(days=SCORE_DAYS)
        for pid, all_games in games.items():
            # As of the origin: only lines observed by then (played() keeps observed <= its `now`).
            before = played(ctx['lines'][pid], origin, scoring)
            got = read(before, prior['players'].get(str(pid)), prior['league'], ctx['swing'], origin) if before else None
            after = [fp for tip, fp, _ in all_games if origin < tip <= end]
            if got and got['season'] >= MIN_MEAN and len(after) >= MIN_SCORED:
                rows[group].append({'id': pid, 'origin': origin.date().isoformat(), 'observed': got['observed'],
                                    'neutral': got['neutral'], 'shift': got['shift'], 'read': got['read'],
                                    'actual': sum(after) / len(after)})
    for group, found in rows.items():
        lucky, unlucky = ([r for r in found if r['read'] == name] for name in ('lucky', 'unlucky'))
        result['groups'][group] = {
            'origins': seen[group], 'all': _gain(found), 'tagged': _gain(lucky + unlucky),
            'flips': sum(r['read'] == 'flip' for r in found),
            'lucky': {'n': len(lucky), 'observed_bias': _bias(lucky)},
            'unlucky': {'n': len(unlucky), 'observed_bias': _bias(unlucky)}}
    tagged = result['groups']['prospective']['tagged']
    ready = bool(tagged and tagged['n'] >= MIN_TAGGED and tagged['players'] >= MIN_PLAYERS
                 and now.date().isoformat() >= JUDGE)
    result['verdict'] = ('pending' if not ready else
                         'pass' if tagged['gain'] >= BAR and tagged['low'] is not None and tagged['low'] > 0 else 'fail')
    return result


# -- text --------------------------------------------------------------------------------------------

SECTIONS = (('Free agents the raw number oversells (hot shooting)', lambda r: r['team_id'] == 0 and r['read'] == 'lucky'),
            ('Free agents the raw number undersells (cold shooting)', lambda r: r['team_id'] == 0 and r['read'] == 'unlucky'),
            ('Ours running lucky (the market sees the raw number)', lambda r: r['owner'] == 'ours' and r['read'] == 'lucky'),
            ('Ours running unlucky (do not sell low)', lambda r: r['owner'] == 'ours' and r['read'] == 'unlucky'),
            ('Rivals running unlucky', lambda r: r['team_id'] != 0 and r['owner'] != 'ours' and r['read'] == 'unlucky'),
            ('Rivals running lucky (do not pay for it)', lambda r: r['team_id'] != 0 and r['owner'] != 'ours' and r['read'] == 'lucky'),
            ('Cold rule flips (the cold-slump test applies on one basis only: the shift is the threshold, not luck)',
             lambda r: r['read'] == 'flip' and abs(r['shift']) >= TAG))


def bar(value, scale=1.0, cap=8):
    """A signed text bar: one block per `scale` FPTS."""
    return ('+' if value >= 0 else '−') + '█' * min(cap, round(abs(value) / scale))


def _row(r):
    p = r['last_parts']
    rank = (f" · pool #{r['pool_rank_observed']} → #{r['pool_rank_neutral']}"
            if 'pool_rank_observed' in r else '' if r['owner'] == 'ours' else f" · {r['owner'][:18]}")
    return (f"  {r['shift']:+5.1f}  {r['name'][:22]:22} last {r['window_games']} {r['last']:4.1f} = {r['last'] - r['last_luck']:4.1f} "
            f"{bar(r['last_luck']):9} luck {r['last_luck']:+5.1f} (2s {p['two']:+.1f} 3s {p['three']:+.1f} FT {p['ft']:+.1f})"
            f" · season {r['season']:4.1f}, luck {r['season_luck']:+.1f} · value {r['observed']:4.1f} → {r['neutral']:4.1f}"
            f"{rank}{' · thin history' if r['thin'] else ''}{' · cold rule flips' if r['flip'] else ''}")


def text(result, per=8):
    if result.get('status') != 'ok':
        return f"luck ledger: {result.get('status')} {result.get('reason') or ''}".strip()
    s = result['swing']
    lines = [f"Luck ledger · {VERSION} · unproven, display only · radar {str(result.get('radar_as_of'))[:16]}",
             f"Shooting luck = FPTS from makes over the player's own long-run rates (a made two {s['two']:+g}, three "
             f"{s['three']:+g}, free throw {s['ft']:+g} over a miss). Volume, rebounds, assists and stocks stay as played.",
             f"value = observed-v1.1 on box lines → the same rule on luck-neutral lines; rows at ±{result['tag']} or more.",
             result['history']]
    if result.get('named'):
        return '\n'.join(lines + [''] + ([_row(r) for r in result['rows']] or ['  no saved player with 3 games in 15 days matches']))
    for title, keep in SECTIONS:
        rows = [r for r in result['rows'] if keep(r)][:4 if title.startswith('Cold rule') else per]
        if rows:
            lines += [f'\n{title}'] + [_row(r) for r in rows]
    return '\n'.join(lines)


def score_text(card):
    if card.get('status') != 'ok':
        return f"luck ledger scorecard: {card.get('status')} {card.get('reason') or ''}".strip()
    lines = [f"Luck ledger scorecard · {VERSION} · registered {card['registered']}, judge {card['judge']} · {card['verdict']}",
             f"Bar: tagged rows (shift ±{TAG}+) gain ≥ {BAR} RMSE with the lower bound above 0, "
             f"{MIN_TAGGED}+ rows from {MIN_PLAYERS}+ players. Next-14-day FPTS per played game."]
    for group, cell in card['groups'].items():
        note = ' (before registration: an implementation read, not the verdict)' if group == 'retrospective' else ''
        lines.append(f"\n{group}{note}: origins {', '.join(cell['origins']) or 'none settled yet'}")
        for name in ('tagged', 'all'):
            g = cell[name]
            if g:
                lines.append(f"  {name:6} n {g['n']:4} ({g['players']} players)  RMSE {g['observed_rmse']:.2f} → "
                             f"{g['neutral_rmse']:.2f}  gain {g['gain']:+.3f} [{g['low']}, {g['high']}]")
        if cell['flips']:
            lines.append(f"  {cell['flips']} cold-rule flips left out of the tags")
        for name in ('lucky', 'unlucky'):
            if cell[name]['n']:
                lines.append(f"  {name:7} n {cell[name]['n']:4}  observed-v1.1 minus actual {cell[name]['observed_bias']:+.2f}")
    return '\n'.join(lines)


# -- read-only CLI -----------------------------------------------------------------------------------

def snapshot(path, *, timeout=5, keys=('radar', 'workbench')):
    """An in-memory copy of what this module reads, one short query per table; the store is never held open."""
    import sqlite3
    from . import gap_board
    mem = sqlite3.connect(':memory:')
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=timeout)
    try:
        def copy(table, sql, args=()):
            ddl = src.execute('SELECT sql FROM sqlite_master WHERE name=?', (table,)).fetchone()
            if not ddl:
                return
            rows = src.execute(sql, args).fetchall()
            mem.execute(ddl[0])
            if rows:
                mem.executemany(f"INSERT INTO {table} VALUES({','.join('?' * len(rows[0]))})", rows)
        copy('accounts', 'SELECT * FROM accounts')
        copy('breakout_games', 'SELECT * FROM breakout_games')
        copy('breakout_forecasts', 'SELECT * FROM breakout_forecasts ORDER BY tipoff DESC LIMIT 1')
        account = gap_board._account(mem)
        if account:
            wanted = [f"{k}:{account['id']}:{account['season']}" for k in keys]
            copy('preferences', f"SELECT * FROM preferences WHERE key IN ({','.join('?' * len(wanted))})", wanted)
    finally:
        src.close()
    return mem


def read_only_report(names=None, score=False, path=None):
    import os
    path = path or Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    mem = snapshot(path)
    try:
        now = datetime.now(timezone.utc)
        return scorecard(mem, now) if score else build(mem, now, names)
    finally:
        mem.close()
