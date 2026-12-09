"""playbook-v1: learn how this league plays and freeze our speculative bets. Read-only, display only.

Snipe: every rival add since the first saved free-agent pool is ranked under a few rules on the last
pool we saved before it, so the rule that predicts rivals' picks is measured, not assumed. The board
ranks today's pool by the best rule and marks players our own plan also wants.

Flier: free agents whose minutes run above ESPN's projection for a reason that should last (no
borrowed role, shooting luck or tiny sample flag in fraud watch's saved run), frozen once a Pacific
day with every other free agent as the control, scored after HORIZON on points per game over ESPN's
baseline. Reads minutes-trend's and fraud watch's saved tables by SQL; imports neither. No forecast,
lineup, autopilot or trade path imports this; it authorizes nothing (docs/playbook.md).
"""
import json
import statistics
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from . import saved_evidence
from .autopilot import LASTING, ROLLED, absence_signals, lasting, reevaluation_days  # noqa: F401 (shared rule)

VERSION = 'playbook-v1'
TABLE = 'playbook_freezes'
BOARD_TABLE = 'playbook_board_freezes'
BOARD_HORIZON = timedelta(days=7)
_FAR = datetime(9999, 1, 1, tzinfo=timezone.utc)
PACIFIC = ZoneInfo('America/Los_Angeles')
STALE = timedelta(hours=6)        # A pool older than this before an add says nothing about it.
HORIZON = timedelta(days=14)
RISE = 1.10                       # Predicted minutes at least 10% over ESPN's projected minutes.
FLIERS = 3
FLOOR = 15.0                      # App rule: a flier must project at least this many points per game played.
DISQUALIFY = {'borrowed_role', 'shooting_luck', 'tiny_sample'}
ADDS = {'ADD', 'WAIVER ADD'}
HERD = 5                          # The top of a rule's ranking: what a herd-following manager adds.
HERD_WINDOW = timedelta(days=7)
HERD_MIN_AGE = timedelta(days=2)  # A pool younger than this has too few games after it.


def _num(value):
    return value if isinstance(value, (int, float)) else 0.0


RULES = {
    'stream value': lambda p: _num(p.get('projection')) * _num(p.get('games_remaining_matchup')),
    'projection': lambda p: _num(p.get('projection')),
    'rising % owned': lambda p: _num(p.get('percent_change')),
    '% owned': lambda p: _num(p.get('percent_owned')),
}


def init(db):
    for table in (TABLE, BOARD_TABLE):
        db.execute(f'''CREATE TABLE IF NOT EXISTS {table} (
            account_id TEXT NOT NULL, season INTEGER NOT NULL, captured_at TEXT NOT NULL,
            scoring_date TEXT NOT NULL, matchup_id INTEGER NOT NULL,
            content_hash TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(account_id,season,captured_at))''')
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
                BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def _utc(stamp):
    return datetime.fromisoformat(stamp.replace('Z', '+00:00'))


def pools(db, account_id, season):
    """Saved free-agent pools oldest first: [(captured_at, [card])]."""
    return [(_utc(stamp), json.loads(raw).get('pool') or [])
            for stamp, raw in db.execute('SELECT captured_at,payload FROM free_agent_snapshots WHERE account_id=? '
                                         'AND season=? ORDER BY captured_at', (account_id, season))]


def rival_adds(db, account_id, season, ours, since):
    rows = []
    for raw, in db.execute('SELECT payload FROM league_activity WHERE account_id=? AND season=? ORDER BY occurred_at',
                           (account_id, season)):
        e = json.loads(raw)
        at = datetime.fromtimestamp(e['date'] / 1000, timezone.utc)
        if at < since:
            continue
        rows += [{'at': at, 'team_id': a['team_id'], 'id': a['player_id'], 'name': a.get('player'), 'kind': a['kind']}
                 for a in e.get('actions', []) if a.get('kind') in ADDS and a.get('team_id') != ours]
    return rows


def _rank(pool, pid, rule):
    target = next(p for p in pool if p['id'] == pid)
    return 1 + sum(rule(p) > rule(target) for p in pool)


