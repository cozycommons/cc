"""Scheduled guarded swaps and the owner-authorized free-move absence lifecycle.

Owner authorization 2026-11-03; scope and guards in docs/autopilot.md. Only the
CLI imports this module. Server routes, read jobs, scripts and publish never do.
Token-free: no model calls. Fresh ESPN reads go through the read gateway.
"""
import time
import uuid
from datetime import datetime, timedelta, timezone

from espn.espn_client import EspnAuthError, EspnClient, EspnError
from espn.roster_swap import SwapRefused, TransactionBusy, swap
from . import autopilot

READ_VIEWS = ['mSettings', 'mTeam', 'mRoster', 'mMatchupScore', 'mScoreboard', 'mDraftDetail']
GATE_MARGIN = timedelta(minutes=2)  # The POST must land before first tip, not race it.
# Owner, 2026-11-13: "Agreed with all" (docs/resilience.md, decision 1). The free lane refuses a truncated
# week search, and add-path's default 6,000 nodes truncate a 7-day, 7-add week (120k completes it in about
# 5 s, docs/add-path-search.md). Autopilot's own plan and the lane's checks search this far; still-truncated
# searches are still refused. Other add-path callers keep the default.
FREE_LANE_NODE_BUDGET = 120_000
# Owner, 2026-11-13: "Agreed with all" (decision 3). A roster transaction in flight (a manual swap) costs
# the run one 60 s wait and one fresh retry, every read and guard repeated, instead of the slot.
BUSY_RETRY_SECONDS = 60


def utcnow():
    return datetime.now(timezone.utc)


def card_builder(account, base, ours, now, recent, weights, protected, reports, season_days, born=None):
    """Same fields as radar.collect's role cards (radar.py is byte-protected)."""
    from . import decision_policy, trade_lenses
    from .acquisitions import roster_acquisition
    from .forecast_model import team_dates
    from .market import player_card

    def card(entry):
        base_card = player_card(entry, account['season'], reports)
        if base_card.get('injury_report') and season_days:
            base_card['season_dates'] = team_dates(season_days, base_card['team'])
        player = entry.get('player', entry.get('playerPoolEntry', {}).get('player'))
        lens = trade_lenses.player_lens(player, account['season'], recent.get(base_card['id'], []), weights)
        return {**base_card, **lens, 'projection': base_card['projection'],
                'age': decision_policy.player_age(player, now, (born or {}).get(base_card['id'])),
                'protected': base_card['id'] in protected,
                'acquired': roster_acquisition(entry, ours['id'], (base.get('draftDetail') or {}).get('picks', [])),
                'patient_hold': decision_policy.patient_hold(entry, ours['id'], base, lens)}
    return card


def gather(store, account, client, now, games_for_day, scoreboard=None, *, minutes_on=True):
    """Fresh reads plus Radar's card and acquisition-rule logic; no cached league."""
    from espn.lineup import _period_date_map, _scoreboard_window, find_member_team, scoring_items
    from espn.scoreboard import ScoreboardClient
    from . import analytics_context, decision_policy, injury_feed, minutes_trend, radar, trade_lenses
    from .forecast_model import fit_shrink, scoring_date
    from .market import availability_labels
    from .roster_policy import get_policy, protected_ids
    from .stream_assessment import matchup_through
    with client.fresh_reads():
        base = client.get_league(READ_VIEWS)
        pool_entries = client.get_available_players()
    ours = find_member_team(base, account['swid'])
    policy = get_policy(store)
    # Radar's as-of injury feed: shared return-date availability; a failure keeps the default rule.
    feed = injury_feed.capture(store.db, now)
    card = card_builder(account, base, ours, now, trade_lenses.cached_history(store, account, now),
                        scoring_items(base), protected_ids(policy), injury_feed.reports(feed),
                        analytics_context.cached_schedule(store, account['season']).get('days'),
                        decision_policy.saved_birthdates(store.db))
    entries = ours.get('roster', {}).get('entries', [])
    roster = [card(e) for e in entries]
    pool = [card(e) for e in pool_entries]
    # As in Radar: injured players elsewhere can explain an observed role gain (annotation only).
    injured = [card(e) for t in base['teams'] if t['id'] != ours['id']
               for e in t.get('roster', {}).get('entries', [])
               if e['playerPoolEntry']['player'].get('injuryStatus') in {'OUT', 'INJURY_RESERVE'}]
    period = base['scoringPeriodId']
    day = _period_date_map(base).get(period)
    if day is None:
        first = (scoreboard or ScoreboardClient()).first_regular_season_date(*_scoreboard_window(account['season']))
        if first is None:
            raise ValueError('No scoring calendar')
        day = first + timedelta(days=period - base.get('status', {}).get('firstScoringPeriod', 1))
    slates = [{'date': (day + timedelta(days=i)).isoformat(), 'games': games_for_day(day + timedelta(days=i))}
              for i in range(7)]
    availability_labels(roster + pool + injured, slates, scoring_date(now))
    decision_policy.annotate(roster + pool + injured, roster_ids={p['id'] for p in roster}, slates=slates, payload=base)
    saved = store.get_preference(f"simulation:{account['id']}", {})
    try:
        through = matchup_through(base, now, saved).isoformat()
    except (KeyError, TypeError, ValueError):
        through = None  # The planner blocks on an unverified calendar.
    # Every free-agent input (replacement, planning, step scoring) uses the corrected pool.
    bias = autopilot.fa_bias(store.db, account['id'], account['season'], now, scoring_items(base))
    # Pundit evidence once per run, as of run start, for rostered players and planner candidates.
    injuries = autopilot.pundit_injuries(roster + pool)
    pundit = autopilot.pundit_read(store, list(injuries), now, injuries=injuries)
    # minutes-trend-v1.1 scales autopilot's own projections; ESPN's projected minutes from the raw reads.
    raw = [e.get('player', e.get('playerPoolEntry', {}).get('player')) for e in entries + pool_entries]
    minutes = autopilot.minutes_read(store.db, account['id'], account['season'], now,
                                     {p['id']: minutes_trend.projection(p, account['season']) for p in raw},
                                     enabled=minutes_on)
    # shop-v1: each rostered player's most recent box line, from the same store minutes-trend reads.
    games = autopilot.last_games(store.db, account['id'], account['season'], now, [c['id'] for c in roster],
                                 scoring_items(base))
    # fraud-watch-v1: fragile free agents are discounted or blocked (protection only), from its saved run.
    fraud = autopilot.fraud_read(store.db, now)
    rest = autopilot.rest_read(store.db, account['id'], account['season'], now,
                               enabled=autopilot.config(store)['rest_risk'] == 'on')
    roster = autopilot.apply_rest(roster, rest)
    pool = autopilot.apply_rest(pool, rest)
    shrink = fit_shrink(store.db, account['id'], account['season'], as_of=now.isoformat())['factor']
    # fa-/roster-realized-v1: after minutes trend, values shrink toward realized per-game (owner switches).
    pickups = autopilot.recent_pickups(entries, now)
    free_on, roster_ids = autopilot.realized_scope(autopilot.config(store), pickups)
    realized = autopilot.fa_realized(store.db, account['id'], account['season'], now, scoring_items(base),
                                     enabled=free_on or roster_ids is None or bool(roster_ids),
                                     observed=autopilot.config(store)['observed'])
    # stream-worth-v1: each free agent's recent games against his team's, read once for the plan and the guard.
    health = autopilot.stream_health(store.db, account, now, analytics_context.cached_schedule(
        store, account['season']).get('days') or {}, scoring_items(base), pool)
    pool = [{**p, 'stream_health': health.get(p['id'])} for p in pool]
    return {'base': base, 'policy': policy, 'last_games': games,
            'roster': autopilot.apply_pundit(autopilot.apply_realized(autopilot.apply_minutes(
                autopilot.correct_pickups(roster, bias, pickups), minutes), realized, shrink, roster_ids), pundit),
            'pool': autopilot.apply_fraud(autopilot.apply_pundit(autopilot.apply_realized(autopilot.apply_minutes(
                autopilot.correct_pool(autopilot.fallback_pool(store, account, pool, now, scoring_items(base)), bias),
                minutes), realized if free_on else None, shrink), pundit), fraud),
            'fraud': fraud, 'fa_bias': bias, 'minutes': minutes, 'pundit': pundit, 'injuries': injuries, 'slates': slates,
            'fa_realized': {**{k: realized[k] for k in ('version', 'status', 'k')}, 'free_agents': free_on,
                            'roster': 'all' if roster_ids is None else 'pickups' if roster_ids else 'none'},
            'roster_observed': roster, 'pool_observed': pool,
            'roster_entries': [{k: e.get(k) for k in ('playerId', 'acquisitionDate', 'acquisitionType')} for e in entries],
            'shrink': shrink,
            'rules': radar.acquisition_rules(store, account, base, ours, saved), 'through': through,
            'matchup': base.get('status', {}).get('currentMatchupPeriod'),
            'injury_feed': injury_feed.reference(feed).get('status')}


