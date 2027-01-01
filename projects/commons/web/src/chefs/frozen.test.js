import { describe, expect, it } from 'vitest';
import { Slab, TYPICAL, faceDown, frozenPlan } from './frozen.js';
import { GRILLED, PATTIES, RESTED } from './frozenEvidence.js';

const PRESSED_MM = 21.6;

function betweenPlates(mm, startC, goalC, panC) {
  const slab = new Slab(mm, startC, TYPICAL);
  while (slab.core < goalC) slab.second([0, 1], panC);
  return slab.seconds;
}

describe('the model beside measured cooks, as the science page quotes it', () => {
  it.each(GRILLED)('$name', ({ startC, measured, model }) => {
    const minutes = betweenPlates(PRESSED_MM, startC, 70, 93) / 60;
    expect(minutes).toBeCloseTo(model, 1);
    expect(Math.abs(minutes / measured - 1)).toBeLessThan(0.05);
  });

  it.each(PATTIES)('$name', ({ startC, model }) => {
    expect(betweenPlates(11, startC, 60, TYPICAL.panC)).toBe(model);
  });

  it.each(RESTED)('$inches inch steak resting', ({ inches, measured, model }) => {
    const slab = new Slab(inches * 25.4, 6, TYPICAL);
    while (slab.core < 43.3) slab.second([Math.floor(slab.seconds / 30) % 2], TYPICAL.panC);
    const climb = (slab.rest() - slab.core) * 1.8;
    expect(climb).toBeCloseTo(model, 1);
    expect(Math.abs(climb - measured)).toBeLessThan(2);
  });
});

describe('the frozen steak plan', () => {
  it('cooks two minutes a side, then flips every minute', () => {
    expect([0, 119, 120, 239, 240, 299, 300, 360].map(faceDown)).toEqual([0, 0, 1, 1, 0, 0, 1, 0]);
  });

  it.each([5 / 8, 1, 1.5, 2])('lands a %s inch steak on its target, after both sides have browned', (inches) => {
    for (const targetC of [51.5, 54.5, 57.5, 63]) {
      const plan = frozenPlan({ mm: inches * 25.4, targetC });
      expect(plan.peakC).toBeGreaterThanOrEqual(targetC);
      expect(plan.peakC).toBeLessThan(targetC + 0.5);
      expect(plan.pullC).toBeLessThan(targetC);
      expect(plan.minutes).toBeGreaterThan(4);
      const [lo, hi] = plan.minutesRange;
      expect(lo).toBeLessThan(plan.minutes);
      expect(hi).toBeGreaterThan(plan.minutes);
      expect(plan.peakRangeC[0]).toBeLessThan(targetC);
      expect(plan.peakRangeC[1]).toBeGreaterThan(targetC);
    }
  });

  it('can need over half an hour in the pan at an inch and a half', () => {
    const longest = (inches) => frozenPlan({ mm: inches * 25.4, targetC: 54.5 }).minutesRange[1];
    expect(longest(1.25)).toBeLessThan(30);
    expect(longest(1.5)).toBeGreaterThan(30);
  });
});
