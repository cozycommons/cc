// Procedural fighter rigs: jointed low-poly bodies posed from the simulation state.
import * as THREE from 'three';

const Z = { lean: 0, dy: 0, torso: 0, head: 0, sF: 0, eF: 0, sB: 0, eB: 0, hF: 0, kF: 0, hB: 0, kB: 0, twist: 0, wpn: 0, roll: 0 };
const P = o => ({ ...Z, ...o });
const lerp = (a, b, k) => a + (b - a) * k;
const mix = (a, b, k) => { const o = {}; for (const key in Z) o[key] = lerp(a[key], b[key], k); return o; };
const ease = k => 1 - (1 - k) * (1 - k);
const clamp01 = k => Math.max(0, Math.min(1, k));

const IDLE = P({ lean: .08, sF: .55, eF: 1.35, sB: .15, eB: 1.5, hF: .38, kF: -.5, hB: -.32, kB: -.28, dy: -.04 });
const CROUCH = P({ dy: -.42, hF: 1.35, kF: -2.1, hB: .9, kB: -1.9, torso: .45, sF: .5, eF: 1.5, sB: .3, eB: 1.5 });
const SHIELD = P({ dy: -.12, hF: .6, kF: -.9, hB: -.2, kB: -.6, sF: 1.25, eF: 1.75, sB: 1.05, eB: 1.85, torso: .1 });
const RISE = P({ hF: 1.0, kF: -1.3, hB: -.25, kB: -.7, sF: -.5, eF: .7, sB: 2.4, eB: .3, lean: .1 });
const FALL = P({ hF: .5, kF: -.7, hB: -.1, kB: -.5, sF: 2.5, eF: .4, sB: 2.2, eB: .5, lean: -.05 });
const HURT = P({ lean: -.5, torso: -.3, head: -.4, sF: 2.3, eF: .4, sB: 2.6, eB: .3, hF: .9, kF: -.6, hB: .3, kB: -.9 });
const DOWN = P({ lean: -1.45, dy: -.62, sF: 2.6, sB: 2.9, hF: .2, hB: -.1 });
const HANG = P({ sF: 3.05, sB: 3.1, eF: 0, eB: 0, hF: .15, kF: -.3, hB: -.1, kB: -.2, lean: .05 });
const TUCK = P({ hF: 1.9, kF: -2.2, hB: 1.7, kB: -2.2, torso: .7, sF: 1.2, eF: 1.6, sB: 1.0, eB: 1.6, dy: -.1 });
const DIZZY = P({ lean: .2, torso: .3, head: .4, sF: .1, sB: -.1, hF: .3, kF: -.5, hB: -.2, kB: -.4 });
const GRABBED = P({ lean: -.2, sF: .2, sB: -.2, eF: .3, eB: .3, hF: .15, hB: -.1, head: -.3, dy: .08 });
const HOLD = P({ sF: 1.45, eF: .25, sB: 1.3, eB: .3, lean: .12, hF: .45, kF: -.5, hB: -.4, kB: -.3 });

