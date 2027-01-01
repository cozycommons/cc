import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSession = vi.fn();
const mockOnAuthStateChange = vi.fn();
const mockSupabase = {
  auth: {
    getSession: mockGetSession,
    onAuthStateChange: mockOnAuthStateChange,
  },
};

vi.mock('../contexts/SupabaseContext', () => ({
  useSupabase: () => ({ supabase: mockSupabase }),
}));

vi.mock('../api', () => ({
  getUrl: () => 'https://api.example.test',
}));

import Bo1Lobby, { buildBo1LaunchUrl } from './Bo1Lobby.jsx';
import { readProgress } from '../../../backend/arcade/bo1_web/progress.mjs';
import { savedGame, stat } from './bo1SavedGame.fixture.js';

// The lobby shows before its map list has loaded, and its Play buttons stay off until then.
async function onceEnabled(name) {
  await waitFor(() => expect(screen.getByRole('button', { name })).toBeEnabled());
  return screen.getByRole('button', { name });
}

/** Runs the page's own timers ahead in small steps until `check` holds, instead of waiting for them. */
async function skipUntil(check) {
  for (let step = 0; step < 60 && !check(); step += 1) await act(() => vi.advanceTimersByTimeAsync(100));
}

afterEach(() => vi.useRealTimers());

const META = {
  game: 'bo1',
  modes: [
    { id: 'zm', label: 'Zombies', max_players: 4, default_map: 'zombie_theater' },
    { id: 'mp', label: 'Multiplayer', max_players: 18, default_map: 'mp_nuked' },
  ],
  maps: [
    { id: 'zombie_theater', label: 'Kino der Toten', mode: 'zm', gametypes: ['zclassic'] },
    { id: 'zombietron', label: 'Dead Ops Arcade', mode: 'zm', gametypes: ['zdoa'] },
    { id: 'mp_nuked', label: 'Nuketown', mode: 'mp', gametypes: ['tdm', 'dom', 'sd'] },
    { id: 'mp_firingrange', label: 'Firing Range', mode: 'mp', gametypes: ['tdm', 'dom'] },
  ],
  gametypes: [
    { id: 'zclassic', label: 'Classic Zombies' },
    { id: 'zdoa', label: 'Dead Ops Arcade' },
    { id: 'tdm', label: 'Team Deathmatch' },
    { id: 'dom', label: 'Domination' },
    { id: 'sd', label: 'Search & Destroy' },
  ],
  max_bots: 17,
  bot_difficulties: [
    { id: 'easy', label: 'Recruit' },
    { id: 'normal', label: 'Regular' },
    { id: 'hard', label: 'Hardened' },
    { id: 'fu', label: 'Veteran' },
  ],
  client_url: 'https://bo1.cozycommons.dev/',
  client_urls: {
    zm: 'https://bo1.cozycommons.dev/zm/',
    mp: 'https://bo1.cozycommons.dev/mp/',
  },
};

function makeRoom(overrides = {}) {
  return {
    code: 'zm-a1b2c3',
    game: 'bo1',
    mode: 'zm',
    mode_label: 'Zombies',
    host_user_id: 'u-host',
    is_host: true,
    status: 'waiting',
    match_seq: 0,
    max_players: 4,
    member_count: 2,
    peer_count: 2,
    subnet: '10.36.0.0/24',
    settings: {
      mode: 'zm',
      mode_label: 'Zombies',
      map: 'zombie_theater',
      map_label: 'Kino der Toten',
      gametype: 'zclassic',
      gametype_label: 'Classic Zombies',
      max_players: 4,
    },
    members: [
      { user_id: 'u-host', name: 'Mason', ready: true, is_host: true, connected: true, ip: '10.36.0.1' },
      { user_id: 'u-guest', name: 'Woods', ready: false, is_host: false, connected: true, ip: '10.36.0.2' },
    ],
    relay: {
      url: 'wss://play.example.test/arcade/bo1/relay/zm-a1b2c3?ticket=br.ticket.sig',
      base_url: 'wss://play.example.test/arcade/bo1/relay/zm-a1b2c3',
      ticket: 'br.ticket.sig',
      expires_at: 1999999999,
      subnet: '10.36.0.0/24',
      max_players: 4,
    },
    ...overrides,
  };
}

function renderAt(path, props = {}) {
  const navigateTo = props.navigateTo || vi.fn();
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/arcade/bo1/:code?" element={<Bo1Lobby navigateTo={navigateTo} {...props} />} />
      </Routes>
    </MemoryRouter>,
  );
  return navigateTo;
}

function signIn(userId) {
  mockGetSession.mockResolvedValue({
    data: { session: { access_token: 'supa-jwt', user: { id: userId, is_anonymous: false } } },
  });
}

