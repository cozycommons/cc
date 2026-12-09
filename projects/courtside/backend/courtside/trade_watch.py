"""trade-watch-v1 (owner 2026-11-13): an owner trade idea held until its target is back on normal minutes.

"How do we get Mobley though? ... keep an eye on [it] as a monitor." The owner adds one exact package
(`courtside trades --watch --partner --give --get`); the out-starter job re-reads saved data every run (latest
season-replay rosters for membership and ESPN injury status, breakout box lines for minutes; no ESPN reads)
and moves each watch through:

    gone              the get player left the partner's roster, or the give player left ours
    waiting: injured  the get player is OUT/DTD, fewer than GAMES_BACK games since his last absence, or
                      our give player is OUT
    waiting: minutes  his mean minutes since the absence are under NORMAL of his mean before it
    ready             otherwise

The absence is the latest of his last DNP box line and the last saved roster that listed him injured;
"before" is every played game earlier than that, so the baseline is his season to date, not one stint.
On ready or gone the trade whatif reruns on saved data and its comparison is stored for display. One ntfy push
per status change, names and status only (ntfy is external: never values, minutes or bars).

It authorizes nothing and has no execution path; trades stay manual. Display only: the CLI, the out-starter
job and the Plan tab read it; no forecast, lineup, autopilot, trade gate or publish path does.
"""
import json
import urllib.request
from datetime import datetime, timezone

from . import out_starter, wire_watch

VERSION = 'trade-watch-v1'
KEY = 'trade_watches'
GAMES_BACK = 2
NORMAL = 0.9
INJURED = {'OUT', 'DAY_TO_DAY', 'INJURY_RESERVE', 'SUSPENSION'}
GIVE_BLOCKED = {'OUT', 'INJURY_RESERVE', 'SUSPENSION'}


class Unavailable(ValueError):
    pass


def _account(store):
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        raise Unavailable('One connected account is required.')
    return accounts[0]


def _saved(store):
    return store.get_preference(KEY, {'next_id': 1, 'watches': []})


def _time(value):
    return datetime.fromisoformat(str(value).replace('Z', '+00:00'))


def _surname(name):
    return name.split(' ')[-1] if name else name


def _find(players, wanted, side):
    from .whatif import Unavailable as Missing, find
    try:
        return find(players, wanted)
    except Missing as error:
        raise Unavailable(f'{side}: {error}') from error


def _context(store):
    aid, season = _account(store)
    stamp, teams = wire_watch.rosters(store.db, aid, season)
    if not teams:
        raise Unavailable('No saved league rosters (season replay) yet.')
    ours = wire_watch._bench(store.db, aid, season).get('our_team_id')
    if ours is None:
        raise Unavailable('No trade workbench snapshot: run `courtside trades` first.')
    return {'account': (aid, season), 'rosters_at': stamp, 'teams': {t['id']: t for t in teams}, 'ours': ours}


def games(db, account_id, season, player_id, now):
    """[(tipoff, minutes, dnp)] from breakout box lines observed by now, oldest first."""
    rows = []
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='breakout_games'").fetchone():
        return rows
    for raw, in db.execute('SELECT payload FROM breakout_games WHERE account_id=? AND season=? AND player_id=?',
                           (account_id, season, player_id)):
        g = json.loads(raw)
        if g.get('unreadable') or not g.get('tipoff'):
            continue
        try:
            tip, seen = _time(g['tipoff']), _time(g.get('observed_at') or g['tipoff'])
        except (TypeError, ValueError):
            continue
        if seen > now:
            continue
        played = not g.get('dnp') and (g.get('minutes') or 0) > 0
        rows.append((tip, g.get('minutes') or 0, not played))
    return sorted(rows)


