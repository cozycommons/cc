"""sanity-v1: the checks a skeptical owner asks of one add and one drop (owner, 2026-11-14). Display only.

"Is waivers something I can rely on and were we confident in who we are dropping and adding? And is Jordan
Poole even good I thought he was known as a fraud?" Each side gets one line: fraud watch (fragility and
flags), role-v1 (trend and cause), news watch (class, alert, ESPN conflict) and ESPN status, waivers or free
agent, a re-add of someone we dropped in the last 30 days, a drop's recent form against his season (owner
2026-11-25: caution when hot or at 25+/g over 14 days, the drops rivals pick up), back-to-back second nights in the window (shown,
not flagged: rest-risk-v2 already prices them), and
whether the price is ESPN's projection corrected, ESPN's alone or the unproven recent-form fallback. A verdict
closes it: `blocked` (a hard rule: fraud watch at or above autopilot.FRAUD_BLOCK, an owner-denied add, a
guarded hold, hold pin or same-day add as the drop), `caution` (any soft flag) or `clean`.

Every input is a saved local read (SQL tables, Radar's snapshot, the cached schedule); nothing here changes a
plan, a price or a guard. The only decision rule it names is fraud watch's, which the planners apply
themselves (autopilot.fraud_blocks).
"""
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

VERSION = 'sanity-v1'
READD_DAYS = 30
TRADE_VALUE = 1.5  # FPTS/g past par: value-read's fair-price band.
# Hot form on a drop (owner 2026-11-25: "We really need to be cautious of hot last 5 drops"): last 5 played
# games within 15 days (observed-v1's window) at least 20% and 3 points over his season. A hot run lands about
# halfway back toward the season (rotation-signals #2, role-growth-v1), and drops at RIVAL_FORM+ over 14 days
# went to a rival most of the time (waivers-v1, `courtside streaming --waivers`: 63% within 7 days on 11-25).
HOT_SHARE, HOT_POINTS, FORM_DAYS, RIVAL_FORM = .20, 3.0, 15, 25.0
PACIFIC = ZoneInfo('America/Los_Angeles')
BLOCKED, CAUTION, OK = 'blocked', 'caution', 'ok'
# An add's recent form is trusted only from the role he still holds: the context check reads his last
# CONTEXT_GAMES team games. Box lines land the morning after a game, so an absence row for a game that tipped
# within UNCOLLECTED_HOURS may only be an uncollected line and is left out.
CONTEXT_GAMES, UNCOLLECTED_HOURS = 7, 36


class Context:
    """The saved evidence a request reads once: fraud watch, news, our drops, role box lines (lazily)."""

    def __init__(self, store, saved, days, live, now=None, notes=False):
        from . import autopilot
        self.store, self.saved, self.live = store, saved, live
        if days is None:
            from .analytics_context import cached_schedule
            account = store_account(store.db)
            days = cached_schedule(store, account[1]).get('days') if account else {}
        self.days = days or {}
        self.now = now or datetime.now(timezone.utc)
        self.fraud = autopilot.fraud_read(store.db, self.now)
        self.news = _news(store.db, self.now)
        self.drops = _our_drops(store, saved, self.now)
        self._role = None
        self._role_games = {}
        # RotoWire notes are a network read: on only for callers that ask (whatif), never the server's plan.
        self._notes = {} if notes else None
        self._pundit_minutes = None
        self._form = None

    def form(self, pid):
        if self._form is None:
            try:
                self._form = form_rows(self.store.db, self.now)
            except Exception:  # Display only: no box lines is no form line, never a failed whatif.
                self._form = {}
        return self._form.get(pid)

    def pundit_minutes(self):
        if self._pundit_minutes is None:
            from . import pundit_minutes
            try:
                self._pundit_minutes = pundit_minutes.display(self.store.db, self.now)
            except Exception:  # Shadow display only: a failed read is no pundit line, never a failed whatif.
                self._pundit_minutes = {}
        return self._pundit_minutes

    def role(self, pid):
        from . import role
        if self._role is None:
            account = store_account(self.store.db)
            self._role = role.Live(self.store.db, *account, self.now) if account else False
        if not self._role:
            return None
        row, self._role_games[pid] = self._role.evaluate(pid)
        return row

    def note(self, pid, name=None):
        """RotoWire's latest note on him (player_notes.note), or None when notes are off or there is none."""
        if self._notes is None:
            return None
        if pid not in self._notes:
            from . import player_notes
            self._notes[pid] = player_notes.note(pid, self.now, name)
        return self._notes[pid]

    def role_games(self, pid):
        """His team-game lines (absent games as dnp rows) from the role read, or [] without one."""
        if pid not in self._role_games:
            self.role(pid)
        return self._role_games.get(pid) or []