def planner_inputs(inputs, hold_row, history, cfg, mode, cooldown=frozenset(), denied=frozenset()):
    """Holds and same-day acquisitions become planner protections; dropped, owner-denied and
    fraud-watch-blocked players leave the pool. Cards carry their rotating spot for plan labels."""
    held, pinned = set(hold_row['holds']) | set(cooldown), set(cfg['pins']['droppable'])
    spots = {p['id']: p.get('rotating') for p in hold_row.get('players', [])}
    roster = [{**p, 'protected': bool(p.get('protected')) or p['id'] in held, 'rotating': spots.get(p['id']),
               'patient_hold': bool(p.get('patient_hold')) and p['id'] not in pinned} for p in inputs['roster']]
    recent = history.get('recent_dropped', set())
    bums = {p['id'] for p in inputs['pool'] if p['id'] in recent
            and not autopilot.readd_ok(autopilot.ros_value(p, inputs['shrink']), hold_row.get('bar'))}
    banned = history['live_dropped'] | (history['shadow_dropped'] if mode == 'shadow' else set()) | set(denied) | bums
    return roster, [p for p in inputs['pool'] if p['id'] not in banned and not p.get('fraud_blocked')]


def build_plan(store, inputs, holds, history, cfg, mode, now, cooldown):
    """One add-path build shared by approval preview and scheduled decisions."""
    from . import add_path
    roster, pool = planner_inputs(inputs, holds, history, cfg, mode, cooldown,
                                  autopilot.denied_ids(store, now))
    expiries = autopilot.hold_expiries(inputs['roster'], inputs['pool'], holds,
        shrink=inputs['shrink'], policy=inputs['policy'], cfg=cfg, now=now,
        pundit=inputs['pundit'], minutes=inputs['minutes'], games=inputs.get('last_games'))
    roster = [dict(p, drop_after=expiries.get(p['id'])) for p in roster]
    from . import analytics_context
    schedule = analytics_context.cached_schedule(store, inputs.get('season') or inputs['base'].get('seasonId')).get('days', {})
    roster, pool = autopilot.keep_cards(roster, pool, holds, cfg, inputs['policy'], cooldown, schedule, inputs['shrink'],
                                         holds_absolute=True)
    plan = add_path.build(roster, pool, inputs['slates'], inputs['base'], now, inputs['rules'],
                          inputs['through'], shrink=inputs['shrink'], node_budget=FREE_LANE_NODE_BUDGET)
    return roster, pool, plan


def approve_plan(store, account, *, confirm=False, client=None, now=None, games_for_day=None):
    """Fresh read-only preview; only --confirm writes the approval preference."""
    from .today import fetch_games
    from .storage import SQLiteStore
    now = now or utcnow()
    cfg = autopilot.config(store)
    if cfg['mode'] == 'off' or autopilot.killed():
        raise autopilot.ConfigError('Enable autopilot and clear the kill switch before approving a plan.')
    with autopilot.run_lock() as acquired:
        if not acquired:
            raise autopilot.ConfigError('Another autopilot run holds the lock.')
        client = client or EspnClient(account['espn_s2'], account['swid'], account['league_id'], account['season'])
        # Collection helpers may cache evidence. Keep preview entirely off the saved database.
        preview = SQLiteStore(':memory:')
        try:
            store.db.backup(preview.db)
            inputs = gather(preview, account, client, now, games_for_day or fetch_games,
                            minutes_on=cfg['minutes_trend'] == 'on')
            day = autopilot.pacific_date(now.isoformat())
            cooldown = autopilot.acquired_today(preview, account['id'], day, inputs['roster_entries'])
            holds = autopilot.hold_list(inputs['roster'], inputs['pool'], shrink=inputs['shrink'],
                policy=inputs['policy'], cfg=cfg, now=now, fa_bias=inputs['fa_bias'], pundit=inputs['pundit'],
                minutes=inputs['minutes'], games=inputs.get('last_games'), cooldown=cooldown)
            history = autopilot.matchup_history(preview, account['id'], account['season'], inputs['matchup'], day)
            _, _, plan = build_plan(preview, inputs, holds, history, cfg, 'live', now, cooldown)
            result = {'matchup': inputs['matchup'], 'season': account['season'], 'approved_at': now.isoformat(),
                      'capture': {'captured_at': now.isoformat(), 'scoring_period': inputs['base']['scoringPeriodId']},
                      'through': inputs['through'], 'gain': plan['plan']['gain'], 'steps': [
                          {'date': step['effective_date'], 'add_id': step['add']['id'],
                           'add_name': step['add']['name'], 'drop_id': step['drop']['id'],
                           'drop_name': step['drop']['name'], 'status': 'pending'}
                          for step in plan['plan']['steps'] if step.get('add') and step.get('drop')]}
        finally:
            preview.close()
        if confirm:
            store.set_preference(f"approved_plan:{account['id']}", result)
        return {'approved_plan': result, 'saved': confirm}


