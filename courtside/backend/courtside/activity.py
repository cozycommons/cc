"""Owner-only manager profiles, dropped-player alerts and the waiver clock.

Everything here is derived from one captured league and the archived activity
feed. Inferences are labelled; nothing writes to ESPN or prepares a transaction.
"""
import math
from collections import Counter
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from . import decision_policy, logos
from .managers import first_name
from espn.lineup import _normalize_member_id

PT = ZoneInfo('America/Los_Angeles')
POSITIONS = {1: 'PG', 2: 'SG', 3: 'SF', 4: 'PF', 5: 'C'}
WEEKDAYS = {'MONDAY': 0, 'TUESDAY': 1, 'WEDNESDAY': 2, 'THURSDAY': 3, 'FRIDAY': 4, 'SATURDAY': 5, 'SUNDAY': 6}
ADDS = {'ADD', 'WAIVER ADD'}
WINDOW_DAYS = 7
STREAMER_ADDS_PER_WEEK = 3
HOLDER_ADDS_PER_WEEK = 1
BRIEF_KEYS = ('id', 'name', 'team', 'position', 'eligible', 'injury', 'projection', 'private_ppg', 'perceived_ppg',
              'public_ppg', 'recent_minutes', 'projected_minutes', 'recent_games', 'observed_games', 'role_weight',
              'rest_risk', 'tier', 'decision_reason', 'health_context', 'schedule_context', 'injury_opening',
              'status', 'on_team', 'waiver_date', 'slot', 'protected', 'droppable', 'market_evidence', 'evidence')
INFERENCE = 'Inference from archived activity counts, not an observed fact'


def _player(entry):
    return entry.get('player') or entry.get('playerPoolEntry', {}).get('player', {})


def positions_map(base, pool_entries=(), extra_players=()):
    players = [_player(e) for t in base.get('teams', []) for e in t.get('roster', {}).get('entries', [])]
    players += [_player(e) for e in pool_entries] + list(extra_players)
    return {p['id']: p.get('defaultPositionId') for p in players if isinstance(p, dict) and p.get('id') is not None}


def draft_map(base):
    picks = (base.get('draftDetail') or {}).get('picks') or []
    return {(p.get('teamId'), p.get('playerId')): p.get('roundId') for p in picks
            if isinstance(p, dict) and type(p.get('teamId')) is int and type(p.get('playerId')) is int}


def rosters(base):
    return {t['id']: [_player(e).get('defaultPositionId') for e in t.get('roster', {}).get('entries', [])]
            for t in base.get('teams', [])}


def team_meta(base, store=None):
    """Abbreviation, cached public logo and manager first name; never fetches images."""
    members = {_normalize_member_id(m.get('id')): first_name(m.get('firstName'))
               for m in base.get('members') or [] if isinstance(m, dict) and m.get('id')}
    result = {}
    for team in base.get('teams', []):
        owner = team.get('primaryOwner') or next(iter(team.get('owners') or []), None)
        logo = logos.public_logo(team.get('logo'))
        if logo is None and store is not None and team.get('logo'):
            logo = logos.public_logo(store.get_preference(f"team_logo:{team['logo']}", {}).get('logo'))
        result[team['id']] = {'abbrev': team.get('abbrev', ''), 'logo': logo,
                              'manager_first': members.get(_normalize_member_id(owner)) if owner else None}
    return result


def brief(card):
    return {k: card.get(k) for k in BRIEF_KEYS if k in card}


def _finite(value):
    return isinstance(value, (int, float)) and math.isfinite(value)


def value_of(card):
    """Role-adjusted per-game value, falling back to the ESPN season projection."""
    for key in ('private_ppg', 'projection'):
        if _finite(card.get(key)):
            return card[key]
    return None


def role_security(card):
    games = card.get('recent_games') or 0
    recent, projected = card.get('recent_minutes'), card.get('projected_minutes')
    if games < 2 or not _finite(recent):
        return {'label': 'Role ?', 'level': 'unverified', 'detail': 'Fewer than two cached games'}
    if decision_policy.thin_minutes(card):
        return {'label': 'Thin', 'level': 'thin',
                'detail': f"{recent:.0f} min last {games} vs {f'{projected:.0f}' if _finite(projected) else '?'} projected"}
    if card.get('injury_opening'):
        return {'label': 'Fill-in', 'level': 'dependent',
                'detail': 'Role depends on ' + ', '.join(card['injury_opening']) + ' out'}
    return {'label': 'Secure', 'level': 'secure', 'detail': f"{recent:.0f} min last {games}"}


def waiver_clear(waiver_date, settings):
    """ESPN's waiver date names the processing day; the league hour completes it."""
    hour = settings.get('waiverProcessHour')
    if not _finite(waiver_date) or not isinstance(hour, int) or not 0 <= hour <= 23:
        return None
    day = datetime.fromtimestamp(waiver_date/1000, tz=timezone.utc).astimezone(PT).date()
    return datetime(day.year, day.month, day.day, hour, tzinfo=PT).astimezone(timezone.utc).isoformat()