// [windup, strike, options]
const ANIMS = {
  jab: [P({ sF: -.6, eF: 1.8, torso: -.1, hF: .38, kF: -.5, hB: -.32 }), P({ sF: 1.55, eF: .05, torso: .2, lean: .12, hB: -.45, hF: .45, kF: -.4, sB: .2, eB: 1.6 })],
  jab2: [P({ sB: -.8, eB: 1.8, torso: -.2, sF: .9, eF: 1.2, hF: .4, kF: -.5, hB: -.3 }), P({ sB: 1.6, eB: 0, torso: .35, lean: .2, hF: .6, kF: -.5, hB: -.55, twist: -.5, sF: -.5, eF: 1.2 })],
  ftilt: [P({ sF: -1.7, eF: .7, torso: -.4, twist: .5, hF: .3, kF: -.5, hB: -.3, wpn: -.4 }), P({ sF: 1.45, eF: .1, torso: .4, lean: .2, twist: -.6, hF: .65, kF: -.5, hB: -.55, sB: -.6, wpn: .5 })],
  utilt: [P({ sF: .2, eF: .6, dy: -.15, hF: .6, kF: -.9, hB: -.2, kB: -.6 }), P({ sF: 3.0, eF: .1, torso: -.15, dy: .05, hF: .2, hB: -.25, sB: -.5, head: -.3 })],
  dtilt: [P({ dy: -.42, hF: 1.2, kF: -1.9, hB: .8, kB: -1.8, torso: .5, sF: -.4 }), P({ dy: -.5, hF: 1.5, kF: -.1, hB: .7, kB: -2.0, torso: .2, lean: -.25, sF: 1.1, eF: .2, sB: -.8, wpn: 1.2 })],
  dashattack: [P({ lean: .5, sF: -1, sB: -1, hF: .9, kF: -1.2, hB: -.6 }), P({ lean: .8, sF: 1.75, eF: 0, sB: 1.5, eB: 0, hF: .25, hB: -.95, kB: -.3 })],
  fsmash: [P({ lean: -.28, sF: -2.3, eF: 1.2, torso: -.5, twist: .75, hF: -.1, kF: -.3, hB: -.55, kB: -.4, sB: .8, eB: 1.2, wpn: -.8 }),
    P({ lean: .38, sF: 1.5, eF: 0, torso: .5, twist: -.75, hF: .95, kF: -.6, hB: -.75, sB: -.9, wpn: .6 })],
  usmash: [P({ dy: -.36, hF: .9, kF: -1.5, hB: .6, kB: -1.4, sF: -.5, sB: -.5, torso: .3 }), P({ dy: .1, sF: 3.1, eF: 0, sB: 2.9, eB: 0, torso: -.12, hF: .12, hB: -.2, head: -.4 })],
  dsmash: [P({ dy: -.3, sF: -1.2, sB: -1.2, hF: .9, kF: -1.4, hB: .5, kB: -1.3, twist: .4 }), P({ dy: -.52, hF: 1.5, kF: -.15, hB: -1.5, kB: -.1, sF: 1.3, sB: -1.6, torso: .1, wpn: 1.3 }), { spinY: 1 }],
  nair: [TUCK, P({ hF: 1.4, kF: -.1, hB: -1.0, kB: -.2, sF: 1.6, sB: -1.6 }), { roll: 1 }],
  fair: [P({ sF: -2.7, eF: .5, torso: -.3, hF: .6, kF: -1, hB: .2, kB: -1, wpn: -.6 }), P({ sF: 1.2, eF: 0, torso: .5, lean: .3, hF: .2, kF: -.3, hB: -.65, kB: -.5, wpn: .7 })],
  bair: [P({ twist: .5, hB: .5, kB: -1.2, hF: .6, kF: -1.2 }), P({ lean: -.4, hB: -1.6, kB: 0, hF: .55, kF: -1.3, sF: .6, sB: .9, torso: -.3, twist: .4 })],
  uair: [P({ hF: .8, kF: -1.4, hB: .6, kB: -1.4, sF: .3 }), P({ lean: -.25, sF: 3.05, eF: 0, hF: .25, hB: -.3, torso: -.3, sB: -.6, head: -.4 })],
  dair: [P({ hF: 1.2, kF: -1.9, hB: 1.0, kB: -1.9, sF: 2.5, sB: 2.5 }), P({ hF: .05, hB: -.05, sF: 2.8, sB: 2.8, dy: .05 })],
  grab: [P({ sF: -.3, sB: -.3, lean: .05, hF: .38, kF: -.5, hB: -.32 }), P({ sF: 1.5, eF: .2, sB: 1.4, eB: .2, lean: .32, hF: .55, kF: -.5, hB: -.5 })],
  throwf: [P({ sF: 1.2, sB: 1.2, lean: -.2, hF: .3, hB: -.3 }), P({ sF: 1.7, eF: 0, sB: 1.7, eB: 0, lean: .42, hF: .6, kF: -.4, hB: -.6 })],
  throwb: [P({ sF: 1.2, sB: 1.2, lean: .1, hF: .3, hB: -.3 }), P({ lean: -.6, sF: 2.8, sB: 2.8, twist: 1.6, hF: .5, hB: -.4 })],
  throwu: [P({ sF: 1, sB: 1, dy: -.3, hF: .9, kF: -1.4, hB: .6, kB: -1.3 }), P({ sF: 3, sB: 3, eF: 0, eB: 0, dy: .06 })],
  throwd: [P({ sF: 2.6, sB: 2.6, hF: .3, hB: -.3 }), P({ sF: .9, sB: .9, eF: 0, eB: 0, lean: .6, dy: -.2, hF: .9, kF: -1.2, hB: -.3 })],
  thrust: [P({ sF: -1.3, eF: 1.6, lean: -.2, torso: -.4, twist: .5, hF: .2, kF: -.6, hB: -.4, kB: -.5, wpn: .9 }), P({ sF: 1.5, eF: 0, lean: .45, torso: .3, hF: 1.0, kF: -.7, hB: -.8, sB: -.9, wpn: 1.45 })],
  dashslash: [P({ lean: .4, sF: -1.8, eF: .8, twist: .5, hF: .8, kF: -1, hB: -.4 }), P({ lean: .6, sF: 1.3, eF: 0, twist: -.8, hF: .8, kF: -.4, hB: -.9, sB: -1, wpn: .6 })],
  rising: [P({ dy: -.35, hF: .9, kF: -1.5, hB: .7, kB: -1.4, sF: -.8, eF: .6 }), P({ sF: 3.0, eF: 0, hF: .7, kF: -1.2, hB: -.3, lean: .1, sB: -.5 }), { spinY: 1 }],
  counter: [P({ sF: .9, eF: 1.9, sB: .6, eB: 1.6, lean: -.1, twist: .35, hF: .3, kF: -.5, hB: -.4, wpn: -1.2 }), P({ sF: .9, eF: 1.9, sB: .6, eB: 1.6, lean: -.1, twist: .35, hF: .3, kF: -.5, hB: -.4, wpn: -1.2 })],
  haymaker: [P({ sB: -2.2, eB: 1.6, torso: -.6, twist: .8, lean: -.22, sF: .8, eF: 1.3, hF: -.1, kF: -.3, hB: -.5, kB: -.4 }), P({ sB: 1.6, eB: 0, torso: .6, twist: -.8, lean: .42, hF: .85, kF: -.6, hB: -.7, sF: -.6, eF: 1.2 })],
  charge: [P({ lean: .5, sF: .8, eF: 1.8, sB: -.6, hF: .7, kF: -1, hB: -.5 }), P({ lean: .72, sF: .9, eF: 1.9, sB: -.9, hF: .8, kF: -.7, hB: -.9, kB: -.6 })],
  slam: [P({ sF: 3, sB: 3, eF: 0, eB: 0, dy: .12, lean: -.2, hF: .2, hB: -.2 }), P({ sF: .8, sB: .8, eF: 0, eB: 0, dy: -.5, lean: .5, hF: 1.1, kF: -1.7, hB: .8, kB: -1.6 })],
  dive: [P({ sF: 3, sB: 3, hF: 1, kF: -1.8, hB: 1, kB: -1.8 }), P({ sF: .6, sB: .6, eF: 0, eB: 0, hF: 1.2, kF: -1.6, hB: 1.1, kB: -1.6, lean: .2 })],
  slamland: [P({ sF: .8, sB: .8, dy: -.5, lean: .5, hF: 1.1, kF: -1.7, hB: .8, kB: -1.6 }), P({ sF: .8, sB: .8, eF: 0, eB: 0, dy: -.5, lean: .5, hF: 1.1, kF: -1.7, hB: .8, kB: -1.6 })],
  cast: [P({ sF: -.8, eF: 1.5, torso: -.2, hF: .3, kF: -.4, hB: -.3 }), P({ sF: 1.5, eF: 0, torso: .2, sB: -.5, lean: .12, hF: .5, kF: -.4, hB: -.45, wpn: 1.3 })],
  cast2: [P({ sF: 2.8, sB: 2.8, eF: .3, eB: .3, lean: -.15, hF: .3, hB: -.3 }), P({ sF: 1.5, sB: 1.4, eF: 0, eB: 0, lean: .22, hF: .55, kF: -.4, hB: -.5, wpn: 1.3 })],
  pillar: [P({ dy: -.3, sF: -.5, sB: -.5, hF: .8, kF: -1.3, hB: .5, kB: -1.2 }), P({ sF: 2.6, eF: 0, sB: 2.2, lean: .1, hF: .4, hB: -.4, wpn: .4 })],
  throw: [P({ sF: -1.5, eF: 1.5, twist: .5, hF: .3, kF: -.4, hB: -.3 }), P({ sF: 1.4, eF: 0, twist: -.4, lean: .15, hF: .5, kF: -.4, hB: -.4 })],
  spin: [TUCK, TUCK, { spinY: 2 }],
  flipkick: [P({ dy: -.3, hF: .9, kF: -1.5, hB: .5, kB: -1.2 }), P({ lean: -.7, hF: 2.4, kF: 0, hB: .3, kB: -.8, sF: -.8, sB: -.8 })],
  divekick: [P({ hF: 1.2, kF: -1.8, hB: 1, kB: -1.8 }), P({ lean: -.5, hF: 1.1, kF: 0, hB: .2, kB: -1.7, sF: -.9, sB: -1.2 })],
};

