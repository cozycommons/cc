export const CONTROLS_STORAGE_KEY = 'cozy-bo1-controls-v1';
export const LOBBY_CONTROLS_KEY = 'cozy_arcade_bo1_controls_v1';
export const CS_PER_ENGINE = 5;
export const [DEFAULT_FOV, MIN_FOV, MAX_FOV] = [65, 65, 100];
export const FOV_PRESETS = Object.freeze([65, 80, 90, 100]);
export const [DEFAULT_ADS_SCALE, MIN_ADS_SCALE, MAX_ADS_SCALE] = [1, 0.2, 2];
export const MENU_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape']);
const RESERVED_CODES = new Set(['F9', 'Unidentified', 'MetaLeft', 'MetaRight', ...MENU_KEYS]);
const VALID_CODE = /^[A-Za-z0-9]{1,24}$/;
const xb = (id, label, shape) => ({ id, label, shape });

export const BO1_ACTIONS = Object.freeze([
  { id: 'forward', label: 'Move forward', defaultCode: 'KeyW', rebindable: true, xbox: xb('LS', 'LS ↑', 'stick') },
  { id: 'back', label: 'Move back', defaultCode: 'KeyS', rebindable: true, xbox: xb('LS', 'LS ↓', 'stick') },
  { id: 'left', label: 'Move left', defaultCode: 'KeyA', rebindable: true, xbox: xb('LS', 'LS ←', 'stick') },
  { id: 'right', label: 'Move right', defaultCode: 'KeyD', rebindable: true, xbox: xb('LS', 'LS →', 'stick') },
  { id: 'sprint', label: 'Sprint', defaultCode: 'ShiftLeft', altCodes: ['ShiftRight'], blockAltCodes: true, rebindable: true, xbox: xb('L3', 'L3', 'stick') },
  { id: 'jump', label: 'Jump / Select', defaultCode: 'Space', rebindable: true, xbox: xb('A', 'A', 'face-a') },
  { id: 'crouch', label: 'Crouch / Prone', defaultCode: 'KeyC', rebindable: true, note: 'Tap crouch, hold prone', xbox: xb('B', 'B', 'face-b') },
  { id: 'fire', label: 'Fire', defaultCode: null, mouseHint: 'Left click', rebindable: false, xbox: xb('RT', 'RT', 'trigger') },
  { id: 'ads', label: 'Aim down sights', defaultCode: null, mouseHint: 'Right click', rebindable: false, xbox: xb('LT', 'LT', 'trigger') },
  { id: 'reload', label: 'Reload', defaultCode: 'KeyR', rebindable: true, xbox: xb('X', 'X', 'face-x') },
  { id: 'use', label: 'Use / Buy / Revive', defaultCode: 'KeyF', rebindable: true, note: 'Hold to buy or revive', xbox: xb('X', 'X', 'face-x') },
  { id: 'swap', label: 'Swap weapon', defaultCode: 'Digit1', altCodes: ['Digit2'], mouseHint: 'Wheel', rebindable: true, xbox: xb('Y', 'Y', 'face-y') },
  { id: 'melee', label: 'Melee / Knife', defaultCode: 'KeyV', altCodes: ['KeyE'], blockAltCodes: true, mouseHint: 'Mouse 4', rebindable: true, xbox: xb('R3', 'R3', 'stick') },
  { id: 'lethal', label: 'Lethal grenade', defaultCode: 'KeyG', mouseHint: 'Middle click', rebindable: true, xbox: xb('RB', 'RB', 'bumper') },
  { id: 'tactical', label: 'Tactical grenade', defaultCode: 'KeyQ', mouseHint: 'Mouse 5', rebindable: true, xbox: xb('LB', 'LB', 'bumper') },
  { id: 'dpad_left', label: 'Equipment / D-pad ←', defaultCode: 'Digit3', rebindable: true, xbox: xb('DPAD_L', 'D-pad ←', 'dpad') },
  { id: 'dpad_right', label: 'Claymore / D-pad →', defaultCode: 'Digit4', rebindable: true, xbox: xb('DPAD_R', 'D-pad →', 'dpad') },
  { id: 'dpad_up', label: 'D-pad ↑', defaultCode: 'Digit5', rebindable: true, xbox: xb('DPAD_U', 'D-pad ↑', 'dpad') },
  { id: 'dpad_down', label: 'D-pad ↓', defaultCode: 'Digit6', rebindable: true, xbox: xb('DPAD_D', 'D-pad ↓', 'dpad') },
  { id: 'scores', label: 'Scoreboard', defaultCode: 'Tab', rebindable: true, xbox: xb('BACK', 'Back', 'small') },
  { id: 'pause', label: 'Pause / Start', defaultCode: 'KeyP', rebindable: true, note: 'P pauses; Esc unlocks mouse', xbox: xb('START', 'Start', 'small') },
]);

