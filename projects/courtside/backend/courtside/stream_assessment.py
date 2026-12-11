"""Bounded paired stream comparisons from one captured league; no network or writes.

The win-chance delta follows the headline matchup forecast: under matchup v2.2 it reuses today's v2.2
capture's streaming-credit inputs (ours recounted on each scenario, one add spent per acquisition, as
lead guard does), its pregame spread and its recent-missed prices. Without a matching v2.2 capture, or
under COURTSIDE_MATCHUP_FORECAST=v2, it is plain matchup v2. Each assessment names its `forecast_version`.
"""
from copy import deepcopy
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo
import math
from .simulation import projected_lineup, paired_delta, scoring_period_calendar, spread_days
from .market import evaluate, player_card
from .forecast_model import (availability, return_plans, team_dates, SOURCE, MATCHUP_V2, MATCHUP_V22,
                             matchup_forecast_version)
from espn.lineup import lineup_slot_counts, _starting_instances
from espn.lineup import _period_date_map

LIMIT = 5
TRIALS = 2000


def matchup_through(payload, now, saved):
    """Verify the current matchup boundary from the captured calendar or today's save."""
    matchup = payload['status']['currentMatchupPeriod']
    period = payload['scoringPeriodId']
    mapping = _period_date_map(payload)
    today = now.astimezone(ZoneInfo('America/Los_Angeles')).date()
    periods = scoring_period_calendar(payload).get(str(matchup), [])
    if period in periods and mapping and mapping.get(period) == today:
        through = today + timedelta(days=max(periods)-period)
    elif saved.get('matchup_id') == matchup and saved.get('season') == payload.get('seasonId') and saved.get('date') == today.isoformat():
        through = date.fromisoformat(saved['through'])
    else:
        raise ValueError('Matchup calendar unverified')
    if not 0 <= (through-today).days <= 13:
        raise ValueError('Matchup calendar outside bounded horizon')
    return through


def headline_inputs(saved, payload, dates):
    """matchup v2.2's saved inputs when it is the headline and today's capture covers exactly these dates.

    None means plain matchup v2 (the rollback, or no usable v2.2 capture)."""
    if matchup_forecast_version() != MATCHUP_V22 or saved.get('forecast_version') != MATCHUP_V22:
        return None
    if (not saved.get('streams') or saved.get('season') != payload.get('seasonId')
            or saved.get('matchup_id') != payload['status']['currentMatchupPeriod']
            or saved.get('date') != dates[0] or saved.get('through') != dates[-1]):
        return None
    return {'streams': saved['streams'], 'spread': saved.get('spread', 1.0), 'cv': saved.get('cv', .5),
            'bias': saved.get('bias', .1), 'seed': saved.get('seed', 71),
            # recent-missed-v1: the capture's price for a player it found missing recent games.
            'recent': {(p['side'], p['id'], p['date']): p['p_play'] for p in saved.get('inputs', []) if p.get('missed')}}


def _with_recent(days, recent):
    for d in days:
        for side, players in enumerate(d['players']):
            for p in players:
                p['p_play'] = recent.get((side, p['id'], d['date']), p['p_play'])
    return days


def _delta(baseline, changed_days, scores, headline, slots_n, adds_used):
    if headline is None:
        return {**paired_delta(baseline, changed_days, scores, trials=TRIALS), 'forecast_version': MATCHUP_V2}
    from .streaming_credit import rescenario
    ours, theirs = headline['streams']
    side = lambda days: [{'date': d['date'], 'players': d['players'][0]} for d in days]
    before = [rescenario(ours, side(baseline), slots_n), theirs]
    after = [rescenario(ours, side(changed_days), slots_n, adds_used=adds_used), theirs]
    return {**paired_delta(baseline, changed_days, scores, trials=TRIALS, seed=headline['seed'], cv=headline['cv'],
                           bias=headline['bias'], streams=before, changed_streams=after, spread=headline['spread']),
            'forecast_version': MATCHUP_V22}


