"""march-v1.1 (owner 2026-11-13): a light price on each player's fantasy-playoff schedule, Mar 1-28.

march-v1, owner 2026-11-12: "I want us to start pricing very lightly the schedule for March. Keeping in
mind health probabilities and schedule of course and back to backs and whatnot." Reuses saved pieces only,
no new fit and no network: the cached NBA schedule, games-missed-v2.1's relative durability (the
keep-cost-v2 factor), rest-risk-v2's saved second-night sit probabilities and a packaged count table
(march_tiers.json, built offline by scripts/march_tier_table.py from playoff-path-study-v1's data).

v1.1, owner 2026-11-13 ("weight the march thing closer as the march arrives", "likelihood of getting to
playoffs would that affect how often people play?", "ok let's make sure to iron that out in 1.1"):
- the weight ramps from WEIGHT_START today to WEIGHT_DEADLINE at the trade deadline (`ramp`);
- keep cost scales the term by P(still rostered in March) (`roster_chance`);
- keep cost counts only March days after its own horizon (`keep_term`), so nothing is counted twice;
- the lottery-star ×0.67 becomes a tier mix: Σ_tier P(tier on Feb 19 | conference rank now) × that tier's
  and role's FPTS per team game ratio, per round (Mar 1-14 early, Mar 15-28 late).

Expected March points = Σ over the team's Mar 1-28 games of value × durability × b2b × tier mix. The edge is
that minus a league-average March for the same per-game value (mean team games, prior b2b discount,
durability 1, the league-wide round ratio). Unproven, owner-chosen app rule; `courtside autopilot --march
off` removes it everywhere.
"""
from datetime import date, timedelta
import json
import math
from pathlib import Path
import sqlite3
from zoneinfo import ZoneInfo

VERSION = 'march-v1.1'
# Owner-chosen ramp (2026-11-13), unproven app rule: share of the March edge priced, linear by date.
WEIGHT_START, WEIGHT_DEADLINE = 0.05, 0.25
RAMP_START = (11, 13)   # season - 1: the day v1.1 shipped.
DEADLINE = (2, 19)      # the trade deadline; the weight holds at WEIGHT_DEADLINE after it.
# Soft holds: P(still rostered in March) = value above replacement / ROSTER_SPAN, clamped to [0, 1]. A
# player at the streaming bar is a stream; 10 FPTS/g above it is a starter-level hold (app rule).
ROSTER_SPAN = 10.0
WEEKS = (('Mar 1-7', 1, 7), ('Mar 8-14', 8, 14), ('Mar 15-21', 15, 21), ('Mar 22-28', 22, 28))
ROUNDS = (('early', 1, 14), ('late', 15, 28))   # the fantasy playoff rounds
TIERS = ('top', 'mid', 'bubble', 'lottery')
STAR_RANK = 30      # The study's star: top 30 in FPTS per game.
STAR_MIN_GAMES = 5
# The study's starter: starts at least half his games and averages 24+ minutes; everyone else is bench.
STARTER_SHARE, STARTER_MPG = 0.5, 24.0
# b2b-study-v1 (2026-11-06): 15.0% sat second nights vs 8.3% other games, used only without a saved run.
B2B_PRIOR = round((1 - .150) / (1 - .083), 3)
# ESPN team ids in the Eastern Conference (scripts/playoff_path_study.py).
EAST = frozenset({1, 2, 4, 5, 8, 11, 14, 15, 17, 18, 19, 20, 27, 28, 30})


def ramp(today, season):
    """WEIGHT_START on RAMP_START, linear to WEIGHT_DEADLINE on the trade deadline, held after."""
    start, end = date(season - 1, *RAMP_START), date(season, *DEADLINE)
    t = min(1.0, max(0.0, (date.fromisoformat(today) - start).days / (end - start).days))
    return round(WEIGHT_START + (WEIGHT_DEADLINE - WEIGHT_START) * t, 4)


def round_of(day):
    return 'early' if int(day[8:]) <= 14 else 'late'


