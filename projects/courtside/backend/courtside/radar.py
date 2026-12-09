"""League activity archive and read-only market assessments, scoped to account/season."""
from . import jobs
import json
import logging
import time
from collections import Counter
from datetime import datetime, timedelta, timezone

from cryptography.fernet import InvalidToken
from espn.acquisition_limits import matchup_counter, scaled_allowance
from espn.pacing import jittered
from espn.espn_client import EspnClient, EspnError
from espn.lineup import _period_date_map, _scoreboard_window, find_member_team
from espn.scoreboard import ScoreboardClient
from .forecast_model import fit_shrink, model_metadata, scoring_date, team_dates
from . import analytics_context, injury_feed
from .market import availability_labels, player_card, swap_scenarios, future_watch
from .storage import SQLiteStore
from .today import fetch_games
from . import activity, decision_policy, incoming, trade_lenses
from .acquisitions import roster_acquisition
from .roster_policy import get_policy, guarded_ids, protected_ids
from espn.lineup import scoring_items

RADAR_MAX_SECONDS = 900  # Owner 2026-11-06: an hour-old free-agent list missed overnight pickups.
# Pickup rows' planner budget. With the cadence counted from each run's start, the saved roster stays well
# inside out-starter.STALE_AFTER (30 min) however slow the planner gets (tests/test_radar.py).
PICKUP_BUDGET_SECONDS = 600
RADAR_MIN_GAP_SECONDS = 60
RADAR_VIEWING_SECONDS = 300  # While the app is open (owner 2026-11-27).
WAKE = 15
ACTIONS = {178: "ADD", 180: "WAIVER ADD", 179: "DROP", 181: "DROP", 239: "DROP", 244: "TRADE", 188: "LINEUP"}


def key(account):
    return f"radar:{account['id']}:{account['season']}"


def init_radar(store):
    store.db.execute("""CREATE TABLE IF NOT EXISTS league_activity (
        account_id TEXT, season INTEGER, event_id TEXT, occurred_at INTEGER NOT NULL,
        payload TEXT NOT NULL, first_seen TEXT NOT NULL,
        PRIMARY KEY(account_id,season,event_id))""")
    store.db.commit()


def normalize(topic, names, teams, positions=None, draft=None):
    actions = []
    positions, draft = positions or {}, draft or {}
    for m in topic.get("messages", []):
        kind = m.get("messageTypeId")
        if kind not in ACTIONS or not m.get("targetId"):
            continue
        team = m.get("for") if kind in {188, 239} else m.get("from") if kind == 244 else m.get("to")
        pid = m["targetId"]
        actions.append({"kind": ACTIONS[kind], "team_id": team, "team": teams.get(team, f"Team {team}"),
                        "player_id": pid, "player": names.get(pid, f"Player #{pid}"),
                        "from_slot": m.get("from") if kind == 188 else None,
                        "to_slot": m.get("to") if kind == 188 else None,
                        "to_team": teams.get(m.get("to")) if kind == 244 else None,
                        "position": positions.get(pid),
                        "draft_round": draft.get((team, pid)) if ACTIONS[kind] == "DROP" else None})
    return {"id": str(topic["id"]), "date": int(topic["date"]), "actions": actions,
            "lineup_only": bool(actions) and all(a["kind"] == "LINEUP" for a in actions)}


def save_events(store, account, events, now):
    with store.db:
        for event in events:
            store.db.execute("""INSERT INTO league_activity VALUES(?,?,?,?,?,?)
                ON CONFLICT(account_id,season,event_id) DO UPDATE SET payload=excluded.payload,occurred_at=excluded.occurred_at""",
                (account["id"], account["season"], event["id"], event["date"], json.dumps(event), now.isoformat()))


def history(store, account):
    return [dict(json.loads(raw), first_seen=seen) for raw, seen in store.db.execute(
        "SELECT payload,first_seen FROM league_activity WHERE account_id=? AND season=? ORDER BY occurred_at DESC,event_id",
        (account["id"], account["season"]))]


