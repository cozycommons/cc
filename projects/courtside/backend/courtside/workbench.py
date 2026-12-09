"""Owner-only, offline trade analysis. No ESPN client or transaction path."""
import copy
from . import stream_value
import math
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from statistics import median

from espn.lineup import IR_SLOT, player_value, scoring_items
from . import season

# PTS remains separate: FGM/FGA and FT are the league's additional adjustments.
COMPONENTS = [('Points', (0,)), ('Shooting adjustment', (13, 14)),
              ('Free throw adjustment', (15, 16)), ('Threes', (17,)),
              ('Rebounds', (6,)), ('Assists', (3,)), ('Steals', (2,)),
              ('Blocks', (1,)), ('Turnovers', (11,))]


def decomposition(player, year, weights):
    split = next((s for s in player.get('stats', []) if s.get('statSourceId') == 1
                  and s.get('statSplitTypeId') == 0 and s.get('seasonId', year) == year), {})
    stats = split.get('averageStats', {})
    required = {i['stat_id'] for i in weights if i['points']}
    if not required or any(str(k) not in stats or not isinstance(stats[str(k)], (int, float))
                           or not math.isfinite(stats[str(k)]) for k in required):
        return None
    w = {i['stat_id']: i['points'] for i in weights}
    rows = [{'label': label, 'value': sum(stats.get(str(k), 0)*w.get(k, 0) for k in keys),
             'volatile': label in ('Steals', 'Blocks')} for label, keys in COMPONENTS]
    known = {k for _, keys in COMPONENTS for k in keys}
    rows.append({'label': 'Other scoring', 'value': sum(stats[str(k)]*w[k] for k in required-known), 'volatile': False})
    return {'components': rows, 'total': sum(r['value'] for r in rows),
            'stocks': sum(r['value'] for r in rows if r['volatile'])}


def role_games(history, player, captured_at):
    """A possible exit is an annotation, never an alteration to model inputs."""
    played = [g['minutes'] for g in history if g.get('minutes', 0) > 0]
    norm = median(played) if played else 0
    injured = player.get('injuryStatus') in ('OUT', 'INJURY_RESERVE', 'DAY_TO_DAY')
    return [{k: g.get(k) for k in ('event_id', 'tipoff', 'minutes', 'fga')} | {
        'possible_injury_exit': bool(injured and norm >= 15 and 0 < g.get('minutes', 0) < norm*.5
                                     and g['tipoff'] < captured_at)} for g in history[-14:]]


def acquired(entry, team_id=None, picks=()):
    """How and when a team got the player, with draft round and pick when it drafted him.

    Partners read a waiver pickup as wire-replaceable and rate drafted players by round.
    """
    from .acquisitions import roster_acquisition
    how, stamp = entry.get('acquisitionType'), entry.get('acquisitionDate')
    result = {'how': how.lower() if isinstance(how, str) else None,
              'date': (datetime.fromtimestamp(stamp / 1000, timezone.utc).date().isoformat()
                       if isinstance(stamp, (int, float)) and not isinstance(stamp, bool) else None)}
    draft = roster_acquisition(entry, team_id, picks) if how == 'DRAFT' else None
    if draft and draft.get('round'):
        result |= {'round': draft['round'], 'pick': draft['pick']}
    return result