def store_account(db):
    import sqlite3
    try:
        rows = db.execute('SELECT id,season FROM accounts').fetchall()
    except sqlite3.OperationalError:  # No account table or season: no saved evidence to read.
        return None
    return rows[0] if len(rows) == 1 else None


def form_rows(db, now):
    """{player id: season, last-5 and 14-day FPTS per played game} from saved box lines (breakout_games)."""
    from . import fraud_watch, minutes_trend
    account = store_account(db)
    scoring = fraud_watch.league_scoring(db, *account) if account else None
    if not scoring:
        return {}
    out = {}
    for pid, games in minutes_trend.box_lines(db, *account).items():
        played = [(g['tip'], minutes_trend.points(g['stats'], scoring)) for g in games
                  if not g['dnp'] and g['minutes'] > 0 and g['tip'] < now]
        if not played:
            continue
        recent = [p for t, p in played[-5:] if t >= now - timedelta(days=FORM_DAYS)]
        fortnight = [p for t, p in played if t >= now - timedelta(days=14)]
        out[pid] = {'season': sum(p for _, p in played) / len(played), 'games': len(played),
                    'last5': sum(recent) / len(recent) if recent else None, 'n5': len(recent),
                    'form14': sum(fortnight) / len(fortnight) if fortnight else None}
    return out


def context_check(games, now):
    """Whether an add's recent form comes from the role and health he has now: (level, text) or None.

    Caution when he came off the bench in his latest game after starting 3+ of the 5 before it, missed 2+ of
    his last CONTEXT_GAMES team games, or played at most 2 games since a run of 2+ straight absences. Starter
    flags unknown for a game count as neither.
    """
    def uncollected(g):
        tip = g.get('tip')
        return g.get('dnp') and g.get('observed') is None and tip is not None \
            and tip >= now - timedelta(hours=UNCOLLECTED_HOURS)
    recent = [g for g in games if not uncollected(g)][-CONTEXT_GAMES:]
    if not recent:
        return None
    played = [g for g in recent if not g.get('dnp')]
    missed = len(recent) - len(played)
    notes, worry = [f"played {len(played)} of last {len(recent)} team games"], False
    if missed >= 2:
        worry = True
    if len(played) >= 2 and played[-1].get('starter') is False \
            and sum(g.get('starter') is True for g in played[-6:-1]) >= 3:
        notes.append(f"bench last game after starting {sum(g.get('starter') is True for g in played[-6:-1])} "
                     f"of the {len(played[-6:-1])} before: recent form is from a role he may have lost")
        worry = True
    since = 0
    for g in reversed(recent):
        if g.get('dnp'):
            break
        since += 1
    run = 0
    for g in reversed(recent[:len(recent) - since]):
        if not g.get('dnp'):
            break
        run += 1
    if run >= 2 and since <= 2:
        notes.append(f"{since} game{'s' if since != 1 else ''} back from {run} straight absences")
        worry = True
    if worry:
        notes.append('check why before trusting recent form')
    return (CAUTION if worry else OK), 'form context: ' + ' · '.join(notes)


def form_check(f):
    """A drop's recent form against his season: (level, text) or None without played games."""
    if not f or f['last5'] is None:
        return None
    hot = f['last5'] - f['season'] >= HOT_POINTS and f['last5'] >= f['season'] * (1 + HOT_SHARE)
    rival = (f['form14'] or 0) >= RIVAL_FORM
    text = f"form last {f['n5']} {f['last5']:.1f} vs season {f['season']:.1f}"
    if hot:
        text += ' · hot: expect about halfway back toward his season, not a fluke to cut'
    if rival:
        text += f" · {f['form14']:.1f}/g over 14 days: drops at {RIVAL_FORM:.0f}+ usually go to a rival (streaming --waivers)"
    return (CAUTION if hot or rival else OK), text


