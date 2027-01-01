import { expect, it } from 'vitest';
import { H, W, drawCrew, drawStage, half } from './pixelFood.js';

// The canvas as a grid of colors, failing on a color or position that isn't one.
function paint(draw, frame) {
  const grid = Array.from({ length: H }, () => Array(W).fill(null));
  draw((x, y, w, h, color) => {
    if (!/^#[0-9a-f]{6}$/i.test(color) || ![x, y, w, h].every(Number.isFinite)) throw new Error(`bad pixel ${[x, y, w, h, color]}`);
    for (let j = Math.round(y); j < Math.round(y) + h; j++) for (let i = Math.round(x); i < Math.round(x) + w; i++) if (grid[j]?.[i] !== undefined) grid[j][i] = color;
  }, frame);
  return grid;
}
const raw = Array(8).fill(4);
const frozen = Array(8).fill(-18);
const cooked = [64, 66, 70, 75, 80, 85, 90, 95];

it('fills every pixel of every scene, for both foods, in every mood', () => {
  for (const scene of ['set', 'oven', 'pan', 'rest', 'end']) for (const food of ['fish', 'steak']) for (const mood of ['idle', 'shock', 'cool']) {
    for (const layers of [raw, frozen, cooked]) for (const since of [0, 2, 99]) {
      const grid = paint(drawStage, { scene, food, mood, layers, mm: 50.8, tick: 30 + since, since, reading: 145 });
      expect(grid.flat()).not.toContain(null);
    }
  }
  expect(paint(drawCrew, { tick: 3 }).flat()).not.toContain(null);
});

// Just beside the mouth, near the center.
it('colors the middle by its own temperature, and not by the outside', () => {
  const middle = (layers) => paint(drawStage, { scene: 'pan', food: 'steak', mood: 'idle', layers, mm: 38, tick: 0, since: 99 })[50][66];
  expect(middle(frozen)).toBe(middle([-18, -18, -18, -18, 60, 80, 100, 120]));
  expect(middle(frozen)).not.toBe(middle(cooked));
});

it('grows with each eighth of an inch', () => {
  const sizes = [5, 6, 7, 8, 10, 12, 14, 16].map((eighths) => half(eighths * 25.4 / 8));
  expect(new Set(sizes).size).toBe(sizes.length);
  expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
});
