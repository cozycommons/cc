// Dice Canvas Pilot — Fixtures, Screens, and Curated Flows.
// Reusable in both the live canvas (`/__canvas`) and unit tests.

import {
  defineFixture,
  defineFlow,
  defineProject,
  defineScreen,
  extendFixture,
  http,
  json,
} from '@cozy/canvas';

const NOW = '2026-12-24T19:00:00Z';
const FIXTURE_CLOCK = '2026-12-24T19:02:38Z';

const RATING_VERSION = '1.1.0';
const PROFILES = [
  { user_id: 'u-jason', display_name: 'Jason', elo_rating: 1642, ranked_wins: 22, ranked_losses: 8, normal_wins: 2, normal_losses: 2, sinks: 19, self_sinks: 2, is_admin: true },
  { user_id: 'u-jaycee', display_name: 'Jaycee', elo_rating: 1618, ranked_wins: 21, ranked_losses: 10, sinks: 22, self_sinks: 3 },
  { user_id: 'u-charlie', display_name: 'Charlie', elo_rating: 1564, ranked_wins: 16, ranked_losses: 12, sinks: 11, self_sinks: 3 },
  { user_id: 'u-bea', display_name: 'Bea', elo_rating: 1528, ranked_wins: 13, ranked_losses: 12, sinks: 11, self_sinks: 1 },
  { user_id: 'u-dev', display_name: 'Dev', elo_rating: 1490, ranked_wins: 1, ranked_losses: 1, sinks: 3, self_sinks: 0 },
].map(({ ranked_wins, ranked_losses, normal_wins = 0, normal_losses = 0, ...player }) => {
  const rankedGames = ranked_wins + ranked_losses;
  return {
    ...player,
    ranked_wins, ranked_losses, normal_wins, normal_losses,
    ranked_games_played: rankedGames,
    games_played: rankedGames + normal_wins + normal_losses,
    wins: ranked_wins + normal_wins,
    losses: ranked_losses + normal_losses,
    is_provisional: rankedGames < 3,
    placement_games_remaining: Math.max(0, 3 - rankedGames),
    rating_deviation: 60,
    elo_model_version: RATING_VERSION,
    sms_notifications_enabled: false,
  };
});

const [JASON, , , BEA] = PROFILES;
const JASON_BEA_DUO = {
  duo_id: 'duo-1',
  members: [JASON, BEA].map(({ user_id, display_name }) => ({ user_id, display_name })),
  elo: 1600,
  rating_deviation: 60,
  conservative_score: 1480,
  wins: 9,
  losses: 3,
  games: 12,
  win_rate: 0.75,
  placed: true,
  homepage_eligible: true,
  rank: 1,
  synergy: {
    wins: 9, losses: 3, games: 12,
    expected_wins: 6, wins_above_expected: 3,
    win_rate: 0.75, expected_win_rate: 0.5,
    apart: [
      { user_id: JASON.user_id, wins: 13, losses: 5, games: 18 },
      { user_id: BEA.user_id, wins: 4, losses: 9, games: 13 },
    ],
  },
};

const RECENT_GAMES = [
  {
    id: 'game-101',
    played_at: '2026-12-24T18:15:00Z',
    created_at: '2026-12-24T18:15:00Z',
    updated_at: '2026-12-24T18:15:00Z',
    ranked: true,
    team1_score: 5,
    team2_score: 3,
    tournament_id: 'tourney-winter',
    players: [
      { user_id: 'u-jason', display_name: 'Jason', team: 1, sinks: 2, self_sinks: 0, elo_before: 1628, elo_after: 1642 },
      { user_id: 'u-bea', display_name: 'Bea', team: 1, sinks: 1, self_sinks: 0, elo_before: 1514, elo_after: 1528 },
      { user_id: 'u-jaycee', display_name: 'Jaycee', team: 2, sinks: 1, self_sinks: 1, elo_before: 1632, elo_after: 1618 },
      { user_id: 'u-charlie', display_name: 'Charlie', team: 2, sinks: 0, self_sinks: 0, elo_before: 1578, elo_after: 1564 },
    ],
  },
  {
    id: 'game-100',
    played_at: '2026-12-23T22:30:00Z',
    created_at: '2026-12-23T22:30:00Z',
    updated_at: '2026-12-23T22:30:00Z',
    ranked: true,
    team1_score: 5,
    team2_score: 4,
    tournament_id: null,
    players: [
      { user_id: 'u-jaycee', display_name: 'Jaycee', team: 1, sinks: 3, self_sinks: 0, elo_before: 1619, elo_after: 1632 },
      { user_id: 'u-charlie', display_name: 'Charlie', team: 1, sinks: 0, self_sinks: 1, elo_before: 1565, elo_after: 1578 },
      { user_id: 'u-jason', display_name: 'Jason', team: 2, sinks: 1, self_sinks: 0, elo_before: 1641, elo_after: 1628 },
      { user_id: 'u-dev', display_name: 'Dev', team: 2, sinks: 1, self_sinks: 0, elo_before: 1503, elo_after: 1490 },
    ],
  },
];

