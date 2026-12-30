/* Movie compatibility is confined to this frame and its installed package. */
const status = document.querySelector('#status');
// Allowed embedding origins are supplied by the server, not by any message.
const parents = __PARENT_ORIGINS__;
// Until a Commons page launches the game, a message is delivered only if the
// parent is one of the allowed origins; afterwards only to that page's origin.
const ancestor = location.ancestorOrigins?.[0];
let commons = parents.includes(ancestor) ? ancestor : null;
const send = (type, extra = {}) => {for (const origin of commons ? [commons] : parents) parent.postMessage({type, ...extra}, origin);};
let started = false;
let finished = false;
// Extra keys and gamepad buttons press the key the game already uses for that
// action. The launch carries the resolved bindings (projects/commons/backend/arcade/controls.py).
// Registered before Ruffle loads so the capture listener runs first.
const BOXHEAD_GAMES = new Set([
  'boxhead-2play', 'boxhead-zombie-wars', 'boxhead-more-rooms', 'boxhead-rooms', 'boxhead-halloween',
]);
const BOXHEAD_AIM_GAMES = new Set(['boxhead-2play', 'boxhead-zombie-wars']);
// Reserved non-bindable Flash keyCodes used by our Boxhead SWF twin-stick + auto-aim mods.
const AIM_KEYS = {
  aim_up: ['BracketLeft', '[', 219],
  aim_down: ['BracketRight', ']', 221],
  aim_left: ['Semicolon', ';', 186],
  aim_right: ['Quote', "'", 222],
  auto_aim: ['Backquote', '`', 192],
};
// Minimum key pulse for Boxhead's 25 Hz logic tick (borrowed from Tetris Friends sub-tick tap latching).
const BOXHEAD_MIN_TAP_MS = 48;

