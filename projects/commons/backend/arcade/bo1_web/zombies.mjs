// Addresses in Black Ops 1 title update 11 (default.xex). Host and guests hold the same snapshot of the game.
const CLIENT_STATE = 0x83632df0;
const CLIENT_GAME = 0x836dbaac;
const MAP_NAME = 0x835a7464;
const PAUSED = 0x831544d8;
const STRING_OFFSETS = 0x8361b844;
const STRINGS = 0x8361e978;
const MATERIAL_NAMES = 2572;
const HUD_TEXTS = 487;
const DVAR_VALUE = 24;
const SNAPSHOT = { flags: 0, newest: 52, current: 48, time: 8, moveType: 16, watching: 316, seats: 6692, hud: 2968, seat: 0x43e38 };
const SEAT = { size: 208, name: 80, points: 164, kills: 168, downs: 192, revives: 196, headshots: 200 };
const HUD = { size: 120, count: 31, value: 60, text: 96, type: 110, align: 113, material: 114 };
const HUD_TEXT = 1;
const HUD_VALUE = 2;
const HUD_SHADER = 4;
const ROUND_CORNER = new Set([0x8a, 0x9a]);
const RESTARTS = 4;
const ACTIVE = 10;
const INTERMISSION = 5;
const MAX_SEATS = 4;
const STATS = ['points', 'kills', 'headshots', 'downs', 'revives'];
const DEAD_OPS = 'zombietron';
// Dead Ops Arcade draws no round while it runs, and neither does the first part of Moon.
const NO_ROUND = new Set([DEAD_OPS, 'zombie_moon']);

const heapOf = () => globalThis.HEAPU8;

function memory(game, heap) {
  const bytes = heap();
  if (!bytes || !game._rex_bo1_guest_ptr) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (address, size) => {
    const place = address ? Number(game._rex_bo1_guest_ptr(address >>> 0)) : 0;
    return place > 0 && place + size <= bytes.byteLength ? place : 0;
  };
  const read = (size, get) => (address) => {
    const place = at(address, size);
    return place ? get(place) : 0;
  };
  return {
    byte: read(1, (place) => bytes[place]),
    short: read(2, (place) => view.getInt16(place)),
    whole: read(4, (place) => view.getInt32(place)),
    pointer: read(4, (place) => view.getUint32(place)),
    float: read(4, (place) => view.getFloat32(place)),
    write(address, value) {
      const place = at(address, 4);
      if (place) view.setInt32(place, value);
    },
    text(address, size) {
      const place = at(address, size);
      if (!place) return '';
      const end = bytes.subarray(place, place + size).indexOf(0);
      return String.fromCharCode(...bytes.subarray(place, place + (end < 0 ? size : end)));
    },
  };
}

// The round is drawn as chalk marks up to round 10 and as a number after that. Game over replaces both with text.
function readHud(from, snapshot) {
  const named = (index) => (index > 0 ? from.text(STRINGS + from.pointer(STRING_OFFSETS + 4 * index), 64) : '');
  const marks = [];
  let round = 0;
  let over = false;
  for (let slot = 0; slot < HUD.count; slot += 1) {
    const element = snapshot + SNAPSHOT.hud + HUD.size * slot;
    const type = from.byte(element + HUD.type);
    if (!type) break;
    if (type === HUD_TEXT) {
      const text = named(HUD_TEXTS + from.short(element + HUD.text));
      if (!/^ZOMBIE(TRON)?_(GAME_?OVER|SURVIVED_ROUND)/.test(text)) continue;
      over = true;
      if (text === 'ZOMBIE_SURVIVED_ROUND') round = 1;
      else round = Number(/^ZOMBIE(?:TRON)?_SURVIVED_ROUNDS\D+(\d+)/.exec(text)?.[1]) || round;
    } else if (!over && ROUND_CORNER.has(from.byte(element + HUD.align))) {
      if (type === HUD_VALUE) round = Math.trunc(from.float(element + HUD.value));
      const mark = type === HUD_SHADER && /^hud_chalk_([1-5])$/.exec(named(MATERIAL_NAMES + from.byte(element + HUD.material)));
      if (mark) marks.push(Number(mark[1]));
    }
  }
  // Both marks start as a one before round 1, so two marks only add up once the first is a full five.
  if (!round && marks.length) round = marks.length > 1 && marks.includes(5) ? marks[0] + marks[1] : Math.max(...marks);
  return { round, over };
}