export const ACTION_BY_ID = Object.freeze(Object.fromEntries(BO1_ACTIONS.map((a) => [a.id, a])));

export const BO1_KEY_PRESETS = Object.freeze({
  default: Object.freeze({ id: 'default', label: 'Default', keys: Object.freeze({}) }),
  pc_cod: Object.freeze({ id: 'pc_cod', label: 'PC CoD (Ctrl crouch, E use)', keys: Object.freeze({ crouch: 'ControlLeft', use: 'KeyE' }) }),
});

export const CONTROLLER_LAYOUT = Object.freeze([
  ['Move', xb('LS', 'Left stick', 'stick')], ['Look', xb('RS', 'Right stick', 'stick')],
  ['Fire', xb('RT', 'RT', 'trigger')], ['Aim down sights', xb('LT', 'LT', 'trigger')],
  ['Jump / Select', xb('A', 'A', 'face-a')], ['Crouch / Prone / Back', xb('B', 'B', 'face-b')],
  ['Reload / Buy / Revive', xb('X', 'X', 'face-x')], ['Swap weapon', xb('Y', 'Y', 'face-y')],
  ['Sprint', xb('L3', 'L3', 'stick')], ['Melee / Knife', xb('R3', 'R3', 'stick')],
  ['Lethal grenade', xb('RB', 'RB', 'bumper')], ['Tactical grenade', xb('LB', 'LB', 'bumper')],
  ['Equipment / Claymore', xb('DPAD', 'D-pad', 'dpad')], ['Scoreboard', xb('BACK', 'Back', 'small')],
  ['Pause', xb('START', 'Start', 'small')],
].map(([label, xbox]) => ({ label, xbox })));

const SPECIAL_LABELS = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Space: 'Space',
  ShiftLeft: 'L-Shift', ShiftRight: 'R-Shift', ControlLeft: 'L-Ctrl', ControlRight: 'R-Ctrl',
  AltLeft: 'L-Alt', AltRight: 'R-Alt', Tab: 'Tab', Enter: 'Enter', Escape: 'Esc',
  Backspace: 'Backspace', Semicolon: ';', Equal: '=', Comma: ',', Minus: '-', Period: '.',
  Slash: '/', Backquote: '`', BracketLeft: '[', Backslash: '\\', BracketRight: ']', Quote: "'",
};

