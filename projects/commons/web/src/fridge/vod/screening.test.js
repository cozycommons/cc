// @vitest-environment node
import { expect, it, vi } from 'vitest';
import {
  LOOSE_MOVIES,
  catalogManifest,
  catalogTitle,
  describeEpisodes,
  describeMovies,
  driveThumbUrl,
  driveUrl,
  groupOther,
  groupShows,
  hasScreening,
  parseScreening,
  pickThumbIds,
  seasonLabel,
  sortShows,
} from './screening.js';

vi.mock('../../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const members = [
  { path: 'bluey-01.mp4', size: 10, content_type: 'video/mp4', state: 'hot' },
  { path: 'screening.json', size: 10, content_type: 'application/json', state: 'hot' },
];
const row = (extra = {}) => ({ id: 'drive_file_0001', title: 'Paddington 2', group: 'Family', kind: 'Movie', ...extra });
const parse = (rows) => parseScreening(JSON.stringify(rows), members);

it('detects the catalog member', () => {
  expect(hasScreening(members)).toBe(true);
  expect(hasScreening([members[0]])).toBe(false);
  expect(hasScreening(null)).toBe(false);
});

it('links a playable entry to its member and leaves the rest on Drive', () => {
  const entries = parse([
    row({ id: 'drive_file_0002', title: 'Bluey', group: 'Season 1', kind: 'TV', file: 'bluey-01.mp4' }),
    row({ id: 'drive_file_0003', title: 'Gone', file: 'missing.mp4' }),
    row({ id: 'drive_file_0004', title: 'WALL-E [1080p].mkv' }),
  ]);
  expect(entries.map((entry) => [entry.title, entry.member?.path ?? null])).toEqual([
    ['Bluey', 'bluey-01.mp4'], ['Gone', null], ['WALL-E', null],
  ]);
  expect(catalogManifest(entries).videos).toEqual([{ path: 'bluey-01.mp4', title: 'Bluey' }]);
});

it.each([
  ['script id', { id: 'javascript:alert(1)' }],
  ['short id', { id: 'short' }],
  ['path in id', { id: '../../../evil/path' }],
  ['query in id', { id: 'drive_file_0001?x=1' }],
  ['newline in id', { id: 'drive_file_0001\n' }],
  ['object id', { id: { a: 1 } }],
  ['unknown kind', { kind: 'Script' }],
  ['numeric title', { title: 7 }],
  ['blank title', { title: ' \u202e ' }],
  ['missing group', { group: null }],
  ['climbing file', { file: '../secret.mp4' }],
  ['encoded file', { file: '%2e%2e.mp4' }],
  ['html file', { file: 'page.html' }],
  ['numeric file', { file: 3 }],
])('drops an entry with a hostile or malformed %s and keeps its neighbours', (_, extra) => {
  expect(parse([row(extra), row({ id: 'drive_file_9999', title: 'Kept' })]).map((entry) => entry.title)).toEqual(['Kept']);
});

it('drops duplicates and non-objects, and refuses a document that is not a list', () => {
  expect(parse([row(), row({ title: 'Again' }), null, [], 'x'])).toHaveLength(1);
  expect(parseScreening('{"id":1}', members)).toBeNull();
  expect(parseScreening('nope', members)).toBeNull();
});

it('builds Drive links only from strict ids', () => {
  expect(driveUrl('drive_file_0001')).toBe('https://drive.google.com/file/d/drive_file_0001/view');
  for (const bad of ['short', 'a'.repeat(151), 'drive file 0001', 'drive_file/0001', undefined, 12345678901]) {
    expect(driveUrl(bad)).toBeNull();
  }
});

it('builds thumbnail links only from strict ids and sane widths', () => {
  expect(driveThumbUrl('drive_file_0001')).toBe('https://lh3.googleusercontent.com/d/drive_file_0001=w480');
  expect(driveThumbUrl('drive_file_0001', 1280)).toBe('https://lh3.googleusercontent.com/d/drive_file_0001=w1280');
  for (const width of ['640', 0, 1.5, 99999, NaN]) expect(driveThumbUrl('drive_file_0001', width)).toMatch(/=w480$/);
  for (const bad of ['short', '../../../evil/path', 'drive_file_0001?x=1', 'drive_file_0001=w1', 'drive_file_0001\n', null, { a: 1 }]) {
    expect(driveThumbUrl(bad)).toBeNull();
  }
});