const bindInput = ({targets, keys: initialKeys, buttons: initialButtons}, options = {}) => {
  const isBoxhead = BOXHEAD_GAMES.has(options.game);
  const isBoxhead2P = options.game === 'boxhead-2play';
  const hasAimMod = BOXHEAD_AIM_GAMES.has(options.game);
  let keys = new Map(Object.entries(initialKeys || {}));
  let buttons = new Map(Object.entries(initialButtons || {}));
  let mouseAssist = Boolean(isBoxhead && options.mouseAssist === true);
  let autoPause = Boolean(isBoxhead && options.game !== 'boxhead-zombie-wars' && options.autoPause === true);
  let gameTarget = null; // Ruffle listens inside its shadow root, not on the host.
  let player = null;
  const held = new Map(); // action -> set of physical, remapped, pad and touch sources
  const downAt = new Map(); // action -> performance.now() timestamp when pressed
  const latchTimers = new Map(); // action -> timeout id holding a sub-tick tap open
  const native = new Map(Object.entries(targets).map(([action, key]) => [key.code, action]));
  const deepestFocus = () => {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element || document.body;
  };
  const transition = (type, action, source, repeat) => {
    const sources = held.get(action);
    if (type === 'keydown') {
      if (repeat) return Boolean(sources?.has(source)); // A key held across blur cannot re-arm itself.
      if (sources?.has(source)) return false;
      if (sources) {
        sources.add(source);
        return false;
      }
      held.set(action, new Set([source]));
      return true;
    }
    if (!sources?.delete(source) || sources.size) return false;
    held.delete(action);
    return true;
  };
  const eventReceiver = () => (gameTarget?.isConnected ? gameTarget : null)
    || player?.shadowRoot?.activeElement
    || player?.shadowRoot?.querySelector?.('#container, canvas')
    || deepestFocus();
  const dispatch = (type, action, repeat = false) => {
    const target = targets[action];
    if (!target) return;
    const event = new KeyboardEvent(type, {code: target.code, key: target.key, bubbles: true,
      cancelable: true, composed: true, repeat});
    // KeyboardEvent ignores keyCode/which in its init dictionary; Flash games read them.
    for (const name of ['keyCode', 'which']) Object.defineProperty(event, name, {get: () => target.key_code});
    eventReceiver().dispatchEvent(event);
  };
  const dispatchRaw = (type, code, key, keyCode) => {
    const event = new KeyboardEvent(type, {code, key, bubbles: true, cancelable: true, composed: true});
    for (const name of ['keyCode', 'which']) Object.defineProperty(event, name, {get: () => keyCode});
    eventReceiver().dispatchEvent(event);
  };
  const press = (type, action, source, repeat = false) => {
    if (type === 'keydown') {
      const pending = latchTimers.get(action);
      if (pending !== undefined) {
        clearTimeout(pending);
        latchTimers.delete(action);
        const sources = held.get(action);
        if (sources) {
          sources.add(source);
          return;
        }
        held.set(action, new Set([source]));
        return;
      }
      if (transition(type, action, source, repeat)) {
        downAt.set(action, performance.now());
        dispatch(type, action, repeat);
      }
      return;
    }
    if (transition(type, action, source, repeat)) {
      const elapsed = performance.now() - (downAt.get(action) || 0);
      if (isBoxhead && !source.startsWith('mouse:') && elapsed < BOXHEAD_MIN_TAP_MS && !document.hidden) {
        const timer = setTimeout(() => {
          latchTimers.delete(action);
          if (!held.has(action)) dispatch('keyup', action, false);
        }, Math.max(1, Math.ceil(BOXHEAD_MIN_TAP_MS - elapsed)));
        latchTimers.set(action, timer);
        return;
      }
      dispatch(type, action, repeat);
    }
  };
  const aimSources = new Map(); // source -> Set of AIM_KEYS names
  const aimHeld = new Set();
  const syncAim = () => {
    const active = new Set();
    for (const set of aimSources.values()) for (const k of set) active.add(k);
    for (const k of active) if (!aimHeld.has(k)) {
      aimHeld.add(k);
      const [code, key, keyCode] = AIM_KEYS[k];
      dispatchRaw('keydown', code, key, keyCode);
    }
    for (const k of aimHeld) if (!active.has(k)) {
      aimHeld.delete(k);
      const [code, key, keyCode] = AIM_KEYS[k];
      dispatchRaw('keyup', code, key, keyCode);
    }
  };
  const setAim = (source, list) => {
    if (!hasAimMod) return;
    if (list && list.length) aimSources.set(source, new Set(list));
    else aimSources.delete(source);
    syncAim();
  };
  const vectorToAim = (dx, dy, deadzone = 0.24) => {
    const dist = Math.hypot(dx, dy);
    if (!Number.isFinite(dist) || dist < deadzone) return [];
    const nx = dx / dist;
    const ny = dy / dist;
    const out = [];
    if (nx < -0.38) out.push('aim_left');
    if (nx > 0.38) out.push('aim_right');
    if (ny < -0.38) out.push('aim_up');
    if (ny > 0.38) out.push('aim_down');
    return out;
  };
  const releaseAim = () => {
    aimSources.clear();
    syncAim();
  };
  // Virtual Digit1-Digit9 weapon cycler for older Boxhead games without native prev/next keys.
  let weaponSlot = 0;
  let weaponPulseTimer = null;
  let weaponPulseKey = null;
  const cycleWeapon = step => {
    if (!isBoxhead) return;
    const action = step > 0 ? 'next_weapon' : 'prev_weapon';
    if (Object.hasOwn(targets, action)) {
      press('keydown', action, 'cycle:' + action);
      press('keyup', action, 'cycle:' + action);
      return;
    }
    if (weaponPulseTimer !== null) {
      clearTimeout(weaponPulseTimer);
      if (weaponPulseKey) dispatchRaw('keyup', ...weaponPulseKey);
    }
    weaponSlot = (weaponSlot + (step > 0 ? 1 : -1) + 9) % 9;
    const digit = String(weaponSlot + 1);
    weaponPulseKey = ['Digit' + digit, digit, 49 + weaponSlot];
    dispatchRaw('keydown', ...weaponPulseKey);
    weaponPulseTimer = setTimeout(() => {
      weaponPulseTimer = null;
      if (weaponPulseKey) dispatchRaw('keyup', ...weaponPulseKey);
      weaponPulseKey = null;
    }, 55);
  };
  const releaseAll = () => {
    releaseAim();
    for (const [action, timer] of latchTimers) {
      clearTimeout(timer);
      if (!held.has(action)) dispatch('keyup', action, false);
    }
    latchTimers.clear();
    for (const action of held.keys()) dispatch('keyup', action);
    held.clear();
  };
  const p2Held = new Set();
  const P2_MAP = [
    [12, 'KeyW', 'w', 87], [13, 'KeyS', 's', 83], [14, 'KeyA', 'a', 65], [15, 'KeyD', 'd', 68],
    [0, 'Space', ' ', 32], [2, 'Space', ' ', 32], [7, 'Space', ' ', 32],
    [4, 'KeyQ', 'q', 81], [5, 'KeyE', 'e', 69],
  ];
  const P2_KEYS = Object.fromEntries(P2_MAP.map(([, code, key, keyCode]) => [code, [key, keyCode]]));
  const releaseP2 = () => {
    for (const code of p2Held) {
      const [key, keyCode] = P2_KEYS[code];
      dispatchRaw('keyup', code, key, keyCode);
    }
    p2Held.clear();
  };
  for (const type of ['keydown', 'keyup']) {
    addEventListener(type, event => {
      if (!event.isTrusted) return;
      gameTarget = event.composedPath()[0];
      const source = 'key:' + event.code;
      const direct = native.get(event.code);
      if (direct && transition(type, direct, source, event.repeat)) return; // Keep the normal native fast path.
      const action = keys.get(event.code);
      if (!direct && !action) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (action) press(type, action, source, event.repeat);
    }, true);
  }
  // Experimental Desktop Mouse Aim & Fire (opt-in): right-click aims & shoots, scroll wheel switches weapons.
  let wheelTimer = null;
  let wheelAction = null;
  let rightMouseDown = false;
  const focusPlayer = () => {
    if (!player) return;
    if (!document.hasFocus() || document.activeElement !== player) {
      player.focus({preventScroll: true});
      const target = deepestFocus();
      if (target !== document.body) gameTarget = target;
    }
  };
  const updateMouseAim = event => {
    if (!hasAimMod || !player) return;
    const rect = player.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dx = event.clientX - (rect.left + rect.width / 2);
    const dy = event.clientY - (rect.top + rect.height / 2);
    setAim('mouse', vectorToAim(dx, dy, 16));
  };
  if (isBoxhead && Object.hasOwn(targets, 'fire')) {
    addEventListener('contextmenu', event => {
      if (mouseAssist) event.preventDefault();
    }, true);
    addEventListener('mousedown', event => {
      if (!mouseAssist || finished || event.button !== 2) return;
      event.preventDefault();
      focusPlayer();
      rightMouseDown = true;
      updateMouseAim(event);
      press('keydown', 'fire', 'mouse:right');
    }, true);
    addEventListener('mousemove', event => {
      if (!mouseAssist || !rightMouseDown || finished) return;
      updateMouseAim(event);
    }, true);
    addEventListener('mouseup', event => {
      if (event.button !== 2) return;
      rightMouseDown = false;
      setAim('mouse', []);
      press('keyup', 'fire', 'mouse:right');
    }, true);
    addEventListener('wheel', event => {
      if (!mouseAssist || finished || !event.deltaY) return;
      const step = event.deltaY < 0 ? -1 : 1;
      const action = step < 0 ? 'prev_weapon' : 'next_weapon';
      event.preventDefault();
      focusPlayer();
      if (!Object.hasOwn(targets, action)) {
        cycleWeapon(step);
        return;
      }
      if (wheelTimer !== null) {
        clearTimeout(wheelTimer);
        if (wheelAction) press('keyup', wheelAction, 'mouse:wheel');
      }
      wheelAction = action;
      press('keydown', action, 'mouse:wheel');
      wheelTimer = setTimeout(() => {
        wheelTimer = null;
        if (wheelAction) press('keyup', wheelAction, 'mouse:wheel');
        wheelAction = null;
      }, 55);
    }, {passive: false, capture: true});
  }
  // The parent sends actions, never raw DOM input or an arbitrary key code.
  // A held touch is one game keydown; the movie owns DAS/ARR timing.
  let touchReady = false;
  let touchMode = false;
  const tellTouchMode = active => {
    touchMode = Boolean(active);
    if (player && typeof player.as3_touchActive === 'function') {
      try { player.as3_touchActive(touchMode); } catch {}
    }
  };
  const fallbackAimDirs = new Set();
  const syncFallbackAim = next => {
    for (const dir of next) if (!fallbackAimDirs.has(dir) && Object.hasOwn(targets, dir)) {
      fallbackAimDirs.add(dir);
      press('keydown', dir, 'touch:aim-dir');
    }
    for (const dir of fallbackAimDirs) if (!next.has(dir)) {
      fallbackAimDirs.delete(dir);
      press('keyup', dir, 'touch:aim-dir');
    }
  };
  addEventListener('message', event => {
    const data = event.data || {};
    if (event.source !== parent || event.origin !== commons) return;
    if (data.type === 'arcade-touch-mode' && typeof data.active === 'boolean') {
      tellTouchMode(data.active);
      return;
    }
    if (data.type === 'arcade-controls' && !finished) {
      rightMouseDown = false;
      syncFallbackAim(new Set());
      releaseAll();
      if (data.keys && typeof data.keys === 'object') {
        const nextKeys = new Map();
        for (const [code, action] of Object.entries(data.keys)) {
          if (typeof code === 'string' && /^[A-Za-z0-9]{1,24}$/.test(code) &&
              typeof action === 'string' && Object.hasOwn(targets, action) && !native.has(code)) {
            nextKeys.set(code, action);
          }
        }
        keys = nextKeys;
      }
      if (data.buttons && typeof data.buttons === 'object') {
        const nextButtons = new Map();
        for (const [btn, action] of Object.entries(data.buttons)) {
          if (typeof action === 'string' && Object.hasOwn(targets, action) && /^\d{1,2}$/.test(btn)) {
            nextButtons.set(btn, action);
          }
        }
        buttons = nextButtons;
      }
      if (typeof data.mouseAssist === 'boolean') mouseAssist = Boolean(isBoxhead && data.mouseAssist);
      if (typeof data.autoPause === 'boolean') {
        autoPause = Boolean(isBoxhead && options.game !== 'boxhead-zombie-wars' && data.autoPause);
      }
      return;
    }
    if (data.type === 'arcade-aim') {
      if (!touchReady || finished || !isBoxhead || !Object.hasOwn(targets, 'fire')) return;
      const dx = typeof data.dx === 'number' && Number.isFinite(data.dx) ? data.dx : 0;
      const dy = typeof data.dy === 'number' && Number.isFinite(data.dy) ? data.dy : 0;
      const firing = data.firing === true;
      const autoAim = data.autoAim === true;
      if ((firing || autoAim) && !touchMode) tellTouchMode(true);
      if (hasAimMod) {
        setAim('touch', autoAim ? ['auto_aim'] : vectorToAim(dx, dy, 0.24));
      } else {
        const nextDirs = new Set();
        const moving = ['up', 'down', 'left', 'right'].some(d => {
          const srcs = held.get(d);
          return srcs && [...srcs].some(s => s !== 'touch:aim-dir');
        });
        if (!moving && !autoAim) {
          for (const k of vectorToAim(dx, dy, 0.24)) nextDirs.add(k.slice(4));
        }
        syncFallbackAim(nextDirs);
      }
      press(firing ? 'keydown' : 'keyup', 'fire', 'touch:aim-fire');
      return;
    }
    const {type, action, down} = data;
    if (!touchReady || finished || type !== 'arcade-touch' || typeof action !== 'string' ||
        typeof down !== 'boolean') return;
    if (isBoxhead && !Object.hasOwn(targets, action) && (action === 'prev_weapon' || action === 'next_weapon')) {
      if (down) {
        if (!touchMode) tellTouchMode(true);
        cycleWeapon(action === 'next_weapon' ? 1 : -1);
      }
      return;
    }
    if (!Object.hasOwn(targets, action)) return;
    if (down && !touchMode) tellTouchMode(true);
    press(down ? 'keydown' : 'keyup', action, 'touch:' + action);
  });
  // A physical key released while another window has focus never reports its keyup here.
  // Release non-touch sources on blur, while keeping held on-screen touch buttons intact
  // (TouchControls owns pointerup/pointercancel/pagehide cleanup in the parent).
  addEventListener('blur', () => {
    rightMouseDown = false;
    aimSources.delete('mouse');
    aimSources.delete('pad');
    syncAim();
    for (const [action, timer] of latchTimers) {
      clearTimeout(timer);
      if (!held.has(action)) dispatch('keyup', action, false);
    }
    latchTimers.clear();
    for (const [action, sources] of held.entries()) {
      for (const source of sources) {
        if (source.startsWith('touch:')) continue;
        sources.delete(source);
      }
      if (!sources.size) {
        held.delete(action);
        dispatch('keyup', action);
      }
    }
    releaseP2();
  });
  // Opt-in auto-pause on tab hide for zero-mod Boxhead titles (Zombie Wars handles DEACTIVATE natively).
  if (isBoxhead && options.game !== 'boxhead-zombie-wars' && Object.hasOwn(targets, 'pause')) {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden || !autoPause || finished || !touchReady) return;
      releaseAll();
      dispatch('keydown', 'pause', false);
      setTimeout(() => dispatch('keyup', 'pause', false), 55);
    });
  }
  const enableTouch = host => {
    player = host;
    const target = deepestFocus();
    if (target !== document.body) gameTarget = target;
    touchReady = true;
    if (touchMode) tellTouchMode(true);
  };
  if ((!buttons.size && !isBoxhead) || !navigator.getGamepads) return enableTouch;
  // The left stick doubles as the d-pad (standard buttons 12-15).
  const stick = (pad, axis, sign) => sign * (pad.axes[axis] || 0) > 0.5;
  const pressed = pad => button => pad.buttons[button]?.pressed ||
    (button === 12 && stick(pad, 1, -1)) || (button === 13 && stick(pad, 1, 1)) ||
    (button === 14 && stick(pad, 0, -1)) || (button === 15 && stick(pad, 0, 1));
  const down = new Set(); // "pad:button" currently held
  let gamepadFrame = null;
  let lastPadCount = -1;
  let padLbWasDown = false;
  let padRbWasDown = false;
  const poll = () => {
    const now = new Set();
    const p2Now = new Set();
    const pads = [...navigator.getGamepads()].filter(pad => pad?.connected);
    if (pads.length !== lastPadCount) {
      lastPadCount = pads.length;
      if (isBoxhead) send('arcade-pads', {count: pads.length});
    }
    if (isBoxhead && pads.length) {
      const p1 = pads[0];
      const isDown1 = pressed(p1);
      for (const button of buttons.keys()) if (isDown1(Number(button))) now.add(p1.index + ':' + button);
      if (Object.hasOwn(targets, 'fire')) {
        for (const extraBtn of [7, 2]) {
          if (!buttons.has(String(extraBtn)) && isDown1(extraBtn)) now.add(p1.index + ':fire:' + extraBtn);
        }
        // Right stick twin-stick aim & fire (Amber style) + R3 / unbound Y Brawl Stars auto-aim.
        const rx = p1.axes[2] || 0;
        const ry = p1.axes[3] || 0;
        const rAim = vectorToAim(rx, ry, 0.45);
        if (rAim.length) {
          setAim('pad', rAim);
          now.add(p1.index + ':fire:rstick');
        } else if (hasAimMod && (isDown1(11) || (!buttons.has('3') && isDown1(3)))) {
          setAim('pad', ['auto_aim']);
          now.add(p1.index + ':fire:autoaim');
        } else {
          setAim('pad', []);
        }
      }
      // Virtual Digit1-Digit9 weapon cycling on LB/RB for older Boxhead games without native prev/next keys.
      if (!Object.hasOwn(targets, 'prev_weapon')) {
        const lbDown = Boolean(isDown1(4));
        if (lbDown && !padLbWasDown) cycleWeapon(-1);
        padLbWasDown = lbDown;
      }
      if (!Object.hasOwn(targets, 'next_weapon')) {
        const rbDown = Boolean(isDown1(5));
        if (rbDown && !padRbWasDown) cycleWeapon(1);
        padRbWasDown = rbDown;
      }
      const p2 = isBoxhead2P ? pads[1] : null;
      if (p2) {
        const isDown2 = pressed(p2);
        for (const [btn, code] of P2_MAP) if (isDown2(btn)) p2Now.add(code);
      }
    } else {
      setAim('pad', []);
      padLbWasDown = false;
      padRbWasDown = false;
      for (const pad of pads) {
        const isDown = pressed(pad);
        for (const button of buttons.keys()) if (isDown(Number(button))) now.add(pad.index + ':' + button);
      }
    }
    const actionFor = id => {
      const parts = id.split(':');
      return parts[1] === 'fire' ? 'fire' : buttons.get(parts[1]);
    };
    for (const id of now) if (!down.has(id)) {
      const action = actionFor(id);
      if (action) press('keydown', action, 'pad:' + id);
    }
    for (const id of down) if (!now.has(id)) {
      const action = actionFor(id);
      if (action) press('keyup', action, 'pad:' + id);
    }
    down.clear(); for (const id of now) down.add(id);
    for (const code of p2Now) if (!p2Held.has(code)) {
      p2Held.add(code);
      const [key, keyCode] = P2_KEYS[code];
      dispatchRaw('keydown', code, key, keyCode);
    }
    for (const code of p2Held) if (!p2Now.has(code)) {
      p2Held.delete(code);
      const [key, keyCode] = P2_KEYS[code];
      dispatchRaw('keyup', code, key, keyCode);
    }
    gamepadFrame = pads.length ? requestAnimationFrame(poll) : null;
  };
  addEventListener('gamepadconnected', () => {
    if (gamepadFrame === null) gamepadFrame = requestAnimationFrame(poll);
  });
  addEventListener('gamepaddisconnected', () => {
    if (gamepadFrame === null) gamepadFrame = requestAnimationFrame(poll);
  });
  poll();
  return enableTouch;
};
const finish = () => {if (!finished) {finished = true; send('arcade-result');}};
// Tap Ruffle's Web Audio output for co-op without modifying Ruffle or doubling host audio.
// Installed before Ruffle loads so its AudioContext and persistent destination connections are seen.
function installCoopAudioTap() {
  const tapNodes = new WeakSet();
  const buses = new WeakMap(); // AudioContext -> GainNode (never connected to ctx.destination)
  const createdContexts = new Set();
  const connectedContexts = new Set();
  let activeDest = null;
  let activeBus = null;

  const ensureBus = ctx => {
    if (!ctx || typeof ctx.createGain !== 'function' || typeof ctx.createMediaStreamDestination !== 'function') {
      return null;
    }
    let bus = buses.get(ctx);
    if (!bus) {
      bus = ctx.createGain();
      tapNodes.add(bus);
      buses.set(ctx, bus);
    }
    createdContexts.add(ctx);
    return bus;
  };

  const wrappedCtors = new Map();
  for (const key of ['AudioContext', 'webkitAudioContext']) {
    const NativeCtx = window[key];
    if (typeof NativeCtx !== 'function') continue;
    let Wrapped = wrappedCtors.get(NativeCtx);
    if (!Wrapped) {
      Wrapped = class extends NativeCtx {
        constructor(...args) {
          super(...args);
          try { ensureBus(this); } catch { /* Lazy capture in connect() still works. */ }
        }
      };
      wrappedCtors.set(NativeCtx, Wrapped);
    }
    window[key] = Wrapped;
  }

  const proto = window.AudioNode?.prototype;
  const rawConnect = proto?.connect;
  const rawDisconnect = proto?.disconnect;
  if (typeof rawConnect === 'function') {
    proto.connect = function connect(target, ...rest) {
      const result = rawConnect.call(this, target, ...rest);
      if (!tapNodes.has(this) && target && this.context && target === this.context.destination) {
        const bus = ensureBus(this.context);
        if (bus) {
          connectedContexts.add(this.context);
          try {
            if (rest.length > 0 && typeof rest[0] === 'number') rawConnect.call(this, bus, rest[0]);
            else rawConnect.call(this, bus);
          } catch { /* Keep host playback unaffected if a node cannot fan out. */ }
        }
      }
      return result;
    };
  }
  if (typeof rawDisconnect === 'function') {
    proto.disconnect = function disconnect(...args) {
      const result = rawDisconnect.apply(this, args);
      if (!tapNodes.has(this) && args.length > 0 && this.context && args[0] === this.context.destination) {
        const bus = buses.get(this.context);
        if (bus) {
          try { rawDisconnect.call(this, bus); } catch { /* Ignore if not connected to bus. */ }
        }
      }
      return result;
    };
  }

  const pickContext = () => {
    const latestLive = set => {
      let chosen = null;
      for (const ctx of set) if (ctx.state !== 'closed') chosen = ctx;
      return chosen;
    };
    return latestLive(connectedContexts) || latestLive(createdContexts);
  };

  const detachActive = () => {
    if (!activeDest) return;
    const prevDest = activeDest;
    const prevBus = activeBus;
    activeDest = null;
    activeBus = null;
    if (prevBus) {
      try {
        if (typeof rawDisconnect === 'function') rawDisconnect.call(prevBus, prevDest);
        else prevBus.disconnect?.(prevDest);
      } catch { /* ignore */ }
    }
    prevDest.stream?.getTracks?.().forEach(track => track.stop());
  };

  return {
    capture() {
      const ctx = pickContext();
      const bus = ctx ? buses.get(ctx) : null;
      if (!ctx || !bus) return null;
      detachActive();
      const dest = ctx.createMediaStreamDestination();
      tapNodes.add(dest);
      if (typeof rawConnect === 'function') rawConnect.call(bus, dest);
      else bus.connect(dest);
      activeDest = dest;
      activeBus = bus;
      const track = dest.stream?.getAudioTracks?.()[0] || null;
      return {
        track,
        stop() {
          if (activeDest === dest) {
            detachActive();
          } else {
            try {
              if (typeof rawDisconnect === 'function') rawDisconnect.call(bus, dest);
              else bus.disconnect?.(dest);
            } catch { /* ignore */ }
            dest.stream?.getTracks?.().forEach(t => t.stop());
          }
        },
      };
    },
  };
}

