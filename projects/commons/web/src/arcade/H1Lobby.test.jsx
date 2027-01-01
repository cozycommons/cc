import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

import H1Lobby, {
  buildCozyLauncherUri,
  buildH1ClientCommand,
  buildH1ServerCommand,
  computeCmPer360,
} from './H1Lobby.jsx';

const HOST_SESSION = {
  access_token: 'supa-jwt-host',
  user: { id: 'u-host', is_anonymous: false },
};

const GUEST_SESSION = {
  access_token: 'supa-jwt-guest',
  user: { id: 'u-guest', is_anonymous: false },
};

const PRESETS = [
  {
    id: 'shipment_ffa_chaos',
    name: 'Shipment FFA Chaos',
    description: 'Non-stop close-quarters Free-for-All mayhem on Shipment.',
    map: 'mp_shipment',
    gametype: 'dm',
    bots_count: 11,
    bot_difficulty: 1,
    max_clients: 12,
    score_limit: 30,
    time_limit: 10,
  },
  {
    id: 'crash_tdm_classic',
    name: 'Crash 6v6 TDM',
    description: 'Iconic 6v6 Team Deathmatch on Crash.',
    map: 'mp_crash',
    gametype: 'war',
    bots_count: 10,
    bot_difficulty: 1,
    max_clients: 12,
    score_limit: 75,
    time_limit: 10,
  },
];

const META = {
  game: 'h1',
  runtime: 'h1-mod',
  maps: [
    { id: 'mp_shipment', label: 'Shipment' },
    { id: 'mp_crash', label: 'Crash' },
    { id: 'mp_backlot', label: 'Backlot' },
  ],
  gametypes: [
    { id: 'war', label: 'Team Deathmatch' },
    { id: 'dm', label: 'Free-for-All' },
    { id: 'dom', label: 'Domination' },
  ],
  bot_difficulties: [
    { value: 0, label: 'Recruit' },
    { value: 1, label: 'Regular' },
    { value: 2, label: 'Hardened / Veteran' },
  ],
  presets: PRESETS,
  networking: {
    transport: 'cozy-tunnel',
    udp_port: 27016,
    tcp_ports: [],
    lan_only: true,
    public_master_server: false,
  },
  official_links: {
    h1_mod_releases: 'https://github.com/auroramod/h1-mod/releases',
    steam_mwr_sp: 'https://store.steampowered.com/app/393080/',
    steam_mwr_mp: 'https://store.steampowered.com/app/393100/',
  },
  fridge: {
    configured: true,
    saves_found: true,
    app: 'arcade',
    class: 'irreplaceable',
    label: 'h1-saves',
    owner_only: true,
    scope: 'personal_saves_and_configs_only',
    steam_game_excluded: true,
  },
};

function renderLobby(initialEntry = '/arcade/h1', props = {}) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/arcade/h1/:code?" element={<H1Lobby {...props} />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('H1 command helpers', () => {
  it('builds loopback client and dedicated sv_lanOnly host commands', () => {
    const launch = {
      role: 'host',
      udp_port: 27016,
      room_password: 'CozySecretPass99',
      cfg_name: 'cozy_h1.cfg',
    };
    expect(buildH1ClientCommand(launch)).toBe(
      'h1-mod.exe -multiplayer +set cg_auto_update 0 +set password CozySecretPass99 +connect 127.0.0.1:27016',
    );
    expect(buildH1ServerCommand(launch)).toBe(
      'h1-mod.exe -dedicated +set cg_auto_update 0 +set onlinegame 1 +set net_port 27016 +set sv_lanOnly 1 ' +
        '+set g_password CozySecretPass99 +exec cozy_h1.cfg +map_rotate',
    );
    expect(buildH1ServerCommand({ ...launch, role: 'guest' })).toBe('');
  });

  it('builds a secret-free cozy-arcade:// thin-launcher URI', () => {
    const uri = buildCozyLauncherUri({
      game: 'h1',
      room: 'h1-abc123',
      ticket: 'h1l.payload.sig',
      apiBase: 'https://api.cozycommons.dev/',
    });
    expect(uri).toBe(
      'cozy-arcade://launch?game=h1&room=h1-abc123&ticket=h1l.payload.sig&api=https%3A%2F%2Fapi.cozycommons.dev',
    );
    expect(uri).not.toContain('password');
    expect(buildCozyLauncherUri({ game: 'h1', room: '', ticket: 'x' })).toBe('');
    expect(computeCmPer360(800, 2.5)).toBe(20.8);
    expect(computeCmPer360(0, 2.5)).toBeNull();
  });
});