def backtest(snapshots, adds):
    """Each rival add ranked on the last pool saved before it, under every rule."""
    rows = []
    stamps = [s for s, _ in snapshots]
    for add in adds:
        before = [i for i, s in enumerate(stamps) if s < add['at']]
        if not before or add['at'] - stamps[before[-1]] > STALE:
            rows.append({**add, 'status': 'no fresh pool'})
            continue
        stamp, cards = snapshots[before[-1]]
        status = 'WAIVERS' if add['kind'] == 'WAIVER ADD' else 'FREEAGENT'
        pool = [p for p in cards if p.get('injury') != 'OUT' and p.get('status') == status] or cards
        if not any(p['id'] == add['id'] for p in pool):
            rows.append({**add, 'status': 'outside saved pool'})
            continue
        rows.append({**add, 'status': 'ranked', 'pool': len(pool), 'pool_at': stamp.isoformat(),
                     'ranks': {name: _rank(pool, add['id'], rule) for name, rule in RULES.items()}})
    return rows


def hit_rates(rows, teams=None):
    ranked = [r for r in rows if r['status'] == 'ranked' and (teams is None or r['team_id'] in teams)]
    if not ranked:
        return None
    out = {'adds': len(ranked), 'random': {k: round(statistics.mean(min(k, r['pool']) / r['pool'] for r in ranked), 3)
                                           for k in (1, 3, 5)}}
    for name in RULES:
        ranks = [r['ranks'][name] for r in ranked]
        out[name] = {**{k: round(sum(x <= k for x in ranks) / len(ranks), 3) for k in (1, 3, 5)},
                     'median_rank': statistics.median(ranks)}
    return out


def best_rule(rates):
    return max(RULES, key=lambda name: (rates[name][5], rates[name][3], rates[name][1], -rates[name]['median_rank'])) \
        if rates else 'stream value'


def board(cards, rule, ours, k=8):
    """Today's pool ranked by the rule that best predicted rivals; marks our own planned adds."""
    pool = [p for p in cards if p.get('injury') != 'OUT']
    pool.sort(key=lambda p: -RULES[rule](p))
    return [{'id': p['id'], 'name': p['name'], 'status': p.get('status'), 'score': round(RULES[rule](p), 1),
             'projection': p.get('projection'), 'games_left': p.get('games_remaining_matchup'),
             'percent_owned': p.get('percent_owned'), 'percent_change': p.get('percent_change'),
             'contested': p['id'] in ours} for p in pool[:k]]


def snipe(db, account_id, season, ours_team, planned):
    snapshots = pools(db, account_id, season)
    if not snapshots:
        return {'status': 'blocked', 'blocked_reason': 'no saved free-agent pools'}
    rows = backtest(snapshots, rival_adds(db, account_id, season, ours_team, snapshots[0][0]))
    rates = hit_rates(rows)
    by_team = {}
    for tid in sorted({r['team_id'] for r in rows}):
        team = hit_rates(rows, {tid})
        if team:
            by_team[tid] = team
    rule = best_rule(rates)
    return {'status': 'ok', 'since': snapshots[0][0].isoformat(), 'rates': rates, 'by_team': by_team,
            'best_rule': rule, 'skipped': {s: sum(r['status'] == s for r in rows) for s in ('no fresh pool', 'outside saved pool')},
            'board': board(snapshots[-1][1], rule, planned), 'board_at': snapshots[-1][0].isoformat(), 'adds': rows}


# -- fliers --------------------------------------------------------------------------------------

def latest_minutes(db, account_id, season, now, within=timedelta(hours=36)):
    """Each player's newest minutes-trend freeze captured in the last `within`."""
    rows = {}
    for raw, in db.execute('SELECT payload FROM minutes_trend_forecasts WHERE account_id=? AND season=? AND captured_at>=? '
                           'ORDER BY captured_at', (account_id, season, (now - within).isoformat())):
        p = json.loads(raw)
        rows[p['player_id']] = p
    return rows


def latest_flags(db):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='fraud_watch_runs'").fetchone():
        return {}
    row = db.execute('SELECT payload FROM fraud_watch_runs ORDER BY seq DESC LIMIT 1').fetchone()
    return {int(k): v.get('flags') or [] for k, v in json.loads(row[0]).get('players', {}).items()} if row else {}


