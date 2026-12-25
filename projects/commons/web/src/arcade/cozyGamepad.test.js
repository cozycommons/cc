import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUTTON_COUNT,
  BUTTON_LABELS,
  CONTROLLER_FAMILIES,
  STANDARD_BUTTONS,
  createGamepadManager,
  detectControllerFamily,
  formatPrompt,
  getButtonLabel,
  getGlyphSet,
  resolveButtonName,
  rumbleGamepad,
  shapeStick,
  shortGamepadName,
  stopGamepadRumble,
} from '../../../backend/arcade/game_web/cozy-gamepad.mjs';

function makeFakeWindow() {
  const listeners = new Map();
  return {
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
    emit(name, event = {}) {
      for (const fn of Array.from(listeners.get(name) || [])) fn(event);
    },
    listenerCount(name) {
      return listeners.get(name)?.size || 0;
    },
  };
}

function makePad({
  index = 0,
  id = 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)',
  mapping = 'standard',
  connected = true,
  axes = [0, 0, 0, 0],
  pressed = [],
  values = {},
  timestamp = 100,
  vibrationActuator = undefined,
} = {}) {
  const pressedSet = new Set(pressed);
  const buttons = Array.from({ length: BUTTON_COUNT }, (_, i) => {
    const val = values[i] !== undefined ? values[i] : (pressedSet.has(i) ? 1 : 0);
    return { pressed: pressedSet.has(i) || val > 0.5, touched: val > 0, value: val };
  });
  return { index, id, mapping, connected, axes: [...axes], buttons, timestamp, vibrationActuator };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
  document.getElementById('cozy-gp-toast-style')?.remove();
});

describe('controller family detection and glyph labels', () => {
  it('detects xbox, playstation, nintendo, and generic controller families from Gamepad.id', () => {
    expect(CONTROLLER_FAMILIES).toEqual(['xbox', 'playstation', 'nintendo', 'generic']);
    expect(detectControllerFamily('DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)')).toBe('playstation');
    expect(detectControllerFamily('054c-05c4-Wireless Controller')).toBe('playstation');
    expect(detectControllerFamily('Sony Interactive Entertainment DualShock 4')).toBe('playstation');
    expect(detectControllerFamily('Pro Controller (STANDARD GAMEPAD Vendor: 057e Product: 2009)')).toBe('nintendo');
    expect(detectControllerFamily('Joy-Con (L+R) (Vendor: 057e Product: 200e)')).toBe('nintendo');
    expect(detectControllerFamily('Nintendo Switch Pro Controller')).toBe('nintendo');
    expect(detectControllerFamily('Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)')).toBe('xbox');
    expect(detectControllerFamily('Xbox 360 Controller (XInput STANDARD GAMEPAD)')).toBe('xbox');
    expect(detectControllerFamily('045e-02ea-Microsoft Controller')).toBe('xbox');
    expect(detectControllerFamily('Generic USB Gamepad')).toBe('generic');
    expect(detectControllerFamily('')).toBe('generic');
    expect(detectControllerFamily(null)).toBe('generic');
    expect(detectControllerFamily({ id: 'DualSense Edge (Vendor: 054c Product: 0df2)' })).toBe('playstation');
  });

  it('cleans noisy browser Gamepad.id strings into readable toast names', () => {
    expect(shortGamepadName('DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)'))
      .toBe('DualSense Wireless Controller');
    expect(shortGamepadName('054c-0ce6-Wireless Controller')).toBe('Wireless Controller');
    expect(shortGamepadName('Xbox 360 Controller (XInput STANDARD GAMEPAD)')).toBe('Xbox 360 Controller');
    expect(shortGamepadName('', 'playstation')).toBe('PlayStation Controller');
    expect(shortGamepadName('', 'nintendo')).toBe('Nintendo Controller');
    expect(shortGamepadName('', 'xbox')).toBe('Xbox Controller');
    expect(shortGamepadName('', 'generic')).toBe('Gamepad');
  });

  it('returns accurate button labels and prompt text across families, indices, and aliases', () => {
    expect(STANDARD_BUTTONS).toHaveLength(17);
    expect(getButtonLabel('a', 'xbox')).toBe('A');
    expect(getButtonLabel('a', 'playstation')).toBe('Cross');
    expect(getButtonLabel('a', 'nintendo')).toBe('B');
    expect(getButtonLabel('b', 'xbox')).toBe('B');
    expect(getButtonLabel('b', 'playstation')).toBe('Circle');
    expect(getButtonLabel('b', 'nintendo')).toBe('A');
    expect(getButtonLabel('x', 'playstation')).toBe('Square');
    expect(getButtonLabel('y', 'playstation')).toBe('Triangle');
    expect(getButtonLabel('rt', 'xbox')).toBe('RT');
    expect(getButtonLabel('rt', 'playstation')).toBe('R2');
    expect(getButtonLabel('rt', 'nintendo')).toBe('ZR');
    expect(getButtonLabel('lb', 'playstation')).toBe('L1');
    expect(getButtonLabel('start', 'xbox')).toBe('Menu');
    expect(getButtonLabel('start', 'playstation')).toBe('Options');
    expect(getButtonLabel('start', 'nintendo')).toBe('+');

    expect(getButtonLabel(0, 'playstation')).toBe('Cross');
    expect(getButtonLabel(7, 'playstation')).toBe('R2');
    expect(getButtonLabel('south', 'xbox')).toBe('A');
    expect(getButtonLabel('r2', 'nintendo')).toBe('ZR');
    expect(getButtonLabel('options', 'xbox')).toBe('Menu');
    expect(getButtonLabel('unknown-btn', 'xbox')).toBe('');
    expect(resolveButtonName(99)).toBeNull();
    expect(getGlyphSet('unknown')).toBe(BUTTON_LABELS.generic);

    expect(formatPrompt('Reload', { inputMode: 'kbm', family: 'playstation', kbm: 'R', pad: 'x' })).toEqual({
      mode: 'kbm',
      family: 'kbm',
      label: 'R',
      text: 'R Reload',
    });
    expect(formatPrompt('Reload', { inputMode: 'gamepad', family: 'playstation', kbm: 'R', pad: 'x' })).toEqual({
      mode: 'gamepad',
      family: 'playstation',
      label: 'Square',
      text: 'Square Reload',
    });
  });
});

