import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = { user: { id: 'u-host' }, access_token: 'jwt' };
const supabase = { auth: { getSession: async () => ({ data: { session } }) } };
vi.mock('../contexts/SupabaseContext', () => ({ useSupabase: () => ({ supabase }) }));
vi.mock('./useArcadeSession.js', () => ({ useArcadeSession: () => session }));
vi.mock('../api', () => ({ getUrl: () => 'https://api.example.test' }));

import Mw2Lobby, { MW2_MAPS, buildMw2LaunchUrl } from './Mw2Lobby.jsx';

const META = {
  game: 'mw2',
  maps: MW2_MAPS,
  gametypes: [
    { id: 'war', label: 'Team Deathmatch' },
    { id: 'dm', label: 'Free-for-All' },
    { id: 'dom', label: 'Domination' },
    { id: 'sd', label: 'Search & Destroy' },
  ],
  bot_difficulties: [
    { id: 'recruit', label: 'Recruit' },
    { id: 'regular', label: 'Regular' },
    { id: 'hardened', label: 'Hardened' },
    { id: 'veteran', label: 'Veteran' },
  ],
  max_bots: 10,
  max_players: 18,
  default_map: 'mp_rust',
  client_url: '/arcade/mw2/web/',
};

function makeRoom(isHost = true, overrides = {}) {
  return {
    code: 'mw2-a1b2c3',
    game: 'mw2',
    status: 'waiting',
    is_host: isHost,
    host_user_id: isHost ? 'u-host' : 'u-other',
    max_players: 18,
    member_count: 2,
    total_human_players: 2,
    peer_count: 0,
    subnet: '10.36.0.0/24',
    settings: {
      map: 'mp_rust',
      map_label: 'Rust',
      gametype: 'war',
      gametype_label: 'Team Deathmatch',
      max_players: 18,
      bots: 6,
      bot_difficulty: 'regular',
      bot_difficulty_label: 'Regular',
    },
    members: [
      { user_id: isHost ? 'u-host' : 'u-other', name: 'Ghost', is_host: true, ready: true, local_players: 1, connected: false },
      { user_id: isHost ? 'u-other' : 'u-host', name: 'Soap', is_host: false, ready: false, local_players: 1, connected: false },
    ],
    relay: {
      url: 'wss://play.example.test/arcade/mw2/relay/mw2-a1b2c3?ticket=mw2t.ticket.sig',
      base_url: 'wss://play.example.test/arcade/mw2/relay/mw2-a1b2c3',
      ticket: 'mw2t.ticket.sig',
      expires_at: 1999999999,
      subnet: '10.36.0.0/24',
      max_players: 18,
    },
    fridge: {
      token: 'mw2f.token.sig',
      expires_at: 1999999999,
      game_url: 'https://api.example.test/arcade/mw2/fridge/game/',
      update_url: 'https://api.example.test/arcade/mw2/fridge/update/',
    },
    ...overrides,
  };
}

let calls;
let fridgeStatus;
let rooms;

function serve(room = null) {
  calls = [];
  rooms = [];
  fridgeStatus = { ready: true, library_id: 'lib-1', library_label: 'mw2-360', libraries: [{ id: 'lib-1', label: 'mw2-360' }] };
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    const path = url.replace('https://api.example.test/arcade/', '');
    calls.push([method, path, body && JSON.parse(body)]);
    if (path === 'mw2/meta') return Response.json(META);
    if (path === 'mw2/fridge/status') return Response.json(fridgeStatus);
    if (path === 'mw2/fridge/warm') return Response.json({ library_label: 'mw2-360', queued_members: 5, states: {} });
    if (path === 'mw2/rooms' && method === 'GET') return Response.json({ rooms });
    if (path === 'mw2/rooms' && method === 'POST') return Response.json(room || makeRoom(true));
    if (path.startsWith('mw2/rooms/')) {
      return room
        ? Response.json(room)
        : Response.json({ detail: 'Modern Warfare 2 room not found or closed.' }, { status: 404 });
    }
    return Response.json({});
  }));
}

function open(path = '/arcade/mw2') {
  const navigateTo = vi.fn();
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/arcade/mw2/:code?" element={<Mw2Lobby navigateTo={navigateTo} />} />
      </Routes>
    </MemoryRouter>,
  );
  return navigateTo;
}