def latest_borrowed(db):
    """Fraud watch's newest daily borrowed-role evidence: {player_id: (day, evidence)}."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='fraud_watch_freezes'").fetchone():
        return {}
    day = db.execute('SELECT MAX(day) FROM fraud_watch_freezes').fetchone()[0]
    out = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM fraud_watch_freezes WHERE day=?', (day,)):
        flag = (json.loads(raw).get('flags') or {}).get('borrowed_role')
        if isinstance(flag, dict):
            out[pid] = (day, flag.get('evidence') or {})
    return out


def fliers(minutes, flags, borrowed=None, signals=None):
    """Free agents, each with why he qualifies or not; risers sorted by minutes-based edge over ESPN.
    A borrowed role whose absent teammates stay out LASTING days or more does not disqualify; the row says so."""
    borrowed = borrowed or {}
    rows = []
    for p in minutes.values():
        if p.get('availability') not in {'FREEAGENT', 'WAIVERS'} or p.get('injury_at_capture') == 'OUT':
            continue
        espn, pred = p.get('projected_minutes'), p.get('minutes_pred')
        if not espn or pred is None or p.get('mean_if_play') is None or p.get('baseline_if_play') is None:
            continue
        ratio = pred / espn
        bad = sorted(set(flags.get(p['player_id'], ())) & DISQUALIFY)
        lasts = lasting(*borrowed[p['player_id']], signals) if 'borrowed_role' in bad and p['player_id'] in borrowed else None
        if lasts:
            bad.remove('borrowed_role')
        rising = ratio >= RISE and (p.get('recent3_minutes') or 0) >= (p.get('recent_minutes') or 0) and p.get('recent_games', 0) >= 3
        rows.append({'id': p['player_id'], 'name': p['name'], 'availability': p['availability'],
                     'minutes': round(pred, 1), 'espn_minutes': espn, 'ratio': round(ratio, 2),
                     'recent3_minutes': round(p.get('recent3_minutes') or 0, 1),
                     'mean': round(p['mean_if_play'], 1), 'baseline': round(p['baseline_if_play'], 1),
                     'edge': round(p['mean_if_play'] - p['baseline_if_play'], 1),
                     'flags': bad, 'lasting_borrow': lasts[0] if lasts else None,
                     'lasting_triggers': lasts[1] if lasts else [], 'riser': rising and not bad and p['mean_if_play'] >= FLOOR})
    rows.sort(key=lambda r: (not r['riser'], -r['mean']))
    return rows


def capture(store, now=None):
    """One flier freeze per Pacific day: the top risers and every other free agent as the control."""
    now = now or datetime.now(timezone.utc)
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'status': 'skipped', 'reason': 'one connected account is required'}
    account = {'id': accounts[0][0], 'season': accounts[0][1]}
    init(store.db)
    day = now.astimezone(PACIFIC).date().isoformat()
    if store.db.execute(f'SELECT 1 FROM {TABLE} WHERE account_id=? AND season=? AND scoring_date=?',
                        (account['id'], account['season'], day)).fetchone():
        return {'status': 'current', 'day': day}
    rows = fliers(latest_minutes(store.db, account['id'], account['season'], now), latest_flags(store.db),
                  latest_borrowed(store.db), absence_signals(store.db, now))
    picks = [r for r in rows if r['riser']][:FLIERS]
    if not rows:
        return {'status': 'skipped', 'reason': 'no fresh minutes-trend freezes'}
    payload = {'version': VERSION, 'kind': 'flier', 'frozen_at': now.isoformat(), 'horizon_days': HORIZON.days,
               'fliers': picks, 'control': [r for r in rows if r not in picks]}
    saved_evidence.append(store.db, TABLE, account, now.isoformat(), day, 0, payload)
    return {'status': 'saved', 'day': day, 'fliers': [p['name'] for p in picks]}


def engine_view(db, account_id, season, before=None):
    """What our own planners said, from their newest saved rows: planned add ids (today's add-path steps and
    next week's plan) and the add-path candidates it weighed."""
    planned, weighed = set(), set()
    for table in ('add_path_plans', 'next_week_plans'):
        if not db.execute('SELECT 1 FROM sqlite_master WHERE name=?', (table,)).fetchone():
            continue
        row = db.execute(f'SELECT payload FROM {table} WHERE account_id=? AND season=? AND captured_at<=? '
                         'ORDER BY captured_at DESC LIMIT 1', (account_id, season, (before or _FAR).isoformat())).fetchone()
        if not row:
            continue
        p = json.loads(row[0])
        if table == 'add_path_plans':
            planned |= {(s.get('add') or {}).get('id') for s in (p.get('plan') or {}).get('steps') or []}
            weighed |= {c if isinstance(c, int) else c.get('id') for c in (p.get('pool') or {}).get('candidates') or []}
        else:
            planned |= {s.get('add_id') for s in p.get('steps') or []}
    return planned - {None}, weighed - {None}


def capture_board(store, now=None, backfill=False):
    """One snipe-board freeze per Pacific day: planned, passed with reason, or specifically unknown;
    the rest of the pool is the control. Scored after BOARD_HORIZON.
    backfill: an owner-run freeze as of a past `now`, from rows saved at or before it only; it says so."""
    now = now or datetime.now(timezone.utc)
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'status': 'skipped', 'reason': 'one connected account is required'}
    account = {'id': accounts[0][0], 'season': accounts[0][1]}
    init(store.db)
    day = now.astimezone(PACIFIC).date().isoformat()
    if store.db.execute(f'SELECT 1 FROM {BOARD_TABLE} WHERE account_id=? AND season=? AND scoring_date=?',
                        (account['id'], account['season'], day)).fetchone():
        return {'status': 'current', 'day': day}
    planned, _ = engine_view(store.db, account['id'], account['season'], now)
    snapshots = [(at, cards) for at, cards in pools(store.db, account['id'], account['season']) if at <= now]
    if not snapshots or now - snapshots[-1][0] > STALE:
        return {'status': 'skipped', 'reason': 'no fresh free-agent pool'}
    ours = _our_team(store)
    prior = [a for a in rival_adds(store.db, account['id'], account['season'], ours, snapshots[0][0]) if a['at'] < now]
    rule = best_rule(hit_rates(backtest(snapshots, prior)))
    cards = [p for p in snapshots[-1][1] if p.get('injury') != 'OUT']
    top = {b['id'] for b in board(cards, rule, planned)}
    from .board_verdict import verdicts
    saved = store.get_preference(f"radar:{account['id']}:{account['season']}", {})
    fresh_engine = saved.get('as_of') and _utc(saved['as_of']) <= now and now - _utc(saved['as_of']) <= STALE
    explanations = verdicts(saved, [p for p in cards if p['id'] in top]) if fresh_engine else {}
    def row(p):
        return {'id': p['id'], 'name': p['name'], 'projection': p.get('projection'), 'percent_change': p.get('percent_change'),
                'score': round(RULES[rule](p), 2),
                **explanations.get(p['id'], {'verdict': 'unknown', 'reason': 'Matching saved pickup snapshot unavailable.'})}
    payload = {'version': VERSION, 'kind': 'board', 'frozen_at': now.isoformat(), 'pool_at': snapshots[-1][0].isoformat(),
               **({'backfilled_at': datetime.now(timezone.utc).isoformat()} if backfill else {}),
               'rule': rule, 'horizon_days': BOARD_HORIZON.days, 'engine_at': saved.get('as_of') if fresh_engine else None,
               'board': sorted((row(p) for p in cards if p['id'] in top), key=lambda r: -r['score']),
               'control': [row(p) for p in cards if p['id'] not in top]}
    saved_evidence.append(store.db, BOARD_TABLE, account, now.isoformat(), day, 0, payload)
    return {'status': 'saved', 'day': day, 'board': [r['name'] for r in payload['board']]}


