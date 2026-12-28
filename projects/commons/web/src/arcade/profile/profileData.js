import {gameLink} from '../gameLinks.js';
import {MISSIONS as OPENBF_MISSIONS, nextMission, storyProgress} from '../openbfStory.js';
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
const OPENBF_MISSION_BY_ID = Object.fromEntries(OPENBF_MISSIONS.map(mission => [mission.id, mission]));
const OUTCOMES = {won: 'Won', lost: 'Lost', draw: 'Draw'};
const count = (value, one) => `${value.toLocaleString('en-US')} ${one}${value === 1 ? '' : 's'}`;

export function cleanRomTitle(raw) {
  return String(raw || 'Handheld game')
    .replace(/\.(gba|gbc|gb|nds|sav|srm|zip)$/i, '')
    .replace(/\s*\((?:USA|Europe|Japan|World|En(?:,[A-Za-z]+)*|Rev\s*\w+|v[\d.]+)\)/gi, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Handheld game';
}

export function shortPlatformLabel(raw) {
  const lower = String(raw || 'GBA').trim().toLowerCase();
  if (lower.includes('advance') || lower === 'gba') return 'GBA';
  if (lower.includes('color') || lower === 'gbc') return 'GBC';
  if (lower.includes('ds') || lower === 'nds') return 'DS';
  if (lower === 'game boy' || lower === 'gb') return 'GB';
  return String(raw || 'GBA').trim().slice(0, 6).toUpperCase();
}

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

export function formatDuration(seconds) {
  const total = Number(seconds);
  if (!Number.isFinite(total) || total <= 0) return null;
  if (total < 60) return `${Math.round(total)}s`;
  return formatPlaytime(total);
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
  if (Array.isArray(game.campaign_missions)) {
    const done = new Set();
    for (const item of game.campaign_missions) {
      const id = typeof item === 'string' ? item : item?.map || item?.id;
      if (id && HALO_MISSION_IDS.has(id)) done.add(id);
    }
    return HALO_MISSION_ORDER.filter(mission => done.has(mission.id)).map(mission => mission.id);
  }
  const done = new Set();
  const list = game.halo_missions || [];
  for (const item of list) {
    const id = typeof item === 'string' ? item : item?.map || item?.id;
    if (id && HALO_MISSION_IDS.has(id)) done.add(id);
  }
  const mapBests = game.map_bests || game.best_by_map || [];
  for (const entry of mapBests) {
    const id = entry?.map;
    if (id && entry?.mode === 'campaign' && entry?.result !== 'lost' && HALO_MISSION_IDS.has(id)) done.add(id);
  }
  for (const match of recent) {
    if (match?.game === 'halo-ce' && match?.mode === 'campaign' && match?.result !== 'lost'
        && match?.map && HALO_MISSION_IDS.has(match.map)) {
      done.add(match.map);
    }
  }
  return HALO_MISSION_ORDER.filter(mission => done.has(mission.id)).map(mission => mission.id);
}

function extractOpenbfStory(game, recent = []) {
  const server = game.campaign;
  if (server && Array.isArray(server.completed)) {
    const completed = server.completed.filter(id => OPENBF_MISSION_BY_ID[id]);
    const played = Array.isArray(server.played) ? server.played.filter(id => OPENBF_MISSION_BY_ID[id]) : completed;
    const next = server.next_id ? OPENBF_MISSION_BY_ID[server.next_id] || null : null;
    return {
      completed,
      played,
      completedCount: server.completed_count ?? completed.length,
      total: server.total ?? OPENBF_MISSIONS.length,
      next,
    };
  }
  const mapBests = game.map_bests || game.best_by_map || [];
  const progress = storyProgress({
    recent: recent.filter(match => match?.game === 'openbf'),
    best_by_map: mapBests,
  });
  const completed = OPENBF_MISSIONS.filter(m => progress.done.has(m.id)).map(m => m.id);
  const played = OPENBF_MISSIONS.filter(m => progress.played.has(m.id)).map(m => m.id);
  return {
    completed,
    played,
    completedCount: completed.length,
    total: OPENBF_MISSIONS.length,
    next: nextMission(progress),
  };
}

function buildHeadline(id, {bests, kd, winRate, rank, kills, bestScore, haloMissions, openbfStory, standings}) {
  if (id === 'bo1-zm') {
    if (bests?.round != null) return {label: 'Best round', value: `Round ${bests.round}`, shortValue: String(bests.round)};
    if (kills != null) return {label: 'Kills', value: `${kills.toLocaleString('en-US')} kills`, shortValue: kills.toLocaleString('en-US')};
    return null;
  }
  if (id === 'bo1' || id === 'mw2') {
    if (kd) return {label: 'K/D', value: `${kd} K/D`, shortValue: kd};
    if (winRate) return {label: 'Win rate', value: `${winRate} WR`, shortValue: winRate};
    if (rank?.prestige > 0) return {label: 'Prestige', value: `Prestige ${rank.prestige}`, shortValue: String(rank.prestige)};
    return null;
  }
  if (id === 'halo-ce') {
    if (winRate) return {label: 'Win rate', value: `${winRate} WR`, shortValue: winRate};
    if (kd) return {label: 'K/D', value: `${kd} K/D`, shortValue: kd};
    if (bestScore != null) return {label: 'Best score', value: bestScore.toLocaleString('en-US'), shortValue: bestScore.toLocaleString('en-US')};
    if (haloMissions?.length > 0) return {label: 'Campaign', value: `${haloMissions.length}/10`, shortValue: `${haloMissions.length} of 10`};
    return null;
  }
  if (id === 'openbf') {
    if (openbfStory?.completedCount > 0) {
      return {label: '501st Story', value: `Story ${openbfStory.completedCount}/${openbfStory.total}`, shortValue: `${openbfStory.completedCount} of ${openbfStory.total}`};
    }
    if (winRate) return {label: 'Win rate', value: `${winRate} WR`, shortValue: winRate};
    if (bestScore != null) return {label: 'Best score', value: bestScore.toLocaleString('en-US'), shortValue: bestScore.toLocaleString('en-US')};
    if (kd) return {label: 'K/D', value: `${kd} K/D`, shortValue: kd};
    return null;
  }
  if (id === 'rstris') {
    if (standings?.sprint?.best_time_ms != null) {
      const formatted = clock(standings.sprint.best_time_ms);
      return {label: 'Sprint', value: formatted, shortValue: formatted};
    }
    if (standings?.battle?.rank != null) {
      return {label: 'Battle rank', value: `Rank ${standings.battle.rank}`, shortValue: String(standings.battle.rank)};
    }
    if (standings?.marathon?.best_score != null) {
      const formatted = standings.marathon.best_score.toLocaleString('en-US');
      return {label: 'Marathon', value: formatted, shortValue: formatted};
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
  const crWins = combatRecord?.wins || 0;
  const crLosses = combatRecord?.losses || 0;
  const crTies = combatRecord?.ties || 0;
  const crMatches = crWins + crLosses + crTies;
  const useCrWlt = crMatches > won + lost + drawn;
  const bests = game.bests || {};
  const gameKills = game.kills ?? null;
  const crKills = combatRecord?.kills ?? null;
  const kills = fallbackRank?.kills ?? (
    gameKills != null && crKills != null
      ? Math.max(gameKills, crKills)
      : (gameKills ?? crKills)
  );
  const gameDeaths = game.deaths ?? null;
  const crDeaths = combatRecord?.deaths ?? null;
  const deaths = fallbackRank?.deaths ?? (
    gameDeaths != null && crDeaths != null
      ? Math.max(gameDeaths, crDeaths)
      : (gameDeaths ?? crDeaths)
  );
  const mapBests = game.map_bests || game.best_by_map || [];
  const modes = game.modes || [];
  const haloMissions = game.id === 'halo-ce' ? extractHaloMissions(game, recent) : [];
  const openbfStory = game.id === 'openbf' ? extractOpenbfStory(game, recent) : null;
  const kd = formatKD(kills, deaths);
  const wltWins = useCrWlt ? crWins : (decided ? won : crWins);
  const wltLosses = useCrWlt ? crLosses : (decided ? lost : crLosses);
  const wltTies = useCrWlt ? crTies : (decided ? drawn : crTies);
  const hasWlt = wltWins + wltLosses + wltTies > 0;
  const totalMatches = Math.max(game.matches || 0, crMatches);
  const winRate = formatWinRate(wltWins, wltLosses, wltTies);
  const seconds = game.seconds || combatRecord?.seconds || 0;
  const playtime = formatPlaytime(seconds);
  const played = Boolean(
    totalMatches > 0
    || rank
    || combatRecord
    || mapBests.length > 0
    || haloMissions.length > 0
    || (openbfStory && (openbfStory.completedCount > 0 || openbfStory.played.length > 0)),
  );
  const stats = [
    ['Matches', totalMatches || null],
    ['Won', hasWlt ? wltWins : null],
    ['Lost', hasWlt ? wltLosses : null],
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
    hiddenWhenUnplayed: game.id === 'mw2',
    matches: totalMatches,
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
    openbfStory,
    lastPlayedAt: game.last_played_at || null,
    headline: buildHeadline(game.id, {
      bests,
      kd,
      winRate,
      rank,
      kills,
      bestScore: game.best_score,
      haloMissions,
      openbfStory,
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
    openbfStory: null,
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
  const endedMs = Date.parse(match.ended_at);
  const startedMs = match.started_at ? Date.parse(match.started_at) : NaN;
  const at = Number.isFinite(endedMs) ? endedMs / 1000 : 0;
  const durationSec = Number.isFinite(startedMs) && Number.isFinite(endedMs) && endedMs > startedMs
    ? Math.round((endedMs - startedMs) / 1000)
    : null;
  return {
    id: match.id,
    at,
    iso: Number.isFinite(endedMs) ? new Date(endedMs).toISOString() : '',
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
    sortScore: (round || 0) * 10_000 + (match.score || 0) + (match.kills || 0) * 10,
    detail: {
      duration: formatDuration(durationSec),
      kd: formatKD(match.kills, match.deaths),
      score: match.score,
      mapLabel: match.map_label,
      modeLabel: match.mode_label,
      extras: match.extras || {},
      playTo: gameLink(match.game),
    },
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
  const at = Number(run.started_at) || 0;
  return {
    id: run.id,
    at,
    iso: at > 0 ? new Date(at * 1000).toISOString() : '',
    result: battleResult,
    outcome: value,
    name: 'Tetris Friends',
    where: TETRIS_MODES[run.game] || run.game,
    facts: [detail].filter(Boolean),
    gameId: 'rstris',
    titleId: 'rstris',
    isBest: Boolean(run.is_best),
    sortScore: (run.metrics?.score || 0) + (run.metrics?.won ? 50_000 : 0) + (run.metrics?.elapsed_ms ? Math.max(0, 120_000 - run.metrics.elapsed_ms) : 0),
    detail: {
      duration: run.metrics?.elapsed_ms ? clock(run.metrics.elapsed_ms) : null,
      kd: null,
      score: run.metrics?.score ?? null,
      mapLabel: TETRIS_MODES[run.game] || run.game,
      modeLabel: 'Tetris Friends',
      extras: run.metrics || {},
      playTo: gameLink(run.game || 'sprint'),
    },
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

function activityLevel(n) {
  if (!n || n <= 0) return 0;
  if (n === 1) return 1;
  if (n <= 3) return 2;
  if (n <= 6) return 3;
  return 4;
}

export function buildActivityRhythm(player, lines = [], now = Date.now()) {
  if (player?.is_me === false) return null;
  const server = player?.activity;
  if (server && Array.isArray(server.days) && server.days.length > 0) {
    return {
      windowDays: server.window_days ?? server.days.length,
      totalSessions: server.total_sessions ?? 0,
      activeDays: server.active_days ?? 0,
      currentStreak: server.current_streak_days ?? 0,
      longestStreak: server.longest_streak_days ?? 0,
      days: server.days.map(entry => ({
        date: entry.date,
        count: entry.count || 0,
        topGame: entry.top_game || null,
        level: activityLevel(entry.count),
      })),
    };
  }
  if (!lines?.length) return null;
  const windowDays = 28;
  const counts = new Map();
  const topGames = new Map();
  for (const line of lines) {
    if (!line.at) continue;
    const key = new Date(line.at * 1000).toISOString().slice(0, 10);
    counts.set(key, (counts.get(key) || 0) + 1);
    if (!topGames.has(key)) topGames.set(key, line.titleId || line.gameId);
  }
  const todayUtc = new Date(now);
  todayUtc.setUTCHours(0, 0, 0, 0);
  const days = [];
  let totalSessions = 0;
  let activeDays = 0;
  for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
    const dayDate = new Date(todayUtc.getTime() - offset * 86_400_000);
    const key = dayDate.toISOString().slice(0, 10);
    const n = counts.get(key) || 0;
    totalSessions += n;
    if (n > 0) activeDays += 1;
    days.push({date: key, count: n, topGame: topGames.get(key) || null, level: activityLevel(n)});
  }
  let currentStreak = 0;
  const startIdx = days[days.length - 1]?.count > 0 ? days.length - 1 : days.length - 2;
  for (let idx = startIdx; idx >= 0; idx -= 1) {
    if (days[idx].count > 0) currentStreak += 1;
    else break;
  }
  return {windowDays, totalSessions, activeDays, currentStreak, longestStreak: currentStreak, days};
}

export function resolveMedalProgress(player) {
  if (Array.isArray(player?.medal_progress) && player.medal_progress.length > 0) {
    const items = player.medal_progress;
    const earnedCount = items.filter(m => m.earned).length;
    return {
      items,
      earnedCount,
      totalCount: items.length,
      byTier: {
        gold: items.filter(m => m.earned && m.tier === 'gold').length,
        silver: items.filter(m => m.earned && m.tier === 'silver').length,
        bronze: items.filter(m => m.earned && m.tier === 'bronze').length,
      },
    };
  }
  const earned = Array.isArray(player?.medals) ? player.medals : [];
  if (earned.length === 0) return {items: [], earnedCount: 0, totalCount: 0, byTier: {gold: 0, silver: 0, bronze: 0}};
  const items = earned.map(m => ({
    id: m.id,
    label: m.label || m.title || 'Medal',
    game: m.game || 'arcade',
    earned: true,
    tier: m.tier || 'bronze',
    next_tier: null,
    current: 1,
    target: 1,
    unit: null,
    progress: 1,
    detail: m.detail || m.description || '',
    criteria: m.detail || '',
  }));
  return {
    items,
    earnedCount: items.length,
    totalCount: items.length,
    byTier: {
      gold: items.filter(m => m.tier === 'gold').length,
      silver: items.filter(m => m.tier === 'silver').length,
      bronze: items.filter(m => m.tier === 'bronze').length,
    },
  };
}

export function computeCareer(player, playedCards = [], clientRanks = {}) {
  const server = player?.career || null;
  const mw2Played = playedCards.some(card => card.id === 'mw2');
  const visibleGamesCount = (player?.games || []).filter(g => g.id !== 'mw2' || mw2Played).length + 1;
  const totalGames = server?.games_total ?? server?.total_games ?? visibleGamesCount;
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