it.each([
  ['Toy.Story.1995.BluRay.1080p.x265.10bit.mkv', 'Toy Story 1995'],
  ['Moana.2016.1080p.BluRay.x264.DTS-HD.mkv', 'Moana 2016'],
  ['[Card Captor Sakura][tvb][dvdrip][movie1].avi', 'Card Captor Sakura movie1'],
  ['Blue Mountain Mystery - a(C) s(C).mp4', 'Blue Mountain Mystery'],
  ['Doraemon - 《大雄的日本诞生粤语版》高清在线观看－粤看影视.mp4', 'Doraemon - 《大雄的日本诞生粤语版》'],
  ['1080p.mp4', '1080p'],
  ['Cars · 反斗車王 (2006)', 'Cars · 反斗車王 (2006)'],
])('reads %s as %s', (raw, title) => {
  expect(catalogTitle(raw)).toBe(title);
});

const tv = (id, title, group, extra = {}) => row({ id: `${id}_${'0'.repeat(10)}`, title, group, kind: 'TV', ...extra });

it('groups episodes by top-level series and keeps subfolders as naturally sorted seasons', () => {
  const [doraemon, pokemon] = groupShows(parse([
    tv('d3', 'Doraemon - S02E01.mp4', 'Doraemon / 0101 to 0200'),
    tv('d2', 'Doraemon - S01E10.mp4', 'Doraemon / 0001 to 0100'),
    tv('d1', 'Doraemon - S01E2.mp4', 'Doraemon/0001 to 0100'),
    tv('p1', 'Pokemon - S01E001.mkv', 'Pokemon / Pokémon S1 - Indigo League (1-82) (1997)'),
  ]));
  expect(doraemon).toMatchObject({ name: 'Doraemon', totalCount: 3 });
  expect(doraemon.seasons).toEqual([
    { name: '0001 to 0100', label: '0001 to 0100', count: 2 },
    { name: '0101 to 0200', label: '0101 to 0200', count: 1 },
  ]);
  expect(doraemon.entries.map((entry) => entry.raw)).toEqual(['Doraemon - S01E2.mp4', 'Doraemon - S01E10.mp4', 'Doraemon - S02E01.mp4']);
  expect(pokemon.seasons).toEqual([
    { name: 'Pokémon S1 - Indigo League (1-82) (1997)', label: 'S1 - Indigo League (1-82) (1997)', count: 1 },
  ]);
});

it('reads seasons from file names when a series has no subfolders', () => {
  const [bluey] = groupShows(parse([
    tv('b0', 'Bluey', 'Bluey', { file: 'bluey-01.mp4' }),
    tv('b2', 'S02E025_Double Babysitter.mp4', 'Bluey'),
    tv('b1', 'S01E002_Hospital.mp4', 'Bluey'),
  ]));
  expect(bluey.seasons.map(({ label, count }) => [label, count])).toEqual([['Season 1', 1], ['Season 2', 1], ['Other episodes', 1]]);
  expect(bluey.playableEntries.map((entry) => entry.title)).toEqual(['Bluey']);
  expect(bluey.thumbIds[0]).toBe('b0_0000000000');
  expect(describeEpisodes(bluey).map(({ title, detail }) => [title, detail])).toEqual([
    ['Bluey', ''], ['Hospital', 'S1 E2'], ['Double Babysitter', 'S2 E25'],
  ]);
});

it('names an episode by number when its file says nothing else', () => {
  const names = (group, titles) => describeEpisodes(groupShows(parse(titles.map((title, index) => tv(`e${index}`, title, group))))[0]).map(({ title }) => title);
  expect(names('Duck Tales (2017)', ['Duck Tales S01E01.mp4'])).toEqual(['Episode 1']);
  expect(names('Ninjala', ['[grp]Ninjala - 07 (WEB 1920x1080 x264).mp4'])).toEqual(['Episode 7']);
  expect(names('Transformers', [1, 2, 3].map((n) => `Transformers - Robots in Disguise - S01E0${n}.mp4`))).toEqual(['Episode 1', 'Episode 2', 'Episode 3']);
  expect(names('Avatar the Last Airbender', ['[S01.E01] Avatar The Last Airbender - The Boy in the Iceberg.mp4'])).toEqual(['The Boy in the Iceberg']);
  expect(names('Sago', ['Sago - S01E01 & S01E02.mp4'])).toEqual(['S01E01 & S01E02']);
});

