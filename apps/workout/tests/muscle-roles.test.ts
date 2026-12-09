import { expect, test } from 'vitest';
import { harness } from './harness';
import { candidate, choose, credits, muscleRoles, recency } from '../src/planning';

const pullup = { id: 'pullup', name: 'Pull-Up', pattern: 'Vertical Pull', primary: ['Lats'], secondary: ['Biceps', 'Core'] };
const squat = { id: 'squat', name: 'Squat', pattern: 'Knee Dominant', primary: ['Quads', 'Glutes'], secondary: ['Hamstrings', 'Core'] };
const curl = { id: 'curl', name: 'Curl', primary: ['Biceps'], recovery_hours: 72 };
const now = Date.parse('2026-11-20T23:00:00Z');
const library = new Map([pullup, squat, curl].map(ex => [ex.id, ex]));
const act = (session_id: string) => ({ session_id, activity_type: 'lift', activity_date: '2026-11-20' });
const session = (session_id: string, exercise_id: string, hours: number) => ({
  session_id, finished_at: new Date(now - hours * 3600000).toISOString(),
  completed_sets: [{ exercise_id, reps: 8 }],
});

test('direct, assisting and stabilizing roles carry different credit', () => {
  expect(muscleRoles(pullup)).toEqual({ primary: ['lats'], assisting: ['biceps'], stabilizing: ['core'] });
  expect(credits(pullup)).toEqual({ Back: 1, Arms: 0.5 });
  expect(credits(squat, true)).toEqual({ quads: 1, glutes: 1 });
});
test('role recovery uses actual finish and discounts assisting work without slowing stabilizers', () => {
  const rows = recency([act('a')], [session('a', 'pullup', 10)], library, now);
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ muscle_group: 'Lats', hours_since_last_trained: 10, recovery_window_hours: 48, is_past_recovery: false }),
    expect.objectContaining({ muscle_group: 'Biceps', recovery_window_hours: 24 }),
    expect.objectContaining({ muscle_group: 'Core', hours_since_last_trained: null, is_past_recovery: true }),
  ]));
});
test('later assistance retains a longer earlier direct recovery window', () => {
  const rows = recency([act('a'), act('b')], [session('a', 'curl', 30), session('b', 'pullup', 12)], library, now);
  expect(rows.find(row => row.muscle_group === 'Biceps')).toMatchObject({ recovery_window_hours: 72, hours_since_last_trained: 30 });
});
test('weekday recovery grace is one hour and remaining volume rounds to working sets', () => {
  const candidates = candidate(curl, 3);
  const policy = { pending: { Arms: 8.5 }, targets: { Arms: 9 }, focuses: {}, priorities: new Set<string>(),
    recency: new Map(), reservations: new Map(), urgency: {}, now, setLimit: Infinity };
  expect(choose(candidates, { ...policy, lastDone: new Map([['curl', now - 71.5 * 3600000]]) })?.sets).toBe(1);
  expect(choose(candidates, { ...policy, lastDone: new Map([['curl', now - 48 * 3600000]]) })).toBeUndefined();
  expect(choose(candidates, { ...policy, pending: { Arms: 9 }, lastDone: new Map() })).toBeUndefined();
});

test('Sunday pacing leaves the five upcoming weekday visits available', async () => {
  const app = harness(Date.parse('2026-11-15T23:00:00Z'));
  try {
    const response = await app.request('/workout/exercises/ranked');
    const plan = await response.json<{ target_sets: number }[]>();
    expect(plan.reduce((sets, exercise) => sets + exercise.target_sets, 0)).toBe(9);
  } finally { app.close(); }
});
