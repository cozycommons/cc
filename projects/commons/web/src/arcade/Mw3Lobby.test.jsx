import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const session = { user: { id: 'u-host' }, access_token: 'jwt' };
const supabase = { auth: { getSession: async () => ({ data: { session } }) } };
vi.mock('../contexts/SupabaseContext', () => ({ useSupabase: () => ({ supabase }) }));
vi.mock('./useArcadeSession.js', () => ({ useArcadeSession: () => session }));
vi.mock('../api', () => ({ getUrl: () => 'https://api.example.test' }));

import Mw3Lobby from './Mw3Lobby.jsx';
import { MAX_LEVEL, levelFor, progressFor, readProfile, xpForLevel } from './mw3Progress.js';

const LAUNCH = { kind: 'web_bundle', game: 'mw2', launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.me' };

/** Runs the page's own timers ahead in small steps until `check` holds, instead of waiting for them. */
async function skipUntil(check) {
  for (let step = 0; step < 60 && !check(); step += 1) await act(() => vi.advanceTimersByTimeAsync(100));
}

afterEach(() => vi.useRealTimers());

function makeRoom(isHost) {
  return {
    code: 'mw3-dome-a1b2c3', status: 'waiting', is_host: isHost, max_players: 8, member_count: 2,
    settings: { map: 'mp_dome', map_label: 'Dome', mode: 'war', mode_label: 'Team Deathmatch', bots: 6, bot_skill: 'hard', bot_skill_label: 'Hard' },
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
let recent;
let skills;
let mw2Maps;
function serve(room) {
  calls = [];
  rooms = [];
  profile = { rev: 0, files: {} };
  recent = [];
  mw2Maps = [];
  skills = [{ id: 'easy', label: 'Easy' }, { id: 'normal', label: 'Normal' }, { id: 'hard', label: 'Hard' }];
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    const path = url.replace('https://api.example.test/arcade/', '');
    calls.push([method, path, body && JSON.parse(body)]);
    if (path === 'mw3/rooms' && method === 'GET') return Response.json({ rooms });
    if (path === 'mw3/meta') return Response.json({ maps: [{ id: 'mp_dome', label: 'Dome' }, { id: 'mp_seatown', label: 'Seatown' }, ...mw2Maps], modes: [{ id: 'dm', label: 'Free-for-all' }, { id: 'war', label: 'Team Deathmatch' }], bot_skills: skills, max_bots: 10, max_players: 8 });
    if (path === 'web-profiles/mw2' && method === 'GET') return Response.json(profile);
    if (path === 'web-profiles/mw2') {
      const sent = JSON.parse(body);
      if (sent.base_rev !== profile.rev) return Response.json({ error: 'conflict' }, { status: 409 });
      profile = { rev: profile.rev + 1, files: sent.files };
      return Response.json(profile);
    }
    if (path === 'matches?game=mw2') return Response.json({ recent, best_by_map: [] });
    if (path === 'sessions') return Response.json(LAUNCH);
    if (path.startsWith('mw3/')) return room ? Response.json(room) : Response.json({ detail: 'Modern Warfare 3 room not found or closed.' }, { status: 404 });
    return Response.json({});
  }));
}