def value_steps(card, shrink):
    """How autopilot's chain moved one card's per-game value, each step on the same scale as ros_value:
    ESPN's projection, after the free-agent bias, after minutes trend, after the realized shrink
    (fa-/roster-realized-v1), after the pundit term, after the fraud discount (the final value). A step a card
    did not take repeats the previous number. Display only."""
    from .autopilot import ros_value

    def at(projection):
        return ros_value({'projection': projection}, shrink)
    espn = at(card.get('espn_projection'))
    bias = at(card['projection_pre_minutes']) if 'projection_raw' in card else espn
    plain = card.get('projection_pre_pundit')
    if isinstance(plain, (int, float)) and 'fraud_flags' in card and card.get('fraud_factor'):
        plain = plain / card['fraud_factor']  # apply_fraud discounts the pre-pundit projection too; undo it here.
    realized = at(plain) if isinstance(plain, (int, float)) else bias
    minutes = at(card['projection_pre_realized']) if 'projection_pre_realized' in card else realized
    pundit = at(plain + (card.get('pundit_adjustment') or 0.0)) if isinstance(plain, (int, float)) else realized
    return {'espn': espn, 'fa_bias': bias, 'minutes': minutes, 'minutes_factor': card.get('minutes_factor'),
            'realized': realized, 'realized_games': card.get('realized_games'), 'value_basis': card.get('value_basis'),
            'pundit': pundit, 'fraud': at(card.get('projection')), 'fraud_factor': card.get('fraud_factor')}


def manager_stats(events, teams, now):
    cutoff = (now-timedelta(days=7)).timestamp()*1000
    result = []
    for tid, name in teams.items():
        recent = [a for e in events if cutoff <= e["date"] <= now.timestamp()*1000
                  for a in e["actions"] if a["team_id"] == tid]
        counts = Counter(a["kind"] for a in recent)
        timestamps = [e["date"] for e in events if e["date"] <= now.timestamp()*1000
                      and any(a["team_id"] == tid for a in e["actions"])]
        result.append({"id": tid, "name": name, "adds": counts["ADD"]+counts["WAIVER ADD"],
                       "drops": counts["DROP"], "trades": counts["TRADE"], "lineup_changes": counts["LINEUP"],
                       "last_activity": max(timestamps) if timestamps else None})
    return sorted(result, key=lambda t: (-t["adds"], -t["drops"], -t["lineup_changes"], t["id"]))


def acquisition_rules(store, account, payload, ours, saved=None):
    settings = payload.get("settings", {}).get("acquisitionSettings", {})
    rate = settings.get("matchupAcquisitionLimit")
    scaled = settings.get("matchupLimitPerScoringPeriod") is True
    matchup = payload.get("status", {}).get("currentMatchupPeriod")
    evidence = store.get_preference(f"radar_limits:{account['id']}:{account['season']}", {})
    verified = (bool(evidence) and evidence.get("matchup_id") == matchup and
                evidence.get("rate") == rate and evidence.get("scaled") == scaled)
    cap = evidence["cap"] if verified else rate if not scaled and rate is not None and rate >= 0 else None
    source = evidence.get("source") if verified else "ESPN settings; current scaled cap requires verification"
    # A scaled allowance is the daily rate times the verified matchup calendar, never matchup IDs.
    if (cap is None and scaled and rate is not None and rate >= 0 and saved
            and saved.get("matchup_id") == matchup and saved.get("matchup_start") and saved.get("through")):
        scaled_cap, scaled_source = scaled_allowance(rate, matchup, saved)
        if scaled_cap is not None:
            cap, source = scaled_cap, scaled_source
    counter = ours.get("transactionCounter") or {}
    normalized = matchup_counter(counter, matchup)
    used = normalized['used']
    return {"version": 2, "cap": cap, "standard_week_cap": rate*7 if scaled and rate is not None and rate >= 0 else cap,
            "scaled_by_matchup_days": scaled, "per_scoring_day_rate": rate if scaled else None, "used_matchup": used,
            "counter_verified": normalized['verified'], "counter_basis": normalized['basis'],
            "remaining_matchup": max(0, cap-used) if cap is not None and used is not None else None,
            "source": source, "last_verified": evidence.get("verified_at"),
            "waiver_hours": settings.get("waiverHours"), "season_acquisitions": counter.get("acquisitions")}


