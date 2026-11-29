"""games-missed-v2.1: private season availability sensitivity. Display only."""
from collections import defaultdict
from datetime import datetime, timezone
import json
import math
from pathlib import Path
from .forecast_model import ACTIVE_LONG_PLAY
import random
import sqlite3

VERSION = 'games-missed-v2.1'
LABEL = 'measured on 2025 holdout, unproven prospectively'
HOLDOUT_MAE = {'model': .16386692658954571, 'league': .1756460266185813}
HOLDOUT_GAP = [-.018325536376989138, -.005540129091520302]
RECENCY = .8
CELL_GAMES = 20
PLAYER_GAMES = 20
NORMAL = .97
ROTATION_MINUTES = 20
MIN_PLAYS = 10
BOOTSTRAPS = 1000


def rotation(row):
    return row['minutes'] >= ROTATION_MINUTES and (
        row['played'] >= MIN_PLAYS or row.get('rotation_carry', False)
        or row.get('current', False) or row.get('coverage') == 'explicit settled boxes only')


def cell(row, target):
    age = row.get('age')
    age = age + target - row['season'] if age is not None else None
    return ('unknown' if age is None else 'under 30' if age < 30 else '30-31' if age < 32 else '32+',
            '20-30' if row['minutes'] < 30 else '30+')


def estimate_v1(rows, pid, target):
    """Fit only seasons through target; caller excludes the held season during replay."""
    eligible = [r for r in rows if r['season'] <= target and rotation(r)]
    own = sorted((r for r in eligible if r['pid'] == pid), key=lambda r: r['season'])
    if not own:
        return None
    # A known recent bench role is unknown durability, never an injury discount.
    latest = max((r for r in rows if r['pid'] == pid and r['season'] <= target), key=lambda r: r['season'])
    if not rotation(latest):
        return None
    def counts(sample):
        return (sum(RECENCY**(target-r['season'])*r['played'] for r in sample),
                sum(RECENCY**(target-r['season'])*r['games'] for r in sample))
    plays, games = counts(eligible)
    league = plays/games
    group = [r for r in eligible if cell(r, target) == cell(own[-1], target)]
    cp, cn = counts(group)
    prior = (cp + CELL_GAMES*league)/(cn + CELL_GAMES)
    op, on = counts(own)
    a, b = op+PLAYER_GAMES*prior, on-op+PLAYER_GAMES*(1-prior)
    p = a/(a+b)
    half = 1.96*math.sqrt(a*b/((a+b)**2*(a+b+1)))
    return dict(share=p, interval=[max(0., p-half), min(1., p+half)], prior=prior,
                cell=cell(own[-1], target), weighted_games=on, history=own,
                factor=min(1., p/NORMAL))


def estimate(rows, pid, target):
    """Half of v1's player deviation from the unweighted rotation league mean.

    The interval transforms v1's conditional interval with the same fixed league
    mean. It is not a calibrated predictive interval or model uncertainty bound.
    """
    base = estimate_v1(rows, pid, target)
    if base is None:
        return None
    pool = [r for r in rows if r['season'] <= target and rotation(r)]
    league = sum(r['played'] for r in pool)/sum(r['games'] for r in pool)
    share = (base['share']+league)/2
    return dict(base, share=share, interval=[(v+league)/2 for v in base['interval']],
                factor=min(1., share/NORMAL), league=league, version=VERSION,
                interval_kind='95% conditional uncertainty in long-run rate; not a predictive season range')


# Frozen before inspecting the holdout. These are study arms, never runtime readers.
VARIANTS = ('v1', 'shrink-half', 'capped-spells', 'repeat-spells', 'recent-spells')
SELECTION_SEASONS = (2023, 2024)
HOLDOUT_SEASON = 2025