def _our_team(store):
    from .radar import report as radar_report
    return radar_report(store).get('our_team')


def score_board(db, account_id, season, now, lines, points, scoring, adds):
    """Each board freeze past its horizon: was each player taken by a rival, and did he beat his ESPN projection,
    against the control. adds: rival_adds rows. Board players our engine passed on are the Burries question."""
    init(db)
    out = []
    for stamp, raw in db.execute(f'SELECT captured_at,payload FROM {BOARD_TABLE} WHERE account_id=? AND season=? '
                                 'ORDER BY captured_at', (account_id, season)):
        freeze = json.loads(raw)
        start = _utc(stamp)
        end = start + timedelta(days=freeze['horizon_days'])
        row = {'frozen_at': stamp, 'rule': freeze['rule'], 'complete': now >= end, 'backfilled': 'backfilled_at' in freeze,
               'board': [{k: b.get(k) for k in ('name', 'verdict', 'reason', 'value', 'price_label')} for b in freeze['board']]}
        if row['complete']:
            taken = {a['id'] for a in adds if start <= a['at'] < end}
            def group(players):
                rows = []
                for p in players:
                    ppg, n = _after(lines.get(p['id'], []), start, end, points, scoring)
                    if ppg is not None and isinstance(p.get('projection'), (int, float)):
                        rows.append({'name': p['name'], 'verdict': p['verdict'],
                                     'reason': p.get('reason'), 'price_label': p.get('price_label'), 'value': p.get('value'), 'ppg': round(ppg, 1),
                                     'excess': round(ppg - p['projection'], 1), 'games': n, 'taken': p['id'] in taken})
                return rows
            board_rows, control = group(freeze['board']), group(freeze['control'])
            # pick-quality-v1 (research/pickups/protocol.json): our plan's adds in the same pool, from plan rows
            # saved at or before the freeze only.
            planned, _ = engine_view(db, account_id, season, start)
            ours = group([p for p in freeze['board'] + freeze['control'] if p['id'] in planned])
            mean = lambda rows, k: round(statistics.mean(r[k] for r in rows), 1) if rows else None
            row.update(ours=[{k: r[k] for k in ('name', 'ppg', 'excess', 'games')} for r in ours],
                       ours_ppg=mean(ours, 'ppg'), ours_excess=mean(ours, 'excess'),
                       board_ppg=mean(board_rows, 'ppg'), control_ppg=mean(control, 'ppg'))
            row.update(players=board_rows,
                       taken=sum(p['id'] in taken for p in freeze['board']), board_n=len(freeze['board']),
                       board_excess=round(statistics.mean(r['excess'] for r in board_rows), 1) if board_rows else None,
                       passed_excess=round(statistics.mean(r['excess'] for r in board_rows if r['verdict'] != 'planned'), 1)
                       if any(r['verdict'] != 'planned' for r in board_rows) else None,
                       control_excess=round(statistics.mean(r['excess'] for r in control), 1) if control else None,
                       control_n=len(control))
        out.append(row)
    return {'freezes': out, 'scored': sum(f['complete'] for f in out), 'pick_quality': pick_quality(out),
            'basis': f'Board frozen daily before the outcome; after {BOARD_HORIZON.days} days: rival adds of board players, '
                     "and points per played game over each card's ESPN projection, board against the rest of the pool."}


