// Shared zero-dependency Gamepad / Controller + dynamic input prompt helper for Cozy Arcade games.
// Handles Xbox/PlayStation/Nintendo family & glyph detection, pro-grade radial stick shaping,
// flicker-free KB/M <-> Gamepad switching, safe dual-rumble haptics, optional connect/disconnect toasts,
// and zero-allocation per-frame poll() snapshots.

export const CONTROLLER_FAMILIES = Object.freeze(['xbox', 'playstation', 'nintendo', 'generic']);

export const STANDARD_BUTTONS = Object.freeze([
  'a', 'b', 'x', 'y',
  'lb', 'rb', 'lt', 'rt',
  'back', 'start', 'ls', 'rs',
  'dpadUp', 'dpadDown', 'dpadLeft', 'dpadRight',
  'home',
]);

export const BUTTON_COUNT = STANDARD_BUTTONS.length;

const MAX_SLOTS = 16;

export const BUTTON_LABELS = Object.freeze({
  xbox: Object.freeze({
    a: 'A',
    b: 'B',
    x: 'X',
    y: 'Y',
    lb: 'LB',
    rb: 'RB',
    lt: 'LT',
    rt: 'RT',
    back: 'View',
    start: 'Menu',
    ls: 'LS',
    rs: 'RS',
    dpadUp: 'D-Up',
    dpadDown: 'D-Down',
    dpadLeft: 'D-Left',
    dpadRight: 'D-Right',
    home: 'Xbox',
  }),
  playstation: Object.freeze({
    a: 'Cross',
    b: 'Circle',
    x: 'Square',
    y: 'Triangle',
    lb: 'L1',
    rb: 'R1',
    lt: 'L2',
    rt: 'R2',
    back: 'Share',
    start: 'Options',
    ls: 'L3',
    rs: 'R3',
    dpadUp: 'D-Up',
    dpadDown: 'D-Down',
    dpadLeft: 'D-Left',
    dpadRight: 'D-Right',
    home: 'PS',
  }),
  nintendo: Object.freeze({
    a: 'B',
    b: 'A',
    x: 'Y',
    y: 'X',
    lb: 'L',
    rb: 'R',
    lt: 'ZL',
    rt: 'ZR',
    back: '-',
    start: '+',
    ls: 'L3',
    rs: 'R3',
    dpadUp: 'D-Up',
    dpadDown: 'D-Down',
    dpadLeft: 'D-Left',
    dpadRight: 'D-Right',
    home: 'Home',
  }),
  generic: Object.freeze({
    a: 'A',
    b: 'B',
    x: 'X',
    y: 'Y',
    lb: 'LB',
    rb: 'RB',
    lt: 'LT',
    rt: 'RT',
    back: 'Back',
    start: 'Start',
    ls: 'L3',
    rs: 'R3',
    dpadUp: 'D-Up',
    dpadDown: 'D-Down',
    dpadLeft: 'D-Left',
    dpadRight: 'D-Right',
    home: 'Home',
  }),
});

const BUTTON_ALIASES = Object.freeze({
  a: 'a', south: 'a', cross: 'a',
  b: 'b', east: 'b', circle: 'b',
  x: 'x', west: 'x', square: 'x',
  y: 'y', north: 'y', triangle: 'y',
  lb: 'lb', l1: 'lb', l: 'lb', leftbumper: 'lb',
  rb: 'rb', r1: 'rb', r: 'rb', rightbumper: 'rb',
  lt: 'lt', l2: 'lt', zl: 'lt', lefttrigger: 'lt',
  rt: 'rt', r2: 'rt', zr: 'rt', righttrigger: 'rt',
  back: 'back', select: 'back', view: 'back', share: 'back', create: 'back', minus: 'back',
  start: 'start', menu: 'start', options: 'start', plus: 'start',
  ls: 'ls', l3: 'ls', leftstick: 'ls',
  rs: 'rs', r3: 'rs', rightstick: 'rs',
  dpadup: 'dpadUp', up: 'dpadUp',
  dpaddown: 'dpadDown', down: 'dpadDown',
  dpadleft: 'dpadLeft', left: 'dpadLeft',
  dpadright: 'dpadRight', right: 'dpadRight',
  home: 'home', guide: 'home', ps: 'home', xbox: 'home',
});

