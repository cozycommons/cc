"""stash-board-v1: injured or away players on rival rosters, free agency or waivers worth a roster spot.

Owner, 2026-11-14: "see if any injured players or people who want to be traded are worth picking up, if they're
on a roster and people may want to drop them but our statistics say they're good". Preregistered in
research/stash/protocol.json before the first freeze. Unproven and display only: no forecast, lineup,
autopilot, gate, trade or publish path reads it, and nothing it shows authorizes a transaction. Adds and drops
still need the owner's explicit yes on the exact move (AGENTS.md).

Every input is saved data read by SQL or the saved snapshots: Radar (free agents, waivers, our roster, IR slot),
the latest season replay's rosters, the trade workbench (our values and market-heat-v3's perceived values),
news-watch classes, absence-v1 records and the official report, games-missed-v2.1 freezes, rival-spots-v1's next
drop, the saved trade board (acceptance-v1) and limbo's frozen curves and saved LLM rubric weights.

Return curves. Away or trade request: limbo-v1.1's similar curve, with limbo-llm-weights-v1's saved anonymized
weights when they are complete and stable, else the hand kernel; other away spells use limbo's pooled `away`
curve. Injury: absence-v1's pooled games-missed distribution (the diagnosis prior failed its bar, so no diagnosis
group), conditioned on games already missed; past its 30-game cap the curve is unknown. A reported return date
from news-watch or ESPN is shown beside it, never mixed in.

Keep value is limbo's H (expected points back through season end at the corrected value x durability, plus
march-v1.1's weighted term when he is back by March) against C, a bench spot at the replacement level. Stash-now
rows also carry `courtside whatif` for the exact add with its chosen drop, never value x games by hand.
"""
import json
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from . import absence, limbo, returner

VERSION = 'stash-board-v1'
PACIFIC = ZoneInfo('America/Los_Angeles')
OUT_STATUS = ('OUT', 'INJURY_RESERVE', 'SUSPENSION')
NEWS_LIMBO = ('away_from_team', 'suspended')
NEWS_OUT = ('out_extended', 'indefinite', 'season_ending')
OFFICIAL_AWAY = ('personal reasons', 'not with team')
LANE_TOP = 5
WATCH_KEY = 'stash_watches'
TABLE = 'stash_board_freezes'
GRADE_DAYS = (30, 60)
HEALTHY_PLAY = 0.97           # protocol: horizon-v1's ACTIVE rate for the replacement streamer
IR_SLOT, BENCH_SLOT = 13, 12


# ---- inputs ------------------------------------------------------------------------------------

def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _account(db):
    rows = db.execute('SELECT id,season FROM accounts').fetchall()
    return rows[0] if len(rows) == 1 else (None, None)


def _pref(db, key):
    row = db.execute('SELECT payload FROM preferences WHERE key=?', (key,)).fetchone()
    return json.loads(row[0]) if row else {}


def inputs(store, now):
    """Every saved input the board reads. Missing pieces come back empty, never as an error."""
    from . import out_starter, wire_watch
    db = store.db
    aid, season = _account(db)
    radar = out_starter.load(store) or {}
    stamp, teams = wire_watch.rosters(db, aid, season) if aid else (None, [])
    bench = wire_watch._bench(db, aid, season) if aid else {}
    tables = _tables(db)
    news = {}
    if 'news_classifications' in tables:
        for pid, raw in db.execute('SELECT player_id,payload FROM news_classifications ORDER BY seq'):
            news[pid] = json.loads(raw)
    official = []
    if 'absence_official' in tables:
        row = db.execute('SELECT payload FROM absence_official ORDER BY report_at DESC LIMIT 1').fetchone()
        official = json.loads(row[0]) if row else []
    durability = {}
    if 'games_missed_freezes' in tables:
        for pid, share in db.execute("SELECT pid,share FROM games_missed_freezes WHERE version='games-missed-v2.1' "
                                     "AND day=(SELECT max(day) FROM games_missed_freezes WHERE version='games-missed-v2.1')"):
            durability[pid] = share
    next_drop = {}
    if 'rival_spots_freezes' in tables:
        row = db.execute('SELECT payload FROM rival_spots_freezes ORDER BY captured_at DESC LIMIT 1').fetchone()
        for tid, team in (json.loads(row[0]).get('teams') or {}).items() if row else ():
            if team.get('next_turnover_id'):
                next_drop[int(tid)] = team['next_turnover_id']
    trades = _pref(db, f'trades:{aid}:{season}') if aid else {}
    feed, out_since, feed_start = _feed(db, tables)
    return {'feed': feed, 'out_since': out_since, 'feed_start': feed_start, 'corrected': _corrected(store),'account': (aid, season), 'radar': radar, 'rosters_at': stamp, 'teams': teams, 'bench': bench,
            'news': news, 'official': official, 'durability': durability, 'next_drop': next_drop, 'trades': trades,
            'absence': [r for r in limbo._absence_records(db, now) if r.get('role') != 'ours'],
            'hold_list': limbo._hold_list(db), 'model': limbo.load_model(), 'snaps': limbo.load_situations(),
            'box': _last_played(db, aid, season), 'games': _box_games(db, aid, season)}