PICK_JUDGE = '2026-12-22'
PICK_LAST_FREEZE = '2026-12-21'
PICK_MIN = 20
PICK_BAR = 2.0


def pick_quality(freezes):
    """pick-quality-v1: board minus ours, pts/g, paired by freeze (research/pickups/protocol.json). Display only."""
    import random
    pairs = [f['board_ppg'] - f['ours_ppg'] for f in freezes
             if f.get('complete') and f['frozen_at'][:10] <= PICK_LAST_FREEZE
             and f.get('board_ppg') is not None and f.get('ours_ppg') is not None]
    out = {'version': 'pick-quality-v1', 'paired': len(pairs), 'judge_on': PICK_JUDGE, 'needs': PICK_MIN,
           'ours_better_days': sum(d < 0 for d in pairs)}
    if not pairs:
        return {**out, 'verdict': 'no paired freezes yet'}
    rng = random.Random(1121)
    draws = sorted(statistics.mean(rng.choices(pairs, k=len(pairs))) for _ in range(999))
    mean, low, high = statistics.mean(pairs), draws[49], draws[949]
    verdict = ('too few paired freezes' if len(pairs) < PICK_MIN else
               'crowd beats ours' if mean >= PICK_BAR and low > 0 else 'ours holds' if mean <= 0 else 'inconclusive')
    return {**out, 'board_minus_ours': round(mean, 1), 'interval_90': [round(low, 1), round(high, 1)], 'verdict': verdict}


def _after(lines, start, end, points, scoring):
    played = [g for g in lines if start < g['tip'] <= end and not g['dnp'] and g['minutes'] > 0]
    scored = [points(g['stats'], scoring) for g in played]
    return (sum(scored) / len(scored), len(scored)) if scored and None not in scored else (None, len(played))


def score(db, account_id, season, now, lines, points, scoring):
    """Each freeze past its horizon: points per game over ESPN's baseline, fliers against the control."""
    init(db)
    weeks = []
    for stamp, raw in db.execute(f'SELECT captured_at,payload FROM {TABLE} WHERE account_id=? AND season=? ORDER BY captured_at',
                                 (account_id, season)):
        freeze = json.loads(raw)
        start = _utc(stamp)
        end = start + timedelta(days=freeze['horizon_days'])
        row = {'frozen_at': stamp, 'fliers': [f['name'] for f in freeze['fliers']], 'complete': now >= end}
        if row['complete']:
            def excess(group):
                out = []
                for f in group:
                    ppg, n = _after(lines.get(f['id'], []), start, end, points, scoring)
                    if ppg is not None:
                        out.append({'name': f['name'], 'excess': round(ppg - f['baseline'], 1), 'games': n})
                return out
            fl, ctl = excess(freeze['fliers']), excess(freeze['control'])
            row.update(flier_rows=fl, flier_excess=round(statistics.mean(r['excess'] for r in fl), 1) if fl else None,
                       control_excess=round(statistics.mean(r['excess'] for r in ctl), 1) if ctl else None,
                       control_n=len(ctl))
        weeks.append(row)
    return {'version': VERSION, 'freezes': weeks, 'scored': sum(w['complete'] for w in weeks),
            'basis': 'Points per played game over the frozen ESPN baseline in the 14 days after each freeze; '
                     'fliers against every other free agent frozen the same day. Unproven until enough freezes score.'}