def evaluate(watch, teams, ours, rosters_at, box):
    """(status, detail) for one watch: pure, from the saved rosters and the get player's box lines.

    detail carries the new last_injured_at, which the caller keeps on the watch between runs."""
    mine = {p['id']: p for p in (teams.get(ours) or {}).get('players') or []}
    theirs = {p['id']: p for p in (teams.get(watch['partner']['id']) or {}).get('players') or []}
    give, get = mine.get(watch['give']['id']), theirs.get(watch['get']['id'])
    last_injured = watch.get('last_injured_at')
    if get and get.get('injury') in INJURED and rosters_at and (not last_injured or rosters_at > last_injured):
        last_injured = rosters_at
    misses = [tip for tip, _, missed in box if missed]
    marks = [m for m in (misses[-1] if misses else None, _time(last_injured) if last_injured else None) if m]
    absence = max(marks) if marks else None
    before = [m for tip, m, missed in box if not missed and (absence is None or tip < absence)]
    back = [m for tip, m, missed in box if not missed and absence is not None and tip > absence]
    pre = sum(before) / len(before) if before else None
    post = sum(back) / len(back) if back else None
    detail = {'last_injured_at': last_injured, 'absence_at': absence.isoformat() if absence else None,
              'injury': get.get('injury') if get else None, 'give_injury': give.get('injury') if give else None,
              'games_back': len(back), 'minutes_before': round(pre, 1) if pre is not None else None,
              'minutes_back': round(post, 1) if post is not None else None,
              'ratio': round(post / pre, 3) if pre and post is not None else None}
    if not get:
        return 'gone', {**detail, 'reason': f"{watch['get']['name']} left the partner's roster"}
    if not give:
        return 'gone', {**detail, 'reason': f"{watch['give']['name']} left our roster"}
    if get.get('injury') in INJURED:
        return 'waiting: injured', {**detail, 'reason': f"{watch['get']['name']} is {get['injury']}"}
    if give.get('injury') in GIVE_BLOCKED:
        return 'waiting: injured', {**detail, 'reason': f"{watch['give']['name']} is {give['injury']}"}
    if absence is not None and len(back) < GAMES_BACK:
        return 'waiting: injured', {**detail, 'reason': f"{len(back)} of {GAMES_BACK} games back"}
    if pre and absence is not None and (post is None or post < NORMAL * pre):
        return 'waiting: minutes', {**detail, 'reason': f"minutes {post:.1f} vs {NORMAL:.0%} of {pre:.1f}"}
    return 'ready', {**detail, 'reason': 'back on normal minutes'}


def message(watch, status):
    """(title, text): names and status only; ntfy is external, so no values, minutes or bars."""
    get, give = watch['get']['name'], watch['give']['name']
    pair = f"{_surname(give)} for {_surname(get)}"
    text = {
        'ready': f"Trade watch: {get} is back on normal minutes. {pair} is ready to review.",
        'gone': f"Trade watch: {watch.get('reason')}. {pair} is off.",
        'waiting: minutes': f"Trade watch: {get} is back, minutes not yet normal. {pair} waits.",
        'waiting: injured': f"Trade watch: {pair} is on hold for injury. It waits.",
    }[status]
    return 'Courtside: trade watch', text


def _whatif(store, watch):
    """The trade whatif comparison on saved data, or the reason it could not run."""
    from . import whatif
    try:
        result = whatif.trade(store, partner=str(watch['partner']['id']), give=[str(watch['give']['id'])],
                              get=[str(watch['get']['id'])], recovery=False)
    except (whatif.Unavailable, KeyError, TypeError, ValueError) as error:
        return {'comparison': 'unavailable', 'reason': str(error), 'captured_at': None, 'lines': []}
    lines = whatif.trade_text(result).splitlines()
    return {'comparison': lines[1], 'caveats': result['price_caveats'],
            'captured_at': result.get('captured_at'), 'lines': lines[:2]}


def _workbench_at(store):
    aid, season = _account(store)
    return wire_watch._bench(store.db, aid, season).get('captured_at')


def refresh(store, watch, ctx, now):
    """Re-evaluate one watch in place; True when its status changed."""
    aid, season = ctx['account']
    box = games(store.db, aid, season, watch['get']['id'], now)
    status, detail = evaluate(watch, ctx['teams'], ctx['ours'], ctx['rosters_at'], box)
    changed = status != watch.get('status')
    watch.update(detail, status=status, checked_at=now.isoformat(), rosters_at=ctx['rosters_at'])
    if changed:
        watch['changed_at'] = now.isoformat()
    stale = status == 'ready' and (watch.get('whatif') or {}).get('captured_at') != _workbench_at(store)
    if status in ('ready', 'gone') and (changed or stale):
        watch['whatif'] = _whatif(store, watch)
    return changed


