import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

  it('renders all 16 MW2 maps, shows Fridge readiness, and has no stand-in engine warning', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');

    expect(await screen.findByRole('radio', { name: 'Rust' })).toBeChecked();
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(16);
    expect(radios.map((el) => el.textContent)).toEqual(MW2_MAPS.map((m) => m.label));
    expect(await screen.findByText(/Xbox 360 TU6\) is ready in your Cozy Fridge/)).toBeInTheDocument();
    expect(screen.queryByText(/stand-in engine/i)).toBeNull();
    expect(screen.queryByText(/Experimental/i)).toBeNull();

    // Warm map files button triggers POST /arcade/mw2/fridge/warm.
    fireEvent.click(screen.getByRole('button', { name: 'Warm map files' }));
    await waitFor(() => expect(calls).toContainEqual(['POST', 'mw2/fridge/warm', { map: 'mp_rust' }]));
  });

  it('configures Bot Warfare, split-screen, and launches to /arcade/mw2/web/', async () => {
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

    fireEvent.click(await screen.findByRole('radio', { name: 'Highrise' }));
    fireEvent.change(screen.getByLabelText('Gametype'), { target: { value: 'sd' } });
    fireEvent.change(screen.getByLabelText('Bot Warfare bots'), { target: { value: '0' } });
    expect(screen.getByLabelText('Bot difficulty')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Couch split-screen'), { target: { value: '2' } });

    const playBtn = screen.getByRole('button', { name: 'Play in Browser' });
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
    expect(launched.searchParams.get('bots')).toBe('0');
    expect(launched.searchParams.get('local_players')).toBe('2');
    expect(launched.searchParams.get('splitscreen')).toBe('1');
  });

  it('replays in an existing hosted room without sending local_players in PATCH', async () => {
    const existing = makeRoom(true);
    serve(existing);
    rooms = [existing];
    const navigateTo = open('/arcade/mw2');

    fireEvent.change(await screen.findByLabelText('Couch split-screen'), { target: { value: '2' } });
    const playBtn = screen.getByRole('button', { name: 'Play in Browser' });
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

  it('joins an existing room as a guest and shows native mw2mp.exe desktop instructions', async () => {
    serve(makeRoom(false));
    const navigateTo = open('/arcade/mw2/mw2-a1b2c3');

    expect(await screen.findByRole('heading', { name: 'Rust · Team Deathmatch' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Leave room' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Desktop (mw2mp.exe)' }));
    expect(await screen.findByRole('heading', { name: 'Native Windows (mw2mp.exe)' })).toBeInTheDocument();
    expect(screen.getByText(/--net_cozy_relay_url=/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Play' }));
    fireEvent.click(screen.getByRole('button', { name: 'Play in Browser' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const launched = new URL(navigateTo.mock.calls[0][0]);
    expect(launched.searchParams.get('match')).toBe('join');
  });

  it('disables browser play when no Xbox 360 MW2 Fridge library is present', async () => {
    serve(null);
    fridgeStatus = { ready: false, reason: 'no_mw2_library', expected_labels: ['mw2-web', 'mw2-game', 'mw2-tu6', 'mw2-360'] };
    open('/arcade/mw2');

    expect(await screen.findByText(/not in your Cozy Fridge yet/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play in Browser' })).toBeDisabled();
  });
});