def absence_spells(days, played_days):
    """Consecutive missed team opportunities, including season-edge absences.

    Missing boxes imply an absence under the same full-season tenure assumption
    as v1. Calendar gaps do not interrupt a spell. B2B singles are descriptive,
    not diagnosed rest or injury.
    """
    from datetime import date
    days = sorted(set(days))
    played_days = set(played_days)
    lengths, run, singles = [], 0, 0
    for i, day in enumerate(days):
        if day not in played_days:
            run += 1
        elif run:
            lengths.append(run)
            if run == 1:
                j = i-1
                singles += int(any(abs((date.fromisoformat(days[k])-date.fromisoformat(days[j])).days) == 1
                                   for k in (j-1, j+1) if 0 <= k < len(days)))
            run = 0
    if run:
        lengths.append(run)
        if run == 1 and len(days) > 1:
            singles += int((date.fromisoformat(days[-1])-date.fromisoformat(days[-2])).days == 1)
    return dict(spells=lengths, b2b_singles=singles)


def experimental_estimate(rows, pid, target, variant):
    """Predeclared small study models. Future seasons never enter a prediction."""
    if variant not in VARIANTS:
        raise ValueError('Unknown study variant')
    rows = [r for r in rows if r['season'] < target]
    base = estimate_v1(rows, pid, target)
    if base is None or variant == 'v1':
        return base
    pool = [r for r in rows if rotation(r)]
    league = sum(r['played'] for r in pool)/sum(r['games'] for r in pool)
    if variant == 'shrink-half':
        share = league + .5*(base['share']-league)
    else:
        recency = .35 if variant == 'recent-spells' else .8
        def risk(r):
            # Cap one exceptional long spell; repeated spells retain multiple caps.
            spells = r.get('spells')
            if spells is None:
                return None
            missed = sum(min(n, 8) for n in spells)
            if variant in ('repeat-spells', 'recent-spells'):
                missed += 3*max(0, sum(n >= 3 for n in spells)-1)
            return missed/r['games']
        def mean(sample):
            pairs = [(r, risk(r)) for r in sample]
            pairs = [(r, v) for r, v in pairs if v is not None]
            weight = sum(recency**(target-r['season']) for r, v in pairs)
            return (sum(recency**(target-r['season'])*v for r, v in pairs)/weight
                    if weight else None)
        own_risk = mean(base['history'])
        pool_risk = mean(pool)
        if own_risk is None or pool_risk is None:
            return None
        share = league - .5*(own_risk-pool_risk)
    return dict(base, share=max(0., min(1., share)))


def select_variant(rows, seasons=SELECTION_SEASONS, *, reuse=False):
    """Selection cannot score the holdout, even when the caller passes all rows.

    ``reuse=True`` lets selection read already opened folds (2025 onward): each is recorded in
    research/looks.jsonl and the result carries its look stamps, weaker evidence by the
    data-use rule in docs/experiments.md."""
    if not seasons:
        raise ValueError('Selection needs at least one season')
    opened = [s for s in seasons if s not in SELECTION_SEASONS]
    if opened and not (reuse and all(s >= HOLDOUT_SEASON for s in opened)):
        raise ValueError('Selection permits only 2023 and 2024; holdout is sealed')
    rows = [r for r in rows if r['season'] <= max(seasons)]
    scores = {v: scorecard(rows, seasons=seasons, variant=v) for v in VARIANTS}
    winner = min(VARIANTS, key=lambda v: scores[v]['mae']['model'])
    result = dict(winner=winner, scores=scores)
    if opened:
        from . import research_looks
        result['looks'] = [research_looks.record('games-missed selection', f'games-missed:{s}', reused=True,
                                                 note=f'select_variant over {list(seasons)}')
                           for s in opened]
    return result