def _corrected(store):
    """Free agents' values on autopilot's corrected basis (FA bias, minutes, pundit, fraud), from whatif's planning
    context; {} when it cannot load (then the private value is shown and labeled)."""
    from . import whatif
    try:
        _, _, ctx = whatif._load(store)
    except (whatif.Unavailable, KeyError, ValueError, TypeError):
        return {}
    return {c['id']: c['value'] for c in ctx.get('pool') or [] if isinstance(c.get('value'), (int, float))}


def _feed(db, tables):
    """The newest ESPN injury-feed snapshot ({pid: report}) and, per player listed Out now, the first snapshot of
    his current unbroken Out streak (a floor on how long he has been out: the archive starts late October), and the
    archive's first day, so a streak that starts there is known to be censored."""
    from . import injury_feed
    if injury_feed.TABLE not in tables:
        return {}, {}, None
    since, latest, start = {}, {}, None
    for (raw,) in db.execute(f'SELECT payload FROM {injury_feed.TABLE} ORDER BY observed_at'):
        snap = json.loads(raw)
        latest = injury_feed.reports(snap)
        day = snap['observed_at'][:10]
        start = start or day
        out = {pid for pid, r in latest.items() if (r.get('status') or '').lower() == 'out'}
        since = {pid: since.get(pid, day) for pid in out}
    return latest, since, start


def _box_games(db, aid, season):
    """Each player's played games this season as (minutes, league FPTS), oldest first: returner-v1's input."""
    from .fraud_watch import league_scoring
    from .minutes_trend import points
    scoring = league_scoring(db, aid, season) if aid else None
    if not scoring or 'breakout_games' not in _tables(db):
        return {}
    games = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (aid, season)):
        g = json.loads(raw)
        if g.get('dnp') or not g.get('minutes') or not g.get('tipoff') or not g.get('stats'):
            continue
        stats = {int(k): v for k, v in g['stats'].items()}
        games.setdefault(pid, []).append((g['tipoff'], float(g['minutes']), points(stats, scoring)))
    return {pid: [(m, f) for _, m, f in sorted(rows)] for pid, rows in games.items()}


def _last_played(db, aid, season):
    """Each player's last game with minutes, from the saved box lines (ET day)."""
    if not aid or 'breakout_games' not in _tables(db):
        return {}
    last = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (aid, season)):
        g = json.loads(raw)
        if g.get('dnp') or not g.get('minutes') or not g.get('tipoff'):
            continue
        day = datetime.fromisoformat(g['tipoff'].replace('Z', '+00:00')).astimezone(PACIFIC).date().isoformat()
        if day > last.get(pid, ''):
            last[pid] = day
    return last


# ---- the universe --------------------------------------------------------------------------------

def universe(data):
    """Rival-rostered, free-agent and waiver players who are out or away; ours are excluded."""
    radar, bench = data['radar'], data['bench']
    ours = bench.get('our_team_id')
    ours_ids = {p['id'] for p in radar.get('roster_review') or []}
    values = {p['id']: p for p in bench.get('players') or []}
    names = {t['id']: t['name'] for t in data['teams']}
    official = {absence.name_key(_flip(r['player'])): r for r in data['official']
                if r.get('status') == 'Out'}
    rows = {}

    def consider(card, where, team_id=None):
        pid = card['id']
        if pid in ours_ids or pid in rows:
            return
        news = data['news'].get(pid) or {}
        listing = official.get(absence.name_key(card['name'])) or {}
        reason = (listing.get('reason') or '').lower()
        feed = data['feed'].get(pid) or {}
        status = (card.get('injury') or '').upper()
        if (feed.get('status') or '').lower() == 'out':
            status = 'OUT'     # the feed is newer than a saved roster's or card's designation
        klass = news.get('status_class')
        away = klass in NEWS_LIMBO or any(w in reason for w in OFFICIAL_AWAY)
        if not (status in OUT_STATUS or klass in NEWS_OUT or away):
            return
        rows[pid] = {'id': pid, 'name': card['name'], 'where': where, 'team_id': team_id,
                     'team_name': names.get(team_id), 'pro_team': card.get('team') or card.get('pro_team'),
                     'espn': status or None, 'news_class': klass, 'news_return': news.get('expected_return'),
                     'espn_return': feed.get('return_date'), 'espn_type': feed.get('type'),
                     'news_summary': news.get('summary'), 'official_reason': listing.get('reason'),
                     'kind': 'limbo' if away else 'injury',
                     **_value(pid, where, card, values, data['corrected']),
                     'perceived': (values.get(pid) or {}).get('perceived_ppg', card.get('perceived_ppg')),
                     'public': (values.get(pid) or {}).get('public_ppg', card.get('public_ppg'))}

    for card in radar.get('available') or []:
        consider(card, 'waivers' if card.get('status') == 'WAIVERS' else 'free agent')
    for card in (radar.get('waivers') or {}).get('players') or []:
        consider(card, 'waivers')
    for team in data['teams']:
        if team['id'] == ours:
            continue
        for p in team['players']:
            consider({**p, 'injury': p.get('injury')}, 'rostered', team['id'])
    for rec in data['absence']:
        if rec['id'] not in rows and rec['id'] not in ours_ids:
            card = values.get(rec['id']) or {'id': rec['id'], 'name': rec['name']}
            consider({**card, 'id': rec['id'], 'name': rec['name'], 'injury': 'OUT'}, 'rostered')
    return list(rows.values())


