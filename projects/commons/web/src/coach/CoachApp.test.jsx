import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { BrowserRouter, MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import CoachApp from './CoachApp.jsx';
import { getPageAgent } from '@/components/ui/agent';

const mockRunViewer = vi.fn(() => vi.fn());
vi.mock('./engine/replay-core.js', () => ({
  runViewer: (...args) => mockRunViewer(...args),
}));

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

vi.mock('../components/commonsIdentity.js', () => ({
  useCommonsIdentity: () => ({
    status: 'signed-in',
    profile: { display_name: 'Matt', avatar_url: null },
  }),
  signInToCommons: vi.fn(),
  signOutOfCommons: vi.fn(),
}));

describe('CoachApp', { timeout: 20000 }, () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
    localStorage.removeItem('tape-review:player');
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
  });

  it.each(['Approve', 'Deny'])('lets the owner choose %s for the PC shown in Tape Client', async action => {
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'session', user: { id: 'owner' } } } });
    const requests = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true, json: async () => ({ name: 'Desk', platform: 'windows', user_code: 'ABCD-1234', state: 'pending' }),
    }).mockResolvedValueOnce({ ok: true, json: async () => ({ state: action === 'Approve' ? 'approved' : 'denied' }) });
    render(
      <MemoryRouter initialEntries={['/tape/connect?enrollment=test-id']}>
        <Routes><Route path="/tape/*" element={<CoachApp />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Desk')).toBeVisible();
    expect(screen.getByText(/Windows/)).toBeVisible();
    expect(screen.getByText('ABCD-1234')).toBeVisible();
    const controls = JSON.stringify(await getPageAgent().snapshot());
    expect(controls).toContain('Approve');
    expect(controls).not.toContain('ABCD-1234');
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(await screen.findByText(action === 'Approve' ? /Approved\./ : /Connection denied/)).toBeVisible();
    expect(requests).toHaveBeenLastCalledWith(expect.stringContaining('/coach/devices/enrollments/test-id/' + action.toLowerCase()),
      expect.objectContaining({ method: 'POST', headers: { Authorization: 'Bearer session' } }));
  });

  it('confirms revocation from Lab and removes the PC', async () => {
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'session', user: { id: 'owner' } } } });
    const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => ({
      ok: true, json: async () => String(url).endsWith('/devices')
        ? { devices: [{ id: 'pc', name: 'Desk', platform: 'windows' }] }
        : { maps: [], matches: [], profile: {} },
    }));
    render(<MemoryRouter initialEntries={['/tape?tab=lab']}><CoachApp /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke Desk' }));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke access' }));
    expect(await screen.findByText(/No connected PCs/)).toBeVisible();
    expect(requests).toHaveBeenCalledWith(expect.stringContaining('/coach/devices/pc/revoke'), expect.objectContaining({ method: 'POST' }));
  });

  it('shows public recordings to Commons guests without sending their anonymous token to owner routes', async () => {
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'guest', user: { id: 'guest', is_anonymous: true } } } });
    const requests = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ maps: [], matches: [], people: [{ username: 'casey', display_name: 'Casey', matches_count: 1 }] }),
    });
    render(<MemoryRouter initialEntries={['/tape']}><CoachApp /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: /Casey/ })).toHaveAttribute('href', '/tape/@casey');
    for (const [url, init] of requests.mock.calls) {
      expect(String(url)).toContain('/coach/public/');
      expect(init?.headers?.Authorization).toBeUndefined();
    }
  });

  it('opens a public profile when the account session cannot be restored', async () => {
    mockGetSession.mockRejectedValue(new Error('Unable to restore account'));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ maps: [], matches: [], player_profile: { display_name: 'Casey', username: 'casey' } }),
    });
    render(<MemoryRouter initialEntries={['/tape/@casey']}><CoachApp /></MemoryRouter>);
    expect(await screen.findByText('Casey')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All Players' })).toHaveAttribute('href', '/tape/public');
  });

  it('distinguishes a slow or failed profile lookup from an empty library and retries in place', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } });
    const pending = Promise.withResolvers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(pending.promise).mockResolvedValue({
      ok: true,
      json: async () => ({
        maps: [{ map_id: 'bind', display_name: 'Bind' }],
        matches: [{ match_id: 'demo', map_id: 'bind', has_replay: true, analysis_status: 'ready' }],
      }),
    });
    render(<MemoryRouter initialEntries={['/tape/@casey']}><CoachApp /></MemoryRouter>);
    expect(await screen.findByText(/Loading recordings/)).toBeInTheDocument();
    expect(screen.queryByText(/0 playable/)).toBeNull();
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalled();
    });
    pending.reject(new Error('Server unavailable'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable');
    expect(screen.queryByText(/0 playable|Nothing to watch|No recordings/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/1 playable match/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Share replay' })).toBeEnabled();
  });

  it('lets a signed-in friend browse public replays from an empty account and return to their own Tape', async () => {
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'friend', user: { id: 'friend' } } } });
    const shared = { match_id: 'demo', public_id: 'demo~upload', agent: 'Skye', map_id: 'bind', has_replay: true, analysis_status: 'ready' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = String(url);
      const pub = path.includes('/coach/public/bootstrap');
      const profile = path.includes('player=%40casey');
      return { ok: true, json: async () => ({
        maps: [{ map_id: 'bind', display_name: 'Bind' }],
        profile: { handle: 'Friend' },
        people: pub ? [{ username: 'casey', display_name: 'Casey', matches_count: 1 }] : [],
        player_profile: profile ? { username: 'casey', display_name: 'Casey' } : null,
        matches: pub ? [shared] : [],
      }) };
    });
    render(<MemoryRouter initialEntries={['/tape']}><CoachApp /></MemoryRouter>);
    expect(await screen.findByText('Friend')).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: /Casey/ })).toHaveAttribute('href', '/tape/@casey');
    expect(screen.queryByRole('button', { name: 'Share replay' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Public replays' }));
    fireEvent.click(await screen.findByRole('link', { name: /Casey/ }));
    fireEvent.click(await screen.findByRole('link', { name: 'All Players' }));
    expect(await screen.findByRole('button', { name: 'Share replay' })).toBeEnabled();
    expect(screen.queryByRole('link', { name: /Sign in to upload/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pin' })).toBeNull();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Clipboard blocked'));
    fireEvent.click(screen.getByRole('button', { name: 'Share replay' }));
    const share = await screen.findByLabelText('Direct replay URL');
    await waitFor(() => expect(share).toHaveFocus());
    expect(share.selectionEnd - share.selectionStart).toBe(share.value.length);
    const link = new URL(share.value);
    expect(link.pathname).toBe('/tape/public');
    expect(link.searchParams.get('study')).toBe('demo~upload');
    fireEvent.click(screen.getByRole('link', { name: 'My Tape' }));
    expect(await screen.findByText('Friend')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Share replay' })).toBeNull();
  });

  it.each([true, false])('opens the shared duel and lens outside the catalog when bootstrap succeeds = %s', async (available) => {
    mockRunViewer.mockClear();
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'friend', user: { id: 'friend' } } } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const path = String(url);
      const match = { public_id: 'demo~upload', map_id: 'abyss', has_replay: true };
      if (path.includes('/coach/public/matches/demo~upload?')) {
        return { ok: true, json: async () => ({ match, map: { map_id: 'abyss', display_name: 'Abyss' } }) };
      }
      if (path.includes('bootstrap') && !available) throw new Error('Library unavailable');
      return { ok: true, json: async () => ({ maps: [], matches: [], notes: [] }) };
    });
    render(
      <MemoryRouter initialEntries={['/tape/public?study=demo%7Eupload&mode=study&round=2&t=14.2&clip=1&lens=aim']}>
        <CoachApp />
      </MemoryRouter>,
    );
    await waitFor(() => expect(mockRunViewer).toHaveBeenCalledTimes(1));
    const query = new URLSearchParams(mockRunViewer.mock.calls[0][2].query);
    expect(Object.fromEntries(query)).toMatchObject({ replay: 'demo~upload', round: '2', t: '14.2', clip: '1', lens: 'aim' });
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/coach/bootstrap'))).toBe(false);
  });

  it('loads Open Book replays & 3D maps for signed-out visitors and opens direct ?study= links without sign-in', async () => {
    mockRunViewer.mockClear();
    mockGetSession.mockResolvedValue({ data: { session: null } });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/public/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            people: [
              {
                display_name: 'Matt',
                avatar_url: null,
                handle: 'bubbal#ooloo',
                accounts: [
                  { handle: 'bubbal#ooloo', label: 'Main' },
                  { handle: 'smurf#na1', label: 'Alt' },
                ],
                matches_count: 1,
              },
            ],
            maps: [
              {
                game_id: 'valorant',
                map_id: 'summit',
                display_name: 'Summit',
                version_sha256: 'd'.repeat(64),
                asset_root: `/coach/public/assets/v/${'d'.repeat(64)}/valorant/summit`,
              },
            ],
            matches: [
              {
                match_id: 'm-open-1',
                map_id: 'summit',
                agent: 'Phoenix',
                player_name: 'Matt',
                player_handle: 'bubbal#ooloo',
                has_replay: true,
                analysis_status: 'ready',
                study_summary_json: { kills: 12, deaths: 22, headshot_pct: 20.4, moving_shot_pct: 25.0, fights_count: 34, flashes_thrown: 26 },
              },
            ],
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const { unmount } = render(
      <MemoryRouter initialEntries={['/coach']}>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Open Book Film Room')).toBeInTheDocument();
    expect(await screen.findByText(/bubbal#ooloo \+1/)).toBeInTheDocument();
    expect(screen.getAllByText('Matt').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('link', { name: 'Matt' })).toHaveAttribute('href', '/tape?player=bubbal%23ooloo');
    expect(screen.getByRole('button', { name: /Fight Study/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Full Replay/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pin' })).not.toBeInTheDocument();
    unmount();

    // Direct URL copied from address bar opens 3D viewer immediately for anyone without signing in
    render(
      <MemoryRouter initialEntries={['/coach?study=m-open-1&mode=round&round=5&t=31.2']}>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalledTimes(1);
    });
    const [, , viewerOpts] = mockRunViewer.mock.calls[0];
    expect(viewerOpts.query).toContain('replay=m-open-1');
    expect(viewerOpts.query).toContain('view=round');
    expect(viewerOpts.query).toContain('round=5');
    expect(viewerOpts.query).toContain('t=31.2');
  });

  it('bootstraps matches, maps, profile, cues, and toggles replay pin for signed-in users', async () => {
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-123', user: { id: 'u-1' } } } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, opts = {}) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            profile: { handle: 'bubbal#ooloo', game_id: 'valorant' },
            maps: [
              {
                game_id: 'valorant',
                map_id: 'bind',
                display_name: 'Bind',
                archive_size: 31000000,
                files: ['Bind.tex.bin'],
                asset_root: '/coach/assets/v/abc/valorant/bind',
              },
            ],
            matches: [
              {
                match_id: 'm-1',
                map_id: 'bind',
                agent: 'KAY/O',
                mode: 'Competitive',
                has_replay: true,
                replay_pinned: false,
                analysis_status: 'ready',
                study_summary_json: {
                  kills: 18,
                  deaths: 12,
                  headshot_pct: 32.0,
                  moving_shot_pct: 24.5,
                  fights_count: 19,
                  flashes_thrown: 9,
                },
              },
            ],
            cues: { active_cues_json: [{ text: 'Stop before firing', done: false }] },
          }),
        });
      }
      if (target.includes('/coach/matches/m-1/pin') && opts.method === 'POST') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ game_id: 'valorant', match_id: 'm-1', replay_pinned: true }),
        });
      }
      if (target.includes('/coach/playbooks')) {
        return Promise.resolve({ ok: true, json: async () => ({ playbooks: [] }) });
      }
      if (target.includes('/coach/practice')) {
        return Promise.resolve({ ok: true, json: async () => ({ runs: [] }) });
      }
      if (target.includes('/coach/insights')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            trends: [
              {
                match_id: 'm-1',
                map_id: 'bind',
                agent: 'KAY/O',
                played_at: '2026-12-13T10:00:00Z',
                kills: 18,
                deaths: 12,
                headshot_pct: 32.0,
                moving_shot_pct: 24.5,
                flashes_thrown: 9,
                enemies_blinded: 7,
                has_replay: true,
              },
            ],
            reels: [
              {
                tag: 'off_head_height',
                title: 'Crosshair Off Head Height',
                description: 'Fights where your crosshair was above or below their head when they appeared.',
                count: 1,
                clips: [
                  {
                    match_id: 'm-1',
                    map_id: 'bind',
                    fight_id: 'f-2',
                    round_num: 5,
                    t_ms: 52000,
                    category: 'death',
                    metrics_json: { weapon: 'Vandal', opponent_agent: 'Sova', sight_v_deg: -2.46 },
                    reel_tags: ['off_head_height'],
                  },
                ],
              },
              {
                tag: 'moving_shot',
                title: 'Moving Shots',
                description: 'Fights where you fired above accurate stop-to-shoot speed.',
                count: 1,
                clips: [
                  {
                    match_id: 'm-1',
                    map_id: 'bind',
                    fight_id: 'f-1',
                    round_num: 3,
                    t_ms: 42000,
                    category: 'death',
                    metrics_json: { weapon: 'Guardian', opponent_agent: 'Jett' },
                    reel_tags: ['moving_shot'],
                  },
                ],
              },
            ],
            before_queue: {
              analyzed_matches: 1,
              playable_replays: 1,
              practice_runs_7d: 2,
              avg_moving_shot_pct: 24.5,
              avg_headshot_pct: 32.0,
              active_cues: [{ text: 'Stop before firing', done: false }],
              focus_items: [
                {
                  id: 'moving-shots',
                  title: 'Stop before firing (24.5% moving shots)',
                  action: 'Open Moving Shots reel.',
                },
              ],
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(
      <MemoryRouter initialEntries={['/coach']}>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Stop before firing')).toBeInTheDocument();
    expect(screen.getByText('bubbal#ooloo')).toBeInTheDocument();
    expect(screen.getAllByText(/KAY\/O/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByLabelText(/Drop or pick/)).toHaveAccessibleDescription(/^New uploads start private/);
    expect(screen.getByText('18 / 12 K/D')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Fight Study/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Full Replay/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pin' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/coach/matches/m-1/pin'),
        expect.objectContaining({ method: 'POST' }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: /Before Queue/i }));
    expect(await screen.findByText(/Stop before firing \(24.5% moving shots\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Watch Learning Reels/i }));
    expect(await screen.findByText(/Moving Shots \(1\)/i)).toBeInTheDocument();
    expect(screen.getByText('Vandal · crosshair 2.5° low')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Matches' }));
    fireEvent.click(screen.getByRole('button', { name: /Trends/i }));
    expect(await screen.findByText('18 / 12')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Lab' }));
    fireEvent.click(screen.getByRole('button', { name: /Map study/i }));
    expect(await screen.findByText('Bind')).toBeInTheDocument();
  });

  it('takes one habit through Review, sends a doubtful clip to Week and opens its aim lens', async () => {
    mockRunViewer.mockClear();
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'token', user: { id: 'player' } } } });
    const habit = {
      id: 'rate-head_height', label: 'Crosshair at head height when they appear', unit: '%', domain: [0, 100],
      you: 38, lobby: 47, n: 100, p: 0.12, games: 3, reel: 'off_head_height',
    };
    const clips = [1, 2].map(i => ({
      match_id: 'match', map_id: 'bind', fight_id: 'f' + i, round_num: i,
      metrics_json: { weapon: 'Vandal', opponent_agent: 'Sova', t_in_round_ms: 11000 + i * 100, sight_v_deg: -3.6 },
    }));
    const game = {
      match_id: 'match', map_id: 'bind', agent: 'Jett', has_replay: true, analysis_status: 'ready',
      played_at: '2026-12-10T11:00:00Z', kills: 2, deaths: 1, headshot_pct: 50,
      rates: { head_height: { you: [38, 100], lobby: [47, 100], p: 0.12 } },
      scoreboard: { acs: 239, adr: 148, assists: 2, kast: 100, hs: 50,
        timeline: [{ won: true, k: 2, d: 1, fk: true, fd: false }] },
    };
    const insights = {
      trends: [{ match_id: 'expired', map_id: 'ascent', has_replay: false }, game],
      week: { focus: [habit.id], habits: [habit], ids: ['expired', 'match'], ranked: true,
        takeaways: [{ id: 'Rounds', label: 'Rounds', won: 2, lost: 0, n: 2, p: 0.5 }] },
      reels: [{ tag: habit.reel, title: 'Crosshair off head height', clips }],
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => ({
      ok: true, json: async () => String(url).includes('insights') ? insights : {
        profile: { handle: 'Player' }, maps: [{ map_id: 'bind', display_name: 'Bind' }], matches: [game],
      },
    }));
    const view = render(<MemoryRouter initialEntries={['/tape']}><CoachApp /></MemoryRouter>);
    expect(await screen.findByText(habit.label)).toBeVisible();
    expect(screen.getByText(/lobby 47% · goal 50%/)).toBeVisible();
    expect(JSON.stringify(await getPageAgent().snapshot())).toContain('Watch your 2 clips');
    fireEvent.click(screen.getByRole('button', { name: /Watch your 2 clips/ }));
    await waitFor(() => expect(mockRunViewer).toHaveBeenCalledTimes(1));
    const { playlist } = mockRunViewer.mock.calls[0][2];
    act(() => playlist().onSight('3.6° low'));
    fireEvent.keyDown(document, { key: 'l' });
    expect(screen.getByRole('button', { name: /L confirm low/ })).toHaveAttribute('aria-pressed', 'true');
    const first = playlist();
    fireEvent.keyDown(screen.getByRole('button', { name: /next/ }), { key: ' ' });
    fireEvent.keyDown(document, { key: 'ArrowRight', ctrlKey: true });
    expect(playlist()).toBe(first);
    fireEvent.keyDown(document, { key: ' ' });
    expect(playlist()).not.toBe(first);
    expect(playlist().clip).toEqual(clips[0]);
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(playlist().clip).toEqual(clips[1]);
    act(() => playlist().onSight('above you'));
    expect(screen.getByRole('button', { name: /L confirm low/ })).toBeDisabled();
    fireEvent.keyDown(document, { key: 'l' });
    expect(screen.getByRole('button', { name: /R3 · Vandal vs Sova above you/ })).toBeVisible();
    fireEvent.keyDown(document, { key: '?' });
    act(() => playlist().onEnd());
    expect(screen.getByText('Reel complete')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Watch again' })).toHaveFocus();
    view.unmount();
    render(<MemoryRouter initialEntries={['/tape?tab=week']}><CoachApp /></MemoryRouter>);
    const expired = await screen.findByRole('row', { name: /Ascent.*no replay/ });
    expect(within(expired).getAllByRole('cell').slice(3, -1).every(cell => cell.textContent === '–')).toBe(true);
    expect(screen.getByText(/– K.D/)).toBeVisible();
    expect(screen.getAllByText('p = 0.12 · n = 100 · leaning')).toHaveLength(2);
    expect(screen.getByText('2 games')).toBeVisible();
    expect(screen.getByText('leaning')).toBeVisible();
    expect(screen.getByText('early call')).toBeVisible();
    expect(screen.getAllByRole('button', { name: /Round 1 · won · 2 kills · you died · first kill/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Bind · R3 · Vandal vs Sova/ })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    await waitFor(() => expect(mockRunViewer).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: /L confirm low/ })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(mockRunViewer).toHaveBeenCalledTimes(3));
    const query = new URLSearchParams(mockRunViewer.mock.calls[2][2].query);
    expect(Object.fromEntries(query)).toMatchObject({ replay: 'match', view: 'study', round: '2', fightAt: '11.2', lens: 'aim' });
  }, 20000);

  it('opens 3D Fight Study on the very first click under BrowserRouter', async () => {
    mockRunViewer.mockClear();
    window.history.pushState({}, '', '/coach');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-123', user: { id: 'u-1' } } } });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            profile: { handle: 'bubbal#ooloo', game_id: 'valorant' },
            maps: [{ game_id: 'valorant', map_id: 'bind', display_name: 'Bind', files: [], asset_root: '/coach/assets/v/a/valorant/bind' }],
            matches: [{ match_id: 'm-1', public_id: 'm-1~upload', map_id: 'bind', agent: 'KAY/O', has_replay: true, analysis_status: 'ready', study_summary_json: {} }],
            cues: { active_cues_json: [] },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ playbooks: [], runs: [], trends: [], reels: [], before_queue: {} }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    const studyBtn = await screen.findByRole('button', { name: /Fight Study/i });
    fireEvent.click(studyBtn);
    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalledTimes(1);
    });
    const [, , viewerOpts] = mockRunViewer.mock.calls[0];
    expect(viewerOpts.query).toContain('replay=m-1');
    expect(viewerOpts.query).toContain('view=study');
    expect(new URLSearchParams(viewerOpts.query).has('round')).toBe(false);
    act(() => viewerOpts.onRecordingChanged({ id: 'm-1', round: 1 }));
    expect(new URLSearchParams(window.location.search).get('study')).toBe('m-1~upload');
    expect(new URLSearchParams(window.location.search).get('round')).toBe('1');
    act(() => viewerOpts.onToggleFullTools());
    expect(new URLSearchParams(window.location.search).get('mode')).toBe('round');
    act(() => viewerOpts.onOpenStudy());
    const reloaded = new URLSearchParams(window.location.search);
    expect(reloaded.get('mode')).toBe('study');
    expect(reloaded.get('study')).toBe('m-1~upload');
    expect(reloaded.get('round')).toBe('0');
    // Touch/modal escape hatch inside #opening dialog
    expect(screen.getByRole('button', { name: /Back to Tape/i })).toBeInTheDocument();

    // Clicking in-app Back returns cleanly without remounting the 3D engine
    fireEvent.click(screen.getByRole('button', { name: /← Tape/i }));
    expect(await screen.findByRole('button', { name: /Fight Study/i })).toBeInTheDocument();
    expect(mockRunViewer).toHaveBeenCalledTimes(1);
  });

  it('preserves unsaved playbook notes on Flash Lab exit and disables Save when playbooks fail to load', async () => {
    window.history.pushState({}, '', '/coach?tab=playbooks');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-123', user: { id: 'u-2' } } } });
    let failPlaybooks = true;
    let playbookFetches = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            profile: { handle: 'bubbal#ooloo', game_id: 'valorant' },
            maps: [{ game_id: 'valorant', map_id: 'bind', display_name: 'Bind', files: [], asset_root: '/coach/assets/v/a/valorant/bind' }],
            matches: [],
            cues: { active_cues_json: [] },
          }),
        });
      }
      if (target.includes('/coach/playbooks')) {
        playbookFetches += 1;
        if (failPlaybooks) {
          return Promise.resolve({ ok: false, status: 503, json: async () => ({ detail: 'Unavailable' }) });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({
            playbooks: [{ map_id: 'bind', side: 'attack', plan_json: { notes: 'Server notes' }, saved_throws_json: [] }],
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ runs: [], trends: [], reels: [], before_queue: {} }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    // On 503: error + Retry shown, Save disabled so server notes can never be wiped
    expect(await screen.findByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save Playbook/i })).toBeDisabled();

    // Retry succeeds -> loads server notes, user edits draft, opens Flash Lab, exits -> draft preserved even AFTER reload settles!
    failPlaybooks = false;
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    const textarea = await screen.findByDisplayValue('Server notes');
    fireEvent.change(textarea, { target: { value: 'Unsaved draft line' } });

    const fetchesBeforeOpen = playbookFetches;
    fireEvent.click(screen.getByRole('button', { name: /Open Bind Flash Lab/i }));
    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalled();
    });
    fireEvent.click(screen.getByRole('button', { name: /← Tape/i }));
    await waitFor(() => {
      expect(playbookFetches).toBeGreaterThan(fetchesBeforeOpen);
    });
    expect(screen.getByDisplayValue('Unsaved draft line')).toBeInTheDocument();
  });

  it('locks cue editing while showing warm sessionStorage cache until live bootstrap resolves', async () => {
    window.history.pushState({}, '', '/coach');
    sessionStorage.setItem(
      'cozy-coach-bootstrap-v1:u-3:valorant',
      JSON.stringify({
        game_id: 'valorant',
        profile: { handle: 'bubbal#ooloo' },
        maps: [],
        matches: [],
        cues: { active_cues_json: [{ text: 'Cached cue', done: false }] },
      }),
    );
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-123', user: { id: 'u-3' } } } });
    let resolveBootstrap;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return new Promise((resolve) => {
          resolveBootstrap = () =>
            resolve({
              ok: true,
              json: async () => ({
                game_id: 'valorant',
                profile: { handle: 'bubbal#ooloo' },
                maps: [],
                matches: [],
                cues: { active_cues_json: [{ text: 'Cached cue', done: false }, { text: 'Fresh cue', done: false }] },
              }),
            });
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ playbooks: [], runs: [], trends: [], reels: [], before_queue: {} }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    expect(await screen.findByText('Cached cue')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Syncing cues/i)).toBeDisabled();

    await waitFor(() => expect(resolveBootstrap).toBeTypeOf('function'));
    resolveBootstrap();
    expect(await screen.findByText('Fresh cue')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Quick cue/i)).not.toBeDisabled();
  });

  it('launches a saved playbook lineup directly in 3D Flash Lab with its throw id', async () => {
    mockRunViewer.mockClear();
    window.history.pushState({}, '', '/coach?tab=playbooks');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-123', user: { id: 'u-4' } } } });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            profile: { handle: 'bubbal#ooloo', game_id: 'valorant' },
            maps: [{ game_id: 'valorant', map_id: 'bind', display_name: 'Bind', files: [], asset_root: '/coach/assets/v/a/valorant/bind' }],
            matches: [],
            cues: { active_cues_json: [] },
          }),
        });
      }
      if (target.includes('/coach/playbooks')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            playbooks: [
              {
                map_id: 'bind',
                side: 'attack',
                plan_json: { notes: 'A Lamps flash' },
                saved_throws_json: [{ id: 'fl-lamps-1', name: 'A Lamps RMB', kind: 'underhand', eye: [100, 200, 300], yaw: 12, pitch: 8 }],
              },
            ],
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ runs: [], trends: [], reels: [], before_queue: {} }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    const openBtn = await screen.findByRole('button', { name: /Open in 3D/i });
    fireEvent.click(openBtn);
    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalledTimes(1);
    });
    const [, , viewerOpts] = mockRunViewer.mock.calls[0];
    expect(viewerOpts.query).toContain('map=Bind');
    expect(viewerOpts.query).toContain('lab=1');
    expect(viewerOpts.query).toContain('throw=fl-lamps-1');
  });

  it('focuses the Riot ID input without wiping draft when Set Riot ID is clicked, and renders the Trends SVG chart', async () => {
    window.history.pushState({}, '', '/coach');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-123', user: { id: 'u-5' } } } });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            profile: { handle: '', game_id: 'valorant' },
            maps: [],
            matches: [],
            cues: { active_cues_json: [] },
          }),
        });
      }
      if (target.includes('/coach/insights')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            trends: [
              { match_id: 'm-1', map_id: 'bind', agent: 'KAY/O', kills: 10, deaths: 10, headshot_pct: 22, moving_shot_pct: 26, flashes_thrown: 5, enemies_blinded: 2, duels_you: [8, 20], duels_lobby: [110, 200], duels_p: 0.25 },
              { match_id: 'm-2', map_id: 'abyss', agent: 'KAY/O', kills: 14, deaths: 9, headshot_pct: 29, moving_shot_pct: 17, flashes_thrown: 8, enemies_blinded: 5, duels_you: [12, 22], duels_lobby: [100, 210] },
            ],
            reels: [],
            before_queue: {},
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ playbooks: [], runs: [] }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    const handleInput = await screen.findByLabelText('Player handle');
    const handleBtn = screen.getByRole('button', { name: /Set Riot ID/i });
    expect(handleBtn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.change(handleInput, { target: { value: 'bubbal#oo' } });
    fireEvent.click(handleBtn);
    expect(handleInput).toHaveValue('bubbal#oo');
    expect(document.activeElement).toBe(handleInput);

    fireEvent.click(screen.getByRole('button', { name: /Trends/i }));
    expect(await screen.findByLabelText(/Duels won per game/i)).toBeInTheDocument();
    expect(screen.getByText('8/20 (55%) · p = 0.25 · n = 20 · early call')).toBeInTheDocument();
  });

  it('opens a shared /coach/share/:token replay without requiring sign-in', async () => {
    mockRunViewer.mockClear();
    mockGetSession.mockResolvedValue({ data: { session: null } });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/shared/m-share.secretToken1234567890')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            match: { match_id: 'm-share', map_id: 'abyss', agent: 'KAY/O', has_replay: true },
            map: {
              map_id: 'abyss',
              display_name: 'Abyss',
              version_sha256: 'c'.repeat(64),
              asset_root: `/coach/shared/m-share.secretToken1234567890/assets/v/${'c'.repeat(64)}`,
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(
      <MemoryRouter initialEntries={['/coach/share/m-share.secretToken1234567890?mode=study&round=4&t=22.5']}>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalledTimes(1);
    });
    const [, , viewerOpts] = mockRunViewer.mock.calls[0];
    expect(viewerOpts.query).toContain('replay=m-share');
    expect(viewerOpts.query).toContain('round=4');
    expect(viewerOpts.query).toContain('t=22.5');
    expect(viewerOpts.query).toContain('view=study');
  });

  it('resolves canonical /tape/@username profile URLs and copies /tape/@username on share', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/public/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            player_profile: {
              display_name: 'Matt Ho',
              username: 'matt',
              avatar_url: null,
              handle: 'bubbal#ooloo',
              accounts: [{ handle: 'bubbal#ooloo', label: 'Main' }],
            },
            people: [],
            maps: [],
            matches: [],
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(
      <MemoryRouter initialEntries={['/tape/@matt']}>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Matt Ho')).toBeInTheDocument();
    expect(screen.getByText('@matt')).toBeInTheDocument();
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('player=%40matt'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Copy Profile Link/i }));
    const urlInput = await screen.findByLabelText(/Direct replay URL/i);
    expect(urlInput.value).toMatch(/\/tape\/@matt$/);
  });

  it('opens ?map=<id> in map-only Flash Lab and switches Full Replay <-> Fight Study in place without remounting WebGL', async () => {
    const setViewerMode = vi.fn();
    const disposeFn = vi.fn();
    disposeFn.setViewerMode = setViewerMode;
    disposeFn.getShareState = () => ({ round: 0, t: 12.5, mode: 'study', clip: 1, lens: 'fight' });
    mockRunViewer.mockReset();
    mockRunViewer.mockReturnValue(disposeFn);

    window.history.pushState({}, '', '/tape?map=bind');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-123', user: { id: 'u-6' } } } });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            profile: { handle: 'bubbal#ooloo', game_id: 'valorant' },
            maps: [{ game_id: 'valorant', map_id: 'bind', display_name: 'Bind', files: [], asset_root: '/coach/assets/v/a/valorant/bind' }],
            matches: [{ match_id: 'm-1', public_id: 'm-1~u1', map_id: 'bind', agent: 'KAY/O', has_replay: true, analysis_status: 'ready', study_summary_json: {} }],
            cues: { active_cues_json: [] },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ playbooks: [], runs: [], trends: [], reels: [], before_queue: {} }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    // ?map=bind opens map-only Flash Lab without a replay= param
    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalledTimes(1);
    });
    const [, , mapOpts] = mockRunViewer.mock.calls[0];
    expect(mapOpts.query).toContain('map=Bind');
    expect(mapOpts.query).toContain('lab=1');
    expect(mapOpts.query).not.toContain('replay=');

    // Back removes ?map= cleanly
    fireEvent.click(screen.getByRole('button', { name: /← Tape/i }));
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('map')).toBeNull();
    });

    // Open Full Replay on m-1
    mockRunViewer.mockClear();
    setViewerMode.mockClear();
    fireEvent.click(await screen.findByRole('button', { name: /Full Replay/i }));
    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalledTimes(1);
    });
    const [, , replayOpts] = mockRunViewer.mock.calls[0];
    expect(replayOpts.query).toContain('view=round');

    // Switch to Fight Study via #study-link and back via #full-link: ZERO remounts & synced active buttons!
    const studyBtn = screen.getByRole('button', { name: /Fight Study/i });
    const fullBtn = screen.getByRole('button', { name: /Full Replay/i });
    expect(fullBtn).toHaveAttribute('aria-pressed', 'true');
    expect(studyBtn).toHaveAttribute('aria-pressed', 'false');

    // Unified Bot Lab transport, collapsible analysis drawer (including Notes tab), and zero dead place-namer chrome
    expect(document.getElementById('tape-hdr')).not.toBeNull();
    expect(document.getElementById('tape-drawer')).not.toBeNull();
    expect(document.getElementById('drawer-tab-notes')).not.toBeNull();
    expect(document.getElementById('notes-panel')).not.toBeNull();
    expect(document.getElementById('seek-ribbon')).not.toBeNull();
    expect(document.getElementById('prev-ev')).not.toBeNull();
    expect(document.getElementById('next-ev')).not.toBeNull();
    expect(document.getElementById('bar-loop')).not.toBeNull();
    expect(document.getElementById('namer')).toBeNull();
    expect(document.getElementById('places')).toBeNull();
    expect(document.getElementById('m-step-back')).toBeNull();

    fireEvent.click(studyBtn);
    expect(setViewerMode).toHaveBeenCalledWith('study');
    expect(studyBtn).toHaveAttribute('aria-pressed', 'true');
    expect(fullBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(fullBtn);
    expect(setViewerMode).toHaveBeenCalledWith('round');
    expect(fullBtn).toHaveAttribute('aria-pressed', 'true');
    expect(studyBtn).toHaveAttribute('aria-pressed', 'false');

    act(() => {
      replayOpts.onToggleFullTools();
    });
    expect(mockRunViewer).toHaveBeenCalledTimes(1);
  });

  it('renders CS2 cloud replays with upload dropzone, opens 3D without a Local Node, and copies ?game=cs2 share links', async () => {
    mockRunViewer.mockClear();
    window.history.pushState({}, '', '/tape?game=cs2');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-cs2', user: { id: 'u-cs2' } } } });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap') && target.includes('game_id=cs2')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'cs2',
            profile: { handle: 'Matt', username: 'matt', game_id: 'cs2', accounts: [{ handle: 'Matt', label: 'Main' }] },
            maps: [],
            matches: [
              {
                match_id: 'de_mirage-r12',
                public_id: 'u1234567~de_mirage-r12',
                map_id: 'de_mirage',
                has_replay: true,
                analysis_status: 'ready',
                notes_count: 2,
                study_summary_json: { kills: 3, deaths: 1, headshot_pct: 66.7, total_rounds: 1, fights_count: 4 },
              },
            ],
            cues: { active_cues_json: [] },
          }),
        });
      }
      if (target.includes('/coach/matches/de_mirage-r12/notes')) {
        return Promise.resolve({ ok: true, json: async () => ({ notes: [] }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ playbooks: [], runs: [], trends: [], reels: [], before_queue: {} }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    expect((await screen.findAllByText('Mirage')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('CS2 Cloud Replays')).toBeInTheDocument();
    expect(screen.getByText(/3 \/ 1 K\/D/)).toBeInTheDocument();
    expect(screen.getByText(/2 notes/)).toBeInTheDocument();
    expect(screen.getByText(/Drop or pick \.json \/ \.json\.gz replays/i)).toBeInTheDocument();

    // Share link includes ?game=cs2 and public_id
    fireEvent.click(screen.getByRole('button', { name: /Share replay/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const copiedUrl = writeText.mock.calls[0][0];
    expect(copiedUrl).toContain('game=cs2');
    expect(copiedUrl).toContain('study=u1234567%7Ede_mirage-r12');
    expect(copiedUrl).toContain('mode=round');

    // Opening Full Replay launches 3D viewer directly without any Local Node connected & enables Notes tab
    fireEvent.click(screen.getByRole('button', { name: /Full Replay/i }));
    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalledTimes(1);
    });
    const notesTab = document.getElementById('drawer-tab-notes');
    expect(notesTab).not.toBeNull();
    expect(notesTab.hidden).toBe(false);
  });
  it('shows an error and clears the URL when a ?map= or ?study= link points at a map package that is not installed', async () => {
    mockRunViewer.mockClear();
    mockGetSession.mockResolvedValue({ data: { session: null } });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/public/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            people: [],
            maps: [{ game_id: 'valorant', map_id: 'abyss', display_name: 'Abyss', asset_root: '/coach/public/assets/v/a/valorant/abyss' }],
            matches: [
              { match_id: 'm-lotus~p', public_id: 'm-lotus~p', map_id: 'lotus', has_replay: true, analysis_status: 'ready', study_summary_json: {} },
            ],
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    window.history.pushState({}, '', '/tape?map=ascent&mode=lab');
    const first = render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );
    expect(await screen.findByText(/"Ascent" is not installed yet/)).toBeInTheDocument();
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('map')).toBeNull();
    });
    expect(new URLSearchParams(window.location.search).get('mode')).toBeNull();
    expect(mockRunViewer).not.toHaveBeenCalled();
    first.unmount();

    window.history.pushState({}, '', '/tape?study=m-lotus~p&mode=round&round=4');
    render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );
    expect(await screen.findByText(/"Lotus" is not installed yet/)).toBeInTheDocument();
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('study')).toBeNull();
    });
    expect(new URLSearchParams(window.location.search).get('round')).toBeNull();
    expect(mockRunViewer).not.toHaveBeenCalled();
  });

  it('writes the chosen recording round into the URL so reloads and copied links reopen that round', async () => {
    mockRunViewer.mockReset();
    mockRunViewer.mockImplementation(() => vi.fn());
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-cs2', user: { id: 'u-cs2-round' } } } });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'cs2',
            profile: { handle: 'Player', game_id: 'cs2' },
            maps: [],
            matches: [
              { match_id: 'de_mirage-r12', public_id: 'u1~de_mirage-r12', map_id: 'de_mirage', has_replay: true, analysis_status: 'ready', study_summary_json: {} },
            ],
            cues: { active_cues_json: [] },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ notes: [], playbooks: [], runs: [], rounds: [] }) });
    });

    window.history.pushState({}, '', '/tape?game=cs2&study=u1~de_mirage-r12&mode=round&t=40&clip=2');
    render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );
    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalledTimes(1);
    });
    const [, , firstOpts] = mockRunViewer.mock.calls[0];

    act(() => {
      firstOpts.onSelectRecording({ id: 'local-dust2', map: 'de_dust2', round: 6 });
    });
    await waitFor(() => {
      expect(mockRunViewer).toHaveBeenCalledTimes(2);
    });
    let params = new URLSearchParams(window.location.search);
    expect(params.get('study')).toBe('local-dust2');
    expect(params.get('round')).toBe('6');
    expect(params.get('t')).toBeNull();
    expect(params.get('clip')).toBeNull();
    expect(params.get('game')).toBe('cs2');
    expect(mockRunViewer.mock.calls[1][2].query).toContain('round=6');

    const [, , secondOpts] = mockRunViewer.mock.calls[1];
    act(() => {
      secondOpts.onRecordingChanged({ id: 'local-inferno', round: 3, map: 'de_inferno' });
    });
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('study')).toBe('local-inferno');
    });
    params = new URLSearchParams(window.location.search);
    expect(params.get('round')).toBe('3');
  });
  it('leads the library with real footage, keeps match view, study and sandbox distinct, and links the public source', async () => {
    mockRunViewer.mockReset();
    mockRunViewer.mockReturnValue(vi.fn());
    mockGetSession.mockResolvedValue({ data: { session: null } });
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/public/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            people: [],
            maps: [
              { game_id: 'valorant', map_id: 'bind', display_name: 'Bind', asset_root: '/coach/public/assets/v/a/valorant/bind' },
              { game_id: 'valorant', map_id: 'abyss', display_name: 'Abyss', asset_root: '/coach/public/assets/v/a/valorant/abyss' },
            ],
            matches: [
              { match_id: 'm-bind', public_id: 'm-bind', map_id: 'bind', agent: 'Sova', played_at: '2026-12-10T10:00:00Z', has_replay: true, analysis_status: 'ready', study_summary_json: { kills: 10, deaths: 12, moving_shot_pct: 31, fights_count: 18 } },
              { match_id: 'm-sunset', public_id: 'm-sunset', map_id: 'sunset', played_at: '2026-12-11T10:00:00Z', has_replay: true, analysis_status: 'ready', study_summary_json: {} },
            ],
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    window.history.pushState({}, '', '/tape');
    render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    const lead = await screen.findByRole('region', { name: 'Up next in your film room' });
    expect(lead).toHaveTextContent('Bind');
    expect(lead).toHaveTextContent('Watch for');
    expect(screen.getByRole('link', { name: 'Source' })).toHaveAttribute(
      'href',
      'https://github.com/cozycommons/cc/tree/main/projects/commons/web/src/coach',
    );
    expect(screen.getByRole('link', { name: /How it works/ })).toHaveAttribute(
      'href',
      'https://github.com/cozycommons/cc/blob/main/docs/tape-architecture.md',
    );

    fireEvent.click(screen.getByRole('button', { name: /^Match view/ }));
    await waitFor(() => expect(mockRunViewer).toHaveBeenCalledTimes(1));
    expect(mockRunViewer.mock.calls[0][2].query).toContain('replay=m-bind');
    expect(mockRunViewer.mock.calls[0][2].query).toContain('view=round');
    fireEvent.click(screen.getByRole('button', { name: /← Tape/i }));

    fireEvent.click(await screen.findByRole('button', { name: /^Sandbox/ }));
    await waitFor(() => expect(mockRunViewer).toHaveBeenCalledTimes(2));
    expect(mockRunViewer.mock.calls[1][2].query).toContain('lab=1');
    expect(mockRunViewer.mock.calls[1][2].query).not.toContain('replay=');
    fireEvent.click(screen.getByRole('button', { name: /← Tape/i }));

    fireEvent.click(await screen.findByRole('button', { name: /3D Maps/ }));
    expect(await screen.findByText('2 installed for VALORANT')).toBeInTheDocument();
    expect(screen.getByText(/Not installed yet: Sunset \(1 recording\)/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Watch latest Abyss recording' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Watch latest Bind recording' }));
    await waitFor(() => expect(mockRunViewer).toHaveBeenCalledTimes(3));
    expect(mockRunViewer.mock.calls[2][2].query).toContain('replay=m-bind');
  });

  it('offers a sandbox when there is no footage and a recovery when nothing is installed', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } });
    let mapsPayload = [{ game_id: 'valorant', map_id: 'abyss', display_name: 'Abyss', asset_root: '/coach/public/assets/v/a/valorant/abyss' }];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/public/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ game_id: 'valorant', people: [], maps: mapsPayload, matches: [] }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    window.history.pushState({}, '', '/tape');
    const first = render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );
    const sandboxLead = await screen.findByRole('region', { name: 'Start in the sandbox' });
    expect(sandboxLead).toHaveTextContent('Abyss');
    expect(screen.getByRole('button', { name: /^Sandbox/ })).toBeInTheDocument();
    first.unmount();

    sessionStorage.clear();
    mapsPayload = [];
    render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );
    await screen.findByRole('region', { name: 'Nothing to watch yet' });
    const before = fetchSpy.mock.calls.filter(([u]) => String(u).includes('/coach/public/bootstrap')).length;
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => {
      expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('/coach/public/bootstrap')).length).toBe(before + 1);
    });
  });

  it('toggles match visibility between Private and Public and auto-publishes private matches on Share', async () => {
    window.history.pushState({}, '', '/tape?tab=matches');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-vis', user: { id: 'u-vis' } } } });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const visCalls = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            profile: { handle: 'Matt#NA1', username: 'matt', game_id: 'valorant' },
            maps: [{ game_id: 'valorant', map_id: 'bind', display_name: 'Bind', asset_root: '/coach/assets/v/a/valorant/bind' }],
            matches: [
              {
                match_id: 'm-priv',
                public_id: 'm-priv~a1b2',
                map_id: 'bind',
                agent: 'KAY/O',
                has_replay: true,
                is_public: false,
                analysis_status: 'ready',
                study_summary_json: { kills: 12, deaths: 8, headshot_pct: 28, moving_shot_pct: 14 },
              },
            ],
            cues: { active_cues_json: [] },
          }),
        });
      }
      if (target.includes('/coach/matches/m-priv/visibility') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        visCalls.push(body);
        return Promise.resolve({ ok: true, json: async () => ({ match_id: 'm-priv', game_id: 'valorant', is_public: body.public }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ playbooks: [], runs: [], trends: [], reels: [], before_queue: {} }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    // Private replay renders the Private toggle button
    const privBtn = await screen.findByRole('button', { name: /Make replay public/i });
    expect(privBtn).toHaveTextContent('Private');

    // Clicking Share on a private replay automatically publishes it and copies the link
    fireEvent.click(screen.getByRole('button', { name: /Share replay/i }));
    await waitFor(() => {
      expect(visCalls).toEqual([{ game_id: 'valorant', public: true }]);
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const pubBtn = await screen.findByRole('button', { name: /Make replay private/i });
    expect(pubBtn).toHaveTextContent('Public');

    // Clicking Public switches it back to Private
    fireEvent.click(pubBtn);
    await waitFor(() => {
      expect(visCalls).toEqual([
        { game_id: 'valorant', public: true },
        { game_id: 'valorant', public: false },
      ]);
    });
    expect(await screen.findByRole('button', { name: /Make replay public/i })).toHaveTextContent('Private');
  });

  it('unifies Matches in primary tabs, adds sub-view breadcrumbs, syncs visibility cache, and prefers installed maps in hero', async () => {
    window.history.pushState({}, '', '/tape?tab=matches');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-ux', user: { id: 'u-ux' } } } });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            profile: { handle: 'Matt#NA1', username: 'matt', game_id: 'valorant' },
            maps: [{ game_id: 'valorant', map_id: 'bind', display_name: 'Bind', asset_root: '/coach/assets/v/a/valorant/bind' }],
            matches: [
              {
                match_id: 'm-uninstalled',
                public_id: 'm-uninstalled~u1',
                map_id: 'sunset',
                agent: 'Jett',
                has_replay: true,
                is_public: false,
                analysis_status: 'ready',
                study_summary_json: { kills: 15, deaths: 10, moving_shot_pct: 40 },
              },
              {
                match_id: 'm-bind',
                public_id: 'm-bind~u2',
                map_id: 'bind',
                agent: 'KAY/O',
                has_replay: true,
                is_public: true,
                analysis_status: 'ready',
                study_summary_json: { kills: 12, deaths: 8, moving_shot_pct: 20 },
              },
            ],
            cues: { active_cues_json: [] },
          }),
        });
      }
      if (target.includes('/coach/matches/m-bind/visibility') && init.method === 'POST') {
        const body = JSON.parse(init.body);
        return Promise.resolve({ ok: true, json: async () => ({ match_id: 'm-bind', game_id: 'valorant', is_public: body.public }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ playbooks: [], runs: [], trends: [], reels: [], before_queue: {} }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    // Matches lives inside primary <nav> (not duplicated in SiteHeader)
    const nav = await screen.findByRole('navigation', { name: 'Tape sections' });
    expect(within(nav).getByRole('button', { name: 'Matches' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Matches' })).toHaveLength(1);

    // Visibility summary pill shows public vs private counts & Public button uses .is-shared
    expect(await screen.findByText('1 public · 1 private')).toBeInTheDocument();
    const pubBtn = screen.getByRole('button', { name: /Make replay private/i });
    expect(pubBtn.className).toContain('is-shared');

    // Playable-first hero picks installed Bind over uninstalled Sunset
    const hero = screen.getByRole('region', { name: 'Up next in your film room' });
    expect(hero).toHaveTextContent('Bind');

    // Toggling visibility updates sessionStorage bootstrap cache
    fireEvent.click(pubBtn);
    await waitFor(() => {
      const cached = JSON.parse(sessionStorage.getItem('cozy-coach-bootstrap-v1:u-ux:valorant'));
      expect(cached.matches.find((m) => m.match_id === 'm-bind').is_public).toBe(false);
    });

    // Sub-view from Lab renders "← Back to Lab" breadcrumb and returns to Lab
    fireEvent.click(within(nav).getByRole('button', { name: 'Lab' }));
    fireEvent.click(await screen.findByRole('button', { name: /Map study/i }));
    const backToLab = await screen.findByRole('button', { name: /Back to Lab/i });
    fireEvent.click(backToLab);
    expect(await screen.findByRole('button', { name: /Flash Lab/i })).toBeInTheDocument();
  }, 20000);

  it('makes Week games and round pips jump to 3D and adds Prev + completion Week jump to TapeReview', async () => {
    mockRunViewer.mockClear();
    window.history.pushState({}, '', '/tape?tab=week');
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-loop', user: { id: 'u-loop' } } } });
    const habit = {
      id: 'rate-head_height', label: 'Crosshair at head height when they appear', unit: '%', domain: [0, 100],
      you: 38, lobby: 47, n: 100, p: 0.12, games: 2, reel: 'off_head_height',
    };
    const clips = [1, 2].map((i) => ({
      match_id: 'm-week', map_id: 'bind', fight_id: `f${i}`, round_num: i,
      metrics_json: { weapon: 'Vandal', opponent_agent: 'Sova', t_in_round_ms: 11000 + i * 100, sight_v_deg: -3.2 },
    }));
    const game = {
      match_id: 'm-week', public_id: 'm-week~r1', map_id: 'bind', agent: 'KAY/O', has_replay: true, analysis_status: 'ready',
      played_at: '2026-12-10T11:00:00Z', kills: 12, deaths: 8, headshot_pct: 32,
      rates: { head_height: { you: [38, 100], lobby: [47, 100], p: 0.12 } },
      scoreboard: {
        acs: 220, adr: 140, assists: 4, kast: 75, hs: 32,
        timeline: [
          { won: true, k: 2, d: 0, fk: true, fd: false },
          { won: false, k: 0, d: 1, fk: false, fd: true },
        ],
      },
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target.includes('/coach/bootstrap')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            profile: { handle: 'Matt#NA1', username: 'matt' },
            maps: [{ game_id: 'valorant', map_id: 'bind', display_name: 'Bind', asset_root: '/coach/assets/v/a/valorant/bind' }],
            matches: [game],
            cues: { active_cues_json: [] },
          }),
        });
      }
      if (target.includes('/coach/insights')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            trends: [game],
            week: { focus: [habit.id], habits: [habit], ids: ['m-week'], ranked: true, takeaways: [] },
            reels: [{ tag: 'off_head_height', title: 'Off head height', count: 2, clips }],
            before_queue: { analyzed_matches: 1, playable_replays: 1, focus_items: [] },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ playbooks: [], notes: [] }) });
    });

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/tape/*" element={<CoachApp />} />
        </Routes>
      </BrowserRouter>,
    );

    // Click Round 2 pip in TapeWeek -> opens 3D viewer directly at round=1 in Full Replay mode
    const round2Btn = await screen.findByRole('button', { name: /Round 2 · lost.*open in 3D/i });
    fireEvent.click(round2Btn);
    await waitFor(() => expect(mockRunViewer).toHaveBeenCalled());
    expect(mockRunViewer.mock.calls.at(-1)[2].query).toContain('round=1');
    expect(mockRunViewer.mock.calls.at(-1)[2].query).toContain('view=round');

    // Return to Tape and open Review -> test Prev button & completion jump to Week
    fireEvent.click(screen.getByRole('button', { name: /← Tape/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
    expect(await screen.findByText(/1 of 2 · Bind/)).toBeInTheDocument();
    const prevBtn = screen.getByRole('button', { name: '← prev' });
    expect(prevBtn).toBeDisabled();

    // Mark clip 1 as "not sure", advance to clip 2, go back with Prev, then advance past end
    fireEvent.click(screen.getByRole('button', { name: /not sure, send to Week/i }));
    fireEvent.click(screen.getByRole('button', { name: '→ next' }));
    expect(await screen.findByText(/2 of 2 · Bind/)).toBeInTheDocument();
    expect(prevBtn).not.toBeDisabled();
    fireEvent.click(prevBtn);
    expect(await screen.findByText(/1 of 2 · Bind/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '→ next' }));
    fireEvent.click(screen.getByRole('button', { name: '→ next' }));

    // Completion screen shows summary + "Open marked in Week →" CTA
    expect(await screen.findByText('Reel complete')).toBeInTheDocument();
    expect(screen.getByText(/2 clips reviewed/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Open marked in Week/i }));
    expect(await screen.findByText(/Not sure · open in Fight Study/i)).toBeInTheDocument();
  }, 20000);
});