def horizon(slates, now, through):
    from .forecast_model import scoring_date
    as_of = scoring_date(now)
    return [s for s in slates if through and as_of <= s['date'] <= through]


def roster_state(cards):
    """What the decision relied on per rostered player; any difference aborts the POST."""
    return {c['id']: (c['slot'], c['injury'], c['lineup_locked'], c['roster_locked'], c['droppable']) for c in cards}


def final_gate(store, account, *, decided, step, plan, league, clock, games_today):
    """Runs inside swap after its last network read, immediately before the POST.

    Returns (status, reason) to abort, or None. Everything here is local, and the
    clock is read last so crossing the lock during the reads cannot submit.
    """
    from espn.lineup import find_member_team
    from .market import player_card
    from .roster_policy import get_policy, protected_ids
    account_id, drop_id = account['id'], step['drop']['id']
    problem = autopilot.fresh_guards(store, account_id, plan['acquisitions'], decided['reserve'])
    if problem and problem[0] != 'refused':
        return problem  # Kill switch or halt.
    unresolved = autopilot.unresolved_swaps(store, account_id, decided['acknowledged_swap_seq'])
    if unresolved:
        return 'unresolved', ('Unresolved swap journal appeared before the POST: '
                              + ', '.join(f"{a['status']} {a['attempt_id']}" for a in unresolved))
    try:
        cfg = autopilot.config(store)
    except autopilot.ConfigError:
        return 'changed', 'Autopilot config became invalid'
    if decided.get('approved_plan'):
        approval = autopilot.approved_plan(store, account_id, clock(), matchup=decided['period'][2])
        if approval != decided['approved_plan']:
            return 'changed', 'Plan approval changed since the decision'
    elif cfg['mode'] != 'live':
        return 'changed', f"Autopilot mode is now {cfg['mode']}"
    if cfg != decided['cfg']:
        return 'changed', 'Autopilot config or pins changed since the decision'
    if sorted(protected_ids(get_policy(store))) != decided['protected']:
        return 'changed', 'Policy protections changed since the decision'
    latest = autopilot.latest_hold_list(store, account_id)
    if not latest or latest['seq'] != decided['hold_seq'] or (drop_id in latest['holds'] and not decided.get('approved_plan')):
        return 'changed', 'Hold list changed since the decision'
    injuries = decided['pundit']['injuries']
    evidence = autopilot.pundit_read(store, list(injuries), clock(), injuries=injuries)
    if autopilot.pundit_digest(evidence, injuries) != decided['pundit']['digest']:
        return 'changed', (f"Pundit evidence for {step['add']['name']} or {step['drop']['name']} "
                           'changed since the decision')
    if autopilot.fraud_digest(autopilot.fraud_read(store.db, clock()), step['add']['id']) != decided['fraud']:
        return 'changed', f"Fraud-watch evidence for {step['add']['name']} changed since the decision"
    try:
        entries = (find_member_team(league, account['swid']).get('roster') or {}).get('entries', [])
        cards = {c['id']: c for c in (player_card(e, account.get('season')) for e in entries)}
    except (KeyError, TypeError, ValueError):
        return 'changed', 'Fresh roster unreadable'
    if roster_state(cards.values()) != decided['roster']:
        return 'changed', 'Roster, slots, health or locks changed since the decision'
    drop = cards[drop_id]
    if (drop['slot'] == 13 or drop['injury'] != 'ACTIVE' or drop['lineup_locked'] or drop['roster_locked']
            or not drop['droppable']):
        return 'changed', f"{drop['name']} is no longer an eligible drop"
    if drop_id in autopilot.acquired_today(store, account_id, decided['as_of'], entries):
        return 'changed', f"{drop['name']} was acquired today (same-day cooldown)"
    period = (league.get('seasonId'), league.get('scoringPeriodId'),
              (league.get('status') or {}).get('currentMatchupPeriod'))
    if period != decided['period']:
        return 'changed', 'Scoring period or matchup changed since the decision'
    if problem:
        return problem  # Fresh counter below 1 + reserve.
    now = clock()
    lock = plan.get('roster_lock') or {}
    try:
        deadline = datetime.fromisoformat(lock['deadline'].replace('Z', '+00:00'))
    except (KeyError, AttributeError, TypeError, ValueError):
        deadline = None
    if lock.get('state') != 'open' or deadline is None or now + GATE_MARGIN >= deadline:
        return 'changed', f"Roster lock deadline {lock.get('deadline')} reached or unverified"
    if now.astimezone(autopilot.PT).date().isoformat() != decided['as_of'] or lock.get('date') != decided['as_of']:
        return 'changed', 'Scoring date changed since the decision'
    for player in (step['add'], step['drop']):
        game = games_today.get(player.get('team'))
        if game and (game.get('state') != 'pre'
                     or datetime.fromisoformat(game['start'].replace('Z', '+00:00')) <= now + GATE_MARGIN):
            return 'changed', f"{player['name']}'s game has started"
    return None


def roster_ids(league, account):
    from espn.lineup import find_member_team
    return {e['playerId'] for e in (find_member_team(league, account['swid']).get('roster') or {}).get('entries', [])}