it('keeps a hostile or empty series name as plain text', () => {
  const shows = groupShows(parse([tv('h1', 'A', '__proto__'), tv('h2', 'B', ' / '), tv('h3', 'C', '<img src=x>')]));
  expect(shows.map((show) => show.name)).toEqual(['__proto__', 'More TV', '<img src=x>']);
  expect(seasonLabel('[EMBER]', 'Show')).toBe('[EMBER]');
});

it('picks at most four spread thumbnails, playable first and never rmvb', () => {
  const entries = parse([
    ...Array.from({ length: 3 }, (_, index) => tv(`r${index}`, `Old ${index}.rmvb`, 'Show')),
    tv('avi', 'Older.avi', 'Show'),
    ...Array.from({ length: 40 }, (_, index) => tv(`m${index}`, `New ${index}.mp4`, 'Show')),
    tv('play', 'Bluey', 'Show', { file: 'bluey-01.mp4' }),
  ]);
  const short = (list) => pickThumbIds(list).map((id) => id.replace(/_0+$/, ''));
  expect(short(entries)).toEqual(['play', 'm0', 'm1', 'm10']);
  expect(short(entries.filter((entry) => !entry.member))).toEqual(['m0', 'm1', 'm10', 'm20']);
  expect(short(entries.slice(0, 4))).toEqual(['avi']);
  expect(short(entries.slice(0, 3))).toEqual([]);
});

it('sorts shows', () => {
  const shows = groupShows(parse([
    ...Array.from({ length: 3 }, (_, index) => tv(`z${index}`, `Z ${index}.mp4`, 'Zoids')),
    ...Array.from({ length: 2 }, (_, index) => tv(`s${index}`, `S ${index}.mp4`, 'Sailormoon / Pokémon crossover')),
    tv('b', 'Bluey', 'Bluey', { file: 'bluey-01.mp4' }),
  ]));
  const names = (list) => list.map((show) => show.name);
  expect(names(sortShows(shows, 'recent'))).toEqual(['Bluey', 'Zoids', 'Sailormoon']);
  expect(names(sortShows(shows, 'title'))).toEqual(['Bluey', 'Sailormoon', 'Zoids']);
  expect(names(sortShows(shows, 'largest'))).toEqual(['Zoids', 'Sailormoon', 'Bluey']);
  expect(names(sortShows(shows, 'watched', (show) => (show.name === 'Sailormoon' ? 5 : 0)))[0]).toBe('Sailormoon');
});

it('names movies after their own folder and collects shared folders', () => {
  const movie = (index, title, group) => row({ id: `movie_file_${index}`, title, group });
  const movies = describeMovies(parse([
    ...[1, 2, 3, 4].map((n) => movie(n, `Cars ${n}.mp4`, 'Movies - Disney')),
    movie(5, 'A.Better.Tomorrow.1986.mkv', 'A Better Tomorrow - 英雄本色 (1986) [CC]'),
    movie(6, 'The.Bad.Guys.2022.1080p.BluRay.mkv', 'The Bad Guys (2022) / Remux (1080p BD x265) [X]'),
    movie(7, 'A Bugs Life.ts', 'Movies - Unsorted'),
    movie(8, 'Mystery.mp4', 'Unrelated folder'),
  ]));
  expect(movies.slice(4).map(({ title, collection }) => [title, collection])).toEqual([
    ['A Better Tomorrow - 英雄本色 (1986)', LOOSE_MOVIES],
    ['The Bad Guys (2022)', LOOSE_MOVIES],
    ['A Bugs Life', LOOSE_MOVIES],
    ['Mystery', LOOSE_MOVIES],
  ]);
});

it('keeps a nested folder of other titles together and the rest loose', () => {
  const { folders, loose } = groupOther(parse([
    row({ id: 'other_file_01', title: 'Idiom 1.mp4', group: 'UNSORTED / TVB 成語動畫廊', kind: 'Other' }),
    row({ id: 'other_file_02', title: 'Leap.mp4', group: 'UNSORTED', kind: 'Other' }),
  ]));
  expect(folders.map((folder) => [folder.name, folder.totalCount])).toEqual([['TVB 成語動畫廊', 1]]);
  expect(loose.map((entry) => entry.title)).toEqual(['Leap']);
});