describe('Mw2Lobby', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('builds a safe /arcade/mw2/web/ launch URL with query params and fragment-only Fridge token', () => {
    const built = buildMw2LaunchUrl('/arcade/mw2/web/', {
      roomCode: 'mw2-abc123',
      wsUrl: 'wss://play.example.test/arcade/mw2/relay/mw2-abc123?ticket=mw2t.abc.sig',
      settings: { map: 'mp_terminal', gametype: 'dom', bots: 8, bot_difficulty: 'hardened' },
      isHost: true,
      players: 2,
      localPlayers: 2,
      name: 'Ghost',
      fridge: {
        token: 'mw2f.secret.sig',
        game_url: 'https://api.example.test/arcade/mw2/fridge/game/',
        update_url: 'https://api.example.test/arcade/mw2/fridge/update/',
      },
      apiOrigin: 'https://api.example.test',
    });
    const parsed = new URL(built);
    expect(parsed.origin + parsed.pathname).toBe('https://api.example.test/arcade/mw2/web/');
    expect(parsed.searchParams.get('room')).toBe('mw2-abc123');
    expect(parsed.searchParams.get('net_cozy_relay_url')).toContain('/arcade/mw2/relay/mw2-abc123');
    expect(parsed.searchParams.get('autostart')).toBe('1');
    expect(parsed.searchParams.get('match')).toBe('host');
    expect(parsed.searchParams.get('map')).toBe('mp_terminal');
    expect(parsed.searchParams.get('gametype')).toBe('dom');
    expect(parsed.searchParams.get('bots')).toBe('8');
    expect(parsed.searchParams.get('bot_difficulty')).toBe('hardened');
    expect(parsed.searchParams.get('local_players')).toBe('2');
    expect(parsed.searchParams.get('splitscreen')).toBe('1');
    expect(parsed.search).not.toContain('mw2f.secret.sig');
    const hash = new URLSearchParams(parsed.hash.slice(1));
    expect(hash.get('fridge_token')).toBe('mw2f.secret.sig');
    expect(hash.get('web_game_url')).toBe('https://api.example.test/arcade/mw2/fridge/game/');
    expect(hash.get('web_update_url')).toBe('https://api.example.test/arcade/mw2/fridge/update/');
    expect(hash.get('name')).toBe('Ghost');
    expect(buildMw2LaunchUrl('javascript:alert(1)', { roomCode: 'mw2-1', wsUrl: 'wss://x' })).toBeNull();
  });

  it('shows the map spotlight, clean readiness status, mode cards, and all 16 map cards with quick filters', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');

    const spotlight = await screen.findByRole('region', { name: 'Selected match' });
    expect(within(spotlight).getByRole('heading', { name: 'Rust' })).toBeInTheDocument();
    expect(within(spotlight).getByText('Tiny desert oil yard built for nonstop 1v1s and quickscopes.')).toBeInTheDocument();
    expect(within(spotlight).getByText('Team Deathmatch · 6 Regular bots · 1 player')).toBeInTheDocument();
    expect(await within(spotlight).findByText('Ready to play')).toBeInTheDocument();
    expect(screen.queryByText(/Xbox 360 TU6 WebGPU port/i)).toBeNull();
    expect(screen.queryByText(/mw2-360/)).toBeNull();
    expect(screen.queryByText(/stand-in engine/i)).toBeNull();

    // All 4 visual mode cards with plain-English descriptions.
    const modeGroup = screen.getByRole('radiogroup', { name: 'Game mode' });
    expect(within(modeGroup).getAllByRole('radio')).toHaveLength(4);
    expect(within(modeGroup).getByRole('radio', { name: /Team Deathmatch/i })).toBeChecked();
    expect(within(modeGroup).getByText('Capture and hold A, B, and C flags.')).toBeInTheDocument();

    // All 16 map cards render under All (16) and filter cleanly.
    const mapGroup = screen.getByRole('radiogroup', { name: 'Map' });
    const allCards = within(mapGroup).getAllByRole('radio');
    expect(allCards).toHaveLength(16);
    expect(within(mapGroup).getByRole('radio', { name: /Rust/i })).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Fan Favorites' }));
    expect(within(mapGroup).getAllByRole('radio')).toHaveLength(6);

    fireEvent.click(screen.getByRole('button', { name: 'Small' }));
    expect(within(mapGroup).getAllByRole('radio')).toHaveLength(2);
    expect(within(mapGroup).getByRole('radio', { name: /Rust/i })).toBeInTheDocument();
    expect(within(mapGroup).getByRole('radio', { name: /Scrapyard/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Large' }));
    expect(within(mapGroup).getAllByRole('radio')).toHaveLength(5);

    fireEvent.click(screen.getByRole('button', { name: 'All (16)' }));
    expect(within(mapGroup).getAllByRole('radio')).toHaveLength(16);

    // Preload map button triggers POST /arcade/mw2/fridge/warm.
    fireEvent.click(screen.getByRole('button', { name: 'Preload map' }));
    await waitFor(() => expect(calls).toContainEqual(['POST', 'mw2/fridge/warm', { map: 'mp_rust' }]));
  });

  it('configures mode, map, bots, skill, and split-screen via visual controls and launches via Play Now', async () => {
    const created = makeRoom(true, {
      settings: {
        map: 'mp_highrise',
        map_label: 'Highrise',
        gametype: 'sd',
        gametype_label: 'Search & Destroy',
        max_players: 18,
        bots: 0,
        bot_difficulty: 'regular',
        bot_difficulty_label: 'Regular',
      },
    });
    serve(created);
    const navigateTo = open('/arcade/mw2');

    const mapGroup = await screen.findByRole('radiogroup', { name: 'Map' });
    fireEvent.click(within(mapGroup).getByRole('radio', { name: /Highrise/i }));

    const spotlight = screen.getByRole('region', { name: 'Selected match' });
    expect(within(spotlight).getByRole('heading', { name: 'Highrise' })).toBeInTheDocument();
    expect(within(spotlight).getByText('Twin office towers, rooftop helipad, and cross-map sniper sightlines.')).toBeInTheDocument();

    const modeGroup = screen.getByRole('radiogroup', { name: 'Game mode' });
    fireEvent.click(within(modeGroup).getByRole('radio', { name: /Search & Destroy/i }));

    const botsGroup = screen.getByRole('radiogroup', { name: 'AI Bots' });
    expect(within(botsGroup).getAllByRole('radio').map((el) => el.textContent)).toEqual(['None', '1', '2', '4', '6', '8', '10']);
    fireEvent.click(within(botsGroup).getByRole('radio', { name: '1' }));
    expect(within(spotlight).getByText('Search & Destroy · 1 Regular bot · 1 player')).toBeInTheDocument();
    fireEvent.click(within(botsGroup).getByRole('radio', { name: '2' }));
    expect(within(spotlight).getByText('Search & Destroy · 2 Regular bots · 1 player')).toBeInTheDocument();
    fireEvent.click(within(botsGroup).getByRole('radio', { name: 'None' }));

    expect(within(spotlight).getByText('Search & Destroy · No bots · Friends only')).toBeInTheDocument();

    // Bot Skill items disable cleanly when None is selected.
    const skillGroup = screen.getByRole('radiogroup', { name: 'Bot Skill' });
    for (const item of within(skillGroup).getAllByRole('radio')) {
      expect(item).toHaveAttribute('data-disabled');
    }

    const splitGroup = screen.getByRole('radiogroup', { name: 'Players on this screen' });
    fireEvent.click(within(splitGroup).getByRole('radio', { name: '2P Split' }));
    expect(within(spotlight).getByText('Search & Destroy · No bots · 2 players')).toBeInTheDocument();

    const playBtn = screen.getByRole('button', { name: 'Play Now' });
    await waitFor(() => expect(playBtn).toBeEnabled());
    fireEvent.click(playBtn);

    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(calls).toContainEqual([
      'POST',
      'mw2/rooms',
      { map: 'mp_highrise', gametype: 'sd', bots: 0, bot_difficulty: 'regular' },
    ]);
    expect(calls).toContainEqual([
      'POST',
      'mw2/rooms/mw2-a1b2c3/ready',
      { local_players: 2 },
    ]);
    const launched = new URL(navigateTo.mock.calls[0][0]);
    expect(launched.pathname).toBe('/arcade/mw2/web/');
    expect(launched.searchParams.get('map')).toBe('mp_highrise');
    expect(launched.searchParams.get('gametype')).toBe('sd');
    expect(launched.searchParams.get('bots')).toBe('0');
    expect(launched.searchParams.get('local_players')).toBe('2');
    expect(launched.searchParams.get('splitscreen')).toBe('1');
  });

  it('replays in an existing hosted room without sending local_players in PATCH', async () => {
    const existing = makeRoom(true);
    serve(existing);
    rooms = [existing];
    const navigateTo = open('/arcade/mw2');

    const splitGroup = await screen.findByRole('radiogroup', { name: 'Players on this screen' });
    fireEvent.click(within(splitGroup).getByRole('radio', { name: '2P Split' }));

    const playBtn = screen.getByRole('button', { name: 'Play Now' });
    await waitFor(() => expect(playBtn).toBeEnabled());
    fireEvent.click(playBtn);

    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(calls).toContainEqual([
      'PATCH',
      'mw2/rooms/mw2-a1b2c3',
      { map: 'mp_rust', gametype: 'war', bots: 6, bot_difficulty: 'regular' },
    ]);
    expect(calls).toContainEqual([
      'POST',
      'mw2/rooms/mw2-a1b2c3/ready',
      { local_players: 2 },
    ]);
    expect(calls.some(([method, path]) => method === 'POST' && path === 'mw2/rooms')).toBe(false);
  });

  it('joins an existing room as a guest and shows the Windows PC App tab', async () => {
    serve(makeRoom(false));
    const navigateTo = open('/arcade/mw2/mw2-a1b2c3');

    const spotlight = await screen.findByRole('region', { name: 'Selected match' });
    expect(within(spotlight).getByRole('heading', { name: 'Rust' })).toBeInTheDocument();
    expect(within(spotlight).getByText('Host’s Match')).toBeInTheDocument();
    expect(within(spotlight).getByText(/Team Deathmatch · 6 Regular bots · 2 players/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Leave room' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Windows PC App' }));
    expect(await screen.findByRole('heading', { name: 'Windows PC App (mw2mp.exe)' })).toBeInTheDocument();
    expect(screen.getByText(/--net_cozy_relay_url=/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Play' }));
    fireEvent.click(screen.getByRole('button', { name: 'Play Now' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const launched = new URL(navigateTo.mock.calls[0][0]);
    expect(launched.searchParams.get('match')).toBe('join');
  });

  it('disables Play Now and shows Fridge setup help when no MW2 Fridge library is present', async () => {
    serve(null);
    fridgeStatus = { ready: false, reason: 'no_mw2_library', expected_labels: ['mw2-web', 'mw2-game', 'mw2-tu6', 'mw2-360'] };
    open('/arcade/mw2');

    expect(await screen.findByText(/not in your Cozy Fridge yet/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play Now' })).toBeDisabled();
  });

  it('keeps keyboard focus on radio options while a host setting PATCH is in flight', async () => {
    const room = makeRoom(true);
    let resolvePatch;
    vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
      const path = url.replace('https://api.example.test/arcade/', '');
      if (path === 'mw2/meta') return Response.json(META);
      if (path === 'mw2/fridge/status') return Response.json({ ready: true });
      if (path === 'mw2/rooms/mw2-a1b2c3' && method === 'GET') return Response.json(room);
      if (path === 'mw2/rooms/mw2-a1b2c3' && method === 'PATCH') {
        const patch = JSON.parse(body);
        return new Promise((resolve) => {
          resolvePatch = () => resolve(Response.json({ ...room, settings: { ...room.settings, ...patch } }));
        });
      }
      return Response.json({});
    }));

    open('/arcade/mw2/mw2-a1b2c3');
    const modeGroup = await screen.findByRole('radiogroup', { name: 'Game mode' });
    const domRadio = within(modeGroup).getByRole('radio', { name: /Domination/i });

    domRadio.focus();
    fireEvent.click(domRadio);

    await waitFor(() => expect(modeGroup).toHaveAttribute('data-disabled'));
    expect(domRadio).not.toHaveAttribute('disabled');
    expect(domRadio).toHaveFocus();

    resolvePatch();
    await waitFor(() => expect(modeGroup).not.toHaveAttribute('data-disabled'));
    expect(domRadio).toHaveFocus();
  });
});