def herd(snapshots, lines, points, scoring, now):
    """Are a rule's top picks better? The first pool of each Pacific day: each rule's top 5 against the rest of
    that pool, on points per played game and over ESPN's projection in the following week (or until now)."""
    seen, days = set(), []
    for stamp, cards in snapshots:
        day = stamp.astimezone(PACIFIC).date()
        if day in seen or now - stamp < HERD_MIN_AGE:
            continue
        seen.add(day)
        pool = [p for p in cards if p.get('injury') != 'OUT']
        end = min(stamp + HERD_WINDOW, now)
        after = {}
        for p in pool:
            ppg, n = _after(lines.get(p['id'], []), stamp, end, points, scoring)
            if ppg is not None and isinstance(p.get('projection'), (int, float)):
                after[p['id']] = {'ppg': ppg, 'excess': ppg - p['projection'], 'games': n}
        row = {'day': day.isoformat(), 'pool': len(pool), 'scored': len(after), 'rules': {}}
        for name, rule in RULES.items():
            ranked = sorted(pool, key=lambda p: -rule(p))
            top = [after[p['id']] for p in ranked[:HERD] if p['id'] in after]
            rest = [after[p['id']] for p in ranked[HERD:] if p['id'] in after]
            if top and rest:
                row['rules'][name] = {g: {k: round(statistics.mean(x[k] for x in grp), 1) for k in ('ppg', 'excess')}
                                      | {'n': len(grp)} for g, grp in (('top', top), ('rest', rest))}
        days.append(row)
    summary = {}
    for name in RULES:
        rows = [d['rules'][name] for d in days if name in d['rules']]
        if rows:
            summary[name] = {'days': len(rows),
                             **{f'{g}_{k}': round(statistics.mean(r[g][k] for r in rows), 1)
                                for g in ('top', 'rest') for k in ('ppg', 'excess')},
                             'top_wins': sum(r['top']['ppg'] > r['rest']['ppg'] for r in rows)}
    return {'days': days, 'summary': summary,
            'basis': f'First saved pool of each Pacific day, at least {HERD_MIN_AGE.days} days old, OUT excluded. Points per '
                     f'played game in the next {HERD_WINDOW.days} days (or until now); excess is over the card\'s ESPN '
                     'projection. Days overlap, so they are not independent.'}


LEAD_WINDOW = timedelta(days=14)
WANT = {'add', 'stream', 'buy'}


def pundit_lead(db, account_id, season, since):
    """Were the pundits ahead of this league? Each creator's first add/stream/buy take on a player, against the
    league's first add of him within 14 days either side: ahead (the league followed), behind (the league moved
    first) or not followed. Reads pundit_takes and league_activity by SQL."""
    from .pundit_sentiment import category_only

    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='pundit_takes'").fetchone():
        return None
    adds = {}
    for raw, in db.execute('SELECT payload FROM league_activity WHERE account_id=? AND season=? ORDER BY occurred_at',
                           (account_id, season)):
        e = json.loads(raw)
        at = datetime.fromtimestamp(e['date'] / 1000, timezone.utc)
        for a in e.get('actions', []):
            if a.get('kind') in ADDS and at >= since:
                adds.setdefault(a['player_id'], []).append((at, a['team_id']))
    first = {}
    for creator, pid, stamp, raw in db.execute('SELECT creator,player_id,published_at,payload FROM pundit_takes '
                                               'WHERE player_id IS NOT NULL ORDER BY published_at'):
        take = json.loads(raw)
        at = _utc(stamp)
        if take.get('stance') in WANT and at >= since - LEAD_WINDOW and not category_only(take):
            first.setdefault((creator, pid), (at, take.get('player_name')))
    rows = []
    for (creator, pid), (at, name) in first.items():
        near = [(a, t) for a, t in adds.get(pid, []) if abs(a - at) <= LEAD_WINDOW]
        add_at, team = min(near) if near else (None, None)
        rows.append({'creator': creator, 'player_id': pid, 'name': name, 'take_at': at.isoformat(),
                     'add_at': add_at.isoformat() if add_at else None, 'team_id': team,
                     'lead_hours': round((add_at - at).total_seconds() / 3600, 1) if add_at else None,
                     'verdict': 'not followed' if add_at is None else 'ahead' if add_at > at else 'behind'})
    creators = {}
    for r in rows:
        c = creators.setdefault(r['creator'], {'takes': 0, 'ahead': 0, 'behind': 0, 'not followed': 0, 'leads': []})
        c['takes'] += 1
        c[r['verdict']] += 1
        if r['lead_hours'] is not None:
            c['leads'].append(r['lead_hours'])
    for c in creators.values():
        leads = c.pop('leads')
        c['median_lead_hours'] = statistics.median(leads) if leads else None
    return {'since': since.isoformat(), 'creators': creators, 'takes': rows,
            'basis': f"Each creator's first add/stream/buy take per player; the league's first add within "
                     f"{LEAD_WINDOW.days} days either side. Lead = add time minus take time (positive: the pundit was first). "
                     'Our feeds poll every 30 minutes; a creator we do not follow cannot be ahead here.'}