function attackPose(f, time) {
  const mv = f.move;
  const [W, S, opt = {}] = ANIMS[mv.anim] || ANIMS.jab;
  const hit = mv.hits[0] || (mv.throw ? { s: mv.throw.f, e: mv.throw.f + 3 } : mv.proj ? { s: mv.proj.f, e: mv.proj.f + 4 } : mv.counter ? { s: mv.counter[0], e: mv.counter[1] } : { s: 6, e: 12 });
  const last = mv.hits.length ? Math.max(...mv.hits.map(h => h.e)) : hit.e;
  const s = hit.s, t = f.t;
  let p;
  if (t < s - 2) p = mix(IDLE, W, ease(clamp01(t / Math.max(1, s - 2))));
  else if (t < s) p = mix(W, S, (t - (s - 2)) / 2 * .8);
  else if (t <= last) p = mix(W, S, 1);
  else p = mix(S, f.ground ? IDLE : FALL, ease(clamp01((t - last) / Math.max(1, mv.total - last))));
  if (f.charge > 0 && t === mv.charge?.f) { p.lean += Math.sin(time * 60) * .03; p.dy += Math.sin(time * 47) * .012; }
  const k = clamp01((t - s + 2) / Math.max(4, last - s + 6));
  if (opt.roll) p.roll = k * Math.PI * 2 * opt.roll;
  if (opt.spinY) p.twist += k * Math.PI * 2 * opt.spinY;
  return p;
}