const TOURNAMENTS = [
  {
    id: 'tourney-winter',
    name: 'Winter Rooftop Classic',
    starts_at: '2026-12-28T19:00:00Z',
    location: 'Brooklyn Loft',
    status: 'upcoming',
    team_count: 8,
    game_count: 1,
    games: [RECENT_GAMES[0]],
    standings: [
      { team_id: 't1', name: 'Jason & Bea', wins: 3, losses: 0, point_diff: 7 },
      { team_id: 't2', name: 'Jaycee & Charlie', wins: 2, losses: 1, point_diff: 3 },
    ],
  },
  {
    id: 'tourney-fall',
    name: 'Autumn Open',
    starts_at: '2026-10-12T18:00:00Z',
    location: 'Prospect Park',
    status: 'completed',
    team_count: 10,
    game_count: 14,
  },
];

const LIVE_EVENTS = [
  { id: 'ev-1', kind: 'observation', outcome: 'point', thrower_id: 'u-jason', sequence: 1 },
  { id: 'ev-2', kind: 'observation', outcome: 'caught', thrower_id: 'u-jaycee', catcher_id: 'u-bea', sequence: 2 },
  { id: 'ev-3', kind: 'observation', outcome: 'sink', thrower_id: 'u-bea', sequence: 3 },
  { id: 'ev-4', kind: 'observation', outcome: 'point', thrower_id: 'u-charlie', sequence: 4 },
];

const LIVE_GAME_BASE = {
  id: 'match-1',
  team_order: ['blue', 'clay'],
  created_at: NOW,
  ranked: true,
  rules_snapshot: { target_score: 5, win_by: 1 },
  teams: { blue: ['u-jason', 'u-bea'], clay: ['u-jaycee', 'u-charlie'] },
  score: [3, 2],
  status: 'active',
  version: 9,
  detail_coverage: 'complete',
  projection: {
    score: [3, 2],
    status: 'active',
    coverage: 'complete',
    stats: { point: 3, sink: 2, self_sink: 0, invalid: 0 },
    player_stats: {
      'u-jason': { outcomes: { point: 2, sink: 0, self_sink: 0, miss: 1, caught: 1 }, table_catches: 1, fifa_goals: 0, fifa_kicks: 0, fifa_catches: 0, fifa_saves: 0 },
      'u-bea': { outcomes: { point: 0, sink: 1, self_sink: 0, miss: 1, caught: 0 }, table_catches: 2, fifa_goals: 0, fifa_kicks: 0, fifa_catches: 1, fifa_saves: 0 },
      'u-jaycee': { outcomes: { point: 1, sink: 0, self_sink: 0, miss: 1, caught: 1 }, table_catches: 1, fifa_goals: 1, fifa_kicks: 1, fifa_catches: 0, fifa_saves: 0 },
      'u-charlie': { outcomes: { point: 1, sink: 0, self_sink: 0, miss: 2, caught: 0 }, table_catches: 0, fifa_goals: 0, fifa_kicks: 0, fifa_catches: 0, fifa_saves: 1 },
    },
  },
  player_names: {
    'u-jason': 'Jason',
    'u-bea': 'Bea',
    'u-jaycee': 'Jaycee',
    'u-charlie': 'Charlie',
  },
  player_avatars: {},
  referees: [{ user_id: 'u-jason', left_at: null }],
  events: LIVE_EVENTS,
  ui_hints: {
    active_events: LIVE_EVENTS,
    latest_active_event_id: 'ev-4',
    suggested_thrower_id: 'u-jason',
    retossed_event_ids: [],
    score_by_event_id: {
      'ev-1': [2, 1],
      'ev-2': [2, 1],
      'ev-3': [3, 1],
      'ev-4': [3, 2],
    },
  },
};

