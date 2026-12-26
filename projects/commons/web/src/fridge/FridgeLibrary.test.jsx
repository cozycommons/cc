import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FridgeLibrary from './FridgeLibrary.jsx';
import { NO_CONTENT_ORIGIN } from './fridgeContent.js';
import { clearVodMetaCache } from './vod/useVodMeta.js';

const mocked = vi.hoisted(() => ({ identity: null, request: vi.fn(), signIn: vi.fn() }));
vi.mock('../components/commonsIdentity.js', () => ({
  useCommonsIdentity: () => mocked.identity,
  commonsRequest: (...args) => mocked.request(...args),
  signInToCommons: (...args) => mocked.signIn(...args),
  signOutOfCommons: vi.fn(),
  commonsSupabase: () => null,
}));
vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));

const HOSTILE = '<img src=x onerror=alert(1)>';
const API_BASE = 'https://api.example.test/fridge/c/T0k3n_-/';
const CONTENT_BASE = 'https://content.example.test/fridge/c/T0k3n_-/';
const course = { library_id: 'L1', label: HOSTILE, kind: 'media', entry: '', member_count: 4, bytes: 3 * 1024 ** 3, published_at: '2026-12-01T00:00:00Z' };
const site = { library_id: 'L2', label: 'Old homepage', kind: 'site', entry: 'index.html', member_count: 2, bytes: 2048, published_at: '2026-12-01T00:00:00Z' };
const lessons = [
  { path: 'lesson 1.mp4', size: 1024 ** 3, content_type: 'video/mp4', state: 'hot', pinned: true },
  { path: 'lesson 2.mp4', size: 1024 ** 3, content_type: 'video/mp4', state: 'cold', pinned: false },
  { path: `notes/${HOSTILE}.pdf`, size: 1000, content_type: 'application/pdf', state: 'filling', pinned: false },
  { path: '../../fridge/library', size: 10, content_type: 'audio/mpeg', state: 'queued', pinned: false },
];
const cache = { used_bytes: 1024 ** 3, reserved_bytes: 512 * 1024 ** 2, cap_bytes: 10 * 1024 ** 3, pinned_bytes: 1024 ** 3, items: [
  { item_id: 'a'.repeat(32), library_id: 'L1', path: 'lesson 1.mp4', size: 1024 ** 3, state: 'hot', pinned: true, last_access_at: '2026-12-15T00:00:00Z', expires_at: null },
  { item_id: 'b'.repeat(32), library_id: 'L9', path: HOSTILE, size: 512 * 1024 ** 2, state: 'filling', pinned: false, last_access_at: null, expires_at: '2026-12-20T00:00:00Z' },
] };

const metrics = {
  window_days: 30,
  totals: {
    hot_hits: 9,
    cold_thaws: 1,
    evictions: 0,
    hit_ratio: 0.9,
    bytes_thawed: 1024 ** 3,
    bytes_served: 5 * 1024 ** 3,
    drive_bytes_avoided: 4 * 1024 ** 3,
    avg_thaw_ms: 2400,
  },
  storage: {
    object_count: 10,
    library_count: 2,
    frozen_unpacked_bytes: 60 * 1024 ** 3,
    frozen_packed_bytes: 58 * 1024 ** 3,
    published_bytes: 3 * 1024 ** 3,
    hot_used_bytes: 1024 ** 3,
    hot_reserved_bytes: 0,
    hot_pinned_bytes: 0,
    hot_cap_bytes: 10 * 1024 ** 3,
    cold_offloaded_bytes: 59 * 1024 ** 3,
  },
  savings: {
    monthly_storage_saved_usd: { vps_block: 5.9, s3_standard: 1.36, supabase_storage: 1.24, r2: 0.89 },
    window_egress_saved_usd: { s3_standard: 0.45 },
    monthly_total_saved_usd: { vs_vps_block_plus_s3_egress: 6.35, vs_s3_storage_plus_egress: 1.81, vs_supabase_storage_plus_egress: 1.69, vs_r2_storage: 0.89 },
  },
  by_app: [
    {
      app: 'sprout',
      library_count: 1,
      published_bytes: 2 * 1024 ** 3,
      hot_hits: 9,
      cold_thaws: 1,
      evictions: 0,
      hit_ratio: 0.9,
      bytes_thawed: 1024 ** 3,
      bytes_served: 5 * 1024 ** 3,
    },
    {
      app: 'arcade',
      library_count: 1,
      published_bytes: 512 * 1024 ** 2,
      hot_hits: 4,
      cold_thaws: 0,
      evictions: 0,
      hit_ratio: 1,
      bytes_thawed: 0,
      bytes_served: 1024 ** 3,
    },
    {
      app: 'direct',
      library_count: 2,
      published_bytes: 512 * 1024 ** 2,
      hot_hits: 0,
      cold_thaws: 0,
      evictions: 0,
      hit_ratio: null,
      bytes_thawed: 0,
      bytes_served: 0,
    },
  ],
  by_endpoint: [
    {
      app: 'sprout',
      endpoint: 'fridge_content',
      library_label: 'sprout-canto-mando-foundations',
      hot_hits: 9,
      cold_thaws: 1,
      evictions: 0,
      hit_ratio: 0.9,
      bytes_thawed: 1024 ** 3,
      bytes_served: 5 * 1024 ** 3,
      avg_thaw_ms: 2400,
    },
  ],
  daily: [],
};

