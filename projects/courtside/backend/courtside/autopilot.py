"""Autopilot hold list, guards, journal and owner report. Token-free; no transactions.

The scheduled executor in autopilot_live.py is the only module that submits.
Owner authorization, scope and thresholds: docs/autopilot.md (2026-11-03).
"""
import fcntl
import hashlib
import json
import math
import os
import re
import subprocess
import zlib
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from .storage import data_dir

VERSION = 'autopilot-v1'
HOLD_VERSION = 'hold-list-v1'
CONFIG_KEY = 'autopilot'
MODES = ('off', 'shadow', 'live')
# Conservative defaults; docs/autopilot.md gives the reasoning for each.
DEFAULTS = {'mode': 'shadow', 'replacement_count': 3, 'hold_margin': 0.05,
            'risk_budget': 0.0, 'min_gain': 5.0, 'daily_cap': 2, 'minutes_trend': 'on', 'rotating_spots': 3, 'free_moves': 'on', 'rest_risk': 'on',
            'durability': 'on', 'march': 'on', 'role_trajectory': 'on', 'fa_realized': 'on',
            'roster_realized': 'on', 'observed': 'on', 'stream_worth': 'since', 'playoff_push': 'on',
            'signals_off': []}
PER_RUN_CAP = 1
# Trailing realized free-agent projection bias (autopilot-only correction, not a
# shared forecast assumption). Same 30-observation floor as injury_feed.MIN_SETTLED.
FA_BIAS_VERSION = 'fa-bias-v1'
FA_BIAS_DAYS = 28
# fa-realized-v1 (owner early promotion 2026-11-17 after autopilot-fa-realized-v1) and roster-realized-v1
# (owner 2026-11-17 after rostered-realized-v1 passed), docs/autopilot.md#fa-realized: values shrink toward
# the player's realized FPTS per played game this season at K games' weight, the league-sim's in-season rule.
FA_REALIZED_VERSION = 'fa-realized-v1'
FA_REALIZED_K = 10
# observed-v1 (owner early promotion 2026-11-21: "I don't have time for them to grow into their ESPN average we should
# just see what we see"): a player with OBSERVED_MIN played games in the last OBSERVED_DAYS is valued halfway between his
# last OBSERVED_GAMES and his season FPTS per played game, with no ESPN term. Halfway is role-growth-v1's finding (growers
# kept about half their hot stretch over two weeks); box-form v2 found last-5 form picks better streams (+2.2 per team
# game per pick) but forecasts no better. Fewer games keep fa-/roster-realized-v1. Both sides, so hot free agents are not
# compared with ESPN-anchored holds. `--observed off` restores the prior values exactly.
OBSERVED_VERSION = 'observed-v1'
OBSERVED_GAMES = 5
OBSERVED_MIN = 3
OBSERVED_DAYS = 15
# observed-v1.1 (owner 2026-11-26: "Ok go fix forward" after cold-slump-v1 passed, docs/experiments.md): halfway read cold
# players 3.6 FPTS/played game low. In the study's domain (COLD_GAMES+ played, COLD_TRAILING+ before the recent games,
# trailing mean COLD_FLOOR+, recent mean at most COLD_SHARE of it) a quarter of the slump persists:
# trailing - COLD_PERSIST x (trailing - recent). Hot and other players keep observed-v1. `--observed v1` restores v1 exactly.
COLD_VERSION = 'observed-v1.1'
COLD_GAMES, COLD_TRAILING, COLD_FLOOR, COLD_SHARE, COLD_PERSIST = 10, 5, 20.0, 0.8, 0.25
OBSERVED_CHOICES = ('on', 'v1', 'off')
# stream-worth-v1 (owner 2026-11-21: "they need to show they're reasonably healthy and have games that show the stream is
# worth it"): an add must have played STREAM_PLAYED_SHARE of his team's games in the last OBSERVED_DAYS (dates before
# today), have played the team's latest one, and be credited STREAM_MIN_STARTS starts while we hold him in the plan.
# stream-worth-v1.1 (owner 2026-11-22, "Follow the data"): the default `health` keeps only the health rule; the starts
# rule cost autopilot's shape 314 points a season in league-sim (stream-worth-sim-v1, 6/6 dev seasons, 2026 -157).
# `on` restores both rules, `off` neither.
# stream-worth-v1.2 `since` (owner 2026-11-26 after Kevin Porter Jr.: "No reason to have played 85% of games if we
# find out that it's going to likely change"): the health rule counts only team games since his situation changed.
# A game is skipped when a saved free-agent snapshot that date listed him on another NBA team (or none), or listed
# him OUT/SUSPENSION while he no longer is; all games skipped passes. stream-since-v2 (league-sim, look 3 on dev):
# dev +445 ± 302 pts/season, 6/6 seasons; 2026 (reused) -82 ± 140. Owner switch, not the default.
STREAM_VERSION = 'stream-worth-v1'
STREAM_SINCE_VERSION = 'stream-worth-v1.2'
STREAM_CHOICES = ('on', 'health', 'since', 'off')
EXPLAINED_OUT = ('OUT', 'SUSPENSION')
# playoff-push-v1 (owner 2026-11-22: "I am eager to get the win or a chance at it even if it requires a lot of luck"),
# after title-playoff-aggression-v1 (league-sim, look 13): in playoff matchup periods only, 4 rotating spots and any
# gain that still clears the 80% pool check. Title 7.00% → 7.42% (+0.42 ± 0.36 pp dev, 2026 +1.67 pp), playoffs and
# the regular season unchanged. Every other guard and the daily cap stay. `--playoff-push off` is the rollback.
PLAYOFF_PUSH = {'rotating_spots': 4, 'min_gain': 0.0}


def playoff_cfg(cfg, payload, matchup):
    """The config autopilot decides with: `cfg` itself, or in a playoff matchup period (after ESPN's
    matchupPeriodCount regular periods) with playoff-push on, its spots raised and minimum gain lowered.
    Unknown settings or matchup keep `cfg` (fail closed to the regular-season shape)."""
    regular = ((payload or {}).get('settings') or {}).get('scheduleSettings', {}).get('matchupPeriodCount')
    if (cfg.get('playoff_push') != 'on' or type(regular) is not int or type(matchup) is not int
            or matchup <= regular):
        return cfg
    return {**cfg, 'rotating_spots': max(cfg['rotating_spots'], PLAYOFF_PUSH['rotating_spots']),
            'min_gain': min(cfg['min_gain'], PLAYOFF_PUSH['min_gain'])}
STREAM_PLAYED_SHARE = 0.85
STREAM_MIN_STARTS = 2
FA_BIAS_MIN_GAMES = 30
FA_BIAS_MIN_DATES = 3
# minutes-trend-v1 promoted into autopilot's own values only (owner, 2026-11-05).
# Tripwire: demote on a positive trailing paired gap once there are enough settled rows.
MINUTES_VERSION = 'minutes-trend-v1.1'
MINUTES_TRIP_DAYS = 7
MINUTES_TRIP_ROWS = 100
# shop-v1 (the owner, 2026-11-06): a big last game plus bullish pundit evidence holds a player for
# the run, so he is shopped before he is dropped. Protection only; docs/autopilot.md#shop-before-drop.
SHOP_VERSION = 'shop-v1'
SHOP_RATIO = 1.5
SHOP_RECENT_DAYS = 7
# fraud-watch-v1 (owner, 2026-11-06): protection only, docs/fraud-watch.md#autopilot.
FRAUD_VERSION = 'fraud-watch-v1'
FRAUD_BLOCK = 0.6  # A free agent at or above this fragility is never added.
FRAUD_K = 0.5      # Below it, the add's projection is multiplied by 1 - FRAUD_K * fragility.
FRAUD_FRESH_HOURS = 18  # The scorer appends at least every 6 hours while it runs; overnight gap about 8.5.
KILL_FILE = 'autopilot.kill'
UNRESOLVED = {'submitting', 'unknown', 'verify_mismatch'}
# Only halts about a submission outcome may clear from a fresh read proving it.
AUTO_CLEAR = {'swap_journal', 'swap_unknown', 'verify_mismatch'}
PT = ZoneInfo('America/Los_Angeles')
HALT_FIX = ('courtside autopilot --status; inspect courtside swap-history and the ESPN roster, '
            'then courtside autopilot --resume')
# Go-live readiness (readiness-v2): read-only checks before `courtside autopilot --mode live`.
READINESS_VERSION = 'readiness-v2'
READY_RUNS = 6
READY_DAYS = 2
READY_FAILURES = {'error', 'halted', 'no_hold_list'}
HOLD_FRESH_HOURS = 24  # Longest scheduled gap is 19:25 to 07:40 PT, about 12 hours.

# Guarded holds (owner, 2026-11-06): Moves warns when one free agent beats a guarded player by this many
# corrected points per game; the strong level marks a larger gap. A warning is never a plan step.
GUARDED_CONSIDER, GUARDED_STRONG = 10.0, 15.0
# rotating-spots-v1 (the owner, 2026-11-06): the `rotating_spots` lowest-valued eligible players lose the
# bar hold so streaming can continue; every other hold and guard is unchanged. docs/autopilot.md#rotating-spots.
# v1.1 (the owner, 2026-11-06): a player a pundit, shop or draft-patience hold keeps anyway passes his spot down.
ROTATING_VERSION = 'rotating-spots-v1.3'
# A spot passes down at most this far: only the `rotating_spots + ROTATING_POOL_EXTRA` lowest-valued
# rostered players can rotate, so exclusions never push a spot into the core (owner, 2026-11-06).
ROTATING_POOL_EXTRA = 3
# v1.3: a spot never passes down to a player more than this many points/game above the hold bar.
ROTATING_BAR_SLACK = 3.0
IR_SLOT = 13


class ConfigError(ValueError):
    pass


class HoldListUnavailable(ValueError):
    pass


