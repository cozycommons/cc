import React, { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FridgeLibrary from './FridgeLibrary.jsx';
import { clearVodMetaCache } from './vod/useVodMeta.js';
import { POSTER_STORAGE_KEY, savePoster } from './vod/vodPosters.js';
import { saveResume } from './vod/vodResume.js';

const mocked = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../components/commonsIdentity.js', () => ({
  useCommonsIdentity: () => ({ status: 'signed-in', user: { id: 'u1' }, profile: { user_id: 'u1', display_name: 'Sam' } }),
  commonsRequest: (...args) => mocked.request(...args),
  signInToCommons: vi.fn(),
  signOutOfCommons: vi.fn(),
  commonsSupabase: () => null,
}));
vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const BASE = 'https://api.example.test/fridge/c/T0k3n_-/';
const HOSTILE = '<img src=x onerror=alert(1)>';
const lib = (library_id, label, day, bytes, extra = {}) => ({
  library_id, label, kind: 'media', entry: '', member_count: 2, bytes, published_at: `2026-12-${day}T00:00:00Z`, ...extra,
});
const file = (path, content_type, state = 'hot') => ({ path, size: 1024, content_type, state, bytes_ready: 1024, pinned: false });
const omg = lib('OMG', 'coachella-2023-omg-tba', '10', 3000);
const kai = lib('KAI', 'bleach-kai-2022', '20', 9000);
const sprout = lib('SPR', 'sprout-movies-tv', '05', 500, { app: 'sprout', member_count: 3 });
const lessons = lib('LES', 'sprout-canto-mando-foundations', '04', 400, { app: 'sprout' });
const art = lib('ART', 'fridge-artwork', '24', 50, { app: 'fridge', member_count: 4 });
const site = lib('WEB', 'Old homepage', '01', 100, { kind: 'site', entry: 'index.html' });
const vod = {
  version: 1, title: 'OMG TBA', subtitle: 'Skrillex', event: 'Coachella 2023', duration_s: 5433, tags: ['live set'],
  chapters: [{ time: 0, title: 'Rumble' }, { time: 210, title: 'Baby Again..' }],
};
const catalog = [
  { id: 'drive_file_0001', title: 'Bluey', group: 'Season 1', kind: 'TV', file: 'bluey-01.mp4' },
  { id: 'drive_file_0002', title: 'Cars', group: 'Pixar', kind: 'Movie', file: 'cars.mp4' },
  { id: 'drive_file_0003', title: 'Paddington 2', group: 'Family', kind: 'Movie' },
  { id: 'drive_file_0004', title: 'Bluey S01E02', group: 'Season 1', kind: 'TV' },
  { id: 'drive_file_0005', title: HOSTILE, group: HOSTILE, kind: 'Other' },
  { id: 'javascript:alert(1)', title: 'Evil link', group: '', kind: 'Movie' },
  { id: 'drive_file_0006', title: 'Evil file', group: '', kind: 'Movie', file: '../../secret.mp4' },
];

const POSTERS = ['posters/bluey.jpg', 'posters/cars.jpg', 'posters/kai.jpg'];
const artCatalog = {
  version: 1,
  rails: [{ id: 'pixar', title: 'Pixar & Family' }, { id: 'series', title: 'Series' }],
  libraries: { 'bleach-kai-2022': { title: 'Bleach Kai', subtitle: '47 Episodes', kind: 'show', rail: 'series', year: 2004, genres: ['Anime'], poster: 'posters/kai.jpg' } },
  shows: { Bluey: { slug: 'show-bluey', title: 'Bluey', rail: 'series', year: 2018, genres: ['Kids & Family'], poster: 'posters/bluey.jpg', synopsis: 'A six-year-old puppy.' } },
  movies: [{ slug: 'movie-cars', title: 'Cars', alt_title: '反斗車王', rail: 'pixar', year: 2006, genres: ['Pixar & Disney', 'Animation'], poster: 'posters/cars.jpg', synopsis: 'A rookie race car.', drive_ids: ['cars_drive_01', 'cars_drive_02'] }],
};
const drive = [
  { id: 'cars_drive_01', title: 'Cars.2006.1080p.BluRay.Cantonese.mkv', group: 'Movies - Pixar', kind: 'Movie' },
  { id: 'cars_drive_02', title: 'Cars', group: 'Pixar', kind: 'Movie', file: 'cars.mp4' },
  { id: 'pad_drive_001', title: 'Paddington.2014.mkv', group: 'Movies - Unsorted', kind: 'Movie' },
  { id: 'bluey_file_01', title: 'Bluey', group: 'Bluey', kind: 'TV', file: 'bluey-01.mp4' },
  { id: 'bluey_file_02', title: 'S01E002_Hospital.mp4', group: 'Bluey', kind: 'TV' },
  ...Array.from({ length: 30 }, (_, index) => ({
    id: `dragon_${String(index + 1).padStart(8, '0')}`, title: `Dragon S0${index < 20 ? 1 : 2}E${String(index + 1).padStart(2, '0')}.mp4`, group: 'Dragon', kind: 'TV',
  })),
];

