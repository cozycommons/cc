// Deterministic 60 Hz platform-fighter simulation. No DOM, no rendering.
import { ROSTER } from './fighters.js';
import { cpuInput } from './ai.js';

export const BUFFER = 7;
export const LAUNCH = 0.0032;
export const DECAY = 0.006;
export const SHIELD_MAX = 50;
const BUTTONS = ['attack', 'special', 'jump', 'shield', 'grab'];
const { abs, sign, min, max, hypot, floor, PI, cos, sin } = Math;
const clamp = (v, lo, hi) => max(lo, min(hi, v));
const approach = (v, target, step) => (v < target ? min(target, v + step) : max(target, v - step));
export const NEUTRAL = Object.freeze({ x: 0, y: 0, cx: 0, cy: 0 });

export const STAGES = [
  { id: 'skyhold', name: 'SKYHOLD', sub: 'Three platforms above the clouds',
    plats: [{ l: -8.2, r: 8.2, y: 0, bottom: -3.4, solid: true }, { l: -6, r: -2.3, y: 2.9 }, { l: 2.3, r: 6, y: 2.9 }, { l: -1.9, r: 1.9, y: 5.7 }],
    blast: { l: -25, r: 25, t: 20, b: -13 }, spawns: [-3.6, 3.6] },
  { id: 'zenith', name: 'ZENITH', sub: 'One flat platform. No excuses.',
    plats: [{ l: -9.2, r: 9.2, y: 0, bottom: -2.8, solid: true }],
    blast: { l: -26, r: 26, t: 20, b: -13 }, spawns: [-4, 4] },
  { id: 'forge', name: 'TIDAL FORGE', sub: 'A drifting platform over the foundry',
    plats: [{ l: -7.6, r: 7.6, y: 0, bottom: -3.2, solid: true }, { l: -1.9, r: 1.9, y: 3.1, move: { range: 4.2, period: 600 } }],
    blast: { l: -24, r: 24, t: 20, b: -13 }, spawns: [-3.6, 3.6] },
];

export function knockback(percent, damage, weight, base, growth) {
  return ((percent / 10 + percent * damage / 20) * (200 / (weight + 100)) * 1.4 + 18) * (growth / 100) + base;
}

function rng(m) {
  m.seed = (m.seed * 1664525 + 1013904223) >>> 0;
  return m.seed / 4294967296;
}

export function createMatch({ chars = [0, 1], stage = 0, stocks = 3, time = 0, cpu = [0, 0], seed = 7 } = {}) {
  const st = structuredClone(STAGES[stage]);
  st.plats.forEach(p => { if (p.move) { p.cx = (p.l + p.r) / 2; p.half = (p.r - p.l) / 2; p.dx = 0; } });
  st.ledges = st.plats.filter(p => p.solid).flatMap(p => [{ p, side: -1, holder: -1 }, { p, side: 1, holder: -1 }]);
  const m = { frame: 0, stage: st, fighters: [], projs: [], events: [], freeze: 0, countdown: 180, time: time * 60, timed: time > 0,
    over: null, seed, rng: () => rng(m) };
  chars.forEach((c, id) => {
    const ch = ROSTER[c];
    m.fighters.push({ id, ch, alt: chars.indexOf(c) !== id, cpu: cpu[id] || 0, ai: { q: [], wait: 20 },
      x: st.spawns[id], y: 0, vx: 0, vy: 0, kx: 0, ky: 0, face: id ? -1 : 1, ground: st.plats[0],
      state: 'stand', t: 0, move: null, moveName: '', charge: 0, dmgMul: 1, hitLog: {}, tgt: -1,
      percent: 0, stocks, jumpsLeft: ch.jumps, airdodged: false, usedUp: false, usedSide: false, ff: false, crouch: false,
      shieldHp: SHIELD_MAX, invuln: 0, intang: 0, stun: 0, tumble: false, lag: 0, drop: 0, ledge: null, ledgeCd: 0, ledgeGrabs: 0,
      grabT: 0, pum: 0, rollDir: 0, dodgeDir: false, climb: null, lastHitBy: -1, lastHitT: 0, holdOff: false,
      press: { attack: 0, special: 0, jump: 0, shield: 0, grab: 0, c: 0 }, cdir: { x: 0, y: 0 }, prev: NEUTRAL,
      nx: 9, ny: 9, flickX: 0, flickXT: 0, flickY: 0, flickYT: 0,
      stats: { dealt: 0, kos: 0, falls: 0, sds: 0 } });
  });
  return m;
}

const ev = (m, type, data) => m.events.push({ type, ...data });
const height = f => (f.state === 'stand' && f.crouch ? f.ch.h * .6 : f.state === 'down' ? f.ch.h * .45 : f.ch.h);
export const hurtbox = f => ({ l: f.x - f.ch.w / 2, r: f.x + f.ch.w / 2, b: f.y, t: f.y + height(f) });

function set(f, state) { f.state = state; f.t = 0; f.move = null; f.crouch = false; }
function setLand(f, lag) { set(f, 'land'); f.lag = lag; }
function take(f, k) { if (f.press[k] > 0) { f.press[k] = 0; return true; } return false; }
function takeFlick(f, axis) {
  const k = axis === 'x' ? 'flickXT' : 'flickYT';
  if (f[k] > 0) { f[k] = 0; return axis === 'x' ? f.flickX : f.flickY; }
  return 0;
}

