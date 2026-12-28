// @vitest-environment node
import { expect, it, vi } from 'vitest';
import {
  GENRE_FILTERS,
  TITLE_SORTS,
  buildCatalog,
  editionLabel,
  episodeIndex,
  episodeRows,
  isArtworkPack,
  parseCatalog,
  posterPaths,
  searchTitles,
  seasonName,
  sortTitles,
  titleMeta,
} from './catalog.js';
import { parseScreening } from './screening.js';
import { searchWords } from './vodSearch.js';

vi.mock('../../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const spr = { library_id: 'SPR', label: 'sprout-movies-tv' };
const kai = { library_id: 'KAI', label: 'bleach-kai-2022' };
const members = [
  { path: 'cars.mp4', size: 781 * 1024 ** 2, content_type: 'video/mp4', state: 'cold' },
  { path: 'bluey-01.mp4', size: 1024, content_type: 'video/mp4', state: 'hot' },
];
const id = (name) => `${name}_${'0'.repeat(10)}`;
const movie = (name, title, group = 'Movies - Pixar', extra = {}) => ({ id: id(name), title, group, kind: 'Movie', ...extra });
const tv = (name, title, group, extra = {}) => ({ id: id(name), title, group, kind: 'TV', ...extra });
const read = (rows) => ({ item: spr, entries: parseScreening(JSON.stringify(rows), members) });
const pack = (extra = {}) => ({
  version: 1,
  rails: [{ id: 'pixar', title: 'Pixar' }, { id: 'anime', title: 'Anime' }, { id: 'empty', title: 'Empty' }],
  libraries: { 'bleach-kai-2022': { title: 'Bleach Kai', kind: 'show', rail: 'anime', year: 2004, genres: ['Anime'], poster: 'posters/kai.jpg' } },
  shows: { Bluey: { slug: 'show-bluey', title: 'Bluey', rail: 'anime', year: 2018, genres: ['Kids & Family'], poster: 'posters/bluey.jpg', synopsis: 'A puppy.' } },
  movies: [{ slug: 'movie-cars', title: 'Cars', alt_title: '反斗車王', rail: 'pixar', year: 2006, genres: ['Pixar & Disney'], poster: 'posters/cars.jpg', drive_ids: [id('c1'), id('c2'), id('gone')] }],
  ...extra,
});
const parse = (raw = pack()) => parseCatalog(JSON.stringify(raw));
const rows = [
  movie('c2', 'Cars.2006.1080p.BluRay.Quad-Audio.Cantonese.mkv'),
  movie('c1', 'Cars', 'Pixar', { file: 'cars.mp4' }),
  movie('p1', 'Paddington.2014.mkv', 'Movies - Unsorted'),
  tv('b2', 'S01E002_Hospital.mp4', 'Bluey'),
  tv('b1', 'Bluey', 'Bluey', { file: 'bluey-01.mp4' }),
  tv('b3', 'S02E001_Dance Mode.mp4', 'Bluey'),
  tv('z1', 'Zoids - S01E01.mp4', 'Zoids'),
  { id: id('o1'), title: 'Idiom 1.mp4', group: 'UNSORTED / Idioms', kind: 'Other' },
  { id: id('o2'), title: 'Leap.mp4', group: 'UNSORTED', kind: 'Other' },
];
const build = (artwork = parse(), list = rows) => buildCatalog({
  screenings: [read(list)],
  artwork,
  libraries: artwork ? [{ item: kai, details: artwork.libraries.get(kai.label), episodeCount: 47 }] : [],
});
const names = (titles) => titles.map((title) => title.title);

it('recognises an artwork pack by its catalog, not by a video library that has one', () => {
  const catalog = { path: 'catalog.json', content_type: 'application/json' };
  expect(isArtworkPack([catalog, { path: 'posters/a.jpg', content_type: 'image/jpeg' }])).toBe(true);
  expect(isArtworkPack([catalog, members[0]])).toBe(false);
  expect(isArtworkPack([{ path: 'posters/catalog.json', content_type: 'application/json' }])).toBe(false);
  expect(isArtworkPack(null)).toBe(false);
});

it.each([['text', 'nope'], ['a list', '[]'], ['null', 'null'], ['another version', '{"version":2}'], ['a string version', '{"version":"1"}']])('refuses %s as a catalog', (_, text) => {
  expect(parseCatalog(text)).toBeNull();
});

it('survives a catalog with missing or misshapen sections', () => {
  const empty = { rails: [], movies: [] };
  expect(parseCatalog('{"version":1}')).toMatchObject(empty);
  expect(parse({ version: 1, rails: 'x', shows: [], libraries: 7, movies: {} })).toMatchObject(empty);
  expect(parse(pack({ rails: [null, { id: 'a' }, { id: 'b', title: 'B' }, { id: 'b', title: 'Again' }] })).rails).toEqual([{ id: 'b', title: 'B' }]);
});

it.each([
  ['a climbing poster', { poster: '../../secret.jpg' }, { posterPath: null }],
  ['a remote poster', { poster: 'https://evil.test/a.jpg' }, { posterPath: null }],
  ['a script poster', { poster: 'posters/a.svg' }, { posterPath: null }],
  ['a hostile slug', { slug: '"><script>' }, { slug: null }],
  ['a silly year', { year: '2006' }, { year: null }],
  ['misshapen genres', { genres: [1, 'Anime', null] }, { genres: ['Anime'] }],
])('drops %s and keeps the title', (_, extra, expected) => {
  const [found] = parse(pack({ movies: [{ ...pack().movies[0], ...extra }] })).movies;
  expect(found).toMatchObject({ title: 'Cars', ...expected });
});

it('drops movies without a title or a usable Drive id', () => {
  const [cars] = pack().movies;
  const found = parse(pack({ movies: [{ ...cars, title: ' ' }, { ...cars, drive_ids: ['javascript:alert(1)'] }, { ...cars, drive_ids: null }, null, { ...cars, drive_ids: ['short', id('c1')] }] }));
  expect(found.movies.map((title) => title.driveIds)).toEqual([[id('c1')]]);
});

it('lists every poster once', () => {
  expect(posterPaths(parse())).toEqual(['posters/kai.jpg', 'posters/cars.jpg', 'posters/bluey.jpg']);
});

it('merges the copies of a movie, playable copy first, and keeps unmatched movies', () => {
  const { movies } = build();
  expect(names(movies)).toEqual(['Cars', 'Paddington 2014']);
  expect(movies[0].playable.entry.member.path).toBe('cars.mp4');
  expect(movies[0].editions.map(({ label, size }) => [label, size])).toEqual([['', '781 MB'], ['1080p BluRay · Quad-Audio with Cantonese', '']]);
  expect(movies[1]).toMatchObject({ posterPath: null, playable: null, slug: `drive-${id('p1')}` });
});

it('never lists one file under two movies', () => {
  const [cars] = pack().movies;
  const { movies } = build(parse(pack({ movies: [cars, { ...cars, slug: 'movie-again', title: 'Cars again' }] })));
  expect(names(movies)).toEqual(['Cars', 'Paddington 2014']);
});

it('omits a catalog movie whose files are not in the Drive list', () => {
  expect(names(build(parse(), rows.slice(2)).movies)).toEqual(['Paddington 2014']);
});

it('enriches shows and keeps the ones the catalog does not know', () => {
  const { shows } = build();
  expect(names(shows)).toEqual(['Bleach Kai', 'Bluey', 'Zoids']);
  expect(shows[1]).toMatchObject({ slug: 'show-bluey', posterPath: 'posters/bluey.jpg', synopsis: 'A puppy.' });
  expect(shows.map(titleMeta)).toEqual(['47 eps', '2 seasons · 3 eps', '1 ep']);
  expect(shows[2].posterPath).toBeNull();
});

it('orders rails as published, drops empty ones and collects the rest', () => {
  const { rails } = build();
  expect(rails.map((rail) => [rail.id, names(rail.titles)])).toEqual([
    ['pixar', ['Cars']], ['anime', ['Bleach Kai', 'Bluey']], ['more', ['Zoids', 'Paddington 2014']],
  ]);
});

it('falls back to plain show and movie rails without artwork', () => {
  const plain = build(null);
  expect(plain.rails.map((rail) => [rail.id, rail.titles.length])).toEqual([['shows', 2], ['movies', plain.movies.length]]);
  expect(plain.movies.every((title) => title.posterPath === null)).toBe(true);
  expect(buildCatalog({ screenings: [] })).toMatchObject({ movies: [], shows: [], rails: [], playables: [] });
});

it('keeps other files reachable as folders and loose rows', () => {
  const { folders, loose, bySlug } = build();
  expect(folders.map((folder) => [folder.title, titleMeta(folder)])).toEqual([['Idioms', '1 title']]);
  expect(loose.map(({ entry }) => entry.title)).toEqual(['Leap']);
  expect(bySlug.get(folders[0].slug)).toBe(folders[0]);
  expect(bySlug.get('library-KAI')).toMatchObject({ type: 'library', item: kai });
});

it('describes what plays in Fridge with its show, season and episode', () => {
  expect(build().playables.map(({ path, name, detail }) => [path, name, detail])).toEqual([
    ['cars.mp4', 'Cars', '2006 · Pixar & Disney'],
    ['bluey-01.mp4', 'Bluey · Episode 1', 'S1 E1 · Kids & Family'],
  ]);
});

it('numbers the playable episode inside its season', () => {
  const { rows: found, seasons } = episodeRows(build().shows[1].series);
  expect(found.map(({ number, season, title }) => [number, season, title])).toEqual([
    [1, 'Season 1', 'Episode 1'], [2, 'Season 1', 'Hospital'], [1, 'Season 2', 'Dance Mode'],
  ]);
  expect(seasons.map(({ label, count }) => [label, count])).toEqual([['Season 1', 2], ['Season 2', 1]]);
});

it.each([
  ['0001 to 0100', 'Episodes 1–100'], ['0701+', 'Episodes 701+'], ['S01', 'Season 1'],
  ['S1 - Indigo League (1-82) (1997)', 'Season 1 · Indigo League'], ['Specials', 'Specials'],
])('names the season %s as %s', (label, name) => {
  expect(seasonName(label)).toBe(name);
});

it.each([
  ['Cars.2006.2160p.Remux.HDR.mkv', 2006, '4K Remux · HDR'],
  ['[国粤英] Up 720p WEB-DL.mkv', 2009, '720p WEB · Triple-Audio with Cantonese'],
  ['Catch Me If You Can 2002 1080p.mkv', 2002, '1080p'],
  ['Movie.1080p.国语.mkv', null, '1080p · Mandarin'],
  ['Movie.1080p.CAN.mkv', null, '1080p · Cantonese'],
  ['Movie.1080p.can.mkv', null, '1080p · Cantonese'],
  ['Movie.1997.1080p.can.mkv', null, '1080p · Cantonese'],
  ['catch.me.if.you.can.2002.1080p.mkv', null, '1080p'],
  ['Movie.1080p.粤语.国语.English.mkv', null, '1080p · Multi-Audio with Cantonese'],
  ['Movie.1986.DVDRip.avi', 2011, '1986 release · DVD'],
  ['Movie 2018港剧.mp4', 2004, 'MP4 file'],
  ['Movie.1920x1080.mkv', null, '1080p'],
  ['Movie.rmvb', null, 'RMVB file'],
  ['Movie', null, 'Video file'],
])('labels %s', (raw, year, label) => {
  expect(editionLabel(raw, year)).toBe(label);
});

it('tells identical editions apart', () => {
  const twins = [movie('c1', 'Cars 1080p.mkv'), movie('c2', 'Cars copy 1080p.mkv')];
  expect(build(parse(), twins).movies[0].editions.map(({ label }) => label)).toEqual(['1080p', '1080p · Copy 2']);
});

it('searches titles, alternate titles, genres and years', () => {
  const { shows, movies } = build();
  const find = (query) => names(searchTitles([...shows, ...movies], searchWords(query)));
  expect(find('反斗車王')).toEqual(['Cars']);
  expect(find('pixar 2006')).toEqual(['Cars']);
  expect(find('disney movie')).toEqual(['Cars']);
  expect(find('bleachkai')).toEqual(['Bleach Kai']);
  expect(find('paddington')).toEqual(['Paddington 2014']);
  expect(find('nothing here')).toEqual([]);
  expect(find('')).toEqual([]);
});

it('puts the exact title before titles that only contain it', () => {
  const [cars] = pack().movies;
  const { movies } = build(parse(pack({ movies: [{ ...cars, title: 'Racing Cars', slug: 'a', drive_ids: [id('c1')] }, { ...cars, title: 'Cars', slug: 'b', drive_ids: [id('c2')] }] })));
  expect(names(searchTitles(movies, ['cars']))).toEqual(['Cars', 'Racing Cars']);
});

it('indexes episodes with a Fridge path or a Drive link, never both', () => {
  const hits = episodeIndex(build().shows);
  expect(hits.map(({ title, detail, path, href }) => [title, detail, path, href])).toEqual([
    ['Episode 1', 'Bluey · S1 E1', 'bluey-01.mp4', null],
    ['Hospital', 'Bluey · S1 E2', null, `https://drive.google.com/file/d/${id('b2')}/view`],
    ['Dance Mode', 'Bluey · S2 E1', null, `https://drive.google.com/file/d/${id('b3')}/view`],
    ['Episode 1', 'Zoids · S1 E1', null, `https://drive.google.com/file/d/${id('z1')}/view`],
  ]);
});

it('filters and sorts without touching the featured order', () => {
  const { shows, movies } = build();
  const all = [...shows, ...movies];
  const by = (key) => names(all.filter(GENRE_FILTERS.find((filter) => filter.id === key).test));
  expect(by('fridge')).toEqual(['Bleach Kai', 'Bluey', 'Cars']);
  expect(by('disney')).toEqual(['Cars']);
  expect(by('family')).toEqual(['Bluey']);
  expect(names(sortTitles(all, 'newest')).slice(0, 3)).toEqual(['Bluey', 'Cars', 'Bleach Kai']);
  expect(names(sortTitles(all, 'title'))).toEqual(['Bleach Kai', 'Bluey', 'Cars', 'Paddington 2014', 'Zoids']);
  expect(sortTitles(all, 'featured')).toBe(all);
});

it('supports oldest and most-episodes sorts and memoizes episodeRows per series', () => {
  expect(TITLE_SORTS).toEqual({
    featured: 'Featured',
    newest: 'Newest',
    oldest: 'Oldest',
    title: 'A–Z',
    episodes: 'Most episodes',
  });
  const { shows, movies } = build();
  const all = [...shows, ...movies];
  expect(names(sortTitles(all, 'oldest'))).toEqual(['Bleach Kai', 'Cars', 'Bluey', 'Paddington 2014', 'Zoids']);
  expect(names(sortTitles(all, 'episodes')).slice(0, 3)).toEqual(['Bleach Kai', 'Bluey', 'Zoids']);

  const blueySeries = shows[1].series;
  expect(episodeRows(blueySeries)).toBe(episodeRows(blueySeries, blueySeries.name));
  expect(episodeRows(blueySeries, 'Alt Name')).not.toBe(episodeRows(blueySeries));
});
