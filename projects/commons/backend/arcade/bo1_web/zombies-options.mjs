// Custom rules for Black Ops 1 Classic Zombies (Kino der Toten and Five).
// Stock options use the game's built-in mutator and blocker dvars (no sv_cheats, applied on host for all players).
// Extended options use the shared bo1zm_* script-patch dvars when present in the engine build.

export const DEAD_OPS = 'zombietron';

const SV_CHEATS_PTR = 0x835a746c;
const DVAR_VALUE = 24;
const MAX_RULE_TEXT = 64;

export const STOCK_START_ROUNDS = Object.freeze([1, 5]);
export const ALL_START_ROUNDS = Object.freeze([1, 5, 10, 20]);
export const START_POINTS = Object.freeze([500, 2000, 5000]);
export const ZOMBIE_SPEEDS = Object.freeze(['normal', 'slow', 'fast']);
export const ROUND_LIMITS = Object.freeze([0, 10, 20]);

const SPEED_DVAR = Object.freeze({ normal: 0, slow: -1, fast: 1 });

export const DEFAULT_ZOMBIES_OPTIONS = Object.freeze({
  startRound: 1,
  headshotsOnly: false,
  noPowerups: false,
  doublePoints: false,
  oneHitDown: false,
  noPerks: false,
  freeDoors: false,
  startPoints: 500,
  allPerks: false,
  zombieSpeed: 'normal',
  roundLimit: 0,
});

export const ZOMBIES_OPTION_DEFS = Object.freeze([
  { key: 'startRound', param: 'z_round', label: 'Start round', stock: true, guests: true, dvar: 'mutator_quickStart' },
  { key: 'headshotsOnly', param: 'z_hs', label: 'Headshots only', stock: true, guests: true, dvar: 'mutator_headshotsOnly' },
  { key: 'noPowerups', param: 'z_nopower', label: 'No power-ups', stock: true, guests: true, dvar: 'mutator_noPowerups' },
  { key: 'doublePoints', param: 'z_2x', label: 'Double points', stock: true, guests: true, dvar: 'mutator_doubleMoney' },
  { key: 'oneHitDown', param: 'z_1hit', label: 'One-hit down', stock: true, guests: true, dvar: 'mutator_susceptible' },
  { key: 'noPerks', param: 'z_noperks', label: 'No perks', stock: true, guests: true, dvar: 'mutator_noPerks' },
  { key: 'freeDoors', param: 'z_doors', label: 'Free doors', stock: true, guests: true, dvar: 'zombie_unlock_all' },
  { key: 'startPoints', param: 'z_pts', label: 'Starting points', stock: false, guests: true, dvar: 'bo1zm_start_points' },
  { key: 'allPerks', param: 'z_perks', label: 'All perks', stock: false, guests: true, dvar: 'bo1zm_all_perks' },
  { key: 'zombieSpeed', param: 'z_speed', label: 'Zombie speed', stock: false, guests: true, dvar: 'bo1zm_zombie_speed' },
  { key: 'roundLimit', param: 'z_limit', label: 'Round limit', stock: false, guests: true, dvar: 'bo1zm_round_limit' },
]);

const FLAG = (value) => value === true || value === 1 || value === '1' || value === 'true';

export function supportsZombiesOptions(map) {
  return typeof map === 'string' && map.startsWith('zombie') && map !== DEAD_OPS;
}

export function normalizeZombiesOptions(raw = null, { patched = true } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rounds = patched ? ALL_START_ROUNDS : STOCK_START_ROUNDS;
  const parsedRound = Number(src.startRound);
  const startRound = rounds.includes(parsedRound) ? parsedRound : 1;
  const parsedPoints = Number(src.startPoints);
  const startPoints = patched && START_POINTS.includes(parsedPoints) ? parsedPoints : 500;
  const zombieSpeed = patched && ZOMBIE_SPEEDS.includes(src.zombieSpeed) ? src.zombieSpeed : 'normal';
  const parsedLimit = Number(src.roundLimit);
  const roundLimit = patched && ROUND_LIMITS.includes(parsedLimit) ? parsedLimit : 0;

  return {
    startRound,
    headshotsOnly: FLAG(src.headshotsOnly),
    noPowerups: FLAG(src.noPowerups),
    doublePoints: FLAG(src.doublePoints),
    oneHitDown: FLAG(src.oneHitDown),
    noPerks: FLAG(src.noPerks),
    freeDoors: FLAG(src.freeDoors),
    startPoints,
    allPerks: patched && FLAG(src.allPerks) && !FLAG(src.noPerks),
    zombieSpeed,
    roundLimit,
  };
}

