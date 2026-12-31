import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

import HaloLobby from './HaloLobby.jsx';

const SESSION = {
  access_token: 'supa-jwt',
  user: { id: 'u-host', is_anonymous: false },
};

/** Runs the page's own timers ahead in small steps until `check` holds, instead of waiting for them. */
async function skipUntil(check) {
  for (let step = 0; step < 60 && !check(); step += 1) await act(() => vi.advanceTimersByTimeAsync(100));
}

afterEach(() => vi.useRealTimers());

const META = {
  maps: [
    { id: 'bloodgulch', label: 'Blood Gulch' },
    { id: 'hangemhigh', label: "Hang 'Em High" },
  ],
  gametypes: [
    { id: 'slayer', label: 'Slayer' },
    { id: 'team_slayer', label: 'Team Slayer' },
  ],
  bot_skills: ['recruit', 'easy', 'normal', 'heroic', 'veteran', 'legendary'],
  server: { online: true, tick_ms_avg: 0.7 },
};

function makeRoom(overrides = {}) {
  return {
    code: 'blood-abc123',
    host_user_id: 'u-host',
    is_host: true,
    status: 'waiting',
    match_seq: 0,
    settings: {
      map: 'bloodgulch',
      map_label: 'Blood Gulch',
      gametype: 'slayer',
      gametype_label: 'Slayer',
      bots_count: 6,
      bots_skill: 'normal',
      bots_teams: 'even',
    },
    member_count: 2,
    members: [
      { user_id: 'u-host', name: 'MasterChief', ready: true, is_host: true },
      { user_id: 'u-friend', name: 'Cortana', ready: true, is_host: false },
    ],
    launch_url: null,
    server: { online: true, tick_ms_avg: 0.7 },
    ...overrides,
  };
}