const emptyMetrics = {
  ...metrics,
  totals: {
    hot_hits: 0,
    cold_thaws: 0,
    evictions: 0,
    hit_ratio: null,
    bytes_thawed: 0,
    bytes_served: 0,
    drive_bytes_avoided: 0,
    avg_thaw_ms: null,
  },
  by_app: [],
  by_endpoint: [],
};

function coded(code) {
  return Object.assign(new Error('nope'), { code });
}

let members;
let base;
let routes;
function serve(overrides = {}) {
  routes = {
    '/fridge/library': () => ({ items: [course, site] }),
    '/fridge/cache': () => cache,
    '/fridge/metrics?days=30': () => emptyMetrics,
    '/fridge/metrics?days=7': () => ({ ...metrics, window_days: 7 }),
    '/fridge/metrics?days=90': () => ({ ...metrics, window_days: 90 }),
    '/fridge/library/L1/members': () => ({ members, next: null }),
    '/fridge/library/L1/ticket': () => ({ base_url: base, expires_at: '2099-01-01T00:00:00Z' }),
    '/fridge/library/L2/ticket': () => ({ base_url: base, expires_at: '2099-01-01T00:00:00Z' }),
    '/fridge/library/L1/warm': (options) => {
      members = members.map((member) => (options.body.paths.includes(member.path) ? { ...member, state: 'queued' } : member));
      return { items: options.body.paths.map((path) => ({ path, state: 'queued' })) };
    },
    ...overrides,
  };
  mocked.request.mockImplementation(async (path, options) => {
    const route = routes[path];
    if (!route) throw new Error(`unexpected ${path}`);
    return route(options);
  });
}

const open = () => render(<MemoryRouter initialEntries={['/fridge']}><FridgeLibrary /></MemoryRouter>);
async function browseCourse() {
  open();
  fireEvent.click(await screen.findByRole('button', { name: `Browse ${HOSTILE}` }));
  return screen.findByRole('table');
}

