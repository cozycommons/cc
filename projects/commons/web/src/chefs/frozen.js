// A boneless steak cooked straight from the freezer in a very hot pan: when to flip,
// what the center should read when it comes out, and how far the rest carries it.
//
// Heat flows through the thickness only. Each layer is tracked by its heat content, so the
// layers that are still thawing soak up heat without warming. docs/cozy-chefs.md lists where
// each constant comes from and frozenEvidence.js how far the model is from measured cooks.
import { SAMPLE_MIN, misread, spread } from './poke.js';

const FREEZING_C = -1.7;
const DENSITY = 1050;
const FREEZABLE_WATER = 0.717 - 0.4 * 0.212; // water less what stays bound to the protein
const LATENT = 333.6e3 * DENSITY * FREEZABLE_WATER; // J/m³ to thaw completely
const FROZEN = { k: 1.5, heat: 2.1e6 }; // W/(m·K), J/(m³·K)
const THAWED_HEAT = 3.83e6;
const NODES = 31; // across the full thickness

const ROOM_C = 22;
const FREEZER_C = -18;
// How fast heat spreads through thawed beef (1e-7 m²/s) and the temperature the wet face
// under a very hot pan is driven toward. Both vary from cook to cook, so a plan runs every
// corner of the ranges and shows the spread.
export const TYPICAL = { alpha: 1.8, panC: 130 };
const ALPHA = [1.2, 2.4];
const PAN_C = [115, 150];
const VARIANTS = ALPHA.flatMap((alpha) => PAN_C.map((panC) => ({ alpha, panC })));
const LAYERS = 8; // kept in a curve, averaged over the two sides
const HOTTEST_C = 75; // well past done: where a curve stops
const PAN_H = 400;

export const FIRST_SIDE_S = 120;
export const FLIP_S = 60;
const LIMIT_S = 90 * 60;
const SNAPSHOT_S = 2;

const vapor = (c) => 0.61078 * Math.exp(17.27 * c / (237.3 + c));

export class Slab {
  constructor(mm, startC, { alpha }) {
    this.k = alpha * 1e-7 * THAWED_HEAT;
    this.dx = mm / 1000 / (NODES - 1);
    // Explicit steps, short enough to stay stable in the frozen layers.
    this.steps = Math.ceil(FROZEN.k / (0.2 * this.dx ** 2 * FROZEN.heat));
    this.temperature = new Float64Array(NODES).fill(startC);
    this.heat = this.temperature.map((c) => this.heatAt(c));
    // Surface water that can evaporate, kg/m², and the reserve that refills it.
    this.water = [0, 1].map(() => ({ film: 0.32, reserve: 140 * mm / 2000 }));
    this.seconds = 0;
  }

  copy() {
    return Object.assign(Object.create(Slab.prototype), this, {
      temperature: this.temperature.slice(), heat: this.heat.slice(),
      water: this.water.map((w) => ({ ...w })),
    });
  }

  get core() { return this.temperature[(NODES - 1) / 2]; }

  heatAt(c) {
    return c >= FREEZING_C ? THAWED_HEAT * (c - FREEZING_C)
      : FROZEN.heat * (c - FREEZING_C) - LATENT * (1 - FREEZING_C / c);
  }

  temperatureAt(heat) {
    if (heat >= 0) return FREEZING_C + heat / THAWED_HEAT;
    const b = FROZEN.heat * FREEZING_C + LATENT + heat;
    return (b - Math.sqrt(b * b - 4 * FROZEN.heat * LATENT * FREEZING_C)) / (2 * FROZEN.heat);
  }

  conductivity(c) {
    return c >= FREEZING_C ? this.k : this.k + (FROZEN.k - this.k) * (1 - FREEZING_C / c);
  }

  // Heat into a face in the open: convection, radiation, and the water leaving it.
  // The same balance as the resting stage in projects/commons/backend/sousvide/thermal.py.
  air(face, dt) {
    const c = this.temperature[face ? NODES - 1 : 0];
    const water = this.water[face];
    const a = ROOM_C + 273.15;
    const b = c + 273.15;
    const h = 5 + 0.95 * 5.670374419e-8 * (a + b) * (a * a + b * b);
    const supply = Math.min(water.reserve, (0.32 - water.film) * (1 - Math.exp(-dt / 360)));
    const film = water.film + supply;
    const drive = Math.max(0, vapor(Math.min(c, 100)) - 0.5 * vapor(ROOM_C));
    const latent = Math.min(film * 2.26e6 / dt, 30 * drive * film / (film + 0.04));
    water.film = Math.max(0, film - latent * dt / 2.26e6);
    water.reserve -= supply;
    return h * (ROOM_C - c) - latent;
  }