# -- text ----------------------------------------------------------------------------------------

def _pct(x):
    return f'{100 * x:>3.0f}%'


def text(snipes, flier_rows, teams, scored=None, herded=None, lead=None, boards=None):
    lines = []
    if snipes['status'] != 'ok':
        lines.append(f"snipe blocked: {snipes['blocked_reason']}")
    else:
        r = snipes['rates']
        lines.append(f"Snipe backtest · rival adds since {snipes['since'][:10]} ranked on the last saved pool before each")
        if r:
            lines.append(f"  {r['adds']} adds ranked · skipped: {snipes['skipped']}")
            lines.append(f"  {'rule':<16} {'top1':>5} {'top3':>5} {'top5':>5}  {'median rank':>11}")
            lines.append(f"  {'random pick':<16} {_pct(r['random'][1]):>5} {_pct(r['random'][3]):>5} {_pct(r['random'][5]):>5}")
            for name in RULES:
                x = r[name]
                lines.append(f"  {name:<16} {_pct(x[1]):>5} {_pct(x[3]):>5} {_pct(x[5]):>5}  {x['median_rank']:>11}  "
                             f"{'█' * round(20 * x[5])}")
            lines.append('  by team (top-5 under the best rule, adds ranked):')
            for tid, x in sorted(snipes['by_team'].items(), key=lambda kv: -kv[1]['adds']):
                lines.append(f"    {teams.get(tid, tid)!s:<28} {x['adds']:>3} adds  top5 {_pct(x[snipes['best_rule']][5])}")
        lines.append(f"Snipe board · {snipes['board_at'][:16]} pool by '{snipes['best_rule']}' (what rivals take next)")
        for b in snipes['board']:
            lines.append(f"  {b['name'][:24]:<24} {b['status'] or '':<9} score {b['score']:>6}  owned {b['percent_owned'] or 0:>5.1f}% "
                         f"({b['percent_change'] or 0:+.1f})  games left {b['games_left']}" + ('  ◆ also our plan: move first' if b['contested'] else ''))
    if herded and herded['summary']:
        lines.append(f"Are the herd's picks better? Each rule's top {HERD} vs the rest of the same pool, next {HERD_WINDOW.days} days")
        lines.append(f"  {'rule':<16} {'days':>4} {'top pts/g':>9} {'rest':>6} {'top vs ESPN':>11} {'rest':>6}  top better")
        for name, x in herded['summary'].items():
            lines.append(f"  {name:<16} {x['days']:>4} {x['top_ppg']:>9} {x['rest_ppg']:>6} {x['top_excess']:>+11.1f} "
                         f"{x['rest_excess']:>+6.1f}  {x['top_wins']}/{x['days']} days")
        lines.append(f"  {herded['basis']}")
    if lead and lead['creators']:
        lines.append(f"Pundits vs this league · since {lead['since'][:10]}, first add/stream/buy take per player")
        lines.append(f"  {'creator':<30} {'takes':>5} {'ahead':>5} {'behind':>6} {'unfollowed':>10}  median lead")
        for name, c in sorted(lead['creators'].items(), key=lambda kv: -kv[1]['ahead']):
            med = f"{c['median_lead_hours']:+.0f}h" if c['median_lead_hours'] is not None else '–'
            lines.append(f"  {name[:30]:<30} {c['takes']:>5} {c['ahead']:>5} {c['behind']:>6} {c['not followed']:>10}  {med:>8}  "
                         f"{'▲' * c['ahead']}{'▽' * c['behind']}")
        for r in [r for r in lead['takes'] if r['verdict'] == 'ahead'][-12:]:
            lines.append(f"    ▲ {r['creator'][:22]:<22} {r['name'] or r['player_id']!s:<24} {r['take_at'][5:16]} → "
                         f"{teams.get(r['team_id'], r['team_id'])} {r['add_at'][5:16]} ({r['lead_hours']:+.0f}h)")
        lines.append(f"  (newest 12 ahead takes; --json for all) {lead['basis']}")
    if boards and boards['freezes']:
        lines.append(f"Board scorecard · {boards['scored']} of {len(boards['freezes'])} daily freezes past {BOARD_HORIZON.days} days")
        for f in boards['freezes']:
            f = {**f, 'frozen_at': _utc(f['frozen_at']).astimezone(PACIFIC).date().isoformat()}
            if f['complete']:
                lines.append(f"  {f['frozen_at'][:10]}{' (backfilled)' if f['backfilled'] else ''} taken by rivals {f['taken']}/{f['board_n']} · over ESPN: board "
                             f"{f['board_excess']}, engine passed {f['passed_excess']}, rest {f['control_excess']} (n={f['control_n']})")
                if f.get('ours') is not None:
                    lines.append(f"    our plan's adds {f['ours_ppg']} pts/g · board {f['board_ppg']} · rest {f['control_ppg']}"
                                 + (f" ({', '.join(r['name'] for r in f['ours'])})" if f['ours'] else ' (none in the pool)'))
                for r in f['players']:
                    lines.append(f"    {r['name'][:22]:<22} {r['verdict']:<11} {r['ppg']:>5} pts/g ({r['excess']:+.1f})"
                                 f"{'  taken' if r['taken'] else ''}")
                    if r.get('reason'):
                        lines.append(f"      {r['reason']}{'; ' + r['price_label'] if r.get('price_label') else ''}")
            else:
                lines.append(f"  {f['frozen_at'][:10]}{' (backfilled from saved rows)' if f['backfilled'] else ''} pending · " + ', '.join(f"{b['name']} ({b['verdict']}: {b.get('reason') or 'legacy freeze'}{'; ' + b['price_label'] if b.get('price_label') else ''})" for b in f['board']))
    pq = (boards or {}).get('pick_quality')
    if pq:
        line = (f"pick-quality-v1 · board minus our plan's adds {pq['board_minus_ours']:+.1f} pts/g, 90% {pq['interval_90']}, "
                f"ours better {pq['ours_better_days']}/{pq['paired']} days" if pq['paired'] else 'no paired freezes yet')
        lines.append(f"{line} · {pq['verdict']} · look on {pq['paired']} of {pq['needs']} paired freezes · judge {pq['judge_on']}")
    risers = [f for f in flier_rows if f['riser']]
    lines.append(f"Flier candidates · minutes ≥{RISE:.0%} of ESPN's, still rising, ≥{FLOOR:g} pts/g, no shooting luck/tiny sample, "
                 f"a borrowed role only if the teammate may be out {LASTING}+ days (official date, date rolled {ROLLED}x, re-evaluation; severity and timeline unpromoted)")
    for f in risers[:8]:
        lines.append(f"  {f['name'][:24]:<24} min {f['minutes']:>5} vs ESPN {f['espn_minutes']:>5} ({f['ratio']:.2f}x)  "
                     f"pts/g {f['mean']:>5} vs ESPN {f['baseline']:>5} ({f['edge']:+.1f})"
                     + (f"  lasting borrow: {f['lasting_borrow']}" if f.get('lasting_borrow') else ''))
    if not risers:
        lines.append('  none today')
    for f in [f for f in flier_rows if not f['riser'] and not f['flags'] and f['ratio'] >= RISE and f['mean'] < FLOOR][:3]:
        lines.append(f"  · {f['name'][:22]:<22} {f['ratio']:.2f}x minutes but {f['mean']} pts/g, under the floor"
                     + (f" (lasting borrow: {f['lasting_borrow']})" if f.get('lasting_borrow') else ''))
    blocked = [f for f in flier_rows if not f['riser'] and f['ratio'] >= RISE and f['flags']][:5]
    for f in blocked:
        lines.append(f"  ✕ {f['name'][:22]:<22} {f['ratio']:.2f}x minutes but {', '.join(f['flags'])}")
    if scored is not None:
        lines.append(f"Flier scorecard · {scored['scored']} of {len(scored['freezes'])} freezes past 14 days")
        for w in scored['freezes']:
            if w['complete']:
                lines.append(f"  {w['frozen_at'][:10]} fliers {w['flier_excess']} vs control {w['control_excess']} (n={w['control_n']}) pts/g over ESPN")
    lines.append('Display only, unproven (docs/playbook.md). A snipe or deny spends a shared add; this authorizes nothing.')
    return '\n'.join(lines)