function open(path) {
  const navigateTo = vi.fn();
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/arcade/mw3/:code?" element={<Mw3Lobby key="mw3" navigateTo={navigateTo} />} />
        <Route path="/arcade/mw2/:code?" element={<Mw3Lobby key="mw2" game="mw2" navigateTo={navigateTo} />} />
      </Routes>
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

  it('lists aiming and holding breath alongside sprint', async () => {
    serve(null);
    open('/arcade/mw3');
    fireEvent.click(await screen.findByRole('tab', { name: 'Controls' }));
    expect((await screen.findByText('Aim')).nextElementSibling).toHaveTextContent('Right click');
    expect(screen.getByText('Hold breath while scoped').nextElementSibling).toHaveTextContent('Shift');
    expect(screen.getByText('Sprint').nextElementSibling).toHaveTextContent('Shift');
  });

  it('shows how the last match went', async () => {
    serve(null);
    recent = [
      { id: 'm-2', result: 'won', map_label: 'Dome', mode_label: 'Team Deathmatch', score: 1200, kills: 12, deaths: 0, extras: { streak: 5, xp: 1700 } },
      { id: 'm-1', result: 'lost', map_label: 'Seatown', mode_label: 'Free-for-all', score: 100, kills: 1, deaths: 9, extras: {} },
    ];
    open('/arcade/mw3');
    const card = await screen.findByRole('region', { name: 'Last match' });
    expect(card).toHaveTextContent('Last match: Victory');
    expect(card).toHaveTextContent('Dome · Team Deathmatch');
    expect(card).toHaveTextContent('Kills / deaths12 / 0Score1,200Best streak5XP earned1,700');
    expect(screen.getByRole('link', { name: 'All your matches' })).toHaveAttribute('href', '/arcade/profile');
  });

  it('gives Modern Warfare 2 its own page, maps and rooms', async () => {
    serve(null);
    mw2Maps = [{ id: 'mp_afghan', label: 'Afghan', note: 'Modern Warfare 2' }, { id: 'mp_rust', label: 'Rust', note: 'Modern Warfare 2' }];
    const inRoom = (code, map, label) => ({ code, member_count: 1, max_players: 8, settings: { map, map_label: label, mode_label: 'Team Deathmatch' } });
    rooms = [inRoom('mw3-rust-a1b2c3', 'mp_rust', 'Rust'), inRoom('mw3-dome-a1b2c3', 'mp_dome', 'Dome')];
    open('/arcade/mw2');
    expect(await screen.findByRole('radio', { name: 'Rust' })).toBeChecked();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Modern Warfare 2');
    expect(screen.getByText('Call of Duty · Experimental')).toBeInTheDocument();
    expect(screen.getByText(/doesn’t feel like the original game yet/)).toBeInTheDocument();
    expect(screen.getAllByRole('radio').map((tile) => tile.textContent)).toEqual(['Afghan', 'Rust']);
    expect(screen.getByText(/no map sounds, smoke or breakable glass yet/)).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Join' }).map((link) => link.getAttribute('href'))).toEqual(['/arcade/mw2/mw3-rust-a1b2c3']);
  });

  it('keeps Modern Warfare 2 maps off the Modern Warfare 3 page, unless its room is on one', async () => {
    serve(null);
    mw2Maps = [{ id: 'mp_rust', label: 'Rust', note: 'Modern Warfare 2' }];
    localStorage.setItem('arcade.mw3.match', JSON.stringify({ map: 'mp_rust', mode: 'war', bots: 6 }));
    const page = render(<MemoryRouter><Mw3Lobby /></MemoryRouter>);
    expect(await screen.findByRole('radio', { name: 'Dome' })).toBeChecked();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled());
    expect(screen.queryByRole('radio', { name: /Rust/ })).toBeNull();
    page.unmount();

    const room = makeRoom(true);
    room.settings = { ...room.settings, map: 'mp_rust', map_label: 'Rust' };
    serve(room);
    mw2Maps = [{ id: 'mp_rust', label: 'Rust', note: 'Modern Warfare 2' }];
    open('/arcade/mw3/mw3-rust-a1b2c3');
    expect(await screen.findByRole('radio', { name: 'Rust Modern Warfare 2' })).toBeChecked();
  });

  it('says how to get Modern Warfare 2 maps, and starts nothing without one', async () => {
    serve(null);
    open('/arcade/mw2');
    expect(await screen.findByRole('heading', { name: 'Add your maps first' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Invite friends' })).toBeDisabled();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/Modern Warfare 3/)).toBeNull();
  });

  it('launches a Modern Warfare 2 map and remembers which game it was', async () => {
    const room = makeRoom(true);
    room.settings = { ...room.settings, map: 'mp_rust', map_label: 'Rust' };
    serve(room);
    mw2Maps = [{ id: 'mp_rust', label: 'Rust', note: 'Modern Warfare 2' }];
    const navigateTo = open('/arcade/mw2/mw3-rust-a1b2c3');
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const { searchParams } = new URL(navigateTo.mock.calls[0][0]);
    expect(searchParams.get('map')).toBe('mp_rust');
    expect(searchParams.get('lobby')).toBe('mw2');
    expect(JSON.parse(localStorage.getItem('arcade.recent'))[0].id).toBe('mw2-maps');
  });

  it('tells a guest who does not have the map', async () => {
    const room = makeRoom(false);
    room.settings = { ...room.settings, map: 'mp_rust', map_label: 'Rust' };
    serve(room);
    open('/arcade/mw3/mw3-rust-a1b2c3');
    expect(await screen.findByText(/not in your Cozy Fridge/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
  });

  it('calls an abandoned match unfinished', async () => {
    serve(null);
    recent = [{ id: 'm-1', result: null, map_label: 'Dome', mode_label: 'Free-for-all', score: 0, kills: 0, deaths: 2, extras: {} }];
    open('/arcade/mw3');
    const card = await screen.findByRole('region', { name: 'Last match' });
    expect(card).toHaveTextContent('Last match: Not finished');
    expect(card).toHaveTextContent('Kills / deaths0 / 2');
    expect(card).not.toHaveTextContent('XP earned');
  });

  it('goes from the chosen match straight into the game with one Play, and remembers the choice', async () => {
    serve(makeRoom(true));
    const navigateTo = open('/arcade/mw3');
    fireEvent.click(await screen.findByRole('radio', { name: 'Seatown' }));
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'dm' } });
    fireEvent.change(screen.getByLabelText('Bots'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Bot difficulty'), { target: { value: 'easy' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const settings = { map: 'mp_seatown', mode: 'dm', bots: 3, bot_skill: 'easy' };
    expect(calls).toContainEqual(['POST', 'mw3/rooms', settings]);
    expect(calls).toContainEqual(['POST', 'mw3/rooms/mw3-dome-a1b2c3/start', undefined]);
    expect(JSON.parse(localStorage.getItem('arcade.mw3.match'))).toEqual(settings);
  });

  it('still starts a match on a server that has no bot difficulty yet', async () => {
    serve(makeRoom(true));
    skills = undefined;
    const navigateTo = open('/arcade/mw3');
    await waitFor(() => expect(screen.queryByLabelText('Bot difficulty')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(calls).toContainEqual(['POST', 'mw3/rooms', { map: 'mp_dome', mode: 'war', bots: 6 }]);
  });

  it('plays again in the room you already host instead of opening a second one', async () => {
    serve(makeRoom(true));
    rooms = [{ ...makeRoom(false), code: 'mw3-dome-friend' }, makeRoom(true)];
    const navigateTo = open('/arcade/mw3');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(calls).toContainEqual(['PATCH', 'mw3/rooms/mw3-dome-a1b2c3', { map: 'mp_dome', mode: 'war', bots: 6, bot_skill: 'normal' }]);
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

  it('keeps a newer profile if a refocus request finishes late', async () => {
    serve(makeRoom(true));
    const respond = fetch;
    let finish;
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      const response = await respond(url, options);
      if (url.endsWith('/web-profiles/mw2') && !finish) {
        await new Promise((resolve) => { finish = resolve; });
      }
      return response;
    }));
    open('/arcade/mw3');
    await waitFor(() => expect(finish).toBeTruthy());
    profile = { rev: 2, files: { 'save/profile.json': btoa(JSON.stringify({ version: 1, xp: 1200 })) } };
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await screen.findByText('Level 2');
    await act(async () => finish());
    expect(screen.getByText('Level 2')).toBeTruthy();
  });

  it('starts the match for the host with the room settings, and keeps tokens out of the query', async () => {
    const { url, query, hash } = await launched(true);
    expect(query).toEqual({ play: '1', lobby: 'mw3', room: 'mw3-dome-a1b2c3', map: 'mp_dome', gametype: 'war', bots: '6', bot_skill: 'hard', name: 'Price' });
    expect(hash).toEqual({
      profile: 'wp.me', fridge_api: '/arcade/w/wl.tok/arcade/mw2/fridge',
      relay: 'wss://api.example.test/arcade/relay/mw3-dome-a1b2c3', relay_ticket: 'or.ticket.sig', role: 'host',
    });
    expect(url.search).not.toContain('ticket');
    expect(calls.some(([method, path]) => method === 'POST' && path.endsWith('/start'))).toBe(true);
  });

  it('gets the map files ready as soon as the room opens', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    serve(makeRoom(false));
    open('/arcade/mw3/mw3-dome-a1b2c3');
    await skipUntil(() => calls.some(([, path]) => path === 'mw3/warm'));
    expect(calls).toContainEqual(['POST', 'mw3/warm', { map: 'mp_dome' }]);
  });

  it('joins a friend as a guest without starting the match or adding bots', async () => {
    const { query, hash } = await launched(false);
    expect([query.bots, query.name, hash.role]).toEqual(['0', 'Soap', 'guest']);
    expect(query).not.toHaveProperty('bot_skill');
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

  it('asks for the match list again when the first try on an invite link fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      serve(makeRoom(true));
      const answer = fetch;
      let down = true;
      let asked = 0;
      vi.stubGlobal('fetch', vi.fn(async (url, options) => {
        if (url.endsWith('/mw3/meta')) {
          asked += 1;
          if (down) return Response.json({}, { status: 502 });
        }
        return answer(url, options);
      }));
      open('/arcade/mw3/mw3-dome-a1b2c3');
      await screen.findByRole('button', { name: 'Play' });
      expect(asked).toBe(1);
      down = false;
      await act(() => vi.advanceTimersByTimeAsync(4000));
      await waitFor(() => expect(asked).toBe(2));
      await act(() => vi.advanceTimersByTimeAsync(12000));
      expect(asked).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves only after the room check under way has ended, so it cannot put you back', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      serve(makeRoom(false));
      const respond = fetch;
      const order = [];
      let hold = false;
      let answer = null;
      vi.stubGlobal('fetch', vi.fn(async (url, options) => {
        if (url.endsWith('/mw3-dome-a1b2c3')) {
          order.push('check');
          if (hold) await new Promise((resolve) => { answer = resolve; });
        }
        if (url.endsWith('/leave')) order.push('leave');
        return respond(url, options);
      }));
      open('/arcade/mw3/mw3-dome-a1b2c3');
      const leave = await screen.findByRole('button', { name: 'Leave room' });
      hold = true;
      await act(() => vi.advanceTimersByTimeAsync(2000));
      order.length = 0;
      fireEvent.click(leave);
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(order).toEqual([]);
      await act(async () => answer());
      await waitFor(() => expect(order).toEqual(['leave']));
    } finally {
      vi.useRealTimers();
    }
  });

  it('never overlaps room lists or repeatedly fetches map metadata while idle', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      serve(makeRoom(true));
      const respond = fetch;
      let release;
      let lists = 0;
      vi.stubGlobal('fetch', vi.fn(async (url, options) => {
        if (url.endsWith('/mw3/rooms') && ++lists === 1) {
          await new Promise((resolve) => { release = resolve; });
          return Response.json({ detail: 'Rooms unavailable' }, { status: 503 });
        }
        return respond(url, options);
      }));
      open('/arcade/mw3');
      await waitFor(() => expect(lists).toBe(1));
      await act(() => vi.advanceTimersByTimeAsync(12000));
      expect(lists).toBe(1);
      await act(async () => release());
      expect(screen.getByRole('alert')).toHaveTextContent('Rooms unavailable');
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(calls.filter(([, path]) => path === 'mw3/meta')).toHaveLength(1);
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      expect(calls.filter(([, path]) => path === 'mw3/meta')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the launch if the page closes while the session is being issued', async () => {
    serve(makeRoom(true));
    let finish;
    let signal;
    const respond = fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (url.endsWith('/sessions')) {
        signal = options.signal;
        await new Promise((resolve) => { finish = resolve; });
      }
      return respond(url, options);
    }));
    const navigateTo = vi.fn();
    const { unmount } = render(
      <MemoryRouter initialEntries={['/arcade/mw3/mw3-dome-a1b2c3']}>
        <Routes><Route path="/arcade/mw3/:code" element={<Mw3Lobby navigateTo={navigateTo} />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    await waitFor(() => expect(finish).toBeTruthy());
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => finish());
    expect(navigateTo).not.toHaveBeenCalled();
    expect(calls.some(([, path]) => path.endsWith('/start'))).toBe(false);
  });

  it('leaves the party usable when metadata fails on an invite', async () => {
    serve(makeRoom(false));
    const respond = fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, options) => url.endsWith('/mw3/meta')
      ? Response.json({ detail: 'Maps unavailable' }, { status: 503 })
      : respond(url, options)));
    open('/arcade/mw3/mw3-dome-a1b2c3');
    const leave = await screen.findByRole('button', { name: 'Leave room' });
    expect(leave).toBeEnabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Maps unavailable');
    fireEvent.click(leave);
    await screen.findByRole('button', { name: 'Invite friends' });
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
