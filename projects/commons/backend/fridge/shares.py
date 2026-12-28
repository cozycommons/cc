import json
import re
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

GAMES = json.loads(Path(__file__).with_name('share_games.json').read_text(encoding='utf-8'))
GROUPS = ('kids', 'games', 'videos', 'apps')
VERSION_RE = re.compile(r'-(?:v\d+|\d{8}|[0-9a-f]{12})$')


class UnknownThing(Exception):
    pass


class OwnCopyOnly(Exception):
    pass


@dataclass
class Thing:
    id: str
    name: str
    title: str
    group: str
    note: str | None = None
    own_copy: bool = False
    newest: list[str] = field(default_factory=list)
    all: list[str] = field(default_factory=list)


def without_version(label: str) -> str:
    while VERSION_RE.search(label):
        label = VERSION_RE.sub('', label)
    return label


def _titled(slug: str) -> str:
    return ' '.join(word[0].upper() + word[1:] for word in slug.split('-') if word)


def _thing(entry: dict) -> Thing:
    label, app = entry['label'].strip().lower(), (entry.get('app') or '').lower()
    if app in ('arcade-kids', 'kids') or label.startswith('kids-'):
        return Thing('kids', 'kids-packs', 'Cozy Kids packs', 'kids')
    base = without_version(label)
    slug = re.sub(r'[^a-z0-9]+', '-', base).strip('-')
    if app == 'arcade':
        for game in GAMES:
            if label == game['id'] or label.startswith(game['id'] + '-'):
                return Thing(f"arcade/{game['id']}", game['name'], game['title'], 'kids' if game.get('kids') else 'games',
                             game.get('note'), bool(game.get('ownCopy')))
        return Thing(f'arcade/{slug}', slug, _titled(slug), 'games')
    if app:
        return Thing(f'app/{app}', app, _titled(app), 'apps')
    if re.match(r'sprout-canto-mando-.', label):
        return Thing('app/sprout', 'sprout', 'Sprout', 'apps')
    return Thing(f'own/{slug}', slug, _titled(slug), 'videos' if entry['kind'] == 'media' else 'games')


def things(entries: list[dict]) -> list[Thing]:
    found: dict[str, Thing] = {}
    labels = set()
    for entry in sorted(entries, key=lambda row: str(row.get('published_at') or ''), reverse=True):
        thing = _thing(entry)
        thing = found.setdefault(thing.id, thing)
        thing.all.append(entry['id'])
        key = (thing.id, without_version(entry['label'].strip().lower()))
        if key not in labels:
            labels.add(key)
            thing.newest.append(entry['id'])
    names = Counter(thing.name for thing in found.values())
    for thing in found.values():
        if names[thing.name] > 1 or thing.name in GROUPS:
            thing.name = thing.id
    return sorted(found.values(), key=lambda thing: (GROUPS.index(thing.group), thing.name))


def pick(rows: list[Thing], names: list[str], shared: bool) -> list[Thing]:
    picked: dict[str, Thing] = {}
    for name in names:
        if name in GROUPS:
            matches = [row for row in rows if row.group == name and not (shared and row.own_copy)]
        else:
            matches = [row for row in rows if name in (row.name, row.id)]
            if shared and any(row.own_copy for row in matches):
                raise OwnCopyOnly(name)
        if not matches:
            raise UnknownThing(name)
        picked.update((row.id, row) for row in matches)
    return list(picked.values())
