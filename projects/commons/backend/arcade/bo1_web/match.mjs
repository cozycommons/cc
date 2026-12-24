import { autoAssign, keepTeams, mapName, modeName, readBoard } from './board.mjs';
import { matchResult } from './progress.mjs';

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
const LOBBY_CHECK_MS = 1000;
const MENU_SETTLE_CHECKS = 3;
const FRIENDS_CHECKS = 240;
const LATE_FRIENDS_CHECKS = 60;
const LOADING_CHECKS = 300;
const SEARCH_CHECKS = 20;
const NEXT_GAME_CHECKS = 15;
const GUESTS_BACK_CHECKS = 8;
const NOTICE_CHECKS = 6;
const TEAM_REPLIES = 6;
const TEAM_REPLY_STEPS = 2;
const STEADY_CHECKS = 20;
const STEADY_FRAMES = 2;
const STEADY_MATCH_CHECKS = 10;
const COUNTDOWN_SECONDS = 15;
const HELD_COUNTDOWN_SECONDS = 420;
const FIRST_HOLD_CHECKS = 100;
const NEXT_HOLD_CHECKS = 30;
const MAX_PLAYERS = 18;
const MAX_ZOMBIES_PLAYERS = 4;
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

const LOADING_TIMEOUTS = ['set sv_timeout 60', 'set cl_timeout 600'];
// A first visit can stop on one frame for 20 seconds while the graphics card prepares the map.
const ENTERING_TIMEOUTS = ['set sv_timeout 60', 'set cl_timeout 60'];
const PLAYING_TIMEOUTS = ['set sv_timeout 45', 'set cl_timeout 15'];

const ZOMBIES_LINK = [
  'disableallclients',
  'setclientbeingusedandprimary',
  'xsignin',
  'systemlink 1',
  'splitscreen 0',
  'exec default_systemlink.cfg',
  'set sv_connectTimeout 600',
  'set cl_connectTimeout 600',
  ...LOADING_TIMEOUTS,
];

const ZOMBIES_START = ['party_readyPercentRequired 0', 'xpartygo'];
const LET_FRIENDS_IN = ['set party_joinInProgressAllowed 1', 'set sv_timeout 60'];
const DEAD_OPS = 'zombietron';

const COMBAT_TRAINING = ['set onlinegame 1', 'set xblive_privatematch 0', 'set xblive_basictraining 1'];
// The game saves a loss when a ranked match loads and takes it back at the end, so a wait that ends in a restart is unranked.
// The map start decides that. Combat Training has to be back on before the host's record is read a moment later.
const UNRANKED = ['set onlinegame 1', 'set xblive_basictraining 0', 'set xblive_privatematch 1'];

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
    const players = Math.min(MAX_ZOMBIES_PLAYERS, Math.trunc(Number(params.get('players'))) || 0);
    if (players < 1 || !(kind === 'host' || (kind === 'join' && players > 1))) return null;
    const alone = players === 1 && params.get('friends') !== '1';
    const asked = params.get('map') || '';
    const map = ZOMBIES_MAP.test(asked) ? asked : 'zombie_theater';
    return alone ? { solo: true, map } : { zombies: true, kind, map, players };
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

const isAlone = ({ bots, players, gametype }) => !bots && players === 1 && gametype !== 'dm';

// The game subtracts party_playerCount from these to decide how many bots to add, and seats each person who joins
// on the host's team until bot_friends is reached. It plays 6 for any team set to 0, and adds no bots once
// party_playerCount covers both teams, so a match without bots asks for one a side with both places taken.
// Ranked play ends a team match after half a minute when a team is empty, so someone alone plays 6 against 6 there.
export function botTeams({ bots, players, gametype }) {
  if (isAlone({ bots, players, gametype })) return { friends: 6, enemies: 6, people: 1 };
  if (!bots) return { friends: 1, enemies: 1, people: Math.max(2, players) };
  if (gametype === 'dm') return { friends: 0, enemies: bots + players - 1, people: players };
  const friends = Math.max(players, Math.ceil((bots + players) / 2));
  return { friends, enemies: bots + players - friends, people: players };
}

function botWords(match) {
  if (isAlone(match)) return '6 against 6 with bots';
  return match.bots === 1 ? '1 bot' : `${match.bots || 'no'} bots`;
}

export const matchLine = (match) => [mapName(match.map), modeName(match.gametype), botWords(match)].filter(Boolean).join(', ');

const isWaiting = ({ bots, players, gametype }) => !bots && players > 1 && gametype !== 'dm';
const countdown = ({ gametype }, seconds) => `set scr_${gametype}_game_prematchperiod ${seconds}`;