function sanitizeIceServers(raw) {
  if (!Array.isArray(raw)) return [];
  const servers = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const urls = typeof item.urls === 'string' && item.urls
      ? [item.urls]
      : Array.isArray(item.urls) ? item.urls.filter(u => typeof u === 'string' && u) : [];
    if (!urls.length) continue;
    const entry = {urls};
    if (typeof item.username === 'string' && item.username) entry.username = item.username;
    if (typeof item.credential === 'string' && item.credential) entry.credential = item.credential;
    servers.push(entry);
  }
  return servers;
}

// A home connection can drop out for a moment and come back by itself.
const COOP_RECOVER_MS = 5000;
const COOP_VIDEO_FPS = 30;
const COOP_MAX_VIDEO_BITRATE = 2_500_000;
const COOP_MAX_VIDEO_WIDTH = 1280;
const COOP_MAX_VIDEO_HEIGHT = 720;
const COOP_MAX_TRICKLE_ICE = 32;

// Only the embedded player can see its canvas and audio. Share only the game, never the tab,
// and restrict remote input to the game's Player 2 keys.
function bindCoop(player, audioTap) {
  const keys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'KeyQ', 'KeyE']);
  let stopCurrent = null;
  addEventListener('message', async event => {
    if (event.source !== parent || event.origin !== commons || event.data?.type !== 'arcade-coop-host') return;
    const port = event.ports[0];
    if (!port) return;
    if (stopCurrent) stopCurrent();
    let active = true;
    let peer, stream, audioCapture, recoverTimer;
    let offerSent = false;
    let remoteReady = false;
    let localIceCount = 0;
    let lastSeq = 0;
    const localIceQueue = [];
    const remoteIceQueue = [];
    const held = new Set();
    const downAt = new Map();
    const latchTimers = new Map();

    const dispatchKey = (code, down) => {
      const key = code === 'Space' ? ' ' : code.slice(-1).toLowerCase();
      const keyCode = key.toUpperCase().charCodeAt(0);
      const input = new KeyboardEvent(down ? 'keydown' : 'keyup', {code, key, bubbles: true, cancelable: true, composed: true});
      for (const name of ['keyCode', 'which']) Object.defineProperty(input, name, {value: keyCode});
      (player.shadowRoot.activeElement || player.shadowRoot.querySelector('canvas')).dispatchEvent(input);
    };

    const press = (code, down, immediate = false) => {
      if (!keys.has(code) || typeof down !== 'boolean') return;
      if (down) {
        const pending = latchTimers.get(code);
        if (pending !== undefined) {
          clearTimeout(pending);
          latchTimers.delete(code);
          held.add(code);
          downAt.set(code, performance.now());
          return;
        }
        if (held.has(code)) return;
        held.add(code);
        downAt.set(code, performance.now());
        dispatchKey(code, true);
        return;
      }
      if (!held.has(code)) return;
      held.delete(code);
      const elapsed = performance.now() - (downAt.get(code) || 0);
      if (!immediate && elapsed < BOXHEAD_MIN_TAP_MS && !document.hidden) {
        const timer = setTimeout(() => {
          latchTimers.delete(code);
          if (!held.has(code)) dispatchKey(code, false);
        }, Math.max(1, Math.ceil(BOXHEAD_MIN_TAP_MS - elapsed)));
        latchTimers.set(code, timer);
        return;
      }
      dispatchKey(code, false);
    };

    const releaseAll = () => {
      for (const [code, timer] of latchTimers) {
        clearTimeout(timer);
        if (!held.has(code)) dispatchKey(code, false);
      }
      latchTimers.clear();
      for (const code of Array.from(held)) press(code, false, true);
      downAt.clear();
    };

    const stop = (reason = '') => {
      if (!active) return;
      active = false;
      if (stopCurrent === stop) stopCurrent = null;
      clearTimeout(recoverTimer);
      releaseAll();
      audioCapture?.stop();
      audioCapture = null;
      stream?.getTracks().forEach(track => track.stop());
      peer?.close();
      port.postMessage(reason ? {type: 'closed', reason} : {type: 'closed'});
      port.close();
    };
    stopCurrent = stop;
    try {
      const iceServers = sanitizeIceServers(event.data.iceServers);
      const canvas = player.shadowRoot.querySelector('canvas');
      stream = canvas.captureStream(COOP_VIDEO_FPS);
      const track = stream.getVideoTracks()[0];
      if (track && 'contentHint' in track) track.contentHint = 'motion';
      peer = new RTCPeerConnection(iceServers.length ? {iceServers} : undefined);
      const videoSender = track ? peer.addTrack(track, stream) : null;
      audioCapture = audioTap?.capture() || null;
      if (audioCapture?.track) peer.addTrack(audioCapture.track, stream);
      const channel = peer.createDataChannel('player2', {ordered: false, maxRetransmits: 0});
      channel.onopen = () => { if (active) port.postMessage({type: 'connected'}); };
      channel.onclose = () => stop();
      channel.onmessage = ({data}) => {
        if (typeof data !== 'string' || data.length > 256) return;
        try {
          const msg = JSON.parse(data);
          if (Array.isArray(msg.held) && Number.isSafeInteger(msg.seq) && msg.seq > 0) {
            if (msg.seq <= lastSeq) return;
            lastSeq = msg.seq;
            const desired = new Set();
            for (const code of msg.held) if (keys.has(code)) desired.add(code);
            const wasHeld = keys.has(msg.code) && (held.has(msg.code) || latchTimers.has(msg.code));
            for (const code of desired) if (!held.has(code)) press(code, true);
            for (const code of Array.from(held)) if (!desired.has(code)) press(code, false);
            if (msg.tap === true && keys.has(msg.code) && !desired.has(msg.code) && !wasHeld) {
              press(msg.code, true);
              press(msg.code, false);
            }
            return;
          }
          press(msg.code, msg.down);
        } catch { /* Ignore malformed input from the remote player. */ }
      };
      const checkConnection = () => {
        clearTimeout(recoverTimer);
        if (!active) return;
        if (peer.connectionState === 'failed' || peer.iceConnectionState === 'failed') stop('ice-failed');
        else if (peer.connectionState === 'closed') stop();
        else if (peer.connectionState === 'disconnected' || peer.iceConnectionState === 'disconnected') {
          // Player 2 must not keep walking or shooting while their keys cannot arrive.
          releaseAll();
          recoverTimer = setTimeout(() => stop('ice-failed'), COOP_RECOVER_MS);
        }
      };
      peer.onconnectionstatechange = checkConnection;
      peer.oniceconnectionstatechange = checkConnection;
      const sendOffer = () => {
        if (offerSent || !active || !peer.localDescription?.sdp) return;
        offerSent = true;
        port.postMessage({type: 'offer', sdp: peer.localDescription.sdp});
        while (localIceQueue.length) {
          port.postMessage({type: 'ice', candidate: localIceQueue.shift()});
        }
      };
      peer.onicecandidate = ({candidate}) => {
        if (!active) return;
        if (!candidate) {
          sendOffer();
          return;
        }
        if (localIceCount >= COOP_MAX_TRICKLE_ICE) return;
        localIceCount += 1;
        const serialized = typeof candidate.toJSON === 'function' ? candidate.toJSON() : candidate;
        if (offerSent) port.postMessage({type: 'ice', candidate: serialized});
        else localIceQueue.push(serialized);
      };
      const addRemoteIce = candidate => {
        if (!active || !candidate || typeof peer.addIceCandidate !== 'function') return;
        if (!remoteReady) {
          if (remoteIceQueue.length < COOP_MAX_TRICKLE_ICE) remoteIceQueue.push(candidate);
          return;
        }
        peer.addIceCandidate(candidate).catch(() => {});
      };
      port.onmessage = ({data}) => {
        if (data.type === 'stop') stop();
        else if (data.type === 'answer') {
          peer.setRemoteDescription(data).then(() => {
            if (!active) return;
            remoteReady = true;
            while (remoteIceQueue.length) {
              peer.addIceCandidate?.(remoteIceQueue.shift()).catch(() => {});
            }
          }).catch(() => stop());
        } else if (data.type === 'ice') {
          addRemoteIce(data.candidate);
        }
      };
      await peer.setLocalDescription(await peer.createOffer());
      if (videoSender && typeof videoSender.getParameters === 'function' && typeof videoSender.setParameters === 'function') {
        const params = videoSender.getParameters() || {};
        const encodings = Array.isArray(params.encodings) && params.encodings.length ? params.encodings : [{}];
        const dpr = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 1 ? window.devicePixelRatio : 1;
        const wScale = canvas.width > COOP_MAX_VIDEO_WIDTH ? canvas.width / COOP_MAX_VIDEO_WIDTH : 1;
        const hScale = canvas.height > COOP_MAX_VIDEO_HEIGHT ? canvas.height / COOP_MAX_VIDEO_HEIGHT : 1;
        const scale = Math.max(dpr, wScale, hScale);
        encodings[0] = {
          ...encodings[0],
          maxBitrate: COOP_MAX_VIDEO_BITRATE,
          maxFramerate: COOP_VIDEO_FPS,
          ...(scale > 1 ? {scaleResolutionDownBy: scale} : {}),
        };
        params.encodings = encodings;
        if ('degradationPreference' in params) params.degradationPreference = 'maintain-framerate';
        Promise.resolve(videoSender.setParameters(params)).catch(() => {});
      }
      sendOffer();
    } catch { stop(); }
  });
}

