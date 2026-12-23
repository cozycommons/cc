import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = { user: { id: 'u-host' }, access_token: 'jwt' };
const supabase = { auth: { getSession: async () => ({ data: { session } }) } };
vi.mock('../contexts/SupabaseContext', () => ({ useSupabase: () => ({ supabase }) }));
vi.mock('./useArcadeSession.js', () => ({ useArcadeSession: () => session }));
vi.mock('../api', () => ({ getUrl: () => 'https://api.example.test' }));

import Mw3Lobby from './Mw3Lobby.jsx';
import { MAX_LEVEL, levelFor, progressFor, readProfile, xpForLevel } from './mw3Progress.js';

const LAUNCH = { kind: 'web_bundle', game: 'mw2', launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.me' };

function makeRoom(isHost) {
  return {
    code: 'mw3-dome-a1b2c3', status: 'waiting', is_host: isHost, max_players: 8, member_count: 2,
    settings: { map: 'mp_dome', map_label: 'Dome', mode: 'war', mode_label: 'Team Deathmatch', bots: 6 },
    members: [
      { user_id: isHost ? 'u-host' : 'u-other', name: 'Price', is_host: true, connected: false },
      { user_id: isHost ? 'u-other' : 'u-host', name: 'Soap', is_host: false, connected: false },
    ],
    relay: { url: 'wss://api.example.test/arcade/relay/mw3-dome-a1b2c3', ticket: 'or.ticket.sig' },
  };
}

let calls;
let rooms;
let profile;
function serve(room) {
  calls = [];
  rooms = [];
  profile = { rev: 0, files: {} };
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    const path = url.replace('https://api.example.test/arcade/', '');
    calls.push([method, path, body && JSON.parse(body)]);
    if (path === 'mw3/rooms' && method === 'GET') return Response.json({ rooms });
    if (path === 'mw3/meta') return Response.json({ maps: [{ id: 'mp_dome', label: 'Dome' }, { id: 'mp_seatown', label: 'Seatown' }], modes: [{ id: 'dm', label: 'Free-for-all' }, { id: 'war', label: 'Team Deathmatch' }], max_bots: 10, max_players: 8 });
    if (path === 'web-profiles/mw2' && method === 'GET') return Response.json(profile);
    if (path === 'web-profiles/mw2') {
      const sent = JSON.parse(body);
      if (sent.base_rev !== profile.rev) return Response.json({ error: 'conflict' }, { status: 409 });
      profile = { rev: profile.rev + 1, files: sent.files };
      return Response.json(profile);
    }
    if (path === 'sessions') return Response.json(LAUNCH);
    if (path.startsWith('mw3/')) return room ? Response.json(room) : Response.json({ detail: 'Modern Warfare 3 room not found or closed.' }, { status: 404 });
    return Response.json({});
  }));
}

function open(path) {
  const navigateTo = vi.fn();
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route path="/arcade/mw3/:code?" element={<Mw3Lobby navigateTo={navigateTo} />} /></Routes>
    </MemoryRouter>,
  );
  return navigateTo;
}

async function launched(isHost) {
  serve(makeRoom(isHost));
  const navigateTo = open('/arcade/mw3/mw3-dome-a1b2c3');
  fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
  await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
  expect(calls).toContainEqual(['POST', 'mw3/rooms/mw3-dome-a1b2c3/launch', undefined]);
  const url = new URL(navigateTo.mock.calls[0][0]);
  return { url, query: Object.fromEntries(url.searchParams), hash: Object.fromEntries(new URLSearchParams(url.hash.slice(1))) };
}