function readInput(f, inp) {
  const p = f.prev;
  for (const k of BUTTONS) if (inp[k] && !p[k]) f.press[k] = BUFFER;
  if (inp.smash && !p.smash) f.press.attack = BUFFER;
  if ((inp.attack && !p.attack) || (inp.smash && !p.smash)) {
    f.smashInput = inp.smash ? inp : null;
  }
  for (const [a, n, fl, ft] of [['x', 'nx', 'flickX', 'flickXT'], ['y', 'ny', 'flickY', 'flickYT']]) {
    const v = inp[a] || 0, pv = p[a] || 0;
    if (abs(v) < .4 || (pv && sign(v) !== sign(pv))) f[n] = 0; else f[n]++;
    const full = abs(v) >= .8 ? sign(v) : 0, was = abs(pv) >= .8 ? sign(pv) : 0;
    if (full && full !== was && f[n] <= 4) { f[fl] = full; f[ft] = 7; }
    else if (f[ft] > 0) f[ft]--;
  }
  if (inp.tapJump && f.flickY > 0 && f.flickYT === 7) f.press.jump = BUFFER;
  const cm = hypot(inp.cx || 0, inp.cy || 0), pcm = hypot(p.cx || 0, p.cy || 0);
  if (cm > .6 && pcm <= .6) { f.press.c = BUFFER; f.cdir = { x: inp.cx, y: inp.cy }; }
}

function start(m, f, name) {
  let mv = f.ch.moves[name];
  if (!f.ground && mv.airVer) { name = mv.airVer; mv = f.ch.moves[name]; }
  f.state = 'attack'; f.t = 0; f.move = mv; f.moveName = name; f.charge = 0; f.dmgMul = 1; f.hitLog = {}; f.holdOff = false;
  f.crouch = false; f.ff = false;
  if (!f.ground && !mv.air) f.vy = max(f.vy, -.08);
}

function dirName(x, y, f, air) {
  const ax = abs(x), ay = abs(y);
  if (ay > .45 && ay >= ax) return y > 0 ? 'u' : 'd';
  if (ax > .35) return air ? (sign(x) === f.face ? 'f' : 'b') : 'f';
  return 'n';
}

function groundAttack(m, f, inp, cstick) {
  if (!cstick && f.smashInput) inp = f.smashInput;
  const x = cstick ? f.cdir.x : inp.x, y = cstick ? f.cdir.y : inp.y;
  const d = dirName(x, y, f, false);
  const smash = cstick || inp.smash || (inp.tapSmash && ((d === 'f' && f.flickXT > 0) || (d !== 'f' && d !== 'n' && f.flickYT > 0)));
  if (d === 'f') f.face = sign(x);
  let name;
  if (smash) name = d === 'u' ? 'usmash' : d === 'd' ? 'dsmash' : 'fsmash';
  else if (f.running && d !== 'u' && d !== 'd') name = 'dash';
  else name = d === 'u' ? 'utilt' : d === 'd' ? 'dtilt' : d === 'f' ? 'ftilt' : 'jab';
  start(m, f, name);
}

function airAttack(m, f, inp, cstick) {
  const d = dirName(cstick ? f.cdir.x : inp.x, cstick ? f.cdir.y : inp.y, f, true);
  start(m, f, d === 'n' ? 'nair' : d + 'air');
}

function startSpecial(m, f, inp) {
  const ax = abs(inp.x), ay = abs(inp.y);
  let n = 'nspecial';
  if (ay > .5 && ay >= ax) n = inp.y > 0 ? 'uspecial' : 'dspecial';
  else if (ax > .5) n = 'sspecial';
  const mv = f.ch.moves[n];
  if (!f.ground && ((n === 'uspecial' && f.usedUp) || (mv.once && f.usedSide))) return false;
  if (ax > .25) f.face = sign(inp.x);
  if (!f.ground) { if (n === 'uspecial') f.usedUp = true; if (mv.once) f.usedSide = true; }
  start(m, f, n);
  return true;
}

function doJump(m, f, inp, v, kind) {
  f.vy = v; f.ky = 0; f.ground = null; f.ff = false;
  if (abs(inp.x) > .3) f.vx = kind === 'jump' ? clamp(f.vx + inp.x * .03, -f.ch.run, f.ch.run) : inp.x * f.ch.airSpeed;
  else if (kind === 'djump') f.vx *= .5;
  set(f, 'air');
  ev(m, kind, { id: f.id, x: f.x, y: f.y });
}

function groundActions(m, f, inp) {
  if (take(f, 'grab')) { start(m, f, 'grab'); return true; }
  if (inp.shield && f.shieldHp > 4) {
    if (take(f, 'attack')) start(m, f, 'grab');
    else { set(f, 'shield'); f.press.shield = 0; f.flickXT = f.flickYT = 0; }
    return true;
  }
  if (f.press.special > 0 && startSpecial(m, f, inp)) { f.press.special = 0; return true; }
  if (take(f, 'c')) { groundAttack(m, f, inp, true); return true; }
  if (take(f, 'attack')) { groundAttack(m, f, inp, false); return true; }
  if (take(f, 'jump')) { set(f, 'jumpsquat'); return true; }
  return false;
}

function airActions(m, f, inp) {
  if (!f.airdodged && take(f, 'shield')) {
    set(f, 'airdodge'); f.airdodged = true; f.ff = false;
    const mag = hypot(inp.x, inp.y);
    f.dodgeDir = mag > .4;
    if (f.dodgeDir) { f.vx = inp.x / mag * .36; f.vy = inp.y / mag * .36; } else { f.vx *= .5; f.vy = max(f.vy, -.06); }
    ev(m, 'dodge', { id: f.id, x: f.x, y: f.y + f.ch.h / 2 });
    return true;
  }
  if (f.press.special > 0 && startSpecial(m, f, inp)) { f.press.special = 0; return true; }
  if (take(f, 'c')) { airAttack(m, f, inp, true); return true; }
  if (take(f, 'attack') || take(f, 'grab')) { airAttack(m, f, inp, false); return true; }
  if (f.jumpsLeft > 0 && take(f, 'jump')) { f.jumpsLeft--; doJump(m, f, inp, f.ch.djV, 'djump'); return true; }
  return false;
}