def tiers_table():
    return json.loads(Path(__file__).with_name('march_tiers.json').read_text())


def window(season):
    return [date(season, 3, d).isoformat() for d in range(1, 29)]


def _second(days, day, team):
    previous = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
    return team in days.get(previous, [])


def rest_ratios(db):
    """Per player (1 - P(sit 2nd night)) / (1 - P(sit other night)) from the latest saved rest-risk-v2
    run; the run's mean ratio is the prior for everyone else. No run: the b2b-study-v1 constant."""
    has = db.execute("SELECT 1 FROM sqlite_master WHERE name='rest_risk_runs'").fetchone()
    row = db.execute('SELECT computed_at,payload FROM rest_risk_runs ORDER BY seq DESC LIMIT 1').fetchone() if has else None
    ratios = {}
    for r in (json.loads(row[1]).get('players') or []) if row else []:
        p, base = r.get('p_sit'), r.get('baseline_p_sit')
        if r.get('night') != 'second' or not all(type(v) in (int, float) and 0 <= v < 1 for v in (p, base)):
            continue
        ratios.setdefault(r['id'], []).append(min(1.0, (1 - p) / (1 - base)))
    players = {pid: sum(v) / len(v) for pid, v in ratios.items()}
    if not players:
        return {'source': 'b2b-study-v1 prior', 'as_of': None, 'prior': B2B_PRIOR, 'players': {}}
    return {'source': 'rest-risk-v2 saved run', 'as_of': row[0],
            'prior': round(sum(players.values()) / len(players), 4), 'players': players}


def standings(stats_path, first, today):
    """Conference rank by win share over settled regular-season games before today (study rule)."""
    if not Path(stats_path).exists():
        return {}
    with sqlite3.connect(f'{Path(stats_path).resolve().as_uri()}?mode=ro', uri=True) as stats:
        rows = stats.execute('SELECT home_id,away_id,home_score,away_score FROM games WHERE season_type=2 '
                             'AND slate_date>=? AND slate_date<? AND home_score IS NOT NULL AND away_score IS NOT NULL',
                             (first, today)).fetchall()
    wins, games = {}, {}
    for home, away, hs, as_ in rows:
        for team, won in ((int(home), hs > as_), (int(away), as_ > hs)):
            games[team] = games.get(team, 0) + 1
            wins[team] = wins.get(team, 0) + won
    ranks = {}
    for east in (True, False):
        teams = sorted((t for t in games if (t in EAST) == east), key=lambda t: (-wins[t] / games[t], t))
        ranks.update({t: k + 1 for k, t in enumerate(teams)})
    return ranks


def tier_odds(ranks, today, table=None):
    """Team -> P(tier on Feb 19) from the latest checkpoint table at or before today."""
    table = table or tiers_table()
    day = date.fromisoformat(today)
    season_order = lambda md: (int(md[:2]) < 7, md)  # Nov, Dec, then Jan, Feb.
    chosen = sorted((md for md in table['checkpoints'] if season_order(md) <= (day.month < 7, day.strftime('%m-%d'))),
                    key=season_order)
    if not chosen or not ranks:
        return {}, None
    rows = {r['rank']: r['p'] for r in table['checkpoints'][chosen[-1]]}
    return {team: rows.get(rank) for team, rank in ranks.items()}, chosen[-1]