def enrich_display(cards, payload, pool_entries, recent, year, weights):
    """Display-only market proxy and cached minutes; role-model windows stay unchanged."""
    from . import market_heat
    entries = [e for t in payload['teams'] for e in t.get('roster', {}).get('entries', [])]
    owned = {e['playerPoolEntry']['player']['id'] for e in entries}
    extras = []
    for e in pool_entries:
        pool = e.get('playerPoolEntry', e)
        if pool.get('player', {}).get('id') not in owned:
            extras.append({'playerId': pool['player']['id'], 'playerPoolEntry': pool})
    cohort = {**payload, 'seasonId': year, 'teams': [*payload['teams'], {'id': 0, 'roster': {'entries': extras}}]}
    lenses = {e['playerPoolEntry']['player']['id']: trade_lenses.player_lens(
                e['playerPoolEntry']['player'], year, recent.get(e['playerPoolEntry']['player']['id'], []), weights)
              for e in entries+extras}
    market = market_heat.build_lenses(cohort, lenses)
    for card in cards:
        card.update(market.get(card['id'], {}))
        card['minutes_history'] = [{k:g.get(k) for k in ('tipoff', 'minutes', 'dnp')}
                                   for g in recent.get(card['id'], [])[-14:]]
        card['market_basis'] = 'App rule; market heat among captured league and available-player peers'


def activity_pages(client, known, *, full_sync, previous_complete):
    """Refresh the newest overlap; retain unknown coverage after a capped sweep."""
    topics, exhausted = [], False
    for page in range(10):
        batch = client.get_activity(offset=page*100, limit=100)
        topics.extend(batch)
        if len(batch) < 100:
            exhausted = True
            break
        if not full_sync and all(str(t['id']) in known for t in batch):
            exhausted = bool(previous_complete)
            break
    return topics, exhausted


def available_pool(client, season):
    """One bounded GET: ownership leaders plus reserves with >=5 minutes in the last 7 days.

    Keep the ownership top 100 even without recent play. ESPN split 1 is last seven days;
    a missing split is unknown, not recent minutes. No per-player network enrichment.
    """
    entries = client.get_available_players(limit=1000)
    selected = []
    for i, entry in enumerate(entries):
        player = entry.get('player', entry.get('playerPoolEntry', {}).get('player', {}))
        recent = any(s.get('seasonId') == season and s.get('statSourceId') == 0
                     and s.get('statSplitTypeId') == 1
                     and (s.get('averageStats', {}).get('28') or 0) >= 5
                     for s in player.get('stats') or [])
        if i < 100 or player.get('proTeamId') and recent:
            selected.append(entry)
    return selected


