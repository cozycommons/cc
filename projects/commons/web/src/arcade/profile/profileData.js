import {gameLink} from '../games';
import {TITLES as TETRIS_MODES, clock, result as tetrisResult} from '../RunHistory';

export const BANNERS = [
  {id: 'starfall', label: 'Starfall Night'},
  {id: 'crimson-ops', label: 'Crimson Ops'},
  {id: 'covenant-cyan', label: 'Covenant Ring'},
  {id: 'galactic-gold', label: 'Galactic Gold'},
  {id: 'tactical-moss', label: 'Cozy Moss'},
  {id: 'pixel-violet', label: 'Arcade Violet'},
];

export const SHOWCASE_OPTIONS = [
  {id: '', label: 'Auto (most played)'},
  {id: 'bo1', label: 'Black Ops Multiplayer'},
  {id: 'bo1-zm', label: 'Black Ops Zombies'},
  {id: 'mw2', label: 'Modern Warfare 3'},
  {id: 'halo-ce', label: 'Halo: Combat Evolved'},
  {id: 'openbf', label: 'Star Wars: Battlefront'},
  {id: 'rstris', label: 'Tetris Friends'},
];

export const GAME_META = {
  bo1: {id: 'bo1', short: 'BO1 MP', label: 'Black Ops Multiplayer', accent: 'crimson'},
  'bo1-zm': {id: 'bo1-zm', short: 'Zombies', label: 'Black Ops Zombies', accent: 'ember'},
  mw2: {id: 'mw2', short: 'MW3', label: 'Modern Warfare 3', accent: 'moss'},
  'halo-ce': {id: 'halo-ce', short: 'Halo CE', label: 'Halo: Combat Evolved', accent: 'cyan'},
  openbf: {id: 'openbf', short: 'Battlefront', label: 'Star Wars: Battlefront', accent: 'gold'},
  rstris: {id: 'rstris', short: 'Tetris', label: 'Tetris Friends', accent: 'violet'},
};

export const HALO_MISSION_ORDER = [
  {id: 'a10', short: 'Pillar of Autumn', label: 'The Pillar of Autumn'},
  {id: 'a30', short: 'Halo', label: 'Halo'},
  {id: 'a50', short: 'Truth & Rec', label: 'The Truth and Reconciliation'},
  {id: 'b30', short: 'Silent Cartographer', label: 'The Silent Cartographer'},
  {id: 'b40', short: 'Control Room', label: 'Assault on the Control Room'},
  {id: 'c10', short: '343 Guilty Spark', label: '343 Guilty Spark'},
  {id: 'c20', short: 'The Library', label: 'The Library'},
  {id: 'c40', short: 'Two Betrayals', label: 'Two Betrayals'},
  {id: 'd20', short: 'Keyes', label: 'Keyes'},
  {id: 'd40', short: 'The Maw', label: 'The Maw'},
];

const HALO_MISSION_IDS = new Set(HALO_MISSION_ORDER.map(mission => mission.id));
const OUTCOMES = {won: 'Won', lost: 'Lost', draw: 'Draw'};
const count = (value, one) => `${value.toLocaleString('en-US')} ${one}${value === 1 ? '' : 's'}`;

