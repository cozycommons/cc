"""Shadow: recent played minutes blended with ESPN's projected minutes. Never feeds a live forecast.

Expected points if playing = predicted minutes x ESPN points per projected minute x shrink,
where predicted minutes = a x (last-5 played minutes) + b x (ESPN projected minutes).
a and b are a ridge fit, walk-forward, on pregame captures whose box was settled before
the capture, pulled toward the November 3 edge study's .75/.20. See docs/minutes-trend.md.
"""
import json
import math
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

VERSION = 'minutes-trend-v1'
PRIOR_WEIGHTS = (.75, .20)  # Edge study 2026-11-03: 1,141 played games; fixed before any capture.
PRIOR_GAMES = 100  # Ridge strength in pseudo-games at the prior weights.
RECENT_GAMES = 5
RETURN_PRIOR_GAMES = 20  # Returner minutes ratio starts at 1 and moves n/(n+20) toward the data.
RETURN_RATIO = (.5, 1.1)
GATE_ROWS, GATE_DAYS = 300, 21
ET = ZoneInfo('America/New_York')
FREE_AGENT = frozenset({'FREEAGENT', 'WAIVERS'})


def utc(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(timezone.utc)


def et_day(stamp):
    return stamp.astimezone(ET).date().isoformat()


def tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def init(store):
    """Append-only: first pregame capture per player-game wins; outcomes join from breakout_games."""
    store.db.executescript("""
        CREATE TABLE IF NOT EXISTS minutes_trend_forecasts (
            account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT,
            tipoff TEXT NOT NULL, captured_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(account_id,season,player_id,event_id));
        CREATE TRIGGER IF NOT EXISTS minutes_trend_no_update BEFORE UPDATE ON minutes_trend_forecasts
            BEGIN SELECT RAISE(ABORT, 'minutes-trend freezes are immutable'); END;
        CREATE TRIGGER IF NOT EXISTS minutes_trend_no_delete BEFORE DELETE ON minutes_trend_forecasts
            BEGIN SELECT RAISE(ABORT, 'minutes-trend freezes are immutable'); END;""")


# -- box history ---------------------------------------------------------------

def box_lines(db, account_id, season):
    """Public box lines per player, oldest first. Unreadable lines are skipped, not zeroed."""
    lines = {}
    if 'breakout_games' not in tables(db):
        return lines
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account_id, season)):
        g = json.loads(raw)
        if g.get('unreadable') or (not g.get('dnp') and g.get('minutes') is None):
            continue
        try:
            tip, observed = utc(g['tipoff']), utc(g['observed_at'])
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        lines.setdefault(pid, []).append({
            'event_id': g.get('event_id'), 'tip': tip, 'observed': observed, 'day': et_day(tip),
            'dnp': bool(g.get('dnp')), 'minutes': g.get('minutes') or 0, 'starter': g.get('starter'),
            'stats': {int(k): v for k, v in (g.get('stats') or {}).items()},
            'fga': g.get('fga') or 0, 'three_pa': g.get('three_pa') or 0, 'fta': g.get('fta') or 0})
    for games in lines.values():
        games.sort(key=lambda g: g['tip'])
    return lines


def history(lines, tip, known_by=None):
    """Lines from earlier ET dates, optionally only those already observed at known_by."""
    day = et_day(tip)
    return [g for g in lines if g['day'] < day and (known_by is None or g['observed'] <= known_by)]


def features(prior):
    """Recent played minutes and the trailing run of games without minutes before this one."""
    played = [g for g in prior if not g['dnp'] and g['minutes'] > 0]
    recent = played[-RECENT_GAMES:]
    missed = 0
    for g in reversed(prior):
        if not g['dnp'] and g['minutes'] > 0:
            break
        missed += 1
    return {'recent_games': len(recent), 'recent_minutes': sum(g['minutes'] for g in recent)/len(recent) if recent else None,
            'recent3_minutes': sum(g['minutes'] for g in recent[-3:])/len(recent[-3:]) if recent else None,
            'games_missed': missed, 'returning': bool(missed and played), 'prior_played': len(played),
            'inputs': [g['event_id'] for g in recent]}