describe('Mw3Lobby', () => {
  beforeEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

  it('goes from the chosen match straight into the game with one Play, and remembers the choice', async () => {
    serve(makeRoom(true));
    const navigateTo = open('/arcade/mw3');
    fireEvent.click(await screen.findByRole('radio', { name: 'Seatown' }));
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'dm' } });
    fireEvent.change(screen.getByLabelText('Bots'), { target: { value: '3' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const settings = { map: 'mp_seatown', mode: 'dm', bots: 3 };
    expect(calls).toContainEqual(['POST', 'mw3/rooms', settings]);
    expect(calls).toContainEqual(['POST', 'mw3/rooms/mw3-dome-a1b2c3/start', undefined]);
    expect(JSON.parse(localStorage.getItem('arcade.mw3.match'))).toEqual(settings);
  });

  it('plays again in the room you already host instead of opening a second one', async () => {
    serve(makeRoom(true));
    rooms = [{ ...makeRoom(false), code: 'mw3-dome-friend' }, makeRoom(true)];
    const navigateTo = open('/arcade/mw3');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(calls).toContainEqual(['PATCH', 'mw3/rooms/mw3-dome-a1b2c3', { map: 'mp_dome', mode: 'war', bots: 6 }]);
    expect(calls.some(([method, path]) => method === 'POST' && path === 'mw3/rooms')).toBe(false);
  });

  it('opens a room for friends without starting the match', async () => {
    serve(makeRoom(true));
    const navigateTo = open('/arcade/mw3');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Invite friends' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Invite friends' }));
    expect(await screen.findByRole('button', { name: 'Copy invite link' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/Invite link copied|\/arcade\/mw3\/mw3-dome-a1b2c3/);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('shows the saved level and lets you pick only unlocked weapons', async () => {
    serve(makeRoom(true));
    const save = (value) => ({ 'save/profile.json': btoa(JSON.stringify(value)) });
    profile = { rev: 4, files: { ...save({ version: 1, xp: 1200, primary: null }), 'save/other': 'eA==' } };
    open('/arcade/mw3');
    expect(await screen.findByText('Level 2')).toBeTruthy();
    expect(screen.getByText('Level 3 unlocks Missile strike')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Loadout' }));
    const acr = await screen.findByRole('radio', { name: /ACR/ });
    expect(acr.getAttribute('aria-disabled') === 'true' || acr.disabled).toBe(true);
    profile = { rev: 5, files: { ...save({ version: 1, xp: 1400, primary: null }), 'save/other': 'eA==' } };
    fireEvent.click(screen.getByRole('radio', { name: /AK47/ }));
    await waitFor(() => expect(profile.rev).toBe(6));
    expect(JSON.parse(atob(profile.files['save/profile.json']))).toEqual({ version: 1, xp: 1400, primary: 'iw5_ak47_mp' });
    expect(profile.files['save/other']).toBe('eA==');
  });

  it('starts the match for the host with the room settings, and keeps tokens out of the query', async () => {
    const { url, query, hash } = await launched(true);
    expect(query).toEqual({ play: '1', room: 'mw3-dome-a1b2c3', map: 'mp_dome', gametype: 'war', bots: '6', name: 'Price' });
    expect(hash).toEqual({
      profile: 'wp.me', fridge_api: '/arcade/w/wl.tok/arcade/mw2/fridge',
      relay: 'wss://api.example.test/arcade/relay/mw3-dome-a1b2c3', relay_ticket: 'or.ticket.sig', role: 'host',
    });
    expect(url.search).not.toContain('ticket');
    expect(calls.some(([method, path]) => method === 'POST' && path.endsWith('/start'))).toBe(true);
  });

  it('gets the map files ready as soon as the room opens', async () => {
    serve(makeRoom(false));
    open('/arcade/mw3/mw3-dome-a1b2c3');
    await waitFor(() => expect(calls).toContainEqual(['POST', 'mw3/warm', { map: 'mp_dome' }]), { timeout: 3000 });
  });

  it('joins a friend as a guest without starting the match or adding bots', async () => {
    const { query, hash } = await launched(false);
    expect([query.bots, query.name, hash.role]).toEqual(['0', 'Soap', 'guest']);
    expect(calls.some(([, path]) => path.endsWith('/start'))).toBe(false);
  });

  it('puts a kicked player back only when they ask', async () => {
    serve(makeRoom(false));
    const answer = fetch;
    let kicked = true;
    vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
      if (url.endsWith('/join')) kicked = false;
      if (kicked && url.includes('/mw3/rooms/')) {
        return Response.json({ detail: { code: 'arcade_room.kicked', message: 'The host removed you from this room.' } }, { status: 403 });
      }
      return answer(url, options);
    }));
    open('/arcade/mw3/mw3-dome-a1b2c3');
    expect(await screen.findByText('The host removed you from this room.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Join again' }));
    expect(await screen.findByRole('button', { name: 'Leave room' })).toBeTruthy();
    expect(calls).toContainEqual(['POST', 'mw3/rooms/mw3-dome-a1b2c3/join', undefined]);
  });

  it('says when the room has closed', async () => {
    serve(null);
    open('/arcade/mw3/mw3-dome-gone11');
    expect(await screen.findByRole('heading', { name: 'This room closed' })).toBeTruthy();
  });
});

describe('Modern Warfare 3 levels', () => {
  it('matches the game: 500 XP for level 2, then more for each level up to 20', () => {
    expect([2, 3, 4, 20].map(xpForLevel)).toEqual([500, 1500, 3000, 95000]);
    expect([0, 499, 500, 1499, 95000, 10_000_000].map(levelFor)).toEqual([1, 1, 2, 2, MAX_LEVEL, MAX_LEVEL]);
    expect(progressFor({ xp: 95000, primary: null })).toMatchObject({ level: 20, fraction: 1, left: 0, next: [] });
  });

  it('falls back to the first weapon and to level 1 when the save is missing or damaged', () => {
    expect(readProfile({ 'save/profile.json': 'not base64!' })).toBeNull();
    expect(readProfile({ 'save/profile.json': btoa('{"version":2,"xp":9}') })).toBeNull();
    expect(progressFor(null).held.id).toBe('iw5_m4_mp');
    expect(progressFor({ xp: 0, primary: 'iw5_mp5_mp' }).held.id).toBe('iw5_m4_mp');
  });
});