def next_process(settings, now):
    days = [WEEKDAYS[d] for d in settings.get('waiverProcessDays') or [] if d in WEEKDAYS]
    hour = settings.get('waiverProcessHour')
    if not days or not isinstance(hour, int) or not 0 <= hour <= 23:
        return None
    local = now.astimezone(PT)
    for offset in range(8):
        day = local.date()+timedelta(days=offset)
        candidate = datetime(day.year, day.month, day.day, hour, tzinfo=PT)
        if day.weekday() in days and candidate > local:
            return candidate.astimezone(timezone.utc).isoformat()
    return None


def waiver_clock(pool, settings, rules, waiver_rank, now, deadline):
    players = []
    for card in pool:
        if card.get('status') != 'WAIVERS' or card.get('on_team') != 0:
            continue
        players.append({**brief(card), 'clears_at': waiver_clear(card.get('waiver_date'), settings),
                        'role_security': role_security(card)})
    players.sort(key=lambda p: (-(value_of(p) if value_of(p) is not None else -1), p['id']))
    return {'players': players, 'next_process': next_process(settings, now),
            'process_days': settings.get('waiverProcessDays'), 'process_hour': settings.get('waiverProcessHour'),
            'waiver_hours': settings.get('waiverHours'), 'type': settings.get('acquisitionType'),
            'our_priority': waiver_rank if type(waiver_rank) is int else None,
            'priority_basis': 'ESPN team waiverRank' if type(waiver_rank) is int else 'Waiver priority not in capture',
            'add_deadline': deadline, 'adds': rules,
            'basis': 'ESPN waiver date + league process hour (Pacific); priority from mTeam'}