def init_tables(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS autopilot_journal (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT, kind TEXT NOT NULL,
            recorded_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS autopilot_hold_lists (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, season INTEGER,
            computed_at TEXT NOT NULL, run_id TEXT NOT NULL, content_hash TEXT NOT NULL,
            payload TEXT NOT NULL);
    ''')
    for table in ('autopilot_journal', 'autopilot_hold_lists'):
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
                BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


# -- configuration, kill switch and run lock ---------------------------------

def _ids(values):
    if not isinstance(values, list) or any(type(v) is not int for v in values):
        raise ConfigError('Pins must be lists of integer player ids')
    return sorted(set(values))


def config(store):
    return parse(store.get_preference(CONFIG_KEY, {}) or {})


def parse(saved):
    if not isinstance(saved, dict):
        raise ConfigError('Autopilot config must be an object')
    cfg = {**DEFAULTS, **{k: saved[k] for k in DEFAULTS if k in saved}}
    pins = saved.get('pins') or {}
    cfg['pins'] = {'hold': _ids(pins.get('hold', [])), 'droppable': _ids(pins.get('droppable', []))}
    number = lambda v: type(v) in (int, float) and math.isfinite(v)
    if cfg['mode'] not in MODES:
        raise ConfigError('Unknown autopilot mode')
    if type(cfg['replacement_count']) is not int or not 1 <= cfg['replacement_count'] <= 10:
        raise ConfigError('replacement_count must be 1–10')
    if not number(cfg['hold_margin']) or not 0 <= cfg['hold_margin'] <= 1:
        raise ConfigError('hold_margin must be 0–1')
    if not number(cfg['risk_budget']) or cfg['risk_budget'] < 0:
        raise ConfigError('risk_budget must be nonnegative finite points')
    if not number(cfg['min_gain']) or cfg['min_gain'] <= 0:
        raise ConfigError('min_gain must be positive')
    if type(cfg['daily_cap']) is not int or not 0 <= cfg['daily_cap'] <= 7:
        raise ConfigError('daily_cap must be 0–7')
    if cfg['rest_risk'] not in ('on', 'off'):
        raise ConfigError('rest_risk must be on or off')
    if cfg['durability'] not in ('on', 'off'):
        raise ConfigError('durability must be on or off')
    if cfg['march'] not in ('on', 'off'):
        raise ConfigError('march must be on or off')
    if cfg['role_trajectory'] not in ('on', 'off'):
        raise ConfigError('role_trajectory must be on or off')
    if cfg['fa_realized'] not in ('on', 'off'):
        raise ConfigError('fa_realized must be on or off')
    if cfg['roster_realized'] not in ('on', 'off'):
        raise ConfigError('roster_realized must be on or off')
    if cfg['observed'] not in OBSERVED_CHOICES:
        raise ConfigError('observed must be on, v1 or off')
    if cfg['stream_worth'] not in STREAM_CHOICES:
        raise ConfigError('stream_worth must be on, health, since or off')
    if cfg['playoff_push'] not in ('on', 'off'):
        raise ConfigError('playoff_push must be on or off')
    if cfg['free_moves'] not in ('on', 'off'):
        raise ConfigError('free_moves must be on or off')
    if cfg['minutes_trend'] not in ('on', 'off'):
        raise ConfigError('minutes_trend must be on or off')
    from .signal_gate import names
    if not isinstance(cfg['signals_off'], list) or set(cfg['signals_off']) - set(names()):
        raise ConfigError(f"signals_off must list only {', '.join(names())}")
    if type(cfg['rotating_spots']) is not int or not 0 <= cfg['rotating_spots'] <= 13:
        raise ConfigError('rotating_spots must be 0–13')
    if set(cfg['pins']['hold']) & set(cfg['pins']['droppable']):
        raise ConfigError('A player cannot be pinned both ways')
    return cfg


def update_config(store, now, *, mode=None, pin_hold=None, pin_droppable=None, unpin=None, minutes_trend=None,
                  rotating_spots=None, free_moves=None, rest_risk=None, risk_budget=None, durability=None, march=None,
                  role_trajectory=None, min_gain=None, daily_cap=None, fa_realized=None, roster_realized=None,
                  observed=None, stream_worth=None, playoff_push=None, signal_off=None, signal_on=None):
    """Explicit owner change; journaled, never contacts ESPN."""
    saved = dict(store.get_preference(CONFIG_KEY, {}) or {})
    pins = {k: list((saved.get('pins') or {}).get(k, [])) for k in ('hold', 'droppable')}
    if risk_budget is not None:
        saved['risk_budget'] = risk_budget
    if mode is not None:
        saved['mode'] = mode
    if minutes_trend is not None:
        saved['minutes_trend'] = minutes_trend
    if rest_risk is not None:
        saved['rest_risk'] = rest_risk
    if durability is not None:
        saved['durability'] = durability
    if march is not None:
        saved['march'] = march
    if role_trajectory is not None:
        saved['role_trajectory'] = role_trajectory
    if fa_realized is not None:
        saved['fa_realized'] = fa_realized
    if roster_realized is not None:
        saved['roster_realized'] = roster_realized
    if observed is not None:
        saved['observed'] = observed
    if stream_worth is not None:
        saved['stream_worth'] = stream_worth
    if playoff_push is not None:
        saved['playoff_push'] = playoff_push
    if signal_off is not None or signal_on is not None:  # The learning loop's owner switch (signal_gate.py).
        off = [n for n in saved.get('signals_off') or [] if n != signal_on]
        saved['signals_off'] = off + ([signal_off] if signal_off and signal_off not in off else [])
    if free_moves is not None:
        saved['free_moves'] = free_moves
    if rotating_spots is not None:
        saved['rotating_spots'] = rotating_spots
    if min_gain is not None:
        saved['min_gain'] = min_gain
    if daily_cap is not None:
        saved['daily_cap'] = daily_cap
    for pid, side in ((pin_hold, 'hold'), (pin_droppable, 'droppable'), (unpin, None)):
        if pid is None:
            continue
        pins = {k: [v for v in values if v != pid] for k, values in pins.items()}
        if side:
            pins[side].append(pid)
    saved['pins'] = pins
    after = parse(saved)  # Validate before saving; an invalid change is never stored.
    try:
        before = config(store)
    except ConfigError:
        before = None
    store.set_preference(CONFIG_KEY, saved)
    accounts = store.db.execute('SELECT id FROM accounts').fetchall()
    if mode == 'off':
        for (account_id,) in accounts:
            cancel_plan(store, account_id)
    journal(store, accounts[0][0] if len(accounts) == 1 else None, 'config',
            {'before': before, 'after': after, 'actor': 'owner'}, now)
    return after


# -- owner denylist -------------------------------------------------------------
# Owner prefs, outside autopilot's config (and its readiness fingerprint): autopilot, add-path-v1.2
# and schedule-swap-v2.2 never add a denied player. An inclusive Pacific `until` lapses the entry.

DENY_KEY = 'autopilot_deny'


def _deny_entries(store):
    saved = store.get_preference(DENY_KEY, {}) or {}
    return [e for e in saved.get('entries', []) if isinstance(e, dict) and type(e.get('id')) is int]


def denylist(store, now, names=None):
    """Active entries, oldest first; names fill in from cards the caller already has."""
    today = now.astimezone(PT).date().isoformat()
    names = names or {}
    return [{'id': e['id'], 'name': names.get(e['id']) or e.get('name'), 'reason': e.get('reason'),
             'until': e.get('until'), 'source': 'owner', 'added_at': e.get('added_at')}
            for e in _deny_entries(store) if not e.get('until') or e['until'] >= today]


def denied_ids(store, now):
    return {e['id'] for e in denylist(store, now)}


# -- re-add block ---------------------------------------------------------------
# Owner, 2026-11-21 ("fix forward we need to do better on pick ups"): mistakes-v1 had our six re-adds of players
# we had dropped within 14 days netting +18.5 an add against +36.6 for clean adds (league +29.2 / +42.9), and five
# of the six came through manual swaps. No add selector proposes one of our drops from the last READD_DAYS days
# (any source: manual, autopilot, plan step, claim) unless he is actually good: then owner, same day, "I am okay
# re-adding a player if they're actually good. But I didn't like adding bums." A recent drop comes back only when his
# corrected value reaches the hold bar (the hold list would keep him). Missing value or bar blocks (fail closed).
READD_DAYS = 14


def readd_ok(value, bar):
    """A recent drop is worth re-adding only at or above the hold bar."""
    return isinstance(value, (int, float)) and isinstance(bar, (int, float)) and value >= bar


def recent_drops(store, now):
    """Ids our team dropped in the last READD_DAYS days, from saved league activity (sanity-v1's reader)."""
    from . import radar, sanity
    account = sanity.store_account(store.db)
    if not account:
        return set()
    ours = (store.get_preference(radar.key({'id': account[0], 'season': account[1]}), {}) or {}).get('our_team')
    return set(sanity.our_drops(store, {'our_team': ours}, now, READD_DAYS))


def set_deny(store, now, player_id, *, reason=None, until=None, deny=True):
    """Explicit owner change; journaled, never contacts ESPN. Lapsed entries are pruned on write."""
    if deny:
        if not reason or not reason.strip():
            raise ConfigError('--deny needs --reason')
        if until is not None:
            try:
                until = datetime.strptime(until, '%Y-%m-%d').date().isoformat()
            except ValueError:
                raise ConfigError('--until must be YYYY-MM-DD') from None
            if until < now.astimezone(PT).date().isoformat():
                raise ConfigError('--until is already past')
    before = denylist(store, now)
    kept = [{k: e.get(k) for k in ('id', 'name', 'reason', 'until', 'added_at')}
            for e in before if e['id'] != player_id]
    if deny:
        kept.append({'id': player_id, 'name': None, 'reason': reason.strip(), 'until': until,
                     'added_at': now.isoformat()})
    store.set_preference(DENY_KEY, {'entries': kept})
    accounts = store.db.execute('SELECT id FROM accounts').fetchall()
    after = denylist(store, now)
    journal(store, accounts[0][0] if len(accounts) == 1 else None, 'deny',
            {'before': before, 'after': after, 'actor': 'owner'}, now)
    return {'denylist': after, 'espn_write': False}


def kill_path():
    return data_dir() / KILL_FILE


def killed():
    return kill_path().exists()


@contextmanager
def run_lock():
    """One autopilot run at a time across processes; caps rely on it."""
    fd = os.open(data_dir() / 'autopilot.lock', os.O_CREAT | os.O_RDWR, 0o600)
    with os.fdopen(fd, 'r+') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(stream, fcntl.LOCK_UN)


# -- append-only journal and halt state --------------------------------------

def _db(store):
    """A store or a bare (possibly read-only) SQLite connection."""
    return getattr(store, 'db', store)


def journal(store, account_id, kind, payload, now):
    with store.db:
        store.db.execute('INSERT INTO autopilot_journal(account_id,kind,recorded_at,payload) VALUES(?,?,?,?)',
                         (account_id, kind, now.isoformat(), json.dumps(payload)))


# Audit blobs a run journals beside its decision (about 22 of a run row's 24 KB on 2026-11-13).
RUN_AUDIT_FIELDS = ('pundit', 'fraud_watch', 'minutes_trend')


def compact_run(store, account_id, record, now):
    """The run row to journal. At 48 runs a day (owner, 2026-11-13: "Agreed with all"), a `hold` or `skip`
    run that decides exactly what the previous run that Pacific day decided keeps every decision field and
    stores sha256 digests of its audit blobs instead of the blobs; the first run of a day and every changed
    decision stay full. Nothing reads these blobs back; readiness, caps and reviews read decision fields."""
    if record.get('status') not in {'hold', 'skip'} or record.get('would_halt'):
        return record
    row = _db(store).execute("SELECT recorded_at,payload FROM autopilot_journal WHERE account_id IS ? AND kind='run' "
                             "ORDER BY seq DESC LIMIT 1", (account_id,)).fetchone()
    if not row or pacific_date(row[0]) != pacific_date(now.isoformat()):
        return record

    def decision(run):
        step = run.get('step') or {}
        return (run.get('status'), run.get('mode'), run.get('config'), run.get('code'),
                ((step.get('add') or {}).get('id'), (step.get('drop') or {}).get('id')),
                [(g.get('name'), g.get('ok')) for g in run.get('guards') or []])

    if decision(json.loads(row[1])) != decision(record):
        return record
    digest = lambda value: hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()
    return {**record, **{k: {'compact': True, 'sha256': digest(record[k])} for k in RUN_AUDIT_FIELDS if k in record}}


def entries(store, account_id, kinds):
    marks = ','.join('?' * len(kinds))
    return [{'seq': seq, 'kind': kind, 'recorded_at': at, **json.loads(raw)} for seq, kind, at, raw in _db(store).execute(
        f'SELECT seq,kind,recorded_at,payload FROM autopilot_journal WHERE account_id IS ? AND kind IN ({marks}) ORDER BY seq',
        (account_id, *kinds))]


def halt_state(store, account_id):
    rows = entries(store, account_id, ('halt', 'resume'))
    halt = next((r for r in reversed(rows) if r['kind'] == 'halt'), None)
    resume = next((r for r in reversed(rows) if r['kind'] == 'resume'), None)
    halted = bool(halt and (not resume or halt['seq'] > resume['seq']))
    return {'halted': halted, 'reason': halt.get('reason') if halted else None,
            'source': halt.get('source') if halted else None,
            'since': halt['recorded_at'] if halted else None,
            'attempts': halt.get('attempts', []) if halted else [],
            'acknowledged_swap_seq': (resume or {}).get('acknowledged_swap_seq', 0)}


def halt(store, account_id, now, *, reason, source, attempts=(), notifier=None):
    journal(store, account_id, 'halt', {'reason': reason, 'source': source, 'attempts': list(attempts)}, now)
    from .watchdog import notify as watchdog_notify
    # Halts use the existing watchdog notification; the watchdog check repeats it.
    (notifier or watchdog_notify)({'name': 'autopilot', 'message': 'Autopilot halted: ' + reason, 'fix': HALT_FIX})


def swap_seq(store):
    return _db(store).execute('SELECT coalesce(max(seq),0) FROM swap_events').fetchone()[0]


def resume(store, account_id, now, *, actor, through_seq=None):
    """Owner clear, or a fresh read proving every unresolved attempt's outcome."""
    seq = swap_seq(store) if through_seq is None else through_seq
    journal(store, account_id, 'resume', {'actor': actor, 'acknowledged_swap_seq': seq}, now)
    return halt_state(store, account_id)


def unresolved_swaps(store, account_id, after_seq=0):
    attempts = {}
    for seq, raw in _db(store).execute('SELECT seq,payload FROM swap_events WHERE seq>? ORDER BY seq', (after_seq,)):
        event = json.loads(raw)
        if event.get('account_id') == account_id:
            attempts[event.get('attempt_id')] = {**event, 'seq': seq}
    return [{k: a.get(k) for k in ('attempt_id', 'seq', 'time', 'status', 'add', 'drop')}
            for a in attempts.values() if a.get('status') in UNRESOLVED]


def attempts_by_id(store, account_id, ids):
    """Latest journaled event for each attempt id, including recorded successes."""
    found = {}
    for seq, raw in store.db.execute('SELECT seq,payload FROM swap_events ORDER BY seq'):
        event = json.loads(raw)
        if event.get('account_id') == account_id and event.get('attempt_id') in ids:
            found[event['attempt_id']] = {**{k: event.get(k) for k in ('attempt_id', 'time', 'status', 'add', 'drop')},
                                          'seq': seq}
    return list(found.values())


def outcome_verified(attempts, roster_ids):
    return bool(attempts) and all(
        (not a.get('add') or a['add']['id'] in roster_ids) and (not a.get('drop') or a['drop']['id'] not in roster_ids)
        for a in attempts)


def pacific_date(stamp):
    return datetime.fromisoformat(stamp.replace('Z', '+00:00')).astimezone(PT).date().isoformat()


def acquired_today(store, account_id, day, roster_entries=()):
    """Players acquired on this Pacific date, by ESPN's acquisition time or any local journal.

    Manual and autopilot adds both count, so autopilot never undoes a same-day add.
    """
    ids = set()
    for entry in roster_entries:
        stamp = entry.get('acquisitionDate')
        if (type(stamp) in (int, float) and math.isfinite(stamp)
                and datetime.fromtimestamp(stamp / 1000, timezone.utc).astimezone(PT).date().isoformat() == day):
            ids.add(entry.get('playerId'))
    for (raw,) in store.db.execute('SELECT payload FROM swap_events'):
        event = json.loads(raw)
        if (event.get('account_id') == account_id and (event.get('add') or {}).get('id') is not None
                and event.get('time') and pacific_date(event['time']) == day):
            ids.add(event['add']['id'])
    ids |= {r['add']['id'] for r in entries(store, account_id, ('intent',)) if pacific_date(r['recorded_at']) == day}
    return ids


def approved_plan(store, account_id, now, *, matchup=None):
    """Expire approval and lapse missed dates without advancing later steps."""
    key = f'approved_plan:{account_id}'
    plan = store.get_preference(key)
    if not plan:
        return None
    if (killed() or config(store)['mode'] == 'off' or (matchup is not None and plan['matchup'] != matchup)
            or (plan.get('through') and pacific_date(now.isoformat()) > plan['through'])):
        store.set_preference(key, None)
        return None
    changed = False
    for step in plan['steps']:
        if step['status'] == 'pending' and step['date'] < pacific_date(now.isoformat()):
            step['status'] = 'skipped'
            changed = True
    if changed:
        store.set_preference(key, plan)
    return plan


def cancel_plan(store, account_id):
    if store.get_preference(f'approved_plan:{account_id}') is not None:
        store.set_preference(f'approved_plan:{account_id}', None)
    return {'approved_plan': None}


def plan_notice(store, account_id, plan, now, step, notifier):
    """Names only, once per Pacific day across all runs of this approval."""
    day = pacific_date(now.isoformat())
    if plan.get('paged_on') == day or store.get_preference(f'approved_plan:{account_id}') != plan:
        return
    expected = next((s for s in plan['steps'] if s['date'] == day and s['status'] == 'pending'), None)
    # A day with nothing approved and nothing proposed, or whose step already ran, is not a change.
    if any(s['date'] == day and s['status'] == 'done' for s in plan['steps']) or not (expected or step):
        return
    approved = f"{expected['add_name']} for {expected['drop_name']}" if expected else 'no pending step today'
    fresh = f"{step['add']['name']} for {step['drop']['name']}" if step else 'no eligible swap'
    notifier(f"Plan step changed: approved {approved}, today's plan says {fresh}. Check Courtside.")
    plan['paged_on'] = day
    store.set_preference(f'approved_plan:{account_id}', plan)


def matchup_history(store, account_id, season, matchup, day):
    """Live intents count even when their outcome is unknown; shadow is separate."""
    rows = entries(store, account_id, ('intent', 'run'))
    current = [r for r in rows if r.get('season') == season and r.get('matchup') == matchup]
    intents = [r for r in current if r['kind'] == 'intent']
    shadow = [r for r in current if r['kind'] == 'run' and r.get('status') == 'shadow_swap']
    return {'keep_cost_spent': sum((r.get('gain') or {}).get('keep_cost_step', 0) for r in intents),
            'shadow_keep_cost_spent': sum((r.get('gain') or {}).get('keep_cost_step', 0) for r in shadow),
            'live_dropped': {r['drop']['id'] for r in intents}, 'live_adds': {r['add']['id'] for r in intents},
            'shadow_dropped': {r['step']['drop']['id'] for r in shadow},
            'shadow_adds': {r['step']['add']['id'] for r in shadow},
            'live_today': sum(pacific_date(r['recorded_at']) == day for r in intents),
            'shadow_today': sum(pacific_date(r['recorded_at']) == day for r in shadow),
            'recent_dropped': recent_drops(store, datetime.fromisoformat(f'{day}T23:59:59').replace(tzinfo=PT)),
            'readd_bar': (latest_hold_list(store, account_id) or {}).get('bar')}


# -- hold list ----------------------------------------------------------------

def fa_bias(db, account_id, season, now, scoring):
    """Pre-shrink fantasy points per played game by which free-agent projections ran high.

    Pairs each ACTIVE free agent in a saved pregame pool snapshot with that scoring
    date's settled box score; the latest pregame capture wins for each game. DNPs
    are excluded because availability is modelled separately. Floored at zero.
    """
    from .breakouts import ET, score
    result = {'version': FA_BIAS_VERSION, 'status': 'thin', 'bias': 0.0, 'estimate': None, 'n': 0, 'dates': 0,
              'window_days': FA_BIAS_DAYS, 'min_games': FA_BIAS_MIN_GAMES, 'min_dates': FA_BIAS_MIN_DATES,
              'as_of': now.isoformat(),
              'source': 'free_agent_snapshots projection minus settled breakout_games points (played games)'}
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not scoring or not {'free_agent_snapshots', 'breakout_games'} <= tables:
        return result
    stamp = lambda value: datetime.fromisoformat(value.replace('Z', '+00:00'))
    start = now - timedelta(days=FA_BIAS_DAYS)
    games = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account_id, season)):
        try:
            game = json.loads(raw)
            tip, observed = stamp(game['tipoff']), stamp(game['observed_at'])
            stats = {int(k): v for k, v in game['stats'].items()}
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        if game.get('dnp') is not False or not start <= tip < now or not tip < observed <= now:
            continue
        if all(w['stat_id'] in stats for w in scoring):
            games.setdefault(pid, []).append((tip, game.get('event_id'), score(stats, scoring)))
    pairs = {}
    for captured, raw in db.execute('SELECT captured_at,payload FROM free_agent_snapshots '
                                    'WHERE account_id=? AND season=? ORDER BY captured_at', (account_id, season)):
        taken = stamp(captured)
        if taken >= now:
            continue
        snapshot = json.loads(raw)
        for row in snapshot.get('pool', []):
            mean = row.get('projection')
            if (row.get('status') != 'FREEAGENT' or row.get('injury') != 'ACTIVE'
                    or type(mean) not in (int, float) or not math.isfinite(mean) or mean <= 0):
                continue
            for tip, event, actual in games.get(row.get('id'), ()):
                if tip > taken and tip.astimezone(ET).date().isoformat() == snapshot.get('scoring_date'):
                    pairs[row['id'], event] = (mean, actual, snapshot['scoring_date'])
    if not pairs:
        return result
    estimate = sum(m - a for m, a, _ in pairs.values()) / len(pairs)
    result.update(n=len(pairs), dates=len({d for *_, d in pairs.values()}), estimate=round(estimate, 2))
    if result['n'] >= FA_BIAS_MIN_GAMES and result['dates'] >= FA_BIAS_MIN_DATES:
        result.update(status='ok', bias=round(max(0.0, estimate), 2))
    return result


def fa_realized(db, account_id, season, now, scoring, *, enabled, observed='off'):
    """fa-realized-v1 / roster-realized-v1 input: each player's settled FPTS over played games this season,
    known at `now` (forecast_model.realized_games). Off or unreadable inputs return no players, so
    apply_realized changes nothing. observed, the config value ('on' observed-v1.1, 'v1', 'off'): also each
    player's last OBSERVED_GAMES played games within OBSERVED_DAYS, as (FPTS sum, games)."""
    from .forecast_model import realized_games
    if observed not in OBSERVED_CHOICES:
        raise ConfigError('observed must be on, v1 or off')
    result = {'version': FA_REALIZED_VERSION, 'status': 'off', 'k': FA_REALIZED_K, 'players': {}, 'recent': {},
              'observed': {'on': COLD_VERSION, 'v1': OBSERVED_VERSION}.get(observed, 'off')}
    observed = observed != 'off'
    if not enabled:
        return result
    players = realized_games(db, account_id, season, now, scoring)
    recent = {}
    if observed:
        from .market_heat import settled_games
        games = settled_games(db, {'id': account_id, 'season': season}, now - timedelta(days=OBSERVED_DAYS), now, now,
                              scoring)
        recent = {int(pid): (sum(p for _, p in last), len(last))
                  for pid, rows in games.items() if (last := sorted(rows)[-OBSERVED_GAMES:])}
    return {**result, 'status': 'on' if players else 'unavailable', 'players': players, 'recent': recent}


def stream_health(db, account, now, schedule_days, scoring, cards):
    """stream-worth-v1 health, {card id: row}: his team's games on dates in the last OBSERVED_DAYS before today
    (Pacific; the cached schedule), the ones he played (settled box lines with minutes) and whether he played the
    latest. No team games or no schedule is not ok (fail closed). `since` is stream-worth-v1.2's reading of the
    same games, skipping the ones `snapshot_status` explains (another team, or OUT while he no longer is)."""
    from .market_heat import settled_games
    today = now.astimezone(PT).date()
    start = today - timedelta(days=OBSERVED_DAYS)
    dates = [d for d in sorted(schedule_days or {}) if start.isoformat() <= d < today.isoformat()]
    games = settled_games(db, account, datetime(start.year, start.month, start.day, tzinfo=PT), now, now, scoring)
    status = snapshot_status(db, account, start.isoformat(), today.isoformat())
    rows = {}
    for card in cards:
        team_dates = [d for d in dates if card.get('team') in (schedule_days.get(d) or ())]
        played = {tip.astimezone(PT).date().isoformat() for tip, _ in games.get(card['id'], ())}
        got = sum(d in played for d in team_dates)
        last = bool(team_dates) and team_dates[-1] in played
        rows[card['id']] = {'version': STREAM_VERSION, 'team_games': len(team_dates), 'played': got,
                            'played_last': last,
                            'ok': bool(team_dates) and got / len(team_dates) >= STREAM_PLAYED_SHARE and last,
                            'since': since_health(card, team_dates, played, status)}
    return rows


def snapshot_status(db, account, start, end):
    """{scoring date: {player id: [(NBA team, ESPN injury)]}} from the first and last saved free-agent snapshot of
    each scoring date in [start, end). A player missing from both (rostered, or outside the saved pool) has no row
    that date, so stream-worth-v1.2 counts his game as v1.1 does."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='free_agent_snapshots'").fetchone():
        return {}
    picks = db.execute(
        'SELECT scoring_date, MIN(captured_at), MAX(captured_at) FROM free_agent_snapshots WHERE account_id=? AND'
        ' season=? AND scoring_date>=? AND scoring_date<? GROUP BY scoring_date',
        (account['id'], account['season'], start, end)).fetchall()
    out = {}
    for day, first, last in picks:
        seen = out.setdefault(day, {})
        for at in {first, last}:
            row = db.execute('SELECT payload FROM free_agent_snapshots WHERE account_id=? AND season=? AND captured_at=?',
                             (account['id'], account['season'], at)).fetchone()
            try:
                pool = json.loads(row[0]).get('pool') or []
            except (TypeError, ValueError, AttributeError):
                continue
            for c in pool:
                if isinstance(c, dict) and type(c.get('id')) is int:
                    seen.setdefault(c['id'], []).append((c.get('team'), c.get('injury')))
    return out


def since_reason(since):
    """stream_healthy's reason under stream-worth-v1.2."""
    skipped = (f"{since.get('skipped_team', 0)} games before his team and {since.get('skipped_out', 0)} while OUT "
               'skipped; ')
    if since.get('team_games'):
        return (skipped + f"played {since.get('played')} of {since['team_games']} counted team games in "
                f"{OBSERVED_DAYS} days (need {STREAM_PLAYED_SHARE:.0%}) and "
                f"{'played' if since.get('played_last') else 'missed'} the latest")
    if since.get('ok'):
        return skipped + 'no counted game against him'
    return f'No team games in {OBSERVED_DAYS} days (no NBA team or no schedule)'


def since_health(card, team_dates, played, status):
    """stream-worth-v1.2: v1.1's rule on his team's games less the ones a snapshot explains. A game is skipped
    when that date's snapshot listed him on another NBA team or none (he joined since), or OUT/SUSPENSION while his
    current card is not (he is back). With every game skipped there is nothing against him: ok. No team games at
    all (no NBA team, no schedule) still fails closed."""
    back = card.get('injury') is not None and card.get('injury') not in EXPLAINED_OUT
    joined = injured = 0
    counted = []
    for d in team_dates:
        seen = (status.get(d) or {}).get(card['id']) or ()
        if any(team != card.get('team') for team, _ in seen):
            joined += 1
        elif back and any(injury in EXPLAINED_OUT for _, injury in seen):
            injured += 1
        else:
            counted.append(d)
    got = sum(d in played for d in counted)
    last = not counted or counted[-1] in played
    return {'version': STREAM_SINCE_VERSION, 'team_games': len(counted), 'played': got, 'played_last': last,
            'skipped_team': joined, 'skipped_out': injured,
            'ok': bool(team_dates) and (not counted or (got / len(counted) >= STREAM_PLAYED_SHARE and last))}


def correct_pool(pool, bias):
    """Subtract the applied bias from every free-agent projection, before any shrink."""
    applied = bias['bias'] if bias['status'] == 'ok' else 0.0
    return [{**p, 'projection_raw': p.get('projection'), 'projection': max(0.0, p['projection'] - applied)}
            if type(p.get('projection')) in (int, float) and math.isfinite(p['projection']) else dict(p)
            for p in pool]


def cold_value(season, recent):
    """observed-v1.1's cold-slump value per played game, or None outside cold-slump-v1's tested domain. Both are
    (FPTS sum, games); the recent games are the latest of the season's, so trailing = season minus recent."""
    trailing_games = season[1] - recent[1]
    if season[1] < COLD_GAMES or trailing_games < COLD_TRAILING:
        return None
    trailing, now = (season[0] - recent[0]) / trailing_games, recent[0] / recent[1]
    if trailing < COLD_FLOOR or now > COLD_SHARE * trailing:
        return None
    return trailing - COLD_PERSIST * (trailing - now)


def apply_realized(cards, realized, shrink, ids=None):
    """fa-realized-v1 and roster-realized-v1: after the bias and minutes trend, shrink each value toward the
    player's realized FPTS per played game, (sum + 10 x V x shrink) / (n + 10), taken in the post-shrink
    space the tests scored (forecast_model.realized_mean). `ids` limits it to some cards (None = all);
    `realized` None or off leaves every card exactly as it was."""
    from .forecast_model import realized_mean
    played = (realized or {}).get('players') or {}
    recent = (realized or {}).get('recent') or {}
    scale = shrink if isinstance(shrink, (int, float)) and shrink > 0 else 1.0
    adjusted = []
    for card in cards:
        mean = card.get('projection')
        games = played.get(card.get('id'))
        if (not games or (ids is not None and card.get('id') not in ids)
                or not (type(mean) in (int, float) and math.isfinite(mean))):
            adjusted.append(card)
            continue
        base = {**card, 'projection_pre_realized': mean, 'realized_games': games[1],
                'realized_ppg': round(games[0] / games[1], 2)}
        last = recent.get(card.get('id'))
        if last and last[1] >= OBSERVED_MIN:
            # observed-v1: halfway between recent and season per played game, in post-shrink space (no ESPN term).
            observed, basis = (last[0] / last[1] + games[0] / games[1]) / 2, OBSERVED_VERSION
            cold = cold_value(games, last) if realized.get('observed') == COLD_VERSION else None
            if cold is not None:
                observed, basis = cold, COLD_VERSION
            adjusted.append({**base, 'observed_ppg': round(last[0] / last[1], 2), 'observed_games': last[1],
                             'value_basis': basis, 'projection': max(0.0, observed) / scale})
            continue
        adjusted.append({**base, 'projection': realized_mean(mean, games, scale=shrink,
                                                             k=realized.get('k', FA_REALIZED_K))})
    return adjusted


def realized_scope(cfg, pickups):
    """Which cards take the realized shrink under the two owner switches: (free agents?, roster ids or None
    for all). With roster-realized off, recent pickups keep the free-agent scale (owner 2026-11-09)."""
    free = cfg['fa_realized'] == 'on'
    roster = None if cfg['roster_realized'] == 'on' else (set(pickups) if free else set())
    return free, roster


def recent_pickups(roster_entries, now):
    """Our players added from free agency or waivers (ESPN type ADD) within the last FA_BIAS_DAYS."""
    start = now - timedelta(days=FA_BIAS_DAYS)
    ids = set()
    for entry in roster_entries:
        stamp = entry.get('acquisitionDate')
        if (entry.get('acquisitionType') == 'ADD' and type(stamp) in (int, float) and math.isfinite(stamp)
                and start <= datetime.fromtimestamp(stamp / 1000, timezone.utc) <= now):
            ids.add(entry.get('playerId'))
    return ids


def correct_pickups(roster, bias, ids):
    """A recent pickup keeps the free-agent correction (owner 2026-11-09).

    The bias is the error of ESPN's projection for wire players, and adding a player does not fix
    his projection: without this, Zach Edey read 20.0/g on the wire and 23.5/g an hour after we
    added him, beating a free agent who was better on one scale. FA_BIAS_DAYS matches the bias's own
    trailing window. Drafted and traded-for players are unchanged."""
    corrected = {p['id']: p for p in correct_pool([p for p in roster if p['id'] in ids], bias)}
    return [corrected.get(p['id'], p) for p in roster]


def _our_entries(payload, roster):
    """Roster entries for our cards from the league payload (guarded_consider gets no entries)."""
    ids = {p['id'] for p in roster}
    return [e for team in (payload or {}).get('teams', []) for e in (team.get('roster') or {}).get('entries', [])
            if e.get('playerId') in ids]


def minutes_read(db, account_id, season, now, players, *, enabled):
    """minutes-trend-v1.1: minutes-trend-v1's predicted minutes as a factor on autopilot's own
    projections (owner-promoted 2026-11-05, docs/autopilot.md#minutes-trend).

    The learning loop (owner 2026-11-22, "Auto, with a tripwire"; signal_gate.py): while pundit-minutes is
    enabled, each player's frozen pundit minutes shift (capped at pundit_minutes.CORE_CAP) is added to the
    predicted minutes; while news-limit is enabled, a reported minutes restriction caps them. Both before the factor.

    players: {id: (ESPN season projection average, ESPN projected minutes)}. The tripwire
    demotes it (factor 1 everywhere) when the shadow's frozen rows over the trailing
    MINUTES_TRIP_DAYS show a positive paired error gap against the baseline. Any read
    failure also means factor 1: the baseline is the fallback, never a block.
    """
    from . import minutes_trend
    result = {'version': MINUTES_VERSION, 'model': minutes_trend.VERSION, 'status': 'off', 'reason': None,
              'tripwire': None, 'fit': None, 'players': {}}
    if not enabled:
        return {**result, 'reason': 'owner switch off'}
    try:
        lines = minutes_trend.box_lines(db, account_id, season)
        cutoff = minutes_trend.et_day(now - timedelta(days=MINUTES_TRIP_DAYS))
        rows = [r for r in minutes_trend.frozen_rows(db, account_id, season, lines)[0]
                if cutoff <= r['day'] and minutes_trend.utc(r['tipoff']) < now]
        gap = minutes_trend.paired_gap(rows, 'mean_if_play', 'baseline_if_play')
        result['tripwire'] = {'days': MINUTES_TRIP_DAYS, 'min_rows': MINUTES_TRIP_ROWS, 'rows': len(rows),
                              'gap_mean': gap['mean'], 'gap_high': gap['high']}
        if len(rows) >= MINUTES_TRIP_ROWS and gap['mean'] is not None and gap['mean'] > 0:
            return {**result, 'status': 'demoted',
                    'reason': f"trailing {MINUTES_TRIP_DAYS}-day gap {gap['mean']:+.2f} FPTS/game on {len(rows)} rows"}
        fitted = minutes_trend.fit(minutes_trend.panel(db, account_id, season, lines), now)
        context = minutes_trend.team_context(db, account_id, season, lines)
        from . import news_signals, pundit_minutes
        try:  # SQL reads only, each empty unless its gate promoted it; a failed read is no change, never a block.
            shifts = pundit_minutes.core_shifts(db, now)
        except Exception:
            shifts = {}
        try:
            caps = news_signals.limits(db, now)
        except Exception:
            caps = {}
        result['signals'] = {'pundit_minutes': len(shifts), 'news_limit': len(caps)}
        factors = {}
        for pid, base in players.items():
            if base is None:
                continue
            f = minutes_trend.player_features(lines, pid, now, now, context)
            minutes, basis = minutes_trend.predicted_minutes(fitted, f, base[1])
            if pid in shifts:
                minutes = max(0.0, min(48.0, minutes + shifts[pid]))
            if pid in caps:
                minutes = min(minutes, float(caps[pid]))
            # Pre-absence minutes are not evidence of a current role: a returner cannot get a boost.
            factor = min(minutes / base[1], 1.0) if f['returning'] else minutes / base[1]
            factors[pid] = {'factor': round(factor, 4), 'minutes_pred': round(minutes, 2),
                            'pundit_shift': shifts.get(pid), 'news_limit': caps.get(pid),
                            'games_missed': f['games_missed'], 'returning': f['returning'],
                            'projected_minutes': base[1], 'recent_minutes': f['recent_minutes'], 'basis': basis}
        # Borrowed-role control (owner 2026-11-07/08, docs/playbook.md): minutes borrowed from a teammate
        # back soon are not a lasting rise, so apply_minutes caps those players' factor at 1, ours included.
        # A borrow whose teammates may stay out LASTING more days keeps its factor: that is the streaming
        # edge (a rival's adds), not a streak.
        fraud = fraud_read(db, now)
        borrowed = [pid for pid in factors if 'borrowed_role' in (fraud['players'].get(pid) or {}).get('flags', ())]
        evidence = borrowed_evidence(db, borrowed, now) if borrowed else {}
        signals = absence_signals(db, now) if evidence else {}
        today = now.astimezone(PT).date().isoformat()
        for pid, row in factors.items():
            row['borrowed_role'] = pid in borrowed
            lasts = lasting(today, evidence[pid], signals, PROMOTED) if pid in evidence else None
            row['lasting_borrow'] = lasts[0] if lasts else None
    except Exception as error:  # A shadow-derived input must never block the run.
        return {**result, 'status': 'unavailable', 'reason': 'read failed: ' + type(error).__name__}
    return {**result, 'status': 'ok', 'fit': fitted, 'players': factors}


def borrowed_evidence(db, player_ids, now):
    """Fraud watch's newest daily borrowed-role evidence at or before now, by SQL: {player_id: evidence}.
    Missing tables or rows mean no evidence, so the borrow is short and stays capped."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='fraud_watch_freezes'").fetchone():
        return {}
    out = {}
    for pid in player_ids:
        row = db.execute('SELECT payload FROM fraud_watch_freezes WHERE player_id=? AND computed_at<=? '
                         'ORDER BY day DESC LIMIT 1', (pid, now.isoformat())).fetchone()
        flag = (json.loads(row[0]).get('flags') or {}).get('borrowed_role') if row else None
        if isinstance(flag, dict):
            out[pid] = flag.get('evidence') or {}
    return out


# Lasting borrows (owner 2026-11-08, docs/playbook.md): playbook's flier rule, kept here because autopilot's
# import closure may not grow; playbook imports it from this module.
LASTING = 14                      # Days: a role borrowed from a teammate out at least this long is a mechanism, not a streak.
ROLLED = 2                        # Return-date pushes later: the team does not know, or is not saying.
_NUMBERS = {'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5, 'six': 6, 'seven': 7, 'eight': 8, 'nine': 9, 'ten': 10}
_UNIT = {'day': 1, 'week': 7, 'month': 30}
_REEVAL = re.compile(r're-?evaluat\w*(?: by [\w ]+?)? (?:in|after) (?:about |another |at least )?'
                     r'(\d+|one|two|three|four|five|six|seven|eight|nine|ten)(?:-to-\w+| to \w+)? (day|week|month)s?', re.I)


# Two triggers from five seasons of official NBA injury reports (2021-22..2025-26, docs/playbook.md): of
# players already out 3 games, 72% with surgery, 60% with a fracture and 69% with a tear missed 7+ more, against
# 33% for a strain and 28% for a sprain. Display only until the owner promotes them: autopilot passes PROMOTED.
LONG_DETAILS = {'Surgery', 'Fracture', 'Tear', 'Rupture'}
_N = r'(\d+|one|two|three|four|five|six|seven|eight|nine|ten)(?:-to-\w+| to \w+|-\d+)?[- ](week|month)s?\b'
_TIMELINE = (re.compile(r'\b(?:out|sidelined|miss|timetable|timeline|recovery)\b[^.]{0,40}?\b' + _N + '(?! ago)', re.I),
             re.compile(r'\b' + _N + r'[^.]{0,20}?\b(?:timetable|timeline|recovery|absence)', re.I))
_SEASON = re.compile(r'(?:out for|miss) the (?:rest of the |remainder of the )?(?:regular )?season', re.I)
TRIGGERS = ('official date', 'date rolled', 're-evaluation', 'severity', 'timeline')
PROMOTED = frozenset(TRIGGERS[:3])


def timeline_days(comment):
    """'expected to miss four-to-six weeks' or 'a four-week timetable' -> 28 (a range counts its low end);
    out for the season -> 180."""
    if _SEASON.search(comment or ''):
        return 180
    m = next((m for m in (p.search(comment or '') for p in _TIMELINE) if m), None)
    if not m:
        return None
    n = int(m.group(1)) if m.group(1).isdigit() else _NUMBERS[m.group(1).lower()]
    return n * _UNIT[m.group(2).lower()]


def reevaluation_days(comment):
    """'re-evaluated in two weeks' -> 14; a range counts its low end; no match -> None."""
    m = _REEVAL.search(comment or '')
    if not m:
        return None
    n = int(m.group(1)) if m.group(1).isdigit() else _NUMBERS[m.group(1).lower()]
    return n * _UNIT[m.group(2).lower()]


def absence_signals(db, now):
    """Per absent player, from the saved injury feed at or before now: how many times his return date was
    pushed later while OUT, and the date his re-evaluation window ends, counted from the report date of ESPN's
    latest comment (raw archived body): 'two weeks' written on Oct 25 ends Nov 8, not two weeks from today."""
    from espn.injuries import athlete_id
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='injury_feed_snapshots'").fetchone():
        return {}
    rolls, last = {}, {}
    for raw, in db.execute('SELECT payload FROM injury_feed_snapshots WHERE observed_at<=? ORDER BY observed_at',
                           (now.isoformat(),)):
        for pid, r in json.loads(raw).get('players', {}).items():
            pid, back = int(pid), r.get('return_date')
            if r.get('status') != 'Out' or not back:
                last.pop(pid, None)
                continue
            if pid in last and back > last[pid]:
                rolls[pid] = rolls.get(pid, 0) + 1
            last[pid] = back
    out = {pid: {'rolled': rolls.get(pid, 0), 'reevaluation_by': None, 'detail': None, 'timeline_by': None}
           for pid in last}
    row = db.execute('SELECT raw FROM injury_feed_snapshots WHERE observed_at<=? ORDER BY observed_at DESC LIMIT 1',
                     (now.isoformat(),)).fetchone()
    if row:
        for team in json.loads(zlib.decompress(row[0])).get('injuries') or []:
            for i in team.get('injuries') or []:
                pid = athlete_id(i.get('athlete'))
                if pid not in out:
                    continue
                out[pid]['detail'] = (i.get('details') or {}).get('detail')
                comment = f"{i.get('shortComment') or ''} {i.get('longComment') or ''}"
                said = (datetime.fromisoformat(i['date'].replace('Z', '+00:00')).astimezone(PT).date()
                        if i.get('date') else None)
                for key, days in (('reevaluation_by', reevaluation_days(comment)), ('timeline_by', timeline_days(comment))):
                    if said and days is not None:
                        out[pid][key] = (said + timedelta(days=days)).isoformat()
    return out


def lasting(day, evidence, signals=None, allowed=TRIGGERS):
    """A borrowed role lasts when the teammates it is borrowed from played at least the minutes gained and each is
    possibly out LASTING more days: on ESPN's return date, on a date pushed later ROLLED times (the first date is a
    placeholder), on a re-evaluation window in ESPN's comment, on a long-tier injury detail (severity) or on a
    timeline stated in ESPN's comment. Only `allowed` triggers count. Returns (reason, triggers) or None."""
    signals = signals or {}
    ahead = lambda by: by and (datetime.fromisoformat(by[:10]).date() - datetime.fromisoformat(day).date()).days >= LASTING
    long, triggers = [], set()
    for t in evidence.get('teammates') or []:
        why = set()
        sig = signals.get(t.get('id')) or {}
        if ahead(t.get('return_date')):
            why.add('official date')
        if sig.get('rolled', 0) >= ROLLED:
            why.add('date rolled')
        if ahead(sig.get('reevaluation_by')):
            why.add('re-evaluation')
        if sig.get('detail') in LONG_DETAILS:
            why.add('severity')
        if ahead(sig.get('timeline_by')):
            why.add('timeline')
        why &= set(allowed)
        if why:
            long.append(t)
            triggers |= why
    covered = sum(t.get('minutes_when_playing') or 0 for t in long)
    if not long or covered < (evidence.get('gain') or float('inf')):
        return None
    return (f"+{evidence['gain']} min while {', '.join(t['name'] for t in long[:2])} out ({', '.join(sorted(triggers))})",
            sorted(triggers))


def apply_minutes(cards, minutes):
    """Scale each projection by its minutes factor, after correct_pool and before apply_pundit,
    matching how minutes-trend-v1 was scored (FA bias off first, then minutes, then shrink).
    A short borrowed role's minutes never raise a value, free agent or ours (owner 2026-11-08: the same
    rule on both sides keeps a comparison against a borrowed-role incumbent fair); a lasting borrow keeps
    its factor."""
    players = minutes.get('players') or {} if minutes.get('status') == 'ok' else {}
    adjusted = []
    for card in cards:
        row = players.get(card['id']) or {}
        factor = row.get('factor', 1.0)
        if row.get('borrowed_role') and not row.get('lasting_borrow'):
            factor = min(factor, 1.0)
        mean = card.get('projection')
        valued = type(mean) in (int, float) and math.isfinite(mean)
        adjusted.append({**card, 'projection_pre_minutes': mean, 'minutes_factor': factor if valued else 1.0,
                         'projection': max(0.0, mean * factor) if valued and factor != 1.0 else mean})
    return adjusted


def minutes_journal(minutes):
    return {k: minutes.get(k) for k in ('version', 'model', 'status', 'reason', 'tripwire', 'signals')}


def pundit_injuries(cards):
    """ESPN status from this run's fresh reads; the run's as-of injury feed listing Out also counts as OUT."""
    return {c['id']: 'OUT' if (c.get('injury_report') or {}).get('status') == 'Out' else c.get('injury')
            for c in cards}


def pundit_read(store, player_ids, now, *, injuries):
    """pundit-evidence-v1 for these players. Missing tables or a failed read mean no pundit
    evidence (status unavailable); the run continues, because pundit holds only add protection."""
    from . import pundits
    result = {'version': pundits.EVIDENCE_VERSION, 'status': 'unavailable', 'as_of': now.isoformat(),
              'reason': None, 'players': {}}
    try:
        if not pundits.has_tables(_db(store), ('pundit_takes', 'pundit_take_scores')):
            return {**result, 'reason': 'pundit tables missing'}
        evidence = pundits.pundit_evidence(store, player_ids, as_of=now, injuries=injuries)
    except Exception as error:
        return {**result, 'reason': 'read failed: ' + type(error).__name__}
    return {**result, 'status': 'ok', 'params': evidence['params'],
            'players': {int(pid): row for pid, row in evidence['players'].items()}}


def apply_pundit(cards, evidence):
    """The one place pundit evidence enters a value: an additive FPTS/game term on the
    projection, after correct_pool and before the shared shrink. Hold-list values, the
    planner's candidate and incumbent means and step scoring all read this projection."""
    players = evidence.get('players') or {}
    adjusted = []
    for card in cards:
        nudge = (players.get(card['id']) or {}).get('adjustment') or 0.0
        mean = card.get('projection')
        valued = type(mean) in (int, float) and math.isfinite(mean)
        adjusted.append({**card, 'projection_pre_pundit': mean, 'pundit_adjustment': nudge if valued else 0.0,
                         'projection': max(0.0, mean + nudge) if valued and nudge else mean})
    return adjusted


def pundit_holds(evidence):
    """Rostered or not: id -> the take behind a current pundit hold. injury_override voids it."""
    from .pundits import HOLD_STANCES, creator_label
    holds = {}
    for pid, row in (evidence.get('players') or {}).items():
        if not row.get('hold_until') or row.get('injury_override'):
            continue
        take = max((t for t in row['takes'] if t['stance'] in HOLD_STANCES), key=lambda t: t['published_at'])
        holds[pid] = {'hold_until': row['hold_until'],
                      'reason': f"pundit: {creator_label(take)} {take['stance']} {pacific_date(take['published_at'])}"}
    return holds


def pundit_digest(evidence, player_ids):
    """What the final gate compares for the add and the drop: evidence version and availability,
    and each player's full row (take keys, stances, labels, components, adjustment, hold_until,
    sell_flag, override). Rows are per player, so a narrower read yields the same rows."""
    rows = {str(pid): (evidence.get('players') or {}).get(pid) for pid in sorted(player_ids)}
    content = {k: evidence.get(k) for k in ('version', 'status', 'reason')} | {'players': rows}
    return hashlib.sha256(json.dumps(content, sort_keys=True, default=str).encode()).hexdigest()


def pundit_journal(evidence, cards, injuries):
    """Per-player pundit inputs for the run journal, so outcomes can be audited later."""
    names = {c['id']: c.get('name') for c in cards}
    players = {}
    for pid, row in (evidence.get('players') or {}).items():
        published = {t['take_key']: t.get('published_at') for t in row.get('takes', [])}
        players[str(pid)] = {'name': names.get(pid), 'injury': injuries.get(pid), 'adjustment': row.get('adjustment'),
                             'hold_until': row.get('hold_until'), 'sell_flag': row.get('sell_flag'),
                             'injury_override': row.get('injury_override'),
                             'takes': [{**c, 'published_at': published.get(c['take_key'])}
                                       for c in row.get('components', [])]}
    return {**{k: evidence.get(k) for k in ('version', 'status', 'as_of', 'reason')}, 'players': players}


def fraud_read(db, now):
    """fraud-watch-v1's newest saved run at or before now: {player_id: fragility and flag names}.

    Read from its table, never by importing the scorer. Missing, stale or unreadable means no
    fraud evidence (status unavailable) and the run continues: it only ever adds protection."""
    result = {'version': FRAUD_VERSION, 'status': 'unavailable', 'as_of': None, 'reason': None, 'players': {},
              'block': FRAUD_BLOCK, 'k': FRAUD_K}
    try:
        if 'fraud_watch_runs' not in {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}:
            return {**result, 'reason': 'fraud-watch table missing'}
        row = db.execute('SELECT computed_at,payload FROM fraud_watch_runs WHERE computed_at<=? '
                         'ORDER BY seq DESC LIMIT 1', (now.isoformat(),)).fetchone()
        if not row:
            return {**result, 'reason': 'no fraud-watch run yet'}
        computed, payload = datetime.fromisoformat(row[0]), json.loads(row[1])
        if payload.get('version') != FRAUD_VERSION:
            return {**result, 'as_of': row[0], 'reason': f"version {payload.get('version')}"}
        if computed < now - timedelta(hours=FRAUD_FRESH_HOURS):
            return {**result, 'as_of': row[0], 'reason': f'stale: older than {FRAUD_FRESH_HOURS} hours'}
        players = {int(pid): {'fragility': float(r['fragility']), 'flags': list(r['flags'])}
                   for pid, r in payload['players'].items()}
    except Exception as error:
        return {**result, 'reason': 'read failed: ' + type(error).__name__}
    return {**result, 'status': 'ok', 'as_of': row[0], 'players': players}


def rest_read(db, account_id, season, now, *, enabled=True):
    """Saved per-date probabilities only; never import the research model into decisions."""
    result = {'status': 'unavailable', 'as_of': None, 'age_hours': None, 'factors': {}}
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='rest_risk_runs'").fetchone():
        return {**result, 'status': 'unavailable' if enabled else 'off'}
    row = db.execute('SELECT computed_at,payload FROM rest_risk_runs ORDER BY seq DESC LIMIT 1').fetchone()
    if not row:
        return {**result, 'status': 'unavailable' if enabled else 'off'}
    try:
        age = (now - datetime.fromisoformat(row[0].replace('Z', '+00:00'))).total_seconds()/3600
        payload = json.loads(row[1])
        result.update(as_of=row[0], age_hours=round(age, 2))
        if not enabled:
            return {**result, 'status': 'off'}
        if not 0 <= age <= 36:
            return {**result, 'status': 'stale'}
        if (payload.get('account_id'), payload.get('season')) != (account_id, season):
            return result
        factors = {}
        for r in payload['players']:
            probability = r.get('p_sit')
            if r.get('night') not in ('first', 'second') or type(probability) not in (int, float):
                continue
            if not math.isfinite(probability) or not 0 <= probability < 1:
                continue
            date.fromisoformat(r['date'])
            factors.setdefault(str(r['id']), {})[r['date']] = 1 - probability
        return {**result, 'status': 'ok', 'factors': factors}
    except (ValueError, TypeError, KeyError):
        return result


def apply_rest(cards, rest):
    """Day prices only. Per-game projections and all hold inputs stay unchanged."""
    return [{**{k: v for k, v in card.items() if k != 'rest_factor'},
             **({'rest_factor': rest['factors'][str(card['id'])]}
                if str(card['id']) in rest['factors'] else {})} for card in cards]


def apply_fraud(pool, fraud):
    """Free agents only, after apply_pundit and before the shared shrink: projection (and the
    pre-pundit projection without_pundit reads) times 1 - FRAUD_K * fragility. Rostered players
    are never discounted, so a drop is never made more likely; a lower free-agent value only
    lowers the replacement bar (more holds) and an add's gain. fraud_blocked marks adds the
    planner never sees (planner_inputs) and the fraud_watch guard refuses."""
    players = fraud.get('players') or {} if fraud.get('status') == 'ok' else {}
    adjusted = []
    for card in pool:
        row = players.get(card['id'])
        mean = card.get('projection')
        if not row or not row['fragility'] > 0 or type(mean) not in (int, float) or not math.isfinite(mean):
            adjusted.append({**card, 'fragility': row['fragility'] if row else 0.0, 'fraud_factor': 1.0,
                             'fraud_blocked': bool(row) and row['fragility'] >= FRAUD_BLOCK})
            continue
        factor = round(max(0.0, 1 - FRAUD_K * row['fragility']), 4)
        plain = card.get('projection_pre_pundit', mean)
        adjusted.append({**card, 'fragility': row['fragility'], 'fraud_flags': row['flags'], 'fraud_factor': factor,
                         'fraud_blocked': row['fragility'] >= FRAUD_BLOCK, 'projection': max(0.0, mean * factor),
                         **({'projection_pre_pundit': max(0.0, plain * factor)}
                            if type(plain) in (int, float) and math.isfinite(plain) else {})})
    return adjusted


def fraud_blocks(card):
    """The one fraud-watch add rule (FRAUD_BLOCK) every add selector shares: apply_fraud's flag, or a
    fragility at or above the bar on a card that never went through apply_fraud. Missing evidence never blocks."""
    fragility = (card or {}).get('fragility')
    return bool((card or {}).get('fraud_blocked')) or (type(fragility) in (int, float) and fragility >= FRAUD_BLOCK)


def fraud_skipped(cards, limit=5):
    """Blocked free agents a plan skipped, best projection first, each with its reason. Display only."""
    blocked = sorted((c for c in cards if fraud_blocks(c)),
                     key=lambda c: (-(c['projection'] if type(c.get('projection')) in (int, float) else 0.0), c['id']))
    return [{'id': c['id'], 'name': c.get('name'), 'fragility': c.get('fragility'), 'flags': c.get('fraud_flags') or [],
             'reason': f"fraud watch {c.get('fragility', 0):.2f} ≥ {FRAUD_BLOCK}"
                       + (f" ({', '.join(c.get('fraud_flags') or [])})" if c.get('fraud_flags') else '')}
            for c in blocked[:limit]]


# role-price-v1 (owner, 2026-11-15: "our plan should evaluate new players better even with just 7 games because
# we want to know their growing or shrinking role better or trajectory"). The week planner reads role-v1 and
# role-v1.1's saved daily freeze (role_runs) by SQL, never role.py. Owner-promoted early; `--role-trajectory off`
# is the rollback and reproduces prior plans exactly.
ROLE_VERSION = 'role-price-v1'
ROLE_FRESH_HOURS = 36
ROLE_FLOOR = 0.5  # A borrowed role never prices below half its current value after the teammate returns.
# A plan step must win at the planner's own 80% pool sensitivity (add_path pool_x08): free agents' values are
# the uncertain side of a stream, so the week path is chosen with them at 80% and reported at 100%.
STREAM_MARGIN = 0.8


def role_read(db, now, *, enabled=True):
    """The newest role_runs freeze at or before now, under 36 hours old: {player_id: frozen row}."""
    result = {'version': ROLE_VERSION, 'status': 'off', 'as_of': None, 'reason': None, 'players': {}}
    if not enabled:
        return result
    if 'role_runs' not in {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}:
        return {**result, 'status': 'unavailable', 'reason': 'role table missing'}
    row = db.execute('SELECT captured_at,payload FROM role_runs WHERE captured_at<=? ORDER BY captured_at DESC LIMIT 1',
                     (now.isoformat(),)).fetchone()
    if not row:
        return {**result, 'status': 'unavailable', 'reason': 'no role freeze yet'}
    if datetime.fromisoformat(row[0]) < now - timedelta(hours=ROLE_FRESH_HOURS):
        return {**result, 'status': 'stale', 'as_of': row[0]}
    return {**result, 'status': 'ok', 'as_of': row[0],
            'players': {r['id']: r for r in json.loads(row[1]).get('players') or []}}


def role_tag(row):
    """Label, cause, source and a borrowed role's end for one frozen row; None without one.

    10+ played games keep role-v1's trend; 3-9 use role-v1.1's trajectory label. A borrowed role is a rising
    role whose cause is a teammate out with a known ESPN return date; it ends on the earliest such date and
    then prices at the minutes he had before (established / now)."""
    if not row:
        return None
    thin = row.get('status') == 'thin'
    t = row.get('trajectory') or {}
    label, cause = (t.get('label'), t.get('cause')) if thin else (row.get('trend'), row.get('cause'))
    tag = {'label': label, 'cause': cause, 'source': 'role-v1.1' if thin else 'role-v1', 'minutes': row.get('minutes')}
    returns = row.get('returns') or {}
    names = returns if thin else {n: returns.get(n) for n in row.get('covering') or []}
    dated = sorted((d, n) for n, d in names.items() if d)
    if cause == 'teammate out' and dated:
        before, now = (t.get('established'), t.get('now')) if thin else (row.get('prior_minutes'), row.get('minutes'))
        if isinstance(before, (int, float)) and isinstance(now, (int, float)) and now > 0:
            tag['borrowed'] = {'teammate': dated[0][1], 'back': dated[0][0][:10],
                               'factor': round(max(ROLE_FLOOR, min(1.0, before / now)), 3)}
    return tag


def apply_role(cards, role, *, price):
    """Every card gets its role tag (display); with price, a free agent's borrowed role becomes `role_price`:
    his days from the teammate's return on, and his keep credit then, scale by the borrowed factor.
    Growing, steady, shrinking and unclear roles carry no price: role-trajectory-v1.1's check found small-sample
    shrinking roles revert upward (docs/role.md), and minutes-trend already scales his value."""
    players = role.get('players') or {} if role.get('status') == 'ok' else {}
    out = []
    for card in cards:
        card = {k: v for k, v in card.items() if k not in ('role', 'role_price')}
        tag = role_tag(players.get(card['id']))
        if tag:
            card['role'] = tag
            if price and tag.get('borrowed'):
                b = tag['borrowed']
                card['role_price'] = {'from': b['back'], 'factor': b['factor'],
                                      'why': f"borrowed: {b['teammate']} back {b['back'][5:]}"}
        out.append(card)
    return out


def apply_signals(cards, db, now, *, price):
    """The learning loop's planner inputs (signal_gate.py), each a no-op unless its gate promoted it: news-returns
    puts the news return date in place of ESPN's; with price, borrowed-role prices a free agent's role borrowed from
    a named injured teammate (role-price-v1's shape) when role-v1 has not already priced it."""
    from . import news_signals, pundit_minutes
    try:
        cards = news_signals.apply_returns(cards, news_signals.returns(db, now))
        prices = pundit_minutes.borrowed_prices(db, now) if price else {}
    except Exception:  # A failed read changes nothing: the planner without the signal is the fallback.
        return cards
    return [{**c, 'role_price': prices[c['id']]} if c['id'] in prices and not c.get('role_price') else c
            for c in cards]


def fraud_digest(fraud, player_id):
    """What the final gate compares for the add: availability and his fragility and flags."""
    row = (fraud.get('players') or {}).get(player_id) if fraud.get('status') == 'ok' else None
    return json.dumps({'status': fraud.get('status'), 'row': row}, sort_keys=True)


def fraud_journal(fraud, pool):
    """Fraud inputs for the run journal: availability, and each discounted or blocked free agent."""
    return {**{k: fraud.get(k) for k in ('version', 'status', 'as_of', 'reason', 'block', 'k')},
            'players': {str(c['id']): {'name': c.get('name'), 'fragility': c['fragility'],
                                       'flags': c.get('fraud_flags', []), 'factor': c['fraud_factor'],
                                       'blocked': c['fraud_blocked']}
                        for c in pool if c.get('fragility')}}


def last_games(db, account_id, season, now, player_ids, scoring):
    """shop-v1's box input: each player's most recent line known at run start, scored in league
    points. A DNP since, a line older than SHOP_RECENT_DAYS or a missing stat means no entry. A
    read failure means no entries, because shop holds only add protection."""
    from . import minutes_trend
    from .breakouts import score
    result = {'version': SHOP_VERSION, 'status': 'unavailable', 'reason': None, 'players': {}}
    try:
        lines = minutes_trend.box_lines(db, account_id, season)
    except Exception as error:  # Like minutes_read: a shadow-store read must never block the run.
        return {**result, 'reason': 'read failed: ' + type(error).__name__}
    for pid in player_ids:
        known = [g for g in lines.get(pid, []) if g['tip'] < now and g['observed'] <= now]
        game = known[-1] if known else None
        if (not game or game['dnp'] or now - game['tip'] > timedelta(days=SHOP_RECENT_DAYS)
                or not scoring or not all(w['stat_id'] in game['stats'] for w in scoring)):
            continue
        result['players'][pid] = {'points': round(score(game['stats'], scoring), 1), 'day': game['day']}
    return {**result, 'status': 'ok'}


def shop_holds(roster, evidence, games):
    """Rostered id -> reason, when his most recent game scored at least SHOP_RATIO x his
    pre-pundit projection (ESPN x minutes factor) and his current pundit evidence is net bullish
    (adjustment > 0, a current add/stream/hold/buy take, no injury override). No pundit support,
    no hold: the big game alone never protects a player."""
    from .pundits import DIRECTION, creator_label
    holds = {}
    for card in roster:
        game = (games.get('players') or {}).get(card['id'])
        row = (evidence.get('players') or {}).get(card['id']) or {}
        mean = card.get('projection_pre_pundit', card.get('projection'))
        if (not game or row.get('injury_override') or not (row.get('adjustment') or 0) > 0
                or type(mean) not in (int, float) or not math.isfinite(mean) or mean <= 0
                or game['points'] < SHOP_RATIO * mean):
            continue
        take = max((t for t in row.get('takes', []) if DIRECTION.get(t['stance'], 0) > 0),
                   key=lambda t: t['published_at'], default=None)
        if take:
            holds[card['id']] = (f"shop: {game['points']:g} FPTS on {game['day']} vs projection {mean:.1f}; "
                                 f"pundit {creator_label(take)} {take['stance']} {pacific_date(take['published_at'])}")
    return holds


def ros_value(card, shrink):
    """Per-game value: live season projection, live shrink, shared ACTIVE play rate."""
    from .learned import value as parameter_value
    mean = card.get('projection')
    if type(mean) not in (int, float) or not math.isfinite(mean):
        return None
    return round(max(0.0, mean) * shrink * parameter_value('active_play'), 2)


def replacement(pool, owned, shrink, count):
    from .market import eligible_add
    # The bar is a rest-of-season valuation, so today's roster lock does not shrink the pool: after a
    # FIRSTGAME lock every free agent is locked. Execution checks the lock separately.
    eligible = [p for p in pool if eligible_add(dict(p, roster_locked=False), owned) and ros_value(p, shrink) is not None]
    top = sorted(eligible, key=lambda p: (-ros_value(p, shrink), p['id']))[:count]
    if len(top) < count:
        raise HoldListUnavailable(f'Fewer than {count} valued ACTIVE free agents in the fresh pool')
    values = [ros_value(p, shrink) for p in top]
    return {'level': round(sum(values) / count, 2), 'count': count,
            'players': [{'id': p['id'], 'name': p['name'], 'value': v} for p, v in zip(top, values)]}


def rotating(roster, shrink, cfg, excluded, bar=None):
    """rotating-spots-v1.3: id -> spot (1..N) for the N lowest-valued eligible rostered players, ties by id.

    excluded holds the ids that never rotate: owner policy protection, guarded holds, either owner pin,
    players acquired today (Pacific) and players a pundit or shop hold keeps this run. IR, non-ACTIVE,
    unvalued and draft-patience players never rotate either. A spot held anyway would protect no one,
    so it passes to the next-lowest eligible player, but only within the lowest rotating_spots +
    ROTATING_POOL_EXTRA valued players; past that the spot stays empty (v1.2). A spot that passes down also
    never reaches a player more than ROTATING_BAR_SLACK above the hold bar (v1.3, owner 2026-11-09): with every cheaper player
    protected, v1.2 made Brandin Podziemski (29.5/g against a 22.9 bar) the stream slot, a rest-of-season
    loss for a week of streams. Rotating still loosens the bar for near-replacement players.
    """
    valued = sorted((value, card['id']) for card in roster if (value := ros_value(card, shrink)) is not None)
    pool = {pid for _, pid in valued[:cfg['rotating_spots'] + ROTATING_POOL_EXTRA]}
    natural = {pid for _, pid in valued[:cfg['rotating_spots']]}
    eligible = [(value, card['id']) for card in roster
                if (value := ros_value(card, shrink)) is not None and card.get('injury') == 'ACTIVE'
                and card.get('slot') != IR_SLOT and not card.get('protected') and not card.get('patient_hold')
                and card['id'] not in excluded and card['id'] in pool
                and (bar is None or card['id'] in natural or value < bar + ROTATING_BAR_SLACK)]
    return {pid: spot for spot, (_, pid) in enumerate(sorted(eligible)[:cfg['rotating_spots']], 1)}


def _holds(roster, pool, shrink, cfg, protected, pins, tips, shop=None, never_rotating=()):
    shop = shop or {}
    rep = replacement(pool, {p['id'] for p in roster}, shrink, cfg['replacement_count'])
    bar = round(rep['level'] * (1 + cfg['hold_margin']), 2)
    spots = rotating(roster, shrink, cfg, set(protected) | set(pins) | set(never_rotating) | set(tips) | set(shop), bar)
    players = []
    for card in sorted(roster, key=lambda p: p['id']):
        value = ros_value(card, shrink)
        injured = card.get('injury') != 'ACTIVE'
        label = f"return value {value}" if injured else f"value {value}"
        tip = tips.get(card['id'])
        spot = spots.get(card['id'])
        if card['id'] in protected:
            hold, reason = True, 'Owner policy protection.'
        elif pins.get(card['id']) == 'hold':
            hold, reason = True, 'Owner pin: force hold.'
        elif pins.get(card['id']) == 'droppable':
            hold, reason = False, 'Owner pin: force droppable.'
        elif value is None:
            hold, reason = True, 'Projection unavailable; held until it can be valued.'
        elif card.get('patient_hold'):
            hold, reason = True, 'Draft patience rule: give the draft investment more games.'
        elif value >= bar and not spot:
            hold = True
            reason = (f"{card.get('injury')}: {label} clears bar {bar}; keep in IR, not on the drop list."
                      if injured else f"{label} clears bar {bar}.")
        elif tip:
            hold = True
            side = 'clears' if value >= bar else 'below'
            reason = f"{tip['reason']} (until {pacific_date(tip['hold_until'])}); {label} {side} bar {bar}."
        elif card['id'] in shop:
            side = 'clears' if value >= bar else 'below'
            hold, reason = True, f"{shop[card['id']]}; {label} {side} bar {bar}. Shop before dropping."
        elif value >= bar:
            hold = False
            reason = f"Rotating spot {spot} of {cfg['rotating_spots']}: {label} clears bar {bar}; droppable for streaming."
        else:
            hold, reason = False, f"{label} below bar {bar}."
        players.append({'id': card['id'], 'name': card.get('name'), 'injury': card.get('injury'),
                        'slot': card.get('slot'), 'value': value, 'basis': 'return' if injured else 'active',
                        'hold': hold, 'pin': pins.get(card['id']), 'rotating': spot, 'reason': reason})
    return rep, bar, players


def hold_list(roster, pool, *, shrink, policy, cfg, now, fa_bias=None, pundit=None, minutes=None, games=None,
              cooldown=()):
    """Pure. Recomputed from each run's fresh reads; any gap raises (fail closed).

    pool projections arrive already corrected by correct_pool, and roster and pool both
    by apply_minutes then apply_pundit; fa_bias, minutes and pundit record them. Pundit evidence only adds holds: a
    current add/hold/buy take holds a player below the bar, and every player held
    without pundit evidence stays held, so a negative adjustment or a nudged
    replacement level never removes protection. shop-v1 holds below-bar players whose last
    game in games (last_games) was big and whose pundit evidence is bullish; it needs both.
    """
    from .forecast_model import SOURCE
    from .learned import value as parameter_value
    from .roster_policy import guarded_ids, protected_ids
    if not roster:
        raise HoldListUnavailable('Roster unavailable')
    if type(shrink) not in (int, float) or not math.isfinite(shrink) or not 0 < shrink <= 1:
        raise HoldListUnavailable('Projection shrink unavailable')
    pundit = pundit or {'status': 'unavailable', 'players': {}}
    protected = protected_ids(policy)
    pins = {pid: side for side in ('hold', 'droppable') for pid in cfg['pins'][side]}
    games = games or {'version': SHOP_VERSION, 'status': 'unavailable', 'reason': 'not read', 'players': {}}
    shop = shop_holds(roster, pundit, games)
    tips = pundit_holds(pundit)
    # The without-pundit pass skips the same pundit- and shop-held players, so both passes pass a spot down alike.
    never = guarded_ids(policy) | set(cooldown) | set(tips) | set(shop)
    rep, bar, players = _holds(roster, pool, shrink, cfg, protected, pins, tips, shop, never)
    plain_bar = bar
    if any(c.get('pundit_adjustment') for c in roster + pool):
        unadjusted = lambda cards: [{**c, 'projection': c.get('projection_pre_pundit', c.get('projection'))}
                                    for c in cards]
        _, plain_bar, plain = _holds(unadjusted(roster), unadjusted(pool), shrink, cfg, protected, pins, {},
                                     never_rotating=never)
        kept = {p['id']: p['reason'] for p in plain if p['hold']}
        for p in players:
            if not p['hold'] and p['id'] in kept:
                p.update(hold=True, reason=f"Without pundit evidence: {kept[p['id']]} "
                                           "Pundit evidence never removes a hold.")
    factors = {c['id']: c.get('minutes_factor', 1.0) for c in roster}
    for p in players:
        p['minutes_factor'] = factors.get(p['id'], 1.0)
        row = pundit['players'].get(p['id'])
        p['pundit'] = {k: row.get(k) for k in ('adjustment', 'hold_until', 'sell_flag', 'injury_override')} if row else None
    return {'version': HOLD_VERSION, 'computed_at': now.isoformat(), 'projection_source': SOURCE,
            'shrink': shrink, 'active_play': parameter_value('active_play'),
            'margin': cfg['hold_margin'], 'replacement': rep, 'bar': bar, 'fa_bias': fa_bias,
            'pundit': {k: pundit.get(k) for k in ('version', 'status', 'as_of', 'reason')},
            'bar_without_pundit': plain_bar,
            'shop': {**{k: games.get(k) for k in ('version', 'status', 'reason')}, 'ratio': SHOP_RATIO,
                     'held': [p['id'] for p in players if p['hold'] and p['id'] in shop
                              and p['reason'].startswith('shop:')]},
            'minutes_trend': minutes_journal(minutes) if minutes else None,
            'rotating': {'version': ROTATING_VERSION, 'spots': cfg['rotating_spots'],
                         'players': [p['id'] for p in sorted(players, key=lambda p: p['rotating'] or 0)
                                     if p['rotating']],
                         'droppable': [p['id'] for p in players if p['rotating'] and not p['hold']]},
            'holds': [p['id'] for p in players if p['hold']],
            'droppable': [p['id'] for p in players if not p['hold']], 'players': players}


def guarded_consider(store, account, guarded, roster, pool, raw_players, payload, shrink, scoring, now):
    """Radar's Moves warning: one best single add per guarded hold on autopilot's own per-game values
    (fa_bias, then minutes-trend-v1.1, then ros_value). Display only: no run, plan or odds reads it."""
    from . import minutes_trend
    from .market import eligible_add, positions_legal
    cfg = config(store)
    on = cfg['minutes_trend'] == 'on'
    bias = fa_bias(store.db, account['id'], account['season'], now, scoring)
    pickups = recent_pickups(_our_entries(payload, roster), now)
    free_on, roster_ids = realized_scope(cfg, pickups)
    realized = fa_realized(store.db, account['id'], account['season'], now, scoring,
                           enabled=free_on or roster_ids is None or bool(roster_ids), observed=cfg['observed'])
    minutes = minutes_read(store.db, account['id'], account['season'], now,
                           {p['id']: minutes_trend.projection(p, account['season']) for p in raw_players}, enabled=on)
    ours = apply_realized(apply_minutes(correct_pickups(roster, bias, pickups), minutes), realized, shrink, roster_ids)
    # The one add rule (fraud watch): a blocked free agent is never the named add; lower ones are discounted.
    free = apply_fraud(apply_realized(apply_minutes(correct_pool(pool, bias), minutes),
                                      realized if free_on else None, shrink), fraud_read(store.db, now))
    skipped = fraud_skipped(free)
    free = [p for p in free if not fraud_blocks(p)]
    owned = {p['id'] for p in ours}
    rows = []
    for held in ours:
        value = ros_value(held, shrink)
        if held['id'] not in guarded or value is None:
            continue
        others = [p for p in ours if p['id'] != held['id']]
        options = [(v, a) for a in free if eligible_add(a, owned) and (v := ros_value(a, shrink)) is not None
                   and positions_legal(others + [a], payload)]
        best_value, best = max(options, key=lambda o: (o[0], -o[1]['id']), default=(None, None))
        gap = None if best is None else round(best_value - value, 2)
        rows.append({'player': {'id': held['id'], 'name': held['name']}, 'value': value,
                     'add': best and {'id': best['id'], 'name': best['name']}, 'add_value': best_value, 'gap': gap,
                     'level': None if gap is None or gap < GUARDED_CONSIDER else
                              'strong' if gap >= GUARDED_STRONG else 'consider'})
    return {'version': 'guarded-consider-v1', 'consider': GUARDED_CONSIDER, 'strong': GUARDED_STRONG,
            'fa_bias': bias['status'], 'minutes_trend': minutes['status'], 'rows': rows, 'fraud_skipped': skipped,
            'basis': "Autopilot's per-game values (FA bias, minutes trend, fraud watch, shrink). A warning, never a plan step; "
                     "any drop needs the owner's explicit yes."}


def hold_expiries(roster, pool, holds, *, shrink, policy, cfg, now, pundit, minutes, games):
    """Conditional expiry of captured protections only; no future evidence or execution authority."""
    entries = {p['id']: p for p in holds['players']}
    drop_after = {}
    for expiry in sorted({row['hold_until'] for row in pundit['players'].values() if row.get('hold_until')}):
        evidence = {**pundit, 'players': {pid: {**row, 'hold_until': None
            if row.get('hold_until') and row['hold_until'] <= expiry else row.get('hold_until')}
            for pid, row in pundit['players'].items()}}
        future = hold_list(roster, pool, shrink=shrink, policy=policy, cfg=cfg, now=now,
                           pundit=evidence, minutes=minutes, games=games)
        for player in future['players']:
            if not player['hold'] and entries.get(player['id'], {}).get('hold'):
                drop_after.setdefault(player['id'], expiry)
    return drop_after


def durability_read(db, ids, now, *, enabled=True):
    """keep-cost-v2 (owner 2026-11-12): games-missed-v2.1 relative factor per player, from packaged
    history and saved box lines only (no network). Missing history is factor 1.0, flagged unknown."""
    if not enabled:
        return {'status': 'off', 'players': {}}
    from . import games_missed
    try:
        rows, season = games_missed.history(db, now=now)
    except ValueError as error:
        return {'status': 'unavailable', 'reason': str(error), 'players': {}}
    players = {}
    for pid in ids:
        risk = games_missed.estimate(rows, pid, season)
        players[pid] = ({'version': games_missed.VERSION, 'status': 'unknown', 'factor': 1.0, 'share': None}
                        if risk is None else
                        {'version': games_missed.VERSION, 'status': 'ok', 'share': round(risk['share'], 4),
                         'factor': round(games_missed.relative_factor(risk), 4)})
    return {'status': 'ok', 'version': games_missed.VERSION, 'players': players}


def keep_cards(roster, pool, holds, cfg, policy, cooldown, schedule, shrink, durability=None, march=None,
               holds_absolute=False):
    """keep-cost-v1, owner 2026-11-10: soft evidence is a price, owner pins stay absolute.
    keep-cost-v2, owner 2026-11-12: with `durability` (durability_read players), each card carries its
    games-missed-v2.1 relative factor; add_path.price scales value by it. None prices as v1.
    march-v1, owner 2026-11-12: with `march` (march.read players), each card carries `keep_march`, whose
    weighted term add_path.price adds to keep cost. None (`--march off`) adds nothing. v1.1 (2026-11-13)
    scales it by march.roster_chance.
    holds-absolute-v1, owner 2026-11-22 ("Follow the data"): with `holds_absolute`, a hold-list hold with no
    expiry this week never drops, as autopilot's drop_not_held guard already requires. Autopilot's plan and
    Radar's planner pass it; whatif and hold costs keep pricing holds so an exact owner cut stays measurable.
    In league-sim the priced-hold planner lost 1,147 points a season to autopilot's shape (planner-rules-v1)."""
    from .roster_policy import guarded_ids, no_timeline_cards, protected_ids
    guarded = guarded_ids(policy)
    held = set(holds.get('holds') or ()) if holds_absolute else set()
    pinned = protected_ids(policy) | set(cfg['pins']['hold'])
    # Owner no-timeline overrides (news-watch-v1 docs): no games priced before `until`, here so the paid
    # planner, planner_basis and whatif all see them without touching autopilot's config or executor.
    roster, pool = no_timeline_cards(roster, policy), no_timeline_cards(pool, policy)
    def card(p):
        reasons = []
        if p['id'] in guarded: reasons.append('guarded hold')
        if p['id'] in pinned: reasons.append('owner pin')
        if p.get('injury') in {'OUT', 'INJURY_RESERVE'}: reasons.append(p['injury'])
        if p.get('slot') == 13: reasons.append('IR slot')
        if not p.get('droppable', True): reasons.append('ESPN undroppable')
        if p['id'] in held and not p.get('drop_after'): reasons.append('hold list')
        today = []
        if p['id'] in cooldown: today.append('acquired today')
        if p.get('roster_locked'): today.append('roster locked today')
        if p.get('lineup_locked'): today.append('lineup locked today')
        out = {**p, 'never_drop': bool(reasons), 'never_drop_reasons': reasons,
               'drop_locked_today': today, 'keep_value': ros_value(p, shrink),
               'replacement': (holds.get('replacement') or {}).get('level'), 'keep_schedule': schedule,
               **({'keep_durability': durability.get(p['id']) or {'status': 'unknown', 'factor': 1.0, 'share': None}}
                  if durability is not None else {})}
        if march is not None and p['id'] in march:
            from .march import roster_chance, with_chance
            info = march[p['id']]
            if p.get('no_timeline_until') and 'daily_edge' in info:
                # Unknown before `until`: those March days are neutral, as march prices missing inputs.
                info = {**info, 'daily_edge': {d: (0.0 if d < p['no_timeline_until'] else e)
                                               for d, e in info['daily_edge'].items()}}
            out['keep_march'] = with_chance(info, *roster_chance(out, out['keep_value'], out['replacement']))
        return out
    return [card(p) for p in roster], [card(p) for p in pool]


def keep_extras(store, account, cards, shrink, cfg, now):
    """keep_cards' durability (keep-cost-v2) and March (march-v1.1) inputs under the autopilot switches."""
    from . import march as march_v1
    durability = durability_read(store.db, [c['id'] for c in cards], now, enabled=cfg['durability'] == 'on')
    march = march_v1.read(store, account['id'], account['season'], cards,
                          {c['id']: ros_value(c, shrink) for c in cards},
                          None if durability['status'] == 'off' else durability['players'], now,
                          enabled=cfg['march'] == 'on')
    return durability, march


FALLBACK_LABEL = 'no ESPN projection: priced from recent games, unproven'


def fallback_pool(store, account, pool, now, scoring):
    """Last five settled games within 15 days, with five replacement-prior games at 15 FPTS.

    This is an owner/display price only. The paid decision guard requires ESPN's
    projection unless the owner approved this exact plan step.
    """
    from .market_heat import recent_form
    forms = recent_form(store.db, account, now, scoring)
    result = []
    for card in pool:
        form = forms.get(card['id'])
        if card.get('projection') is None and form and form['games'] > 0:
            n = form['games']
            card = {**card, 'projection': (n * form['fpts'] + 5 * 15.0) / (n + 5),
                    'price_label': FALLBACK_LABEL}
        elif card.get('projection') is None:
            card = {**card, 'price_label': 'unknown: no ESPN projection or recent settled games'}
        result.append(card)
    return result


def planner_basis(store, account, roster, pool, raw_players, shrink, policy, scoring, now, roster_entries=(),
                  drops_today=True):
    """Corrected values for Radar's keep-cost-v2 week plan and pickup assessment.

    Hold metadata stays available to display and unattended guards. The week planner
    treats hold-list holds as absolute, like autopilot (holds-absolute-v1), plus owner/health/lock
    protections; other players' keep costs are priced. No collection
    or execution is performed here; cached schedule coverage is checked by add_path.
    """
    from . import minutes_trend
    from .forecast_model import scoring_date
    cfg = config(store)
    bias = fa_bias(store.db, account['id'], account['season'], now, scoring)
    pickups = recent_pickups(roster_entries, now)
    free_on, roster_ids = realized_scope(cfg, pickups)
    realized = fa_realized(store.db, account['id'], account['season'], now, scoring,
                           enabled=free_on or roster_ids is None or bool(roster_ids), observed=cfg['observed'])
    injuries = pundit_injuries(roster + pool)
    pundit = pundit_read(store, list(injuries), now, injuries=injuries)
    minutes = minutes_read(store.db, account['id'], account['season'], now,
                           {p['id']: minutes_trend.projection(p, account['season']) for p in raw_players},
                           enabled=cfg['minutes_trend'] == 'on')
    ours = apply_pundit(apply_realized(apply_minutes(correct_pickups(roster, bias, pickups), minutes),
                                       realized, shrink, roster_ids), pundit)
    fraud = fraud_read(store.db, now)
    free = apply_fraud(apply_pundit(apply_realized(apply_minutes(correct_pool(
        fallback_pool(store, account, pool, now, scoring), bias), minutes), realized if free_on else None, shrink),
        pundit), fraud)
    trajectory = cfg['role_trajectory'] == 'on'
    role = role_read(store.db, now, enabled=trajectory)
    free, ours = apply_role(free, role, price=trajectory), apply_role(ours, role, price=False)
    free, ours = apply_signals(free, store.db, now, price=trajectory), apply_signals(ours, store.db, now, price=False)
    try:
        # After lock these flags describe today, while the replacement bar prices tomorrow.
        hold_pool = free if drops_today else [dict(p, roster_locked=False) for p in free]
        holds = hold_list(ours, hold_pool, shrink=shrink, policy=policy, cfg=cfg, now=now,
                          fa_bias={k: bias.get(k) for k in ('version', 'status', 'bias', 'estimate', 'n', 'dates')},
                          pundit=pundit, minutes=minutes,
                          games=last_games(store.db, account['id'], account['season'], now,
                                           [c['id'] for c in roster], scoring),
                          cooldown=acquired_today(store, account['id'], scoring_date(now), roster_entries)
                          if drops_today else ())
        source = 'fresh'
    except HoldListUnavailable as error:
        holds, source = latest_hold_list(store, account['id']), f'latest saved ({error})'
    entries = {p['id']: p for p in (holds or {}).get('players', [])}
    drop_after = hold_expiries(ours, hold_pool, holds, shrink=shrink, policy=policy, cfg=cfg,
        now=now, pundit=pundit, minutes=minutes,
        games=last_games(store.db, account['id'], account['season'], now, [c['id'] for c in roster], scoring)) if holds and source == 'fresh' else {}
    pinned = set(cfg['pins']['droppable'])
    raw = {c['id']: c.get('projection') for c in roster + pool}
    names = {c['id']: c.get('name') for c in roster + pool}
    denied = denylist(store, now, names)
    recent, bar = recent_drops(store, now), (holds or {}).get('bar')
    readd = {p['id'] for p in free if p['id'] in recent and not readd_ok(ros_value(p, shrink), bar)}
    blocked = {e['id'] for e in denied} | readd

    rest = rest_read(store.db, account['id'], account['season'], now, enabled=cfg['rest_risk'] == 'on')

    def label(card):
        card = apply_rest([card], rest)[0]
        return {**card, 'espn_projection': raw.get(card['id']), 'basis_projection': card.get('projection')}

    planned_roster = []
    for card in ours:
        held = entries.get(card['id'])
        planned_roster.append({**label(card), 'protected': bool(card.get('protected')) or bool(held and held['hold']),
                               'patient_hold': bool(card.get('patient_hold')) and card['id'] not in pinned,
                               'rotating': held and held.get('rotating'), 'drop_after': drop_after.get(card['id']),
                               'hold_list': held and {k: held.get(k) for k in ('hold', 'value', 'rotating', 'reason')}})
    from . import analytics_context
    schedule = analytics_context.cached_schedule(store, account['season']).get('days', {})
    from . import march as march_v1
    durability, march = keep_extras(store, account, planned_roster + free, shrink, cfg, now)
    planned_roster, free = keep_cards(planned_roster, free, holds or {}, cfg, policy,
        acquired_today(store, account['id'], scoring_date(now), roster_entries), schedule, shrink,
        None if durability['status'] == 'off' else durability['players'], march, holds_absolute=True)
    return {'roster': planned_roster,
            'pool': [label(p) for p in free if p['id'] not in blocked and not fraud_blocks(p)],
            'denylist': denied,
            'basis': {'source': 'autopilot',
                      'seed_steps': ((store.get_preference(f"radar:{account['id']}:{account['season']}", {})
                                      .get('add_plan') or {}).get('plan') or {}).get('steps') or [],
                      'rest_risk': rest, 'fa_bias': bias['status'],
                      'durability': {k: v for k, v in durability.items() if k != 'players'},
                      'march': {'status': 'off'} if march is None else {'status': 'on', 'version': march_v1.VERSION,
                                                                         'weight': next((m['weight'] for m in march.values()), None)},
                      'fa_bias_applied': bias['bias'] if bias['status'] == 'ok' else 0.0,
                      'fa_realized': {k: realized[k] for k in ('version', 'status', 'k')},
                      'realized_scope': {'free_agents': free_on, 'roster': 'all' if roster_ids is None else 'pickups'
                                         if roster_ids else 'none'},
                      'minutes_trend': minutes['status'], 'minutes_reason': minutes.get('reason'),
                      'pundit': pundit['status'], 'fraud_watch': fraud['status'],
                      'fraud_skipped': fraud_skipped([p for p in free if p['id'] not in blocked]),
                      'role_trajectory': {k: role.get(k) for k in ('version', 'status', 'as_of', 'reason')},
                      'stream_margin': STREAM_MARGIN if trajectory else None,
                      'hold_list': source if holds else 'unavailable',
                      'replacement': (holds or {}).get('replacement'), 'hold_bar': (holds or {}).get('bar'), 'holds': (holds or {}).get('holds', []),
                      'rotating': (holds or {}).get('rotating'),
                      'denied': sorted(e['id'] for e in denied),
                      'readd_skipped': sorted(names.get(i) or str(i) for i in readd if i in {p['id'] for p in free}),
                      'label': "Autopilot's per-game values: with 3+ played games in 15 days, halfway between the "
                               "last 5 and the season per game (observed-v1); otherwise FA bias off free agents, minutes "
                               "trend and a shrink toward realized per-game (fa-/roster-realized-v1); then the pundit "
                               "term and fraud-watch discount; "
                               "hold-list holds, owner pins and hard protections never drop (as autopilot); "
                               "other players' keep costs are priced."}}


def latest_hold_list(store, account_id):
    row = _db(store).execute('SELECT seq,payload FROM autopilot_hold_lists WHERE account_id=? ORDER BY seq DESC LIMIT 1',
                           (account_id,)).fetchone()
    return {**json.loads(row[1]), 'seq': row[0]} if row else None


def save_hold_list(store, account, result, run_id):
    """Append every computation with the diff against the previous version."""
    previous = latest_hold_list(store, account['id'])
    before = {p['id']: p for p in (previous or {}).get('players', [])}
    now_players = {p['id']: p for p in result['players']}
    held = set(result['holds'])
    prior = set((previous or {}).get('holds', []))
    diff = {'previous_seq': (previous or {}).get('seq'),
            'entered': [{k: now_players[i][k] for k in ('id', 'name', 'reason')} for i in sorted(held - prior)],
            'left': [{'id': i, 'name': (now_players.get(i) or before.get(i) or {}).get('name'),
                      'reason': now_players[i]['reason'] if i in now_players else 'No longer rostered.'}
                     for i in sorted(prior - held)]}
    payload = {**result, 'run_id': run_id, 'diff': diff}
    digest = hashlib.sha256(json.dumps({'holds': result['holds'], 'droppable': result['droppable']},
                                       sort_keys=True).encode()).hexdigest()
    with store.db:
        store.db.execute('''INSERT INTO autopilot_hold_lists(account_id,season,computed_at,run_id,content_hash,payload)
            VALUES(?,?,?,?,?,?)''', (account['id'], account.get('season'), result['computed_at'], run_id,
                                     digest, json.dumps(payload)))
    return latest_hold_list(store, account['id'])


def latest_diff(store, account_id):
    for seq, raw in store.db.execute('SELECT seq,payload FROM autopilot_hold_lists WHERE account_id=? ORDER BY seq DESC',
                                     (account_id,)):
        row = json.loads(raw)
        if row['diff']['entered'] or row['diff']['left']:
            return {'seq': seq, 'computed_at': row['computed_at'], **row['diff']}
    return None


def fresh_hold_list(store, account_id, run_id, started):
    latest = latest_hold_list(store, account_id)
    return bool(latest and latest['run_id'] == run_id
                and datetime.fromisoformat(latest['computed_at']) >= started)


# -- guards -------------------------------------------------------------------

def step_value(roster, step, days, payload, now, shrink, *, scale=1.0):
    """Shared planner, constrained to this exact standalone swap (one acquisition).

    Keep the execution guard's conservative no-later-steps comparison. Selection
    uses the week path; this is still a separate minimum-gain safety requirement.
    """
    from . import add_path
    if not days:
        return None
    add = {**step['add'], 'projection': step['add']['projection'] * scale}
    result = add_path.build(roster, [add], days, payload, now,
        {'cap': 1, 'used_matchup': 0, 'remaining_matchup': 1, 'counter_verified': True},
        days[-1]['date'], shrink=shrink,
        first={'add_id': add['id'], 'drop_id': step['drop']['id'],
               'effective_date': step['effective_date']})
    if result['blocked_reason']:
        return None
    path = result['plan']
    return {'points': path['gain'], 'credited_starts':
            sum(d['credited_starts'] for d in path['days']) - result['baseline']['credited_starts']}


def decide(plan, holds, *, roster, pool, days, payload, now, shrink, cfg, history, mode, hold_fresh, fa_bias,
           cooldown, approved_step=None):
    """Pure. All guards are evaluated and journaled; any failure means no action.

    The one shadow exception: thin FA-bias history is recorded but does not block.
    """
    from .forecast_model import scoring_date
    guards = []
    result = {'action': 'skip', 'step': None, 'guards': guards, 'reason': None, 'gain': None}

    def guard(name, ok, detail, blocks=True):
        guards.append({'name': name, 'ok': bool(ok), 'detail': detail, 'blocks': blocks})
        return bool(ok)

    def stop(action, reason):
        result.update(action=action, reason=reason)
        return result

    if not guard('hold_list_fresh', hold_fresh, 'Hold list computed and saved by this run'):
        return stop('skip', 'Hold list stale or missing.')
    from . import add_path
    ready = isinstance(plan, dict) and plan.get('version') == add_path.VERSION and plan.get('status') == 'shadow'
    if not guard('planner', ready, (plan or {}).get('blocked_reason') or f'{add_path.VERSION} plan available'):
        return stop('blocked', 'Planner blocked: ' + str((plan or {}).get('blocked_reason') or 'unavailable'))
    as_of = scoring_date(now)
    action = plan['today_action']
    today = [s for s in action.get('steps', []) if s.get('effective_date') == as_of and not s.get('conditional')]
    if not guard('today_step', action.get('kind') == 'add' and today, f"Planner today action: {action.get('kind')}"):
        return stop('hold', f"Planner today action: {action.get('kind')}.")
    complete = [s for s in today if (s.get('add') or {}).get('id') is not None and (s.get('drop') or {}).get('id') is not None]
    if not guard('one_for_one', len(complete) == len(today), 'Only one-for-one free-agent swaps are verified live'):
        return stop('skip', 'Add-only or drop-only step refused in v1.')
    values = [(step_value(roster, s, days, payload, now, shrink), s) for s in complete]
    value, step = values[0]  # Execute the week's first step; retain the standalone safety guards below.
    keys = ('id', 'name', 'team', 'projection', 'pundit_adjustment', 'fragility', 'fraud_factor')
    result['step'] = {'add': {k: step['add'].get(k) for k in keys},
                      'drop': {k: step['drop'].get(k) for k in keys + ('rotating',)},
                      'effective_date': step['effective_date']}
    roster_ids = {p['id'] for p in roster}
    add_id, drop_id = step['add']['id'], step['drop']['id']
    card = {p['id']: p for p in pool}.get(add_id) or {}
    guard('positions_legal', value is not None, 'Roster after swap meets position limits')
    spot = step['drop'].get('rotating')
    approved = bool(approved_step and approved_step['add_id'] == add_id and approved_step['drop_id'] == drop_id
                    and approved_step['date'] == as_of and approved_step.get('status') == 'pending')
    guard('espn_projection_available', approved or not (card.get('price_label') or step['add'].get('price_label')),
          'No ESPN projection: recent-games price requires an exact approved plan step')
    guard('never_drop', not step['drop'].get('never_drop'), 'Absolute protection')
    spent = (plan.get('plan') or {}).get('keep_cost_spent', 0)
    committed = history.get('keep_cost_spent', 0) + (history.get('shadow_keep_cost_spent', 0) if mode == 'shadow' else 0)
    guard('risk_budget', approved or spent + committed <= cfg.get('risk_budget', 0),
          f"Path spends {spent} keep points; matchup budget {cfg.get('risk_budget', 0)}")
    guard('drop_not_held', drop_id in roster_ids and (approved or drop_id not in set(holds)),
          f"{step['drop'].get('name')} not on hold list" + (f" (rotating spot {spot})" if spot else ''))
    guard('same_day_cooldown', drop_id not in set(cooldown), f"{step['drop'].get('name')} not acquired today (Pacific)")
    guard('add_free_agent', add_id not in roster_ids and card.get('status') == 'FREEAGENT'
          and not card.get('on_team') and card.get('injury') == 'ACTIVE', 'Fresh pool: ACTIVE free agent, no waivers')
    dropped = history['live_dropped'] | (history['shadow_dropped'] if mode == 'shadow' else set())
    guard('not_readded', add_id not in dropped, 'Autopilot did not drop this player this matchup')
    guard('not_recent_drop', add_id not in history.get('recent_dropped', set())
          or readd_ok(ros_value(card, shrink) if card else None, history.get('readd_bar')),
          f'Not dropped by us in the last {READD_DAYS} days, or back at or above the hold bar')
    attempted = history['live_adds'] | (history['shadow_adds'] if mode == 'shadow' else set())
    guard('not_retried', add_id not in attempted, 'No earlier autopilot submission for this add this matchup')
    budget = plan.get('budget') or {}
    remaining, reserve = budget.get('remaining'), budget.get('reserve_adds', 0)
    guard('acquisitions', type(remaining) is int and remaining >= 1 + (reserve or 0),
          f"{remaining} matchup acquisitions remaining; add-path-v1 reserve {reserve}")
    lock = plan.get('lock') or {}
    guard('lock_open', lock.get('state') == 'open' and lock.get('earliest_effective_date') == as_of,
          f"Roster lock {lock.get('state')} (deadline {lock.get('deadline')})")
    plan_gain = (plan.get('plan') or {}).get('gain')
    incremental = (min(value['points'], plan_gain) if value is not None and type(plan_gain) in (int, float) else None)
    guard('min_gain', incremental is not None and incremental >= cfg['min_gain'],
          f"Incremental expected credited points {incremental} (step {None if value is None else value['points']}, "
          f"plan {plan_gain}); minimum {cfg['min_gain']}")
    x08 = (plan.get('plan') or {}).get('pool_x08_gain')
    reduced = step_value(roster, step, days, payload, now, shrink, scale=.8)
    sensitive = (type(x08) in (int, float) and math.isfinite(x08) and x08 > 0
                 and not (plan.get('sensitivity_truncated') or {}).get('pool_x08_gain')
                 and reduced is not None and reduced['points'] > 0)
    guard('pool_x08', sensitive, f"80% pool: plan {x08}, step {None if reduced is None else reduced['points']}"
          + (f" ({plan.get('sensitivity_reasons', {}).get('pool_x08_gain')})" if x08 is None else ''))
    # Pundit evidence may block a swap or change which qualifying swap is chosen, never authorize one:
    # with every adjustment zeroed on both sides, the step must still clear min_gain and the 80% pool.
    plain = lambda card: {**card, 'projection': card.get('projection_pre_pundit', card.get('projection'))}
    if any(c.get('pundit_adjustment') for c in roster) or step['add'].get('pundit_adjustment'):
        bare, bare_step = [plain(p) for p in roster], {**step, 'add': plain(step['add'])}
        full = step_value(bare, bare_step, days, payload, now, shrink)
        low = step_value(bare, bare_step, days, payload, now, shrink, scale=.8)
        bare_gain = (min(full['points'], plan_gain) if full is not None and type(plan_gain) in (int, float)
                     else None)
        guard('without_pundit', bare_gain is not None and bare_gain >= cfg['min_gain']
              and low is not None and low['points'] > 0,
              f"With pundit adjustments zeroed: incremental {bare_gain} (minimum {cfg['min_gain']}), "
              f"80% pool step {None if low is None else low['points']} (must stay > 0)")
    else:
        guard('without_pundit', True, 'No pundit adjustment on the roster or the add')
    # fraud-watch-v1 blocks fragile adds; its discount already sits in the add's projection.
    fragility = max(step['add'].get('fragility') or 0.0, card.get('fragility') or 0.0)
    guard('fraud_watch', fragility < FRAUD_BLOCK and not card.get('fraud_blocked') and not step['add'].get('fraud_blocked'),
          f"Add fragility {fragility} (block at {FRAUD_BLOCK}); value x {card.get('fraud_factor', 1.0)}")
    # stream-worth-v1.1 (owner 2026-11-21, starts rule off by default 2026-11-22); an exact approved plan step is
    # the owner's own yes. `--stream-worth off` drops both rules, `on` restores the starts rule.
    # stream-worth-v1.2 `since` (owner switch 2026-11-26) reads the same games less the ones his team change or
    # finished OUT spell explains.
    worth = cfg.get('stream_worth', 'health')
    health = card.get('stream_health') or {}
    if worth == 'since':
        since = health.get('since') or {}
        guard('stream_healthy', approved or bool(since.get('ok')), since_reason(since))
    else:
        guard('stream_healthy', worth == 'off' or approved or bool(health.get('ok')),
              f"Played {health.get('played')} of his team's {health.get('team_games')} games in {OBSERVED_DAYS} days "
              f"(need {STREAM_PLAYED_SHARE:.0%}) and {'played' if health.get('played_last') else 'missed or unknown'} the latest")
    starts = len(step.get('credited_games') or [])
    guard('stream_starts', worth != 'on' or approved or starts >= STREAM_MIN_STARTS,
          f"{starts} credited starts while held in the plan (need {STREAM_MIN_STARTS})")
    bias_ok = (fa_bias or {}).get('status') == 'ok'
    guard('fa_bias', bias_ok,
          (f"FA projections corrected by {fa_bias['bias']} pts/game (n={fa_bias['n']}, {fa_bias['dates']} dates)"
           if bias_ok else f"FA bias history thin (n={(fa_bias or {}).get('n')}, dates={(fa_bias or {}).get('dates')}; "
           f"need {FA_BIAS_MIN_GAMES} and {FA_BIAS_MIN_DATES}); FA inputs uncorrected"
           + ('; live would refuse' if mode == 'shadow' else '')),
          blocks=mode != 'shadow')
    guard('run_cap', True, f'At most {PER_RUN_CAP} transaction per run')
    used = history['shadow_today' if mode == 'shadow' else 'live_today']
    guard('daily_cap', used < cfg['daily_cap'], f"{used} of {cfg['daily_cap']} {mode} transactions today")
    result['gain'] = {'incremental': incremental, 'step': None if value is None else value['points'],
                      'plan': plan_gain, 'credited_starts': None if value is None else value['credited_starts'],
                      'keep_cost_step': step['drop'].get('keep_cost', 0), 'keep_cost_spent': spent,
                      'pool_x08_plan': x08, 'pool_x08_step': None if reduced is None else reduced['points']}
    failed = next((g for g in guards if not g['ok'] and g['blocks']), None)
    if failed:
        return stop('skip', f"{failed['name']}: {failed['detail']}")
    result.update(action='swap', reason='All guards passed.')
    return result


def fresh_guards(store, account_id, acquisitions, reserve):
    """Rechecked on swap's fresh revalidation reads, immediately before the POST.

    Returns (status, reason) to abort, or None. A kill switch or halt that
    appeared during revalidation aborts as itself; a short counter refuses.
    """
    if killed():
        return 'killed', 'Kill-switch file appeared during revalidation; nothing submitted.'
    if halt_state(store, account_id)['halted']:
        return 'halted', 'Halted during revalidation; nothing submitted.'
    cap, used = (acquisitions or {}).get('cap'), (acquisitions or {}).get('used')
    number = lambda v: type(v) in (int, float) and math.isfinite(v)
    remaining = cap - used if number(cap) and number(used) else None
    if not (acquisitions or {}).get('verified') or remaining is None or remaining < 1 + (reserve or 0):
        return 'refused', (f'Fresh acquisition counter shows {remaining} remaining; '
                           f'need 1 + add-path-v1 reserve {reserve or 0}')
    return None


def explain(decision, holds_row, through):
    """Short notification text: what changed, why and the expected gain."""
    step, gain = decision['step'], decision['gain']
    drop = next((p for p in holds_row['players'] if p['id'] == step['drop']['id']), {})
    return (f"Add {step['add']['name']}, drop {step['drop']['name']}: {gain['credited_starts']:+d} credited starts, "
            f"+{gain['incremental']:.1f} expected credited pts through {through} "
            f"(80% pool +{gain['pool_x08_step']:.1f}). {step['drop']['name']}: {drop.get('reason', 'not held')}")


def notify(message, *, title='Courtside autopilot'):
    # Pass strings as argv; never interpolate them into AppleScript code.
    script = 'on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run'
    try:
        return subprocess.run(['osascript', '-e', script, message, title], capture_output=True,
                              text=True, timeout=10).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


# -- owner report and watchdog ------------------------------------------------

def status(store, now):
    """CLI view: the owner report plus the kill-switch path and unresolved swaps."""
    result = {**report(store, now=now), 'kill_file': str(kill_path())}
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) == 1:
        rest = rest_read(store.db, *accounts[0], now, enabled=config(store)['rest_risk'] == 'on')
        result['rest_risk'] = {k: v for k, v in rest.items() if k != 'factors'}
        result['approved_plan'] = approved_plan(store, accounts[0][0], now)
        acknowledged = halt_state(store, accounts[0][0])['acknowledged_swap_seq']
        result['unresolved_swaps'] = unresolved_swaps(store, accounts[0][0], acknowledged)
    return result


def today_summary(store, account_id, day):
    runs = [r for r in entries(store, account_id, ('run',)) if pacific_date(r['recorded_at']) == day]
    decisions = [{k: r.get(k) for k in ('recorded_at', 'mode', 'status', 'reason', 'step', 'gain', 'attempt_id')}
                 for r in runs if r.get('status') in {'shadow_swap', 'swapped', 'halted'} or r.get('step')]
    return {'date': day, 'runs': len(runs),
            'statuses': {s: sum(r.get('status') == s for r in runs) for s in sorted({r.get('status') for r in runs})},
            'transactions': sum(r.get('status') == 'swapped' for r in runs),
            'shadow_swaps': sum(r.get('status') == 'shadow_swap' for r in runs),
            'decisions': decisions, 'latest': ({k: runs[-1].get(k) for k in ('recorded_at', 'status', 'reason')}
                                               if runs else None)}


def report(store, *, now=None):
    """Owner-only, read-only state for /api/watchdog. No ESPN reads."""
    now = now or datetime.now(timezone.utc)
    try:
        cfg = config(store)
    except ConfigError:
        cfg = {'mode': 'invalid'}
    accounts = store.db.execute('SELECT id FROM accounts').fetchall()
    result = {'version': VERSION, 'mode': cfg['mode'], 'killed': killed(), 'owner_only': True, 'read_only': True,
              'thresholds': {k: cfg.get(k) for k in DEFAULTS if k != 'mode'}, 'pins': cfg.get('pins'),
              'halt': None, 'hold_list': None, 'latest_diff': None, 'today': None,
              'denylist': denylist(store, now)}
    if len(accounts) != 1:
        return result
    account_id = accounts[0][0]
    latest = latest_hold_list(store, account_id)
    if latest:
        result['hold_list'] = {k: latest[k] for k in ('seq', 'computed_at', 'bar', 'margin', 'replacement',
                                                         'projection_source')}
        result['hold_list']['holds'] = [{k: p[k] for k in ('id', 'name', 'value', 'basis', 'reason')}
                                        for p in latest['players'] if p['hold']]
        result['hold_list']['droppable'] = [{k: p.get(k) for k in ('id', 'name', 'value', 'rotating', 'reason')}
                                            for p in latest['players'] if not p['hold']]
        result['hold_list']['rotating'] = latest.get('rotating')
    return {**result, 'halt': halt_state(store, account_id), 'latest_diff': latest_diff(store, account_id),
            'today': today_summary(store, account_id, now.astimezone(PT).date().isoformat())}


# -- go-live readiness (read-only) ---------------------------------------------

# readiness-v2 (owner, 2026-11-10): a code change resets the shadow-run count only when it touches
# the executor or the transaction module. Edits elsewhere are covered by behaviour tests instead.
FINGERPRINT_FILES = ('courtside/autopilot_live.py', 'espn/roster_swap.py')


def code_fingerprint(root=None):
    """The executor's and the transaction module's source, hashed. The autopilot config is
    fingerprinted separately (config_fingerprint); no other module counts."""
    backend = Path(root) if root else Path(__file__).resolve().parents[1]
    digest = hashlib.sha256()
    for rel in FINGERPRINT_FILES:
        digest.update(rel.encode() + b'\0' + (backend / rel).read_bytes() + b'\0')
    return {'sha256': digest.hexdigest()[:16], 'files': len(FINGERPRINT_FILES)}


def config_fingerprint(cfg):
    return hashlib.sha256(json.dumps(cfg, sort_keys=True).encode()).hexdigest()[:16]


def store_path():
    """storage.data_dir's path, without creating or chmodding the directory."""
    return Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside')) / 'courtside.sqlite3'


def readiness(store, now, *, code=None, kill_file=None):
    """readiness-v2, the gate before `courtside autopilot --mode live`. Reads SQLite and checks
    the kill-switch file only: no writes, ESPN reads or model calls. Accepts a read-only connection."""
    db = _db(store)
    kill_file = Path(kill_file or store_path().parent / KILL_FILE)
    checks = []
    result = {'version': READINESS_VERSION, 'as_of': now.isoformat(), 'read_only': True, 'ready': False,
              'checks': checks}

    def check(name, ok, detail):
        checks.append({'name': name, 'ok': bool(ok), 'detail': detail})

    accounts = db.execute('SELECT id FROM accounts').fetchall()
    if len(accounts) != 1:
        check('account', False, f'{len(accounts)} connected accounts; readiness needs exactly one')
        return result
    account_id = accounts[0][0]
    saved = db.execute('SELECT payload FROM preferences WHERE key=?', (CONFIG_KEY,)).fetchone()
    try:
        cfg = parse(json.loads(saved[0]) if saved else {})
    except (ConfigError, ValueError):
        cfg = None
    code = code or code_fingerprint()
    runs = entries(db, account_id, ('run',))
    changes = entries(db, account_id, ('config',))
    since = changes[-1] if changes else None
    # Any run on other code or config, killed runs included, is a boundary, and a missing or unknown
    # hash counts as other: a rollback from A to B and back to A counts only the runs after B.
    key = (code['sha256'], config_fingerprint(cfg) if cfg is not None else None)
    marks = [r for r in runs if None in key or (r.get('code'), r.get('config')) != key]
    marks += [since] if since else []
    change = max(marks, key=lambda r: r['seq']) if marks else None
    current = [r for r in runs if r['seq'] > (change or {}).get('seq', 0)]
    shadow = [r for r in current if r.get('mode') == 'shadow' and r.get('authorization') != 'approved_plan']
    failed = [r for r in shadow if r.get('status') in READY_FAILURES or r.get('would_halt')]
    counted = [r for r in shadow if r.get('hold_list_seq') and r not in failed]
    days = {pacific_date(r['recorded_at']) for r in counted}
    latest = runs[-1] if runs else None

    bias = next((r['fa_bias'] for r in reversed(runs) if r.get('fa_bias')), None) or {}
    check('fa_bias', bias.get('status') == 'ok',
          f"Latest run: FA projections corrected by {bias.get('bias')} pts/game (n={bias.get('n')}, "
          f"{bias.get('dates')} dates)" if bias.get('status') == 'ok' else
          f"Latest run: FA bias {bias.get('status') or 'never computed'} (n={bias.get('n')}, dates={bias.get('dates')}; "
          f"need {FA_BIAS_MIN_GAMES} and {FA_BIAS_MIN_DATES}); live would refuse every swap")
    state = halt_state(db, account_id)
    unresolved = unresolved_swaps(db, account_id, state['acknowledged_swap_seq'])
    problems = []
    if failed:
        kinds = sorted({'would halt' if r.get('would_halt') else r['status'] for r in failed})
        problems.append(f"{len(failed)} failed ({', '.join(kinds)})")
    if unresolved:
        problems.append(f'{len(unresolved)} unresolved swap events')
    check('shadow_runs', len(counted) >= READY_RUNS and len(days) >= READY_DAYS and not problems,
          f"{len(counted)} of {READY_RUNS} shadow runs over {len(days)} of {READY_DAYS} Pacific days since the last "
          f"change to {' or '.join(Path(f).name for f in FINGERPRINT_FILES)} or the config (code {code['sha256']}; last change "
          f"{change['recorded_at'][:16] if change else 'never'})"
          + (f"; {'; '.join(problems)}" if problems else ''))
    evaluated = [r for r in counted if (r.get('plan') or {}).get('pool_x08_gain') is not None]
    check('planner', evaluated, f"80% pool sensitivity evaluated on {len(evaluated)} of {len(counted)} counted runs")
    check('injury_feed', (latest or {}).get('injury_feed') == 'ok',
          f"Latest run {latest['recorded_at'][:16]} ({latest.get('status')}): injury feed "
          f"{latest.get('injury_feed') or 'not read'}" if latest else 'No autopilot runs')
    hold = latest_hold_list(db, account_id)
    by_latest = bool(hold and latest and latest.get('hold_list_seq') == hold['seq'])
    hours = (now - datetime.fromisoformat(hold['computed_at'])).total_seconds() / 3600 if hold else None
    check('hold_list', by_latest and hours <= HOLD_FRESH_HOURS,
          f"Hold list {hold['seq']} computed {hours:.1f} h ago {'by' if by_latest else 'not by'} the latest run; "
          f"fresh means the latest run's, under {HOLD_FRESH_HOURS} h old" if hold else 'No hold list computed')
    check('mode', cfg is not None and cfg['mode'] == 'shadow',
          f"Mode {cfg['mode']}" if cfg is not None else 'Autopilot config invalid')
    stops = ([f'kill switch present ({kill_file})'] if kill_file.exists() else []) + \
        ([f"halted since {state['since'][:16]}: {state['reason']}"] if state['halted'] else [])
    check('halt', not stops, '; '.join(stops) if stops else 'No kill switch and no active halt')
    result['ready'] = all(c['ok'] for c in checks)
    return result


def readiness_report(now, path=None):
    """CLI entry: opens the store read-only, so a readiness check cannot write."""
    import sqlite3
    path = Path(path or store_path())
    unready = lambda detail: {'version': READINESS_VERSION, 'as_of': now.isoformat(), 'read_only': True,
                              'ready': False, 'checks': [{'name': 'store', 'ok': False, 'detail': detail}]}
    if not path.is_file():
        return unready(f'No store at {path}')
    try:
        db = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=5)
        try:
            return readiness(db, now, kill_file=path.parent / KILL_FILE)
        finally:
            db.close()
    except sqlite3.Error as error:
        return unready('Store unreadable: ' + type(error).__name__)


def watchdog_failures(store, now, spec, *, in_season, installed_at):
    """Token-free; halts always alert, missing runs only for slots after install."""
    from .watchdog import deadline
    now = now.astimezone(PT)
    messages = []
    for (account_id,) in store.db.execute('SELECT id FROM accounts').fetchall():
        state = halt_state(store, account_id)
        if state['halted']:
            messages.append(f"Autopilot halted since {state['since'][:16]}: {state['reason']}")
        if not (in_season and installed_at):
            continue
        every = entries(store, account_id, ('run',))
        runs = [r for r in every if pacific_date(r['recorded_at']) == now.date().isoformat()]
        stamps = [datetime.fromisoformat(r['recorded_at']).astimezone(PT) for r in runs]
        slots = [deadline(now.date(), s) for s in spec['slots']]
        bounds = slots[1:] + [deadline(now.date() + timedelta(days=1), '00:00')]
        # launchd cannot fire a slot that passed before the first install. Plist
        # mtime moves on a reinstall, so it only counts before any earlier-day run.
        first_day = not any(pacific_date(r['recorded_at']) < now.date().isoformat() for r in every)
        since = installed_at if first_day else slots[0]
        missing = [s.strftime('%H:%M') for s, end in zip(slots, bounds)
                   if s >= since and now >= s + timedelta(minutes=spec['grace_minutes'])
                   and not any(s <= t < end for t in stamps)]
        if len(missing) > 3:  # Every 15 minutes: a day's outage names its span, not each slot.
            messages.append(f"Missing autopilot runs in {len(missing)} slots, {missing[0]}-{missing[-1]} PT")
        elif missing:
            messages.append(f"Missing autopilot run after {', '.join(missing)} PT")
        errors = [r for r in runs if r.get('status') == 'error']
        if errors:
            messages.append(f"Autopilot read errors today: {len(errors)} (latest: {errors[-1].get('reason')})")
    if not messages:
        return {}
    return {'autopilot': {'message': '; '.join(messages), 'fix': spec['fix']}}