def _value(pid, where, card, values, corrected):
    """Free agents and waivers: autopilot's corrected value; rostered: the workbench's private value."""
    if where != 'rostered' and pid in corrected:
        return {'value': round(corrected[pid], 2), 'value_basis': 'autopilot corrected'}
    private = (values.get(pid) or {}).get('private_ppg', card.get('private_ppg'))
    return {'value': private, 'value_basis': 'workbench private' if where == 'rostered' else 'private (not corrected)'}


def _flip(name):
    last, _, first = name.partition(', ')
    return f'{first} {last}'.strip() if first else name


# ---- return curves -------------------------------------------------------------------------------

def injury_curve(prior, missed, g):
    """absence-v1's pooled games-missed distribution, conditioned on games already missed (protocol)."""
    root = (prior or {}).get('groups', {}).get('')
    if not root or not root['n']:
        return None
    cap = len(root['hist']) - 1
    if missed >= cap:
        return {'status': f'past the prior\'s {cap}-game cap: unknown', 'n': root['n']}
    pmf = [c / root['n'] for c in root['hist']]
    tail = sum(pmf[missed + 1:])     # P(G > missed); the cap bucket means "cap or more"
    if tail <= 0:
        return None

    def back_by(days):
        games = missed + int(round(days * g))
        return min(1.0, sum(pmf[missed + 1:min(games, cap - 1) + 1]) / tail)
    return {'status': 'ok', 'n': root['n'], 'back_by': back_by, 'cap_games': cap,
            'beyond_cap': round(pmf[cap] / tail, 3)}


def limbo_curve(row, data, today):
    """The similar curve for a trade request (LLM rubric weights when saved and stable), else pooled away."""
    model, snaps = data['model'], data['snaps']
    news = data['news'].get(row['id']) or {}
    trade = 'trade' in (news.get('summary') or '').lower()
    if not trade or model is None:
        return (model or {}).get('curves', {}).get('away'), 'pooled away (official-report spells)', None
    cases = limbo.curve_cases(model)
    live = limbo.profile(model, row['name'], today) or {'initiator': 'player'}
    llm, used = None, 'hand kernel'
    if snaps:
        record = {'id': row['id'], 'name': row['name'], 'news': {'status_class': news.get('status_class')}}
        targets = limbo.live_targets(data['db'], record, news, model, snaps, today) if data.get('db') else None
        if targets:
            llm = limbo.llm_weights(data['db'], f"player:{row['id']}", targets, cases, snaps)
    if llm and not llm['unstable']:
        weights, used = llm['anon']['weights'], 'LLM rubric weights'
    else:
        weights = [limbo.weight(c, live) for c in cases]
        if llm:
            used = 'hand kernel (LLM weights unstable)'
    curve = limbo.fit_curve([(c['days'], c['horizon']) for c in cases], weights)
    closest = sorted(zip(cases, weights), key=lambda cw: (-cw[1], limbo.case_id(cw[0])))[:3]
    return curve, f'similar cases, {used}', [
        {'case': limbo.case_id(c), 'weight': w, 'outcome': f"back in {c['days']}d" if c['days'] is not None
         else 'not back that season'} for c, w in closest]


# ---- one row -----------------------------------------------------------------------------------