def collect(store, account, client, *, now=None, games_for_day=fetch_games, scoreboard=None, role_client=None):
    init_radar(store)
    base = client.get_league(["mSettings", "mTeam", "mRoster", "mMatchupScore", "mScoreboard", "mDraftDetail"])
    from . import roster_versions
    roster_versions.observe(store, account, base, now or datetime.now(timezone.utc))
    ours = find_member_team(base, account["swid"])
    teams = {t["id"]: t.get("name", f"Team {t['id']}") for t in base["teams"]}
    captured = now or datetime.now(timezone.utc)
    recent = trade_lenses.cached_history(store, account, captured)
    weights = scoring_items(base)

    policy = get_policy(store)
    guarded = guarded_ids(policy)
    # Guarded holds join every drop search's protection; trades and the policy's protected list are unchanged.
    protected = protected_ids(policy) | guarded
    # One as-of injury feed shared by every market, stream and add-path score below.
    feed = injury_feed.capture(store.db, captured)
    reports = injury_feed.reports(feed)
    season_days = analytics_context.cached_schedule(store, account["season"]).get('days')
    born = decision_policy.saved_birthdates(store.db)  # Ages for the age-32+ rest rule.

    def role_card(entry):
        card = player_card(entry, account["season"], reports)
        if card.get('injury_report') and season_days:
            card['season_dates'] = team_dates(season_days, card['team'])  # A passed returnDate's first game back.
        player = entry.get("player", entry.get("playerPoolEntry", {}).get("player"))
        lens = trade_lenses.player_lens(player, account["season"], recent.get(card["id"], []), weights)
        return {**card, **lens, "projection": card["projection"],
                'age': decision_policy.player_age(player, captured, born.get(card['id'])),
                'protected': card['id'] in protected,
                'acquired': roster_acquisition(entry, ours['id'], (base.get('draftDetail') or {}).get('picks', [])),
                'patient_hold': decision_policy.patient_hold(entry, ours['id'], base, lens)}

    # Confirmed next-day swaps: plan on tomorrow's roster. The incoming card holds the spot from its
    # effective date and its `replaces` card (the dropped player) holds it before then.
    from . import pending_moves
    try:
        pending = pending_moves.overlay(store, account, client, base, ours)
    except (EspnError, OSError, ValueError, KeyError, TypeError) as error:
        logging.getLogger(__name__).warning('Next-day swap overlay unavailable: %s', type(error).__name__)
        pending = {}
    roster = [role_card(e) for e in ours.get("roster", {}).get("entries", [])]
    for card in roster:
        if card['id'] in pending:
            card.update(rostered_from=pending[card['id']]['effective_date'],
                        replaces=role_card(pending[card['id']]['replaces']))
    names = {e["playerId"]: e["playerPoolEntry"]["player"]["fullName"]
             for t in base["teams"] for e in t.get("roster", {}).get("entries", [])}
    pool_entries = available_pool(client, account["season"])
    pool = [role_card(e) for e in pool_entries]
    names.update({p["id"]: p["name"] for p in pool})
    existing = history(store, account)
    known = {e['id'] for e in existing}
    sync_key = f"activity_sync:{account['id']}:{account['season']}"
    sync = store.get_preference(sync_key, {})
    sync_day = captured.date().isoformat()
    full_sync = sync.get('day') != sync_day
    topics, exhausted = activity_pages(client, known, full_sync=full_sync,
                                        previous_complete=sync.get('complete', False))
    if full_sync:
        store.set_preference(sync_key, {'day': sync_day, 'complete': exhausted})
    # Saved events keep names and positions resolved earlier, so a failed lookup never degrades them.
    prior = [a for e in existing for a in e.get("actions", [])]
    for a in prior:
        if a.get("player") and not str(a["player"]).startswith("Player #"):
            names.setdefault(a["player_id"], a["player"])
    unknown = sorted({m["targetId"] for t in topics for m in t.get("messages", [])
                      if m.get("targetId") and m["targetId"] not in names})
    extra = player_names(client, unknown)
    names.update({p["id"]: p["fullName"] for p in extra})
    fresh = activity.positions_map(base, pool_entries, extra)
    positions = {**{a["player_id"]: a["position"] for a in prior if a.get("position") is not None},
                 **{k: v for k, v in fresh.items() if v is not None}}
    draft = activity.draft_map(base)
    save_events(store, account, [normalize(t, names, teams, positions, draft) for t in topics], now or datetime.now(timezone.utc))
    events = history(store, account)
    period = base["scoringPeriodId"]
    day = _period_date_map(base).get(period)
    if day is None:
        first = (scoreboard or ScoreboardClient()).first_regular_season_date(*_scoreboard_window(account["season"]))
        if first is None:
            raise ValueError("No scoring calendar")
        day = first+timedelta(days=period-base.get("status", {}).get("firstScoringPeriod", 1))
    slates = [{"date": (day+timedelta(days=i)).isoformat(), "games": games_for_day(day+timedelta(days=i))}
              for i in range(7)]
    captured = now or datetime.now(timezone.utc)
    # Injured teammates elsewhere in the league can explain an observed role gain.
    injured = [role_card(e) for t in base['teams'] if t['id'] != ours['id']
               for e in t.get('roster', {}).get('entries', [])
               if e['playerPoolEntry']['player'].get('injuryStatus') in {'OUT', 'INJURY_RESERVE'}]
    availability_labels(roster+pool+injured, slates, scoring_date(captured))
    enrich_display(roster+pool+injured, base, pool_entries, recent, account['season'], weights)
    decision_policy.annotate(roster+pool+injured, roster_ids={p['id'] for p in roster}, slates=slates, payload=base)
    shrink = fit_shrink(store.db, account["id"], account["season"], as_of=captured.isoformat())
    market = swap_scenarios(roster, pool, slates, base, captured, shrink=shrink["factor"])
    market["shrink_fit"] = shrink
    saved = store.get_preference(f"simulation:{account['id']}", {})
    through = saved.get('through') if saved.get('matchup_id') == base.get('status', {}).get('currentMatchupPeriod') else None
    from .stream_assessment import assess
    assess(market['candidates'], base, pool_entries, slates, ours['id'], captured, saved, shrink['factor'],
           injuries=reports, season_days=season_days)
    observed_history = analytics_context.season_history(store, account, captured)
    cached_schedule = analytics_context.cached_schedule(store, account["season"])
    for card in roster+pool+injured:
        card.update(analytics_context.player_context(card, slates, captured, through, observed_history.get(card['id'], []), cached_schedule))
    meta = activity.team_meta(base, store)
    rules = acquisition_rules(store, account, base, ours, saved)
    # add-path-v1.2 and schedule-swap-v2.2 rank on autopilot's corrected per-game values, protect its
    # hold list (rotating spots stay droppable) and skip owner-denied adds; a failed read falls back to
    # the observed cards, labeled.
    raw = [e.get('player', e.get('playerPoolEntry', {}).get('player'))
           for e in ours.get('roster', {}).get('entries', []) + pool_entries]
    try:
        from .autopilot import planner_basis
        # add-path-v1's earliest effective date: after today's lock every drop is next-day.
        planned = planner_basis(store, account, roster, pool, raw, shrink['factor'], policy, weights, captured,
                                roster_entries=ours.get('roster', {}).get('entries', []),
                                drops_today=analytics_context.deadline(base, slates, captured)['state'] == 'open')
    except Exception as error:
        logging.getLogger(__name__).warning('Autopilot basis unavailable: %s', type(error).__name__)
        planned = {'roster': roster, 'pool': pool, 'denylist': [],
                   'basis': {'source': 'espn', 'label': "ESPN projections: autopilot's corrected values unavailable."}}
    pickup_through = None
    try:
        from .stream_assessment import matchup_through
        pickup_through = matchup_through(base, captured, saved).isoformat()
    except (KeyError, TypeError, ValueError):
        pass
    except Exception as error:
        logging.getLogger(__name__).warning('Shadow matchup calendar unavailable: %s', type(error).__name__)
    guarded_holds = None
    if guarded:
        try:
            from .autopilot import guarded_consider
            guarded_holds = guarded_consider(store, account, guarded, roster, pool, raw, base, shrink['factor'],
                                             weights, captured)
        except Exception as error:
            logging.getLogger(__name__).warning('Guarded hold warnings unavailable: %s', type(error).__name__)
    add_plan = None
    try:
        from .add_path import build
        add_plan = build(planned['roster'], planned['pool'], slates, base, captured, rules, pickup_through,
                         shrink=shrink['factor'], basis=planned['basis'])
    except Exception as error:
        logging.getLogger(__name__).warning('Shadow add path unavailable: %s', type(error).__name__)
    deadline = analytics_context.deadline(base, slates, captured)
    acquisition = base.get("settings", {}).get("acquisitionSettings", {})
    from . import league_standings
    result = {"model": model_metadata(shrink), "league_settings": analytics_context.league_settings(base, cached_schedule),
              "roster_deadline": deadline, "as_of": captured.isoformat(), "date": day.isoformat(), "read_only": True, "error": None,
              "standings": league_standings.capture(base, ours["id"], captured.isoformat()),
              "our_team": ours["id"], "opponent_id": None,
              "teams": [{**t, **meta.get(t["id"], {})} for t in manager_stats(events, teams, captured)], "market": market,
              "managers": activity.manager_profiles(events, teams, activity.rosters(base), captured, meta),
              "blunders": activity.blunders(events, pool, roster, captured, our_id=ours["id"], settings=acquisition,
                                            rules=rules, deadline=deadline, candidates=market["candidates"], protected=protected),
              "waivers": activity.waiver_clock(pool, acquisition, rules, ours.get("waiverRank"), captured, deadline),
              "future_watch": future_watch(roster, pool, slates, base, captured, through, shrink=shrink["factor"]),
              "available": pool,
              "roster_review": roster, "format": decision_policy.league_format(base),
              "coverage": {"returned_events": len(topics), "pagination_exhausted": exhausted,
                           "oldest_event": min((e["date"] for e in events), default=None)},
              "rules": rules, "injury_feed": injury_feed.reference(feed),
              "watchlist": [p for p in pool if p["status"] == "WAIVERS" or p["injury"] != "ACTIVE"]}
    result['pending_next_day'] = [{k: v for k, v in move.items() if k != 'replaces'} for move in pending.values()]
    try:  # claim-watch-v1: waiver players the hold list would keep, before rivals claim them. Display only.
        from . import claim_watch
        result['claim_watch'] = claim_watch.rows(planned['pool'], planned['basis'], result['waivers'], shrink['factor'])
    except Exception as error:
        logging.getLogger(__name__).warning('Claim watch unavailable: %s', type(error).__name__)
    try:  # stack-v1: uncertain pending moves, saved for whatif's stacked pricing and sanity-v1's position check.
        entries = {e['playerId']: e for t in base['teams'] for e in (t.get('roster') or {}).get('entries') or []}
        by_pool = {c['id']: c for c in pool}
        # Its own small read: the shared cached league snapshot carries a fixed view set without this one.
        offers = pending_moves.uncertain(client.get_league(["mPendingTransactions"]) or {}, ours['id'])
        for move in offers:
            move['in_cards'] = [by_pool[p] if p in by_pool else role_card(entries[p])
                                for p in move['in'] if p in by_pool or p in entries]
            known = {c['id']: c['name'] for c in move['in_cards']}
            move['in_names'] = [known.get(p) or names.get(p) or str(p) for p in move['in']]
            move['out_names'] = [names.get(p) or str(p) for p in move['out']]
        result['pending_offers'] = offers
    except (EspnError, OSError, KeyError, TypeError, ValueError) as error:
        logging.getLogger(__name__).warning('Pending offers unavailable: %s', type(error).__name__)
        result['pending_offers'] = None
    if add_plan is not None:
        result['add_plan'] = add_plan
    if guarded_holds is not None:
        result['guarded_holds'] = guarded_holds
    labels = {c['id']: c['price_label'] for c in planned['pool'] if c.get('price_label')}
    for card in result['available']:
        if card['id'] in labels:
            card['price_label'] = labels[card['id']]
    result['denylist'] = planned['denylist']
    # Moves' shared per-game scale: autopilot's ros_value of each card the planners ranked (corrected
    # basis, or ESPN when that read failed; basis.source says which). Display only; nothing reads it back.
    from .autopilot import ros_value
    result['basis_values'] = {'source': planned['basis']['source'], 'values': {
        str(c['id']): v for c in planned['roster'] + planned['pool'] if (v := ros_value(c, shrink['factor'])) is not None},
        'steps': {str(c['id']): value_steps(c, shrink['factor']) for c in planned['roster'] + planned['pool']}}
    matchup = next((m for m in base.get("schedule", []) if
                   m.get("matchupPeriodId") == base.get("status", {}).get("currentMatchupPeriod") and
                   any(m.get(s, {}).get("teamId") == ours["id"] for s in ("home", "away"))), {})
    result["opponent_id"] = next((matchup[s]["teamId"] for s in ("home", "away")
                                  if s in matchup and matchup[s]["teamId"] != ours["id"]), None)
    # Evidence is attached only after all scoring, ranking and win assessments.
    # Public feed or archive failures must never suppress the normal Radar capture.
    from . import pickup_roles
    try:
        pickup_roles.annotate(store, account, result, slates, captured, client=role_client, scoring=weights)
    except Exception as error:
        for card in pickup_roles.cards_in(result):
            card['role_context'] = pickup_roles.unknown()
        logging.getLogger(__name__).warning('Pickup role evidence unavailable: %s', type(error).__name__)
    # Annotated above without it: a carried ranking is not new role evidence.
    if (carried := carried_pickups(store.get_preference(key(account), {}), result)) is not None:
        result['pickup_assessment'] = carried
    store.set_preference(key(account), result)
    if add_plan is not None:
        try:
            from .saved_evidence import append
            # Capture time lives in the row envelope; elapsed runtime is diagnostic.
            # Neither should create a different content hash for identical evidence.
            evidence = {k: v for k, v in add_plan.items() if k not in {'runtime_ms', 'as_of'}}
            evidence['our_team_id'] = ours['id']
            # Content identity only: the snapshot row holds its own as-of time, and a
            # per-capture timestamp would defeat this archive's deduplication.
            # Archived content resolves by sha256; an unarchived feed keeps its reports inline.
            reference = injury_feed.reference(feed)
            evidence['injury_feed'] = {k: reference[k] for k in ('status', 'sha256', 'reports') if k in reference}
            evidence['injury_feed']['archived'] = (reference.get('archive') or {}).get('status') == 'saved'
            append(store.db, 'add_path_plans', account, captured.isoformat(), day.isoformat(),
                   base.get('status', {}).get('currentMatchupPeriod'), evidence, deduplicate=True)
        except Exception as error:
            logging.getLogger(__name__).warning('Shadow add path archive unavailable: %s', type(error).__name__)
    try:
        incoming.refresh(store, account, client, base, captured)
    except (EspnError, OSError, ValueError, KeyError, TypeError) as error:
        message = (str(error) if isinstance(error, incoming.MissingCoverage)
                   else 'Incoming offers could not refresh')
        store.set_preference(incoming.key(account), {**store.get_preference(incoming.key(account), {}),
            "error": message})
    from .saved_evidence import pool_capture
    pool_capture(store, account, base, pool_entries, pool, saved, day, captured, acquisition_rules)
    rank_pickups(store, account, result, planned, slates, base, pool_entries, ours['id'], captured, rules,
                 pickup_through, market, shrink['factor'], saved, reports, season_days, role_client, weights)
    return result


