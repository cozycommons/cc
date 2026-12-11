"""An OUT player who costs a start today, while an add can still cover it.

The lineup job can bench an OUT starter, but when nobody on the bench plays today the start is
lost unless a player is added before the first tip locks the roster. This rule reads only radar's
saved snapshot (no ESPN reads, no model calls), names the hole and add-path-v1's step for today,
so the swap reads as the fix it is. It alerts and displays; it authorizes nothing.

The phone push goes through ntfy (`$COURTSIDE_DATA_DIR/ntfy.json`, a private topic). It carries
names and the lock time only, never model values, and repeats unresolved actions as the lock approaches.
"""
import json
import secrets
import shlex
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from espn.lineup import IR_SLOT, STARTING_SLOT_IDS

from . import espn_links
from .storage import data_dir

PACIFIC = ZoneInfo("America/Los_Angeles")
# Pushes are read on the owner's phone in Eastern time (owner, 2026-11-06); Pacific stays the job clock.
VIEWER = ZoneInfo("America/New_York")
# Radar refreshes every few minutes near the lock; an older snapshot may predate the news.
STALE_AFTER = timedelta(minutes=30)
HOME_URL = "https://courtside.example.ts.net:8444/"
SENT_KEY = "out_starter_push"


def _stamp(value):
    try:
        stamp = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return stamp if stamp.tzinfo else None


def _out(player):
    return player.get("injury") == "OUT" or (player.get("injury_report") or {}).get("status") == "Out"


def legal_starts(players, counts):
    """The most starting slots these players fill legally: each player is a set of eligible slot ids.

    Plain augmenting-path matching, no values: it answers only whether a start is filled."""
    slots = [slot for slot, n in sorted(counts.items()) if slot in STARTING_SLOT_IDS for _ in range(n)]
    owner = {}

    def place(i, seen):
        for j, slot in enumerate(slots):
            if slot in players[i] and j not in seen:
                seen.add(j)
                if j not in owner or place(owner[j], seen):
                    owner[j] = i
                    return True
        return False

    return sum(place(i, set()) for i in range(len(players)))


def hole(radar, now, teams):
    """Today's OUT players who cost a start, the empty starts and the add that fills one, or None.

    teams: pro team ids with a game on radar's date, from the cached season schedule (radar sets
    season_dates only for players with an injury-feed report, so it cannot say who plays). An OUT
    player off the IR slot costs a start when the healthy players with a game fill one more slot
    with him than without. add-path-v1's step for today is named only when swapping it in fills
    one more slot, so a positional jam never reads as a fix.
    """
    lock = radar.get("roster_deadline") or {}
    deadline, as_of, day = _stamp(lock.get("deadline")), _stamp(radar.get("as_of")), radar.get("date")
    counts = {int(k): n for k, n in (((radar.get("league_settings") or {}).get("rosterSettings") or {})
                                    .get("lineupSlotCounts") or {}).items()}
    if (lock.get("state") != "open" or not deadline or not as_of or not day or not teams or not counts
            or now >= deadline or now - as_of > STALE_AFTER):
        return None
    roster = [p for p in radar.get("roster_review") or [] if p.get("slot") != IR_SLOT and p.get("team") in teams]
    healthy = {p["id"]: set(p.get("eligible") or ()) for p in roster if not _out(p)}
    before = legal_starts(list(healthy.values()), counts)
    out = [p for p in roster if _out(p) and legal_starts([*healthy.values(), set(p.get("eligible") or ())], counts) > before]
    empty = sum(n for slot, n in counts.items() if slot in STARTING_SLOT_IDS) - before
    # Open starts with nobody OUT (owner 2026-11-08: four went unfilled on Nov 8 with an add left) count too,
    # unless ESPN's verified counter says no add remains this matchup.
    adds_left = (radar.get("rules") or {}).get("remaining_matchup")
    if not out and (empty <= 0 or adds_left == 0):
        return None
    plan = radar.get("add_plan") or {}
    action = plan.get("today_action") or {}
    step = next((s for s in action.get("steps") or [] if s.get("effective_date") == day
                 and s.get("add") and s.get("drop")), None) if action.get("kind") == "add" else None
    if step:
        add, drop = step["add"], step["drop"]
        after = [eligible for pid, eligible in healthy.items() if pid != drop.get("id")]
        if add.get("team") in teams and not _out(add):
            after.append(set(add.get("eligible") or ()))
        step = step if legal_starts(after, counts) > before else None
    route = plan.get("free_move") or {}
    return {"date": day, "deadline": deadline.isoformat(), "free_move": route, "matchup_gain": (plan.get("plan") or {}).get("gain"),
            "injury_state": [{"id": p.get("id"), "injury": p.get("injury"), "report": p.get("injury_report")} for p in radar.get("roster_review") or []],
            "out": [{"id": p.get("id"), "name": p.get("name")} for p in out],
            "empty_starts": empty, "adds_left": adds_left,
            "step": {"add": {k: step["add"].get(k) for k in ("id", "name", "status")},
                     "drop": {k: step["drop"].get(k) for k in ("id", "name")},
                     "gain": step.get("gain"), "gain_basis": step.get("gain_basis"),
                     "credited_games": step.get("credited_games")} if step else None,
            "command": (f"courtside swap --add {shlex.quote(step['add']['name'])} "
                        f"--drop {shlex.quote(step['drop']['name'])}") if step else None}