export function formatKeyCode(code) {
  if (!code) return '—';
  if (SPECIAL_LABELS[code]) return SPECIAL_LABELS[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return `Num ${code.slice(6)}`;
  return code;
}

export const isValidKeyCode = (code) => typeof code === 'string' && VALID_CODE.test(code) && !RESERVED_CODES.has(code);
export const clampFov = (v) => (Number.isFinite(Number(v)) ? Math.max(MIN_FOV, Math.min(MAX_FOV, Math.round(Number(v)))) : DEFAULT_FOV);
export const clampAdsScale = (v) => (Number.isFinite(Number(v)) ? Number(Math.max(MIN_ADS_SCALE, Math.min(MAX_ADS_SCALE, Number(v))).toFixed(2)) : DEFAULT_ADS_SCALE);
export const readBoolParam = (raw) => {
  const s = raw == null ? '' : String(raw).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'on' ? true : (s === '0' || s === 'false' || s === 'off' ? false : null);
};
export function sanitizeKeybinds(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  const used = new Set();
  for (const [id, code] of Object.entries(raw)) {
    const action = ACTION_BY_ID[id];
    if (!action?.rebindable || !isValidKeyCode(code) || code === action.defaultCode || used.has(code)) continue;
    used.add(code);
    out[id] = code;
  }
  return out;
}
export const encodeKeybinds = (keybinds) => Object.entries(sanitizeKeybinds(keybinds))
  .sort(([a], [b]) => a.localeCompare(b)).map(([id, code]) => `${id}:${code}`).join(',');
export function decodeKeybinds(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  return sanitizeKeybinds(Object.fromEntries(raw.split(',').map((p) => p.split(':').map((x) => x.trim())).filter(([a, b]) => a && b)));
}
export const presetIdForKeys = (keybinds) => Object.values(BO1_KEY_PRESETS).find((p) => encodeKeybinds(p.keys) === encodeKeybinds(keybinds))?.id || 'custom';
export const effectiveCodeFor = (id, keybinds = {}) => (ACTION_BY_ID[id]?.rebindable ? (keybinds[id] || ACTION_BY_ID[id].defaultCode) : null);

export function applyKeyRebind(currentKeys, actionId, code) {
  const action = ACTION_BY_ID[actionId];
  if (!action?.rebindable) return { ok: false, reason: 'fixed', keybinds: currentKeys };
  if (code == null || code === '') {
    const next = { ...currentKeys };
    delete next[actionId];
    return { ok: true, keybinds: sanitizeKeybinds(next) };
  }
  if (!isValidKeyCode(code)) return { ok: false, reason: 'invalid', keybinds: currentKeys };
  const next = { ...currentKeys };
  const prevCode = effectiveCodeFor(actionId, currentKeys);
  for (const other of BO1_ACTIONS) {
    if (!other.rebindable || other.id === actionId) continue;
    if (effectiveCodeFor(other.id, currentKeys) === code) {
      if (prevCode && prevCode !== other.defaultCode) next[other.id] = prevCode;
      else delete next[other.id];
    }
  }
  if (code === action.defaultCode) delete next[actionId];
  else next[actionId] = code;
  return { ok: true, keybinds: sanitizeKeybinds(next) };
}

const browserStorage = () => { try { return globalThis.localStorage; } catch { return null; } };
const normalizePrefs = (raw) => ({
  invertY: Boolean(raw?.invertY),
  fov: raw?.fov != null ? clampFov(raw.fov) : DEFAULT_FOV,
  adsToggle: Boolean(raw?.adsToggle),
  adsSensScale: raw?.adsSensScale != null ? clampAdsScale(raw.adsSensScale) : DEFAULT_ADS_SCALE,
  keybinds: sanitizeKeybinds(raw?.keybinds),
});

export function loadLobbyControls(storage = browserStorage()) {
  try { return normalizePrefs(JSON.parse(storage?.getItem?.(LOBBY_CONTROLS_KEY) || 'null')); } catch { return normalizePrefs(null); }
}
export function saveLobbyControls(next, storage = browserStorage()) {
  const clean = normalizePrefs(next);
  try { storage?.setItem?.(LOBBY_CONTROLS_KEY, JSON.stringify(clean)); } catch { /* ignore */ }
  return clean;
}
export function withBo1Controls(address, storage = browserStorage()) {
  let raw = null;
  try { raw = storage?.getItem?.(LOBBY_CONTROLS_KEY); } catch { return address; }
  if (!address || !raw) return address;
  let url;
  try { url = new URL(address); } catch { return address; }
  const c = normalizePrefs(JSON.parse(raw));
  const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
  for (const [k, v] of [['fov', c.fov], ['invert_y', c.invertY ? 1 : 0], ['ads_toggle', c.adsToggle ? 1 : 0], ['ads_sens', c.adsSensScale]]) hash.set(k, String(v));
  const encoded = encodeKeybinds(c.keybinds);
  hash.set(encoded ? 'keys' : 'key_preset', encoded || 'default');
  url.hash = hash.toString();
  return url.toString();
}

export function createBo1ControlsStore({ mouse = null, sent = {}, legacy = {}, storage = browserStorage() } = {}) {
  let saved = {};
  try { saved = JSON.parse(storage?.getItem?.(CONTROLS_STORAGE_KEY) || '{}') || {}; } catch { saved = {}; }
  const lobby = saved.lobby && typeof saved.lobby === 'object' ? { ...saved.lobby } : {};
  const state = normalizePrefs({ ...saved, adsToggle: typeof saved.adsToggle === 'boolean' ? saved.adsToggle : Boolean(legacy.adsToggle) });

  const takeLobby = (field, rawVal, parse) => {
    if (rawVal == null || rawVal === '') return;
    const parsed = parse(rawVal);
    if (parsed == null) return;
    const token = typeof parsed === 'object' ? JSON.stringify(parsed) : String(parsed);
    if (lobby[field] !== token) { lobby[field] = token; state[field] = parsed; }
  };
  takeLobby('invertY', sent.invert_y, readBoolParam);
  takeLobby('fov', sent.fov, (v) => (Number.isFinite(Number(v)) ? clampFov(v) : null));
  takeLobby('adsToggle', sent.ads_toggle, readBoolParam);
  takeLobby('adsSensScale', sent.ads_sens, (v) => (Number.isFinite(Number(v)) ? clampAdsScale(v) : null));
  if (sent.keys) takeLobby('keybinds', sent.keys, decodeKeybinds);
  else if (sent.key_preset && BO1_KEY_PRESETS[sent.key_preset]) takeLobby('keybinds', sent.key_preset, (id) => ({ ...BO1_KEY_PRESETS[id].keys }));

  const listeners = new Set();
  const persist = () => { try { storage?.setItem?.(CONTROLS_STORAGE_KEY, JSON.stringify({ ...state, lobby })); } catch { /* ignore */ } };
  const snapshot = () => ({ sensitivity: mouse ? mouse.get() : 1, ...state, keybinds: { ...state.keybinds }, preset: presetIdForKeys(state.keybinds) });
  const emit = () => { const snap = snapshot(); for (const fn of listeners) fn(snap); };
  persist();

  return {
    get: snapshot,
    setMouse(nextMouse) { mouse = nextMouse; emit(); },
    setSensitivity(value) { const next = mouse ? mouse.set(value) : 1; emit(); return next; },
    update(patch) {
      if (!patch || typeof patch !== 'object') return snapshot();
      if ('invertY' in patch) state.invertY = Boolean(patch.invertY);
      if ('fov' in patch) state.fov = clampFov(patch.fov);
      if ('adsToggle' in patch) state.adsToggle = Boolean(patch.adsToggle);
      if ('adsSensScale' in patch) state.adsSensScale = clampAdsScale(patch.adsSensScale);
      if ('keybinds' in patch) state.keybinds = sanitizeKeybinds(patch.keybinds);
      if ('sensitivity' in patch && mouse) mouse.set(patch.sensitivity);
      persist();
      emit();
      return snapshot();
    },
    setKeybind(actionId, code) {
      const res = applyKeyRebind(state.keybinds, actionId, code);
      if (!res.ok) return { ok: false, reason: res.reason };
      state.keybinds = res.keybinds;
      persist();
      emit();
      return { ok: true };
    },
    applyPreset(presetId) {
      const preset = BO1_KEY_PRESETS[presetId];
      if (!preset) return snapshot();
      state.keybinds = sanitizeKeybinds(preset.keys);
      persist();
      emit();
      return snapshot();
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

export const SYNTHETIC_EVENTS = new WeakSet();

export function createSyntheticKeyEvent(type, code, KeyboardEventCtor = globalThis.KeyboardEvent) {
  const key = /^Key([A-Z])$/.test(code) ? code.slice(3).toLowerCase()
    : /^Digit(\d)$/.test(code) ? code.slice(5) : (code === 'Space' ? ' ' : code);
  const event = new KeyboardEventCtor(type, { code, key, bubbles: true, cancelable: true });
  SYNTHETIC_EVENTS.add(event);
  return event;
}

export function createKeybindTranslator({ win = globalThis.window, doc = globalThis.document, getKeybinds = () => ({}), isSuspended = () => false } = {}) {
  const heldTranslated = new Map();
  const heldPassthrough = new Set();

  function buildMaps() {
    const custom = getKeybinds() || {};
    const customToEngine = new Map();
    const blockedOriginals = new Set();
    for (const action of BO1_ACTIONS) {
      if (!action.rebindable || !action.defaultCode) continue;
      const bound = custom[action.id];
      if (!bound || bound === action.defaultCode || MENU_KEYS.has(bound)) continue;
      customToEngine.set(bound, action.defaultCode);
      blockedOriginals.add(action.defaultCode);
      if (action.blockAltCodes && action.altCodes) for (const alt of action.altCodes) blockedOriginals.add(alt);
    }
    for (const bound of customToEngine.keys()) blockedOriginals.delete(bound);
    for (const menuKey of MENU_KEYS) blockedOriginals.delete(menuKey);
    return { customToEngine, blockedOriginals };
  }

  const isTyping = () => {
    const el = doc?.activeElement;
    return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));
  };
  const dispatchEngine = (type, code) => win?.dispatchEvent?.(createSyntheticKeyEvent(type, code));

  function onKeyDown(event) {
    if (SYNTHETIC_EVENTS.has(event) || event.code === 'F9' || MENU_KEYS.has(event.code) || isSuspended() || isTyping()) return;
    const { customToEngine, blockedOriginals } = buildMaps();
    const target = customToEngine.get(event.code);
    if (target) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) {
        const prev = heldTranslated.get(event.code);
        if (prev && prev !== target) dispatchEngine('keyup', prev);
        heldTranslated.set(event.code, target);
        dispatchEngine('keydown', target);
      }
      return;
    }
    if (blockedOriginals.has(event.code)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!event.repeat) heldPassthrough.add(event.code);
  }

  function onKeyUp(event) {
    if (SYNTHETIC_EVENTS.has(event)) return;
    const activeTarget = heldTranslated.get(event.code);
    if (activeTarget) {
      heldTranslated.delete(event.code);
      event.preventDefault();
      event.stopImmediatePropagation();
      dispatchEngine('keyup', activeTarget);
      return;
    }
    heldPassthrough.delete(event.code);
    if (isSuspended() || MENU_KEYS.has(event.code)) return;
    if (buildMaps().blockedOriginals.has(event.code)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  function releaseAll() {
    for (const code of heldTranslated.values()) dispatchEngine('keyup', code);
    heldTranslated.clear();
    for (const code of heldPassthrough) dispatchEngine('keyup', code);
    heldPassthrough.clear();
  }

  win?.addEventListener?.('keydown', onKeyDown, true);
  win?.addEventListener?.('keyup', onKeyUp, true);
  win?.addEventListener?.('blur', releaseAll);
  return {
    releaseAll,
    heldCount: () => heldTranslated.size + heldPassthrough.size,
    destroy() {
      releaseAll();
      win?.removeEventListener?.('keydown', onKeyDown, true);
      win?.removeEventListener?.('keyup', onKeyUp, true);
      win?.removeEventListener?.('blur', releaseAll);
    },
  };
}

export function runConsoleCommand(mod, line) {
  if (!mod || typeof mod._rex_bo1_cmd_char !== 'function' || !line) return false;
  for (let i = 0; i < line.length; i += 1) mod._rex_bo1_cmd_char(line.charCodeAt(i));
  mod._rex_bo1_cmd_char(0);
  return true;
}

export function readDvar(mod, name) {
  if (typeof mod?._rex_bo1_cmd_char !== 'function' || typeof mod?._rex_bo1_dvar_query !== 'function' || typeof mod?._rex_bo1_dvar_char !== 'function') return null;
  for (let i = 0; i < name.length; i += 1) mod._rex_bo1_cmd_char(name.charCodeAt(i));
  const len = mod._rex_bo1_dvar_query();
  if (!Number.isFinite(len) || len <= 0) return '';
  let out = '';
  for (let i = 0; i < len; i += 1) out += String.fromCharCode(mod._rex_bo1_dvar_char(i));
  return out;
}

const WRAPPED_MOUSE = Symbol('cozyBo1MouseWrapped');

export function createBo1EngineBridge({ store, getModule = () => globalThis.Module, fovIntervalMs = 1000 } = {}) {
  let fovTimer = 0;
  let lastMap = '';
  let fovRefusals = 0;
  let lastDesiredFov = null;
  let everModifiedFov = false;

  function wrapInvertY(mod) {
    if (!mod || mod[WRAPPED_MOUSE]) return;
    for (const name of ['_rex_input_on_raw_mouse_move', '_rex_input_inject_mouse_delta']) {
      const orig = mod[name];
      if (typeof orig === 'function') mod[name] = (dx, dy) => orig(dx, store.get().invertY ? -dy : dy);
    }
    mod[WRAPPED_MOUSE] = true;
  }

  function syncFov(force = false) {
    const mod = getModule();
    if (typeof mod?._rex_bo1_cmd_char !== 'function') return false;
    const { fov } = store.get();
    if (fov !== lastDesiredFov) { lastDesiredFov = fov; fovRefusals = 0; }
    if (fov !== DEFAULT_FOV) everModifiedFov = true;
    if (!everModifiedFov && !force) return false;
    const map = readDvar(mod, 'mapname');
    if (map !== null) {
      if (!map || map === 'frontend' || map === '?') { lastMap = map; return false; }
      if (map !== lastMap) { lastMap = map; fovRefusals = 0; }
      const cur = Number(readDvar(mod, 'cg_fov'));
      if (Number.isFinite(cur) && cur > 0) {
        if (Math.abs(cur - fov) <= 0.05) { fovRefusals = 0; return false; }
        if (fovRefusals >= 3) return false;
        fovRefusals += 1;
      }
    }
    return runConsoleCommand(mod, `set cg_fov ${fov}`);
  }

  function apply() {
    const mod = getModule();
    if (!mod) return;
    const s = store.get();
    wrapInvertY(mod);
    mod._rex_input_set_mouse_sensitivity?.(s.sensitivity / CS_PER_ENGINE);
    mod._rex_input_set_ads_toggle?.(s.adsToggle ? 1 : 0);
    mod._rex_input_set_ads_sensitivity_scale?.(s.adsSensScale);
    syncFov(false);
  }

  const unsub = store.subscribe(() => apply());
  return {
    apply,
    syncFov,
    startFovLoop() { if (!fovTimer) fovTimer = setInterval(() => syncFov(false), fovIntervalMs); },
    destroy() { unsub(); clearInterval(fovTimer); fovTimer = 0; },
  };
}

export function readConnectedGamepads(nav = globalThis.navigator) {
  if (typeof nav?.getGamepads !== 'function') return [];
  try {
    return Array.from(nav.getGamepads() || []).filter((p) => p?.connected).slice(0, 4).map((p, idx) => {
      const cleaned = String(p.id || 'Controller').replace(/\s*\([^)]*(?:Vendor|STANDARD GAMEPAD)[^)]*\)/gi, '')
        .replace(/STANDARD GAMEPAD|XInput/gi, '').replace(/\s*\(\s*\)/g, '').replace(/\s{2,}/g, ' ').trim();
      return {
        slot: idx + 1,
        index: p.index,
        id: p.id || 'Controller',
        name: cleaned.length > 26 ? `${cleaned.slice(0, 25)}…` : (cleaned || 'Controller'),
        active: Boolean(p.buttons?.some?.((b) => b && (b.pressed || b.value > 0.5)) || p.axes?.some?.((a) => Math.abs(a || 0) > 0.25)),
      };
    });
  } catch {
    return [];
  }
}