function drift(f, inp, scale = 1) {
  const ch = f.ch;
  if (abs(inp.x) > .2) f.vx = approach(f.vx, inp.x * ch.airSpeed, ch.airAccel * scale * (sign(inp.x) !== sign(f.vx) ? 1.6 : 1));
  else f.vx = approach(f.vx, 0, .0035);
  if (f.vy < 0 && inp.y < -.7 && f.flickYT > 0 && f.flickY < 0 && !f.ff) { f.ff = true; f.flickYT = 0; }
}

function releaseGrab(m, f) {
  const tg = m.fighters[f.tgt];
  f.tgt = -1;
  if (tg && tg.state === 'grabbed') {
    if (tg.ground) setLand(tg, 10); else set(tg, 'air');
    tg.vx = f.face * .1;
  }
}

function pin(f, tg, lift = 0) {
  const g = f.ground;
  let x = f.x + f.face * (f.ch.w * .5 + tg.ch.w * .5 + .05);
  if (g) x = clamp(x, g.l + .05, g.r - .05);
  Object.assign(tg, { x, y: f.y + lift, vx: 0, vy: 0, kx: 0, ky: 0, face: -f.face, ground: lift ? null : g });
}

function shieldBreak(m, f) {
  set(f, 'shieldbreak');
  f.ground = null; f.vy = .42; f.vx = 0; f.shieldHp = SHIELD_MAX * .75;
  ev(m, 'break', { id: f.id, x: f.x, y: f.y + f.ch.h / 2 });
}

function grabLedge(m, f, inp) {
  if (f.ledgeCd > 0 || f.vy + f.ky > .02 || inp.y < -.6) return false;
  for (const lg of m.stage.ledges) {
    if (lg.holder >= 0) continue;
    const ex = lg.side < 0 ? lg.p.l : lg.p.r;
    const out = (f.x - ex) * lg.side, top = f.y + f.ch.h - lg.p.y;
    if (out < -.15 || out > 1.25 || top < -.5 || top > 1.5) continue;
    set(f, 'ledge');
    f.ledge = lg; lg.holder = f.id;
    f.x = ex + lg.side * (f.ch.w / 2 + .05); f.y = lg.p.y - f.ch.h * .95; f.face = -lg.side;
    f.vx = f.vy = f.kx = f.ky = 0; f.ff = false;
    f.jumpsLeft = f.ch.jumps - 1; f.usedUp = false; f.usedSide = false; f.airdodged = false;
    if (f.ledgeGrabs++ < 3) f.intang = max(f.intang, 34);
    ev(m, 'ledge', { id: f.id, x: ex, y: lg.p.y });
    return true;
  }
  return false;
}

function leaveLedge(f, cd = 26) {
  if (f.ledge) { f.ledge.holder = -1; f.ledge = null; f.ledgeCd = cd; }
}

function chargeHeld(inp, mv) {
  return mv.charge.btn === 'special' ? inp.special : inp.attack || inp.smash || hypot(inp.cx || 0, inp.cy || 0) > .6;
}

function endMove(m, f) {
  const mv = f.move;
  if (f.tgt >= 0) releaseGrab(m, f);
  if (f.ground) set(f, 'stand'); else set(f, mv.helpless ? 'helpless' : 'air');
}

function tick(m, f, inp) {
  f.t++;
  for (const k of ['invuln', 'intang', 'ledgeCd', 'drop', 'pum']) if (f[k] > 0) f[k]--;
  for (const k in f.press) if (f.press[k] > 0) f.press[k]--;
  if (f.lastHitT > 0 && --f.lastHitT === 0) f.lastHitBy = -1;
  if (f.state !== 'shield' && f.state !== 'shieldstun') f.shieldHp = min(SHIELD_MAX, f.shieldHp + .07);
  act(m, f, inp);
}