export function isCustomZombiesGame(options) {
  const clean = normalizeZombiesOptions(options);
  return Object.keys(DEFAULT_ZOMBIES_OPTIONS).some((key) => clean[key] !== DEFAULT_ZOMBIES_OPTIONS[key]);
}

export function activeZombiesOptionLabels(options) {
  const clean = normalizeZombiesOptions(options);
  const tags = [];
  if (clean.startRound !== 1) tags.push(`round ${clean.startRound}`);
  if (clean.startPoints !== 500) tags.push(`${clean.startPoints} pts`);
  if (clean.allPerks) tags.push('all perks');
  if (clean.zombieSpeed !== 'normal') tags.push(`${clean.zombieSpeed} zombies`);
  if (clean.headshotsOnly) tags.push('headshots only');
  if (clean.noPowerups) tags.push('no power-ups');
  if (clean.doublePoints) tags.push('double points');
  if (clean.oneHitDown) tags.push('one-hit down');
  if (clean.noPerks) tags.push('no perks');
  if (clean.freeDoors) tags.push('free doors');
  if (clean.roundLimit > 0) tags.push(`limit ${clean.roundLimit}`);
  return tags;
}

export function summarizeZombiesOptions(options) {
  const text = activeZombiesOptionLabels(options).join(', ');
  if (text.length <= MAX_RULE_TEXT) return text;
  return `${text.slice(0, MAX_RULE_TEXT - 1).trimEnd()}…`;
}

export function optionsFromParams(params, opts = {}) {
  const search = params instanceof URLSearchParams ? params : new URLSearchParams(params || '');
  return normalizeZombiesOptions({
    startRound: search.get('z_round'),
    headshotsOnly: search.get('z_hs'),
    noPowerups: search.get('z_nopower'),
    doublePoints: search.get('z_2x'),
    oneHitDown: search.get('z_1hit'),
    noPerks: search.get('z_noperks'),
    freeDoors: search.get('z_doors'),
    startPoints: search.get('z_pts'),
    allPerks: search.get('z_perks'),
    zombieSpeed: search.get('z_speed'),
    roundLimit: search.get('z_limit'),
  }, opts);
}

export function appendOptionsParams(searchParams, options, opts = {}) {
  const clean = normalizeZombiesOptions(options, opts);
  for (const { param } of ZOMBIES_OPTION_DEFS) searchParams.delete(param);
  if (clean.startRound !== 1) searchParams.set('z_round', String(clean.startRound));
  if (clean.headshotsOnly) searchParams.set('z_hs', '1');
  if (clean.noPowerups) searchParams.set('z_nopower', '1');
  if (clean.doublePoints) searchParams.set('z_2x', '1');
  if (clean.oneHitDown) searchParams.set('z_1hit', '1');
  if (clean.noPerks) searchParams.set('z_noperks', '1');
  if (clean.freeDoors) searchParams.set('z_doors', '1');
  if (clean.startPoints !== 500) searchParams.set('z_pts', String(clean.startPoints));
  if (clean.allPerks) searchParams.set('z_perks', '1');
  if (clean.zombieSpeed !== 'normal') searchParams.set('z_speed', clean.zombieSpeed);
  if (clean.roundLimit > 0) searchParams.set('z_limit', String(clean.roundLimit));
  return searchParams;
}

