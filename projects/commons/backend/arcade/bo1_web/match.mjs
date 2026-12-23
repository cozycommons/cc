const PROGRESS_KEY = 'cozy-bo1-progress';
const PROGRESS_FILE = 'save/progress.bin';
const PROFILE_URL = '/arcade/bo1/profile';
const STEP_MS = 250;
const LOAD_WAIT_MS = 20000;
const CHECK_MS = 3000;
const RETRY_CHECKS = 3;
const NEXT_MATCH_CHECKS = 10;
const UPLOAD_CHECKS = 10;
const CONNECTING = 3;
const IN_MATCH = 10;
const MAX_PLAYERS = 18;
const NAME = /^[a-z0-9_]{1,32}$/;
const ZOMBIES_MAP = /^zombie[a-z0-9_]{1,25}$/;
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
  if (params.get('mode') === 'zm') {
    if (kind !== 'host' || Number(params.get('players')) !== 1) return null;
    const map = params.get('map') || '';
    return { solo: true, map: ZOMBIES_MAP.test(map) ? map : 'zombie_theater' };
  }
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

export function readProgress(storage, key = PROGRESS_KEY) {
  try {
    const text = atob(storage.getItem(key) || '');
    return Uint8Array.from(text, (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array(0);
  }
}

export function writeProgress(storage, bytes, key = PROGRESS_KEY) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  storage.setItem(key, btoa(text));
}

// The browser copy is newer only while it still carries the account's revision. Otherwise another device played since.
export async function openProgress({ storage, token = '', say = () => {}, request = (options) => fetch(PROFILE_URL, options) }) {
  const headers = { 'x-profile-token': token };
  let key = PROGRESS_KEY;
  let rev = null;
  let uploaded = '';
  let busy = false;
  if (token) {
    try {
      const reply = await request({ headers });
      if (!reply.ok) throw new Error(`profile ${reply.status}`);
      const saved = await reply.json();
      key = `${PROGRESS_KEY}:${saved.user_key}`;
      rev = saved.rev;
      uploaded = saved.files?.[PROGRESS_FILE] || '';
      if (uploaded && storage.getItem(`${key}:rev`) !== String(rev)) storage.setItem(key, uploaded);
      storage.setItem(`${key}:rev`, String(rev));
    } catch {
      say('could not reach your account, so this rank stays in this browser');
    }
  }
  return {
    read: () => readProgress(storage, key),
    write: (bytes) => writeProgress(storage, bytes, key),
    async upload(keepalive = false) {
      const text = storage.getItem(key) || '';
      if (rev === null || busy || text === uploaded) return;
      busy = true;
      try {
        const reply = await request({
          method: 'PUT',
          keepalive,
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ base_rev: rev, files: { [PROGRESS_FILE]: text } }),
        });
        if (reply.status === 409) {
          rev = null;
          say('you are also playing on another device, so rank from here will not be saved to your account');
        } else if (reply.ok) {
          rev = (await reply.json()).rev;
          uploaded = text;
          storage.setItem(`${key}:rev`, String(rev));
        }
      } catch {
        return;
      } finally {
        busy = false;
      }
    },
  };
}

export function supportsMatches(game, match) {
  if (match.solo) return Boolean(game?._rex_bo1_cmd_char);
  return Boolean(game?._rex_bo1_cmd_char && game._rex_bo1_progress_begin && game._rex_bo1_join_begin);
}

const NO_PANEL = { open() {}, show() {}, close() {}, skipped: () => false };
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

export async function runMatch(game, match, { progress, after = NO_PANEL, say = () => {}, sleep = pause, running = () => true }) {
  const run = (line) => {
    for (const char of line) game._rex_bo1_cmd_char(char.charCodeAt(0));
    game._rex_bo1_cmd_char(0);
  };
  if (match.solo) {
    run(`map ${match.map}`);
    say(`starting ${match.map}`);
    return;
  }

  const size = game._rex_bo1_progress_size();
  const saved = progress.read();
  if (saved.length === size) saved.forEach((byte, i) => game._rex_bo1_progress_put(i, byte));
  game._rex_bo1_progress_begin();
  let version = 0;
  let latest = null;
  const save = () => {
    const now = game._rex_bo1_progress_version();
    if (now === version) return false;
    latest = Uint8Array.from({ length: size }, (_, i) => game._rex_bo1_progress_get(i));
    progress.write(latest);
    version = now;
    return true;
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
  let resting = false;
  let before = null;
  let idle = 0;
  let checks = 0;
  while (running()) {
    for (let waited = 0; waited < CHECK_MS && !after.skipped(); waited += STEP_MS) await sleep(STEP_MS);
    const saved = save();
    checks += 1;
    if (checks % UPLOAD_CHECKS === 0) progress.upload();
    if (match.kind === 'classes') continue;
    const state = game._rex_bo1_client_state();
    if (state >= CONNECTING) {
      idle = 0;
      resting = false;
      after.close();
      if (state >= IN_MATCH && !playing) {
        playing = true;
        before = latest;
        run('set cl_timeout 10');
        say('in the match');
      }
      continue;
    }
    if (playing && !resting) {
      resting = true;
      after.show(before, latest);
      after.open(match.kind === 'host' ? (NEXT_MATCH_CHECKS * CHECK_MS) / 1000 : null);
    } else if (resting && saved) {
      after.show(before, latest);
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
      if (idle < NEXT_MATCH_CHECKS && !after.skipped()) continue;
      resting = false;
      after.close();
      host();
    }
    playing = false;
    idle = 0;
  }
}