const PLAYSTATION_RE = /\b(dualsense|dualshock|playstation|ps[345]|sony|sixaxis)\b|(?:vendor:\s*|vid[_:]|^|[^0-9a-f])054c(?:[^0-9a-f]|$)/i;
const NINTENDO_RE = /\b(nintendo|joy-?con|switch|pro controller|wii\s*u|gamecube)\b|(?:vendor:\s*|vid[_:]|^|[^0-9a-f])057e(?:[^0-9a-f]|$)/i;
const XBOX_RE = /\b(x-?box|xinput|microsoft)\b|(?:vendor:\s*|vid[_:]|^|[^0-9a-f])045e(?:[^0-9a-f]|$)/i;

const FAMILY_FALLBACK_NAMES = Object.freeze({
  xbox: 'Xbox Controller',
  playstation: 'PlayStation Controller',
  nintendo: 'Nintendo Controller',
  generic: 'Gamepad',
});

const TOAST_STYLE = `
.cozy-gp-toast {
  position: fixed;
  top: 18px;
  left: 50%;
  transform: translate(-50%, -10px);
  z-index: 2147483001;
  pointer-events: none;
  padding: 9px 16px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(16, 17, 22, 0.9);
  color: #f4efe6;
  font: 600 13px/1.3 system-ui, -apple-system, sans-serif;
  letter-spacing: 0.01em;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  opacity: 0;
  transition: opacity 140ms ease, transform 140ms ease;
}
.cozy-gp-toast[data-visible="true"] {
  opacity: 1;
  transform: translate(-50%, 0);
}
@media (prefers-reduced-motion: reduce) {
  .cozy-gp-toast { transition: none; transform: translate(-50%, 0); }
}
`;

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clamp01(value) {
  return clamp(value, 0, 1);
}

function normalizeFamily(family) {
  return Object.prototype.hasOwnProperty.call(BUTTON_LABELS, family) ? family : 'generic';
}

export function detectControllerFamily(idOrGamepad) {
  const id = typeof idOrGamepad === 'string'
    ? idOrGamepad
    : (idOrGamepad && typeof idOrGamepad.id === 'string' ? idOrGamepad.id : '');
  if (!id) return 'generic';
  if (PLAYSTATION_RE.test(id)) return 'playstation';
  if (NINTENDO_RE.test(id)) return 'nintendo';
  if (XBOX_RE.test(id)) return 'xbox';
  return 'generic';
}

export function shortGamepadName(id, family = detectControllerFamily(id)) {
  const cleaned = String(id || '')
    .replace(/^[0-9a-f]{4}-[0-9a-f]{4}-/i, '')
    .replace(/\s*\([^)]*(?:Vendor|Product|STANDARD GAMEPAD)[^)]*\)/gi, '')
    .replace(/STANDARD GAMEPAD/gi, '')
    .replace(/XInput/gi, '')
    .replace(/\s*\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return FAMILY_FALLBACK_NAMES[normalizeFamily(family)];
  return cleaned.length > 36 ? `${cleaned.slice(0, 35)}\u2026` : cleaned;
}

export function resolveButtonName(button) {
  if (typeof button === 'number') {
    const idx = Math.trunc(button);
    return idx >= 0 && idx < BUTTON_COUNT && idx === button ? STANDARD_BUTTONS[idx] : null;
  }
  if (typeof button !== 'string') return null;
  const trimmed = button.trim();
  if (!trimmed) return null;
  if (Object.prototype.hasOwnProperty.call(BUTTON_LABELS.generic, trimmed)) return trimmed;
  const key = trimmed.toLowerCase().replace(/[\s_-]+/g, '');
  return BUTTON_ALIASES[key] || null;
}

