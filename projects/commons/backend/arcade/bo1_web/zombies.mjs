import { heapOf, memory } from './guest.mjs';
import { zombiesLook } from './after-look.mjs';
import { checkpointRound, customStandingNote, readActiveRules, summarizeRules } from './zombies-options.mjs';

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
const COLUMNS = { points: 'Points', kills: 'Kills', headshots: 'Headshots', downs: 'Downs', revives: 'Revives' };
const DEAD_OPS = 'zombietron';
// Dead Ops Arcade draws no round while it runs, and neither does the first part of Moon.
const NO_ROUND = new Set([DEAD_OPS, 'zombie_moon']);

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
  return Boolean(setting);
}

function isHeld(game, heap) {
  const from = memory(game, heap);
  const setting = from?.pointer(PAUSED);
  return Boolean(setting && from.whole(setting + DVAR_VALUE));
}

// In a browser, Esc only frees the mouse and another tab only hides the game, so the zombies would carry on. A game played
// alone waits until the player is back. The game's own pause menu is left to the player. A game with others goes on, so
// with `pauses` off this only shows the page's menu while the mouse is free.
export function pauseWhenAway({ game, show, busy = () => false, pauses = true, doc = document, heap = heapOf }) {
  let away = false;
  let takesMouse = Boolean(doc.pointerLockElement);
  const inMap = () => (pauses ? game._rex_bo1_in_menus?.() === 0 : game._rex_bo1_in_menus?.() !== 1);
  const playing = () => inMap() && game._rex_bo1_client_state() >= ACTIVE && !busy();
  const set = (next) => {
    away = next;
    show(next);
  };
  const leave = () => {
    if (away || !playing()) return;
    if (!pauses || (!isHeld(game, heap) && holdGame(game, true, heap))) set(true);
  };
  const back = () => {
    if (!away) return;
    if (pauses && playing()) holdGame(game, false, heap);
    set(false);
  };
  // A browser slows the timer behind check() down in a hidden tab.
  doc.addEventListener('visibilitychange', () => {
    if (pauses && doc.hidden) leave();
  });
  doc.addEventListener('pointerlockchange', () => {
    if (!doc.pointerLockElement) { leave(); return; }
    takesMouse = true;
    back();
  });
  // A browser refuses the mouse for a second after Esc, so only a game that never takes it goes on without.
  doc.addEventListener('mousedown', ({ target }) => {
    if (target === game.canvas && (doc.pointerLockElement || !takesMouse || game.rexPointerLockEnabled === false)) back();
  });
  // A game that takes the mouse goes on once it has it, and the browser may still refuse in the first second after Esc.
  const resume = async () => {
    if (!away) return;
    game.canvas.focus?.();
    if (doc.pointerLockElement || !takesMouse || game.rexPointerLockEnabled === false) { back(); return; }
    try {
      await game.canvas.requestPointerLock({ unadjustedMovement: true });
    } catch (error) {
      if (['NotSupportedError', 'TypeError'].includes(error?.name)) await Promise.resolve(game.canvas.requestPointerLock()).catch(() => {});
    }
  };
  return {
    back,
    resume,
    check() {
      if (away && !playing()) set(false);
      else if (!pauses) return;
      else if (away) holdGame(game, true, heap);
      else if (doc.hidden) leave();
    },
  };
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
export function followZombies({ read, readRules = () => [], matches, panel, room = '', waitingFor = '', resumedAt = 0 }) {
  let run = null;
  let last = null;
  let showing = false;
  let pressed = false;
  let bests = null;
  let syncing = null;
  // Sends results that are still waiting, then reads the best rounds. With nothing left to do it asks for nothing.
  const sync = () => {
    syncing ||= matches.flush().catch(() => {}).then(() => bests || matches.history().then(({ best_by_map: rows }) => {
      if (matches.signedIn) bests = new Map(rows.filter((row) => row.extras?.round).map((row) => [row.map, row.extras.round]));
    })).catch(() => {}).finally(() => { syncing = null; });
  };
  sync();

  const mine = () => [...run.seats.values()].find((seat) => seat.me) || newSeat({});
  const facts = () => {
    const { kills, points, headshots, downs, revives } = mine();
    const deadOps = run.map === DEAD_OPS ? {} : { headshots, downs, revives };
    const rounds = run.joined ? { joined_round: run.joined, last_round: run.round }
      : run.custom ? { last_round: run.round }
      : { round: run.round };
    const custom = run.custom ? { custom: true, custom_rules: summarizeRules(run.rules) } : {};
    return { kills, extras: { points, players: run.seats.size, ...deadOps, ...custom, ...(run.round ? rounds : {}) } };
  };
  const standing = () => {
    if (run.custom) return customStandingNote(run.rules);
    if (run.resumed) return `You carried on from round ${run.resumed}, so this game is not counted as a best round.`;
    if (run.joined) return `You joined in round ${run.joined}, so this game is not counted as a best round.`;
    if (!bests || !run.round) return '';
    const best = bests.get(run.map) || 0;
    return run.round > best ? 'Your best round on this map.' : `Your best on this map is round ${best}.`;
  };
  const highlights = () => {
    const { points, kills, headshots, downs } = mine();
    return [
      { label: 'Points', value: number(points) },
      { label: 'Kills', value: number(kills) },
      ...(run.map === DEAD_OPS ? [] : [{ label: 'Headshots', value: number(headshots) }, { label: 'Downs', value: number(downs) }]),
    ];
  };
  const board = () => {
    const shown = run.map === DEAD_OPS ? ['points', 'kills'] : STATS;
    const seats = [...run.seats.values()].sort((a, b) => b.points - a.points);
    return {
      columns: ['Player', ...shown.map((stat) => COLUMNS[stat])],
      teams: [{
        name: seats.length > 1 ? `${seats.length} players` : 'Solo', ours: true,
        players: seats.map((seat) => ({ name: seat.name || (seat.me ? 'You' : 'Friend'), me: seat.me, cells: shown.map((stat) => number(seat[stat])) })),
      }],
    };
  };

  const remember = (ended, saved) => {
    if (!saved?.refused && !ended.joined && !ended.custom && bests) bests.set(ended.map, Math.max(ended.round, bests.get(ended.map) || 0));
  };

  function finish(why = '') {
    const ended = run;
    const result = facts();
    const note = [why, standing()].filter(Boolean).join(' ');
    const title = ended.over || !ended.round ? 'Game over' : `Round ${ended.round}`;
    const news = ended.over && ended.round ? `You survived ${ended.round} ${ended.round === 1 ? 'round' : 'rounds'}` : '';
    const seen = { title, news, note, rows: [], highlights: highlights(), board: board() };
    const show = (saved) => panel.show(result, { ...seen, saved });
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
    const rules = now.map === DEAD_OPS ? [] : readRules(now.map);
    const custom = rules.length > 0;
    // The game can draw round 1 for a moment before it goes to the round it carries on from.
    const resumed = resumedAt;
    resumedAt = 0;
    const joined = resumed || (now.watching || (!custom && now.round > 1) ? now.round : 0);
    run = { map: now.map, restart: now.restart, joined, resumed, arriving: joined > 0, watched: false, rules, custom, round: 0, time: 0, seats: new Map(), done: false, save: matches.start({ mode, map: now.map, ...(room ? { room } : {}) }) };
    close();
    sync();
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
      if (climbed) run.save.update(facts()).then((saved) => { if (saved) sync(); });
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
    ...zombiesLook(),
    signedIn: matches.signedIn,
    onAgain: () => score.press(),
    onLobby,
    lobbyLabel: guest ? 'Back to the lobby' : 'Change map',
  });
  score = followZombies({
    read: () => readZombies(game),
    readRules: (map) => readActiveRules(game, map) ?? (match.rules || []),
    matches,
    panel,
    room,
    waitingFor: guest ? 'Waiting for the host' : '',
    resumedAt: checkpointRound(match.resume, match.map),
  });
  return { ...score, hold: (held) => holdGame(game, held) };
}
