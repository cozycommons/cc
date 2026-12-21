import { describe, expect, it } from 'vitest';
import { latestSession, rankingsPreview, recentForm, statsWindow, storylines, upsetGap } from './homeStats.js';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const hoursAgo = (hours) => new Date(NOW - hours * 3_600_000).toISOString();

function match(id, hours, blue, clay, score, { sinks = {}, selfSinks = {}, ratings = {}, ranked = true } = {}) {
  const seat = (team) => (name) => ({
    user_id: name,
    display_name: name,
    team,
    sinks: sinks[name] || 0,
    self_sinks: selfSinks[name] || 0,
    elo_before: ratings[name]?.[0] ?? null,
    elo_after: ratings[name]?.[1] ?? null,
  });
  return {
    id, ranked, played_at: hoursAgo(hours), team1_score: score[0], team2_score: score[1],
    players: [...blue.map(seat(1)), ...clay.map(seat(2))],
  };
}

describe('latestSession', () => {
  it('covers only the last run of games, oldest first, with each record', () => {
    const session = latestSession([
      match('old', 40, ['Ana', 'Ben'], ['Cal', 'Dee'], [5, 0]),
      match('first', 16, ['Ana', 'Ben'], ['Cal', 'Dee'], [5, 3]),
      match('last', 15, ['Ana', 'Cal'], ['Ben', 'Dee'], [5, 4]),
    ]);
    expect(session.games.map((game) => game.id)).toEqual(['first', 'last']);
    expect(session.leaders.map((player) => player.user_id)).toEqual(['Ana']);
    expect(session.players.find((player) => player.user_id === 'Cal').results).toEqual({ first: false, last: true });
  });

  it('names nobody when the night was split, and points to the closest game', () => {
    const session = latestSession([
      match('rout', 2, ['Ana', 'Ben'], ['Cal', 'Dee'], [5, 0]),
      match('close', 1, ['Ana', 'Ben'], ['Cal', 'Dee'], [4, 5]),
    ]);
    expect(session.leaders).toEqual([]);
    expect(session.closestGame.id).toBe('close');
  });

  it('has nothing to show without a finished match', () => {
    expect(latestSession([])).toBeNull();
    expect(latestSession([match('tied', 1, ['Ana'], ['Ben'], [2, 2])])).toBeNull();
  });
});

describe('statsWindow', () => {
  const games = (count, hours) => Array.from({ length: count }, (_, index) => match(`${hours}-${index}`, hours, ['Ana'], ['Ben'], [5, 1]));

  it('uses the last 30 days when there are enough games', () => {
    expect(statsWindow([...games(5, 10), ...games(3, 2000)], 100, NOW)).toMatchObject({ label: 'Last 30 days', games: { length: 5 } });
  });

  it('counts games instead when the month was quiet or not fully loaded', () => {
    expect(statsWindow([...games(2, 10), ...games(3, 2000)], 100, NOW).label).toBe('Last 5 games');
    expect(statsWindow(games(8, 10), 8, NOW).label).toBe('Last 8 games');
  });
});