describe('H1Lobby', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({ data: { session: HOST_SESSION } });
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
  });

  it('creates a private MWR room from a preset and renders host dedicated + cozy-tunnel UDP 27016 launch bundle', async () => {
    const waitingRoom = {
      code: 'h1-abc123',
      status: 'waiting',
      match_seq: 0,
      is_host: true,
      member_count: 1,
      all_ready: true,
      settings: {
        map: 'mp_shipment',
        map_label: 'Shipment',
        gametype: 'dm',
        gametype_label: 'Free-for-All',
        bots_count: 11,
        bot_difficulty: 1,
        bot_difficulty_label: 'Regular',
        max_clients: 12,
        score_limit: 30,
        time_limit: 10,
        bots_autofill: true,
      },
      members: [{ id: 'u-host', name: 'Price', is_host: true, ready: true, online: true }],
      fridge: META.fridge,
      launch: null,
    };
    const startedRoom = {
      ...waitingRoom,
      status: 'in_progress',
      match_seq: 1,
      launch: {
        game: 'h1',
        runtime: 'h1-mod',
        role: 'host',
        udp_port: 27016,
        tcp_ports: [],
        lan_only: true,
        public_master_server: false,
        room_password: 'CozySecretPass99',
        cfg_name: 'cozy_h1.cfg',
        tunnel_argv: ['cozy-tunnel', 'host', '--udp', '27016', '--game', 'h1', '--room', 'h1-abc123'],
        tunnel_cmd: 'cozy-tunnel host --udp 27016 --game h1 --room h1-abc123',
        server_cfg: 'set sv_lanOnly 1\nset bot_difficultydefault 1\n',
        server_cmd:
          'h1-mod.exe -dedicated +set onlinegame 1 +set net_port 27016 +set sv_lanOnly 1 ' +
          '+set g_password CozySecretPass99 +exec cozy_h1.cfg +map_rotate',
        client_cmd: 'h1-mod.exe +connect 127.0.0.1:27016 +password CozySecretPass99',
      },
    };

    let createdBody = null;
    let ticketBody = null;
    let started = false;
    global.fetch = vi.fn(async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/arcade/h1/meta')) return new Response(JSON.stringify(META), { status: 200 });
      if (u.endsWith('/arcade/h1/presets')) return new Response(JSON.stringify({ presets: PRESETS }), { status: 200 });
      if (u.endsWith('/arcade/h1/rooms') && opts?.method === 'POST') {
        createdBody = JSON.parse(opts.body);
        return new Response(JSON.stringify(waitingRoom), { status: 200 });
      }
      if (u.endsWith('/arcade/h1/rooms/h1-abc123/launch-ticket')) {
        ticketBody = opts?.body ? JSON.parse(opts.body) : null;
        return new Response(
          JSON.stringify({
            game: 'h1',
            room: 'h1-abc123',
            ticket: 'h1l.testpayload.testsig',
            expires_at: 9999999999,
            protocol_scheme: 'cozy-arcade',
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/arcade/h1/rooms/h1-abc123/start')) {
        started = true;
        return new Response(JSON.stringify(startedRoom), { status: 200 });
      }
      if (u.endsWith('/arcade/h1/rooms/h1-abc123')) {
        return new Response(JSON.stringify(started ? startedRoom : waitingRoom), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const onLaunchUri = vi.fn();
    renderLobby('/arcade/h1', { onLaunchUri });

    await screen.findByText('Open a private room');
    await waitFor(() => expect(screen.getByTestId('h1-fridge-saves-badge').textContent).toContain('backed up in your Cozy Fridge'));

    fireEvent.click(screen.getByRole('button', { name: 'Shipment FFA Chaos' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open private room' }));
    await screen.findByText('Room h1-abc123');
    expect(createdBody.map).toBe('mp_shipment');
    expect(createdBody.gametype).toBe('dm');

    fireEvent.click(screen.getByRole('button', { name: 'Start Match' }));
    await waitFor(() => {
      expect(screen.getByTestId('h1-launch-bundle')).toBeTruthy();
    });
    expect(screen.getByText(/cozy-tunnel host --udp 27016 --game h1 --room h1-abc123/)).toBeTruthy();
    expect(screen.getByText(/\+set sv_lanOnly 1 \+set g_password CozySecretPass99/)).toBeTruthy();
    expect(screen.getByText(/h1-mod\.exe \+connect 127\.0\.0\.1:27016 \+password CozySecretPass99/)).toBeTruthy();

    // Apply a 1-click FPS controls preset and verify it flows into /launch-ticket (not the URI).
    fireEvent.click(screen.getByRole('button', { name: /Low-Sens Tac/ }));
    expect(screen.getByLabelText('Mouse Sensitivity').value).toBe('1.8');

    // 1-Click thin launcher mints a short-lived signed launch ticket and opens cozy-arcade://launch?... without leaking password.
    fireEvent.click(screen.getByRole('button', { name: 'Launch in H1-Mod (1-Click)' }));
    await waitFor(() => {
      expect(onLaunchUri).toHaveBeenCalledTimes(1);
    });
    expect(ticketBody?.controls?.apply).toBe(true);
    expect(ticketBody?.controls?.sensitivity).toBe(1.8);
    expect(ticketBody?.controls?.fov).toBe(95);
    expect(ticketBody?.controls?.ads_mode).toBe('hold');
    const launchedUri = onLaunchUri.mock.calls[0][0];
    expect(launchedUri).toContain('cozy-arcade://launch?');
    expect(launchedUri).toContain('game=h1');
    expect(launchedUri).toContain('room=h1-abc123');
    expect(launchedUri).toContain('ticket=h1l.testpayload.testsig');
    expect(launchedUri).not.toContain('CozySecretPass99');
  });

  it('supports host live-edit, kick, transfer-host, and guest ready toggle', async () => {
    let roomState = {
      code: 'h1-mod001',
      status: 'waiting',
      match_seq: 0,
      is_host: true,
      member_count: 2,
      all_ready: false,
      settings: {
        map: 'mp_crash',
        map_label: 'Crash',
        gametype: 'war',
        gametype_label: 'Team Deathmatch',
        bots_count: 10,
        bot_difficulty: 1,
        bot_difficulty_label: 'Regular',
        max_clients: 12,
        score_limit: 75,
        time_limit: 10,
        bots_autofill: true,
      },
      members: [
        { id: 'u-host', name: 'Price', is_host: true, ready: true, online: true },
        { id: 'u-guest', name: 'Gaz', is_host: false, ready: false, online: true },
      ],
      fridge: META.fridge,
      launch: null,
    };

    const calls = [];
    global.fetch = vi.fn(async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, method: opts?.method || 'GET', body: opts?.body ? JSON.parse(opts.body) : null });
      if (u.endsWith('/arcade/h1/meta')) return new Response(JSON.stringify(META), { status: 200 });
      if (u.endsWith('/arcade/h1/presets')) return new Response(JSON.stringify({ presets: PRESETS }), { status: 200 });
      if (u.endsWith('/arcade/h1/rooms/h1-mod001') && opts?.method === 'PATCH') {
        const patch = JSON.parse(opts.body);
        roomState = {
          ...roomState,
          settings: {
            ...roomState.settings,
            ...patch,
            map_label: patch.map === 'mp_backlot' ? 'Backlot' : roomState.settings.map_label,
          },
        };
        return new Response(JSON.stringify(roomState), { status: 200 });
      }
      if (u.endsWith('/arcade/h1/rooms/h1-mod001/kick')) {
        roomState = {
          ...roomState,
          member_count: 1,
          members: roomState.members.filter((m) => m.id !== 'u-guest'),
        };
        return new Response(JSON.stringify(roomState), { status: 200 });
      }
      if (u.endsWith('/arcade/h1/rooms/h1-mod001/ready')) {
        const body = JSON.parse(opts.body);
        roomState = {
          ...roomState,
          members: roomState.members.map((m) => (m.id === 'u-guest' ? { ...m, ready: body.ready } : m)),
        };
        return new Response(JSON.stringify(roomState), { status: 200 });
      }
      if (u.endsWith('/arcade/h1/rooms/h1-mod001')) {
        return new Response(JSON.stringify(roomState), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    renderLobby('/arcade/h1/h1-mod001');
    await screen.findByText('Room h1-mod001');

    // Host patches map live.
    fireEvent.change(screen.getByLabelText('Map'), { target: { value: 'mp_backlot' } });
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'PATCH' && c.body?.map === 'mp_backlot')).toBe(true);
    });

    // Host kicks guest.
    fireEvent.click(screen.getByRole('button', { name: 'Kick' }));
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/kick') && c.body?.user_id === 'u-guest')).toBe(true);
    });
    expect(screen.queryByText('Gaz')).toBeNull();

    // Guest ready toggle view.
    mockGetSession.mockResolvedValue({ data: { session: GUEST_SESSION } });
    roomState = {
      ...roomState,
      is_host: false,
      member_count: 2,
      members: [
        { id: 'u-host', name: 'Price', is_host: true, ready: true, online: true },
        { id: 'u-guest', name: 'Gaz', is_host: false, ready: false, online: true },
      ],
    };
    renderLobby('/arcade/h1/h1-mod001');
    const readyBtn = await screen.findByRole('button', { name: 'Ready Up' });
    fireEvent.click(readyBtn);
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/ready') && c.body?.ready === true)).toBe(true);
    });
  });

  it('retries failed metadata and clears the error when the tab returns', async () => {
    let attempts = 0;
    global.fetch = vi.fn(async (url) => {
      if (!url.endsWith('/h1/meta')) return Response.json({});
      attempts += 1;
      if (attempts < 3) return Response.json({ detail: 'Presets offline' }, { status: 503 });
      return Response.json({ ...META, presets: [{ ...PRESETS[0], name: 'Updated preset' }] });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => { renderLobby(); });
      expect(screen.getByRole('alert').textContent).toBe('Presets offline');
      await act(async () => vi.advanceTimersByTimeAsync(4000));
      expect(attempts).toBe(2);
      await act(async () => { fireEvent(document, new Event('visibilitychange')); });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByRole('button', { name: 'Updated preset' })).toBeTruthy();
      await act(async () => vi.advanceTimersByTimeAsync(4000));
      expect(attempts).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a denied copy next to the launch command, then clears it on success', async () => {
    const room = {
      code: 'h1-copy', status: 'in_progress', is_host: false, settings: {}, members: [],
      launch: { role: 'guest', tunnel_cmd: 'cozy-tunnel join', udp_port: 27016 },
    };
    global.fetch = vi.fn(async (url) => Response.json(url.endsWith('/meta') ? META : room));
    navigator.clipboard.writeText.mockRejectedValueOnce(new Error('Copy denied'));
    renderLobby('/arcade/h1/h1-copy');
    const button = await screen.findByRole('button', { name: 'Copy tunnel command' });
    fireEvent.click(button);
    const feedback = await screen.findByRole('status');
    expect(feedback.textContent).toContain('Could not copy');
    expect(feedback.parentElement).toBe(button.parentElement);
    fireEvent.click(button);
    await screen.findByRole('button', { name: 'Copied tunnel command' });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('waits for an invite without showing the create form and aborts on navigation', async () => {
    let signal;
    global.fetch = vi.fn(async (url, options) => {
      if (!url.endsWith('/rooms/h1-slow')) return Response.json(META);
      signal = options.signal;
      return new Promise(() => {});
    });
    renderLobby('/arcade/h1/h1-slow');
    await screen.findByText('h1-slow');
    expect(screen.queryByRole('button', { name: 'Open private room' })).toBeNull();
    await waitFor(() => expect(signal?.aborted).toBe(false));
    fireEvent.click(screen.getByRole('link', { name: 'Back to lobby' }));
    await screen.findByRole('button', { name: 'Open private room' });
    expect(signal.aborted).toBe(true);
  });

  it('keeps the room on token rotation and shows the invite if copy fails', async () => {
    const tokens = [];
    const room = { code: 'h1-invite', status: 'waiting', is_host: false, settings: {}, members: [] };
    global.fetch = vi.fn(async (url, options) => {
      if (url.endsWith('/meta')) return Response.json(META);
      if (url.includes('/h1/rooms/')) tokens.push(options.headers.Authorization);
      return Response.json(room);
    });
    navigator.clipboard.writeText.mockRejectedValueOnce(new Error('Copy denied'));
    renderLobby('/arcade/h1/h1-invite');
    fireEvent.click(await screen.findByRole('button', { name: 'Copy invite link' }));
    expect((await screen.findByRole('status')).textContent).toBe(`${location.origin}/arcade/h1/h1-invite`);
    const refreshed = { ...HOST_SESSION, access_token: 'new-token' };
    mockGetSession.mockResolvedValue({ data: { session: refreshed } });
    await act(async () => mockOnAuthStateChange.mock.calls[0][0]('TOKEN_REFRESHED', refreshed));
    fireEvent.click(screen.getByRole('button', { name: 'Ready Up' }));
    await waitFor(() => expect(tokens).toEqual(['Bearer supa-jwt-host', 'Bearer new-token']));
  });

  it('ignores a slow room check from before a ready change and recovers from a failed leave', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let slow = false;
      let finish;
      let ready = false;
      const snapshot = () => Response.json({
        code: 'h1-stale', status: 'waiting', is_host: false, settings: {}, members: [{ id: 'u-host', name: 'Gaz', ready }],
      });
      global.fetch = vi.fn(async (url) => {
        if (url.endsWith('/meta')) return Response.json(META);
        if (url.endsWith('/leave')) return Response.json({ detail: 'Please try leaving again' }, { status: 503 });
        if (url.endsWith('/ready')) ready = true;
        const response = snapshot();
        if (slow && url.endsWith('/h1-stale')) await new Promise((resolve) => { finish = resolve; });
        return response;
      });
      renderLobby('/arcade/h1/h1-stale');
      const button = await screen.findByRole('button', { name: 'Ready Up' });
      slow = true;
      await act(() => vi.advanceTimersByTimeAsync(4000));
      fireEvent.click(button);
      await screen.findByRole('button', { name: 'Unready' });
      slow = false;
      await act(async () => finish());
      expect(screen.getByRole('button', { name: 'Unready' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Leave Room' }));
      await screen.findByText('Please try leaving again');
      ready = false;
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(screen.getByRole('button', { name: 'Ready Up' })).toBeTruthy();
      expect(screen.getByRole('alert').textContent).toBe('Please try leaving again');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops asking once kicked, and goes back in only when they ask', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      mockGetSession.mockResolvedValue({ data: { session: GUEST_SESSION } });
      const members = [{ id: 'u-guest', name: 'Gaz', is_host: false, ready: false, online: true }];
      const room = { code: 'h1-mod001', status: 'waiting', is_host: false, member_count: 1, settings: { map: 'mp_crash', gametype: 'war' }, members, launch: null };
      let kicked = true;
      let checks = 0;
      const posts = [];
      global.fetch = vi.fn(async (url, { method = 'GET' } = {}) => {
        const u = String(url);
        if (u.endsWith('/h1/meta')) return Response.json(META);
        if (u.endsWith('/h1/presets')) return Response.json({ presets: PRESETS });
        if (method === 'POST') {
          posts.push(u.split('/').pop());
          kicked = false;
          return Response.json(room);
        }
        if (!u.endsWith('/rooms/h1-mod001')) return Response.json({});
        checks += 1;
        return kicked
          ? Response.json({ detail: { code: 'arcade_room.kicked', message: 'The host removed you from this room.' } }, { status: 403 })
          : Response.json(room);
      });
      renderLobby('/arcade/h1/h1-mod001');
      expect(await screen.findByText('The host removed you from this room.')).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(12000));
      expect(checks).toBe(1);
      expect(posts).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Join again' }));
      expect(await screen.findByText('Gaz')).toBeTruthy();
      expect(posts).toEqual(['join']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves only after the room check under way has ended, so it cannot put you back', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      mockGetSession.mockResolvedValue({ data: { session: GUEST_SESSION } });
      const room = { code: 'h1-mod001', status: 'waiting', is_host: false, member_count: 1, settings: { map: 'mp_crash', gametype: 'war' }, members: [], launch: null };
      const order = [];
      let hold = false;
      let answer = null;
      global.fetch = vi.fn(async (url) => {
        const u = String(url);
        if (u.endsWith('/h1/meta')) return Response.json(META);
        if (u.endsWith('/h1/presets')) return Response.json({ presets: PRESETS });
        if (u.endsWith('/leave')) {
          order.push('leave');
          return Response.json({ ok: true });
        }
        if (!u.endsWith('/rooms/h1-mod001')) return Response.json({});
        order.push('check');
        if (hold) await new Promise((resolve) => { answer = resolve; });
        return Response.json(room);
      });
      renderLobby('/arcade/h1/h1-mod001');
      const leave = await screen.findByRole('button', { name: 'Leave Room' });
      hold = true;
      await act(() => vi.advanceTimersByTimeAsync(4000));
      order.length = 0;
      fireEvent.click(leave);
      await act(() => vi.advanceTimersByTimeAsync(8000));
      expect(order).toEqual([]);
      await act(async () => answer());
      expect(await screen.findByRole('heading', { name: 'Open a private room' })).toBeTruthy();
      expect(order).toEqual(['leave']);
    } finally {
      vi.useRealTimers();
    }
  });
});