def assess(row, data, today, march_terms):
    g = (data['model'] or {}).get('g', 0.47)
    horizon = (limbo.SEASON_END - today).days
    r = ((data['hold_list'] or {}).get('replacement') or {}).get('level')
    value = row['value']
    if row['kind'] == 'injury':
        # returner-v1: his own box lines once back (exit game counted, or season average x the return ratio for
        # the expected absence), in place of an ESPN-anchored value that reads the injury games as a role change.
        reported = row.get('news_return') or row.get('espn_return')
        last_day = data['box'].get(row['id'])
        missed = (round(((date.fromisoformat(reported[:10]) - date.fromisoformat(last_day)).days - 1) * g)
                  if reported and last_day else None)
        back_value = returner.value((data.get('games') or {}).get(row['id']) or [], missed)
        if back_value:
            # Per played game -> per team game, the basis of the replacement level (autopilot.ros_value's play rate).
            from .learned import value as parameter_value
            value = round(back_value['value'] * parameter_value('active_play'), 2)
            row = {**row, 'value_before': row['value'], 'value_basis_before': row.get('value_basis'),
                   'value': value, 'value_basis': back_value['version'], 'value_rule': back_value['rule'],
                   'value_per_game': back_value['value']}
    share = data['durability'].get(row['id'])
    factor = None if share is None else _relative(share)
    after = None if value is None else round(value * (factor or 1.0), 2)
    last = data['box'].get(row['id'])
    since = data['out_since'].get(row['id'])
    # Days out: from his last saved box line, else the first Out listing of his current streak; never assumed 0.
    out_days = (max(0, (today - date.fromisoformat(last)).days - 1) if last else
                (today - date.fromisoformat(since)).days if since else None)
    row = {**row, 'durability_factor': None if factor is None else round(factor, 3),
           'durability': 'games-missed-v2.1' if factor is not None else 'unknown (x1.0)',
           'value_after': after, 'replacement': r, 'last_played': last, 'out_since': since, 'days_out': out_days}
    back = None
    if row['kind'] == 'limbo':
        curve, basis, closest = limbo_curve(row, data, today)
        row.update(curve_basis=basis, closest=closest)
        if curve:
            t = out_days or 0
            back = lambda d: limbo.p_back(curve, t + d, t)
    elif out_days is None:
        row.update(curve_basis='days out unknown (no box line or Out listing saved)', closest=None)
    elif not last and since and since == data.get('feed_start'):
        # No game this season and Out since our first feed snapshot: the absence began before our data (Butler,
        # ACL in January), so the streak is only a floor and the pooled short-absence curve would call him
        # nearly back. Leave the curve unknown; a reported date alone prices him.
        row.update(curve_basis=f'out since before our data ({since}), no game this season: curve unknown',
                   closest=None, censored=True)
    else:
        missed = int(round(out_days * g))
        curve = injury_curve(absence.load_prior(), missed, g)
        row.update(curve_basis=f'pooled absences (n {curve["n"]}), {missed} games missed so far' if curve else
                   'no pooled prior', closest=None, games_missed_so_far=missed)
        if curve and curve['status'] == 'ok':
            back = curve['back_by']
            row['beyond_cap'] = curve['beyond_cap']
        elif curve:
            row['curve_basis'] = curve['status']
    reported = row.get('news_return') or row.get('espn_return')
    row['reported_return'] = reported
    row['reported_by'] = 'news-watch' if row.get('news_return') else 'ESPN (provisional)' if reported else None
    if after is None or r is None:
        return {**row, 'p_back': None, 'H': None, 'C': None, 'edge': None, 'edge_reported': None,
                'status': 'unknown: no value or replacement saved'}
    cost = (horizon + 1) * r * g
    edge_reported = None
    if reported:
        first = max(0, (date.fromisoformat(reported[:10]) - today).days)
        edge_reported = round(max(0, horizon - first + 1) * after * g + march_terms.get(row['id'], 0.0) - cost, 1)
        row['ir_path'] = ir_path(row, data.get('ir'), today, horizon, after, g, r, march_terms.get(row['id'], 0.0))
    if back is None:
        # No curve: only a reported date prices him, labeled; nothing ranks on a guess.
        return {**row, 'p_back': None, 'H': None, 'C': round(cost, 1), 'edge': edge_reported,
                'edge_reported': edge_reported, 'edge_basis': 'reported date only' if reported else None,
                'status': 'reported date only' if reported else 'unknown: no return curve'}
    to_march = (date(today.year + (today.month >= 8), 3, 1) - today).days
    p = {str(d): round(back(d), 3) for d in (14, 30, 60)}
    p['march'] = round(back(to_march), 3)
    # limbo's H and C: expected points back through season end against a bench spot at the replacement level.
    held = sum(back(d) for d in range(0, horizon + 1)) * after * g
    term = march_terms.get(row['id'], 0.0) * p['march']
    keep = round(held + term, 1)
    edge = round(keep - cost, 1)
    # Rank on the more conservative of the curve and the reported date, so an optimistic pooled curve
    # never outranks a reported months-long absence (and the other way round).
    ranked = edge if edge_reported is None else min(edge, edge_reported)
    return {**row, 'p_back': p, 'H': keep, 'march_term': round(term, 1), 'C': round(cost, 1),
            'edge_curve': edge, 'edge_reported': edge_reported, 'edge': ranked,
            'edge_basis': 'curve' if edge_reported is None or edge <= edge_reported else 'reported date',
            'status': 'ok'}


def _relative(share):
    from . import games_missed
    return games_missed.relative_factor({'share': share})


# ---- market ------------------------------------------------------------------------------------

def market(row, data):
    """How likely a rival lets him go: rival-spots' next drop, his rank by ESPN projection on that roster
    (manager-revealed-preference-v1: keeps follow projections), and market-heat-v3's perceived value."""
    if row['where'] != 'rostered':
        return {'read': row['where']}
    team = next((t for t in data['teams'] if t['id'] == row['team_id']), None)
    public = {p['id']: p.get('public_ppg') for p in data['bench'].get('players') or []}
    ranked = sorted((p for p in (team or {}).get('players') or [] if public.get(p['id']) is not None),
                    key=lambda p: public[p['id']])
    bottom = [p['id'] for p in ranked[:3]]
    predicted = data['next_drop'].get(row['team_id']) == row['id']
    read = 'likely drop' if predicted else 'possible drop' if row['id'] in bottom else 'unlikely drop'
    return {'read': read, 'predicted_next_drop': predicted, 'bottom3_by_espn': row['id'] in bottom,
            'perceived': None if row['perceived'] is None else round(row['perceived'], 1),
            'espn': None if row['public'] is None else round(row['public'], 1)}


def our_ir(data, today):
    """When our IR slot is open: today if a slot is free, else the newest return date of whoever holds it
    (news-watch first, then ESPN's feed); None when that is unknown or the holder is healthy."""
    radar = data['radar']
    counts = (((radar.get('league_settings') or {}).get('rosterSettings') or {}).get('lineupSlotCounts') or {})
    slots = counts.get(str(IR_SLOT)) or 0
    held = [p for p in radar.get('roster_review') or [] if p.get('slot') == IR_SLOT]
    if not slots:
        return None
    if len(held) < slots:
        return {'opens': today.isoformat(), 'holder': None, 'basis': 'open now'}
    p = held[0]
    news = data['news'].get(p['id']) or {}
    back = news.get('expected_return') or (data['feed'].get(p['id']) or {}).get('return_date') \
        or (p.get('injury_report') or {}).get('return_date')
    if (p.get('injury') or '').upper() not in OUT_STATUS or not back:
        return {'opens': None, 'holder': p['name'], 'basis': 'holder healthy or no return date'}
    return {'opens': max(today, date.fromisoformat(back[:10])).isoformat(), 'holder': p['name'],
            'basis': 'news-watch' if news.get('expected_return') else 'ESPN (provisional)'}


