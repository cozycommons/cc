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
function serve(room) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    const path = url.replace('https://api.example.test/arcade/', '');
    calls.push([method, path, body && JSON.parse(body)]);
    if (path === 'mw3/rooms' && method === 'GET') return Response.json({ rooms: [] });
    if (path === 'mw3/meta') return Response.json({ maps: [{ id: 'mp_dome', label: 'Dome' }, { id: 'mp_seatown', label: 'Seatown' }], modes: [{ id: 'dm', label: 'Free-for-all' }, { id: 'war', label: 'Team Deathmatch' }], max_bots: 10, max_players: 8 });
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
  beforeEach(() => vi.unstubAllGlobals());

  it('opens a room with the chosen map, mode and bots', async () => {
    serve(makeRoom(true));
    open('/arcade/mw3');
    await waitFor(() => expect(calls.some(([, path]) => path === 'mw3/meta')).toBe(true));
    fireEvent.change(await screen.findByLabelText('Map'), { target: { value: 'mp_seatown' } });
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'dm' } });
    fireEvent.change(screen.getByLabelText('Bots'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open room' }));
    expect(await screen.findByText('Copy invite link')).toBeTruthy();
    expect(calls).toContainEqual(['POST', 'mw3/rooms', { map: 'mp_seatown', mode: 'dm', bots: 3 }]);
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

  it('says when the room has closed', async () => {
    serve(null);
    open('/arcade/mw3/mw3-dome-gone11');
    expect(await screen.findByRole('heading', { name: 'This room closed' })).toBeTruthy();
  });
});
