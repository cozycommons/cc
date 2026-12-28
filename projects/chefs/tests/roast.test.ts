import { expect, it } from 'vitest';
import { roastForecast, roastPlan, roastTune } from '../src/roast.ts';
import parity from './roast-parity.json';

it.each(parity.plans)('matches the Python $name plan', ({ query, expected }) => {
  expect(roastPlan(query)).toEqual(expected);
  if (expected.model_version === 'v1') expect(roastPlan(query.replace('&model_version=v1', ''))).toEqual(expected);
});

it('preserves the legacy oven fit for a synthetic probe log', () => {
  expect(roastTune(parity.tune.payload)).toEqual(parity.tune.expected);
});

it('refuses malformed plans and flat probe logs', () => {
  expect(() => roastPlan('model_version=v3')).toThrow();
  expect(() => roastPlan('thickness_mm=201')).toThrow();
  expect(() => roastTune({ cooks: [{ thickness_mm: 50, start_c: 4, oven_c: 121, readings: [[0, 4], [1, 5], [2, 6]] }] })).toThrow('rise at least 5 C');
});

it.each([[30, 30, 30], [30, 30.001, 30.002], [0, 0.5, 1], [0, 1, 2]])(
  'rejects an uninformative probe series at %s, %s and %s minutes', (a, b, c) => {
    const log = { thickness_mm: 200, start_c: 4, oven_c: 121, readings: [[a, 4], [b, 10], [c, 20]] };
    expect(() => roastTune({ cooks: [log] })).toThrow('readings');
  },
);

it.each(parity.forecasts)('matches the Python $name forecast', ({ payload, expected }) => {
  expect(roastForecast(payload)).toEqual(expected);
});