function waitingLine(missing) {
  return `Waiting for ${missing > 1 ? `${missing} friends` : 'your friend'} to load. Press Enter to start without them.`;
}

// Nobody can move or forfeit during the countdown, so a match without bots stays in a long one until friends are in.
export function hostCommands(match) {
  const { friends, enemies, people } = botTeams(match);
  return [
    ...SYSTEM_LINK,
    `ui_gametype ${match.gametype}`,
    `g_gametype ${match.gametype}`,
    ...(isWaiting(match) ? UNRANKED : COMBAT_TRAINING),
    `set party_playerCount ${people}`,
    `set bot_friends ${friends}`,
    `set bot_enemies ${enemies}`,
    `set bot_difficulty ${match.difficulty}`,
    ...(isWaiting(match)
      ? [countdown(match, HELD_COUNTDOWN_SECONDS), `map ${match.map}`, ...COMBAT_TRAINING]
      : [`map ${match.map}`]),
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
  if (match.zombies) return Boolean(game?._rex_bo1_cmd_char && game._rex_bo1_join_begin && game._rex_bo1_party_count);
  return Boolean(game?._rex_bo1_cmd_char && game._rex_bo1_progress_begin && game._rex_bo1_join_begin);
}

const NO_PANEL = { open() {}, show() {}, close() {}, skipped: () => false };
const NO_RESULTS = { start: () => null };
const nothing = () => false;
const NO_KEY = { clear() {}, pressed: nothing };
const NO_SCORE = { check: nothing, leave: nothing, next: nothing, wait: nothing, close: nothing, showing: nothing, pressed: nothing, waitingToSpawn: nothing, hold: nothing };
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

function commandRunner(game) {
  return (line) => {
    for (const char of line) game._rex_bo1_cmd_char(char.charCodeAt(0));
    game._rex_bo1_cmd_char(0);
  };
}

export function zombiesHostCommands(match) {
  return [
    ...ZOMBIES_LINK,
    'xblive_rankedmatch 0',
    'party_timerVisible 0',
    `set ui_mapname ${match.map}`,
    'set ui_gametype zom',
    'xstartpartyhost',
  ];
}

// The Zombies menus are a level of their own, so the client counts as connected there too.
async function runZombiesRoom(game, match, { score, say, sleep, running }) {
  const run = commandRunner(game);
  const hosting = match.kind === 'host';
  const inMenus = () => game._rex_bo1_in_menus() === 1 && game._rex_bo1_client_state() >= IN_MATCH;
  const inGame = () => game._rex_bo1_in_menus() === 0 && game._rex_bo1_client_state() >= IN_MATCH;
  const friends = (count) => (match.players > 1 && count <= match.players
    ? `${count} of ${match.players} players` : `${count} player${count === 1 ? '' : 's'}`);
  const until = async (done, checks) => {
    for (let check = 0; check < checks && running(); check += 1) {
      if (done()) return true;
      await sleep(LOBBY_CHECK_MS);
    }
    return done();
  };
  const notice = () => {
    if (!game._rex_bo1_dvar_query) return '';
    for (const char of 'com_errorMessage') game._rex_bo1_cmd_char(char.charCodeAt(0));
    return Array.from({ length: game._rex_bo1_dvar_query() }, (_, i) => String.fromCharCode(game._rex_bo1_dvar_char(i))).join('');
  };
  // The game stays on an error notice until its text is gone, then returns to the menus by itself.
  // A guest who is slow to get back can find the next game already running, and so can anyone whose map loads very slowly.
  const settledInMenus = async (started) => {
    let settled = 0;
    let noticed = 0;
    return until(() => {
      const text = notice();
      if (text) {
        if (!noticed) say(`${text}. Going back to the menus`);
        noticed = (noticed + 1) % NOTICE_CHECKS;
        if (!noticed) run('set com_errorMessage ""');
      }
      settled = !text && inMenus() ? settled + 1 : 0;
      return settled > MENU_SETTLE_CHECKS || (started && inGame());
    }, Infinity);
  };
  const playToTheEnd = async () => {
    const frames = () => game._rex_webgpu_presented_frames?.() ?? 0;
    let last = frames();
    let steady = 0;
    let waiting = false;
    ENTERING_TIMEOUTS.forEach(run);
    await until(() => {
      const now = frames();
      steady = now - last >= STEADY_FRAMES ? steady + 1 : 0;
      last = now;
      if (steady === STEADY_CHECKS) {
        PLAYING_TIMEOUTS.forEach(run);
        if (hosting && match.map !== DEAD_OPS && game._rex_bo1_late_join?.() === 1) LET_FRIENDS_IN.forEach(run);
      }
      score.check();
      if (!waiting && score.waitingToSpawn()) say('You are in. You spawn when this round ends');
      else if (waiting && !score.waitingToSpawn()) say('in the game');
      waiting = score.waitingToSpawn();
      return !inGame();
    }, Infinity);
    // The page is closing or the game crashed. A panel would hide the page's own notice.
    if (!running()) return;
    score.leave(hosting ? 'The game stopped before it was over.' : 'The host left or the connection dropped.');
    LOADING_TIMEOUTS.forEach(run);
  };

  // A build that lets friends into a running game does not need to hold everyone up for one of them.
  const patience = game._rex_bo1_late_join && match.map !== DEAD_OPS ? LATE_FRIENDS_CHECKS : FRIENDS_CHECKS;
  let started = false;
  let played = false;
  while (running()) {
    if (!await settledInMenus(started)) return;
    const kept = played && game._rex_bo1_party_count() > 0;
    if (played && inMenus() && (hosting || kept)) {
      say(hosting ? `the next game starts in ${NEXT_GAME_CHECKS} seconds` : 'the game is over, waiting for the host');
      const early = score.pressed();
      if (hosting && !early && score.showing()) score.next(NEXT_GAME_CHECKS);
      await until(() => (hosting ? !early && score.pressed() : !inMenus()), early ? GUESTS_BACK_CHECKS : NEXT_GAME_CHECKS);
    }
    played = false;

    if (hosting && inMenus()) {
      if (!kept) {
        zombiesHostCommands(match).forEach(run);
        if (score.showing()) score.next();
        else score.close();
      }
      let shown = 0;
      await until(() => {
        const count = game._rex_bo1_party_count();
        if (count !== shown && count < match.players) say(`waiting for friends: ${friends(count)}`);
        shown = count;
        return count >= match.players || (count > 0 && score.pressed());
      }, kept ? SEARCH_CHECKS : patience);
      if (!running()) return;
      const count = game._rex_bo1_party_count();
      if (!count) {
        say('the room did not open, trying again');
        continue;
      }
      say(`starting with ${friends(count)}`);
      ZOMBIES_START.forEach(run);
    } else if (inMenus()) {
      if (!kept) {
        ZOMBIES_LINK.forEach(run);
        say('looking for the host');
      }
      for (let search = 0; running() && !game._rex_bo1_party_count(); search += 1) {
        game._rex_bo1_join_begin();
        if (await until(() => game._rex_bo1_party_count() > 0, SEARCH_CHECKS)) break;
        say('no open game yet. You join as soon as the host opens one');
        if (!search && !score.showing()) score.wait('Waiting for your friends', 'You get in as soon as the host has a game open for you. Keep this page open.');
      }
      if (!running()) return;
      say('in the room, waiting for the host to start');
      if (!score.showing()) score.close();
      await until(() => !inMenus() || !game._rex_bo1_party_count(), Infinity);
      if (inMenus()) {
        say('the host left the room, looking again');
        continue;
      }
    }
    score.close();
    started = true;
    if (!hosting && !inGame()) say('starting, the map is loading');

    let back = 0;
    await until(() => {
      back = !hosting && inMenus() ? back + 1 : 0;
      return inGame() || notice() || back > MENU_SETTLE_CHECKS;
    }, LOADING_CHECKS);
    if (!inGame()) {
      if (!notice() && !back) say('the map takes very long to load. Reload the page if nothing changes');
      continue;
    }
    played = true;
    say('in the game');
    await playToTheEnd();
  }
}

// The game starts the map again by itself about 25 seconds after everyone dies, unless it is paused. It lifts a pause
// when it opens its own scoreboard, so the page asks again at every check.
async function runZombiesAlone(game, match, { score, say, sleep, running }) {
  const run = commandRunner(game);
  const inMenus = () => game._rex_bo1_in_menus?.() === 1 && game._rex_bo1_client_state() >= IN_MATCH;
  const inGame = () => game._rex_bo1_in_menus?.() === 0 && game._rex_bo1_client_state() >= IN_MATCH;
  let settled = 0;
  let playing = 0;
  run(`map ${match.map}`);
  say('starting your map');
  while (running()) {
    await sleep(LOBBY_CHECK_MS);
    score.check();
    settled = inMenus() ? settled + 1 : 0;
    playing = inGame() ? playing + 1 : 0;
    if (playing === 2) say('in the game');
    if (settled > MENU_SETTLE_CHECKS) score.leave();
    if (!score.showing()) continue;
    if (!settled) score.hold(!score.pressed());
    if (!score.pressed()) continue;
    score.close();
    run(settled ? `map ${match.map}` : 'fast_restart');
    say('starting a new game');
    playing = 0;
    await sleep(LOBBY_CHECK_MS * MENU_SETTLE_CHECKS);
  }
}

export async function runMatch(game, match, { progress, after = NO_PANEL, results = NO_RESULTS, score = NO_SCORE, startKey = NO_KEY, say = () => {}, sleep = pause, running = () => true }) {
  const run = commandRunner(game);
  if (match.solo) {
    await runZombiesAlone(game, match, { score, say, sleep, running });
    return;
  }
  if (match.zombies) {
    await runZombiesRoom(game, match, { score, say, sleep, running });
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

  let hold = null;
  let holds = 0;
  let crew = match.players;
  let withBots = Boolean(match.bots);
  const host = (players = crew) => {
    const next = { ...match, players };
    keepTeams(game, true);
    hostCommands(next).forEach(run);
    say(matchLine(next));
    startKey.clear();
    withBots = Boolean(match.bots) || isAlone(next);
    hold = isWaiting(next) ? { players, missing: 0, left: holds ? NEXT_HOLD_CHECKS : FIRST_HOLD_CHECKS } : null;
    if (hold) holds += 1;
  };
  const join = (text) => {
    [...SYSTEM_LINK, ...COMBAT_TRAINING].forEach(run);
    game._rex_bo1_join_begin();
    say(text);
  };
  if (match.kind === 'classes') CLASSES.forEach(run);
  else if (match.kind === 'host') host();
  else join('looking for the host');

  const frames = () => game._rex_webgpu_presented_frames?.() ?? 0;
  let drawn = 0;
  let steady = 0;
  let playing = false;
  let resting = false;
  let before = null;
  let result = null;
  let seen = null;
  const begin = () => {
    before = latest;
    result = results.start();
    seen = null;
    say('in the match');
  };
  const waitForFriends = () => {
    // Someone who is still loading is on the scoreboard already, but has no team.
    const here = readBoard(game)?.seats.filter((seat) => seat.team).length || 0;
    const missing = hold.players - Math.max(1, here);
    keepTeams(game, false);
    hold.left -= 1;
    if (missing <= 0 || startKey.pressed() || hold.left <= 0) {
      hold = null;
      run(countdown(match, COUNTDOWN_SECONDS));
      if (here <= 1) {
        playing = false;
        host(1);
        return;
      }
      run('fast_restart');
      begin();
    } else if (missing !== hold.missing) {
      hold.missing = missing;
      say(waitingLine(missing));
    }
  };
  const report = () => {
    const facts = before && latest ? matchResult(before, latest) : null;
    const sending = facts && result?.end(facts);
    const [ended, from, to] = [result, before, latest];
    after.show(from, to, { seen, saved: sending ? undefined : false });
    sending?.then((saved) => {
      if (resting && ended === result && to === latest) after.show(from, to, { seen, saved });
    });
  };
  // An unranked match asks each player to choose a team. Nobody needs to, so the page answers.
  let asked = 0;
  const answerTeamMenu = () => {
    const reply = autoAssign(game);
    if (reply && asked % TEAM_REPLY_STEPS === 0 && asked < TEAM_REPLIES * TEAM_REPLY_STEPS) run(reply);
    asked = reply ? asked + 1 : 0;
  };
  let idle = 0;
  let checks = 0;
  while (running()) {
    for (let waited = 0; waited < CHECK_MS && !after.skipped(); waited += STEP_MS) {
      await sleep(STEP_MS);
      answerTeamMenu();
    }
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
        steady = 0;
        run('set cl_timeout 60');
        before = result = seen = null;
        if (!hold) begin();
      } else if (playing) {
        const now = frames();
        steady = now - drawn >= STEADY_FRAMES ? steady + 1 : 0;
        if (steady === STEADY_MATCH_CHECKS) run('set cl_timeout 10');
      }
      drawn = frames();
      if (state >= IN_MATCH && hold) waitForFriends();
      else if (state >= IN_MATCH) {
        seen = readBoard(game) || seen;
        if (!withBots && seen?.seats.length > 1) crew = seen.seats.length;
      }
      continue;
    }
    if (playing && !resting) {
      resting = true;
      report();
      after.open(match.kind === 'host' ? (NEXT_MATCH_CHECKS * CHECK_MS) / 1000 : null);
    } else if (resting && saved) {
      report();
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