def scorecard(rows, *, seasons=(2023, 2024, 2025), variant=None):
    """Whole-season walk-forward; bootstrap paired MAE differences clustered by player."""
    scored, folds = [], []
    for season in seasons:
        train = [r for r in rows if r['season'] < season]
        pool = [r for r in train if rotation(r)]
        if not pool:
            continue
        league = sum(r['played'] for r in pool)/sum(r['games'] for r in pool)
        fold = []
        for r in rows:
            if r['season'] != season:
                continue
            pred = (estimate_v1(train, r['pid'], season) if variant is None else
                    experimental_estimate(train, r['pid'], season, variant))
            if pred is None:
                continue
            realized = r['played']/r['games']
            fold.append(dict(pid=r['pid'], prediction=pred['share'], realized=realized,
                             model=abs(pred['share']-realized), normal=abs(NORMAL-realized),
                             league=abs(league-realized)))
        if not fold:
            continue
        bottom = sorted(fold, key=lambda r: r['prediction'])[:max(1, math.ceil(len(fold)/10))]
        folds.append(dict(season=season, players=len(fold), league_baseline=league,
                          mae={k: sum(r[k] for r in fold)/len(fold) for k in ('model','normal','league')},
                          bottom_decile=dict(players=len(bottom), predicted=sum(r['prediction'] for r in bottom)/len(bottom),
                                             realized=sum(r['realized'] for r in bottom)/len(bottom)),
                          rest_realized=sum(r['realized'] for r in fold if r not in bottom)/(len(fold)-len(bottom)) if len(fold)>len(bottom) else None,
                          realized=sum(r['realized'] for r in fold)/len(fold)))
        scored.extend(fold)
    if not scored:
        return dict(folds=[], label='no measured skill', players=0)
    grouped = defaultdict(list)
    for r in scored:
        grouped[r['pid']].append(r)
    groups = list(grouped.values())
    gaps = {}
    for baseline in ('normal', 'league'):
        rng = random.Random(711)
        clusters = [(sum(r['model']-r[baseline] for r in g), len(g)) for g in groups]
        draws = []
        for _ in range(BOOTSTRAPS):
            sample = rng.choices(clusters, k=len(clusters))
            draws.append(sum(x[0] for x in sample)/sum(x[1] for x in sample))
        draws.sort()
        gaps[baseline] = dict(mean=sum(r['model']-r[baseline] for r in scored)/len(scored),
                              interval=[draws[24], draws[974]])
    return dict(folds=folds, player_seasons=len(scored), players=len(groups),
                mae={k: sum(r[k] for r in scored)/len(scored) for k in ('model','normal','league')},
                gaps=gaps, label='historical skill only' if gaps['league']['interval'][1] < 0 else 'no measured skill')


def history(db, *, now=None):
    """Packaged season totals plus verified current-season team opportunities."""
    from . import minutes_trend as mt
    rows = json.loads(Path(__file__).with_name('games_missed_history.json').read_text())
    names = mt.tables(db)
    if 'accounts' not in names:
        return rows, max(r['season'] for r in rows)+1
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1 and 'breakout_games' in names:
        covered = {a for a, in db.execute('SELECT DISTINCT account_id FROM breakout_games')}
        accounts = [a for a in accounts if a[0] in covered]
    if len(accounts) != 1:
        raise ValueError('One account with settled box history is required for season risk')
    aid, season = accounts[0]
    now = now or datetime.now(timezone.utc)
    born = dict(db.execute('SELECT player_id,born FROM player_birthdates')) if 'player_birthdates' in names else {}
    labels = {r['pid']: r['name'] for r in rows}
    outcomes = current_outcomes(db, aid, season, now=now)
    for pid, outcome in outcomes.items():
        settled = outcome['opportunities']
        played = [g for g in settled if not g['dnp'] and g['minutes'] > 0]
        if not settled:
            continue
        age = (now.date()-datetime.fromisoformat(born[pid]).date()).days/365.2425 if pid in born else None
        prior = [r for r in rows if r['pid'] == pid and r['season'] == season-1 and rotation(r)]
        minutes = sum(g['minutes'] for g in played)/len(played) if played else (prior[0]['minutes'] if prior else 0)
        rows.append(dict(pid=pid, name=labels.get(pid, str(pid)), season=season, age=age,
                         minutes=minutes, current=True,
                         played=len(played), games=len(settled), coverage=outcome['coverage'],
                         unknown_games=outcome['unknown_games'], unknown_unit=outcome['unknown_unit']))
    return rows, season