def _news(db, now):
    from . import news_watch
    try:
        return news_watch.display(db, now)
    except Exception:  # A missing or older table is no news, never a failed whatif.
        return {}


def _our_drops(store, saved, now):
    """{player id: Pacific date} of our team's drops in the last READD_DAYS days, from saved league activity."""
    return {pid: days[-1] for pid, days in our_drops(store, saved, now, READD_DAYS).items()}


def our_drops(store, saved, now, days=None):
    """{player id: sorted Pacific dates} of our team's drops from saved league activity; days=None is the
    whole season (Plan's pickups mark players we already had, owner 2026-11-18: "just be cautious")."""
    from . import radar
    from .autopilot import PT
    account = store_account(store.db)
    ours = saved.get('our_team')
    if not account or ours is None or not store.db.execute(
            "SELECT 1 FROM sqlite_master WHERE name='league_activity'").fetchone():
        return {}
    cutoff = (now - timedelta(days=days)).timestamp() * 1000 if days is not None else None
    found = {}
    for event in radar.history(store, {'id': account[0], 'season': account[1]}):
        if cutoff is not None and event['date'] < cutoff:
            continue
        for action in event.get('actions') or ():
            if action.get('kind') == 'DROP' and action.get('team_id') == ours:
                day = datetime.fromtimestamp(event['date'] / 1000, timezone.utc).astimezone(PT).date().isoformat()
                found.setdefault(action['player_id'], set()).add(day)
    return {pid: sorted(days_) for pid, days_ in found.items()}


def _second_nights(days, team, start, through):
    from .back_to_back import second_night
    if team is None or not start or not through:
        return []
    out, d = [], date.fromisoformat(start)
    while d.isoformat() <= through:
        if second_night(days, d.isoformat(), team):
            out.append(d.isoformat())
        d += timedelta(days=1)
    return out


def _price(card):
    from .autopilot import FALLBACK_LABEL
    label = card.get('price_label') or ''
    if label == FALLBACK_LABEL:
        return CAUTION, 'unproven fallback price (recent form, no ESPN projection)'
    if label.startswith('unknown'):
        return CAUTION, 'no ESPN projection or recent games: price unknown'
    if card.get('basis') == 'espn':
        return CAUTION, "ESPN's projection only (autopilot's corrected value missing)"
    return OK, "ESPN projection, autopilot-corrected"


