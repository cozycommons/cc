import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DEFAULT_SESSION = { user: { id: 'u-host', email: 'mango@example.test', user_metadata: { full_name: 'Crispy Mango' } }, access_token: 'jwt' };
let currentSession = DEFAULT_SESSION;
const supabase = { auth: { getSession: async () => ({ data: { session: currentSession } }) } };
vi.mock('../contexts/SupabaseContext', () => ({ useSupabase: () => ({ supabase }) }));
vi.mock('./useArcadeSession.js', () => ({ useArcadeSession: () => currentSession }));
vi.mock('../api', () => ({ getUrl: () => 'https://api.example.test' }));

import Mw2Lobby, { MW2_MAPS, buildMw2LaunchUrl } from './Mw2Lobby.jsx';
import {
  CALLSIGN_CARD_IMAGES,
  CALLSIGN_EMBLEM_IMAGES,
  KILLSTREAK_IMAGES,
  PERK_IMAGES,
  PRIMARY_WEAPON_IMAGES,
  SECONDARY_WEAPON_IMAGES,
} from './Mw2Customization.jsx';
import {
  MW2_BOT_PERSONA_NAMES,
  SECONDARY_ATTACHMENTS_BY_WEAPON,
  SECONDARY_ATTACHMENT_SPECS,
  defaultMw2Loadout,
  formatTaggedName,
  getSecondaryAttachments,
  normalizeMw2Loadout,
  serializeMw2EngineAllClasses,
  serializeMw2EngineLoadout,
} from './mw2Loadout.js';
import {
  analyzeFramePixels,
  analyzeSmearSequence,
  decodePngRgba,
  encodePngRgba,
} from '../../e2e/mw2-frame-health.mjs';
import {
  playCountdownTick,
  playEquip,
  playMapCycle,
  playPrestige,
  startAmbientBed,
  stopAmbientBed,
} from './mw2Sfx.js';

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
    { id: 'mixed', label: 'Mixed' },
    { id: 'recruit', label: 'Recruit' },
    { id: 'regular', label: 'Regular' },
    { id: 'hardened', label: 'Hardened' },
    { id: 'veteran', label: 'Veteran' },
  ],
  max_bots: 17,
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
let minted;
let rooms;