function act(m, f, inp) {
  const ch = f.ch, wasRunning = f.running;
  f.running = false;
  const g = f.ground;
  switch (f.state) {
    case 'stand': {
      if (!g) { set(f, 'air'); break; }
      f.running = wasRunning;
      if (groundActions(m, f, inp)) break;
      f.running = false;
      const ax = abs(inp.x);
      f.crouch = inp.y < -.6 && ax < .5;
      if (f.crouch && !g.solid && takeFlick(f, 'y') < 0) { f.ground = null; f.drop = 14; f.y -= .06; set(f, 'air'); break; }
      let target = 0;
      if (!f.crouch && ax > .2) {
        target = sign(inp.x) * (ax > .8 ? ch.run : ch.walk * min(1, ax / .8));
        if (sign(inp.x) !== f.face) { f.face = sign(inp.x); if (abs(f.vx) > ch.walk) ev(m, 'skid', { id: f.id, x: f.x, y: f.y }); }
      }
      const was = abs(f.vx);
      f.vx = approach(f.vx, target, target ? ch.accel : ch.traction);
      f.running = abs(f.vx) > ch.walk * 1.25;
      if (f.running && was <= ch.walk * 1.25) ev(m, 'dash', { id: f.id, x: f.x, y: f.y, dir: f.face });
      break;
    }
    case 'jumpsquat': {
      f.vx = approach(f.vx, 0, ch.traction * .5);
      if (inp.y > .5 && f.press.special > 0 && startSpecial(m, f, inp)) { f.press.special = 0; break; }
      if (inp.y > .5 && take(f, 'attack')) { groundAttack(m, f, inp, false); break; }
      if (f.cdir.y > .5 && take(f, 'c')) { groundAttack(m, f, inp, true); break; }
      if (f.t >= 3) {
        const held = inp.jump || (inp.tapJump && inp.y > .6);
        f.jumpsLeft = ch.jumps - 1;
        doJump(m, f, inp, held ? ch.jumpV : ch.hopV, 'jump');
      }
      break;
    }
    case 'air':
      if (airActions(m, f, inp)) break;
      drift(f, inp);
      grabLedge(m, f, inp);
      break;
    case 'helpless':
      drift(f, inp, .8);
      grabLedge(m, f, inp);
      break;
    case 'land':
      f.vx = approach(f.vx, 0, ch.traction);
      if (!g) { set(f, 'air'); break; }
      if (f.t >= f.lag) { set(f, 'stand'); act(m, f, inp); }
      break;
    case 'attack': {
      const mv = f.move;
      if (mv.charge && f.t === mv.charge.f && f.charge < mv.charge.max && chargeHeld(inp, mv)) {
        f.t--; f.charge++;
        if (f.charge % 10 === 1) ev(m, 'charge', { id: f.id, x: f.x, y: f.y + ch.h / 2 });
      }
      const t = f.t;
      let held = false;
      if (mv.imp) for (const i of mv.imp) if (i.f === t) {
        if (i.stick) {
          let dx = inp.x, dy = inp.y; const mag = hypot(dx, dy);
          if (mag < .3) { dx = 0; dy = 1; } else { dx /= mag; dy /= mag; }
          f.vx = dx * i.stick; f.vy = dy * i.stick; if (abs(dx) > .3) f.face = sign(dx);
        } else {
          if (i.vx != null) f.vx = f.face * i.vx;
          if (i.steer) f.vx = inp.x * i.steer;
          if (i.vy != null) f.vy = i.vy;
        }
        f.ky = 0; f.ff = false;
        if (f.vy > 0) f.ground = null;
      }
      if (mv.hold && !f.holdOff) for (const h of mv.hold) if (t >= h.s && t <= h.e) {
        held = true;
        if (h.run) f.vx = f.face * ch.run * h.run;
        if (h.vx != null) f.vx = f.face * h.vx;
        if (h.vy != null && !f.ground) f.vy = h.vy;
      }
      if (mv.proj && t === mv.proj.f) {
        const pj = mv.proj;
        if (m.projs.filter(p => p.owner === f.id && p.kind === pj.kind).length < pj.max) {
          m.projs.push({ owner: f.id, kind: pj.kind, x: f.x + f.face * pj.x * ch.size, y: f.y + pj.y * ch.size, vx: f.face * pj.v, vy: 0,
            r: pj.r, life: pj.life, hb: { ...pj.hb, d: pj.hb.d * ch.dmg }, born: m.frame });
          ev(m, 'shoot', { id: f.id, kind: pj.kind, x: f.x + f.face * pj.x, y: f.y + pj.y });
        }
      }
      if (mv.intang && t === mv.intang[0]) f.intang = max(f.intang, mv.intang[1] - mv.intang[0]);
      if (mv.quake === t && f.ground) ev(m, 'quake', { id: f.id, x: f.x, y: f.y });
      if (mv.hits.length && mv.hits[0].s === t) ev(m, 'swing', { id: f.id, x: f.x, y: f.y + ch.h / 2, heavy: !!mv.smash || mv.hits[0].d > 11, charge: f.charge });
      if (mv.throw) {
        const tg = m.fighters[f.tgt];
        if (tg && tg.state === 'grabbed') {
          if (t < mv.throw.f) pin(f, tg);
          else if (t === mv.throw.f) { f.tgt = -1; applyHit(m, f, tg, mv.throw, 1, null, true); }
        }
      }
      if (mv.next && t >= mv.window && take(f, 'attack')) { start(m, f, mv.next); break; }
      if (f.ground) { if (!held) f.vx = approach(f.vx, 0, ch.traction * 1.4); }
      else {
        drift(f, inp, mv.air ? 1 : mv.drift ?? .5);
        if (mv.ledge && t >= mv.ledge && grabLedge(m, f, inp)) break;
      }
      if (t >= mv.total) endMove(m, f);
      break;
    }
    case 'shield':
      f.vx = approach(f.vx, 0, ch.traction * 2);
      f.shieldHp -= .14;
      if (f.shieldHp <= 0) { shieldBreak(m, f); break; }
      if (!g) { set(f, 'air'); break; }
      if (take(f, 'jump')) { set(f, 'jumpsquat'); break; }
      if (take(f, 'attack') || take(f, 'grab')) { start(m, f, 'grab'); break; }
      if (f.t > 1) {
        const fx = takeFlick(f, 'x');
        if (fx) { set(f, 'roll'); f.rollDir = fx; ev(m, 'dodge', { id: f.id, x: f.x, y: f.y + ch.h / 2 }); break; }
        if (inp.y < -.7 && takeFlick(f, 'y') < 0) {
          if (!g.solid && inp.x === 0 && f.t > 6) { f.ground = null; f.drop = 14; f.y -= .06; set(f, 'air'); break; }
          set(f, 'spotdodge'); ev(m, 'dodge', { id: f.id, x: f.x, y: f.y + ch.h / 2 }); break;
        }
      }
      if (!inp.shield && f.t >= 4) setLand(f, 7);
      break;
    case 'shieldstun':
      f.vx = approach(f.vx, 0, ch.traction * .8);
      if (f.t >= f.stun) { set(f, inp.shield ? 'shield' : 'stand'); f.t = 5; }
      break;
    case 'shieldbreak':
      break;
    case 'dizzy':
      f.vx = approach(f.vx, 0, ch.traction);
      if (f.t >= 150) set(f, 'stand');
      break;
    case 'roll':
      if (f.t === 4) f.intang = max(f.intang, 13);
      f.vx = f.t >= 4 && f.t <= 18 ? f.rollDir * .26 : approach(f.vx, 0, .03);
      if (f.t >= 30) {
        const foe = m.fighters.find(o => o !== f && o.stocks > 0);
        if (foe) f.face = sign(foe.x - f.x) || f.face;
        set(f, 'stand');
      }
      break;
    case 'spotdodge':
      f.vx = approach(f.vx, 0, ch.traction * 2);
      if (f.t === 3) f.intang = max(f.intang, 15);
      if (f.t >= 26) set(f, 'stand');
      break;
    case 'airdodge':
      if (f.t === 3) f.intang = max(f.intang, f.dodgeDir ? 17 : 26);
      if (f.dodgeDir && f.t < 18) { f.vx *= .9; f.vy *= .9; }
      if (f.t >= (f.dodgeDir ? 46 : 38)) set(f, 'air');
      else if (f.t > 24) grabLedge(m, f, inp);
      break;
    case 'hitstun':
      if (take(f, 'shield')) f.tech = 20;
      if (f.tech > 0) f.tech--;
      if (f.t >= f.stun) { set(f, g ? 'stand' : 'air'); f.tumble = false; }
      break;
    case 'down':
      f.vx = approach(f.vx, 0, ch.traction * 2);
      if (f.t === 12) f.intang = max(f.intang, 14);
      if (f.t >= 34) set(f, 'stand');
      break;
    case 'ledge': {
      const lg = f.ledge;
      f.vx = f.vy = 0;
      if (f.t < 10) break;
      const toward = inp.x * -lg.side;
      if (inp.jump && !f.prev.jump) {
        leaveLedge(f); f.press.jump = 0;
        f.vy = ch.jumpV * 1.05; f.vx = -lg.side * .07; set(f, 'air'); f.intang = max(f.intang, 8);
        ev(m, 'jump', { id: f.id, x: f.x, y: f.y });
      } else if (f.press.attack > 0 || f.press.shield > 0 || toward > .6 || inp.y > .6) {
        const kind = take(f, 'attack') ? 'attack' : take(f, 'shield') ? 'roll' : 'up';
        const ex = lg.side < 0 ? lg.p.l : lg.p.r;
        f.climb = { kind, x0: f.x, y0: f.y, x1: ex - lg.side * (kind === 'roll' ? 3.2 : .9), y1: lg.p.y, total: kind === 'roll' ? 40 : kind === 'attack' ? 20 : 30, p: lg.p };
        leaveLedge(f, 40); set(f, 'ledgeclimb');
        f.intang = max(f.intang, f.climb.total - 3);
        f.press.jump = 0;
      } else if (toward < -.6 || inp.y < -.6 || f.t > 300) {
        leaveLedge(f); set(f, 'air'); f.vx = toward < -.6 ? lg.side * .08 : 0; f.vy = -.03;
      }
      break;
    }
    case 'ledgeclimb': {
      const c = f.climb, k = min(1, f.t / c.total);
      f.x = c.x0 + (c.x1 - c.x0) * (k < .4 ? 0 : (k - .4) / .6);
      f.y = c.y0 + (c.y1 - c.y0) * min(1, k / .4);
      f.vx = f.vy = 0;
      if (f.t >= c.total) {
        f.ground = c.p; f.y = c.y1; f.jumpsLeft = ch.jumps; f.ledgeGrabs = 0; f.climb = null;
        if (c.kind === 'attack') start(m, f, 'getupAttack'); else set(f, 'stand');
      }
      break;
    }
    case 'grabbing': {
      const tg = m.fighters[f.tgt];
      f.vx = approach(f.vx, 0, ch.traction * 2);
      if (!tg || tg.state !== 'grabbed') { f.tgt = -1; set(f, 'stand'); break; }
      pin(f, tg);
      if (f.t > 8) {
        const ax = abs(inp.x), ay = abs(inp.y);
        if (ax > .6 || ay > .6) {
          const name = ay > ax ? (inp.y > 0 ? 'throwU' : 'throwD') : sign(inp.x) === f.face ? 'throwF' : 'throwB';
          const keep = f.tgt; start(m, f, name); f.tgt = keep; break;
        }
      }
      if (f.pum === 0 && take(f, 'attack')) {
        f.pum = 16; tg.percent = min(999, tg.percent + 1.5 * ch.dmg); f.stats.dealt += 1.5 * ch.dmg;
        ev(m, 'hit', { id: f.id, tid: tg.id, x: tg.x, y: tg.y + tg.ch.h * .6, d: 1.5, kb: 10, dir: f.face, pummel: true });
      }
      if (--f.grabT <= 0) { releaseGrab(m, f); setLand(f, 16); f.vx = -f.face * .06; }
      break;
    }
    case 'grabbed': {
      const by = m.fighters.find(o => o.tgt === f.id);
      if (!by) { set(f, g ? 'stand' : 'air'); break; }
      for (const k in f.press) if (f.press[k] === BUFFER - 1) by.grabT -= 5;
      if (f.flickXT === 7 || f.flickYT === 7) by.grabT -= 5;
      break;
    }
    case 'dead':
      if (f.t >= 50) {
        set(f, 'respawn');
        f.x = f.id ? 2 : -2; f.y = 10; f.vx = f.vy = f.kx = f.ky = 0; f.percent = 0; f.face = f.id ? -1 : 1;
        f.invuln = 400; f.shieldHp = SHIELD_MAX; f.jumpsLeft = ch.jumps; f.usedUp = f.usedSide = f.airdodged = false;
        ev(m, 'respawn', { id: f.id, x: f.x, y: f.y });
      }
      break;
    case 'respawn':
      f.vx = f.vy = 0;
      if (f.t <= 40) f.y = 10 - 3.8 * (f.t / 40);
      else {
        const acted = abs(inp.x) > .5 || abs(inp.y) > .5 || BUTTONS.some(b => f.press[b] > 0);
        if (acted || f.t > 220) { set(f, 'air'); f.invuln = 120; f.jumpsLeft = ch.jumps; if (inp.y < -.5) f.press.jump = 0; }
      }
      break;
  }
}