def run(store, account, *, client=None, now=None, clock=None, games_for_day=None, scoreboard=None,
        notifier=None, alert=None, submit=swap, sleep=time.sleep):
    """One scheduled run. Shadow journals the decision; live may submit once."""
    clock = clock or utcnow
    now = now or clock()
    account_id = account['id']
    record = {'run_id': str(uuid.uuid4()), 'version': autopilot.VERSION, 'started_at': now.isoformat(),
              'mode': None, 'season': account.get('season')}

    approval = None

    def finish(status, **fields):
        if status == 'killed':
            autopilot.cancel_plan(store, account_id)
        # Only a changed or blocked step is the plan's page; errors and halts keep their own pushes.
        if approval and status == 'plan_step_changed':
            autopilot.plan_notice(store, account_id, approval, now, record.get('step'), notifier or autopilot.notify)
            record['plan_push_suppressed'] = True
        record.update(status=status, finished_at=clock().isoformat(), **fields)
        autopilot.journal(store, account_id, 'run', autopilot.compact_run(store, account_id, record, now), now)
        if fields.get('verified') or status == 'free_move_ok':
            # ESPN's reread confirmed a roster change: the server's roster watcher reads membership on
            # its next tick and recaptures Radar. roster_watch.check_key, written inline (pinned closure).
            store.set_preference(f"roster_check:{account['id']}:{account['season']}",
                                 clock().astimezone(timezone.utc).isoformat())
        return record

    # Every run, killed ones included, records its code and config hashes (local reads only):
    # readiness counts only runs after the last run on other or unknown code or config.
    try:
        record['code'] = autopilot.code_fingerprint()['sha256']
    except (OSError, SyntaxError, ValueError):
        record['code'] = None  # Unknown code marks a readiness boundary; the run itself proceeds.
    try:
        cfg = autopilot.config(store)
    except autopilot.ConfigError as error:
        cfg, invalid = None, error
    record.update(mode=cfg and cfg['mode'], config=cfg and autopilot.config_fingerprint(cfg))
    if autopilot.killed():
        autopilot.cancel_plan(store, account_id)
        return finish('killed', reason='Kill-switch file present; no ESPN reads.')
    if cfg is None:
        return finish('error', reason=f'Invalid autopilot config: {invalid}')
    if cfg['mode'] == 'off':
        autopilot.cancel_plan(store, account_id)
        return finish('off', reason='Autopilot mode is off.')
    with autopilot.run_lock() as acquired:
        if not acquired:
            return finish('busy', reason='Another autopilot run holds the lock.')
        context = {'store': store, 'account': account, 'cfg': cfg, 'record': record, 'finish': finish,
                   'now': now, 'clock': clock, 'notifier': notifier or autopilot.notify, 'alert': alert,
                   'games_for_day': games_for_day, 'submit': submit}
        if games_for_day is None:
            from .today import fetch_games
            context['games_for_day'] = fetch_games
        started = dict(record)
        for retry in (False, True):
            if retry:
                # Nothing was submitted; the retry starts from a clean record and fresh reads.
                sleep(BUSY_RETRY_SECONDS)
                now = context['now'] = clock()
                record.clear()
                record.update(started, busy_retried=True)
            try:
                client = client or EspnClient(account['espn_s2'], account['swid'], account['league_id'], account['season'])
                inputs = gather(store, account, client, now, context['games_for_day'], scoreboard,
                                minutes_on=cfg['minutes_trend'] == 'on')
            except EspnAuthError:
                return finish('error', reason='ESPN authentication failed; reconnect.')
            except (EspnError, OSError, ValueError, KeyError, TypeError) as error:
                # Exception text can carry ESPN responses; journal the type only.
                return finish('error', reason='Fresh ESPN read failed: ' + type(error).__name__)
            approval = autopilot.approved_plan(store, account_id, now, matchup=inputs['matchup'])
            if approval and approval.get('season') != account['season']:
                autopilot.cancel_plan(store, account_id)
                approval = None
            if approval:
                record['authorization'] = 'approved_plan'
            try:
                return _decide(client, inputs, approval=approval, **context)
            except TransactionBusy:
                if retry:
                    return finish('busy', reason='Another roster transaction is in flight; nothing submitted.')