def current_outcomes(db, account, season, *, now):
    """Completed team opportunities since first appearance or timestamped roster evidence.

    A played teammate box verifies completion; calendar dates alone do not.
    Differing team captures leave their intervening span unknown. No backward
    extrapolation before the first team capture, and no pre-debut absences.
    """
    from . import minutes_trend as mt
    lines = mt.box_lines(db, account, season)
    assignments, team_games, schedule = mt.team_context(db, account, season, lines)
    completed = {(team, g['day']): g for team, games in team_games.items() for g in games
                 if g['observed'] <= now and g['tip'] <= now}
    days = schedule[1] if schedule and schedule[0] <= now else {}
    result = {}
    for pid in set(lines) | set(assignments):
        own = {g['day']: g for g in lines.get(pid, []) if g['tip'] <= now and g['observed'] <= now}
        membership = [(at, team) for at, team in assignments.get(pid, []) if at <= now]
        starts = [g['tip'] for g in own.values() if not g['dnp'] and g['minutes'] > 0]
        starts += [at for at, team in membership]
        if not starts:
            continue
        start = mt.et_day(min(starts))
        opportunities = dict(own)
        unknown = 0
        for day, teams in days.items():
            if not start <= day < mt.et_day(now):
                continue
            # Use the team known before the end of this date. If the next
            # capture changes it, the actual trade date is not established.
            captures = [(at, t) for at, t in membership if mt.et_day(at) <= day]
            team = captures[-1][1] if captures else None
            later = next((t for at, t in membership if mt.et_day(at) > day), team)
            if team is None or later != team:
                if day not in own:
                    unknown += 1  # unknown calendar date, not a claimed team game
                continue
            if team not in teams or day in own:
                continue
            game = completed.get((team, day))
            if game is None:
                unknown += 1
            else:
                opportunities[day] = dict(game, dnp=True, minutes=0)
        result[pid] = dict(opportunities=sorted(opportunities.values(), key=lambda g: g['tip']),
                           unknown_games=unknown, unknown_unit='player-dates; team opportunities unknown',
                           coverage=('verified completed team schedule' if days and not unknown else
                                     'partial schedule; explicit settled boxes where membership/completion unknown'))
    return result


def trade_prices(db, pieces):
    rows, season = history(db)
    return {p['id']: estimate(rows, p['id'], season) for p in pieces}


def relative_factor(risk):
    """Display sensitivity relative to horizon-v1's fixed long-run league rate."""
    return risk['share'] / ACTIVE_LONG_PLAY


def trade_lines(players):
    lines, totals = [f'{VERSION}: {LABEL}; display only'], {'give': 0., 'get': 0.}
    known = True
    for side in ('give', 'get'):
        for p in players[side]:
            risk, value = p.get('season_risk'), p.get('autopilot_ppg')
            if risk is None or value is None:
                lines.append(f"  {p['name']}: {VERSION} unknown (history or our value unavailable)")
                known = False
                continue
            scaled = value*relative_factor(risk)
            totals[side] += scaled
            lines.append(f"  {p['name']}: {VERSION} expected remaining share {risk['share']:.1%} "
                         f"[long-run rate uncertainty {risk['interval'][0]:.1%}, {risk['interval'][1]:.1%}; not a season range], "
                         f"our price {value:.1f} → {scaled:.1f}/g (relative to {ACTIVE_LONG_PLAY:.2%} league long-run rate; unproven, display only)")
    delta = totals['get']-totals['give']
    lines.append(f'{VERSION} our-price check (unproven, display only): ' +
                 (f"{delta:+.1f}/g · " + ('above our price' if delta > 0 else 'below our price' if delta < 0 else 'at our price')
                  if known else 'unknown'))
    return lines


# Pile-up risk (owner 2026-11-12, display only): how likely two of our core miss the same stretch.
# A 2-week window is about seven team games; "mostly out" is four or more of them missed.
WINDOW_GAMES = 7
MOSTLY_OUT = 4
TOP_N = 8
PLAYOFF_WINDOWS = (('Semifinal', '2027-03-01', '2027-03-14'), ('Final', '2027-03-15', '2027-03-28'))
INDEPENDENCE = ('Absences assumed independent across players: games-missed-v2.1 has no '
                'cross-player correlation evidence.')