export function createInputModeDetector({ win = globalThis.window, nav = globalThis.navigator, pollMs = 250 } = {}) {
  let mode = 'kbm';
  let pads = [];
  const listeners = new Set();
  const snapshot = () => ({ mode, pads: pads.map((p) => ({ ...p })) });
  const emit = () => { const snap = snapshot(); for (const fn of listeners) fn(snap); };
  const setMode = (next) => { if (next !== mode) { mode = next; emit(); } };

  const syncPads = (switchIfConnected = false) => {
    const next = readConnectedGamepads(nav);
    const changed = pads.map((p) => `${p.index}:${p.id}`).join('|') !== next.map((p) => `${p.index}:${p.id}`).join('|');
    pads = next;
    if ((switchIfConnected && next.length > 0) || next.some((p) => p.active)) {
      if (mode !== 'gamepad') { mode = 'gamepad'; emit(); return; }
    }
    if (changed) emit();
  };

  const onConnected = () => syncPads(true);
  const onDisconnected = () => { syncPads(false); if (!pads.length && mode === 'gamepad') setMode('kbm'); };
  const onKey = (e) => { if (!SYNTHETIC_EVENTS.has(e)) setMode('kbm'); };
  const onMouseDown = (e) => { if (!SYNTHETIC_EVENTS.has(e) && e.pointerType !== 'touch') setMode('kbm'); };

  win?.addEventListener?.('gamepadconnected', onConnected);
  win?.addEventListener?.('gamepaddisconnected', onDisconnected);
  win?.addEventListener?.('keydown', onKey, true);
  win?.addEventListener?.('mousedown', onMouseDown, true);
  syncPads(true);
  const timer = setInterval(() => syncPads(false), pollMs);

  return {
    get: snapshot,
    setMode,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    destroy() {
      clearInterval(timer);
      win?.removeEventListener?.('gamepadconnected', onConnected);
      win?.removeEventListener?.('gamepaddisconnected', onDisconnected);
      win?.removeEventListener?.('keydown', onKey, true);
      win?.removeEventListener?.('mousedown', onMouseDown, true);
    },
  };
}