function serve(room = null, { pkg = null, player = null } = {}) {
  calls = [];
  rooms = [];
  minted = { token: 'mw2f.early.sig', expires_at: Date.now() / 1000 + 6 * 3600, purpose: 'mw2-fridge' };
  fridgeStatus = { ready: true, library_id: 'lib-1', library_label: 'mw2-360', libraries: [{ id: 'lib-1', label: 'mw2-360' }] };
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    const path = url.replace('https://api.example.test/arcade/', '');
    calls.push([method, path, body && JSON.parse(body)]);
    if (path === 'package') return Response.json(pkg || {});
    if (path === 'player') return Response.json(player || {});
    if (path === 'mw2/meta') return Response.json(META);
    if (path === 'mw2/fridge/status') return Response.json(fridgeStatus);
    if (path === 'mw2/fridge/token') return Response.json(minted);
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
    currentSession = DEFAULT_SESSION;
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

    // Left-rail navigation has all 9 iconic MW2 items + Start Match + readiness status.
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
      'Barracks',
      'Controls',
      'PC App',
    ]);
    expect(within(tablist).getByRole('tab', { name: 'Lobby' })).toHaveAttribute('aria-selected', 'true');
    expect(await within(nav).findByText('Ready to play')).toBeInTheDocument();

    // Callsign + loadout + rank/XP header card above the fold.
    const callsignBar = screen.getByRole('region', { name: 'Your callsign and loadout' });
    expect(within(callsignBar).getByText('TASK FORCE')).toBeInTheDocument();
    expect(within(callsignBar).getByText('Crispy Mango')).toBeInTheDocument();
    expect(within(callsignBar).getByText('Lv 70')).toBeInTheDocument();
    expect(within(callsignBar).getByText(/Class 1 \(Assault\) · ACR \/ Sleight of Hand \/ Stopping Power \/ Commando/)).toBeInTheDocument();
    expect(within(callsignBar).getByText('3 UAV · 7 Harrier Strike · 25 Tactical Nuke')).toBeInTheDocument();

    // Live Pre-Game Lobby roster with human row + 11 faction-matched classic MW2 bot personas.
    const roster = screen.getByRole('region', { name: 'Pre-Game Lobby' });
    expect(within(roster).getByRole('heading', { name: 'Pre-Game Lobby · 12 / 18' })).toBeInTheDocument();
    expect(within(roster).getByText('Crispy Mango')).toBeInTheDocument();
    expect(within(roster).getByText('Ghost_141')).toBeInTheDocument();
    expect(within(roster).getByText('Makarov_RU')).toBeInTheDocument();
    expect(within(roster).queryByText('AI Bot 1')).toBeNull();

    // Loading-screen style map preview card with real .webp image & tactical callouts.
    const preview = screen.getByRole('region', { name: 'Selected match' });
    expect(within(preview).getByRole('heading', { name: 'Rust' })).toBeInTheDocument();
    const img = within(preview).getByRole('img', { name: 'Rust map preview' });
    expect(img.getAttribute('src')).toMatch(/mw2-map-rust\.webp/);
    expect(within(preview).getByText('Oil Tower · Pipe · Container · Fuel Tank')).toBeInTheDocument();
    expect(within(preview).getByText('Team Deathmatch · 11 Mixed bots · 1 player · 6v6')).toBeInTheDocument();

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
    expect(within(botsGroup).getAllByRole('radio').map((el) => el.textContent)).toEqual(['None', '1', '2', '4', '6', '8', '11', '14', '17']);
    expect(within(botsGroup).getByRole('radio', { name: '11' })).toBeChecked();
    const skills = screen.getByRole('radiogroup', { name: 'Bot Skill' });
    expect(within(skills).getAllByRole('radio').map((el) => el.textContent)).toEqual(['Mixed', 'Recruit', 'Regular', 'Hardened', 'Veteran']);
    expect(within(skills).getByRole('radio', { name: 'Mixed' })).toBeChecked();
    expect(screen.getByText('Mixed: Pub lobby variance')).toBeInTheDocument();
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
      { map: 'mp_highrise', gametype: 'sd', bots: 0, bot_difficulty: 'mixed' },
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

    // 1. Create a Class (Zero <select>s — Gunsmith visual board)
    fireEvent.click(await screen.findByRole('tab', { name: 'Create a Class' }));
    const classPanel = await screen.findByRole('region', { name: 'Create a Class' });
    expect(classPanel.querySelectorAll('select')).toHaveLength(0);
    expect(within(classPanel).getByText('Synced to Custom Class 1 & Killstreaks when you launch.')).toBeInTheDocument();

    // Switch to Class 2 (Sniper) and tweak primary + perk via visual selector chips/cards
    fireEvent.click(within(classPanel).getByRole('button', { name: /Class 2/i }));
    const primaryGroup = within(classPanel).getByRole('group', { name: 'Primary Weapon' });
    fireEvent.click(within(primaryGroup).getByRole('button', { name: /UMP45/i }));
    const perk3Group = within(classPanel).getByRole('group', { name: 'Perk 3' });
    fireEvent.click(within(perk3Group).getByRole('button', { name: /Ninja/i }));

    // 2. Killstreaks (Pick 3)
    fireEvent.click(screen.getByRole('tab', { name: 'Killstreaks' }));
    const streaksPanel = await screen.findByRole('region', { name: 'Killstreaks' });
    expect(within(streaksPanel).getByText('Synced to Custom Class 1 & Killstreaks when you launch.')).toBeInTheDocument();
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
    expect(within(callsignPanel).getByText(/max 15 chars in-game/i)).toBeInTheDocument();
    expect(within(callsignPanel).getByText('Clan tag is sent to the game when you launch (up to 15 characters total). Title, emblem, and prestige sync live with everyone in your lobby room.')).toBeInTheDocument();
    fireEvent.change(within(callsignPanel).getByLabelText('Clan tag'), { target: { value: 'cozy!' } });
    expect(within(callsignPanel).getByLabelText('Clan tag')).toHaveValue('COZY');
    fireEvent.click(within(callsignPanel).getByRole('button', { name: '1v1 RUST' }));
    fireEvent.click(within(callsignPanel).getByRole('button', { name: 'Crosshair' }));

    // 4. Back to Lobby: verify header card + roster reflect all customizations (capped at 15 chars)
    fireEvent.click(screen.getByRole('tab', { name: 'Lobby' }));
    const callsignBar = await screen.findByRole('region', { name: 'Your callsign and loadout' });
    expect(within(callsignBar).getByText('1v1 RUST')).toBeInTheDocument();
    expect(within(callsignBar).getByText('[COZY] Crispy M')).toBeInTheDocument();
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
      { map: 'mp_rust', gametype: 'war', bots: 11, bot_difficulty: 'mixed' },
    ]);
    expect(calls).toContainEqual([
      'POST',
      'mw2/rooms/mw2-a1b2c3/ready',
      { local_players: 2 },
    ]);
    expect(calls.some(([method, path]) => method === 'POST' && path === 'mw2/rooms')).toBe(false);
  });

  it('fills an 18-slot lobby with 17 different bots, nine a side, and names them all in the launch', async () => {
    const settings = { ...makeRoom().settings, bots: 17, bot_difficulty: 'mixed', bot_difficulty_label: 'Mixed' };
    serve(makeRoom(true, { settings, total_human_players: 1, member_count: 1, members: makeRoom().members.slice(0, 1) }));
    const navigateTo = open('/arcade/mw2');

    fireEvent.click(await screen.findByRole('tab', { name: 'Match Rules' }));
    fireEvent.click(within(await screen.findByRole('radiogroup', { name: 'AI Bots' })).getByRole('radio', { name: '17' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Lobby' }));

    const roster = await screen.findByRole('region', { name: 'Pre-Game Lobby' });
    expect(within(roster).getByRole('heading', { name: 'Pre-Game Lobby · 18 / 18' })).toBeInTheDocument();
    expect(roster.querySelectorAll('.mw2-faction-tf141 .mw2-roster-row')).toHaveLength(9);
    expect(roster.querySelectorAll('.mw2-faction-spetsnaz .mw2-roster-row')).toHaveLength(9);
    const names = [...roster.querySelectorAll('.is-bot .mw2-roster-name')].map((el) => el.textContent);
    expect(names.sort()).toEqual([...MW2_BOT_PERSONA_NAMES].sort());
    expect(screen.getByText('Team Deathmatch · 17 Mixed bots · 1 player · 9v9')).toBeInTheDocument();

    const nav = screen.getByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    const startBtn = within(nav).getByRole('button', { name: 'Start Match' });
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const launched = new URL(navigateTo.mock.calls[0][0]);
    expect(launched.searchParams.get('bots')).toBe('17');
    expect(launched.searchParams.get('bot_difficulty')).toBe('mixed');
    expect(new URLSearchParams(launched.hash.slice(1)).get('bot_names')).toBe(MW2_BOT_PERSONA_NAMES.join(','));
  });

  it('takes bots out of a full lobby to leave a slot for every player', async () => {
    const settings = { ...makeRoom().settings, bots: 17, bot_difficulty: 'mixed', bot_difficulty_label: 'Mixed' };
    serve(makeRoom(true, { settings }));
    const navigateTo = open('/arcade/mw2/mw2-a1b2c3');
    expect(await screen.findByRole('heading', { name: 'Pre-Game Lobby · 18 / 18' })).toBeInTheDocument();
    expect(screen.getByText('Team Deathmatch · 16 Mixed bots · 2 players · 9v9')).toBeInTheDocument();
    const nav = screen.getByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    const startBtn = within(nav).getByRole('button', { name: 'Start Match' });
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('bots')).toBe('16');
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

  it('hydrates account-scoped saved loadout when session arrives after initial undefined render without overwriting it', async () => {
    const saved = {
      activeClassIndex: 2,
      classes: [
        { name: 'Assault', primary: 'ACR', attachment: 'Red Dot Sight', secondary: 'SPAS-12', equipment: 'Semtex', perk1: 'Sleight of Hand', perk2: 'Stopping Power', perk3: 'Commando' },
        { name: 'Sniper', primary: 'Intervention', attachment: 'FMJ', secondary: 'Desert Eagle', equipment: 'Throwing Knife', perk1: 'Sleight of Hand', perk2: 'Stopping Power', perk3: 'Steady Aim' },
        { name: 'Rust Rush', primary: 'MP5K', attachment: 'Silencer', secondary: 'G18', equipment: 'Semtex', perk1: 'Marathon', perk2: 'Lightweight', perk3: 'Ninja' },
        { name: 'Heavy', primary: 'SCAR-H', attachment: 'Extended Mags', secondary: 'AA-12', equipment: 'Claymore', perk1: 'Scavenger', perk2: 'Stopping Power', perk3: 'SitRep' },
        { name: 'Stealth', primary: 'FAMAS', attachment: 'Silencer', secondary: 'M93 Raffica', equipment: 'Frag', perk1: 'Bling', perk2: 'Cold-Blooded', perk3: 'Ninja' },
      ],
      killstreaks: ['predator', 'pavelow', 'ac130'],
      callsign: { clanTag: 'TF14', titleId: '1v1-rust', emblemId: 'crosshair' },
    };
    localStorage.setItem('arcade.mw2.loadout.v1:u-host', JSON.stringify(saved));
    serve(makeRoom(true));
    currentSession = undefined;

    const navigateTo = vi.fn();
    const renderUi = () => (
      <MemoryRouter initialEntries={['/arcade/mw2']}>
        <Routes>
          <Route path="/arcade/mw2/:code?" element={<Mw2Lobby navigateTo={navigateTo} />} />
        </Routes>
      </MemoryRouter>
    );
    const { rerender } = render(renderUi());
    expect(screen.getByText('Opening Modern Warfare 2…')).toBeInTheDocument();
    expect(localStorage.getItem('arcade.mw2.loadout.v1')).toBeNull();
    expect(JSON.parse(localStorage.getItem('arcade.mw2.loadout.v1:u-host'))).toEqual(saved);

    currentSession = { user: { id: 'u-host' }, access_token: 'jwt' };
    rerender(renderUi());

    const callsignBar = await screen.findByRole('region', { name: 'Your callsign and loadout' });
    expect(within(callsignBar).getByText('1v1 RUST')).toBeInTheDocument();
    expect(within(callsignBar).getByText('[TF14] Task For')).toBeInTheDocument();
    expect(within(callsignBar).getByText(/Class 3 \(Rust Rush\) · MP5K \/ Marathon \/ Lightweight \/ Ninja/)).toBeInTheDocument();
    expect(within(callsignBar).getByText('5 Predator Missile · 9 Pave Low · 11 AC-130')).toBeInTheDocument();

    // Editing one field afterwards persists cleanly without resetting hydrated fields.
    fireEvent.click(screen.getByRole('tab', { name: 'Callsign' }));
    const callsignPanel = await screen.findByRole('region', { name: 'Callsign' });
    fireEvent.click(within(callsignPanel).getByRole('button', { name: 'CLUTCH' }));

    const stored = JSON.parse(localStorage.getItem('arcade.mw2.loadout.v1:u-host'));
    expect(stored.callsign).toEqual({
      clanTag: 'TF14',
      titleId: 'clutch',
      emblemId: 'crosshair',
      emblemCustomized: true,
    });
    expect(stored.activeClassIndex).toBe(2);
    expect(stored.classes[2].name).toBe('Rust Rush');
    expect(stored.killstreaks).toEqual(['predator', 'pavelow', 'ac130']);
  });

  it('caps formatTaggedName to the Xbox 360 15-character gamertag limit', () => {
    expect(formatTaggedName('Ghost', 'COZY')).toBe('[COZY] Ghost');
    expect(formatTaggedName('Crispy Mango', 'COZY')).toBe('[COZY] Crispy M');
    expect(formatTaggedName('Matthew Smith', 'COZY')).toBe('[COZY] Matthew');
    expect(formatTaggedName('VeryLongXboxGamertag', '')).toBe('VeryLongXboxGam');
    expect(formatTaggedName('[COZY] SuperLongPlayer', 'COZY')).toBe('[COZY] SuperLon');
    expect(formatTaggedName('', 'COZY')).toBe('[COZY]');
    expect(formatTaggedName('', '')).toBe('');
  });

  it('never leaks Google full name or email prefix into #name= when room member name is missing', async () => {
    localStorage.setItem('arcade.mw2.loadout.v1:u-host', JSON.stringify({
      callsign: { clanTag: 'COZY', titleId: 'task-force', emblemId: 'skull' },
    }));
    const roomWithoutMyName = makeRoom(true, {
      members: [
        { user_id: 'u-other', name: 'Soap', is_host: false, ready: true, local_players: 1, connected: false },
      ],
    });
    serve(roomWithoutMyName);
    const navigateTo = open('/arcade/mw2');

    const nav = await screen.findByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    const startBtn = within(nav).getByRole('button', { name: 'Start Match' });
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);

    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const launched = new URL(navigateTo.mock.calls[0][0]);
    const hash = new URLSearchParams(launched.hash.slice(1));
    expect(hash.get('name')).toBeNull();
    expect(launched.href).not.toContain('Crispy');
    expect(launched.href).not.toContain('mango');
  });

  it('moves keyboard focus to the newly selected rail tab when shortcut buttons switch tabs', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');

    const editCallsign = await screen.findByRole('button', { name: 'Edit Callsign' });
    editCallsign.focus();
    fireEvent.click(editCallsign);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Callsign' })).toHaveFocus();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Lobby' }));
    const changeMap = await screen.findByRole('button', { name: 'Change Map' });
    changeMap.focus();
    fireEvent.click(changeMap);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Map & Mode' })).toHaveFocus();
    });
  });

  it('shows accurate In Game, Ready, and Lobby status badges for room members', async () => {
    serve(makeRoom(true, {
      members: [
        { user_id: 'u-host', name: 'Ghost', is_host: true, ready: true, local_players: 1, connected: true },
        { user_id: 'u-ready', name: 'Price', is_host: false, ready: true, local_players: 1, connected: false },
        { user_id: 'u-idle', name: 'Soap', is_host: false, ready: false, local_players: 1, connected: false },
      ],
    }));
    open('/arcade/mw2/mw2-a1b2c3');

    const roster = await screen.findByRole('region', { name: 'Pre-Game Lobby' });
    expect(within(roster).getByText('In Game')).toBeInTheDocument();
    expect(within(roster).getByText('Ready')).toBeInTheDocument();
    expect(within(roster).getByText('Lobby')).toBeInTheDocument();
  });

  it('wires all 16/16 unique map preview artworks with zero duplicates', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');

    fireEvent.click(await screen.findByRole('tab', { name: 'Map & Mode' }));
    const mapGroup = await screen.findByRole('radiogroup', { name: 'Map' });
    const imgs = [...mapGroup.querySelectorAll('img.mw2-map-thumb')].map((el) => el.getAttribute('src'));
    expect(imgs).toHaveLength(16);
    expect(new Set(imgs).size).toBe(16);
  });

  it('renders Gunsmith weapon blueprint stat bars, live attachment deltas, and Blue/Red/Gold perk cards with zero selects', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');

    fireEvent.click(await screen.findByRole('tab', { name: 'Create a Class' }));
    const classPanel = await screen.findByRole('region', { name: 'Create a Class' });
    expect(classPanel.querySelectorAll('select')).toHaveLength(0);

    const statsList = within(classPanel).getByRole('list', { name: 'Primary weapon stats' });
    const statItems = within(statsList).getAllByRole('listitem');
    expect(statItems).toHaveLength(5);

    // Default Class 1: ACR + Red Dot Sight (+8 Accuracy)
    const accRow = statsList.querySelector('[data-stat="accuracy"]');
    expect(accRow).toHaveAttribute('data-delta', '8');
    expect(accRow).toHaveAttribute('data-total', '100');

    // Switch attachment to FMJ (+10 Damage)
    const attachGroup = within(classPanel).getByRole('group', { name: 'Attachment' });
    fireEvent.click(within(attachGroup).getByRole('button', { name: /FMJ/i }));
    const dmgRow = statsList.querySelector('[data-stat="damage"]');
    expect(dmgRow).toHaveAttribute('data-delta', '10');
    expect(dmgRow.querySelector('.mw2-stat-delta-pos')).not.toBeNull();

    // Switch attachment to Silencer (-14 Range)
    fireEvent.click(within(attachGroup).getByRole('button', { name: /Silencer/i }));
    const rngRow = statsList.querySelector('[data-stat="range"]');
    expect(rngRow).toHaveAttribute('data-delta', '-14');
    expect(rngRow.querySelector('.mw2-stat-delta-neg')).not.toBeNull();

    // Verify Blue / Red / Gold perk tiers and selection
    const perk1Btn = within(within(classPanel).getByRole('group', { name: 'Perk 1' })).getByRole('button', { name: /Marathon/i });
    const perk2Btn = within(within(classPanel).getByRole('group', { name: 'Perk 2' })).getByRole('button', { name: /Cold-Blooded/i });
    const perk3Btn = within(within(classPanel).getByRole('group', { name: 'Perk 3' })).getByRole('button', { name: /Steady Aim/i });
    expect(perk1Btn).toHaveClass('mw2-perk-tier-blue');
    expect(perk2Btn).toHaveClass('mw2-perk-tier-red');
    expect(perk3Btn).toHaveClass('mw2-perk-tier-gold');

    fireEvent.click(perk1Btn);
    fireEvent.click(perk2Btn);
    fireEvent.click(perk3Btn);
    expect(perk1Btn).toHaveAttribute('aria-pressed', 'true');
    expect(perk2Btn).toHaveAttribute('aria-pressed', 'true');
    expect(perk3Btn).toHaveAttribute('aria-pressed', 'true');
  });

  it('cycles maps inline on the Lobby preview card for hosts and hides cycle buttons for guests', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');

    const preview = await screen.findByRole('region', { name: 'Selected match' });
    expect(within(preview).getByRole('heading', { name: 'Rust' })).toBeInTheDocument();

    fireEvent.click(within(preview).getByRole('button', { name: 'Next map' }));
    expect(within(preview).getByRole('heading', { name: 'Terminal' })).toBeInTheDocument();
    expect(within(preview).getByRole('img', { name: 'Terminal map preview' }).getAttribute('src')).toMatch(/mw2-map-terminal\.webp/);

    fireEvent.click(within(preview).getByRole('button', { name: 'Previous map' }));
    expect(within(preview).getByRole('heading', { name: 'Rust' })).toBeInTheDocument();

    fireEvent.click(within(preview).getByRole('button', { name: 'Previous map' }));
    expect(within(preview).getByRole('heading', { name: 'Invasion' })).toBeInTheDocument();
    expect(within(preview).getByRole('img', { name: 'Invasion map preview' }).getAttribute('src')).toMatch(/mw2-map-invasion\.webp/);
  });

  it('hides inline map cycle buttons for guests in a room', async () => {
    serve(makeRoom(false));
    open('/arcade/mw2/mw2-a1b2c3');

    const preview = await screen.findByRole('region', { name: 'Selected match' });
    expect(within(preview).queryByRole('button', { name: 'Next map' })).toBeNull();
    expect(within(preview).queryByRole('button', { name: 'Previous map' })).toBeNull();
  });

  it('shows Task Force 141 vs Spetsnaz factions in team modes, FFA header in Free-for-All, mini calling card on your row, and SFX toggle', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');

    const roster = await screen.findByRole('region', { name: 'Pre-Game Lobby' });
    expect(within(roster).getByText('Task Force 141')).toBeInTheDocument();
    expect(within(roster).getAllByText('TF141').length).toBeGreaterThan(0);
    expect(within(roster).getAllByText('Spetsnaz').length).toBeGreaterThan(1);
    expect(roster.querySelector('.mw2-faction-spetsnaz .mw2-faction-name')).toHaveTextContent('Spetsnaz');

    // Mini calling card applied behind your own row
    const myRow = roster.querySelector('.mw2-roster-row.is-me');
    expect(myRow).toHaveClass('mw2-roster-card');
    expect(myRow).toHaveClass('mw2-card-theme-task-force');

    // SFX toggle in left rail persists in localStorage
    const nav = screen.getByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    const sfxBtn = within(nav).getByRole('button', { name: 'SFX On' });
    expect(sfxBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(sfxBtn);
    expect(within(nav).getByRole('button', { name: 'SFX Muted' })).toHaveAttribute('aria-pressed', 'false');
    expect(localStorage.getItem('arcade.mw2.sfx.v1')).toBe('0');
    fireEvent.click(within(nav).getByRole('button', { name: 'SFX Muted' }));
    expect(within(nav).getByRole('button', { name: 'SFX On' })).toHaveAttribute('aria-pressed', 'true');
    expect(localStorage.getItem('arcade.mw2.sfx.v1')).toBe('1');

    // Switch to Free-for-All and confirm FFA header replaces team split
    fireEvent.click(screen.getByRole('tab', { name: 'Map & Mode' }));
    const modeGroup = await screen.findByRole('radiogroup', { name: 'Game mode' });
    fireEvent.click(within(modeGroup).getByRole('radio', { name: /Free-for-All/i }));
    fireEvent.click(screen.getByRole('tab', { name: 'Lobby' }));

    const ffaRoster = await screen.findByRole('region', { name: 'Pre-Game Lobby' });
    expect(within(ffaRoster).getByText('Free-for-All · Every operator for themselves')).toBeInTheDocument();
    expect(within(ffaRoster).queryByText('Task Force 141')).toBeNull();
  });

  it('renders all 10 forged metallic Killstreak badges, 22 real .webp Calling Cards, and 23 2009 MW2 Challenge .webp Emblems', async () => {
    expect(Object.keys(CALLSIGN_CARD_IMAGES)).toHaveLength(22);
    expect(new Set(Object.values(CALLSIGN_CARD_IMAGES)).size).toBe(22);
    expect(Object.keys(CALLSIGN_EMBLEM_IMAGES)).toHaveLength(23);
    expect(new Set(Object.values(CALLSIGN_EMBLEM_IMAGES)).size).toBe(23);
    expect(Object.keys(KILLSTREAK_IMAGES)).toHaveLength(10);
    expect(new Set(Object.values(KILLSTREAK_IMAGES)).size).toBe(10);

    serve(makeRoom(true));
    open('/arcade/mw2');

    // Top Player Identity Strip renders real .webp Calling Card, forged metallic Emblem, and Prestige 0 Commander star.
    const callsignBar = await screen.findByRole('region', { name: 'Your callsign and loadout' });
    const headerCardArt = callsignBar.querySelector('img.mw2-card-art');
    expect(headerCardArt?.getAttribute('src')).toMatch(/mw2-card-task-force\.webp/);
    const headerEmblemImg = callsignBar.querySelector('img.mw2-emblem-img');
    expect(headerEmblemImg?.getAttribute('src')).toMatch(/mw2-emblem-skull\.webp/);
    const commanderBadgeImg = callsignBar.querySelector('.mw2-prestige-commander img.mw2-prestige-img');
    expect(commanderBadgeImg?.getAttribute('src')).toMatch(/mw2-emblem-star\.webp/);

    // Pre-Game Lobby Roster rows for both the player and classic MW2 bots show real .webp Calling Card art + forged metallic Emblems.
    const roster = screen.getByRole('region', { name: 'Pre-Game Lobby' });
    const myRow = roster.querySelector('.mw2-roster-row.is-me');
    expect(myRow.querySelector('img.mw2-roster-card-art')?.getAttribute('src')).toMatch(/mw2-card-task-force\.webp/);
    expect(myRow.querySelector('img.mw2-emblem-img')?.getAttribute('src')).toMatch(/mw2-emblem-skull\.webp/);
    const botCardSrcs = [...roster.querySelectorAll('.mw2-roster-row.is-bot img.mw2-roster-card-art')].map((img) => img.getAttribute('src'));
    const botEmblemSrcs = [...roster.querySelectorAll('.mw2-roster-row.is-bot img.mw2-emblem-img')].map((img) => img.getAttribute('src'));
    expect(botCardSrcs).toHaveLength(11);
    expect(botEmblemSrcs).toHaveLength(11);
    for (const src of botCardSrcs) expect(src).toMatch(/mw2-card-[a-z0-9-]+\.webp/);
    for (const src of botEmblemSrcs) expect(src).toMatch(/mw2-emblem-[a-z0-9-]+\.webp/);

    fireEvent.click(screen.getByRole('tab', { name: 'Killstreaks' }));
    const streaksPanel = await screen.findByRole('region', { name: 'Killstreaks' });
    expect(streaksPanel.querySelectorAll('.mw2-streak-connector.is-lit')).toHaveLength(2);
    expect(streaksPanel.querySelector('svg')).toBeNull();

    const timelineBadgeSrcs = [...streaksPanel.querySelectorAll('.mw2-streak-timeline .mw2-ks-badge-slot img.mw2-ks-badge-img')].map((img) => img.getAttribute('src'));
    expect(timelineBadgeSrcs).toHaveLength(3);
    expect(timelineBadgeSrcs[0]).toMatch(/mw2-ks-uav\.webp/);
    expect(timelineBadgeSrcs[1]).toMatch(/mw2-emblem-harrier\.webp/);
    expect(timelineBadgeSrcs[2]).toMatch(/mw2-emblem-radiation\.webp/);

    const streakCardBadgeSrcs = [...streaksPanel.querySelectorAll('.mw2-streak-card .mw2-ks-badge-slot img.mw2-ks-badge-img')].map((img) => img.getAttribute('src'));
    expect(streakCardBadgeSrcs).toHaveLength(10);
    expect(new Set(streakCardBadgeSrcs).size).toBe(10);
    for (const src of streakCardBadgeSrcs) expect(src).toMatch(/mw2-(ks|emblem)-[a-z0-9-]+\.webp/);

    fireEvent.click(screen.getByRole('tab', { name: 'Callsign' }));
    const callsignPanel = await screen.findByRole('region', { name: 'Callsign' });
    expect(within(callsignPanel).getByRole('heading', { name: 'Calling Card Title (22)' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('heading', { name: 'Tactical Emblem (23)' })).toBeInTheDocument();

    const heroCard = callsignPanel.querySelector('.mw2-callsign-card-lg');
    expect(heroCard).toHaveClass('mw2-callsign-banner');
    expect(heroCard.querySelector('img.mw2-card-art')?.getAttribute('src')).toMatch(/mw2-card-task-force\.webp/);
    expect(heroCard.querySelector('img.mw2-emblem-img')?.getAttribute('src')).toMatch(/mw2-emblem-skull\.webp/);

    const titleGroup = within(callsignPanel).getByRole('group', { name: 'Calling card titles' });
    const titleButtons = within(titleGroup).getAllByRole('button');
    expect(titleButtons).toHaveLength(22);
    expect(titleGroup.querySelector('.mw2-title-scrim')).toBeNull();
    const cardArtSrcs = titleButtons.map((btn) => {
      expect(btn.className).toMatch(/\bmw2-card-theme-[a-z0-9-]+\b/);
      const img = btn.querySelector('img.mw2-card-art');
      expect(img).not.toBeNull();
      expect(img.getAttribute('src')).toMatch(/mw2-card-[a-z0-9-]+\.webp/);
      return img.getAttribute('src');
    });
    expect(new Set(cardArtSrcs).size).toBe(22);
    expect(within(callsignPanel).getByRole('button', { name: 'AC-130 ABOVE' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('button', { name: 'INTERVENTION' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('button', { name: 'GHOST 141' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('button', { name: 'PRESTIGE MASTER' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('button', { name: 'ALL PRO' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('button', { name: 'TETRIS FRIENDS' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('button', { name: 'JOINT OPS' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('button', { name: 'BLUNT TRAUMA' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('button', { name: 'GOLD DEAGLE' })).toBeInTheDocument();
    expect(within(callsignPanel).getByRole('button', { name: 'SPINNING 10TH' })).toBeInTheDocument();

    const emblemGroup = within(callsignPanel).getByRole('group', { name: 'Tactical emblems' });
    const emblemButtons = within(emblemGroup).getAllByRole('button');
    expect(emblemButtons).toHaveLength(23);
    expect(emblemGroup.querySelector('svg')).toBeNull();
    const emblemArtSrcs = emblemButtons.map((btn) => {
      const img = btn.querySelector('img.mw2-emblem-img');
      expect(img).not.toBeNull();
      expect(img.getAttribute('src')).toMatch(/mw2-emblem-[a-z0-9-]+\.webp/);
      return img.getAttribute('src');
    });
    expect(new Set(emblemArtSrcs).size).toBe(23);
    expect(within(emblemGroup).getByRole('button', { name: 'Spinning 10th' })).toBeInTheDocument();
    expect(within(emblemGroup).getByRole('button', { name: 'Ghost Mask' })).toBeInTheDocument();
    expect(within(emblemGroup).getByRole('button', { name: 'Gold Deagle' })).toBeInTheDocument();
    expect(within(emblemGroup).getByRole('button', { name: 'Claymore' })).toBeInTheDocument();
    expect(within(emblemGroup).getByRole('button', { name: 'Riot Shield' })).toBeInTheDocument();
    expect(within(emblemGroup).getByRole('button', { name: 'C4 Pack' })).toBeInTheDocument();
    expect(within(emblemGroup).getByRole('button', { name: 'Heartbeat Sensor' })).toBeInTheDocument();
    expect(within(emblemGroup).getByRole('button', { name: 'Tactical Nuke' })).toBeInTheDocument();

    // Selecting new Calling Cards & Spinning 10th Emblem updates hero preview immediately.
    fireEvent.click(within(callsignPanel).getByRole('button', { name: 'JOINT OPS' }));
    fireEvent.click(within(emblemGroup).getByRole('button', { name: 'Spinning 10th' }));
    expect(heroCard.querySelector('img.mw2-card-art')?.getAttribute('src')).toMatch(/mw2-card-joint-ops\.webp/);
    expect(heroCard.querySelector('img.mw2-emblem-img')?.getAttribute('src')).toMatch(/mw2-emblem-spinning-10th\.webp/);
    expect(heroCard.querySelector('img.mw2-emblem-img')).toHaveClass('mw2-emblem-spin');

    fireEvent.click(within(callsignPanel).getByRole('button', { name: 'BLUNT TRAUMA' }));
    fireEvent.click(within(emblemGroup).getByRole('button', { name: 'Ghost Mask' }));
    expect(heroCard.querySelector('img.mw2-card-art')?.getAttribute('src')).toMatch(/mw2-card-blunt-trauma\.webp/);
    expect(heroCard.querySelector('img.mw2-emblem-img')?.getAttribute('src')).toMatch(/mw2-emblem-ghost-mask\.webp/);
  });

  it('renders real studio .webp weapon renders for all 13 primaries/secondaries and persists camo, special grenade, deathstreak, and Pro Perks', async () => {
    // Verify all 13 studio .webp weapon renders are uniquely mapped.
    const allWeaponAssets = [...Object.values(PRIMARY_WEAPON_IMAGES), ...Object.values(SECONDARY_WEAPON_IMAGES)];
    expect(Object.keys(PRIMARY_WEAPON_IMAGES)).toHaveLength(8);
    expect(Object.keys(SECONDARY_WEAPON_IMAGES)).toHaveLength(5);
    expect(new Set(allWeaponAssets).size).toBe(13);

    serve(makeRoom(true));
    open('/arcade/mw2');

    fireEvent.click(await screen.findByRole('tab', { name: 'Create a Class' }));
    const classPanel = await screen.findByRole('region', { name: 'Create a Class' });
    expect(classPanel.querySelectorAll('select')).toHaveLength(0);
    expect(classPanel.querySelector('.mw2-weapon-svg')).toBeNull();

    // Default Class 1: ACR uses real mw2-weapon-acr.webp (never a sniper silhouette) and SPAS-12 secondary preview.
    const primaryImg = within(classPanel).getByRole('img', { name: 'ACR studio weapon render' });
    expect(primaryImg.getAttribute('src')).toMatch(/mw2-weapon-acr\.webp/);
    expect(primaryImg.getAttribute('src')).not.toMatch(/intervention/i);
    const secondaryImg = within(classPanel).getByRole('img', { name: 'SPAS-12 secondary studio render' });
    expect(secondaryImg.getAttribute('src')).toMatch(/mw2-weapon-spas12\.webp/);

    // Switch primary to Intervention and secondary to Desert Eagle.
    fireEvent.click(within(within(classPanel).getByRole('group', { name: 'Primary Weapon' })).getByRole('button', { name: /Intervention/i }));
    expect(within(classPanel).getByRole('img', { name: 'Intervention studio weapon render' }).getAttribute('src')).toMatch(/mw2-weapon-intervention\.webp/);
    fireEvent.click(within(within(classPanel).getByRole('group', { name: 'Secondary' })).getByRole('button', { name: /Desert Eagle/i }));
    expect(within(classPanel).getByRole('img', { name: 'Desert Eagle secondary studio render' }).getAttribute('src')).toMatch(/mw2-weapon-deagle\.webp/);

    // Select Weapon Camo, Special Grenade, Deathstreak, and Pro Perks.
    fireEvent.click(within(within(classPanel).getByRole('group', { name: 'Weapon Camo' })).getByRole('button', { name: /Red Tiger/i }));
    expect(classPanel.querySelector('[data-camo="red-tiger"]')).not.toBeNull();

    fireEvent.click(within(within(classPanel).getByRole('group', { name: 'Special Grenade' })).getByRole('button', { name: 'Stun Grenade x2' }));
    fireEvent.click(within(within(classPanel).getByRole('group', { name: 'Deathstreak' })).getByRole('button', { name: /Martyrdom/i }));

    // All 12 perk cards render illustrated .webp Perk badges with ZERO inline SVGs, and Pro Perk toggles persist.
    expect(Object.keys(PERK_IMAGES)).toHaveLength(12);
    expect(new Set(Object.values(PERK_IMAGES)).size).toBe(12);
    const perksBoard = classPanel.querySelector('.mw2-perks-board');
    expect(perksBoard.querySelectorAll('svg')).toHaveLength(0);
    const perkImgs = [...perksBoard.querySelectorAll('.mw2-perk-card .mw2-perk-badge-slot img.mw2-perk-badge-img')].map((img) => img.getAttribute('src'));
    expect(perkImgs).toHaveLength(12);
    expect(new Set(perkImgs).size).toBe(12);
    for (const src of perkImgs) expect(src).toMatch(/mw2-perk-[a-z0-9-]+\.webp/);

    const perk1Pro = within(classPanel).getByRole('button', { name: 'Perk 1 Pro' });
    fireEvent.click(perk1Pro);
    expect(perk1Pro).toHaveAttribute('aria-pressed', 'true');
    expect(perksBoard.querySelectorAll('.mw2-perk-tier-blue .mw2-perk-badge-slot.is-pro')).toHaveLength(4);

    const stored = JSON.parse(localStorage.getItem('arcade.mw2.loadout.v1:u-host'));
    expect(stored.classes[0].primary).toBe('Intervention');
    expect(stored.classes[0].secondary).toBe('Desert Eagle');
    expect(stored.classes[0].camo).toBe('red-tiger');
    expect(stored.classes[0].specialGrenade).toBe('Stun Grenade x2');
    expect(stored.classes[0].deathstreak).toBe('Martyrdom');
    expect(stored.classes[0].perk1Pro).toBe(true);
  });

  it('supports Barracks Prestige 0-10 badges, career stats on launch, and classic MW2 Accolades', async () => {
    serve(makeRoom(true));
    const navigateTo = open('/arcade/mw2');

    fireEvent.click(await screen.findByRole('tab', { name: 'Barracks' }));
    const barracksPanel = await screen.findByRole('region', { name: 'Barracks' });
    expect(within(barracksPanel).getByText('Nuke Ready')).toBeInTheDocument();
    expect(within(barracksPanel).getByText('1v1 Rust Veteran')).toBeInTheDocument();
    expect(within(barracksPanel).getByText('World Tour')).toBeInTheDocument();

    const prestigeGroup = within(barracksPanel).getByRole('group', { name: 'Prestige insignia' });
    expect(within(prestigeGroup).getAllByRole('button')).toHaveLength(11);
    fireEvent.click(within(prestigeGroup).getByRole('button', { name: '10th Prestige' }));
    expect(within(barracksPanel).getByText('10th Prestige Master')).toBeInTheDocument();
    expect(barracksPanel.querySelector('.mw2-prestige-10')).not.toBeNull();
    expect(barracksPanel.querySelector('.mw2-prestige-10 img.mw2-prestige-img')?.getAttribute('src')).toMatch(/mw2-emblem-prestige10\.webp/);
    expect(barracksPanel.querySelector('[data-accolade="prestige-legend"]')).toHaveAttribute('data-unlocked', 'true');

    // Return to Lobby: top identity strip and roster reflect 10th Prestige Gold Skull.
    fireEvent.click(screen.getByRole('tab', { name: 'Lobby' }));
    const callsignBar = await screen.findByRole('region', { name: 'Your callsign and loadout' });
    expect(within(callsignBar).getByText('10th Prestige')).toBeInTheDocument();
    expect(callsignBar.querySelector('.mw2-prestige-10')).not.toBeNull();
    expect(callsignBar.querySelector('.mw2-prestige-10 img.mw2-prestige-img')?.getAttribute('src')).toMatch(/mw2-emblem-prestige10\.webp/);

    // Launch a match on Rust -> records local career stats & unlocks 1v1 Rust Veteran + Squad Host.
    const nav = screen.getByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    const startBtn = within(nav).getByRole('button', { name: 'Start Match' });
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));

    const stored = JSON.parse(localStorage.getItem('arcade.mw2.loadout.v1:u-host'));
    expect(stored.barracks.prestige).toBe(10);
    expect(stored.barracks.matchesLaunched).toBe(1);
    expect(stored.barracks.mapsPlayed).toContain('mp_rust');
    expect(stored.barracks.lastMap).toBe('mp_rust');
  });

  it('inspects clicked roster operators in Player Intel, shifts dynamic stage backdrop, and applies/disables Classic MW2 Presets', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');

    // Dynamic stage tracks selected map.
    const stage = document.querySelector('.mw2-stage');
    expect(stage).toHaveAttribute('data-stage-map', 'mp_rust');

    // Click Spetsnaz bot persona Makarov_RU in Pre-Game Lobby -> Player Intel Card updates.
    const roster = await screen.findByRole('region', { name: 'Pre-Game Lobby' });
    const spetsnazGroup = roster.querySelector('.mw2-faction-spetsnaz');
    expect(within(spetsnazGroup).getByText('Makarov_RU')).toBeInTheDocument();
    expect(within(roster.querySelector('.mw2-faction-tf141')).getByText('Ghost_141')).toBeInTheDocument();

    fireEvent.click(within(roster).getByRole('button', { name: /Makarov_RU/i }));
    const intel = screen.getByRole('region', { name: 'Player Intel' });
    expect(within(intel).getByText('AC-130 ABOVE')).toBeInTheDocument();
    expect(intel.querySelector('img.mw2-card-art')?.getAttribute('src')).toMatch(/mw2-card-ac130-above\.webp/);
    expect(intel.querySelector('img.mw2-emblem-img')?.getAttribute('src')).toMatch(/mw2-emblem-ac130\.webp/);
    expect(within(intel).getByText('[USSR]')).toBeInTheDocument();
    expect(within(intel).getByText(/10th Prestige · Lv 70/)).toBeInTheDocument();
    expect(within(intel).getByText(/FAMAS \(Fall\)/)).toBeInTheDocument();

    // One-click Classic MW2 Preset updates map, mode, bots, and dynamic stage.
    const presetGroup = screen.getByRole('group', { name: 'Classic MW2 presets' });
    fireEvent.click(within(presetGroup).getByRole('button', { name: /Favela Domination/i }));
    const preview = screen.getByRole('region', { name: 'Selected match' });
    expect(within(preview).getByRole('heading', { name: 'Favela' })).toBeInTheDocument();
    expect(within(preview).getByText('Domination · 8 Hardened bots · 1 player')).toBeInTheDocument();
    expect(within(preview).getByText('Barber Shop · Soccer Field · Rooftops · Butcher Alley')).toBeInTheDocument();
    expect(document.querySelector('.mw2-stage')).toHaveAttribute('data-stage-map', 'mp_favela');

    // All 16 maps have 4 tactical callouts.
    expect(MW2_MAPS).toHaveLength(16);
    for (const m of MW2_MAPS) {
      expect(m.callouts).toHaveLength(4);
    }

    // Expanded Web Audio SFX helpers (including countdown ticks & ambient bed) run safely without throwing in jsdom.
    expect(() => {
      playEquip();
      playMapCycle();
      playPrestige();
      playCountdownTick(false);
      playCountdownTick(true);
      startAmbientBed();
      stopAmbientBed();
    }).not.toThrow();
  });

  it('loads real Tetris Friends pixel .gif avatars, defaults untouched profiles to Arcade avatar, syncs PUT /callsign, and renders peer callsigns', async () => {
    // Legacy fake tetris emblem IDs migrate cleanly to fallback without locking emblemCustomized.
    const migrated = normalizeMw2Loadout({ callsign: { emblemId: 'tetris-tspin', titleId: 'tetris-friends', clanTag: 'tf' } });
    expect(migrated.callsign).toEqual({
      clanTag: 'TF',
      titleId: 'tetris-friends',
      emblemId: 'skull',
      emblemCustomized: false,
    });

    const syncedRoom = makeRoom(true, {
      members: [
        { user_id: 'u-host', name: 'Ghost', is_host: true, ready: true, local_players: 1, connected: false, callsign: null },
        {
          user_id: 'u-other',
          name: 'Soap',
          is_host: false,
          ready: true,
          local_players: 1,
          connected: false,
          callsign: {
            title_id: 'gold-deagle',
            emblem_id: 'tf:7.gif',
            clan_tag: 'FZE',
            prestige: 10,
            rank: 70,
          },
        },
      ],
    });

    serve(syncedRoom, {
      pkg: { avatar_base: '/avatars/', avatars: ['1.gif', '7.gif', '12.gif', '42.gif'] },
      player: { avatar: '12.gif' },
    });

    open('/arcade/mw2/mw2-a1b2c3');

    // Untouched profile defaults to player's Cozy Arcade pixel .gif avatar (tf:12.gif) in the Callsign bar & roster.
    const callsignBar = await screen.findByRole('region', { name: 'Your callsign and loadout' });
    await waitFor(() => {
      expect(callsignBar.querySelector('img.mw2-emblem-pixel')?.getAttribute('src')).toBe('https://api.example.test/avatars/12.gif');
    });

    // Another human room member's synced callsign (Calling Card + Tetris pixel .gif avatar + [CLAN] tag + 10th Prestige) renders in the roster & Player Intel.
    const roster = screen.getByRole('region', { name: 'Pre-Game Lobby' });
    const soapBtn = within(roster).getByRole('button', { name: /\[FZE\] Soap/i });
    const soapRow = soapBtn.closest('li');
    expect(soapRow.querySelector('img.mw2-roster-card-art')?.getAttribute('src')).toMatch(/mw2-card-gold-deagle\.webp/);
    expect(soapRow.querySelector('img.mw2-emblem-pixel')?.getAttribute('src')).toBe('https://api.example.test/avatars/7.gif');
    expect(soapRow.querySelector('.mw2-prestige-10')).not.toBeNull();

    fireEvent.click(soapBtn);
    const intel = screen.getByRole('region', { name: 'Player Intel' });
    expect(within(intel).getByText('GOLD DEAGLE')).toBeInTheDocument();
    expect(intel.querySelector('img.mw2-emblem-pixel')?.getAttribute('src')).toBe('https://api.example.test/avatars/7.gif');
    expect(within(intel).getByText('[FZE]')).toBeInTheDocument();

    // Callsign tab opens with 2-way Tetris Friends / MW2 Challenge toggle, highlights Arcade profile avatar, and picking tf:42.gif syncs via PUT /callsign.
    fireEvent.click(screen.getByRole('tab', { name: 'Callsign' }));
    const callsignPanel = await screen.findByRole('region', { name: 'Callsign' });
    const categoryGroup = within(callsignPanel).getByRole('group', { name: 'Emblem category' });
    expect(within(categoryGroup).getByRole('button', { name: 'Tetris Friends (4)' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(categoryGroup).getByRole('button', { name: 'MW2 Challenge (23)' })).toHaveAttribute('aria-pressed', 'false');

    const tetrisGroup = within(callsignPanel).getByRole('group', { name: 'Tetris Friends avatars' });
    expect(within(tetrisGroup).getByRole('button', { name: 'Tetris Avatar 12 (Arcade)' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(tetrisGroup).getByRole('button', { name: 'Tetris Avatar 42' }));

    await waitFor(() => {
      expect(calls).toContainEqual([
        'PUT',
        'mw2/rooms/mw2-a1b2c3/callsign',
        {
          title_id: 'task-force',
          emblem_id: 'tf:42.gif',
          clan_tag: '',
          prestige: 0,
          rank: 70,
        },
      ]);
    });

    // Switching to MW2 Challenge sub-tab reveals all 23 challenge emblems.
    fireEvent.click(within(categoryGroup).getByRole('button', { name: 'MW2 Challenge (23)' }));
    const mw2EmblemGroup = within(callsignPanel).getByRole('group', { name: 'Tactical emblems' });
    expect(within(mw2EmblemGroup).getAllByRole('button')).toHaveLength(23);
  });

  it('disables Classic MW2 Presets cleanly for non-host guests in a room', async () => {
    serve(makeRoom(false));
    open('/arcade/mw2/mw2-a1b2c3');

    const presetGroup = await screen.findByRole('group', { name: 'Classic MW2 presets' });
    const buttons = within(presetGroup).getAllByRole('button');
    expect(buttons).toHaveLength(5);
    for (const btn of buttons) {
      expect(btn).toBeDisabled();
    }
  });

  it('serializes all verified IW4 TU6 loadout slugs into the 19-field engine CSV and passes loadout + bot_names in fragment only', async () => {
    expect(MW2_BOT_PERSONA_NAMES).toEqual([
      'Ghost_141',
      'Soap_MacTavish',
      'Capt_Price',
      'Makarov_RU',
      'Yuri_Spetsnaz',
      'Viktor_Z',
      'Roach_TF141',
      'Gaz_SAS',
      'Shepherd_6',
      'Nikolai_RU',
      'Frost_Delta',
      'Sandman_01',
      'Grinch_TF',
      'Truck_TF',
      'Ozone_141',
      'Archer_TF',
      'Toad_TF',
    ]);

    // Default Class 1 (Assault: ACR + Red Dot Sight, SPAS-12, Semtex, Flashbang x2, Sleight of Hand, Stopping Power, Commando, Painkiller, UAV/Harrier/Nuke, Prestige 0)
    const defaultCsv = serializeMw2EngineLoadout(null);
    const defaultFields = defaultCsv.split(',');
    expect(defaultFields).toHaveLength(19);
    expect(defaultCsv).toBe(
      'Assault,masada,reflex,none,none,spas12,grip,none,none,semtex_mp,flash_grenade,specialty_fastreload,specialty_bulletdamage,specialty_extendedmelee,specialty_combathigh,uav,harrier_airstrike,nuke,0',
    );

    // Custom class with comma/quote/semicolon sanitization, 15-char cap, custom camo/perks/killstreaks/prestige
    const customCsv = serializeMw2EngineLoadout({
      activeClassIndex: 1,
      classes: [
        {},
        {
          name: 'Quick, "Scope";1v1',
          primary: 'Intervention',
          attachment: 'Holographic',
          camo: 'fall',
          secondary: 'M93 Raffica',
          equipment: 'Throwing Knife',
          specialGrenade: 'Stun Grenade x2',
          deathstreak: 'Martyrdom',
          perk1: 'Marathon',
          perk2: 'Cold-Blooded',
          perk3: 'Ninja',
        },
      ],
      killstreaks: ['care_package', 'pavelow', 'chopper'],
      barracks: { prestige: 10 },
    });
    expect(customCsv.split(',')).toHaveLength(19);
    expect(customCsv).toBe(
      'Quick Scope1v1,cheytac,eotech,none,orange_fall,beretta393,none,none,none,throwingknife_mp,concussion_grenade,specialty_marathon,specialty_coldblooded,specialty_heartbreaker,specialty_grenadepulldeath,airdrop,helicopter_flares,helicopter_minigun,10',
    );
    expect(serializeMw2EngineLoadout({ activeClassIndex: 0, classes: [{ name: 'QuickScopeSniper99' }] }).split(',')[0]).toBe('QuickScopeSnipe');

    // Verify every single remaining primary, attachment, camo, secondary, lethal, tactical, perk, deathstreak, and killstreak slug.
    const comboChecks = [
      [{ primary: 'UMP45', attachment: 'FMJ', camo: 'blue-tiger', secondary: 'Desert Eagle', equipment: 'Frag', specialGrenade: 'Smoke Grenade x1', perk1: 'Scavenger', perk2: 'Lightweight', perk3: 'Steady Aim', deathstreak: 'Copycat' }, ['predator', 'airstrike'], 'ump45', 'fmj', 'blue_tiger', 'deserteagle', 'frag_grenade_mp', 'smoke_grenade', 'specialty_scavenger', 'specialty_lightweight', 'specialty_bulletaccuracy', 'specialty_copycat', 'predator_missile', 'precision_airstrike', 'none'],
      [{ primary: 'SCAR-H', attachment: 'Silencer', camo: 'red-tiger', secondary: 'G18', equipment: 'Claymore', specialGrenade: 'Flashbang x2', perk1: 'Bling', perk2: 'Hardline', perk3: 'SitRep', deathstreak: 'Final Stand' }, ['airdrop', 'ac130'], 'scar', 'silencer', 'red_tiger', 'glock', 'claymore_mp', 'flash_grenade', 'specialty_bling', 'specialty_hardline', 'specialty_detectexplosive', 'specialty_finalstand', 'airdrop_mega', 'ac130', 'none'],
      [{ primary: 'FAMAS', attachment: 'Extended Mags', camo: 'woodland', secondary: 'AA-12', equipment: 'Semtex', specialGrenade: 'Flashbang x2', perk1: 'Sleight of Hand', perk2: 'Stopping Power', perk3: 'Commando', deathstreak: 'Painkiller' }, [], 'famas', 'xmags', 'woodland', 'aa12', 'semtex_mp', 'flash_grenade', 'specialty_fastreload', 'specialty_bulletdamage', 'specialty_extendedmelee', 'specialty_combathigh', 'none', 'none', 'none'],
      [{ primary: 'M4A1', attachment: 'Thermal', camo: 'arctic', secondary: 'SPAS-12', equipment: 'Semtex', specialGrenade: 'Flashbang x2', perk1: 'Sleight of Hand', perk2: 'Stopping Power', perk3: 'Commando', deathstreak: 'Painkiller' }, ['uav'], 'm4', 'thermal', 'arctic', 'spas12', 'semtex_mp', 'flash_grenade', 'specialty_fastreload', 'specialty_bulletdamage', 'specialty_extendedmelee', 'specialty_combathigh', 'uav', 'none', 'none'],
      [{ primary: 'TAR-21', attachment: 'Red Dot Sight', camo: 'digital', secondary: 'SPAS-12', equipment: 'Semtex', specialGrenade: 'Flashbang x2', perk1: 'Sleight of Hand', perk2: 'Stopping Power', perk3: 'Commando', deathstreak: 'Painkiller' }, ['uav'], 'tavor', 'reflex', 'digital', 'spas12', 'semtex_mp', 'flash_grenade', 'specialty_fastreload', 'specialty_bulletdamage', 'specialty_extendedmelee', 'specialty_combathigh', 'uav', 'none', 'none'],
      [{ primary: 'MP5K', attachment: 'Red Dot Sight', camo: 'urban', secondary: 'SPAS-12', equipment: 'Semtex', specialGrenade: 'Flashbang x2', perk1: 'Sleight of Hand', perk2: 'Stopping Power', perk3: 'Commando', deathstreak: 'Painkiller' }, ['uav'], 'mp5k', 'reflex', 'urban', 'spas12', 'semtex_mp', 'flash_grenade', 'specialty_fastreload', 'specialty_bulletdamage', 'specialty_extendedmelee', 'specialty_combathigh', 'uav', 'none', 'none'],
    ];
    for (const [cls, streaks, primary, attach1, camo, secondary, lethal, tactical, p1, p2, p3, ds, s1, s2, s3] of comboChecks) {
      const parts = serializeMw2EngineLoadout({ activeClassIndex: 0, classes: [cls], killstreaks: streaks }).split(',');
      expect(parts).toHaveLength(19);
      expect([parts[1], parts[2], parts[4], parts[5], parts[9], parts[10], parts[11], parts[12], parts[13], parts[14], parts[15], parts[16], parts[17]]).toEqual([
        primary, attach1, camo, secondary, lethal, tactical, p1, p2, p3, ds, s1, s2, s3,
      ]);
    }

    // Launch via Start Match puts loadout and first 6 bot persona names strictly in the hash fragment, never in query string.
    serve(makeRoom(true));
    const navigateTo = open('/arcade/mw2');
    const nav = await screen.findByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    const startBtn = within(nav).getByRole('button', { name: 'Start Match' });
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));

    const launched = new URL(navigateTo.mock.calls[0][0]);
    expect(launched.search).not.toContain('loadout');
    expect(launched.search).not.toContain('bot_names');
    expect(launched.search).not.toContain('Ghost_141');
    const hash = new URLSearchParams(launched.hash.slice(1));
    expect(hash.get('loadout')).toBe(defaultCsv);
    expect(launched.search).not.toContain('classes');
    expect(launched.search).not.toContain('SMG');
    expect(hash.get('classes')).toBe(serializeMw2EngineAllClasses(null));
    expect(hash.get('bot_names')).toBe(MW2_BOT_PERSONA_NAMES.slice(0, 6).join(','));
  });

  it('serializes all 5 custom classes in slot order, whichever class is active', () => {
    const all = serializeMw2EngineAllClasses(null);
    expect(all.split(';')).toEqual([
      'Assault,masada,reflex,none,none,spas12,grip,none,none,semtex_mp,flash_grenade,specialty_fastreload,specialty_bulletdamage,specialty_extendedmelee,specialty_combathigh,uav,harrier_airstrike,nuke,0',
      'Sniper,cheytac,fmj,none,orange_fall,deserteagle,tactical,none,none,throwingknife_mp,concussion_grenade,specialty_fastreload,specialty_bulletdamage,specialty_bulletaccuracy,specialty_copycat,uav,harrier_airstrike,nuke,0',
      'SMG Rush,ump45,silencer,none,blue_tiger,glock,akimbo,none,none,semtex_mp,concussion_grenade,specialty_marathon,specialty_lightweight,specialty_heartbreaker,specialty_combathigh,uav,harrier_airstrike,nuke,0',
      'Heavy,scar,xmags,none,woodland,aa12,xmags,none,none,claymore_mp,smoke_grenade,specialty_scavenger,specialty_bulletdamage,specialty_detectexplosive,specialty_grenadepulldeath,uav,harrier_airstrike,nuke,0',
      'Stealth,famas,silencer,none,urban,beretta393,akimbo,none,none,frag_grenade_mp,flash_grenade,specialty_bling,specialty_coldblooded,specialty_heartbreaker,specialty_finalstand,uav,harrier_airstrike,nuke,0',
    ]);

    // Class names cannot add a field or a class, and a blank name falls back to its own slot number.
    const custom = { ...defaultMw2Loadout(), activeClassIndex: 3 };
    custom.classes[1] = { ...custom.classes[1], name: 'A;B,"C"' };
    custom.classes[4] = { ...custom.classes[4], name: ' ' };
    const entries = serializeMw2EngineAllClasses(custom).split(';');
    expect(entries.map((entry) => entry.split(',').length)).toEqual([19, 19, 19, 19, 19]);
    expect(entries.map((entry) => entry.split(',')[0])).toEqual(['Assault', 'ABC', 'SMG Rush', 'Heavy', 'Class 5']);
    expect(serializeMw2EngineLoadout(custom)).toBe(entries[3]);
  });

  it('validates secondary attachments per weapon and serializes their exact sattach1 slugs', () => {
    const slugs = {
      None: 'none',
      Grip: 'grip',
      Akimbo: 'akimbo',
      'Tactical Knife': 'tactical',
      'Red Dot Sight': 'reflex',
      Silencer: 'silencer',
      FMJ: 'fmj',
      'Extended Mags': 'xmags',
      Holographic: 'eotech',
    };
    const sattach1 = (cls) => serializeMw2EngineLoadout({ activeClassIndex: 0, classes: [cls] }).split(',')[6];
    for (const secondary of Object.keys(SECONDARY_ATTACHMENTS_BY_WEAPON)) {
      for (const secondaryAttachment of getSecondaryAttachments(secondary)) {
        expect(sattach1({ secondary, secondaryAttachment })).toBe(slugs[secondaryAttachment]);
        expect(SECONDARY_ATTACHMENT_SPECS[secondaryAttachment].summary).toBeTruthy();
      }
    }

    // Saves from before secondary attachments, and combinations the weapon does not support, become None.
    expect(sattach1({ secondary: 'G18' })).toBe('none');
    expect(sattach1({ secondary: 'Desert Eagle', secondaryAttachment: 'Grip' })).toBe('none');
    expect(normalizeMw2Loadout({ classes: [{ secondary: 'G18' }] }).classes[0].secondaryAttachment).toBe('None');

    const defaults = defaultMw2Loadout();
    expect(normalizeMw2Loadout(defaults)).toEqual(defaults);
    expect(Object.fromEntries(defaults.classes.map((cls) => [cls.secondary, cls.secondaryAttachment]))).toEqual({
      'SPAS-12': 'Grip',
      'Desert Eagle': 'Tactical Knife',
      G18: 'Akimbo',
      'AA-12': 'Extended Mags',
      'M93 Raffica': 'Akimbo',
    });
  });

  it('picks secondary attachments in Create a Class, resets unsupported ones, and launches with sattach1', async () => {
    serve(makeRoom(true));
    const navigateTo = open('/arcade/mw2');
    fireEvent.click(await screen.findByRole('tab', { name: 'Create a Class' }));
    const classPanel = await screen.findByRole('region', { name: 'Create a Class' });
    const pickSecondary = (name) => fireEvent.click(
      within(within(classPanel).getByRole('group', { name: 'Secondary' })).getByRole('button', { name }),
    );
    const attachments = () => within(within(classPanel).getByRole('group', { name: 'Secondary Attachment' }));
    const pressed = () => attachments().getAllByRole('button', { pressed: true }).map((b) => b.querySelector('strong').textContent);
    const preview = within(classPanel).getByLabelText('Secondary weapon studio preview');

    expect(pressed()).toEqual(['Grip']);
    expect(preview).toHaveTextContent('+ Grip');
    expect(attachments().queryByRole('button', { name: /Akimbo/ })).toBeNull();

    // G18 has no Grip, so it resets; then G18 and Desert Eagle both allow Akimbo, so it stays.
    pickSecondary(/G18/);
    expect(pressed()).toEqual(['None']);
    expect(preview).not.toHaveTextContent('+');
    fireEvent.click(attachments().getByRole('button', { name: /Akimbo/ }));
    expect(preview).toHaveTextContent('+ Akimbo');
    pickSecondary(/Desert Eagle/);
    expect(pressed()).toEqual(['Akimbo']);
    expect(attachments().getAllByRole('button')).toHaveLength(4);
    fireEvent.click(attachments().getByRole('button', { name: /Tactical Knife/ }));
    expect(attachments().getByRole('button', { name: /Tactical Knife/ })).toHaveTextContent('Fast Melee');

    pickSecondary(/SPAS-12/);
    expect(pressed()).toEqual(['None']);
    pickSecondary(/Desert Eagle/);
    fireEvent.click(attachments().getByRole('button', { name: /Tactical Knife/ }));
    expect(JSON.parse(localStorage.getItem('arcade.mw2.loadout.v1:u-host')).classes[0].secondaryAttachment).toBe('Tactical Knife');

    const nav = await screen.findByRole('complementary', { name: 'Modern Warfare 2 navigation' });
    const startBtn = within(nav).getByRole('button', { name: 'Start Match' });
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const hash = new URLSearchParams(new URL(navigateTo.mock.calls[0][0]).hash.slice(1));
    expect(hash.get('loadout').split(',').slice(5, 8)).toEqual(['deserteagle', 'tactical', 'none']);
  });

  it('decodes PNG frames and detects healthy gameplay, pitch-black sky, monochrome frames, and HUD smear trails', () => {
    const makeSolid = (w, h, r, g, b) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = r;
        rgba[i * 4 + 1] = g;
        rgba[i * 4 + 2] = b;
        rgba[i * 4 + 3] = 255;
      }
      return encodePngRgba(w, h, rgba);
    };

    // Healthy desert Rust frame (warm sky + colored ground)
    const w = 32;
    const h = 32;
    const healthyRgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = (y * w + x) * 4;
        const sky = y < 8;
        healthyRgba[idx] = sky ? 130 : 185;
        healthyRgba[idx + 1] = sky ? 165 : 150;
        healthyRgba[idx + 2] = sky ? 215 : 105;
        healthyRgba[idx + 3] = 255;
      }
    }
    const healthyPng = encodePngRgba(w, h, healthyRgba);
    const decoded = decodePngRgba(healthyPng);
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    const healthyStats = analyzeFramePixels(healthyPng);
    expect(healthyStats.isGameplayHealthy).toBe(true);
    expect(healthyStats.isPreMatchSkyHealthy).toBe(true);
    expect(healthyStats.meanLuma).toBeGreaterThan(35);
    expect(healthyStats.skyLuma).toBeGreaterThan(35);
    expect(healthyStats.channelSpread).toBeGreaterThan(8);

    // Monochrome grey frame fails channelSpread > 8
    const monoStats = analyzeFramePixels(makeSolid(w, h, 120, 120, 120));
    expect(monoStats.channelSpread).toBe(0);
    expect(monoStats.isGameplayHealthy).toBe(false);

    // Pitch-black frame fails both gameplay health and pre-match sky check
    const blackPng = makeSolid(w, h, 2, 2, 2);
    const blackStats = analyzeFramePixels(blackPng);
    expect(blackStats.isGameplayHealthy).toBe(false);
    expect(blackStats.isPreMatchSkyHealthy).toBe(false);

    // Smear sequence: frame 1 paints bright HUD stripe on black background; frame 2 keeps old stripe + paints a second stripe (additive no-clear smear!)
    const f1 = new Uint8Array(w * h * 4);
    const f2 = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      f1[i * 4 + 3] = 255;
      f2[i * 4 + 3] = 255;
    }
    // Paint sky dimly > 12 so we specifically test the additive trail detector (not just black sky)
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = (y * w + x) * 4;
        f1[idx] = f1[idx + 1] = f1[idx + 2] = 15;
        f2[idx] = f2[idx + 1] = f2[idx + 2] = 15;
      }
    }
    for (let y = 12; y < 16; y += 1) {
      for (let x = 4; x < 28; x += 1) {
        const idx = (y * w + x) * 4;
        f1[idx] = 240; f1[idx + 1] = 200; f1[idx + 2] = 90;
        f2[idx] = 240; f2[idx + 1] = 200; f2[idx + 2] = 90;
      }
    }
    for (let y = 16; y < 20; y += 1) {
      for (let x = 4; x < 28; x += 1) {
        const idx = (y * w + x) * 4;
        f2[idx] = 240; f2[idx + 1] = 200; f2[idx + 2] = 90;
      }
    }
    const smearResult = analyzeSmearSequence([encodePngRgba(w, h, f1), encodePngRgba(w, h, f2)]);
    expect(smearResult.smeared).toBe(true);
    expect(smearResult.reason).toContain('hud_smear_trail');

    // Clean sequence of healthy frames passes smear check
    const cleanResult = analyzeSmearSequence([healthyPng, healthyPng]);
    expect(cleanResult.smeared).toBe(false);
    expect(cleanResult.reason).toBe('clean');
  });
});

describe('Mw2Lobby keyboard shortcuts', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    currentSession = DEFAULT_SESSION;
  });
  const selected = () => screen.getAllByRole('tab', { selected: true }).map((tab) => tab.textContent);

  it('switches sections with [ and ], and goes back to the Lobby with Escape', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');
    await screen.findByRole('tab', { name: 'Lobby' });
    const press = (key, init = {}, target = document.body) => fireEvent.keyDown(target, { key, ...init });

    press('Escape');
    expect(selected()).toEqual(['Lobby']);
    press(']');
    expect(selected()).toEqual(['Map & Mode']);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Map & Mode' })).toHaveFocus());
    press(']', { ctrlKey: true });
    press(']', { metaKey: true });
    press(']', { altKey: true });
    press(']', { repeat: true });
    expect(selected()).toEqual(['Map & Mode']);
    press('Escape');
    expect(selected()).toEqual(['Lobby']);
    press('[');
    expect(selected()).toEqual(['PC App']);
    press(']');
    expect(selected()).toEqual(['Lobby']);

    fireEvent.click(screen.getByRole('tab', { name: 'Callsign' }));
    const input = (await screen.findAllByRole('textbox'))[0];
    press('Escape', {}, input);
    press(']', {}, input);
    expect(selected()).toEqual(['Callsign']);
  });

  it('lists the match keys and the menu keys on separate Controls cards', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');
    fireEvent.click(await screen.findByRole('tab', { name: 'Controls' }));
    expect(await screen.findByRole('heading', { name: 'In-Game Controls' })).toBeInTheDocument();
    const menus = screen.getByRole('region', { name: 'Home Screen & Menu Navigation' });
    for (const text of ['Arrow Keys / WASD', 'Enter / Space', 'Esc / Backspace', 'Q / E or [ / ]', 'F9']) {
      expect(within(menus).getByText(text)).toBeInTheDocument();
    }
  });
});

describe('Mw2Lobby background cache', () => {
  const TITLE = 'Modern Warfare 2 background cache';
  const chromium = (value) => Object.defineProperty(navigator, 'userAgentData', { configurable: true, value });
  const mints = () => calls.filter(([, path]) => path === 'mw2/fridge/token');
  const tell = (iframe, data, { origin = 'https://api.example.test', source = iframe.contentWindow } = {}) => (
    fireEvent(window, new MessageEvent('message', { origin, source, data: { type: 'cozy-mw2-preload', map: 'mp_rust', wasmReady: false, cachedMb: 0, totalMb: 0, done: false, ...data } }))
  );

  beforeEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    currentSession = DEFAULT_SESSION;
    chromium({ brands: [] });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); delete navigator.userAgentData; delete navigator.connection; });

  it('caches the selected map in a hidden frame and shows how far it is', async () => {
    serve(makeRoom(true));
    open('/arcade/mw2');
    await screen.findByText('Ready to play');
    expect(screen.queryByTitle(TITLE)).toBeNull();
    const iframe = await screen.findByTitle(TITLE, {}, { timeout: 4000 });
    expect(iframe.getAttribute('src')).toBe('https://api.example.test/arcade/mw2/web/preload?map=mp_rust#fridge_token=mw2f.early.sig');
    expect(iframe).toHaveAttribute('aria-hidden', 'true');
    expect(iframe).toHaveAttribute('tabindex', '-1');

    tell(iframe, { cachedMb: 84, totalMb: 123 }, { origin: 'https://evil.example.test' });
    tell(iframe, { cachedMb: 84, totalMb: 123 }, { source: window });
    tell(iframe, { cachedMb: '84', totalMb: 123 });
    tell(iframe, { cachedMb: 84, totalMb: 123, map: 'mp_terminal' });
    tell(iframe, { cachedMb: 84, totalMb: 123, type: 'other' });
    expect(screen.queryByText(/Caching|cached/)).toBeNull();
    tell(iframe, { cachedMb: 84.2, totalMb: 122.9 });
    expect(screen.getByText('Caching Rust · 84 / 123 MB')).toBeInTheDocument();
    tell(iframe, { cachedMb: 90, totalMb: 122.9, wasmReady: true, done: true });
    expect(screen.queryByText(/Caching|cached/)).toBeNull();
    tell(iframe, { cachedMb: 122.9, totalMb: 122.9, wasmReady: true, done: true });
    expect(screen.getByText('Rust cached · Fast launch')).toBeInTheDocument();
  });

  it('keeps one token for every map, and for the launch, which removes the frame', async () => {
    const room = makeRoom(true);
    serve(room);
    const navigateTo = open('/arcade/mw2');
    const first = await screen.findByTitle(TITLE, {}, { timeout: 4000 });
    tell(first, { cachedMb: 1, totalMb: 2 });
    fireEvent.click(screen.getByRole('button', { name: /next map/i }));
    expect(screen.queryByTitle(TITLE)).toBeNull();
    expect(screen.queryByText(/Caching/)).toBeNull();
    const second = await screen.findByTitle(TITLE, {}, { timeout: 4000 });
    expect(second.getAttribute('src')).not.toContain('mp_rust');
    expect(mints()).toHaveLength(1);

    fireEvent.click(screen.getAllByRole('button', { name: /start match/i })[0]);
    await waitFor(() => expect(screen.queryByTitle(TITLE)).toBeNull());
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const hash = new URLSearchParams(new URL(navigateTo.mock.calls[0][0]).hash.slice(1));
    expect(hash.get('fridge_token')).toBe('mw2f.early.sig');
    expect(hash.get('web_game_url')).toBe(room.fridge.game_url);
    await vi.advanceTimersByTimeAsync(3000);
    expect(screen.queryByTitle(TITLE)).toBeNull();
    expect(mints()).toHaveLength(1);
  });

  it('launches with the room token when the early one would run out in the match', async () => {
    serve(makeRoom(true));
    minted.expires_at = Date.now() / 1000 + 3600;
    const navigateTo = open('/arcade/mw2');
    await screen.findByTitle(TITLE, {}, { timeout: 4000 });
    fireEvent.click(screen.getAllByRole('button', { name: /start match/i })[0]);
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    expect(navigateTo.mock.calls[0][0]).toContain('fridge_token=mw2f.token.sig');
  });

  it('comes back when the launch fails', async () => {
    serve(makeRoom(true));
    const ok = fetch;
    vi.stubGlobal('fetch', vi.fn((url, init) => (
      url.endsWith('/mw2/rooms') && init?.method === 'POST' ? Promise.resolve(Response.json({ detail: 'Full.' }, { status: 409 })) : ok(url, init)
    )));
    open('/arcade/mw2');
    await screen.findByTitle(TITLE, {}, { timeout: 4000 });
    fireEvent.click(screen.getAllByRole('button', { name: /start match/i })[0]);
    await waitFor(() => expect(screen.queryByTitle(TITLE)).toBeNull());
    expect(await screen.findByTitle(TITLE, {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('downloads nothing ahead on a phone, with data saver, or without the game files', async () => {
    const stays = async () => {
      open('/arcade/mw2');
      await screen.findAllByRole('tab');
      await vi.advanceTimersByTimeAsync(3000);
      expect(screen.queryByTitle(TITLE)).toBeNull();
      expect(mints()).toEqual([]);
      cleanup();
    };
    serve(makeRoom(true));
    chromium({ brands: [], mobile: true });
    await stays();
    chromium({ brands: [] });
    Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } });
    await stays();
    delete navigator.connection;
    fridgeStatus = { ready: false, libraries: [] };
    await stays();
  });
});