def ir_path(row, ir, today, horizon, after, g, r, march):
    """The IR route on the reported date: a stash takes a bench spot only until our IR slot opens and again
    from his return; or add him the day it opens. None when he isn't IR-eligible or nothing is known."""
    reported = row.get('reported_return')
    if row['kind'] != 'injury' or not ir or not ir.get('opens') or not reported:
        return None
    opens, back = date.fromisoformat(ir['opens']), date.fromisoformat(reported[:10])
    if back <= opens:
        return None
    first = max(0, (back - today).days)
    after_days = max(0, horizon - first + 1)
    keep = after_days * after * g + march
    wait = (opens - today).days
    return {'opens': ir['opens'], 'holder': ir['holder'], 'basis': f"reported return {reported[:10]}",
            'edge_now': round(keep - (wait + after_days) * r * g, 1),
            'edge_when_open': round(keep - after_days * r * g, 1) if wait > 0 else None}


def our_spots(data):
    radar = data['radar']
    counts = (((radar.get('league_settings') or {}).get('rosterSettings') or {}).get('lineupSlotCounts') or {})
    ir = [p['name'] for p in radar.get('roster_review') or [] if p.get('slot') == IR_SLOT]
    return {'ir_slots': counts.get(str(IR_SLOT)), 'ir_used_by': ir, 'bench_slots': counts.get(str(BENCH_SLOT)),
            'roster_size': len(radar.get('roster_review') or []),
            'stash_needs': 'a bench spot (IR full)' if counts.get(str(IR_SLOT)) and len(ir) >= counts[str(IR_SLOT)]
            else 'the IR slot if he is IR-eligible'}


def build(store, now=None, *, whatif_top=True):
    """The board: three lanes, each row with keep value against cost, P(back), closest cases and market."""
    now = now or datetime.now(timezone.utc)
    today = now.astimezone(PACIFIC).date()
    data = inputs(store, now)
    data['db'] = store.db
    data['ir'] = our_ir(data, today)
    rows = universe(data)
    march_terms = _march(store, data, rows, now)
    board = [assess(r, data, today, march_terms) for r in rows]
    for r in board:
        r['market'] = market(r, data)
    # Each lane lists its top 5 by edge whatever the sign, flagged; only rows that clear our cost earn a watch.
    ranked = sorted((r for r in board if r['edge'] is not None), key=lambda r: -r['edge'])
    for r in ranked:
        r['clears_cost'] = r['edge'] > 0
    stash = [r for r in ranked if r['where'] != 'rostered'][:LANE_TOP]
    watch = [r for r in ranked if r['where'] == 'rostered'
             and r['market']['read'] in ('likely drop', 'possible drop')][:LANE_TOP]
    worst = None
    if whatif_top:
        _whatif_rows(store, stash)
        w = next((r['whatif'] for r in stash if (r.get('whatif') or {}).get('status') == 'ok'), None)
        if w:
            worst = {'name': w['drop'], 'value': w['drop_value'], 'hold_bar': w['hold_bar'],
                     'basis': "the engine's drop: lowest keep cost of every droppable player (whatif probes)"}
    return {'version': VERSION, 'status': 'unproven, display only', 'as_of': now.isoformat(), 'day': today.isoformat(),
            'rosters_at': data['rosters_at'], 'our_spots': our_spots(data), 'ir': data['ir'],
            'replacement': ((data['hold_list'] or {}).get('replacement') or {}).get('level'),
            'universe': len(board), 'unknown': sum(r['edge'] is None for r in board),
            'lanes': {'stash_now': stash, 'drop_watch': watch},
            'worst_spot': worst, 'notes': NOTES}


NOTES = ("Unproven, display only; nothing here authorizes an add, drop or trade. H is limbo's expected points back "
         "through season end; C a bench spot at the replacement level. Injury curves are absence-v1's pooled "
         "games-missed distribution (no diagnosis: its prior failed its bar).")


def _march(store, data, rows, now):
    """march-v1.1's weighted term per player, as trade whatif computes it; {} when it is off or unavailable."""
    from . import whatif
    aid, season = data['account']
    pieces = [{'id': r['id'], 'name': r['name']} for r in rows if r['value'] is not None]
    if not aid or not pieces or not data['bench']:
        return {}
    try:
        out = whatif.march_pieces(store, {'id': aid, 'season': season}, data['bench'], pieces,
                                  {r['id']: r['value'] for r in rows if r['value'] is not None},
                                  {pid: {'share': s} for pid, s in data['durability'].items()}, now)
    except (KeyError, TypeError, ValueError, OSError) as exc:
        return {'_error': type(exc).__name__}
    return {pid: (info.get('term') or 0.0) for pid, info in (out.get('players') or {}).items()}