def rank_values(store, account_id, season, values):
    """Season per-game values league-wide for the star rank: the corrected values passed in (keep cost's
    basis) where present, else each saved workbench entry's ESPN season projection, put on the same scale
    by the median corrected/ESPN ratio over players that have both."""
    from .forecast_model import season_mean
    saved = store.get_preference(f'workbench:{account_id}:{season}', {}) or {}
    espn = {}
    for e in saved.get('_entries') or []:
        p = (e.get('playerPoolEntry') or {}).get('player') or {}
        m = season_mean(p, season)
        if p.get('id') is not None and m:
            espn[p['id']] = m
    known = {pid: v for pid, v in values.items() if type(v) in (int, float) and math.isfinite(v)}
    ratios = sorted(known[pid] / espn[pid] for pid in known if pid in espn)
    scale = ratios[len(ratios) // 2] if ratios else 1.0
    return {**{pid: m * scale for pid, m in espn.items()}, **known}


def roles(db, account_id, season, scoring, values=None):
    """Player -> star | starter | bench.

    Star (owner follow-up 2026-11-13): top STAR_RANK league-wide by season per-game value (`rank_values`),
    the study's top-30-FPTS/g intent on a stable basis; a dozen realized games misranked Durant. Without
    STAR_RANK values, march-v1's star: top STAR_RANK by FPTS per played game in saved box lines.
    Others need STAR_MIN_GAMES saved box lines. Starter: started at least STARTER_SHARE
    of the lines carrying ESPN's starter flag (older saved lines lack it; minutes alone decide when none
    carry it) and averages STARTER_MPG minutes, the study's rule. Everyone else is bench (the study drops
    players under 12 minutes; they are bench here). None without STAR_RANK rankable players."""
    by_value = sorted(((v, pid) for pid, v in (values or {}).items()), reverse=True)
    value_stars = {pid for _, pid in by_value[:STAR_RANK]} if len(by_value) >= STAR_RANK else None
    has_lines = scoring and db.execute("SELECT 1 FROM sqlite_master WHERE name='breakout_games'").fetchone()
    if not has_lines:
        return {pid: 'star' for pid in value_stars} if value_stars is not None else None
    totals = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account_id, season)):
        g = json.loads(raw)
        stats = g.get('stats') or {}
        if g.get('unreadable') or g.get('dnp') or not g.get('minutes') or any(str(i['stat_id']) not in stats for i in scoring):
            continue
        t = totals.setdefault(pid, [0, 0.0, 0, 0, 0.0])
        t[0] += 1
        t[1] += sum(stats[str(i['stat_id'])] * i['points'] for i in scoring)
        if g.get('starter') is not None:   # older saved lines lack the flag: share over flagged lines only
            t[2] += 1
            t[3] += bool(g['starter'])
        t[4] += g['minutes']
    ranked = sorted(((t[1] / t[0], pid) for pid, t in totals.items() if t[0] >= STAR_MIN_GAMES), reverse=True)
    if value_stars is None and len(ranked) < STAR_RANK:
        return None
    stars = value_stars if value_stars is not None else {pid for _, pid in ranked[:STAR_RANK]}
    def starter(n, _, flagged, started, minutes):
        return minutes / n >= STARTER_MPG and (not flagged or started / flagged >= STARTER_SHARE)
    out = {pid: 'star' if pid in stars else 'starter' if starter(*totals[pid]) else 'bench' for _, pid in ranked}
    return {**out, **{pid: 'star' for pid in stars}}


def context(db, account_id, season, days, now, *, stats_path=None, scoring=None, values=None):
    """Everything per-player pricing needs, read once. Missing inputs are named, never invented."""
    march = window(season)
    covered = all(d in days for d in march)
    rest = rest_ratios(db)
    today = now.astimezone(ZoneInfo('America/Los_Angeles')).date().isoformat()
    first = min(days) if days else today
    ranks = standings(stats_path, first, today) if stats_path else {}
    table = tiers_table()
    tiers, checkpoint = tier_odds(ranks, today, table)
    teams = sorted({t for d in days.values() for t in d}) if days else []
    league_ratio = {r: table['league'][r]['ratio'] for r, _, _ in ROUNDS}
    def weight_of(team, d, ratio):
        return (ratio if _second(days, d, team) else 1.0) if team in days.get(d, []) else 0.0
    league_daily = ({d: league_ratio[round_of(d)] * sum(weight_of(t, d, rest['prior']) for t in teams) / len(teams)
                     for d in march} if covered and teams else None)
    return {'version': VERSION, 'season': season, 'days': days, 'covered': covered, 'rest': rest,
            'weight': ramp(today, season), 'tiers': tiers, 'checkpoint': checkpoint, 'table': table,
            'roles': roles(db, account_id, season, scoring, values), 'league_ratio': league_ratio,
            'league_daily': league_daily, 'league_games': sum(league_daily.values()) if league_daily else None,
            'today': today, 'status': 'ok' if covered and teams else 'unknown: March schedule not cached'}


