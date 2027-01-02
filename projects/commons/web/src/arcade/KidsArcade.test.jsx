import React from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import KidsArcade from './KidsArcade.jsx';
import {page} from './reopenPage.js';
import {sender} from '../perf/perfClient.js';
import {reporter} from '../perf/perfReports.js';
import {readQr} from '../perf/readQr.js';
import {decodePhotoCode} from '@cozy/perf/photoCode.mjs';

const shared = vi.hoisted(() => ({
  session: {user: {id: 'alice'}, access_token: 'test-token'},
  bundle: {
    installed: true,
    games: [
      {id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', group: 'Classic Games'},
      {id: 'halo-ce', title: 'Halo: Combat Evolved', kind: 'web_bundle', group: 'Xbox Games'},
      {id: 'marble-run', title: 'Marble Run', kind: 'web_bundle', group: 'Kids', description: 'Aim and match bubbles.'},
      {id: 'feed-toy', title: 'Silly Head', kind: 'flash', group: 'Kids', description: 'Tap and discover.'},
      {id: 'pizza-oven', title: 'Big Kitchen', kind: 'web_bundle', group: 'Kids', age_band: 'toddler'},
    ],
  },
  profile: {
    das_ms: 200,
    kids: {hidden_ids: [], hold_to_exit: false, muted: false, preset: 'all'},
  },
}));

const authListeners = vi.hoisted(() => new Set());
const mockSupabase = vi.hoisted(() => ({
  auth: {
    getSession: async () => ({data: {session: shared.session}}),
    refreshSession: vi.fn(async () => ({data: {session: null}})),
    onAuthStateChange: (callback) => {
      authListeners.add(callback);
      return {data: {subscription: {unsubscribe: () => authListeners.delete(callback)}}};
    },
  },
}));

vi.mock('../contexts/SupabaseContext', () => ({useSupabase: () => ({supabase: mockSupabase})}));
vi.mock('../api', () => ({getUrl: () => 'http://localhost:8000'}));

const REOPENED = 'cozy.kids.reopened.v1';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.spyOn(page, 'reload').mockReset().mockImplementation(() => {});
  mockSupabase.auth.refreshSession.mockReset().mockResolvedValue({data: {session: null}});
  shared.session = {user: {id: 'alice'}, access_token: 'test-token'};
  shared.profile = {
    das_ms: 200,
    kids: {hidden_ids: [], hold_to_exit: false, muted: false, preset: 'all'},
  };
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => ({
    ok: true,
    json: async () => {
      if (url.endsWith('/arcade/package')) return shared.bundle;
      if (url.endsWith('/arcade/profile')) return shared.profile;
      if (url.endsWith('/arcade/profile/kids') && options.method === 'PUT') return JSON.parse(options.body);
      if (url.endsWith('/fridge/library')) return {items: []};
      if (url.endsWith('/arcade/sessions') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        if (['marble-run', 'pizza-oven'].includes(body.game)) {
          return {id: 'sess-1', game: body.game, kind: 'web_bundle', launch_url: 'http://localhost:8000/arcade/w/wl.abc.def/'};
        }
        return {id: 'sess-2', game: body.game, kind: 'flash'};
      }
      return {};
    },
  })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('KidsArcade', () => {
  it('injects the dedicated /arcade-kids.webmanifest and filters strictly to group: Kids', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);

    expect(await screen.findByRole('button', {name: 'Play Marble Run'})).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Play Silly Head'})).toBeInTheDocument();
    expect(screen.queryByText(/Boxhead/)).toBeNull();
    expect(screen.queryByText(/Halo/)).toBeNull();
    expect(screen.queryByRole('link', {name: /Open Full Cozy Arcade/i})).toBeNull();

    const manifest = document.head.querySelector('link[rel="manifest"]');
    expect(manifest?.getAttribute('href')).toBe('/arcade-kids.webmanifest');
  });

  it('respects profile-level kids.hidden_ids and launches web_bundle inside the stage iframe', async () => {
    shared.profile.kids.hidden_ids = ['feed-toy'];
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);

    const playBtn = await screen.findByRole('button', {name: 'Play Marble Run'});
    expect(screen.queryByRole('button', {name: 'Play Silly Head'})).toBeNull();

    fireEvent.click(playBtn);
    const frame = await screen.findByTitle('Marble Run game');
    expect(new URL(frame.src).pathname).toBe('/arcade/w/wl.abc.def/');
    const sessionCall = fetch.mock.calls.find(([url]) => url.endsWith('/arcade/sessions'));
    expect(new URL(frame.src).searchParams.get('cz_frame')).toBe(sessionCall[1].headers['X-Request-ID'].split('-')[1]);

    // Exit returns cleanly to the shelf
    fireEvent.pointerDown(screen.getByRole('button', {name: /Back to Cozy Kids/i}));
    await waitFor(() => expect(screen.queryByTitle('Marble Run game')).toBeNull());
    expect(screen.getByRole('button', {name: 'Play Marble Run'})).toBeInTheDocument();
  });

  it('gives the big games a place in the meadow and puts the others on the train', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    const train = await screen.findByRole('list', {name: 'Game train'});
    await screen.findByRole('button', {name: 'Play Big Kitchen'});
    expect(within(train).queryByRole('button', {name: 'Play Big Kitchen'})).toBeNull();
    expect(within(train).getByRole('button', {name: 'Play Marble Run'})).toBeInTheDocument();
    expect(within(train).getByRole('button', {name: 'Play Silly Head'})).toBeInTheDocument();
  });

  const withLongShelf = (count) => {
    const before = shared.bundle;
    const ids = Array.from({length: count}, (_, i) => `game-${i}`);
    shared.bundle = {...before, games: ids.map((id) => ({id, title: id, kind: 'web_bundle', group: 'Kids'}))};
    return [ids, () => { shared.bundle = before; }];
  };

  const world = () => within(screen.getByRole('region', {name: 'Every game'}));

  it('keeps the train short and puts every game further down the page', async () => {
    const [ids, restore] = withLongShelf(20);
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      expect(await screen.findByRole('button', {name: 'More games'})).toBeInTheDocument();
      expect(world().getAllByRole('button', {name: /^Play /}).map((el) => el.getAttribute('aria-label')).sort()).toEqual(ids.map((id) => `Play ${id}`).sort());
      expect(within(screen.getByRole('list', {name: 'Game train'})).getAllByRole('button', {name: /^Play /})).toHaveLength(7);
    } finally {
      restore();
    }
  });

  it.each([['a short shelf', 0], ['the train and the world', 20]])('marks only the new games, on %s', async (_name, others) => {
    const [, restore] = withLongShelf(others);
    const fresh = ['element-sandbox', 'color-pour', 'hill-bike', 'giant-garden'];
    shared.bundle.games.push(...[...fresh, 'choo-choo'].map((id) => ({id, title: id, kind: 'web_bundle', group: 'Kids'})));
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      await screen.findAllByRole('button', {name: 'Play color-pour'});
      const buttons = screen.getAllByRole('button', {name: /^Play /});
      const marked = buttons.filter((button) => button.querySelector('.kids-new'));
      expect([...new Set(marked.map((button) => button.getAttribute('aria-label')))].sort()).toEqual(fresh.map((id) => `Play ${id}`).sort());
      expect(marked).toEqual(buttons.filter((button) => fresh.includes(button.getAttribute('aria-label').slice(5))));
      for (const button of marked) {
        expect(button).toHaveAttribute('aria-description', 'New');
        expect(button.querySelector('.kids-new')).toHaveTextContent('NEW');
      }
    } finally {
      restore();
    }
  });

  it('travels down from the train or a pull, and back up', async () => {
    const [, restore] = withLongShelf(20);
    const trips = [];
    Element.prototype.scrollTo = function scrollTo({top}) { trips.push(top); };
    try {
      const {container} = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', {name: 'More games'}));
      expect(trips).toHaveLength(1);
      const page = container.querySelector('.kw');
      const swipe = (x, y) => {
        fireEvent.touchStart(page, {touches: [{clientX: 100, clientY: 100}]});
        fireEvent.touchEnd(page, {changedTouches: [{clientX: x, clientY: y}]});
      };
      swipe(180, 180);
      expect(trips).toHaveLength(1);
      swipe(104, 220);
      expect(trips).toHaveLength(2);
      page.scrollTop = 900;
      fireEvent.scroll(page);
      fireEvent.click(screen.getByRole('button', {name: 'Back to the top'}));
      expect(trips.at(-1)).toBe(0);
    } finally {
      delete Element.prototype.scrollTo;
      restore();
    }
  });

  it('comes back to the same spot after a game, and counts the play', async () => {
    const [, restore] = withLongShelf(20);
    try {
      const {container} = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      await screen.findByRole('button', {name: 'More games'});
      const page = container.querySelector('.kw');
      page.scrollTop = 640;
      fireEvent.scroll(page);
      fireEvent.click(world().getByRole('button', {name: 'Play game-12'}));
      await screen.findByTitle('game-12 game');
      fireEvent.pointerDown(screen.getByRole('button', {name: /Back to Cozy Kids/i}));
      await screen.findByRole('button', {name: 'More games'});
      expect(container.querySelector('.kw').scrollTop).toBe(640);
      expect(JSON.parse(localStorage.getItem('arcade.kids.train.v1')).plays).toEqual({'game-12': 1});
    } finally {
      restore();
    }
  });

  it('remembers the hiding animals found today', async () => {
    const [, restore] = withLongShelf(20);
    try {
      const view = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      expect(await screen.findByRole('button', {name: 'Moon party, 0 of 1 friends found'})).toBeInTheDocument();
      expect(screen.queryByText(/friends found/)).toBeNull();
      expect(document.querySelectorAll('.kw-face:not(.is-here)')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', {name: 'Who is hiding?'}));
      expect(screen.getByText('Everyone is here!')).toBeInTheDocument();
      view.unmount();
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      expect(await screen.findByText('Everyone is here!')).toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it('shows a short shelf whole, with no extra page', async () => {
    const [ids, restore] = withLongShelf(8);
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      await waitFor(() => expect(shelf()).toHaveLength(ids.length));
      expect(screen.queryByRole('button', {name: 'More games'})).toBeNull();
    } finally {
      restore();
    }
  });

  it('shows games without waiting for Cozy Fridge', async () => {
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (url.endsWith('/fridge/library') ? new Promise(() => {}) : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    expect(await screen.findByRole('button', {name: 'Play Big Kitchen'})).toBeInTheDocument();
  });

  it('shows the last known games before the server answers', async () => {
    const {unmount} = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await screen.findByRole('button', {name: 'Play Big Kitchen'});
    unmount();
    fetch.mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    expect(screen.getByRole('button', {name: 'Play Big Kitchen'})).toBeInTheDocument();
    expect(screen.queryByText(/Halo/)).toBeNull();
  });

  it('gives signed-out visitors a playable meadow, a way in, and no remembered games', async () => {
    localStorage.setItem('arcade.kids.catalog.v1', JSON.stringify([shared.bundle.games[4]]));
    shared.session = null;
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (url.endsWith('/guest/catalog') ? Promise.resolve({ok: true, json: async () => ({games: []})}) : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    expect(await screen.findByText(/hold Parents to open the games/i)).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Oven'})).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole('list', {name: 'Game train'}));
    expect(document.querySelectorAll('.km-sprinkle')).toHaveLength(1);
    fireEvent.pointerDown(screen.getByRole('button', {name: 'Toot the train'}));
    expect(document.querySelectorAll('.km-sprinkle')).toHaveLength(1);
    expect(screen.queryByRole('button', {name: /^Play /})).toBeNull();
    expect(localStorage.getItem('arcade.kids.catalog.v1')).toBeNull();
    expect(fetch.mock.calls.some(([url]) => /telemetry|perf-ticket/.test(url))).toBe(false);
  });

  const switchTo = (session) => act(async () => {
    shared.session = session;
    authListeners.forEach((listener) => listener(session ? 'SIGNED_IN' : 'SIGNED_OUT', session));
  });

  it('opens the member shelf when another tab signs in', async () => {
    shared.session = null;
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (url.endsWith('/guest/catalog') ? Promise.resolve({ok: true, json: async () => ({games: []})}) : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    expect(await screen.findByText(/hold Parents to open the games/i)).toBeInTheDocument();
    await switchTo({user: {id: 'alice'}, access_token: 'test-token'});
    expect(await screen.findByRole('button', {name: 'Play Marble Run'})).toBeInTheDocument();
  });

  it.each([
    ['signs out', null],
    ['switches account', {user: {id: 'bob'}, access_token: 'bob-token'}],
  ])('closes the open game when another tab %s, but not when the same account is reported again', async (_name, next) => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Marble Run'}));
    const frame = await screen.findByTitle('Marble Run game');
    await switchTo({user: {id: 'alice'}, access_token: 'refreshed-token'});
    expect(screen.getByTitle('Marble Run game')).toBe(frame);
    await switchTo(next);
    expect(screen.queryByTitle('Marble Run game')).toBeNull();
  });

  it('plays through the iPad silent switch unless muted, and hands the setting back on leaving', async () => {
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), {audioSession: {type: 'auto'}}));
    const {unmount} = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await screen.findByRole('button', {name: 'Play Big Kitchen'});
    expect(navigator.audioSession.type).toBe('playback');
    fireEvent.click(screen.getByRole('button', {name: 'Mute sound'}));
    expect(navigator.audioSession.type).toBe('auto');
    fireEvent.click(screen.getByRole('button', {name: 'Unmute calm sound'}));
    expect(navigator.audioSession.type).toBe('playback');
    unmount();
    expect(navigator.audioSession.type).toBe('auto');
  });

  it('launches Flash Kids games in the isolated /arcade/frame player', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Silly Head'}));
    const frame = await screen.findByTitle('Silly Head game');
    expect(frame.getAttribute('src')).toBe('http://localhost:8000/arcade/frame');
  });

  const cover = () => screen.queryByRole('progressbar', {name: 'Loading Big Kitchen'});
  const reports = () => fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/telemetry/load')).map(([, options]) => JSON.parse(options.body));
  // What pages the team: a failure outcome, or any report with a photo code.
  const seen = () => reports().filter((sent) => sent.photo_code || ['stuck', 'unsure'].includes(sent.outcome));
  const reportButton = () => screen.getByRole('button', {name: /^Copy game report CZ-/});
  const shownCode = () => decodePhotoCode(reportButton().getAttribute('aria-label').slice(-12));

  it('covers a game until it opens, and offers another go when it does not', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const frame = await screen.findByTitle('Big Kitchen game');
    vi.useFakeTimers();
    try {
      expect(cover()).toBeInTheDocument();
      // It spoke, so this is the game's own page, and it may be playing.
      act(() => {
        window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'cozy-perf-hello'}}));
      });
      fireEvent.load(frame);
      expect(cover()).toBeInTheDocument();
      expect(screen.queryByRole('button', {name: /^Copy game report/})).toBeNull();
      act(() => { vi.advanceTimersByTime(8000); });
      expect(cover()).toBeNull();
      expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument();
      expect(shownCode()).toMatchObject({stage: 'warm', errorClass: 'stalled'});
      expect(reports().filter((sent) => sent.outcome === 'unsure')).toHaveLength(1);
      act(() => {
        window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'cozy-game-ready'}}));
      });
      expect(screen.queryByRole('button', {name: 'Try again'})).toBeNull();
      act(() => { vi.advanceTimersByTime(60000); });
      expect(screen.queryByRole('button', {name: 'Try again'})).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  const shelf = () => screen.queryAllByRole('button', {name: /^Play /}).map((el) => el.getAttribute('aria-label'));
  const withFridge = (items) => {
    const {games} = shared.bundle;
    shared.bundle = {...shared.bundle, games: [...games, {id: 'pokemon-gen1', title: 'Pokémon', kind: 'web_bundle', group: 'Handheld Games'}]};
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/fridge/library')) return {ok: true, json: async () => ({items})};
      if (options?.method === 'POST' && options.body.includes('pokemon-gen1')) {
        return {ok: true, json: async () => ({id: 's', game: 'pokemon-gen1', kind: 'web_bundle', launch_url: 'http://localhost:8000/arcade/w/wl.abc.def/', profile_token: 'wp.a.b'})};
      }
      return answer(url, options);
    });
    return () => { shared.bundle = {...shared.bundle, games}; };
  };

  it.each(['all', 'toddler', 'older'])('gives Pokémon its own spot for a player whose Fridge can open it (%s)', async (preset) => {
    shared.profile.kids.preset = preset;
    const restore = withFridge([{library_id: 'p', app: 'arcade', label: 'pokemon-gen1-20261224', shared: true}]);
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      await waitFor(() => expect(shelf()).toContain('Play Pokémon'));
      expect(within(screen.getByRole('list', {name: 'Game train'})).queryByRole('button', {name: 'Play Pokémon'})).toBeNull();
      fireEvent.click(screen.getByRole('button', {name: 'Play Pokémon'}));
      const url = new URL((await screen.findByTitle('Pokémon game')).src);
      expect(url.searchParams.get('kids')).toBe('1');
      expect(url.searchParams.get('cz_frame')).toMatch(/^[0-9a-f]{16}$/);
      const hash = new URLSearchParams(url.hash.slice(1));
      expect(hash.get('profile')).toBe('wp.a.b');
      expect(hash.get('fridge_api')).toBe('/arcade/w/wl.abc.def/arcade/pokemon-gen1/fridge');
      expect(hash.get('vault_api')).toBe('/arcade/w/wl.abc.def/arcade/pokemon-gen1/vault');
    } finally {
      restore();
    }
  });

  it('leaves Pokémon off for a player with no copy of it', async () => {
    const restore = withFridge([{library_id: 'h', app: 'arcade', label: 'halo-ce-maps'}]);
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      await waitFor(() => expect(shelf()).toHaveLength(3));
      expect(shelf()).not.toContain('Play Pokémon');
    } finally {
      restore();
    }
  });

  it('shows a loading page while a slow game is being asked for', async () => {
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (url.endsWith('/arcade/sessions') ? new Promise(() => {}) : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    const game = await screen.findByRole('button', {name: 'Play Big Kitchen'});
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      fireEvent.click(game);
      act(() => { vi.advanceTimersByTime(1300); });
      expect(cover()).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(9000); });
      expect(screen.getByText(/Still loading/)).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(21000); });
      expect(cover()).toBeNull();
      expect(screen.getByText('Big Kitchen is taking too long. Tap it to try again.')).toBeInTheDocument();
      expect(shownCode()).toMatchObject({stage: 'connect', errorClass: 'timeout'});
      const report = reports().find((sent) => sent.outcome === 'session_timeout');
      expect(shownCode().normalized).toBe(report.photo_code);
      expect(report.request_id).toBe(`cz-${report.trace}-2`);
      const emit = vi.spyOn(sender, 'emit');
      fetch.mockImplementation(answer);
      fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({trace: report.trace, status: 'retry', game: 'pizza-oven'}));
      emit.mockRestore();
      expect(await screen.findByTitle('Big Kitchen game')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads the page again by itself once when no frame opens, telling Perf quietly, and comes back to the game', async () => {
    const {unmount} = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      await screen.findByTitle('Big Kitchen game');
      page.reload.mockImplementation(() => { expect(reports().some((sent) => sent.outcome === 'reloaded')).toBe(true); });
      act(() => { vi.advanceTimersByTime(20500); });
      expect(page.reload).toHaveBeenCalledOnce();
      expect(screen.queryByText(/did not open/)).toBeNull();
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      expect(seen()).toEqual([]);
      expect(reports().filter((sent) => sent.game === 'pizza-oven').map((sent) => sent.outcome)).toEqual(['reloaded']);
      unmount();
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      await screen.findByTitle('Big Kitchen game');
      act(() => { vi.advanceTimersByTime(20500); });
      expect(page.reload).toHaveBeenCalledOnce();
      expect(screen.getByText(/did not open/)).toBeInTheDocument();
      expect(seen()).toMatchObject([{outcome: 'stuck', retries: 1}]);
      fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
      expect(page.reload).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers a page reload only on request after a fresh frame also loads silently', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const first = await screen.findByTitle('Big Kitchen game');
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      fireEvent.load(first);
      act(() => { vi.advanceTimersByTime(8500); });
      expect(screen.queryByText(/did not open/)).toBeNull();
      const second = await screen.findByTitle('Big Kitchen game');
      expect(second).not.toBe(first);
      expect(seen()).toEqual([]);
      fireEvent.load(second);
      act(() => { vi.advanceTimersByTime(30000); });
      // Never uncovered: what is in there is not a game.
      expect(screen.getByText(/did not open/)).toBeVisible();
      expect(seen()).toMatchObject([{outcome: 'stuck', retries: 1}]);
      expect(page.reload).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
      expect(page.reload).toHaveBeenCalledOnce();
      expect(JSON.parse(sessionStorage.getItem('cozy.kids.resume.v1'))).toMatchObject({game: 'pizza-oven', retries: 2});
    } finally {
      vi.useRealTimers();
    }
  });

  it('uncovers a painted frame even when its ready message was missed', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const frame = await screen.findByTitle('Big Kitchen game');
    vi.useFakeTimers();
    try {
      act(() => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'cozy-game-painted'},
        }));
      });
      expect(cover()).toBeNull();
      act(() => { vi.advanceTimersByTime(20500); });
      expect(page.reload).not.toHaveBeenCalled();
      expect(reports().some((sent) => sent.outcome === 'stuck')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never loads the page again without a network', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      await screen.findByTitle('Big Kitchen game');
      act(() => { vi.advanceTimersByTime(20500); });
      expect(screen.getByText(/did not open/)).toBeInTheDocument();
      expect(page.reload).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('keeps the loading page and offers Try again when a game never loads', async () => {
    sessionStorage.setItem(REOPENED, String(Date.now()));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      await screen.findByTitle('Big Kitchen game');
      expect(screen.queryByRole('button', {name: 'Try again'})).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(20500); });
      expect(screen.getByText(/did not open/)).toBeInTheDocument();
      expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument();
      expect(reportButton().querySelector('svg path')).toBeVisible();
      expect(readQr(reportButton().querySelector('svg'))).toMatch(new RegExp(`^${shownCode().normalized} \\d\\d:\\d\\dZ [0-9a-f]{7}$`));
      expect(screen.queryByText(/Help for grown-ups|ticket in|^CZ-/)).toBeNull();
      expect(shownCode()).toMatchObject({stage: 'download', errorClass: 'stalled'});
      const stuck = reports().find((sent) => sent.outcome === 'stuck');
      expect(stuck.photo_code).toBe(shownCode().normalized);
      expect(fetch.mock.calls.some(([url]) => url.endsWith('?cz_probe=' + stuck.trace))).toBe(true);
      expect(stuck.trace.startsWith(decodePhotoCode(stuck.photo_code).tracePrefix)).toBe(true);
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', Object.create(navigator, {clipboard: {value: {writeText}}}));
      await act(async () => { fireEvent.click(reportButton()); });
      const report = writeText.mock.calls[0][0];
      expect(report).toContain(stuck.photo_code);
      expect(report).toMatch(/Signed in .*ticket in .*no game page after/);
      expect(report).toMatch(/Server answers in .*game page answers in/);
      expect(report).toContain('online · page open');
      expect(report).not.toMatch(/alice|test-token|https?:|wl.abc/);
      expect(stuck.error).toMatch(/no game page after/);
      expect(stuck).toMatchObject({
        probe: 'both', api_probe_ms: expect.any(Number), game_probe_ms: expect.any(Number), page_age_s: expect.any(Number),
      });
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      expect(reports().find((sent) => sent.outcome === 'aborted')).toMatchObject({trace: stuck.trace, photo_code: stuck.photo_code});
    } finally {
      vi.useRealTimers();
    }
  });

  it('brings Try again back if the page does not go away', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      await screen.findByTitle('Big Kitchen game');
      act(() => { vi.advanceTimersByTime(20500); });
      expect(screen.getByText('We are trying again.')).toBeInTheDocument();
      expect(seen()).toEqual([]);
      act(() => { vi.advanceTimersByTime(8500); });
      expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument();
      expect(shownCode()).toMatchObject({stage: 'download'});
      expect(seen()).toMatchObject([{outcome: 'stuck', photo_code: shownCode().normalized}]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([['another player', {who: 'bob', game: 'pizza-oven'}], ['a hidden game', {who: 'alice', game: 'feed-toy'}]])('does not come back to a game for %s', async (_, resume) => {
    shared.profile.kids.hidden_ids = ['feed-toy'];
    sessionStorage.setItem('cozy.kids.resume.v1', JSON.stringify({...resume, retries: 1, at: Date.now()}));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await screen.findByRole('button', {name: 'Play Big Kitchen'});
    await act(async () => {});
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/arcade/sessions'))).toBe(false);
  });

  it('retries a missing startup script once with a fresh ticket and shows a photo code only for the second', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const missing = (frame) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'cozy-game-failed', scriptMissing: true},
      }));
    });
    const first = await screen.findByTitle('Big Kitchen game');
    fireEvent.load(first);
    missing(first);
    const second = await screen.findByTitle('Big Kitchen game');
    expect(second).not.toBe(first);
    expect(screen.queryByText(/did not open/)).toBeNull();
    // Nobody saw the first one fail, so Perf hears of it and nobody is paged.
    expect(seen()).toEqual([]);
    expect(reports().filter((sent) => sent.game === 'pizza-oven')).toMatchObject([{outcome: 'reloaded', retries: 0, error: expect.stringContaining('network')}]);
    missing(second);
    expect(screen.getByText(/did not open/)).toBeVisible();
    expect(shownCode().errorClass).toBe('network');
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/sessions'))).toHaveLength(2);
    expect(seen()).toMatchObject([{outcome: 'stuck', retries: 1, photo_code: shownCode().normalized}]);
  });

  it('replaces an error page in the frame once with a fresh ticket, and never uncovers it', async () => {
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options) => (url.includes('?cz_probe=') ? {ok: false, status: 502} : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const first = await screen.findByTitle('Big Kitchen game');
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      fireEvent.load(first);
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      const second = await screen.findByTitle('Big Kitchen game');
      expect(second).not.toBe(first);
      fireEvent.load(second);
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      expect(screen.getByText(/did not open/)).toBeVisible();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/sessions'))).toHaveLength(2);
      expect(page.reload).not.toHaveBeenCalled();
      expect(seen()).toMatchObject([{outcome: 'stuck', retries: 1, game_status: 502, probe: 'api_only', photo_code: shownCode().normalized}]);
      expect(reports().filter((sent) => sent.outcome === 'reloaded')).toMatchObject([{retries: 0, game_status: 502, probe: 'api_only'}]);
      expect(shownCode().errorClass).toBe('http_5xx');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['whose page answers by then', async () => ({ok: true, status: 200})],
    ['that a proxy answers without CORS', async () => { throw new TypeError('Failed to fetch'); }],
  ])('replaces a silent frame %s, pages nobody if the next one plays, and never touches that one', async (_, probed) => {
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (url.includes('?cz_probe=') ? probed() : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const first = await screen.findByTitle('Big Kitchen game');
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      fireEvent.load(first);
      await act(async () => { await vi.advanceTimersByTimeAsync(8500); });
      const second = await screen.findByTitle('Big Kitchen game');
      expect(second).not.toBe(first);
      expect(cover()).toBeInTheDocument();
      const say = (data) => act(() => { window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: second.contentWindow, data})); });
      say({type: 'cozy-game-progress', at: 0.2});
      fireEvent.load(second);
      say({type: 'cozy-game-ready'});
      say({type: 'cozy-game-painted'});
      expect(cover()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(screen.getByTitle('Big Kitchen game')).toBe(second);
      expect(page.reload).not.toHaveBeenCalled();
      expect(seen()).toEqual([]);
      expect(reports().filter((sent) => sent.game === 'pizza-oven').map((sent) => sent.outcome)).toEqual(['reloaded', 'ready', 'painted']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uncovers a frame it had given up on if a game paints in it after all', async () => {
    sessionStorage.setItem('cozy.kids.resume.v1', JSON.stringify({who: 'alice', game: 'pizza-oven', retries: 1, at: Date.now()}));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    const frame = await screen.findByTitle('Big Kitchen game');
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      fireEvent.load(frame);
      act(() => { vi.advanceTimersByTime(8500); });
      expect(screen.getByText(/did not open/)).toBeVisible();
      act(() => { window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'cozy-game-painted'}})); });
      expect(cover()).toBeNull();
      expect(screen.getByTitle('Big Kitchen game')).toBe(frame);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a game alone that speaks up while its page is being asked for again', async () => {
    let refuse;
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (url.includes('?cz_probe=') ? new Promise((resolve) => { refuse = () => resolve({ok: false, status: 404}); }) : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const frame = await screen.findByTitle('Big Kitchen game');
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      fireEvent.load(frame);
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      act(() => {
        window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'cozy-game-ready'}}));
      });
      await act(async () => { refuse(); });
      expect(screen.getByTitle('Big Kitchen game')).toBe(frame);
      expect(cover()).toBeNull();
      expect(reports().some((sent) => sent.outcome === 'stuck')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a game that fails after its first picture', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const frame = await screen.findByTitle('Big Kitchen game');
    const say = (type) => act(() => { window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type}})); });
    say('cozy-game-painted');
    say('cozy-game-failed');
    expect(shownCode()).toMatchObject({stage: 'play', errorClass: 'game_error'});
    expect(reports().filter((sent) => sent.outcome === 'stuck')).toHaveLength(1);
  });

  const told = () => vi.spyOn(reporter, 'loadReport');
  const failures = (spy) => spy.mock.calls.map(([sent]) => sent).filter(({forensics}) => forensics);

  it('tells how a game failed, from the tap to the crash, and never with a load that went well', async () => {
    const spy = told();
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Marble Run'}));
    const frame = await screen.findByTitle('Marble Run game');
    const say = (data) => act(() => { window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data})); });
    fireEvent.load(frame);
    say({type: 'cozy-game-progress', at: 0.55});
    say({type: 'cozy-game-painted'});
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    expect(failures(spy)).toEqual([]);
    say({
      type: 'cozy-game-failed', midPlay: true, text: 'The game stopped unexpectedly.', clock: 0.2, errorDetail: 'RuntimeError: unreachable engine/love.js:1:2', stack: 'at update (engine/love.js:1:2)',
      failedAsset: 'music/song.ogg', breadcrumbs: ['+0.2s error:RuntimeError: unreachable'],
    });
    const [{report, forensics}] = failures(spy);
    expect(report).toMatchObject({outcome: 'stuck', game: 'marble-run', photo_code: shownCode().normalized});
    expect(forensics).toMatchObject({error_detail: 'RuntimeError: unreachable engine/love.js:1:2', stack: 'at update (engine/love.js:1:2)', failed_asset: 'music/song.ogg', device: expect.stringMatching(/^\d+x\d+ dpr=/)});
    const steps = forensics.breadcrumbs.map((line) => line.replace(/^\+\d+\.\ds /, ''));
    expect(steps).toEqual(expect.arrayContaining(['tap:marble-run', 'session:ask', 'session:ok', 'frame:mounted', 'frame:loaded', 'progress:50%', 'painted', 'error:RuntimeError: unreachable', 'stuck:play game_error']));
    expect(steps[0]).toBe('tap:marble-run');
    expect(document.body.textContent).not.toMatch(/RuntimeError|love\.js/);
    spy.mockRestore();
  });

  it('forwards deduplicated and capped cozy-game-incident messages from the active game iframe only', async () => {
    const spy = vi.spyOn(reporter, 'playIncident').mockImplementation(() => {});
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', {name: 'Play Marble Run'}));
      const frame = await screen.findByTitle('Marble Run game');
      const send = (data, {origin = 'http://localhost:8000', source = frame.contentWindow} = {}) => act(() => {
        window.dispatchEvent(new MessageEvent('message', {origin, source, data}));
      });
      send({type: 'cozy-game-painted'});

      // Foreign origin and wrong source must be ignored.
      send({type: 'cozy-game-incident', error_class: 'js_error', error_detail: 'foreign'}, {origin: 'https://evil.example'});
      send({type: 'cozy-game-incident', error_class: 'js_error', error_detail: 'wrong source'}, {source: window});
      expect(spy).not.toHaveBeenCalled();

      // Active iframe incident is forwarded with sanitized forensics and a play breadcrumb.
      send({
        type: 'cozy-game-incident',
        error_class: 'network',
        error_detail: 'Failed to fetch sprite',
        failed_asset: 'https://cdn.example.test/assets/ball.png?token=secret',
        stack: 'Error: 404\n at loadAsset (game.js:12:3)',
        play_ms: 4200,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const [first] = spy.mock.calls[0];
      expect(first).toMatchObject({
        api: 'http://localhost:8000',
        token: 'test-token',
        report: {
          trace: expect.stringMatching(/^[0-9a-f]{16}$/),
          game: 'marble-run',
          surface: 'kids',
          play_ms: 4200,
          error_class: 'network',
          error_detail: 'Failed to fetch sprite',
          stack: 'Error: 404\n at loadAsset (game.js:12:3)',
          failed_asset: 'https://cdn.example.test/assets/ball.png?token=secret',
        },
        forensics: {
          device: expect.stringMatching(/^\d+x\d+ dpr=/),
          breadcrumbs: expect.arrayContaining([expect.stringMatching(/play:network \/assets\/ball\.png$/)]),
        },
      });
      expect(first.report).not.toHaveProperty('outcome');

      // Duplicate incidents (same class + asset + detail prefix) are deduplicated.
      send({
        type: 'cozy-game-incident',
        error_class: 'network',
        error_detail: 'Failed to fetch sprite',
        failed_asset: 'https://cdn.example.test/assets/ball.png?token=secret',
      });
      expect(spy).toHaveBeenCalledTimes(1);

      // Distinct js_errors in the same file are NOT merged; identical duplicates are dropped; cap at 4 per launch.
      send({type: 'cozy-game-incident', error_class: 'js_error', failed_asset: 'game.js', error_detail: 'TypeError: cannot read x'});
      send({type: 'cozy-game-incident', error_class: 'js_error', failed_asset: 'game.js', error_detail: 'TypeError: cannot read x'});
      send({type: 'cozy-game-incident', error_class: 'js_error', failed_asset: 'game.js', error_detail: 'RangeError: stack overflow'});
      send({type: 'cozy-game-incident', error_class: 'bad_data', failed_asset: 'levels/stage2.json'});
      send({type: 'cozy-game-incident', error_class: 'game_error', error_detail: 'Fifth incident should be dropped'});
      send({type: 'cozy-game-incident', error_class: 'gpu', error_detail: 'Sixth incident should be dropped'});
      expect(spy).toHaveBeenCalledTimes(4);
      expect(spy.mock.calls.map(([call]) => [call.report.error_class, call.report.error_detail])).toEqual([
        ['network', 'Failed to fetch sprite'],
        ['js_error', 'TypeError: cannot read x'],
        ['js_error', 'RangeError: stack overflow'],
        ['bad_data', undefined],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('scrubs relative share codes and 221-char tickets in play incident breadcrumbs before truncation', async () => {
    const spy = vi.spyOn(reporter, 'playIncident').mockImplementation(() => {});
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', {name: 'Play Marble Run'}));
      const frame = await screen.findByTitle('Marble Run game');
      const send = (data) => act(() => {
        window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data}));
      });
      const shareCode = 'AbCdEf1234567890';
      const launchTicket = `wl.${'x'.repeat(218)}`;
      send({type: 'cozy-game-incident', error_class: 'network', failed_asset: `arcade/s/${shareCode}/audio/cat.mp3`, error_detail: '404'});
      send({type: 'cozy-game-incident', error_class: 'network', failed_asset: `arcade/w/${launchTicket}/audio/cat.mp3`, error_detail: '404'});
      expect(spy).toHaveBeenCalledTimes(2);
      const crumbs = spy.mock.calls[1][0].forensics.breadcrumbs;
      expect(crumbs).toEqual(expect.arrayContaining([
        expect.stringMatching(/play:network arcade\/s\/<ticket>\/audio\/cat\.mp3$/),
        expect.stringMatching(/play:network arcade\/w\/<ticket>\/audio\/cat\.mp3$/),
      ]));
      expect(JSON.stringify(crumbs)).not.toMatch(/AbCdEf1234567890|wl\.|xxxxx/);
    } finally {
      spy.mockRestore();
    }
  });

  it('says that a second try began by itself', async () => {
    const spy = told();
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Marble Run'}));
    const lose = (frame) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'cozy-game-failed', scriptMissing: true, failedAsset: 'main.js'}}));
    });
    const first = await screen.findByTitle('Marble Run game');
    lose(first);
    const second = await screen.findByTitle('Marble Run game');
    expect(second).not.toBe(first);
    expect(failures(spy)).toEqual([]);
    lose(second);
    expect(failures(spy)).toMatchObject([{forensics: {failed_asset: 'main.js', breadcrumbs: expect.arrayContaining(['+0.0s auto-retry:marble-run try 2'])}}]);
    spy.mockRestore();
  });

  it('says what the server answered when a game could not be asked for', async () => {
    const spy = told();
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options) => (url.endsWith('/arcade/sessions') ? {ok: false, status: 401, json: async () => ({detail: 'Expired for kid@example.com'})} : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Marble Run'}));
    await screen.findByText('Grown-ups: hold Parents to sign in again.');
    const [{report, forensics}] = failures(spy);
    expect([report.outcome, forensics.error_detail]).toEqual(['session_error', 'Error: Expired for <email>']);
    expect(forensics.breadcrumbs.join()).toMatch(/session:401,.*session:401 not refreshed.*failed:auth_expired/);
    spy.mockRestore();
  });

  it('notes the game being played, takes the note back on leaving, and tells of one that the device closed', async () => {
    const spy = told();
    const first = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Marble Run'}));
    const frame = await screen.findByTitle('Marble Run game');
    expect(localStorage.getItem('cozy-kids-playing')).toBeNull();
    act(() => { window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'cozy-game-painted'}})); });
    const note = localStorage.getItem('cozy-kids-playing');
    expect(JSON.parse(note)).toMatchObject({game: 'marble-run', group: 'kids', trace: expect.stringMatching(/^[0-9a-f]{16}$/)});
    fireEvent.pointerDown(screen.getByRole('button', {name: /Back to Cozy Kids/i}));
    await waitFor(() => expect(localStorage.getItem('cozy-kids-playing')).toBeNull());
    first.unmount();

    const posted = reports().length;
    localStorage.setItem('cozy-kids-playing', note);
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await waitFor(() => expect(failures(spy)).toMatchObject([{report: {outcome: 'killed', game: 'marble-run', trace: JSON.parse(note).trace}, forensics: {error_detail: expect.stringMatching(/^oom_or_kill/)}}]));
    expect(localStorage.getItem('cozy-kids-playing')).toBeNull();
    // The API would put it over the report of the good load before it.
    expect(reports().slice(posted).map(({outcome}) => outcome)).not.toContain('killed');
    spy.mockRestore();
  });

  it('reports the shelf of someone signed out', async () => {
    shared.session = null;
    const spy = told();
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (url.endsWith('/guest/catalog') ? Promise.reject(new TypeError('Failed to fetch')) : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await screen.findByRole('button', {name: /^Copy game report/});
    expect(spy.mock.calls.map(([{report}]) => report.outcome)).toEqual(['shelf_error']);
    expect(spy.mock.calls[0][0].forensics.error_detail).toBe('TypeError: Failed to fetch');
    spy.mockRestore();
  });

  it.each([true, false])('tells a web bundle game whether the shelf is muted (%s)', async (muted) => {
    shared.profile.kids.muted = muted;
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const frame = await screen.findByTitle('Big Kitchen game');
    const post = vi.spyOn(frame.contentWindow, 'postMessage').mockImplementation(() => {});
    fireEvent.load(frame);
    expect(post).toHaveBeenCalledWith({type: 'cozy-mute', muted}, 'http://localhost:8000');
  });

  it.each([
    ['toddler', ['Play Big Kitchen']],
    ['older', ['Play Marble Run', 'Play Silly Head']],
    ['all', ['Play Big Kitchen', 'Play Marble Run', 'Play Silly Head']],
  ])('shows only the games that fit the %s age setting', async (preset, names) => {
    shared.profile.kids.preset = preset;
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await waitFor(() => expect(screen.queryAllByRole('button', {name: /^Play /}).map((el) => el.getAttribute('aria-label'))).toEqual(names));
  });

  it('gives iOS a PNG icon in the first icon tag and restores the page tags on leaving', () => {
    const icon = document.createElement('link');
    icon.rel = 'apple-touch-icon';
    icon.setAttribute('href', '/apple-touch-icon.png');
    const title = document.createElement('meta');
    title.name = 'apple-mobile-web-app-title';
    title.content = 'Cozy Commons';
    document.head.append(icon, title);
    try {
      const view = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      expect(document.head.querySelectorAll('link[rel="apple-touch-icon"]')).toHaveLength(1);
      expect(icon.getAttribute('href')).toBe('/arcade-kids-icon-180.png');
      expect(title.getAttribute('content')).toBe('Cozy Kids');
      view.unmount();
      expect(icon.getAttribute('href')).toBe('/apple-touch-icon.png');
      expect(title.getAttribute('content')).toBe('Cozy Commons');
    } finally {
      icon.remove();
      title.remove();
    }
  });

  it('forgets a hold when the page is hidden, so coming back does not open Parent Corner', async () => {
    let now = 0;
    let tick = null;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { tick = cb; return 1; });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { tick = null; });
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      fireEvent.keyDown(await screen.findByRole('button', {name: 'Hold for Parents'}), {key: 'Enter'});
      expect(tick).not.toBeNull();
      fireEvent(document, new Event('visibilitychange'));
      now = 60000;
      act(() => tick?.(now));
      expect(screen.queryByRole('dialog', {name: 'Parent Corner'})).toBeNull();
    } finally {
      nowSpy.mockRestore();
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it('fills a ring in the middle of the screen while a button is held, and says so when it was let go too soon', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    const button = await screen.findByRole('button', {name: 'Hold for Parents'});
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(button);
      const words = screen.getByText('Keep holding for Parents');
      expect(button).not.toContainElement(words);
      act(() => { vi.advanceTimersByTime(600); });
      fireEvent.pointerUp(button);
      expect(screen.getByText('Hold a bit longer for Parents')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(1200); });
      expect(screen.queryByText(/hold.* for Parents/i, {selector: 'p'})).toBeNull();
      expect(screen.queryByRole('dialog', {name: 'Parent Corner'})).toBeNull();
      fireEvent.pointerDown(button);
      act(() => { vi.advanceTimersByTime(1300); });
      expect(screen.getByRole('dialog', {name: 'Parent Corner'})).toBeInTheDocument();
      expect(screen.queryByText('Keep holding for Parents')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens Parent Corner via keyboard hold, focuses Close, and dismisses on Escape with focus restored', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    const parentsBtn = await screen.findByRole('button', {name: 'Hold for Parents'});
    vi.useFakeTimers();
    try {
      parentsBtn.focus();
      fireEvent.keyDown(parentsBtn, {key: 'Enter'});
      await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
      const dialog = screen.getByRole('dialog', {name: 'Parent Corner'});
      expect(within(dialog).getByRole('button', {name: 'Close Parent Corner'})).toHaveFocus();

      fireEvent.keyDown(window, {key: 'Escape'});
      expect(dialog).not.toBeInTheDocument();
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(parentsBtn).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  const dispatchPointer = (target, type, init = {}) => {
    const {pointerId = 1, isPrimary = true, pointerType = 'touch', ...mouseInit} = init;
    const event = new MouseEvent(type, {bubbles: true, cancelable: true, ...mouseInit});
    Object.defineProperties(event, {
      pointerId: {value: pointerId},
      isPrimary: {value: isPrimary},
      pointerType: {value: pointerType},
    });
    return fireEvent(target, event);
  };

  it('keeps a primary HoldButton hold alive when a secondary finger lifts', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await screen.findByRole('button', {name: 'Play Big Kitchen'});
    const parentsBtn = screen.getByRole('button', {name: 'Hold for Parents'});
    vi.useFakeTimers();
    try {
      // Secondary pointer and non-primary mouse button are ignored.
      dispatchPointer(parentsBtn, 'pointerdown', {pointerId: 2, isPrimary: false});
      dispatchPointer(parentsBtn, 'pointerdown', {pointerId: 3, isPrimary: true, pointerType: 'mouse', button: 2});
      expect(screen.queryByText('Keep holding for Parents')).toBeNull();

      dispatchPointer(parentsBtn, 'pointerdown', {pointerId: 1, isPrimary: true});
      expect(screen.getByText('Keep holding for Parents')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(600); });

      dispatchPointer(parentsBtn, 'pointerdown', {pointerId: 2, isPrimary: false});
      dispatchPointer(parentsBtn, 'pointerup', {pointerId: 2, isPrimary: false});
      expect(screen.getByText('Keep holding for Parents')).toBeInTheDocument();
      expect(screen.queryByText('Hold a bit longer for Parents')).toBeNull();

      act(() => { vi.advanceTimersByTime(700); });
      expect(screen.getByRole('dialog', {name: 'Parent Corner'})).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tolerates thumb drift within 18px slop on HoldButton and cancels beyond it', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await screen.findByRole('button', {name: 'Play Big Kitchen'});
    const parentsBtn = screen.getByRole('button', {name: 'Hold for Parents'});
    parentsBtn.getBoundingClientRect = () => ({left: 100, right: 160, top: 20, bottom: 80, width: 60, height: 60});
    vi.useFakeTimers();
    try {
      dispatchPointer(parentsBtn, 'pointerdown', {pointerId: 1, clientX: 130, clientY: 50});
      dispatchPointer(parentsBtn, 'pointermove', {pointerId: 1, clientX: 178, clientY: 98});
      act(() => { vi.advanceTimersByTime(600); });
      expect(screen.getByText('Keep holding for Parents')).toBeInTheDocument();

      dispatchPointer(parentsBtn, 'pointermove', {pointerId: 1, clientX: 179, clientY: 50});
      expect(screen.getByText('Hold a bit longer for Parents')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(1000); });
      expect(screen.queryByRole('dialog', {name: 'Parent Corner'})).toBeNull();

      dispatchPointer(parentsBtn, 'pointerdown', {pointerId: 4, clientX: 130, clientY: 50});
      dispatchPointer(parentsBtn, 'pointermove', {pointerId: 4, clientX: 82, clientY: 2});
      act(() => { vi.advanceTimersByTime(1300); });
      expect(screen.getByRole('dialog', {name: 'Parent Corner'})).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('exits via synthetic click when requireHold is false without double-firing on a pointer tap', async () => {
    let now = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', {name: 'Play Marble Run'}));
      await screen.findByTitle('Marble Run game');

      // Pure synthetic click (no pointerdown) exits when unlocked.
      fireEvent.click(screen.getByRole('button', {name: 'Back to Cozy Kids'}));
      await waitFor(() => expect(screen.queryByTitle('Marble Run game')).toBeNull());

      // A full pointer tap (pointerdown + pointerup + click) fires exitGame only once.
      now += 400;
      fireEvent.click(screen.getByRole('button', {name: 'Play Marble Run'}));
      await screen.findByTitle('Marble Run game');
      const homeBtn = screen.getByRole('button', {name: 'Back to Cozy Kids'});
      const removeSpy = vi.spyOn(Storage.prototype, 'removeItem');
      try {
        act(() => {
          homeBtn.dispatchEvent(Object.assign(new MouseEvent('pointerdown', {bubbles: true, cancelable: true}), {pointerId: 1, isPrimary: true}));
          homeBtn.dispatchEvent(Object.assign(new MouseEvent('pointerup', {bubbles: true, cancelable: true}), {pointerId: 1, isPrimary: true}));
          homeBtn.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}));
        });
        await waitFor(() => expect(screen.queryByTitle('Marble Run game')).toBeNull());
        expect(removeSpy.mock.calls.filter(([key]) => key === 'arcade.kids.pendingLoad.v1')).toHaveLength(1);
      } finally {
        removeSpy.mockRestore();
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('blocks shelf click-through when finger stays down past hold completion until 350ms after pointerup', async () => {
    shared.profile.kids.hold_to_exit = true;
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    await screen.findByTitle('Big Kitchen game');

    const homeBtn = screen.getByRole('button', {name: 'Hold to go back to Cozy Kids'});
    const sessionsBeforeExit = fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/sessions')).length;
    vi.useFakeTimers();
    try {
      dispatchPointer(homeBtn, 'pointerdown', {pointerId: 1, isPrimary: true});
      act(() => { vi.advanceTimersByTime(1250); });
      expect(screen.queryByTitle('Big Kitchen game')).toBeNull();

      // Finger remains down 400ms past hold completion (e.g., parent held Home for 1.6s).
      act(() => { vi.advanceTimersByTime(400); });
      const tile = screen.getByRole('button', {name: 'Play Marble Run'});

      // An unrelated pointer lifting does not clear the exiting pointer's guard.
      dispatchPointer(window, 'pointerup', {pointerId: 2, isPrimary: false});
      fireEvent.click(tile);
      expect(screen.queryByTitle('Marble Run game')).toBeNull();

      // Lifting the exiting finger + trailing synthetic click onto the shelf tile underneath must be blocked.
      dispatchPointer(tile, 'pointerup', {pointerId: 1, isPrimary: true});
      fireEvent.click(tile);
      act(() => { vi.advanceTimersByTime(250); });
      fireEvent.click(tile);
      expect(screen.queryByTitle('Marble Run game')).toBeNull();
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/sessions'))).toHaveLength(sessionsBeforeExit);

      // Once 350ms passes after release, a normal tap launches the game.
      act(() => { vi.advanceTimersByTime(150); });
      fireEvent.click(tile);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByTitle('Marble Run game')).toBeInTheDocument();
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/sessions'))).toHaveLength(sessionsBeforeExit + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the exiting-pointer guard via the fallback timeout if pointerup never arrives', async () => {
    shared.profile.kids.hold_to_exit = true;
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    await screen.findByTitle('Big Kitchen game');

    const homeBtn = screen.getByRole('button', {name: 'Hold to go back to Cozy Kids'});
    vi.useFakeTimers();
    try {
      dispatchPointer(homeBtn, 'pointerdown', {pointerId: 7, isPrimary: true});
      act(() => { vi.advanceTimersByTime(1250); });
      expect(screen.queryByTitle('Big Kitchen game')).toBeNull();

      const tile = screen.getByRole('button', {name: 'Play Marble Run'});
      act(() => { vi.advanceTimersByTime(1000); });
      fireEvent.click(tile);
      expect(screen.queryByTitle('Marble Run game')).toBeNull();

      // After the 2500ms fallback timeout, shelf taps work again even without pointerup/pointercancel.
      act(() => { vi.advanceTimersByTime(1600); });
      fireEvent.click(tile);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByTitle('Marble Run game')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('suppresses trailing synthetic click on HoldButton after hold completion', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await screen.findByRole('button', {name: 'Play Big Kitchen'});
    const parentsBtn = screen.getByRole('button', {name: 'Hold for Parents'});
    const bubbleClicks = vi.fn();
    document.body.addEventListener('click', bubbleClicks);
    vi.useFakeTimers();
    try {
      dispatchPointer(parentsBtn, 'pointerdown', {pointerId: 1, isPrimary: true});
      act(() => { vi.advanceTimersByTime(1250); });
      expect(screen.getByRole('dialog', {name: 'Parent Corner'})).toBeInTheDocument();

      const trailingClick = new MouseEvent('click', {bubbles: true, cancelable: true});
      parentsBtn.dispatchEvent(trailingClick);
      expect(trailingClick.defaultPrevented).toBe(true);
      expect(bubbleClicks).not.toHaveBeenCalled();
    } finally {
      document.body.removeEventListener('click', bubbleClicks);
      vi.useRealTimers();
    }
  });

  it('keeps Home locked while opening and unlocks it to a single tap when a game is stuck', async () => {
    shared.profile.kids.hold_to_exit = true;
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const frame = await screen.findByTitle('Big Kitchen game');

    // During opening, Home still requires holding.
    const lockedHome = screen.getByRole('button', {name: 'Hold to go back to Cozy Kids'});
    expect(lockedHome).toHaveTextContent('Hold');
    fireEvent.click(lockedHome);
    expect(screen.getByTitle('Big Kitchen game')).toBeInTheDocument();

    // Once the game enters stuck, Home unlocks to single-tap.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'http://localhost:8000',
        source: frame.contentWindow,
        data: {type: 'cozy-game-failed', text: 'Could not start.'},
      }));
    });
    const unlockedHome = await screen.findByRole('button', {name: 'Back to Cozy Kids'});
    expect(unlockedHome).toHaveTextContent('Home');
    fireEvent.click(unlockedHome);
    await waitFor(() => expect(screen.queryByTitle('Big Kitchen game')).toBeNull());
  });

  it('retries a transient 503 session launch automatically without failing the tap', async () => {
    const answer = fetch.getMockImplementation();
    let sessionCalls = 0;
    fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/arcade/sessions') && options?.method === 'POST') {
        sessionCalls += 1;
        if (sessionCalls === 1) return {ok: false, status: 503, json: async () => ({detail: 'Busy'})};
      }
      return answer(url, options);
    });
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    expect(await screen.findByTitle('Big Kitchen game')).toBeInTheDocument();
    expect(sessionCalls).toBe(2);
  });

  it('reuses a valid launch ticket on repeat opens and mints a fresh one on Try again', async () => {
    const answer = fetch.getMockImplementation();
    let sessionCalls = 0;
    const futureExp = Math.floor(Date.now() / 1000) + 12 * 3600;
    fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/arcade/sessions') && options?.method === 'POST') {
        sessionCalls += 1;
        return {
          ok: true,
          json: async () => ({
            id: `sess-${sessionCalls}`,
            game: 'pizza-oven',
            kind: 'web_bundle',
            launch_url: `http://localhost:8000/arcade/w/wl.ticket${sessionCalls}.sig/`,
            expires_at: futureExp,
          }),
        };
      }
      return answer(url, options);
    });
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    const first = await screen.findByTitle('Big Kitchen game');
    expect(new URL(first.src).pathname).toBe('/arcade/w/wl.ticket1.sig/');
    expect(sessionCalls).toBe(1);

    fireEvent.pointerDown(screen.getByRole('button', {name: /Back to Cozy Kids/i}));
    fireEvent.pointerUp(window);
    await waitFor(() => expect(screen.queryByTitle('Big Kitchen game')).toBeNull());
    const firstTrace = reports().find((sent) => sent.outcome === 'aborted').trace;

    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      act(() => { vi.advanceTimersByTime(400); });
      fireEvent.click(screen.getByRole('button', {name: 'Play Big Kitchen'}));
      const second = await screen.findByTitle('Big Kitchen game');
      expect(new URL(second.src).pathname).toBe('/arcade/w/wl.ticket1.sig/');
      expect(new URL(second.src).searchParams.get('cz_frame')).not.toBe(firstTrace);
      expect(sessionCalls).toBe(1);

      // The page spoke but never said it was ready, so a new frame can help.
      act(() => { window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: second.contentWindow, data: {type: 'cozy-perf-hello'}})); });
      fireEvent.load(second);
      act(() => { vi.advanceTimersByTime(8500); });
      expect(reports().find((sent) => sent.outcome === 'unsure').trace).not.toBe(firstTrace);
      fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(new URL(screen.getByTitle('Big Kitchen game').src).pathname).toBe('/arcade/w/wl.ticket2.sig/'));
    expect(sessionCalls).toBe(2);
  });

  it('offers Try again on the shelf when the initial catalog load fails', async () => {
    const answer = fetch.getMockImplementation();
    let pkgCalls = 0;
    fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/arcade/package')) {
        pkgCalls += 1;
        if (pkgCalls <= 2) return {ok: false, status: 503, json: async () => ({detail: 'Shelf temporarily unavailable'})};
      }
      return answer(url, options);
    });
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    const retryBtn = await screen.findByRole('button', {name: 'Try again'});
    expect(screen.queryByText('Shelf temporarily unavailable')).toBeNull();
    expect(screen.getByText(/The games did not load/)).toBeInTheDocument();
    expect(shownCode()).toMatchObject({stage: 'manifest', errorClass: 'overloaded'});
    const packageIds = fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/package')).map(([, options]) => options.headers['X-Request-ID']);
    expect(new Set(packageIds).size).toBe(2);
    expect(reports().find((sent) => sent.outcome === 'shelf_error').request_id).toBe(packageIds[1]);
    fireEvent.click(retryBtn);
    expect(await screen.findByRole('button', {name: 'Play Big Kitchen'})).toBeInTheDocument();
  });

  it('stamps a crash in the middle of play and lets the game be opened again', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Silly Head'}));
    const frame = await screen.findByTitle('Silly Head game');
    const say = (type) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type}}));
    });
    vi.spyOn(frame.contentWindow, 'postMessage').mockImplementation(() => {});
    say('arcade-ready');
    say('arcade-error');
    expect(screen.getByText(/The game stopped/)).toBeInTheDocument();
    expect(shownCode()).toMatchObject({stage: 'play', errorClass: 'game_error'});
    fireEvent.click(screen.getByRole('button', {name: 'Try again'}));
    expect(await screen.findByTitle('Silly Head game')).toBeInTheDocument();
    expect(screen.queryByRole('button', {name: /^Copy game report/})).toBeNull();
  });

  it('says so when the games themselves take too long', async () => {
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      fetch.mockImplementation(() => new Promise(() => {}));
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      expect(screen.getByText('Loading the games…')).toBeInTheDocument();
      await act(async () => {});
      await act(async () => { await vi.advanceTimersByTimeAsync(20500); });
      expect(screen.getByText('The games are taking a while.')).toBeInTheDocument();
      expect(shownCode()).toMatchObject({stage: 'manifest', errorClass: 'stalled'});
      expect(reports().filter((sent) => sent.outcome === 'shelf_error')).toHaveLength(1);
      expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('warms tickets on pointerDown, and reports painted load telemetry', async () => {
    const originalBundle = shared.bundle;
    shared.bundle = {
      ...originalBundle,
      version: 'a'.repeat(64),
    };
    const answer = fetch.getMockImplementation();
    const telemetryPosts = [];
    let sessionCalls = 0;
    fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/arcade/telemetry/load') && options?.method === 'POST') {
        telemetryPosts.push(JSON.parse(options.body));
        return {ok: true, json: async () => ({})};
      }
      if (url.endsWith('/arcade/sessions') && options?.method === 'POST') {
        sessionCalls += 1;
      }
      return answer(url, options);
    });
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      const playBtn = await screen.findByRole('button', {name: 'Play Big Kitchen'});
      // pointerDown warms the session ticket; subsequent click reuses the in-flight/cached ticket (1 POST total).
      fireEvent.pointerDown(playBtn);
      fireEvent.click(playBtn);
      const frame = await screen.findByTitle('Big Kitchen game');
      expect(sessionCalls).toBe(1);

      act(() => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: 'http://localhost:8000',
          source: frame.contentWindow,
          data: {type: 'cozy-game-painted', game: 'pizza-oven', transferBytes: 4096, requestCount: 0, cachedCount: 52},
        }));
      });
      await waitFor(() => expect(telemetryPosts.some((p) => p.outcome === 'painted')).toBe(true));
      const painted = telemetryPosts.find((p) => p.outcome === 'painted');
      expect(painted.game).toBe('pizza-oven');
      expect(painted.surface).toBe('kids');
      expect(painted.cache).toBe('hit');
      expect(painted.cached_count).toBe(52);
      expect(painted.transfer_bytes).toBe(4096);
      expect(painted.photo_code).toBeUndefined();
      const ticket = fetch.mock.calls.find(([url]) => url.endsWith('/arcade/sessions'));
      expect(painted.request_id).toBe(ticket[1].headers['X-Request-ID']);
      expect(painted.request_id).toBe(`cz-${painted.trace}-1`);
    } finally {
      shared.bundle = originalBundle;
    }
  });

  it('catches mid-load pagehide aborts and interrupted reloads on the next page open', async () => {
    const answer = fetch.getMockImplementation();
    const telemetryPosts = [];
    fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/arcade/telemetry/load') && options?.method === 'POST') {
        telemetryPosts.push(JSON.parse(options.body));
        return {ok: true, json: async () => ({})};
      }
      return answer(url, options);
    });

    const firstMount = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
    await screen.findByTitle('Big Kitchen game');

    // User hits browser refresh before the game finishes loading.
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await waitFor(() => expect(telemetryPosts.some((p) => p.game === 'pizza-oven' && p.outcome === 'aborted')).toBe(true));
    const aborted = telemetryPosts.find((p) => p.game === 'pizza-oven' && p.outcome === 'aborted');
    expect(typeof aborted.abandoned_ms).toBe('number');
    firstMount.unmount();

    // Next mount after the refresh sees the unfinished breadcrumb and counts the reload.
    telemetryPosts.length = 0;
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await waitFor(() => expect(telemetryPosts.some((p) => p.game === 'pizza-oven' && p.outcome === 'reloaded')).toBe(true));
    const reloaded = telemetryPosts.find((p) => p.game === 'pizza-oven' && p.outcome === 'reloaded');
    expect(reloaded.launch_id).toBe(aborted.launch_id);
    expect(reloaded.trace).toBe(aborted.trace);
    expect(reloaded.reloads).toBeGreaterThanOrEqual(1);
    await waitFor(() => expect(telemetryPosts.some((p) => p.game === '_shelf' && p.outcome === 'ready')).toBe(true));
    const shelfReport = telemetryPosts.find((p) => p.game === '_shelf' && p.outcome === 'ready');
    expect(shelfReport.reloads).toBeGreaterThanOrEqual(1);
  });

  describe('in an automated browser', () => {
    const PENDING = 'arcade.kids.pendingLoad.v1';
    const RELOADS = 'arcade.kids.reloads.v1';
    const NOTE = 'cozy-kids-playing';
    const automate = (on) => Object.defineProperty(navigator, 'webdriver', {configurable: true, value: on});
    const open = () => render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    const launch = async () => {
      fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));
      return screen.findByTitle('Big Kitchen game');
    };
    const sent = () => fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/telemetry/load')).map(([, {body}]) => JSON.parse(body));
    afterEach(() => { delete navigator.webdriver; });

    it('leaves nothing of an interrupted launch for the next person', async () => {
      automate(true);
      const robot = open();
      await launch();
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      for (const key of [PENDING, RELOADS, NOTE]) expect(localStorage.getItem(key)).toBeNull();
      robot.unmount();
      expect(sent()).toEqual([]);

      automate(false);
      open();
      await waitFor(() => expect(sent()).toMatchObject([{game: '_shelf', outcome: 'ready', reloads: 0}]));
    });

    it('leaves the interrupted launch and the killed game of a person for their next visit', async () => {
      const trace = '4f3a91c07be2d568';
      const now = Date.now();
      const held = {
        [PENDING]: JSON.stringify({launchId: 'person-1', game: 'pizza-oven', entrySource: 'shelf', group: 'kids', startedAt: now - 1000, retries: 0, trace}),
        [RELOADS]: JSON.stringify([now - 1000]),
        [NOTE]: JSON.stringify({launchId: 'person-0', game: 'marble-run', trace, startedAt: now - 120_000, lastAliveAt: now - 60_000}),
      };
      Object.entries(held).forEach(([key, value]) => localStorage.setItem(key, value));
      const unchanged = () => Object.entries(held).forEach(([key, value]) => expect(localStorage.getItem(key)).toBe(value));
      automate(true);
      const robot = open();
      const frame = await launch();
      unchanged();
      act(() => { window.dispatchEvent(new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'cozy-game-painted'}})); });
      unchanged();
      fireEvent.pointerDown(screen.getByRole('button', {name: /Back to Cozy Kids/i}));
      await waitFor(() => expect(screen.queryByTitle('Big Kitchen game')).toBeNull());
      robot.unmount();
      unchanged();
      expect(sent()).toEqual([]);

      automate(false);
      const spy = vi.spyOn(reporter, 'loadReport');
      try {
        open();
        await waitFor(() => expect(spy.mock.calls.map(([{report}]) => [report.outcome, report.game])).toEqual(
          expect.arrayContaining([['reloaded', 'pizza-oven'], ['killed', 'marble-run']])));
        expect(localStorage.getItem(NOTE)).toBeNull();
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('refreshes an expired token on 401 and launches the game without showing an error', async () => {
    const answer = fetch.getMockImplementation();
    const seenAuth = [];
    fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/arcade/sessions') && options?.method === 'POST') {
        seenAuth.push(options.headers.Authorization);
        if (options.headers.Authorization === 'Bearer test-token') {
          return {ok: false, status: 401, json: async () => ({detail: 'Invalid or expired token'})};
        }
      }
      return answer(url, options);
    });
    mockSupabase.auth.refreshSession.mockResolvedValueOnce({
      data: {session: {user: {id: 'alice'}, access_token: 'fresh-token'}},
    });

    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));

    await screen.findByTitle('Big Kitchen game');
    expect(mockSupabase.auth.refreshSession).toHaveBeenCalledTimes(1);
    expect(seenAuth).toEqual(['Bearer test-token', 'Bearer fresh-token']);
    expect(screen.queryByText(/sign in again/i)).toBeNull();
  });

  it('tells grown-ups to sign in again when a 401 cannot be refreshed', async () => {
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/arcade/sessions') && options?.method === 'POST') {
        return {ok: false, status: 401, json: async () => ({detail: 'Invalid or expired token'})};
      }
      return answer(url, options);
    });

    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Big Kitchen'}));

    expect(await screen.findByText('Grown-ups: hold Parents to sign in again.')).toBeInTheDocument();
  });

  it('fails fast with a clear Wi-Fi message when launching offline', async () => {
    const answer = fetch.getMockImplementation();
    let sessionCalls = 0;
    fetch.mockImplementation(async (url, options) => {
      if (url.endsWith('/arcade/sessions') && options?.method === 'POST') {
        sessionCalls += 1;
        throw new TypeError('Failed to fetch');
      }
      return answer(url, options);
    });
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    const playBtn = await screen.findByRole('button', {name: 'Play Big Kitchen'});
    const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      fireEvent.click(playBtn);
      expect(await screen.findByText('No internet right now. Check Wi-Fi, then try again.')).toBeInTheDocument();
      expect(sessionCalls).toBe(1);
    } finally {
      onlineSpy.mockRestore();
    }
  });
});

it('launches the staged Kids package without caching its catalog', async () => {
  const version = 'b'.repeat(64);
  const answer = fetch.getMockImplementation();
  fetch.mockImplementation((url, options) => url.endsWith('/arcade/package?v=' + version)
    ? Promise.resolve({ok: true, json: async () => ({...shared.bundle, version, staged: true, preview_digest: version})})
    : answer(url, options));
  render(<MemoryRouter initialEntries={['/arcade/kids?v=' + version]}><KidsArcade /></MemoryRouter>);
  expect(await screen.findByText('bbbbbbbb')).toBeVisible();
  expect(screen.getByRole('link', {name: 'Exit preview'})).toHaveAttribute('href', '/arcade/kids');
  const play = await screen.findByRole('button', {name: 'Play Marble Run'});
  fireEvent.pointerEnter(play);
  fireEvent.click(play);
  await screen.findByTitle('Marble Run game');
  const calls = fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/sessions'));
  expect(calls.length).toBeGreaterThan(0);
  for (const [, options] of calls) expect(JSON.parse(options.body).version).toBe(version);
  expect(JSON.stringify(localStorage)).not.toContain('Marble Run');
});