export function poseFor(f, time, rig) {
  const ch = f.ch;
  switch (f.state) {
    case 'stand': {
      if (f.crouch) return CROUCH;
      const sp = Math.abs(f.vx);
      if (sp > .012) {
        const run = clamp01((sp - ch.walk) / (ch.run - ch.walk + 1e-6));
        const a = lerp(.55, 1.15, run), ph = rig.stride;
        const s = Math.sin(ph), c = Math.cos(ph);
        return P({ lean: lerp(.12, .42, run), hF: s * a + .15, kF: -Math.max(0, c) * 1.4 * a - .2, hB: -s * a + .15, kB: -Math.max(0, -c) * 1.4 * a - .2,
          sF: -s * a * .9, eF: lerp(.6, 1.5, run), sB: s * a * .9, eB: lerp(.6, 1.5, run), dy: Math.abs(c) * .05 - .05, torso: run * .1 });
      }
      const b = Math.sin(time * 3.2 + f.id);
      return P({ ...IDLE, dy: IDLE.dy + b * .018, sF: IDLE.sF + b * .05, sB: IDLE.sB - b * .05, torso: b * .02 });
    }
    case 'jumpsquat': return mix(IDLE, CROUCH, .7);
    case 'land': return mix(CROUCH, IDLE, clamp01(f.t / Math.max(1, f.lag)) * .7 + .1);
    case 'air': {
      if (f.jumpsLeft < ch.jumps - 1 && f.t < 22 && f.vy > -.05) return P({ ...TUCK, roll: -f.t / 22 * Math.PI * 2 });
      return mix(FALL, RISE, clamp01(f.vy / ch.jumpV * 1.5 + .3));
    }
    case 'helpless': return P({ ...FALL, sF: 2.9 + Math.sin(time * 20) * .2, sB: 2.7 - Math.sin(time * 20) * .2, lean: -.2 });
    case 'attack': return attackPose(f, time);
    case 'shield': case 'shieldstun': return SHIELD;
    case 'shieldbreak': return P({ ...HURT, roll: f.t * .2 });
    case 'dizzy': { const w = Math.sin(time * 4); return P({ ...DIZZY, lean: w * .28, torso: w * .2, head: Math.cos(time * 4) * .4 }); }
    case 'roll': return P({ ...TUCK, roll: -f.rollDir * f.face * clamp01(f.t / 26) * Math.PI * 2, dy: -.35 });
    case 'spotdodge': return P({ ...IDLE, twist: Math.sin(clamp01(f.t / 24) * Math.PI) * 1.5, lean: -.25 * Math.sin(clamp01(f.t / 24) * Math.PI) });
    case 'airdodge': return P({ ...TUCK, twist: clamp01(f.t / 30) * Math.PI * 2 });
    case 'hitstun': {
      if (f.tumble) return P({ ...HURT, roll: rig.tumble });
      return P({ ...HURT, lean: -.3 - Math.sin(clamp01(f.t / 10) * Math.PI) * .25 });
    }
    case 'down': return f.t < 22 ? DOWN : mix(DOWN, CROUCH, (f.t - 22) / 12);
    case 'ledge': return P({ ...HANG, hF: .15 + Math.sin(time * 2.2) * .12, hB: -.1 + Math.sin(time * 2.2) * .12 });
    case 'ledgeclimb': return mix(HANG, f.climb?.kind === 'roll' ? TUCK : CROUCH, clamp01(f.t / (f.climb?.total || 30) * 1.4));
    case 'grabbing': return f.pum > 8 ? P({ ...HOLD, sB: 2.2, eB: 1.2 }) : HOLD;
    case 'grabbed': return P({ ...GRABBED, sF: .2 + Math.sin(time * 26) * .5, sB: -.2 - Math.sin(time * 26) * .5 });
    default: return IDLE;
  }
}