// The player runtime belongs to the package version, so it loads only once the
// launch names that version, never from whatever version is active.
const GAME_READY_MS = 20000;

function loadingSteps(sizes = {}) {
  const parts = [['script', 0.1], ['engine', 0.4], ['movie', 0.4], ['start', 0.1]];
  const at = {};
  let last = -1;
  let ended = false;
  const tell = () => {
    const now = parts.reduce((sum, [name, weight]) => sum + weight * (at[name] || 0), 0);
    if (ended || now - last < 0.004) return;
    last = now;
    send('cozy-game-progress', {at: Math.min(0.99, now)});
  };
  const reach = (name, value) => {
    at[name] = Math.max(at[name] || 0, Math.min(1, value));
    tell();
  };
  return {
    reach,
    tell,
    async count(name, response) {
      const reader = response.clone().body?.getReader();
      if (!reader || !sizes[name]) return;
      let bytes = 0;
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        bytes += value.length;
        reach(name, bytes / sizes[name]);
      }
      reach(name, 1);
    },
    ready() {
      if (ended) return;
      ended = true;
      send('cozy-game-ready');
    },
    fail(text) {
      if (ended) return;
      ended = true;
      send('cozy-game-failed', {text});
    },
  };
}

function loadPlayer(src, pinnedSource) {
  if (!pinnedSource) {
    const existing = window.RufflePlayer?.newest?.();
    if (existing) return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => {
      // Ruffle's extension can win newest() even after our script loads. Only
      // the package's self-hosted source is the build the launch was tested with.
      const source = pinnedSource ? window.RufflePlayer?.sources?.local : window.RufflePlayer?.newest?.();
      if (source) resolve(source);
      else reject(new Error('Ruffle did not register a player'));
    };
    script.onerror = reject;
    document.head.append(script);
  });
}
// This entry point is called only by the pinned, no-eval Practice player.
function bindPractice(player) {
  let serial = 0;
  let live = null;
  let starting = false;
  window.arcadePracticeCall = (name, args) => {
    if (name === 'blocksCoachEnabled') return true;
    if (name !== 'blocksCoachEvent') return;
    const event = args?.[0];
    if (event?.type === 'spawn' && Number.isSafeInteger(event.seq)) {
      live = {serial: ++serial, seq: event.seq};
      send('arcade-coach-spawn', {serial, board: event.board, current: event.piece,
        hold: event.hold, queue: event.next, canHold: !event.after_hold});
    } else if (['layout', 'lock', 'end'].includes(event?.type)) {
      live = null;
      send('arcade-coach-clear');
    }
  };
  addEventListener('message', event => {
    if (event.origin !== commons || event.source !== parent) return;
    const {type, serial: id, ghosts} = event.data || {};
    if (type === 'arcade-practice-start' && !live && !starting && !finished) {
      starting = true;
      player.focus({preventScroll: true});
      const target = player.shadowRoot?.activeElement || player;
      const enter = kind => {
        const key = new KeyboardEvent(kind, {key: 'Enter', code: 'Enter', bubbles: true, composed: true});
        for (const field of ['keyCode', 'which']) Object.defineProperty(key, field, {value: 13});
        target.dispatchEvent(key);
      };
      enter('keydown');
      setTimeout(() => {enter('keyup'); starting = false;}, 90);
    }
    if (type === 'arcade-coach-plan' && live && live.serial === id && Array.isArray(ghosts)) {
      player.ruffle().callExternalInterface('as3_coachOverlay', {
        v: 1, seq: live.seq, layers: [{id: 'plan', until: 'lock', items: ghosts.slice(0, 2)}],
      });
    }
  });
}

