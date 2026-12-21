const SESSION_GAP_MS = 6 * 3_600_000;
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const MIN_WINDOW_GAMES = 5;
const MIN_UPSET_GAP = 25;
const MIN_MEETINGS = 3;
const MAX_SHARED_LEAD = 3;
const FORM_LENGTH = 5;

const playedMs = (game) => Date.parse(game.played_at || game.created_at);
const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const newestFirst = (games) => [...games].sort((a, b) => playedMs(b) - playedMs(a));
const netWins = (player) => player.wins - player.losses;

export function winningTeam(game) {
  if (game.team1_score === game.team2_score) return null;
  return game.team1_score > game.team2_score ? 1 : 2;
}

export function teamOf(game, team) {
  return (game.players || []).filter((player) => player.team === team);
}

export function sinksBy(game, player) {
  const recorded = game.recorded_stats?.players?.[player.user_id]?.outcomes;
  return {
    sinks: player.sinks || recorded?.sink || 0,
    selfSinks: player.self_sinks || recorded?.self_sink || 0,
  };
}

function hasRatings(player) {
  return player.elo_before != null && player.elo_after != null;
}

export function tallyPlayers(games) {
  const players = new Map();
  for (const game of newestFirst(games).reverse()) {
    const winner = winningTeam(game);
    if (winner === null) continue;
    for (const player of game.players || []) {
      const tally = players.get(player.user_id) || {
        user_id: player.user_id, results: {}, wins: 0, losses: 0, eloChange: 0, ratings: [], sinks: 0, selfSinks: 0,
      };
      const won = player.team === winner;
      tally.display_name = player.display_name;
      tally.avatar_url = player.avatar_url;
      tally.results[game.id] = won;
      tally[won ? 'wins' : 'losses'] += 1;
      const { sinks, selfSinks } = sinksBy(game, player);
      tally.sinks += sinks;
      tally.selfSinks += selfSinks;
      if (hasRatings(player)) {
        if (tally.ratings.length === 0) tally.ratings.push(player.elo_before);
        tally.ratings.push(player.elo_after);
        tally.eloChange += player.elo_after - player.elo_before;
      }
      players.set(player.user_id, tally);
    }
  }
  return [...players.values()];
}

function sessionLeaders(players) {
  const [best, runnerUp] = players;
  if (!best || netWins(best) <= 0) return [];
  const sameRecord = players.filter((player) => player.wins === best.wins && player.losses === best.losses);
  if (sameRecord.length <= 2) return sameRecord;
  const standsOut = best.eloChange > runnerUp.eloChange || best.sinks > runnerUp.sinks;
  return standsOut ? [best] : [];
}

export function latestSession(games) {
  const sessionGames = [];
  for (const game of newestFirst(games)) {
    if (winningTeam(game) === null) continue;
    const next = sessionGames.at(-1);
    if (next && playedMs(next) - playedMs(game) > SESSION_GAP_MS) break;
    sessionGames.push(game);
  }
  if (sessionGames.length === 0) return null;
  const players = tallyPlayers(sessionGames).sort((a, b) => (
    netWins(b) - netWins(a) || b.wins - a.wins || b.eloChange - a.eloChange || b.sinks - a.sinks
  ));
  const margin = (game) => Math.abs(game.team1_score - game.team2_score);
  return {
    startedAt: sessionGames.at(-1).played_at || sessionGames.at(-1).created_at,
    games: [...sessionGames].reverse(),
    players,
    leaders: sessionGames.length > 1 ? sessionLeaders(players) : [],
    closestGame: sessionGames.reduce((closest, game) => (margin(game) < margin(closest) ? game : closest)),
  };
}

export function statsWindow(games, fetchLimit, now = Date.now()) {
  const recent = games.filter((game) => now - playedMs(game) <= WINDOW_DAYS * DAY_MS);
  const isCutShort = recent.length === games.length && games.length >= fetchLimit;
  if (recent.length >= MIN_WINDOW_GAMES && !isCutShort) return { label: `Last ${WINDOW_DAYS} days`, games: recent };
  return { label: games.length === 1 ? 'Last game' : `Last ${games.length} games`, games };
}