const std = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: .5, metalness: .15, ...o });
function part(geo, mat, x = 0, y = 0, z = 0) { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.castShadow = true; return m; }
const cap = (r, len) => new THREE.CapsuleGeometry(r, len, 4, 10);

export function buildRig(ch, alt) {
  const L = ch.look, s = ch.size;
  const bulk = ch.id === 'torq' ? 1.5 : ch.id === 'nix' ? .85 : 1;
  const main = std(alt ? L.alt : L.main), trim = std(L.trim, { metalness: .5, roughness: .35 }), skin = std(L.skin, { roughness: .7 });
  const glow = new THREE.MeshStandardMaterial({ color: L.glow, emissive: L.glow, emissiveIntensity: 2.2, roughness: .3 });
  const dark = std('#343a52', { roughness: .6 });
  const mats = [main, trim, skin, dark];
  const outer = new THREE.Group(), turn = new THREE.Group(), body = new THREE.Group();
  outer.add(turn); turn.add(body);
  const legLen = .4, torsoLen = .55, armLen = .3;
  const hipsY = legLen * 2 + .02;
  body.position.y = hipsY;
  body.add(part(new THREE.SphereGeometry(.2 * bulk, 14, 10), dark, 0, 0, 0));
  const torso = new THREE.Group(); body.add(torso);
  const chest = part(cap(.2 * bulk, torsoLen - .28), main, 0, torsoLen * .5, 0);
  chest.scale.set(1, 1, 1.25); torso.add(chest);
  torso.add(part(new THREE.BoxGeometry(.3 * bulk, .12, .46 * bulk), trim, .02, torsoLen * .28, 0));
  const emblem = part(new THREE.SphereGeometry(.07 * bulk, 10, 8), glow, .19 * bulk, torsoLen * .62, 0); torso.add(emblem);
  const head = new THREE.Group(); head.position.set(0, torsoLen + .2, 0); torso.add(head);
  const hr = ch.id === 'torq' ? .2 : .25;
  head.add(part(new THREE.SphereGeometry(hr, 18, 14), L.head === 'visor' ? trim : skin));
  const eye = (z) => part(new THREE.SphereGeometry(.035, 8, 6), L.head === 'crest' ? dark : glow, hr * .86, .03, z);
  if (L.head === 'crest') {
    const helm = part(new THREE.SphereGeometry(hr * 1.07, 18, 12, 0, Math.PI * 2, 0, Math.PI * .55), trim, -.01, .02, 0); head.add(helm);
    const fin = part(new THREE.ConeGeometry(.09, .5, 4), glow, -.08, hr + .12, 0); fin.rotation.z = .5; fin.scale.z = .3; head.add(fin);
    head.add(part(new THREE.BoxGeometry(.06, .05, hr * 1.5), glow, hr * .92, .1, 0));
    head.add(eye(.09), eye(-.09));
  } else if (L.head === 'visor') {
    head.add(part(new THREE.BoxGeometry(.42, .36, .44), main, -.02, .04, 0));
    head.add(part(new THREE.BoxGeometry(.1, .08, .36), glow, .2, .03, 0));
    for (const z of [-.25, .25]) { const h = part(new THREE.ConeGeometry(.06, .26, 6), trim, -.02, .28, z); h.rotation.x = z > 0 ? .5 : -.5; head.add(h); }
  } else if (L.head === 'hood') {
    const hood = part(new THREE.ConeGeometry(hr * 1.25, .7, 14), main, -.07, .2, 0); hood.rotation.z = .35; head.add(hood);
    head.add(part(new THREE.SphereGeometry(hr * .9, 12, 10), dark, .05, -.01, 0));
    head.add(part(new THREE.TorusGeometry(hr * 1.02, .035, 6, 18), trim, 0, -.02, 0).rotateX(Math.PI / 2));
    head.add(eye(.09), eye(-.09));
  } else {
    head.add(part(new THREE.SphereGeometry(hr * 1.04, 16, 10, 0, Math.PI * 2, 0, Math.PI * .6), main, -.01, .01, 0));
    for (const z of [-.15, .15]) { const e = part(new THREE.ConeGeometry(.08, .34, 4), main, -.04, hr + .1, z); e.rotation.x = z > 0 ? .3 : -.3; head.add(e); }
    head.add(part(new THREE.BoxGeometry(.05, .1, hr * 1.7), dark, hr * .88, .03, 0));
    head.add(eye(.09), eye(-.09));
  }
  let tail = null;
  if (L.head === 'ears' || L.head === 'crest') {
    tail = new THREE.Group(); tail.position.set(-.12, torsoLen + .02, 0);
    const strip = part(new THREE.BoxGeometry(.7, .09, .22), glow, -.35, 0, 0); tail.add(strip); torso.add(tail);
  }
  if (L.head === 'hood') {
    const robe = part(new THREE.ConeGeometry(.42, .75, 14, 1, true), main, 0, -.3, 0); robe.material = main.clone(); robe.material.side = THREE.DoubleSide; mats.push(robe.material); body.add(robe);
  }
  const limb = (z, r, isArm) => {
    const root = new THREE.Group(), joint = new THREE.Group();
    const len = isArm ? armLen : legLen;
    root.add(part(cap(r, len - r), isArm ? main : dark, 0, -len / 2, 0));
    joint.position.y = -len; root.add(joint);
    joint.add(part(cap(r * .9, len - r), isArm ? skin : main, 0, -len / 2, 0));
    const end = isArm ? part(new THREE.SphereGeometry(r * 1.5 * (L.weapon === 'fists' ? 1.45 : 1), 12, 10), L.weapon === 'fists' ? main : skin, 0, -len, 0)
      : part(new THREE.BoxGeometry(.3 * bulk, .12, .17 * bulk), trim, .07, -len + .03, 0);
    joint.add(end);
    root.position.z = z;
    return { root, joint, end };
  };
  const armF = limb(.26 * bulk, .075 * bulk, true), armB = limb(-.26 * bulk, .075 * bulk, true);
  armF.root.position.y = armB.root.position.y = torsoLen - .06;
  torso.add(armF.root, armB.root);
  if (ch.id === 'torq') for (const a of [armF, armB]) a.root.add(part(new THREE.SphereGeometry(.2, 12, 10), trim, 0, 0, 0));
  const legF = limb(.12 * bulk, .095 * bulk, false), legB = limb(-.12 * bulk, .095 * bulk, false);
  body.add(legF.root, legB.root);
  const weapon = new THREE.Group(); weapon.position.y = -armLen; armF.joint.add(weapon);
  let wpnBase = 0;
  if (L.weapon === 'blade') {
    weapon.add(part(new THREE.BoxGeometry(.06, 1.25, .16), glow, 0, -.72, 0), part(new THREE.BoxGeometry(.1, .08, .34), trim, 0, -.08, 0));
    wpnBase = 1.9;
  } else if (L.weapon === 'staff') {
    weapon.add(part(new THREE.CylinderGeometry(.035, .035, 1.7, 8), trim, 0, -.3, 0), part(new THREE.SphereGeometry(.16, 14, 10), glow, 0, -1.2, 0));
    wpnBase = 2.6;
  } else if (L.weapon === 'daggers') {
    weapon.add(part(new THREE.BoxGeometry(.05, .5, .1), glow, 0, -.3, 0));
    const w2 = new THREE.Group(); w2.position.y = -armLen; w2.rotation.z = 1.9; w2.add(part(new THREE.BoxGeometry(.05, .5, .1), glow, 0, -.3, 0)); armB.joint.add(w2);
    wpnBase = 1.9;
  } else {
    armF.end.add(part(new THREE.TorusGeometry(.15, .04, 6, 14), glow)); armB.end.add(part(new THREE.TorusGeometry(.15, .04, 6, 14), glow));
  }
  outer.scale.setScalar(s);
  const rig = { outer, turn, body, torso, head, armF, armB, legF, legB, weapon, wpnBase, tail, mats, glow, hipsY, s,
    cur: { ...IDLE }, stride: 0, tumble: 0, flash: 0, faceSm: 1 };
  return rig;
}

