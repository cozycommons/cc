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
    vi.restoreAllMocks();
  });

  it('groups maps by game and snaps mode and era to a valid combo before creating a room', async () => {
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
    await waitFor(() => expect(mapSelect.querySelectorAll('option')).toHaveLength(5));
    const groups = [...mapSelect.querySelectorAll('optgroup')];
    expect(groups.map((g) => g.label)).toEqual(['Battlefront II', 'Battlefront I']);
    expect([...groups[0].querySelectorAll('option')].map((o) => o.value)).toEqual(['bf2_kas2', 'bf2_spa1', 'tat2']);
    expect([...groups[1].querySelectorAll('option')].map((o) => o.value)).toEqual(['bf1_bes2', 'bf1_geo1']);

    const mode = () => screen.getByRole('combobox', { name: 'Mode' });
    const era = () => screen.getByRole('combobox', { name: 'Era' });

    fireEvent.change(mode(), { target: { value: 'eli' } });
    expect(optionValues(era())).toEqual(['gcw']);

    fireEvent.change(mapSelect, { target: { value: 'bf2_spa1' } });
    expect(optionValues(mode())).toEqual(['ass', '1flag']);
    expect(mode().value).toBe('ass');
    expect(era().value).toBe('gcw');

    fireEvent.change(mapSelect, { target: { value: 'bf1_geo1' } });
    expect(mode().value).toBe('con');
    expect(era().value).toBe('cw');

    fireEvent.click(screen.getByRole('button', { name: 'Open Room' }));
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
    await waitFor(() => expect(mapSelect.querySelectorAll('optgroup')).toHaveLength(2));
    fireEvent.change(mapSelect, { target: { value: 'bf2_spa1' } });
    await waitFor(() => {
      const patch = fetchMock.mock.calls.find(([, opts]) => opts?.method === 'PATCH');
      expect(JSON.parse(patch[1].body)).toEqual({ map: 'bf2_spa1', mode: 'ass', era: 'gcw' });
    });
  });

  it('lets the host launch the browser engine as the relay host', async () => {
    signIn('u-host');
    const room = makeRoom();
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' }) };
      }
      return { ok: true, json: async () => room };
    }));
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');

    fireEvent.click(await screen.findByRole('button', { name: 'Host in Browser →' }));
    expect(screen.queryByRole('button', { name: 'Join in Browser →' })).toBeNull();
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const url = new URL(navigateTo.mock.calls[0][0]);
    expect(url.searchParams.get('room')).toBe('bf2-kas2-abc123');
    expect(url.searchParams.get('map')).toBe('bf2_kas2');
    const hash = new URLSearchParams(url.hash.slice(1));
    expect(hash.get('role')).toBe('host');
    expect(hash.get('relay')).toBe(room.relay.url);
    expect(hash.get('relay_ticket')).toBe(room.relay.ticket);
    expect(hash.get('profile')).toBe('wp.tok');
  });

  it('lets a guest join the browser engine as a relay guest', async () => {
    signIn('u-guest');
    const room = makeRoom({ is_host: false, relay: { ...makeRoom().relay, peer_id: 1 } });
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/' }) };
      }
      return { ok: true, json: async () => room };
    }));
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');

    fireEvent.click(await screen.findByRole('button', { name: 'Join in Browser →' }));
    expect(screen.queryByRole('button', { name: 'Host in Browser →' })).toBeNull();
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const hash = new URLSearchParams(new URL(navigateTo.mock.calls[0][0]).hash.slice(1));
    expect(hash.get('role')).toBe('guest');
    expect(hash.get('relay_ticket')).toBe(room.relay.ticket);
  });
});