beforeEach(() => {
  window.localStorage.clear();
  clearVodMetaCache();
  mocked.identity = { status: 'signed-in', user: { id: 'u1' }, profile: { user_id: 'u1', display_name: 'Sam' } };
  mocked.request.mockReset(); mocked.signIn.mockReset();
  members = lessons.map((member) => ({ ...member }));
  base = API_BASE;
  serve();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('asks signed-out visitors to sign in and loads nothing', () => {
  mocked.identity = { status: 'signed-out', user: null, profile: null };
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
  expect(mocked.signIn).toHaveBeenCalledWith('/fridge');
  expect(mocked.request).not.toHaveBeenCalled();
});

it('lists published items and member states with hostile labels and paths as text', async () => {
  const table = await browseCourse();
  const library = screen.getByRole('heading', { name: 'Library' }).closest('section');
  expect(within(library).getByText(HOSTILE, { selector: 'strong' }).closest('li')).toHaveTextContent('Media · 3.0 GB · 4 files');
  expect(screen.getByText('Old homepage').closest('li')).toHaveTextContent('Site · 2.0 KB · 2 files');
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows.map((row) => within(row).getAllByRole('cell')[2].textContent)).toEqual(['Hot · Pinned', 'Cold', 'Thawing', 'Queued']);
  expect(within(table).getByText(`notes/${HOSTILE}.pdf`)).toBeInTheDocument();
  expect(within(table).getByText('2 videos · 4 files')).toBeInTheDocument();
  expect(document.body.querySelector('img[src="x"]')).toBeNull();
});

it('plays a hot video from the ticket and steps through the course', async () => {
  const table = await browseCourse();
  fireEvent.click(within(table).getByRole('button', { name: 'Open lesson 1.mp4' }));
  const video = await screen.findByTestId('fridge-video');
  expect(video).toHaveAttribute('src', `${API_BASE}lesson%201.mp4`);
  expect(mocked.request).toHaveBeenCalledWith('/fridge/library/L1/ticket', { method: 'POST', body: {} });
  const steps = screen.getByRole('group', { name: 'Videos' });
  expect(steps).toHaveTextContent('1 of 2');
  expect(within(steps).getByRole('button', { name: 'Previous' })).toBeDisabled();
  fireEvent.click(within(steps).getByRole('button', { name: 'Next' }));
  expect(await screen.findByText(/Thawing from your freezer/)).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/fridge/library/L1/warm', { method: 'POST', body: { paths: ['lesson 2.mp4'] } });
  expect(mocked.request.mock.calls.filter(([path]) => path.endsWith('/ticket'))).toHaveLength(1);
});

it('thaws a cold member, polls the members list and plays once it fills', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const table = await browseCourse();
  fireEvent.click(within(table).getByRole('button', { name: 'Open lesson 2.mp4' }));
  expect(await screen.findByText('Thawing from your freezer: Queued. Retrying every few seconds.')).toBeInTheDocument();
  expect(screen.queryByTestId('fridge-video')).toBeNull();
  members = members.map((member) => (member.path === 'lesson 2.mp4' ? { ...member, state: 'filling', bytes_ready: 512 * 1024 ** 2 } : member));
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(await screen.findByTestId('fridge-video')).toHaveAttribute('src', `${API_BASE}lesson%202.mp4`);
  expect(within(table).getByText('Thawing (50%)')).toBeInTheDocument();
});

it('treats a failed load on a hot video as reconnecting and retries the element', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const table = await browseCourse();
  fireEvent.click(within(table).getByRole('button', { name: 'Open lesson 1.mp4' }));
  const first = await screen.findByTestId('fridge-video');
  fireEvent.error(first);
  expect(await screen.findByText(/Reconnecting/)).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  const second = await screen.findByTestId('fridge-video');
  expect(second).not.toBe(first);
});

it('shows the cache_full refusal when warming does not fit', async () => {
  serve({ '/fridge/library/L1/warm': () => { throw coded('cache_full'); } });
  const table = await browseCourse();
  fireEvent.click(within(table).getByRole('button', { name: 'Open lesson 2.mp4' }));
  expect(await screen.findByText(/The hot cache is full of pinned or thawing files/)).toBeInTheDocument();
});

it('renders a pdf in a frame and refuses a member path that would climb out of the ticket', async () => {
  const table = await browseCourse();
  fireEvent.click(within(table).getByRole('button', { name: `Open notes/${HOSTILE}.pdf` }));
  expect(await screen.findByTestId('fridge-pdf')).toHaveAttribute('src', `${API_BASE}notes/${encodeURIComponent(HOSTILE)}.pdf`);
  fireEvent.click(within(table).getByRole('button', { name: 'Open ../../fridge/library' }));
  expect(await screen.findByText('This file has a path the browser cannot open safely.')).toBeInTheDocument();
  expect(screen.queryByTestId('fridge-audio')).toBeNull();
});

it('says sites need a content origin when the ticket is served from the API origin', async () => {
  const tab = { opener: 'page', close: vi.fn(), location: { href: '' } };
  vi.spyOn(window, 'open').mockReturnValue(tab);
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Browse Old homepage' }));
  serve({ '/fridge/library/L2/members': () => ({ members: [], next: null }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Open Old homepage in a new tab' }));
  expect(await screen.findByText(NO_CONTENT_ORIGIN)).toBeInTheDocument();
  expect(tab.close).toHaveBeenCalled();
  expect(tab.opener).toBeNull();
  expect(tab.location.href).toBe('');
});

it('opens a site entry in a new tab on the content origin', async () => {
  base = CONTENT_BASE;
  const tab = { opener: 'page', close: vi.fn(), location: { href: '' } };
  vi.spyOn(window, 'open').mockReturnValue(tab);
  serve({ '/fridge/library/L2/members': () => ({ members: [], next: null }) });
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Browse Old homepage' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Old homepage in a new tab' }));
  await waitFor(() => expect(tab.location.href).toBe(`${CONTENT_BASE}index.html`));
  expect(tab.close).not.toHaveBeenCalled();
  expect(screen.queryByText(NO_CONTENT_ORIGIN)).toBeNull();
});

