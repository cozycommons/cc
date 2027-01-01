import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FridgeLibrary from './FridgeLibrary.jsx';
import { clearVodMetaCache } from './vod/useVodMeta.js';
import { saveResume } from './vod/vodResume.js';
import { addRecentSearch } from './vod/vodSearchHistory.js';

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
const lib = (library_id, label, day, bytes, extra = {}) => ({
  library_id, label, kind: 'media', entry: '', member_count: 2, bytes, published_at: `2026-12-${day}T00:00:00Z`, ...extra,
});
const file = (path, content_type, state = 'hot') => ({ path, size: 1024, content_type, state, bytes_ready: 1024, pinned: false });

const omg = lib('OMG', 'coachella-2023-omg-tba', '10', 3000);
const kai = lib('KAI', 'bleach-kai-2022', '20', 9000);
const sprout = lib('SPR', 'movies-tv-v1', '05', 500, { app: 'sprout', member_count: 3 });
const art = lib('ART', 'fridge-artwork', '24', 50, { app: 'fridge', member_count: 8 });

const vod = {
  version: 1,
  title: 'OMG TBA',
  subtitle: 'Skrillex',
  event: 'Coachella 2023',
  duration_s: 5433,
  tags: ['live set'],
  chapters: [{ time: 0, title: 'Rumble' }, { time: 210, title: 'Baby Again..' }],
};

const POSTERS = [
  'posters/bluey.jpg',
  'posters/cars.jpg',
  'posters/toy-story.jpg',
  'posters/coco.jpg',
  'posters/totoro.jpg',
  'posters/kai.jpg',
  'posters/dragon.jpg',
];

const artCatalog = {
  version: 1,
  rails: [
    { id: 'pixar', title: 'Pixar & Family' },
    { id: 'ghibli', title: 'Studio Ghibli' },
    { id: 'series', title: 'Series' },
  ],
  libraries: {
    'bleach-kai-2022': {
      title: 'Bleach Kai',
      subtitle: '47 Episodes',
      kind: 'show',
      rail: 'series',
      year: 2004,
      genres: ['Anime'],
      poster: 'posters/kai.jpg',
    },
  },
  shows: {
    Bluey: {
      slug: 'show-bluey',
      title: 'Bluey',
      rail: 'series',
      year: 2018,
      genres: ['Kids & Family'],
      poster: 'posters/bluey.jpg',
      synopsis: 'A six-year-old puppy.',
    },
    Dragon: {
      slug: 'show-dragon',
      title: 'Dragon',
      rail: 'series',
      year: 1998,
      genres: ['Anime'],
      poster: 'posters/dragon.jpg',
      synopsis: 'A martial arts epic.',
    },
  },
  movies: [
    {
      slug: 'movie-cars',
      title: 'Cars',
      alt_title: '反斗車王',
      rail: 'pixar',
      year: 2006,
      genres: ['Pixar & Disney', 'Animation'],
      poster: 'posters/cars.jpg',
      synopsis: 'A rookie race car.',
      drive_ids: ['cars_drive_01', 'cars_drive_02'],
    },
    {
      slug: 'movie-toy-story',
      title: 'Toy Story',
      rail: 'pixar',
      year: 1995,
      genres: ['Pixar & Disney', 'Animation'],
      poster: 'posters/toy-story.jpg',
      synopsis: 'Toys come to life.',
      drive_ids: ['toystory_drive_01'],
    },
    {
      slug: 'movie-coco',
      title: 'Coco',
      rail: 'pixar',
      year: 2017,
      genres: ['Pixar & Disney', 'Family'],
      poster: 'posters/coco.jpg',
      synopsis: 'A young musician visits the Land of the Dead.',
      drive_ids: ['coco_drive_01'],
    },
    {
      slug: 'movie-totoro',
      title: 'My Neighbor Totoro',
      rail: 'ghibli',
      year: 1988,
      genres: ['Studio Ghibli', 'Animation'],
      poster: 'posters/totoro.jpg',
      synopsis: 'Two sisters meet forest spirits.',
      drive_ids: ['totoro_drive_01'],
    },
  ],
};

