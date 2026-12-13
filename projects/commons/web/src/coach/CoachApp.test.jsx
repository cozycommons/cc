import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import CoachApp from './CoachApp.jsx';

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

describe('CoachApp', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
  });

  it('prompts signed-out visitors to sign in', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } });
    render(
      <MemoryRouter initialEntries={['/coach']}>
        <Routes>
          <Route path="/coach/*" element={<CoachApp />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Sign in with Cozy Commons/i)).toBeInTheDocument();
  });

  it('renders matches, maps, cues, and toggles replay pin for signed-in users', async () => {
    mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok-123' } } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, opts = {}) => {
      const target = String(url);
      if (target.includes('/coach/maps')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            maps: [{ game_id: 'valorant', map_id: 'bind', display_name: 'Bind', archive_size: 31000000, files: ['Bind.tex.bin'], asset_root: '/coach/assets/v/abc/valorant/bind' }],
          }),
        });
      }
      if (target.includes('/coach/matches/m-1/pin') && opts.method === 'POST') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ game_id: 'valorant', match_id: 'm-1', replay_pinned: true }),
        });
      }
      if (target.includes('/coach/matches')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            matches: [{ match_id: 'm-1', map_id: 'bind', agent: 'KAY/O', mode: 'Competitive', has_replay: true, replay_pinned: false, analysis_status: 'ready' }],
          }),
        });
      }
      if (target.includes('/coach/playbooks')) {
        return Promise.resolve({ ok: true, json: async () => ({ playbooks: [] }) });
      }
      if (target.includes('/coach/practice')) {
        return Promise.resolve({ ok: true, json: async () => ({ runs: [] }) });
      }
      if (target.includes('/coach/cues')) {
        return Promise.resolve({ ok: true, json: async () => ({ active_cues_json: [{ text: 'Stop before firing', done: false }] }) });
      }
      if (target.includes('/coach/insights')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            game_id: 'valorant',
            trends: [
              { match_id: 'm-1', map_id: 'bind', agent: 'KAY/O', played_at: '2026-12-13T10:00:00Z', kills: 18, deaths: 12, headshot_pct: 32.0, moving_shot_pct: 24.5, flashes_thrown: 9, enemies_blinded: 7, has_replay: true },
            ],
            reels: [
              {
                tag: 'moving_shot',
                title: 'Moving Shots',
                description: 'Fights where you fired above accurate stop-to-shoot speed.',
                count: 1,
                clips: [{ match_id: 'm-1', map_id: 'bind', fight_id: 'f-1', round_num: 3, t_ms: 42000, category: 'death', metrics_json: { weapon: 'Guardian' }, reel_tags: ['moving_shot'] }],
              },
            ],
            before_queue: {
              analyzed_matches: 1,
              playable_replays: 1,
              practice_runs_7d: 2,
              avg_moving_shot_pct: 24.5,
              avg_headshot_pct: 32.0,
              active_cues: [{ text: 'Stop before firing', done: false }],
              focus_items: [{ id: 'moving-shots', title: 'Stop before firing (24.5% moving shots)', action: 'Open Moving Shots reel.' }],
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
    expect(screen.getByText(/KAY\/O/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Pin' }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/coach/matches/m-1/pin'),
        expect.objectContaining({ method: 'POST' }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: /Before Queue/i }));
    expect(await screen.findByText(/Stop before firing \(24.5% moving shots\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Reels/i }));
    expect(await screen.findByText(/Moving Shots \(1\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Trends/i }));
    expect(await screen.findByText('18 / 12')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /3D Maps/i }));
    expect(await screen.findByText('Bind')).toBeInTheDocument();
  });
});