it('shows cache usage and pins, unpins and evicts items', async () => {
  let current = cache;
  serve({
    '/fridge/cache': () => current,
    [`/fridge/cache/${'b'.repeat(32)}/pin`]: () => { throw coded('pin_limit'); },
    [`/fridge/cache/${'a'.repeat(32)}/unpin`]: () => {
      current = { ...current, items: current.items.map((item) => (item.item_id === 'a'.repeat(32) ? { ...item, pinned: false } : item)) };
      return { pinned: false };
    },
    [`/fridge/cache/${'b'.repeat(32)}`]: () => {
      current = { ...current, items: current.items.filter((item) => item.item_id !== 'b'.repeat(32)) };
      return null;
    },
  });
  open();
  const panel = (await screen.findByRole('heading', { name: 'Hot cache' })).closest('section');
  expect(await within(panel).findByRole('img', { name: '1.0 GB used and 512 MB reserved of 10 GB' })).toBeInTheDocument();
  expect(panel).toHaveTextContent('1.0 GB used · 512 MB reserved · 1.0 GB pinned · 10 GB cap');
  const hostile = within(panel).getByText(HOSTILE).closest('li');
  expect(hostile).toHaveTextContent('Unpublished · 512 MB · Thawing');
  expect(within(panel).getByText('lesson 1.mp4').closest('li')).toHaveTextContent(`${HOSTILE} · 1.0 GB · Hot · Pinned`);

  fireEvent.click(within(hostile).getByRole('button', { name: `Pin ${HOSTILE}` }));
  expect(await within(hostile).findByText('Pinned files may use at most half the cache. Unpin something first.')).toBeInTheDocument();

  fireEvent.click(within(panel).getByRole('button', { name: 'Unpin lesson 1.mp4' }));
  expect(await within(panel).findByRole('button', { name: 'Pin lesson 1.mp4' })).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith(`/fridge/cache/${'a'.repeat(32)}/unpin`, { method: 'POST', body: {} });

  fireEvent.click(within(hostile).getByRole('button', { name: `Evict ${HOSTILE}` }));
  await waitFor(() => expect(within(panel).queryByText(HOSTILE)).toBeNull());
  expect(mocked.request).toHaveBeenCalledWith(`/fridge/cache/${'b'.repeat(32)}`, { method: 'DELETE' });
});

it('explains cache_full on a pin and an empty library', async () => {
  serve({
    '/fridge/library': () => ({ items: [] }),
    [`/fridge/cache/${'b'.repeat(32)}/pin`]: () => { throw coded('cache_full'); },
  });
  open();
  expect(await screen.findByText(/Nothing published yet/)).toBeInTheDocument();
  fireEvent.click(await screen.findByRole('button', { name: `Pin ${HOSTILE}` }));
  expect(await screen.findByText(/The hot cache is full of pinned or thawing files/)).toBeInTheDocument();
});

