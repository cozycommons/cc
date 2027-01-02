import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { cleanup, act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

import contract from '../../../backend/arcade/launch_contract.json';
import OpenbfDaily from './OpenbfDaily.jsx';
import OpenbfLobby from './OpenbfLobby.jsx';
import { STORIES } from './openbfStory.js';

/** Runs the page's own timers ahead in small steps until `check` holds, instead of waiting for them. */
async function skipUntil(check) {
  for (let step = 0; step < 60 && !check(); step += 1) await act(() => vi.advanceTimersByTimeAsync(100));
}

afterEach(() => vi.useRealTimers());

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

function guestRoom({ hostIn = true, ...overrides } = {}) {
  const [host, guest] = makeRoom().members;
  return makeRoom({
    is_host: false, status: 'in_progress', match_seq: 1, members: [{ ...host, connected: hostIn }, guest],
    relay: { ...makeRoom().relay, peer_id: 1 }, ...overrides,
  });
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

const group = (name) => screen.getByRole('radiogroup', { name });
const choices = (name) => within(group(name)).getAllByRole('radio').map((radio) => radio.getAttribute('aria-label') || radio.textContent);
const choose = (name, option) => fireEvent.click(within(group(name)).getByRole('radio', { name: option }));
const chosen = (name) => within(group(name)).getByRole('radio', { checked: true });
const mapsLoaded = () => screen.findByRole('radiogroup', { name: 'Map' });
const spotlight = () => document.querySelector('.openbf-spot');

function signIn(userId) {
  mockGetSession.mockResolvedValue({ data: { session: { access_token: 'supa-jwt', user: { id: userId, is_anonymous: false } } } });
}

describe('OpenbfLobby', () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    mockOnAuthStateChange.mockReset();
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    localStorage.clear();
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

    await mapsLoaded();
    expect(choices('Map')).toEqual(['Kashyyyk: Docks, Jungle, Large', 'Space Yavin, Space, Orbital', 'Tatooine: Mos Eisley, Urban, Medium']);

    choose('Mode', /^Hero Assault/);
    expect(choices('Era')).toEqual(['Galactic Civil War Rebels vs Empire']);

    choose('Map', /Space Yavin/);
    expect(choices('Mode')).toEqual(['Assault Break the enemy flagship apart', 'One Flag CTF One flag, and both sides want it']);
    expect(chosen('Mode').textContent).toMatch(/^Assault/);
    expect(chosen('Era').textContent).toMatch(/^Galactic Civil War/);

    choose('Game', /Battlefront I\b.*2 maps/);
    expect(choices('Map')).toEqual(['Bespin: Cloud City, Urban, Close Quarters', 'Geonosis: Spire, Desert, Large']);
    choose('Map', /Geonosis: Spire/);
    expect(chosen('Mode').textContent).toMatch(/^Conquest/);
    expect(chosen('Era').textContent).toMatch(/^Clone Wars/);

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

    await mapsLoaded();
    choose('Map', /Space Yavin/);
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
    const example = new URL(contract.openbf.example);
    expect(url.origin + url.pathname).toBe(example.origin + example.pathname);
    expect([...url.searchParams].sort()).toEqual([...example.searchParams].sort());
    expect([...new URLSearchParams(url.hash.slice(1))].sort()).toEqual([...new URLSearchParams(example.hash.slice(1))].sort());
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
    expect(hash.get('wt_relay')).toBeNull();
    expect(hash.get('profile')).toBe('wp.tok');
  });

  it('starts Survival as waves on a Conquest map, alone and in a room', async () => {
    signIn('u-host');
    const waves = {
      ...META,
      maps: META.maps.map((map) => (map.id === 'tat2' ? { ...map, modes: [...map.modes, 'survival'], mode_eras: { ...map.mode_eras, survival: ['gcw', 'cw'] } } : map)),
      modes: [...META.modes, { id: 'survival', label: 'Survival' }],
    };
    const base = makeRoom();
    const room = makeRoom({ status: 'in_progress', match_seq: 1, settings: { ...base.settings, map: 'tat2', mode: 'survival', mode_label: 'Survival' } });
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => waves };
      if (url.endsWith('/arcade/openbf/rooms')) return { ok: true, json: async () => ({ rooms: [] }) };
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' }) };
      }
      return { ok: true, json: async () => room };
    }));
    const started = async (navigateTo) => {
      await waitFor(() => expect(navigateTo).toHaveBeenCalled());
      const query = new URL(navigateTo.mock.calls[0][0]).searchParams;
      return ['room', 'map', 'mode', 'survival'].map((key) => query.get(key));
    };
    const alone = renderAt('/arcade/openbf');
    await mapsLoaded();
    choose('Mode', /^Survival/);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(await started(alone)).toEqual([null, 'tat2', 'con', '1']);
    cleanup();
    const together = renderAt('/arcade/openbf/bf2-kas2-abc123');
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    expect(await started(together)).toEqual(['bf2-kas2-abc123', 'tat2', 'con', '1']);
  });

  it('passes wt_relay in the launch hash when the room includes WebTransport relay details', async () => {
    signIn('u-host');
    const wt = {
      profile: 'peer16',
      wt_url: 'https://relay.cozycommons.dev:4433/wt/peer16/bf2-kas2-abc123',
      ws_url: 'wss://relay.cozycommons.dev:4433/ws/peer16/bf2-kas2-abc123',
      ticket: 'wt2.payload1234567890123456.sig0123456789012345678',
      expires_at: 1900000090,
    };
    const room = makeRoom({ status: 'in_progress', match_seq: 1, relay: { ...makeRoom().relay, wt } });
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
    const hash = new URLSearchParams(new URL(navigateTo.mock.calls[0][0]).hash.slice(1));
    expect(hash.get('role')).toBe('host');
    expect(hash.get('relay')).toBe(room.relay.url);
    expect(hash.get('relay_ticket')).toBe(room.relay.ticket);
    expect(JSON.parse(hash.get('wt_relay'))).toEqual(wt);
    // The desktop game would sit alone on the other relay.
    expect(screen.getByText(/desktop app doesn’t have yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy room ticket' })).toBeNull();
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
    await mapsLoaded();
    choose('Game', /Battlefront I\b/);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Awards' }));
    fireEvent.change(screen.getByLabelText('Counter-Strike sensitivity'), { target: { value: '0.4' } });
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
    expect(url.searchParams.get('cs_sens')).toBe('0.4');
    expect(url.searchParams.get('cheats')).toBe('none');
    expect(url.hash).toBe('#profile=wp.tok');
  });

  it('sends custom rules with your own battle, and mixes armies only where they can be mixed', async () => {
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
    const pick = (name, value) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });
    const sent = async (n) => {
      fireEvent.click(screen.getByRole('button', { name: 'Play' }));
      await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(n));
      const query = new URL(navigateTo.mock.calls[n - 1][0]).searchParams;
      return ['couch', 'teams', 'reinforcements', 'time_limit', 'team_difficulty', 'any_class'].map((key) => query.get(key));
    };
    await mapsLoaded();
    expect(await sent(1)).toEqual([null, null, null, null, null, null]);
    fireEvent.click(screen.getByText('Custom rules'));
    pick('Play as', '1');
    expect(screen.getByText('Custom rules (1 on)')).toBeInTheDocument();
    choose('On this screen', '2 players: A controller each');
    expect(screen.queryByRole('combobox', { name: 'Play as' })).toBeNull();
    pick('Armies', 'rep,imp');
    pick('Reinforcements', '200');
    pick('Time limit', '10');
    pick('Empire bots', 'elite');
    expect(screen.getByText('Custom rules (5 on)')).toBeInTheDocument();
    expect(await sent(2)).toEqual(['2,pads', 'rep,imp', '200', '10', 'normal,elite', null]);
    choose('On this screen', 'Just you');
    choose('Map', /Space Yavin/);
    expect(screen.queryByRole('combobox', { name: 'Armies' })).toBeNull();
    expect(await sent(3)).toEqual([null, null, '200', '10', 'normal,elite', '1']);
    fireEvent.click(screen.getByRole('button', { name: 'Back to the usual rules' }));
    expect(await sent(4)).toEqual([null, null, null, null, null, null]);
  });

  it('offers XL on the maps that have it, and an invite falls back to a kind of battle rooms have', async () => {
    signIn('u-host');
    const fetchMock = vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return { ok: true, json: async () => META };
      if (url.endsWith('/arcade/openbf/rooms') && opts.method === 'POST') return { ok: true, json: async () => makeRoom() };
      if (url.endsWith('/arcade/openbf/rooms')) return { ok: true, json: async () => ({ rooms: [] }) };
      if (url.endsWith('/arcade/openbf/rooms/bf2-kas2-abc123')) return { ok: true, json: async () => makeRoom() };
      if (url.endsWith('/arcade/sessions') && opts.method === 'POST') {
        return { ok: true, json: async () => ({ launch_url: 'https://play.example.test/arcade/w/wl.tok/', profile_token: 'wp.tok' }) };
      }
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const navigateTo = renderAt('/arcade/openbf');
    await mapsLoaded();
    expect(choices('Mode').join()).not.toContain('XL');
    choose('Map', /Kashyyyk: Docks/);
    choose('Mode', /^XL/);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('mode')).toBe('xl');
    fireEvent.click(screen.getByRole('button', { name: /invite/i }));
    const created = () => fetchMock.mock.calls.find(([url, opts]) => url.endsWith('/arcade/openbf/rooms') && opts?.method === 'POST');
    await waitFor(() => expect(created()).toBeTruthy());
    expect(JSON.parse(created()[1].body)).toMatchObject({ map: 'bf2_kas2', mode: 'con' });
  });

  it('has the battle of the day with its best scores, and starts it as the server gave it', async () => {
    signIn('user-1');
    const play = { map: 'bf2_kas2', mode: 'con', era: 'cw', difficulty: 'normal', time_limit: 10, teams: 'rep,imp', daily: 20261221 };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = String(url);
      const body = path.includes('openbf/daily') ? {
        title: 'Mixed armies', text: 'Republic against Empire.', map_label: 'Kashyyyk: Docks', mode_label: 'Conquest', minutes: 10,
        ends_at: '2026-12-22T10:00:00+00:00', players: 9, play,
        scores: [
          { place: 1, me: false, name: 'Cody', score: 212, kills: 1 }, { place: 7, me: true, name: 'Rex', score: 64, kills: 18 },
        ],
      } : path.includes('openbf/meta') ? META : path.includes('openbf/rooms') ? { rooms: [] }
        : path.includes('sessions') ? { launch_url: 'https://play.example.test/w/ticket/' } : {};
      return { ok: true, status: 200, json: async () => body };
    });
    const navigateTo = renderAt('/arcade/openbf');
    const card = await screen.findByRole('region', { name: 'Today’s battle' });
    expect(card.querySelector('img').getAttribute('src')).toContain('bf-map-kashyyyk-docks');
    expect(within(card).getAllByRole('listitem').map((li) => [li.value, li.textContent])).toEqual([[1, 'Cody2121 kill'], [7, 'You6418 kills']]);
    expect(card.textContent).toContain('9 people have played today');
    await waitFor(() => expect(within(card).getByRole('button').disabled).toBe(false));
    fireEvent.click(within(card).getByRole('button', { name: 'Beat your score' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    const query = Object.fromEntries(new URL(navigateTo.mock.calls[0][0]).searchParams);
    expect(query).toMatchObject({ play: '1', kind: 'instant', map: 'bf2_kas2', teams: 'rep,imp', time_limit: '10', daily: '20261221' });
  });

  it('holds back what is below the battle of the day until the server has answered, also with an error', async () => {
    for (const answer of [{ title: 'Flag day', text: '', map_label: 'Hoth', mode_label: 'Conquest', minutes: 10, ends_at: '2026-12-25T10:00:00Z', players: 0, scores: [], play: {} }, {}, new Error('offline')]) {
      let reply;
      const request = () => new Promise((resolve, reject) => { reply = () => (answer instanceof Error ? reject(answer) : resolve(answer)); });
      const { container, unmount } = render(<OpenbfDaily request={request} session={{ user: { id: 'me' } }} onPlay={() => {}} />);
      expect(container.querySelector('.openbf-daily-asked')).toBeTruthy();
      await act(async () => reply());
      expect(container.querySelector('.openbf-daily-asked, .openbf-daily-wait')).toBeNull();
      unmount();
    }
  });

  it('does not start the time limit of that in a tab nobody has looked at', async () => {
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const { container } = render(<OpenbfDaily request={() => new Promise(() => {})} session={{ user: { id: 'me' } }} onPlay={() => {}} />);
    expect(container.querySelector('.openbf-daily-wait')).toBeTruthy();
    visible.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(container.querySelector('.openbf-daily-wait')).toBeNull();
    expect(container.querySelector('.openbf-daily-asked')).toBeTruthy();
    visible.mockRestore();
  });

  it('changes to the next battle of the day when the day ends, and asks again only while the old one is still there', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-25T09:59:00Z') });
    try {
      const day = (title, date) => ({ title, text: '', map_label: 'Hoth', mode_label: 'Conquest', minutes: 10, ends_at: `2026-12-${date}T10:00:00Z`, players: 0, scores: [], play: {} });
      const request = vi.fn(async () => {
        const asked = request.mock.calls.length;
        if (asked === 3) throw new Error('offline');
        return asked > 3 ? day('Hero night', 26) : day('Flag day', 25);
      });
      render(<OpenbfDaily request={request} session={{ user: { id: 'me' } }} onPlay={() => {}} />);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.getByText('Flag day')).toBeTruthy();
      expect(request).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.getByText('Flag day')).toBeTruthy();
      expect(request).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(screen.getByText('Hero night')).toBeTruthy();
      expect(request).toHaveBeenCalledTimes(4);
      await act(() => vi.advanceTimersByTimeAsync(3_600_000));
      expect(request).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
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
    const live = guestRoom({ match_seq: 2 });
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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    let polls = 0;
    const waiting = guestRoom({ hostIn: false, status: 'waiting', match_seq: 0 });
    const started = guestRoom();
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
    await skipUntil(() => navigateTo.mock.calls.length);
    expect(navigateTo).toHaveBeenCalledTimes(1);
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
    choose('Side', /^Separatists/);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    expect(Object.fromEntries(new URL(navigateTo.mock.calls[0][0]).searchParams)).toEqual({ play: '1', kind: 'galactic', scenario: 'cis', difficulty: 'normal' });
    cleanup();
    renderAt('/arcade/openbf');
    expect(await screen.findByRole('radio', { name: /^Separatists/, checked: true })).toBeTruthy();
  });

  it('says so when the room has closed', async () => {
    signIn('u-guest');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({ detail: 'Room not found.' }) })));
    renderAt('/arcade/openbf/bf2-kas2-abc123');
    expect(await screen.findByText('This room closed')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Start your own battle' }).getAttribute('href')).toBe('/arcade/openbf');
  });
});