const white = new THREE.Color('#ffffff');
export function updateRig(rig, f, time, dt) {
  rig.stride += Math.abs(f.vx) * 60 * dt * 5.2 / rig.s;
  if (f.state === 'hitstun' && f.tumble) rig.tumble -= dt * 14; else rig.tumble = 0;
  const target = poseFor(f, time, rig);
  const snap = f.state === 'attack' || f.state === 'hitstun' ? 1 : 1 - Math.pow(.0000001, dt);
  const c = rig.cur;
  for (const k in Z) c[k] = k === 'roll' || k === 'twist' ? target[k] : lerp(c[k], target[k], snap);
  const { outer, turn, body, torso, head, armF, armB, legF, legB, weapon } = rig;
  outer.position.set(f.x, f.y, 0);
  outer.scale.set(rig.s * f.face, rig.s, rig.s);
  turn.rotation.y = -.5 - c.twist;
  body.position.y = rig.hipsY + c.dy;
  body.rotation.z = -c.lean - c.roll;
  torso.rotation.z = -c.torso;
  head.rotation.z = -c.head;
  armF.root.rotation.z = c.sF; armF.joint.rotation.z = c.eF;
  armB.root.rotation.z = c.sB; armB.joint.rotation.z = c.eB;
  legF.root.rotation.z = c.hF; legF.joint.rotation.z = c.kF;
  legB.root.rotation.z = c.hB; legB.joint.rotation.z = c.kB;
  weapon.rotation.z = rig.wpnBase + c.wpn;
  if (rig.tail) rig.tail.rotation.z = Math.sin(time * 6 + f.id) * .15 - Math.min(.9, Math.abs(f.vx + f.kx) * 3) + Math.max(-.8, Math.min(.8, (f.vy + f.ky) * 2));
  rig.flash = Math.max(0, rig.flash - dt * 6);
  const inv = f.invuln > 0 || f.intang > 0 ? .07 + .06 * Math.sin(time * 40) : 0;
  const e = Math.max(rig.flash, inv);
  for (const m of rig.mats) { m.emissive.copy(white); m.emissiveIntensity = e * .9; }
  const hidden = f.state === 'dead' || f.state === 'out';
  outer.visible = !hidden;
}