def carried_pickups(previous, result):
    """The last capture's pickup ranking while this one's runs, only for the same day and roster."""
    block = previous.get('pickup_assessment')
    roster = sorted(p['id'] for p in previous.get('roster_review') or [])
    if not block or previous.get('date') != result['date'] or roster != sorted(p['id'] for p in result['roster_review']):
        return None
    return {**block, 'carried_from': block.get('carried_from') or block.get('as_of') or previous.get('as_of')}


def rank_pickups(store, account, result, planned, slates, base, pool_entries, our_id, captured, rules, through,
                 market, shrink, saved, reports, season_days, role_client, weights):
    """schedule-swap-v2.2's pickup rows, after the capture is saved.

    2026-11-18: this ranking took 8.5 minutes inside the capture, so the saved snapshot aged past
    out-starter's 30-minute stale bar and bench audit paged "lineup coverage stale" all day. The roster
    and pool are saved first; this adds the rows to that same capture when it finishes, within a budget.
    """
    from .pickup_assessment import assess_pickups
    from .stream_assessment import assess
    from . import pickup_roles
    try:
        started = time.perf_counter()
        pickups = assess_pickups(planned['roster'], planned['pool'], slates, base, captured, rules, through,
                                 market, shrink=shrink, basis=planned['basis'], budget_seconds=PICKUP_BUDGET_SECONDS)
        assess(pickups['candidates'], base, pool_entries, slates, our_id, captured, saved,
               shrink, ranked=True, injuries=reports, season_days=season_days)
        pickups['runtime_ms'] = round((time.perf_counter()-started)*1000, 2)
        pickups['as_of'] = captured.isoformat()
    except Exception as error:
        # Shadow bugs must not suppress v1. Exception text can contain private inputs.
        logging.getLogger(__name__).warning('Shadow pickup assessment unavailable: %s', type(error).__name__)
        return
    rows = {'available': [], 'roster_review': [], 'pickup_assessment': pickups}
    try:
        pickup_roles.annotate(store, account, rows, slates, captured, client=role_client, scoring=weights)
    except Exception as error:
        for card in pickup_roles.cards_in(rows):
            card['role_context'] = pickup_roles.unknown()
        logging.getLogger(__name__).warning('Pickup role evidence unavailable: %s', type(error).__name__)
    result['pickup_assessment'] = pickups
    # A newer capture (a manual refresh) keeps its own rows.
    latest = store.db.execute("SELECT json_extract(payload, '$.as_of') FROM preferences WHERE key=?",
                              (key(account),)).fetchone()
    if latest and latest[0] == result['as_of']:
        store.set_preference(key(account), result)