def _decide(client, inputs, *, store, account, cfg, record, finish, now, clock, notifier, alert,
            games_for_day, submit, approval=None):
    from .forecast_model import scoring_date
    account_id, mode = account['id'], 'live' if approval else cfg['mode']
    # playoff-push-v1: decide with playoff knobs in a playoff matchup; the final gate compares the saved config.
    saved_cfg, cfg = cfg, autopilot.playoff_cfg(cfg, inputs['base'], inputs['matchup'])
    if cfg is not saved_cfg:
        record['playoff_push'] = {k: cfg[k] for k in autopilot.PLAYOFF_PUSH}
    bias = inputs['fa_bias']
    record.update(matchup=inputs['matchup'], injury_feed=inputs['injury_feed'],
                  fa_bias={k: bias.get(k) for k in ('version', 'status', 'bias', 'estimate', 'n', 'dates')},
                  fa_realized=inputs.get('fa_realized'),
                  minutes_trend=autopilot.minutes_journal(inputs['minutes']),
                  pundit=autopilot.pundit_journal(inputs['pundit'], inputs['roster'] + inputs['pool'],
                                                  inputs['injuries']),
                  fraud_watch=autopilot.fraud_journal(inputs.get('fraud') or {}, inputs['pool']))
    as_of = scoring_date(now)
    # Today's acquisitions never take a rotating spot, and stay planner protections below.
    cooldown = autopilot.acquired_today(store, account_id, as_of, inputs['roster_entries'])
    try:
        holds = autopilot.hold_list(inputs['roster'], inputs['pool'], shrink=inputs['shrink'],
                                    policy=inputs['policy'], cfg=cfg, now=now, fa_bias=record['fa_bias'],
                                    pundit=inputs['pundit'], minutes=inputs['minutes'],
                                    games=inputs.get('last_games'), cooldown=cooldown)
        hold_row = autopilot.save_hold_list(store, account, holds, record['run_id'])
    except (autopilot.HoldListUnavailable, KeyError, TypeError, ValueError) as error:
        reason = str(error) if isinstance(error, autopilot.HoldListUnavailable) else type(error).__name__
        return finish('no_hold_list', reason='Hold list unavailable; no action: ' + reason)
    record['hold_list_seq'] = hold_row['seq']
    record['rotating'] = [{'id': p['id'], 'name': p['name'], 'spot': p['rotating'], 'droppable': not p['hold']}
                          for p in sorted(holds['players'], key=lambda p: p['rotating'] or 0) if p['rotating']]
    # Names only: the push forwards these as "shop before dropping", never the reason's numbers.
    record['shop'] = [{'id': p['id'], 'name': p['name']} for p in holds['players'] if p['id'] in holds['shop']['held']]

    current = {p['id'] for p in inputs['roster']}
    state = autopilot.halt_state(store, account_id)
    attempts = autopilot.unresolved_swaps(store, account_id, state['acknowledged_swap_seq'])
    clearable = not state['halted'] or state['source'] in autopilot.AUTO_CLEAR
    if state['halted'] and clearable and state['attempts']:
        known = {a['attempt_id'] for a in attempts}
        attempts += [a for a in autopilot.attempts_by_id(store, account_id, set(state['attempts']))
                     if a['attempt_id'] not in known]
    if attempts and clearable and autopilot.outcome_verified(attempts, current):
        state = autopilot.resume(store, account_id, now, actor='reconciled: fresh roster shows the intended outcome',
                                 through_seq=max(a['seq'] for a in attempts))
        attempts = []
    unresolved = [a for a in attempts if a['status'] in autopilot.UNRESOLVED]
    if unresolved and not state['halted']:
        autopilot.halt(store, account_id, now, source='swap_journal', notifier=alert,
                       reason='Unresolved swap journal: ' + ', '.join(f"{a['status']} {a['attempt_id']}" for a in unresolved),
                       attempts=[a['attempt_id'] for a in unresolved])
        state = autopilot.halt_state(store, account_id)
    if state['halted']:
        return finish('halted', reason=state['reason'])

    history = autopilot.matchup_history(store, account_id, account['season'], inputs['matchup'], as_of)
    try:
        roster, pool, plan = build_plan(store, inputs, holds, history, cfg, mode, now, cooldown)
        decision = autopilot.decide(plan, hold_row['holds'], roster=roster, pool=pool,
                                    days=horizon(inputs['slates'], now, inputs['through']), payload=inputs['base'],
                                    now=now, shrink=inputs['shrink'], cfg=cfg, history=history, mode=mode,
                                    hold_fresh=autopilot.fresh_hold_list(store, account_id, record['run_id'], now),
                                    fa_bias=bias, cooldown=cooldown, approved_step=next((s for s in (approval or {}).get('steps', [])
                                        if s['date'] == as_of and s['status'] == 'pending'), None))
    except Exception as error:
        reason = 'Guard evaluation failed: ' + type(error).__name__
        autopilot.halt(store, account_id, now, reason=reason, source='guard_error', notifier=alert)
        return finish('halted', reason=reason)
    record.update(guards=decision['guards'], step=decision['step'], gain=decision['gain'],
                  plan={'gain': plan['plan']['gain'], 'today_action': plan['today_action']['kind'],
                        'reserve_adds': plan['budget']['reserve_adds'], 'truncated': plan['truncated'],
                        'pool_x08_gain': plan['plan']['pool_x08_gain'],
                        'sensitivity_truncated': plan['sensitivity_truncated'].get('pool_x08_gain'),
                        'blocked_reason': plan['blocked_reason']})
    route = plan.get('free_move') or {}
    if cfg['free_moves'] == 'on' and (route.get('kind') == 'ir_add' or
            free_lifecycle(store, account_id) or any(p['slot'] == 13 for p in inputs['roster'])):
        try:
            outcome = execute_free_move(client, inputs, route, store=store, account=account, cfg=cfg,
                hold_row=hold_row, reserve=plan['budget']['reserve_adds'], clock=clock,
                games_for_day=games_for_day, notifier=notifier)
        except TransactionBusy:
            raise  # run() waits and retries once, then reports busy.
        except SwapRefused as error:
            # The refusal names the guard that stopped the lane; the push never forwards it.
            return finish('free_move_blocked', reason='Free lane refused; inspect absence journal before re-planning.',
                          refusal=str(error))
        except Exception:
            return finish('halted', reason='Free lane incomplete; inspect ESPN and absence journal.')
        if outcome:
            record['free_move'] = outcome
            if outcome['status'] == 'free_move_owner_call':
                notifier(outcome['reason'])
            if outcome['status'] != 'free_move_hold':
                return finish(outcome['status'], reason=outcome['reason'])
    if cfg['free_moves'] == 'on' and route.get('kind') in {'ir_add', 'lineup'}:
        record['free_move'] = route
        return finish('free_move_shadow', reason='Free move requires owner action; executor remains shadow.')
    if approval:
        expected = next((s for s in approval['steps'] if s['date'] == as_of and s['status'] == 'pending'), None)
        step = decision['step']
        # Nothing approved today and nothing proposed (a planner hold) is no change: keep that status.
        if (expected or step) and not (expected and step and expected['add_id'] == step['add']['id']
                and expected['drop_id'] == step['drop']['id'] and decision['action'] == 'swap'):
            return finish('plan_step_changed', reason='Approved step differs or a live guard blocked it.')
    if decision['action'] != 'swap':
        return finish(decision['action'], reason=decision['reason'])
    message = autopilot.explain(decision, hold_row, inputs['through'])
    if mode == 'shadow' and bias['status'] != 'ok':
        message += ' FA bias history thin: inputs uncorrected; live would refuse.'
    if mode == 'shadow':
        return _preview(client, decision['step'], _policy(inputs, hold_row), message, store=store, account=account,
                        record=record, finish=finish, clock=clock, notifier=notifier,
                        games_for_day=games_for_day, submit=submit)
    from .roster_policy import protected_ids
    base = inputs['base']
    pair = {p['id']: inputs['injuries'].get(p['id']) for p in (decision['step']['add'], decision['step']['drop'])}
    decided = {'cfg': saved_cfg, 'protected': sorted(protected_ids(inputs['policy'])), 'hold_seq': hold_row['seq'],
               'roster': roster_state(inputs['roster']), 'as_of': as_of,
               'period': (base.get('seasonId'), base.get('scoringPeriodId'), inputs['matchup']),
               'acknowledged_swap_seq': state['acknowledged_swap_seq'], 'reserve': plan['budget']['reserve_adds'],
               'pundit': {'injuries': pair, 'digest': autopilot.pundit_digest(inputs['pundit'], pair)},
               'fraud': autopilot.fraud_digest(inputs.get('fraud') or {}, decision['step']['add']['id']),
               'games_today': next((s['games'] for s in inputs['slates'] if s['date'] == as_of), {})}
    if approval:
        decided['approved_plan'] = approval
    return _submit_live(client, inputs, decision, hold_row, message, decided, store=store, account=account,
                        record=record, finish=finish, now=now, clock=clock, notifier=notifier, alert=alert,
                        games_for_day=games_for_day, submit=submit)


def _policy(inputs, hold_row, approved_drop=None):
    """Keep swap protections; only the exact approved soft drop omits its hold-list entry."""
    names = {p['id']: p['name'] for p in hold_row['players']}
    return {**inputs['policy'], 'protected_players': list(inputs['policy'].get('protected_players', []))
            + [{'id': pid, 'name': names.get(pid)} for pid in hold_row['holds'] if pid != approved_drop]}