def _whatif_rows(store, rows):
    """`courtside whatif --add NAME --drop D --next-week` for each stash-now row.

    This matchup's adds are usually spent with add-path's reserve held, so the engine's own best drop finds no
    path; next week's fresh budget is the stash frame. The drop is the engine's: every droppable roster player
    is probed once against the first add and the lowest keep cost wins (ties: lowest value against the hold bar).
    """
    from . import whatif
    if not rows:
        return
    try:
        _, live, ctx = whatif._load(store)
    except (whatif.Unavailable, KeyError, ValueError, TypeError) as exc:
        for r in rows:
            r['whatif'] = {'status': f'unavailable: {exc}'[:160]}
        return
    guarded = set(live.get('guarded', ())) | set(live.get('pins_hold', ()))
    droppable = [p['name'] for p in ctx['roster'] if p['id'] not in guarded
                 and not p.get('never_drop', p.get('protected') or p.get('patient_hold'))]
    probes = []
    for name in droppable:
        try:
            out = whatif.run(store, add=rows[0]['name'], drop=name, next_matchup=True)
        except (whatif.Unavailable, KeyError, ValueError, TypeError):
            continue
        if not out.get('illegal'):
            probes.append(((out.get('keep_cost') or {}).get('drop', 0.0), (out.get('drop') or {}).get('vs_bar', 0.0), name))
    if not probes:
        for r in rows:
            r['whatif'] = {'status': 'unavailable: no legal drop'}
        return
    drop = min(probes)[2]
    for r in rows:
        try:
            out = whatif.run(store, add=r['name'], drop=drop, next_matchup=True)
        except (whatif.Unavailable, KeyError, ValueError, TypeError) as exc:
            r['whatif'] = {'status': f'unavailable: {exc}'[:160]}
            continue
        ros = out.get('ros') or {}
        r['whatif'] = {'status': 'ok', 'drop': drop, 'add_value': (out.get('add') or {}).get('value'),
                       'drop_value': (out.get('drop') or {}).get('value'), 'keep_cost': out.get('keep_cost'),
                       'next_week_pts': out.get('matchup_delta'), 'starts': out.get('starts_delta'),
                       'ros_per_game': ros.get('per_game'), 'hold_bar': ros.get('hold_bar'),
                       'verdict': ('beats' if (ros.get('per_game') or 0) > 0 else 'does not beat') + f' {drop} rest of season',
                       'command': f'courtside whatif --add "{r["name"]}" --drop "{drop}" --next-week'}


# ---- freezes, watches, grades -------------------------------------------------------------------

def init(db):
    db.execute(f"""CREATE TABLE IF NOT EXISTS {TABLE} (day TEXT PRIMARY KEY, frozen_at TEXT NOT NULL,
                   payload TEXT NOT NULL)""")
    for verb in ('UPDATE', 'DELETE'):
        db.execute(f"CREATE TRIGGER IF NOT EXISTS {TABLE}_no_{verb.lower()} BEFORE {verb} ON {TABLE} "
                   "BEGIN SELECT RAISE(ABORT, 'append only'); END")
    db.commit()


def compact(row):
    keep = ('id', 'name', 'where', 'team_name', 'kind', 'value', 'value_basis', 'value_after', 'replacement', 'p_back',
            'H', 'C', 'edge', 'edge_basis', 'clears_cost', 'curve_basis', 'reported_return', 'reported_by', 'pro_team',
            'value_rule', 'value_before', 'value_per_game', 'ir_path')
    return {**{k: row.get(k) for k in keep}, 'market': row.get('market', {}).get('read')}


def capture(store, now=None):
    """One freeze per Pacific day, then drop watches for that day's drop-watch lane. Display only."""
    now = now or datetime.now(timezone.utc)
    db = store.db
    init(db)
    day = now.astimezone(PACIFIC).date().isoformat()
    if db.execute(f'SELECT 1 FROM {TABLE} WHERE day=?', (day,)).fetchone():
        return {'status': 'already frozen', 'day': day}
    board = build(store, now, whatif_top=False)
    lanes = {k: [compact(r) for r in v] for k, v in board['lanes'].items()}
    db.execute(f'INSERT INTO {TABLE}(day,frozen_at,payload) VALUES(?,?,?)',
               (day, now.isoformat(), json.dumps({'version': VERSION, 'replacement': board['replacement'],
                                                  'ir': board.get('ir'), 'lanes': lanes})))
    db.commit()
    added = [add_watch(store, r, now) for r in board['lanes']['drop_watch'] if r['clears_cost']]
    # Wire watch (owner 2026-11-15: wait for a player to clear waivers, then pick him up): a stash-now player on
    # waivers whose edge clears our cost, now or by the IR route, is watched until he clears or is claimed.
    added += [add_watch(store, r, now, status='waivers') for r in board['lanes']['stash_now']
              if r['where'] == 'waivers' and (r['clears_cost'] or max((r.get('ir_path') or {}).get('edge_now') or 0,
                                                                       (r.get('ir_path') or {}).get('edge_when_open') or 0) > 0)]
    return {'status': 'frozen', 'day': day, 'rows': sum(len(v) for v in lanes.values()),
            'watches_added': [a for a in added if a]}


def watches(store):
    return store.get_preference(WATCH_KEY, {'watches': []})['watches']


def add_watch(store, row, now, status='rostered'):
    saved = store.get_preference(WATCH_KEY, {'watches': []})
    if any(w['id'] == row['id'] for w in saved['watches']):
        return None
    saved['watches'].append({'id': row['id'], 'name': row['name'], 'team_name': row.get('team_name'),
                             'set_at': now.isoformat(), 'status': status, 'notified': status, 'from': status})
    store.set_preference(WATCH_KEY, saved)
    return row['name']


