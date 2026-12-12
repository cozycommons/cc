// Fighter roster and frame data. Hitbox coordinates are relative to the feet,
// x forward, y up, authored for a 1.9-unit-tall fighter and scaled per fighter.
const H = (s, e, x, y, r, d, a, b, g, o) => ({ s, e, x, y, r, d, a, b, g, ...o });

function normals() {
  return {
    jab: { anim: 'jab', total: 18, hits: [H(3, 5, 1.0, 1.25, .5, 3, 75, 12, 25)], next: 'jab2', window: 7 },
    jab2: { anim: 'jab2', total: 28, hits: [H(4, 7, 1.15, 1.25, .62, 6, 361, 35, 80)] },
    ftilt: { anim: 'ftilt', total: 30, hits: [H(7, 10, 1.35, 1.1, .62, 9.5, 361, 30, 88)] },
    utilt: { anim: 'utilt', total: 28, hits: [H(5, 10, .35, 2.2, .78, 7, 86, 38, 95), H(5, 7, .9, 1.5, .5, 7, 86, 38, 95)] },
    dtilt: { anim: 'dtilt', total: 24, hits: [H(5, 8, 1.25, .3, .55, 6.5, 70, 28, 55)] },
    dash: { anim: 'dashattack', total: 36, hold: [{ s: 1, e: 13, run: 1.15 }], hits: [H(7, 13, 1.0, .9, .72, 10, 60, 55, 65)] },
    fsmash: { anim: 'fsmash', smash: true, total: 48, charge: { f: 8, max: 60 }, hits: [H(16, 19, 1.6, 1.15, .82, 16, 361, 28, 100)] },
    usmash: { anim: 'usmash', smash: true, total: 46, charge: { f: 6, max: 60 },
      hits: [H(11, 16, .3, 2.4, .92, 14.5, 88, 32, 97), H(11, 13, .95, 1.4, .6, 14.5, 88, 32, 97)] },
    dsmash: { anim: 'dsmash', smash: true, total: 46, charge: { f: 5, max: 60 },
      hits: [H(8, 11, 1.3, .35, .68, 13, 32, 30, 88), H(14, 17, -1.3, .35, .68, 13, 32, 30, 88, { back: true })] },
    nair: { anim: 'nair', air: true, total: 40, ll: 7,
      hits: [H(4, 8, 0, 1.0, .98, 8, 361, 22, 85, { pos: true }), H(9, 24, 0, 1.0, .82, 5, 361, 12, 70, { pos: true })] },
    fair: { anim: 'fair', air: true, total: 38, ll: 11, hits: [H(8, 12, 1.2, 1.15, .78, 10.5, 48, 25, 92)] },
    bair: { anim: 'bair', air: true, total: 34, ll: 10, hits: [H(7, 10, -1.2, 1.1, .72, 12, 40, 22, 98, { back: true })] },
    uair: { anim: 'uair', air: true, total: 30, ll: 8, hits: [H(5, 10, .15, 2.3, .82, 8.5, 82, 22, 96)] },
    dair: { anim: 'dair', air: true, total: 44, ll: 16,
      hits: [H(13, 17, .1, -.15, .72, 13, 270, 18, 85), H(18, 22, .1, -.1, .6, 8, 361, 20, 70)] },
    grab: { anim: 'grab', total: 34, hits: [H(7, 9, 1.05, 1.2, .58, 0, 0, 0, 0, { grab: true })] },
    throwF: { anim: 'throwf', total: 28, hits: [], throw: { f: 12, d: 8, a: 42, b: 62, g: 62 } },
    throwB: { anim: 'throwb', total: 30, hits: [], throw: { f: 14, d: 10, a: 42, b: 60, g: 78, back: true } },
    throwU: { anim: 'throwu', total: 28, hits: [], throw: { f: 12, d: 7, a: 90, b: 68, g: 68 } },
    throwD: { anim: 'throwd', total: 30, hits: [], throw: { f: 16, d: 5, a: 72, b: 55, g: 35 } },
    getupAttack: { anim: 'dtilt', total: 30, intang: [1, 8], hits: [H(6, 10, 1.2, .6, .85, 8, 45, 50, 40)] },
  };
}