it('grants and revokes scoped read access on owned libraries and marks shared ones', async () => {
  let grants = [];
  const sharedLib = {
    library_id: 'L3',
    label: 'Shared packs',
    kind: 'media',
    entry: '',
    member_count: 12,
    bytes: 4096,
    published_at: '2026-12-17T00:00:00Z',
    shared: true,
    owner_name: 'Alice',
  };
  serve({
    '/account/test-accounts/summary': () => ({ test_accounts: [] }),
    '/fridge/library': () => ({ items: [course, sharedLib] }),
    '/fridge/library/L1/grants': (options) => {
      if (options?.method === 'POST') {
        const created = {
          grant_id: 'G1',
          library_id: 'L1',
          grantee_user_id: 'u-jason',
          grantee_name: 'Jason',
          expires_at: '2026-12-24T00:00:00Z',
          created_at: '2026-12-17T00:00:00Z',
        };
        grants = [created];
        return created;
      }
      return { grants };
    },
    '/fridge/library/L1/grants/G1': () => {
      grants = [];
      return null;
    },
  });

  open();
  const sharedRow = (await screen.findByText('Shared packs')).closest('li');
  expect(sharedRow).toHaveTextContent('Shared by Alice');
  expect(within(sharedRow).queryByRole('button', { name: /^Share / })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: `Share ${HOSTILE}` }));
  const sharePanel = await screen.findByRole('region', { name: `Share ${HOSTILE}` });
  expect(await within(sharePanel).findByText(/Private to you/)).toBeInTheDocument();

  fireEvent.change(within(sharePanel).getByLabelText('Member email, username, or ID'), { target: { value: 'jason@example.test' } });
  fireEvent.change(within(sharePanel).getByLabelText('Expiration'), { target: { value: '7' } });
  fireEvent.click(within(sharePanel).getByRole('button', { name: 'Grant access' }));

  expect(await within(sharePanel).findByText('Jason')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/fridge/library/L1/grants', {
    method: 'POST',
    body: { grantee: 'jason@example.test', expires_in_days: 7 },
  });

  fireEvent.click(within(sharePanel).getByRole('button', { name: 'Revoke Jason' }));
  expect(await within(sharePanel).findByText(/Private to you/)).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/fridge/library/L1/grants/G1', { method: 'DELETE' });
});

it('renders video, audio, and image players without React key spread warnings', async () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  members = [
    { path: 'clip.mp4', size: 1024, content_type: 'video/mp4', state: 'hot', pinned: false },
    { path: 'track.mp3', size: 1024, content_type: 'audio/mpeg', state: 'hot', pinned: false },
    { path: 'poster.webp', size: 1024, content_type: 'image/webp', state: 'hot', pinned: false },
  ];
  const table = await browseCourse();

  fireEvent.click(within(table).getByRole('button', { name: 'Open clip.mp4' }));
  expect(await screen.findByTestId('fridge-video')).toHaveAttribute('src', `${API_BASE}clip.mp4`);

  fireEvent.click(within(table).getByRole('button', { name: 'Open track.mp3' }));
  expect(await screen.findByTestId('fridge-audio')).toHaveAttribute('src', `${API_BASE}track.mp3`);

  fireEvent.click(within(table).getByRole('button', { name: 'Open poster.webp' }));
  expect(await screen.findByTestId('fridge-image')).toHaveAttribute('src', `${API_BASE}poster.webp`);

  const messages = [...errorSpy.mock.calls, ...warnSpy.mock.calls].map((args) => args.join(' '));
  expect(messages.filter((msg) => /key|spread|JSX/i.test(msg))).toEqual([]);
});

