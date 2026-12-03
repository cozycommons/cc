"""Eye-test signals beside each player. Read-only and display only: no decision reads this.

Shadows and research that have not earned decision use (minutes-trend-v1, betting lines,
pundit takes) stay visible here instead of being thrown away. Nothing here feeds a
forecast, lineup, autopilot, trade or publish path; tests pin server.py as the only importer.
`autopilot` reads autopilot's journal after the fact and says what the eye test would
have said about each step; it never reaches the decision.
"""
import json
from datetime import datetime, timezone

from nbastats import garbage
from nbastats.store import pregame_lines
from . import absence as absence_v1, role as role_v1, fraud_watch, limbo as limbo_v1, limbo_events, judge, minutes_trend, news_watch, player_value, pundits, pundit_sentiment, tags, teammate_out

VERSION = 'eye-test-v1'
BASIS = ('Eye test only: shadows and research kept out of every decision. Judge answers are judge-v1, '
         'unproven. Minutes trend is '
         'minutes-trend-v1 (gate not passed); lines are the latest pregame snapshot; takes are '
         'current pundit calls with their ahead/confirming label. Fraud watch is '
         'fraud-watch-v1, unproven; autopilot reads its saved runs only to block or discount adds. Bench '
         'risk is bench-risk-v1, an unproven tag that no decision reads.')
SWING = 2.0  # FPTS between minutes-trend and its baseline that earns a flag; frontend EYE_SWING matches.
TAKE_FIELDS = ('creator', 'source_labels', 'stance', 'horizon', 'horizon_days', 'reason', 'url', 'published_at',
               'kind', 'question')  # kind 'comment_reply' carries a paraphrased viewer question.
RECENT = 10  # Settled box lines per player behind the player sheet's FPTS sparkline.
RECENT_BASIS = ('Settled box scores in league scoring; facts, not eye test. DNP has no points. '
                'Blowout minutes are garbage-v1 from play-by-play (eye test, not in any forecast).')


def _trend(row):
    return {'event_id': row['event_id'], 'tipoff': row['tipoff'], 'minutes': row['minutes_pred'],
            'espn_minutes': row['projected_minutes'], 'basis': row['minutes_basis'],
            'points': row['mean_if_play'], 'baseline': row['baseline_if_play'],
            'returning': row.get('returning'), 'games_missed': row.get('games_missed')}


def current_takes(db, now):
    """Usable, resolved, unexpired takes not superseded by the same creator, newest first."""
    found = {}
    for take in reversed(pundits.takes(db, as_of=now)):
        if (take.get('player_id') and not take['superseded'] and pundits.usable(take)
                and pundits.expires_at(take) > now):
            found.setdefault(take['player_id'], []).append(
                {**{k: take.get(k) for k in TAKE_FIELDS}, 'label': take['labels']['take'],
                 'filtered': 'category-only' if pundit_sentiment.category_only(take) else None})
    return found


def recent_fpts(db, account_id, season, now, *, stats_file=None):
    """Each player's last settled box lines with league fantasy points, oldest first. Rides this
    display-only route so the sheet needs no new one; it is not an eye-test signal."""
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not {'breakout_games', 'breakout_forecasts'} <= tables:
        return {}
    row = db.execute('SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=? '
                     'ORDER BY tipoff DESC LIMIT 1', (account_id, season)).fetchone()
    scoring = json.loads(row[0]).get('scoring') if row else None
    if not scoring:
        return {}
    cut, games, rows = now.isoformat(), {}, []
    for pid, raw in db.execute("SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=? "
                               "ORDER BY json_extract(payload,'$.tipoff')", (account_id, season)):
        game = json.loads(raw)
        if game.get('tipoff', '') >= cut or game.get('observed_at', '') > cut:
            continue
        rows.append((pid, game))
    blowouts = garbage.games({g.get('event_id') for _, g in rows}, stats_file)
    judged = judge.display(db, now)[0] if judge.has_tables(db) else {}
    for pid, game in rows:
        tip = datetime.fromisoformat(game['tipoff'].replace('Z', '+00:00')).astimezone(minutes_trend.ET)
        stats = {int(k): v for k, v in (game.get('stats') or {}).items()}
        games.setdefault(pid, []).append({'date': tip.date().isoformat(), 'minutes': game.get('minutes'),
                                          'fpts': None if game.get('dnp') else minutes_trend.points(stats, scoring),
                                          **({'dnp': True} if game.get('dnp') else {}),
                                          **_blowout((blowouts.get(str(game.get('event_id'))) or {}).get(pid),
                                                     judged.get((str(game.get('event_id')), pid)))})
    return {str(pid): rows[-RECENT:] for pid, rows in games.items()}