export function getGlyphSet(family = 'generic') {
  return BUTTON_LABELS[normalizeFamily(family)];
}

export function getButtonLabel(button, family = 'generic') {
  const canonical = resolveButtonName(button);
  if (!canonical) return '';
  return BUTTON_LABELS[normalizeFamily(family)][canonical];
}

export function formatPrompt(action, {
  inputMode = 'kbm',
  family = 'generic',
  kbm = '',
  pad = '',
} = {}) {
  const mode = inputMode === 'gamepad' ? 'gamepad' : 'kbm';
  const resolvedFamily = mode === 'gamepad' ? normalizeFamily(family) : 'kbm';
  const label = mode === 'gamepad'
    ? (getButtonLabel(pad, resolvedFamily) || String(pad || ''))
    : String(kbm || '');
  const verb = action ? String(action) : '';
  return {
    mode,
    family: resolvedFamily,
    label,
    text: verb ? (label ? `${label} ${verb}` : verb) : label,
  };
}

export function shapeStick(x, y, {
  innerDeadzone = 0.12,
  outerDeadzone = 0.05,
  exponent = 1.6,
  sensitivity = 1,
  invertY = false,
} = {}, out = null) {
  const rx = Number.isFinite(x) ? x : 0;
  const ry = Number.isFinite(y) ? y : 0;
  const inner = clamp(innerDeadzone, 0, 0.95);
  const outer = clamp(outerDeadzone, 0, 0.95);
  const maxMag = Math.max(inner + 1e-4, 1 - outer);
  const exp = Number.isFinite(exponent) && exponent > 0 ? exponent : 1.6;
  const sens = Number.isFinite(sensitivity) && sensitivity >= 0 ? sensitivity : 1;

  const mag = Math.hypot(rx, ry);
  let ox = 0;
  let oy = 0;
  if (mag > inner) {
    const normalized = Math.min(1, (mag - inner) / (maxMag - inner));
    const curved = exp === 1 ? normalized : Math.pow(normalized, exp);
    const scaled = curved * sens;
    const invMag = 1 / mag;
    ox = rx * invMag * scaled;
    oy = (invertY ? -ry : ry) * invMag * scaled;
    if (ox === 0) ox = 0;
    if (oy === 0) oy = 0;
  }
  if (out) {
    out.x = ox;
    out.y = oy;
    return out;
  }
  return { x: ox, y: oy };
}