it('renders storage summary, per-app and per-endpoint breakdowns, benchmark footnote, and switches windows', async () => {
  serve({ '/fridge/metrics?days=30': () => metrics });
  open();
  const panel = (await screen.findByRole('heading', { name: /Cold-tier usage/ })).closest('section');

  const summary = await within(panel).findByRole('region', { name: 'Storage and hit-rate summary' });
  expect(summary).toHaveTextContent('59 GB');
  expect(summary).toHaveTextContent('$5.90/mo');
  expect(summary).toHaveTextContent('S3 $1.36/mo');
  expect(summary).toHaveTextContent('R2 $0.89/mo');
  expect(summary).toHaveTextContent('S3 egress (30d) $0.45');
  expect(summary).toHaveTextContent('90%');
  expect(within(summary).getByRole('img', { name: 'Cache hit rate 90%: 9 hot hits, 1 cold thaw' })).toBeInTheDocument();
  expect(summary).toHaveTextContent('9 hot hits · 1 cold thaw · avg thaw 2.4 s');
  expect(summary).toHaveTextContent('4.0 GB');
  expect(summary).toHaveTextContent('5.0 GB served · 1.0 GB thawed');

  const apps = within(panel).getByRole('region', { name: 'By app (last 30 days)' });
  const sproutCard = within(apps).getByText('Sprout').closest('li');
  expect(sproutCard).toHaveTextContent('1 library');
  expect(sproutCard).toHaveTextContent('2.0 GB');
  expect(sproutCard).toHaveTextContent('90%');
  const arcadeCard = within(apps).getByText('Arcade').closest('li');
  expect(arcadeCard).toHaveTextContent('512 MB');
  expect(arcadeCard).toHaveTextContent('100%');
  const directCard = within(apps).getByText('Direct').closest('li');
  expect(directCard).toHaveTextContent('2 libraries');
  expect(directCard).toHaveTextContent('—');

  const table = within(panel).getByRole('table', { name: 'Endpoint activity (last 30 days)' });
  expect(within(table).getByText('Content stream (/fridge/c)')).toBeInTheDocument();
  expect(within(table).getByText('Sprout Foundations')).toBeInTheDocument();

  expect(panel).toHaveTextContent('$0.10/GiB·mo VPS block · $0.023 S3 · $0.015 R2 · $0.09 S3 egress');

  const win7 = within(panel).getByRole('button', { name: '7d' });
  const win30 = within(panel).getByRole('button', { name: '30d' });
  const win90 = within(panel).getByRole('button', { name: '90d' });
  expect(win30).toHaveAttribute('aria-pressed', 'true');
  expect(win7).toHaveAttribute('aria-pressed', 'false');
  expect(win90).toHaveAttribute('aria-pressed', 'false');

  fireEvent.click(win7);
  await waitFor(() => expect(mocked.request).toHaveBeenCalledWith('/fridge/metrics?days=7'));
  expect(win7).toHaveAttribute('aria-pressed', 'true');
  expect(win30).toHaveAttribute('aria-pressed', 'false');
  expect(within(panel).getByRole('table', { name: 'Endpoint activity (last 7 days)' })).toBeInTheDocument();
  expect(summary).toHaveTextContent('S3 egress (7d) $0.45');

  fireEvent.click(win90);
  await waitFor(() => expect(mocked.request).toHaveBeenCalledWith('/fridge/metrics?days=90'));
  expect(win90).toHaveAttribute('aria-pressed', 'true');
  expect(win7).toHaveAttribute('aria-pressed', 'false');
  expect(within(panel).getByRole('table', { name: 'Endpoint activity (last 90 days)' })).toBeInTheDocument();
  expect(summary).toHaveTextContent('S3 egress (90d) $0.45');

  fireEvent.click(win30);
  await waitFor(() => expect(mocked.request.mock.calls.filter(([path]) => path === '/fridge/metrics?days=30')).toHaveLength(2));
  expect(win30).toHaveAttribute('aria-pressed', 'true');
});

it('renders empty metrics state without per-app cards or endpoint table', async () => {
  serve({ '/fridge/metrics?days=30': () => emptyMetrics });
  open();
  const panel = (await screen.findByRole('heading', { name: /Cold-tier usage/ })).closest('section');
  expect(await within(panel).findByText('No endpoint reads or thaws recorded in the last 30 days yet.')).toBeInTheDocument();
  expect(within(panel).getByRole('img', { name: 'No cache reads recorded yet' })).toBeInTheDocument();
  expect(within(panel).queryByRole('region', { name: /By app/ })).toBeNull();
  expect(within(panel).queryByRole('table')).toBeNull();
  expect(panel).toHaveTextContent('$0.10/GiB·mo VPS block · $0.023 S3 · $0.015 R2 · $0.09 S3 egress');
});

it('shows an error alert in metrics and recovers on retry', async () => {
  let attempts = 0;
  serve({
    '/fridge/metrics?days=30': () => {
      attempts += 1;
      if (attempts === 1) throw coded('rate_limited');
      return metrics;
    },
  });
  open();
  const panel = (await screen.findByRole('heading', { name: /Cold-tier usage/ })).closest('section');
  const alert = await within(panel).findByRole('alert');
  expect(alert).toHaveTextContent('Too many requests. Wait a minute and try again.');

  fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
  expect(await within(panel).findByRole('table', { name: 'Endpoint activity (last 30 days)' })).toBeInTheDocument();
  expect(within(panel).queryByRole('alert')).toBeNull();
});