def _blowout(row, answer=None):
    """garbage-v1 for one box line, only when it found blowout minutes, with any judge answer; display only."""
    if not row or not (row['garbage_minutes'] or row['flag']):
        return {}
    return {'garbage': {'version': garbage.VERSION, 'minutes': row['garbage_minutes'], 'near': row['near_minutes'],
                        'flag': row['flag'], 'final_margin': row['final_margin'],
                        **({'judge': {k: answer[k] for k in ('answer', 'confidence', 'evidence')}} if answer else {})}}


def report(store, now=None, *, lines_file=None):
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    db = store.db
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'version': VERSION, 'basis': BASIS, 'players': {}, 'error': 'One connected account is required.'}
    account_id, season = accounts[0]
    trend = minutes_trend.upcoming(db, account_id, season, now)
    values = player_value.upcoming(db, account_id, season, now)
    lines = pregame_lines({row['event_id'] for row in trend.values()}, lines_file)
    takes = current_takes(db, now)
    sentiment = pundit_sentiment.report(db, now)
    absences = judge.display(db, now)[1] if judge.has_tables(db) else {}
    news = news_watch.display(db, now) if news_watch.has_tables(db) else {}
    current = absence_v1.display(db, now)  # absence-v1: official report and flags, display only
    events = limbo_events.display(db, now)  # limbo-events-v1: team, IR-eligibility and override events
    roles = role_v1.display(db, now)  # role-v1: the saved daily freeze, display only
    if roles:
        from .position_absences import PositionAbsences

        positions = PositionAbsences(db, season, now)
        for pid, row in roles.items():
            role_v1.add_position_context(row, pid, positions)
    from . import vacated

    vacated_lines = vacated.display(db, now)
    stuck = limbo_v1.display(store, now)  # limbo-v1: hold or pivot, display only
    fraud = fraud_watch.report(store, now, stats_file=lines_file)
    fragile = {int(pid): row for pid, row in fraud.pop('by_id', {}).items()}
    tagged = tags.report(store, now, stats_file=lines_file)
    marks = {int(pid): row for pid, row in tagged.pop('by_id', {}).items()}
    opportunity = teammate_out.report(store, now)
    tagged['versions'] = {**tagged['versions'], 'teammate_out': teammate_out.VERSION}
    for p in opportunity['players']:
        if p['tagged']:
            existing = marks.setdefault(p['id'], {}).get('teammate_out')
            if not existing or p['score'] > existing['score']:
                marks[p['id']]['teammate_out'] = p
    players = {}
    for pid in set(trend) | set(takes) | set(values) | set(absences) | set(fragile) | set(marks) | set(news) | set(current) | set(events) | set(stuck) | set(sentiment) | set(vacated_lines):
        row = trend.get(pid)
        line = lines.get(row['event_id']) if row else None
        players[pid] = {'minutes_trend': _trend(row) if row else None,
                        'player_value': ({'version': player_value.VERSION, 'rating': values[pid]['rating'],
                                          'ros': values[pid]['ros'].get('total'),
                                          'ros_games': len(values[pid]['ros'].get('games', [])),
                                          'event_id': values[pid]['event_id'], 'tipoff': values[pid]['tipoff'],
                                          'captured_at': values[pid]['captured_at'],
                                          'source_captured_at': values[pid]['source_captured_at'],
                                          'basis': 'Unvalidated shadow; display only.'} if pid in values else None),
                        'line': {'total': line['total'], 'spread': abs(line['spread']) if line['spread'] is not None else None,
                                 'open_total': line['open_total'], 'provider': line['provider'],
                                 'captured_at': line['captured_at']} if line else None,
                        'takes': takes.get(pid, []), 'pundit_sentiment': sentiment.get(pid),
                        'judge_absence': absences.get(pid),
                        'fraud_watch': fragile.get(pid), 'tags': marks.get(pid), 'news': news.get(pid),
                        'absence': current.get(pid), 'limbo': events.get(pid), 'role': roles.get(pid),
                        'limbo_hold': stuck.get(pid), 'vacated': vacated_lines.get(pid)}
    return {'version': VERSION, 'as_of': now.isoformat(), 'basis': BASIS, 'read_only': True,
            'players': {str(pid): value for pid, value in players.items()},
            'player_value_scorecard': player_value.scorecard(),
            'recent_fpts': recent_fpts(db, account_id, season, now, stats_file=lines_file), 'recent_basis': RECENT_BASIS,
            'fraud_watch': fraud, 'tags': tagged, 'teammate_out': opportunity, 'news_version': news_watch.VERSION,
            'absence_version': absence_v1.VERSION, 'limbo_version': limbo_events.VERSION,
            'limbo_hold_version': limbo_v1.VERSION}