export function rumbleGamepad(gamepad, strong = 0.5, weak = 0.5, durationMs = 120, {
  startDelay = 0,
  intensity = 1,
  enabled = true,
} = {}) {
  if (!enabled || !gamepad) return false;
  const actuator = gamepad.vibrationActuator;
  if (!actuator || typeof actuator.playEffect !== 'function') return false;
  if (Array.isArray(actuator.effects) && !actuator.effects.includes('dual-rumble')) return false;

  const scale = clamp01(intensity);
  const duration = clamp(durationMs, 0, 5000);
  const strongMagnitude = clamp01(strong) * scale;
  const weakMagnitude = clamp01(weak) * scale;
  const delay = clamp(startDelay, 0, 5000);
  if (duration <= 0 || (strongMagnitude <= 0 && weakMagnitude <= 0)) return false;

  try {
    const result = actuator.playEffect('dual-rumble', {
      startDelay: delay,
      duration,
      strongMagnitude,
      weakMagnitude,
    });
    if (result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

export function stopGamepadRumble(gamepad) {
  const actuator = gamepad?.vibrationActuator;
  if (!actuator) return false;
  try {
    if (typeof actuator.reset === 'function') {
      const result = actuator.reset();
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function createGamepadToast({
  doc = globalThis.document,
  container = null,
  durationMs = 2400,
} = {}) {
  let styleEl = null;
  let toastEl = null;
  let hideTimer = null;

  function ensureMounted() {
    if (toastEl || !doc?.createElement) return toastEl;
    const host = container || doc.body;
    if (!host) return null;
    if (doc.head && !doc.getElementById?.('cozy-gp-toast-style')) {
      styleEl = doc.createElement('style');
      styleEl.id = 'cozy-gp-toast-style';
      styleEl.textContent = TOAST_STYLE;
      doc.head.appendChild(styleEl);
    }
    toastEl = doc.createElement('div');
    toastEl.className = 'cozy-gp-toast';
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    toastEl.setAttribute('data-visible', 'false');
    host.appendChild(toastEl);
    return toastEl;
  }

  function show(message) {
    const node = ensureMounted();
    if (!node) return;
    node.textContent = String(message || '');
    node.setAttribute('data-visible', 'true');
    if (hideTimer !== null) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (toastEl) toastEl.setAttribute('data-visible', 'false');
    }, Math.max(200, durationMs));
  }

  function destroy() {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (toastEl && toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
    toastEl = null;
    styleEl = null;
  }

  return { show, destroy };
}

function makeStickConfig(overrides = {}) {
  return {
    innerDeadzone: overrides.innerDeadzone ?? 0.12,
    outerDeadzone: overrides.outerDeadzone ?? 0.05,
    exponent: overrides.exponent ?? 1.6,
    sensitivity: overrides.sensitivity ?? 1,
    invertY: Boolean(overrides.invertY),
  };
}

function readAxis(axes, index) {
  if (!axes || index >= axes.length) return 0;
  const v = axes[index];
  return Number.isFinite(v) ? clamp(v, -1, 1) : 0;
}

function readTriggerValue(pad, buttonIndex, fallbackAxisIndex, deadzone) {
  let raw = 0;
  const buttons = pad.buttons;
  if (buttons && buttonIndex < buttons.length && buttons[buttonIndex]) {
    const btn = buttons[buttonIndex];
    if (typeof btn === 'object') {
      raw = Number.isFinite(btn.value) ? clamp01(btn.value) : (btn.pressed ? 1 : 0);
    } else if (btn) {
      raw = 1;
    }
  } else if (pad.mapping !== 'standard' && pad.axes && fallbackAxisIndex < pad.axes.length) {
    const axis = pad.axes[fallbackAxisIndex];
    if (Number.isFinite(axis)) {
      raw = clamp01((axis + 1) * 0.5);
    }
  }
  if (raw <= deadzone) return 0;
  return clamp01((raw - deadzone) / Math.max(1e-4, 1 - deadzone));
}

export function createGamepadManager({
  win = globalThis.window,
  doc = globalThis.document,
  nav = globalThis.navigator,
  onConnect = null,
  onDisconnect = null,
  onInputModeChange = null,
  initialInputMode = 'kbm',
  mouseMoveThreshold = 12,
  leftStick = {},
  rightStick = {},
  triggerDeadzone = 0.05,
  triggerThreshold = 0.25,
  rumbleEnabled = true,
  rumbleIntensity = 1,
  toast = false,
  padIndex = null,
} = {}) {
  const leftCfg = makeStickConfig(leftStick);
  const rightCfg = makeStickConfig(rightStick);
  const trigDeadzone = clamp(triggerDeadzone, 0, 0.95);
  const trigThreshold = clamp(triggerThreshold, 0.01, 1);
  const moveThreshold = Math.max(0, Number.isFinite(mouseMoveThreshold) ? mouseMoveThreshold : 12);

  let inputMode = initialInputMode === 'gamepad' ? 'gamepad' : 'kbm';
  let isRumbleEnabled = Boolean(rumbleEnabled);
  let rumbleScale = clamp01(rumbleIntensity);
  let activePadIndex = -1;
  let activePadId = '';
  let activePadRef = null;
  let mouseMoveAccum = 0;
  let hasLastMouse = false;
  let lastMouseX = 0;
  let lastMouseY = 0;
  let destroyed = false;

  const toastUi = toast
    ? createGamepadToast({
      doc,
      container: typeof toast === 'object' ? toast.container : null,
      durationMs: typeof toast === 'object' && toast.durationMs ? toast.durationMs : 2400,
    })
    : null;

  // Pre-allocated slot tracking for zero-allocation poll() scans.
  const slotConnected = new Uint8Array(MAX_SLOTS);
  const slotSeen = new Uint8Array(MAX_SLOTS);
  const slotIds = new Array(MAX_SLOTS);
  const slotMeta = new Array(MAX_SLOTS);
  for (let i = 0; i < MAX_SLOTS; i += 1) {
    slotIds[i] = '';
    slotMeta[i] = {
      index: i,
      id: '',
      name: '',
      family: 'generic',
      mapping: '',
      connected: false,
      message: '',
    };
  }

  // Pre-allocated per-frame snapshot structures (zero garbage allocations in poll()).
  const leftStickOut = { x: 0, y: 0, rawX: 0, rawY: 0 };
  const rightStickOut = { x: 0, y: 0, rawX: 0, rawY: 0 };
  const triggersOut = { left: 0, right: 0, lt: 0, rt: 0 };
  const pressed = {};
  const justPressed = {};
  const justReleased = {};
  for (let i = 0; i < BUTTON_COUNT; i += 1) {
    const name = STANDARD_BUTTONS[i];
    pressed[name] = false;
    justPressed[name] = false;
    justReleased[name] = false;
  }
  const prevButtons = new Uint8Array(BUTTON_COUNT);
  const buttonsPressed = new Uint8Array(BUTTON_COUNT);
  const buttonsJustPressed = new Uint8Array(BUTTON_COUNT);
  const buttonsJustReleased = new Uint8Array(BUTTON_COUNT);
  const buttonValues = new Float32Array(BUTTON_COUNT);

  const snapshot = {
    connected: false,
    index: -1,
    id: '',
    name: '',
    family: 'generic',
    mapping: '',
    isStandard: false,
    inputMode,
    timestamp: 0,
    leftStick: leftStickOut,
    rightStick: rightStickOut,
    triggers: triggersOut,
    pressed,
    justPressed,
    justReleased,
    buttonsPressed,
    buttonsJustPressed,
    buttonsJustReleased,
    buttonValues,
  };

  function setInputMode(nextMode) {
    const normalized = nextMode === 'gamepad' ? 'gamepad' : 'kbm';
    if (normalized === inputMode) return false;
    const prev = inputMode;
    inputMode = normalized;
    snapshot.inputMode = normalized;
    onInputModeChange?.(normalized, prev);
    return true;
  }

  function markConnected(pad) {
    const idx = pad && typeof pad.index === 'number' ? pad.index : -1;
    if (idx < 0 || idx >= MAX_SLOTS) return;
    const id = typeof pad.id === 'string' ? pad.id : '';
    if (slotConnected[idx] === 1 && slotIds[idx] === id) return;
    if (slotConnected[idx] === 1 && slotIds[idx] !== id) {
      markDisconnected(idx);
    }
    const family = detectControllerFamily(id);
    const name = shortGamepadName(id, family);
    const meta = slotMeta[idx];
    meta.index = idx;
    meta.id = id;
    meta.name = name;
    meta.family = family;
    meta.mapping = typeof pad.mapping === 'string' ? pad.mapping : '';
    meta.connected = true;
    meta.message = `${name} connected`;
    slotConnected[idx] = 1;
    slotIds[idx] = id;
    toastUi?.show(meta.message);
    onConnect?.(meta);
  }

  function markDisconnected(idx) {
    if (idx < 0 || idx >= MAX_SLOTS || slotConnected[idx] === 0) return;
    const meta = slotMeta[idx];
    meta.connected = false;
    meta.message = `${meta.name || 'Gamepad'} disconnected`;
    slotConnected[idx] = 0;
    slotIds[idx] = '';
    if (activePadIndex === idx) {
      activePadIndex = -1;
      activePadId = '';
      activePadRef = null;
    }
    toastUi?.show(meta.message);
    onDisconnect?.(meta);
  }

  function readGamepads() {
    if (!nav || typeof nav.getGamepads !== 'function') return null;
    try {
      return nav.getGamepads();
    } catch {
      return null;
    }
  }

  function handleGamepadConnected(event) {
    if (destroyed || !event?.gamepad) return;
    markConnected(event.gamepad);
  }

  function handleGamepadDisconnected(event) {
    if (destroyed || !event?.gamepad) return;
    markDisconnected(event.gamepad.index);
  }

  function handleKbmDiscrete() {
    if (destroyed) return;
    mouseMoveAccum = 0;
    setInputMode('kbm');
  }

  function handleMouseMove(event) {
    if (destroyed || inputMode === 'kbm') {
      if (Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
        lastMouseX = event.clientX;
        lastMouseY = event.clientY;
        hasLastMouse = true;
      }
      return;
    }
    let dx = 0;
    let dy = 0;
    if (Number.isFinite(event?.movementX) || Number.isFinite(event?.movementY)) {
      dx = Number.isFinite(event.movementX) ? event.movementX : 0;
      dy = Number.isFinite(event.movementY) ? event.movementY : 0;
    }
    if (dx === 0 && dy === 0 && Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
      if (hasLastMouse) {
        dx = event.clientX - lastMouseX;
        dy = event.clientY - lastMouseY;
      }
      lastMouseX = event.clientX;
      lastMouseY = event.clientY;
      hasLastMouse = true;
    } else if (Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
      lastMouseX = event.clientX;
      lastMouseY = event.clientY;
      hasLastMouse = true;
    }
    if (dx === 0 && dy === 0) return;
    mouseMoveAccum += Math.hypot(dx, dy);
    if (mouseMoveAccum >= moveThreshold) {
      mouseMoveAccum = 0;
      setInputMode('kbm');
    }
  }

  win?.addEventListener?.('gamepadconnected', handleGamepadConnected);
  win?.addEventListener?.('gamepaddisconnected', handleGamepadDisconnected);
  win?.addEventListener?.('keydown', handleKbmDiscrete, { passive: true });
  win?.addEventListener?.('mousedown', handleKbmDiscrete, { passive: true });
  win?.addEventListener?.('wheel', handleKbmDiscrete, { passive: true });
  win?.addEventListener?.('mousemove', handleMouseMove, { passive: true });

  function resetDisconnectedSnapshot() {
    leftStickOut.x = 0;
    leftStickOut.y = 0;
    leftStickOut.rawX = 0;
    leftStickOut.rawY = 0;
    rightStickOut.x = 0;
    rightStickOut.y = 0;
    rightStickOut.rawX = 0;
    rightStickOut.rawY = 0;
    triggersOut.left = 0;
    triggersOut.right = 0;
    triggersOut.lt = 0;
    triggersOut.rt = 0;

    for (let i = 0; i < BUTTON_COUNT; i += 1) {
      const name = STANDARD_BUTTONS[i];
      const was = prevButtons[i] === 1;
      prevButtons[i] = 0;
      buttonsPressed[i] = 0;
      buttonsJustPressed[i] = 0;
      buttonsJustReleased[i] = was ? 1 : 0;
      buttonValues[i] = 0;
      pressed[name] = false;
      justPressed[name] = false;
      justReleased[name] = was;
    }

    snapshot.connected = false;
    snapshot.index = -1;
    snapshot.id = '';
    snapshot.name = '';
    snapshot.family = 'generic';
    snapshot.mapping = '';
    snapshot.isStandard = false;
    snapshot.inputMode = inputMode;
    snapshot.timestamp = 0;
    activePadIndex = -1;
    activePadId = '';
    activePadRef = null;
    return snapshot;
  }

  function poll() {
    if (destroyed) return snapshot;
    const pads = readGamepads();
    slotSeen.fill(0);

    let chosen = null;
    if (pads) {
      const len = Math.min(pads.length, MAX_SLOTS);
      for (let i = 0; i < len; i += 1) {
        const pad = pads[i];
        if (!pad || pad.connected === false) continue;
        const idx = typeof pad.index === 'number' && pad.index >= 0 && pad.index < MAX_SLOTS ? pad.index : i;
        slotSeen[idx] = 1;
        if (slotConnected[idx] === 0 || slotIds[idx] !== (pad.id || '')) {
          markConnected(pad);
        }
        if (padIndex !== null) {
          if (idx === padIndex) chosen = pad;
        } else if (chosen === null || idx === activePadIndex) {
          chosen = pad;
        }
      }
    }

    for (let i = 0; i < MAX_SLOTS; i += 1) {
      if (slotConnected[i] === 1 && slotSeen[i] === 0) {
        markDisconnected(i);
      }
    }

    if (!chosen) {
      return resetDisconnectedSnapshot();
    }

    const chosenIdx = typeof chosen.index === 'number' ? chosen.index : 0;
    const chosenId = typeof chosen.id === 'string' ? chosen.id : '';
    activePadRef = chosen;
    if (chosenIdx !== activePadIndex || chosenId !== activePadId) {
      activePadIndex = chosenIdx;
      activePadId = chosenId;
      const meta = chosenIdx >= 0 && chosenIdx < MAX_SLOTS ? slotMeta[chosenIdx] : null;
      snapshot.connected = true;
      snapshot.index = chosenIdx;
      snapshot.id = chosenId;
      snapshot.family = meta ? meta.family : detectControllerFamily(chosenId);
      snapshot.name = meta ? meta.name : shortGamepadName(chosenId, snapshot.family);
      snapshot.mapping = typeof chosen.mapping === 'string' ? chosen.mapping : '';
      snapshot.isStandard = snapshot.mapping === 'standard';
    } else {
      snapshot.connected = true;
    }

    const rawLx = readAxis(chosen.axes, 0);
    const rawLy = readAxis(chosen.axes, 1);
    const rawRx = readAxis(chosen.axes, 2);
    const rawRy = readAxis(chosen.axes, 3);
    leftStickOut.rawX = rawLx;
    leftStickOut.rawY = rawLy;
    rightStickOut.rawX = rawRx;
    rightStickOut.rawY = rawRy;
    shapeStick(rawLx, rawLy, leftCfg, leftStickOut);
    shapeStick(rawRx, rawRy, rightCfg, rightStickOut);

    const lt = readTriggerValue(chosen, 6, 4, trigDeadzone);
    const rt = readTriggerValue(chosen, 7, 5, trigDeadzone);
    triggersOut.left = lt;
    triggersOut.right = rt;
    triggersOut.lt = lt;
    triggersOut.rt = rt;

    let anyInput = leftStickOut.x !== 0
      || leftStickOut.y !== 0
      || rightStickOut.x !== 0
      || rightStickOut.y !== 0
      || lt > 0
      || rt > 0;

    const rawButtons = chosen.buttons;
    const rawLen = rawButtons ? rawButtons.length : 0;
    for (let i = 0; i < BUTTON_COUNT; i += 1) {
      let val = 0;
      let cur = false;
      if (i === 6) {
        val = lt;
        const btn = i < rawLen ? rawButtons[i] : null;
        cur = val >= trigThreshold || Boolean(btn && typeof btn === 'object' ? btn.pressed : btn);
      } else if (i === 7) {
        val = rt;
        const btn = i < rawLen ? rawButtons[i] : null;
        cur = val >= trigThreshold || Boolean(btn && typeof btn === 'object' ? btn.pressed : btn);
      } else if (i < rawLen && rawButtons[i]) {
        const btn = rawButtons[i];
        if (typeof btn === 'object') {
          val = Number.isFinite(btn.value) ? clamp01(btn.value) : (btn.pressed ? 1 : 0);
          cur = Boolean(btn.pressed) || val > 0.5;
        } else {
          val = 1;
          cur = true;
        }
      }

      const was = prevButtons[i] === 1;
      const jp = cur && !was;
      const jr = !cur && was;
      prevButtons[i] = cur ? 1 : 0;
      buttonsPressed[i] = cur ? 1 : 0;
      buttonsJustPressed[i] = jp ? 1 : 0;
      buttonsJustReleased[i] = jr ? 1 : 0;
      buttonValues[i] = val;

      const name = STANDARD_BUTTONS[i];
      pressed[name] = cur;
      justPressed[name] = jp;
      justReleased[name] = jr;
      if (cur) anyInput = true;
    }

    if (anyInput) {
      mouseMoveAccum = 0;
      setInputMode('gamepad');
    }

    snapshot.inputMode = inputMode;
    snapshot.timestamp = Number.isFinite(chosen.timestamp) ? chosen.timestamp : 0;
    return snapshot;
  }

  function rumble(strong = 0.5, weak = 0.5, durationMs = 120, opts = {}) {
    if (destroyed || !isRumbleEnabled) return false;
    let target = activePadRef;
    if (opts && typeof opts.padIndex === 'number') {
      const pads = readGamepads();
      target = pads && pads[opts.padIndex] ? pads[opts.padIndex] : null;
    } else if (!target) {
      const pads = readGamepads();
      if (pads) {
        for (let i = 0; i < pads.length; i += 1) {
          if (pads[i] && pads[i].connected !== false) {
            target = pads[i];
            break;
          }
        }
      }
    }
    return rumbleGamepad(target, strong, weak, durationMs, {
      startDelay: opts?.startDelay ?? 0,
      intensity: (opts?.intensity ?? 1) * rumbleScale,
      enabled: isRumbleEnabled,
    });
  }

  function stopRumble() {
    return stopGamepadRumble(activePadRef);
  }

  function setStickConfig(which, overrides = {}) {
    const apply = (cfg) => {
      if (overrides.innerDeadzone !== undefined) cfg.innerDeadzone = overrides.innerDeadzone;
      if (overrides.outerDeadzone !== undefined) cfg.outerDeadzone = overrides.outerDeadzone;
      if (overrides.exponent !== undefined) cfg.exponent = overrides.exponent;
      if (overrides.sensitivity !== undefined) cfg.sensitivity = overrides.sensitivity;
      if (overrides.invertY !== undefined) cfg.invertY = Boolean(overrides.invertY);
    };
    if (which === 'left' || which === 'both') apply(leftCfg);
    if (which === 'right' || which === 'both') apply(rightCfg);
  }

  function getPrompt({ kbm = '', pad = '' } = {}, familyOverride = null) {
    if (inputMode !== 'gamepad') return String(kbm || '');
    const family = familyOverride ? normalizeFamily(familyOverride) : snapshot.family;
    return getButtonLabel(pad, family) || String(pad || '');
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopRumble();
    toastUi?.destroy();
    win?.removeEventListener?.('gamepadconnected', handleGamepadConnected);
    win?.removeEventListener?.('gamepaddisconnected', handleGamepadDisconnected);
    win?.removeEventListener?.('keydown', handleKbmDiscrete);
    win?.removeEventListener?.('mousedown', handleKbmDiscrete);
    win?.removeEventListener?.('wheel', handleKbmDiscrete);
    win?.removeEventListener?.('mousemove', handleMouseMove);
    activePadRef = null;
  }

  return {
    poll,
    getSnapshot: () => snapshot,
    getInputMode: () => inputMode,
    setInputMode,
    notifyKbmInput: () => {
      mouseMoveAccum = 0;
      return setInputMode('kbm');
    },
    getFamily: () => snapshot.family,
    getButtonLabel: (button, familyOverride = null) => getButtonLabel(button, familyOverride || snapshot.family),
    getGlyphSet: (familyOverride = null) => getGlyphSet(familyOverride || snapshot.family),
    getPrompt,
    rumble,
    stopRumble,
    setRumbleEnabled: (enabled) => {
      isRumbleEnabled = Boolean(enabled);
      if (!isRumbleEnabled) stopRumble();
    },
    setRumbleIntensity: (intensity) => {
      rumbleScale = clamp01(intensity);
    },
    setStickConfig,
    destroy,
  };
}
