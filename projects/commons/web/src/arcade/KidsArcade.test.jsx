import React from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MemoryRouter} from 'react-router-dom';
import KidsArcade from './KidsArcade.jsx';

const shared = vi.hoisted(() => ({
  session: {user: {id: 'alice'}, access_token: 'test-token'},
  bundle: {
    installed: true,
    games: [
      {id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', group: 'Classic Games'},
      {id: 'halo-ce', title: 'Halo: Combat Evolved', kind: 'web_bundle', group: 'Xbox Games'},
      {id: 'bubble-meadow', title: 'Bubble Meadow', kind: 'web_bundle', group: 'Kids', description: 'Aim and match bubbles.'},
      {id: 'feed-toy', title: 'Silly Head', kind: 'flash', group: 'Kids', description: 'Tap and discover.'},
      {id: 'bath-time', title: 'Bath Time', kind: 'web_bundle', group: 'Kids', age_band: 'toddler'},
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
    onAuthStateChange: (callback) => {
      authListeners.add(callback);
      return {data: {subscription: {unsubscribe: () => authListeners.delete(callback)}}};
    },
  },
}));

vi.mock('../contexts/SupabaseContext', () => ({useSupabase: () => ({supabase: mockSupabase})}));
vi.mock('../api', () => ({getUrl: () => 'http://localhost:8000'}));

beforeEach(() => {
  localStorage.clear();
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
        if (['bubble-meadow', 'bath-time'].includes(body.game)) {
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

    expect(await screen.findByRole('button', {name: 'Play Bubble Meadow'})).toBeInTheDocument();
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

    const playBtn = await screen.findByRole('button', {name: 'Play Bubble Meadow'});
    expect(screen.queryByRole('button', {name: 'Play Silly Head'})).toBeNull();

    fireEvent.click(playBtn);
    const frame = await screen.findByTitle('Bubble Meadow game');
    expect(frame.getAttribute('src')).toBe('http://localhost:8000/arcade/w/wl.abc.def/');

    // Exit returns cleanly to the shelf
    fireEvent.pointerDown(screen.getByRole('button', {name: /Back to Cozy Kids/i}));
    await waitFor(() => expect(screen.queryByTitle('Bubble Meadow game')).toBeNull());
    expect(screen.getByRole('button', {name: 'Play Bubble Meadow'})).toBeInTheDocument();
  });

  it('gives toddler games a place in the meadow and puts the others on the train', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    const train = await screen.findByRole('list', {name: 'Game train'});
    await screen.findByRole('button', {name: 'Play Bath Time'});
    expect(within(train).queryByRole('button', {name: 'Play Bath Time'})).toBeNull();
    expect(within(train).getByRole('button', {name: 'Play Bubble Meadow'})).toBeInTheDocument();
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
      expect(await screen.findByText('0 of 1 friends found')).toBeInTheDocument();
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
    expect(await screen.findByRole('button', {name: 'Play Bath Time'})).toBeInTheDocument();
  });

  it('shows the last known games before the server answers', async () => {
    const {unmount} = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await screen.findByRole('button', {name: 'Play Bath Time'});
    unmount();
    fetch.mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    expect(screen.getByRole('button', {name: 'Play Bath Time'})).toBeInTheDocument();
    expect(screen.queryByText(/Halo/)).toBeNull();
  });

  it('gives signed-out visitors a playable meadow, a way in, and no remembered games', async () => {
    localStorage.setItem('arcade.kids.catalog.v1', JSON.stringify([shared.bundle.games[4]]));
    shared.session = null;
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (url.endsWith('/guest/catalog') ? Promise.resolve({ok: true, json: async () => ({games: []})}) : answer(url, options)));
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    expect(await screen.findByText(/hold Parents to open the games/i)).toBeInTheDocument();
    expect(screen.getByRole('button', {name: 'Barn'})).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole('list', {name: 'Game train'}));
    expect(document.querySelectorAll('.km-sprinkle')).toHaveLength(1);
    fireEvent.pointerDown(screen.getByRole('button', {name: 'Toot the train'}));
    expect(document.querySelectorAll('.km-sprinkle')).toHaveLength(1);
    expect(screen.queryByRole('button', {name: /^Play /})).toBeNull();
    expect(localStorage.getItem('arcade.kids.catalog.v1')).toBeNull();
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
    expect(await screen.findByRole('button', {name: 'Play Bubble Meadow'})).toBeInTheDocument();
  });

  it.each([
    ['signs out', null],
    ['switches account', {user: {id: 'bob'}, access_token: 'bob-token'}],
  ])('closes the open game when another tab %s, but not when the same account is reported again', async (_name, next) => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Bubble Meadow'}));
    const frame = await screen.findByTitle('Bubble Meadow game');
    await switchTo({user: {id: 'alice'}, access_token: 'refreshed-token'});
    expect(screen.getByTitle('Bubble Meadow game')).toBe(frame);
    await switchTo(next);
    expect(screen.queryByTitle('Bubble Meadow game')).toBeNull();
  });

  it.each([
    ['signs out', null],
    ['switches account', {user: {id: 'bob'}, access_token: 'bob-token'}],
  ])('does not flash the previous account’s cached games when another tab %s', async (_name, next) => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    expect(await screen.findByRole('button', {name: 'Play Bath Time'})).toBeInTheDocument();
    fetch.mockImplementation(() => new Promise(() => {}));
    await switchTo(next);
    expect(screen.queryByRole('button', {name: 'Play Bath Time'})).toBeNull();
  });

  it('plays through the iPad silent switch unless muted, and hands the setting back on leaving', async () => {
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), {audioSession: {type: 'auto'}}));
    const {unmount} = render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    await screen.findByRole('button', {name: 'Play Bath Time'});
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

  it('covers a game until it opens, and offers another go when it does not', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Bath Time'}));
    const frame = await screen.findByTitle('Bath Time game');
    vi.useFakeTimers();
    try {
      expect(screen.getByText('Opening Bath Time…')).toBeInTheDocument();
      fireEvent.load(frame);
      expect(screen.queryByText('Opening Bath Time…')).toBeNull();
      act(() => { vi.advanceTimersByTime(8000); });
      expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument();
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
      expect(url.search).toBe('?kids=1');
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
    const game = await screen.findByRole('button', {name: 'Play Bath Time'});
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      fireEvent.click(game);
      act(() => { vi.advanceTimersByTime(1300); });
      expect(screen.getByText('Opening Bath Time…')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(7000); });
      expect(screen.getByText(/Still loading/)).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(23000); });
      expect(screen.queryByText('Opening Bath Time…')).toBeNull();
      expect(screen.getByText('Bath Time is taking too long. Tap it to try again.')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the loading page and offers Try again when a game never loads', async () => {
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Bath Time'}));
    vi.useFakeTimers({shouldAdvanceTime: true});
    try {
      await screen.findByTitle('Bath Time game');
      expect(screen.queryByRole('button', {name: 'Try again'})).toBeNull();
      act(() => { vi.advanceTimersByTime(20500); });
      expect(screen.getByText('Opening Bath Time…')).toBeInTheDocument();
      expect(screen.getByText(/Still loading/)).toBeInTheDocument();
      expect(screen.getByRole('button', {name: 'Try again'})).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('tells a web bundle game whether the shelf is muted (%s)', async (muted) => {
    shared.profile.kids.muted = muted;
    render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', {name: 'Play Bath Time'}));
    const frame = await screen.findByTitle('Bath Time game');
    const post = vi.spyOn(frame.contentWindow, 'postMessage').mockImplementation(() => {});
    fireEvent.load(frame);
    expect(post).toHaveBeenCalledWith({type: 'cozy-mute', muted}, 'http://localhost:8000');
  });

  it.each([
    ['toddler', ['Play Bath Time']],
    ['older', ['Play Bubble Meadow', 'Play Silly Head']],
    ['all', ['Play Bath Time', 'Play Bubble Meadow', 'Play Silly Head']],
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

  it('opens Parent Corner via keyboard hold, focuses Close, and dismisses on Escape with focus restored', async () => {
    let now = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      return window.setTimeout(() => {
        now += 700;
        cb(now);
      }, 0);
    });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => window.clearTimeout(id));
    try {
      render(<MemoryRouter initialEntries={['/arcade/kids']}><KidsArcade /></MemoryRouter>);
      const parentsBtn = await screen.findByRole('button', {name: 'Hold for Parents'});
      parentsBtn.focus();
      fireEvent.keyDown(parentsBtn, {key: 'Enter'});

      const dialog = await screen.findByRole('dialog', {name: 'Parent Corner'});
      expect(dialog).toBeInTheDocument();
      const closeBtn = within(dialog).getByRole('button', {name: 'Close Parent Corner'});
      expect(closeBtn).toHaveFocus();

      fireEvent.keyDown(window, {key: 'Escape'});
      await waitFor(() => expect(screen.queryByRole('dialog', {name: 'Parent Corner'})).toBeNull());
      await waitFor(() => expect(parentsBtn).toHaveFocus());
    } finally {
      nowSpy.mockRestore();
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });
});