def _swap(client, account, policy, step, *, store, clock, games_for_day, submit, apply, before_submit=None):
    """swap() with ids and fresh lock evidence; apply=False is its read-only preview.

    before_submit runs inside swap after its revalidation reads, just before the POST.
    """
    from . import analytics_context
    with client.fresh_reads():
        moment = clock()
        day = moment.astimezone(autopilot.PT).date()
        lock = analytics_context.deadline(client.get_league(['mSettings']),
                                          [{'date': day.isoformat(), 'games': games_for_day(day)}], moment)
        return submit(client, account, policy, add_id=step['add']['id'], add_name=step['add']['name'],
                      drop_id=step['drop']['id'], drop_name=step['drop']['name'],
                      apply=apply, lock=lock, store=store,
                      **({'before_submit': before_submit} if before_submit else {}))


def _preview(client, step, policy, message, *, store, account, record, finish, clock, notifier,
             games_for_day, submit):
    """Shadow runs swap's own revalidation without a write; live would halt on a refusal."""
    try:
        preview = _swap(client, account, policy, step, store=store, clock=clock,
                        games_for_day=games_for_day, submit=submit, apply=False)
        if (preview.get('roster_lock') or {}).get('state') != 'open':
            raise SwapRefused(f"roster lock is {(preview.get('roster_lock') or {}).get('state')}")
        if not (preview.get('acquisitions') or {}).get('verified'):
            raise SwapRefused('ESPN matchup acquisition counter or allowance unavailable')
        problem = autopilot.fresh_guards(store, account['id'], preview.get('acquisitions'),
                                         record['plan']['reserve_adds'])
        if problem and problem[0] != 'refused':
            return finish(problem[0], reason=problem[1])
        if problem:
            raise SwapRefused(problem[1])
    except SwapRefused as error:
        reason = f'Shadow revalidation refused; live would halt: {error}'
        notifier('Shadow, no write: ' + reason)
        return finish('skip', reason=reason, would_halt=True)
    except (EspnError, OSError) as error:
        return finish('error', reason='Shadow revalidation read failed: ' + type(error).__name__)
    record['preview'] = {'status': preview.get('status'), 'acquisitions': preview.get('acquisitions')}
    notifier('Shadow, no write: would ' + message[0].lower() + message[1:])
    return finish('shadow_swap', reason=message)


def _submit_live(client, inputs, decision, hold_row, message, decided, *, store, account, record, finish, now,
                 clock, notifier, alert, games_for_day, submit):
    account_id, step = account['id'], decision['step']
    if autopilot.killed():
        return finish('killed', reason='Kill-switch file appeared before submission; nothing submitted.')
    if autopilot.halt_state(store, account_id)['halted']:
        return finish('halted', reason='Halted before submission; nothing submitted.')
    if not autopilot.fresh_hold_list(store, account_id, record['run_id'], now):
        return finish('skip', reason='Hold list stale before submission; nothing submitted.')
    policy = _policy(inputs, hold_row, step['drop']['id'] if decided.get('approved_plan') else None)
    before = autopilot.swap_seq(store)

    def stop(source, reason, attempts=()):
        autopilot.halt(store, account_id, now, reason=reason, source=source, attempts=attempts, notifier=alert)
        return finish('halted', reason=reason, attempt_id=next(iter(attempts), None))

    aborted = {}

    def before_post(plan, league):
        # The one final gate: inside swap, after its last network read, before the POST.
        problem = final_gate(store, account, decided=decided, step=step, plan=plan, league=league,
                             clock=clock, games_today=decided['games_today'])
        record['gate'] = problem[1] if problem else 'passed'
        if problem:
            aborted['status'], aborted['reason'] = problem
            raise SwapRefused(problem[1])
        # Gate passed: the intent counts toward caps and re-add bans even if the process dies in the POST.
        autopilot.journal(store, account_id, 'intent', {'run_id': record['run_id'], 'season': account.get('season'),
                          'matchup': inputs['matchup'], 'add': step['add'], 'drop': step['drop'],
                          'gain': decision['gain']}, clock())

    try:
        result = _swap(client, account, policy, step, store=store, clock=clock,
                       games_for_day=games_for_day, submit=submit, apply=True, before_submit=before_post)
    except TransactionBusy:
        raise  # Nothing submitted; run() waits and retries once, then reports busy.
    except SwapRefused as error:
        status, reason = aborted.get('status'), aborted.get('reason')
        if status in {'killed', 'halted'}:
            return finish(status, reason=reason)
        if status == 'changed':
            return finish('skip', reason=f'Pre-POST gate: {reason}; nothing submitted.')
        if status == 'unresolved':
            attempts = [a['attempt_id'] for a in autopilot.unresolved_swaps(store, account_id,
                                                                            decided['acknowledged_swap_seq'])]
            return stop('swap_journal', reason + '; nothing submitted.', attempts)
        # Player names only; refusal text never contains credentials.
        return stop('guard_error', f'Submission revalidation refused: {error}')
    except Exception as error:
        attempts = [a['attempt_id'] for a in autopilot.unresolved_swaps(store, account_id, before)]
        if attempts:
            return stop('swap_unknown', f'Submission outcome unknown ({type(error).__name__}); never retried.', attempts)
        if isinstance(error, (EspnError, OSError)):
            return finish('error', reason='Revalidation read failed before submission: ' + type(error).__name__)
        return stop('guard_error', 'Submission failed before ESPN: ' + type(error).__name__)
    attempt = result.get('attempt_id')
    record['attempt_id'] = attempt
    if result.get('status') != 'ok':
        return stop('verify_mismatch', f"ESPN reread did not show the swap ({result.get('status')}); never retried.",
                    [attempt])
    try:
        with client.fresh_reads():
            after = roster_ids(client.get_league(['mTeam', 'mRoster']), account)
        verified = step['add']['id'] in after and step['drop']['id'] not in after
    except Exception:
        verified = False
    if not verified:
        return stop('verify_mismatch', 'Independent fresh reread did not confirm the swap; never retried.', [attempt])
    if decided.get('approved_plan'):
        approval = decided['approved_plan']
        expected = next(s for s in approval['steps'] if s['date'] == decided['as_of'] and s['status'] == 'pending')
        expected['status'] = 'done'
        store.set_preference(f'approved_plan:{account_id}', approval)
        return finish('plan_swap', reason='Approved swap verified by ESPN reread.', verified=True)
    notifier('Live: ' + message)
    return finish('swapped', reason=message, verified=True)


# Tuesday's 08:15 PT owner task keeps its coordination window; tests move this to run with the lane on.
FREE_MOVES_START = datetime(2026, 11, 10, 17, tzinfo=timezone.utc)