// Always resets every option dvar to 0/default when off so an earlier custom game never leaks into a standard match.
export function zombiesOptionCommands(options, { includePatched = true } = {}) {
  const clean = normalizeZombiesOptions(options, { patched: includePatched });
  const commands = [
    `set mutator_quickStart ${clean.startRound === 5 ? 1 : 0}`,
    `set mutator_headshotsOnly ${clean.headshotsOnly ? 1 : 0}`,
    `set mutator_noPowerups ${clean.noPowerups ? 1 : 0}`,
    `set mutator_doubleMoney ${clean.doublePoints ? 1 : 0}`,
    `set mutator_susceptible ${clean.oneHitDown ? 1 : 0}`,
    `set mutator_noPerks ${clean.noPerks ? 1 : 0}`,
    `set zombie_unlock_all ${clean.freeDoors ? 1 : 0}`,
  ];
  if (includePatched) {
    commands.push(
      `set bo1zm_start_round ${clean.startRound > 1 ? clean.startRound : 0}`,
      `set bo1zm_start_points ${clean.startPoints !== 500 ? clean.startPoints : 0}`,
      `set bo1zm_all_perks ${clean.allPerks ? 1 : 0}`,
      `set bo1zm_zombie_speed ${SPEED_DVAR[clean.zombieSpeed]}`,
      `set bo1zm_round_limit ${clean.roundLimit}`,
    );
  }
  return commands;
}

export function sendCommand(game, line) {
  if (!game?._rex_bo1_cmd_char || !line) return false;
  for (let i = 0; i < line.length; i += 1) game._rex_bo1_cmd_char(line.charCodeAt(i));
  game._rex_bo1_cmd_char(0);
  return true;
}

export function queryDvar(game, name) {
  if (!game?._rex_bo1_cmd_char || !game?._rex_bo1_dvar_query || !game?._rex_bo1_dvar_char || !name) return '';
  for (let i = 0; i < name.length; i += 1) game._rex_bo1_cmd_char(name.charCodeAt(i));
  const length = Number(game._rex_bo1_dvar_query()) || 0;
  let value = '';
  for (let i = 0; i < length; i += 1) value += String.fromCharCode(game._rex_bo1_dvar_char(i));
  return value;
}

export function applyZombiesOptions(game, options, opts = {}) {
  const commands = zombiesOptionCommands(options, opts);
  if (!game?._rex_bo1_cmd_char) return [];
  for (const line of commands) sendCommand(game, line);
  return commands;
}

// Writes sv_cheats directly in guest memory (like holdGame in zombies.mjs) for cheat-flagged dvars in co-op.
export function setCheatsFlag(game, enabled, heap = () => globalThis.HEAPU8) {
  const bytes = heap();
  if (!bytes || !game?._rex_bo1_guest_ptr) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (address, size) => {
    const place = address ? Number(game._rex_bo1_guest_ptr(address >>> 0)) : 0;
    return place > 0 && place + size <= bytes.byteLength ? place : 0;
  };
  const ptrPlace = at(SV_CHEATS_PTR, 4);
  const dvar = ptrPlace ? view.getUint32(ptrPlace) : 0;
  const valuePlace = dvar ? at(dvar + DVAR_VALUE, 1) : 0;
  if (!valuePlace) return false;
  bytes[valuePlace] = enabled ? 1 : 0;
  return true;
}

export function shouldRecordBest(options, joined = 0) {
  return !joined && !isCustomZombiesGame(options);
}

// Removes extras.round so the match API saves the run in history without counting it in best_by_map.
export function markCustomResult(facts, options) {
  if (!facts || !isCustomZombiesGame(options)) return facts;
  const extras = { ...(facts.extras || {}) };
  const reached = extras.round || extras.last_round || 0;
  delete extras.round;
  extras.custom = true;
  if (reached > 0) extras.last_round = reached;
  const summary = summarizeZombiesOptions(options);
  if (summary) extras.custom_rules = summary;
  return { ...facts, extras };
}

export function customStandingNote(options) {
  if (!isCustomZombiesGame(options)) return '';
  const summary = summarizeZombiesOptions(options);
  return `Custom game (${summary}), so this game is not counted as a best round.`;
}