const drive = [
  { id: 'cars_drive_01', title: 'Cars.2006.1080p.BluRay.Cantonese.mkv', group: 'Movies - Pixar', kind: 'Movie' },
  { id: 'cars_drive_02', title: 'Cars', group: 'Pixar', kind: 'Movie', file: 'cars.mp4' },
  { id: 'toystory_drive_01', title: 'Toy.Story.1995.1080p.mkv', group: 'Movies - Pixar', kind: 'Movie' },
  { id: 'coco_drive_01', title: 'Coco.2017.1080p.mkv', group: 'Movies - Pixar', kind: 'Movie' },
  { id: 'totoro_drive_01', title: 'My.Neighbor.Totoro.1988.mkv', group: 'Movies - Ghibli', kind: 'Movie' },
  { id: 'bluey_file_01', title: 'Bluey', group: 'Bluey', kind: 'TV', file: 'bluey-01.mp4' },
  { id: 'bluey_file_02', title: 'S01E002_Hospital.mp4', group: 'Bluey', kind: 'TV' },
  { id: 'bluey_file_03', title: 'S01E003_Cars_Race.mp4', group: 'Bluey', kind: 'TV' },
  ...Array.from({ length: 10 }, (_, index) => ({
    id: `dragon_${String(index + 1).padStart(8, '0')}`,
    title: `Dragon S01E${String(index + 1).padStart(2, '0')}.mp4`,
    group: 'Dragon',
    kind: 'TV',
  })),
];

function serve(items, overrides = {}) {
  const routes = {
    '/fridge/library': () => ({ items }),
    '/fridge/cache': () => ({ used_bytes: 0, reserved_bytes: 0, cap_bytes: 10, pinned_bytes: 0, items: [] }),
    '/fridge/metrics?days=30': () => { throw new Error('offline'); },
    '/fridge/library/OMG/members': () => ({
      members: [file('poster.jpg', 'image/jpeg'), file('set.mp4', 'video/mp4'), file('vod.json', 'application/json')],
      next: null,
    }),
    '/fridge/library/OMG/sidecar?path=vod.json': () => ({ text: JSON.stringify(vod) }),
    '/fridge/library/KAI/members': () => ({
      members: [file('Kai 01.mkv', 'video/x-matroska'), file('Kai 02.mkv', 'video/x-matroska', 'cold')],
      next: null,
    }),
    '/fridge/library/SPR/members': () => ({
      members: [file('bluey-01.mp4', 'video/mp4'), file('cars.mp4', 'video/mp4', 'cold'), file('screening.json', 'application/json')],
      next: null,
    }),
    '/fridge/library/SPR/sidecar?path=screening.json': () => ({ text: JSON.stringify(drive) }),
    '/fridge/library/ART/members': () => ({
      members: [file('catalog.json', 'application/json'), ...POSTERS.map((path) => file(path, 'image/jpeg'))],
      next: null,
    }),
    '/fridge/library/ART/sidecar?path=catalog.json': () => ({ text: JSON.stringify(artCatalog) }),
    ...overrides,
  };
  mocked.request.mockImplementation(async (path, options) => {
    if (path.endsWith('/ticket')) return { base_url: BASE, expires_at: '2099-01-01T00:00:00Z' };
    if (!routes[path]) throw new Error(`unexpected ${path}`);
    return routes[path](options);
  });
}

function BackButton() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>history back</button>;
}

const serveArt = (overrides = {}) => serve([art, omg, kai, sprout], overrides);
const open = (url = '/fridge', withBack = false) => render(
  <MemoryRouter initialEntries={[url]}>
    {withBack && <BackButton />}
    <FridgeLibrary />
  </MemoryRouter>,
);
const search = (value) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search your fridge' }), { target: { value } });
const posterTitles = (container = document.body) => within(container)
  .queryAllByRole('button', { name: /^Open / })
  .map((button) => button.getAttribute('aria-label').replace(/^Open /, '').split(',')[0]);

async function chooseSelect(comboboxName, optionName) {
  fireEvent.click(screen.getByRole('combobox', { name: comboboxName }));
  const option = await screen.findByRole('option', { name: optionName });
  fireEvent.pointerDown(option, { pointerType: 'mouse' });
  fireEvent.mouseMove(option);
  fireEvent.click(option);
}

