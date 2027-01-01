// Keyboard + Gamepad API input. Pads are polled once per simulation step so a
// press is never older than one frame when the sim consumes it.
export const KEYS = [
  { left: 'KeyA', right: 'KeyD', up: 'KeyW', down: 'KeyS', jump: 'Space', attack: 'KeyF', special: 'KeyG', shield: 'KeyH', grab: 'KeyR', smash: 'KeyT' },
  { left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown', jump: 'ShiftRight', attack: 'KeyK', special: 'KeyL', shield: 'Semicolon', grab: 'KeyO', smash: 'KeyP' },
];
const USED = new Set(KEYS.flatMap(k => Object.values(k)).concat(['Enter', 'Escape']));
const DEAD = .22;

export function keyboardInput(keys, k) {
  const x = Number(keys.has(k.right)) - Number(keys.has(k.left));
  const y = Number(keys.has(k.up)) - Number(keys.has(k.down));
  return { x, y, cx: 0, cy: 0, jump: keys.has(k.jump), attack: keys.has(k.attack), special: keys.has(k.special), shield: keys.has(k.shield),
    grab: keys.has(k.grab), smash: keys.has(k.smash), tapJump: true, tapSmash: true, start: false, active: x !== 0 || y !== 0 };
}

// Radial dead zone, rescaled so the stick reaches 1 just before its gate.
export function stick(ax = 0, ay = 0) {
  const m = Math.hypot(ax, ay);
  if (m < DEAD) return [0, 0];
  const k = Math.min(1, (m - DEAD) / (.92 - DEAD)) / m;
  return [ax * k, -ay * k];
}

// Standard mapping on a Switch Pro Controller: 0=B 1=A 2=Y 3=X 4=L 5=R 6=ZL 7=ZR 9=+ 12-15=d-pad.
// A lone sideways Joy-Con reports the same face cluster plus SL/SR as 4/5.
export function gamepadInput(pad) {
  if (!pad || !pad.connected) return null;
  const b = i => !!pad.buttons[i]?.pressed || (pad.buttons[i]?.value ?? 0) > .35;
  let [x, y] = stick(pad.axes[0], pad.axes[1]);
  const [cx, cy] = stick(pad.axes[2], pad.axes[3]);
  const dx = Number(b(15)) - Number(b(14)), dy = Number(b(12)) - Number(b(13));
  if (dx || dy) { x = dx; y = dy; }
  const single = pad.buttons.length < 12 || pad.axes.length < 4;
  return { x, y, cx, cy, attack: b(1), special: b(0), jump: b(2) || b(3), shield: single ? b(4) : b(6) || b(7), grab: single ? b(5) : b(4) || b(5),
    smash: false, tapJump: true, tapSmash: true, start: b(9) || b(8) || b(16),
    active: x !== 0 || y !== 0 || pad.buttons.some(q => q.pressed) };
}

export function merge(a, b) {
  if (!b) return a;
  const o = { ...a };
  for (const k of ['attack', 'special', 'jump', 'shield', 'grab', 'smash', 'start']) o[k] = a[k] || b[k];
  if (b.x || b.y) { o.x = b.x; o.y = b.y; }
  o.cx = b.cx; o.cy = b.cy;
  o.active = a.active || b.active;
  return o;
}

export function createInput(target = window) {
  const keys = new Set();
  const pressed = new Set();
  // Keys pressed since the last poll, so a tap shorter than one 60 Hz step is never lost.
  const tapped = new Set();
  const stamp = { t: 0 };
  target.addEventListener('keydown', e => {
    if (USED.has(e.code)) e.preventDefault();
    if (!e.repeat) { keys.add(e.code); pressed.add(e.code); tapped.add(e.code); stamp.t = e.timeStamp; }
  });
  target.addEventListener('keyup', e => keys.delete(e.code));
  target.addEventListener('blur', () => { keys.clear(); tapped.clear(); });
  const prev = [{}, {}];
  let padCount = 0;
  return {
    keys, stamp,
    pads() {
      const list = [...(navigator.getGamepads?.() || [])].filter(p => p && p.connected);
      padCount = list.length;
      return list;
    },
    get padCount() { return padCount; },
    // Returns [p1, p2] game inputs.
    poll() {
      const pads = this.pads();
      const down = tapped.size ? new Set([...keys, ...tapped]) : keys;
      tapped.clear();
      return [0, 1].map(i => merge(keyboardInput(down, KEYS[i]), gamepadInput(pads[i])));
    },
    // Edge-triggered menu actions for each player.
    menu(inputs) {
      const out = inputs.map((inp, i) => {
        const cur = { left: inp.x < -.5, right: inp.x > .5, up: inp.y > .5, down: inp.y < -.5, ok: inp.attack, back: inp.special, alt: inp.shield, start: inp.start };
        const edge = {};
        for (const k in cur) edge[k] = cur[k] && !prev[i][k];
        prev[i] = cur;
        return edge;
      });
      if (pressed.has('Enter')) out[0].start = true;
      if (pressed.has('Escape')) out[0].esc = true;
      pressed.clear();
      return out;
    },
    rumble(i, strength, ms) {
      const pad = this.pads()[i];
      const act = pad?.vibrationActuator;
      if (act?.playEffect) act.playEffect('dual-rumble', { duration: ms, strongMagnitude: strength, weakMagnitude: strength * .6 }).catch(() => {});
    },
  };
}