def free_lifecycle(store, account_id):
    return store.get_preference(f'free_move_absences:{account_id}', [])


def manual_placeholder(store, account, roster):
    """Adopt only one verified add-only following one verified IR placement that Pacific day."""
    from .forecast_model import scoring_date
    ir = [p for p in roster if p['slot'] == 13]
    if len(ir) != 1:
        return None
    out = ir[0]
    placements = [r for r in store.list_runs(account['id'], limit=200)['runs']
                  if r.get('status') == 'ok' and any(m.get('playerId') == out['id'] and
                     m.get('toLineupSlotId') == 13 for m in r.get('moves', []))]
    if not placements:
        return None
    placed = max(r['created_at'] for r in placements)
    day = scoring_date(datetime.fromisoformat(placed))
    events = [e for e in store.list_swaps(account['id'])
              if e.get('status') == 'ok' and e.get('add') and not e.get('drop') and
              e.get('time', '') >= placed and scoring_date(datetime.fromisoformat(e['time'])) == day and
              e['add']['id'] in {p['id'] for p in roster}]
    if len(events) != 1:
        return None
    return {'out_id': out['id'], 'placeholder_id': events[0]['add']['id'], 'started': placed,
            'status': 'active', 'adopted': True}


def execute_free_move(client, inputs, route, *, store, account, cfg, hold_row, reserve, clock,
                      games_for_day, notifier):
    """One durable absence, with the shared transaction lock held across every step.

    _run_swap is the lock-held implementation of the same add/drop path the CLI uses.
    A committed lifecycle intent blocks all later attempts, including after process death.
    """
    from espn.lineup import find_member_team
    from espn.roster_swap import _run_swap, transaction_lock
    from . import analytics_context, free_moves
    from .forecast_model import scoring_date
    from .roster_policy import get_policy, protected_ids
    if cfg['free_moves'] != 'on' or cfg['mode'] == 'off':
        return None
    if clock() < FREE_MOVES_START:
        return None
    account_id = account['id']
    key = f'free_move_absences:{account_id}'
    with transaction_lock(), client.fresh_reads():
        lives = free_lifecycle(store, account_id)
        if any(l['status'] not in {'active', 'closed'} for l in lives):
            raise SwapRefused('Unfinished free-move absence; owner reconciliation required')
        fresh = gather(store, account, client, clock(), games_for_day, minutes_on=cfg['minutes_trend'] == 'on')
        if roster_state(fresh['roster']) != roster_state(inputs['roster']):
            raise SwapRefused('Roster changed; re-plan')
        for life in lives:
            if life['status'] == 'closed' and any(p['id'] == life['out_id'] and p['injury'] == 'ACTIVE' and p['slot'] != 13 for p in fresh['roster']):
                life['recovered'] = True
        store.set_preference(key, lives)
        active = next((l for l in lives if l['status'] == 'active'), None)
        if active is None and any(p['slot'] == 13 for p in fresh['roster']):
            active = manual_placeholder(store, account, fresh['roster'])
            if active is None:
                # An ordinary IR stash is not this lane's absence: step aside so the paid path still runs.
                # The out-starter job pages his return; the lane never fills beside an occupied IR.
                return None
            lives.append(active)
            store.set_preference(key, lives)
        held = set(hold_row['holds']) | protected_ids(get_policy(store)) | set(cfg['pins']['hold'])
        today = scoring_date(clock())
        if not fresh['slates'] or fresh['slates'][0]['date'] != today:
            raise SwapRefused('Fresh scoring calendar does not name today')
        if active:
            action = free_moves.return_decision(fresh['roster'], active, today=today,
                       playing=games_for_day(datetime.fromisoformat(today).date()), held=held,
                       acquired_today=autopilot.acquired_today(store, account_id, today, fresh['roster_entries']))
            if action['kind'] == 'hold':
                return {'status': 'free_move_' + action['kind'], 'reason': action.get('reason', 'Absence still active.')}
            cards = {p['id']: p for p in fresh['roster']}
            out, placeholder = cards[active['out_id']], cards.get(active['placeholder_id'])
            cooldown = autopilot.acquired_today(store, account_id, today, fresh['roster_entries'])
            return_roster = [dict(p, protected=p.get('protected') or p['id'] in held | cooldown) for p in fresh['roster']]
            banned = autopilot.denied_ids(store, clock()) | {e['drop']['id'] for e in store.list_swaps(account_id) if e.get('drop')}
            return_pool = [p for p in fresh['pool'] if p['id'] not in banned]
            week = free_moves.return_paths(return_roster, active, return_pool,
                horizon(fresh['slates'], clock(), fresh['through']), fresh['base'], clock(), fresh['rules'],
                fresh['through'], shrink=fresh['shrink'], node_budget=FREE_LANE_NODE_BUDGET)
            if action['kind'] == 'owner_call' or not placeholder or not week or week[0]['drop_id'] != placeholder['id'] or any(p['truncated'] for p in week):
                return {'status': 'free_move_owner_call', 'reason': 'Whole-matchup reactivation paths need owner review.',
                        'return_paths': week, 'matchup_gain': week[0]['matchup_gain'] if week else None}
            route = {**route, 'gain': week[0]['matchup_gain']}
            phase = 'return'
        elif route.get('kind') == 'ir_add' and route['steps'][0].get('effective_date', today) == today:
            step = route['steps'][0]
            out, placeholder = step['ir'], step['add']
            if any(l['out_id'] == out['id'] and not l.get('recovered') for l in lives):
                raise SwapRefused('Absence already used; owner reconciliation required')
            # Re-plan on the fresh corrected cards, including deny/re-add/fraud protections.
            history = autopilot.matchup_history(store, account_id, account['season'], fresh['matchup'], today)
            dropped = {e['drop']['id'] for e in store.list_swaps(account_id) if e.get('drop')}
            from . import radar
            if store.db.execute("SELECT 1 FROM sqlite_master WHERE name='league_activity'").fetchone():
                team = find_member_team(fresh['base'], account['swid'])['id']
                dropped |= {a['player_id'] for e in radar.history(store, account) for a in e['actions']
                            if a['kind'] == 'DROP' and a['team_id'] == team}
            if placeholder['id'] in dropped:
                raise SwapRefused('Free lane never re-adds a dropped player')
            roster, pool = planner_inputs(fresh, hold_row, history, cfg, 'live',
                autopilot.acquired_today(store, account_id, today, fresh['roster_entries']),
                autopilot.denied_ids(store, clock()))
            if fresh.get('pundit'):
                expiries = autopilot.hold_expiries(fresh['roster'], fresh['pool'], hold_row,
                    shrink=fresh['shrink'], policy=fresh['policy'], cfg=cfg, now=clock(),
                    pundit=fresh['pundit'], minutes=fresh['minutes'], games=fresh.get('last_games'))
                roster = [dict(p, drop_after=expiries.get(p['id'])) for p in roster]
            from . import add_path
            check = add_path.build(roster, pool, fresh['slates'], fresh['base'], clock(), fresh['rules'],
                                   fresh['through'], shrink=fresh['shrink'], node_budget=FREE_LANE_NODE_BUDGET)
            if check.get('truncated'):
                raise SwapRefused('Whole-matchup path search incomplete')
            candidate = (check.get('free_move') or {}).get('steps', [])
            if not candidate or (candidate[0]['ir']['id'], candidate[0]['add']['id']) != (out['id'], placeholder['id']):
                raise SwapRefused('Free route changed; re-plan')
            reserve = max(reserve, check['budget']['reserve_adds'])
            active = {'out_id': out['id'], 'placeholder_id': placeholder['id'],
                      'started': clock().isoformat(), 'status': 'planned'}
            lives.append(active)
            phase = 'fill'
        else:
            return None
        expected = roster_state(fresh['roster'])
        period = fresh['base']['scoringPeriodId']
        team_id = find_member_team(fresh['base'], account['swid'])['id']

        def save(status):
            store.append_swap({'account_id': account_id, 'attempt_id': str(uuid.uuid4()),
                'time': clock().isoformat(), 'kind': 'free_move_absence', 'status': 'ok',
                'out_id': out['id'], 'placeholder_id': placeholder['id'], 'phase': status})
            active['status'] = status
            store.set_preference(key, lives)

        def gate(plan=None, league=None):
            moment = clock()
            if autopilot.config(store) != cfg or autopilot.killed() or autopilot.halt_state(store, account_id)['halted']:
                raise SwapRefused('Free-move switch, config or halt changed')
            league = league or client.get_league(READ_VIEWS)
            lock = analytics_context.deadline(league,
                [{'date': scoring_date(moment), 'games': games_for_day(moment.astimezone(autopilot.PT).date())}], clock())
            if lock['state'] != 'open' or scoring_date(clock()) != today or league['scoringPeriodId'] != period:
                raise SwapRefused('Free-move lock or period changed')
            if fresh.get('pundit'):
                injuries = fresh['injuries']
                evidence = autopilot.pundit_read(store, list(injuries), clock(), injuries=injuries)
                if autopilot.pundit_digest(evidence, injuries) != autopilot.pundit_digest(fresh['pundit'], injuries):
                    raise SwapRefused('Pundit protections changed during free lane')
            if phase == 'fill':
                dropped_now = {e['drop']['id'] for e in store.list_swaps(account_id) if e.get('drop')}
                if placeholder['id'] in dropped_now:
                    raise SwapRefused('Add was dropped before submission')
                if placeholder['id'] in autopilot.denied_ids(store, clock()):
                    raise SwapRefused('Add is now owner-denied')
                if autopilot.fraud_digest(autopilot.fraud_read(store.db, clock()), placeholder['id']) != autopilot.fraud_digest(fresh.get('fraud', {}), placeholder['id']):
                    raise SwapRefused('Fraud protection changed during free lane')
            from .market import player_card
            cards = [player_card(e, account['season']) for e in
                     find_member_team(league, account['swid'])['roster']['entries']]
            if roster_state(cards) != expected or protected_ids(get_policy(store)) != protected_ids(inputs['policy']):
                raise SwapRefused('Roster or policy changed during free lane')
            from espn.roster_swap import _allowance
            counter = _allowance(league, find_member_team(league, account['swid']),
                                 store.get_preference(f'simulation:{account_id}', {}))
            if not counter['verified'] or (counter['cap'] - counter['used']) - (1 if phase == 'fill' else 0) < reserve:
                raise SwapRefused('Fresh acquisition counter/reserve refused')
            return lock

        def lineup(card, target):
            if card.get('lineup_locked') or card.get('roster_locked'):
                raise SwapRefused('Lineup player is locked')
            lock = gate()
            event = {'attempt_id': str(uuid.uuid4()), 'account_id': account_id, 'time': clock().isoformat(),
                     'kind': 'free_move_lineup', 'add': None, 'drop': None, 'status': 'submitting',
                     'player_id': card['id'], 'target_slot': target}
            store.append_swap(event)
            client.post_lineup_transaction(account['swid'], team_id, period,
                [{'playerId': card['id'], 'fromLineupSlotId': card['slot'], 'toLineupSlotId': target}])
            league = client.get_league(READ_VIEWS)
            entries = find_member_team(league, account['swid'])['roster']['entries']
            from .market import player_card
            wanted = {**expected, card['id']: (target, *expected[card['id']][1:])}
            if roster_state([player_card(e, account['season']) for e in entries]) != wanted:
                raise SwapRefused('Lineup verification mismatch')
            expected.update(wanted)
            store.append_swap({**event, 'status': 'ok', 'roster_confirmed': True})
            return lock

        try:
            save('placing_ir' if phase == 'fill' else 'dropping_placeholder')
            if phase == 'fill':
                lineup(out, 13)
                save('adding')
                lock = gate()
                result = _run_swap(client, account, get_policy(store), apply=True, store=store, lock=lock,
                    add_id=placeholder['id'], add_name=placeholder['name'], before_submit=gate)
                if result['status'] != 'ok':
                    raise SwapRefused('Add outcome unresolved')
                save('active')
            else:
                lock = gate()
                result = _run_swap(client, account, _policy(fresh, hold_row), apply=True, store=store, lock=lock,
                    drop_id=placeholder['id'], drop_name=placeholder['name'], before_submit=gate)
                if result['status'] != 'ok':
                    raise SwapRefused('Drop outcome unresolved')
                expected.pop(placeholder['id'])
                save('activating')
                lineup(out, 12)
                save('closed')
        except Exception:
            # The durable phase stays unresolved even when a lower-level refusal had no POST.
            # Never retry or roll back a partially completed lifecycle automatically.
            autopilot.halt(store, account_id, clock(), source='free_move', notifier=notifier,
                           reason='Free-move lifecycle incomplete; inspect ESPN and absence journal.')
            raise
        notifier('Free move completed: ' + out['name'] + (' to IR; added ' if phase == 'fill' else ' activated; dropped ') + placeholder['name'])
        return {'status': 'free_move_ok', 'reason': 'Verified ' + phase, 'absence': active, 'out_name': out['name'], 'placeholder_name': placeholder['name'], 'phase': phase, 'matchup_gain': route.get('gain')}