export function formatPlaytime(seconds) {
  const total = Number(seconds);
  if (!Number.isFinite(total) || total < 60) return null;
  const totalMinutes = Math.floor(total / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  return `${minutes}m`;
}

export function formatKD(kills, deaths) {
  if (kills == null || deaths == null) return null;
  const k = Number(kills);
  const d = Number(deaths);
  if (!Number.isFinite(k) || !Number.isFinite(d) || (k === 0 && d === 0)) return null;
  if (d === 0) return k.toFixed(2);
  return (k / d).toFixed(2);
}

export function formatWinRate(won, lost, drawn = 0) {
  const w = Number(won) || 0;
  const l = Number(lost) || 0;
  const d = Number(drawn) || 0;
  const total = w + l + d;
  if (total <= 0) return null;
  return `${Math.round((w / total) * 100)}%`;
}

function extractHaloMissions(game, recent = []) {
  const done = new Set();
  const list = game.campaign_missions || game.halo_missions || [];
  for (const item of list) {
    const id = typeof item === 'string' ? item : item?.map || item?.id;
    if (id && HALO_MISSION_IDS.has(id)) done.add(id);
  }
  const mapBests = game.map_bests || game.best_by_map || [];
  for (const entry of mapBests) {
    const id = entry?.map;
    if (id && HALO_MISSION_IDS.has(id)) done.add(id);
  }
  for (const match of recent) {
    if (match?.game === 'halo-ce' && match?.map && HALO_MISSION_IDS.has(match.map)) {
      done.add(match.map);
    }
  }
  return HALO_MISSION_ORDER.filter(mission => done.has(mission.id)).map(mission => mission.id);
}

function buildHeadline(id, {bests, kd, winRate, rank, kills, bestScore, haloMissions, standings}) {
  if (id === 'bo1-zm') {
    if (bests?.round != null) return {label: 'Best round', value: `Round ${bests.round}`};
    if (kills != null) return {label: 'Kills', value: `${kills.toLocaleString('en-US')} kills`};
    return null;
  }
  if (id === 'bo1' || id === 'mw2') {
    if (kd) return {label: 'K/D', value: `${kd} K/D`};
    if (winRate) return {label: 'Win rate', value: `${winRate} WR`};
    if (rank?.prestige > 0) return {label: 'Prestige', value: `Prestige ${rank.prestige}`};
    return null;
  }
  if (id === 'halo-ce') {
    if (winRate) return {label: 'Win rate', value: `${winRate} WR`};
    if (kd) return {label: 'K/D', value: `${kd} K/D`};
    if (bestScore != null) return {label: 'Best score', value: bestScore.toLocaleString('en-US')};
    if (haloMissions?.length > 0) return {label: 'Campaign', value: `${haloMissions.length} of 10`};
    return null;
  }
  if (id === 'openbf') {
    if (winRate) return {label: 'Win rate', value: `${winRate} WR`};
    if (bestScore != null) return {label: 'Best score', value: bestScore.toLocaleString('en-US')};
    if (kd) return {label: 'K/D', value: `${kd} K/D`};
    return null;
  }
  if (id === 'rstris') {
    if (standings?.sprint?.best_time_ms != null) return {label: 'Sprint', value: clock(standings.sprint.best_time_ms)};
    if (standings?.battle?.rank != null) return {label: 'Battle', value: `Rank ${standings.battle.rank}`};
    if (standings?.marathon?.best_score != null) {
      return {label: 'Marathon', value: standings.marathon.best_score.toLocaleString('en-US')};
    }
    return null;
  }
  return null;
}

function buildStandardCard(game, saved, recent) {
  const combatRecord = game.combat_record || null;
  const fallbackRank = game.rank ? null : saved;
  const rank = game.rank || combatRecord?.rank || fallbackRank || null;
  const won = game.won || 0;
  const lost = game.lost || 0;
  const drawn = game.drawn || 0;
  const decided = won + lost + drawn > 0;
  const bests = game.bests || {};
  const kills = fallbackRank?.kills ?? combatRecord?.kills ?? game.kills ?? null;
  const deaths = fallbackRank?.deaths ?? combatRecord?.deaths ?? game.deaths ?? null;
  const mapBests = game.map_bests || game.best_by_map || [];
  const modes = game.modes || [];
  const haloMissions = game.id === 'halo-ce' ? extractHaloMissions(game, recent) : [];
  const kd = formatKD(kills, deaths);
  const wltWins = decided ? won : (combatRecord?.wins ?? 0);
  const wltLosses = decided ? lost : (combatRecord?.losses ?? 0);
  const wltTies = decided ? drawn : (combatRecord?.ties ?? 0);
  const winRate = formatWinRate(wltWins, wltLosses, wltTies);
  const seconds = game.seconds || combatRecord?.seconds || 0;
  const playtime = formatPlaytime(seconds);
  const played = Boolean(
    game.matches > 0 || rank || combatRecord || mapBests.length > 0 || haloMissions.length > 0,
  );
  const stats = [
    ['Matches', game.matches || null],
    ['Won', decided ? won : null],
    ['Lost', decided ? lost : null],
    ['Best round', bests.round],
    ['Kills', kills],
    ['Deaths', deaths],
    ['Most kills', game.best_kills],
    ['Best score', game.best_score],
  ]
    .filter(([, value]) => value != null)
    .map(([label, value]) => [label, value.toLocaleString('en-US')]);

  return {
    id: game.id,
    art: game.id === 'bo1-zm' ? 'bo1-zm' : game.game,
    name: game.name,
    to: gameLink(game.game),
    rank,
    played,
    matches: game.matches || 0,
    won: wltWins,
    lost: wltLosses,
    drawn: wltTies,
    kills,
    deaths,
    seconds,
    bests,
    stats,
    kd,
    winRate,
    playtime,
    modes,
    mapBests,
    combatRecord,
    tetrisRanks: null,
    tetrisRivals: [],
    tetrisTotals: null,
    standings: null,
    haloMissions,
    lastPlayedAt: game.last_played_at || null,
    headline: buildHeadline(game.id, {
      bests,
      kd,
      winRate,
      rank,
      kills,
      bestScore: game.best_score,
      haloMissions,
    }),
  };
}

function buildTetrisCard(tetris) {
  const standings = tetris?.standings || {};
  const runs = tetris?.runs || [];
  const {sprint, marathon, battle} = standings;
  const tetrisRanks = tetris?.ranks || tetris?.placements || {};
  const tetrisRivals = tetris?.rivals || [];
  const tetrisTotals = tetris?.totals || null;
  const stats = [
    ['Sprint', sprint?.best_time_ms != null ? clock(sprint.best_time_ms) : null],
    ['Marathon', marathon?.best_score != null ? marathon.best_score.toLocaleString('en-US') : null],
    ['Battle rank', battle?.rank != null ? String(battle.rank) : null],
  ].filter(([, value]) => value != null);

  const played = Boolean(
    runs.length > 0 || Object.keys(standings).length > 0 || tetrisRivals.length > 0 || (tetrisTotals?.runs ?? 0) > 0,
  );
  const newestRunAt = runs.reduce((best, run) => (run.started_at > best ? run.started_at : best), 0);
  const lastPlayedAt = newestRunAt > 0 ? new Date(newestRunAt * 1000).toISOString() : null;
  const totalRuns = tetrisTotals?.runs ?? runs.length;
  const totalSeconds = tetrisTotals?.seconds ?? 0;

  return {
    id: 'rstris',
    art: 'rstris',
    name: 'Tetris Friends',
    to: gameLink('sprint'),
    rank: null,
    played,
    matches: totalRuns,
    won: tetrisTotals?.wins ?? 0,
    lost: tetrisTotals?.losses ?? 0,
    drawn: tetrisTotals?.draws ?? 0,
    kills: null,
    deaths: null,
    seconds: totalSeconds,
    bests: {},
    stats,
    kd: null,
    winRate: formatWinRate(tetrisTotals?.wins, tetrisTotals?.losses, tetrisTotals?.draws),
    playtime: formatPlaytime(totalSeconds),
    modes: [],
    mapBests: [],
    combatRecord: null,
    tetrisRanks,
    tetrisRivals,
    tetrisTotals,
    standings,
    haloMissions: [],
    lastPlayedAt,
    headline: buildHeadline('rstris', {standings}),
  };
}

export function buildGameCards(player, clientRanks = {}) {
  const games = player?.games || [];
  const recent = player?.recent || [];
  const ranks = clientRanks || {};
  return [
    ...games.map(game => buildStandardCard(game, ranks[game.id] || null, recent)),
    buildTetrisCard(player?.tetris),
  ];
}

export function pickSpotlight(playedCards, showcaseId) {
  if (!playedCards?.length) return null;
  if (showcaseId) {
    const pinned = playedCards.find(card => card.id === showcaseId);
    if (pinned) return pinned;
  }
  const scoreOf = card => {
    const activity = (card.matches || 0) * 10;
    const rankScore = card.rank ? (card.rank.prestige || 0) * 50 + (card.rank.level || 0) * 3 : 0;
    const timeScore = card.seconds ? Math.min(200, Math.floor(card.seconds / 120)) : 0;
    return activity + rankScore + timeScore;
  };
  return playedCards.reduce((best, card) => {
    const bestScore = scoreOf(best);
    const cardScore = scoreOf(card);
    if (cardScore !== bestScore) return cardScore > bestScore ? card : best;
    const bestAt = best.lastPlayedAt ? Date.parse(best.lastPlayedAt) : 0;
    const cardAt = card.lastPlayedAt ? Date.parse(card.lastPlayedAt) : 0;
    return cardAt > bestAt ? card : best;
  }, playedCards[0]);
}

function formatMatchLine(match) {
  const round = match.extras?.round;
  const headshots = match.extras?.headshots;
  const revives = match.extras?.revives;
  const streak = match.extras?.streak;
  return {
    id: match.id,
    at: Date.parse(match.ended_at) / 1000,
    result: match.result || null,
    outcome: OUTCOMES[match.result] || (round ? `Round ${round}` : 'Played'),
    name: match.name,
    where: `${match.map_label}, ${match.mode_label}`,
    facts: [
      match.kills != null && count(match.kills, 'kill'),
      match.deaths != null && count(match.deaths, 'death'),
      match.kills == null && match.score != null && count(match.score, 'point'),
      headshots > 0 && count(headshots, 'headshot'),
      revives > 0 && count(revives, 'revive'),
      streak > 0 && `${streak} streak`,
    ].filter(Boolean),
    gameId: match.game,
    titleId: match.title || match.game,
    isBest: Boolean(match.is_best),
  };
}

function formatTetrisLine(run) {
  const {value, detail} = tetrisResult(run);
  const battleResult = run.metrics?.won
    ? 'won'
    : run.game === 'battle' && run.metrics?.tied
      ? 'draw'
      : run.game === 'battle' && run.metrics?.won === false
        ? 'lost'
        : null;
  return {
    id: run.id,
    at: run.started_at,
    result: battleResult,
    outcome: value,
    name: 'Tetris Friends',
    where: TETRIS_MODES[run.game] || run.game,
    facts: [detail].filter(Boolean),
    gameId: 'rstris',
    titleId: 'rstris',
    isBest: Boolean(run.is_best),
  };
}

export function buildMatchLines(player) {
  const matches = (player?.recent || []).map(formatMatchLine);
  const runs = (player?.tetris?.runs || []).map(formatTetrisLine);
  return [...matches, ...runs].sort((a, b) => b.at - a.at);
}

export function buildFormPips(lines, limit = 12) {
  if (!lines?.length) return [];
  return lines.slice(0, limit).map(line => {
    let label = 'P';
    let tone = 'neutral';
    if (line.result === 'won') {
      label = 'W';
      tone = 'won';
    } else if (line.result === 'lost') {
      label = 'L';
      tone = 'lost';
    } else if (line.result === 'draw') {
      label = 'D';
      tone = 'draw';
    } else {
      const roundMatch = /^Round\s+(\d+)/i.exec(line.outcome || '');
      if (roundMatch) {
        label = `R${roundMatch[1]}`;
      } else if (line.titleId === 'rstris') {
        label = line.where === 'Sprint' ? 'S' : line.where === 'Marathon' ? 'M' : 'B';
      }
    }
    return {
      id: line.id,
      label,
      tone,
      title: `${line.outcome}, ${line.name} (${line.where})`,
    };
  });
}

export function computeCareer(player, playedCards = [], clientRanks = {}) {
  const server = player?.career || null;
  const totalGames = server?.games_total ?? server?.total_games ?? ((player?.games?.length || 0) + 1);
  const gamesPlayed = server?.games_played ?? playedCards.length;

  let combinedLevel = 0;
  let totalMatches = 0;
  let totalSeconds = 0;
  let totalKills = 0;
  let totalDeaths = 0;
  let hasKills = false;
  let hasDeaths = false;

  for (const card of playedCards) {
    const rank = card.rank || clientRanks?.[card.id] || null;
    if (rank) {
      combinedLevel += (rank.level || 0) + (rank.prestige || 0) * 50;
    }
    totalMatches += card.matches || 0;
    totalSeconds += card.seconds || 0;
    if (card.kills != null) {
      totalKills += card.kills;
      hasKills = true;
    }
    if (card.deaths != null) {
      totalDeaths += card.deaths;
      hasDeaths = true;
    }
  }

  const handheldSeconds = player?.handhelds?.total_seconds
    ?? (player?.handhelds?.total_play_ms != null ? Math.floor(player.handhelds.total_play_ms / 1000) : null)
    ?? (player?.handhelds?.games || []).reduce((sum, game) => (
      sum + (game.play_seconds ?? (game.play_ms ? Math.floor(game.play_ms / 1000) : 0))
    ), 0);

  const matches = server?.total_matches ?? server?.matches ?? totalMatches;
  const seconds = (server?.total_seconds ?? server?.seconds ?? totalSeconds) + handheldSeconds;
  const kills = server?.total_kills ?? server?.kills ?? (hasKills ? totalKills : null);
  const deaths = server?.total_deaths ?? server?.deaths ?? (hasDeaths ? totalDeaths : null);
  const arcadeLevel = server?.arcade_level ?? server?.level ?? combinedLevel;

  return {
    arcadeLevel,
    matches,
    gamesPlayed,
    totalGames,
    seconds,
    playtime: formatPlaytime(seconds),
    kills,
    deaths,
    kd: formatKD(kills, deaths),
  };
}