def team_context(db, account_id, season, lines):
    """Timestamped team assignments and observed team games, using stored data only.

    A box has no team ID. Assign it using the latest team captured by its observation,
    never a later roster. Unknown membership supplies no inferred missed games.
    """
    assignments = {}
    names = tables(db)
    for table in ('lab_forecasts', 'minutes_trend_forecasts'):
        if table not in names:
            continue
        for pid, raw in db.execute(f'SELECT player_id,payload FROM {table} WHERE account_id=? AND season=?',
                                   (account_id, season)):
            row = json.loads(raw)
            if row.get('pro_team_id') and row.get('captured_at'):
                assignments.setdefault(pid, set()).add((utc(row['captured_at']), row['pro_team_id']))
    if 'injury_feed_snapshots' in names:
        for stamp, raw in db.execute('SELECT observed_at,payload FROM injury_feed_snapshots'):
            for pid, row in (json.loads(raw).get('players') or {}).items():
                if row.get('team'):
                    assignments.setdefault(int(pid), set()).add((utc(stamp), row['team']))
    assignments = {pid: sorted(rows) for pid, rows in assignments.items()}
    games = {}
    for pid, rows in lines.items():
        for g in rows:
            team = team_at(assignments.get(pid, []), g['observed'])
            if team is None or g['dnp'] or g['minutes'] <= 0:
                continue
            key = (team, g['event_id'])
            if key not in games or g['observed'] < games[key]['observed']:
                games[key] = g
    by_team = {}
    for (team, _), g in games.items():
        by_team.setdefault(team, []).append(g)
    schedule = None
    if 'season_schedules' in names:
        row = db.execute('SELECT captured_at,payload FROM season_schedules WHERE season=? AND payload IS NOT NULL',
                         (season,)).fetchone()
        if row and row[0]:
            schedule = (utc(row[0]), json.loads(row[1]).get('days') or {})
    return assignments, by_team, schedule


def team_at(assignments, known_by):
    return next((team for at, team in reversed(assignments) if at <= known_by), None)


def player_features(lines, pid, tip, known_by, context):
    return features(with_absences(lines, pid, tip, known_by, context))


def with_absences(lines, pid, tip, known_by, context):
    """Box lines before tip plus absent rows for observed team games, under the same as-of cutoff."""
    prior = history(lines.get(pid, []), tip, known_by=known_by)
    assignments, games, schedule = context
    membership = assignments.get(pid, [])
    team = team_at(membership, known_by)
    own_events = {g['event_id'] for g in prior}
    last = max((g['tip'] for g in prior if not g['dnp'] and g['minutes'] > 0), default=None)
    if last is not None:
        for g in history(games.get(team, []), tip, known_by=known_by):
            if (g['tip'] > last and g['event_id'] not in own_events
                    and team_at(membership, g['observed']) == team):
                prior.append({**g, 'dnp': True, 'minutes': 0})
        # The saved calendar covers absences with no teammate box yet in our store.
        # Only completed calendar dates and a schedule known by this capture qualify.
        if team is not None and schedule and schedule[0] <= known_by:
            present = {g['day'] for g in prior}
            through = min(et_day(tip), et_day(known_by))
            for day, teams in schedule[1].items():
                if et_day(last) < day < through and team in teams and day not in present:
                    prior.append({'day': day, 'tip': datetime.fromisoformat(day).replace(tzinfo=ET),
                                  'event_id': None, 'dnp': True, 'minutes': 0})
    return sorted(prior, key=lambda g: g['tip'])


def points(stats, scoring):
    if not all(i['stat_id'] in stats for i in scoring):
        return None
    return round(sum(stats[i['stat_id']]*i['points'] for i in scoring), 2)


# -- panel: every pregame capture joined to its public box line ---------------------

def _projection(row):
    base, minutes = row.get('baseline'), row.get('projected_minutes')
    ok = all(isinstance(v, (int, float)) and math.isfinite(v) for v in (base, minutes)) and 0 < minutes <= 48
    return (base, minutes) if ok else None