function landOn(m, f, plat, vyIn) {
  const ch = f.ch;
  Object.assign(f, { ground: plat, y: plat.y, vy: 0, ky: 0, jumpsLeft: ch.jumps, airdodged: false, usedUp: false, usedSide: false, ff: false, ledgeGrabs: 0 });
  ev(m, 'land', { id: f.id, x: f.x, y: f.y, hard: vyIn < -.3 || f.state === 'hitstun' });
  switch (f.state) {
    case 'hitstun':
      if (!f.tumble) break;
      if (f.tech > 0) { setLand(f, 18); f.intang = 18; f.kx = 0; ev(m, 'tech', { id: f.id, x: f.x, y: f.y }); }
      else { set(f, 'down'); f.kx *= .4; }
      f.tumble = false;
      break;
    case 'attack': {
      const mv = f.move;
      if (mv.onLand) start(m, f, mv.onLand);
      else if (mv.air) setLand(f, f.t > 2 && f.t < mv.total - 5 ? mv.ll : 3);
      else if (mv.helpless || mv.landLag) setLand(f, mv.landLag || 14);
      break;
    }
    case 'airdodge': setLand(f, f.dodgeDir ? 16 : 10); break;
    case 'helpless': setLand(f, 12); break;
    case 'shieldbreak': set(f, 'dizzy'); break;
    case 'air': setLand(f, vyIn < -ch.fall * 1.05 ? 4 : 2); break;
  }
}