def run_watches(store, now=None, *, push=None):
    """The out-starter step: one names-only push when a watched player reaches free agency or waivers, or (a
    waiver watch) clears waivers or is claimed."""
    from . import out_starter
    push = push or out_starter.push
    saved = store.get_preference(WATCH_KEY, {'watches': []})
    if not saved['watches']:
        return {'watches': 0}
    radar = out_starter.load(store) or {}
    free = {p['id'] for p in radar.get('available') or []}
    waivers = {p['id'] for p in (radar.get('waivers') or {}).get('players') or []}
    sent = []
    for w in saved['watches']:
        w['status'] = 'waivers' if w['id'] in waivers else 'free agent' if w['id'] in free else 'rostered'
        if w.get('notified') == w['status']:
            continue
        if w['status'] == 'rostered' and w.get('from') != 'waivers':
            continue
        cleared = w.get('from') == 'waivers' and w['status'] == 'free agent'
        text = 'cleared waivers: a free agent now, no claim needed' if cleared else {
            'waivers': 'is now on waivers', 'free agent': 'is now a free agent', 'rostered': 'was claimed off waivers'}[w['status']]
        ok = push(f"Stash watch: {w['name']}", f"{w['name']} {text} (stash board, display only).", priority='default')
        if ok:
            w['notified'] = w['status']
        sent.append('sent' if ok else 'failed')
    store.set_preference(WATCH_KEY, saved)
    return {'watches': len(saved['watches']), 'push': 'failed' if 'failed' in sent else 'sent' if sent else None}


def grade(store, now=None):
    """protocol: first appearances per (player, lane), 30 and 60 days after the freeze, his points vs replacement."""
    from . import fraud_watch, minutes_trend
    now = now or datetime.now(timezone.utc)
    db = store.db
    init(db)
    aid, season = _account(db)
    scoring = fraud_watch.league_scoring(db, aid, season) if aid else None
    from .analytics_context import cached_schedule
    lines = minutes_trend.box_lines(db, aid, season) if aid else {}
    days = (cached_schedule(store, season) or {}).get('days') or {} if aid else {}
    seen, rows = set(), []
    for day, raw in db.execute(f'SELECT day,payload FROM {TABLE} ORDER BY day'):
        frozen = json.loads(raw)
        for lane, items in frozen['lanes'].items():
            for i, r in enumerate(items):
                if (r['id'], lane) in seen:
                    continue
                seen.add((r['id'], lane))
                rows.append({'day': day, 'lane': lane, 'rank': i + 1, 'id': r['id'], 'name': r['name'],
                             'replacement': frozen.get('replacement'), 'pro_team': r.get('pro_team')})
    today = now.astimezone(PACIFIC).date()
    out = []
    for r in rows:
        start = date.fromisoformat(r['day'])
        for window in GRADE_DAYS:
            end = start + timedelta(days=window)
            if end > today or r['replacement'] is None or not scoring:
                continue
            games = [g for g in lines.get(r['id'], []) if start < g['tip'].astimezone(PACIFIC).date() <= end]
            pts = sum(minutes_trend.points(g['stats'], scoring) or 0 for g in games if not g['dnp'])
            team_games = _team_games(days, r['pro_team'], start, end)
            if team_games is None:
                continue
            out.append({**r, 'window': window, 'points': round(pts, 1),
                        'replacement_points': round(r['replacement'] * team_games * HEALTHY_PLAY, 1),
                        'edge': round(pts - r['replacement'] * team_games * HEALTHY_PLAY, 1)})
    top = [x for x in out if x['lane'] == 'stash_now' and x['rank'] <= LANE_TOP and x['window'] == 60]
    verdict = 'too few' if len({x['id'] for x in top}) < 20 else _bar(top)
    return {'version': VERSION, 'graded': out, 'bar': verdict, 'protocol': 'research/stash/protocol.json'}


def _team_games(days, pro_team, start, end):
    """His NBA team's games in the window from the cached schedule ({day: [team ids]}); None if unknown."""
    if pro_team is None or not days:
        return None
    return sum(1 for d, teams in days.items() if start < date.fromisoformat(d) <= end and pro_team in teams) or None


def _bar(rows):
    import random
    edges = [x['edge'] for x in rows]
    rng = random.Random(1114)
    means = sorted(sum(rng.choice(edges) for _ in edges) / len(edges) for _ in range(2000))
    mean, lo = sum(edges) / len(edges), means[int(0.025 * 2000)]
    return {'n': len(edges), 'mean_edge': round(mean, 1), 'lo95': round(lo, 1),
            'verdict': 'pass' if mean > 0 and lo > 0 else 'fail'}


# ---- display -----------------------------------------------------------------------------------

def view(store):
    """The Plan card: the newest freeze's lanes (no recompute in the server), rechecked against Radar's newer
    snapshot for who is still on the wire, and the watches."""
    from . import out_starter
    db = store.db
    if TABLE not in _tables(db):
        return None
    row = db.execute(f'SELECT day,frozen_at,payload FROM {TABLE} ORDER BY day DESC LIMIT 1').fetchone()
    if not row:
        return None
    board = {'version': VERSION, 'day': row[0], 'frozen_at': row[1], **json.loads(row[2]),
             'watches': [{k: w.get(k) for k in ('name', 'team_name', 'status')} for w in watches(store)]}
    since = datetime.fromisoformat(row[1]).timestamp() * 1000
    events = [json.loads(raw) for (raw,) in db.execute('SELECT payload FROM league_activity WHERE occurred_at>? '
                                                       'ORDER BY occurred_at', (since,))] \
        if 'league_activity' in _tables(db) else []
    return current(board, out_starter.load(store) or {}, events)