def _mostly_out_starts(spell):
    """Window starts where one spell of this length covers MOSTLY_OUT or more of the window."""
    return sum(1 for s in range(-(WINDOW_GAMES-1), spell)
               if min(s+WINDOW_GAMES, spell)-max(s, 0) >= MOSTLY_OUT)


def clustering(rows):
    """Pooled ratio of mostly-out windows to missed games, from the packaged rotation spells.

    Each spell is counted alone (two short spells inside one window are ignored) and
    season edges are not clipped. One league factor, not per player.
    """
    pool = [r for r in rows if not r.get('current') and r.get('spells') is not None
            and rotation(r) and r['games'] >= WINDOW_GAMES]
    missed = sum(r['games']-r['played'] for r in pool)
    if not missed:
        return None  # No spell evidence: window risk stays unknown.
    windows = sum(_mostly_out_starts(n) for r in pool for n in r['spells'])/sum(r['games']-WINDOW_GAMES+1 for r in pool)
    return windows/(missed/sum(r['games'] for r in pool))


def window_out(share, factor):
    """Probability a player misses most of one 2-week window, from the long-run share."""
    return min(1., max(0., factor*(1-share)))


def at_least_two(probs):
    """P(two or more of independent events), by the Poisson-binomial recursion."""
    none, one = 1., 0.
    for p in probs:
        none, one = none*(1-p), one*(1-p)+none*p
    return max(0., 1-none-one)