export function readZombies(game, heap = heapOf) {
  const from = memory(game, heap);
  if (!from || from.whole(CLIENT_STATE) !== ACTIVE) return null;
  const map = from.text(from.pointer(from.pointer(MAP_NAME) + DVAR_VALUE), 64);
  const client = from.pointer(CLIENT_GAME);
  const snapshot = client && (from.pointer(client + SNAPSHOT.newest) || from.pointer(client + SNAPSHOT.current));
  if (!map.startsWith('zombie') || !snapshot) return null;
  const me = from.whole(client);
  const counted = map === DEAD_OPS ? ['points', 'kills'] : STATS;
  const seats = Array.from({ length: Math.max(0, Math.min(MAX_SEATS, from.whole(snapshot + SNAPSHOT.seats))) }, (_, index) => {
    const seat = snapshot + SNAPSHOT.seat + SEAT.size * index;
    const id = from.whole(seat);
    return { id, me: id === me, name: from.text(seat + SEAT.name, 32), ...Object.fromEntries(counted.map((stat) => [stat, from.whole(seat + SEAT[stat])])) };
  });
  const totals = from.whole(snapshot + SNAPSHOT.moveType) === INTERMISSION;
  const { round, over } = readHud(from, snapshot);
  const restart = from.whole(snapshot + SNAPSHOT.flags) & RESTARTS;
  return { map, restart, time: from.whole(snapshot + SNAPSHOT.time), round, over: over || totals, totals, watching: from.byte(snapshot + SNAPSHOT.watching) !== me, seats };
}

// The console refuses to change this setting, so it is written the way the game's own menus do it.
export function holdGame(game, held, heap = heapOf) {
  const from = memory(game, heap);
  const setting = from?.pointer(PAUSED);
  if (setting) from.write(setting + DVAR_VALUE, held ? 1 : 0);
}

const number = (value) => value.toLocaleString('en-US');

// The score a player holds goes down when they buy, so earned points are counted here until the game shows its totals.
function countSeat(seat, now, totals) {
  if (['kills', 'headshots', 'downs', 'revives'].some((stat) => now[stat] < seat.last[stat])) {
    for (const stat of STATS) seat.before[stat] = seat[stat];
  }
  for (const stat of STATS) if (stat !== 'points' && stat in now) seat[stat] = seat.before[stat] + now[stat];
  if (totals) seat.points = Math.max(seat.points, seat.before.points + now.points);
  else seat.points += Math.max(0, now.points - seat.last.points);
  seat.last = now;
}

function newSeat({ me, name }) {
  const none = Object.fromEntries(STATS.map((stat) => [stat, 0]));
  return { me, name, ...none, before: { ...none }, last: { ...none } };
}