// Enable the movie's own timed input queue only for the opponent in unranked Battle.
function bindBattlePractice(player) {
  let pending;
  let serial = 0;
  const actionsAllowed = new Set(['L', 'R', 'DL', 'DR', 'CW', 'CCW', 'SD', 'HD', 'HOLD']);
  window.arcadePracticeCall = (name, args) => {
    const event = args?.[0];
    if (name === 'blocksCoachBot' && event?.v === 1 && event.input === 1 && event.players === 2) return [1];
    if (name !== 'blocksCoachEvent' || event?.player !== 1) return;
    if (event.type === 'spawn' && !event.after_hold && Number.isSafeInteger(event.seq)) {
      pending = {serial: ++serial, seq: event.seq};
      send('arcade-bot-spawn', {serial, spawn: event});
    } else if (event.type === 'lock' || event.type === 'end') {
      pending = null;
    }
  };
  addEventListener('message', event => {
    if (finished || event.origin !== commons || event.source !== parent) return;
    const {type, serial: id, actions, delay, pace} = event.data || {};
    if (type !== 'arcade-bot-input' || !pending || id !== pending.serial ||
        !Array.isArray(actions) || actions.length > 32 || actions.at(-1) !== 'HD' ||
        !actions.every(action => actionsAllowed.has(action)) ||
        !Number.isInteger(delay) || delay < 0 || delay > 1400 ||
        !Number.isInteger(pace) || pace < 20 || pace > 110) return;
    const {seq} = pending;
    pending = null;
    const result = player.ruffle().callExternalInterface('as3_coachInput', {
      v: 1, player: 1, seq, actions, delay_ms: delay, pace_ms: pace, deadline_ms: 1500,
    });
    if (result?.ok) send('arcade-bot-in-play');
  });
}

