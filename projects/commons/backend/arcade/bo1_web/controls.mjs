import { queryDvar } from './zombies-options.mjs';

const LOBBY_KEY = 'arcade.bo1.controls';
const PAGE_KEY = 'cozy-bo1-controls';

// Each action is named by its first key, the name the game takes for it.
export const ACTIONS = Object.freeze([
  ['KeyW', 'Move forward', 'Left stick'],
  ['KeyS', 'Move back', 'Left stick'],
  ['KeyA', 'Move left', 'Left stick'],
  ['KeyD', 'Move right', 'Left stick'],
  ['ShiftLeft', 'Sprint', 'Left stick click'],
  ['Space', 'Jump, select', 'A'],
  ['KeyC', 'Crouch, back', 'B'],
  ['KeyF', 'Use, buy, revive', 'X'],
  ['KeyR', 'Reload', 'X'],
  ['Digit1', 'Switch weapon', 'Y'],
  ['KeyV', 'Knife', 'Right stick click'],
  ['KeyG', 'Grenade', 'RB'],
  ['KeyQ', 'Tactical grenade', 'LB'],
  ['Digit3', 'D-pad left', 'D-pad left'],
  ['Digit4', 'D-pad right', 'D-pad right'],
  ['Digit5', 'D-pad up', 'D-pad up'],
  ['Digit6', 'D-pad down', 'D-pad down'],
  ['Tab', 'Scores', 'Back'],
  ['KeyP', 'Pause', 'Start'],
].map(([id, label, pad]) => Object.freeze({ id, label, pad })));

export const VIEWS = Object.freeze([65, 70, 75, 80, 85, 90, 95, 100]);
export const AIM_SPEEDS = Object.freeze([40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150]);
const USUAL_VIEW = VIEWS[0];
const IN_GAME = 10;
const USUAL = Object.freeze({ view: USUAL_VIEW, aim: 100, invert: false, adsToggle: false, keys: Object.freeze({}) });

const NAMES = { Space: 'Space', ShiftLeft: 'Shift', ShiftRight: 'Right Shift', Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/' };
// The arrows, Enter and Esc always work the menus. Ctrl or Alt with another key is a browser shortcut: Ctrl+W closes the tab.
const BINDABLE = /^(Key[A-Z]|Digit\d|Numpad(\d|Add|Subtract|Multiply|Divide|Decimal)|Tab|CapsLock|Backspace)$/;

export const keyName = (code) => NAMES[code] || code.replace(/^(Key|Digit)/, '').replace(/^Numpad/, 'Num ');
export const canBind = (code) => typeof code === 'string' && (BINDABLE.test(code) || Object.hasOwn(NAMES, code));
export const keyFor = (keys, id) => keys[id] || id;

function cleanKeys(raw) {
  const keys = {};
  for (const { id } of ACTIONS) if (canBind(raw?.[id]) && raw[id] !== id) keys[id] = raw[id];
  const used = ACTIONS.map(({ id }) => keyFor(keys, id));
  return new Set(used).size === used.length ? keys : {};
}

export function bindKey(keys, id, code) {
  if (!canBind(code)) return null;
  const next = { ...keys, [id]: code };
  const other = ACTIONS.find((action) => action.id !== id && keyFor(keys, action.id) === code);
  if (other) next[other.id] = keyFor(keys, id);
  return cleanKeys(next);
}

export function cleanControls(raw) {
  return {
    view: VIEWS.includes(Number(raw?.view)) ? Number(raw.view) : USUAL.view,
    aim: AIM_SPEEDS.includes(Number(raw?.aim)) ? Number(raw.aim) : USUAL.aim,
    invert: raw?.invert === true,
    adsToggle: raw?.adsToggle === true,
    keys: cleanKeys(raw?.keys),
  };
}

function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function read(storage, key) {
  try {
    return JSON.parse(storage.getItem(key));
  } catch {
    return null;
  }
}

function write(storage, key, value) {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch { /* it still counts for this visit */ }
}

export const loadControls = (storage = browserStorage()) => cleanControls(read(storage, LOBBY_KEY));

export function saveControls(controls, storage = browserStorage()) {
  const clean = cleanControls(controls);
  write(storage, LOBBY_KEY, clean);
  return clean;
}

export function withControls(address, storage = browserStorage()) {
  const saved = read(storage, LOBBY_KEY);
  if (!address || !saved) return address;
  const url = new URL(address);
  url.searchParams.set('controls', JSON.stringify(cleanControls(saved)));
  return url.toString();
}

// The page and the lobby are on different sites, so each keeps its own copy. A setting changed in the lobby since the last
// game wins over the page's own.
export function createControls({ sent = '', before = {}, storage = browserStorage() } = {}) {
  const saved = read(storage, PAGE_KEY);
  let controls = cleanControls(saved?.controls || before);
  let lobby = cleanControls(saved?.lobby);
  const set = (change) => {
    controls = cleanControls({ ...controls, ...change });
    write(storage, PAGE_KEY, { controls, lobby });
    return controls;
  };
  const fresh = sent && read({ getItem: () => sent });
  if (fresh) {
    const next = cleanControls(fresh);
    const changed = Object.keys(USUAL).filter((name) => JSON.stringify(next[name]) !== JSON.stringify(lobby[name]));
    lobby = next;
    set(Object.fromEntries(changed.map((name) => [name, next[name]])));
  }
  return { get: () => controls, set };
}

function applyKeys(game, keys, text) {
  if (!game._rex_input_reset_keybinds || !game._rex_input_set_keybind || !text) return;
  game._rex_input_reset_keybinds();
  for (const [id, code] of Object.entries(keys)) game._rex_input_set_keybind(text(id), text(code));
}

// The game reads both names and copies them, so each piece of text is kept for the next time.
export function gameText(page = globalThis) {
  if (typeof page.stringToNewUTF8 !== 'function') return null;
  const kept = new Map();
  return (value) => {
    if (!kept.has(value)) kept.set(value, BigInt(page.stringToNewUTF8(value)));
    return kept.get(value);
  };
}

export function createGameControls({ game, get, text = gameText() }) {
  let shown = USUAL_VIEW;
  let keys = '{}';
  const move = game._rex_input_on_raw_mouse_move;
  if (move) game._rex_input_on_raw_mouse_move = (dx, dy) => move(dx, get().invert ? -dy : dy);

  // The game goes back to its usual view at every spawn, and has others for its own camera shots. Those are left alone.
  function keepView() {
    const { view } = get();
    if (view === USUAL_VIEW && shown === USUAL_VIEW) return;
    if (!game._rex_bo1_cmd_char || !(game._rex_bo1_client_state?.() >= IN_GAME) || game._rex_bo1_in_menus?.() === 1) return;
    const now = Number(queryDvar(game, 'cg_fov'));
    if (now === view) shown = view;
    else if (now === USUAL_VIEW || now === shown) {
      for (const char of `set cg_fov ${view}`) game._rex_bo1_cmd_char(char.charCodeAt(0));
      game._rex_bo1_cmd_char(0);
    }
  }

  function apply() {
    const controls = get();
    game._rex_input_set_ads_toggle?.(controls.adsToggle ? 1 : 0);
    game._rex_input_set_ads_sensitivity_scale?.(controls.aim / 100);
    const wanted = JSON.stringify(controls.keys);
    if (wanted !== keys) {
      keys = wanted;
      applyKeys(game, controls.keys, text);
    }
    keepView();
  }

  return { apply, keepView };
}