def manager_profiles(events, teams, team_rosters, now, meta=None):
    now_ms = now.timestamp()*1000
    past = [e for e in events if e['date'] <= now_ms]
    oldest = min((e['date'] for e in past), default=now_ms)
    weeks = max(1.0, (now_ms-oldest)/(7*86400000))
    centers = {tid: sum(p == 5 for p in positions) for tid, positions in team_rosters.items()}
    median_c = sorted(centers.values())[len(centers)//2] if centers else 0
    cutoff = now_ms-WINDOW_DAYS*86400000
    rows = []
    for tid, name in teams.items():
        actions = [a for e in past for a in e['actions'] if a['team_id'] == tid]
        counts = Counter(a['kind'] for a in actions)
        adds = counts['ADD']+counts['WAIVER ADD']
        recent = sum(1 for e in past if e['date'] >= cutoff for a in e['actions']
                     if a['team_id'] == tid and a['kind'] in ADDS)
        chased = Counter(POSITIONS[a['position']] for a in actions
                         if a['kind'] in ADDS and a.get('position') in POSITIONS)
        draft_cuts = sorted(a['draft_round'] for a in actions if a['kind'] == 'DROP' and type(a.get('draft_round')) is int)
        rate = adds/weeks
        style = ('streamer' if rate >= STREAMER_ADDS_PER_WEEK else
                 'holder' if rate <= HOLDER_ADDS_PER_WEEK else 'balanced')
        signals = []
        if len(draft_cuts) >= 2:
            signals.append({'label': 'Cuts picks', 'detail': f"{len(draft_cuts)} drafted players dropped (rounds {', '.join(map(str, draft_cuts))})"})
        if centers.get(tid, 0) >= median_c+2:
            signals.append({'label': 'Hoards C', 'detail': f"{centers[tid]} centers vs league median {median_c}"})
        if adds >= 2 and counts['WAIVER ADD']*2 >= adds:
            signals.append({'label': 'Works waivers', 'detail': f"{counts['WAIVER ADD']} of {adds} adds via claims"})
        if counts['TRADE']:
            signals.append({'label': 'Trades', 'detail': f"{counts['TRADE']} trade moves · lopsidedness unverified"})
        last = max((e['date'] for e in past if any(a['team_id'] == tid for a in e['actions'])), default=None)
        rows.append({'id': tid, 'name': name, **(meta or {}).get(tid, {}), 'adds': adds, 'drops': counts['DROP'],
                     'trades': counts['TRADE'], 'waiver_adds': counts['WAIVER ADD'], 'lineup_changes': counts['LINEUP'],
                     'adds_per_week': round(rate, 1), 'recent_adds': recent, 'style': style,
                     'positions_chased': [pos for pos, _ in chased.most_common(2)], 'position_counts': dict(chased),
                     'positions_known': sum(chased.values()), 'draft_cuts': len(draft_cuts), 'centers': centers.get(tid),
                     'last_activity': last, 'signals': signals, 'weeks': round(weeks, 1), 'basis': INFERENCE})
    return sorted(rows, key=lambda r: (-r['adds'], -r['drops'], r['id']))


def _clock(value):
    if not value:
        return None
    return datetime.fromisoformat(value).astimezone(PT).strftime('%a %-I:%M %p PT')


def claim_plan(card, worst, availability, rules, deadline):
    when = ('free agent now' if availability['state'] == 'free_agent' else
            f"waiver claim, clears {_clock(availability['clears_at'])}" if availability['clears_at'] else
            'waiver claim, clear time unverified')
    remaining = (rules or {}).get('remaining_matchup')
    adds = (f"adds left {remaining}" if remaining is not None else
            f"{rules['used_matchup']} adds used, cap unverified" if (rules or {}).get('used_matchup') is not None else
            'adds remaining unverified')
    lock = _clock((deadline or {}).get('deadline'))
    return (f"Plan: add {card['name']} ({when}) · drop {worst['name']} · {adds} · "
            f"lock {lock or 'unverified'} · needs approval; no ESPN write")


def blunders(events, pool, roster, now, *, our_id, settings, rules, deadline, candidates=(),
             protected=frozenset(), window_days=WINDOW_DAYS):
    """Other managers' recent drops that beat our weakest unprotected slot."""
    now_ms = now.timestamp()*1000
    cutoff = now_ms-window_days*86400000
    by_id = {p['id']: p for p in pool if p.get('on_team') == 0 and p.get('status') in ('FREEAGENT', 'WAIVERS')}
    droppable = [p for p in roster if p.get('slot') != 13 and p.get('droppable') and not p.get('protected')
                 and p['id'] not in protected and not p.get('roster_locked')
                 and not p.get('lineup_locked')
                 and value_of(p) is not None]
    worst = min(droppable, key=lambda p: (value_of(p), p['id']), default=None)
    result = {'window_days': window_days, 'worst': brief(worst) if worst else None, 'rows': [], 'blocked_reason': None,
              'basis': 'Role value is Courtside private per game; season Δ is ESPN projection. Owner-configured protections apply.'}
    if worst is None:
        result['blocked_reason'] = 'No droppable unprotected roster slot captured'
        return result
    best = {}
    for c in candidates:
        pid = c.get('add', {}).get('id')
        chance = (c.get('assessment') or {}).get('chance_delta_pp')
        current = (best.get(pid, {}).get('assessment') or {}).get('chance_delta_pp')
        if pid is not None and (pid not in best or (_finite(chance) and (not _finite(current) or chance > current))):
            best[pid] = c
    seen = set()
    for event in sorted(events, key=lambda e: -e['date']):
        if not cutoff <= event['date'] <= now_ms:
            continue
        for action in event['actions']:
            pid = action.get('player_id')
            if action['kind'] != 'DROP' or action['team_id'] == our_id or pid in seen:
                continue
            seen.add(pid)
            card = by_id.get(pid)
            if card is None:
                continue
            role_delta = value_of(card)-value_of(worst) if value_of(card) is not None else None
            season_delta = (card['projection']-worst['projection']
                            if _finite(card.get('projection')) and _finite(worst.get('projection')) else None)
            if not ((role_delta or 0) > 0 or (season_delta or 0) > 0):
                continue
            availability = ({'state': 'waivers', 'clears_at': waiver_clear(card.get('waiver_date'), settings)}
                            if card.get('status') == 'WAIVERS' else {'state': 'free_agent', 'clears_at': None})
            candidate = best.get(pid)
            drop = worst
            if candidate and _finite((candidate.get('assessment') or {}).get('chance_delta_pp')):
                assessment = {**candidate['assessment'], 'drop': candidate['drop']['name']}
                drop = candidate['drop']  # the plan must name the swap that was assessed
            else:
                assessment = {'blocked_reason': ('On waivers; the paired assessment covers free agents only'
                                                 if availability['state'] == 'waivers' else
                                                 (candidate or {}).get('assessment', {}).get('blocked_reason')
                                                 or 'Outside the five-row paired assessment budget')}
            result['rows'].append({
                'player': brief(card), 'dropped_by': action['team'], 'dropped_by_id': action['team_id'],
                'dropped_at': event['date'], 'first_seen': event.get('first_seen'),
                'role_delta': round(role_delta, 2) if role_delta is not None else None,
                'season_delta': round(season_delta, 2) if season_delta is not None else None,
                'availability': availability, 'assessment': assessment, 'role_security': role_security(card),
                'health': {'status': card.get('injury', 'UNKNOWN'), **(card.get('health_context') or {}),
                           'rest_risk': card.get('rest_risk')},
                'claim_plan': claim_plan(card, drop, availability, rules, deadline)})
    # Positive paired gains lead, unassessed value follows, moves that hurt this matchup trail.
    chance = lambda r: r['assessment'].get('chance_delta_pp')
    tier = lambda r: 0 if _finite(chance(r)) and chance(r) > 0 else 1 if not _finite(chance(r)) else 2
    result['rows'].sort(key=lambda r: (tier(r), -(chance(r) if _finite(chance(r)) else 0),
                                       -(r['season_delta'] or 0), -(r['role_delta'] or 0), r['player']['id']))
    return result