let routes;
function serve(items, overrides = {}) {
  routes = {
    '/fridge/library': () => ({ items }),
    '/fridge/cache': () => ({ used_bytes: 0, reserved_bytes: 0, cap_bytes: 10, pinned_bytes: 0, items: [] }),
    '/fridge/metrics?days=30': () => { throw new Error('offline'); },
    '/fridge/library/OMG/members': () => ({ members: [file('poster.jpg', 'image/jpeg'), file('set.mp4', 'video/mp4'), file('vod.json', 'application/json')], next: null }),
    '/fridge/library/OMG/sidecar?path=vod.json': () => ({ text: JSON.stringify(vod) }),
    '/fridge/library/KAI/members': () => ({ members: [file('Kai 01.mkv', 'video/x-matroska'), file('Kai 02.mkv', 'video/x-matroska', 'cold')], next: null }),
    '/fridge/library/SPR/members': () => ({ members: [file('bluey-01.mp4', 'video/mp4'), file('cars.mp4', 'video/mp4', 'cold'), file('screening.json', 'application/json')], next: null }),
    '/fridge/library/SPR/sidecar?path=screening.json': () => ({ text: JSON.stringify(catalog) }),
    '/fridge/library/ART/members': () => ({ members: [file('catalog.json', 'application/json'), ...POSTERS.map((path) => file(path, 'image/jpeg'))], next: null }),
    '/fridge/library/ART/sidecar?path=catalog.json': () => ({ text: JSON.stringify(artCatalog) }),
    '/fridge/library/LES/members': () => ({ members: [file('Tones drill.mp4', 'video/mp4'), file('Greetings.mp4', 'video/mp4')], next: null }),
    ...overrides,
  };
  mocked.request.mockImplementation(async (path, options) => {
    if (path.endsWith('/ticket')) return { base_url: BASE, expires_at: '2099-01-01T00:00:00Z' };
    if (!routes[path]) throw new Error(`unexpected ${path}`);
    return routes[path](options);
  });
}

const paths = () => mocked.request.mock.calls.map(([path]) => path);
const open = (url = '/fridge') => render(<MemoryRouter initialEntries={[url]}><FridgeLibrary /></MemoryRouter>);
const search = (value) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search your fridge' }), { target: { value } });
const hero = (name) => screen.findByRole('region', { name });
const serveArt = (overrides = {}) => serve([art, omg, kai, sprout, site], {
  '/fridge/library/SPR/sidecar?path=screening.json': () => ({ text: JSON.stringify(drive) }), ...overrides,
});
const posters = () => screen.queryAllByRole('button', { name: /^Open / }).map((button) => button.getAttribute('aria-label').slice(5));
const cards = () => screen.getAllByRole('button', { name: /^Browse / }).map((button) => button.getAttribute('aria-label').slice(7));

