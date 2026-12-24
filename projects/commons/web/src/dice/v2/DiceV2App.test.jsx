import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import DiceV2App from './DiceV2App.jsx';
import livePulse from './live/livePulse.fixture.json';
import { diceV2Api, DiceV2ApiError, resetDiceV2Cache } from './client.js';

vi.mock('../../contexts/SupabaseContext', () => ({ useSupabase: () => ({ supabase: null }) }));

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

function renderV2(initialEntry = '/dice/demo', auth = mockAuth) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/dice/*"
          element={<DiceV2App auth={auth} />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

function expectScore(blue, clay) {
  expect(screen.getByTestId('score-blue').textContent).toBe(String(blue));
  expect(screen.getByTestId('score-clay').textContent).toBe(String(clay));
}

describe('Dice live referee', () => {
  beforeEach(() => {
    resetDiceV2Cache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  describe('demo game', () => {
    const tap = (name, scope = screen) => fireEvent.click(scope.getByRole('button', { name }));
    const raiseScore = (team, points) => {
      const button = screen.getByLabelText(`Raise ${team} score`);
      for (let count = 0; count < points; count += 1) fireEvent.click(button);
    };
    const pad = () => within(screen.getByRole('region', { name: 'Scoring' }));
    const lastPlay = () => screen.getByRole('status').textContent;
    let fetchSpy;

    beforeEach(() => {
      fetchSpy = vi.spyOn(globalThis, 'fetch');
      renderV2('/dice/demo');
    });

    afterEach(() => {
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('starts with animations on and remembers turning them off across games', () => {
      const animations = () => screen.getByRole('switch', { name: 'Animations' });
      try {
        tap('More');
        expect(animations().getAttribute('aria-checked')).toBe('true');
        fireEvent.click(animations());
        cleanup();
        renderV2('/dice/demo');
        tap('More');
        expect(animations().getAttribute('aria-checked')).toBe('false');
      } finally {
        localStorage.removeItem('dice.motion');
      }
    });

    it('records one-tap outcomes for the player up next and undoes each in one tap', () => {
      expectScore(0, 0);
      expect(pad().getByRole('heading', { name: 'Alex threw' })).toBeTruthy();
      tap('Point +1');
      expectScore(1, 0);
      tap('Sink +1');
      expectScore(2, 0);
      tap('Self-sink');
      expectScore(2, 1);
      tap('Undo');
      expectScore(2, 0);
      tap('Undo');
      expectScore(1, 0);
    });

    it('supports 1-4 keyboard shortcuts to switch the active thrower', () => {
      fireEvent.keyDown(window, { key: '4' });
      expect(pad().getByRole('heading', { name: 'Riley threw' })).toBeTruthy();
      tap('Point +1');
      expectScore(0, 1);
      expect(lastPlay()).toBe('Riley scored');
    });

    it('numbers the thrower faces in throwing order from whoever is up', () => {
      const badges = () => Object.fromEntries(
        within(screen.getByRole('group', { name: 'Thrower' }))
          .getAllByRole('button')
          .map((button) => [button.getAttribute('aria-label'), button.textContent]),
      );
      expect(badges()).toEqual({ Alex: '1', Sam: '2', Jordan: '3', Riley: '4' });
      tap('Point +1');
      expect(badges()).toEqual({ Alex: '4', Sam: '1', Jordan: '2', Riley: '3' });
      tap('Riley');
      expect(badges()).toEqual({ Alex: '4', Sam: '3', Jordan: '2', Riley: '1' });
      fireEvent.keyDown(window, { key: '2' });
      expect(pad().getByRole('heading', { name: 'Jordan threw' })).toBeTruthy();
    });

    it('keeps the next slot when the same thrower takes an extra toss', () => {
      tap('Miss');
      tap('Alex');
      tap('Point +1');
      expectScore(1, 0);
      expect(pad().getByRole('heading', { name: 'Sam threw' })).toBeTruthy();
    });

    it('keeps all recorded throws on the rail and opens Stats over the card', () => {
      tap('Point +1');
      tap('Miss');
      tap('Self-sink');
      expect(screen.getByRole('button', { name: /Alex scored/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /Sam missed/ })).toBeTruthy();
      tap('Stats');
      expect(screen.getByRole('table')).toBeTruthy();
      tap('Close');
      expect(screen.queryByRole('table')).toBeNull();
      tap('Undo');
      expectScore(1, 0);
    });

    it('shows the sink card on the rail until undone', () => {
      tap('Sink +1');
      expect(screen.getByRole('button', { name: /Alex sank it/ })).toBeTruthy();
      tap('Undo');
      expect(screen.queryByRole('button', { name: /Alex sank it/ })).toBeNull();
    });

    it('gives the dice back only when both teammates score', () => {
      tap('Point +1');
      tap('Point +1');
      expect(pad().getByRole('heading', { name: 'Dice back! Alex threw' })).toBeTruthy();
      tap('Miss');
      tap('Point +1');
      expect(pad().getByRole('heading', { name: 'Jordan threw' })).toBeTruthy();
    });

    it('offers a higher target and keeps the score when the trailing team scores', () => {
      tap(/Score 0 to 0, open game options/);
      tap(/^Fix the score/);
      raiseScore('Alex & Sam', 5);
      raiseScore('Jordan & Riley', 4);
      tap('Set score to 5–4');
      tap('Offer a save?');
      tap('Play to 7');
      expectScore(5, 4);
      expect(pad().getByRole('heading', { name: 'Jordan threw' })).toBeTruthy();
      tap('Point +1');
      expectScore(5, 5);
      tap('Point +1');
      expectScore(5, 6);
      expect(screen.queryByRole('button', { name: 'Finish game' })).toBeNull();
      tap('Point +1');
      expectScore(5, 7);
      expect(screen.getByRole('button', { name: 'Finish game' })).toBeTruthy();
    });

    it('credits the catcher on a table hit, or nobody', () => {
      tap('Riley caught', pad());
      expect(lastPlay()).toBe('Alex hit the table, Riley caught it');
      tap('Dead');
      expect(lastPlay()).toBe('Sam hit the table, dead ball');
      expectScore(0, 0);
    });

    it('scores every FIFA finish for the right team and players while keeping team sides fixed', () => {
      tap('Miss');
      tap('+ FIFA');
      tap('Swap kicker to Riley');
      tap('Goal +1');
      expect(lastPlay()).toBe('Riley kicked a FIFA goal off Alex');
      expectScore(0, 1);
      tap('Miss');
      tap('+ FIFA');
      tap('Riley Catch +1');
      expect(lastPlay()).toBe('Jordan kicked, Riley caught off Sam');
      expectScore(0, 2);
      tap('Miss');
      tap('+ FIFA');
      tap('Jordan Save');
      expect(lastPlay()).toBe('Jordan saved Alex’s kick');
      expectScore(0, 2);
    });

    it('counts an uncaught FIFA as one throw and a miss', () => {
      tap('Miss');
      tap('+ FIFA');
      tap('Swap kicker to Riley');
      tap('No catch');
      expectScore(0, 0);
      expect(lastPlay()).toBe('Alex missed, Riley kicked, no catch');
      tap('Stats');
      for (const label of ['Throws', 'Misses']) {
        expect(screen.getByRole('row', { name: new RegExp(label) }).textContent).toBe(label + '1000');
      }
    });

    it('records short, low, and both', () => {
      for (const [call, text] of [['Short', 'Alex threw short'], ['Low', 'Sam threw low'], ['Both', 'Jordan threw short and low']]) {
        tap('Short / low');
        tap(call);
        expect(lastPlay()).toBe(text);
      }
    });

    it('lets the scorer pick a different thrower on the board', () => {
      tap('Riley');
      tap('Point +1');
      expect(lastPlay()).toBe('Riley scored');
      expectScore(0, 1);
    });

    it('changes a point to FIFA without removing the next throw', () => {
      tap('Point +1');
      tap('Point +1');
      tap(/Alex scored/);
      tap('FIFA', within(screen.getByRole('dialog')));
      tap('Goal +1');
      expectScore(1, 1);
      expect(screen.getByRole('button', { name: /Sam scored/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /Jordan kicked a FIFA goal off Alex/ })).toBeTruthy();
      tap('Stats');
      expect(screen.getByRole('row', { name: /Misses/ }).textContent).toBe('Misses1000');
    });

    it('fixes a past play with one tap and undoes the fix', () => {
      tap('Point +1');
      tap(/Alex scored/);
      const dialog = within(screen.getByRole('dialog'));
      tap('Miss', dialog);
      expect(screen.queryByRole('dialog')).toBeNull();
      expectScore(0, 0);
      tap('Undo');
      expectScore(1, 0);
    });

    it('replays a retossed throw with the same player', () => {
      tap('Point +1');
      tap(/Alex scored/);
      tap('Retoss', within(screen.getByRole('dialog')));
      expectScore(0, 0);
      expect(pad().getByRole('heading', { name: 'Alex retosses' })).toBeTruthy();
      tap('Point +1');
      expectScore(1, 0);
      expect(pad().getByRole('heading', { name: 'Sam threw' })).toBeTruthy();
    });

    it('requires confirmation for the selected off-roof team', () => {
      tap('More');
      tap(/^Off the roof/);
      tap('Riley', within(screen.getByRole('dialog')));
      const track = screen.getByRole('slider', { name: 'Jordan & Riley lose 0–5' });
      fireEvent.keyDown(track, { key: 'Enter' });
      expectScore(0, 0);
      fireEvent.keyDown(track, { key: 'End' });
      fireEvent.keyDown(track, { key: 'Enter' });
      expectScore(5, 0);
      tap('Undo');
      expectScore(0, 0);
    });

    it('finishes, reopens, and restores the game after starting over', () => {
      tap('More');
      tap(/^Fix the score/);
      raiseScore('Alex & Sam', 5);
      tap('Set score to 5–0');
      expectScore(5, 0);
      tap('Finish game');
      expect(screen.getByRole('heading', { name: 'Alex & Sam won 5–0' })).toBeTruthy();
      tap('Reopen to fix a call');
      tap('More');
      tap('Start over');
      expectScore(0, 0);
      tap('Undo');
      expectScore(5, 0);
    });
  });

  it('shows the live odds and running score from the real server response', async () => {
    vi.spyOn(diceV2Api, 'getLivePulse').mockResolvedValue(livePulse);
    const sink = { id: 'e1', sequence: 1, kind: 'observation', thrower_id: 'a', outcome: 'sink' };
    vi.spyOn(diceV2Api, 'getLiveGame').mockResolvedValue({
      id: 'm1', version: 1, status: 'active', ranked: true, score: [1, 0], referees: [],
      team_order: ['blue', 'clay'], teams: { blue: ['a', 'b'], clay: ['c', 'd'] },
      player_names: { a: 'Ana', b: 'Ben', c: 'Cal', d: 'Dee' },
      rules_snapshot: { target_score: 5, win_by: 2, scoring_version: 1 },
      events: [sink],
      ui_hints: { suggested_thrower_id: 'b', active_events: [sink], score_by_event_id: { e1: [1, 0] } },
    });
    renderV2('/dice/live/m1');
    const chance = Math.round(livePulse.points.at(-1).team1_win_probability * 100);
    expect(await screen.findByRole('img', { name: new RegExp(`${chance}% chance to win`) })).toBeTruthy();
    const throwChance = Math.round(livePulse.throw_odds.team1_win_probability * 100);
    expect(screen.getByText('Throw by throw, testing').parentElement.textContent)
      .toBe(`${throwChance}%Throw by throw, testing${100 - throwChance}%`);
    expect(screen.getByRole('button', { name: /Ana sank it/ }).textContent).toContain('+1');
    expect(screen.getByText('First to 5, win by 2, ranked')).toBeTruthy();
  });

  describe('live scoring against the server', () => {
    const gameAt = (version, score) => ({
      id: 'm1', version, status: 'active', ranked: false, score, referees: [{ user_id: 'user-1' }],
      team_order: ['blue', 'clay'], teams: { blue: ['a', 'b'], clay: ['c', 'd'] },
      player_names: { a: 'Ana', b: 'Ben', c: 'Cal', d: 'Dee' },
      rules_snapshot: { target_score: 11, win_by: 1, scoring_version: 1 },
      events: [],
      ui_hints: { suggested_thrower_id: 'a', active_events: [], score_by_event_id: {} },
    });

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      vi.spyOn(diceV2Api, 'getLivePulse').mockResolvedValue(livePulse);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('clears the odds when the score advances before the pulse', async () => {
      vi.spyOn(diceV2Api, 'getLiveGame').mockResolvedValueOnce(gameAt(1, [1, 0])).mockResolvedValue(gameAt(2, [2, 0]));
      renderV2('/dice/live/m1');
      expect(await screen.findByText('Win odds')).toBeTruthy();
      fireEvent.focus(window);
      await waitFor(() => expectScore(2, 0));
      expect(screen.queryByText('Win odds')).toBeNull();
      expect(screen.queryByText('Throw by throw, testing')).toBeNull();
    });

    it('shows the new score when a refresh is already running as you tap', async () => {
      let finishOldRefresh;
      const load = vi.spyOn(diceV2Api, 'getLiveGame')
        .mockResolvedValueOnce(gameAt(0, [0, 0]))
        .mockReturnValueOnce(new Promise((resolve) => { finishOldRefresh = resolve; }))
        .mockResolvedValue(gameAt(1, [1, 0]));
      const send = vi.spyOn(diceV2Api, 'sendLiveCommand').mockResolvedValue({ last_sequence: 1 });
      renderV2('/dice/live/m1');
      const point = await screen.findByRole('button', { name: 'Point +1' });
      fireEvent.focus(window);
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      fireEvent.click(point);
      await waitFor(() => expectScore(1, 0));
      await act(async () => finishOldRefresh(gameAt(0, [0, 0])));
      expectScore(1, 0);
      fireEvent.click(screen.getByRole('button', { name: 'Point +1' }));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls.map(([, , body]) => body.expected_version)).toEqual([0, 1]);
    });

    it('undoes a finish against the version the finish created', async () => {
      vi.spyOn(diceV2Api, 'getLiveGame')
        .mockResolvedValueOnce({ ...gameAt(4, [11, 3]), status: 'ready_to_finish' })
        .mockResolvedValue({ ...gameAt(5, [11, 3]), status: 'completed' });
      const send = vi.spyOn(diceV2Api, 'sendLiveCommand').mockResolvedValue({ last_sequence: 5 });
      renderV2('/dice/live/m1');
      fireEvent.click(await screen.findByRole('button', { name: 'Finish game' }));
      await screen.findByRole('heading', { name: 'Ana & Ben won 11–3' });
      fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls.map(([, , body]) => [body.kind, body.expected_version])).toEqual([['finish', 4], ['reopen', 5]]);
    });

    it('says so when another scorer got there first', async () => {
      vi.spyOn(diceV2Api, 'getLiveGame').mockResolvedValueOnce(gameAt(0, [0, 0])).mockResolvedValue(gameAt(1, [0, 1]));
      vi.spyOn(diceV2Api, 'sendLiveCommand').mockRejectedValue(new DiceV2ApiError(409, 'stale', { code: 'dice_live.stale_version' }));
      renderV2('/dice/live/m1');
      fireEvent.click(await screen.findByRole('button', { name: 'Point +1' }));
      await waitFor(() => expectScore(0, 1));
      expect(screen.getByRole('alert').textContent).toMatch(/score changed before your tap landed/);
    });
  });
});