describe('Bo1Lobby', () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    mockOnAuthStateChange.mockReset();
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('builds a safe BO1 launch URL with room, ws, net_cozy_relay_url, mode, and autostart=1', () => {
    const built = buildBo1LaunchUrl('https://bo1.cozycommons.dev/zm/', {
      roomCode: 'zm-a1b2c3',
      wsUrl: 'wss://play.example.test/arcade/bo1/relay/zm-a1b2c3?ticket=br.abc.sig',
      mode: 'zm',
    });
    const parsed = new URL(built);
    expect(parsed.origin + parsed.pathname).toBe('https://bo1.cozycommons.dev/zm/');
    expect(parsed.searchParams.get('room')).toBe('zm-a1b2c3');
    expect(parsed.searchParams.get('ws')).toBe('wss://play.example.test/arcade/bo1/relay/zm-a1b2c3?ticket=br.abc.sig');
    expect(parsed.searchParams.get('net_cozy_relay_url')).toBe('wss://play.example.test/arcade/bo1/relay/zm-a1b2c3?ticket=br.abc.sig');
    expect(parsed.searchParams.get('mode')).toBe('zm');
    expect(parsed.searchParams.get('autostart')).toBe('1');
    expect(buildBo1LaunchUrl('javascript:alert(1)', { roomCode: 'zm-1', wsUrl: 'wss://x', mode: 'zm' })).toBeNull();
  });

  it('passes the match choices to the game, and says who hosts', () => {
    const settings = { map: 'mp_firingrange', gametype: 'dom', bots: 7, bot_difficulty: 'fu' };
    const launch = { roomCode: 'mp-1', wsUrl: 'wss://x', settings, isHost: true, players: 3 };
    const host = new URL(buildBo1LaunchUrl('https://bo1.cozycommons.dev/', { ...launch, mode: 'mp' })).searchParams;
    expect(['match', 'map', 'gametype', 'bots', 'bot_difficulty', 'players'].map((k) => host.get(k)))
      .toEqual(['host', 'mp_firingrange', 'dom', '7', 'fu', '3']);
    const guest = new URL(buildBo1LaunchUrl('https://bo1.cozycommons.dev/', { ...launch, mode: 'mp', isHost: false }));
    expect(guest.searchParams.get('match')).toBe('join');
    const none = new URL(buildBo1LaunchUrl('https://bo1.cozycommons.dev/', { ...launch, mode: 'mp', settings: { ...settings, bots: 0 } }));
    expect(none.searchParams.get('bots')).toBe('0');
    const unset = new URL(buildBo1LaunchUrl('https://bo1.cozycommons.dev/', { ...launch, mode: 'mp', settings: { map: 'mp_nuked', gametype: 'tdm' } }));
    expect(unset.searchParams.get('bots')).toBe('9');
    const zombies = new URL(buildBo1LaunchUrl('https://bo1.cozycommons.dev/', { ...launch, mode: 'zm', settings: { map: 'zombie_moon', gametype: 'zclassic' } })).searchParams;
    expect(['match', 'map', 'players', 'gametype', 'bots'].map((k) => zombies.get(k))).toEqual(['host', 'zombie_moon', '3', null, null]);
  });

  it('gives the account token only to the game page on the Commons API', () => {
    const launch = {
      roomCode: 'mp-1', wsUrl: 'wss://x', mode: 'mp', profileToken: 'wp.secret', apiOrigin: 'https://api.example.test',
      fridge: { token: 'bf.x', game_url: '/arcade/bo1/fridge/game/' },
    };
    expect(buildBo1LaunchUrl('/arcade/bo1/web/', launch)).toContain('profile_token=wp.secret');
    expect(new URL(buildBo1LaunchUrl('/arcade/bo1/web/', launch)).search).not.toContain('wp.secret');
    expect(buildBo1LaunchUrl('https://bo1.cozycommons.dev/', launch)).not.toContain('wp.secret');
  });

  it('shows the title only once it knows the player is signed out', async () => {
    let answer;
    mockGetSession.mockReturnValue(new Promise((done) => { answer = done; }));
    renderAt('/arcade/bo1');
    const header = screen.getByRole('heading', { name: 'Black Ops' }).closest('header');
    expect(header.className).toContain('bo1-title-hidden');
    answer({ data: { session: null } });
    await waitFor(() => expect(header.className).not.toContain('bo1-title-hidden'));
  });

  it('starts on Zombies, switches to Multiplayer, and one Play opens the match', async () => {
    signIn('u-host');
    const fetchMock = vi.fn(async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) {
        return {
          ok: true,
          json: async () => ({
            ready: true,
            library_id: 'lib-1',
            library_label: 'bo1-tu11',
            libraries: [
              { id: 'lib-1', label: 'bo1-tu11' },
              { id: 'lib-2', label: 'bo1-game' },
            ],
          }),
        };
      }
      if (url.endsWith('/arcade/bo1/rooms') && method === 'GET') return { ok: true, json: async () => ({ rooms: [makeRoom({ is_host: false })] }) };
      if (url.endsWith('/arcade/bo1/rooms') && method === 'POST') return { ok: true, json: async () => makeRoom({ code: 'mp-998877', mode: 'mp' }) };
      return { ok: true, json: async () => makeRoom({ code: 'mp-998877', mode: 'mp' }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const navigateTo = renderAt('/arcade/bo1');

    expect((await screen.findByText(/ready in your Cozy Fridge/i)).textContent).not.toMatch(/could not find/i);
    expect(await screen.findByRole('button', { name: 'Play Zombies' })).toBeTruthy();
    expect(screen.getByText(/Goes straight into your map/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Kino der Toten' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('combobox', { name: 'Bots' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Multiplayer' }));
    expect((await screen.findByRole('combobox', { name: 'Bots' })).value).toBe('9');
    fireEvent.change(screen.getByRole('combobox', { name: 'Bots' }), { target: { value: '6' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Bot difficulty' }), { target: { value: 'hard' } });

    fireEvent.click(await onceEnabled('Play Multiplayer'));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([url, opts]) => url.endsWith('/arcade/bo1/rooms') && opts?.method === 'POST');
      expect(JSON.parse(post[1].body)).toEqual({
        mode: 'mp',
        map: 'mp_nuked',
        gametype: 'tdm',
        max_players: 18,
        bots: 6,
        bot_difficulty: 'hard',
      });
    });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1), { timeout: 3000 });
    const called = fetchMock.mock.calls.filter(([, opts]) => opts?.method === 'POST').map(([url]) => url);
    expect(called).toContain('https://api.example.test/arcade/bo1/rooms/mp-998877/start');
    expect(called).toContain('https://api.example.test/arcade/bo1/rooms/mp-998877/launch');
  });

  it('allows 0-bot human-only MP matches while keeping bots default-on for solo', async () => {
    signIn('u-host');
    const room = makeRoom();
    room.settings = { ...room.settings, mode: 'mp', mode_label: 'Multiplayer', map: 'mp_nuked', gametype: 'tdm', bots: 0, bot_difficulty: 'hard' };
    stubRooms(() => ({ ok: true, json: async () => room }));
    const navigateTo = renderAt('/arcade/bo1/mp-a1b2c3');
    const bots = await screen.findByRole('combobox', { name: 'Bots' });
    expect(bots.value).toBe('0');
    expect([bots.options[0].textContent, bots.options.length]).toEqual(['No bots', 18]);
    expect(screen.queryByText(/\+ \d+ bots?/)).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Bot difficulty' }).value).toBe('hard');
    fireEvent.click(await onceEnabled('Play Multiplayer'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('bots')).toBe('0');

    cleanup();
    localStorage.setItem('arcade.bo1.match', JSON.stringify({ mode: 'mp', map: 'mp_nuked', gametype: 'dm', bots: 0 }));
    renderAt('/arcade/bo1');
    expect((await screen.findByRole('combobox', { name: 'Bots' })).value).toBe('0');

    cleanup();
    localStorage.clear();
    renderAt('/arcade/bo1');
    fireEvent.click(await screen.findByRole('tab', { name: 'Multiplayer' }));
    expect((await screen.findByRole('combobox', { name: 'Bots' })).value).toBe('9');
  });

  it('renders active players with System Link IPs and launches the BO1 browser client with room, ws, mode, and autostart=1', async () => {
    signIn('u-host');
    const room = makeRoom();
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: true, libraries: [{ label: 'bo1-360' }] }) };
      if (url.endsWith('/arcade/bo1/rooms')) return { ok: true, json: async () => ({ rooms: [room] }) };
      return { ok: true, json: async () => room };
    }));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');

    expect(await screen.findByText('Mason')).toBeTruthy();
    expect(screen.getByText('Woods')).toBeTruthy();
    expect(screen.getByText('10.36.0.1')).toBeTruthy();
    expect(screen.getByText('10.36.0.2')).toBeTruthy();
    expect(screen.getByText(/starts when all 2 of you are in/)).toBeTruthy();

    fireEvent.click(await onceEnabled('Play Zombies'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/rooms/zm-a1b2c3/launch') && options.method === 'POST')).toBe(true);
    const launched = new URL(navigateTo.mock.calls[0][0]);
    expect(launched.origin + launched.pathname).toBe('https://bo1.cozycommons.dev/zm/');
    expect(launched.searchParams.get('room')).toBe('zm-a1b2c3');
    expect(launched.searchParams.get('ws')).toBe(room.relay.url);
    expect(launched.searchParams.get('net_cozy_relay_url')).toBe(room.relay.url);
    expect(launched.searchParams.get('mode')).toBe('zm');
    expect(launched.searchParams.get('autostart')).toBe('1');
    expect(['match', 'map', 'players', 'friends'].map((k) => launched.searchParams.get(k))).toEqual(['host', 'zombie_theater', '2', '1']);
  });

  it('cannot play without Black Ops in your Fridge, and says what is missing', async () => {
    signIn('u-host');
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: false, reason: 'no_bo1_library' }) };
      return { ok: true, json: async () => ({ rooms: [] }) };
    }));
    renderAt('/arcade/bo1');
    expect(await screen.findByText(/not in your Cozy Fridge, so you cannot play it yet/)).toBeTruthy();
    expect(screen.getByText(/title update 11/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play Zombies' }).disabled).toBe(true);
  });

  it('never sends the Fridge token to a game address saved in the browser', async () => {
    signIn('u-host');
    localStorage.setItem('arcade.bo1.client_url', 'https://old.example.test/');
    const room = makeRoom();
    vi.stubGlobal('fetch', vi.fn(async (url) => ({
      ok: true,
      json: async () => (url.endsWith('/arcade/bo1/meta') ? META : url.endsWith('/arcade/bo1/rooms') ? { rooms: [] } : room),
    })));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');
    fireEvent.click(await onceEnabled('Play Zombies'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).origin).toBe('https://bo1.cozycommons.dev');
  });

  it('shows your best round on each Zombies map, and gives the game a token to save the next one', async () => {
    signIn('u-host');
    const room = makeRoom({ is_host: false, relay: { url: 'wss://api.example.test/arcade/bo1/relay/zm-a1b2c3?ticket=br.t.s' }, fridge: { token: 'f', game_url: 'https://api.example.test/arcade/bo1/fridge/game/' } });
    const own = makeRoom({ ...room, code: 'zm-ddeeff', is_host: true, members: [room.members[0]] });
    vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
      const reply = (body) => ({ ok: true, json: async () => body });
      if (url.endsWith('/arcade/bo1/meta')) return reply({ ...META, client_urls: { zm: '/arcade/bo1/web/' } });
      if (url.endsWith('/arcade/matches?game=bo1')) {
        return reply({ best_by_map: [{ map: 'zombie_theater', extras: { round: 24 } }, { map: 'zombietron', extras: {} }, { map: 'mp_nuked', extras: { streak: 9 } }] });
      }
      if (url.endsWith('/web-profiles/bo1/token')) return reply({ token: 'wp.zombies' });
      if (url.endsWith('/arcade/bo1/rooms') && options.method !== 'POST') return reply({ rooms: [] });
      return reply(own);
    }));
    const navigateTo = renderAt('/arcade/bo1');
    fireEvent.click(await screen.findByRole('tab', { name: 'Zombies' }));
    expect(await screen.findByRole('radio', { name: /Kino der Toten\s*Best round 24/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Dead Ops Arcade' })).toBeTruthy();
    fireEvent.click(await onceEnabled('Play Zombies'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1), { timeout: 3000 });
    const launched = new URL(navigateTo.mock.calls[0][0]);
    expect(new URLSearchParams(launched.hash.slice(1)).get('profile_token')).toBe('wp.zombies');
    expect([launched.searchParams.get('players'), launched.searchParams.get('friends'), launched.searchParams.get('skip_intro')]).toEqual(['1', null, '1']);
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/start?alone=1'))).toBe(true);
  });

  it('tells a Zombies guest whether they can get in, and keeps them out of a solo game', async () => {
    signIn('u-guest');
    let room = makeRoom({ is_host: false, status: 'in_progress', alone: true });
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const reply = (body) => ({ ok: true, json: async () => body });
      if (url.endsWith('/arcade/bo1/meta')) return reply(META);
      if (url.endsWith('/arcade/bo1/rooms')) return reply({ rooms: [] });
      return reply(room);
    }));
    renderAt('/arcade/bo1/zm-a1b2c3');
    expect(await screen.findByText(/Mason is playing a solo game/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play Zombies' }).disabled).toBe(true);
    cleanup();
    room = { ...room, alone: false };
    renderAt('/arcade/bo1/zm-a1b2c3');
    expect(await screen.findByText(/you join when the round ends or in the next game/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play Zombies' }).disabled).toBe(false));
  });

  it('queues the map files in the Fridge before opening the game', async () => {
    signIn('u-host');
    const room = makeRoom();
    const warmed = [];
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: true, libraries: [{ label: 'bo1-game' }] }) };
      if (url.endsWith('/arcade/bo1/fridge/warm')) {
        warmed.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ queued_members: 3 }) };
      }
      if (url.endsWith('/arcade/bo1/rooms')) return { ok: true, json: async () => ({ rooms: [room] }) };
      return { ok: true, json: async () => room };
    }));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');
    await screen.findByText('Mason');
    await waitFor(() => expect(screen.queryByText(/not in your Cozy Fridge yet/i)).toBeNull());

    fireEvent.click(await onceEnabled('Play Zombies'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(warmed).toEqual([{ mode: room.settings.mode, map: room.settings.map }]);
  });

  it('starts fetching the map as soon as the room is open', async () => {
    signIn('u-host');
    const room = makeRoom();
    const warmed = [];
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: true, libraries: [{ label: 'bo1-game' }] }) };
      if (url.endsWith('/arcade/bo1/fridge/warm')) {
        warmed.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ queued_members: 3 }) };
      }
      if (url.endsWith('/arcade/bo1/rooms')) return { ok: true, json: async () => ({ rooms: [room] }) };
      return { ok: true, json: async () => room };
    }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    renderAt('/arcade/bo1/zm-a1b2c3');
    await skipUntil(() => warmed.length);
    expect(warmed).toEqual([{ mode: room.settings.mode, map: room.settings.map }]);
  });

  it('opens the game even when the Fridge is slow to queue the map files', async () => {
    signIn('u-host');
    const room = makeRoom();
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: true, libraries: [{ label: 'bo1-game' }] }) };
      if (url.endsWith('/arcade/bo1/fridge/warm')) return new Promise(() => {});
      if (url.endsWith('/arcade/bo1/rooms')) return { ok: true, json: async () => ({ rooms: [room] }) };
      return { ok: true, json: async () => room };
    }));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');
    await screen.findByText('Mason');
    await waitFor(() => expect(screen.queryByText(/not in your Cozy Fridge yet/i)).toBeNull());

    const play = await onceEnabled('Play Zombies');
    const timers = vi.spyOn(globalThis, 'setTimeout');
    fireEvent.click(play);
    expect((await screen.findByRole('button', { name: 'Opening Black Ops…' })).disabled).toBe(true);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(timers.mock.calls.some(([, ms]) => ms === 1500)).toBe(false);
  });

  it('sends custom rules with a game played alone, and offers none in a room', async () => {
    signIn('u-host');
    localStorage.setItem('arcade.bo1.match', JSON.stringify({ mode: 'zm', map: 'zombie_theater', gametype: 'zclassic' }));
    const own = makeRoom({ code: 'zm-own111', members: [makeRoom().members[0]] });
    vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET' } = {}) => {
      const reply = (body) => ({ ok: true, json: async () => body });
      if (url.endsWith('/arcade/bo1/meta')) return reply(META);
      if (url.endsWith('/arcade/bo1/fridge/status')) return reply({ ready: true, libraries: [{ label: 'bo1-game' }] });
      if (url.endsWith('/arcade/bo1/rooms') && method === 'GET') return reply({ rooms: [] });
      return reply(own);
    }));
    const navigateTo = renderAt('/arcade/bo1');
    const play = await screen.findByRole('button', { name: 'Play Zombies' });
    await waitFor(() => expect(play.disabled).toBe(false));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Free doors' }));
    expect(screen.getByText('Custom rules · 1 on')).toBeTruthy();
    fireEvent.click(play);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('rules')).toBe('freeDoors');
    cleanup();

    renderAt('/arcade/bo1/zm-own111');
    await screen.findByText('Mason');
    expect(screen.queryByText(/Custom rules/)).toBeNull();
  });

  it('offers Play again as soon as the browser goes back to the lobby', async () => {
    signIn('u-host');
    const room = makeRoom();
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: true, libraries: [{ label: 'bo1-game' }] }) };
      if (url.endsWith('/arcade/bo1/rooms')) return { ok: true, json: async () => ({ rooms: [room] }) };
      return { ok: true, json: async () => room };
    }));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');
    await screen.findByText('Mason');
    await waitFor(() => expect(screen.queryByText(/not in your Cozy Fridge yet/i)).toBeNull());
    // The pageshow listener is installed by an effect after navigateTo returns.
    const play = await onceEnabled('Play Zombies');
    await act(async () => {
      fireEvent.click(play);
    });
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Opening Black Ops…' }).disabled).toBe(true);

    fireEvent(window, new Event('pageshow'));
    expect((await screen.findByRole('button', { name: 'Play Zombies' })).disabled).toBe(false);
  });

  it('overlaps profile token, warm, start, and launch requests on solo Play without duplicating warm', async () => {
    signIn('u-host');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const own = makeRoom({ code: 'zm-fast11', members: [makeRoom().members[0]] });
    const pending = new Set();
    let warmCount = 0;
    let playing = false;
    const opening = Promise.withResolvers();
    const starting = Promise.withResolvers();
    const hold = async (tag, gate, body) => {
      pending.add(tag);
      await gate.promise;
      pending.delete(tag);
      return { ok: true, json: async () => body };
    };
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      const method = opts.method || 'GET';
      const reply = (body) => ({ ok: true, json: async () => body });
      if (url.endsWith('/arcade/bo1/meta')) return reply(META);
      if (url.endsWith('/arcade/bo1/fridge/status')) return reply({ ready: true, libraries: [{ label: 'bo1-game' }] });
      if (url.endsWith('/arcade/bo1/fridge/warm')) {
        warmCount += 1;
        return reply({ queued_members: 3 });
      }
      if (url.endsWith('/arcade/bo1/rooms') && method === 'GET') {
        return playing ? hold('rooms', opening, { rooms: [] }) : reply({ rooms: [] });
      }
      if (url.endsWith('/web-profiles/bo1/token')) return hold('token', opening, { token: 'wp.fast' });
      if (url.endsWith('/arcade/bo1/rooms') && method === 'POST') return reply(own);
      if (url.endsWith('/start?alone=1')) return hold('start', starting, own);
      if (url.endsWith('/launch')) return hold('launch', starting, own);
      return reply(own);
    }));
    const navigateTo = renderAt('/arcade/bo1');
    fireEvent.click(await screen.findByRole('tab', { name: 'Zombies' }));
    await skipUntil(() => warmCount);
    expect(warmCount).toBe(1);
    const play = await onceEnabled('Play Zombies');
    try {
      playing = true;
      fireEvent.click(play);
      await waitFor(() => expect(pending).toEqual(new Set(['token', 'rooms'])));
      opening.resolve();
      await waitFor(() => expect(pending).toEqual(new Set(['launch', 'start'])));
      expect(navigateTo).not.toHaveBeenCalled();
      starting.resolve();
      await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
      expect(warmCount).toBe(1);
    } finally {
      opening.resolve();
      starting.resolve();
    }
  });

  function stubRooms(answer) {
    const posts = [];
    vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: false }) };
      if (url.endsWith('/arcade/bo1/rooms')) {
        if (options.method === 'POST') posts.push(JSON.parse(options.body));
        return { ok: true, json: async () => (options.method === 'POST' ? makeRoom({ code: 'zm-new111' }) : { rooms: [] }) };
      }
      return url.includes('zm-new111') ? { ok: true, json: async () => makeRoom({ code: 'zm-new111' }) } : answer();
    }));
    return posts;
  }
  const gone = { ok: false, status: 404, json: async () => ({ detail: 'Black Ops 1 room not found or closed.' }) };

  it('sends the room match, and the class editor, to the Multiplayer game', async () => {
    signIn('u-host');
    const room = makeRoom();
    room.settings = {
      ...room.settings, mode: 'mp', mode_label: 'Multiplayer', map: 'mp_nuked', gametype: 'tdm', bots: 7, bot_difficulty: 'hard',
    };
    stubRooms(() => ({ ok: true, json: async () => ({ ...room, rev: 1, files: savedGame({ xp: 5000 }) }) }));
    const navigateTo = renderAt('/arcade/bo1/mp-a1b2c3');
    await screen.findByText('Mason');
    fireEvent.click(screen.getByRole('tab', { name: 'Loadouts' }));
    fireEvent.click(await onceEnabled('Open the game’s editor'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('match')).toBe('classes');
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/start'))).toBe(false);
  });

  function stubSavedGame({ connected = false, conflicts = 0 } = {}) {
    const saves = [];
    let doc = { rev: 3, files: savedGame({ xp: 163500, points: 60000 }) };
    vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
      const reply = (body) => ({ ok: true, json: async () => body });
      if (url.endsWith('/arcade/bo1/meta')) return reply(META);
      if (url.endsWith('/arcade/bo1/fridge/status')) return reply({ ready: false });
      if (url.endsWith('/arcade/bo1/rooms')) return reply({ rooms: connected ? [makeRoom()] : [] });
      if (url.endsWith('/arcade/bo1/rooms/zm-a1b2c3')) return reply(makeRoom());
      if (!url.endsWith('/arcade/web-profiles/bo1')) throw new Error(`unexpected ${url}`);
      if (options.method !== 'PUT') return reply(doc);
      const body = JSON.parse(options.body);
      if (saves.length < conflicts) {
        saves.push(null);
        doc = { rev: 4, files: savedGame({ xp: 163500, points: 9000 }) };
        return { ok: false, status: 409, json: async () => ({ detail: 'stale' }) };
      }
      saves.push(body);
      doc = { rev: body.base_rev + 1, files: body.files };
      return reply({ rev: doc.rev });
    }));
    return saves;
  }

  async function buyFamas() {
    fireEvent.click(await screen.findByRole('tab', { name: 'Loadouts' }));
    fireEvent.click(await screen.findByText('Famas'));
    fireEvent.click(screen.getByText('Buy and equip'));
  }

  it('opens the challenges of the saved game', async () => {
    signIn('u-host');
    stubSavedGame();
    renderAt('/arcade/bo1');
    fireEvent.click(await screen.findByRole('tab', { name: 'Challenges' }));
    expect(await screen.findByRole('heading', { name: /^Lightweight.*0 of 3 done$/ })).toBeTruthy();
  });

  it('sells a camo below its old level and charges once for a double click', async () => {
    signIn('u-host');
    const saves = stubSavedGame();
    renderAt('/arcade/bo1');
    fireEvent.click(await screen.findByRole('tab', { name: 'Loadouts' }));
    fireEvent.click(await screen.findByText('Camo'));
    fireEvent.click(await screen.findByText('Tiger'));
    expect(screen.getByRole('group', { name: 'Buy Tiger' }).textContent).toContain('Buy Tiger for the MP5K for 250 points?');
    const buy = screen.getByText('Buy and equip');
    fireEvent.click(buy);
    fireEvent.click(buy);
    expect(await screen.findByText('59,750 points')).toBeTruthy();
    expect(screen.getByText('Camo', { selector: '.cod-slot span' }).nextSibling.textContent).toBe('Tiger');
    expect(saves).toHaveLength(1);
    expect(stat(readProgress(saves[0].files), 'points')).toBe(59750);
  });

  it('shows the rank, and buys a gun into a class on the page', async () => {
    signIn('u-host');
    const saves = stubSavedGame();
    renderAt('/arcade/bo1');
    fireEvent.click(await screen.findByRole('tab', { name: 'Multiplayer' }));
    expect(await screen.findByText('60,000 points to spend · Level 23 unlocks Uzi')).toBeTruthy();
    await buyFamas();
    expect(await screen.findByText('58,000 points')).toBeTruthy();
    expect(screen.getByText('Primary', { selector: '.cod-slot span' }).nextSibling.textContent).toBe('Famas');
    expect(saves).toHaveLength(1);
    expect(saves[0].base_rev).toBe(3);
    expect(stat(readProgress(saves[0].files), 'class1.primary')).toBe(30);
  });

  describe('Prestige', () => {
    const RANK_50 = 1262500;
    function stubPrestige({ stats = {}, connected = false, guest = false, copyWorks = true, token = true, prestige = true } = {}) {
      signIn('u-host');
      const files = savedGame({ xp: RANK_50, points: 400, ...stats });
      const room = makeRoom();
      room.settings = { ...room.settings, mode: 'mp', mode_label: 'Multiplayer', map: 'mp_nuked', gametype: 'tdm', bots: 7, bot_difficulty: 'hard' };
      room.members[0].connected = connected;
      let copies = { rev: 2, files: { 'save/prestige-9.bin': 'older' } };
      const puts = [];
      vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
        const reply = (body) => ({ ok: true, json: async () => body });
        if (url.endsWith('/arcade/web-profiles/bo1')) return reply({ rev: 7, files });
        if (url.endsWith('/arcade/web-profiles/bo1-before-prestige')) {
          if (options.method !== 'PUT') return reply(copies);
          puts.push(JSON.parse(options.body));
          if (copyWorks) copies = { rev: 3, files: puts[0].files };
          return reply({ rev: 3 });
        }
        if (url.endsWith('/arcade/bo1/meta')) return reply({ ...META, prestige });
        if (url.endsWith('/arcade/web-profiles/bo1/token')) return token ? reply({ token: 'wp.x' }) : { ok: false, status: 503, json: async () => ({}) };
        if (url.endsWith('/arcade/bo1/rooms') && options.method !== 'POST') return reply({ rooms: connected ? [{ ...room, is_host: !guest }] : [] });
        return reply(room);
      }));
      return { files, puts, navigateTo: renderAt('/arcade/bo1/mp-a1b2c3') };
    }
    const confirm = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Enter Prestige 1' }));
      const panel = screen.getByRole('group', { name: 'Enter Prestige 1' });
      fireEvent.click(within(panel).getByRole('button', { name: 'Enter Prestige 1' }));
    };

    it('says what starts over, keeps a copy and then opens the game for it', async () => {
      const { files, puts, navigateTo } = stubPrestige();
      fireEvent.click(await screen.findByRole('button', { name: 'Enter Prestige 1' }));
      expect(screen.getByText(/^Level and XP, CoD Points/)).toBeTruthy();
      expect(puts).toHaveLength(0);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await confirm();
      await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
      expect(puts).toEqual([{ base_rev: 2, files: { 'save/prestige-9.bin': 'older', 'save/prestige-0.bin': files['save/progress.bin'] } }]);
      const asked = new URL(navigateTo.mock.calls[0][0]).searchParams;
      expect(['match', 'from', 'rev'].map((name) => asked.get(name))).toEqual(['prestige', '0', '7']);
      expect(fetch.mock.calls.some(([url]) => url.endsWith('/start'))).toBe(false);
    });

    it('resets nothing when the copy is not there', async () => {
      const { navigateTo } = stubPrestige({ copyWorks: false });
      await confirm();
      expect((await screen.findByRole('alert')).textContent).toContain('nothing was reset');
      expect(navigateTo).not.toHaveBeenCalled();
    });

    it.each([['hosted', false], ['joined as a guest', true]])('waits until a game the player %s is closed', async (_, guest) => {
      const { puts, navigateTo } = stubPrestige({ connected: true, guest });
      await confirm();
      expect((await screen.findByRole('alert')).textContent).toContain('Black Ops is open in another tab');
      expect([puts.length, navigateTo.mock.calls.length]).toEqual([0, 0]);
    });

    it('opens no game that could not save the new rank', async () => {
      const { navigateTo } = stubPrestige({ token: false });
      await confirm();
      expect((await screen.findByRole('alert')).textContent).toContain('nothing was reset');
      expect(navigateTo).not.toHaveBeenCalled();
    });

    it('waits for the game page that can do it', async () => {
      stubPrestige({ prestige: false });
      await screen.findByText(/Every level is unlocked$/);
      expect(screen.queryByRole('button', { name: /Prestige/ })).toBeNull();
    });

    it.each([
      ['at level 49', { xp: 1202799 }, /59,701 XP to Prestige 1$/], ['before the last XP', { xp: RANK_50 - 1200 }, /1,200 XP to Prestige 1$/],
      ['after the last Prestige', { prestige: 15 }, /Every level is unlocked$/],
    ])('is not offered %s', async (_, stats, note) => {
      stubPrestige({ stats });
      expect(await screen.findByText(note)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Prestige/ })).toBeNull();
    });

    it('restores a daily backup snapshot with data-agent-confirm and reloads the saved rank', async () => {
      signIn('u-host');
      const currentFiles = savedGame({ xp: 0, prestige: 1, points: 0 });
      const backupFiles = savedGame({ xp: RANK_50, prestige: 0, points: 25000 });
      let activeFiles = currentFiles;
      let activeRev = 8;
      const restoredCalls = [];
      vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
        const reply = (body) => ({ ok: true, json: async () => body });
        if (url.endsWith('/arcade/bo1/meta')) return reply({ ...META, prestige: true });
        if (url.endsWith('/arcade/bo1/fridge/status')) return reply({ ready: true, libraries: [{ label: 'bo1-360' }] });
        if (url.endsWith('/arcade/bo1/rooms')) return reply({ rooms: [] });
        if (url.endsWith('/arcade/web-profiles/bo1/backups')) {
          return reply({
            game: 'bo1',
            backups: [{ slot: '4', updated_at: 1700000000, rev: 7, file_count: 1, summary: { level: 50, prestige: 0, xp: RANK_50, points: 25000 } }],
          });
        }
        if (url.endsWith('/arcade/web-profiles/bo1/backups/4/restore') && options.method === 'POST') {
          restoredCalls.push(JSON.parse(options.body));
          activeFiles = backupFiles;
          activeRev = 9;
          return reply({ ok: true, rev: 9, restored_slot: '4' });
        }
        if (url.endsWith('/arcade/web-profiles/bo1')) return reply({ rev: activeRev, files: activeFiles });
        return reply({});
      }));
      renderAt('/arcade/bo1');
      fireEvent.click(await screen.findByRole('tab', { name: 'Multiplayer' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Restore backup' }));
      const panel = screen.getByRole('group', { name: 'Restore an earlier rank' });
      const confirmBtn = within(panel).getByRole('button', { name: 'Restore selected rank' });
      expect(confirmBtn.hasAttribute('data-agent-confirm')).toBe(true);
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(restoredCalls).toEqual([{ base_rev: 8 }]));
      expect(await screen.findByText('Restored your rank from backup.')).toBeTruthy();
      expect(await screen.findByText(/25,000 points to spend/)).toBeTruthy();
    });
  });

  describe('Solo Zombies resume', () => {
    const SNAP = 'v2|zombie_theater|9|4200|mp40_zm:32:160,m1911_zm:8:32|0|frag_grenade_zm:3|-|specialty_armorvest|0|1|0,2|1|start_chest|7:1|6500';

    it('offers Resume round and Discard saved run when a local solo checkpoint exists', async () => {
      signIn('u-host');
      localStorage.setItem('cozy-bo1-solo-run:zombie_theater', SNAP);
      const own = makeRoom({ code: 'zm-res111', members: [makeRoom().members[0]] });
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        const reply = (body) => ({ ok: true, json: async () => body });
        if (url.endsWith('/arcade/bo1/meta')) return reply(META);
        if (url.endsWith('/arcade/bo1/fridge/status')) return reply({ ready: true, libraries: [{ label: 'bo1-360' }] });
        if (url.endsWith('/arcade/bo1/rooms') && opts.method !== 'POST') return reply({ rooms: [] });
        return reply(own);
      }));
      const navigateTo = renderAt('/arcade/bo1');
      const resumeBtn = await screen.findByRole('button', { name: 'Resume round 9' });
      await waitFor(() => expect(resumeBtn).toBeEnabled());
      const discardBtn = screen.getByRole('button', { name: 'Discard saved run' });
      expect(discardBtn.hasAttribute('data-agent-confirm')).toBe(true);

      fireEvent.click(resumeBtn);
      await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
      expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('resume')).toBe('1');

      cleanup();
      renderAt('/arcade/bo1');
      fireEvent.click(await screen.findByRole('button', { name: 'Discard saved run' }));
      expect(localStorage.getItem('cozy-bo1-solo-run:zombie_theater')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Resume round 9' })).toBeNull();
    });
  });

  it('applies a class change to the newest save when a match saved first', async () => {
    signIn('u-host');
    const saves = stubSavedGame({ conflicts: 1 });
    renderAt('/arcade/bo1');
    await buyFamas();
    expect(await screen.findByText('7,000 points')).toBeTruthy();
    expect(saves[1].base_rev).toBe(4);
  });

  it('leaves the save alone while the game is open', async () => {
    signIn('u-host');
    const saves = stubSavedGame({ connected: true });
    renderAt('/arcade/bo1');
    await buyFamas();
    expect((await screen.findByRole('alert')).textContent).toContain('Black Ops is open in another tab');
    expect(saves).toHaveLength(0);
  });

  it('launches with the ticket from a fresh room check', async () => {
    signIn('u-host');
    let ticket = 'old';
    stubRooms(() => ({ ok: true, json: async () => makeRoom({ relay: { url: `wss://play.example.test/relay?ticket=${ticket}` } }) }));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');
    await screen.findByText('Mason');
    const play = await onceEnabled('Play Zombies');
    ticket = 'fresh';
    fireEvent.click(play);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('ws')).toContain('ticket=fresh');
  });

  it('leaves no timer running when the page closes after Play', async () => {
    signIn('u-host');
    stubRooms(() => ({ ok: true, json: async () => makeRoom() }));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');
    await screen.findByText('Mason');
    const play = await onceEnabled('Play Zombies');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      fireEvent.click(play);
      await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
      cleanup();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers a new room with the same settings instead of launching into a closed one', async () => {
    signIn('u-host');
    let open = true;
    const room = makeRoom();
    room.settings = { ...room.settings, map: 'zombietron', gametype: 'zdoa', max_players: 2 };
    const posts = stubRooms(() => (open ? { ok: true, json: async () => room } : gone));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');
    await screen.findByText('Mason');
    const play = await onceEnabled('Play Zombies');
    open = false;
    fireEvent.click(play);
    expect(await screen.findByText('This room closed')).toBeTruthy();
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open a new room' }));
    expect(await screen.findByText('Mason')).toBeTruthy();
    expect(posts).toEqual([{ mode: 'zm', map: 'zombietron', gametype: 'zdoa', max_players: 2 }]);
  });

  it('asks for the match list again when the first try on an invite link fails', async () => {
    signIn('u-host');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    try {
      let down = true;
      let asked = 0;
      stubRooms(() => ({ ok: true, json: async () => makeRoom() }));
      const rest = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, options) => {
        if (url.endsWith('/arcade/bo1/meta')) {
          asked += 1;
          if (down) return { ok: false, status: 502, json: async () => ({}) };
        }
        return rest(url, options);
      }));
      renderAt('/arcade/bo1/zm-a1b2c3');
      await screen.findByText('Mason');
      expect(screen.getByRole('button', { name: 'Play Zombies' }).disabled).toBe(true);
      down = false;
      await act(() => vi.advanceTimersByTimeAsync(4000));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Play Zombies' }).disabled).toBe(false));
      await act(() => vi.advanceTimersByTimeAsync(12000));
      expect(asked).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts a kicked player back only when they ask', async () => {
    signIn('u-guest');
    let kicked = true;
    const joins = [];
    stubRooms(() => (kicked
      ? { ok: false, status: 403, json: async () => ({ detail: { code: 'arcade_room.kicked', message: 'The host removed you from this room.' } }) }
      : { ok: true, json: async () => makeRoom({ is_host: false }) }));
    const rest = fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (!url.endsWith('/zm-a1b2c3/join')) return rest(url, options);
      joins.push(options.method);
      kicked = false;
      return { ok: true, json: async () => makeRoom({ is_host: false }) };
    }));
    renderAt('/arcade/bo1/zm-a1b2c3');
    expect(await screen.findByText('The host removed you from this room.')).toBeTruthy();
    expect(joins).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Join again' }));
    expect(await screen.findByText('Mason')).toBeTruthy();
    expect(joins).toEqual(['POST']);
  });

  it('leaves only after the room check under way has ended, so it cannot put you back', async () => {
    signIn('u-guest');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const calls = [];
      let answer = null;
      let hold = false;
      stubRooms(() => ({ ok: true, json: async () => makeRoom({ is_host: false }) }));
      const rest = fetch;
      vi.stubGlobal('fetch', vi.fn(async (url, options) => {
        if (url.endsWith('/zm-a1b2c3')) {
          calls.push('check');
          if (hold) await new Promise((resolve) => { answer = resolve; });
        }
        if (url.endsWith('/zm-a1b2c3/leave')) calls.push('leave');
        return rest(url, options);
      }));
      renderAt('/arcade/bo1/zm-a1b2c3');
      const leave = await screen.findByRole('button', { name: 'Leave room' });
      hold = true;
      await act(() => vi.advanceTimersByTimeAsync(2000));
      calls.length = 0;
      fireEvent.click(leave);
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(calls).toEqual([]);
      await act(async () => answer());
      await waitFor(() => expect(calls).toEqual(['leave']));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the room on screen through a server hiccup', async () => {
    signIn('u-host');
    let healthy = true;
    stubRooms(() => (healthy
      ? { ok: true, json: async () => makeRoom() }
      : { ok: false, status: 502, json: async () => ({}) }));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');
    await screen.findByText('Mason');
    const play = await onceEnabled('Play Zombies');
    healthy = false;
    fireEvent.click(play);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/^Request failed\. CZ-[0-9A-Z]{4}-[0-9A-Z]{4} · \d\d:\d\d UTC · build /);
    expect(screen.getByRole('button', { name: 'Copy photo code' })).toBeTruthy();
    const sent = fetch.mock.calls.filter(([, options]) => options?.headers?.['X-Request-ID']);
    const report = JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith('/arcade/telemetry/load'))[1].body);
    expect(report).toMatchObject({ game: 'bo1', surface: 'arcade', group: 'shooter', outcome: 'session_error', error: 'Request failed.' });
    expect(alert.textContent).toContain(report.photo_code);
    expect(sent.map(([, options]) => options.headers['X-Request-ID'])).toContain(report.request_id);
    expect(report.request_id).toMatch(new RegExp(`^cz-${report.trace}-\\d+$`));
    expect(screen.getByText('Mason')).toBeTruthy();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('explains missing Fridge parts instead of calling the Fridge ready', async () => {
    signIn('u-host');
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: true, libraries: [{ label: 'bo1-game' }] }) };
      return { ok: true, json: async () => ({ rooms: [] }) };
    }));
    renderAt('/arcade/bo1');
    expect(await screen.findByText(/Your Cozy Fridge is missing title update 11/i)).toBeTruthy();
    expect(screen.queryByText(/ready in your Cozy Fridge/i)).toBeNull();
  });

  it('handles an unreachable API cleanly across Play, Fridge, Join by code, and Loadouts', async () => {
    signIn('u-host');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    renderAt('/arcade/bo1');
    expect((await screen.findByRole('alert')).textContent).toContain('Could not reach Cozy Commons');
    expect(await screen.findByText(/Could not check your Cozy Fridge right now/i)).toBeTruthy();
    expect(screen.queryByText(/not in your Cozy Fridge yet/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Join by code' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: 'Loadouts' }));
    expect(await screen.findByText(/Could not load your classes right now/i)).toBeTruthy();
  });

  it('loads the classes by itself once the server answers again', async () => {
    signIn('u-host');
    let down = true;
    const asked = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/web-profiles/bo1')) {
        asked();
        return down ? { ok: false, status: 503, json: async () => ({}) } : { ok: true, json: async () => ({ rev: 1, files: {} }) };
      }
      return { ok: true, json: async () => ({ rooms: [] }) };
    }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderAt('/arcade/bo1');
      fireEvent.click(await screen.findByRole('tab', { name: 'Loadouts' }));
      expect(await screen.findByText(/Could not load your classes right now/i)).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
      const tries = asked.mock.calls.length;
      expect(tries).toBeGreaterThan(1);
      expect(screen.getByText(/Could not load your classes right now/i)).toBeTruthy();
      down = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(11000); });
      expect(screen.queryByText(/Could not load your classes right now/i)).toBeNull();
      const done = asked.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(120000); });
      expect(asked.mock.calls.length).toBe(done);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the last choice of each mode, and only opens a mode when its line is pressed', async () => {
    signIn('u-host');
    vi.stubGlobal('fetch', vi.fn(async (url) => ({ ok: true, json: async () => (url.endsWith('/arcade/bo1/meta') ? META : { rooms: [] }) })));
    renderAt('/arcade/bo1');
    const line = (name) => screen.getByRole('tab', { name });
    const map = (name) => screen.getByRole('radio', { name });
    await screen.findByRole('button', { name: 'Play Zombies' });
    await waitFor(() => expect(line('Multiplayer')).not.toHaveAttribute('data-disabled'));
    fireEvent.click(map('Dead Ops Arcade'));
    line('Zombies').focus();
    fireEvent.keyDown(line('Zombies'), { key: 'ArrowDown' });
    expect(screen.getByRole('button', { name: 'Play Zombies' })).toBeTruthy();
    fireEvent.click(line('Multiplayer'));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Bots' }), { target: { value: '4' } });
    fireEvent.click(line('Zombies'));
    expect(map('Dead Ops Arcade').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(line('Multiplayer'));
    expect((await screen.findByRole('combobox', { name: 'Bots' })).value).toBe('4');
  });

  it('shows Multiplayer when the server leaves out the bot settings', async () => {
    signIn('u-host');
    const { max_bots: _bots, bot_difficulties: _levels, ...older } = META;
    vi.stubGlobal('fetch', vi.fn(async (url) => ({ ok: true, json: async () => (url.endsWith('/arcade/bo1/meta') ? older : { rooms: [] }) })));
    renderAt('/arcade/bo1');
    fireEvent.click(await screen.findByRole('tab', { name: 'Multiplayer' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play Multiplayer' }).disabled).toBe(false));
    expect(screen.getByText('Bot difficulty')).toBeTruthy();
  });

  it('disables Play and explains when no maps are available for the chosen mode', async () => {
    signIn('u-host');
    const mpOnlyMeta = { ...META, maps: META.maps.filter((m) => m.mode === 'mp') };
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => mpOnlyMeta };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: true, libraries: [{ label: 'bo1-360' }] }) };
      return { ok: true, json: async () => ({ rooms: [] }) };
    }));
    renderAt('/arcade/bo1');
    fireEvent.click(await screen.findByRole('tab', { name: 'Zombies' }));
    expect(await screen.findByText(/No Zombies maps are available right now/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Play Zombies' }).disabled).toBe(true);
  });

  it('warns in the lobby only when WebGPU is unavailable', async () => {
    signIn('u-host');
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      return { ok: true, json: async () => ({ rooms: [] }) };
    }));
    const prevGpu = Object.getOwnPropertyDescriptor(navigator, 'gpu');
    try {
      Object.defineProperty(navigator, 'gpu', { configurable: true, value: undefined });
      renderAt('/arcade/bo1');
      expect(await screen.findByText(/WebGPU is unavailable/i)).toBeTruthy();
      cleanup();
      Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} });
      renderAt('/arcade/bo1');
      await screen.findByRole('radio', { name: 'Kino der Toten' });
      expect(screen.queryByText(/WebGPU is unavailable/i)).toBeNull();
    } finally {
      if (prevGpu) Object.defineProperty(navigator, 'gpu', prevGpu);
      else delete navigator.gpu;
    }
  });

  it('hides Copy invite link in an unjoinable solo room and survives a missing host entry', async () => {
    signIn('u-guest');
    const room = makeRoom({ is_host: false, status: 'in_progress', alone: true, members: [] });
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/rooms')) return { ok: true, json: async () => ({ rooms: [] }) };
      return { ok: true, json: async () => room };
    }));
    renderAt('/arcade/bo1/zm-a1b2c3');
    expect(await screen.findByText(/The host is playing a solo game/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy invite link' })).toBeNull();
  });

  it('focuses the Room code field when Join by code is pressed with no code', async () => {
    signIn('u-host');
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      return { ok: true, json: async () => ({ rooms: [] }) };
    }));
    renderAt('/arcade/bo1');
    await screen.findByRole('radio', { name: 'Kino der Toten' });
    const join = screen.getByRole('button', { name: 'Join by code' });
    await waitFor(() => expect(join).toBeEnabled());
    fireEvent.click(join);
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Room code' }));
  });

  describe('when the connection is shaky', () => {
    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });

    const json = (body) => ({ ok: true, json: async () => body });
    const refuse = (status, detail) => ({ ok: false, status, json: async () => ({ detail }) });
    const answer = (route) => vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      const path = new URL(url).pathname.replace('/arcade/', '');
      const reply = await route(path, init.method || 'GET');
      if (reply) return reply;
      if (path === 'bo1/meta') return json(META);
      if (path === 'bo1/rooms') return json({ rooms: [] });
      return json({});
    }));
    const pass = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));

    it('lets a friend on an invite link play after one failed request', async () => {
      signIn('u-guest');
      let failed = 0;
      answer((path) => {
        if (path === 'bo1/meta' && !failed) { failed += 1; throw new TypeError('Failed to fetch'); }
        return path === 'bo1/rooms/zm-a1b2c3' ? json(makeRoom({ is_host: false })) : null;
      });
      renderAt('/arcade/bo1/zm-a1b2c3');
      const play = await screen.findByRole('button', { name: 'Play Zombies' });
      expect(play.disabled).toBe(true);
      await pass(4500);
      expect(play.disabled).toBe(false);
    });

    it('keeps the reason a click failed on screen while the room updates', async () => {
      signIn('u-host');
      answer((path, method) => {
        if (path !== 'bo1/rooms/zm-a1b2c3') return null;
        return method === 'PATCH' ? refuse(409, 'Cannot reduce room limit to 2 with 3 players present.') : json(makeRoom());
      });
      renderAt('/arcade/bo1/zm-a1b2c3');
      const size = await screen.findByRole('combobox', { name: 'Room size' });
      await waitFor(() => expect(size.disabled).toBe(false));
      fireEvent.change(size, { target: { value: '2' } });
      expect((await screen.findByRole('alert')).textContent).toMatch(/Cannot reduce/);
      await pass(6500);
      expect(screen.getByRole('alert').textContent).toMatch(/Cannot reduce/);
    });

    it('drops the connection warning once the lobby answers again', async () => {
      signIn('u-host');
      let down = true;
      answer(() => { if (down) throw new TypeError('Failed to fetch'); return null; });
      renderAt('/arcade/bo1');
      expect((await screen.findByRole('alert')).textContent).toMatch(/Could not reach/);
      down = false;
      await pass(4500);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps the room and the open tab when the player comes back from another browser tab', async () => {
      signIn('u-host');
      answer((path) => (path === 'bo1/rooms/zm-a1b2c3' ? json(makeRoom()) : null));
      renderAt('/arcade/bo1/zm-a1b2c3');
      fireEvent.click(await screen.findByRole('tab', { name: 'Loadouts' }));
      const [event] = mockOnAuthStateChange.mock.calls.at(-1);
      act(() => event('SIGNED_IN', { access_token: 'newer', user: { id: 'u-host', is_anonymous: false } }));
      expect(screen.queryByText(/Joining room/)).toBeNull();
      expect(screen.getByRole('tab', { name: 'Loadouts' }).getAttribute('aria-selected')).toBe('true');
    });

    it('does not walk back into a room the player just left', async () => {
      signIn('u-guest');
      const seen = [];
      let slow = null;
      answer((path, method) => {
        if (!path.startsWith('bo1/rooms/')) return null;
        seen.push(`${method} ${path.split('/').at(-1)}`);
        if (method === 'POST') return json({});
        const reply = json(makeRoom({ is_host: false }));
        return seen.length > 1 ? new Promise((done) => { slow = () => { seen.push('answered'); done(reply); }; }) : reply;
      });
      renderAt('/arcade/bo1/zm-a1b2c3');
      const leave = await screen.findByRole('button', { name: /Leave/ });
      await waitFor(() => expect(leave.disabled).toBe(false));
      await pass(2100);
      fireEvent.click(leave);
      await pass(3000);
      slow();
      await pass(3000);
      expect(seen).toEqual(['GET zm-a1b2c3', 'GET zm-a1b2c3', 'answered', 'POST leave']);
    });
  });
});