describe('OpenbfLobby story', () => {
  const match = (map, result = 'won', mode = 'campaign') => ({ mode, map, result });
  const mission = (name) => screen.getByRole('radio', { name });
  const status = async (text) => waitFor(() => expect(screen.getByRole('status').textContent).toBe(text));
  let matches;

  beforeEach(() => {
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    localStorage.clear();
    signIn('u-host');
    matches = () => Response.json({ recent: [], best_by_map: [] });
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url.endsWith('/arcade/openbf/meta')) return Response.json(META);
      if (url.endsWith('/arcade/openbf/rooms')) return Response.json({ rooms: [] });
      if (url.endsWith('/arcade/matches?game=openbf')) return matches();
      if (url.endsWith('/arcade/sessions')) return Response.json({ launch_url: 'https://play.example.test/arcade/w/wl.tok/' });
      return Response.json({});
    }));
  });

  async function openStory() {
    const navigateTo = renderAt('/arcade/openbf');
    fireEvent.click(await screen.findByRole('radio', { name: 'Story' }));
    return navigateTo;
  }

  async function launchedBy(navigateTo, button) {
    await waitFor(() => expect(screen.getByRole('button', { name: button }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: button }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    return Object.fromEntries(new URL(navigateTo.mock.calls.at(-1)[0]).searchParams);
  }

  it('marks the finished missions and gets the next one ready', async () => {
    matches = () => Response.json({
      recent: [match('bf2_myg1'), match('bf2_spa2', 'lost'), match('bf2_kas2', 'won', 'con')],
      best_by_map: [match('bf2_geo1')],
    });
    const navigateTo = await openStory();
    await status('2 of 18 done. Next: A Desperate Rescue (Coruscant).');
    expect(screen.getAllByText('Done')).toHaveLength(2);
    expect(mission(/Attack of the Clones.*Training · Geonosis.*Done/)).toBeTruthy();
    expect(mission(/Amongst the Ruins.*1 · Mygeeto.*Done/)).toBeTruthy();
    expect(screen.getAllByText('Next')).toHaveLength(1);
    expect(mission(/A Desperate Rescue.*Next/).getAttribute('aria-checked')).toBe('true');
    expect(await launchedBy(navigateTo, 'Play mission 2')).toEqual({ play: '1', kind: 'campaign', next: '2', difficulty: 'normal' });
  });

  it('starts a new player on the training', async () => {
    const navigateTo = await openStory();
    await status('Start with the training, or go straight to any mission.');
    choose('Difficulty', 'Hard');
    expect(await launchedBy(navigateTo, 'Play training')).toEqual({ play: '1', kind: 'campaign', next: '0', difficulty: 'hard' });
    fireEvent.click(mission(/Knightfall/));
    fireEvent.click(mission(/Attack of the Clones/));
    expect((await launchedBy(navigateTo, 'Play training')).mission).toBe('0');
  });

  it('does not send a player who skipped the training back to it after a lost mission', async () => {
    matches = () => Response.json({ recent: [match('bf2_myg1', 'lost')] });
    const navigateTo = await openStory();
    await status('0 of 18 done. Next: Amongst the Ruins (Mygeeto).');
    expect((await launchedBy(navigateTo, 'Play mission 1')).next).toBe('1');
  });

  it('plays any mission the player picks, and keeps it picked while the game opens', async () => {
    matches = () => Response.json({ recent: [match('bf2_geo1')] });
    const navigateTo = await openStory();
    await status('1 of 18 done. Next: Amongst the Ruins (Mygeeto).');
    fireEvent.click(mission(/Our Finest Hour/));
    expect((await launchedBy(navigateTo, 'Play mission 17')).mission).toBe('17');
    expect((await screen.findByRole('button', { name: 'Play mission 17' })).disabled).toBe(false);
  });

  it('says when the story is finished and offers it again from the first mission', async () => {
    matches = () => Response.json({ best_by_map: STORIES[0].missions.slice(1).map((m) => match(m.id)) });
    const navigateTo = await openStory();
    await status('You finished the story. Every mission is here to play again.');
    expect(screen.queryByText('Next')).toBeNull();
    expect((await launchedBy(navigateTo, 'Play mission 1')).next).toBe('1');
  });

  it('plays the first game’s stories too, and opens on the one looked at last', async () => {
    matches = () => Response.json({ recent: [match('tat1'), match('bf2_geo1'), match('bf1_tat2', 'won', 'con')] });
    let navigateTo = await openStory();
    fireEvent.click(await screen.findByRole('radio', { name: /^Galactic Civil War/ }));
    await status('1 of 9 done. Next: Mos Eisley (Tatooine).');
    expect(screen.getByRole('radiogroup', { name: 'Battle' })).toBeTruthy();
    expect(mission(/Dune Sea.*1 · Tatooine.*Done/)).toBeTruthy();
    expect(screen.queryByRole('radio', { name: /Knightfall/ })).toBeNull();
    expect(await launchedBy(navigateTo, 'Play battle 2')).toEqual({ play: '1', kind: 'campaign', next: '26', difficulty: 'normal' });
    fireEvent.click(mission(/Bunker/));
    expect((await launchedBy(navigateTo, 'Play battle 9')).mission).toBe('33');

    cleanup();
    matches = () => Response.json({ detail: 'Busy.' }, { status: 502 });
    navigateTo = renderAt('/arcade/openbf');
    await status('Your progress did not load, so no battle is marked. Play still goes on where you left off.');
    expect((await launchedBy(navigateTo, 'Play')).next).toBe('25');
  });

  it('still plays when the progress does not load', async () => {
    matches = () => Response.json({ detail: 'Busy.' }, { status: 502 });
    const navigateTo = await openStory();
    await status('Your progress did not load, so no mission is marked. Play still goes on where you left off.');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Next')).toBeNull();
    expect(await launchedBy(navigateTo, 'Play')).toEqual({ play: '1', kind: 'campaign', story: 'rise', difficulty: 'normal' });
    fireEvent.click(mission(/Knightfall/));
    expect((await launchedBy(navigateTo, 'Play mission 7')).mission).toBe('7');
  });

  it.each([
    ['story', { play: '1', kind: 'campaign', difficulty: 'normal' }],
    ['galactic', { play: '1', kind: 'galactic', scenario: 'all', difficulty: 'normal' }],
  ])('Continue goes on with the %s', async (kind, query) => {
    localStorage.setItem('cozy.openbf.kind', JSON.stringify({ kind }));
    const navigateTo = renderAt('/arcade/openbf?play=1');
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    expect(Object.fromEntries(new URL(navigateTo.mock.calls[0][0]).searchParams)).toEqual(query);
  });

  it('keeps the battle set up when the difficulty changes before the maps load', async () => {
    const saved = { map: 'bf2_hot1', mode: '1flag', era: 'gcw', bots: 32, difficulty: 'normal', cheats: false, awards: true };
    localStorage.setItem('cozy.openbf.lobbyDraft', JSON.stringify(saved));
    const { fetch: answered } = globalThis;
    vi.stubGlobal('fetch', vi.fn((url, opts) => (url.endsWith('/arcade/openbf/meta') ? new Promise(() => {}) : answered(url, opts))));
    await openStory();
    choose('Difficulty', 'Hard');
    expect(JSON.parse(localStorage.getItem('cozy.openbf.lobbyDraft'))).toEqual({ ...saved, difficulty: 'hard' });
  });

  it('still joins friends by code, and their closed room leads to a battle', async () => {
    const { fetch: answered } = globalThis;
    vi.stubGlobal('fetch', vi.fn((url, opts) => (url.includes('/openbf/rooms/') ? Promise.resolve(Response.json({ detail: 'Room not found.' }, { status: 404 })) : answered(url, opts))));
    await openStory();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Room code' }), { target: { value: 'bf2-kas2-abc123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join by code' }));
    fireEvent.click(await screen.findByRole('link', { name: 'Start your own battle' }));
    expect((await screen.findByRole('radio', { name: 'One battle' })).getAttribute('aria-checked')).toBe('true');
  });

  it('opens on the kind played last, not on one only looked at, and asks for progress only on the story', async () => {
    const asked = () => fetch.mock.calls.filter(([url]) => url.includes('/matches')).length;
    const navigateTo = renderAt('/arcade/openbf');
    expect(await screen.findByRole('radio', { name: 'Story' })).toBeTruthy();
    expect(asked()).toBe(0);
    fireEvent.click(screen.getByRole('radio', { name: 'Story' }));
    await waitFor(() => expect(asked()).toBe(1));
    expect(localStorage.getItem('cozy.openbf.kind')).toBeNull();
    await launchedBy(navigateTo, 'Play training');
    cleanup();
    renderAt('/arcade/openbf');
    expect((await screen.findByRole('radio', { name: 'Story' })).getAttribute('aria-checked')).toBe('true');
    expect(await screen.findByRole('radiogroup', { name: 'Mission' })).toBeTruthy();
  });
});

