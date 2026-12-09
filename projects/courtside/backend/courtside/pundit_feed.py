"""pundit-feed-v1: every video the pundit watch pulled, newest first, with its link and what it said (owner,
2026-11-22: "Pundit analysis with the links to TikTok's or YouTube and the summary of each in a feed is also key so I
know you're actually pulling these things"). Display only.

Each item is one saved video (pundit_items) with its extraction status (pundit_attempts) and its player takes
(pundit_takes, already paraphrased by the extractor: stance and reason). The summary is those takes; a video with
none says why (no basketball take, still pending, failed). Each take is marked when the player is ours, on this
week's opponent or available, from Radar's saved snapshot. Saved local reads only; no model call.
"""
import json
from datetime import datetime, timedelta, timezone

VERSION = 'pundit-feed-v1'
DAYS = 4
LIMIT = 40


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def status(attempt, takes):
    """Plain words for what extraction did with one video."""
    if takes or (attempt or {}).get('takeaways'):
        return 'ok'
    if attempt is None:
        return 'pending'
    if attempt.get('status') not in (None, 'done'):
        return 'failed'
    return 'no basketball take'


def feed(db, now, *, ours=(), opponent=(), available=(), days=DAYS, limit=LIMIT):
    if not {'pundit_items', 'pundit_takes'} <= _tables(db):
        return {'version': VERSION, 'items': [], 'other': 0, 'error': 'pundit tables missing'}
    from .autopilot import fraud_read
    from .pundits import listed_creators

    listed = listed_creators()
    fraud = fraud_read(db, now)['players']
    since = (now - timedelta(days=days)).isoformat()
    items = db.execute('SELECT item_key,creator,published_at,detected_at,payload FROM pundit_items '
                       'WHERE published_at>=? ORDER BY published_at DESC', (since,)).fetchall()
    attempts = {}
    if 'pundit_attempts' in _tables(db):
        for key, state, raw in db.execute('SELECT item_key,status,payload FROM pundit_attempts WHERE attempted_at>=? '
                                          'ORDER BY seq', (since,)):
            attempts[key] = {'status': state, **json.loads(raw or '{}')}
    takes = {}
    for key, pid, raw in db.execute('SELECT item_key,player_id,payload FROM pundit_takes WHERE published_at>=? '
                                    'ORDER BY seq', (since,)):
        t = json.loads(raw)
        where = 'ours' if pid in ours else 'opponent' if pid in opponent else 'available' if pid in available else None
        takes.setdefault(key, []).append({'player_id': pid, 'player': t.get('player_name'), 'stance': t.get('stance'),
                                          'reason': t.get('reason'), 'where': where,
                                          'fragile': (fraud.get(pid) or {}).get('fragility')})
    out, other = [], 0
    for key, creator, published, detected, raw in items:
        p = json.loads(raw)
        mine = takes.get(key, [])
        state = status(attempts.get(key), mine)
        if state == 'no basketball take':
            other += 1  # The aggregator channel also posts football and baseball; counted, not listed.
            continue
        if len(out) >= limit:
            continue
        out.append({'key': key, 'creator': creator, 'platform': p.get('platform'), 'url': p.get('url'),
                    'listed': creator in listed,
                    'title': p.get('title'), 'published_at': published, 'detected_at': detected, 'status': state,
                    'takeaways': (attempts.get(key) or {}).get('takeaways') or [], 'takes': mine})
    return {'version': VERSION, 'since': since, 'items': out, 'other': other,
            'basis': f'Videos the pundit watch saved in the last {DAYS} days; takes are the extractor\'s paraphrases. '
                     'Display only: a take never moves a decision on its own.'}


def subjects(saved, bench, rivals, values):
    """Roster, both opponents, and the most valuable currently available free agents."""
    adds = [p for p in saved.get('available') or [] if p.get('status') == 'FREEAGENT']
    from .gap_board import espn_projection
    adds.sort(key=lambda p: (-(values.get(str(p['id']), espn_projection(p)) or 0), p['name']))
    return [
        {'label': 'Our roster', 'players': saved.get('roster_review') or []},
        *({'label': label, 'players': [p for p in bench if p.get('team_id') == team_id]}
          for team_id, label in rivals if team_id is not None),
        {'label': 'Top free agents', 'players': adds[:12]},
    ]


def report(store, now=None):
    now = now or datetime.now(timezone.utc)
    from . import field, pundit_rankings, pundit_sentiment, pundits, radar
    account = field._account(store.db)
    saved = (store.get_preference(radar.key(account), {}) or {}) if account else {}
    bench = (store.get_preference(f"workbench:{account['id']}:{account['season']}", {}) or {}) if account else {}
    players = bench.get('players') or []
    next_id = field.next_opponent(store.db, account, saved.get('our_team')) if account else None
    rivals = [(saved.get('opponent_id'), 'This week’s opponent'), (next_id, 'Next week’s opponent')]
    ours = {p['id'] for p in saved.get('roster_review') or []}
    available = {p['id'] for p in saved.get('available') or []}
    opponent = {p['id'] for p in players if p.get('team_id') is not None and
                p['team_id'] in {tid for tid, _ in rivals}}
    result = feed(store.db, now, ours=ours, opponent=opponent, available=available)
    sources = pundits.load_sources()
    result['sources'] = pundits.coverage(store.db, now, sources=sources)
    viewpoints = {s['creator']: s['viewpoint'] for s in sources if s.get('viewpoint')}
    sentiment = pundit_sentiment.report(store.db, now, include_holds=True, viewpoints=viewpoints, sources=sources)
    basis = saved.get('basis_values') or {}
    values = (basis.get('values') or {}) if basis.get('source') == 'autopilot' else {}
    groups = subjects(saved, players, rivals, values)
    result['consensus'] = {
        'window_days': pundit_sentiment.WINDOW_DAYS,
        'groups': [{'label': g['label'], 'players': [
            {'id': p['id'], 'name': p['name'], **{side: sentiment.get(p['id'], {}).get(side, [])
                                                for side in ('hype', 'sell')}}
            for p in g['players']]} for g in groups],
    }
    from . import pundit_minutes
    try:  # pundit-minutes-v1 (shadow): each read player's learned minutes shift and borrowed role.
        shifts = pundit_minutes.display(store.db, now)
    except Exception:  # Display only: a failed read leaves the rows without a minutes chip.
        shifts = {}
    named = {t['player_id'] for item in result['items'] for t in item['takes'] if t.get('player_id')}
    result['minutes'] = {str(pid): {'shift': p['shift'], 'borrowed': p['borrowed'],
                                   'position_context': p.get('position_context'), 'line': pundit_minutes.line(p)}
                         for pid, p in shifts.items() if pid in named}
    from . import miss_review, signal_gate
    try:  # The learning loop card: each LLM-derived signal's gate and the weekly miss review. Display only.
        result['loop'] = {**signal_gate.status(store.db, now), 'review': miss_review.latest(store.db)}
    except Exception as error:
        result['loop'] = {'error': type(error).__name__}
    result['rankings'] = pundit_rankings.comparison(store.get_preference(pundit_rankings.KEY, {}) or {},
                                                  groups, values)
    return result
