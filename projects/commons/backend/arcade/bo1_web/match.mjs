import { lastUpdate, mapName, modeName, readBoard } from './board.mjs';
import {
  asSave, canPrestige, finishedAnother, hasPrestiged, isBlank, laterProblem, matchResult, rankOf, readProgress as readSave, recordProblem, saveProblem, saveTotals,
} from './progress.mjs';
import { checkpointRound, ruleCommands, rulesFromParams } from './zombies-options.mjs';

const PROGRESS_KEY = 'cozy-bo1-progress';
const RANKED_PROGRESS_KEY = 'cozy-bo1-ranked-progress';
const SEEN_INTROS_KEY = 'cozy-bo1-seen-intros';
const SOLO_RUN_KEY = 'cozy-bo1-solo-run';
const PROGRESS_FILE = 'save/progress.bin';
const PROFILE_URL = '/arcade/bo1/profile';
const RANKED_PROFILE_URL = '/arcade/bo1/profile/ranked';
const NOT_SAVED = 'This session is not being saved. Your last good save is safe, and you can keep playing.';
const RANK_MOVED = 'Your rank changed in another tab or on another device. Go back to the lobby to see it.';
const ELSEWHERE = 'You are also playing in another tab or on another device, so rank from here is not being saved.';
const BROWSER_FULL = 'This session cannot be kept in this browser, because its storage is full.';
const REPLY_MS = 15000;
const STEP_MS = 250;
const SOLO_LOAD_CHECK_MS = 250;
const SOLO_LOAD_LIMIT_MS = 300_000;
const SKIP_PRESS_STEPS = 2;
const LOAD_WAIT_MS = 20000;
const CHECK_MS = 3000;
// The host sends about 20 updates a second, also while the final scores are up.
const HOST_GONE_STEPS = 8;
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
const STEADY_CHECKS = 20;
const STEADY_FRAMES = 2;
const STEADY_MATCH_CHECKS = 10;
const MAX_PLAYERS = 18;
const MAX_ZOMBIES_PLAYERS = 4;
const NAME = /^[a-z0-9_]{1,32}$/;
const MULTIPLAYER_MAP = /^mp_[a-z0-9_]{1,29}$/;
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
const DROPPED = /host has left|lost connection|server disconnected/i;

const PRESTIGE_MENU_MS = 4000;
const PRESTIGE_WAIT_MS = 20_000;
const PRESTIGE_STEADY_STEPS = 4;
const PRESTIGE_SENDS = 4;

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
];
const EDITOR = [...CLASSES, 'openmenu menu_xboxlive_basictraining'];

const wholeNumber = (text) => (/^\d+$/.test(text) ? Number(text) : NaN);

export function readSoloRun(storage, map) {
  try {
    const text = storage?.getItem(`${SOLO_RUN_KEY}:${map}`);
    return checkpointRound(text, map) ? text : '';
  } catch {
    return '';
  }
}

function writeSoloRun(storage, map, text) {
  try {
    if (text) storage?.setItem(`${SOLO_RUN_KEY}:${map}`, text);
    else storage?.removeItem(`${SOLO_RUN_KEY}:${map}`);
  } catch { /* private mode, or full */ }
}

// `resume=1` carries on the game this browser kept for the map, or starts a new one, and keeps it from then on.
function resumeFromParams(asked, map, storage) {
  if (asked !== '1' && !checkpointRound(asked, map)) return {};
  return { keepsRun: true, resume: asked === '1' ? readSoloRun(storage, map) : asked };
}

function systemLinkCommands(match) {
  const local = match?.localPlayers || 1;
  if (local <= 1) return SYSTEM_LINK;
  return [
    'setclientbeingusedandprimary',
    'xsignin',
    'systemlink 1',
    'splitscreen 1',
    `party_maxlocalplayers ${local}`,
    `splitscreen_playerCount ${local}`,
    'exec default_systemlink.cfg',
    'ui_mptype 1',
    'set sv_connectTimeout 600',
    'set cl_connectTimeout 600',
    'set sv_timeout 60',
    'set cl_timeout 600',
  ];
}

