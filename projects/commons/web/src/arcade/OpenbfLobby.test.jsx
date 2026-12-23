import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

import OpenbfLobby from './OpenbfLobby.jsx';

const META = {
  game: 'openbf',
  protocol: 13,
  games: [{ id: 'bf2', label: 'Battlefront II' }, { id: 'bf1', label: 'Battlefront I' }],
  maps: [
    { id: 'tat2', label: 'Tatooine: Mos Eisley', game: 'bf2', eras: ['cw', 'gcw'], modes: ['con', 'ctf', 'eli', 'hunt'], mode_eras: { con: ['gcw', 'cw'], ctf: ['gcw', 'cw'], eli: ['gcw'], hunt: ['gcw'] } },
    { id: 'bf2_kas2', label: 'Kashyyyk: Docks', game: 'bf2', eras: ['cw', 'gcw'], modes: ['con', 'ctf', 'hunt'], mode_eras: { con: ['gcw', 'cw'], ctf: ['gcw', 'cw'], hunt: ['cw'] } },
    { id: 'bf2_spa1', label: 'Space Yavin', game: 'bf2', eras: ['gcw'], modes: ['ass', '1flag'], mode_eras: { ass: ['gcw'], '1flag': ['gcw'] } },
    { id: 'bf1_bes2', label: 'Bespin: Cloud City', game: 'bf1', eras: ['cw', 'gcw'], modes: ['con'], mode_eras: { con: ['gcw', 'cw'] } },
    { id: 'bf1_geo1', label: 'Geonosis: Spire', game: 'bf1', eras: ['cw'], modes: ['con', 'hunt'], mode_eras: { con: ['cw'], hunt: ['cw'] } },
  ],
  eras: [{ id: 'cw', label: 'Clone Wars' }, { id: 'gcw', label: 'Galactic Civil War' }],
  modes: [
    { id: 'con', label: 'Conquest' },
    { id: 'ctf', label: 'Capture the Flag' },
    { id: '1flag', label: 'One Flag CTF' },
    { id: 'hunt', label: 'Hunt' },
    { id: 'ass', label: 'Assault' },
    { id: 'eli', label: 'Hero Assault' },
  ],
  difficulties: ['easy', 'normal', 'hard', 'elite'],
  max_bots: 32,
  max_players: 8,
};

function makeRoom(overrides = {}) {
  return {
    code: 'bf2-kas2-abc123',
    game: 'openbf',
    host_user_id: 'u-host',
    is_host: true,
    status: 'waiting',
    match_seq: 0,
    max_players: 8,
    member_count: 2,
    settings: {
      map: 'bf2_kas2', map_label: 'Kashyyyk: Docks', game: 'bf2',
      era: 'gcw', era_label: 'Galactic Civil War', mode: 'con', mode_label: 'Conquest',
      bots: 16, difficulty: 'normal', cheats: false, awards: true, build_id: null, protocol: 13,
    },
    compatible: true,
    members: [
      { user_id: 'u-host', name: 'Rex', peer_id: 0, ready: true, is_host: true, connected: false },
      { user_id: 'u-guest', name: 'Cody', peer_id: 1, ready: false, is_host: false, connected: false },
    ],
    relay: { url: 'wss://play.example.test/arcade/relay/bf2-kas2-abc123', ticket: 'or.ticket.sig', expires_at: 1, peer_id: 0 },
    ...overrides,
  };
}

function renderAt(path, navigateTo = vi.fn()) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/arcade/openbf/:code?" element={<OpenbfLobby navigateTo={navigateTo} />} />
      </Routes>
    </MemoryRouter>,
  );
  return navigateTo;
}

function optionValues(select) {
  return within(select).getAllByRole('option').map((o) => o.value);
}

function signIn(userId) {
  mockGetSession.mockResolvedValue({ data: { session: { access_token: 'supa-jwt', user: { id: userId, is_anonymous: false } } } });
}

