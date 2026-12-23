const PROGRESS_KEY = 'cozy-bo1-progress';
const STEP_MS = 250;
const LOAD_WAIT_MS = 20000;
const CHECK_MS = 3000;
const RETRY_CHECKS = 3;
const NEXT_MATCH_CHECKS = 10;
const CONNECTING = 3;
const IN_MATCH = 10;
const MAX_PLAYERS = 18;
const NAME = /^[a-z0-9_]{1,32}$/;
const DIFFICULTIES = new Set(['easy', 'normal', 'hard', 'fu']);

const SYSTEM_LINK = [
  'disableallclients',
  'setclientbeingusedandprimary',
  'xsignin',
  'systemlink 1',
  'party_maxlocalplayers 1',
  'exec default_systemlink.cfg',
  'ui_mptype 1',
  // The game drops anyone who loads for 40 seconds. A first load streams the map and takes longer.
  'set sv_connectTimeout 600',
  'set cl_connectTimeout 600',
  'set sv_timeout 60',
  'set cl_timeout 600',
];

const COMBAT_TRAINING = ['set onlinegame 1', 'set xblive_basictraining 1'];

const CLASSES = [
  'disableallclients',
  'setclientbeingusedandprimary',
  'exec dvar_defaults.cfg',
  'exec default_xboxlive.cfg',
  ...COMBAT_TRAINING,
  'exec default_private.cfg',
  'xstartprivateparty',
  'xstartpartyhost',
  'openmenu menu_xboxlive_basictraining',
];

export function matchFromParams(params) {
  const kind = params.get('match');
  if (params.get('mode') !== 'mp' || !['host', 'join', 'classes'].includes(kind)) return null;
  const map = params.get('map') || 'mp_nuked';
  const gametype = params.get('gametype') || 'tdm';
  const difficulty = params.get('bot_difficulty') || 'normal';
  const whole = (name, low, high) => Math.max(low, Math.min(high, Math.trunc(Number(params.get(name))) || low));
  const players = whole('players', 1, MAX_PLAYERS);
  return {
    kind,
    map: NAME.test(map) ? map : 'mp_nuked',
    gametype: NAME.test(gametype) ? gametype : 'tdm',
    difficulty: DIFFICULTIES.has(difficulty) ? difficulty : 'normal',
    bots: whole('bots', 0, MAX_PLAYERS - players),
    players,
  };
}

// The game subtracts party_playerCount from these to decide how many bots to add, and seats each person who joins
// on the host's team until bot_friends is reached.
export function botTeams({ bots, players, gametype }) {
  if (!bots) return { friends: 0, enemies: 0 };
  if (gametype === 'dm') return { friends: 0, enemies: bots + players - 1 };
  const friends = Math.max(players, Math.ceil((bots + players) / 2));
  return { friends, enemies: bots + players - friends };
}

export function hostCommands(match) {
  const { friends, enemies } = botTeams(match);
  return [
    ...SYSTEM_LINK,
    `ui_gametype ${match.gametype}`,
    `g_gametype ${match.gametype}`,
    ...COMBAT_TRAINING,
    `set party_playerCount ${match.players}`,
    `set bot_friends ${friends}`,
    `set bot_enemies ${enemies}`,
    `set bot_difficulty ${match.difficulty}`,
    `map ${match.map}`,
  ];
}

export function readProgress(storage) {
  try {
    const text = atob(storage.getItem(PROGRESS_KEY) || '');
    return Uint8Array.from(text, (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array(0);
  }
}

export function writeProgress(storage, bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  storage.setItem(PROGRESS_KEY, btoa(text));
}

export function supportsMatches(game) {
  return Boolean(game?._rex_bo1_cmd_char && game._rex_bo1_progress_begin && game._rex_bo1_join_begin);
}

const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

export async function runMatch(game, match, { storage, say = () => {}, sleep = pause, running = () => true }) {
  const run = (line) => {
    for (const char of line) game._rex_bo1_cmd_char(char.charCodeAt(0));
    game._rex_bo1_cmd_char(0);
  };

  const size = game._rex_bo1_progress_size();
  const saved = readProgress(storage);
  if (saved.length === size) saved.forEach((byte, i) => game._rex_bo1_progress_put(i, byte));
  game._rex_bo1_progress_begin();
  let version = 0;
  const save = () => {
    const now = game._rex_bo1_progress_version();
    if (now === version) return;
    writeProgress(storage, Uint8Array.from({ length: size }, (_, i) => game._rex_bo1_progress_get(i)));
    version = now;
  };
  for (let waited = 0; waited < LOAD_WAIT_MS && !game._rex_bo1_progress_version(); waited += STEP_MS) await sleep(STEP_MS);
  if (!game._rex_bo1_progress_version()) say('your rank did not load, so this match will not count');

  const host = () => {
    hostCommands(match).forEach(run);
    say(`starting ${match.map} (${match.gametype}) with ${match.bots} bots`);
  };
  const join = (text) => {
    [...SYSTEM_LINK, ...COMBAT_TRAINING].forEach(run);
    game._rex_bo1_join_begin();
    say(text);
  };
  if (match.kind === 'classes') CLASSES.forEach(run);
  else if (match.kind === 'host') host();
  else join('looking for the host');

  let playing = false;
  let idle = 0;
  while (running()) {
    await sleep(CHECK_MS);
    save();
    if (match.kind === 'classes') continue;
    const state = game._rex_bo1_client_state();
    if (state >= CONNECTING) {
      idle = 0;
      if (state >= IN_MATCH && !playing) {
        playing = true;
        run('set cl_timeout 10');
        say('in the match');
      }
      continue;
    }
    if (match.kind === 'join') {
      if (game._rex_bo1_join_searching()) continue;
      idle += 1;
      if (idle < RETRY_CHECKS) continue;
      join(playing ? 'looking for the next match' : 'the host is not ready yet, trying again');
    } else {
      if (!playing) continue;
      if (idle === 0) say(`the next match starts in ${(NEXT_MATCH_CHECKS * CHECK_MS) / 1000} seconds`);
      idle += 1;
      if (idle < NEXT_MATCH_CHECKS) continue;
      host();
    }
    playing = false;
    idle = 0;
  }
}