def captures(db, account_id, season):
    """Earliest pregame capture per (player, ET date) across the lab, breakout and this shadow.

    opportunity-v1 rows also lend their frozen conditional estimate for paired scoring.
    """
    found, opportunity = {}, {}
    names = tables(db)
    sources = []
    if 'lab_forecasts' in names:
        sources.append(("SELECT player_id,payload,tipoff,version FROM lab_forecasts WHERE account_id=? AND season=? "
                        "AND version IN ('minutes-v1','opportunity-v1')", False))
    if 'breakout_forecasts' in names:
        sources.append(("SELECT player_id,payload,tipoff,'breakout' FROM breakout_forecasts WHERE account_id=? AND season=?", True))
    if 'minutes_trend_forecasts' in names:
        sources.append((f"SELECT player_id,payload,tipoff,'{VERSION}' FROM minutes_trend_forecasts WHERE account_id=? AND season=?", True))
    for sql, may_be_fa in sources:
        for pid, raw, tipoff, source in db.execute(sql, (account_id, season)):
            row = json.loads(raw)
            try:
                tip, captured = utc(tipoff), utc(row['captured_at'])
            except (KeyError, TypeError, ValueError, AttributeError):
                continue
            projection = _projection(row)
            if captured >= tip or projection is None:
                continue
            key = (pid, et_day(tip))
            if source == 'opportunity-v1' and all(isinstance(row.get(k), (int, float)) for k in ('minutes_if_play', 'ppm', 'shrink')):
                if key not in opportunity or captured < opportunity[key][0]:
                    opportunity[key] = (captured, row['minutes_if_play']*row['ppm']*row['shrink'])
            fa = may_be_fa and row.get('availability') in FREE_AGENT
            entry = {'pid': pid, 'tip': tip, 'captured': captured, 'baseline': projection[0],
                     'projected_minutes': projection[1], 'fa': fa, 'source': source, 'scoring': row.get('scoring'),
                     'opened_minutes': row.get('opened_minutes'), 'role_opportunity': row.get('opportunity')}
            feature_keys = ('recent_games', 'recent_minutes', 'recent3_minutes', 'games_missed',
                            'returning', 'prior_played', 'inputs')
            if source == VERSION and all(k in row for k in feature_keys):
                entry['frozen_features'] = {k: row[k] for k in feature_keys}
            if key not in found or captured < found[key]['captured']:
                found[key] = entry
    for key, (_, value) in opportunity.items():
        if key in found:
            found[key]['opportunity_v1'] = value
    return found


def panel(db, account_id, season, lines=None):
    """Played and DNP rows with the box line; features use only lines observed by that row's capture.

    `settled` is when the outcome became known, so a fit at time t uses rows with settled <= t,
    and every feature of those rows was already known at their own capture, before t.
    """
    lines = box_lines(db, account_id, season) if lines is None else lines
    rows = []
    for (pid, day), cap in sorted(captures(db, account_id, season).items(), key=lambda kv: kv[1]['tip']):
        today = [g for g in lines.get(pid, []) if g['day'] == day]
        if not today:
            continue
        game = today[0]
        actual = points(game['stats'], cap['scoring']) if cap['scoring'] and not game['dnp'] else (0 if game['dnp'] else None)
        # Preserve the feature basis actually frozen then. Legacy captures without these
        # fields retain their original box-only reconstruction; repairs are prospective.
        f = cap.get('frozen_features') or features(history(lines.get(pid, []), cap['tip'], known_by=cap['captured']))
        rows.append({**cap, 'day': day, 'event_id': game['event_id'], 'settled': game['observed'],
                     'played': not game['dnp'] and game['minutes'] > 0, 'minutes': game['minutes'],
                     'starter': game['starter'], 'actual': actual,
                     **f})
    return rows


# -- walk-forward fit ------------------------------------------------------------------

def _solve2(m, v):
    det = m[0][0]*m[1][1]-m[0][1]*m[1][0]
    return ((m[1][1]*v[0]-m[0][1]*v[1])/det, (m[0][0]*v[1]-m[1][0]*v[0])/det)