def current(board, radar, events):
    """Where each frozen row is now, from a Radar snapshot newer than the freeze (owner 2026-11-16: "The website
    still had Steph", claimed an hour after the day's freeze). A wire row the saved league activity (`events`)
    shows added since the freeze leaves the wire lanes and is named in `left_wire`; a row now on waivers or free agency says so. Without
    positive evidence a row stays as frozen: Radar's free-agent list is a top slice, so absence proves nothing."""
    try:
        newer = datetime.fromisoformat(radar['as_of']) > datetime.fromisoformat(board['frozen_at'])
    except (KeyError, TypeError, ValueError):
        newer = False
    if not newer:
        return board
    since = datetime.fromisoformat(board['frozen_at']).timestamp() * 1000
    waivers = {p['id'] for p in (radar.get('waivers') or {}).get('players') or []}
    free = {p['id'] for p in radar.get('available') or []}
    added = {}
    for event in sorted(events, key=lambda e: e.get('date') or 0):
        for a in event.get('actions') or ():
            if (event.get('date') or 0) > since and a.get('kind') in ('ADD', 'WAIVER ADD'):
                added[a['player_id']] = a.get('team')
    lanes, left = {}, []
    for lane, rows in board['lanes'].items():
        kept = []
        for r in rows:
            where = 'waivers' if r['id'] in waivers else 'free agent' if r['id'] in free else None
            if where is None and r['where'] != 'rostered' and r['id'] in added:
                left.append({'name': r['name'], 'team_name': added[r['id']]})
                continue
            kept.append({**r, 'where': where, 'team_name': None} if where else r)
        lanes[lane] = kept
    return {**board, 'lanes': lanes, 'left_wire': left, 'checked_at': radar['as_of']}


def _pct(p):
    return '—' if p is None else f'{p:.0%}'


def text(board):
    s = board['our_spots']
    lines = [f"{VERSION} ({board['status']}) as of {board['day']}: {board['universe']} out or away "
             f"({board['unknown']} unknown), replacement {board['replacement']}/g",
             f"our spots: IR {len(s['ir_used_by'])}/{s['ir_slots']} ({', '.join(s['ir_used_by']) or 'empty'}), "
             f"so a stash needs {s['stash_needs']}"
             + (f"; worst spot: {board['worst_spot']['name']} {board['worst_spot']['value']}/g against the hold bar "
                f"{board['worst_spot']['hold_bar']} ({board['worst_spot']['basis']})" if board.get('worst_spot') else '')]
    titles = {'stash_now': 'Stash now (free agents and waivers)', 'drop_watch': 'Drop watch (rostered, a rival may drop)'}
    for lane, rows in board['lanes'].items():
        lines.append(f"{titles[lane]}:")
        if not rows:
            lines.append('  none')
        for r in rows:
            p = r['p_back'] or {}
            lines.append(f"  {r['name']} ({r['where']}{', ' + r['team_name'] if r.get('team_name') else ''}; "
                         f"{r['kind']}: ESPN {r['espn'] or '-'}, news {r['news_class'] or '-'}"
                         f"{', reported back ' + r['reported_return'][:10] + ' by ' + r['reported_by'] if r.get('reported_return') else ''}; "
                         f"out {'at least ' if not r.get('last_played') and r.get('out_since') else ''}"
                         f"{r['days_out'] if r.get('days_out') is not None else '?'} days): "
                         f"H {r['H']} vs C {r['C']} -> edge {r['edge']:+} {'CLEARS' if r['clears_cost'] else 'below'} our cost ({r.get('edge_basis')}"
                         + (f"; curve {r['edge_curve']:+}, reported {r['edge_reported']:+}" if r.get('edge_reported') is not None
                            and r.get('edge_curve') is not None else '') + f"); value {r['value']}/g x durability "
                         f"{r['durability_factor'] or 1.0} = {r['value_after']}/g ({r.get('value_basis')}), march {r.get('march_term')}")
            lines.append(f"    P(back) 14d {_pct(p.get('14'))} 30d {_pct(p.get('30'))} 60d {_pct(p.get('60'))} "
                         f"by March {_pct(p.get('march'))}; {r['curve_basis']}; market: {r['market']['read']}"
                         + (f", perceived {r['market'].get('perceived')}/g vs ESPN {r['market'].get('espn')}/g"
                            if r['market'].get('perceived') is not None else ''))
            if r.get('closest'):
                lines.append('    closest: ' + '; '.join(f"{c['case']} w {c['weight']:.2f} ({c['outcome']})"
                                                       for c in r['closest']))
            if r.get('whatif'):
                w = r['whatif']
                if w.get('status') != 'ok':
                    lines.append(f"    whatif: {w['status']}")
                else:
                    lines.append(f"    whatif next week (fresh budget) with drop {w['drop']}: {w['verdict']} "
                                 f"({w['ros_per_game']:+}/g ROS, next week {w['next_week_pts']:+} pts, starts "
                                 f"{w['starts']:+}; keep cost add {w['keep_cost'].get('add')} vs drop "
                                 f"{w['keep_cost'].get('drop')}) · {w['command']}")
    lines.append(board['notes'])
    return '\n'.join(lines)