def tier_mix(ctx, pid, team):
    """Per round, Σ_tier P(tier) × ratio[tier][role]; unknown rank or role is the league ratio (neutral)."""
    role = (ctx['roles'] or {}).get(pid)
    p = (ctx['tiers'] or {}).get(team)
    if role is None or p is None:
        return dict(ctx['league_ratio']), role, p, 'unknown: ' + ('role' if role is None else 'standings')
    ratios = ctx['table']['ratios']
    return {r: sum(p[t] * ratios[r][t][role]['ratio'] for t in TIERS) for r, _, _ in ROUNDS}, role, p, 'ok'


def player(ctx, card, value, durability=None):
    """One player's March: games by week, factors, expected points, edge, daily edge and the weighted term.

    `term` is the full-window term at roster chance 1; keep cards scale it (`with_chance`) and keep cost
    cuts it at its horizon (`keep_term`)."""
    team = card.get('team')
    out = {'version': VERSION, 'weight': ctx['weight']}
    if ctx['status'] != 'ok' or not team:
        return {**out, 'status': ctx['status'] if ctx['status'] != 'ok' else 'unknown: no NBA team', 'term': 0.0}
    days = ctx['days']
    games = [d for d in window(ctx['season']) if team in days.get(d, [])]
    seconds = [d for d in games if _second(days, d, team)]
    weeks = [sum(lo <= int(d[8:]) <= hi for d in games) for _, lo, hi in WEEKS]
    pid = card['id']
    b2b = ctx['rest']['players'].get(pid)
    b2b_source = 'own' if b2b is not None else 'prior'
    b2b = ctx['rest']['prior'] if b2b is None else b2b
    dur = (durability or {}).get('factor', 1.0) if durability else 1.0
    dur_status = (durability or {}).get('status', 'unknown') if durability else 'unknown'
    mix, role, p_tier, mix_status = tier_mix(ctx, pid, team)
    mine = {d: (b2b if d in seconds else 1.0) * dur * mix[round_of(d)] for d in games}
    effective = sum(mine.values())
    base = {**out, 'status': 'ok', 'games': len(games), 'weeks': weeks, 'second_nights': len(seconds),
            'effective_games': round(effective, 2), 'league_games': round(ctx['league_games'], 2),
            'factors': {'durability': round(dur, 3), 'durability_status': dur_status,
                        'b2b': round(b2b, 3), 'b2b_source': b2b_source,
                        'mix': {r: round(v, 3) for r, v in mix.items()}, 'mix_status': mix_status, 'role': role,
                        'p_tier': p_tier, 'tier_checkpoint': ctx['checkpoint']}}
    if type(value) not in (int, float) or not math.isfinite(value):
        return {**base, 'status': 'unknown: no per-game value', 'expected': None, 'edge': None, 'term': 0.0}
    daily = {d: round(value * (mine.get(d, 0.0) - league), 3) for d, league in ctx['league_daily'].items()}
    edge = value * (effective - ctx['league_games'])
    return {**base, 'value': value, 'expected': round(value * effective, 1), 'edge': round(edge, 1),
            'daily_edge': daily, 'term': round(ctx['weight'] * edge, 2)}


