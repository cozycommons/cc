import { heapOf, memory } from './guest.mjs';

// Addresses in Black Ops 1 multiplayer, title update 11 (default_mp.xex).
const CLIENT_GAME = 0x82964ea0;
const CLIENT = { current: 40, newest: 44 };
const SNAPSHOT = { count: 9980, seats: 124672, scores: { 1: 128660, 2: 128656 } };
const SEAT = { size: 216, team: 4, name: 64, score: 176, kills: 180, assists: 184, deaths: 188, extra: 204 };
const MAX_SEATS = 18;
const TEAMS = [1, 2];
const DEATHS = 2;
const NOT_PICKED = 3;
const SERVER = { at: 0x829bd450, id: 4564, offsets: 4596, text: 15612, menus: 2042, menuCount: 32 };
const TEAM_MENU = 'team_marinesopfor';
const KEEP_TEAMS = { setting: 0x829f6bc8, name: 'party_autoteams', value: 24 };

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
};

export const modeName = (gametype) => MODES[gametype]?.label || '';

const MAPS = {
  mp_nuked: 'Nuketown', mp_firingrange: 'Firing Range', mp_mountain: 'Summit', mp_cosmodrome: 'Launch', mp_array: 'Array',
  mp_cracked: 'Cracked', mp_crisis: 'Crisis', mp_duga: 'Grid', mp_hanoi: 'Hanoi', mp_havoc: 'Jungle',
  mp_radiation: 'Radiation', mp_russianbase: 'WMD', mp_villa: 'Villa', mp_cairo: 'Havana',
};

export const mapName = (map) => MAPS[map] || '';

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

// The game's own reply to its "Choose a team" menu, or nothing when this player is not being asked. The server ignores
// a reply that carries the number of an earlier start.
export function autoAssign(game, heap = heapOf) {
  const from = memory(game, heap);
  if (!from || readBoard(game, heap)?.seats.find((seat) => seat.me)?.team !== NOT_PICKED) return '';
  const name = (index) => from.text(SERVER.at + SERVER.text + from.whole(SERVER.at + SERVER.offsets + 4 * (SERVER.menus + index)), 32);
  const menu = Array.from({ length: SERVER.menuCount }, (_, index) => index).find((index) => name(index) === TEAM_MENU);
  return menu === undefined ? '' : `cmd mr ${from.whole(SERVER.at + SERVER.id)} ${menu} autoassign`;
}

// With this on, the game gives the host the side it remembers, even when a friend already took it. The game quits when
// the setting is changed by command.
export function keepTeams(game, on, heap = heapOf) {
  const from = memory(game, heap);
  const setting = from?.pointer(KEEP_TEAMS.setting);
  if (setting && from.text(from.pointer(setting), 32) === KEEP_TEAMS.name) from.write(setting + KEEP_TEAMS.value, on ? 0x1000000 : 0);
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
  if (!TEAMS.includes(mine.team)) {
    const sorted = [...seats].sort(byScore);
    return { columns, news: `You finished ${place(sorted.indexOf(mine) + 1)} of ${seats.length}`, teams: [{ name: 'Free-for-All', ours: true, players: sorted.map(row) }] };
  }
  const sides = [mine.team, ...TEAMS.filter((team) => team !== mine.team)];
  const totals = sides.map((team) => scores[team].toLocaleString('en-US'));
  return {
    columns, news: totals.join(' to '),
    teams: sides.map((team, i) => ({ name: i ? 'Enemy team' : 'Your team', note: totals[i], ours: !i, players: seats.filter((seat) => seat.team === team).sort(byScore).map(row) }))
      .filter(({ players }) => players.length),
  };
}