// --- Fixtures (API Contract + Auth) ---

export const dicePlayerFixture = defineFixture('dice.player', {
  label: 'Signed-in Player',
  now: FIXTURE_CLOCK,
  auth: {
    user: { id: 'u-jason', email: 'jason@cozycommons.dev' },
    token: 'canvas-mock-token',
    profile: PROFILES[0],
    isAdmin: true,
    features: { dice_live_referee: { opted_in: true, effective: true } },
  },
  handlers: [
    http.get('*/dice/me', () => json(PROFILES[0])),
    http.get('*/dice/games', () => json(RECENT_GAMES)),
    http.get('*/dice/games/:id', ({ params }) => json(RECENT_GAMES.find((g) => g.id === params.id) || RECENT_GAMES[0])),
    http.get('*/dice/games/:id/comments', () => json([
      { id: 'c1', author_id: 'u-jaycee', display_name: 'Jaycee', body: 'That last sink off the rim was wild.', created_at: NOW },
    ])),
    http.get('*/dice/leaderboard/elo', () => json(PROFILES)),
http.get('*/dice/leaderboard/sinks', () => json([...PROFILES].sort((a, b) => b.sinks - a.sinks))),
    http.get('*/dice/leaderboard/self-sinks', () => json([...PROFILES].sort((a, b) => b.self_sinks - a.self_sinks))),
    http.get('*/dice/profiles/search', () => json(PROFILES)),
    http.get('*/dice/profiles/:id', ({ params }) => json(PROFILES.find((p) => p.user_id === params.id) || PROFILES[0])),
    http.get('*/dice/profiles/:id/games', () => json(RECENT_GAMES)),
    http.get('*/dice/profiles/:id/rating-progress', ({ params }) => {
      const player = PROFILES.find(({ user_id }) => user_id === params.id);
      if (!player) return json({ detail: 'Profile not found' }, { status: 404 });
      const history = RECENT_GAMES.slice().reverse().flatMap((game) => {
        const entry = game.players.find(({ user_id }) => user_id === player.user_id);
        return entry ? [{
          game_id: game.id,
          played_at: game.played_at,
          rating_before: entry.elo_before,
          rating_after: entry.elo_after,
          delta: entry.elo_after - entry.elo_before,
        }] : [];
      });
      return json({
        rating_system_version: RATING_VERSION,
        rank_scope: 'current_visible_established_field',
        current_rating: player.elo_rating,
        current_rank: player.is_provisional ? null : PROFILES.indexOf(player) + 1,
        field_size: PROFILES.filter(({ is_provisional }) => !is_provisional).length,
        is_provisional: player.is_provisional,
        placement_games_remaining: player.placement_games_remaining,
        personal_best: Math.max(player.elo_rating, ...history.map(({ rating_after }) => rating_after)),
        last_delta: history.at(-1)?.delta ?? null,
        history,
      });
    }),
    http.get('*/dice/profiles/:id/best-partner', ({ params }) => json(
      JASON_BEA_DUO.members.some(({ user_id }) => user_id === params.id) ? JASON_BEA_DUO : null,
    )),
    http.get('*/dice/stats/duos', () => json({
      ranked: [
        { duo_id: 'duo-1', players: [PROFILES[0], PROFILES[3]], wins: 9, losses: 2, win_rate: 0.82, games: 11 },
        { duo_id: 'duo-2', players: [PROFILES[1], PROFILES[2]], wins: 7, losses: 4, win_rate: 0.64, games: 11 },
      ],
      to_watch: [],
    })),
    http.get('*/dice/photos', () => json([])),
    http.get('*/dice/tournaments', () => json(TOURNAMENTS)),
    http.get('*/dice/tournaments/:id', ({ params }) => json(TOURNAMENTS.find((t) => t.id === params.id) || TOURNAMENTS[0])),
    http.get('*/dice/live/games', () => json([LIVE_GAME_BASE])),
    http.get('*/dice/live/games/:id', () => json(LIVE_GAME_BASE)),
    http.get('*/dice/live/games/:id/prediction', () => json({
      status: 'available',
      match_version: 9,
      team1_win_probability: 0.68,
      team2_win_probability: 0.32,
    })),
    http.get('*/dice/live/games/:id/pulse', () => json({
      match_version: 9,
      points: [
        { match_version: 0, score: [0, 0], team1_win_probability: 0.5, team2_win_probability: 0.5 },
        { match_version: 9, score: [3, 2], team1_win_probability: 0.68, team2_win_probability: 0.32 },
      ],
    })),
  ],
});

