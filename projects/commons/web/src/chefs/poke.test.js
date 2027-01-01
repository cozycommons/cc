import { describe, expect, it } from 'vitest';
import { estimate, layersAt } from './poke.js';
import { fishCurves } from './fish.js';
import { frozenCurves } from './frozen.js';

// Cooks the estimate doesn't hold: the spread's later points. `goalC` is a pull temperature.
const COOKS = [
  { name: 'fish', first: 0.6, goalC: 60, known: 90, curves: (count) => fishCurves({ mm: 38.1, cut: 'whole' }, count) },
  { name: 'frozen steak', first: 0.9, goalC: 41, known: 60, curves: (count) => frozenCurves({ mm: 25.4 }, count) },
];
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

describe.each(COOKS)('poking a $name', ({ first, goalC, known, curves }) => {
  const cooks = curves(known);
  const plan = estimate(cooks, [], goalC);
  const at = first * plan.low;
  const others = curves(known + 60).slice(known).map((curve) => ({ curve, ready: estimate([curve], [], goalC).likely }));

  it('at least halves the typical miss, and narrows the window', () => {
    const poked = others.map(({ curve, ready }) => {
      const guess = estimate(cooks, [[at, layersAt(curve, at)[0]]], goalC);
      expect(guess.odd).toBe(false);
      return { miss: Math.abs(guess.likely - ready), window: guess.high - guess.low };
    });
    expect(median(poked.map((p) => p.miss))).toBeLessThan(median(others.map(({ ready }) => Math.abs(plan.likely - ready))) / 2);
    expect(median(poked.map((p) => p.window))).toBeLessThan((plan.high - plan.low) * 0.6);
  });

  it('hears a colder reading as more time', () => {
    const c = layersAt(plan.curve, at)[0];
    const likely = (reading) => estimate(cooks, [[at, reading]], goalC).likely;
    expect(likely(c - 4)).toBeGreaterThan(likely(c + 4));
  });

  it('says when a reading fits no cook', () => {
    expect(estimate(cooks, [[at, 95]], goalC).odd).toBe(true);
  });
});

it('reads a curve between its samples and holds its ends', () => {
  const curve = [[0, 10], [10, 20], [20, 30]];
  expect(layersAt(curve, 0.25)).toEqual([5, 15]);
  expect(layersAt(curve, -1)).toEqual([0, 10]);
  expect(layersAt(curve, 99)).toEqual([20, 30]);
  expect(estimate([curve], [], 5).likely).toBe(0.25);
  expect(estimate([curve], [], 50).likely).toBe(1);
});