def side(ctx, card, kind, *, start, through):
    """One side's checks and verdict. kind is 'add' or 'drop'."""
    from .autopilot import FRAUD_BLOCK
    checks = []

    def check(name, level, text):
        checks.append({'check': name, 'level': level, 'text': text})
    pid = card['id']

    # Fraud watch: a hard rule for an add, information for a drop (rostered players are never discounted).
    row = (ctx.fraud.get('players') or {}).get(pid) if ctx.fraud.get('status') == 'ok' else None
    fragility = row['fragility'] if row else card.get('fragility')
    flags = (row or {}).get('flags') or card.get('fraud_flags') or []
    if ctx.fraud.get('status') != 'ok' and fragility is None:
        check('fraud', OK, f"fraud watch unavailable ({ctx.fraud.get('reason') or 'no run'})")
    elif fragility and fragility >= FRAUD_BLOCK:
        check('fraud', BLOCKED if kind == 'add' else OK,
              f"fraud {fragility:.2f} ≥ {FRAUD_BLOCK} ({', '.join(flags)})" + (': no planner adds him' if kind == 'add' else ''))
    elif fragility:
        check('fraud', CAUTION if kind == 'add' else OK, f"fraud {fragility:.2f} ({', '.join(flags)})")
    else:
        check('fraud', OK, 'fraud 0')

    try:
        role = ctx.role(pid)
    except Exception as error:  # Role is display only; a failed read is unknown, never a blocked whatif.
        role = {'status': 'error', 'reason': type(error).__name__}
    if not role or role.get('status') not in ('ok', 'thin'):
        check('role', OK, 'role unknown')
    elif role['status'] == 'thin' and 'gain' in (role.get('trajectory') or {}):
        # role-v1.1: a label from 3 played games. Informational only: its check found small-sample
        # shrinking roles revert up (docs/role.md), so no caution rides on it.
        t = role['trajectory']
        check('role', OK, f"role {role.get('role') or 'none'}, {t['label']} over {t['played']} games (role-v1.1)"
                          + (f" ({t['cause']})" if t.get('cause') else ''))
    elif role['status'] == 'thin':
        check('role', OK, f"role {role.get('role') or 'none'}, too few games for a trend")
    else:
        trend, why = role.get('trend'), role.get('cause')
        worry = (kind == 'add' and trend == 'shrinking') or (kind == 'drop' and trend == 'growing')
        check('role', CAUTION if worry else OK, f"role {role.get('role')}, {trend}" + (f" ({why})" if why else ''))

    if kind == 'add' and hasattr(ctx, 'role_games'):
        try:
            context = context_check(ctx.role_games(pid), ctx.now)
        except Exception:  # Display only: a failed read is no context line, never a failed whatif.
            context = None
        if context:
            check('context', *context)

    written = ctx.note(pid, card.get('name')) if hasattr(ctx, 'note') else None
    if written:
        when = written['published'].astimezone(PACIFIC).strftime('%m-%d')
        tagged = f" [{', '.join(written['tags'])}]" if written['tags'] else ''
        check('notes', CAUTION if kind == 'add' and written['tags'] else OK,
              f"RotoWire {when}: {written['headline']}{tagged}")

    news = ctx.news.get(pid)
    status = card.get('injury') or 'ACTIVE'
    if news:
        from .news_watch import ALERT
        alert = news.get('status_class') in ALERT or bool(news.get('conflicts_espn'))
        check('news', CAUTION if alert else OK, f"news {news.get('label')}"
              + (f" · {news['minutes_limit']}-minute limit" if news.get('minutes_limit') else '')
              + (' · conflicts with ESPN' if news.get('conflicts_espn') else '') + (' · alert' if alert else ''))
    else:
        check('news', OK, 'news: nothing in 3 days')
    check('espn', CAUTION if kind == 'add' and status != 'ACTIVE' else OK, f"ESPN {status}")

    # pundit-minutes-v1 (shadow): the learned minutes shift of live pundit calls and any borrowed role. Caution
    # when an add's role is borrowed from a teammate back or due back within two weeks, or a drop's minutes are
    # called up by a full minute or more.
    shift = (ctx.pundit_minutes() if hasattr(ctx, 'pundit_minutes') else {}).get(pid)
    if shift:
        from .pundit_minutes import borrowed_soon, line
        soon = kind == 'add' and borrowed_soon(shift, ctx.now)
        check('pundits', CAUTION if soon or (kind == 'drop' and shift['shift'] >= 1.0) else OK,
              line(shift) + (' · borrowed role may end soon' if soon else ''))

    if kind == 'add':
        clears = card.get('clears_at')
        if clears and card.get('waivers') and datetime.fromisoformat(clears) <= datetime.fromisoformat(f"{start}T00:00:00").replace(tzinfo=PACIFIC):
            # Next week's plan: his claim period ends before the step, so it is no claim of ours.
            check('waivers', CAUTION, 'off waivers by then: a free agent only if no team claims him')
        elif card.get('status') == 'WAIVERS' or card.get('waivers'):
            check('waivers', CAUTION, 'on waivers: a claim, not a sure add')
        else:
            check('waivers', OK, 'free agent')
        dropped = ctx.drops.get(pid)
        check('readd', CAUTION if dropped else OK,
              f"re-add: we dropped him {dropped}" if dropped else f"not dropped by us in {READD_DAYS} days")
        if pid in ctx.live.get('denied', ()):
            check('denied', BLOCKED, 'owner-denied add')
    else:
        for key, label in (('guarded', 'guarded hold'), ('pins_hold', 'hold pin'), ('same_day', 'added today')):
            if pid in ctx.live.get(key, ()):
                check('protected', BLOCKED, f"{label}: only the owner drops him")
        # A rival who offered for him values him: trade before cutting.
        from .incoming import LOG_DAYS, offers_for
        try:
            bids = offers_for(ctx.store.db, pid, ctx.now)
        except Exception:  # Display only: a failed read is no offers line, never a failed whatif.
            bids = []
        if bids:
            gets = ', '.join(dict.fromkeys(n for b in bids for n in b['get']))
            check('offers', CAUTION, f"offered for {len(bids)}× in {LOG_DAYS} days ({gets}): trade before you cut")
        # Trade value: the market prices him past our value by more than the roster's par, so a cut throws away
        # what a trade could return. Radar's saved roster priced both ways (tags.market_rows).
        try:
            from . import tags
            account = store_account(ctx.store.db)
            saved = ctx.store.get_preference(f'radar:{account[0]}:{account[1]}', {}) if account else {}
            over = (tags.market_rows(saved, ctx.now).get('rows', {}).get(pid) or {}).get('over')
        except Exception:  # Display only: no market read is no line, never a failed whatif.
            over = None
        if over is not None and over >= TRADE_VALUE:
            check('trade_value', CAUTION, f"the market prices him {over:+.1f}/g over our value past par: trade before you cut")
        form = form_check(ctx.form(pid)) if hasattr(ctx, 'form') else None
        if form:
            check('form', *form)

    nights = _second_nights(ctx.days, card.get('team'), start, through)
    # Information, not a flag: the planners already price second nights with rest-risk-v2's saved run.
    check('b2b', OK, (f"{len(nights)} second night{'s' if len(nights) > 1 else ''} "
                      + ', '.join(date.fromisoformat(d).strftime('%a') for d in nights) + ' (rest risk prices it)')
          if nights else 'no second nights')
    level, text = _price(card)
    check('price', level, text)

    levels = {c['level'] for c in checks}
    verdict = 'blocked' if BLOCKED in levels else 'caution' if CAUTION in levels else 'clean'
    return {'id': pid, 'name': card.get('name'), 'kind': kind, 'checks': checks, 'verdict': verdict,
            'line': f"sanity {kind} {card.get('name')}: " + ' · '.join(c['text'] for c in checks) + f" → {verdict}"}