export const diceAnonymousFixture = extendFixture(dicePlayerFixture, 'dice.anonymous', {
  label: 'Signed-out Visitor',
  auth: { user: null, token: null, profile: null, isAdmin: false },
});

export const diceLiveTiedFixture = extendFixture(dicePlayerFixture, 'dice.live-tied', {
  label: 'Live Game — Tied 4–4',
  handlers: [
    http.get('*/dice/live/games/:id', () => json({
      ...LIVE_GAME_BASE,
      score: [4, 4],
      version: 14,
      projection: { ...LIVE_GAME_BASE.projection, score: [4, 4] },
    })),
    http.get('*/dice/live/games/:id/prediction', () => json({
      status: 'available',
      match_version: 14,
      team1_win_probability: 0.51,
      team2_win_probability: 0.49,
    })),
    http.get('*/dice/live/games/:id/pulse', () => json({
      match_version: 14,
      points: [
        { match_version: 0, score: [0, 0], team1_win_probability: 0.5, team2_win_probability: 0.5 },
        { match_version: 14, score: [4, 4], team1_win_probability: 0.51, team2_win_probability: 0.49 },
      ],
    })),
  ],
});

export const diceLiveCompletedFixture = extendFixture(dicePlayerFixture, 'dice.live-completed', {
  label: 'Live Game — Final',
  handlers: [
    http.get('*/dice/live/games/:id', () => json({
      ...LIVE_GAME_BASE,
      status: 'completed',
      score: [5, 4],
      version: 16,
      projection: {
        ...LIVE_GAME_BASE.projection,
        status: 'completed',
        score: [5, 4],
        player_stats: {
          'u-jason': { outcomes: { point: 3, sink: 1, self_sink: 0, fifa: 0 }, table_catches: 1, fifa_goals: 0, fifa_kicks: 0, fifa_catches: 0, fifa_saves: 0 },
          'u-bea': { outcomes: { point: 2, sink: 0, self_sink: 0, fifa: 0 }, table_catches: 2, fifa_goals: 0, fifa_kicks: 0, fifa_catches: 1, fifa_saves: 0 },
          'u-jaycee': { outcomes: { point: 2, sink: 1, self_sink: 1, fifa: 0 }, table_catches: 1, fifa_goals: 1, fifa_kicks: 1, fifa_catches: 0, fifa_saves: 0 },
          'u-charlie': { outcomes: { point: 2, sink: 0, self_sink: 0, fifa: 0 }, table_catches: 0, fifa_goals: 0, fifa_kicks: 0, fifa_catches: 0, fifa_saves: 1 },
        },
      },
    })),
    http.get('*/dice/live/games/:id/pulse', () => json({
      match_version: 16,
      points: [
        { match_version: 0, score: [0, 0], team1_win_probability: 0.5, team2_win_probability: 0.5 },
        { match_version: 16, score: [5, 4], team1_win_probability: 1, team2_win_probability: 0 },
      ],
    })),
  ],
});

// --- Screens (with same-URL state variants + a planned screen) ---

export const HomeScreen = defineScreen('dice.home', {
  title: 'Dice Home',
  route: '/dice',
  states: {
    signedIn: { fixture: dicePlayerFixture },
    anonymous: { fixture: diceAnonymousFixture },
  },
});

export const EloLeaderboardScreen = defineScreen('dice.elo', {
  title: 'ELO Leaderboard',
  route: '/dice/leaderboard/elo',
  states: {
    default: { fixture: dicePlayerFixture },
  },
});

export const PlayerProfileScreen = defineScreen('dice.profile', {
  title: 'Player Profile',
  route: '/dice/profile/u-jason',
  states: {
    default: { fixture: dicePlayerFixture },
  },
});

export const GameDetailScreen = defineScreen('dice.game-detail', {
  title: 'Match Detail',
  route: '/dice/game/game-101',
  states: {
    default: { fixture: dicePlayerFixture },
  },
});