// Live rooms: the movie's flash.net.Socket to the launch's rooms address becomes a
// binary WebSocket to the rooms Worker's byte stream when the launch names one, and to
// this origin's otherwise. Ruffle does this itself, no eval.
function roomsProxy(rooms, launch) {
  if (!rooms) return [];
  const worker = text(launch.roomsStreamUrl) && text(launch.roomsTicket);
  const stream = new URL(worker ? launch.roomsStreamUrl : '/arcade/rooms/stream', location.href);
  if (worker) {
    stream.searchParams.set('ticket', launch.roomsTicket);
    keepTicketFresh(stream, launch);
  } else stream.protocol = stream.protocol === 'https:' ? 'wss:' : 'ws:';
  return [{host: rooms.host, port: rooms.port, proxyUrl: stream.href}];
}

// A ticket lasts 30 minutes, but Ruffle keeps the address it was given at the start and the
// movie connects when the player opens a room, or again after a drop. So the newest ticket
// goes in as the socket opens. A failed refresh leaves the old one, which still has time left.
// Timers stop while a laptop sleeps, so a page that wakes or comes back online checks at once.
const TICKET_REFRESH_MS = 10 * 60 * 1000;
const TICKET_RETRY_MS = 60 * 1000;
const TICKET_TIMEOUT_MS = 15 * 1000;
function keepTicketFresh(stream, {session, version}) {
  const address = stream.href.split('?')[0] + '?';
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(url, ...rest) { super(String(url).startsWith(address) ? stream.href : url, ...rest); }
  };
  // The version says which package's key the session is encrypted with, after another package is activated.
  const body = JSON.stringify(text(version) ? {session, version} : {session});
  let renewed = Date.now();
  let timer = 0;
  let busy = false;
  const refresh = async () => {
    if (busy) return;
    busy = true;
    clearTimeout(timer);
    let wait = TICKET_RETRY_MS;
    try {
      const response = await window.fetch('/arcade/rooms/ticket', {method: 'POST', credentials: 'omit',
        headers: {'Content-Type': 'application/json'}, body, signal: AbortSignal.timeout(TICKET_TIMEOUT_MS)});
      if (response.status === 401) { // The launch itself is over.
        document.removeEventListener('visibilitychange', wake);
        removeEventListener('online', wake);
        return;
      }
      const {ticket} = response.ok ? await response.json() : {};
      if (text(ticket)) {
        stream.searchParams.set('ticket', ticket);
        renewed = Date.now();
        wait = TICKET_REFRESH_MS;
      }
    } catch { /* Offline, or the API is being deployed. */ }
    busy = false;
    timer = setTimeout(refresh, wait);
  };
  const wake = () => {
    if (document.visibilityState !== 'hidden' && Date.now() - renewed >= TICKET_REFRESH_MS) refresh();
  };
  document.addEventListener('visibilitychange', wake);
  addEventListener('online', wake);
  timer = setTimeout(refresh, TICKET_REFRESH_MS);
}

// Flashvars for the movie's rooms (blocks-and-friends docs/ROOMS.md). A challenge link
// reopens this cabinet on the Commons page with the join code in `room`.
const text = value => typeof value === 'string' && value !== '';
function roomsVars(rooms) {
  if (!rooms) return {};
  return {roomsHost: rooms.host, roomsPort: String(rooms.port),
    ...(text(rooms.room) ? {room: rooms.room} : {}),
    ...(text(rooms.room) && rooms.rejoin === true ? {roomRejoin: '1'} : {}),
    ...(text(rooms.game) ? {roomsLink: commons + '/arcade?game=' + encodeURIComponent(rooms.game) + '&room={code}'} : {})};
}

