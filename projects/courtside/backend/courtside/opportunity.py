"""Shadow chain: P(play) x minutes if playing x points per minute. Never feeds a live forecast."""
import json
import math
from datetime import date, timedelta

from espn.lineup import OUT_STATUSES
from .backtest import read_only_db
from .decision_policy import player_age
from .forecast_model import ACTIVE_PLAY, DTD_PLAY, fit_shrink, play_probability
from .lab import entries, estimate, freeze, utc
from .outcomes import fetch_outcomes

VERSION = 'opportunity-v1'
CLOSE_VERSION = 'opportunity-v1-close'
VERSIONS = (VERSION, CLOSE_VERSION)
CLOSE_HOURS = 1.5
PRIORS = {'ACTIVE': ACTIVE_PLAY, 'DAY_TO_DAY': DTD_PLAY, 'OUT': .05}
PRIOR_GAMES = 20  # Availability prior, in pseudo-games at the prior rate.
MINUTES_PRIOR = 3600  # Ridge penalty: four games with 30 opened minutes before beta moves halfway.
GATE_ROWS, GATE_DAYS = 300, 21


def bucket(status):
    return 'OUT' if status in OUT_STATUSES else status if status == 'DAY_TO_DAY' else 'ACTIVE'


def cell(status, back_to_back, version):
    return f'{bucket(status)}|{int(bool(back_to_back))}|{version}'


def settled_rows(db, account_id, season, as_of=None):
    """Box-settled rows only; a row settled after as_of cannot affect that fit."""
    if 'played' not in {c[1] for c in db.execute('PRAGMA table_info(lab_forecasts)')}:
        return []
    rows = [{**json.loads(raw), 'actual': actual, 'played': played, 'minutes': minutes, 'settled_at': settled}
            for raw, actual, played, minutes, settled in db.execute(
                """SELECT payload,actual,played,minutes,settled_at FROM lab_forecasts
                   WHERE account_id=? AND season=? AND version IN (?,?) AND played IS NOT NULL""",
                (account_id, season, *VERSIONS))]
    return [r for r in rows if as_of is None or utc(r['settled_at']) <= utc(as_of)]


def posterior(prior, plays, n):
    mean = (prior*PRIOR_GAMES+plays)/(PRIOR_GAMES+n)
    margin = 1.645*math.sqrt(mean*(1-mean)/(PRIOR_GAMES+n+1))
    return {'mean': round(mean, 4), 'low': round(max(0, mean-margin), 4),
            'high': round(min(1, mean+margin), 4), 'n': n, 'plays': plays, 'prior': prior}


def ridge(pairs):
    """Opened minutes against the mean residual, so projection bias is not read as injury effect."""
    n = len(pairs)
    if n < 2:
        return {'beta': 0.0, 'n': n, 'n_opened': sum(x > 0 for x, _ in pairs), 'se': None}
    mean_x, mean_y = sum(x for x, _ in pairs)/n, sum(y for _, y in pairs)/n
    sxx = sum((x-mean_x)**2 for x, _ in pairs)
    sxy = sum((x-mean_x)*(y-mean_y) for x, y in pairs)
    beta = sxy/(sxx+MINUTES_PRIOR)
    rss = sum((y-mean_y-beta*(x-mean_x))**2 for x, y in pairs)
    leverage = sxx/(sxx+MINUTES_PRIOR)
    variance = rss/(n-1-2*leverage+leverage**2)
    return {'beta': round(beta, 4), 'n': n, 'n_opened': sum(x > 0 for x, _ in pairs),
            'se': round(math.sqrt(variance*sxx)/(sxx+MINUTES_PRIOR), 4)}


def fit(db, account_id, season, as_of=None):
    counts, pairs = {}, {v: [] for v in VERSIONS}
    for row in settled_rows(db, account_id, season, as_of):
        key = cell(row['injury_at_capture'], row['back_to_back'], row['version'])
        n, plays = counts.get(key, (0, 0))
        counts[key] = n+1, plays+row['played']
        if row['played'] and row['minutes'] is not None:
            pairs[row['version']].append((row['opened_minutes'], row['minutes']-row['adjusted_minutes']))
    return {'as_of': as_of, 'minutes': {v: ridge(p) for v, p in pairs.items()},
            'availability': {key: posterior(PRIORS[key.split('|')[0]], plays, n)
                             for key, (n, plays) in sorted(counts.items())}}


def out_teammates(player, pool):
    positions = set(player.get('eligibleSlots', [])).intersection(range(5))
    return [p for p in pool if p.get('id') != player.get('id') and p.get('proTeamId') == player.get('proTeamId')
            and p.get('injuryStatus') in OUT_STATUSES and positions.intersection(p.get('eligibleSlots', []))]


