import { SYNTHETIC_EVENTS, createSyntheticKeyEvent } from './controls-config.mjs';

function createSyntheticMouseEvent(type, button, MouseEventCtor = globalThis.MouseEvent) {
  const event = new MouseEventCtor(type, { button, buttons: type === 'mousedown' ? (1 << button) : 0, bubbles: true, cancelable: true });
  SYNTHETIC_EVENTS.add(event);
  return event;
}

const STYLE = `
.bo1-touch-root { position: fixed; inset: 0; z-index: 2; pointer-events: none; user-select: none; -webkit-user-select: none; touch-action: none; }
.bo1-touch-root[hidden] { display: none; }
.bo1-touch-look { position: absolute; top: 0; right: 0; bottom: 0; left: 42%; pointer-events: auto; touch-action: none; }
.bo1-touch-stick { position: absolute; left: max(18px, env(safe-area-inset-left)); bottom: max(22px, env(safe-area-inset-bottom)); width: 132px; height: 132px; border-radius: 50%; border: 2px solid rgba(240, 138, 36, 0.45); background: rgba(12, 10, 9, 0.34); pointer-events: auto; touch-action: none; display: grid; place-items: center; }
.bo1-touch-stick-knob { width: 52px; height: 52px; border-radius: 50%; border: 2px solid rgba(247, 241, 230, 0.8); background: rgba(240, 138, 36, 0.48); pointer-events: none; transform: translate(0px, 0px); }
.bo1-touch-stick-ring { position: absolute; inset: -10px; border-radius: 50%; border: 1px dashed rgba(240, 138, 36, 0.25); pointer-events: none; }
.bo1-touch-cluster { position: absolute; right: max(16px, env(safe-area-inset-right)); bottom: max(18px, env(safe-area-inset-bottom)); display: grid; grid-template-columns: repeat(3, 58px); gap: 10px; pointer-events: none; }
.bo1-touch-left-actions { position: absolute; left: max(18px, env(safe-area-inset-left)); bottom: calc(max(22px, env(safe-area-inset-bottom)) + 148px); display: flex; gap: 10px; pointer-events: none; }
.bo1-touch-top { position: absolute; top: max(12px, env(safe-area-inset-top)); right: max(14px, env(safe-area-inset-right)); display: flex; gap: 8px; pointer-events: none; }
.bo1-touch-btn { pointer-events: auto; touch-action: none; display: inline-flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-width: 54px; min-height: 54px; padding: 6px; border-radius: 50%; border: 1.5px solid rgba(247, 241, 230, 0.42); background: rgba(14, 12, 10, 0.56); color: #f7f1e6; font: 700 10px/1.1 system-ui, sans-serif; letter-spacing: 0.04em; text-transform: uppercase; cursor: pointer; }
.bo1-touch-btn.pill { min-width: 64px; min-height: 36px; border-radius: 999px; padding: 0 12px; }
.bo1-touch-btn.fire { grid-column: 3; grid-row: 2; width: 68px; height: 68px; border-color: #f08a24; background: rgba(240, 138, 36, 0.42); }
.bo1-touch-btn.aim { grid-column: 2; grid-row: 2; }
.bo1-touch-btn[data-active="true"] { border-color: #fff; background: rgba(240, 138, 36, 0.78); color: #140d05; }
.bo1-touch-btn svg { width: 18px; height: 18px; pointer-events: none; }
`;

const STICK_RADIUS = 46;
const STICK_DEADZONE = 0.22;
const SPRINT_THRESHOLD = 0.92;
const LOOK_SCALE = 1.6;