def snapshot(payload, projected, schedule, ours, lenses, history, start, end, captured_at, pool=(), *, policy=None, form=None):
    from .trades import _pid, _player, _summary
    weights = scoring_items(payload)
    rules = season.league_rules(payload)
    calendar = season.matchup_calendar(date.fromisoformat(schedule['first']), rules['regular'], rules['length'], rules['playoffs'])
    windows = [{'start': max(a, start).isoformat(), 'end': b.isoformat(), 'playoff': i >= rules['regular']}
               for i, (a, b) in enumerate(calendar) if b >= start]
    from .roster_policy import protected_ids, guarded_ids
    protected = protected_ids(policy or {}) | guarded_ids(policy or {}) | set((policy or {}).get('hold_pins', []))
    consolidation_protected = protected | set((policy or {}).get('leaving', []))
    from . import decision_policy
    from espn.lineup import active_ir_holds
    consolidation_protected |= active_ir_holds((policy or {}).get('ir_holds', []), start)
    players, teams, entries = [], [], []
    picks = (payload.get('draftDetail') or {}).get('picks', [])
    for t in payload['teams']:
        active = {_pid(e) for q in projected['teams'] if q['id'] == t['id'] for e in q['roster']['entries']}
        teams.append({'id': t['id'], 'name': t.get('name', 'Team'), 'ids': sorted(active),
                      'positions': dict(Counter(_player(e).get('defaultPositionId') for e in t['roster']['entries'] if e['lineupSlotId'] != IR_SLOT)),
                      'drops': [_pid(e) for e in t['roster']['entries'] if e['lineupSlotId'] != IR_SLOT and _player(e).get('droppable') is True and not (t['id'] == ours and _pid(e) in protected)]})
        for e in t['roster']['entries']:
            p, pid = _player(e), _pid(e)
            is_protected = t['id'] == ours and pid in protected
            lens = lenses[pid]
            players.append({**_summary(e), **lens, 'injury': p.get('injuryStatus', 'UNKNOWN'), 'acquired': acquired(e, t['id'], picks),
                'selectable': pid in active and not is_protected and lens['public_source'] == 'season_projection_average',
                'consolidation_protected': t['id'] == ours and (pid in consolidation_protected or
                    decision_policy.patient_hold(e, ours, payload, lens)),
                'disabled_reason': 'Protected' if is_protected else 'IR / OUT or missing projection' if pid not in active or lens['public_source'] != 'season_projection_average' else None,
                'decomposition': decomposition(p, payload['seasonId'], weights),
                'games': role_games(history.get(pid, []), p, captured_at),
                'schedule': [sum(p.get('proTeamId') in schedule['days'].get((date.fromisoformat(w['start'])+timedelta(days=i)).isoformat(), [])
                    for i in range((date.fromisoformat(w['end'])-date.fromisoformat(w['start'])).days+1)) for w in windows]})
            entries.append({'playerId': pid, 'lineupSlotId': e['lineupSlotId'], 'playerPoolEntry': {'player': {
                k: copy.deepcopy(p[k]) for k in ('id', 'fullName', 'proTeamId', 'injuryStatus', 'defaultPositionId', 'eligibleSlots', 'stats') if k in p}}})
    owned = {p['id'] for p in players}
    free = []
    for item in pool:
        p = item.get('player', {})
        if item.get('onTeamId') != 0 or item.get('status') != 'FREEAGENT' or p.get('injuryStatus') != 'ACTIVE' or p.get('id') in owned:
            continue
        if not any(p.get('proTeamId') in schedule['days'].get((start+timedelta(days=i)).isoformat(), []) for i in range((end-start).days+1)):
            continue
        ppg, source = player_value(p, weights, -1, payload['seasonId'])
        if source == 'season_projection_average' and math.isfinite(ppg) and ppg > 0:
            free.append((ppg, p['id'], p))
    best = sorted(free, key=lambda x: (-x[0], x[1]))[:1]
    # The partner-facing comparison uses the market view (ESPN blended toward the last five settled games),
    # not ESPN alone: on 2026-11-21 Wiggins topped the pool at 32 ESPN while scoring about 20 off the bench.
    # The stream counterfactual below keeps its preregistered ESPN choice.
    from . import market_heat
    market = sorted(((market_heat.form_value(ppg, (form or {}).get(pid)), pid, p) for ppg, pid, p in free),
                    key=lambda x: (-x[0]['perceived_ppg'], x[1]))[:1]
    market_free_agent = ({'id': market[0][1], 'name': market[0][2]['fullName'],
                          'espn_ppg': round(market[0][0]['market_ppg'], 2),
                          'form_ppg': market[0][0]['form_ppg'], 'form_games': market[0][0]['form_games'],
                          'market_ppg': round(market[0][0]['perceived_ppg'], 2)} if market else None)
    replacement = None
    if best:
        ppg, pid, p = best[0]
        from . import trade_lenses
        replacement = {'id': pid, 'name': p['fullName'], 'ppg': ppg,
                       'minutes':trade_lenses.player_lens(p,payload['seasonId'],[],weights).get('projected_minutes')}
        entries.append({'playerId': pid, 'lineupSlotId': 12, 'playerPoolEntry': {'player': {k: copy.deepcopy(p[k]) for k in ('id', 'fullName', 'proTeamId', 'injuryStatus', 'defaultPositionId', 'eligibleSlots', 'stats') if k in p}}})
    return {'captured_at': captured_at, 'our_team_id': ours, 'teams': teams, 'players': players, 'windows': windows,
        'start': start.isoformat(), 'end': end.isoformat(), 'replacement': replacement,
        'market_free_agent': market_free_agent,
        'playoff_weight': 2, 'playoff_weight_note': 'App rule: playoff dates count twice in workbench roster values; regular dates count once. No effect outside playoff dates in this horizon.',
        '_playoff_days': [day for w in windows if w['playoff'] for day in schedule['days'] if w['start'] <= day <= w['end']],
        '_entries': entries, '_settings': {k: projected['settings'][k] for k in ('scoringSettings', 'rosterSettings')}, '_season': payload['seasonId'],
        '_days': {k: v for k, v in schedule['days'].items() if start.isoformat() <= k <= end.isoformat()}}


