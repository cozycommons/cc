import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

const META = {
  game: 'bo1',
  subnet: '10.36.0.0/24',
  frame_header_bytes: 12,
  max_datagram_bytes: 4096,
  max_rooms: 16,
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
    expect(none.searchParams.get('bots')).toBe('9');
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

  it('shows the big cover only once it knows the player is signed out', async () => {
    let answer;
    mockGetSession.mockReturnValue(new Promise((done) => { answer = done; }));
    renderAt('/arcade/bo1');
    const header = screen.getByRole('heading', { name: 'Black Ops' }).closest('header');
    expect(header.className).toContain('cod-hero-small');
    answer({ data: { session: null } });
    await waitFor(() => expect(header.className).not.toContain('cod-hero-small'));
  });

  it('starts on Multiplayer, switches to Zombies and back, and one Play opens the match', async () => {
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
    expect((await screen.findByRole('radio', { name: 'Nuketown' })).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'Zombies' }));
    expect(await screen.findByRole('button', { name: 'Play Zombies' })).toBeTruthy();
    expect(screen.getByText(/Goes straight into your map/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Kino der Toten' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('combobox', { name: 'Bots' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Multiplayer' }));
    expect((await screen.findByRole('combobox', { name: 'Bots' })).value).toBe('9');
    fireEvent.change(screen.getByRole('combobox', { name: 'Bots' }), { target: { value: '6' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Bot difficulty' }), { target: { value: 'hard' } });

    fireEvent.click(screen.getByRole('button', { name: 'Play Multiplayer' }));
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

  it('offers no match without bots, and plays an older room or choice of none with the usual number', async () => {
    signIn('u-host');
    const room = makeRoom();
    room.settings = { ...room.settings, mode: 'mp', mode_label: 'Multiplayer', map: 'mp_nuked', gametype: 'tdm', bots: 0, bot_difficulty: 'hard' };
    stubRooms(() => ({ ok: true, json: async () => room }));
    const navigateTo = renderAt('/arcade/bo1/mp-a1b2c3');
    const bots = await screen.findByRole('combobox', { name: 'Bots' });
    expect(bots.value).toBe('9');
    expect([bots.options[0].textContent, bots.options.length]).toEqual(['1 bot', 17]);
    expect(screen.getByText('+ 9 bots')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Bot difficulty' }).value).toBe('hard');
    fireEvent.click(screen.getByRole('button', { name: 'Play Multiplayer' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('bots')).toBe('9');

    cleanup();
    localStorage.setItem('arcade.bo1.match', JSON.stringify({ mode: 'mp', map: 'mp_nuked', gametype: 'dm', bots: 0 }));
    renderAt('/arcade/bo1');
    expect((await screen.findByRole('combobox', { name: 'Bots' })).value).toBe('9');
  });

  it('renders active players with System Link IPs and launches the BO1 browser client with room, ws, mode, and autostart=1', async () => {
    signIn('u-host');
    const room = makeRoom();
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/bo1/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/bo1/fridge/status')) return { ok: true, json: async () => ({ ready: false, reason: 'no_bo1_library' }) };
      if (url.endsWith('/arcade/bo1/rooms')) return { ok: true, json: async () => ({ rooms: [room] }) };
      return { ok: true, json: async () => room };
    }));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');

    expect(await screen.findByText('Mason')).toBeTruthy();
    expect(screen.getByText('Woods')).toBeTruthy();
    expect(screen.getByText('10.36.0.1')).toBeTruthy();
    expect(screen.getByText('10.36.0.2')).toBeTruthy();
    expect(await screen.findByText(/not in your Cozy Fridge yet/i)).toBeTruthy();
    expect(screen.getByText(/starts when all 2 of you are in/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Play Zombies' }));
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
    fireEvent.click(await screen.findByRole('radio', { name: 'Zombies' }));
    expect(await screen.findByRole('radio', { name: /Kino der Toten\s*Best round 24/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Dead Ops Arcade' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Play Zombies' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1), { timeout: 3000 });
    const launched = new URL(navigateTo.mock.calls[0][0]);
    expect(new URLSearchParams(launched.hash.slice(1)).get('profile_token')).toBe('wp.zombies');
    expect([launched.searchParams.get('players'), launched.searchParams.get('friends')]).toEqual(['1', null]);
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

    fireEvent.click(screen.getByRole('button', { name: 'Play Zombies' }));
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
    renderAt('/arcade/bo1/zm-a1b2c3');
    await waitFor(() => expect(warmed).toEqual([{ mode: room.settings.mode, map: room.settings.map }]), { timeout: 3000 });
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

    fireEvent.click(screen.getByRole('button', { name: 'Play Zombies' }));
    expect((await screen.findByRole('button', { name: 'Opening Black Ops…' })).disabled).toBe(true);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1), { timeout: 3000 });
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
    fireEvent.click(await screen.findByRole('button', { name: 'Open the game’s editor' }));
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
    ticket = 'fresh';
    fireEvent.click(screen.getByRole('button', { name: 'Play Zombies' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('ws')).toContain('ticket=fresh');
  });

  it('leaves no timer running when the page closes after Play', async () => {
    signIn('u-host');
    stubRooms(() => ({ ok: true, json: async () => makeRoom() }));
    const navigateTo = renderAt('/arcade/bo1/zm-a1b2c3');
    await screen.findByText('Mason');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Play Zombies' }));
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
    open = false;
    fireEvent.click(screen.getByRole('button', { name: 'Play Zombies' }));
    expect(await screen.findByText('This room closed')).toBeTruthy();
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open a new room' }));
    expect(await screen.findByText('Mason')).toBeTruthy();
    expect(posts).toEqual([{ mode: 'zm', map: 'zombietron', gametype: 'zdoa', max_players: 2 }]);
  });

  it('asks for the match list again when the first try on an invite link fails', async () => {
    signIn('u-host');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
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
    healthy = false;
    fireEvent.click(screen.getByRole('button', { name: 'Play Zombies' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Request failed.');
    expect(screen.getByText('Mason')).toBeTruthy();
    expect(navigateTo).not.toHaveBeenCalled();
  });
});
