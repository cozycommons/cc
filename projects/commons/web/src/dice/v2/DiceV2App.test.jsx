import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import DiceV2App from './DiceV2App.jsx';
import { diceV2Api, DiceV2ApiError, resetDiceV2Cache } from './client.js';

const mockAuth = {
  user: { id: 'user-1', email: 'admin@dice.local' },
  token: 'test-token',
  profile: {
    user_id: 'user-1',
    display_name: 'Admin Tester',
    avatar_url: null,
    elo_rating: 1580,
    games_played: 12,
    wins: 8,
    losses: 4,
    ranked_wins: 8,
    ranked_losses: 4,
    sinks: 3,
    self_sinks: 1,
    is_anonymous: false,
    phone_number: '+14155551234',
    sms_notifications_enabled: true,
    is_admin: true,
  },
  isAdmin: true,
  loading: false,
  refreshProfile: vi.fn().mockResolvedValue(null),
  signIn: vi.fn(),
  signOut: vi.fn(),
};

function renderV2(initialEntry = '/dice', auth = mockAuth, onSwitchClassic = vi.fn()) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/dice/*"
          element={<DiceV2App auth={auth} onSwitchClassic={onSwitchClassic} />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Dice v2 (Roman ride)', () => {
  beforeEach(() => {
    resetDiceV2Cache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('runs a full throwaway Demo Game with 1-tap actions, all attribution permutations, and cheap undos (zero API calls)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    renderV2('/dice/demo');

    expect(screen.getByText(/Demo \/ Throwaway Mode/i)).toBeTruthy();
    expect(screen.getByText('0–0')).toBeTruthy();

    // 1-tap Point +1 (Alex -> Blue 1-0) and Sink +1 (Sam -> Blue 2-0)
    fireEvent.click(screen.getByRole('button', { name: 'Point +1' }));
    expect(screen.getByText('1–0')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Sink +1' }));
    expect(screen.getByText('2–0')).toBeTruthy();

    // 1-tap Self-Sink awards +2 to opposing team! (Jordan on Clay self-sinks -> Blue 4-0)
    fireEvent.click(screen.getByRole('button', { name: 'Self-Sink (+2)' }));
    expect(screen.getByText('4–0')).toBeTruthy();

    // 1-tap Undo rolls back Self-Sink to 2-0
    fireEvent.click(screen.getAllByRole('button', { name: /Undo/i })[0]);
    expect(screen.getByText('2–0')).toBeTruthy();

    // Table Hit inline attribution: credit catcher (Alex catches Jordan's throw)
    fireEvent.click(screen.getByRole('button', { name: 'Table Hit' }));
    const caughtTray = screen.getByLabelText('Table hit attribution');
    fireEvent.click(within(caughtTray).getByRole('button', { name: 'Alex' }));
    expect(screen.getAllByText(/caught by Alex/i).length).toBeGreaterThan(0);

    // FIFA inline attribution: Saved (0 points) — kicker on receiving team + saver on throwing team
    fireEvent.click(screen.getByRole('button', { name: 'FIFA' }));
    const fifaTray = screen.getByLabelText('FIFA attribution');
    fireEvent.click(within(fifaTray).getByRole('radio', { name: 'Saved (0)' }));
    fireEvent.click(within(fifaTray).getByRole('button', { name: 'Alex' }));
    fireEvent.click(within(fifaTray).getByRole('button', { name: 'Jordan' }));
    expect(screen.getByText('2–0')).toBeTruthy();
    expect(screen.getAllByText(/saved by Jordan/i).length).toBeGreaterThan(0);

    // FIFA inline attribution: Kick & Catch (+1 opposing team)
    fireEvent.click(screen.getByRole('button', { name: 'FIFA' }));
    const fifaTray2 = screen.getByLabelText('FIFA attribution');
    fireEvent.click(within(fifaTray2).getByRole('radio', { name: 'Catch (+1)' }));
    fireEvent.click(within(fifaTray2).getByRole('button', { name: 'Riley' }));
    expect(screen.getByText('2–1')).toBeTruthy();
    expect(screen.getAllByText(/Jordan → Riley/i).length).toBeGreaterThan(0);

    // 1-tap Invalid (Short + Low)
    fireEvent.click(screen.getByRole('button', { name: 'Short + Low' }));
    expect(screen.getAllByText(/Invalid \(short \+ low\)/i).length).toBeGreaterThan(0);

    // 1-tap Ranked pill toggles immediately and can be undone via toast
    fireEvent.click(screen.getByRole('button', { name: /Match is Unranked/i }));
    expect(screen.getByRole('button', { name: /Match is Ranked/i })).toBeTruthy();
    fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('button', { name: /Match is Unranked/i })).toBeTruthy();

    // 1-tap Reset clears score to 0-0, and 1-tap Undo restores 2-1!
    fireEvent.click(screen.getByRole('button', { name: /Reset/i }));
    expect(screen.getByText('0–0')).toBeTruthy();
    fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' }));
    expect(screen.getByText('2–1')).toBeTruthy();

    // Verify attributed stats show catches, saves, and FIFA catches
    fireEvent.click(screen.getByRole('tab', { name: 'Stats' }));
    expect(screen.getByText(/Attributed Player Stats/i)).toBeTruthy();

    // Zero network requests ever happened
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('displays community photos strip on Play and opens full-screen lightbox on tap', async () => {
    vi.spyOn(diceV2Api, 'getLiveGames').mockResolvedValue([]);
    vi.spyOn(diceV2Api, 'getGames').mockResolvedValue([]);
    vi.spyOn(diceV2Api, 'getPhotos').mockResolvedValue([
      {
        id: 'photo-1',
        game_id: 'game-99',
        author_name: 'Alice',
        body: 'Roof sunset win',
        image_url: 'https://example.test/dice-comment-photos/u1/abc/display.webp',
      },
    ]);

    renderV2('/dice');

    await waitFor(() => {
      expect(screen.getByText('Photos (1)')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Open photo 1' }));
    expect(screen.getByRole('dialog', { name: 'Photo viewer' })).toBeTruthy();
    expect(screen.getByText('Roof sunset win')).toBeTruthy();
    expect(screen.getByRole('link', { name: /View match/i })).toBeTruthy();
  });

  it('renders consolidated 4-tab bottom nav and server-derived streaks on Ranks', async () => {
    vi.spyOn(diceV2Api, 'getEloLeaderboard').mockResolvedValue([
      { user_id: 'user-1', display_name: 'Admin Tester', elo_rating: 1580, rank: 1, is_tied: false, ranked_wins: 8, ranked_losses: 4 },
    ]);
    vi.spyOn(diceV2Api, 'getStatsSummary').mockResolvedValue({
      total_games: 12,
      active_streaks: [
        { user_id: 'user-1', display_name: 'Admin Tester', current_streak: 4, best_streak: 5, game_ids: ['g1', 'g2', 'g3', 'g4'] },
      ],
      best_streaks: [],
      recorded_leaders: [
        { user_id: 'user-1', display_name: 'Admin Tester', games: 3, throws: 20, table_hits: 10, points: 5, sinks: 1, table_hit_rate: 50 },
      ],
    });

    renderV2('/dice/ranks');

    const nav = screen.getByRole('navigation', { name: 'Dice navigation' });
    expect(nav.textContent).toContain('Play');
    expect(nav.textContent).toContain('Ranks');
    expect(nav.textContent).toContain('Events');
    expect(nav.textContent).toContain('You');

    await waitFor(() => {
      expect(screen.getByText('Admin Tester')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Streaks' }));
    await waitFor(() => {
      expect(screen.getByText('4W')).toBeTruthy();
      expect(screen.getByText('5 pts')).toBeTruthy();
    });
  });

  it('unifies privacy and SMS settings on YouPage and clears phone numbers', async () => {
    vi.spyOn(diceV2Api, 'getProfile').mockResolvedValue(mockAuth.profile);
    vi.spyOn(diceV2Api, 'getProfileGames').mockResolvedValue([]);
    const updateSpy = vi.spyOn(diceV2Api, 'updateMe').mockResolvedValue({
      ...mockAuth.profile,
      phone_number: null,
      sms_notifications_enabled: false,
    });

    renderV2('/dice/you');

    await waitFor(() => {
      expect(screen.getByText('Privacy & Alerts')).toBeTruthy();
    });

    // Clear phone number sends explicit empty string + disables SMS
    fireEvent.click(screen.getByRole('button', { name: 'Clear phone number' }));
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('test-token', {
        phone_number: '',
        sms_notifications_enabled: false,
      });
    });

    // Turning on anonymity opens in-app ConfirmDialog (never window.confirm)
    const confirmSpy = vi.spyOn(window, 'confirm');
    fireEvent.click(screen.getByRole('switch'));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByText('Enable anonymous play?')).toBeTruthy();
  });

  it('surfaces real server errors instead of swallowing them into Not Found', async () => {
    vi.spyOn(diceV2Api, 'getTournament').mockRejectedValue(
      new DiceV2ApiError(500, 'Database connection timed out'),
    );

    renderV2('/dice/tournament/t-1');

    await waitFor(() => {
      expect(screen.getByText('Could not load tournament')).toBeTruthy();
      expect(screen.getByText('Database connection timed out')).toBeTruthy();
      expect(screen.getByRole('button', { name: /Retry/i })).toBeTruthy();
    });
  });
});