def add(store, *, partner, give, get, now=None):
    """Save one watch and evaluate it without a push (no change has happened yet)."""
    now = now or datetime.now(timezone.utc)
    ctx = _context(store)
    aid, season = ctx['account']
    names = {t['id']: t['name'] for t in wire_watch._bench(store.db, aid, season).get('teams') or []}
    wanted = str(partner).strip()
    rivals = [t for t in ctx['teams'].values() if t['id'] != ctx['ours']]
    hits = [t for t in rivals if str(t['id']) == wanted] or \
           [t for t in rivals if wanted and wanted.lower() in names.get(t['id'], t.get('name', '')).lower()]
    if len(hits) != 1:
        raise Unavailable(f"{'No' if not hits else 'Ambiguous'} team match for {wanted!r}")
    team = hits[0]
    g = _find(ctx['teams'][ctx['ours']]['players'], give, 'give')
    r = _find(team['players'], get, 'get')
    saved = _saved(store)
    watch = {'id': saved['next_id'], 'version': VERSION, 'created_at': now.isoformat(),
             'partner': {'id': team['id'], 'name': names.get(team['id'], team.get('name'))},
             'give': {'id': g['id'], 'name': g['name']}, 'get': {'id': r['id'], 'name': r['name']}}
    refresh(store, watch, ctx, now)
    watch['notified'] = watch['status']
    saved['watches'].append(watch)
    saved['next_id'] += 1
    store.set_preference(KEY, saved)
    return watch


def remove(store, watch_id):
    saved = _saved(store)
    kept = [w for w in saved['watches'] if w['id'] != watch_id]
    if len(kept) == len(saved['watches']):
        raise Unavailable(f'No trade watch {watch_id}.')
    store.set_preference(KEY, {**saved, 'watches': kept})


def watches(store):
    return _saved(store)['watches']


def run(store, now=None, *, opener=urllib.request.urlopen):
    """The out-starter step: refresh every watch, one push per status change (retried until sent)."""
    now = now or datetime.now(timezone.utc)
    saved = _saved(store)
    if not saved['watches']:
        return {'watches': 0}
    try:
        ctx = _context(store)
    except Unavailable as error:
        return {'watches': len(saved['watches']), 'blocked': str(error)}
    pushes = []
    for watch in saved['watches']:
        refresh(store, watch, ctx, now)
        if watch['status'] != watch.get('notified'):
            title, text = message(watch, watch['status'])
            sent = out_starter.push(title, text, priority='default', opener=opener)
            if sent:
                watch['notified'] = watch['status']
            pushes.append('sent' if sent else 'failed')
    store.set_preference(KEY, saved)
    return {'watches': len(saved['watches']), 'statuses': [w['status'] for w in saved['watches']],
            'push': 'failed' if 'failed' in pushes else 'sent' if pushes else None}


def view(store):
    """The Plan tab's rows: stored state from the last out-starter run, no computation."""
    rows = [{k: w.get(k) for k in ('id', 'partner', 'give', 'get', 'status', 'reason', 'injury', 'games_back',
                                   'minutes_before', 'minutes_back', 'ratio', 'checked_at', 'changed_at')}
            | {'comparison': (w.get('whatif') or {}).get('comparison') if w.get('status') == 'ready' else None,
               'caveats': (w.get('whatif') or {}).get('caveats') or [] if w.get('status') == 'ready' else []}
            for w in watches(store)]
    return {'version': VERSION, 'normal': NORMAL, 'games_back': GAMES_BACK, 'rows': rows}


def text(rows):
    if not rows:
        return 'No trade watches. Add one: courtside trades --watch --partner NAME --give NAME --get NAME'
    lines = []
    for w in rows:
        ratio = f"{w['ratio']:.0%} of pre-absence minutes" if w.get('ratio') is not None else 'minutes ratio unknown'
        lines.append(f"#{w['id']} {w['give']['name']} for {w['get']['name']} ({w['partner']['name']}): {w['status']}"
                     f" · {w.get('reason')} · {w.get('games_back', 0)} games back · {ratio}")
        lines += [f"    {line}" for line in (w.get('whatif') or {}).get('lines') or []]
    lines.append(f"{VERSION} · display only, authorizes nothing · ready = ACTIVE, {GAMES_BACK}+ games back, "
                 f"minutes at {NORMAL:.0%}+ of before")
    return '\n'.join(lines)