def assess(candidates, payload, pool_entries, slates, ours_id, now, saved, shrink=1.0, *, ranked=False, injuries=None,
           season_days=None):
    eligible = [c for c in candidates if c.get('matchup_gain', c.get('gain', 0)) > 0]
    selected = (eligible if ranked else sorted(eligible, key=lambda c: (-c['gain'], c['add']['id'])))[:LIMIT]
    for c in candidates:
        c['assessment'] = {'blocked_reason': 'Outside the five-row assessment budget'}
    if not selected:
        return
    try:
        matchup = payload['status']['currentMatchupPeriod']
        period = payload['scoringPeriodId']
        today = now.astimezone(ZoneInfo('America/Los_Angeles')).date()
        through = matchup_through(payload, now, saved)
        dates = [(today+timedelta(days=i)).isoformat() for i in range((through-today).days+1)]
        games = {s['date']: s['games'] for s in slates if isinstance(s.get('games'), dict) and not s.get('schedule_error')}
        if not all(d in games for d in dates):
            raise ValueError('Full matchup schedule unavailable')
        match = next(m for m in payload.get('schedule', []) if m.get('matchupPeriodId') == matchup and
                     any(m.get(s, {}).get('teamId') == ours_id for s in ('home', 'away')))
        sides = sorted([match['home'], match['away']], key=lambda s: s['teamId'] != ours_id)
        ids = [s['teamId'] for s in sides]
        scores = [s.get('totalPointsLive', s.get('totalPoints')) for s in sides]
        if any(not isinstance(v, (int, float)) or not math.isfinite(v) for v in scores):
            raise ValueError('Live score unavailable')
        pool = {e.get('player', e.get('playerPoolEntry', {}).get('player', {})).get('id'): e for e in pool_entries}

        def forecast(source):
            next_games = {}
            for d in dates:
                for team in source['teams']:
                    if team['id'] not in ids:
                        continue
                    for e in team['roster']['entries']:
                        p = e['playerPoolEntry']['player']
                        g = games[d].get(p.get('proTeamId'))
                        if g and g['state'] != 'post':
                            next_games.setdefault(p['id'], d)
            plans = return_plans(((e['playerPoolEntry']['player']['id'], e['playerPoolEntry']['player'].get('proTeamId'),
                                   e['playerPoolEntry']['player'].get('injuryStatus', 'UNKNOWN'))
                                  for team in source['teams'] if team['id'] in ids for e in team['roster']['entries']),
                                 injuries, today.isoformat(), {d: games[d] for d in dates}, season_days)
            days = []
            for i, d in enumerate(dates):
                current = projected_lineup(source, ids, period+i, games[d], i>0,
                          day=d, as_of=today.isoformat(), shrink=shrink, next_games=next_games, returns=plans)[0]
                if i == 0:
                    for side, tid in enumerate(ids):
                        team = next(t for t in source['teams'] if t['id'] == tid)
                        cards = [player_card(e, source['seasonId'], injuries) for e in team['roster']['entries']]
                        for p in cards:
                            if p.get('injury_report') and season_days:
                                p['season_dates'] = team_dates(season_days, p['team'])
                        locked = set()
                        for p in cards:
                            g = games[d].get(p['team'])
                            if p['lineup_locked'] or g and (g['state'] != 'pre' or
                                datetime.fromisoformat(g['start'].replace('Z', '+00:00')) <= now):
                                locked.add(p['id'])
                        chosen = evaluate(cards, [{'date': d, 'games': games[d]}], lineup_slot_counts(source), now,
                                          shrink=shrink, as_of=today.isoformat())['days'][0]['starters']
                        preserved = [p for p in current[side] if p['id'] in locked]
                        unlocked = []
                        for p in cards:
                            if p['id'] in chosen:
                                chance = availability(p['injury'], d, today.isoformat(),
                                                      next_game=next_games.get(p['id']) == d, plan=plans.get(p['id']))
                                unlocked.append({'id': p['id'], 'name': p['name'], 'mean': p['projection']*shrink,
                                                 'p_play': chance['p_play'], 'availability_source': chance['availability_source'],
                                                 'availability_rule': chance['availability_rule'],
                                                 'status': p['injury'], 'source': SOURCE, 'date': d})
                        current[side] = preserved + unlocked
                days.append({'date': d, 'players': current})
            return days

        headline = headline_inputs(saved, payload, dates)
        recent = headline['recent'] if headline else {}
        slots_n = len(_starting_instances(lineup_slot_counts(payload)))
        baseline = _with_recent(forecast(payload), recent)
        for candidate in selected:
            adds = candidate.get('adds') or [candidate['add']]
            drops = candidate.get('drops') or [candidate['drop']]
            try:
                if len(adds) != len(drops) or len(adds) not in (1, 2):
                    raise ValueError('Only one- or two-swap comparisons are supported')
                if len({p['id'] for p in adds+drops}) != len(adds)+len(drops):
                    raise ValueError('Duplicate scenario player')
                for add in adds:
                    if add.get('injury') != 'ACTIVE' or add.get('status') != 'FREEAGENT' or add.get('on_team') != 0:
                        raise ValueError('Incoming health or availability unverified')
                for drop in drops:
                    if drop.get('protected') or drop.get('patient_hold'):
                        raise ValueError('Protected roster player')
                    if drop.get('roster_locked') or drop.get('lineup_locked'):
                        raise ValueError('Outgoing player locked')
                changed = deepcopy(payload)
                team = next(t for t in changed['teams'] if t['id'] == ours_id)
                outgoing_ids = {p['id'] for p in drops}
                if not outgoing_ids <= {e['playerId'] for e in team['roster']['entries']}:
                    raise ValueError('Outgoing player not rostered')
                entries = [e for e in team['roster']['entries'] if e['playerId'] not in outgoing_ids]
                for add in adds:
                    incoming = deepcopy(pool[add['id']])
                    pool_entry = incoming.get('playerPoolEntry', incoming)
                    # A hypothetical acquisition owns no already-locked ESPN start.
                    entries.append({'playerId': add['id'], 'lineupSlotId': 12, 'playerPoolEntry': pool_entry})
                team['roster']['entries'] = entries
                changed_days = _with_recent(forecast(changed), recent)
                candidate['assessment'] = {**_delta(baseline, changed_days, scores, headline, slots_n, len(adds)),
                                           'model': 'scenario-v2', 'through': through.isoformat(), 'blocked_reason': None}
                if ranked:
                    candidate['assessment']['spread_shadow'] = {
                        **paired_delta(spread_days(baseline), spread_days(changed_days), scores, trials=TRIALS),
                        'label': 'Changed assumptions; not validated'}
            except (KeyError, TypeError, ValueError, StopIteration) as error:
                candidate['assessment'] = {'blocked_reason': str(error) or 'Captured player inputs unavailable'}
    except (KeyError, TypeError, ValueError, StopIteration) as error:
        for c in selected:
            c['assessment'] = {'blocked_reason': str(error) or 'Captured matchup inputs unavailable'}