beforeEach(() => {
  window.localStorage.clear();
  delete document.body.dataset.fridgeTheme;
  clearVodMetaCache();
  mocked.request.mockReset();
});

afterEach(() => {
  cleanup();
  delete document.body.dataset.fridgeTheme;
  vi.restoreAllMocks();
});

describe('Hero Billboard Carousel', () => {
  it('shows next/prev arrows and tablist dots for multiple picks and switches slides', async () => {
    serveArt();
    open();
    const banner = await screen.findByRole('region', { name: 'OMG TBA' });
    const nextBtn = await within(banner).findByRole('button', { name: 'Next featured pick' });
    expect(banner).toHaveAttribute('aria-roledescription', 'carousel');

    const prevBtn = within(banner).getByRole('button', { name: 'Previous featured pick' });
    const tablist = within(banner).getByRole('tablist', { name: 'Featured picks' });
    const dots = within(tablist).getAllByRole('tab');
    expect(dots.length).toBeGreaterThan(1);
    expect(dots[0]).toHaveAttribute('aria-selected', 'true');
    expect(dots[1]).toHaveAttribute('aria-selected', 'false');

    fireEvent.click(nextBtn);
    await waitFor(() => expect(dots[1]).toHaveAttribute('aria-selected', 'true'));
    const secondTitle = document.querySelector('.fridge-hero')?.getAttribute('aria-label');
    expect(secondTitle).toBeTruthy();
    expect(secondTitle).not.toBe('OMG TBA');

    fireEvent.click(prevBtn);
    await waitFor(() => expect(dots[0]).toHaveAttribute('aria-selected', 'true'));
    expect(document.querySelector('.fridge-hero')).toHaveAttribute('aria-label', 'OMG TBA');
  });

  it('hides carousel controls when only a single pick is available', async () => {
    serve([omg]);
    open();
    const banner = await screen.findByRole('region', { name: 'OMG TBA' });
    expect(banner).not.toHaveAttribute('aria-roledescription');
    expect(within(banner).queryByRole('button', { name: 'Next featured pick' })).toBeNull();
    expect(within(banner).queryByRole('button', { name: 'Previous featured pick' })).toBeNull();
    expect(within(banner).queryByRole('tablist', { name: 'Featured picks' })).toBeNull();
  });
});

