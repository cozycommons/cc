import { displayTitle, isAppOwnedLibrary, libraryTitle } from './fridgeContent.js';

const PRIVATE_GAME = 'Includes personal game files. Only share this with an account of your own.';
const OWN_COPY = 'Only plays from each person’s own files, so sharing it does nothing.';

// The arcade reads every library whose label is the game's id, or starts with it and a dash.
const ARCADE_GAMES = [
  ['pokemon-gen1', { title: 'Pokémon', kids: true, note: PRIVATE_GAME }],
  ['openbf', { title: 'Star Wars Battlefront' }],
  ['halo-ce', { title: 'Halo: Combat Evolved' }],
  ['mw2', { title: 'Modern Warfare 2' }],
  ['mw3', { title: 'Modern Warfare 3' }],
  ['handheld', { title: 'Game Boy & DS' }],
  ['bo1', { title: 'Black Ops', ownCopy: true, note: OWN_COPY }],
  ['h1', { title: 'Modern Warfare Remastered', ownCopy: true, note: OWN_COPY }],
];
const KIDS_PACKS = { title: 'Cozy Kids packs', kids: true };
const VERSION = /-(?:v\d+|\d{8}|[0-9a-f]{12})$/;

const titled = (slug) => slug.split('-').filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');

export function withoutVersion(label) {
  let name = String(label || '');
  while (VERSION.test(name)) name = name.replace(VERSION, '');
  return name;
}

function familyOf(item) {
  const label = String(item.label || '').trim().toLowerCase();
  const app = String(item.app || '').toLowerCase();
  if (app === 'arcade-kids' || app === 'kids' || label.startsWith('kids-')) return ['kids', KIDS_PACKS];
  const base = withoutVersion(item.label);
  if (app === 'arcade') {
    const known = ARCADE_GAMES.find(([id]) => label === id || label.startsWith(`${id}-`));
    return known ? [`arcade/${known[0]}`, known[1]] : [`arcade/${base}`, { title: displayTitle({ label: base }) }];
  }
  if (app) return [`app/${app}`, { title: titled(app) }];
  if (libraryTitle(item.label) !== item.label) return ['app/sprout', { title: 'Sprout' }];
  return [`own/${base}`, { title: displayTitle({ label: base }) }];
}

const newestFirst = (a, b) => String(b.published_at || '').localeCompare(String(a.published_at || ''));

// One row for each game, app or video. Only the newest of each label is offered; older copies are counted.
export function shareRows(items) {
  const rows = new Map();
  for (const item of items.filter((entry) => !entry.shared).sort(newestFirst)) {
    const [id, family] = familyOf(item);
    if (!rows.has(id)) rows.set(id, { id, ...family, section: sectionOf(item, family), newest: [], all: [], bytes: 0, labels: new Set() });
    const row = rows.get(id);
    row.all.push(item.library_id);
    const base = withoutVersion(item.label);
    if (row.labels.has(base)) continue;
    row.labels.add(base);
    row.newest.push(item.library_id);
    row.bytes += Number(item.bytes) || 0;
  }
  return [...rows.values()]
    .map(({ labels: _labels, ...row }) => ({ ...row, older: row.all.length - row.newest.length }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

function sectionOf(item, family) {
  if (family.kids) return 'kids';
  if (String(item.app || '').toLowerCase() === 'arcade') return 'games';
  if (isAppOwnedLibrary(item)) return 'apps';
  return item.kind === 'media' ? 'videos' : 'games';
}

export const SECTIONS = [
  ['kids', 'Kids arcade'],
  ['games', 'Games'],
  ['videos', 'Videos'],
  ['apps', 'Apps'],
];

// What the grants will be once the changes still on their way are saved.
export function withChanges(grants, changes) {
  const same = (grant, change) => grant.grantee_user_id === change.person && grant.library_id === change.library;
  return [
    ...grants.filter((grant) => !changes.some((change) => !change.on && same(grant, change))),
    ...changes.filter((change) => change.on && !grants.some((grant) => same(grant, change))).map(({ person, library }) => ({
      library_id: library, grantee_user_id: person, expires_at: null,
      grantee_name: grants.find((grant) => grant.grantee_user_id === person)?.grantee_name,
    })),
  ];
}

export function peopleOf(grants) {
  const people = new Map();
  for (const grant of grants) {
    const known = people.get(grant.grantee_user_id);
    if (known) known.grants.set(grant.library_id, grant);
    else people.set(grant.grantee_user_id, { id: grant.grantee_user_id, name: grant.grantee_name || null, grants: new Map([[grant.library_id, grant]]) });
  }
  return [...people.values()];
}

export function rowState(row, grants) {
  const held = row.all.filter((id) => grants.has(id));
  const complete = row.newest.every((id) => grants.has(id));
  const ends = row.newest.map((id) => grants.get(id)?.expires_at).filter(Boolean).sort()[0] || null;
  return { state: complete ? 'on' : held.length > 0 ? 'some' : 'off', ends };
}