def stack_check(ctx, add, drop):
    """stack-v1: a drop that leaves PG/SG/SF/PF/C with one healthy player or none once pending moves land."""
    from . import pending_moves
    pending = ctx.saved.get('pending_offers') or []
    roster = ctx.saved.get('roster_review') or []
    if not drop or not roster:
        return None
    thin = pending_moves.thin_positions(roster, pending, add, drop)
    caused = {pos: who for pos, who in thin.items()
              if next((k for k, v in pending_moves.POSITIONS.items() if v == pos), None) in (drop.get('eligible') or ())}
    after = ' after pending moves' if pending else ''
    if not caused:
        return {'check': 'stack', 'level': OK, 'text': f"positions stay covered{after}"}
    text = '; '.join(f"{pos} left with {', '.join(f'{n} ({s})' if s != 'ACTIVE' else n for n, s in who) or 'nobody'}"
                     for pos, who in caused.items())
    return {'check': 'stack', 'level': CAUTION, 'text': f"stack{after}: {text}"}


def pair(ctx, add, drop, *, start, through):
    """{'version', 'add', 'drop'} for one move; a missing side is None."""
    out = {'version': VERSION, 'display_only': True,
           'add': side(ctx, add, 'add', start=start, through=through) if add else None,
           'drop': side(ctx, drop, 'drop', start=start, through=through) if drop else None}
    stack = stack_check(ctx, add, drop) if out['drop'] and isinstance(getattr(ctx, 'saved', None), dict) else None
    if stack:   # The drop side carries it: the drop is what thins the position.
        d = out['drop']
        d['checks'].append(stack)
        levels = {c['level'] for c in d['checks']}
        d['verdict'] = 'blocked' if BLOCKED in levels else 'caution' if CAUTION in levels else 'clean'
        d['line'] = f"sanity drop {d['name']}: " + ' · '.join(c['text'] for c in d['checks']) + f" → {d['verdict']}"
    return out


def lines(result):
    block = (result or {}).get('sanity') or {}
    return [block[k]['line'] for k in ('add', 'drop') if block.get(k)]
