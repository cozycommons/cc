import test from 'node:test';
import assert from 'node:assert/strict';
import { createMatch, stepMatch, knockback, STAGES, BUFFER } from '../src/sim.js';
import { ROSTER } from '../src/fighters.js';
import { stick, gamepadInput, keyboardInput, KEYS, merge, createInput } from '../src/input.js';

const N = {};
function ready(opts = {}) {
  const m = createMatch({ chars: [0, 1], ...opts });
  while (m.countdown > 0) stepMatch(m, [N, N]);
  return m;
}
const run = (m, n, a = N, b = N) => { for (let i = 0; i < n; i++) stepMatch(m, [typeof a === 'function' ? a(i) : a, typeof b === 'function' ? b(i) : b]); };
const press = (inp, hold = 1) => i => (i < hold ? inp : N);

test('countdown blocks input, then fighters start grounded', () => {
  const m = createMatch();
  stepMatch(m, [{ x: 1 }, N]);
  assert.equal(m.fighters[0].x, STAGES[0].spawns[0]);
  const r = ready();
  assert.equal(r.fighters[0].state, 'stand');
  assert.ok(r.fighters[0].ground);
});

test('jump squat lasts exactly 3 frames', () => {
  const m = ready(), f = m.fighters[0];
  run(m, 3, { jump: true });
  assert.equal(f.state, 'jumpsquat');
  run(m, 1, { jump: true });
  assert.equal(f.state, 'air');
  assert.ok(f.vy > 0);
});

test('releasing jump during jump squat gives a short hop', () => {
  const full = ready(), short = ready();
  run(full, 40, { jump: true });
  run(short, 40, press({ jump: true }, 1));
  const apex = m => m.fighters[0];
  let hi = 0, lo = 0;
  const a = ready(), b = ready();
  for (let i = 0; i < 40; i++) { stepMatch(a, [{ jump: true }, N]); hi = Math.max(hi, a.fighters[0].y); stepMatch(b, [i < 1 ? { jump: true } : N, N]); lo = Math.max(lo, b.fighters[0].y); }
  assert.ok(hi > lo * 1.5, `${hi} vs ${lo}`);
  assert.ok(apex(full) && apex(short));
});

test('double jump works once, then is spent until landing', () => {
  const m = ready(), f = m.fighters[0];
  run(m, 10, press({ jump: true }, 6));
  run(m, 2, press({ jump: true }));
  assert.equal(f.jumpsLeft, 0);
  const vy = f.vy;
  run(m, 2, press({ jump: true }));
  assert.ok(f.vy < vy);
  run(m, 120);
  assert.equal(f.jumpsLeft, 2);
  assert.ok(f.ground);
});

test('a button pressed during landing lag is buffered and comes out on the first actionable frame', () => {
  const m = ready(), f = m.fighters[0];
  run(m, 20, press({ jump: true }, 1));
  while (!f.ground) stepMatch(m, [N, N]);
  assert.equal(f.state, 'land');
  stepMatch(m, [{ attack: true }, N]);
  assert.equal(f.state, 'land');
  run(m, f.lag);
  assert.equal(f.state, 'attack');
  assert.equal(f.moveName, 'jab');
  assert.ok(BUFFER >= 6);
});

test('a keyboard smash tapped during landing keeps its direction after release', () => {
  const m = ready(), f = m.fighters[0];
  run(m, 20, press({ jump: true }));
  while (!f.ground) stepMatch(m, [N, N]);
  stepMatch(m, [keyboardInput(new Set(['KeyS', 'KeyT']), KEYS[0]), N]);
  run(m, f.lag);
  assert.equal(f.moveName, 'dsmash');
});

test('the smash key still grabs out of shield', () => {
  const m = ready();
  run(m, 2, { shield: true });
  stepMatch(m, [{ shield: true, smash: true }, N]);
  assert.equal(m.fighters[0].moveName, 'grab');
});

test('CPU jump anti-air leaves the ground before attacking', () => {
  const m = ready({ cpu: [7, 0] }), [cpu, foe] = m.fighters;
  m.rng = () => .75;
  cpu.ai.wait = 0;
  Object.assign(foe, { x: cpu.x + 1, y: 2.5, ground: null, state: 'air' });
  run(m, 6);
  assert.equal(cpu.ground, null);
  assert.equal(cpu.moveName, 'uair');
});

test('jab hits, deals damage and causes hitstop', () => {
  const m = ready(), [a, b] = m.fighters;
  b.x = a.x + 1.3;
  run(m, 5, press({ attack: true }));
  assert.ok(b.percent > 0);
  assert.ok(m.freeze > 0);
  const frame = m.frame;
  stepMatch(m, [N, N]);
  assert.equal(m.frame, frame, 'simulation is frozen during hitstop');
});