function zombiesLinkCommands(match) {
  const local = match?.localPlayers || 1;
  if (local <= 1) return ZOMBIES_LINK;
  return [
    'setclientbeingusedandprimary',
    'xsignin',
    'systemlink 1',
    'splitscreen 1',
    `party_maxlocalplayers ${local}`,
    `splitscreen_playerCount ${local}`,
    'exec default_systemlink.cfg',
    'set sv_connectTimeout 600',
    'set cl_connectTimeout 600',
    ...LOADING_TIMEOUTS,
  ];
}

function localPlayersFromParams(params) {
  const raw = Math.trunc(Number(params.get('local_players'))) || 0;
  if (raw > 1) return Math.min(MAX_ZOMBIES_PLAYERS, raw);
  if (params.get('splitscreen') === '1') return 2;
  return 1;
}

export function matchFromParams(params, storage = null) {
  const kind = params.get('match');
  const localPlayers = localPlayersFromParams(params);
  const withLocal = localPlayers > 1 ? { localPlayers } : {};
  if (params.get('mode') === 'zm') {
    const requestedPlayers = Math.trunc(Number(params.get('players'))) || 0;
    const players = Math.min(MAX_ZOMBIES_PLAYERS, localPlayers > 1 ? Math.max(requestedPlayers, localPlayers) : requestedPlayers);
    if (players < 1 || !(kind === 'host' || (kind === 'join' && players > 1))) return null;
    const alone = (players === 1 || (localPlayers > 1 && players <= localPlayers && kind === 'host')) && params.get('friends') !== '1';
    const asked = params.get('map') || '';
    const map = ZOMBIES_MAP.test(asked) ? asked : 'zombie_theater';
    if (!alone) return { zombies: true, kind, map, players, ...withLocal };
    const rules = rulesFromParams(params, map);
    const withRules = rules.length ? { rules } : resumeFromParams(params.get('resume'), map, storage);
    const skipParam = params.get('skip_intro');
    if (skipParam === '1' || skipParam === '0') return { solo: true, map, skipIntro: skipParam === '1', ...withRules, ...withLocal };
    return { solo: true, map, ...withRules, ...withLocal };
  }
  if (params.get('mode') !== 'mp' || !['host', 'join', 'classes', 'prestige'].includes(kind)) return null;
  if (kind === 'prestige') return { kind, map: '', from: wholeNumber(params.get('from')), rev: wholeNumber(params.get('rev')) };
  const map = params.get('map') || 'mp_nuked';
  const gametype = params.get('gametype') || 'tdm';
  const difficulty = params.get('bot_difficulty') || 'normal';
  const whole = (name, low, high) => Math.max(low, Math.min(high, Math.trunc(Number(params.get(name))) || low));
  const players = Math.max(whole('players', 1, MAX_PLAYERS), localPlayers);
  return {
    kind,
    map: NAME.test(map) ? map : 'mp_nuked',
    gametype: NAME.test(gametype) ? gametype : 'tdm',
    difficulty: DIFFICULTIES.has(difficulty) ? difficulty : 'normal',
    bots: whole('bots', 0, MAX_PLAYERS - players),
    players,
    ...withLocal,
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

const botWords = ({ bots }) => (bots ? `${bots} bot${bots === 1 ? '' : 's'}` : 'no bots');

export const matchLine = (match) => [mapName(match.map), modeName(match.gametype), botWords(match)].filter(Boolean).join(', ');

export function hostCommands(match) {
  const { friends, enemies } = botTeams(match);
  return [
    ...systemLinkCommands(match),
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

function asText(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

export function writeProgress(storage, bytes, key = PROGRESS_KEY) {
  const saved = asText(bytes);
  storage.setItem(key, saved);
  return saved;
}

const signedInAs = (token) => {
  try {
    return JSON.parse(atob(token.split('.')[2].replace(/-/g, '+').replace(/_/g, '/'))).sub || '';
  } catch {
    return '';
  }
};

const holdsNothing = (text) => isBlank(readProgress({ getItem: () => text }));

// The browser copy is newer only while it still carries the account's revision, or while the account still holds what this
// browser last sent. Otherwise another device played since.
// A save the game cannot have reached from the last good ones by playing is never written.
export async function openProgress({
  storage,
  token = '',
  ranked = false,
  profileUrl = ranked ? RANKED_PROFILE_URL : PROFILE_URL,
  storagePrefix = ranked ? RANKED_PROGRESS_KEY : PROGRESS_KEY,
  say = () => {},
  report = () => {},
  request = (options) => fetch(profileUrl, options),
}) {
  const headers = { 'x-profile-token': token };
  let key = storagePrefix;
  let rev = null;
  let uploaded = '';
  let inAccount = null;
  let stopped = false;
  let full = false;
  let current = true;
  const put = (name, text) => {
    try {
      storage.setItem(name, text);
      return true;
    } catch {
      if (!full) say(BROWSER_FULL);
      full = true;
      return false;
    }
  };
  const refuse = (problem, kept, next) => report(`save refused (${problem}): ${saveTotals(kept)}, then ${saveTotals(next)}`);
  const stop = (...facts) => {
    stopped = true;
    say(NOT_SAVED);
    refuse(...facts);
  };
  const account = async () => {
    const reply = await request({ headers, signal: AbortSignal.timeout(REPLY_MS) });
    if (!reply.ok) throw new Error(`profile ${reply.status}`);
    const saved = await reply.json();
    return { ...saved, text: saved.files?.[PROGRESS_FILE] || '' };
  };
  const keyOf = `${storagePrefix}:key:${signedInAs(token)}`;
  if (token) {
    try {
      const saved = await account();
      key = `${storagePrefix}:${saved.user_key}`;
      put(keyOf, key);
      rev = saved.rev;
      uploaded = holdsNothing(saved.text) ? '' : saved.text;
      inAccount = readSave({ [PROGRESS_FILE]: uploaded });
      const newer = storage.getItem(`${key}:rev`) === String(rev) || storage.getItem(`${key}:sent`) === uploaded;
      current = !inAccount || newer || put(key, uploaded);
      if (current && (inAccount || !uploaded)) put(`${key}:rev`, String(rev));
    } catch {
      key = storage.getItem(keyOf) || key;
      say('could not reach your account, so this rank stays in this browser');
    }
  }
  if (holdsNothing(storage.getItem(key))) put(key, '');
  // Every tab of this browser shares the stored save. The first tab to save goes on; a tab that finds a save it did not write stops.
  let kept = storage.getItem(key) || '';
  let own = current ? kept : uploaded;
  let elsewhere = false;
  const playedElsewhere = () => {
    elsewhere = true;
    say(ELSEWHERE);
  };
  const inBrowser = readSave({ [PROGRESS_FILE]: own });
  let first = inBrowser;
  let last = inBrowser;
  if ((uploaded && !inAccount) || (!uploaded && own && !inBrowser)) {
    stop('unreadable', inAccount, inBrowser);
  } else if (inAccount) {
    const problem = laterProblem(inAccount, inBrowser);
    if (problem) {
      refuse(problem, inAccount, inBrowser);
      put(`${key}:refused`, own);
      if (put(key, uploaded)) kept = uploaded;
      own = uploaded;
      first = inAccount;
      last = inAccount;
    }
  }

  let newest = () => {};
  let sending = null;
  // What was sent when no answer came back. The account may have it.
  let unanswered = '';
  // The browser copy counts as newer through these two, so they stay as they are while it could not be written.
  const mark = (name, text) => { if (!full) put(`${key}:${name}`, text); };
  const keep = (text, now) => {
    rev = now;
    uploaded = text;
    inAccount = readSave({ [PROGRESS_FILE]: text });
    mark('rev', String(rev));
  };
  const send = async (closing) => {
    const text = own;
    if (stopped || elsewhere || rev === null || text === uploaded) return;
    try {
      if (unanswered) {
        const now = await account();
        if (now.text === unanswered) keep(now.text, now.rev);
        unanswered = '';
        if (text === uploaded) return;
      }
      mark('sent', text);
      const reply = await request({
        method: 'PUT',
        ...(closing ? { keepalive: true } : { signal: AbortSignal.timeout(REPLY_MS) }),
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ base_rev: rev, files: { [PROGRESS_FILE]: text } }),
      });
      if (reply.status === 409) playedElsewhere();
      else if (reply.ok) keep(text, (await reply.json()).rev);
      else if (reply.status >= 500) unanswered ||= text;
    } catch {
      unanswered ||= text;
    }
  };

  return {
    read: () => readProgress({ getItem: () => own }),
    stopped: () => stopped,
    reached: () => rev !== null,
    inAccount: (at = rev) => rev === at && own === uploaded,
    elsewhere: () => elsewhere,
    // Calls this before each upload, to write what the game saved since the last look.
    follow(save) { newest = save; },
    write(bytes) {
      if (stopped || elsewhere) return;
      const next = asSave(bytes);
      const wrong = [[last, saveProblem], [first, recordProblem], [inAccount, recordProblem]].find(([kept, problem]) => kept && problem(kept, next));
      if (wrong) {
        const [kept, problem] = wrong;
        stop(problem(kept, next), kept, next);
        return;
      }
      if (!next) return;
      const stored = storage.getItem(key);
      if (stored && stored !== kept) {
        playedElsewhere();
        return;
      }
      first ??= next;
      last = next;
      own = asText(next);
      full = !put(key, own);
      if (!full) kept = own;
    },
    // A closing or hidden page cannot wait. What it could not send is in the browser, for the next visit.
    async upload(closing = false) {
      try {
        newest();
      } catch {
        newest = () => {};
      }
      if (closing && (sending || unanswered)) return;
      while (sending) await sending;
      sending = send(closing);
      await sending;
      sending = null;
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
const NO_SCORE = { check: nothing, leave: nothing, next: nothing, wait: nothing, close: nothing, showing: nothing, pressed: nothing, waitingToSpawn: nothing, hold: nothing };
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

export function readSeenIntros(storage, key = SEEN_INTROS_KEY) {
  try {
    const parsed = JSON.parse(storage?.getItem?.(key) || '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((m) => ZOMBIES_MAP.test(m)) : []);
  } catch {
    return new Set();
  }
}

export function markIntroSeen(storage, map, key = SEEN_INTROS_KEY) {
  if (!storage?.setItem || !ZOMBIES_MAP.test(map || '')) return;
  const seen = readSeenIntros(storage, key);
  if (seen.has(map)) return;
  seen.add(map);
  try { storage.setItem(key, JSON.stringify([...seen])); } catch { /* private mode */ }
}

function readDvar(game, name) {
  if (!game._rex_bo1_dvar_query || !game._rex_bo1_dvar_char) return null;
  for (const char of name) game._rex_bo1_cmd_char(char.charCodeAt(0));
  return Array.from({ length: game._rex_bo1_dvar_query() }, (_, i) => String.fromCharCode(game._rex_bo1_dvar_char(i))).join('');
}

function commandRunner(game) {
  return (line) => {
    for (const char of line) game._rex_bo1_cmd_char(char.charCodeAt(0));
    game._rex_bo1_cmd_char(0);
  };
}

export function zombiesHostCommands(match) {
  return [
    ...zombiesLinkCommands(match),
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
  const notice = () => readDvar(game, 'com_errorMessage') || '';
  // The game stays on an error notice until its text is gone, then returns to the menus by itself. A map that starts loading
  // on top of a notice stops the game, and the host can start the next one at any moment, so the notice goes at once.
  // A guest who is slow to get back can find the next game already running, and so can anyone whose map loads very slowly.
  const settledInMenus = async (started) => {
    let settled = 0;
    let noticed = 0;
    return until(() => {
      const text = notice();
      if (text) {
        if (!noticed) {
          say(`${text}. Going back to the menus`);
          run('set com_errorMessage ""');
        }
        noticed = (noticed + 1) % NOTICE_CHECKS;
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
    let restarted = false;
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
      const again = hosting && score.showing() && score.pressed();
      if (again && !restarted) {
        run('fast_restart');
        say('starting a new game');
      } else if (restarted && !again) {
        say('in the game');
      }
      restarted = again;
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
    if (!started) ruleCommands([]).forEach(run);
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
        return count >= match.players || (count > 0 && score.pressed()) || notice();
      }, kept ? SEARCH_CHECKS : patience);
      if (!running()) return;
      if (notice()) continue;
      const count = game._rex_bo1_party_count();
      if (!count) {
        say('the room did not open, trying again');
        continue;
      }
      say(`starting with ${friends(count)}`);
      ZOMBIES_START.forEach(run);
    } else if (inMenus()) {
      if (!kept) {
        zombiesLinkCommands(match).forEach(run);
        say('looking for the host');
      }
      let refused = false;
      let answering = false;
      for (let search = 0; running() && !refused && !game._rex_bo1_party_count(); search += 1) {
        if (!answering) game._rex_bo1_join_begin();
        await until(() => game._rex_bo1_party_count() > 0 || notice(), SEARCH_CHECKS);
        refused = Boolean(notice());
        // A search that has found the host waits for its answer. Another search on top would join again during the game.
        answering = !answering && !game._rex_bo1_join_searching();
        if (!refused && game._rex_bo1_party_count() > 0) break;
        say('no open game yet. You join as soon as the host opens one');
        if (!search && !score.showing()) score.wait('Waiting for your friends', 'You get in as soon as the host has a game open for you. Keep this page open.');
      }
      if (!running()) return;
      // The host was just starting. The refusal leaves a notice, and joining on top of it stops the game: the join closes the
      // notice, and the game then goes back to its menus while the map is loading.
      if (refused) {
        run('set com_errorMessage ""');
        await until(() => !notice(), NOTICE_CHECKS);
        continue;
      }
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
async function runZombiesAlone(game, match, { score, say, sleep, running, storage = null, pressSkip = null, bootMark = () => {}, thawing = nothing }) {
  const run = commandRunner(game);
  const inMenus = () => game._rex_bo1_in_menus?.() === 1 && game._rex_bo1_client_state() >= IN_MATCH;
  const inGame = () => game._rex_bo1_in_menus?.() === 0 && game._rex_bo1_client_state() >= IN_MATCH;
  const frames = () => game._rex_webgpu_presented_frames?.() ?? 0;
  const shouldSkip = () => match.skipIntro === true || (match.skipIntro !== false && readSeenIntros(storage).has(match.map));
  const onTargetMap = (startFrames) => {
    if (inMenus() || inGame()) return false;
    const currentMap = readDvar(game, 'mapname');
    if (currentMap !== null) return currentMap === match.map;
    return frames() > startFrames;
  };
  let settled = 0;
  let playing = 0;
  let entered = false;
  let skipTicks = 0;
  let skipPresses = 0;
  let startFrames = frames();
  let waited = 0;
  let loading = false;
  const oldNotice = readDvar(game, 'com_errorMessage');
  // Before the map is up, the game goes back to its menus or shows a notice when it cannot load it.
  const problem = () => {
    const notice = readDvar(game, 'com_errorMessage');
    if (notice && notice !== oldNotice) return `The game could not load this map: ${notice}`;
    loading ||= !inMenus() && readDvar(game, 'mapname') === match.map;
    if (loading && settled > MENU_SETTLE_CHECKS) return 'The game could not load this map.';
    return waited >= SOLO_LOAD_LIMIT_MS ? 'This map takes too long to load. Check your connection, then try again.' : '';
  };
  // The game empties its line when a map starts, so nothing is dropped before it has written one in this game.
  let written = '';
  const keepRun = () => {
    if (!match.keepsRun) return;
    const line = readDvar(game, 'bo1zm_snap') || '';
    if (score.showing()) writeSoloRun(storage, match.map, '');
    else if (line !== written && (!line || checkpointRound(line, match.map))) writeSoloRun(storage, match.map, line);
    written = line;
  };
  const splitscreenSetup = () => {
    const local = match.localPlayers || 1;
    if (local <= 1) return;
    [
      'splitscreen 1',
      'systemlink 0',
      `party_maxlocalplayers ${local}`,
      `splitscreen_playerCount ${local}`,
      'exec default_splitscreen.cfg',
    ].forEach(run);
  };
  ruleCommands(match.rules, match.map).forEach(run);
  splitscreenSetup();
  if (match.resume) run(`set bo1zm_resume ${match.resume}`);
  run(`map ${match.map}`);
  bootMark('map-sent', match.map);
  say('starting your map');
  while (running()) {
    const step = playing < 2 && !settled ? SOLO_LOAD_CHECK_MS : LOBBY_CHECK_MS;
    await sleep(step);
    if (!thawing()) waited += step;
    score.check();
    settled = inMenus() ? settled + 1 : 0;
    playing = inGame() ? playing + 1 : 0;
    if (!entered && playing > 0) {
      entered = true;
      markIntroSeen(storage, match.map);
      if (skipPresses > 0) bootMark('intro-skip', `${match.map} presses=${skipPresses}`);
      bootMark('in-game', match.map);
    } else if (!entered && pressSkip && game._rex_bo1_in_menus && shouldSkip() && onTargetMap(startFrames)) {
      if (skipTicks % SKIP_PRESS_STEPS === 0) {
        skipPresses += 1;
        await pressSkip();
      }
      skipTicks += 1;
    }
    if (!entered) {
      const why = problem();
      if (why) return { problem: why };
    }
    if (playing === 2) say('in the game');
    if (settled > MENU_SETTLE_CHECKS) score.leave();
    if (entered) keepRun();
    if (!score.showing()) continue;
    if (!settled) score.hold(!score.pressed());
    if (!score.pressed()) continue;
    score.close();
    const fromMenus = settled > 0;
    ruleCommands(match.rules, match.map).forEach(run);
    if (fromMenus) splitscreenSetup();
    run(fromMenus ? `map ${match.map}` : 'fast_restart');
    say('starting a new game');
    playing = 0;
    if (fromMenus) {
      entered = false;
      skipTicks = 0;
      skipPresses = 0;
      startFrames = frames();
      waited = 0;
      loading = false;
    }
    await sleep(LOBBY_CHECK_MS);
  }
}

// The game's own reset takes the rank away at any level, so everything is checked before it runs.
async function runPrestige({ game, match, progress, run, read, save, sleep }) {
  const fail = (why) => ({ problem: `${why} Your rank is as it was.` });
  const canSave = () => !progress.stopped() && !progress.elsewhere();
  if (!progress.reached()) return fail('Your account could not be reached.');
  if (!game._rex_bo1_progress_version() || !canSave()) return fail('Your rank could not be loaded.');
  if (!hasPrestiged(read(), match.from)) {
    if (!progress.inAccount(match.rev)) return { problem: RANK_MOVED };
    if (!canPrestige(read()) || rankOf(read()).prestige !== match.from) return fail('This rank cannot enter the next Prestige.');
    CLASSES.forEach(run);
    await sleep(PRESTIGE_MENU_MS);
    if (game._rex_bo1_client_state() >= CONNECTING) return fail('A match was starting.');
    run('exec mp/prestige_reset.cfg');
    let steady = 0;
    for (let waited = 0; waited < PRESTIGE_WAIT_MS && steady < PRESTIGE_STEADY_STEPS; waited += STEP_MS) {
      await sleep(STEP_MS);
      steady = hasPrestiged(read(), match.from) ? steady + 1 : 0;
    }
    if (steady < PRESTIGE_STEADY_STEPS) return fail('The game did not start your next Prestige.');
  }
  save();
  if (progress.stopped()) return fail('Your new rank could not be saved.');
  for (let sends = 0; sends < PRESTIGE_SENDS && canSave() && !progress.inAccount(); sends += 1) {
    if (sends) await sleep(PRESTIGE_MENU_MS);
    await progress.upload();
  }
  if (progress.elsewhere()) return { problem: RANK_MOVED };
  if (progress.inAccount()) return {};
  return { problem: `You are Prestige ${match.from + 1} in this browser, but your account could not be reached. It is sent the next time you play here.` };
}

export async function runMatch(game, match, {
  progress,
  after = NO_PANEL,
  results = NO_RESULTS,
  score = NO_SCORE,
  say = () => {},
  sleep = pause,
  running = () => true,
  storage = null,
  pressSkip = null,
  bootMark = () => {},
  thawing = nothing,
  roomState = null,
  prefetchMap = null,
  onModeChange = null,
}) {
  const run = commandRunner(game);
  if (match.solo) return runZombiesAlone(game, match, { score, say, sleep, running, storage, pressSkip, bootMark, thawing });
  if (match.zombies) {
    await runZombiesRoom(game, match, { score, say, sleep, running });
    return undefined;
  }

  const size = game._rex_bo1_progress_size();
  const saved = progress.read();
  if (saved.length === size) saved.forEach((byte, i) => game._rex_bo1_progress_put(i, byte));
  game._rex_bo1_progress_begin();
  let version = 0;
  let latest = null;
  const read = () => Uint8Array.from({ length: size }, (_, i) => game._rex_bo1_progress_get(i));
  const save = () => {
    const now = game._rex_bo1_progress_version();
    if (now === version) return false;
    latest = read();
    progress.write(latest);
    version = now;
    return true;
  };
  if (match.kind !== 'prestige') progress.follow?.(save);
  for (let waited = 0; waited < LOAD_WAIT_MS && !game._rex_bo1_progress_version(); waited += STEP_MS) await sleep(STEP_MS);
  if (match.kind === 'prestige') {
    return runPrestige({ game, match, progress, run, read, save, sleep });
  }
  if (!game._rex_bo1_progress_version()) say('your rank did not load, so this match will not count');

  let current = { ...match };
  let prefetchedMap = current.map;
  const host = () => {
    hostCommands(current).forEach(run);
    say(matchLine(current));
  };
  // A friend plays what the host started, which can differ from what the lobby said. The game's setting counts for a friend
  // once it is seen to follow the host.
  let typeBefore = null;
  let follows = match.kind === 'host';
  const playedNow = () => {
    const map = readDvar(game, 'mapname') || '';
    const gametype = readDvar(game, 'g_gametype');
    follows ||= Boolean(typeBefore && gametype && gametype !== typeBefore);
    return {
      map: MULTIPLAYER_MAP.test(map) ? map : current.map,
      gametype: follows && modeName(gametype) ? gametype : current.gametype,
    };
  };
  const syncRoom = async () => {
    if (!roomState) return false;
    let latestRoom;
    try {
      latestRoom = await roomState();
    } catch {
      return false;
    }
    if (!latestRoom || typeof latestRoom !== 'object') return false;
    const s = latestRoom.settings || latestRoom;
    const nextMode = latestRoom.mode || s.mode || 'mp';
    if (nextMode !== 'mp') {
      say('switching to Zombies');
      after.close();
      await progress.upload();
      onModeChange?.(latestRoom);
      return true;
    }
    const nextMap = MULTIPLAYER_MAP.test(s.map || '') ? s.map : current.map;
    const nextGametype = NAME.test(s.gametype || '') && modeName(s.gametype) ? s.gametype : current.gametype;
    const rawDifficulty = s.bot_difficulty || s.difficulty;
    const nextDifficulty = DIFFICULTIES.has(rawDifficulty) ? rawDifficulty : current.difficulty;
    const rawPlayers = Number(latestRoom.total_human_players ?? s.players);
    const nextPlayers = Number.isFinite(rawPlayers) && rawPlayers >= 1
      ? Math.max(current.localPlayers || 1, Math.min(MAX_PLAYERS, Math.trunc(rawPlayers)))
      : current.players;
    const nextBots = typeof s.bots === 'number' && Number.isFinite(s.bots)
      ? Math.max(0, Math.min(MAX_PLAYERS - nextPlayers, Math.trunc(s.bots)))
      : current.bots;
    const changed = nextMap !== current.map
      || nextGametype !== current.gametype
      || nextBots !== current.bots
      || nextDifficulty !== current.difficulty
      || nextPlayers !== current.players;
    if (changed) {
      current = { ...current, map: nextMap, gametype: nextGametype, bots: nextBots, difficulty: nextDifficulty, players: nextPlayers };
      if (nextMap !== prefetchedMap) {
        prefetchedMap = nextMap;
        prefetchMap?.(nextMap);
      }
      after.nextMatch?.(current);
      say(`next match: ${matchLine(current)}`);
    }
    return false;
  };
  const join = (text) => {
    typeBefore = null;
    [...systemLinkCommands(match), ...COMBAT_TRAINING].forEach(run);
    game._rex_bo1_join_begin();
    say(text);
  };
  if (match.kind === 'classes') EDITOR.forEach(run);
  else if (match.kind === 'host') host();
  else join('looking for the host');
  if (progress.stopped?.()) say(NOT_SAVED);

  const frames = () => game._rex_webgpu_presented_frames?.() ?? 0;
  let drawn = 0;
  let steady = 0;
  let playing = false;
  let resting = false;
  let before = null;
  let result = null;
  let seen = null;
  let played = match;
  let dropped = false;
  const noticeDrop = () => {
    if (match.kind === 'join' && playing && !resting) dropped ||= DROPPED.test(readDvar(game, 'com_errorMessage') || '');
  };
  const report = () => {
    const about = { seen, gametype: played.gametype, dropped };
    if (progress.stopped?.()) {
      after.show(null, null, { ...about, saved: NOT_SAVED });
      return;
    }
    const facts = before && latest ? matchResult(before, latest, played.gametype, dropped) : null;
    const sending = facts && result?.end(facts);
    const [ended, from, to] = [result, before, latest];
    if (progress.elsewhere?.()) {
      after.show(from, to, { ...about, saved: ELSEWHERE });
      return;
    }
    after.show(from, to, { ...about, saved: sending ? undefined : false });
    sending?.then((saved) => {
      if (resting && ended === result && to === latest) after.show(from, to, { ...about, saved });
    });
  };
  let ending = null;
  let heard = 0;
  let quiet = 0;
  const listen = () => {
    const now = match.kind === 'join' ? lastUpdate(game) : 0;
    if (!now || game._rex_bo1_client_state() < IN_MATCH) return;
    quiet = now === heard ? quiet + 1 : 0;
    heard = now;
  };
  // Without this the game waits for a host who has left a finished match, and then says the connection was lost.
  const leftFinished = () => {
    listen();
    if (!ending) return false;
    if (ending.left) return game._rex_bo1_client_state() < CONNECTING;
    if (quiet >= HOST_GONE_STEPS) {
      ending.left = true;
      run('disconnect');
    }
    return false;
  };
  let idle = 0;
  let checks = 0;
  while (running()) {
    for (let waited = 0; waited < CHECK_MS && !after.skipped() && !leftFinished(); waited += STEP_MS) {
      await sleep(STEP_MS);
      noticeDrop();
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
        before = latest;
        played = playedNow();
        bootMark('in-game', played.map);
        result = results.start(played);
        heard = 0;
        quiet = 0;
        seen = null;
        dropped = false;
        if (readDvar(game, 'com_errorMessage')) run('set com_errorMessage ""');
        steady = 0;
        run('set cl_timeout 60');
        say('in the match');
      } else if (playing) {
        const now = frames();
        steady = now - drawn >= STEADY_FRAMES ? steady + 1 : 0;
        if (steady === STEADY_MATCH_CHECKS) run('set cl_timeout 10');
      }
      drawn = frames();
      if (state >= IN_MATCH) seen = readBoard(game) || seen;
      if (match.kind === 'join' && playing && finishedAnother(before, latest) && !ending) {
        ending = { left: false };
        quiet = 0;
      }
      continue;
    }
    ending = null;
    typeBefore ??= readDvar(game, 'g_gametype');
    if (playing && !resting) {
      resting = true;
      // A friend who leaves by themselves hears the host until the end.
      dropped ||= quiet >= HOST_GONE_STEPS;
      report();
      progress.upload();
      after.open(match.kind === 'host' ? (NEXT_MATCH_CHECKS * CHECK_MS) / 1000 : null);
      if (await syncRoom()) return;
    } else if (resting) {
      if (saved) report();
      if (await syncRoom()) return;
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
