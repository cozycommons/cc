import { expect, it } from 'vitest';
import { roastPlan, roastTune } from '../src/roast.ts';
import parity from './roast-parity.json';

it.each(parity.plans)('preserves the legacy $name plan', ({ query, expected }) => {
  expect(roastPlan(query)).toEqual(expected);
});

it('preserves the legacy oven fit for a synthetic probe log', () => {
  expect(roastTune(parity.tune.payload)).toEqual(parity.tune.expected);
});

it('refuses malformed plans and flat probe logs', () => {
  expect(() => roastPlan('thickness_mm=201')).toThrow();
  expect(() => roastTune({ cooks: [{ thickness_mm: 50, start_c: 4, oven_c: 121, readings: [[0, 4], [1, 5], [2, 6]] }] })).toThrow('rise at least 5 C');
});