describe('My List / Watchlist', () => {
  it('toggles My List from TitleDialog, PosterCard, and Hero, updates Home rail and Movies filter, and hides rail when empty', async () => {
    serveArt();
    open();
    const banner = await screen.findByRole('region', { name: 'OMG TBA' });
    expect(screen.queryByRole('region', { name: 'My List' })).toBeNull();

    // Toggle from Hero
    fireEvent.click(within(banner).getByRole('button', { name: 'Add OMG TBA to My List' }));
    let myList = await screen.findByRole('region', { name: 'My List' });
    expect(within(myList).getByRole('button', { name: /^Open OMG TBA/ })).toBeInTheDocument();

    // Toggle from PosterCard
    const pixarRail = screen.getByRole('region', { name: 'Pixar & Family' });
    fireEvent.click(within(pixarRail).getByRole('button', { name: 'Add Toy Story to My List' }));
    await waitFor(() => expect(posterTitles(screen.getByRole('region', { name: 'My List' }))).toContain('Toy Story'));

    // Toggle from TitleDialog
    fireEvent.click(within(pixarRail).getByRole('button', { name: /^Open Cars/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Cars' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Cars to My List' }));
    expect(within(dialog).getByRole('button', { name: 'Remove Cars from My List' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close Cars' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    myList = screen.getByRole('region', { name: 'My List' });
    expect(posterTitles(myList)).toEqual(['Cars', 'Toy Story', 'OMG TBA']);

    // Movies view gets "My List" filter chip
    fireEvent.click(screen.getByRole('link', { name: 'Movies' }));
    const myListChip = await screen.findByRole('button', { name: 'My List' });
    expect(posterTitles()).toHaveLength(4);
    fireEvent.click(myListChip);
    expect(myListChip).toHaveAttribute('aria-pressed', 'true');
    expect(posterTitles()).toEqual(['Cars', 'Toy Story']);

    // Return Home and remove all items from My List -> rail disappears
    fireEvent.click(screen.getByRole('link', { name: 'Home' }));
    myList = await screen.findByRole('region', { name: 'My List' });
    fireEvent.click(within(myList).getByRole('button', { name: 'Remove Cars from My List' }));
    fireEvent.click(within(myList).getByRole('button', { name: 'Remove Toy Story from My List' }));
    fireEvent.click(within(myList).getByRole('button', { name: 'Remove OMG TBA from My List' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'My List' })).toBeNull());
  });
});

describe('More Like This inside TitleDialog', () => {
  it('renders related titles strictly as buttons without extra anchor links and supports Back navigation', async () => {
    serveArt();
    open('/fridge', true);
    const carsPoster = await screen.findByRole('button', { name: /^Open Cars/ });
    fireEvent.click(carsPoster);

    const carsDialog = await screen.findByRole('dialog', { name: 'Cars' });
    const related = within(carsDialog).getByRole('region', { name: 'More like this' });
    expect(within(related).queryAllByRole('link')).toHaveLength(0);
    const relatedButtons = within(related).getAllByRole('button', { name: /^Open / });
    expect(relatedButtons.length).toBeGreaterThanOrEqual(2);
    // Cars has 1 Drive-only edition link (`cars_drive_01`) and 1 playable Fridge button (`cars_drive_02`)
    expect(within(carsDialog).getAllByRole('link')).toHaveLength(1);

    fireEvent.click(within(related).getByRole('button', { name: /^Open Toy Story/ }));
    const toyStoryDialog = await screen.findByRole('dialog', { name: 'Toy Story' });
    expect(toyStoryDialog).toBeInTheDocument();

    // Browser Back returns to Cars dialog
    fireEvent.click(screen.getByRole('button', { name: 'history back' }));
    expect(await screen.findByRole('dialog', { name: 'Cars' })).toBeInTheDocument();

    // Browser Back again closes the dialog
    fireEvent.click(screen.getByRole('button', { name: 'history back' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Continue Watching, multi-title resume, and watched toggle', () => {
  it('preserves multiple unfinished titles from movies-tv-v1 and dismisses Continue Watching items immediately', async () => {
    saveResume('OMG', 'set.mp4', 120, 5433, 3000);
    saveResume('SPR', 'bluey-01.mp4', 90, 400, 2000);
    saveResume('SPR', 'cars.mp4', 300, 7000, 1000);
    serveArt();
    open();

    // OMG TBA is newest -> hero slide 0; both Bluey and Cars from SPR appear in Continue Watching rail
    await screen.findByRole('region', { name: 'OMG TBA' });
    const cw = await screen.findByRole('region', { name: 'Continue Watching' });
    expect(await within(cw).findByRole('button', { name: /Resume Bluey.*from 1:30/ })).toBeInTheDocument();
    expect(await within(cw).findByRole('button', { name: /Resume Cars.*from 5:00/ })).toBeInTheDocument();

    // Dismiss Cars immediately
    fireEvent.click(within(cw).getByRole('button', { name: 'Remove Cars from Continue Watching' }));
    await waitFor(() => expect(within(cw).queryByRole('button', { name: /Resume Cars/ })).toBeNull());
    expect(within(cw).getByRole('button', { name: /Resume Bluey/ })).toBeInTheDocument();

    // Dismiss Bluey -> Continue Watching rail disappears
    fireEvent.click(within(cw).getByRole('button', { name: 'Remove Bluey · Episode 1 from Continue Watching' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Continue Watching' })).toBeNull());
  });

  it('toggles watched state with checkmark in movie and show episode dialogs', async () => {
    serveArt();
    open('/fridge?title=movie-cars');
    const carsDialog = await screen.findByRole('dialog', { name: 'Cars' });
    const markMovie = within(carsDialog).getByRole('button', { name: 'Mark Cars as watched' });
    expect(markMovie).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(markMovie);
    const unmarkMovie = await within(carsDialog).findByRole('button', { name: 'Mark Cars as unwatched' });
    expect(unmarkMovie).toHaveAttribute('aria-pressed', 'true');
    expect(unmarkMovie).toHaveTextContent('Watched');
    fireEvent.click(unmarkMovie);
    expect(await within(carsDialog).findByRole('button', { name: 'Mark Cars as watched' })).toHaveAttribute('aria-pressed', 'false');

    cleanup();
    open('/fridge?title=show-bluey');
    const blueyDialog = await screen.findByRole('dialog', { name: 'Bluey' });
    const markEp = within(blueyDialog).getByRole('button', { name: 'Mark Episode 1, S1 E1 as watched' });
    const row = markEp.closest('li');
    expect(row).not.toHaveAttribute('data-watched');
    fireEvent.click(markEp);
    const unmarkEp = await within(blueyDialog).findByRole('button', { name: 'Mark Episode 1, S1 E1 as unwatched' });
    expect(unmarkEp).toHaveAttribute('aria-pressed', 'true');
    expect(row).toHaveAttribute('data-watched', 'true');
    expect(row).toHaveTextContent('Watched');
  });
});

describe('Surprise me', () => {
  it('opens a random title from the active filtered pool and supports Pick another inside TitleDialog', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    serveArt();
    open('/fridge?view=movies');
    await screen.findByRole('heading', { name: 'Movies' });

    // Filter to Pixar & Disney (3 movies: Cars, Toy Story, Coco)
    fireEvent.click(screen.getByRole('button', { name: 'Pixar & Disney' }));
    expect(posterTitles()).toEqual(['Cars', 'Toy Story', 'Coco']);

    fireEvent.click(screen.getByRole('button', { name: 'Surprise me' }));
    const firstDialog = await screen.findByRole('dialog', { name: 'Cars' });
    const pickAnother = within(firstDialog).getByRole('button', { name: 'Pick another' });
    expect(pickAnother).toBeInTheDocument();

    // Rolling again excludes Cars and picks Toy Story (index 0 of remaining [Toy Story, Coco])
    fireEvent.click(pickAnother);
    const secondDialog = await screen.findByRole('dialog', { name: 'Toy Story' });
    expect(within(secondDialog).getByRole('button', { name: 'Pick another' })).toBeInTheDocument();
  });
});

describe('Browse Collection Banner, Decade filter, Sorts, and Reset filters', () => {
  it('renders focused collection banner with stats, decade filter, Oldest sort, and Reset filters', async () => {
    serveArt();
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'See all Pixar & Family' }));

    const banner = await screen.findByRole('region', { name: 'Pixar & Family' });
    const heading = within(banner).getByRole('heading', { name: 'Pixar & Family' });
    expect(heading).toHaveFocus();
    expect(banner).toHaveTextContent('3 titles · 1 play in Fridge · 1995–2017');

    // Oldest sort orders 1995 -> 2006 -> 2017
    await chooseSelect('Sort movies', 'Oldest');
    await waitFor(() => expect(posterTitles()).toEqual(['Toy Story', 'Cars', 'Coco']));

    // Decade filter narrows to 1990s
    await chooseSelect('Filter by decade', '1990s');
    await waitFor(() => expect(posterTitles()).toEqual(['Toy Story']));

    // Combining 1990s + Play in Fridge yields empty state with Reset filters
    fireEvent.click(screen.getByRole('button', { name: 'Play in Fridge' }));
    expect(await screen.findByText('No titles match these filters.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    await waitFor(() => expect(posterTitles()).toEqual(['Toy Story', 'Cars', 'Coco']));
  });

  it('sorts Shows by Most episodes', async () => {
    serveArt();
    open('/fridge?view=shows');
    await screen.findByRole('heading', { name: 'Shows' });
    await chooseSelect('Sort shows', 'Most episodes');
    // Dragon (10 eps) -> Bluey (3 eps) -> Bleach Kai (2 eps)
    await waitFor(() => expect(posterTitles()).toEqual(['Dragon', 'Bluey', 'Bleach Kai']));
  });
});

describe('Search UX', () => {
  it('shows recent searches popover on empty focus and lets user pick or remove terms', async () => {
    addRecentSearch('totoro');
    addRecentSearch('bluey');
    serveArt();
    open();
    await screen.findByRole('region', { name: 'OMG TBA' });

    const box = screen.getByRole('searchbox', { name: 'Search your fridge' });
    fireEvent.focus(box);
    const popover = await screen.findByRole('region', { name: 'Recent searches' });
    expect(within(popover).getByRole('button', { name: 'bluey' })).toBeInTheDocument();
    expect(within(popover).getByRole('button', { name: 'totoro' })).toBeInTheDocument();

    fireEvent.click(within(popover).getByRole('button', { name: 'Remove totoro from recent searches' }));
    expect(within(popover).queryByRole('button', { name: 'totoro' })).toBeNull();

    fireEvent.click(within(popover).getByRole('button', { name: 'bluey' }));
    expect(box).toHaveValue('bluey');
    await waitFor(() => expect(posterTitles()).toContain('Bluey'));
  });

  it('filters search results via category pills while preserving total result count status and opens top result on Enter', async () => {
    serveArt();
    open();
    await screen.findByRole('region', { name: 'OMG TBA' });

    search('cars');
    const status = await screen.findByText('2 results for “cars”');
    expect(status).toBeInTheDocument();

    const filterGroup = screen.getByRole('group', { name: 'Filter search results' });
    const moviesPill = within(filterGroup).getByRole('button', { name: 'Movies' });
    const hitsPill = within(filterGroup).getByRole('button', { name: 'Chapters & Episodes' });

    fireEvent.click(hitsPill);
    expect(hitsPill).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('2 results for “cars”')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Open Cars/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Cars Race/ })).toBeInTheDocument();

    fireEvent.click(moviesPill);
    expect(moviesPill).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('2 results for “cars”')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Open Cars/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Cars Race/ })).toBeNull();

    // Pressing Enter (submitting search form) opens top result (Cars TitleDialog) when not watching
    fireEvent.submit(screen.getByRole('search'));
    expect(await screen.findByRole('dialog', { name: 'Cars' })).toBeInTheDocument();
  });

  it('shows live results while watching and closes Theater on Enter', async () => {
    serveArt();
    // Load the lazy module before starting the wait for the player controls.
    await import('./vod/VodTheater.jsx');
    open('/fridge?library=OMG');
    const theater = await screen.findByRole('region', { name: 'OMG TBA' });
    expect(await within(theater).findByRole('button', { name: 'Play' })).toBeEnabled();

    search('totoro');
    expect(await screen.findByRole('button', { name: /^Open My Neighbor Totoro/ })).toBeInTheDocument();
    expect(theater).toBeInTheDocument();

    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(theater).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^Open My Neighbor Totoro/ })).toBeInTheDocument();
  });
});