describe('shapeStick radial response curve', () => {
  it('zeros tiny drift inside innerDeadzone without -0 artifacts', () => {
    const inside = shapeStick(-0.08, -0.05);
    expect(Object.is(inside.x, 0)).toBe(true);
    expect(Object.is(inside.y, 0)).toBe(true);

    const onBoundary = shapeStick(0.12, 0, { innerDeadzone: 0.12 });
    expect(onBoundary).toEqual({ x: 0, y: 0 });

    expect(shapeStick(Number.NaN, Number.POSITIVE_INFINITY)).toEqual({ x: 0, y: 0 });
  });

  it('preserves exact radial angle with zero cardinal snapping across arbitrary angles', () => {
    for (const deg of [15, 22.5, 37, 45, 73, 123, 215, 310]) {
      const rad = (deg * Math.PI) / 180;
      const r = 0.55;
      const out = shapeStick(Math.cos(rad) * r, Math.sin(rad) * r);
      const outAngle = Math.atan2(out.y, out.x);
      const expectedAngle = Math.atan2(Math.sin(rad), Math.cos(rad));
      expect(outAngle).toBeCloseTo(expectedAngle, 10);
    }
  });

  it('applies outerDeadzone clamping, exponential response curve, sensitivity, invertY, and out reuse', () => {
    const mid = shapeStick(0.535, 0, { innerDeadzone: 0.12, outerDeadzone: 0.05, exponent: 1.6 });
    expect(mid.x).toBeCloseTo(Math.pow(0.5, 1.6), 5);
    expect(mid.y).toBe(0);

    // Square-gate diagonal (1, 1) has magnitude ~1.414 and must clamp smoothly to unit circle * sensitivity.
    const diag = shapeStick(1, 1, { innerDeadzone: 0.12, outerDeadzone: 0.05, exponent: 1.6, sensitivity: 1.5 });
    expect(Math.hypot(diag.x, diag.y)).toBeCloseTo(1.5, 6);
    expect(diag.x).toBeCloseTo(diag.y, 6);

    const inverted = shapeStick(0, 0.96, { innerDeadzone: 0.12, outerDeadzone: 0.05, invertY: true });
    expect(inverted.y).toBeCloseTo(-1, 6);

    const target = { x: 99, y: 99 };
    const returned = shapeStick(0.95, 0, { innerDeadzone: 0.12, outerDeadzone: 0.05 }, target);
    expect(returned).toBe(target);
    expect(target.x).toBeCloseTo(1, 6);
    expect(target.y).toBe(0);
  });
});