describe('Black Ops custom rules', () => {
  it('passes Zombies custom rules only for Classic Zombies host launches and hides them on Dead Ops Arcade', () => {
    const hostUrl = new URL(buildBo1LaunchUrl('https://bo1.cozycommons.dev/', {
      roomCode: 'zm-1', wsUrl: 'wss://r.example.test', mode: 'zm', isHost: true,
      settings: { mode: 'zm', map: 'zombie_theater', gametype: 'zclassic' },
      rules: ['round5', 'freeDoors'],
    }));
    expect(hostUrl.searchParams.get('rules')).toBe('round5,freeDoors');

    const guestUrl = new URL(buildBo1LaunchUrl('https://bo1.cozycommons.dev/', {
      roomCode: 'zm-1', wsUrl: 'wss://r.example.test', mode: 'zm', isHost: false,
      settings: { mode: 'zm', map: 'zombie_theater', gametype: 'zclassic' },
      rules: ['round5'],
    }));
    expect(guestUrl.searchParams.get('rules')).toBeNull();

    const doaUrl = new URL(buildBo1LaunchUrl('https://bo1.cozycommons.dev/', {
      roomCode: 'zm-1', wsUrl: 'wss://r.example.test', mode: 'zm', isHost: true,
      settings: { mode: 'zm', map: 'zombietron', gametype: 'zdoa' },
      rules: ['round5'],
    }));
    expect(doaUrl.searchParams.get('rules')).toBeNull();
  });
});