def latest_returns(db):
    """ESPN's latest saved injury-feed reports by player id, read by SQL; empty without a capture."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='injury_feed_snapshots'").fetchone():
        return {}
    row = db.execute('SELECT payload FROM injury_feed_snapshots ORDER BY observed_at DESC LIMIT 1').fetchone()
    return {int(k): v for k, v in (json.loads(row[0]).get('players') or {}).items()} if row else {}


def availability(risk, value):
    """Display fields: share and value × share / league long-run rate (durability's convention)."""
    if risk is None:
        return None
    return dict(version=VERSION, label='unproven', share=risk['share'], interval=risk['interval'], league=risk.get('league'),
                expected=value*relative_factor(risk) if isinstance(value, (int, float)) else None)


# Owner promotion 2026-11-12: show pile-up as a floor. Walk-forward evidence only; no correction factor.
FLOOR_NOTE = ('a floor: in the 2000–2022 walk-forward real pile-ups ran higher, 45% vs 31% predicted for '
              '2017–22 cores and ~58% vs 26% in the last fifth of the season (docs/games-missed-walkforward.md)')


def pile_up(players, rows, season, reports, today, *, top=TOP_N):
    """Top players by value: P(2+ mostly out) in the next 2 weeks, the semifinal and the final.

    An ESPN OUT report dated past a window's midpoint counts that player out for it;
    otherwise the player's long-run share applies. Unknown history leaves the player unknown and
    out of the product, so the number is a floor when any are unknown.
    """
    from datetime import date, timedelta
    factor = clustering(rows)
    core = sorted((p for p in players if isinstance(p.get('value'), (int, float))),
                  key=lambda p: (-p['value'], p['id']))[:top]
    start = date.fromisoformat(today)
    windows = [('Next 2 weeks', start, start+timedelta(days=13))] + \
              [(label, date.fromisoformat(a), date.fromisoformat(b)) for label, a, b in PLAYOFF_WINDOWS]
    out = []
    for p in core:
        risk = estimate(rows, p['id'], season)
        report = reports.get(p['id']) or {}
        back = (report.get('return_date') or '')[:10]
        probs = []
        for label, a, b in windows:
            middle = a+(b-a)/2
            if str(report.get('status', '')).upper() == 'OUT' and back and date.fromisoformat(back) > middle:
                probs.append(1.)
            else:
                probs.append(window_out(risk['share'], factor) if risk and factor is not None else None)
        out.append(dict(id=p['id'], name=p['name'], value=p['value'],
                        share=risk['share'] if risk else None, back=back or None, p_out=probs))
    result = []
    for i, (label, a, b) in enumerate(windows):
        known = [p['p_out'][i] for p in out if p['p_out'][i] is not None]
        result.append(dict(label=label, start=a.isoformat(), end=b.isoformat(),
                           p_two_plus=at_least_two(known), expected_out=sum(known),
                           unknown=len(out)-len(known)))
    return dict(version=VERSION, label='unproven, display only', top=len(out), clustering=factor,
                window_games=WINDOW_GAMES, mostly_out=MOSTLY_OUT, independence=INDEPENDENCE, floor_note=FLOOR_NOTE,
                players=out, windows=result)


def pile_up_line(result):
    parts = [f"{w['label']} at least {w['p_two_plus']:.0%}" + (f" ({w['unknown']} unknown)" if w['unknown'] else '')
             for w in result['windows']]
    return (f"Pile-up risk, P(2+ of top {result['top']} by our value mostly out, {result['mostly_out']}+ of ~"
            f"{result['window_games']} games): " + ' · '.join(parts) +
            f" · {VERSION} unproven, display only; windows differ only by ESPN OUT return dates; "
            "independent absences assumed (no correlation evidence); " + FLOOR_NOTE)


def share_bar(share, width=10):
    filled = round(share*width)
    return '█'*filled + '░'*(width-filled)


def report(db, player=None):
    rows, season = history(db)
    ids = {r['pid'] for r in rows if player is None or player.casefold() in r['name'].casefold()}
    lines = [f"{VERSION} · unproven, display only · {LABEL}",
             'Remaining-game share, not a return-date forecast. Current season: verified completed team schedule where covered; partial spans remain unknown.',
             'Historical tenure is inferred; traded seasons use approximate midpoint splits; missing seasons unknown.']
    if not ids:
        lines.append(f'{player}: unknown')
    for pid in sorted(ids):
        record = sorted([r for r in rows if r['pid'] == pid], key=lambda r: r['season'])
        pred = estimate(rows, pid, season)
        by_season = {r['season']: r for r in record}
        lines.append(record[-1]['name'] + ': ' + ', '.join(
            f"{year} {by_season[year]['played']}/{by_season[year]['games']} ({by_season[year].get('coverage', 'inferred tenure')})" if year in by_season
            else f'{year} unknown (missing history)'
            for year in range(min(by_season), season+1)))
        lines.append('  unknown (no rotation history)' if pred is None else
                     f"  prior {pred['prior']:.1%} {pred['cell']}; estimate {pred['share']:.1%} "
                     f"95% long-run rate uncertainty (conditional, not a season forecast range) [{pred['interval'][0]:.1%}, {pred['interval'][1]:.1%}]; "
                     f"relative price ×{relative_factor(pred):.3f} versus {ACTIVE_LONG_PLAY:.2%} league long-run rate")
    lines.append(f'Fixed 2025 holdout MAE: {HOLDOUT_MAE}; paired gap 95% interval {HOLDOUT_GAP}')
    return '\n'.join(lines)


def read_only_report(player=None, path=None):
    import os
    path = Path(path) if path else Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    with sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True, timeout=10) as db:
        db.execute('PRAGMA query_only=ON')
        return report(db, player)


