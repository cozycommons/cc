export const DEAD_OPS = 'zombietron';

const STORAGE_KEY = 'arcade.bo1.zm_rules';
const MAX_RULE_TEXT = 64;

export const ZOMBIES_RULES = Object.freeze([
  { key: 'round5', label: 'Start at round 5', dvar: 'mutator_quickStart' },
  { key: 'headshotsOnly', label: 'Headshots only', dvar: 'mutator_headshotsOnly' },
  { key: 'noPowerups', label: 'No power-ups', dvar: 'mutator_noPowerups' },
  { key: 'doublePoints', label: 'Double points', dvar: 'mutator_doubleMoney' },
  { key: 'oneHitDown', label: 'One-hit down', dvar: 'mutator_susceptible' },
  { key: 'freeDoors', label: 'Free doors', dvar: 'zombie_unlock_all', positiveInt: true },
]);

const BY_KEY = new Map(ZOMBIES_RULES.map((rule) => [rule.key, rule]));

export function supportsZombiesOptions(map) {
  return typeof map === 'string' && map.startsWith('zombie') && map !== DEAD_OPS;
}

export function normalizeRules(raw, map) {
  if (map !== undefined && !supportsZombiesOptions(map)) return [];
  const list = Array.isArray(raw) ? raw : [];
  const picked = new Set(list.filter((key) => BY_KEY.has(key)));
  return ZOMBIES_RULES.map((rule) => rule.key).filter((key) => picked.has(key));
}

export function rulesFromParams(params, map) {
  const search = params instanceof URLSearchParams ? params : new URLSearchParams(params || '');
  const raw = search.get('rules');
  return raw ? normalizeRules(raw.split(','), map) : [];
}

export function appendRulesParam(searchParams, rules, map) {
  const clean = normalizeRules(rules, map);
  if (clean.length) searchParams.set('rules', clean.join(','));
  else searchParams.delete('rules');
  return searchParams;
}

export function ruleCommands(rules, map) {
  const on = new Set(normalizeRules(rules, map));
  return ZOMBIES_RULES.map(({ key, dvar }) => `set ${dvar} ${on.has(key) ? 1 : 0}`);
}

export function queryDvar(game, name) {
  if (!game?._rex_bo1_cmd_char || !game?._rex_bo1_dvar_query || !game?._rex_bo1_dvar_char || !name) return null;
  for (const char of name) game._rex_bo1_cmd_char(char.charCodeAt(0));
  return Array.from({ length: game._rex_bo1_dvar_query() }, (_, i) => String.fromCharCode(game._rex_bo1_dvar_char(i))).join('');
}

export function readActiveRules(game, map) {
  if (map !== undefined && !supportsZombiesOptions(map)) return [];
  if (!game?._rex_bo1_cmd_char || !game?._rex_bo1_dvar_query || !game?._rex_bo1_dvar_char) return null;
  const active = [];
  for (const rule of ZOMBIES_RULES) {
    const raw = queryDvar(game, rule.dvar);
    if (rule.positiveInt ? Number(raw) > 0 : raw === '1') active.push(rule.key);
  }
  return active;
}

export function summarizeRules(rules) {
  const text = normalizeRules(rules).map((key) => BY_KEY.get(key).label).join(', ');
  return text.length <= MAX_RULE_TEXT ? text : `${text.slice(0, MAX_RULE_TEXT - 1).trimEnd()}…`;
}

export function customStandingNote(rules) {
  const clean = normalizeRules(rules);
  if (!clean.length) return '';
  return `Custom game (${summarizeRules(clean)}), so this game is not counted as a best round.`;
}

export function loadZombiesRules(storage, key = STORAGE_KEY) {
  try {
    return normalizeRules(JSON.parse((storage || globalThis.localStorage).getItem(key) || '[]'));
  } catch {
    return [];
  }
}

export function saveZombiesRules(rules, storage, key = STORAGE_KEY) {
  const clean = normalizeRules(rules);
  try {
    const kept = storage || globalThis.localStorage;
    if (clean.length) kept.setItem(key, JSON.stringify(clean));
    else kept.removeItem(key);
  } catch { /* private window */ }
  return clean;
}

// v2|map|round|points|weapons|active|grenades|melee|perks|revives|power|doors|debris|box|dogs|total
// This line becomes a console command. The engine checks the loadout and map-specific values.
const SCORE = /^(0|[1-9]\d{0,8})$/;

export function checkpointRound(text, map) {
  if (typeof text !== 'string' || text.length > 900) return 0;
  const fields = text.split('|');
  if (fields.length !== 16 || !fields.every(field => /^[\w:,-]+$/.test(field))) return 0;
  const [version, on, round, points] = fields;
  if (version !== 'v2' || on !== map || !/^zombie[a-z0-9_]{1,25}$/.test(on)) return 0;
  if (!/^[1-9]\d{0,2}$/.test(round) || !/^[0-3]$/.test(fields[9]) || !/^[01]$/.test(fields[10])) return 0;
  const total = fields[15];
  if (!SCORE.test(points) || !SCORE.test(total) || Number(points) > Number(total)) return 0;
  return Number(round);
}