describe('Black Ops files in a room', () => {
  const settings = { mode: 'mp', mode_label: 'Multiplayer', map: 'mp_nuked', map_label: 'Nuketown', gametype: 'tdm', gametype_label: 'Team Deathmatch', max_players: 18, bots: 9 };
  const member = (over) => ({ ready: false, is_host: false, connected: false, files: null, ip: null, ...over });
  const roomFor = (isHost, files, over = {}) => makeRoom({
    code: 'mp-1a2b3c', mode: 'mp', is_host: isHost, settings: { ...settings, ...over },
    fridge: { token: 'bf.x', game_url: '/arcade/bo1/fridge/game/' },
    members: [member({ user_id: 'u-host', name: 'Mason', is_host: true }), member({ user_id: 'u-guest', name: 'Woods', files })],
  });
  const serve = (room, meta = { ...META, client_url: '/arcade/bo1/web/', client_urls: { mp: '/arcade/bo1/web/' } }) => {
    const fetchMock = vi.fn(async (url) => ({
      ok: true,
      json: async () => {
        if (url.endsWith('/bo1/meta')) return meta;
        if (url.endsWith('/fridge/status')) return { ready: true, libraries: [{ label: 'bo1-360' }] };
        if (url.endsWith('/bo1/rooms')) return { rooms: [] };
        return structuredClone(room);
      },
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  async function findFilesFrame() {
    const iframe = await screen.findByTitle('Black Ops files');
    const sender = iframe.contentWindow;
    const tell = (data, origin = 'https://api.example.test', source = sender) =>
      fireEvent(window, new MessageEvent('message', { origin, source, data }));
    return { iframe, tell };
  }
  const webGpu = (value) => Object.defineProperty(navigator, 'gpu', { configurable: true, value });
  const chromium = (brands) => Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: brands });

  beforeEach(() => {
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    localStorage.clear();
    localStorage.setItem('cozy-bo1-early-files', '1');
    chromium({ brands: [] });
    webGpu({});
  });
  afterEach(() => { cleanup(); delete navigator.userAgentData; delete navigator.connection; delete navigator.gpu; });

  it('gets the map in the background, and tells the room how far it is', async () => {
    signIn('u-guest');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const fetchMock = serve(roomFor(false, null));
    renderAt('/arcade/bo1/mp-1a2b3c');
    const { iframe, tell } = await findFilesFrame();
    expect(iframe.getAttribute('src')).toBe('https://api.example.test/arcade/bo1/web/keep');
    expect(iframe.hidden).toBe(true);
    const sent = vi.spyOn(iframe.contentWindow, 'postMessage');
    tell({ type: 'bo1-keep-open' });
    expect(sent).toHaveBeenCalledWith({ type: 'bo1-keep', token: 'bf.x', mode: 'mp', map: 'mp_nuked' }, 'https://api.example.test');
    tell({ type: 'bo1-kept', map: 'mp_nuked', percent: 64 }, 'https://evil.example.test');
    tell({ type: 'bo1-kept', map: 'mp_nuked', percent: 64 }, 'https://api.example.test', window);
    tell({ type: 'bo1-kept', map: 'mp_villa', percent: 64 });
    expect(screen.queryByText(/64%/)).toBeNull();
    tell({ type: 'bo1-kept', map: 'mp_nuked', percent: 64 });
    expect(await screen.findByText(/Getting Nuketown ready on this computer: 64%/)).toBeTruthy();
    const told = () => fetchMock.mock.calls.some(([url, o]) => url.endsWith('/rooms/mp-1a2b3c/files') && o.body === JSON.stringify({ map: 'mp_nuked', percent: 64 }));
    await skipUntil(told);
    expect(told()).toBe(true);
    tell({ type: 'bo1-kept', map: 'mp_nuked', percent: 100 });
    expect(await screen.findByText('Nuketown is ready on this computer.')).toBeTruthy();
  });

  it('downloads nothing until the player asks, then remembers it', async () => {
    localStorage.clear();
    signIn('u-guest');
    serve(roomFor(false, null));
    renderAt('/arcade/bo1/mp-1a2b3c');
    const get = await screen.findByRole('button', { name: 'Get maps ready while I wait' });
    expect(screen.getByText('300 to 600 MB for each map. Play loads much faster after it.')).toBeTruthy();
    expect(screen.queryByTitle('Black Ops files')).toBeNull();
    fireEvent.click(get);
    await screen.findByTitle('Black Ops files');
    expect(localStorage.getItem('cozy-bo1-early-files')).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Stop getting maps ready' }));
    await waitFor(() => expect(screen.queryByTitle('Black Ops files')).toBeNull());
    expect(localStorage.getItem('cozy-bo1-early-files')).toBeNull();
  });

  it('takes the number back from the room when the player stops', async () => {
    signIn('u-guest');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const fetchMock = serve(roomFor(false, 45));
    renderAt('/arcade/bo1/mp-1a2b3c');
    fireEvent.click(await screen.findByRole('button', { name: 'Stop getting maps ready' }));
    const told = () => fetchMock.mock.calls.some(([url, o]) => url.endsWith('/rooms/mp-1a2b3c/files') && o.body === JSON.stringify({ map: 'mp_nuked', percent: null }));
    await skipUntil(told);
    expect(told()).toBe(true);
  });

  it('does not call a map ready from an earlier download after a stop and a new start', async () => {
    signIn('u-guest');
    serve(roomFor(false, null));
    renderAt('/arcade/bo1/mp-1a2b3c');
    const first = await findFilesFrame();
    first.tell({ type: 'bo1-kept', map: 'mp_nuked', percent: 100 });
    expect(await screen.findByText('Nuketown is ready on this computer.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop getting maps ready' }));
    await waitFor(() => expect(first.iframe).not.toBeInTheDocument());
    fireEvent.click(await screen.findByRole('button', { name: 'Get maps ready while I wait' }));
    const second = await findFilesFrame();
    expect(screen.queryByText('Nuketown is ready on this computer.')).toBeNull();
    second.tell({ type: 'bo1-kept', map: 'mp_nuked', percent: 100 });
    expect(await screen.findByText('Nuketown is ready on this computer.')).toBeTruthy();
  });

  it('says so when this browser has no room for the map', async () => {
    signIn('u-guest');
    serve(roomFor(false, null));
    renderAt('/arcade/bo1/mp-1a2b3c');
    const { tell } = await findFilesFrame();
    tell({ type: 'bo1-kept', map: 'mp_nuked', percent: null, full: true });
    expect(await screen.findByText('This browser has no room to get Nuketown ready. You can still press Play.')).toBeTruthy();
  });

  it('shows the host who is still getting the map, and never blocks Play', async () => {
    signIn('u-host');
    serve(roomFor(true, 64));
    renderAt('/arcade/bo1/mp-1a2b3c');
    expect(await screen.findByText('Getting map 64%')).toBeTruthy();
    expect(screen.getByText('Woods is still getting the map (64%). You can start now, and they join when it has loaded.')).toBeTruthy();
    await onceEnabled('Play Multiplayer');
  });

  it('shows the host when a friend has the map', async () => {
    signIn('u-host');
    serve(roomFor(true, 100));
    renderAt('/arcade/bo1/mp-1a2b3c');
    expect(await screen.findByText('Map ready')).toBeTruthy();
    expect(screen.queryByText(/still getting the map/)).toBeNull();
  });

  it('promises only the main files for a map without its own list', async () => {
    signIn('u-guest');
    serve(roomFor(false, 100, { map: 'mp_later', map_label: 'Later' }));
    renderAt('/arcade/bo1/mp-1a2b3c');
    expect((await screen.findByText('Main files ready')).className).not.toContain('ready');
    const { tell } = await findFilesFrame();
    tell({ type: 'bo1-kept', map: 'mp_later', percent: 100 });
    expect(await screen.findByText('The main files for Later are on this computer. The rest loads when you play.')).toBeTruthy();
    expect(screen.queryByText(/Map ready|is ready on this computer/)).toBeNull();
  });

  it('tries again more and more slowly, and not at all when the browser is full', async () => {
    signIn('u-guest');
    serve(roomFor(false, null));
    renderAt('/arcade/bo1/mp-1a2b3c');
    const { iframe, tell } = await findFilesFrame();
    const sent = vi.spyOn(iframe.contentWindow, 'postMessage');
    vi.useFakeTimers();
    try {
      for (const wait of [5000, 30000, 120000, 120000]) {
        const before = sent.mock.calls.length;
        tell({ type: 'bo1-kept', map: 'mp_nuked', percent: 12 });
        tell({ type: 'bo1-kept', map: 'mp_nuked', percent: null });
        vi.advanceTimersByTime(wait - 1);
        expect(sent.mock.calls.length).toBe(before);
        vi.advanceTimersByTime(1);
        expect(sent.mock.calls.length).toBe(before + 1);
      }
      const before = sent.mock.calls.length;
      tell({ type: 'bo1-kept', map: 'mp_nuked', percent: null, full: true });
      vi.advanceTimersByTime(600000);
      expect(sent.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a phone', () => chromium({ mobile: true })],
    ['a browser that cannot run the game', () => webGpu(undefined)],
    ['mobile data', () => { navigator.connection = { type: 'cellular' }; }],
    ['data saving', () => { navigator.connection = { saveData: true }; }],
    ['a browser that keeps a separate store', () => { delete navigator.userAgentData; }, undefined],
    ['a game page somewhere else', () => {}, META],
  ])('downloads nothing for %s', async (_, prepare, meta) => {
    prepare();
    signIn('u-guest');
    serve(roomFor(false, null), meta);
    renderAt('/arcade/bo1/mp-1a2b3c');
    expect(await screen.findByText('Woods')).toBeTruthy();
    await screen.findByText(/ready in your Cozy Fridge/i);
    await onceEnabled('Play Multiplayer');
    expect(screen.queryByTitle('Black Ops files')).toBeNull();
    expect(screen.queryByRole('button', { name: /maps ready/ })).toBeNull();
  });

  it('offers 1P-4P local split-screen in solo and rooms, hints connected gamepads, and forwards local_players & splitscreen=1', async () => {
    const built = buildBo1LaunchUrl('https://bo1.cozycommons.dev/zm/', {
      roomCode: 'zm-split1',
      wsUrl: 'wss://x',
      mode: 'zm',
      settings: { map: 'zombie_theater', gametype: 'zclassic' },
      isHost: true,
      players: 2,
      localPlayers: 2,
    });
    const builtParams = new URL(built).searchParams;
    expect([builtParams.get('local_players'), builtParams.get('splitscreen')]).toEqual(['2', '1']);

    const built1p = buildBo1LaunchUrl('https://bo1.cozycommons.dev/zm/', {
      roomCode: 'zm-solo1',
      wsUrl: 'wss://x',
      mode: 'zm',
      settings: { map: 'zombie_theater', gametype: 'zclassic' },
      isHost: true,
      players: 1,
      localPlayers: 1,
    });
    expect(new URL(built1p).searchParams.get('local_players')).toBeNull();
    expect(new URL(built1p).searchParams.get('splitscreen')).toBeNull();

    const origGetGamepads = navigator.getGamepads;
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => [
        { index: 0, id: 'Xbox Controller', connected: true, buttons: [], axes: [] },
        { index: 1, id: 'DualSense Controller', connected: true, buttons: [], axes: [] },
      ],
    });
    try {
      signIn('u-host');
      const posted = [];
      const splitRoom = makeRoom({
        code: 'zm-split1',
        total_human_players: 2,
        members: [{ user_id: 'u-host', name: 'Mason', ready: true, is_host: true, local_players: 2, connected: false }],
      });
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        if (opts.method === 'POST' && opts.body) posted.push({ url, body: JSON.parse(opts.body) });
        if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
        if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: true, libraries: [{ label: 'bo1-360' }] }) };
        if (url.endsWith('/arcade/bo1/rooms') && opts.method !== 'POST') return { ok: true, json: async () => ({ rooms: [] }) };
        return { ok: true, json: async () => splitRoom };
      }));
      const navigateTo = renderAt('/arcade/bo1');
      const picker = await screen.findByLabelText(/Local players/i);
      expect(screen.getByText(/2 controllers/i)).toBeTruthy();
      fireEvent.change(picker, { target: { value: '2' } });
      fireEvent.click(await onceEnabled('Play Zombies'));
      await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
      const roomCreate = posted.find(({ url }) => url.endsWith('/arcade/bo1/rooms'));
      expect(roomCreate.body.local_players).toBe(2);
      const launched = new URL(navigateTo.mock.calls[0][0]);
      expect(launched.searchParams.get('local_players')).toBe('2');
      expect(launched.searchParams.get('splitscreen')).toBe('1');
      expect(launched.searchParams.get('players')).toBe('2');
    } finally {
      Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: origGetGamepads });
    }
  });

  it('syncs local_players via /ready for room guests and hosts in BO1 rooms', async () => {
    signIn('u-guest');
    const readyBodies = [];
    const baseRoom = makeRoom({
      is_host: false,
      total_human_players: 2,
      members: [
        { user_id: 'u-host', name: 'Mason', ready: true, is_host: true, local_players: 1, connected: false },
        { user_id: 'u-guest', name: 'Woods', ready: false, is_host: false, local_players: 1, connected: false },
      ],
    });
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: true, libraries: [{ label: 'bo1-360' }] }) };
      if (url.endsWith('/arcade/bo1/rooms/zm-a1b2c3/ready') && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        readyBodies.push(body);
        return {
          ok: true,
          json: async () => ({
            ...baseRoom,
            total_human_players: 1 + body.local_players,
            members: [
              baseRoom.members[0],
              { ...baseRoom.members[1], local_players: body.local_players },
            ],
          }),
        };
      }
      return { ok: true, json: async () => baseRoom };
    }));
    renderAt('/arcade/bo1/zm-a1b2c3');
    const picker = await screen.findByLabelText(/Local players/i);
    fireEvent.change(picker, { target: { value: '2' } });
    await waitFor(() => expect(readyBodies).toContainEqual({ local_players: 2 }));
    expect(await screen.findByText('2 on one screen')).toBeTruthy();
  });

  it('enables early map file prefetch for solo Multiplayer without opening a room first', async () => {
    localStorage.clear();
    signIn('u-host');
    const minted = [];
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      const reply = (body) => ({ ok: true, json: async () => body });
      if (url.endsWith('/bo1/meta')) return reply({ ...META, client_url: '/arcade/bo1/web/', client_urls: { zm: '/arcade/bo1/web/', mp: '/arcade/bo1/web/' } });
      if (url.endsWith('/fridge/status')) return reply({ ready: true, libraries: [{ label: 'bo1-360' }] });
      if (url.endsWith('/bo1/fridge/token') && opts.method === 'POST') {
        minted.push(url);
        return reply({ token: 'bo1f.solo.sig', expires_at: 1999999999 });
      }
      if (url.endsWith('/bo1/rooms')) return reply({ rooms: [] });
      return reply({});
    }));
    renderAt('/arcade/bo1');
    fireEvent.click(await screen.findByRole('tab', { name: 'Multiplayer' }));
    const getBtn = await screen.findByRole('button', { name: 'Get maps ready while I wait' });
    expect(minted).toHaveLength(0);
    fireEvent.click(getBtn);
    const { iframe, tell } = await findFilesFrame();
    expect(minted).toHaveLength(1);
    const sent = vi.spyOn(iframe.contentWindow, 'postMessage');
    tell({ type: 'bo1-keep-open' });
    expect(sent).toHaveBeenCalledWith({ type: 'bo1-keep', token: 'bo1f.solo.sig', mode: 'mp', map: 'mp_nuked' }, 'https://api.example.test');
    tell({ type: 'bo1-kept', map: 'mp_nuked', percent: 100 });
    expect(await screen.findByText('Nuketown is ready on this computer.')).toBeTruthy();
  });
});