describe('HaloLobby', () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    mockOnAuthStateChange.mockReset();
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('shows sign-in gate when signed out', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } });

    render(
      <MemoryRouter initialEntries={['/arcade/halo']}>
        <Routes>
          <Route path="/arcade/halo/:code?" element={<HaloLobby />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Sign in to play Halo: Combat Evolved/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /← All Games/i }).getAttribute('href')).toBe('/arcade');
  });

  it('opens a room for friends and starts everyone when the host presses Play', async () => {
    mockGetSession.mockResolvedValue({ data: { session: SESSION } });
    const waitingRoom = makeRoom();
    const startedRoom = makeRoom({
      status: 'in_progress',
      match_seq: 1,
      launch_url: 'https://play.example.test/arcade/w/wl.tok/?play=1&join=' + 'a'.repeat(64) + '&lobby=blood-abc123#profile=wp.tok',
    });

    const fetchMock = vi.fn(async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (url.endsWith('/arcade/halo/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/halo/rooms') && method === 'GET') return { ok: true, json: async () => ({ rooms: [] }) };
      if (url.endsWith('/arcade/halo/rooms') && method === 'POST') return { ok: true, json: async () => waitingRoom };
      if (url.endsWith('/arcade/halo/rooms/blood-abc123') && method === 'GET') return { ok: true, json: async () => waitingRoom };
      if (url.endsWith('/arcade/halo/rooms/blood-abc123/start') && method === 'POST') return { ok: true, json: async () => startedRoom };
      return { ok: false, json: async () => ({ detail: `Unexpected ${method} ${url}` }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const navigateTo = vi.fn();

    render(
      <MemoryRouter initialEntries={['/arcade/halo']}>
        <Routes>
          <Route path="/arcade/halo/:code?" element={<HaloLobby navigateTo={navigateTo} />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Invite friends' }));

    expect(await screen.findByRole('heading', { name: 'Party · 2 players' })).toBeTruthy();
    expect(screen.getByText('+ 6 bots')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(startedRoom.launch_url));
  });

  it('lets the host turn phone aim help off before and after opening a room', async () => {
    mockGetSession.mockResolvedValue({ data: { session: SESSION } });
    const sent = [];
    const helpOff = makeRoom({ settings: { ...makeRoom().settings, phone_aim_help: false } });
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (opts.body) sent.push({ method, body: JSON.parse(opts.body) });
      if (url.endsWith('/arcade/halo/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/halo/rooms') && method === 'GET') return { ok: true, json: async () => ({ rooms: [] }) };
      return { ok: true, json: async () => helpOff };
    }));

    render(
      <MemoryRouter initialEntries={['/arcade/halo']}>
        <Routes>
          <Route path="/arcade/halo/:code?" element={<HaloLobby navigateTo={vi.fn()} />} />
        </Routes>
      </MemoryRouter>,
    );

    const draftSetting = await screen.findByLabelText(/Phone Aim Help/i);
    expect(draftSetting.value).toBe('on');
    fireEvent.change(draftSetting, { target: { value: 'off' } });
    fireEvent.click(screen.getByRole('button', { name: 'Invite friends' }));
    await screen.findByRole('button', { name: 'Leave room' });
    expect(sent.find(({ method }) => method === 'POST').body.phone_aim_help).toBe(false);

    const roomSetting = screen.getByLabelText(/Phone Aim Help/i);
    expect(roomSetting.value).toBe('off');
    fireEvent.change(roomSetting, { target: { value: 'on' } });
    await waitFor(() => expect(sent.find(({ method }) => method === 'PATCH')?.body).toEqual({ phone_aim_help: true }));
  });

  it('lets a late friend press Play in an in-progress room', async () => {
    mockGetSession.mockResolvedValue({
      data: { session: { access_token: 'supa-jwt', user: { id: 'u-friend', is_anonymous: false } } },
    });
    const inProgress = makeRoom({
      is_host: false,
      status: 'in_progress',
      match_seq: 1,
      launch_url: 'https://play.example.test/arcade/w/wl.tok/?play=1&join=' + 'b'.repeat(64) + '&lobby=blood-abc123#profile=wp.tok',
    });

    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/halo/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/halo/rooms')) return { ok: true, json: async () => ({ rooms: [inProgress] }) };
      if (url.endsWith('/arcade/halo/rooms/blood-abc123')) return { ok: true, json: async () => inProgress };
      return { ok: false, json: async () => ({ detail: 'Unexpected' }) };
    }));
    const navigateTo = vi.fn();

    render(
      <MemoryRouter initialEntries={['/arcade/halo/blood-abc123']}>
        <Routes>
          <Route path="/arcade/halo/:code?" element={<HaloLobby navigateTo={navigateTo} />} />
        </Routes>
      </MemoryRouter>,
    );

    const joinBtn = await screen.findByRole('button', { name: 'Play' });
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(joinBtn);
    expect(navigateTo).toHaveBeenCalledWith(inProgress.launch_url);
  });

  const launchUrl = (letter) => 'https://play.example.test/arcade/w/wl.tok/?play=1&join=' + letter.repeat(64) + '#profile=wp.tok';

  function openAt(entry, { rooms = [], replies }) {
    mockGetSession.mockResolvedValue({ data: { session: SESSION } });
    const calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      const call = `${opts.method || 'GET'} ${url.split(/\/arcade\/(?:halo\/)?/)[1]}`;
      calls.push(call);
      if (call === 'GET meta') return { ok: true, json: async () => META };
      if (call === 'GET rooms') return { ok: true, json: async () => ({ rooms }) };
      const reply = typeof replies[call] === 'function' ? await replies[call](opts) : replies[call];
      if (reply) return { ok: true, json: async () => reply };
      return { ok: false, json: async () => ({ detail: `Unexpected ${call}` }) };
    }));
    const navigateTo = vi.fn();
    render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/arcade/halo/:code?" element={<HaloLobby navigateTo={navigateTo} />} />
        </Routes>
      </MemoryRouter>,
    );
    return { navigateTo, calls };
  }

  const soloSession = { game: 'halo-ce', launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' };

  it('goes straight from a play link into your own match, once, without the match server', async () => {
    localStorage.setItem('arcade.halo.match', JSON.stringify({ map: 'hangemhigh', gametype: 'team_slayer', bots_count: 12, phone_aim_help: false }));
    const { navigateTo, calls } = openAt('/arcade/halo?play=1', { replies: { 'POST sessions': soloSession } });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const url = new URL(navigateTo.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe('https://play.example.test/arcade/w/wl.tok/');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      play: '1', map: 'hangemhigh', gametype: 'team_slayer', bots: '12', skill: 'normal', teams: 'even', aimhelp: 'off',
    });
    expect(new URLSearchParams(url.hash.slice(1)).get('profile')).toBe('wp.tok');
    await screen.findByRole('button', { name: 'Play' });
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(calls.filter((call) => call.startsWith('POST'))).toEqual(['POST sessions']);
  });

  it('starts your own match while someone else is playing, and offers theirs', async () => {
    const live = makeRoom({ is_host: false, status: 'in_progress', match_seq: 3 });
    const { navigateTo, calls } = openAt('/arcade/halo', { rooms: [live], replies: { 'POST sessions': soloSession } });
    await screen.findByText(/Blood Gulch · Slayer is on right now with 2 players/);
    expect(screen.getByRole('link', { name: 'Join that match' }).getAttribute('href')).toBe('/arcade/halo/blood-abc123?play=1');
    fireEvent.change(screen.getByLabelText('On this screen'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('couch')).toBe('2');
    expect(calls.filter((call) => call.startsWith('POST'))).toEqual(['POST sessions']);
  });

  it('drops a friend with an invite link into the running match, once', async () => {
    const live = makeRoom({ is_host: false, status: 'in_progress', match_seq: 1, launch_url: launchUrl('a') });
    const { navigateTo } = openAt('/arcade/halo/blood-abc123?play=1', { replies: { 'GET rooms/blood-abc123': live } });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(live.launch_url));
    await screen.findByRole('button', { name: 'Play' });
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it('shows the lobby and the reason when a match cannot start', async () => {
    const { navigateTo } = openAt('/arcade/halo?play=1', { replies: {} });
    expect((await screen.findByRole('alert')).textContent).toMatch(/Unexpected POST sessions/);
    expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('wakes a sleeping match via POST /join when needs_relaunch is set', async () => {
    mockGetSession.mockResolvedValue({ data: { session: SESSION } });
    const relaunchedUrl = 'https://play.example.test/arcade/w/wl.tok/?play=1&join=' + 'c'.repeat(64) + '&lobby=blood-abc123&map=bloodgulch#profile=wp.tok';
    const staleRoom = makeRoom({
      status: 'in_progress',
      match_seq: 1,
      launch_url: null,
      needs_relaunch: true,
      server: { online: false, standby: true },
    });

    const fetchMock = vi.fn(async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (url.endsWith('/arcade/halo/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/halo/rooms/blood-abc123') && method === 'GET') return { ok: true, json: async () => staleRoom };
      if (url.endsWith('/arcade/halo/rooms/blood-abc123/join') && method === 'POST') {
        return { ok: true, json: async () => ({ ...staleRoom, launch_url: relaunchedUrl, needs_relaunch: false }) };
      }
      return { ok: false, json: async () => ({ detail: `Unexpected ${method} ${url}` }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const navigateTo = vi.fn();

    render(
      <MemoryRouter initialEntries={['/arcade/halo/blood-abc123']}>
        <Routes>
          <Route path="/arcade/halo/:code?" element={<HaloLobby navigateTo={navigateTo} />} />
        </Routes>
      </MemoryRouter>,
    );

    const joinBtn = await screen.findByRole('button', { name: 'Play' });
    fireEvent.click(joinBtn);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(relaunchedUrl));
  });

  it('detects connected couch controllers and syncs local_players to the room', async () => {
    mockGetSession.mockResolvedValue({ data: { session: SESSION } });
    const couchRoom = makeRoom({ total_human_players: 2 });
    const readyBodies = [];
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (url.endsWith('/arcade/halo/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/halo/rooms') && method === 'GET') return { ok: true, json: async () => ({ rooms: [] }) };
      if (url.endsWith('/arcade/halo/rooms/blood-abc123') && method === 'GET') return { ok: true, json: async () => couchRoom };
      if (url.endsWith('/arcade/halo/rooms/blood-abc123/ready') && method === 'POST') {
        readyBodies.push(JSON.parse(opts.body));
        return { ok: true, json: async () => ({ ...couchRoom, total_human_players: 4 }) };
      }
      return { ok: false, json: async () => ({ detail: `Unexpected ${method} ${url}` }) };
    }));
    const origGetGamepads = navigator.getGamepads;
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => [
        { index: 0, id: 'Xbox Wireless Controller (STANDARD GAMEPAD)', connected: true, buttons: [], axes: [] },
        { index: 1, id: 'DualSense Wireless Controller', connected: true, buttons: [], axes: [] },
      ],
    });
    try {
      render(
        <MemoryRouter initialEntries={['/arcade/halo/blood-abc123']}>
          <Routes>
            <Route path="/arcade/halo/:code?" element={<HaloLobby />} />
          </Routes>
        </MemoryRouter>,
      );

      expect(await screen.findByText(/P1 · Xbox Wireless Controller, P2 · DualSense Wireless Controller/)).toBeTruthy();
      await waitFor(() => expect(readyBodies).toContainEqual({ local_players: 2 }));
    } finally {
      Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: origGetGamepads });
    }
  });

  it('remembers the last match and sends it with the next room', async () => {
    localStorage.setItem('arcade.halo.match', JSON.stringify({ map: 'hangemhigh', gametype: 'gone', bots_count: 12, bots_skill: 'heroic' }));
    mockGetSession.mockResolvedValue({ data: { session: SESSION } });
    const posted = [];
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (opts.method === 'POST') posted.push(JSON.parse(opts.body || 'null'));
      if (url.endsWith('/arcade/halo/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/halo/rooms') && !opts.method?.startsWith('POST')) return { ok: true, json: async () => ({ rooms: [] }) };
      return { ok: true, json: async () => makeRoom() };
    }));
    render(
      <MemoryRouter initialEntries={['/arcade/halo']}>
        <Routes><Route path="/arcade/halo/:code?" element={<HaloLobby navigateTo={vi.fn()} />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Invite friends' }));
    await waitFor(() => expect(posted[0]).toEqual({
      map: 'hangemhigh', gametype: 'slayer', bots_count: 12, bots_skill: 'heroic', phone_aim_help: true, local_players: 1,
    }));
  });

  it('waits for the host, then drops a guest in', async () => {
    const waiting = makeRoom({ is_host: false });
    const live = makeRoom({ is_host: false, status: 'in_progress', match_seq: 1, launch_url: launchUrl('b') });
    const replies = { 'GET rooms/blood-abc123': waiting };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const { navigateTo } = openAt('/arcade/halo/blood-abc123', { replies });
    expect((await screen.findByRole('button', { name: 'Waiting for the host' })).disabled).toBe(true);
    expect(screen.getByText(/Waiting for MasterChief to press Play/)).toBeTruthy();
    replies['GET rooms/blood-abc123'] = live;
    await skipUntil(() => navigateTo.mock.calls.length);
    expect(navigateTo).toHaveBeenCalledWith(live.launch_url);
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it('still launches exactly once when a waiting guest refreshes their session', async () => {
    const poll = 'GET rooms/blood-abc123';
    const replies = { [poll]: makeRoom({ is_host: false }) };
    const { navigateTo, calls } = openAt('/arcade/halo/blood-abc123', { replies });
    await screen.findByRole('button', { name: 'Waiting for the host' });
    replies[poll] = makeRoom({ is_host: false, status: 'in_progress', match_seq: 1, launch_url: launchUrl('b') });
    const refresh = () => act(async () => {
      for (const [notify] of mockOnAuthStateChange.mock.calls) notify('SIGNED_IN', { ...SESSION });
    });
    await refresh();
    expect(navigateTo).toHaveBeenCalledWith(launchUrl('b'));
    await refresh();
    expect(calls.filter((call) => call === poll)).toHaveLength(3);
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it('does not counter another device’s seat changes during room polls', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const poll = 'GET rooms/blood-abc123';
      const ready = 'POST rooms/blood-abc123/ready';
      const replies = { [poll]: makeRoom(), [ready]: makeRoom() };
      const { calls } = openAt('/arcade/halo/blood-abc123', { replies });
      await screen.findByLabelText('On this screen');
      for (const count of [3, 2, 4]) {
        const next = makeRoom();
        next.members[0].local_players = count;
        replies[poll] = next;
        await act(() => vi.advanceTimersByTimeAsync(1800));
      }
      expect(calls.filter((call) => call === poll)).toHaveLength(4);
      expect(calls).not.toContain(ready);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends a return to one player after the earlier split-screen reservation finishes', async () => {
    const counts = [];
    let finish;
    const replies = {
      'GET rooms/blood-abc123': makeRoom(),
      'POST rooms/blood-abc123/ready': ({ body }) => {
        const count = JSON.parse(body).local_players;
        counts.push(count);
        const next = makeRoom();
        next.members[0].local_players = count;
        if (count === 3) return new Promise((resolve) => { finish = () => resolve(next); });
        return next;
      },
    };
    openAt('/arcade/halo/blood-abc123', { replies });
    const screens = await screen.findByLabelText('On this screen');
    fireEvent.change(screens, { target: { value: '3' } });
    await waitFor(() => expect(counts).toEqual([3]));
    fireEvent.change(screens, { target: { value: '1' } });
    await act(async () => finish());
    expect(counts).toEqual([3, 1]);
    expect(screens.value).toBe('1');
  });

  it('points at the running match when another room holds the server', async () => {
    openAt('/arcade/halo/blood-abc123', { replies: { 'GET rooms/blood-abc123': makeRoom({ server_busy_room: 'chill-9f9f9f' }) } });
    expect((await screen.findByRole('link', { name: 'Join that match' })).getAttribute('href')).toBe('/arcade/halo/chill-9f9f9f?play=1');
    expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(true);
  });

  it('opens the picked mission with the player’s saves', async () => {
    mockGetSession.mockResolvedValue({ data: { session: SESSION } });
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/halo/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/halo/rooms')) return { ok: true, json: async () => ({ rooms: [] }) };
      return { ok: true, json: async () => ({ game: 'halo-ce', launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' }) };
    }));
    const navigateTo = vi.fn();
    render(
      <MemoryRouter initialEntries={['/arcade/halo']}>
        <Routes><Route path="/arcade/halo/:code?" element={<HaloLobby navigateTo={navigateTo} />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('radio', { name: 'Campaign' }));
    fireEvent.click(screen.getByRole('radio', { name: 'The Silent Cartographer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const url = new URL(navigateTo.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe('https://play.example.test/arcade/w/wl.tok/');
    expect(Object.fromEntries(url.searchParams)).toEqual({ play: '1', mode: 'campaign', mission: 'b30' });
    expect(new URLSearchParams(url.hash.slice(1)).get('profile')).toBe('wp.tok');
  });

  it('leaves only after a poll in flight has come back, and polls no more', async () => {
    const poll = 'GET rooms/blood-abc123';
    const leave = 'POST rooms/blood-abc123/leave';
    const replies = { [poll]: makeRoom({ is_host: false }), [leave]: { left: true } };
    const inFlight = Promise.withResolvers();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { calls } = openAt('/arcade/halo/blood-abc123', { replies });
      const button = await screen.findByRole('button', { name: 'Leave room' });
      replies[poll] = () => inFlight.promise;
      await act(() => vi.advanceTimersByTimeAsync(1800));
      expect(calls.filter((call) => call === poll)).toHaveLength(2);
      await act(async () => { fireEvent.click(button); });
      expect(calls).not.toContain(leave);
      await act(async () => { inFlight.resolve(makeRoom({ is_host: false })); });
      expect(screen.getByText('Invite friends')).toBeTruthy();
      expect(calls).toContain(leave);
      await act(() => vi.advanceTimersByTimeAsync(1800));
      expect(calls.filter((call) => call === poll)).toHaveLength(2);
    } finally {
      inFlight.resolve(makeRoom({ is_host: false }));
      vi.useRealTimers();
    }
  });

  it('stops saying it is dropping you in when the join fails', async () => {
    const live = makeRoom({ is_host: false, status: 'in_progress', match_seq: 1, needs_relaunch: true });
    const replies = { 'GET rooms/blood-abc123': live };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    const { navigateTo } = openAt('/arcade/halo/blood-abc123?play=1', { replies });
    expect(await screen.findByText('Unexpected POST rooms/blood-abc123/join')).toBeTruthy();
    expect(screen.queryByText('Dropping you into the match…')).toBeNull();
    replies['GET rooms/blood-abc123'] = { ...live, total_human_players: 3 };
    await skipUntil(() => screen.queryByText('Party · 3 players'));
    expect(screen.getByText('Party · 3 players')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Unexpected POST');
    replies['POST rooms/blood-abc123/join'] = { ...live, launch_url: launchUrl('d') };
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(launchUrl('d')));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('restores the previous split-screen count when reserving seats fails', async () => {
    openAt('/arcade/halo/blood-abc123', { replies: { 'GET rooms/blood-abc123': makeRoom() } });
    const screens = await screen.findByLabelText('On this screen');
    fireEvent.change(screens, { target: { value: '3' } });
    expect((await screen.findByRole('alert')).textContent).toContain('Unexpected POST rooms/blood-abc123/ready');
    expect(screens.value).toBe('1');
  });

  it('hides the previous invite when following a link to another room', async () => {
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'));
    openAt('/arcade/halo/blood-abc123', { replies: {
      'GET rooms/blood-abc123': makeRoom({ server_busy_room: 'chill-9f9f9f' }),
      'GET rooms/chill-9f9f9f': makeRoom({ code: 'chill-9f9f9f', is_host: false }),
    } });
    fireEvent.click(await screen.findByRole('button', { name: 'Copy invite link' }));
    const link = `${window.location.origin}/arcade/halo/blood-abc123?play=1`;
    await screen.findByText(link);
    fireEvent.click(screen.getByRole('link', { name: 'Join that match' }));
    await screen.findByRole('button', { name: 'Waiting for the host' });
    expect(screen.queryByText(link)).toBeNull();
  });

  it('keeps a selectable invite in the party panel when clipboard access fails', async () => {
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'));
    openAt('/arcade/halo/blood-abc123', { replies: { 'GET rooms/blood-abc123': makeRoom() } });
    fireEvent.click(await screen.findByRole('button', { name: 'Copy invite link' }));
    const link = await screen.findByText(`${window.location.origin}/arcade/halo/blood-abc123?play=1`);
    expect(screen.getByRole('region', { name: 'Party' }).contains(link)).toBe(true);
  });

  it('says so when the arcade has no launch link for the game', async () => {
    const { navigateTo } = openAt('/arcade/halo', { replies: { 'POST sessions': { game: 'halo-ce' } } });
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    expect(await screen.findByText('Halo is not available right now. Try again in a minute.')).toBeTruthy();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('says so when the room has closed', async () => {
    mockGetSession.mockResolvedValue({ data: { session: SESSION } });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({ detail: 'Halo room not found.' }) })));
    render(
      <MemoryRouter initialEntries={['/arcade/halo/blood-old111']}>
        <Routes><Route path="/arcade/halo/:code?" element={<HaloLobby navigateTo={vi.fn()} />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('This room closed')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Start your own match' }).getAttribute('href')).toBe('/arcade/halo');
  });

  it('requires a second B press on a controller before leaving an active Halo room', async () => {
    const rafQueue = [];
    let nowMs = 1000;
    const makePad = (pressed = {}) => ({
      index: 0,
      id: 'Xbox Wireless Controller',
      connected: true,
      buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: Boolean(pressed[i]), value: pressed[i] ? 1 : 0 })),
      axes: [0, 0, 0, 0],
    });
    let pads = [makePad()];
    const origGetGamepads = navigator.getGamepads;
    Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => pads });
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { rafQueue.push(cb); return rafQueue.length; });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    const step = (dt = 50) => {
      nowMs += dt;
      const queued = rafQueue.splice(0, rafQueue.length);
      act(() => { for (const cb of queued) cb(nowMs); });
    };
    try {
      const { calls } = openAt('/arcade/halo/blood-abc123', {
        replies: {
          'GET rooms/blood-abc123': makeRoom({ is_host: false }),
          'POST rooms/blood-abc123/leave': { left: true },
        },
      });
      await screen.findByRole('button', { name: 'Leave room' });
      // First B press shows confirmation without leaving the room.
      pads = [makePad({ 1: true })];
      step(50);
      expect(await screen.findByText(/Press B again to leave this room/i)).toBeTruthy();
      expect(calls).not.toContain('POST rooms/blood-abc123/leave');

      // Release and press B again confirms leaving.
      pads = [makePad()];
      step(50);
      pads = [makePad({ 1: true })];
      step(50);
      await waitFor(() => expect(calls).toContain('POST rooms/blood-abc123/leave'));
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
      perfSpy.mockRestore();
      Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: origGetGamepads });
    }
  });

  it('keeps the Multiplayer / Campaign Co-op toggle active for the host inside a room and patches mission and difficulty', async () => {
    const patches = [];
    let current = makeRoom();
    const replies = {
      'GET rooms/blood-abc123': () => current,
      'PATCH rooms/blood-abc123': ({ body }) => {
        const patch = JSON.parse(body);
        patches.push(patch);
        const nextGametype = patch.gametype ?? current.settings.gametype;
        const nextMap = patch.map ?? current.settings.map;
        const nextDifficulty = patch.difficulty ?? current.settings.difficulty ?? 'normal';
        current = {
          ...current,
          settings: {
            ...current.settings,
            ...patch,
            gametype: nextGametype,
            gametype_label: nextGametype === 'coop' ? 'Campaign Co-op' : 'Slayer',
            map: nextMap,
            map_label: nextMap === 'b30' ? 'The Silent Cartographer' : nextMap === 'a10' ? 'The Pillar of Autumn' : 'Blood Gulch',
            difficulty: nextDifficulty,
            difficulty_label: nextDifficulty[0].toUpperCase() + nextDifficulty.slice(1),
            bots_count: nextGametype === 'coop' ? 0 : 6,
          },
        };
        return current;
      },
    };
    openAt('/arcade/halo/blood-abc123', { replies });

    const coopToggle = await screen.findByRole('radio', { name: 'Campaign Co-op' });
    expect(screen.getByRole('radio', { name: 'Multiplayer' })).toBeTruthy();
    fireEvent.click(coopToggle);

    await waitFor(() => expect(patches[0]).toEqual({ gametype: 'coop', map: 'a10', difficulty: 'normal' }));
    expect(screen.queryByText(/\+ 6 bots/)).toBeNull();

    fireEvent.click(await screen.findByRole('radio', { name: 'The Silent Cartographer' }));
    await waitFor(() => expect(patches[1]).toEqual({ map: 'b30' }));

    fireEvent.change(screen.getByLabelText('Difficulty'), { target: { value: 'heroic' } });
    await waitFor(() => expect(patches[2]).toEqual({ difficulty: 'heroic' }));

    fireEvent.click(screen.getByRole('radio', { name: 'Multiplayer' }));
    await waitFor(() => expect(patches[3]).toEqual({ gametype: 'slayer', map: 'bloodgulch' }));
  });

  it('shows mission and difficulty in the room summary for guests in a Campaign Co-op room', async () => {
    const coopGuestRoom = makeRoom({
      code: 'b30-abc123',
      is_host: false,
      settings: {
        map: 'b30',
        map_label: 'The Silent Cartographer',
        gametype: 'coop',
        gametype_label: 'Campaign Co-op',
        difficulty: 'heroic',
        difficulty_label: 'Heroic',
        bots_count: 0,
        bots_skill: 'normal',
        bots_teams: 'even',
        phone_aim_help: true,
      },
    });
    openAt('/arcade/halo/b30-abc123', { replies: { 'GET rooms/b30-abc123': coopGuestRoom } });

    expect(await screen.findByRole('heading', { name: /The Silent Cartographer · Campaign Co-op · Heroic/ })).toBeTruthy();
    expect(screen.getByText(/Waiting for MasterChief to press Play/)).toBeTruthy();
    expect(screen.queryByLabelText('Difficulty')).toBeNull();
  });

  it('passes couch=2 when launching local 2P split-screen Campaign and caps with a note above 2 players', async () => {
    const { navigateTo } = openAt('/arcade/halo', { replies: { 'POST sessions': soloSession } });

    fireEvent.click(await screen.findByRole('radio', { name: 'Campaign' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Halo' }));
    const screens = screen.getByLabelText('On this screen');
    fireEvent.change(screens, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));

    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(Object.fromEntries(new URL(navigateTo.mock.calls[0][0]).searchParams)).toEqual({
      play: '1',
      mode: 'campaign',
      mission: 'a30',
      couch: '2',
    });

    fireEvent.change(screens, { target: { value: '4' } });
    expect(screen.getByText(/up to 2 players/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));

    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(2));
    expect(Object.fromEntries(new URL(navigateTo.mock.calls[1][0]).searchParams)).toEqual({
      play: '1',
      mode: 'campaign',
      mission: 'a30',
      couch: '2',
    });
  });

  it('creates a Campaign Co-op room when inviting friends from local Campaign', async () => {
    const posted = [];
    const coopRoom = makeRoom({
      code: 'd40-abc123',
      settings: {
        map: 'd40',
        map_label: 'The Maw',
        gametype: 'coop',
        gametype_label: 'Campaign Co-op',
        difficulty: 'normal',
        difficulty_label: 'Normal',
        bots_count: 0,
        bots_skill: 'normal',
        bots_teams: 'even',
        phone_aim_help: true,
      },
    });
    openAt('/arcade/halo', {
      replies: {
        'POST rooms': ({ body }) => {
          posted.push(JSON.parse(body));
          return coopRoom;
        },
        'GET rooms/d40-abc123': coopRoom,
      },
    });

    fireEvent.click(await screen.findByRole('radio', { name: 'Campaign' }));
    fireEvent.click(screen.getByRole('radio', { name: 'The Maw' }));
    fireEvent.click(screen.getByRole('button', { name: 'Invite friends' }));

    await waitFor(() => expect(posted[0]).toEqual({
      gametype: 'coop',
      map: 'd40',
      difficulty: 'normal',
      phone_aim_help: true,
      local_players: 1,
    }));
  });
});