def predict(player, pool, season, version, fitted, shrink, day, now, hours, back_to_back):
    base = estimate(player, season)
    projected = (base or {}).get('projected_minutes')
    if not isinstance(projected, (int, float)) or not 0 < projected <= 48:
        return None
    status = player.get('injuryStatus')
    prior = PRIORS[bucket(status)]
    p_play = fitted['availability'].get(cell(status, back_to_back, version), {}).get('mean', prior)
    teammates = out_teammates(player, pool)
    opened = sum((estimate(p, season) or {}).get('projected_minutes') or 0 for p in teammates)
    beta = fitted['minutes'][version]['beta']
    minutes = max(0, min(48, base['adjusted_minutes']+beta*opened))
    ppm = base['baseline']/projected
    # Per-player v2 proxy; actual v2 also selects a lineup and excludes IR.
    v2 = play_probability(status, day.isoformat(), day.isoformat(), next_game=True)*max(0, base['baseline'])*shrink
    return {**base, 'projected_ppg': base['baseline'], 'hours_to_tip': round(hours, 2), 'back_to_back': back_to_back,
            'age': player_age(player, now), 'out_teammates': [p.get('fullName') for p in teammates],
            'opened_minutes': opened, 'prior_p': prior, 'p_play': p_play, 'beta_opened': beta,
            'fit_as_of': fitted['as_of'], 'shrink': shrink, 'minutes_if_play': round(minutes, 2),
            'ppm': round(ppm, 4), 'mean': round(p_play*minutes*ppm*shrink, 2), 'v2_mean': round(v2, 2)}


def teams_on_prior_day(store, day, games_for_day):
    """One public scoreboard read per date, kept across the five-minute collector runs."""
    prior = (day-timedelta(days=1)).isoformat()
    slates = store.get_preference('opportunity_slates', {})
    if prior not in slates:
        floor = (day-timedelta(days=3)).isoformat()
        slates = {d: t for d, t in slates.items() if d >= floor}
        slates[prior] = sorted(games_for_day(day-timedelta(days=1)))
        store.set_preference('opportunity_slates', slates)
    return set(slates[prior])


def capture(store, account, ours, period, day, payload, games, now, scoring, games_for_day, *, clock=None):
    scheduled = {t for t, g in games.items() if g.get('state') == 'pre' and utc(g['start']) > now}
    if not scheduled:
        return
    last_night = teams_on_prior_day(store, day, games_for_day)
    if clock:
        now = clock()
        scheduled = {t for t in scheduled if utc(games[t]['start']) > now}
    stamp = now.isoformat()
    fitted = fit(store.db, account['id'], account['season'], stamp)
    shrink = fit_shrink(store.db, account['id'], account['season'], as_of=stamp)['factor']
    pool = [e.get('playerPoolEntry', {}).get('player', {}) for e in entries(payload)]
    for team in payload.get('teams', []):
        for entry in team.get('roster', {}).get('entries', []):
            player = entry.get('playerPoolEntry', {}).get('player', {})
            if player.get('proTeamId') not in scheduled:
                continue
            game = games[player['proTeamId']]
            hours = (utc(game['start'])-now).total_seconds()/3600
            for version in VERSIONS if hours <= CLOSE_HOURS else VERSIONS[:1]:
                prediction = predict(player, pool, account['season'], version, fitted, shrink, day, now,
                                     hours, player['proTeamId'] in last_night)
                if prediction:
                    freeze(store, account, period, day, player, game, team.get('name'), team['id'] == ours,
                           entry.get('lineupSlotId'), now, scoring, version=version, prediction=prediction)


def settle(store, account, period, payload, games, now, *, outcomes_for_game=fetch_outcomes):
    """Public box only: absent from a completed box is a DNP, an unreadable box is nothing."""
    current = {e['playerId']: e.get('playerPoolEntry', {}).get('player', {}).get('proTeamId') for e in entries(payload)}
    boxes = {}
    key = (account['id'], account['season'], period)
    for pid, version, raw in store.db.execute(
            """SELECT player_id,version,payload FROM lab_forecasts WHERE account_id=? AND season=? AND period=?
               AND version IN (?,?) AND actual IS NULL AND outcome_source IS NULL""", (*key, *VERSIONS)).fetchall():
        saved = json.loads(raw)
        game = games.get(saved['pro_team_id'], {})
        event = game.get('event_id')
        if game.get('state') != 'post' or not event:
            continue
        if event not in boxes:
            try:
                boxes[event] = outcomes_for_game(event)
            except (OSError, ValueError, KeyError, TypeError):
                boxes[event] = {}
        box = boxes[event]
        if not box:
            continue
        result = box.get(pid)
        if result is None and not getattr(box, 'complete', True):
            continue
        if result is None and current.get(pid, saved['pro_team_id']) != saved['pro_team_id']:
            store.db.execute("UPDATE lab_forecasts SET outcome_source='voided_traded' WHERE account_id=? AND season=? AND period=? AND player_id=? AND version=?",
                             (*key, pid, version))
            continue
        if result is None or result['dnp']:
            actual, played, minutes, source = 0, 0, 0, 'confirmed_dnp'
        elif not result.get('unreadable') and all(i['stat_id'] in result['stats'] for i in saved['scoring']):
            actual = round(sum(result['stats'][i['stat_id']]*i['points'] for i in saved['scoring']), 2)
            played, minutes, source = 1, result.get('minutes'), 'public_boxscore'
        else:
            continue
        store.db.execute("""UPDATE lab_forecasts SET actual=?,settled_at=?,outcome_source=?,played=?,minutes=?
                            WHERE account_id=? AND season=? AND period=? AND player_id=? AND version=? AND actual IS NULL""",
                         (actual, now.isoformat(), source, played, minutes, *key, pid, version))
    store.db.commit()