describe('OpenbfLobby', () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    mockOnAuthStateChange.mockReset();
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    try { localStorage.removeItem('cozy.openbf.lobbyDraft'); } catch {}
    vi.restoreAllMocks();
  });

  it('lists each game’s maps and snaps mode and era to a valid combo before creating a room', async () => {
    signIn('u-host');
    const fetchMock = vi.fn(async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/openbf/rooms') && method === 'GET') return { ok: true, json: async () => ({ rooms: [] }) };
      if (url.endsWith('/arcade/openbf/rooms') && method === 'POST') return { ok: true, json: async () => makeRoom() };
      return { ok: true, json: async () => makeRoom() };
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/arcade/openbf');

    const mapSelect = await screen.findByRole('combobox', { name: 'Map' });
    await waitFor(() => expect(optionValues(mapSelect)).toEqual(['bf2_kas2', 'bf2_spa1', 'tat2']));

    const mode = () => screen.getByRole('combobox', { name: 'Mode' });
    const era = () => screen.getByRole('combobox', { name: 'Era' });

    fireEvent.change(mode(), { target: { value: 'eli' } });
    expect(optionValues(era())).toEqual(['gcw']);

    fireEvent.change(mapSelect, { target: { value: 'bf2_spa1' } });
    expect(optionValues(mode())).toEqual(['ass', '1flag']);
    expect(mode().value).toBe('ass');
    expect(era().value).toBe('gcw');

    fireEvent.change(screen.getByRole('combobox', { name: 'Game' }), { target: { value: 'bf1' } });
    expect(optionValues(mapSelect)).toEqual(['bf1_bes2', 'bf1_geo1']);
    fireEvent.change(mapSelect, { target: { value: 'bf1_geo1' } });
    expect(mode().value).toBe('con');
    expect(era().value).toBe('cw');

    fireEvent.click(screen.getByRole('button', { name: 'Invite friends' }));
    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([url, opts]) => url.endsWith('/arcade/openbf/rooms') && opts?.method === 'POST');
      expect(JSON.parse(post[1].body)).toMatchObject({ map: 'bf1_geo1', mode: 'con', era: 'cw' });
    });
  });

  it('sends a snapped mode and era when the host switches the room to a space map', async () => {
    signIn('u-host');
    const fetchMock = vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/openbf/rooms')) return { ok: true, json: async () => ({ rooms: [] }) };
      return { ok: true, json: async () => makeRoom(opts.method === 'PATCH' ? { settings: { ...makeRoom().settings, ...JSON.parse(opts.body) } } : {}) };
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/arcade/openbf/bf2-kas2-abc123');

    const mapSelect = await screen.findByRole('combobox', { name: 'Map' });
    await waitFor(() => expect(optionValues(mapSelect)).toContain('bf2_spa1'));
    fireEvent.change(mapSelect, { target: { value: 'bf2_spa1' } });
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(([, opts]) => opts?.method === 'PATCH');
      expect(JSON.parse(patch[1].body)).toEqual({ map: 'bf2_spa1', mode: 'ass', era: 'gcw' });
    });
  });

  it('puts the host back into a running battle as the relay host', async () => {
    signIn('u-host');
    const room = makeRoom({ status: 'in_progress', match_seq: 1 });
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' }) };
      }
      return { ok: true, json: async () => room };
    }));
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');

    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const url = new URL(navigateTo.mock.calls[0][0]);
    expect(url.searchParams.get('play')).toBe('1');
    expect(url.searchParams.get('room')).toBe('bf2-kas2-abc123');
    expect(url.searchParams.get('map')).toBe('bf2_kas2');
    expect(url.searchParams.get('mode')).toBe('con');
    expect(url.searchParams.get('era')).toBe('gcw');
    expect(url.searchParams.get('bots')).toBe('16');
    expect(url.searchParams.get('players')).toBe('1');
    const hash = new URLSearchParams(url.hash.slice(1));
    expect(hash.get('role')).toBe('host');
    expect(hash.get('relay')).toBe(room.relay.url);
    expect(hash.get('relay_ticket')).toBe(room.relay.ticket);
    expect(hash.get('profile')).toBe('wp.tok');
  });

  it('starts your own battle with the settings on the page', async () => {
    signIn('u-host');
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/openbf/rooms')) return { ok: true, json: async () => ({ rooms: [] }) };
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' }) };
      }
      return { ok: true, json: async () => ({}) };
    }));
    const navigateTo = renderAt('/arcade/openbf');
    const mapSelect = await screen.findByRole('combobox', { name: 'Map' });
    await waitFor(() => expect(optionValues(mapSelect)).toHaveLength(3));
    fireEvent.change(screen.getByRole('combobox', { name: 'Game' }), { target: { value: 'bf1' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Awards' }));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const url = new URL(navigateTo.mock.calls[0][0]);
    expect(url.searchParams.get('play')).toBe('1');
    expect(url.searchParams.get('kind')).toBe('instant');
    expect(url.searchParams.get('map')).toBe('bf1_bes2');
    expect(url.searchParams.get('bots')).toBe('16');
    expect(url.searchParams.get('heroes')).toBe('1');
    expect(url.searchParams.get('dlc_heroes')).toBe('1');
    expect(url.searchParams.get('awards')).toBe('0');
    expect(url.searchParams.get('cheats')).toBe('none');
    expect(url.hash).toBe('#profile=wp.tok');
  });

  it('launches straight into solo Battlefront from /arcade/openbf?play=1 when no room is running', async () => {
    signIn('u-host');
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/openbf/rooms')) return { ok: true, json: async () => ({ rooms: [] }) };
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' }) };
      }
      return { ok: true, json: async () => ({}) };
    }));
    const navigateTo = renderAt('/arcade/openbf?play=1');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const url = new URL(navigateTo.mock.calls[0][0]);
    expect(url.searchParams.get('play')).toBe('1');
    expect(url.searchParams.get('kind')).toBe('instant');
    expect(url.searchParams.get('map')).toBe('tat2');
  });

  it('drops into a live room from /arcade/openbf?play=1 when one is in progress', async () => {
    signIn('u-guest');
    const live = makeRoom({ is_host: false, status: 'in_progress', match_seq: 2, relay: { ...makeRoom().relay, peer_id: 1 } });
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/openbf/rooms')) return { ok: true, json: async () => ({ rooms: [live] }) };
      if (url.endsWith('/arcade/openbf/rooms/bf2-kas2-abc123')) return { ok: true, json: async () => live };
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/' }) };
      }
      return { ok: true, json: async () => live };
    }));
    const navigateTo = renderAt('/arcade/openbf?play=1');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const url = new URL(navigateTo.mock.calls[0][0]);
    expect(url.searchParams.get('play')).toBe('1');
    expect(url.searchParams.get('room')).toBe('bf2-kas2-abc123');
    const hash = new URLSearchParams(url.hash.slice(1));
    expect(hash.get('role')).toBe('guest');
  });

  it('lets a guest join the browser engine as a relay guest', async () => {
    signIn('u-guest');
    const room = makeRoom({ is_host: false, status: 'in_progress', match_seq: 1, relay: { ...makeRoom().relay, peer_id: 1 } });
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/' }) };
      }
      return { ok: true, json: async () => room };
    }));
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');

    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const hash = new URLSearchParams(new URL(navigateTo.mock.calls[0][0]).hash.slice(1));
    expect(hash.get('role')).toBe('guest');
    expect(hash.get('relay_ticket')).toBe(room.relay.ticket);
  });

  it('starts the battle for everyone when the host presses Play, even when /start omits relay', async () => {
    signIn('u-host');
    const waiting = makeRoom({ status: 'waiting', match_seq: 0 });
    const startedNoRelay = { ...waiting, status: 'in_progress', match_seq: 1, relay: undefined };
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/openbf/rooms/bf2-kas2-abc123/start') && opts.method === 'POST') {
        return { ok: true, json: async () => startedNoRelay };
      }
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' }) };
      }
      return { ok: true, json: async () => waiting };
    }));
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const url = new URL(navigateTo.mock.calls[0][0]);
    expect(url.searchParams.get('play')).toBe('1');
    expect(url.searchParams.get('players')).toBe('1');
    expect(new URLSearchParams(url.hash.slice(1)).get('role')).toBe('host');
  });

  it('auto-launches a waiting guest once when the host starts the match', async () => {
    signIn('u-guest');
    let polls = 0;
    const waiting = makeRoom({ is_host: false, status: 'waiting', match_seq: 0, relay: { ...makeRoom().relay, peer_id: 1 } });
    const started = makeRoom({ is_host: false, status: 'in_progress', match_seq: 1, relay: { ...makeRoom().relay, peer_id: 1 } });
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/openbf/rooms/bf2-kas2-abc123')) {
        polls += 1;
        return { ok: true, json: async () => (polls === 1 ? waiting : started) };
      }
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/' }) };
      }
      return { ok: true, json: async () => waiting };
    }));
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');
    expect((await screen.findByRole('button', { name: 'Waiting for the host' })).disabled).toBe(true);
    expect(navigateTo).not.toHaveBeenCalled();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1), { timeout: 4500 });
    const hash = new URLSearchParams(new URL(navigateTo.mock.calls[0][0]).hash.slice(1));
    expect(hash.get('role')).toBe('guest');
  });

  it('starts Galactic Conquest directly', async () => {
    signIn('u-host');
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/openbf/rooms')) return { ok: true, json: async () => ({ rooms: [] }) };
      if (opts.method === 'POST') return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' }) };
      return { ok: true, json: async () => ({}) };
    }));
    const navigateTo = renderAt('/arcade/openbf');
    fireEvent.click(await screen.findByRole('radio', { name: 'Galactic Conquest' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Era' }), { target: { value: 'cw' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    expect(Object.fromEntries(new URL(navigateTo.mock.calls[0][0]).searchParams)).toEqual({ play: '1', kind: 'galactic', era: 'cw', difficulty: 'normal' });
  });

  it('says so when the room has closed', async () => {
    signIn('u-guest');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({ detail: 'Room not found.' }) })));
    renderAt('/arcade/openbf/bf2-kas2-abc123');
    expect(await screen.findByText('This room closed')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Start your own battle' }).getAttribute('href')).toBe('/arcade/openbf');
  });
});