describe('Theme toggle', () => {
  it('cycles system -> dark -> light -> system on document.body.dataset.fridgeTheme and cleans up on unmount', async () => {
    serve([omg]);
    const { unmount } = open();
    await screen.findByRole('region', { name: 'OMG TBA' });

    expect(document.body.dataset.fridgeTheme).toBeUndefined();
    const toggle = screen.getByRole('button', { name: 'Theme: System (switch to dark)' });

    fireEvent.click(toggle);
    expect(document.body.dataset.fridgeTheme).toBe('dark');
    expect(toggle).toHaveAttribute('aria-label', 'Theme: Dark (switch to light)');

    fireEvent.click(toggle);
    expect(document.body.dataset.fridgeTheme).toBe('light');
    expect(toggle).toHaveAttribute('aria-label', 'Theme: Light (switch to system)');

    fireEvent.click(toggle);
    expect(document.body.dataset.fridgeTheme).toBeUndefined();
    expect(toggle).toHaveAttribute('aria-label', 'Theme: System (switch to dark)');

    // Set to dark, then unmount -> dataset.fridgeTheme cleaned up
    fireEvent.click(toggle);
    expect(document.body.dataset.fridgeTheme).toBe('dark');
    unmount();
    expect(document.body.dataset.fridgeTheme).toBeUndefined();
  });
});