describe('storylines', () => {
  const games = [
    match('g1', 5, ['Ana', 'Ben'], ['Cal', 'Dee'], [5, 3], { sinks: { Ana: 2, Cal: 2 }, ratings: { Ana: [1500, 1510], Ben: [1500, 1510], Cal: [1600, 1590], Dee: [1600, 1590] } }),
    match('g2', 4, ['Ana', 'Cal'], ['Ben', 'Dee'], [5, 1], { selfSinks: { Dee: 1 }, ratings: { Ana: [1510, 1522], Ben: [1510, 1498], Cal: [1590, 1602], Dee: [1590, 1578] } }),
    match('g3', 3, ['Ana', 'Dee'], ['Ben', 'Cal'], [2, 5], { ratings: { Ana: [1522, 1515], Ben: [1498, 1505], Cal: [1602, 1609], Dee: [1578, 1571] } }),
  ];

  it('finds the climb, shared sink lead, self-sinks and upset', () => {
    const stories = storylines(games, [], 'nobody');
    expect(stories.climb).toMatchObject({ value: 15, players: [{ user_id: 'Ana', ratings: [1500, 1510, 1522, 1515] }] });
    expect(stories.sinks).toMatchObject({ value: 2, players: [{ user_id: 'Ana' }, { user_id: 'Cal' }] });
    expect(stories.selfSinks).toMatchObject({ value: 1, players: [{ user_id: 'Dee' }] });
    expect(stories.upset).toMatchObject({ game: { id: 'g1' }, gap: 100 });
  });

  it('counts sinks from the throw record of a live game', () => {
    const live = {
      ...match('live', 1, ['Ana'], ['Ben'], [5, 1]),
      recorded_stats: { players: { Ana: { outcomes: { sink: 3, self_sink: 0 } }, Ben: { outcomes: { sink: 0, self_sink: 1 } } } },
    };
    const stories = storylines([live], [], 'nobody');
    expect(stories.sinks).toMatchObject({ value: 3, players: [{ user_id: 'Ana' }] });
    expect(stories.selfSinks).toMatchObject({ value: 1, players: [{ user_id: 'Ben' }] });
  });

  it('ignores streaks that ended before these games', () => {
    const streak = (id, length, lastGame) => ({ user_id: id, display_name: id, current_streak: length, game_ids: ['x', lastGame] });
    const stories = storylines(games, [streak('Zed', 9, 'ancient'), streak('Cal', 2, 'g3')], 'nobody');
    expect(stories.streak).toMatchObject({ value: 2, players: [{ user_id: 'Cal' }] });
  });

  it('puts the viewer on the left of their own most-played matchup', () => {
    const rematches = ['a', 'b', 'c'].map((id, index) => match(id, index + 1, ['Ana'], ['Ben'], [index ? 5 : 1, index ? 1 : 5]));
    expect(storylines(rematches, [], 'Ben').matchup).toMatchObject({ left: { user_id: 'Ben' }, leftWins: 1, rightWins: 2 });
    expect(storylines(rematches.slice(1), [], 'Ben').matchup).toBeNull();
  });

  it('reports no stories without games', () => {
    expect(Object.values(storylines([], undefined, 'anon')).every((story) => story === null)).toBe(true);
  });
});

it('does not call a match an upset when ratings are missing', () => {
  expect(upsetGap(match('g', 1, ['Ana'], ['Ben'], [5, 1], { ratings: { Ana: [1400, 1420] } }))).toBe(0);
});

it('reads form from ranked games only, oldest first', () => {
  const games = [
    match('new', 1, ['Ana'], ['Ben'], [5, 1]),
    match('casual', 2, ['Ana'], ['Ben'], [5, 1], { ranked: false }),
    match('old', 3, ['Ana'], ['Ben'], [1, 5]),
  ];
  expect(recentForm(games, 'Ana').map(({ won }) => won)).toEqual([false, true]);
});

describe('rankingsPreview', () => {
  const rows = [1700, 1650, 1600, 1550, 1500, 1450, 1400].map((elo, index) => ({ user_id: `p${index + 1}`, elo_rating: elo }));
  const ids = (viewer) => rankingsPreview(rows, viewer).rows.map((row) => row.user_id);

  it('shows the top five, or the top three plus the viewer and who is next', () => {
    expect(ids('nobody')).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(ids('p4')).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(ids('p5')).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(ids('p7')).toEqual(['p1', 'p2', 'p3', 'p6', 'p7']);
  });

  it('measures the gap to the player above, or below for the leader', () => {
    expect(rankingsPreview(rows, 'p7').gap).toMatchObject({ neighbor: { user_id: 'p6' }, elo: 50, isAhead: false });
    expect(rankingsPreview(rows, 'p1').gap).toMatchObject({ neighbor: { user_id: 'p2' }, elo: 50, isAhead: true });
  });
});