test('knockback grows with percent and shrinks with weight', () => {
  assert.ok(knockback(120, 15, 90, 30, 100) > knockback(20, 15, 90, 30, 100) * 2);
  assert.ok(knockback(100, 15, 80, 30, 100) > knockback(100, 15, 125, 30, 100));
});

test('a charged smash at high percent KOs off the side and costs a stock', () => {
  const m = ready(), [a, b] = m.fighters;
  b.x = a.x + 1.7; b.percent = 140;
  run(m, 240, i => (i < 30 ? { x: 1, attack: true, smash: true } : N));
  assert.equal(b.stocks, 2);
  assert.equal(a.stats.kos, 1);
  assert.equal(b.percent, 0);
});

test('shield blocks damage, shrinks, and breaks when depleted', () => {
  const m = ready(), [a, b] = m.fighters;
  b.x = a.x + 1.5;
  run(m, 70, i => (i > 3 && i < 6 ? { x: 1, attack: true, smash: true } : N), { shield: true });
  assert.equal(b.percent, 0);
  assert.ok(b.shieldHp < 40);
  b.shieldHp = 1;
  run(m, 12, N, { shield: true });
  assert.equal(b.state, 'shieldbreak');
});

test('grab beats shield and a throw launches', () => {
  const m = ready(), [a, b] = m.fighters;
  b.x = a.x + 1.3;
  run(m, 12, press({ grab: true }), { shield: true });
  assert.equal(a.state, 'grabbing');
  assert.equal(b.state, 'grabbed');
  run(m, 30, { x: 1 });
  assert.ok(b.percent > 5);
  assert.equal(b.state, 'hitstun');
});

test('roll and spot dodge are intangible', () => {
  const m = ready(), [a, b] = m.fighters;
  b.x = a.x + 1.5;
  run(m, 3, N, { shield: true });
  run(m, 14, i => (i === 0 ? { x: 1, attack: true, smash: true } : N), i => ({ shield: true, y: i > 4 ? -1 : 0 }));
  run(m, 20);
  assert.equal(b.percent, 0);
});

test('up special recovers and grabs the ledge; ledge grants intangibility', () => {
  const m = ready(), f = m.fighters[0];
  Object.assign(f, { x: -11.5, y: -6.5, ground: null, state: 'air', jumpsLeft: 0 });
  run(m, 36, i => (i < 1 ? { y: 1, special: true, x: .7 } : { x: 1 }));
  assert.equal(f.state, 'ledge');
  assert.ok(f.intang > 0);
  run(m, 60, i => (i > 12 ? { x: 1 } : N));
  assert.ok(f.ground && f.x > -8.2);
  assert.equal(f.state, 'stand');
});

test('falling past the bottom blast zone is a self-destruct and respawns with invulnerability', () => {
  const m = ready(), f = m.fighters[1];
  Object.assign(f, { x: 14, y: -5, ground: null, state: 'air', jumpsLeft: 0, usedUp: true });
  run(m, 60);
  assert.equal(f.stocks, 2);
  assert.equal(f.stats.sds, 1);
  run(m, 100);
  assert.equal(f.state, 'respawn');
  run(m, 300);
  assert.ok(f.invuln > 0 || f.ground);
});

test('losing the last stock ends the game with the right winner', () => {
  const m = ready({ stocks: 1 }), f = m.fighters[1];
  Object.assign(f, { x: 14, y: -12, ground: null, state: 'air' });
  run(m, 10);
  assert.equal(m.over.winner, 0);
});

test('timed match ends on time and the higher stock count wins', () => {
  const m = ready({ time: 1 });
  m.fighters[0].stocks = 2;
  run(m, 61);
  assert.equal(m.over.winner, 1);
});

test('projectiles travel, hit once and expire', () => {
  const m = ready({ chars: [2, 0] }), [a, b] = m.fighters;
  run(m, 40, press({ special: true }));
  assert.ok(b.percent > 0);
  assert.equal(m.projs.length, 0);
  assert.ok(a.state === 'stand' || a.state === 'attack');
});

test('counter reflects an attack back at the attacker', () => {
  const m = ready(), [a, b] = m.fighters;
  b.x = a.x + 1.5;
  run(m, 40, i => (i === 0 ? { y: -1, special: true } : N), i => (i === 1 ? { x: -1, attack: true, smash: true } : N));
  assert.equal(a.percent, 0);
  assert.ok(b.percent > 0);
});