it('renders hostile app, endpoint, and library labels in metrics strictly as text', async () => {
  const hostileScript = '<script>alert(2)</script>';
  serve({
    '/fridge/metrics?days=30': () => ({
      ...metrics,
      by_app: [
        {
          app: HOSTILE,
          library_count: 1,
          published_bytes: 1024,
          hot_hits: 2,
          cold_thaws: 1,
          evictions: 0,
          hit_ratio: 0.67,
          bytes_thawed: 512,
          bytes_served: 1024,
        },
      ],
      by_endpoint: [
        {
          app: HOSTILE,
          endpoint: hostileScript,
          library_label: HOSTILE,
          hot_hits: 2,
          cold_thaws: 1,
          evictions: 0,
          hit_ratio: 0.67,
          bytes_thawed: 512,
          bytes_served: 1024,
          avg_thaw_ms: 450,
        },
      ],
    }),
  });
  open();
  const panel = (await screen.findByRole('heading', { name: /Cold-tier usage/ })).closest('section');
  const apps = await within(panel).findByRole('region', { name: 'By app (last 30 days)' });
  expect(within(apps).getByText(HOSTILE)).toBeInTheDocument();
  const table = within(panel).getByRole('table', { name: 'Endpoint activity (last 30 days)' });
  expect(within(table).getAllByText(HOSTILE)).toHaveLength(2);
  expect(within(table).getByText(hostileScript)).toBeInTheDocument();
  expect(document.body.querySelector('img[src="x"]')).toBeNull();
  expect(document.body.querySelector('script')).toBeNull();
});

it('renders hostile vod.json as text, warms cold posters without rendering img, and never warms video on browse', async () => {
  const OriginalIO = window.IntersectionObserver;
  window.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(target) { this.cb([{ isIntersecting: true, target }]); }
    unobserve() {}
    disconnect() {}
  };
  try {
    const vodLib = {
      library_id: 'LV1',
      label: 'coachella-2023-omg-tba',
      kind: 'media',
      entry: 'set.mp4',
      member_count: 3,
      bytes: 1800 * 1024 ** 2,
      published_at: '2026-12-20T00:00:00Z',
    };
    const vodMembers = [
      { path: 'set.mp4', size: 1800 * 1024 ** 2, content_type: 'video/mp4', state: 'cold', bytes_ready: 0, pinned: false },
      { path: 'poster.jpg', size: 68000, content_type: 'image/jpeg', state: 'cold', bytes_ready: 0, pinned: false },
      { path: 'vod.json', size: 400, content_type: 'application/json', state: 'hot', bytes_ready: 400, pinned: false },
    ];
    const warmPaths = [];
    serve({
      '/fridge/library': () => ({ items: [vodLib] }),
      '/fridge/library/LV1/members': () => ({ members: vodMembers, next: null }),
      '/fridge/library/LV1/sidecar?path=vod.json': () => ({
        path: 'vod.json',
        text: JSON.stringify({
          version: 1,
          title: HOSTILE,
          subtitle: 'Skrillex x Four Tet x Fred again..',
          duration_s: 5432,
          poster: 'poster.jpg',
          chapters: [
            { time: 0, title: 'Rumble (Intro)' },
            { time: 210, title: 'Baby Again..' },
          ],
        }),
      }),
      '/fridge/library/LV1/warm': (options) => {
        warmPaths.push(...options.body.paths);
        return { items: options.body.paths.map((path) => ({ path, state: 'queued' })) };
      },
      '/fridge/library/LV1/ticket': () => ({ base_url: API_BASE, expires_at: '2099-01-01T00:00:00Z' }),
    });

    open();
    const browseBtn = await screen.findByRole('button', { name: `Browse ${HOSTILE}` });
    fireEvent.click(browseBtn);
    expect(await screen.findByRole('heading', { name: HOSTILE })).toBeInTheDocument();
    expect(document.body.querySelector('img[src="x"]')).toBeNull();
    expect(document.body.querySelector('img[src*="poster.jpg"]')).toBeNull();
    expect(warmPaths).toContain('poster.jpg');
    expect(warmPaths).not.toContain('set.mp4');
    expect(screen.getByRole('button', { name: /Thaw to download/ })).toBeInTheDocument();
  } finally {
    window.IntersectionObserver = OriginalIO;
  }
});

