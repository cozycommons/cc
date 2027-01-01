import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = { user: { id: 'u-host', user_metadata: { full_name: 'Crispy Mango' } }, access_token: 'jwt' };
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
      name: '[COZY] Ghost',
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
    expect(hash.get('name')).toBe('[COZY] Ghost');
    expect(buildMw2LaunchUrl('javascript:alert(1)', { roomCode: 'mw2-1', wsUrl: 'wss://x' })).toBeNull();
  });

  it('renders the 2009 left-rail menu, live pre-game lobby roster, callsign header, and real .webp map preview', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');

    // Left-rail navigation has all 8 iconic MW2 items + Start Match + readiness status.
    const nav = await screen.findByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    expect(within(nav).getByRole('heading', { level: 1, name: 'Modern Warfare 2' })).toBeInTheDocument();
    const tablist = within(nav).getByRole('tablist', { name: 'Modern Warfare 2 menu' });
    expect(within(tablist).getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Lobby',
      'Map & Mode',
      'Match Rules',
      'Create a Class',
      'Killstreaks',
      'Callsign',
      'Controls',
      'PC App',
    ]);
    expect(within(tablist).getByRole('tab', { name: 'Lobby' })).toHaveAttribute('aria-selected', 'true');
    expect(await within(nav).findByText('Ready to play')).toBeInTheDocument();

    // Callsign + loadout header card above the fold.
    const callsignBar = screen.getByRole('region', { name: 'Your callsign and loadout' });
    expect(within(callsignBar).getByText('TASK FORCE')).toBeInTheDocument();
    expect(within(callsignBar).getByText('Crispy Mango')).toBeInTheDocument();
    expect(within(callsignBar).getByText(/Class 1 \(Assault\) · ACR \/ Sleight of Hand \/ Stopping Power \/ Commando/)).toBeInTheDocument();
    expect(within(callsignBar).getByText('3 UAV · 7 Harrier Strike · 25 Tactical Nuke')).toBeInTheDocument();

    // Live Pre-Game Lobby roster with human row + 6 dimmed AI Bot fill rows.
    const roster = screen.getByRole('region', { name: 'Pre-Game Lobby' });
    expect(within(roster).getByRole('heading', { name: 'Pre-Game Lobby · 7 / 18' })).toBeInTheDocument();
    expect(within(roster).getByText('Crispy Mango')).toBeInTheDocument();
    expect(within(roster).getByText('AI Bot 1')).toBeInTheDocument();
    expect(within(roster).getByText('AI Bot 6')).toBeInTheDocument();

    // Loading-screen style map preview card with real .webp image.
    const preview = screen.getByRole('region', { name: 'Selected match' });
    expect(within(preview).getByRole('heading', { name: 'Rust' })).toBeInTheDocument();
    const img = within(preview).getByRole('img', { name: 'Rust map preview' });
    expect(img.getAttribute('src')).toMatch(/mw2-map-rust\.webp/);
    expect(within(preview).getByText('Team Deathmatch · 6 Regular bots · 1 player')).toBeInTheDocument();

    // Preload map button in rail triggers POST /arcade/mw2/fridge/warm.
    fireEvent.click(within(nav).getByRole('button', { name: 'Preload map' }));
    await waitFor(() => expect(calls).toContainEqual(['POST', 'mw2/fridge/warm', { map: 'mp_rust' }]));
  });

  it('navigates Map & Mode (16 .webp thumbnails + filters) and Match Rules, then launches via Start Match', async () => {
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

    // Jump to Map & Mode via the Lobby preview quick button.
    fireEvent.click(await screen.findByRole('button', { name: 'Change Map' }));

    const modeGroup = await screen.findByRole('radiogroup', { name: 'Game mode' });
    expect(within(modeGroup).getAllByRole('radio')).toHaveLength(4);
    expect(within(modeGroup).getByRole('radio', { name: /Team Deathmatch/i })).toBeChecked();
    fireEvent.click(within(modeGroup).getByRole('radio', { name: /Search & Destroy/i }));

    const mapGroup = screen.getByRole('radiogroup', { name: 'Map' });
    expect(within(mapGroup).getAllByRole('radio')).toHaveLength(16);
    expect(within(mapGroup).getAllByRole('presentation').length).toBeGreaterThanOrEqual(16);

    fireEvent.click(screen.getByRole('button', { name: 'Fan Favorites' }));
    expect(within(mapGroup).getAllByRole('radio')).toHaveLength(6);

    fireEvent.click(screen.getByRole('button', { name: 'Small' }));
    expect(within(mapGroup).getAllByRole('radio')).toHaveLength(2);
    expect(within(mapGroup).getByRole('radio', { name: /Rust/i })).toBeInTheDocument();
    expect(within(mapGroup).getByRole('radio', { name: /Scrapyard/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Large' }));
    expect(within(mapGroup).getAllByRole('radio')).toHaveLength(5);

    fireEvent.click(screen.getByRole('button', { name: 'All (16)' }));
    fireEvent.click(within(mapGroup).getByRole('radio', { name: /Highrise/i }));

    // Switch to Match Rules via left rail.
    fireEvent.click(screen.getByRole('tab', { name: 'Match Rules' }));

    const botsGroup = await screen.findByRole('radiogroup', { name: 'AI Bots' });
    expect(within(botsGroup).getAllByRole('radio').map((el) => el.textContent)).toEqual(['None', '1', '2', '4', '6', '8', '10']);
    fireEvent.click(within(botsGroup).getByRole('radio', { name: 'None' }));

    // Bot Skill disables cleanly when None is selected.
    const skillGroup = screen.getByRole('radiogroup', { name: 'Bot Skill' });
    for (const item of within(skillGroup).getAllByRole('radio')) {
      expect(item).toHaveAttribute('data-disabled');
    }

    const splitGroup = screen.getByRole('radiogroup', { name: 'Players on this screen' });
    fireEvent.click(within(splitGroup).getByRole('radio', { name: '2P Split' }));

    // Return to Lobby to verify live preview & bot-free roster.
    fireEvent.click(screen.getByRole('tab', { name: 'Lobby' }));
    const preview = await screen.findByRole('region', { name: 'Selected match' });
    expect(within(preview).getByRole('heading', { name: 'Highrise' })).toBeInTheDocument();
    expect(within(preview).getByRole('img', { name: 'Highrise map preview' }).getAttribute('src')).toMatch(/mw2-map-highrise\.webp/);
    expect(within(preview).getByText('Search & Destroy · No bots · 2 players')).toBeInTheDocument();
    expect(screen.getByText('No bots — friends only')).toBeInTheDocument();

    const nav = screen.getByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    const startBtn = within(nav).getByRole('button', { name: 'Start Match' });
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);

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

  it('customizes Create a Class, Pick-3 Killstreaks, and Callsign with live [CLAN] tag carried into #name=', async () => {
    serve(makeRoom(true));
    const navigateTo = open('/arcade/mw2');

    // 1. Create a Class
    fireEvent.click(await screen.findByRole('tab', { name: 'Create a Class' }));
    const classPanel = await screen.findByRole('region', { name: 'Create a Class' });
    expect(within(classPanel).getByText(/in-game Xbox 360 Create a Class sync is coming next/i)).toBeInTheDocument();

    // Switch to Class 2 (Sniper) and tweak primary + perk
    fireEvent.click(within(classPanel).getByRole('button', { name: /Class 2/i }));
    fireEvent.change(within(classPanel).getByLabelText('Primary Weapon'), { target: { value: 'UMP45' } });
    fireEvent.change(within(classPanel).getByLabelText('Perk 3'), { target: { value: 'Ninja' } });

    // 2. Killstreaks (Pick 3)
    fireEvent.click(screen.getByRole('tab', { name: 'Killstreaks' }));
    const streaksPanel = await screen.findByRole('region', { name: 'Killstreaks' });
    expect(within(streaksPanel).getByText('3 / 3 Equipped')).toBeInTheDocument();
    // Clicking Predator Missile (5) replaces oldest (UAV) -> Harrier (7), Predator (5), Nuke (25) sorted as 5, 7, 25
    fireEvent.click(within(streaksPanel).getByRole('button', { name: /Predator Missile/i }));
    const equippedBar = within(streaksPanel).getByLabelText('Equipped killstreaks');
    expect(within(equippedBar).getByText('Predator Missile')).toBeInTheDocument();
    expect(within(equippedBar).getByText('Harrier Strike')).toBeInTheDocument();
    expect(within(equippedBar).getByText('Tactical Nuke')).toBeInTheDocument();
    // Clicking Predator Missile again toggles it off (2 / 3 Equipped)
    fireEvent.click(within(streaksPanel).getByRole('button', { name: /Predator Missile/i }));
    expect(within(streaksPanel).getByText('2 / 3 Equipped')).toBeInTheDocument();
    // Pick Chopper Gunner (11) to fill slot 3
    fireEvent.click(within(streaksPanel).getByRole('button', { name: /Chopper Gunner/i }));
    expect(within(streaksPanel).getByText('3 / 3 Equipped')).toBeInTheDocument();

    // 3. Callsign: set [CLAN] tag, Title, and Emblem
    fireEvent.click(screen.getByRole('tab', { name: 'Callsign' }));
    const callsignPanel = await screen.findByRole('region', { name: 'Callsign' });
    fireEvent.change(within(callsignPanel).getByLabelText('Clan tag'), { target: { value: 'cozy!' } });
    expect(within(callsignPanel).getByLabelText('Clan tag')).toHaveValue('COZY');
    fireEvent.click(within(callsignPanel).getByRole('button', { name: '1v1 RUST' }));
    fireEvent.click(within(callsignPanel).getByRole('button', { name: 'Crosshair' }));

    // 4. Back to Lobby: verify header card + roster reflect all customizations
    fireEvent.click(screen.getByRole('tab', { name: 'Lobby' }));
    const callsignBar = await screen.findByRole('region', { name: 'Your callsign and loadout' });
    expect(within(callsignBar).getByText('1v1 RUST')).toBeInTheDocument();
    expect(within(callsignBar).getByText('[COZY] Crispy Mango')).toBeInTheDocument();
    expect(within(callsignBar).getByText(/Class 2 \(Sniper\) · UMP45 \/ Sleight of Hand \/ Stopping Power \/ Ninja/)).toBeInTheDocument();
    expect(within(callsignBar).getByText('7 Harrier Strike · 11 Chopper Gunner · 25 Tactical Nuke')).toBeInTheDocument();

    // 5. Launch and verify [COZY] tag is carried into #name=
    const nav = screen.getByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Start Match' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const launched = new URL(navigateTo.mock.calls[0][0]);
    const hash = new URLSearchParams(launched.hash.slice(1));
    expect(hash.get('name')).toBe('[COZY] Ghost');
  });

  it('replays in an existing hosted room without sending local_players in PATCH', async () => {
    const existing = makeRoom(true);
    serve(existing);
    rooms = [existing];
    const navigateTo = open('/arcade/mw2');

    fireEvent.click(await screen.findByRole('tab', { name: 'Match Rules' }));
    const splitGroup = await screen.findByRole('radiogroup', { name: 'Players on this screen' });
    fireEvent.click(within(splitGroup).getByRole('radio', { name: '2P Split' }));

    const nav = screen.getByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    const startBtn = within(nav).getByRole('button', { name: 'Start Match' });
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);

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

  it('joins an existing room as a guest and shows the PC App tab', async () => {
    serve(makeRoom(false));
    const navigateTo = open('/arcade/mw2/mw2-a1b2c3');

    const preview = await screen.findByRole('region', { name: 'Selected match' });
    expect(within(preview).getByRole('heading', { name: 'Rust' })).toBeInTheDocument();
    expect(within(preview).getByText('Host’s Match')).toBeInTheDocument();
    expect(within(preview).getByText(/Team Deathmatch · 6 Regular bots · 2 players/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Leave room' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'PC App' }));
    expect(await screen.findByRole('heading', { name: 'Windows PC App (mw2mp.exe)' })).toBeInTheDocument();
    expect(screen.getByText(/--net_cozy_relay_url=/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Lobby' }));
    const nav = screen.getByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Start Match' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const launched = new URL(navigateTo.mock.calls[0][0]);
    expect(launched.searchParams.get('match')).toBe('join');
  });

  it('disables Start Match and shows Fridge setup help when no MW2 Fridge library is present', async () => {
    serve(null);
    fridgeStatus = { ready: false, reason: 'no_mw2_library', expected_labels: ['mw2-web', 'mw2-game', 'mw2-tu6', 'mw2-360'] };
    open('/arcade/mw2');

    expect(await screen.findByText(/not in your Cozy Fridge yet/i)).toBeInTheDocument();
    const nav = screen.getByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    expect(within(nav).getByRole('button', { name: 'Start Match' })).toBeDisabled();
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
    fireEvent.click(await screen.findByRole('tab', { name: 'Map & Mode' }));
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