const AIRBORNE_FIXED = new Set(['ledge', 'ledgeclimb', 'grabbed', 'dead', 'respawn', 'out']);
const EDGE_STOP = new Set(['attack', 'shield', 'shieldstun', 'roll', 'spotdodge', 'land', 'grabbing', 'jumpsquat', 'dizzy', 'down']);

function integrate(m, f) {
  if (AIRBORNE_FIXED.has(f.state)) return;
  const ch = f.ch, hw = ch.w / 2;
  const ks = hypot(f.kx, f.ky);
  if (ks > 0) { const n = max(0, ks - DECAY) / ks; f.kx *= n; f.ky *= n; }
  const px = f.x, py = f.y;
  if (f.ground) {
    const g = f.ground;
    if (g.dx) f.x += g.dx;
    f.x += f.vx + f.kx;
    f.kx = approach(f.kx, 0, ch.traction);
    f.y = g.y;
    if (f.ky > 0) { f.ground = null; return; }
    if (f.x < g.l || f.x > g.r) {
      if (EDGE_STOP.has(f.state) && !(f.state === 'attack' && f.move.walkOff)) { f.x = clamp(f.x, g.l, g.r); f.vx = 0; f.kx = 0; }
      else { f.ground = null; f.jumpsLeft = min(f.jumpsLeft, ch.jumps - 1); if (f.state === 'stand') set(f, 'air'); }
    }
    return;
  }
  const noGrav = (f.state === 'airdodge' && f.dodgeDir && f.t < 18);
  if (!noGrav) {
    const gs = f.state === 'attack' && f.move.gravity != null ? f.move.gravity : 1;
    f.vy -= ch.gravity * gs;
    const cap = f.ff ? ch.fastFall : ch.fall;
    const holding = f.state === 'attack' && f.move.hold && !f.holdOff && f.move.hold.some(h => h.vy != null && f.t >= h.s && f.t <= h.e);
    if (f.vy < -cap && !holding) f.vy = -cap;
  }
  const vyIn = f.vy + f.ky;
  f.x += f.vx + f.kx;
  f.y += vyIn;
  if (vyIn <= 0) {
    for (const p of m.stage.plats) {
      if (f.x < p.l || f.x > p.r || py < p.y - 1e-6 || f.y > p.y) continue;
      if (!p.solid && (f.drop > 0 || (f.state === 'hitstun' && f.tumble && hypot(f.kx, f.ky) > .12))) continue;
      landOn(m, f, p, vyIn);
      return;
    }
  }
  for (const s of m.stage.plats) {
    if (!s.solid || f.x + hw <= s.l || f.x - hw >= s.r || f.y >= s.y || f.y + ch.h <= s.bottom) continue;
    if (py + ch.h <= s.bottom + .05) { f.y = s.bottom - ch.h; f.vy = min(f.vy, 0); f.ky = min(f.ky, 0); }
    else {
      const side = px < (s.l + s.r) / 2 ? -1 : 1;
      f.x = side < 0 ? s.l - hw : s.r + hw;
      if (f.state === 'hitstun' && abs(f.kx) > .1) { f.kx = -f.kx * .75; ev(m, 'land', { id: f.id, x: f.x, y: f.y + 1, hard: true }); }
      else { f.vx = 0; f.kx = 0; }
    }
  }
}

function circleRect(cx, cy, r, b) {
  const dx = cx - clamp(cx, b.l, b.r), dy = cy - clamp(cy, b.b, b.t);
  return dx * dx + dy * dy <= r * r;
}

const UNHITTABLE = new Set(['dead', 'respawn', 'out', 'grabbed', 'ledgeclimb']);
const canBeHit = t => !UNHITTABLE.has(t.state) && t.invuln === 0 && t.intang === 0;