  // One second with a plate at `panC` on the faces in `down` (0, 1 or both).
  second(down, panC, h = PAN_H) {
    const { temperature: t, heat, dx, steps } = this;
    const dt = 1 / steps;
    const last = NODES - 1;
    for (let step = 0; step < steps; step++) {
      const into = [0, 1].map((face) => (down.includes(face)
        ? h * (panC - t[face ? last : 0]) : this.air(face, dt)));
      let flow = into[0];
      let k = this.conductivity(t[0]);
      for (let i = 0; i < last; i++) {
        const next = this.conductivity(t[i + 1]);
        const on = (k + next) / 2 * (t[i] - t[i + 1]) / dx;
        heat[i] += (i ? 1 : 2) * dt / dx * (flow - on);
        flow = on;
        k = next;
      }
      heat[last] += 2 * dt / dx * (flow + into[1]);
      for (let i = 0; i <= last; i++) t[i] = this.temperatureAt(heat[i]);
    }
    this.seconds += 1;
  }

  // The hottest the center gets off the heat.
  rest() {
    const body = this.copy();
    let top = body.core;
    let topAt = 0;
    for (let s = 1; s <= 1800 && s - topAt <= 60; s++) {
      body.second([], 0);
      if (body.core > top) { top = body.core; topAt = s; }
    }
    return top;
  }
}

export function faceDown(second) {
  if (second < FIRST_SIDE_S) return 0;
  if (second < 2 * FIRST_SIDE_S) return 1;
  return Math.floor((second - 2 * FIRST_SIDE_S) / FLIP_S) % 2;
}

function cookTo(mm, coreC, meat, each) {
  const slab = new Slab(mm, FREEZER_C, meat);
  while (slab.core < coreC && slab.seconds < LIMIT_S) {
    slab.second([faceDown(slab.seconds)], meat.panC);
    each?.(slab);
  }
  return slab;
}

const between = ([lo, hi], u) => lo + u * (hi - lo);

// Steaks that could be the one in the pan, as poke.js curves.
export function frozenCurves({ mm }, count = 60) {
  const middle = (NODES - 1) / 2;
  const layers = ({ temperature: t }) => Array.from({ length: LAYERS }, (_, i) => {
    const out = Math.round(i * middle / (LAYERS - 1));
    return (t[middle - out] + t[middle + out]) / 2;
  });
  return spread(count).map(([spreads, pan, thickness]) => {
    const curve = [Array.from({ length: LAYERS }, () => FREEZER_C)];
    cookTo(misread(mm, thickness), HOTTEST_C, { alpha: between(ALPHA, spreads), panC: between(PAN_C, pan) }, (slab) => {
      if (slab.seconds % (SAMPLE_MIN * 60) === 0) curve.push(layers(slab));
    });
    return curve;
  });
}

export function frozenPlan({ mm, targetC }) {
  const states = [];
  cookTo(mm, targetC, TYPICAL, (slab) => {
    if (slab.seconds % SNAPSHOT_S === 0 && slab.core > targetC - 40) states.push(slab.copy());
  });
  // The earliest pull whose rest still carries the center to the target.
  let lo = 0;
  let hi = states.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (states[mid].rest() >= targetC) hi = mid;
    else lo = mid + 1;
  }
  const pulled = states[hi];
  const peakC = pulled.rest();
  const pullC = pulled.core;
  // The same thermometer reading in other pans and other steaks.
  const others = VARIANTS.map((meat) => cookTo(mm, pullC, meat));
  const minutes = others.map((slab) => slab.seconds / 60);
  const peaks = others.map((slab) => slab.rest());
  return {
    pullC,
    peakC,
    peakRangeC: [Math.min(peakC, ...peaks), Math.max(peakC, ...peaks)],
    minutes: pulled.seconds / 60,
    minutesRange: [Math.min(...minutes), Math.max(...minutes)],
  };
}