function leadersBy(players, field) {
  const value = Math.max(0, ...players.map((player) => player[field]));
  const leaders = value > 0 ? players.filter((player) => player[field] === value) : [];
  return leaders.length > 0 && leaders.length <= MAX_SHARED_LEAD ? { players: leaders, value } : null;
}

function activeStreak(streaks, games) {
  const gameIds = new Set(games.map((game) => game.id));
  const current = (streaks || []).filter((streak) => gameIds.has(streak.game_ids?.at(-1)));
  return leadersBy(current, 'current_streak');
}

function biggestClimb(players) {
  return leadersBy(players.filter((player) => player.ratings.length > 2), 'eloChange');
}

export function upsetGap(game) {
  const winner = winningTeam(game);
  if (winner === null || !(game.players || []).every(hasRatings)) return 0;
  const [winners, losers] = [teamOf(game, winner), teamOf(game, 3 - winner)];
  if (winners.length === 0 || losers.length === 0) return 0;
  const rating = (team) => average(team.map((player) => player.elo_before));
  const gap = Math.round(rating(losers) - rating(winners));
  return gap >= MIN_UPSET_GAP ? gap : 0;
}

function biggestUpset(games) {
  const upsets = games.map((game) => ({ game, gap: upsetGap(game) })).filter(({ gap }) => gap > 0);
  return upsets.sort((a, b) => b.gap - a.gap)[0] || null;
}

function closestMatchup(games, viewerId) {
  const matchups = new Map();
  for (const game of games) {
    const winner = winningTeam(game);
    if (winner === null) continue;
    for (const one of teamOf(game, 1)) {
      for (const two of teamOf(game, 2)) {
        const [left, right] = two.user_id === viewerId || (one.user_id !== viewerId && two.user_id < one.user_id)
          ? [two, one]
          : [one, two];
        const key = `${left.user_id}:${right.user_id}`;
        const matchup = matchups.get(key) || { left, right, leftWins: 0, rightWins: 0 };
        matchup[left.team === winner ? 'leftWins' : 'rightWins'] += 1;
        matchups.set(key, matchup);
      }
    }
  }
  const meetings = ({ leftWins, rightWins }) => leftWins + rightWins;
  const difference = ({ leftWins, rightWins }) => Math.abs(leftWins - rightWins);
  const mostPlayed = (candidates) => candidates
    .filter((matchup) => meetings(matchup) >= MIN_MEETINGS)
    .sort((a, b) => meetings(b) - meetings(a) || difference(a) - difference(b))[0];
  const all = [...matchups.values()];
  return mostPlayed(all.filter((matchup) => matchup.left.user_id === viewerId)) || mostPlayed(all) || null;
}

export function storylines(games, streaks, viewerId) {
  const players = tallyPlayers(games);
  return {
    streak: activeStreak(streaks, games),
    climb: biggestClimb(players),
    sinks: leadersBy(players, 'sinks'),
    selfSinks: leadersBy(players, 'selfSinks'),
    upset: biggestUpset(games),
    matchup: closestMatchup(games, viewerId),
  };
}

export function recentForm(games, playerId) {
  return newestFirst(games)
    .filter((game) => game.ranked && winningTeam(game) !== null)
    .flatMap((game) => (game.players || [])
      .filter((player) => player.user_id === playerId)
      .map((player) => ({ gameId: game.id, won: player.team === winningTeam(game) })))
    .slice(0, FORM_LENGTH)
    .reverse();
}

export function rankingsPreview(rows, viewerId) {
  const viewerIndex = rows.findIndex((row) => row.user_id === viewerId);
  const shown = viewerIndex > 3 ? [...rows.slice(0, 3), ...rows.slice(viewerIndex - 1, viewerIndex + 1)] : rows.slice(0, 5);
  if (viewerIndex < 0 || rows.length < 2) return { rows: shown, gap: null };
  const viewer = rows[viewerIndex];
  const neighbor = rows[viewerIndex === 0 ? 1 : viewerIndex - 1];
  return {
    rows: shown,
    gap: { neighbor, elo: Math.abs(Math.round(neighbor.elo_rating) - Math.round(viewer.elo_rating)), isAhead: viewerIndex === 0 },
  };
}