export const LiveLobbyScreen = defineScreen('dice.live-lobby', {
  title: 'Live Lobby',
  route: '/dice/live',
  states: {
    activeGames: { fixture: dicePlayerFixture },
  },
});

export const LiveGameScreen = defineScreen('dice.live-game', {
  title: 'Live Game',
  route: '/dice/live/match-1',
  heightMode: 'viewport',
  states: {
    inProgress: { fixture: dicePlayerFixture },
    statsDrawer: {
      fixture: dicePlayerFixture,
      // Same URL as inProgress — triggers the Stats toggle automatically!
      play: (doc) => {
        const btn = Array.from(doc.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Stats');
        if (!btn) return false;
        btn.click();
        return true;
      },
    },
    tiedGamePoint: { fixture: diceLiveTiedFixture },
    completed: { fixture: diceLiveCompletedFixture },
  },
});

export const LogMatchScreen = defineScreen('dice.log-match', {
  title: 'Log Match',
  route: '/dice/log',
  states: {
    empty: { fixture: dicePlayerFixture },
  },
});

export const TournamentsScreen = defineScreen('dice.tournaments', {
  title: 'Tournaments',
  route: '/dice/tournaments',
  states: {
    default: { fixture: dicePlayerFixture },
  },
});

export const SeasonRecapPlanned = defineScreen('dice.season-recap', {
  title: 'Season Recap',
  route: '/dice/recap/2026',
  status: 'planned',
  spec: 'End-of-season Wrapped card: biggest ELO climb, best duo chemistry, most sinks, and shareable summary.',
});

// --- Curated Flows ---

export const DiscoveryFlow = defineFlow('dice.discovery', {
  title: 'Discovery & Standings',
  description: 'Signed-in vs anonymous home, standings, profile, and match breakdown.',
  steps: [
    {
      id: 'home-signed-in',
      screen: HomeScreen,
      state: 'signedIn',
      transitions: [
        { label: 'Signed-out view', to: 'home-anon', kind: 'branch' },
        { label: 'ELO board', to: 'elo' },
      ],
    },
    { id: 'home-anon', screen: HomeScreen, state: 'anonymous' },
    { id: 'elo', screen: EloLeaderboardScreen, state: 'default', next: 'profile', nextLabel: 'Select player' },
    { id: 'profile', screen: PlayerProfileScreen, state: 'default', next: 'game-detail', nextLabel: 'Open match' },
    { id: 'game-detail', screen: GameDetailScreen, state: 'default' },
  ],
});

export const LiveRefereeFlow = defineFlow('dice.live', {
  title: 'Live Referee Scoring',
  description: 'Same-URL state transitions from live lobby through game point and final box score.',
  steps: [
    { id: 'lobby', screen: LiveLobbyScreen, state: 'activeGames', next: 'live-active', nextLabel: 'Open match' },
    {
      id: 'live-active',
      screen: LiveGameScreen,
      state: 'inProgress',
      transitions: [
        { label: 'Toggle Stats (play)', to: 'live-stats', kind: 'branch' },
        { label: '4–4 tie', to: 'live-tied' },
      ],
    },
    { id: 'live-stats', screen: LiveGameScreen, state: 'statsDrawer' },
    { id: 'live-tied', screen: LiveGameScreen, state: 'tiedGamePoint', next: 'live-done', nextLabel: 'Final point' },
    { id: 'live-done', screen: LiveGameScreen, state: 'completed' },
  ],
});

export const MatchAndEventsFlow = defineFlow('dice.events', {
  title: 'Log Match & Tournaments',
  description: 'Manual match logging, tournament directory, and a planned screen spec.',
  steps: [
    { id: 'log', screen: LogMatchScreen, state: 'empty', next: 'tournaments' },
    { id: 'tournaments', screen: TournamentsScreen, state: 'default', next: 'recap', nextLabel: 'Planned' },
    { id: 'recap', screen: SeasonRecapPlanned, state: 'default' },
  ],
});

export const DiceCanvasProject = defineProject('dice', {
  title: 'Dice',
  description: 'Live scoring, ELO ratings, tournaments, and match history.',
  flows: [DiscoveryFlow, LiveRefereeFlow, MatchAndEventsFlow],
});