beforeEach(() => {
  window.localStorage.clear();
  clearVodMetaCache();
  mocked.request.mockReset();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('prefers the most recent unfinished video and lists the others to continue', async () => {
  saveResume('OMG', 'set.mp4', 100, 5433, 1000);
  saveResume('KAI', 'Kai 02.mkv', 2530, 5400, 2000);
  serve([kai, omg]);
  open();
  const banner = await hero('Bleach Kai 2022');
  expect(banner).toHaveTextContent('Continue watching');
  expect(banner).toHaveTextContent('Kai 02');
  expect(banner).toHaveTextContent('47:50 left');
  expect(await screen.findByRole('button', { name: 'Resume OMG TBA from 1:40' })).toBeInTheDocument();
  fireEvent.click(within(banner).getByRole('button', { name: 'Resume 42:10' }));
  expect(await screen.findByRole('heading', { name: 'Bleach Kai 2022' })).toBeInTheDocument();
  await waitFor(() => expect(document.querySelector('.fridge-hero')).toBeNull());
});

it('focuses search with a slash outside text fields and clears it with Escape', async () => {
  serve([omg, site]);
  open();
  await hero('OMG TBA');
  const box = screen.getByRole('searchbox', { name: 'Search your fridge' });
  fireEvent.keyDown(document.body, { key: '/', ctrlKey: true });
  expect(box).not.toHaveFocus();
  expect(fireEvent.keyDown(document.body, { key: '/' })).toBe(false);
  expect(box).toHaveFocus();
  expect(fireEvent.keyDown(box, { key: '/' })).toBe(true);
  search('omg');
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(box).toHaveValue('');
});

it('finds a chapter and an episode, and opens the chapter at its time', async () => {
  serve([omg, kai]);
  open();
  await hero('OMG TBA');
  search('baby');
  fireEvent.click(await screen.findByRole('button', { name: /Baby Again.*3:30/ }));
  const video = await screen.findByTestId('fridge-video');
  Object.defineProperty(video, 'duration', { value: 5433, configurable: true });
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(210);
  search('kai 02');
  expect(screen.getByTestId('fridge-video')).toBeInTheDocument();
  fireEvent.submit(screen.getByRole('search'));
  expect(await screen.findByRole('button', { name: /Kai 02/ })).toBeInTheDocument();
  expect(screen.queryByTestId('fridge-video')).toBeNull();
});

it('reads lesson packs only once search is used', async () => {
  serve([omg, lessons]);
  open();
  await hero('OMG TBA');
  expect(paths()).not.toContain('/fridge/library/LES/members');
  search('tones');
  expect(await screen.findByRole('button', { name: /Tones drill/ })).toBeInTheDocument();
});

const thumb = (id, width = 480) => `https://lh3.googleusercontent.com/d/${id}=w${width}`;
const thumbOf = (control) => control.closest('li').querySelector('img');

it('shows a Drive frame before a title was ever played, and artwork once it fails', async () => {
  serve([omg, sprout]);
  open();
  const cars = await screen.findByRole('button', { name: 'Play Cars' });
  expect(thumbOf(cars)).toHaveAttribute('src', thumb('drive_file_0002'));
  expect(thumbOf(cars)).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(thumbOf(cars)).toHaveAttribute('loading', 'lazy');
  fireEvent.error(thumbOf(cars));
  expect(thumbOf(cars)).toBeNull();
  expect(cars.closest('li').querySelector('.fridge-art')).not.toBeNull();
});

it('prefers a captured frame to the Drive one', async () => {
  const jpeg = 'data:image/jpeg;base64,AAAA';
  savePoster('SPR', 'cars.mp4', jpeg, 20);
  serve([omg, sprout]);
  open();
  expect(thumbOf(await screen.findByRole('button', { name: 'Play Cars' }))).toHaveAttribute('src', jpeg);
});

it('never asks for a catalog that no library lists', async () => {
  serve([omg, kai, site]);
  open();
  await hero('OMG TBA');
  search('anything');
  await screen.findByText(/Nothing matches/);
  expect(paths().filter((path) => path.includes('screening.json'))).toEqual([]);
  expect(screen.queryByRole('button', { name: 'Movies & TV' })).toBeNull();
});

it('shows a captured frame on a card without a poster and keeps content URLs out of storage', async () => {
  const jpeg = 'data:image/jpeg;base64,AAAA';
  savePoster('KAI', 'Kai 01.mkv', jpeg, 20);
  serve([kai]);
  open();
  const card = (await screen.findByRole('button', { name: 'Browse Bleach Kai 2022' })).closest('li');
  await waitFor(() => expect(card.querySelector('img')).toHaveAttribute('src', jpeg));
  expect(window.localStorage.getItem(POSTER_STORAGE_KEY)).not.toContain('/fridge/c/');
});

it('asks for CORS only to capture a missing poster, and falls back to plain playback', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    serve([kai]);
    open('/fridge?library=KAI&file=Kai%2001.mkv');
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    const first = await screen.findByTestId('fridge-video');
    expect(first).toHaveAttribute('crossorigin', 'anonymous');
    fireEvent.error(first);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await screen.findByTestId('fridge-video')).not.toHaveAttribute('crossorigin');
  } finally {
    vi.useRealTimers();
  }
});