def teams_today(store, day):
    """Pro team ids playing on day, from the cached season schedule; None when uncached."""
    from .analytics_context import cached_schedule
    accounts = store.db.execute("SELECT season FROM accounts").fetchall()
    if len(accounts) != 1 or not day:
        return None
    teams = (cached_schedule(store, accounts[0][0]).get("days") or {}).get(day)
    return set(teams) if teams is not None else None


def names(found):
    listed = [p["name"] for p in found["out"]]
    return " and ".join(listed) if len(listed) < 3 else ", ".join(listed[:-1]) + " and " + listed[-1]


def summary(found, now):
    """One sentence for the watchdog banner and the push: who, the fill, minutes to lock."""
    deadline = datetime.fromisoformat(found["deadline"])
    minutes = max(0, int((deadline - now).total_seconds() // 60))
    verb = "is" if len(found["out"]) == 1 else "are"
    step = found["step"]
    # A paid swap is autopilot's call: _run_hole puts its verdict here, and a step only when autopilot named it.
    fill = found.get("autopilot") or (f"Best paid fill: add {step['add']['name']}, drop {step['drop']['name']}." if step
            else "Free move blocked: " + ((found.get("free_move") or {}).get("reason") or "No eligible paid step in the captured plan; owner review needed."))
    route = found.get("free_move") or {}
    if route.get("kind") == "ir_add":
        free = route["steps"][0]
        fill = (f"Free move pending: {free['ir']['name']} → IR, add {free['add']['name']}, no drop. {route.get('gain', 0):+.1f} this matchup. "
                f"Back {free['return_date']}: drop {free['add']['name']} to reactivate him. "
                f"After IR placement, preview: courtside swap --add {shlex.quote(free['add']['name'])}.")
    elif route.get("kind") == "lineup":
        fill = f"Activate {route['activate']['name']}; {route['ir']['name']} → IR. No add needed."
    if found.get("command"):
        fill += " Preview: " + found["command"] + "."
    if found["out"]:
        what = f"{names(found)} {verb} OUT today and no bench player can cover the start."
    else:
        n, left = found["empty_starts"], found.get("adds_left")
        what = (f"{n} start{'s' * (n != 1)} empty today: nobody on the bench has a game"
                + (f" ({left} add{'s' * (left != 1)} left this matchup)." if isinstance(left, int) else "."))
    return f"{what} {fill} Roster locks {deadline.astimezone(VIEWER):%-I:%M %p} ET ({minutes} min)."


def load(store):
    """Radar's saved snapshot for the one connected account."""
    from . import radar
    accounts = store.db.execute("SELECT id,season FROM accounts").fetchall()
    if len(accounts) != 1:
        return {}
    return store.get_preference(radar.key({"id": accounts[0][0], "season": accounts[0][1]}), {})


def config_path():
    return data_dir() / "ntfy.json"


def setup():
    """Create the private topic once; an existing one is kept."""
    path = config_path()
    if not path.exists():
        path.write_text(json.dumps({"server": "https://ntfy.sh", "topic": "courtside-" + secrets.token_urlsafe(18)}))
        path.chmod(0o600)
    return json.loads(path.read_text())


def push(title, message, *, priority="high", espn_url=None, opener=urllib.request.urlopen):
    """POST one message to the private topic; False when unconfigured or the send fails.

    espn_url (espn_links.add_url) makes a tap open ESPN's add/drop page for the step, with
    Courtside one action button away; it carries ids only and submits nothing."""
    headers = {"Title": title, "Priority": priority, "Tags": "basketball", "Click": espn_url or HOME_URL}
    if espn_url:
        headers["Actions"] = f"view, Open in ESPN, {espn_url}; view, Courtside, {HOME_URL}"
    try:
        config = json.loads(config_path().read_text())
        request = urllib.request.Request(
            f"{config['server'].rstrip('/')}/{config['topic']}", data=message.encode(), method="POST",
            headers=headers)
        with opener(request, timeout=10) as response:
            return 200 <= response.status < 300
    except (OSError, ValueError, KeyError):
        return False


IR_SENT_KEY = "ir_return_push"


def ir_returns(radar, now):
    """Our IR players ESPN lists back today or tomorrow (Pacific), or no longer lists at all.

    A healthy player in IR blocks nothing until he has a game, but this league locks every roster at the
    first tip, and ESPN cleared Keegan Murray minutes after it (2026-11-08) though his return date had
    read that day since the evening before. Activating him needs a drop, so the push comes early."""
    as_of = _stamp(radar.get("as_of"))
    if not as_of or now - as_of > STALE_AFTER:
        return []
    today = now.astimezone(PACIFIC).date()
    soon = (today + timedelta(days=1)).isoformat()
    found = []
    for p in radar.get("roster_review") or []:
        if p.get("slot") != IR_SLOT:
            continue
        back = (p.get("injury_report") or {}).get("return_date")
        if not _out(p) or back and back[:10] <= soon:
            found.append({"id": p.get("id"), "name": p.get("name"),
                          "back": back[:10] if _out(p) and back else today.isoformat(), "cleared": not _out(p)})
    return found


def ir_summary(player, deadline=None, *, ineligible=None):
    """deadline: today's roster lock (radar's roster_deadline) when he is back today and it is still ahead.
    ineligible: his limbo-events-v1 IR-eligibility event, folded in when this push carries it."""
    when = "is cleared" if player["cleared"] else f"is listed back {datetime.fromisoformat(player['back']):%a %-m/%-d}"
    if ineligible:
        when = f"is no longer IR-eligible (ESPN {ineligible['status'].replace('_', '-').lower()}), needs a roster decision,"
    by = f"before {deadline.astimezone(PACIFIC):%-I:%M %p} today, when rosters lock" if deadline else \
        "before that day's first tip (this league locks every roster then)"
    return (f"{player['name']} {when} and sits in IR. Activate him (needs a drop) or drop him {by}. "
            f"Plan tab prices both. Preview: courtside whatif --activate {shlex.quote(player['name'])} --drop NAME")


def run_ir(store, radar, now, *, opener=urllib.request.urlopen, events=None):
    """Return-day owner calls share the action reminder cadence, with per-player state.
    events: unsent limbo-events-v1 IR-eligibility events by player id; one this push carries is popped."""
    from . import limbo_events
    events = {} if events is None else events
    sent = store.get_preference(IR_SENT_KEY, {})
    records = sent.get('players', {})
    found = ir_returns(radar, now)
    results = []
    for player in found:
        key = str(player['id'])
        lock = _stamp((radar.get('roster_deadline') or {}).get('deadline'))
        # A tomorrow return uses tomorrow's first tip once captured; never invent a deadline.
        state = json.dumps(player, sort_keys=True)
        previous = records.get(key)
        if lock and reminder_due(previous, state, lock.isoformat(), now):
            minutes = max(0, int((lock-now).total_seconds()//60))
            event = events.pop(player['id'], None) if player['cleared'] else None
            text = ('Last call: ' if minutes <= 10 else '') + ir_summary(player, lock, ineligible=event)
            text += f' {minutes} min left.'
            ok = push('Courtside: IR player returning', text,
                      priority='urgent' if minutes <= 30 else 'high', opener=opener)
            if event:
                limbo_events.mark(store.db, event['key'], now, ok)
            if ok:
                records[key] = {'state':state, 'active':True, 'deadline':lock.isoformat(),
                                'sent_at':now.isoformat(), 'last_call':minutes <= 10}
            results.append({**player,'push':'sent' if ok else 'failed'})
        else:
            results.append({**player,'push':'already_sent'})
    stamp = _stamp(radar.get('as_of'))
    current = {str(p['id']) for p in found}
    for key, previous in records.items():
        if not previous.get('active'):
            continue
        deadline = _stamp(previous.get('deadline'))
        locked = deadline and now >= deadline
        resolved = key not in current and stamp and now-stamp <= STALE_AFTER and radar.get('roster_review')
        if locked or resolved:
            text = 'Lock passed: IR activation still needs review.' if locked and not resolved else 'Done: IR return action resolved.'
            if awake_for_action(deadline, now) and push('Courtside: IR action closed',text,priority='default',opener=opener):
                previous['active'] = False
    store.set_preference(IR_SENT_KEY, {'players':records})
    return results


def ir_events(store, radar, now):
    """limbo-events-v1: unsent IR-eligibility events by player id, from a fresh capture only."""
    from . import limbo_events
    as_of = _stamp(radar.get("as_of"))
    if not as_of or now - as_of > STALE_AFTER or not radar.get("roster_review"):
        return {}
    return {e['player_id']: e for e in limbo_events.ir_ineligible(store, radar, now)}


def run_ir_eligibility(store, radar, now, events, *, opener=urllib.request.urlopen):
    """One push per IR-eligibility event the IR-return push did not carry, while he is still in IR and
    still not OUT. Eastern quiet hours defer it; a failed send retries next run."""
    from . import limbo_events
    current = {p.get('id') for p in radar.get('roster_review') or []
               if p.get('slot') == IR_SLOT and limbo_events.ir_eligible(p) is False}
    results = []
    for pid, event in events.items():
        if pid not in current:
            continue
        if not awake_for_action(None, now):
            results.append({'id': pid, 'name': event['name'], 'push': 'quiet_hours'})
            continue
        ok = push(*limbo_events.ir_message(event), priority='high', opener=opener)
        limbo_events.mark(store.db, event['key'], now, ok)
        results.append({'id': pid, 'name': event['name'], 'push': 'sent' if ok else 'failed'})
    return results


def run(store, now=None, *, opener=urllib.request.urlopen):
    """One check: push each distinct hole and step once per scoring date; a failed send retries.
    IR returns ride along in result['ir'], IR-eligibility events (limbo-events-v1) in result['ir_eligibility']."""
    now = now or datetime.now(timezone.utc)
    radar = load(store)
    result = _run_hole(store, radar, now, opener=opener)
    events = ir_events(store, radar, now)
    result["ir"] = run_ir(store, radar, now, opener=opener, events=events)
    result["ir_eligibility"] = run_ir_eligibility(store, radar, now, events, opener=opener)
    return result


def awake_for_action(deadline, now):
    local = now.astimezone(VIEWER)
    return (local.hour >= 8 or deadline is not None and
            deadline.astimezone(VIEWER) < local.replace(hour=8, minute=0, second=0, microsecond=0))


def reminder_due(previous, state, deadline, now):
    """Eastern quiet hours; state changes page immediately, then 30/15/5 minutes."""
    deadline = _stamp(deadline)
    if not deadline or now >= deadline:
        return False
    # Overnight exception only when the action's lock falls before the next 8 AM ET.
    if not awake_for_action(deadline, now):
        return False
    if not previous or previous.get('state') != state:
        return True
    left = (deadline - now).total_seconds() / 60
    if left <= 10 and not previous.get('last_call'):
        return True
    interval = 5 if left <= 30 else 15 if left <= 120 else 30
    last = _stamp(previous.get('sent_at'))
    return last is None or (now - last).total_seconds() >= interval * 60


def _run_hole(store, radar, now, *, opener):
    found = hole(radar, now, teams_today(store, radar.get("date")))
    previous = store.get_preference(SENT_KEY, {})
    if found:
        preference = store.get_preference('autopilot', {}) or {}
        if preference.get('free_moves', 'on') == 'off':
            found['free_move'] = {'kind': 'blocked', 'reason': 'Free-move switch is off.'}
        # Paid swaps are autopilot's call (owner 2026-11-22): name only the swap its latest run would make or left to
        # the owner, in its own words; never the week planner's or a whatif's own pick.
        from . import autopilot_push
        run = autopilot_push.latest_today(store, now)
        agreed = autopilot_push.agreed_step(run)
        found['autopilot'] = autopilot_push.verdict(run)
        found['autopilot_ran'] = run is not None
        found['matchup_gain'] = None
        found['step'] = ({'add': {k: agreed['add'].get(k) for k in ('id', 'name')} | {'status': 'FREEAGENT'},
                          'drop': {k: agreed['drop'].get(k) for k in ('id', 'name')}} if agreed else None)
        found['command'] = (f"courtside swap --add {shlex.quote(agreed['add']['name'])} "
                            f"--drop {shlex.quote(agreed['drop']['name'])}") if agreed else None
    if not found:
        if previous.get('active'):
            # Stale or missing captures are not evidence of resolution.
            stamp = _stamp(radar.get('as_of'))
            deadline = _stamp(previous.get('deadline'))
            locked = deadline and now >= deadline
            if not locked and (not stamp or now - stamp > STALE_AFTER or not radar.get('roster_review')
                               or teams_today(store, radar.get('date')) is None):
                return {"checked_at": now.isoformat(), "hole": None, "push": "unverified"}
            text = 'Lock passed, start lost.' if locked else 'Done: empty-start action resolved.'
            if awake_for_action(deadline, now) and push('Courtside: action closed', text, priority='default', opener=opener):
                store.set_preference(SENT_KEY, {**previous, 'active': False, 'closed_at': now.isoformat()})
                return {"checked_at": now.isoformat(), "hole": None, "push": "closed"}
        return {"checked_at": now.isoformat(), "hole": None}
    route = found.get('free_move') or {}
    nothing = not found['step'] and route.get('kind') not in {'ir_add', 'lineup'}
    if not found['out'] and nothing:
        if not found['autopilot_ran']:
            return {"checked_at": now.isoformat(), "hole": found, "push": "waiting_autopilot"}
        # An empty start autopilot leaves empty is not an action (owner 2026-11-10: seven pages and "start lost"
        # for a day the plan chose to hold). Say so once, in autopilot's words, with no reminders or closure.
        if previous.get('hold_date') == found['date']:
            return {"checked_at": now.isoformat(), "hole": found, "push": "already_sent"}
        n = found['empty_starts']
        text = f"{n} start{'s' * (n != 1)} empty today. {found['autopilot']} Nothing to do."
        if not awake_for_action(_stamp(found['deadline']), now):
            return {"checked_at": now.isoformat(), "hole": found, "push": "quiet_hours"}
        if not push("Courtside: holding today", text, priority='default', opener=opener):
            return {"checked_at": now.isoformat(), "hole": found, "push": "failed"}
        store.set_preference(SENT_KEY, {'active': False, 'hold_date': found['date'], 'sent_at': now.isoformat()})
        return {"checked_at": now.isoformat(), "hole": found, "push": "hold"}
    free_step = (route.get('steps') or [{}])[0]
    state = json.dumps({'date': found['date'], 'out': found['out'], 'empty': found['empty_starts'],
                        'adds_left': found['adds_left'],
                        'paid': [(found.get('step') or {}).get(side, {}).get('id') for side in ('add','drop')],
                        'free': [route.get('kind'), route.get('reason'),
                                 (free_step.get('ir') or {}).get('id'), (free_step.get('add') or {}).get('id'),
                                 free_step.get('return_date')],
                        'injury': found.get('injury_state'), 'autopilot': found['autopilot']}, sort_keys=True)
    # With no swap autopilot would make and no free move there is nothing to do by the lock: page once per state,
    # no 30/15/5 reminders, last call or closure (owner 2026-11-19, twenty pages for Strus/Tre Jones).
    once = nothing
    if once:
        if previous.get('state') == state or not awake_for_action(_stamp(found['deadline']), now):
            return {"checked_at": now.isoformat(), "hole": found, "push": "already_sent"}
    elif not reminder_due(previous if previous.get('active') else None, state, found['deadline'], now):
        return {"checked_at": now.isoformat(), "hole": found, "push": "already_sent"}
    left = (datetime.fromisoformat(found['deadline']) - now).total_seconds() / 60
    free = ((found.get('free_move') or {}).get('steps') or [None])[0]
    url = espn_links.step_url(store, radar, free or found['step'])
    text = ('Last call: ' if left <= 10 and not once else '') + summary(found, now)
    if once:
        text += " No reminders."
    priority = 'default' if once else 'urgent' if left <= 30 else 'high'
    if not push("Courtside: empty start before lock", text, priority=priority, espn_url=url, opener=opener):
        return {"checked_at": now.isoformat(), "hole": found, "push": "failed"}
    store.set_preference(SENT_KEY, {'state': state, 'active': not once, 'deadline': found['deadline'],
                                  'sent_at': now.isoformat(), 'last_call': left <= 10})
    return {"checked_at": now.isoformat(), "hole": found, "push": "sent"}