def roster_chance(card, value, replacement):
    """P(still rostered in March), an app rule: 1 for absolute protections (guarded hold, owner pin and the
    rest of never_drop), 0 for a rotating spot or a rostered non-hold (a stream), else value above
    replacement over ROSTER_SPAN, clamped. Unknown value or replacement: 1, as march-v1 priced."""
    if card.get('never_drop'):
        return 1.0, 'core'
    if card.get('rotating'):
        return 0.0, 'rotating spot'
    if (card.get('hold_list') or {}).get('hold') is False:
        return 0.0, 'stream'
    if type(value) not in (int, float) or type(replacement) not in (int, float):
        return 1.0, 'unknown'
    return round(min(1.0, max(0.0, (value - replacement) / ROSTER_SPAN)), 3), 'value above replacement'


def with_chance(info, chance, reason):
    return {**info, 'roster_chance': chance, 'roster_reason': reason, 'term': round((info.get('term') or 0.0) * chance, 2)}


def keep_term(info, after):
    """Keep cost's term: only March days after its own horizon (`after`, ISO) count, so the days keep cost
    already prices are never counted twice; zero once the horizon covers Mar 28."""
    if 'daily_edge' not in info:
        return info.get('term') or 0.0
    edge = sum(e for d, e in info['daily_edge'].items() if d > after)
    return round(info['weight'] * info.get('roster_chance', 1.0) * edge, 2)


def per_game(ctx, info, team):
    """Trade check: the weighted edge spread over the team's games from today through Mar 28 (/g). Trade
    pieces carry roster chance 1: the check compares holding each piece."""
    if info.get('status') != 'ok' or info.get('edge') is None:
        return None
    end = window(ctx['season'])[-1]
    left = sum(team in teams for d, teams in ctx['days'].items() if ctx['today'] <= d <= end)
    return round(ctx['weight'] * info['edge'] / left, 3) if left else None


def bar(info, width=4):
    """Compact text bar: games per week as digits, then expected points."""
    if info.get('status') != 'ok':
        return f"March {info.get('status', 'unknown')}"
    weeks = '/'.join(str(n) for n in info['weeks'])
    expected = f"{info['expected']:.0f} pts" if info.get('expected') is not None else '? pts'
    return f"March {info['games']}g ({weeks}) {expected}"


def mini(info, width=8):
    """Effective March games against the league average as a text bar: █ to the average, ▓ above, ░ short."""
    if info.get('status') != 'ok':
        return ''
    scale = width / 16
    mine, avg = round(info['effective_games'] * scale), round(info['league_games'] * scale)
    return '█' * min(mine, avg) + '▓' * max(0, mine - avg) + '░' * max(0, avg - mine)


def weight_text(info):
    """Ramp weight × roster chance, e.g. 'w 0.05 × rostered 40%'."""
    chance = info.get('roster_chance')
    return f"w {info.get('weight', 0):.2f}" + ('' if chance is None else f" × rostered {chance:.0%}")


def factors_text(info):
    f = info.get('factors') or {}
    if info.get('status') != 'ok':
        return info.get('status', 'unknown')
    m = f['mix']
    mix = (f"tier mix ×{m['early']:.2f}/×{m['late']:.2f} " +
           (f"({f['role']}, P(lottery) {f['p_tier']['lottery']:.0%})" if f['mix_status'] == 'ok' else f"(league, {f['mix_status']})"))
    return (f"durability ×{f['durability']:.2f}{'' if f['durability_status'] == 'ok' else ' unknown'} · "
            f"b2b ×{f['b2b']:.2f} on {info['second_nights']} 2nd nights ({f['b2b_source']}) · {mix}")


def read(store, account_id, season, cards, values, durability, now, *, enabled=True):
    """Per-card March info for keep cards; None when the switch is off (prices exactly as before)."""
    if not enabled:
        return None
    from . import analytics_context
    from .fraud_watch import league_scoring
    days = analytics_context.cached_schedule(store, season).get('days') or {}
    ctx = context(store.db, account_id, season, days, now, stats_path=Path(store.path).parent / 'nba-stats/stats.sqlite3',
                  scoring=league_scoring(store.db, account_id, season),
                  values=rank_values(store, account_id, season, values))
    return {c['id']: player(ctx, c, values.get(c['id']), (durability or {}).get(c['id'])) for c in cards}