def public_snapshot(saved):
    return {k: v for k, v in saved.items() if not k.startswith('_')}


def evaluate(saved, partner, give, get):
    from .trades import LineupValue, _player
    teams = {t['id']: t for t in saved['teams']}
    ours = saved['our_team_id']
    players = {p['id']: p for p in saved['players']}
    if partner == ours or partner not in teams or not 1 <= len(give) <= 3 or not 1 <= len(get) <= 3 or len(set(give)) != len(give) or len(set(get)) != len(get):
        raise ValueError('Choose a partner and one to three different players per side')
    give, get = set(give), set(get)
    if not give <= set(teams[ours]['ids']) or not get <= set(teams[partner]['ids']) or any(not players[p]['selectable'] for p in give | get):
        raise ValueError('Package includes a protected or unavailable player')
    entries = {e['playerId']: e for e in saved['_entries']}
    ids = {tid: set(t['ids']) for tid, t in teams.items()}
    after = {ours: ids[ours]-give | get, partner: ids[partner]-get | give}
    payload = {'seasonId': saved['_season'], 'settings': saved['_settings'], 'teams': []}
    contexts = []
    for field in ('public_ppg', 'private_ppg', 'perceived_ppg'):
        context = LineupValue(payload, {'days': saved['_days']}, date.fromisoformat(saved['start']), date.fromisoformat(saved['end']),
            day_weights={day:saved.get('playoff_weight',2) for day in saved.get('_playoff_days',[]) if saved['start'] <= day <= saved['end']},
            health={'factor':saved['model']['shrink']['factor'], 'as_of':saved['captured_at']} if field=='private_ppg' and saved.get('model') else None)
        context.entries = copy.deepcopy(entries)
        for pid, e in context.entries.items():
            ppg = players[pid][field] if pid in players else saved['replacement']['ppg']
            _player(e)['stats'] = [{'seasonId': saved['_season'], 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': ppg or 0}]
        contexts.append(context)
    public = contexts[0]
    drops, dropped_ids = {}, {}
    for tid, excess in ((ours, len(get)-len(give)), (partner, len(give)-len(get))):
        available = set(teams[tid]['drops'])-(give if tid == ours else get)
        chosen = []
        for _ in range(max(0, excess)):
            if not available:
                raise ValueError('Uneven package needs an explicitly droppable player for every excess roster spot')
            pid = min(available, key=lambda p: (sum(days for playing, days in public.slates.items() if _player(entries[p]).get('proTeamId') in playing)*players[p]['public_ppg']/public.weeks if p in ids[tid] else 0, p))
            available.remove(pid)
            chosen.append(pid)
            after[tid].discard(pid)
        dropped_ids[tid] = set(chosen)
        drops[tid] = [players[p]['name'] + (f" ({players[p]['injury']} · valued 0 this horizon)" if p not in ids[tid] else '') for p in chosen]
    def caps(tid, roster, replacement=None, *, include_drops=True):
        counts = Counter({int(k): v for k, v in teams[tid]['positions'].items()})
        counts.subtract(_player(entries[p]).get('defaultPositionId') for p in (ids[tid]-roster) | (dropped_ids[tid] if include_drops else set()))
        counts.update(_player(entries[p]).get('defaultPositionId') for p in roster-ids[tid])
        if replacement:
            counts.update([_player(entries[replacement]).get('defaultPositionId')])
        limits = saved['_settings'].get('rosterSettings', {}).get('positionLimits', {})
        return {'centers': counts[5], 'legal': all(int(cap) <= 0 or counts[int(pos)] <= int(cap) for pos, cap in limits.items())}
    result = {'teams': [], 'confirmation_status': 'not_run', 'odds': None}
    for tid in (ours, partner):
        freed = max(0, (len(give)-len(get)) if tid == ours else len(get)-len(give))
        # Only our pool is observed; a partner's hypothetical FA acquisition has no evidence.
        rep = saved.get('replacement') if tid == ours and freed else None
        repid = rep['id'] if rep and caps(tid, after[tid], rep['id'])['legal'] else None
        values = {}
        for label, context in zip(('public', 'private', 'perceived'), contexts):
            before, base = context.value(ids[tid]), context.value(after[tid])
            credit = stream_value.credit(context, after[tid], repid) if repid else 0
            values[label] = {'before': before, 'after': base+credit, 'gain': base+credit-before, 'stream': credit}
        # Do not imply an acquisition or change positional fit for a zero-credit pickup.
        if not any(v['stream'] > 0 for v in values.values()):
            repid = None
        roster = after[tid] | ({repid} if repid else set())
        result['teams'].append({'id': tid, 'name': teams[tid]['name'], 'values': values,
            'fit_before': public.detail(ids[tid]), 'fit_after': stream_value.detail(public,after[tid],repid) if repid else public.detail(roster),
            'caps_before': caps(tid, ids[tid], include_drops=False), 'caps_after': caps(tid, roster),
            'drops': drops[tid], 'drop_ids': sorted(dropped_ids[tid]), 'freed_slots': freed,
            'stream_player': {**rep,**stream_value.assumptions(public,after[tid],repid,rep,rep['ppg'],rep.get('minutes'))} if repid else None})
    a, b = result['teams']
    result['acceptance_gate'] = (a['caps_after']['legal'] and b['caps_after']['legal'] and
        a['values']['private']['gain'] > 1 and b['values']['public']['gain'] >= 0 and b['values']['perceived']['gain'] >= 1)
    return result


def with_saved_odds(result, board, partner, give, get, captured_at):
    from .trade_pricing import partner_playoff_loss, saved_odds

    if board.get('generated_at') != captured_at or any(t['drops'] or t['stream_player'] for t in result['teams']):
        return result
    for key in ('edge_trades', 'trades', 'flagged_trades'):
        for row in board.get(key, []):
            if (row['partner_team_id'] != partner or {p['id'] for p in row['give']} != set(give)
                    or {p['id'] for p in row['get']} != set(get)):
                continue
            if odds := saved_odds(row):
                return {**result, 'odds': odds,
                        'confirmation_status': row.get('confirmation_status', 'checked'),
                        'partner_playoff_loss': partner_playoff_loss(odds.get('private'), odds.get('public'))}
    return result


def return_lens(saved, partner, give, get, *, drops=None):
    from . import trade_return
    if not saved.get('_return', {}).get('metadata'):
        return None
    scenarios = trade_return.Scenarios(saved)
    try:
        return scenarios.package(partner, give, get, drops=drops)
    except ValueError as error:
        return {**scenarios.header(), 'error': str(error)}


def report(store, query):
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {}
    aid, year = accounts[0]
    saved = store.get_preference(f'workbench:{aid}:{year}', {})
    if not saved:
        return {'error': 'Generate a fresh courtside trades report to load the workbench.'}
    from . import roster_versions
    if roster_versions.changed(saved, roster_versions.current(store, aid, year)):
        return {'error': 'Roster membership changed; generate fresh trade analysis.'}
    if 'partner' not in query:
        from . import pundit_sentiment
        snapshot = public_snapshot(saved)
        sentiment = pundit_sentiment.report(store.db)
        snapshot['pundit_sentiment'] = {p['id']: sentiment[p['id']] for p in snapshot.get('players', ())
                                       if p['id'] in sentiment}
        return snapshot
    try:
        partner = int(query['partner'][0])
        give = [int(x) for x in query.get('give', [''])[0].split(',') if x]
        get = [int(x) for x in query.get('get', [''])[0].split(',') if x]
        lens = return_lens(saved, partner, give, get)
        ideas = store.get_preference(f'trades:{aid}:{year}', {})
        from . import consolidation
        matched = consolidation.exact(store, {'id': aid, 'season': year}, saved, ideas, partner, give, get)
        try:
            result = evaluate(saved, partner, give, get)
        except ValueError:
            if lens:
                return {'teams': [], 'trade_return': lens, 'consolidation': matched}
            raise
        result = with_saved_odds(result, ideas, partner, give, get, saved['captured_at'])
        return {**result, **({'trade_return': lens} if lens else {}),
                **({'consolidation': matched} if matched else {})}
    except (ValueError, KeyError, TypeError):
        return {'error': 'Choose 1–3 available players per side. Uneven packages require known droppable roster spots.'}
