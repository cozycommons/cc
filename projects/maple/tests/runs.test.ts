import { expect, test } from 'vitest';
import { normalizeRun, RunError, runView } from '../src/runs.ts';
import parity from './parity.json' with { type: 'json' };

test.each(parity.cases.map((each, index) => [index, each] as const))('entry %i gets the shared API\'s answer', (_, { entry, error, run, view }) => {
  if (error !== undefined) {
    expect(() => normalizeRun(entry)).toThrow(new RunError(error));
    return;
  }
  const ours = normalizeRun(entry);
  expect(ours).toEqual(run);
  expect(runView({ ...ours, received_at: '2026-11-24T00:00:00.000Z' })).toEqual(view);
});

test('what is not an entry is refused in the same words', () => {
  for (const { entry, error } of parity.bad) expect(() => normalizeRun(entry)).toThrow(new RunError(error));
});