function playerVars(player) {
  if (!player || typeof player !== 'object') return {};
  return {...(text(player.name) ? {playerName: player.name} : {}),
    ...(text(player.avatar) ? {playerAvatar: player.avatar} : {}),
    ...(Number.isSafeInteger(player.rank) && player.rank > 0 ? {playerRank: String(player.rank)} : {}),
    ...(Number.isSafeInteger(player.half_stars) && player.half_stars >= 0 ? {playerHalfStars: String(player.half_stars)} : {})};
}

const SHELL_TABS = {rstris: 'hub', '': 'hub', sprint: 'sprint', marathon: 'marathon', battle: 'battle',
  practice: 'practice', 'shell-practice': 'practice', room: 'room',
  ultra: 'hub', survival: 'hub', mono: 'hub', nblox: 'hub'};
function bindShellMode() {
  window.arcadePracticeCall = (name, args) => {
    const mode = args?.[0];
    if (name === 'blocksShellMode' && typeof mode === 'string' && Object.hasOwn(SHELL_TABS, mode)) {
      send('arcade-shell-mode', {mode: SHELL_TABS[mode]});
    }
  };
}

const UPSCALE_MODES = new Set(['crisp', 'pixel', 'smooth', 'perf']);
const UPSCALE_LABELS = {crisp: 'HD Sharp', pixel: 'Pixel Crisp', smooth: 'Smooth HD', perf: 'Max FPS'};
const UPSCALE_QUALITY = {crisp: 'high', pixel: 'high', smooth: 'best', perf: 'low'};
const BOXHEAD_RATES = new Set([0, 60, 100, 120, 144]);
const DISPLAY_FPS_TIERS = [60, 100, 120, 144, 165, 240];

function snapDisplayFps(hz, isTouch) {
  const cap = isTouch ? 120 : 240;
  if (!Number.isFinite(hz) || hz < 50) return 60;
  let best = 60;
  let bestDiff = Infinity;
  for (const tier of DISPLAY_FPS_TIERS) {
    if (tier > cap) break;
    const diff = Math.abs(hz - tier);
    if (diff < bestDiff) { best = tier; bestDiff = diff; }
  }
  return best;
}

function detectDisplayFps(isTouch) {
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve(60);
  return new Promise(resolve => {
    const dts = [];
    let last = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (dts.length < 4) return resolve(60);
      dts.sort((a, b) => a - b);
      const median = dts[Math.floor(dts.length / 2)];
      resolve(snapDisplayFps(1000 / median, isTouch));
    };
    const timer = setTimeout(finish, 180);
    const step = ts => {
      if (done) return;
      if (last > 0) {
        const dt = ts - last;
        if (dt >= 2 && dt <= 50) dts.push(dt);
      }
      last = ts;
      if (dts.length >= 8) return finish();
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

function bindDisplay(player, initial) {
  let mode = UPSCALE_MODES.has(initial.upscale) ? initial.upscale : '';
  let hudOn = Boolean(initial.perfHud);
  const displayLabel = initial.detectedFps ? `${initial.detectedFps} Hz` : 'Native';
  const hud = document.querySelector('#perf');
  let rafId = null;
  let lastTs = 0;
  let lastPaint = 0;
  let hitches = 0;
  const deltas = [];
  const syncCanvas = () => {
    const canvas = player?.shadowRoot?.querySelector('canvas');
    if (canvas) canvas.style.imageRendering = mode === 'pixel' ? 'pixelated' : '';
  };
  const applyUpscale = next => {
    mode = UPSCALE_MODES.has(next) ? next : '';
    if (mode) document.body.dataset.upscale = mode;
    else delete document.body.dataset.upscale;
    syncCanvas();
  };
  const stopHud = () => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
    if (hud) hud.hidden = true;
  };
  const stepHud = ts => {
    if (!hudOn) return stopHud();
    if (lastTs) {
      const dt = ts - lastTs;
      if (dt > 0 && dt < 1000) {
        deltas.push(dt);
        if (deltas.length > 90) deltas.shift();
        if (dt > 34) hitches += 1;
      }
    }
    lastTs = ts;
    if (hud && ts - lastPaint >= 350 && deltas.length) {
      lastPaint = ts;
      const sorted = [...deltas].sort((a, b) => a - b);
      const avg = deltas.reduce((sum, v) => sum + v, 0) / deltas.length;
      const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))];
      const label = UPSCALE_LABELS[mode] || displayLabel;
      hud.textContent = `${Math.round(1000 / avg)} fps · ${avg.toFixed(1)} ms (p99 ${p99.toFixed(0)} ms) · hitches ${hitches} · ${label}`;
    }
    rafId = requestAnimationFrame(stepHud);
  };
  const applyHud = next => {
    hudOn = Boolean(next);
    if (!hud) return;
    if (!hudOn) return stopHud();
    deltas.length = 0;
    hitches = 0;
    lastTs = 0;
    lastPaint = 0;
    hud.hidden = false;
    hud.textContent = `Measuring… · ${UPSCALE_LABELS[mode] || displayLabel}`;
    if (rafId === null) rafId = requestAnimationFrame(stepHud);
  };
  applyUpscale(mode);
  applyHud(hudOn);
  addEventListener('message', event => {
    if (event.source !== parent || event.origin !== commons || event.data?.type !== 'arcade-display') return;
    if (typeof event.data.upscale === 'string') applyUpscale(event.data.upscale);
    if (typeof event.data.perfHud === 'boolean') applyHud(event.data.perfHud);
  });
  return syncCanvas;
}

