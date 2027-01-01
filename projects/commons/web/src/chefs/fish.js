// Fish in a hot oven: minutes until the thickest part reaches a temperature.
//
// Heat conducts from the surface to the center, half the thickness away. `narrow` is how much the
// sides help: 0 for a wide flat piece heated from top and bottom only, 1 for a round one. A side
// at right angles adds (thickness / width)², Pham's shape factor for freezing and thawing foods.
// docs/cozy-chefs.md lists where each constant comes from and fishEvidence.js the measured cooks.
import { SAMPLE_MIN, misread, spread } from './poke.js';

// Cod, as measured by Skipnes et al. (2007).
export const COD = { k: 0.515, heat: 3650 * 1060 }; // W/(m·K), J/(m³·K)
export const SALMON = { k: 0.429, heat: 3620 * 1125 };
const NODES = 16; // center to surface
const BOILING_C = 100;
const FRIDGE_C = 4;
const LIMIT_S = 3 * 3600;
const LAYERS = NODES / 2; // kept in a curve
const HOTTEST_C = 80; // well past done: where a curve stops

export const OVEN_C = (425 - 32) / 1.8;
// Oven to fish, W/(m²·K). A still oven, and the ends of the range: a weak one and a strong fan.
const H = { typical: 30, slow: 18, fast: 55 };
// A whole fish is anything from a flounder to a round, slim one. A butterflied one is flat.
const NARROW = { whole: { typical: 0.25, slow: 0, fast: 0.5 }, butterflied: { typical: 0, slow: 0, fast: 0 } };

// `each` sees every step: the seconds so far and the temperatures, center first.
export function minutesTo(goalC, { mm, narrow, startC = FRIDGE_C, ovenC, h, meat = COD }, each) {
  const radius = mm / 2000;
  const dr = radius / (NODES - 1);
  const last = NODES - 1;
  const area = (r) => r ** narrow;
  const volume = (i) => (Math.min(radius, (i + 0.5) * dr) ** (narrow + 1)
    - Math.max(0, (i - 0.5) * dr) ** (narrow + 1)) / (narrow + 1);
  const temperature = new Float64Array(NODES).fill(startC);
  const edges = temperature.map((_, i) => meat.k * area((i + 0.5) * dr) / dr);
  const mass = temperature.map((_, i) => meat.heat * volume(i));
  // Explicit steps, short enough to stay stable at the surface.
  const dt = 0.2 * dr * dr * meat.heat / meat.k / (1 + h * dr / meat.k);
  let seconds = 0;
  while (temperature[0] < goalC && seconds < LIMIT_S) {
    let into = 0;
    for (let i = 0; i < last; i++) {
      const on = edges[i] * (temperature[i + 1] - temperature[i]);
      temperature[i] += dt * (on - into) / mass[i];
      into = on;
    }
    // Wet flesh holds at boiling: past that the oven's heat leaves as steam.
    const surface = temperature[last];
    const oven = surface < BOILING_C ? h * (ovenC - surface) : 0;
    temperature[last] += dt * (area(radius) * oven - into) / mass[last];
    seconds += dt;
    each?.(seconds, temperature);
  }
  return seconds / 60;
}

// Fish that could be the one in the oven, as poke.js curves: weak to strong ovens, flat to round.
export function fishCurves({ mm, cut }, count = 90) {
  const { slow, fast } = NARROW[cut];
  return spread(count).map(([heat, shape, thickness]) => {
    const curve = [Array.from({ length: LAYERS }, () => FRIDGE_C)];
    minutesTo(HOTTEST_C, { mm: misread(mm, thickness), narrow: slow + shape * (fast - slow), ovenC: OVEN_C,
      h: H.slow * (H.fast / H.slow) ** heat }, (seconds, temperature) => {
      if (seconds >= curve.length * SAMPLE_MIN * 60) curve.push(Array.from({ length: LAYERS }, (_, i) => temperature[2 * i + 1 - (i === 0)]));
    });
    return curve;
  });
}

export function fishPlan({ mm, cut, pullC }) {
  const [typical, slow, fast] = ['typical', 'slow', 'fast'].map((speed) => minutesTo(pullC, {
    mm, narrow: NARROW[cut][speed], ovenC: OVEN_C, h: H[speed],
  }));
  return { minutes: typical, minutesRange: [fast, slow] };
}
