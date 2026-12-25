import { heapOf, memory } from './guest.mjs';
import { FREE_FOR_ALL } from './progress.mjs';

// Addresses in Black Ops 1 multiplayer, title update 11 (default_mp.xex).
const CLIENT_GAME = 0x82964ea0;
const CLIENT = { heardAt: 36, current: 40, newest: 44 };
const SNAPSHOT = { count: 9980, seats: 124672, scores: { 1: 128660, 2: 128656 } };
const SEAT = { size: 216, team: 4, name: 64, score: 176, kills: 180, assists: 184, deaths: 188, extra: 204 };
const MAX_SEATS = 18;
const TEAMS = [1, 2];
const DEATHS = 2;

// The two last columns of the game's own scoreboard, which each mode chooses.
const MODES = {
  tdm: { label: 'Team Deathmatch', extra: ['Ratio', 'Assists'] },
  dm: { label: 'Free-for-All', extra: ['Ratio', 'Headshots'] },
  dom: { label: 'Domination', extra: ['Captures', 'Defends'] },
  koth: { label: 'Headquarters', extra: ['Captures', 'Defends'] },
  ctf: { label: 'Capture the Flag', extra: ['Captures', 'Returns'] },
  sd: { label: 'Search & Destroy', extra: ['Plants', 'Defuses'] },
  sab: { label: 'Sabotage', extra: ['Plants', 'Defuses'] },
  dem: { label: 'Demolition', extra: ['Plants', 'Defuses'] },
  gun: { label: 'Gun Game', extra: ['Ratio', 'Assists'] },
  oic: { label: 'One in the Chamber', extra: ['Ratio', 'Assists'] },
  shrp: { label: 'Sharpshooter', extra: ['Ratio', 'Assists'] },
  hlnd: { label: 'Sticks and Stones', extra: ['Ratio', 'Assists'] },
};

export const modeName = (gametype) => MODES[gametype]?.label || '';

const MAPS = {
  mp_nuked: 'Nuketown', mp_firingrange: 'Firing Range', mp_mountain: 'Summit', mp_cosmodrome: 'Launch', mp_array: 'Array',
  mp_cracked: 'Cracked', mp_crisis: 'Crisis', mp_duga: 'Grid', mp_hanoi: 'Hanoi', mp_havoc: 'Jungle',
  mp_radiation: 'Radiation', mp_russianbase: 'WMD', mp_villa: 'Villa', mp_cairo: 'Havana',
};

export const mapName = (map) => MAPS[map] || '';

// The host's clock in the newest update from it. It stands still once the host is gone. 0 outside a match.
export function lastUpdate(game, heap = heapOf) {
  const from = memory(game, heap);
  const client = from?.pointer(CLIENT_GAME);
  return client ? from.whole(client + CLIENT.heardAt) : 0;
}

// Everyone in the match and both team scores as the scoreboard has them, or null outside a match.
export function readBoard(game, heap = heapOf) {
  const from = memory(game, heap);
  const client = from?.pointer(CLIENT_GAME);
  const snapshot = client && (from.pointer(client + CLIENT.newest) || from.pointer(client + CLIENT.current));
  if (!snapshot) return null;
  const me = from.whole(client);
  const seats = Array.from({ length: Math.max(0, Math.min(MAX_SEATS, from.whole(snapshot + SNAPSHOT.count))) }, (_, index) => {
    const seat = snapshot + SNAPSHOT.seats + SEAT.size * index;
    const id = from.whole(seat);
    return {
      me: id === me, name: from.text(seat + SEAT.name, 32), team: from.whole(seat + SEAT.team),
      score: from.whole(seat + SEAT.score), kills: from.whole(seat + SEAT.kills), assists: from.whole(seat + SEAT.assists), deaths: from.whole(seat + SEAT.deaths),
      extra: [from.whole(seat + SEAT.extra), from.whole(seat + SEAT.extra + 4)],
    };
  }).filter(({ name }) => name);
  if (!seats.some((seat) => seat.me)) return null;
  return { seats, scores: Object.fromEntries(TEAMS.map((team) => [team, from.whole(snapshot + SNAPSHOT.scores[team])])) };
}

const ratio = ({ kills, deaths }) => (kills / Math.max(1, deaths)).toFixed(2);
const place = (n) => `${n}${{ 1: 'st', 2: 'nd', 3: 'rd' }[n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] || 'th'}`;
const byScore = (a, b) => b.score - a.score || b.kills - a.kills || a.deaths - b.deaths;

// The same players the way the shared results panel lists them, the player's own team first.
export function scoreboard({ seats, scores }, gametype) {
  const extra = MODES[gametype]?.extra || ['Assists'];
  const cells = (seat) => {
    const last = { Ratio: ratio(seat), Assists: seat.assists };
    return [seat.score, seat.kills, seat.deaths, ...extra.map((column, i) => last[column] ?? seat.extra[i])];
  };
  const all = seats.map(cells);
  const best = (value, i) => {
    const column = all.map((row) => Number(row[i]));
    return i !== DEATHS && Number(value) === Math.max(...column) && Number(value) > Math.min(...column);
  };
  const row = (seat) => ({
    name: seat.name, me: seat.me,
    cells: cells(seat).map((value, i) => ({ value: typeof value === 'number' ? value.toLocaleString('en-US') : value, best: best(value, i) })),
  });
  const columns = ['Player', 'Score', 'Kills', 'Deaths', ...extra];
  const mine = seats.find((seat) => seat.me);
  const onTeam = TEAMS.includes(mine.team);
  if (FREE_FOR_ALL.has(gametype) || (!onTeam && !MODES[gametype])) {
    const sorted = [...seats].sort(byScore);
    return { columns, news: `You finished ${place(sorted.indexOf(mine) + 1)} of ${seats.length}`, teams: [{ name: modeName(gametype) || 'Free-for-All', ours: true, players: sorted.map(row) }] };
  }
  const sides = onTeam ? [mine.team, ...TEAMS.filter((team) => team !== mine.team)] : TEAMS;
  const names = onTeam ? ['Your team', 'Enemy team'] : ['Team 1', 'Team 2'];
  const totals = sides.map((team) => scores[team].toLocaleString('en-US'));
  return {
    columns, news: totals.join(' to '),
    teams: sides.map((team, i) => ({ name: names[i], note: totals[i], ours: onTeam && !i, players: seats.filter((seat) => seat.team === team).sort(byScore).map(row) }))
      .filter(({ players }) => players.length),
  };
}