def report(store):
    init_radar(store)
    accounts = store.db.execute("SELECT id,season FROM accounts").fetchall()
    if len(accounts) != 1:
        return {"events": [], "error": "One connected account is required.", "read_only": True}
    account = {"id": accounts[0][0], "season": accounts[0][1]}
    saved = store.get_preference(key(account), {})
    captured = jobs.stamp(saved.get("as_of"))
    fresh = {"fresh_until": jobs.fresh_until(store, "radar", captured).isoformat()} if captured else {}
    return {**saved, **fresh, "events": history(store, account)[:300], "read_only": True}


NAME_BATCH = 50


def player_names(client, ids):
    """Players for activity targets missing from rosters and the pool, in batches.

    The league kona route honors filterIds (but rejects "limit") and nests each player under
    "player". Names only decorate activity, so a failed batch is logged and its ids stay unnamed.
    """
    players = []
    for start in range(0, len(ids), NAME_BATCH):
        batch = ids[start:start+NAME_BATCH]
        try:
            entries = client._fetch_league_players({"players": {"filterIds": {"value": batch}}})
        except Exception as exc:  # Enrichment must not fail the radar capture.
            logging.getLogger(__name__).warning('Activity name lookup failed for %d ids: %s', len(batch), type(exc).__name__)
            continue
        players += [e.get("player", e) for e in entries]
    return players