// Follows the games on this page, saves each one and shows how it went.
export function followZombies({ read, matches, panel, room = '', waitingFor = '' }) {
  let run = null;
  let last = null;
  let showing = false;
  let pressed = false;
  let bests = null;
  matches.flush().catch(() => {}).then(() => matches.history()).then(({ best_by_map: rows }) => {
    if (matches.signedIn) bests = new Map(rows.filter((row) => row.extras?.round).map((row) => [row.map, row.extras.round]));
  }).catch(() => {});

  const mine = () => [...run.seats.values()].find((seat) => seat.me) || newSeat({});
  const facts = () => {
    const { kills, points, headshots, downs, revives } = mine();
    const deadOps = run.map === DEAD_OPS ? {} : { headshots, downs, revives };
    const rounds = run.joined ? { joined_round: run.joined, last_round: run.round } : { round: run.round };
    return { kills, extras: { points, players: run.seats.size, ...deadOps, ...(run.round ? rounds : {}) } };
  };
  const standing = () => {
    if (run.joined) return `You joined in round ${run.joined}, so this game is not counted as a best round.`;
    if (!bests || !run.round) return '';
    const best = bests.get(run.map) || 0;
    return run.round > best ? 'Your best round on this map.' : `Your best on this map is round ${best}.`;
  };
  const rows = () => {
    const { points, kills, headshots, downs, revives } = mine();
    const friends = [...run.seats.values()].filter((seat) => !seat.me);
    return [
      ['Points earned', number(points)],
      ['Kills', number(kills)],
      ...(run.map === DEAD_OPS ? [] : [['Headshots', number(headshots)], ['Downs', number(downs)]]),
      ...(run.map === DEAD_OPS || !friends.length ? [] : [['Revives', number(revives)]]),
      ...friends.map((seat) => [seat.name || 'Friend', `${number(seat.kills)} ${seat.kills === 1 ? 'kill' : 'kills'} · ${number(seat.points)} points`]),
    ];
  };

  const remember = (ended, saved) => {
    if (!saved?.refused && !ended.joined && bests) bests.set(ended.map, Math.max(ended.round, bests.get(ended.map) || 0));
  };

  function finish(why = '') {
    const ended = run;
    const result = facts();
    const note = [why, standing()].filter(Boolean).join(' ');
    const title = ended.round ? `Round ${ended.round}` : 'Game over';
    const lines = rows();
    const show = (saved) => panel.show(result, { title, note, rows: lines, saved });
    ended.done = true;
    showing = true;
    pressed = false;
    show();
    panel.open({ waitingFor });
    (ended.lost ? ended.save.update(result) : ended.save.end(result)).then((saved) => {
      remember(ended, saved);
      if (run === ended) show(saved);
    });
  }

  function begin(now) {
    const mode = now.map === DEAD_OPS ? 'zdoa' : 'zclassic';
    const joined = now.watching || now.round > 1 ? now.round : 0;
    run = { map: now.map, restart: now.restart, joined, arriving: joined > 0, watched: false, round: 0, time: 0, seats: new Map(), done: false, save: matches.start({ mode, map: now.map, ...(room ? { room } : {}) }) };
    close();
  }
  function close() {
    showing = pressed = false;
    panel.close();
  }

  const sameGame = (now) => now.map === run.map && now.restart === run.restart && now.time >= run.time && (!now.round || now.round >= run.round);

  return {
    // Once a second while a map runs. The game writes while this reads, so a change counts when two readings agree.
    check() {
      const now = read();
      const agreed = now && last && ['map', 'round', 'over', 'totals'].every((key) => now[key] === last[key]);
      last = now;
      if (!agreed) return;
      if (run && !run.done && !sameGame(now)) {
        const ended = run;
        if (run.round > 1 || (run.map === DEAD_OPS && mine().kills)) run.save.end(facts()).then((saved) => remember(ended, saved));
        run = null;
      }
      if (run?.lost && sameGame(now)) {
        run.lost = run.done = false;
        run.arriving = true;
        close();
      }
      if (!run || run.done) {
        if (now.over || (!now.round && !NO_ROUND.has(now.map))) return;
        begin(now);
      }
      for (const seat of now.seats) {
        const key = seat.me ? 'me' : `${seat.id}:${seat.name}`;
        if (!run.seats.has(key)) run.seats.set(key, newSeat(seat));
        countSeat(run.seats.get(key), seat, now.totals);
      }
      run.time = now.time;
      if (run.watched && !now.watching) run.arriving = false;
      run.watched = now.watching;
      const climbed = now.round > run.round && run.round > 0;
      run.round = now.round || run.round;
      run.over = now.over;
      if (climbed) run.save.update(facts());
      if (now.totals || (now.over && now.map === DEAD_OPS)) finish();
    },
    // The map is gone. A game that was not over yet can still come back after a dropped connection.
    leave(why = '') {
      if (!run || run.done) return;
      run.lost = !run.over;
      finish(run.over ? '' : why);
    },
    // Saves what is there when the page closes.
    keep() {
      if (run && !run.done && (run.round || mine().kills)) run.save.update(facts());
    },
    showing: () => showing,
    waitingToSpawn: () => Boolean(run && !run.done && run.arriving && last?.watching),
    press() {
      pressed = true;
      panel.open({ waitingFor: 'Starting the next game' });
    },
    pressed: () => pressed,
    next(seconds) {
      pressed = false;
      panel.open(seconds ? { seconds } : { waitingFor });
    },
    wait(title, note) {
      panel.show({}, { title, note, rows: [], saved: false });
      panel.open({ waitingFor });
    },
    close,
  };
}

export function openScore(game, match, { matches, createPanel, room, onLobby }) {
  const guest = match.kind === 'join';
  let score = null;
  const panel = createPanel({
    accent: '#f08a24',
    signedIn: matches.signedIn,
    onAgain: () => score.press(),
    onLobby,
    lobbyLabel: guest ? 'Back to the lobby' : 'Change map',
  });
  score = followZombies({ read: () => readZombies(game), matches, panel, room, waitingFor: guest ? 'Waiting for the host' : '' });
  return { ...score, hold: (held) => holdGame(game, held) };
}