def freeze(source, destination, *, now=None):
    """Append a daily snapshot in the scheduled shadow job or isolated experiment DB.

    Manual research callers must keep the app database read-only.
    Estimates are immutable per account/season/Pacific day/player/version.
    """
    from zoneinfo import ZoneInfo
    now = now or datetime.now(timezone.utc)
    rows, season = history(source, now=now)
    accounts = source.execute('SELECT id FROM accounts').fetchall()
    if len(accounts) != 1:
        raise ValueError('Exactly one source account required')
    account = accounts[0][0]
    day = now.astimezone(ZoneInfo('America/Los_Angeles')).date().isoformat()
    destination.execute('CREATE TABLE IF NOT EXISTS games_missed_freezes '
                        '(account TEXT, season INTEGER, day TEXT, pid INTEGER, version TEXT, '
                        'asof TEXT, share REAL, payload TEXT, '
                        'PRIMARY KEY(account,season,day,pid,version))')
    for pid in sorted({r['pid'] for r in rows}):
        pred = estimate(rows, pid, season)
        if pred is not None:
            destination.execute('INSERT OR IGNORE INTO games_missed_freezes VALUES(?,?,?,?,?,?,?,?)',
                (account, season, day, pid, VERSION, now.isoformat(), pred['share'], json.dumps(pred)))
    destination.commit()
    return destination.execute('SELECT count(*) FROM games_missed_freezes WHERE day=? AND version=?',
                               (day, VERSION)).fetchone()[0]


def prospective_scores(source, freezes, *, now=None):
    """Grade freezes on completed team opportunities strictly after their as-of time.

    Verified schedule absences count as zero; ambiguous spans remain unknown.
    Partial coverage stays labeled. Scores never promote a model.
    """
    now = now or datetime.now(timezone.utc)
    result, cache = [], {}
    for account, season, day, pid, version, asof, share in freezes.execute(
            'SELECT account,season,day,pid,version,asof,share FROM games_missed_freezes'):
        key = (account, season)
        if key not in cache:
            cache[key] = current_outcomes(source, account, season, now=now)
        cutoff = datetime.fromisoformat(asof)
        outcome = cache[key].get(pid, {})
        games = [g for g in outcome.get('opportunities', []) if cutoff < g['tip'] <= now]
        plays = sum(not g['dnp'] and g['minutes'] > 0 for g in games)
        realized = plays/len(games) if games else None
        result.append(dict(pid=pid, season=season, day=day, version=version, share=share,
                           games=len(games), realized=realized,
                           absolute_error=abs(share-realized) if realized is not None else None,
                           unknown_games=outcome.get('unknown_games', 0),
                           unknown_unit='player-dates; team opportunities unknown',
                           coverage=outcome.get('coverage', 'explicit settled boxes only; interim, not full schedule')))
    return result


class ReadView:
    """Preference reads on an already opened connection; never initializes storage."""
    def __init__(self, db):
        self.db = db

    def get_preference(self, key, default=None):
        row = self.db.execute('SELECT payload FROM preferences WHERE key=?', (key,)).fetchone()
        return json.loads(row[0]) if row else default


def ranked_rows(players, prices, rows, season):
    """League ranks before filtering; unknown availability retains the unscaled value."""
    result = []
    for player in players:
        value = prices.get(player['id'])
        risk = estimate(rows, player['id'], season)
        result.append(dict(player, per_game=value, risk=risk,
                           expected=value * relative_factor(risk) if value is not None and risk else value,
                           absolute_expected=value * risk['share'] if value is not None and risk else None))
    baseline = sorted(result, key=lambda p: (p['per_game'] is None, -(p['per_game'] or 0), p['id']))
    ranks = {p['id']: i for i, p in enumerate(baseline, 1)}
    result.sort(key=lambda p: (p['expected'] is None, -(p['expected'] or 0), p['id']))
    return [dict(p, rank=i, rank_change=ranks[p['id']]-i) for i, p in enumerate(result, 1)]


