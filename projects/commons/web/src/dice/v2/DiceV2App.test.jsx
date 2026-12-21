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

function expectScore(blue, clay) {
  expect(screen.getByTestId('score-blue').textContent).toBe(String(blue));
  expect(screen.getByTestId('score-clay').textContent).toBe(String(clay));
}

describe('Dice v2 (Roman ride)', () => {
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
        tap('Game options');
        expect(animations().getAttribute('aria-checked')).toBe('true');
        fireEvent.click(animations());
        cleanup();
        renderV2('/dice/demo');
        tap('Game options');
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

    it('keeps the next slot when the same thrower takes an extra toss', () => {
      tap('Miss');
      tap('Alex');
      tap('Point +1');
      expectScore(1, 0);
      expect(pad().getByRole('heading', { name: 'Sam threw' })).toBeTruthy();
    });

    it('shows two recent rows and returns from history and stats in place', async () => {
      tap('Point +1');
      tap('Miss');
      tap('Self-sink');
      expect(screen.queryByRole('button', { name: /Alex scored/ })).toBeNull();
      tap('Log · 3');
      expect(screen.getByRole('button', { name: /Alex scored/ })).toBeTruthy();
      tap('‹ Play');
      tap('Stats');
      expect(screen.getByRole('table')).toBeTruthy();
      tap('‹ Play');
      tap('Undo');
      expectScore(1, 0);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Redo' }).disabled).toBe(false));
      tap('Redo');
      expectScore(2, 0);
    });

    it('shows the sink in the play log until undone', () => {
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
      tap('Game options');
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

    it('scores every FIFA finish for the right team and players', () => {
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
      tap(/FIFA Add/);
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
      tap(/Result Point/);
      const sheet = within(screen.getByRole('dialog'));
      tap('Miss', sheet);
      expect(screen.queryByRole('dialog')).toBeNull();
      expectScore(0, 0);
      tap('Undo');
      expectScore(1, 0);
    });

    it('replays a retossed throw with the same player', () => {
      tap('Point +1');
      tap(/Alex scored/);
      tap('Retoss for Alex');
      expectScore(0, 0);
      expect(pad().getByRole('heading', { name: 'Alex retosses' })).toBeTruthy();
      tap('Point +1');
      expectScore(1, 0);
      expect(pad().getByRole('heading', { name: 'Sam threw' })).toBeTruthy();
    });

    it('requires confirmation for the selected off-roof team', () => {
      tap('Off roof');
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
      tap('Game options');
      tap(/^Fix the score/);
      raiseScore('Alex & Sam', 5);
      tap('Set score to 5–0');
      expectScore(5, 0);
      tap('Finish game');
      expect(screen.getByRole('heading', { name: 'Alex & Sam won 5–0' })).toBeTruthy();
      tap('Reopen to fix a call');
      tap('Game options');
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
      vi.spyOn(diceV2Api, 'getLivePulse').mockResolvedValue(livePulse);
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
      expect(load).toHaveBeenCalledTimes(2);
      fireEvent.click(point);
      await waitFor(() => expectScore(1, 0));
      await act(async () => finishOldRefresh(gameAt(0, [0, 0])));
      expectScore(1, 0);
      fireEvent.click(screen.getByRole('button', { name: 'Point +1' }));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls.map(([, , body]) => body.expected_version)).toEqual([0, 1]);
    });

    it('only redoes a throw at the accepted undo version', async () => {
      const play = { kind: 'observation', id: 'e5', thrower_id: 'b', outcome: 'point' };
      const game = gameAt(4, [1, 0]);
      game.ui_hints.active_events = [play];
      game.ui_hints.latest_active_event_id = play.id;
      const load = vi.spyOn(diceV2Api, 'getLiveGame')
        .mockResolvedValueOnce(game)
        .mockResolvedValueOnce(gameAt(5, [0, 0]))
        .mockResolvedValue(gameAt(6, [0, 1]));
      vi.spyOn(diceV2Api, 'sendLiveCommand').mockResolvedValue({ accepted_version: 5, last_sequence: 7 });
      renderV2('/dice/live/m1');
      fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
      const redo = screen.getByRole('button', { name: 'Redo' });
      await waitFor(() => expect(redo.disabled).toBe(false));
      fireEvent.focus(window);
      await waitFor(() => expectScore(0, 1));
      expect(load).toHaveBeenCalledTimes(3);
      expect(redo.disabled).toBe(true);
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

  it('starts a live game with the chosen target and win-by', async () => {
    const roster = ['Ana', 'Ben', 'Cal', 'Dee'].map((name, index) => ({ user_id: `p${index}`, display_name: name }));
    vi.spyOn(diceV2Api, 'searchProfiles').mockResolvedValue(roster);
    vi.spyOn(diceV2Api, 'getLiveGames').mockResolvedValue([]);
    vi.spyOn(diceV2Api, 'getGames').mockResolvedValue([]);
    vi.spyOn(diceV2Api, 'getPhotos').mockResolvedValue([]);
    const create = vi.spyOn(diceV2Api, 'createLiveGame').mockRejectedValue(new Error('stop here'));
    renderV2('/dice');
    fireEvent.click(screen.getByRole('button', { name: 'Start a game' }));
    for (const { display_name: name } of roster) {
      fireEvent.click(screen.getAllByRole('button', { name: /^Add (blue|clay) player/ })[0]);
      const choices = await screen.findAllByRole('button', { name: new RegExp(name) });
      fireEvent.click(choices.at(-1));
    }
    fireEvent.click(screen.getByRole('radio', { name: 'First to 11' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Win by 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start game' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][1].rules_snapshot).toMatchObject({ target_score: 11, win_by: 2, scoring_version: 2 });
  });

  describe('logging matches', () => {
    const roster = ['Ana Ray', 'Ben Oz', 'Cal Fox', 'Dee Lin'].map((name, index) => ({
      user_id: `p${index}`, display_name: name, avatar_url: null,
    }));

    beforeEach(() => {
      vi.spyOn(diceV2Api, 'searchProfiles').mockResolvedValue(roster);
      vi.spyOn(diceV2Api, 'getComments').mockResolvedValue([]);
    });

    it('saves edits to the existing match and keeps its tournament details', async () => {
      const game = {
        id: 'g1',
        ranked: true,
        team1_score: 5,
        team2_score: 2,
        tournament_id: 't1',
        updated_at: '2026-12-01T00:00:00Z',
        created_at: '2026-12-01T00:00:00Z',
        players: roster.map((player, index) => ({
          ...player, team: index < 2 ? 1 : 2, sinks: index === 0 ? 2 : 0, self_sinks: 0, counts_for_group_stage: index !== 3,
        })),
      };
      vi.spyOn(diceV2Api, 'getGame').mockResolvedValue(game);
      const createSpy = vi.spyOn(diceV2Api, 'createGame');
      const updateSpy = vi.spyOn(diceV2Api, 'updateGame').mockResolvedValue(game);

      renderV2('/dice/game/g1/edit');
      fireEvent.click(await screen.findByRole('button', { name: 'Raise Ben Oz sinks' }));
      fireEvent.click(screen.getByRole('button', { name: 'Raise clay score' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(updateSpy).toHaveBeenCalled());
      const [, gameId, payload] = updateSpy.mock.calls[0];
      expect(gameId).toBe('g1');
      expect(payload).toMatchObject({
        team1_score: 5, team2_score: 3, tournament_id: 't1', expected_updated_at: game.updated_at,
      });
      expect(payload.players.map((player) => player.sinks)).toEqual([2, 1, 0, 0]);
      expect(payload.players[3].counts_for_group_stage).toBe(false);
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('logs sinks, and reuses the request key when a failed save is retried', async () => {
      const createSpy = vi.spyOn(diceV2Api, 'createGame').mockRejectedValue(new DiceV2ApiError(503, 'Try again soon'));
      renderV2('/dice/log');
      fireEvent.click(screen.getByRole('radio', { name: '1 on 1' }));
      for (const [slot, name] of [['Add blue player', 'Ana Ray'], ['Add clay player', 'Cal Fox']]) {
        fireEvent.click(screen.getByRole('button', { name: slot }));
        fireEvent.click(await screen.findByRole('button', { name }));
      }
      fireEvent.click(screen.getByRole('button', { name: 'Raise Cal Fox self-sinks' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save result' }));
      expect(await screen.findByText('Try again soon')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Save result' }));
      await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(2));

      expect(createSpy.mock.calls[0][1].players).toEqual([
        { user_id: 'p0', team: 1, sinks: 0, self_sinks: 0 },
        { user_id: 'p2', team: 2, sinks: 0, self_sinks: 1 },
      ]);
      expect(createSpy.mock.calls[1][2]).toBe(createSpy.mock.calls[0][2]);
    });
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
      expect(screen.getByRole('button', { name: 'Open photo 1' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Open photo 1' }));
    expect(screen.getByRole('dialog', { name: 'Photo viewer' })).toBeTruthy();
    expect(screen.getByText('Roof sunset win')).toBeTruthy();
    expect(screen.getByRole('link', { name: /View match/i })).toBeTruthy();
  });

  it('leads the home page with the last session, stats and rankings', async () => {
    const seat = (name, team, before, after, sinks = 0) => ({
      user_id: name, display_name: name, avatar_url: null, team, sinks, self_sinks: 0, elo_before: before, elo_after: after,
    });
    const game = (id, minutesAgo, sinks) => ({
      id, ranked: true, team1_score: 5, team2_score: 3, played_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      players: [seat('Ana', 1, 1500, 1512, sinks), seat('Ben', 1, 1500, 1512), seat('Cal', 2, 1500, 1488), seat('Dee', 2, 1500, 1488)],
    });
    vi.spyOn(diceV2Api, 'getLiveGames').mockResolvedValue([]);
    vi.spyOn(diceV2Api, 'getGames').mockResolvedValue([game('g2', 10, 3), game('g1', 40, 1)]);
    vi.spyOn(diceV2Api, 'getPhotos').mockResolvedValue([]);
    vi.spyOn(diceV2Api, 'getStatsSummary').mockRejectedValue(new Error('summary down'));
    vi.spyOn(diceV2Api, 'getEloLeaderboard').mockResolvedValue([
      { user_id: 'Ana', display_name: 'Ana', elo_rating: 1524, rank: 1 },
      { user_id: 'user-1', display_name: 'Admin Tester', elo_rating: 1500, rank: 2 },
    ]);

    renderV2('/dice');

    const recap = within(await screen.findByRole('region', { name: 'Last session' }));
    expect(recap.getByRole('heading', { name: 'Ana & Ben went 2–0' })).toBeTruthy();
    expect(recap.getAllByRole('img', { name: '0 won, 2 lost' })).toHaveLength(2);
    const stats = within(screen.getByRole('region', { name: 'Last 2 games' }));
    expect(stats.getByRole('link', { name: /Most sinks/ }).textContent).toMatch(/4 in 2 games.*Ana/);
    expect(await screen.findByText('24 behind Ana')).toBeTruthy();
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
    expect(nav.textContent).toContain('Rankings');
    expect(nav.textContent).toContain('Events');
    expect(nav.textContent).toContain('You');

    await waitFor(() => {
      expect(screen.getByText('Admin Tester')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Streaks' }));
    await waitFor(() => {
      expect(screen.getByText('4 wins')).toBeTruthy();
      expect(screen.getByText('5 points')).toBeTruthy();
    });
  });

  it('tells admins how the new live odds compare', async () => {
    vi.spyOn(diceV2Api, 'getProfile').mockResolvedValue(mockAuth.profile);
    vi.spyOn(diceV2Api, 'getProfileGames').mockResolvedValue([]);
    vi.spyOn(diceV2Api, 'getLiveOddsReport').mockResolvedValue({
      verdict: 'insufficient_data', finished_games: 31, games: 12, minimum_games: 40, throws: 480,
      score_only_error: 0.2104, throw_by_throw_error: 0.1987, improvement: 0.0117, improvement_margin: 0.02,
    });
    renderV2('/dice/you');
    expect(await screen.findByText('12 of 40 games needed. Too early to call.')).toBeTruthy();
    expect(screen.getByText('0.199')).toBeTruthy();
  });

  it('unifies privacy and SMS settings on YouPage and clears phone numbers', async () => {
    vi.spyOn(diceV2Api, 'getProfile').mockResolvedValue(mockAuth.profile);
    vi.spyOn(diceV2Api, 'getProfileGames').mockResolvedValue([]);
    vi.spyOn(diceV2Api, 'getLiveOddsReport').mockRejectedValue(new Error('not needed here'));
    const updateSpy = vi.spyOn(diceV2Api, 'updateMe').mockResolvedValue({
      ...mockAuth.profile,
      phone_number: null,
      sms_notifications_enabled: false,
    });

    renderV2('/dice/you');

    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'Text me ranked results' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Remove phone number' }));
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('test-token', {
        phone_number: '',
        sms_notifications_enabled: false,
      });
    });

    const confirmSpy = vi.spyOn(window, 'confirm');
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Play anonymously' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('switch', { name: 'Play anonymously' }));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Play anonymously?' })).toBeTruthy();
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
