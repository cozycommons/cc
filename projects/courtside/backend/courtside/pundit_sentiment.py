"""Points-league creator sentiment, for display and market research only."""
import re
from datetime import timedelta

from . import pundits

VERSION = 'pundit-sentiment-v1'
WINDOW_DAYS = 5
HALF_LIFE = 2.5
HYPE = {'add', 'stream', 'buy'}
SELL = {'sell', 'drop'}

# McBride's NBA bio and Walter's 28.6 FPTS/game in the saved lines before the take.
_DISPLAY_ALIASES = {'deuce mcbride': 'Miles McBride', 'jacobi walker': "Ja'Kobe Walter"}

_CATEGORY = re.compile(
    r"\b(?:(?:9|nine)[ -]?cat(?:egor(?:y|ies))?|category[ -]only|"
    r"category (?:league|appeal|profile|production|fit|specialist|rank|contributions)|"
    r"categories? (?:only|format)|punt(?:s|ing)?|"
    r"(?:field goal|free throw) percentage|"
    r"(?:field goals?|free throws?) (?:hurt|drag|are ugly)|"
    r"(?:steals?|blocks?|threes?|assists?|rebounds?) (?:specialist|streamer|option|add|need|fix|pick)|"
    r"pair with efficient players)\b|\b(?:fg|ft)%",
    re.IGNORECASE)
_POINTS = re.compile(
    r"\b(?:fpts|fantasy points|points[ -]league(?:s)?|points (?:rank|scoring|format))\b",
    re.IGNORECASE)
_CATEGORY_SLANT = re.compile(
    r"more categor\w* than points|category appeal exceeds|"
    r"(?:9|nine)[ -]?cat rank exceeds points rank", re.IGNORECASE)


def category_only(take):
    """Use stated reasoning. Counting stats and ordinary shooting splits alone are ambiguous."""
    reason = take.get('reason') or ''
    labels = ' '.join(m.get('label') or '' for m in take.get('mechanisms', ()) if m['id'] == 'other')
    if _CATEGORY_SLANT.search(reason) or _CATEGORY_SLANT.search(labels):
        return True
    return bool((_CATEGORY.search(reason) or _CATEGORY.search(labels))
                and not (_POINTS.search(reason) or _POINTS.search(labels)))


def resolve_for_display(db, rows):
    """Retry unresolved identities with the current index. Preserve the original take journal."""
    names = {t['player_name'] for t in rows if not t.get('player_id') and pundits.usable(t)}
    if not names:
        return rows
    index = pundits.player_index(db)
    resolved = {}
    for name in names:
        key = pundits.normalize(name)
        canonical = _DISPLAY_ALIASES.get(key) if key not in index else None
        if canonical and len(index.get(pundits.normalize(canonical), {})) == 1:
            match = pundits.resolve(canonical, index)
            resolved[name] = {**match, 'resolution': 'alias', 'canonical_name': canonical}
        else:
            resolved[name] = pundits.resolve(name, index)
    return [t if t.get('player_id') or not pundits.usable(t) else {**t, **resolved[t['player_name']]} for t in rows]


def summarize(rows, now, *, sources=None, include_holds=False, viewpoints=None):
    """Summarize latest eligible calls from each creator. Neutral holds can supersede hype."""
    now = pundits.utc(now)
    earliest = now - timedelta(days=WINDOW_DAYS)
    latest = {}
    viewpoints = viewpoints or {}
    for take in rows:
        pid = take.get('player_id')
        published = pundits.utc(take['published_at'])
        observed = pundits.utc(take['observed_at'])
        if (not pid or not earliest < published <= now or observed > now or take.get('origin') == 'seed'
                or not pundits.usable(take) or category_only(take)):
            continue
        key = (pid, viewpoints.get(take['creator'], take['creator']))
        order = (published, observed, take.get('seq', 0))
        if key not in latest or order > latest[key][0]:
            latest[key] = (order, take)
    listed = pundits.listed_creators(sources)
    players = {}
    for (pid, _), (order, take) in sorted(latest.items()):
        creator = take['creator']
        stance = take['stance']
        side = 'hype' if stance in HYPE or (include_holds and stance == 'hold') else 'sell' if stance in SELL else None
        if side is None:
            continue
        row = players.setdefault(pid, {'name': take.get('canonical_name') or take['player_name'],
                                       'hype': [], 'sell': [],
                                       'weighted_hype': 0.0, 'weighted_sell': 0.0})
        weight = 2 ** (-(now - order[0]).total_seconds() / (86400 * HALF_LIFE))
        row[side].append({'creator': creator, 'unlisted': creator not in listed, 'stance': take['stance'],
                          'published_at': take['published_at'], 'url': take.get('url')})
        row[f'weighted_{side}'] += weight
    for row in players.values():
        row.update(version=VERSION, window_days=WINDOW_DAYS,
                   net=row['weighted_hype'] - row['weighted_sell'])
    return players


def report(db, now=None, **options):
    now = pundits.utc(now or pundits.now_utc())
    recent = [t for t in pundits.takes(db, as_of=now)
              if pundits.utc(t['published_at']) > now - timedelta(days=WINDOW_DAYS)]
    return summarize(resolve_for_display(db, recent), now, **options)


def text(players, limit=12):
    rows = sorted(players.values(), key=lambda p: (-p['net'], p['name']))
    lines = [f'Pundit sentiment · last {WINDOW_DAYS} days · unproven market context']
    for p in rows[:limit]:
        def names(side):
            return ', '.join(c['creator'] + (' (unlisted)' if c['unlisted'] else '') for c in p[side])
        calls = ' · '.join(f"{label} {len(p[side])} ({names(side)})"
                           for side, label in (('hype', 'hype'), ('sell', 'sell')) if p[side])
        lines.append(f"  {p['name']}: {calls} · weighted net {p['net']:+.2f}")
    return '\n'.join(lines if rows else lines + ['  No current calls.'])