test('same inputs and seed give the same match (deterministic)', () => {
  const play = () => { const m = createMatch({ chars: [1, 3], cpu: [9, 9], seed: 42 }); for (let i = 0; i < 3000; i++) stepMatch(m); return JSON.stringify(m.fighters.map(f => [f.x, f.y, f.percent, f.stocks])); };
  assert.equal(play(), play());
});

test('every fighter and stage survives long CPU matches without NaN or stalls', () => {
  for (let c = 0; c < ROSTER.length; c++) for (let s = 0; s < STAGES.length; s++) {
    const m = createMatch({ chars: [c, (c + 1) % ROSTER.length], stage: s, cpu: [9, 5], seed: c * 31 + s });
    let n = 0;
    while (!m.over && n++ < 60 * 480) {
      stepMatch(m);
      for (const f of m.fighters) assert.ok([f.x, f.y, f.vx, f.vy, f.kx, f.ky, f.percent].every(Number.isFinite), `${f.ch.id} ${f.state}`);
    }
    assert.ok(m.over, `match ${c}/${s} finished`);
  }
});

test('every move has sane frame data', () => {
  for (const ch of ROSTER) for (const [name, mv] of Object.entries(ch.moves)) {
    assert.ok(mv.total > 0, name);
    for (const h of mv.hits) assert.ok(h.s >= 1 && h.e >= h.s && h.e <= mv.total && h.r > 0, `${ch.id} ${name}`);
  }
});

test('stick dead zone, Switch button mapping and keyboard fallback', () => {
  assert.deepEqual(stick(.1, -.1), [0, 0]);
  assert.equal(stick(1, 0)[0], 1);
  assert.ok(stick(0, -1)[1] === 1, 'up on the stick is +y');
  const btn = on => Array.from({ length: 17 }, (_, i) => ({ pressed: on.includes(i), value: on.includes(i) ? 1 : 0 }));
  const pad = gamepadInput({ connected: true, mapping: 'standard', axes: [.9, 0, 0, -1], buttons: btn([1, 7]) });
  assert.ok(pad.attack && pad.shield && !pad.special && !pad.jump);
  assert.ok(pad.x > .9 && pad.cy === 1);
  assert.ok(gamepadInput({ connected: true, axes: [0, 0, 0, 0], buttons: btn([0, 3, 4, 9]) }).special);
  assert.equal(gamepadInput(null), null);
  const kb = keyboardInput(new Set(['KeyD', 'KeyF']), KEYS[0]);
  assert.ok(kb.x === 1 && kb.attack);
  assert.equal(merge(kb, pad).shield, true);
  assert.equal(merge(kb, null), kb);
});

test('attacking out of a run gives a dash attack', () => {
  const m = ready(), f = m.fighters[0];
  m.fighters[1].x = 30; m.fighters[1].y = 40;
  run(m, 14, { x: 1 });
  assert.ok(f.running);
  run(m, 1, { x: 1, attack: true });
  assert.equal(f.moveName, 'dash');
});

test('a held shield keeps blocking follow-up hits during shield stun', () => {
  const m = ready(), [a, b] = m.fighters;
  b.x = a.x + 1.5;
  run(m, 4, N, { shield: true });
  for (let i = 0; i < 40 && b.state !== 'shieldstun'; i++) stepMatch(m, [{ attack: i % 6 < 2 }, { shield: true }]);
  assert.equal(b.state, 'shieldstun');
  for (let i = 0; i < 60; i++) stepMatch(m, [{ attack: i % 6 < 2 }, { shield: true }]);
  assert.equal(b.percent, 0);
});

test('a timed match is not decided by a lost stock\'s damage, and nothing counts after the buzzer', () => {
  const m = ready({ stocks: 2, time: 10 }), [a, b] = m.fighters;
  a.percent = 80; b.percent = 150; b.y = -40; b.ground = null;
  run(m, 1);
  assert.equal(b.stocks, 1);
  a.stocks = 1;
  while (!m.over) stepMatch(m, [N, N]);
  assert.equal(m.over.winner, 1);
  a.x = 999; a.ground = null;
  run(m, 5);
  assert.equal(a.stocks, 1);
  assert.equal(a.stats.falls, 0);
});

test('a key tapped and released between two polls still registers once', () => {
  const handlers = {};
  globalThis.navigator ??= {};
  const input = createInput({ addEventListener: (type, fn) => { handlers[type] = fn; } });
  handlers.keydown({ code: 'Space', preventDefault() {}, timeStamp: 1 });
  handlers.keyup({ code: 'Space' });
  assert.equal(input.poll()[0].jump, true);
  assert.equal(input.poll()[0].jump, false);
});