@jobs.tracked('radar')
def run_once():
    store = SQLiteStore()
    try:
        account = store.get_account()
        client = EspnClient(account["espn_s2"], account["swid"], account["league_id"], account["season"])
        return collect(store, account, client)
    finally:
        store.close()


def worker():
    while True:
        started = time.monotonic()
        try:
            run_once()
        except (EspnError, InvalidToken, OSError, ValueError, KeyError, TypeError):
            store = SQLiteStore()
            try:
                accounts = store.db.execute("SELECT id,season FROM accounts").fetchall()
                if len(accounts) == 1:
                    account = {"id": accounts[0][0], "season": accounts[0][1]}
                    store.set_preference(key(account), {**store.get_preference(key(account), {}),
                        "error": "League Radar could not refresh. Check ESPN login/data; retained scenarios are stale."})
            finally:
                store.close()
        from .read_cadence import refresh_seconds
        # Free agents get picked up overnight and before lock; adds decide off this list. The cadence runs
        # from each run's start, so a slow run doesn't stretch the gap between saved captures.
        delay = max(RADAR_MIN_GAP_SECONDS, jittered(min(refresh_seconds(), RADAR_MAX_SECONDS))-(time.monotonic()-started))
        jobs.next_run('radar',delay)
        wait(started, delay)


def wait(started, delay, *, clock=None, sleep=None, now=None):
    """Sleep `delay` seconds from now (the worker's cadence, already net of the run's own time), cut short while
    the app is open once RADAR_VIEWING_SECONDS have passed since the run started (owner 2026-11-27: escalate on
    presence, like roster watch's one-minute poll). Checks presence every WAKE seconds."""
    from .roster_watch import viewing
    clock, sleep = clock or time.monotonic, sleep or time.sleep
    now = now or (lambda: datetime.now(timezone.utc))
    until = clock() + delay
    while (left := until - clock()) > 0:
        if viewing(now()) and clock() - started >= RADAR_VIEWING_SECONDS:
            jobs.next_run('radar', 0)
            return
        sleep(min(WAKE, left))