def fit(rows, as_of=None):
    """Ridge on (recent, projected) minutes toward the prior, using rows settled by as_of.

    Returners (games_missed > 0 after an earlier played game) get a separate pooled ratio of
    actual to blended minutes, starting at 1.
    """
    train = [r for r in rows if r['played'] and r['recent_minutes'] is not None
             and (as_of is None or r['settled'] <= as_of and r['tip'] < as_of)]
    ordinary = [r for r in train if not r['returning']]
    a0, b0 = PRIOR_WEIGHTS
    weights, n = PRIOR_WEIGHTS, len(ordinary)
    if ordinary:
        x1 = [r['recent_minutes'] for r in ordinary]
        x2 = [r['projected_minutes'] for r in ordinary]
        y = [r['minutes'] for r in ordinary]
        d1 = PRIOR_GAMES*sum(v*v for v in x1)/n
        d2 = PRIOR_GAMES*sum(v*v for v in x2)/n
        m = [[sum(v*v for v in x1)+d1, sum(p*q for p, q in zip(x1, x2))],
             [sum(p*q for p, q in zip(x1, x2)), sum(v*v for v in x2)+d2]]
        rhs = (sum(p*q for p, q in zip(x1, y))+d1*a0, sum(p*q for p, q in zip(x2, y))+d2*b0)
        weights = _solve2(m, rhs)
    a, b = weights
    back = [r for r in train if r['returning']]
    blended = sum(a*r['recent_minutes']+b*r['projected_minutes'] for r in back)
    raw = sum(r['minutes'] for r in back)/blended if blended > 0 else None
    k = len(back)/(len(back)+RETURN_PRIOR_GAMES)
    ratio = max(RETURN_RATIO[0], min(RETURN_RATIO[1], 1+k*(raw-1))) if raw is not None else 1.0
    return {'a': round(a, 4), 'b': round(b, 4), 'n': n, 'prior': list(PRIOR_WEIGHTS), 'prior_games': PRIOR_GAMES,
            'return_ratio': round(ratio, 4), 'return_raw': round(raw, 4) if raw is not None else None,
            'return_n': len(back), 'as_of': as_of.isoformat() if as_of else None}


def predicted_minutes(fitted, f, projected):
    if f['recent_minutes'] is None:
        return projected, 'projection_only'
    minutes = fitted['a']*f['recent_minutes']+fitted['b']*projected
    if f['returning']:
        return max(0, min(48, minutes*fitted['return_ratio'])), 'returning'
    return max(0, min(48, minutes)), 'blend'


def estimate(baseline, projected, f, fitted, shrink, bias):
    """Conditional expected points; FA bias comes off the projection before shrink, as autopilot does."""
    corrected = max(0.0, baseline-bias)
    minutes, basis = predicted_minutes(fitted, f, projected)
    ppm = corrected/projected
    return {'minutes_pred': round(minutes, 2), 'minutes_basis': basis, 'ppm': round(ppm, 4),
            'mean_if_play': round(minutes*ppm*shrink, 2), 'baseline_if_play': round(corrected*shrink, 2),
            'baseline_corrected': round(corrected, 2)}


# -- capture -----------------------------------------------------------------------------

def projection(player, season):
    split = next((s for s in player.get('stats', []) if s.get('seasonId') == season
                  and s.get('statSourceId') == 1 and s.get('statSplitTypeId') == 0), {})
    return _projection({'baseline': split.get('appliedAverage'),
                        'projected_minutes': split.get('averageStats', {}).get('28')})


def capture(store, account, players, now, scoring, *, fit_rows=None):
    """players: (player, game, availability, ours). Freezes each non-OUT player's first pregame row.

    fit, shrink and FA bias are all computed at `now` from data settled before it.
    """
    from espn.lineup import OUT_STATUSES
    from .autopilot import fa_bias
    from .forecast_model import fit_shrink
    init(store)
    eligible = [(p, g, a, o) for p, g, a, o in players if g and g.get('event_id') and g.get('state') == 'pre'
                and 0 < (utc(g['start'])-now).total_seconds() <= 86400 and p.get('injuryStatus') not in OUT_STATUSES]
    if not eligible:
        return 0
    db, account_id, season = store.db, account['id'], account['season']
    lines = box_lines(db, account_id, season)
    context = team_context(db, account_id, season, lines)
    fitted = fit(panel(db, account_id, season, lines) if fit_rows is None else fit_rows, now)
    shrink = fit_shrink(db, account_id, season, as_of=now.isoformat())
    bias = fa_bias(db, account_id, season, now, scoring) if any(a in FREE_AGENT for _, _, a, _ in eligible) else None
    applied = bias['bias'] if bias and bias['status'] == 'ok' else 0.0
    saved = 0
    for player, game, availability, ours in eligible:
        base = projection(player, season)
        if base is None:
            continue
        tip = utc(game['start'])
        f = player_features(lines, player['id'], tip, now, context)
        fa = availability in FREE_AGENT
        row = {'version': VERSION, 'player_id': player['id'], 'name': player.get('fullName'),
               'pro_team_id': player.get('proTeamId'), 'availability': availability, 'ours': ours,
               'injury_at_capture': player.get('injuryStatus'), 'captured_at': now.isoformat(),
               'tipoff': tip.isoformat(), 'event_id': str(game['event_id']), 'day': et_day(tip),
               'baseline': base[0], 'projected_minutes': base[1], **f, 'fit': fitted,
               'shrink': shrink['factor'], 'shrink_n': shrink['n'], 'fa_bias': applied if fa else 0.0,
               'fa_bias_status': (bias or {}).get('status') if fa else None, 'scoring': scoring,
               **estimate(base[0], base[1], f, fitted, shrink['factor'], applied if fa else 0.0)}
        cursor = db.execute('INSERT OR IGNORE INTO minutes_trend_forecasts VALUES(?,?,?,?,?,?,?)',
                            (account_id, season, player['id'], row['event_id'], row['tipoff'], row['captured_at'],
                             json.dumps(row)))
        saved += cursor.rowcount
    db.commit()
    return saved