describe('OpenbfLobby rooms', () => {
  const ROOM = 'openbf/rooms/bf2-kas2-abc123';
  let server;
  let calls;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setInterval', 'clearInterval'] });
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    localStorage.clear();
    calls = [];
    server = { room: guestRoom(), rooms: [], replies: {} };
    vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET' } = {}) => {
      const path = url.replace('https://api.example.test/arcade/', '');
      calls.push(`${method} ${path}`);
      const reply = await server.replies[`${method} ${path}`]?.();
      if (reply) return reply;
      if (path === 'openbf/meta') return Response.json(META);
      if (path === 'openbf/rooms') return Response.json({ rooms: server.rooms });
      if (path === 'sessions') return Response.json({ launch_url: 'https://play.example.test/arcade/w/wl.tok/' });
      return Response.json(server.room);
    }));
  });

  afterEach(() => { vi.useRealTimers(); });

  const nextPoll = () => act(() => vi.advanceTimersByTimeAsync(2000));
  const kicked = () => Response.json({ detail: { code: 'arcade_room.kicked', message: 'The host removed you from this room.' } }, { status: 403 });

  const playing = (patch) => ({ ...makeRoom().settings, scenario: 'all', mission: 0, ...patch });

  it.each([
    [{ kind: 'galactic', scenario: 'imp' }, { mode: 'galactic', scenario: 'imp' }],
    [{ kind: 'story', mission: 17 }, { mode: 'campaign', mission: '17' }],
  ])('starts what the room plays: %o', async (plays, query) => {
    signIn('u-host');
    server.room = makeRoom({ settings: playing(plays) });
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');
    fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    expect(Object.fromEntries(new URL(navigateTo.mock.calls[0][0]).searchParams)).toEqual({
      play: '1', room: 'bf2-kas2-abc123', ...query, difficulty: 'normal', awards: '1', players: '1', name: 'Rex',
    });
  });

  it('lets the host change what the room plays, and shows it to the others', async () => {
    signIn('u-host');
    const sent = [];
    const { fetch: answered } = globalThis;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (opts.method === 'PATCH') {
        sent.push(JSON.parse(opts.body));
        server.room = { ...server.room, settings: { ...server.room.settings, ...sent.at(-1) } };
      }
      return url.includes('/matches') ? Promise.resolve(Response.json({ recent: [], best_by_map: [] })) : answered(url, opts);
    }));
    server.room = makeRoom({ settings: playing({ kind: 'battle' }) });
    renderAt('/arcade/openbf/bf2-kas2-abc123');
    fireEvent.click(await screen.findByRole('radio', { name: 'Galactic Conquest' }));
    fireEvent.click(await screen.findByRole('radio', { name: /^Republic/ }));
    await waitFor(() => expect(sent).toEqual([{ kind: 'galactic' }, { scenario: 'rep' }]));
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Story' }).getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(screen.getByRole('radio', { name: 'Story' }));
    fireEvent.click(await screen.findByRole('radio', { name: /Knightfall/ }));
    await waitFor(() => expect(sent.at(-1)).toEqual({ mission: 7 }));
    fireEvent.click(await screen.findByRole('radio', { name: /^Clone Wars/ }));
    await waitFor(() => expect(sent.at(-1)).toEqual({ mission: 18 }));
    fireEvent.click(await screen.findByRole('radio', { name: /Tipoca City/ }));
    await waitFor(() => expect(sent.at(-1)).toEqual({ mission: 22 }));
    cleanup();
    signIn('u-guest');
    server.room = guestRoom({ settings: playing({ kind: 'story', mission: 7 }), status: 'waiting', match_seq: 0 });
    renderAt('/arcade/openbf/bf2-kas2-abc123');
    expect(await screen.findByRole('heading', { name: 'Knightfall' })).toBeTruthy();
    expect(screen.getByText('Story · Coruscant · Normal')).toBeTruthy();
    cleanup();
    server.room = guestRoom({ settings: playing({ kind: 'story', mission: 22 }), status: 'waiting', match_seq: 0 });
    renderAt('/arcade/openbf/bf2-kas2-abc123');
    expect(await screen.findByRole('heading', { name: 'Tipoca City' })).toBeTruthy();
  });

  it('invites friends to the kind of battle on the page', async () => {
    signIn('u-host');
    const bodies = [];
    const { fetch: answered } = globalThis;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (opts.method === 'POST' && url.endsWith('/openbf/rooms')) {
        bodies.push(JSON.parse(opts.body));
        return Promise.resolve(Response.json(makeRoom()));
      }
      return answered(url, opts);
    }));
    renderAt('/arcade/openbf');
    fireEvent.click(await screen.findByRole('radio', { name: 'Galactic Conquest' }));
    choose('Side', /^Separatists/);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Invite friends' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Invite friends' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ kind: 'galactic', scenario: 'cis', map: 'tat2' });
  });

  it.each([
    ['waiting', [['PATCH', '/openbf/rooms/bf2-kas2-abc123', 'tat2']]],
    ['in_progress', []],
  ])('invites friends to the room the player already hosts (%s)', async (status, expected) => {
    signIn('u-host');
    const sent = [];
    const { fetch: answered } = globalThis;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (['POST', 'PATCH'].includes(opts.method) && url.includes('/openbf/rooms')) {
        sent.push([opts.method, url.slice(url.indexOf('/openbf/')), JSON.parse(opts.body || '{}').map]);
        return Promise.resolve(Response.json(makeRoom()));
      }
      if (url.endsWith('/arcade/openbf/rooms')) return Promise.resolve(Response.json({ rooms: [makeRoom({ status })] }));
      return answered(url, opts);
    }));
    renderAt('/arcade/openbf');
    await mapsLoaded();
    choose('Map', /Tatooine: Mos Eisley/);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Invite friends' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Invite friends' }));
    expect(await screen.findByText(/Invite link copied|openbf\/bf2-kas2-abc123\?play=1/)).toBeTruthy();
    expect(sent.filter(([method, url]) => method === 'PATCH' || url.endsWith('/rooms'))).toEqual(expected);
  });

  it('invites friends to the story on the page when the progress did not load', async () => {
    signIn('u-host');
    const bodies = [];
    const { fetch: answered } = globalThis;
    vi.stubGlobal('fetch', vi.fn((url, opts = {}) => {
      if (url.endsWith('/arcade/matches?game=openbf')) return Promise.resolve(Response.json({ detail: 'Busy.' }, { status: 502 }));
      if (opts.method === 'POST' && url.endsWith('/openbf/rooms')) {
        bodies.push(JSON.parse(opts.body));
        return Promise.resolve(Response.json(makeRoom()));
      }
      return answered(url, opts);
    }));
    renderAt('/arcade/openbf');
    fireEvent.click(await screen.findByRole('radio', { name: 'Story' }));
    fireEvent.click(await screen.findByRole('radio', { name: /^Galactic Civil War/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Invite friends' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Invite friends' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ kind: 'story', mission: 25 });
  });

  it('waits for the host to load, holds the seat, then goes in', async () => {
    signIn('u-guest');
    server.room = guestRoom({ hostIn: false });
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123?play=1', vi.fn(() => calls.push('navigate')));
    expect(await screen.findByText(/Waiting for Rex to load the battle/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    await nextPoll();
    expect(navigateTo).not.toHaveBeenCalled();

    server.room = guestRoom();
    await nextPoll();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(calls.slice(-4)).toEqual(['POST sessions', `POST ${ROOM}/launch`, 'POST telemetry/load', 'navigate']);
  });

  it('brings a guest who came back to the lobby into the next match, once', async () => {
    signIn('u-guest');
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');
    expect(await screen.findByText('Rex is in the game. You can join now.')).toBeTruthy();
    await nextPoll();
    server.room = guestRoom({ match_seq: 2, hostIn: false });
    await nextPoll();
    expect(navigateTo).not.toHaveBeenCalled();
    server.room = guestRoom({ match_seq: 2 });
    await nextPoll();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    await nextPoll();
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it('counts a new match every time the host presses Play', async () => {
    signIn('u-host');
    server.room = makeRoom({ status: 'in_progress', match_seq: 1 });
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(calls).toContain(`POST ${ROOM}/start`);
    expect(calls).toContain(`POST ${ROOM}/launch`);
  });

  it.each([
    ['Cody', 'Cody'],
    ['Matthew Ho', 'Matthew Ho'],
    ['Alexander Hamilton', 'Alexander'],
    ['Zoë  🎮 Müller', 'Zoe Muller'],
    ['Bartholomew', 'Bartholome'],
    ['小明', null],
  ])('passes the display name %s to the game as %s', async (name, sent) => {
    signIn('u-guest');
    server.room = guestRoom();
    server.room.members[1].name = name;
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123?play=1');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('name')).toBe(sent);
  });

  it('leaves only after a poll in flight has come back, and polls no more', async () => {
    signIn('u-guest');
    renderAt('/arcade/openbf/bf2-kas2-abc123');
    const leave = await screen.findByRole('button', { name: 'Leave room' });
    await waitFor(() => expect(leave.disabled).toBe(false));
    let answer;
    server.replies[`GET ${ROOM}`] = () => new Promise((resolve) => { answer = () => resolve(null); });
    await nextPoll();
    fireEvent.click(leave);
    await nextPoll();
    expect(calls).not.toContain(`POST ${ROOM}/leave`);
    answer();
    expect(await screen.findByText('Invite friends')).toBeTruthy();
    await nextPoll();
    expect(calls.slice(calls.indexOf(`POST ${ROOM}/leave`))).not.toContain(`GET ${ROOM}`);
  });

  it('asks for the maps again in a room until they come, and then no more', async () => {
    signIn('u-guest');
    server.replies['GET openbf/meta'] = () => Response.json({ detail: 'Busy.' }, { status: 502 });
    renderAt('/arcade/openbf/bf2-kas2-abc123');
    const asked = () => calls.filter((call) => call === 'GET openbf/meta').length;
    await waitFor(() => expect(asked()).toBe(1));
    expect((await screen.findByRole('button', { name: 'Play' })).disabled).toBe(true);
    server.replies = {};
    await nextPoll();
    await nextPoll();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    await nextPoll();
    await nextPoll();
    expect(asked()).toBe(2);
  });

  it('puts a kicked player back only when they ask', async () => {
    signIn('u-guest');
    server.replies[`GET ${ROOM}`] = kicked;
    server.replies[`POST ${ROOM}/join`] = () => Response.json({ detail: 'Try again in 42 s.' }, { status: 429 });
    renderAt('/arcade/openbf/bf2-kas2-abc123');
    expect(await screen.findByText('The host removed you from this room.')).toBeTruthy();
    await nextPoll();
    expect(calls.filter((call) => call.includes(ROOM))).toEqual([`GET ${ROOM}`]);

    fireEvent.click(screen.getByRole('button', { name: 'Join again' }));
    expect(await screen.findByText('Try again in 42 s.')).toBeTruthy();
    server.replies = {};
    fireEvent.click(screen.getByRole('button', { name: 'Join again' }));
    expect(await screen.findByRole('button', { name: 'Leave room' })).toBeTruthy();
  });

  it('explains a room on another version instead of joining it, until its host restarts', async () => {
    signIn('u-guest');
    server.room = guestRoom({ compatible: false });
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123?play=1');
    expect(await screen.findByText(/This battle runs on a different version of the game/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Waiting for the host' }).disabled).toBe(true);
    expect(screen.getByRole('link', { name: 'Start your own battle' })).toBeTruthy();
    await nextPoll();
    expect(navigateTo).not.toHaveBeenCalled();
    server.room = guestRoom({ match_seq: 2 });
    await nextPoll();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['pressing Leave room', 'u-guest', () => guestRoom(), 'Leave room', '/leave'],
    ['closing your own room', 'u-host', () => makeRoom({ status: 'in_progress', match_seq: 1 }), 'Close room', '/close'],
  ])('%s calls off an automatic launch', async (_, user, room, button, path) => {
    signIn(user);
    server.room = room();
    let answer;
    server.replies['POST sessions'] = () => new Promise((resolve) => { answer = () => resolve(null); });
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123?play=1');
    await waitFor(() => expect(answer).toBeTruthy());
    const leave = screen.getByText(button);
    await waitFor(() => expect(leave.disabled).toBe(false));
    fireEvent.click(leave);
    answer();
    expect(await screen.findByText('Invite friends')).toBeTruthy();
    expect(calls).toContain(`POST ${ROOM}${path}`);
    expect(calls).not.toContain(`POST ${ROOM}/start`);
    expect(calls).not.toContain(`POST ${ROOM}/launch`);
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it.each([
    ['guest', 'u-guest', () => guestRoom()],
    ['host', 'u-host', () => makeRoom({ status: 'in_progress', match_seq: 1 })],
  ])('tries a failed automatic launch again for a %s', async (_, user, room) => {
    signIn(user);
    server.room = room();
    server.replies['POST sessions'] = () => Response.json({ detail: 'The game is busy.' }, { status: 409 });
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123?play=1');
    expect(await screen.findByText('The game is busy.')).toBeTruthy();
    expect(screen.queryByText('Dropping you into the battle…')).toBeNull();
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
    expect(navigateTo).not.toHaveBeenCalled();
    server.replies = {};
    await nextPoll();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    await nextPoll();
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it('launches once when the host connects while a guest’s own Play is running', async () => {
    signIn('u-guest');
    server.room = guestRoom({ hostIn: false });
    const answers = [];
    server.replies['POST sessions'] = () => new Promise((resolve) => { answers.push(() => resolve(null)); });
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(answers).toHaveLength(1));
    server.room = guestRoom();
    await nextPoll();
    answers.forEach((answer) => answer());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    await nextPoll();
    expect(answers).toHaveLength(1);
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it('stays in the lobby when opening the game shows that the room runs another version', async () => {
    signIn('u-guest');
    server.replies[`POST ${ROOM}/launch`] = () => {
      server.room = guestRoom({ compatible: false });
      return null;
    };
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123?play=1');
    expect(await screen.findByText('This battle runs on a different version of the game.')).toBeTruthy();
    await nextPoll();
    expect(await screen.findByText(/You go in when Rex starts the next one/)).toBeTruthy();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('launches a host whose session was refreshed in the middle of it', async () => {
    signIn('u-host');
    server.room = makeRoom({ status: 'in_progress', match_seq: 1 });
    let answer;
    server.replies['POST sessions'] = () => new Promise((resolve) => { answer = () => resolve(null); });
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123?play=1');
    await waitFor(() => expect(answer).toBeTruthy());
    const refreshed = { access_token: 'supa-jwt', user: { id: 'u-host', is_anonymous: false } };
    await act(async () => mockOnAuthStateChange.mock.calls.forEach(([told]) => told('SIGNED_IN', refreshed)));
    await nextPoll();
    server.replies = {};
    answer();
    await nextPoll();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    await nextPoll();
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it('does not open the game for a player removed while it was loading', async () => {
    signIn('u-guest');
    server.replies[`POST ${ROOM}/launch`] = () => {
      server.replies[`GET ${ROOM}`] = kicked;
      return Response.json({ detail: 'Join the room first.' }, { status: 403 });
    };
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123?play=1');
    expect(await screen.findByText('Join the room first.')).toBeTruthy();
    await nextPoll();
    expect(await screen.findByText('The host removed you from this room.')).toBeTruthy();
    expect(screen.queryByText('Join the room first.')).toBeNull();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('Quick Play starts your own battle when the only live room’s host is not there', async () => {
    signIn('u-guest');
    server.rooms = [guestRoom({ hostIn: false })];
    const navigateTo = renderAt('/arcade/openbf?play=1');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('kind')).toBe('instant');
    expect(calls.some((call) => call.includes(ROOM))).toBe(false);
  });

  it('Quick Play takes a host back into their own running room', async () => {
    signIn('u-host');
    server.room = makeRoom({ status: 'in_progress', match_seq: 1 });
    server.rooms = [server.room];
    const navigateTo = renderAt('/arcade/openbf?play=1');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const url = new URL(navigateTo.mock.calls[0][0]);
    expect(url.searchParams.get('room')).toBe('bf2-kas2-abc123');
    expect(new URLSearchParams(url.hash.slice(1)).get('role')).toBe('host');
  });

  it('Continue on a story goes back into the player’s own running room, and not into anybody else’s', async () => {
    localStorage.setItem('cozy.openbf.kind', JSON.stringify({ kind: 'story' }));
    signIn('u-guest');
    const live = guestRoom({ settings: { ...makeRoom().settings, kind: 'story', mission: 4 } });
    server.room = live;
    server.rooms = [live];
    let navigateTo = renderAt('/arcade/openbf?play=1');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('room')).toBe('bf2-kas2-abc123');

    cleanup();
    localStorage.setItem('cozy.openbf.kind', JSON.stringify({ kind: 'story' }));
    server.rooms = [{ ...live, members: live.members.filter((m) => m.user_id !== 'u-guest') }];
    navigateTo = renderAt('/arcade/openbf?play=1');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('kind')).toBe('campaign');
  });

  it('Quick Play passes over rooms it cannot join', async () => {
    signIn('u-guest');
    server.rooms = [guestRoom({ code: 'tat2-older1', compatible: false }), guestRoom()];
    server.replies[`GET ${ROOM}`] = kicked;
    const navigateTo = renderAt('/arcade/openbf?play=1');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(new URL(navigateTo.mock.calls[0][0]).searchParams.get('kind')).toBe('instant');
    expect(calls.some((call) => call.includes('tat2-older1'))).toBe(false);
  });

  it('surfaces On this screen split-screen in online rooms for both host and guest and forwards couch on launch', async () => {
    signIn('u-host');
    server.room = makeRoom({ status: 'in_progress', match_seq: 1 });
    const hostNav = renderAt('/arcade/openbf/bf2-kas2-abc123');
    const playBtn = await screen.findByRole('button', { name: 'Play' });
    expect(playBtn.getAttribute('data-slot')).toBe('button');
    choose('On this screen', '2 players: A controller each');
    fireEvent.click(playBtn);
    await waitFor(() => expect(hostNav).toHaveBeenCalledTimes(1));
    expect(new URL(hostNav.mock.calls[0][0]).searchParams.get('couch')).toBe('2,pads');

    cleanup();
    signIn('u-guest');
    server.room = guestRoom({ hostIn: false });
    const guestNav = renderAt('/arcade/openbf/bf2-kas2-abc123');
    expect(await screen.findByRole('radio', { name: '2 players: A controller each', checked: true })).toBeTruthy();
    choose('On this screen', '4 players: A controller each');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(guestNav).toHaveBeenCalledTimes(1));
    expect(new URL(guestNav.mock.calls[0][0]).searchParams.get('couch')).toBe('4,pads');
  });
});

describe('OpenbfLobby battle picker', () => {
  let sent;
  let reply;

  beforeEach(() => {
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    localStorage.clear();
    signIn('u-host');
    sent = [];
    reply = () => Response.json({});
    vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
      if (url.endsWith('/arcade/openbf/meta')) return Response.json(META);
      if (url.endsWith('/arcade/openbf/rooms')) return Response.json({ rooms: [] });
      if (opts.method === 'PATCH') { sent.push(JSON.parse(opts.body)); return reply(); }
      if (url.includes('/openbf/rooms/')) return Response.json(makeRoom());
      return Response.json({});
    }));
  });

  it('shows the picked map large, with what the battle will be', async () => {
    renderAt('/arcade/openbf');
    await mapsLoaded();
    const picture = () => spotlight().querySelector('img').getAttribute('src');
    expect(within(spotlight()).getByRole('heading', { name: 'Tatooine: Mos Eisley' })).toBeTruthy();
    expect(picture()).toContain('bf-map-mos-eisley');
    choose('Game', /Battlefront I\b/);
    expect(within(spotlight()).getByRole('heading', { name: 'Bespin: Cloud City' })).toBeTruthy();
    expect(picture()).toContain('bf-map-cloud-city');
    expect(spotlight().textContent).toContain('suspended above Bespin’s clouds.');
    choose('Map', /Geonosis: Spire/);
    expect(picture()).toContain('bf-map-geonosis-spire');
    choose('Bots', '32 bots');
    choose('Difficulty', 'Elite');
    expect(within(spotlight()).getByText('Conquest · Clone Wars (Republic vs Separatists) · 32 bots · Elite')).toBeTruthy();
    choose('Bots', 'No bots');
    expect(within(spotlight()).getByText(/· No bots · Elite$/)).toBeTruthy();
  });

  it('has no dropdown outside the custom rules', async () => {
    renderAt('/arcade/openbf');
    await mapsLoaded();
    expect([...document.querySelectorAll('select')].filter((select) => !select.closest('details'))).toEqual([]);
    for (const kind of ['Galactic Conquest', 'Story']) {
      fireEvent.click(screen.getByRole('radio', { name: kind }));
      expect(document.querySelectorAll('select')).toHaveLength(0);
    }
  });

  it('narrows the maps to a kind of place, and offers only kinds the game has', async () => {
    renderAt('/arcade/openbf');
    await mapsLoaded();
    const shown = () => within(screen.getByRole('group', { name: 'Show maps' })).getAllByRole('button').map((button) => button.textContent);
    const show = (name) => fireEvent.click(screen.getByRole('button', { name }));
    expect(shown()).toEqual(['All', 'Fan Favorites', 'Urban', 'Wilderness', 'Space']);
    show('Space');
    expect(screen.getByRole('button', { name: 'Space' }).getAttribute('aria-pressed')).toBe('true');
    expect(choices('Map')).toEqual(['Space Yavin, Space, Orbital']);
    expect(within(spotlight()).getByRole('heading', { name: 'Tatooine: Mos Eisley' })).toBeTruthy();
    choose('Game', /Battlefront I\b/);
    expect(shown()).toEqual(['All', 'Fan Favorites', 'Urban', 'Wilderness']);
    expect(screen.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('true');
    expect(choices('Map')).toHaveLength(2);
    show('Wilderness');
    expect(choices('Map')).toEqual(['Geonosis: Spire, Desert, Large']);
  });

  it('keeps the focus on a map while the room saves it, and takes no second pick until then', async () => {
    let answer;
    reply = () => new Promise((resolve) => { answer = () => resolve(Response.json(makeRoom())); });
    renderAt('/arcade/openbf/bf2-kas2-abc123');
    await mapsLoaded();
    const space = screen.getByRole('radio', { name: /Space Yavin/ });
    space.focus();
    fireEvent.click(space);
    await waitFor(() => expect(space.getAttribute('aria-disabled')).toBe('true'));
    expect(document.activeElement).toBe(space);
    choose('Map', /Tatooine/);
    choose('Mode', /^Hunt/);
    choose('Game', /Battlefront I\b/);
    expect(sent).toEqual([{ map: 'bf2_spa1', mode: 'ass', era: 'gcw' }]);
    await act(async () => answer());
    await waitFor(() => expect(space.getAttribute('aria-disabled')).toBeNull());
  });

  it('shows where a campaign begins, and the place of the picked mission', async () => {
    renderAt('/arcade/openbf');
    await mapsLoaded();
    const picture = () => spotlight().querySelector('img').getAttribute('src');
    fireEvent.click(screen.getByRole('radio', { name: 'Galactic Conquest' }));
    expect(picture()).toContain('bf-map-hoth-echo-base');
    choose('Side', /^Republic/);
    expect(picture()).toContain('bf-map-kamino-tipoca');
    expect(within(spotlight()).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Kamino', 'Coruscant', 'Naboo']);
    fireEvent.click(screen.getByRole('radio', { name: 'Story' }));
    fireEvent.click(await screen.findByRole('radio', { name: /Tying up Loose Ends/ }));
    expect(picture()).toContain('bf-map-mustafar-refinery');
    expect(within(spotlight()).getByRole('heading', { name: 'Tying up Loose Ends' })).toBeTruthy();
    expect(within(spotlight()).getByText('Story · Mustafar · Normal')).toBeTruthy();
  });
});

describe('OpenbfLobby background cache', () => {
  const TITLE = 'Battlefront background cache';
  const PLAYER = 'https://play.example.test';
  const PAGE = `${PLAYER}/arcade/openbf/web/preload`;
  const chromium = (value) => Object.defineProperty(navigator, 'userAgentData', { configurable: true, value });
  const frame = () => screen.queryByTitle(TITLE);
  const nextFrame = async () => {
    const found = await screen.findByTitle(TITLE, {}, { timeout: 4000 });
    await act(() => vi.advanceTimersByTimeAsync(0));
    return found;
  };
  const tell = (iframe, data, { origin = PLAYER, source = iframe.contentWindow } = {}) => fireEvent(window, new MessageEvent('message', {
    origin, source, data: { type: 'cozy-openbf-preload', map: 'bf1_bes2', engineReady: false, cachedMb: 0, totalMb: 0, done: false, ...data },
  }));
  let expiresIn;
  let answers;
  let fetchMock;
  const mints = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/arcade/openbf/preload'));

  beforeEach(() => {
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    localStorage.clear();
    localStorage.setItem('cozy.openbf.lobbyDraft', JSON.stringify({ map: 'bf1_bes2', mode: 'con', era: 'gcw', bots: 16, difficulty: 'normal' }));
    signIn('u-host');
    chromium({ brands: [] });
    expiresIn = 1800;
    answers = {};
    fetchMock = vi.fn(async (url, opts = {}) => {
      const path = url.split('/arcade/')[1];
      const answer = answers[`${opts.method || 'GET'} ${path}`];
      if (answer) return answer();
      const reply = path === 'openbf/meta' ? META
        : path === 'openbf/rooms' ? { rooms: [] }
          : path === 'openbf/preload' ? { preload_url: `${PAGE}#ticket=wl.scoped`, expires_at: Date.now() / 1000 + expiresIn }
            : path === 'sessions' ? { launch_url: `${PLAYER}/arcade/w/wl.tok/`, profile_token: 'wp.tok' }
              : path.startsWith('openbf/rooms/') ? makeRoom() : {};
      return { ok: true, json: async () => reply };
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
  });
  afterEach(() => { cleanup(); delete navigator.userAgentData; delete navigator.connection; });

  it('downloads the picked map in a hidden frame and says how far it is', async () => {
    renderAt('/arcade/openbf');
    await mapsLoaded();
    expect(frame()).toBeNull();
    const iframe = await nextFrame();
    expect(iframe.getAttribute('src')).toBe(`${PAGE}?map=bf1_bes2#ticket=wl.scoped`);
    expect(iframe).toHaveAttribute('aria-hidden', 'true');
    expect(iframe).toHaveAttribute('tabindex', '-1');
    expect(iframe).toHaveAttribute('referrerpolicy', 'strict-origin');

    tell(iframe, { cachedMb: 42, totalMb: 145 }, { origin: 'https://evil.example.test' });
    tell(iframe, { cachedMb: 42, totalMb: 145 }, { source: window });
    tell(iframe, { cachedMb: '42', totalMb: 145 });
    tell(iframe, { cachedMb: 42, totalMb: 145, map: 'tat2' });
    tell(iframe, { cachedMb: 42, totalMb: 145, type: 'other' });
    tell(iframe, {});
    expect(screen.queryByText(/Caching|cached/)).toBeNull();
    tell(iframe, { cachedMb: 42.2, totalMb: 144.9 });
    expect(document.querySelector('.openbf-notes')).toHaveTextContent('Caching Bespin: Cloud City · 42 / 145 MB');
    tell(iframe, { cachedMb: 100, totalMb: 144.9, engineReady: true, done: true });
    expect(screen.queryByText(/Caching|cached/)).toBeNull();
    tell(iframe, { cachedMb: 144.9, totalMb: 144.9, done: true });
    expect(screen.queryByText(/Caching|cached/)).toBeNull();
    tell(iframe, { cachedMb: 144.9, totalMb: 144.9, engineReady: true, done: true });
    expect(screen.getByText('Bespin: Cloud City cached · Fast launch')).toBeInTheDocument();
  });

  it('waits for the player to settle on a map, and uses one address for all', async () => {
    renderAt('/arcade/openbf');
    await mapsLoaded();
    const first = await nextFrame();
    tell(first, { cachedMb: 1, totalMb: 2 });
    choose('Map', /Geonosis: Spire/);
    expect(frame()).toBeNull();
    expect(screen.queryByText(/Caching/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(900));
    choose('Map', /Bespin: Cloud City/);
    await act(() => vi.advanceTimersByTimeAsync(900));
    expect(frame()).toBeNull();
    choose('Map', /Geonosis: Spire/);
    expect((await nextFrame()).getAttribute('src')).toContain('?map=bf1_geo1#');
    expect(mints()).toHaveLength(1);
  });

  it('gets a new address when the one it has is about to run out', async () => {
    renderAt('/arcade/openbf');
    await mapsLoaded();
    await nextFrame();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 21 * 60 * 1000);
    choose('Map', /Geonosis: Spire/);
    await nextFrame();
    expect(mints()).toHaveLength(2);
  });

  it('removes the frame before the game opens, and brings it back after a failed launch', async () => {
    let finish;
    answers['POST sessions'] = () => new Promise((done) => { finish = done; });
    const navigateTo = renderAt('/arcade/openbf');
    await mapsLoaded();
    await nextFrame();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(frame()).toBeNull();
    await waitFor(() => expect(finish).toBeDefined());
    await act(async () => finish({ ok: false, status: 503, json: async () => ({ detail: 'Busy.' }) }));
    await nextFrame();
    expect(navigateTo).not.toHaveBeenCalled();

    answers = {};
    navigateTo.mockImplementation(() => expect(frame()).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(frame()).toBeNull();
    // Back from the game, to the page as it was.
    fireEvent(window, Object.assign(new Event('pageshow'), { persisted: true }));
    await nextFrame();
  });

  it('downloads the map of the room, also for guests, and not while its battle opens', async () => {
    answers['GET openbf/rooms/bf2-kas2-abc123'] = async () => ({ ok: true, json: async () => guestRoom({ status: 'waiting' }) });
    const navigateTo = renderAt('/arcade/openbf/bf2-kas2-abc123');
    const iframe = await nextFrame();
    expect(iframe.getAttribute('src')).toContain('?map=bf2_kas2#');
    tell(iframe, { map: 'bf2_kas2', cachedMb: 3, totalMb: 9 });
    expect(screen.getByText('Caching Kashyyyk: Docks · 3 / 9 MB')).toBeInTheDocument();
    navigateTo.mockImplementation(() => expect(frame()).toBeNull());
    answers['GET openbf/rooms/bf2-kas2-abc123'] = async () => ({ ok: true, json: async () => guestRoom({ match_seq: 2 }) });
    // An answer over the network leaves the page time to draw.
    let finish;
    answers['POST sessions'] = () => new Promise((done) => { finish = done; });
    await skipUntil(() => finish);
    expect(frame()).toBeNull();
    await act(async () => finish({ ok: true, json: async () => ({ launch_url: `${PLAYER}/arcade/w/wl.tok/` }) }));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    expect(frame()).toBeNull();
  });

  it('downloads nothing on a phone, outside Chromium, with data saver, on mobile data or for another kind of game', async () => {
    const stays = async () => {
      renderAt('/arcade/openbf');
      await screen.findByRole('radiogroup', { name: 'Kind of battle' });
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(frame()).toBeNull();
      expect(mints()).toEqual([]);
      cleanup();
    };
    const connection = (value) => Object.defineProperty(navigator, 'connection', { configurable: true, value });
    chromium({ brands: [], mobile: true });
    await stays();
    chromium(undefined);
    await stays();
    chromium({ brands: [] });
    connection({ saveData: true });
    await stays();
    connection({ type: 'cellular' });
    await stays();
    delete navigator.connection;
    localStorage.setItem('cozy.openbf.kind', JSON.stringify({ kind: 'galactic' }));
    await stays();
  });

  it('says nothing when there is no address to be had', async () => {
    answers['POST openbf/preload'] = async () => ({ ok: false, status: 503, json: async () => ({ detail: 'No.' }) });
    renderAt('/arcade/openbf');
    await mapsLoaded();
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(mints()).toHaveLength(1);
    expect(frame()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