describe('rumbleGamepad and haptics safety', () => {
  it('calls dual-rumble with intensity scaling and clamps values safely', () => {
    const playEffect = vi.fn(() => Promise.resolve('complete'));
    const reset = vi.fn(() => Promise.resolve('complete'));
    const pad = makePad({ vibrationActuator: { effects: ['dual-rumble'], playEffect, reset } });

    expect(rumbleGamepad(pad, 1.5, 0.4, 200, { intensity: 0.5 })).toBe(true);
    expect(playEffect).toHaveBeenCalledWith('dual-rumble', {
      startDelay: 0,
      duration: 200,
      strongMagnitude: 0.5,
      weakMagnitude: 0.2,
    });

    expect(stopGamepadRumble(pad)).toBe(true);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('no-ops cleanly on Safari/unsupported pads and swallows rejections or sync throws', () => {
    expect(rumbleGamepad(null, 0.8, 0.8, 100)).toBe(false);
    expect(rumbleGamepad(makePad({ vibrationActuator: undefined }), 0.8, 0.8, 100)).toBe(false);
    expect(rumbleGamepad(makePad({ vibrationActuator: { effects: ['trigger-rumble'], playEffect: vi.fn() } }), 0.8, 0.8, 100)).toBe(false);
    expect(rumbleGamepad(makePad({ vibrationActuator: { playEffect: vi.fn() } }), 0.8, 0.8, 100, { enabled: false })).toBe(false);
    expect(rumbleGamepad(makePad({ vibrationActuator: { playEffect: vi.fn() } }), 0.8, 0.8, 0)).toBe(false);

    const rejecting = makePad({
      vibrationActuator: { playEffect: vi.fn(() => Promise.reject(new Error('disconnected'))) },
    });
    expect(rumbleGamepad(rejecting, 0.6, 0.3, 90)).toBe(true);

    const throwing = makePad({
      vibrationActuator: { playEffect: () => { throw new Error('not supported'); } },
    });
    expect(rumbleGamepad(throwing, 0.6, 0.3, 90)).toBe(false);
  });
});

describe('createGamepadManager polling, input-mode detection, toasts, and zero allocations', () => {
  it('detects connect/disconnect, tracks button edges, releases held buttons on disconnect, and keeps stable references', () => {
    const win = makeFakeWindow();
    const onConnect = vi.fn();
    const onDisconnect = vi.fn();
    const onInputModeChange = vi.fn();
    let pads = [];
    const nav = { getGamepads: () => pads };

    const mgr = createGamepadManager({ win, doc: document, nav, onConnect, onDisconnect, onInputModeChange });

    const s0 = mgr.poll();
    expect(s0.connected).toBe(false);
    expect(s0.inputMode).toBe('kbm');

    // Hot-plug DualSense via event, then poll without firing duplicate onConnect.
    const ds = makePad({
      index: 0,
      id: 'DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)',
      axes: [0.05, -0.04, 0, 0], // tiny stick drift inside deadzone
      pressed: [],
    });
    pads = [ds];
    win.emit('gamepadconnected', { gamepad: ds });
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(onConnect.mock.calls[0][0]).toMatchObject({
      index: 0,
      family: 'playstation',
      name: 'DualSense Wireless Controller',
      connected: true,
      message: 'DualSense Wireless Controller connected',
    });

    const s1 = mgr.poll();
    expect(s1).toBe(s0);
    expect(s1.leftStick).toBe(s0.leftStick);
    expect(s1.rightStick).toBe(s0.rightStick);
    expect(s1.triggers).toBe(s0.triggers);
    expect(s1.pressed).toBe(s0.pressed);
    expect(s1.justPressed).toBe(s0.justPressed);
    expect(s1.justReleased).toBe(s0.justReleased);
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(s1.connected).toBe(true);
    expect(s1.family).toBe('playstation');
    // Tiny stick noise must NOT switch away from KB/M.
    expect(s1.inputMode).toBe('kbm');
    expect(onInputModeChange).not.toHaveBeenCalled();
    expect(mgr.getPrompt({ kbm: 'R', pad: 'x' })).toBe('R');

    // Press Cross (button 0) and pull R2 halfway -> switches to gamepad with clean rising edge.
    pads = [makePad({
      index: 0,
      id: ds.id,
      axes: [0.8, 0, -0.5, 0.5],
      pressed: [0],
      values: { 7: 0.6 },
    })];
    const s2 = mgr.poll();
    expect(s2).toBe(s0);
    expect(s2.inputMode).toBe('gamepad');
    expect(onInputModeChange).toHaveBeenCalledTimes(1);
    expect(onInputModeChange).toHaveBeenCalledWith('gamepad', 'kbm');
    expect(mgr.getPrompt({ kbm: 'R', pad: 'x' })).toBe('Square');
    expect(mgr.getButtonLabel('rt')).toBe('R2');
    expect(s2.pressed.a).toBe(true);
    expect(s2.justPressed.a).toBe(true);
    expect(s2.justReleased.a).toBe(false);
    expect(s2.triggers.rt).toBeGreaterThan(0.5);
    expect(s2.pressed.rt).toBe(true);
    expect(s2.justPressed.rt).toBe(true);
    expect(s2.leftStick.x).toBeGreaterThan(0.6);

    // Hold same buttons next frame -> pressed stays true, justPressed becomes false.
    const s3 = mgr.poll();
    expect(s3.pressed.a).toBe(true);
    expect(s3.justPressed.a).toBe(false);
    expect(s3.justReleased.a).toBe(false);

    // Release Cross -> justReleased fires once.
    pads = [makePad({ index: 0, id: ds.id, pressed: [], values: { 7: 0.6 } })];
    const s4 = mgr.poll();
    expect(s4.pressed.a).toBe(false);
    expect(s4.justPressed.a).toBe(false);
    expect(s4.justReleased.a).toBe(true);
    expect(s4.pressed.rt).toBe(true);

    // Disconnect while R2 is still held -> emits justReleased for R2 so shooter never sticks firing!
    pads = [];
    const s5 = mgr.poll();
    expect(s5.connected).toBe(false);
    expect(s5.pressed.rt).toBe(false);
    expect(s5.justReleased.rt).toBe(true);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(onDisconnect.mock.calls[0][0]).toMatchObject({
      index: 0,
      family: 'playstation',
      connected: false,
      message: 'DualSense Wireless Controller disconnected',
    });

    // Next frame after disconnect clears justReleased edge.
    const s6 = mgr.poll();
    expect(s6.justReleased.rt).toBe(false);

    mgr.destroy();
  });

  it('filters tiny mouse jitter and switches back to kbm on meaningful mouse/keyboard input', () => {
    const win = makeFakeWindow();
    const onInputModeChange = vi.fn();
    let pads = [makePad({ pressed: [0] })];
    const nav = { getGamepads: () => pads };

    const mgr = createGamepadManager({ win, doc: document, nav, onInputModeChange, mouseMoveThreshold: 12 });
    mgr.poll();
    expect(mgr.getInputMode()).toBe('gamepad');
    expect(onInputModeChange).toHaveBeenCalledTimes(1);

    // Sub-threshold mouse desk bump does NOT flip back to KB/M.
    win.emit('mousemove', { movementX: 3, movementY: 2 });
    expect(mgr.getInputMode()).toBe('gamepad');

    // Active gamepad input resets the accumulated tiny jitter.
    mgr.poll();
    win.emit('mousemove', { movementX: 5, movementY: 0 });
    expect(mgr.getInputMode()).toBe('gamepad');

    // Meaningful mouse movement flips back to KB/M.
    win.emit('mousemove', { movementX: 10, movementY: 0 });
    expect(mgr.getInputMode()).toBe('kbm');
    expect(onInputModeChange).toHaveBeenLastCalledWith('kbm', 'gamepad');

    // Switch to gamepad again, then verify keydown immediately flips to KB/M.
    mgr.poll();
    expect(mgr.getInputMode()).toBe('gamepad');
    win.emit('keydown', { code: 'KeyW' });
    expect(mgr.getInputMode()).toBe('kbm');

    // Destroy detaches all window listeners.
    mgr.destroy();
    expect(win.listenerCount('keydown')).toBe(0);
    expect(win.listenerCount('mousemove')).toBe(0);
    expect(win.listenerCount('gamepadconnected')).toBe(0);
    expect(win.listenerCount('gamepaddisconnected')).toBe(0);
  });

  it('supports optional connect/disconnect HUD toast, rumble controls, and dynamic stick config', () => {
    vi.useFakeTimers();
    const win = makeFakeWindow();
    const playEffect = vi.fn(() => Promise.resolve());
    const reset = vi.fn(() => Promise.resolve());
    const pad = makePad({
      id: 'Nintendo Switch Pro Controller (Vendor: 057e Product: 2009)',
      axes: [0.5, 0, 0, 0],
      vibrationActuator: { playEffect, reset },
    });
    let pads = [pad];
    const nav = { getGamepads: () => pads };

    const mgr = createGamepadManager({ win, doc: document, nav, toast: { durationMs: 1000 } });
    const snap = mgr.poll();
    expect(snap.family).toBe('nintendo');

    const toastEl = document.querySelector('.cozy-gp-toast');
    expect(toastEl).not.toBeNull();
    expect(toastEl.textContent).toBe('Nintendo Switch Pro Controller connected');
    expect(toastEl.getAttribute('data-visible')).toBe('true');

    vi.advanceTimersByTime(1000);
    expect(toastEl.getAttribute('data-visible')).toBe('false');

    mgr.setRumbleIntensity(0.5);
    expect(mgr.rumble(0.8, 0.4, 150)).toBe(true);
    expect(playEffect).toHaveBeenCalledWith('dual-rumble', {
      startDelay: 0,
      duration: 150,
      strongMagnitude: 0.4,
      weakMagnitude: 0.2,
    });

    mgr.setRumbleEnabled(false);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(mgr.rumble(1, 1, 100)).toBe(false);

    // Dynamic stick config adjustment takes effect on next poll.
    const beforeX = snap.leftStick.x;
    mgr.setStickConfig('left', { sensitivity: 2 });
    mgr.poll();
    expect(snap.leftStick.x).toBeCloseTo(beforeX * 2, 5);

    mgr.destroy();
    expect(document.querySelector('.cozy-gp-toast')).toBeNull();
  });

  it('falls back to axes 4/5 triggers on non-standard controllers missing trigger buttons', () => {
    const win = makeFakeWindow();
    const pad = {
      index: 0,
      id: 'Raw HID Controller',
      mapping: '',
      connected: true,
      axes: [0, 0, 0, 0, -1, 1], // LT released (-1 -> 0), RT fully pressed (1 -> 1)
      buttons: [{ pressed: false, value: 0 }],
      timestamp: 42,
    };
    const mgr = createGamepadManager({ win, doc: document, nav: { getGamepads: () => [pad] } });
    const snap = mgr.poll();
    expect(snap.isStandard).toBe(false);
    expect(snap.triggers.lt).toBe(0);
    expect(snap.triggers.rt).toBeCloseTo(1, 5);
    expect(snap.pressed.rt).toBe(true);
    mgr.destroy();
  });
});