def collect(store, account, players, now, scoring):
    """The shadow may stop on bad data, but it must never stop its host collector."""
    try:
        capture(store, account, players, now, scoring)
    except Exception:
        try:
            store.set_preference('minutes_trend_status', {'error': 'Shadow capture skipped', 'at': now.isoformat()})
        except Exception:
            pass


def upcoming(db, account_id, season, now):
    """Each player's next row frozen by `now` and not yet tipped: display only, never a decision input.

    Frozen by `now` lets the eye test replay what was known at a past autopilot run."""
    if 'minutes_trend_forecasts' not in tables(db):
        return {}
    found = {}
    stamp = now.astimezone(timezone.utc).isoformat()
    for pid, raw in db.execute('SELECT player_id,payload FROM minutes_trend_forecasts WHERE account_id=? AND season=? '
                               'AND tipoff>? AND captured_at<=? ORDER BY tipoff DESC', (account_id, season, stamp, stamp)):
        found[pid] = json.loads(raw)  # Descending, so the earliest upcoming game wins.
    return found


# -- scoring -------------------------------------------------------------------------------

def paired_gap(rows, model, other):
    """Mean of |model-actual| - |other-actual|; negative favours model. SE clusters on ET game day."""
    from .opportunity import paired_gap as clustered
    return clustered([{'day': r['day'], 'mean': r[model], 'v2_mean': r[other], 'actual': r['actual']} for r in rows])


def mae(rows, key, target='actual'):
    return round(sum(abs(r[key]-r[target]) for r in rows)/len(rows), 3) if rows else None


def frozen_rows(db, account_id, season, lines=None):
    """Frozen rows with a settled played box line; DNPs are counted, availability is scored elsewhere."""
    if 'minutes_trend_forecasts' not in tables(db):
        return [], 0
    lines = box_lines(db, account_id, season) if lines is None else lines
    opportunity = {k: v.get('opportunity_v1') for k, v in captures(db, account_id, season).items()}
    rows, dnp = [], 0
    for pid, event, raw in db.execute('SELECT player_id,event_id,payload FROM minutes_trend_forecasts '
                                      'WHERE account_id=? AND season=?', (account_id, season)):
        row = json.loads(raw)
        game = next((g for g in lines.get(pid, []) if g['event_id'] == event), None)
        if game is None or game['observed'] <= utc(row['captured_at']):
            continue
        if game['dnp'] or game['minutes'] <= 0:
            dnp += 1
            continue
        actual = points(game['stats'], row['scoring'])
        if actual is not None:
            rows.append({**row, 'actual': actual, 'minutes': game['minutes'], 'starter': game['starter'],
                         'opportunity_v1': opportunity.get((pid, row['day']))})
    return rows, dnp


def score(rows):
    paired = [r for r in rows if r.get('opportunity_v1') is not None]
    return {'rows': len(rows), 'days': len({r['day'] for r in rows}),
            'minutes_mae': {'trend': mae(rows, 'minutes_pred', 'minutes'), 'espn': mae(rows, 'projected_minutes', 'minutes')},
            'points_mae': {'trend': mae(rows, 'mean_if_play'), 'baseline': mae(rows, 'baseline_if_play')},
            'gap_vs_baseline': paired_gap(rows, 'mean_if_play', 'baseline_if_play'),
            'opportunity_rows': len(paired),
            'gap_vs_opportunity': paired_gap(paired, 'mean_if_play', 'opportunity_v1'),
            'returning': {'rows': sum(r['returning'] for r in rows),
                          'gap_vs_baseline': paired_gap([r for r in rows if r['returning']], 'mean_if_play', 'baseline_if_play')}}