def _note(row, takes):
    """The per-player signals a verdict reads: a minutes-trend swing and current take directions."""
    gap = row['mean_if_play'] - row['baseline_if_play'] if row else None
    return {'event_id': row and row['event_id'], 'points': row and row['mean_if_play'],
            'baseline': row and row['baseline_if_play'],
            'swing': 0 if gap is None or abs(gap) < SWING else (1 if gap > 0 else -1),
            'takes': [{k: t.get(k) for k in ('creator', 'source_labels', 'stance', 'label')} for t in takes if not t.get('filtered')]}


def verdict(add, drop):
    """'caution' if any signal favours the drop over the add, 'agrees' if signals only favour the add."""
    caution, support = [], []
    for side, note, sign in (('add', add, 1), ('drop', drop, -1)):
        if note['swing']:
            (support if note['swing'] * sign > 0 else caution).append(
                f"{side} minutes trend {'above' if note['swing'] > 0 else 'below'} baseline")
        for take in note['takes']:
            (support if pundits.DIRECTION[take['stance']] * sign > 0 else caution).append(
                f"{side}: {pundits.creator_label(take)} {take['stance']}")
    return {'call': 'caution' if caution else 'agrees' if support else 'quiet', 'caution': caution, 'support': support}


def autopilot(store, review):
    """What the eye test would have said at each journaled autopilot step, and how those steps turned out.

    Signals are as of the run: minutes-trend rows frozen by then and takes current then. Outcomes
    come from the review's hindsight rows, joined on the run each was first proposed in. Descriptive only: no gate, weight or guard reads it.
    """
    result = {'version': VERSION, 'basis': 'Eye test only; autopilot decided without it.',
              'steps': [], 'holds': {}, 'summary': {}}
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return result
    account_id, season = accounts[0]
    db = store.db
    for run in review.get('runs') or []:
        step = run.get('step')
        if not step:
            continue
        at = datetime.fromisoformat(run['recorded_at']).astimezone(timezone.utc)
        trend, takes = minutes_trend.upcoming(db, account_id, season, at), current_takes(db, at)
        add, drop = (_note(trend.get(p['id']), takes.get(p['id'], [])) for p in (step['add'], step['drop']))
        result['steps'].append({'recorded_at': run['recorded_at'], 'status': run['status'], 'add_id': step['add']['id'],
                                'drop_id': step['drop']['id'], 'effective_date': step['effective_date'],
                                'add': add, 'drop': drop, **verdict(add, drop)})
    # Notes are per run; the record follows hindsight, which scores each step once, from its first run.
    key = lambda r, add, drop, day: (r['recorded_at'], add, drop, day)
    by_run = {key(s, s['add_id'], s['drop_id'], s['effective_date']): s for s in result['steps']}
    scored = [(by_run[k]['call'], h) for h in review.get('hindsight') or []
              if (k := key(h, h['add']['id'], h['drop']['id'], h['effective_date'])) in by_run]
    for call in ('caution', 'agrees', 'quiet'):
        settled = [h['delta'] for c, h in scored if c == call and h['settled'] and h['delta'] is not None]
        result['summary'][call] = {'steps': sum(c == call for c, _ in scored), 'settled': len(settled),
                                   'add_won': sum(d > 0 for d in settled),
                                   'mean_delta': round(sum(settled) / len(settled), 1) if settled else None}
    now = datetime.fromisoformat(review['as_of']).astimezone(timezone.utc) if review.get('as_of') else datetime.now(timezone.utc)
    trend, takes = minutes_trend.upcoming(db, account_id, season, now), current_takes(db, now)
    for player in (review.get('hold_bar') or {}).get('players') or []:
        note = _note(trend.get(player['id']), takes.get(player['id'], []))
        if note['swing'] or note['takes']:
            result['holds'][str(player['id'])] = note
    return result
