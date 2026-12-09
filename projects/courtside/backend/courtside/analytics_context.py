"""Owner-only display context from captured inputs. No network or invented counters."""
import json
from datetime import date, datetime, timedelta
from statistics import median
from zoneinfo import ZoneInfo

PT = ZoneInfo('America/Los_Angeles')


def league_settings(payload, cached=None):
    settings = payload.get('settings', {})
    # Preserve ESPN's exact fields; presentation must not turn absent values into facts.
    calendar = None
    schedule = settings.get('scheduleSettings', {})
    if (cached or {}).get('first') and all(schedule.get(k) for k in ('matchupPeriodCount','playoffMatchupPeriodLength','playoffTeamCount')):
        from .season import matchup_calendar
        import math
        regular, length, teams = (int(schedule[k]) for k in ('matchupPeriodCount','playoffMatchupPeriodLength','playoffTeamCount'))
        if regular>0 and length>0 and teams>=2 and not teams & (teams-1):
            weeks=matchup_calendar(date.fromisoformat(cached['first']),regular,length,teams)
            calendar={'regular_end':weeks[regular-1][1].isoformat(),'playoff_rounds':[{'start':weeks[regular+i*length][0].isoformat(),'end':weeks[regular+(i+1)*length-1][1].isoformat()} for i in range(int(math.log2(teams)))], 'caveat':'Derived from captured opener and league round lengths; subject to ESPN merged weeks / All-Star calendar.'}
    return {'source': 'ESPN mSettings', 'owner_only': True, 'calendar': calendar,
            **{key: settings.get(key, {}) for key in
               ('acquisitionSettings', 'tradeSettings', 'scheduleSettings', 'rosterSettings')}}


def deadline(payload, slates, now):
    lock = payload.get('settings', {}).get('rosterSettings', {}).get('rosterLocktimeType')
    today = now.astimezone(PT).date().isoformat()
    slate = next((s for s in slates if s['date'] == today), None)
    tips = [datetime.fromisoformat(g['start'].replace('Z', '+00:00'))
            for g in (slate or {}).get('games', {}).values() if g.get('start')]
    tip = min(tips) if tips and lock == 'FIRSTGAME_SCORINGPERIOD' else None
    return {'lock_type': lock, 'date': today, 'deadline': tip.isoformat() if tip else None,
            'state': ('locked' if now >= tip else 'open') if tip else
                     'no_games' if lock == 'FIRSTGAME_SCORINGPERIOD' and slate is not None
                     and not (slate.get('games') or {}) else 'unverified',
            'basis': 'First NBA tip of the scoring day' if tip else None}


def season_history(store, account, now):
    if not store.db.execute("SELECT 1 FROM sqlite_master WHERE name='breakout_games'").fetchone():
        return {}
    result = {}
    for pid, raw in store.db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                                      (account['id'], account['season'])):
        game = json.loads(raw)
        if game.get('tipoff', '') < now.isoformat() and game.get('observed_at', '') <= now.isoformat():
            result.setdefault(pid, []).append(game)
    return result


def cached_schedule(store, season):
    if not store.db.execute("SELECT 1 FROM sqlite_master WHERE name='season_schedules'").fetchone():
        return {}
    row = store.db.execute('SELECT payload FROM season_schedules WHERE season=?', (season,)).fetchone()
    return json.loads(row[0]) if row and row[0] else {}


def player_context(card, slates, now, through=None, history=(), cached=None):
    day = now.astimezone(PT).date()
    end = date.fromisoformat(through) if through else day+timedelta(days=6-day.weekday())
    next_week = day+timedelta(days=7-day.weekday())
    windows = [('this_week', day, day+timedelta(days=6-day.weekday())), ('matchup_remaining', day, end), ('next_week', next_week, next_week+timedelta(days=6))]
    schedule = {}
    known = {s['date']: s for s in slates if s.get('games') is not None and not s.get('schedule_error')}
    for key, start, stop in windows:
        dates = [(start+timedelta(days=i)).isoformat() for i in range(max(0, (stop-start).days+1))]
        cached_days = (cached or {}).get('days', {})
        count = 0
        covered = []
        for d in dates:
            if d in known:
                game = known[d]['games'].get(card.get('team'))
                count += bool(game and datetime.fromisoformat(game['start'].replace('Z', '+00:00')) > now)
                covered.append(d)
            elif d > day.isoformat() and d in cached_days:
                count += card.get('team') in cached_days[d]
                covered.append(d)
        complete = len(covered) == len(dates)
        schedule[key] = {'games': count if complete else None, 'observed_games': count,
                         'coverage': 'complete' if complete else 'partial', 'schedule_as_of': (cached or {}).get('captured_at'), 'start': start.isoformat(), 'end': stop.isoformat()}
    norm = median([g['minutes'] for g in history if g.get('minutes', 0) > 0] or [0])
    injured = card.get('injury') in {'OUT', 'INJURY_RESERVE', 'DAY_TO_DAY'}
    exits = sum(bool(injured and norm >= 15 and 0 < g.get('minutes', 0) < norm*.5) for g in history)
    return {'schedule_context': schedule, 'health_context': {'status': card.get('injury', 'UNKNOWN'),
                'observed_games': len(history), 'possible_injury_exits': exits,
                'missed_games': None, 'coverage': 'cached final boxes only; missed games unverified',
                'source': 'App rule; low-minutes games with current injury designation are possible exits'},
            'tier_provenance': 'App rule'}