function willKO(m, t) {
  let { x, y, kx, ky } = t, vy = 0;
  const b = m.stage.blast, main = m.stage.plats[0];
  for (let i = 0; i < t.stun + 20; i++) {
    const ks = hypot(kx, ky);
    if (ks > 0) { const n = max(0, ks - DECAY) / ks; kx *= n; ky *= n; }
    vy = max(-t.ch.fall, vy - t.ch.gravity);
    x += kx; y += ky + vy;
    if (x < b.l || x > b.r || y > b.t || y < b.b) return true;
    if (y <= main.y && y > main.bottom && x > main.l && x < main.r) return false;
  }
  return false;
}

function applyHit(m, a, tgt, hb, mul, proj, direct) {
  const d = hb.d * mul;
  let dir = proj ? sign(proj.vx) || a.face : hb.pos ? sign(tgt.x - a.x) || a.face : a.face * (hb.back ? -1 : 1);
  const cx = proj ? proj.x : (a.x + tgt.x) / 2, cy = proj ? proj.y : clamp(a.y + (hb.y ?? a.ch.h / 2), tgt.y + .2, tgt.y + tgt.ch.h);
  if (hb.grab) {
    if (tgt.state === 'grabbing' || tgt.state === 'ledge' || a.tgt >= 0) return;
    if (tgt.state === 'attack' && tgt.move.throw) return;
    if (tgt.ledge) leaveLedge(tgt);
    a.tgt = tgt.id; a.state = 'grabbing'; a.t = 0; a.move = null; a.pum = 8;
    a.grabT = min(150, 60 + tgt.percent * .6);
    set(tgt, 'grabbed'); tgt.tumble = false;
    pin(a, tgt);
    ev(m, 'grab', { id: a.id, tid: tgt.id, x: tgt.x, y: tgt.y + tgt.ch.h * .6 });
    return;
  }
  if (!direct && tgt.state === 'attack' && tgt.move.counter && tgt.t >= tgt.move.counter[0] && tgt.t <= tgt.move.counter[1]) {
    const into = tgt.move.counter[2];
    tgt.face = sign(a.x - tgt.x) || tgt.face;
    start(m, tgt, into);
    tgt.dmgMul = clamp(d * 1.3 / tgt.ch.moves[into].hits[0].d, 1, 2.6);
    tgt.intang = 12; m.freeze = max(m.freeze, 14);
    ev(m, 'counter', { id: tgt.id, x: tgt.x, y: tgt.y + tgt.ch.h / 2 });
    return;
  }
  if (!direct && (tgt.state === 'shield' || tgt.state === 'shieldstun')) {
    tgt.shieldHp -= d * 1.15 + (hb.sd || 0);
    m.freeze = max(m.freeze, clamp(floor(d * .3 + 2), 2, 9));
    if (tgt.shieldHp <= 0) { shieldBreak(m, tgt); m.freeze = 16; return; }
    tgt.state = 'shieldstun'; tgt.t = 0; tgt.stun = floor(d * (proj ? .4 : .8)) + 3;
    tgt.vx = dir * (.03 + d * .006);
    if (!proj && a.ground) a.vx -= dir * (.02 + d * .003);
    ev(m, 'shieldhit', { id: a.id, tid: tgt.id, x: cx, y: cy, d });
    return;
  }
  tgt.percent = min(999, tgt.percent + d);
  a.stats.dealt += d;
  tgt.lastHitBy = a.id; tgt.lastHitT = 420;
  const kb = knockback(tgt.percent, d, tgt.ch.weight, hb.b, hb.g);
  const freeze = clamp(floor((d * .4 + 3) * (kb > 150 ? 1.5 : 1)), 3, 18);
  const armored = !direct && tgt.state === 'attack' && tgt.move.armor && tgt.t >= tgt.move.armor[0] && tgt.t <= tgt.move.armor[1] && kb < 125;
  if (armored) {
    m.freeze = max(m.freeze, freeze);
    ev(m, 'hit', { id: a.id, tid: tgt.id, x: cx, y: cy, d, kb: 20, dir, armor: true, proj: !!proj });
    return;
  }
  if (tgt.tgt >= 0) releaseGrab(m, tgt);
  if (tgt.ledge) leaveLedge(tgt);
  let ang = hb.a;
  if (ang === 361) ang = tgt.ground ? (kb < 62 ? 0 : 38) : 42;
  let lx = cos(ang * PI / 180) * dir, ly = sin(ang * PI / 180);
  const di = tgt.prev;
  if (abs(di.x) > .3 || abs(di.y) > .3) {
    const cross = clamp(lx * di.y - ly * di.x, -1, 1) * .2;
    [lx, ly] = [lx * cos(cross) - ly * sin(cross), lx * sin(cross) + ly * cos(cross)];
  }
  const speed = kb * LAUNCH;
  const grounded = tgt.ground && ang === 0;
  Object.assign(tgt, { vx: 0, vy: 0, kx: lx * speed, ky: grounded ? 0 : ly * speed, state: 'hitstun', t: 0, move: null, crouch: false,
    stun: max(6, floor(kb * .4)), tumble: kb > 80 && !grounded, ff: false, tech: 0, climb: null });
  if (tgt.ground && tgt.ky < 0) tgt.ky *= -.8;
  if (!grounded) { if (tgt.ground) tgt.y += .02; tgt.ground = null; }
  if (abs(lx) > .2) tgt.face = -sign(lx);
  if (!proj && a.move?.bounce) { a.vy = a.move.bounce; a.vx = -a.face * .08; a.holdOff = true; }
  m.freeze = max(m.freeze, freeze);
  const final = tgt.stocks === 1 && willKO(m, tgt);
  if (final) m.freeze = 42;
  ev(m, 'hit', { id: a.id, tid: tgt.id, x: cx, y: cy, d, kb, dir, ang: Math.atan2(ly, lx), final, proj: !!proj, heavy: kb > 120 });
}

