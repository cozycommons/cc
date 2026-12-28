// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { libraryHits, libraryText, matchesWords, searchHits, searchWords, sortLibraries, stateBadge } from './vodSearch.js';

vi.mock('../../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const lib = (library_id, label, published_at, bytes) => ({ library_id, label, kind: 'media', member_count: 1, published_at, bytes });
const set = lib('A', 'coachella-2023-omg-tba', '2026-12-20T00:00:00Z', 10);
const show = lib('B', 'bleach-kai-2022', '2026-12-22T00:00:00Z', 30);
const other = lib('C', 'isoknock', '2026-12-21T00:00:00Z', 20);
const video = (path) => ({ path, size: 1, content_type: 'video/mp4', state: 'cold' });
const setMeta = {
  members: [video('set.mp4'), { path: 'vod.json', size: 1, content_type: 'application/json' }],
  manifest: {
    title: 'OMG TBA', subtitle: 'Skrillex', event: 'Weekend 2', venue: 'Main Stage', tags: ['live set'], videos: [],
    chapters: [{ time: 0, title: 'Rumble', artist: 'Flowdan' }, { time: 210, title: 'Baby Again..' }],
  },
};
const showMeta = { members: [video('Kai 01.mkv'), video('Kai 02.mkv'), { path: 'notes.pdf', size: 1, content_type: 'application/pdf' }], manifest: null };

it('matches libraries on title, label, artist, event, venue and tags', () => {
  const text = libraryText(set, setMeta);
  for (const query of ['omg tba', 'coachella-2023', 'SKRILLEX', 'weekend 2', 'main stage', 'live set', 'set.mp4']) {
    expect(matchesWords(searchWords(query), text), query).toBe(true);
  }
  expect(matchesWords(searchWords('omg bleach'), text)).toBe(false);
});

it('finds chapters, episodes and files, but not support files or a whole library', () => {
  const hits = [...libraryHits(set, setMeta), ...libraryHits(show, showMeta)];
  const find = (query) => searchHits(hits, searchWords(query)).map((hit) => [hit.kind, hit.title, hit.time]);
  expect(find('rumble')).toEqual([['chapter', 'Rumble', 0]]);
  expect(find('coachella flowdan')).toEqual([['chapter', 'Rumble', 0]]);
  expect(find('coachella')).toEqual([]);
  expect(find('kai 02')).toEqual([['video', 'Kai 02', null]]);
  expect(find('notes')).toEqual([['file', 'notes.pdf', null]]);
  expect(find('vod.json')).toEqual([]);
  expect(libraryHits({ ...set, kind: 'site' }, setMeta)).toEqual([]);
});

it('sorts by date added, last watched, title and size without changing the input', () => {
  const items = [set, show, other];
  const order = (sort) => sortLibraries(items, sort, { A: setMeta }, { C: { x: { t: 0, d: 9, at: 5, done: true } } }).map((item) => item.library_id).join('');
  expect(order('recent')).toBe('BCA');
  expect(order('watched')).toBe('CBA');
  expect(order('title')).toBe('BCA');
  expect(order('largest')).toBe('BCA');
  expect(items).toEqual([set, show, other]);
});

it('summarises readiness', () => {
  expect(stateBadge(set, [video('a.mp4')], [])).toEqual({ label: 'Cold', tone: 'cold' });
  expect(stateBadge(set, [{ ...video('a.mp4'), state: 'hot' }], [])).toEqual({ label: 'Ready', tone: 'ready' });
  expect(stateBadge(set, [{ ...video('a.mp4'), state: 'filling', size: 10, bytes_ready: 4 }], [])).toEqual({ label: 'Thawing 40%', tone: 'thawing' });
});