def gate(rows):
    """Pre-registered in docs/minutes-trend.md. Readiness never promotes; the owner does."""
    reasons = []
    days = sorted({r['day'] for r in rows})
    span = (date.fromisoformat(days[-1])-date.fromisoformat(days[0])).days+1 if days else 0
    if len(rows) < GATE_ROWS:
        reasons.append(f'{len(rows)} of {GATE_ROWS} settled played rows')
    if span < GATE_DAYS:
        reasons.append(f'{span} of {GATE_DAYS} calendar days')
    later = []
    if days:
        split = (date.fromisoformat(days[0])+timedelta(days=span//2)).isoformat()
        later = [r for r in rows if r['day'] >= split]
    gap = paired_gap(later, 'mean_if_play', 'baseline_if_play')
    if gap['high'] is None or gap['high'] >= 0:
        reasons.append('later-half points error does not clearly beat the baseline')
    paired = [r for r in rows if r.get('opportunity_v1') is not None]
    versus = paired_gap(paired, 'mean_if_play', 'opportunity_v1')
    if versus['mean'] is None or versus['mean'] > 0:
        reasons.append('does not match or beat opportunity-v1 on shared rows')
    return {'ready': not reasons, 'reasons': reasons, 'later_half_gap': gap, 'gap_vs_opportunity': versus}


def replay(db, account_id, season):
    """Walk-forward on existing pregame captures: each row refits on outcomes settled before its
    own capture, with history, shrink and FA bias as of that capture. Exploratory, never gate credit."""
    from .autopilot import fa_bias
    from .forecast_model import fit_shrink
    lines = box_lines(db, account_id, season)
    rows = panel(db, account_id, season, lines)
    context = team_context(db, account_id, season, lines)
    cache, scored = {}, []
    for r in rows:
        if not r['played'] or r['actual'] is None:
            continue
        cap = r['captured']
        if cap not in cache:
            bias = fa_bias(db, account_id, season, cap, r['scoring']) if r['scoring'] else {'status': 'thin'}
            cache[cap] = (fit(rows, cap), fit_shrink(db, account_id, season, as_of=cap.isoformat())['factor'],
                          bias['bias'] if bias['status'] == 'ok' else 0.0)
        fitted, shrink, bias = cache[cap]
        f = player_features(lines, r['pid'], r['tip'], cap, context)
        result = estimate(r['baseline'], r['projected_minutes'], f, fitted, shrink, bias if r['fa'] else 0.0)
        opp = r.get('opportunity_v1')
        scored.append({**result, **{k: f[k] for k in ('returning', 'games_missed', 'recent_games')}, 'day': r['day'],
                       'actual': r['actual'], 'minutes': r['minutes'], 'projected_minutes': r['projected_minutes'],
                       'fa': r['fa'], 'opportunity_v1': opp, 'fit_n': fitted['n']})
    days = sorted({r['day'] for r in scored})
    tested = [r for r in scored if r['fit_n'] > 0]
    later = [r for r in tested if days and r['day'] >= days[len(days)//2]]
    return {'basis': 'Read-only walk-forward on existing pregame captures; exploratory, no gate credit.',
            'all': score(scored), 'with_fit': score(tested), 'later_half': score(later),
            'fit_now': fit(rows), 'free_agents': score([r for r in tested if r['fa']])}


def report(db, *, with_replay=False):
    names = tables(db)
    leagues = db.execute('SELECT DISTINCT account_id,season FROM minutes_trend_forecasts').fetchall() if 'minutes_trend_forecasts' in names else []
    if with_replay and 'breakout_games' in names:
        leagues = sorted(set(leagues) | set(db.execute('SELECT DISTINCT account_id,season FROM breakout_games').fetchall()))
    results = []
    for account_id, season in leagues:
        rows, dnp = frozen_rows(db, account_id, season)
        result = {'season': season, 'frozen': score(rows), 'excluded_dnp': dnp, 'gate': gate(rows)}
        if with_replay:
            result['replay'] = replay(db, account_id, season)
        results.append(result)
    return {'version': VERSION, 'ready': any(r['gate']['ready'] for r in results), 'promote': False, 'leagues': results,
            'basis': 'Frozen pregame shadow rows scored on public box scores, played games only. '
                     'Baseline is the FA-corrected ESPN projection times the shared shrink; '
                     'readiness never promotes and the shadow reaches no live forecast.'}


def read_only_report(path=None, *, with_replay=False):
    from .backtest import read_only_db
    db = read_only_db(path)
    try:
        return report(db, with_replay=with_replay)
    finally:
        db.close()