const defs = [
  {
    id: 'astra', name: 'ASTRA', title: 'Starblade Duelist', blurb: 'Long reach and a counter. The all-rounder.',
    look: { main: '#3d7bff', alt: '#ff5a8a', trim: '#f4f7ff', skin: '#f2c9a5', glow: '#8fd0ff', head: 'crest', weapon: 'blade' },
    size: 1, w: .9, h: 1.9, weight: 92, walk: .085, run: .2, accel: .03, traction: .017, airSpeed: .108, airAccel: .009,
    gravity: .0205, fall: .29, fastFall: .46, jumpV: .4, hopV: .27, djV: .385, jumps: 2,
    reach: 1.28, dmg: 1, kb: 1, slow: 0, ai: { range: 2.2 },
    specialNames: ['Comet Thrust', 'Flash Step', 'Sky Cutter', 'Riposte'],
    specials: {
      nspecial: { anim: 'thrust', total: 52, charge: { f: 10, max: 50, btn: 'special' }, gravity: .5,
        hits: [H(14, 17, 1.9, 1.2, .62, 10, 361, 35, 82, { sd: 22 })] },
      sspecial: { anim: 'dashslash', total: 40, hold: [{ s: 8, e: 15, vx: .5, vy: 0 }], imp: [{ f: 16, vx: .08 }], once: true, gravity: .3,
        hits: [H(9, 17, 1.0, 1.1, .88, 8, 65, 45, 60)] },
      uspecial: { anim: 'rising', total: 40, imp: [{ f: 5, vx: .11, vy: .5 }], helpless: true, ledge: 14, drift: .4,
        hits: [H(5, 8, .7, 1.4, .92, 11, 78, 60, 72), H(9, 16, .5, 1.8, .78, 6, 70, 30, 50)] },
      dspecial: { anim: 'counter', total: 56, counter: [5, 26, 'riposte'], hits: [], gravity: .5 },
      riposte: { anim: 'fsmash', total: 36, intang: [1, 6], hits: [H(4, 8, 1.4, 1.2, 1.05, 9, 361, 45, 85)] },
    },
  },
  {
    id: 'torq', name: 'TORQ', title: 'Iron Vanguard', blurb: 'Slow, heavy, armored. Hits like a truck.',
    look: { main: '#e0782c', alt: '#5fb86a', trim: '#3a3f4d', skin: '#9aa3b5', glow: '#ffb14a', head: 'visor', weapon: 'fists' },
    size: 1.2, w: 1.25, h: 2.3, weight: 128, walk: .07, run: .155, accel: .022, traction: .02, airSpeed: .092, airAccel: .007,
    gravity: .022, fall: .31, fastFall: .5, jumpV: .385, hopV: .26, djV: .37, jumps: 2,
    reach: 1, dmg: 1.22, kb: 1.04, slow: 3, ai: { range: 2.3 },
    specialNames: ['Meteor Fist', 'Bull Rush', 'Rocket Upper', 'Quake Slam'],
    specials: {
      nspecial: { anim: 'haymaker', total: 62, charge: { f: 14, max: 70, btn: 'special' }, armor: [8, 24], gravity: .6,
        hits: [H(20, 24, 1.4, 1.3, .95, 15, 361, 35, 92)] },
      sspecial: { anim: 'charge', total: 54, hold: [{ s: 12, e: 34, vx: .3 }], imp: [{ f: 35, vx: .1 }], armor: [12, 34], once: true, gravity: .6,
        hits: [H(12, 34, .8, 1.2, .95, 12, 55, 65, 62)] },
      uspecial: { anim: 'rising', total: 44, imp: [{ f: 8, vx: .09, vy: .47 }], helpless: true, ledge: 16, drift: .4,
        hits: [H(8, 12, .6, 1.6, 1.0, 13, 80, 60, 75), H(13, 20, .4, 2.2, .8, 7, 75, 30, 50)] },
      dspecial: { anim: 'slam', total: 56, airVer: 'quakeDive', quake: 20, hits: [H(20, 24, 0, .4, 1.9, 14, 80, 50, 80, { pos: true })] },
      quakeDive: { anim: 'dive', total: 70, hold: [{ s: 10, e: 70, vx: 0, vy: -.6 }], onLand: 'quakeLand', gravity: .3,
        hits: [H(10, 70, 0, .2, .85, 12, 270, 25, 80)] },
      quakeLand: { anim: 'slamland', total: 36, quake: 1, hits: [H(1, 4, 0, .4, 1.7, 8, 75, 50, 60, { pos: true })] },
    },
  },
  {
    id: 'solene', name: 'SOLENE', title: 'Sunfire Sage', blurb: 'Floaty zoner with fire bolts and a slow sun orb.',
    look: { main: '#e84a3c', alt: '#8b5cf6', trim: '#ffd77a', skin: '#e9b98f', glow: '#ffb347', head: 'hood', weapon: 'staff' },
    size: .98, w: .85, h: 1.85, weight: 86, walk: .078, run: .168, accel: .026, traction: .014, airSpeed: .116, airAccel: .009,
    gravity: .0165, fall: .225, fastFall: .38, jumpV: .365, hopV: .245, djV: .36, jumps: 2,
    reach: 1.1, dmg: .95, kb: 1, slow: 1, ai: { range: 2, proj: true },
    specialNames: ['Ember Bolt', 'Sun Orb', 'Phoenix Rise', 'Flare Pillar'],
    specials: {
      nspecial: { anim: 'cast', total: 38, gravity: .6,
        proj: { f: 13, x: 1.0, y: 1.2, v: .3, r: .32, life: 75, kind: 'bolt', max: 2, hb: { d: 6, a: 361, b: 22, g: 45 } }, hits: [] },
      sspecial: { anim: 'cast2', total: 50, gravity: .6,
        proj: { f: 20, x: 1.1, y: 1.3, v: .11, r: .6, life: 120, kind: 'orb', max: 1, hb: { d: 12, a: 60, b: 50, g: 78 } }, hits: [] },
      uspecial: { anim: 'rising', total: 46, imp: [{ f: 10, vy: .56, steer: .24 }], helpless: true, ledge: 18, intang: [6, 12], gravity: .9, drift: .6,
        hits: [H(10, 14, 0, .8, 1.1, 6, 85, 50, 60, { pos: true })] },
      dspecial: { anim: 'pillar', total: 54, gravity: .6,
        hits: [H(16, 30, 1.7, 1.0, .82, 11, 86, 52, 82), H(16, 30, 1.7, 2.6, .82, 11, 86, 52, 82)] },
    },
  },
  {
    id: 'nix', name: 'NIX', title: 'Shadow Courier', blurb: 'Tiny, fast, combo-heavy. Dies early.',
    look: { main: '#7a4cff', alt: '#1fd6c1', trim: '#20232e', skin: '#d9c7ff', glow: '#c08bff', head: 'ears', weapon: 'daggers' },
    size: .84, w: .78, h: 1.6, weight: 78, walk: .095, run: .245, accel: .04, traction: .02, airSpeed: .126, airAccel: .011,
    gravity: .024, fall: .33, fastFall: .52, jumpV: .435, hopV: .29, djV: .42, jumps: 2,
    reach: .92, dmg: .9, kb: 1, slow: -1, ai: { range: 1.7, proj: true },
    specialNames: ['Star Shard', 'Blink Strike', 'Updraft', 'Flip Kick'],
    specials: {
      nspecial: { anim: 'throw', total: 24, gravity: .8,
        proj: { f: 8, x: .8, y: 1.1, v: .45, r: .22, life: 38, kind: 'shard', max: 3, hb: { d: 3.5, a: 361, b: 8, g: 15 } }, hits: [] },
      sspecial: { anim: 'dashslash', total: 36, hold: [{ s: 8, e: 13, vx: .7, vy: 0 }], imp: [{ f: 14, vx: .06 }], intang: [7, 13], once: true, gravity: .3,
        hits: [H(12, 18, .6, 1.0, .98, 9, 72, 48, 62)] },
      uspecial: { anim: 'spin', total: 34, imp: [{ f: 6, stick: .52 }], gravity: .25, helpless: true, ledge: 12, drift: .3,
        hits: [H(6, 16, 0, .9, .85, 4, 80, 40, 40, { pos: true })] },
      dspecial: { anim: 'flipkick', total: 34, airVer: 'diveKick', hits: [H(6, 11, .8, 1.6, .88, 8, 84, 45, 80)] },
      diveKick: { anim: 'divekick', total: 50, hold: [{ s: 6, e: 30, vx: .3, vy: -.42 }], bounce: .34, landLag: 14,
        hits: [H(6, 30, .5, .2, .72, 9, 55, 40, 62)] },
    },
  },
];

function build(def) {
  const moves = { ...normals(), ...def.specials };
  const special = new Set(Object.keys(def.specials));
  for (const [name, mv] of Object.entries(moves)) {
    mv.name = name;
    const slow = special.has(name) ? 0 : def.slow;
    const reach = special.has(name) ? 1 : def.reach;
    mv.hits = mv.hits.map(h => ({ ...h, s: Math.max(1, h.s + (h.s > 2 ? slow : 0)), e: h.e + (h.s > 2 ? slow : 0),
      x: h.x * def.size * reach, y: h.y * def.size, r: h.r * def.size * Math.sqrt(reach), d: h.d * def.dmg, g: h.g * def.kb }));
    if (mv.throw) mv.throw = { ...mv.throw, d: mv.throw.d * def.dmg, g: mv.throw.g * def.kb };
    if (!special.has(name) && mv.hits.length && !mv.throw) mv.total += slow * 2;
    if (mv.charge && !special.has(name)) mv.charge = { ...mv.charge };
  }
  return { ...def, moves };
}

export const ROSTER = defs.map(build);