function resolveHits(m) {
  const hits = [];
  for (const a of m.fighters) {
    if (a.state !== 'attack') continue;
    const mv = a.move;
    for (const t of m.fighters) {
      if (t === a || !canBeHit(t)) continue;
      const last = a.hitLog[t.id];
      if (last != null && !(mv.rehit && m.frame - last >= mv.rehit)) continue;
      const box = hurtbox(t);
      const hb = mv.hits.find(h => a.t >= h.s && a.t <= h.e && circleRect(a.x + a.face * h.x, a.y + h.y, h.r, box));
      if (hb) { a.hitLog[t.id] = m.frame; hits.push([a, t, hb, a.dmgMul * (mv.charge ? 1 + .4 * a.charge / mv.charge.max : 1)]); }
    }
  }
  const grabs = hits.filter(h => h[2].grab);
  if (grabs.length === 2) return;
  for (const [a, t, hb, mul] of hits) applyHit(m, a, t, hb, mul, null, false);
}

const SOLID_BODY = new Set(['stand', 'land', 'attack', 'shield', 'shieldstun', 'jumpsquat', 'dizzy', 'down']);
function pushApart(m) {
  const [a, b] = m.fighters;
  if (!b || !a.ground || a.ground !== b.ground || !SOLID_BODY.has(a.state) || !SOLID_BODY.has(b.state)) return;
  const gap = (a.ch.w + b.ch.w) * .4 - abs(a.x - b.x);
  if (gap <= 0) return;
  const dir = sign(a.x - b.x) || (a.id < b.id ? -1 : 1), push = min(gap / 2, .035), g = a.ground;
  a.x = clamp(a.x + dir * push, g.l, g.r);
  b.x = clamp(b.x - dir * push, g.l, g.r);
}

function stepProjs(m) {
  for (const p of m.projs) {
    p.x += p.vx; p.y += p.vy; p.life--;
    if (m.stage.plats.some(s => s.solid && p.x > s.l && p.x < s.r && p.y < s.y && p.y > s.bottom)) p.life = 0;
    for (const t of m.fighters) {
      if (p.life <= 0 || t.id === p.owner || !canBeHit(t) || !circleRect(p.x, p.y, p.r, hurtbox(t))) continue;
      applyHit(m, m.fighters[p.owner], t, p.hb, 1, p, false);
      p.life = 0;
    }
    if (p.life <= 0) ev(m, 'puff', { kind: p.kind, x: p.x, y: p.y });
  }
  m.projs = m.projs.filter(p => p.life > 0);
}

function knockOut(m, f) {
  const b = m.stage.blast;
  const side = f.x < b.l ? 'l' : f.x > b.r ? 'r' : f.y > b.t ? 't' : 'b';
  const by = m.fighters[f.lastHitBy];
  if (!m.over) {
    f.stocks--; f.stats.falls++; f.percent = 0;
    if (by && by !== f) by.stats.kos++; else f.stats.sds++;
  }
  if (f.tgt >= 0) releaseGrab(m, f);
  if (f.ledge) leaveLedge(f);
  ev(m, 'ko', { id: f.id, by: by ? by.id : -1, side, x: clamp(f.x, b.l, b.r), y: clamp(f.y, b.b, b.t), last: f.stocks === 0 });
  set(f, f.stocks > 0 && !m.over ? 'dead' : 'out');
  Object.assign(f, { vx: 0, vy: 0, kx: 0, ky: 0, ground: null, lastHitBy: -1, tumble: false, x: 0, y: -60 });
}

function finish(m, winner) {
  m.over = { winner, frame: m.frame };
  ev(m, 'game', { winner });
}

export function stepMatch(m, inputs = []) {
  m.events.length = 0;
  if (m.countdown > 0) {
    if (m.countdown % 60 === 0) ev(m, 'count', { n: m.countdown / 60 });
    if (--m.countdown === 0) ev(m, 'go', {});
    return;
  }
  const ins = m.fighters.map(f => (m.over ? NEUTRAL : f.cpu ? cpuInput(m, f) : { ...NEUTRAL, ...inputs[f.id] }));
  for (const f of m.fighters) readInput(f, ins[f.id]);
  if (m.freeze > 0) {
    m.freeze--;
    for (const f of m.fighters) f.prev = ins[f.id];
    return;
  }
  m.frame++;
  for (const p of m.stage.plats) if (p.move) {
    const nx = p.cx + Math.sin(m.frame / p.move.period * PI * 2) * p.move.range;
    p.dx = nx - (p.l + p.half); p.l = nx - p.half; p.r = nx + p.half;
  }
  for (const f of m.fighters) { tick(m, f, ins[f.id]); integrate(m, f); f.prev = ins[f.id]; }
  pushApart(m);
  if (!m.over) { stepProjs(m); resolveHits(m); }
  const b = m.stage.blast;
  for (const f of m.fighters) {
    if (f.state === 'dead' || f.state === 'out' || f.state === 'respawn') continue;
    if (f.x < b.l || f.x > b.r || f.y < b.b || (f.y > b.t && f.state === 'hitstun')) knockOut(m, f);
  }
  if (m.over) return;
  const alive = m.fighters.filter(f => f.stocks > 0);
  if (alive.length <= 1) finish(m, alive[0]?.id ?? -1);
  else if (m.timed && --m.time <= 0) {
    const [a, c] = alive;
    finish(m, a.stocks !== c.stocks ? (a.stocks > c.stocks ? a.id : c.id) : a.percent === c.percent ? -1 : a.percent < c.percent ? a.id : c.id);
  }
}