addEventListener('message', async event => {
  if (event.source !== parent || event.origin === 'null' || started || event.data?.type !== 'arcade-launch') return;
  if (!parents.includes(event.origin)) return;
  started = true; commons = event.origin;
  const {launch, settings} = event.data;
  const loading = loadingSteps(launch.sizes);
  loading.tell();
  try {
    const shelled = launch.trusted === true && launch.game === 'blocks-shell';
    const classicFlash = !shelled && launch.kind === 'flash';
    const display = (settings && typeof settings.display === 'object' && settings.display) || {};
    const isBoxheadGame = BOXHEAD_GAMES.has(launch.game);
    const upscale = classicFlash && UPSCALE_MODES.has(display.upscale)
      ? display.upscale : (classicFlash && isBoxheadGame ? 'crisp' : '');
    if (shelled) document.body.dataset.shell = '';
    if (shelled || (classicFlash && Object.hasOwn(launch.input?.targets || {}, 'jump'))) {
      document.body.dataset.touchStage = '';
    }
    const enableTouch = bindInput(shelled ? {...launch.input, keys: {}} : launch.input,
      {game: launch.game, mouseAssist: display.mouseAssist, autoPause: display.autoPause});
    // The launch names the pinned package version; its runtime, assets and game API live under it.
    const base = new URL(launch.root || '.', location.href).href.replace(/\/$/, '');
    const practicing = launch.trusted === true && launch.game === 'practice';
    const battlePractice = launch.trusted === true && launch.game === 'battle-practice';
    const pinnedPractice = practicing || battlePractice;
    const bridged = pinnedPractice || (shelled && launch.bridge === true);
    const isTouchDevice = Boolean(window.matchMedia?.('(pointer: coarse)').matches || navigator.maxTouchPoints > 0);
    const coopAudioTap = launch.coop && launch.game === 'boxhead-2play' ? installCoopAudioTap() : null;
    const [runtime, detectedFps] = await Promise.all([
      loadPlayer(base + '/player/' + (bridged ? 'ruffle-practice-v1.js' : 'ruffle.js'), pinnedPractice || shelled),
      shelled ? detectDisplayFps(isTouchDevice) : Promise.resolve(0),
    ]);
    loading.reach('script', 1);
    const player = runtime.createPlayer();
    const syncCanvas = bindDisplay(player, {upscale, perfHud: display.perfHud, detectedFps});
    // Ruffle's ExternalInterface uses eval, which this frame deliberately disallows.
    // Observe the successful record acknowledgement without reading protocol bodies.
    const fetch = window.fetch.bind(window);
    const recorded = new Set();
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      if (response.url.startsWith(base + '/player/') && response.url.endsWith('.wasm')) loading.count('engine', response).catch(() => {});
      if (response.url === new URL(movieUrl).href) {
        if (response.ok) loading.count('movie', response).catch(() => {});
        else loading.fail('The game did not arrive. Check your internet, then try again.');
      }
      if (response.ok && response.url === base + '/compat/api' && response.headers.get('X-Arcade-Run') === 'finished') {
        if (!shelled) finish();
        else {
          const run = response.headers.get('X-Arcade-Run-Id');
          if (run && !recorded.has(run)) {
            // No finished latch in the shell: it can Retry or change mode.
            recorded.add(run);
            send('arcade-result', {run});
          }
        }
      }
      return response;
    };
    const rules = Object.entries(launch.origins).map(([origin, alias]) => [
      new RegExp('^https?://' + origin.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '/'),
      base + '/assets/' + alias + '/'
    ]);
    for (const origin of [...Object.keys(launch.origins), ...(launch.api_hosts || [])]) {
      rules.unshift([new RegExp('^https?://' + origin.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '/api(?:[?].*)?$'), base + '/compat/api']);
    }
    const movieUrl = base + '/assets/' + launch.entry;
    const movieFolder = movieUrl.replace(/[^/]*$/, '');
    rules.push([/^https:\/\/cdn\.ruffle\.rs\/pub\/swz\/tlf\/[\d.]+\/(textLayout_[\d.]+\.swz)$/, movieFolder + '$1']);
    rules.push([/^https?:\/\/[^/]+\/arcade\/(images\/.+)$/, movieFolder + '$1']);
    // Untrusted movies get no ExternalInterface (Ruffle installs it only with script
    // access and full networking) and no URL navigation. URLLoader, sockets and
    // loads stay available, fenced by this frame's connect-src.
    const trusted = launch.trusted === true;
    const rooms = launch.rooms && typeof launch.rooms.host === 'string' && Number.isInteger(launch.rooms.port)
      ? launch.rooms : null;
    const requestedRate = isBoxheadGame && BOXHEAD_RATES.has(display.frameRate)
      ? display.frameRate : (isBoxheadGame ? 60 : launch.frame_rate);
    const classicConfig = classicFlash ? {
      scale: 'showAll', forceScale: true, letterbox: 'off',
      wmode: 'direct', logLevel: 'error', maxExecutionDuration: 15,
      quality: UPSCALE_QUALITY[upscale] || 'high',
    } : shelled ? {
      wmode: 'direct', logLevel: 'error',
    } : {};
    player.config = {publicPath: base + '/player/', autoplay: 'on', splashScreen: false,
      contextMenu: 'off', openUrlMode: 'deny', urlRewriteRules: rules,
      ...classicConfig,
      ...(!shelled && requestedRate ? {frameRate: requestedRate} : {}),
      allowScriptAccess: trusted, allowNetworking: trusted ? 'all' : 'internal',
      unmuteOverlay: 'hidden', volume: settings.sound ? 1 : 0, socketProxy: roomsProxy(rooms, launch)};
    // Names are imported from the legacy page into the private package.
    for (const [name, kind] of trusted ? Object.entries(launch.callbacks) : []) {
      window[name] = () => {
        if (kind === 'result') finish();
        if (kind === 'error') { status.textContent = 'The game could not continue.'; send('arcade-error'); }
      };
    }
    if (practicing) bindPractice(player);
    if (battlePractice) bindBattlePractice(player);
    if (shelled && bridged) bindShellMode();
    // A hidden tab or another window takes the keys without a word to the movie. Taking
    // focus from the player tells the shell (its keys-lost hook), which pauses a solo run
    // and shows its keys-off notice in a room match. A key from here could not: Esc and P
    // toggle pause and mean Back and Play in the shell's menus.
    if (shelled) {
      const release = () => {
        if (!document.hidden && document.hasFocus()) return;
        let element = document.activeElement;
        while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
        if (element !== player) element?.blur?.();
        player.blur();
      };
      document.addEventListener('visibilitychange', release);
      addEventListener('blur', release);
    }
    document.querySelector('#game').append(player);
    const shown = () => {
      loading.reach('movie', 1);
      loading.reach('start', 1);
      requestAnimationFrame(() => requestAnimationFrame(loading.ready));
    };
    player.addEventListener('loadeddata', shown, {once: true});
    if (shelled) {
      addEventListener('message', event => {
        const {type, target} = event.data || {};
        if (event.source !== parent || event.origin !== commons ||
            type !== 'arcade-shell-go' || typeof target !== 'string') return;
        if (typeof player.as3_shellGo === 'function') {
          try { player.as3_shellGo(target); } catch {}
          player.focus({preventScroll: true});
        }
      });
    }
    await player.ruffle().load({url: movieUrl,
      // Ruffle hands an object's values to the movie as they are. The original page
      // URL-encoded them for Flash's own decoding; doing that here garbles them.
      parameters: {...(shelled && launch.shell_mode ? {startMode: launch.shell_mode} : {}),
        ...(shelled && isTouchDevice ? {touch: '1'} : {}),
        ...(shelled && detectedFps >= 60 ? {displayFps: String(detectedFps)} : {}),
        ...playerVars(launch.player),
        ...roomsVars(rooms),
        ...(launch.state_sync === true ? {stateUrl: base + '/compat/state'} : {}),
        sessionId: launch.session, sessionToken: '', loginId: '1',
        startParam: 'play', isForceLogin: 'true', isDemo: '', ip: '', externalId: launch.session,
        channelId: '0', timestamp: '0', numGamesToPlayAd: '0', isPrerollEnabled: 'false',
        isAnalyticsEnabled: 'false', apiUrl: base + '/compat/api', showChallenge: '0',
        prerollId: '-1', foeUserIds: '', blockedToByUserIds: '', theGamePath: ''}});
    status.textContent = '';
    setTimeout(shown, GAME_READY_MS);
    syncCanvas();
    player.focus({preventScroll: true});
    enableTouch(player);
    if (shelled && isTouchDevice && typeof player.as3_touchActive === 'function') {
      try { player.as3_touchActive(true); } catch {}
    }
    if (launch.coop && launch.game === 'boxhead-2play') bindCoop(player, coopAudioTap);
    send('arcade-input-ready');
    if (launch.reports) {
      import(new URL(launch.reports.root + 'cozy-perf-auto.mjs', location.href).href)
        .then(({startMonitor}) => startMonitor({game: launch.game, token: launch.reports.token}))
        .catch(() => {}); // The game plays on without its report.
    }
  } catch {
    status.textContent = 'Unable to load the game package.';
    loading.fail('The game did not load. Check your internet, then try again.');
    send('arcade-error');
  }
});
addEventListener('load', () => send('arcade-ready'));