def collect(store, account, ours, period, day, payload, games, now, scoring, *, live, games_for_day, outcomes_for_game, clock=None):
    """The shadow may stop on bad data, but it must never stop the minutes-v1 collector."""
    try:
        settle(store, account, period, payload, games, now, outcomes_for_game=outcomes_for_game)
        if live:
            capture(store, account, ours, period, day, payload, games, now, scoring, games_for_day, clock=clock)
    except (OSError, ValueError, KeyError, TypeError):
        store.set_preference('opportunity_status', {'error': 'Shadow capture skipped; minutes-v1 continued.',
                                                    'at': now.isoformat()})


def _mae(rows, key, target='actual'):
    return round(sum(abs(r[key]-r[target]) for r in rows)/len(rows), 3) if rows else None


def _proper(rows, key):
    if not rows:
        return {'brier': None, 'log_loss': None}
    clip = lambda p: min(1-1e-6, max(1e-6, p))
    return {'brier': round(sum((r[key]-r['played'])**2 for r in rows)/len(rows), 4),
            'log_loss': round(-sum(math.log(clip(r[key]) if r['played'] else 1-clip(r[key])) for r in rows)/len(rows), 4)}


def paired_gap(rows):
    """Chain minus v2 absolute error; negative favours the chain. SE clusters on game day."""
    if not rows:
        return {'mean': None, 'se': None, 'low': None, 'high': None, 'n': 0, 'days': 0}
    gaps = [(r['day'], abs(r['mean']-r['actual'])-abs(r['v2_mean']-r['actual'])) for r in rows]
    mean = sum(g for _, g in gaps)/len(gaps)
    clusters = {}
    for day, gap in gaps:
        clusters[day] = clusters.get(day, 0)+gap-mean
    result = {'mean': round(mean, 3), 'se': None, 'low': None, 'high': None, 'n': len(gaps), 'days': len(clusters)}
    if len(clusters) > 1:
        se = math.sqrt(sum(s*s for s in clusters.values())*len(clusters)/(len(clusters)-1))/len(gaps)
        result.update(se=round(se, 3), low=round(mean-1.96*se, 3), high=round(mean+1.96*se, 3))
    return result


def gate(rows):
    reasons = ['v2 proxy does not represent live lineup selection, including OUT and IR exclusions']
    days = sorted({r['day'] for r in rows})
    span = (date.fromisoformat(days[-1])-date.fromisoformat(days[0])).days+1 if days else 0
    if len(rows) < GATE_ROWS:
        reasons.append(f'{len(rows)} of {GATE_ROWS} settled rows')
    if span < GATE_DAYS:
        reasons.append(f'{span} of {GATE_DAYS} calendar days')
    later = []
    if rows:
        split = date.fromisoformat(days[0]) + timedelta(days=span//2)
        later = [r for r in rows if date.fromisoformat(r['day']) >= split]
    gap = paired_gap(later)
    if gap['high'] is None or gap['high'] >= 0:
        reasons.append('later-half points error does not clearly beat v2')
    return {'promote': not reasons, 'reasons': reasons, 'later_half_gap': gap}


def score(rows):
    played = [r for r in rows if r['played'] and r['minutes'] is not None]
    return {'rows': len(rows), 'availability': {'frozen_fit': _proper(rows, 'p_play'), 'constants': _proper(rows, 'prior_p')},
            'minutes_mae': {'adjusted': _mae(played, 'adjusted_minutes', 'minutes'),
                            'chain': _mae(played, 'minutes_if_play', 'minutes')},
            'points_mae': {'chain': _mae(rows, 'mean'), 'v2': _mae(rows, 'v2_mean'), 'espn_baseline': _mae(rows, 'baseline')},
            'paired_gap': paired_gap(rows), 'gate': gate(rows)}


def report(db):
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    leagues = db.execute('SELECT DISTINCT account_id,season FROM lab_forecasts WHERE version IN (?,?)', VERSIONS).fetchall() if 'lab_forecasts' in tables else []
    results = []
    for account_id, season in leagues:
        rows = settled_rows(db, account_id, season)
        results.append({'season': season, 'fit': fit(db, account_id, season),
                        'horizons': {v: score([r for r in rows if r['version'] == v]) for v in VERSIONS}})
    return {'version': VERSION, 'promote': False if not results else any(h['gate']['promote'] for r in results for h in r['horizons'].values()),
            'leagues': results,
            'basis': 'Frozen pregame shadow rows scored on public box scores. v2_mean is a per-player proxy, not the live selected lineup; promotion is blocked until a comparable live baseline is available.'}


def read_only_report(path=None):
    db = read_only_db(path)
    try:
        return report(db)
    finally:
        db.close()
