import { describe, expect, it } from 'vitest';
import { COD, SALMON, fishPlan, minutesTo } from './fish.js';
import { BAKED, WHOLE } from './fishEvidence.js';

const C = (f) => (f - 32) / 1.8;

describe('the model beside measured cooks, as the science page quotes it', () => {
  it.each(BAKED)('$name', ({ cook: { sides, ...cook }, salmon, measured, model }) => {
    const narrow = sides.reduce((sum, side) => sum + (cook.mm / side) ** 2, 0);
    const minutes = minutesTo(60, { ...cook, narrow, meat: salmon ? SALMON : COD });
    expect(minutes).toBeCloseTo(model, 1);
    expect(Math.abs(minutes / measured - 1)).toBeLessThan(0.1);
  });

  it('brackets a tested whole fish recipe', () => {
    const minutes = WHOLE.inches.map((inches) => minutesTo(C(140), { mm: inches * 25.4, narrow: 0.25, ovenC: C(500), h: 30 }));
    minutes.forEach((value, i) => expect(Math.round(value)).toBe(WHOLE.model[i]));
    expect(minutes[0]).toBeLessThan(WHOLE.recipe[0]);
    expect(minutes[1]).toBeGreaterThan(WHOLE.recipe[1]);
  });
});

describe('the fish plan', () => {
  it.each(['whole', 'butterflied'])('gives a %s fish more time the thicker it is, inside its range', (cut) => {
    let before = 0;
    for (const mm of [13, 25, 38, 51]) {
      const { minutes, minutesRange: [fast, slow] } = fishPlan({ mm, cut, pullC: 60 });
      expect(minutes).toBeGreaterThan(before);
      expect(fast).toBeLessThan(minutes);
      expect(slow).toBeGreaterThan(minutes);
      before = minutes;
    }
  });
});