it('plays a video that has a poster without CORS', async () => {
  serve([omg]);
  open();
  fireEvent.click(within(await hero('OMG TBA')).getByRole('button', { name: 'Play' }));
  expect(await screen.findByTestId('fridge-video')).not.toHaveAttribute('crossorigin');
});

it('spotlights the newest video that has a poster and plays or details it', async () => {
  serve([kai, omg]);
  open();
  const banner = await hero('OMG TBA');
  expect(banner).toHaveTextContent('Ready in Fridge · Live set');
  expect(banner).toHaveTextContent('Skrillex · Coachella 2023');
  expect(banner).toHaveTextContent('1h 30m · 2 chapters');
  await waitFor(() => expect(banner.querySelector('img')).toHaveAttribute('src', `${BASE}poster.jpg`));
  fireEvent.click(within(banner).getByRole('button', { name: 'Chapters & Details' }));
  expect(await screen.findByRole('button', { name: 'Play' })).toBeInTheDocument();
  expect(document.querySelector('.fridge-hero')).toBeNull();
  expect(screen.queryByTestId('fridge-video')).toBeNull();
});

it('waits for the artwork and spotlights a widescreen picture over a newer portrait one', async () => {
  let release;
  const wide = { 'coachella-2023-omg-tba': { title: 'Coachella closing set', kind: 'concert', poster: 'posters/cars.jpg', aspect: 'wide' } };
  serveArt({
    '/fridge/library/OMG/members': () => ({ members: [file('set.mp4', 'video/mp4')], next: null }),
    '/fridge/library/ART/sidecar?path=catalog.json': () => new Promise((resolve) => {
      release = () => resolve({ text: JSON.stringify({ ...artCatalog, libraries: { ...artCatalog.libraries, ...wide } }) });
    }),
  });
  open();
  await waitFor(() => expect(release).toBeTypeOf('function'));
  await waitFor(() => expect(document.querySelector('.fridge-hero--pending')).not.toBeNull());
  release();
  expect((await hero('Coachella closing set')).querySelector('img')).toHaveAttribute('src', `${BASE}posters/cars.jpg`);
});

it('spells out a long back-to-back title in the spotlight', async () => {
  const title = 'Skrillex b2b Four Tet b2b Fred again.. — Coachella 2023';
  const manifest = { ...vod, title, subtitle: 'OMG TBA · Weekend 2 Closing Set', event: 'Coachella 2023, Weekend 2' };
  serve([omg], { '/fridge/library/OMG/sidecar?path=vod.json': () => ({ text: JSON.stringify(manifest) }) });
  open();
  const banner = await hero(title);
  expect(within(banner).getByRole('heading', { name: title })).toHaveTextContent('Skrillex b2b Four Tet b2b Fred again..');
  expect(within(banner).getByText('Coachella 2023 · OMG TBA · Weekend 2 Closing Set')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: `Browse ${title}` })).toHaveTextContent('2 chapters');
});