function makeIcon(doc, kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const paths = {
    fire: ['M12 3v4', 'M12 17v4', 'M3 12h4', 'M17 12h4', 'M12 12m-4 0a4 4 0 1 0 8 0a4 4 0 1 0 -8 0'],
    aim: ['M12 5a7 7 0 1 0 0 14a7 7 0 1 0 0-14', 'M12 9v6', 'M9 12h6'],
    reload: ['M20 12a8 8 0 1 1-2.3-5.6', 'M20 4v5h-5'],
    melee: ['M4 20L18 6', 'M14 4l6 6', 'M6 15l3 3'],
    grenade: ['M12 8a6 6 0 1 0 0 12a6 6 0 1 0 0-12', 'M12 8V5h3'],
    swap: ['M7 7h11l-3-3', 'M17 17H6l3 3'],
    sprint: ['M5 17l5-5l4 3l5-7', 'M14 8h5v5'],
    jump: ['M12 19V5', 'M6 11l6-6l6 6'],
    crouch: ['M6 15l6 4l6-4', 'M6 9l6 4l6-4'],
  };
  for (const d of paths[kind] || []) {
    const p = doc.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

export function createTouchControls({
  doc = globalThis.document,
  win = globalThis.window,
  getModule = () => globalThis.Module,
  onActivity = () => {},
  onOpenControls = () => {},
  KeyboardEventCtor = globalThis.KeyboardEvent,
  MouseEventCtor = globalThis.MouseEvent,
} = {}) {
  const style = doc.createElement('style');
  style.textContent = STYLE;

  const root = doc.createElement('div');
  root.className = 'bo1-touch-root';
  root.hidden = true;
  root.setAttribute('aria-label', 'Touch controls');

  const lookZone = doc.createElement('div');
  lookZone.className = 'bo1-touch-look';
  lookZone.setAttribute('aria-label', 'Look area');

  const stick = doc.createElement('div');
  stick.className = 'bo1-touch-stick';
  stick.setAttribute('aria-label', 'Move stick');
  const ring = doc.createElement('div');
  ring.className = 'bo1-touch-stick-ring';
  const knob = doc.createElement('div');
  knob.className = 'bo1-touch-stick-knob';
  stick.append(ring, knob);

  const leftActions = doc.createElement('div');
  leftActions.className = 'bo1-touch-left-actions';

  const cluster = doc.createElement('div');
  cluster.className = 'bo1-touch-cluster';

  const topBar = doc.createElement('div');
  topBar.className = 'bo1-touch-top';

  const heldKeys = new Set();
  const heldMouse = new Set();
  const pointerBindings = new Map();
  let enabled = false;
  let stickPointer = null;
  let stickCenter = { x: 0, y: 0 };
  let stickSprintActive = false;
  let sprintToggled = false;
  let lookPointer = null;
  let lookLast = { x: 0, y: 0 };

  function setKey(code, down) {
    if (down) {
      if (heldKeys.has(code)) return;
      heldKeys.add(code);
      win?.dispatchEvent?.(createSyntheticKeyEvent('keydown', code, KeyboardEventCtor));
    } else {
      if (!heldKeys.has(code)) return;
      heldKeys.delete(code);
      win?.dispatchEvent?.(createSyntheticKeyEvent('keyup', code, KeyboardEventCtor));
    }
  }

  function setMouse(button, down) {
    if (down) {
      if (heldMouse.has(button)) return;
      heldMouse.add(button);
      win?.dispatchEvent?.(createSyntheticMouseEvent('mousedown', button, MouseEventCtor));
    } else {
      if (!heldMouse.has(button)) return;
      heldMouse.delete(button);
      win?.dispatchEvent?.(createSyntheticMouseEvent('mouseup', button, MouseEventCtor));
    }
  }

  function injectLook(dx, dy) {
    if (!dx && !dy) return;
    const mod = getModule();
    if (mod && typeof mod._rex_input_inject_mouse_delta === 'function') {
      mod._rex_input_inject_mouse_delta(dx * LOOK_SCALE, dy * LOOK_SCALE);
    }
  }

  function updateStickVector(clientX, clientY) {
    const rawX = clientX - stickCenter.x;
    const rawY = clientY - stickCenter.y;
    const dist = Math.hypot(rawX, rawY);
    const clamped = Math.min(dist, STICK_RADIUS);
    const nx = dist > 0 ? (rawX / dist) * (clamped / STICK_RADIUS) : 0;
    const ny = dist > 0 ? (rawY / dist) * (clamped / STICK_RADIUS) : 0;
    knob.style.transform = `translate(${(nx * STICK_RADIUS).toFixed(1)}px, ${(ny * STICK_RADIUS).toFixed(1)}px)`;

    const mag = Math.hypot(nx, ny);
    const forward = mag > STICK_DEADZONE && ny < -0.35;
    const back = mag > STICK_DEADZONE && ny > 0.35;
    const left = mag > STICK_DEADZONE && nx < -0.35;
    const right = mag > STICK_DEADZONE && nx > 0.35;
    setKey('KeyW', forward);
    setKey('KeyS', back);
    setKey('KeyA', left);
    setKey('KeyD', right);

    stickSprintActive = forward && mag >= SPRINT_THRESHOLD;
    setKey('ShiftLeft', stickSprintActive || (sprintToggled && forward));
  }

  function resetStick() {
    stickPointer = null;
    stickSprintActive = false;
    knob.style.transform = 'translate(0px, 0px)';
    setKey('KeyW', false);
    setKey('KeyS', false);
    setKey('KeyA', false);
    setKey('KeyD', false);
    setKey('ShiftLeft', false);
  }

  stick.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    onActivity();
    if (stickPointer !== null) return;
    stickPointer = event.pointerId;
    stick.setPointerCapture?.(event.pointerId);
    const rect = stick.getBoundingClientRect?.() || { left: 0, top: 0, width: 132, height: 132 };
    stickCenter = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    updateStickVector(event.clientX, event.clientY);
  });
  stick.addEventListener('pointermove', (event) => {
    if (event.pointerId !== stickPointer) return;
    event.preventDefault();
    updateStickVector(event.clientX, event.clientY);
  });
  const endStick = (event) => {
    if (event.pointerId !== stickPointer) return;
    resetStick();
  };
  stick.addEventListener('pointerup', endStick);
  stick.addEventListener('pointercancel', endStick);
  stick.addEventListener('lostpointercapture', endStick);

  lookZone.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    onActivity();
    if (lookPointer !== null) return;
    lookPointer = event.pointerId;
    lookZone.setPointerCapture?.(event.pointerId);
    lookLast = { x: event.clientX, y: event.clientY };
  });
  lookZone.addEventListener('pointermove', (event) => {
    if (event.pointerId !== lookPointer) return;
    event.preventDefault();
    const dx = event.clientX - lookLast.x;
    const dy = event.clientY - lookLast.y;
    lookLast = { x: event.clientX, y: event.clientY };
    injectLook(dx, dy);
  });
  const endLook = (event) => {
    if (event.pointerId !== lookPointer) return;
    lookPointer = null;
  };
  lookZone.addEventListener('pointerup', endLook);
  lookZone.addEventListener('pointercancel', endLook);
  lookZone.addEventListener('lostpointercapture', endLook);

  function createActionButton({ label, icon, className = '', code = null, mouseButton = null, toggleSprint = false, onTap = null }) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = `bo1-touch-btn${className ? ` ${className}` : ''}`;
    btn.setAttribute('aria-label', label);
    btn.dataset.action = label.toLowerCase().replace(/\s+/g, '-');
    if (icon) btn.append(makeIcon(doc, icon));
    const span = doc.createElement('span');
    span.textContent = label;
    btn.append(span);

    if (toggleSprint) {
      btn.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        onActivity();
        sprintToggled = !sprintToggled;
        btn.dataset.active = String(sprintToggled);
        btn.setAttribute('aria-pressed', String(sprintToggled));
        setKey('ShiftLeft', sprintToggled || stickSprintActive);
      });
      return btn;
    }

    if (onTap) {
      btn.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        onActivity();
        onTap();
      });
      return btn;
    }

    const release = (event) => {
      const bound = pointerBindings.get(event.pointerId);
      if (!bound || bound.btn !== btn) return;
      pointerBindings.delete(event.pointerId);
      btn.dataset.active = 'false';
      if (code) setKey(code, false);
      if (mouseButton !== null) setMouse(mouseButton, false);
    };

    btn.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      onActivity();
      btn.setPointerCapture?.(event.pointerId);
      pointerBindings.set(event.pointerId, { btn, code, mouseButton });
      btn.dataset.active = 'true';
      if (code) setKey(code, true);
      if (mouseButton !== null) setMouse(mouseButton, true);
    });
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('lostpointercapture', release);
    return btn;
  }

  const sprintBtn = createActionButton({ label: 'Sprint', icon: 'sprint', toggleSprint: true });
  const tacBtn = createActionButton({ label: 'Tac', icon: 'grenade', code: 'KeyQ' });
  leftActions.append(sprintBtn, tacBtn);

  cluster.append(
    createActionButton({ label: 'Reload', icon: 'reload', code: 'KeyR' }),
    createActionButton({ label: 'Swap', icon: 'swap', code: 'Digit1' }),
    createActionButton({ label: 'Grenade', icon: 'grenade', code: 'KeyG' }),
    createActionButton({ label: 'Melee', icon: 'melee', code: 'KeyV' }),
    createActionButton({ label: 'Aim', icon: 'aim', className: 'aim', mouseButton: 2 }),
    createActionButton({ label: 'Shoot', icon: 'fire', className: 'fire', mouseButton: 0 }),
    createActionButton({ label: 'Crouch', icon: 'crouch', code: 'KeyC' }),
    createActionButton({ label: 'Jump', icon: 'jump', code: 'Space' }),
  );

  topBar.append(
    createActionButton({ label: 'Pause', className: 'pill', code: 'KeyP' }),
    createActionButton({ label: 'Controls', className: 'pill', onTap: onOpenControls }),
  );

  root.append(lookZone, stick, leftActions, cluster, topBar);

  function releaseAll() {
    resetStick();
    lookPointer = null;
    sprintToggled = false;
    sprintBtn.dataset.active = 'false';
    sprintBtn.setAttribute('aria-pressed', 'false');
    for (const { btn } of pointerBindings.values()) btn.dataset.active = 'false';
    pointerBindings.clear();
    for (const code of [...heldKeys]) setKey(code, false);
    for (const button of [...heldMouse]) setMouse(button, false);
  }

  function placeInHost() {
    const full = doc.fullscreenElement;
    const flat = full?.matches?.('canvas, video, iframe');
    const host = !full || flat ? doc.body : full;
    if (host && root.parentNode !== host) host.append(style, root);
  }

  function setEnabled(next) {
    enabled = Boolean(next);
    root.hidden = !enabled;
    if (enabled) placeInHost();
    else releaseAll();
  }

  const onVisibility = () => {
    if (doc.hidden) releaseAll();
  };
  const onFullscreen = () => placeInHost();

  win?.addEventListener?.('blur', releaseAll);
  doc?.addEventListener?.('visibilitychange', onVisibility);
  doc?.addEventListener?.('fullscreenchange', onFullscreen);
  placeInHost();

  return {
    setEnabled,
    isEnabled: () => enabled,
    releaseAll,
    elements: { root, stick, lookZone, cluster, leftActions, topBar },
    destroy() {
      releaseAll();
      win?.removeEventListener?.('blur', releaseAll);
      doc?.removeEventListener?.('visibilitychange', onVisibility);
      doc?.removeEventListener?.('fullscreenchange', onFullscreen);
      style.remove();
      root.remove();
    },
  };
}