it('handles chapters, unreachable chapter seek, download link, copy moment, shortcuts, and shared hiding', async () => {
  const OriginalIO = window.IntersectionObserver;
  window.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(target) { this.cb([{ isIntersecting: true, target }]); }
    unobserve() {}
    disconnect() {}
  };
  try {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const vodLib = {
      library_id: 'LV2',
      label: 'coachella-hot',
      kind: 'media',
      entry: 'set.mp4',
      member_count: 2,
      bytes: 1800 * 1024 ** 2,
      published_at: '2026-12-20T00:00:00Z',
      shared: true,
      owner_name: 'Alice',
    };
    let vodMembers = [
      { path: 'set.mp4', size: 1000, content_type: 'video/mp4', state: 'filling', bytes_ready: 200, pinned: false },
      { path: 'vod.json', size: 300, content_type: 'application/json', state: 'hot', bytes_ready: 300, pinned: false },
    ];
    serve({
      '/fridge/library': () => ({ items: [vodLib] }),
      '/fridge/library/LV2/members': () => ({ members: vodMembers, next: null }),
      '/fridge/library/LV2/sidecar?path=vod.json': () => ({
        path: 'vod.json',
        text: JSON.stringify({
          version: 1,
          title: 'OMG TBA',
          duration_s: 1000,
          chapters: [
            { time: 0, title: 'Intro' },
            { time: 100, title: 'Early Track' },
            { time: 800, title: 'Late Track' },
          ],
        }),
      }),
      '/fridge/library/LV2/ticket': () => ({ base_url: API_BASE, expires_at: '2099-01-01T00:00:00Z' }),
    });

    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Browse OMG TBA' }));
    expect(await screen.findByRole('heading', { name: 'OMG TBA' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Keep in hot cache/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Share/ })).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    const video = await screen.findByTestId('fridge-video');
    Object.defineProperty(video, 'duration', { value: 1000, configurable: true });
    fireEvent.loadedMetadata(video);

    fireEvent.click(screen.getByRole('button', { name: /Early Track/ }));
    expect(video.currentTime).toBe(100);

    fireEvent.click(screen.getByRole('button', { name: /Late Track/ }));
    expect(await screen.findByText(/Thawing up to 13:20/)).toBeInTheDocument();

    const pauseSpy = vi.spyOn(video, 'pause').mockImplementation(() => {});
    const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined);
    const theater = screen.getByRole('heading', { name: 'OMG TBA' }).closest('section');
    fireEvent.keyDown(theater, { key: 'j' });
    expect(video.currentTime).toBe(90);

    const copyBtn = screen.getByRole('button', { name: 'Copy moment' });
    fireEvent.keyDown(copyBtn, { key: ' ' });
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(playSpy).not.toHaveBeenCalled();

    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const copiedText = writeText.mock.calls[0][0];
    expect(copiedText).toContain('/fridge?library=LV2');
    expect(copiedText).not.toContain('/fridge/c/');

    expect(screen.getByRole('button', { name: /Download ready after thawing/ })).toBeDisabled();
    vodMembers = vodMembers.map((m) => (m.path === 'set.mp4' ? { ...m, state: 'hot', bytes_ready: 1000 } : m));
    fireEvent.click(screen.getByRole('button', { name: 'Close OMG TBA' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Browse OMG TBA' }));
    const dlLink = await screen.findByRole('link', { name: /Download 1000 B/ });
    expect(dlLink).toHaveAttribute('href', `${API_BASE}set.mp4?download=1`);
  } finally {
    window.IntersectionObserver = OriginalIO;
  }
});

it('restores a deep link in idle state without auto-thawing or autoplaying', async () => {
  const warmSpy = vi.fn();
  serve({ '/fridge/library/L1/warm': warmSpy });
  render(
    <MemoryRouter initialEntries={['/fridge?library=L1&file=lesson%202.mp4&t=120']}>
      <FridgeLibrary />
    </MemoryRouter>,
  );
  expect(await screen.findByRole('heading', { name: HOSTILE })).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Play' })).toBeInTheDocument();
  expect(screen.queryByTestId('fridge-video')).toBeNull();
  expect(warmSpy).not.toHaveBeenCalled();
});

it('shows nothing from the last account when another tab switches account', async () => {
  const page = () => <MemoryRouter initialEntries={['/fridge']}><FridgeLibrary /></MemoryRouter>;
  const view = render(page());
  await waitFor(() => expect(screen.queryAllByText(HOSTILE).length).toBeGreaterThan(0));
  mocked.request.mockImplementation(() => new Promise(() => {}));
  mocked.identity = { status: 'signed-in', user: { id: 'u2' }, profile: { user_id: 'u2', display_name: 'Bo' } };
  view.rerender(page());
  expect(screen.queryAllByText(HOSTILE)).toHaveLength(0);
  expect(screen.getByText('Loading your library…')).toBeInTheDocument();
  expect(mocked.request).toHaveBeenCalledWith('/fridge/library');
});