it('hides the spotlight for a search or another view and brings it back', async () => {
  serve([omg, site]);
  open();
  await hero('OMG TBA');
  search('homepage');
  await waitFor(() => expect(document.querySelector('.fridge-hero')).toBeNull());
  expect(screen.getByRole('button', { name: 'Browse Old homepage' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Browse OMG TBA' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  await hero('OMG TBA');
  fireEvent.click(screen.getByRole('link', { name: 'All Files' }));
  await waitFor(() => expect(document.querySelector('.fridge-hero')).toBeNull());
  expect(screen.getByRole('link', { name: 'All Files' })).toHaveAttribute('aria-current', 'page');
  fireEvent.click(screen.getByRole('link', { name: 'Home' }));
  await hero('OMG TBA');
});

it('says when nothing matches', async () => {
  serve([omg, site]);
  open();
  await hero('OMG TBA');
  search('zzz');
  expect(await screen.findByText('Nothing matches “zzz”')).toBeInTheDocument();
});

it('offers only the views that have something in them', async () => {
  serve([kai, site]);
  open('/fridge?view=movies');
  await screen.findByRole('button', { name: 'Browse Bleach Kai 2022' });
  const nav = screen.getByRole('navigation', { name: 'Fridge' });
  expect(within(nav).getAllByRole('link').map((link) => link.textContent)).toEqual(['Home', 'All Files', 'Sharing']);
  expect(within(nav).getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
});

it('sorts All Files by date, title and size', async () => {
  const iso = lib('ISO', 'aphex', '15', 100);
  serve([omg, kai, iso], { '/fridge/library/ISO/members': () => ({ members: [file('a.mp4', 'video/mp4')], next: null }) });
  open('/fridge?view=files');
  await waitFor(() => expect(cards().join()).toBe('Bleach Kai 2022,aphex,OMG TBA'));
  const choose = async (name) => {
    fireEvent.click(screen.getByRole('combobox', { name: 'Sort library' }));
    const option = await screen.findByRole('option', { name });
    fireEvent.pointerDown(option, { pointerType: 'mouse' });
    fireEvent.mouseMove(option);
    fireEvent.click(option);
  };
  await choose('A–Z');
  await waitFor(() => expect(cards()).toEqual(['aphex', 'Bleach Kai 2022', 'OMG TBA']));
  await choose('Largest');
  await waitFor(() => expect(cards()).toEqual(['Bleach Kai 2022', 'OMG TBA', 'aphex']));
});

it('keeps catalog links safe and drops hostile rows', async () => {
  serve([omg, sprout]);
  open('/fridge?view=movies');
  await waitFor(() => expect(posters()).toEqual(['Cars, Movie, plays in Fridge', 'Paddington 2, Movie']));
  fireEvent.click(screen.getByRole('button', { name: 'Open Paddington 2, Movie' }));
  const dialog = await screen.findByRole('dialog', { name: 'Paddington 2' });
  for (const link of within(dialog).getAllByRole('link')) {
    expect(link).toHaveAttribute('href', 'https://drive.google.com/file/d/drive_file_0003/view');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
  expect(screen.queryByText(/Evil/)).toBeNull();
  expect(document.querySelector('img[src="x"]')).toBeNull();
});

it('hides the artwork pack and shows its posters on the published rails', async () => {
  serveArt();
  open();
  const poster = await screen.findByRole('button', { name: 'Open Cars, 2006 · Pixar & Disney, plays in Fridge' });
  expect(poster.querySelector('img')).toHaveAttribute('src', `${BASE}posters/cars.jpg`);
  expect(posters()).toEqual([
    'Cars, 2006 · Pixar & Disney, plays in Fridge', 'Bleach Kai, 2 eps, plays in Fridge', 'Bluey, 2 eps, plays in Fridge', 'Dragon, 2 seasons · 30 eps', 'Paddington 2014, Movie',
  ]);
  expect(screen.getByRole('button', { name: 'Browse Bleach Kai' })).toHaveTextContent('47 Episodes');
  expect(document.body).not.toHaveTextContent(/fridge.artwork/i);
  fireEvent.click(screen.getByRole('link', { name: 'All Files' }));
  expect(await screen.findByRole('heading', { name: 'Published videos' })).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/fridge.artwork/i);
  expect(paths().filter((path) => path.endsWith('/ART/warm'))).toEqual([]);
});

it('warms cold posters in one batch and shows them once they are hot', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const warmed = [];
    serveArt({
      '/fridge/library/ART/members': () => ({ members: [file('catalog.json', 'application/json'), ...POSTERS.map((path) => file(path, 'image/jpeg', warmed.length > 0 ? 'hot' : 'cold'))], next: null }),
      '/fridge/library/ART/warm': (options) => { warmed.push(options); return {}; },
    });
    open();
    const poster = await screen.findByRole('button', { name: /^Open Cars/ });
    expect(poster.querySelector('img')).toBeNull();
    await vi.advanceTimersByTimeAsync(3500);
    await waitFor(() => expect(poster.querySelector('img')).toHaveAttribute('src', `${BASE}posters/cars.jpg`));
    expect(warmed).toHaveLength(1);
    expect(warmed[0].method).toBe('POST');
    expect([...warmed[0].body.paths].sort()).toEqual(POSTERS);
  } finally {
    vi.useRealTimers();
  }
});

it('still lists everything when the artwork catalog is unreadable', async () => {
  serveArt({ '/fridge/library/ART/sidecar?path=catalog.json': () => ({ text: 'nope' }) });
  open();
  expect(await screen.findByRole('heading', { name: 'Movies' })).toBeInTheDocument();
  expect(posters().some((name) => name.startsWith('Paddington 2014'))).toBe(true);
  expect(posters().some((name) => name.startsWith('Bluey'))).toBe(true);
  expect(screen.getByRole('button', { name: 'Browse Bleach Kai 2022' })).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/fridge.artwork/i);
});

it('merges the copies of a movie in one dialog and returns focus when it closes', async () => {
  serveArt();
  open();
  const poster = await screen.findByRole('button', { name: /^Open Cars/ });
  poster.focus();
  fireEvent.click(poster);
  const dialog = await screen.findByRole('dialog', { name: 'Cars' });
  expect(dialog).toHaveTextContent('反斗車王');
  expect(dialog).toHaveTextContent('2006 · 2 editions');
  expect(dialog).toHaveTextContent('A rookie race car.');
  expect(within(dialog).getByRole('link', { name: /1080p BluRay · Cantonese/ })).toHaveAttribute('href', 'https://drive.google.com/file/d/cars_drive_01/view');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close Cars' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(screen.getByRole('button', { name: /^Open Cars/ })).toHaveFocus());
});

it('plays a movie from its dialog', async () => {
  serveArt({ '/fridge/library/SPR/members': () => ({ members: [file('cars.mp4', 'video/mp4'), file('screening.json', 'application/json')], next: null }) });
  open('/fridge?title=movie-cars');
  const dialog = await screen.findByRole('dialog', { name: 'Cars' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Play in Fridge' }));
  expect(await screen.findByRole('heading', { name: 'Cars' })).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await screen.findByTestId('fridge-video')).toHaveAttribute('src', `${BASE}cars.mp4`);
});

it('opens a published series straight in the player', async () => {
  serveArt();
  open();
  fireEvent.click(await screen.findByRole('button', { name: /^Open Bleach Kai/ }));
  expect(await screen.findByRole('button', { name: 'Play' })).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('narrows a show by season and text, and clears the filter before Escape closes it', async () => {
  serveArt();
  open();
  fireEvent.click(await screen.findByRole('button', { name: /^Open Dragon/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Dragon' });
  const links = () => within(dialog).getAllByRole('link');
  expect(links()).toHaveLength(20);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Season 2' }));
  expect(links()).toHaveLength(10);
  const box = within(dialog).getByRole('searchbox', { name: 'Filter episodes in Dragon' });
  fireEvent.change(box, { target: { value: 'dragon' } });
  expect(links()).toHaveLength(24);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Show more (6 left)' }));
  expect(links()).toHaveLength(30);
  fireEvent.change(box, { target: { value: 'e25' } });
  expect(links().map((link) => link.getAttribute('href'))).toEqual(['https://drive.google.com/file/d/dragon_00000025/view']);
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(box).toHaveValue('');
  expect(screen.getByRole('dialog', { name: 'Dragon' })).toBeInTheDocument();
  fireEvent.keyDown(box, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('plays the episode that is in Fridge and links the others to Drive', async () => {
  serveArt();
  open('/fridge?title=show-bluey');
  const dialog = await screen.findByRole('dialog', { name: 'Bluey' });
  expect(within(dialog).getByRole('link', { name: /Hospital/ })).toHaveAttribute('href', 'https://drive.google.com/file/d/bluey_file_02/view');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Play Episode 1 in Fridge' }));
  expect(await screen.findByTestId('fridge-video')).toHaveAttribute('src', `${BASE}bluey-01.mp4`);
});

it('opens a rail in full and widens it back to every movie', async () => {
  serveArt();
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'See all Pixar & Family' }));
  const heading = await screen.findByRole('heading', { name: 'Pixar & Family' });
  expect(heading).toHaveFocus();
  expect(posters()).toEqual(['Cars, 2006 · Pixar & Disney, plays in Fridge']);
  fireEvent.click(screen.getByRole('button', { name: 'All movies' }));
  expect(await screen.findByRole('heading', { name: 'Movies' })).toBeInTheDocument();
  expect(posters()).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Play in Fridge' }));
  expect(posters()).toHaveLength(1);
});

it('searches alternate titles, genres and episodes across the library', async () => {
  serveArt();
  open();
  await screen.findByRole('button', { name: /^Open Cars/ });
  search('反斗');
  await waitFor(() => expect(posters()).toEqual(['Cars, 2006 · Pixar & Disney, plays in Fridge']));
  search('anime');
  expect(await screen.findByRole('button', { name: 'Browse Bleach Kai' })).toBeInTheDocument();
  search('hospital');
  expect(await screen.findByRole('link', { name: /Hospital.*Bluey · S1 E2/ })).toHaveAttribute('href', 'https://drive.google.com/file/d/bluey_file_02/view');
  expect(screen.getByText('1 result for “hospital”')).toBeInTheDocument();
});

it('keeps the Drive frame on Continue Watching when there is no poster', async () => {
  saveResume('OMG', 'set.mp4', 100, 5433, 2000);
  saveResume('SPR', 'bluey-01.mp4', 100, 400, 1000);
  serve([omg, sprout]);
  open();
  await waitFor(() => expect(screen.getAllByRole('button', { name: /^Resume .*from 1:40$/ })).toHaveLength(2));
  await waitFor(() => {
    for (const tile of screen.getAllByRole('button', { name: /^Resume .*from 1:40$/ })) expect(thumbOf(tile)).toHaveAttribute('src', thumb('drive_file_0001'));
  });
});

it('offers a retry when the catalog cannot be read', async () => {
  let broken = true;
  serve([omg, sprout], { '/fridge/library/SPR/sidecar?path=screening.json': () => ({ text: broken ? '{"not":"a list"}' : JSON.stringify(catalog) }) });
  open();
  const notice = await screen.findByText(/Couldn't load your movies and shows/);
  broken = false;
  fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'Play Cars' })).toBeInTheDocument();
});

it('closes the player and a title dialog on browser Back', async () => {
  const Back = () => {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate(-1)}>history back</button>;
  };
  serveArt();
  render(<MemoryRouter initialEntries={['/fridge']}><Back /><FridgeLibrary /></MemoryRouter>);
  fireEvent.click(within(await hero('OMG TBA')).getByRole('button', { name: 'Chapters & Details' }));
  expect(await screen.findByRole('button', { name: 'Play' })).toBeInTheDocument();
  expect(document.querySelector('.fridge-hero')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'history back' }));
  await hero('OMG TBA');
  expect(document.querySelector('.fridge-theater')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: /^Open Cars/ }));
  await screen.findByRole('dialog', { name: 'Cars' });
  fireEvent.click(screen.getByText('history back'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('works under StrictMode', async () => {
  serveArt();
  render(<StrictMode><MemoryRouter initialEntries={['/fridge']}><FridgeLibrary /></MemoryRouter></StrictMode>);
  await hero('OMG TBA');
  const poster = await screen.findByRole('button', { name: /^Open Cars/ });
  await waitFor(() => expect(poster.querySelector('img')).toHaveAttribute('src', `${BASE}posters/cars.jpg`));
});