def ranked(db, team=None, *, now=None):
    from .trade_pricing import our_prices
    from .forecast_model import season_mean
    now = now or datetime.now(timezone.utc)
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        raise ValueError('Exactly one account required')
    aid, season = accounts[0]
    store = ReadView(db)
    saved = store.get_preference(f'workbench:{aid}:{season}', {})
    if not saved:
        raise ValueError('No saved workbench roster')
    from . import roster_versions
    membership = roster_versions.current(store, aid, season)
    if not membership or roster_versions.changed(saved, membership):
        raise ValueError('Workbench roster membership is stale; wait for scheduled refresh')
    ours = saved['our_team_id']
    entries = saved['_entries']
    owners = {pid: int(tid) for tid, ids in membership['teams'].items() for pid in ids}
    entries = [e for e in entries if e['playerPoolEntry']['player']['id'] in owners]
    if {e['playerPoolEntry']['player']['id'] for e in entries} != set(owners):
        raise ValueError('Roster player data incomplete; wait for scheduled refresh')
    teams = {t['id']: t for t in saved['teams']}
    players = []
    for e in entries:
        p = e['playerPoolEntry']['player']
        tid = owners[p['id']]
        players.append(dict(id=p['id'], name=p['fullName'], team_id=tid,
                            team=teams[tid]['name'], espn=season_mean(p, season)))
    prices = our_prices(store, dict(id=aid, season=season),
                        dict(_entries=entries, _settings=saved['_settings']), now)
    history_rows, _ = history(db, now=now)
    ranked_players = ranked_rows(players, prices, history_rows, season)
    if team is not None:
        hits = [t for t in saved['teams'] if (str(t['id']) == str(team) if str(team).isdigit() else str(team).casefold() in t.get('name', '').casefold())]
        if len(hits) != 1:
            raise ValueError(f'No unique team matching {team!r}')
        sections = [dict(label=hits[0].get('name', str(team)), rows=[p for p in ranked_players if p['team_id'] == hits[0]['id']])]
    else:
        sections = [dict(label='Our team', rows=[p for p in ranked_players if p['team_id'] == ours]),
                    dict(label='League top 40', rows=ranked_players[:40])]
    from zoneinfo import ZoneInfo
    core = sections[0]['rows']  # The filtered team, or ours.
    pile = pile_up([dict(p, value=p['per_game']) for p in core], history_rows, season, latest_returns(db),
                   now.astimezone(ZoneInfo('America/Los_Angeles')).date().isoformat())
    pile['team'] = sections[0]['label']
    scores = prospective_scores(db, db, now=now) if db.execute("SELECT 1 FROM sqlite_master WHERE name='games_missed_freezes'").fetchone() else []
    from . import games_missed_forward
    return dict(version=VERSION, label=LABEL, captured_at=saved['captured_at'], league_long_run=ACTIVE_LONG_PLAY,
                basis='Autopilot corrected per-game value (trade our-price basis); ESPN season projection alongside',
                convention='Expected points per team game, relative to average: value × absolute share / league long-run rate. Absolute value × share also supplied. Unknown (*) ranks unscaled. No horizon curve multiplied again.',
                rows=ranked_players, sections=sections, scores=scores, pile_up=pile,
                forward_test=games_missed_forward.scorecard(db, db, now=now))


def ranked_text(result):
    lines = [f"{result['version']} · {result['label']} · display only", result['basis'],
             result['convention'], f"League long-run rate {result['league_long_run']:.4%}; roster captured {result['captured_at']}"]
    def number(v):
        return 'unknown' if v is None else f'{v:.1f}'
    for section in result['sections']:
        lines += [section['label'], 'Rank | Player | Fantasy team | Our/g | ESPN/g | Absolute share [95% long-run rate uncertainty (conditional, not a season forecast range)] | Expected/team game (relative) | Δrank']
        for p in section['rows']:
            r = p['risk']
            share = f"{r['share']:.1%} [{r['interval'][0]:.1%}, {r['interval'][1]:.1%}]" if r else 'unknown *'
            lines.append(f"{p['rank']} | {p['name']} | {p['team']} | {number(p['per_game'])} | {number(p['espn'])} | {share} | {number(p['expected'])}{'' if r else '*'} | {p['rank_change']:+d}")
        if result.get('pile_up') and section['label'] == result['pile_up']['team']:
            lines.append(pile_up_line(result['pile_up']))
    return '\n'.join(lines)


def read_only_ranked(team=None, path=None):
    import os
    path = Path(path) if path else Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    with sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True, timeout=10) as db:
        db.execute('PRAGMA query_only=ON')
        return ranked(db, team)
