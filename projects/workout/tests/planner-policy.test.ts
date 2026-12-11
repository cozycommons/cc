import { expect, test } from 'vitest';
import { applyChoice, candidate, choose, credits, type Counts, type Recency } from '../src/planning';
import { type Exercise } from '../src/repository';
import { harness } from './harness';

const now = Date.parse('2026-11-20T23:00:00Z');
const exercise = (id: string, primary: string[], secondary: string[] = []): Exercise => ({ id, name: id, primary, secondary });
const dip = exercise('dip', ['Chest'], ['Triceps']);
const press = exercise('press', ['Chest']);
const curl = exercise('curl', ['Biceps']);
const pushdown = exercise('pushdown', ['Triceps']);
const squat = exercise('squat', ['Quads', 'Glutes']);
const blocked: Recency = { muscle_group: 'Chest', hours_since_last_trained: 12, recovery_window_hours: 48, is_past_recovery: false };

function pick(exercises: Exercise[], overrides: Partial<Parameters<typeof choose>[1]> = {}) {
  const targets = { Chest: 6, Arms: 9, Quads: 6, 'Hamstrings & glutes': 6 };
  return choose(exercises.flatMap(ex => candidate(ex, 3)), {
    pending: {}, targets, focuses: {}, lastDone: new Map(), recency: new Map(),
    now, priorities: new Set(), reservations: new Map(), urgency: {}, setLimit: Infinity, ...overrides,
  });
}

test.each(['dip', 'arbitrary-id'])('credits depend on muscle roles for %s', id => {
  expect(credits(exercise(id, ['Chest'], ['Triceps']))).toEqual({ Chest: 1, Arms: 0.5 });
});
test('multiple primaries in one group only contribute once', () => {
  expect(credits(exercise('arms', ['Biceps', 'Triceps']))).toEqual({ Arms: 1 });
});
test('other primary and secondary quotas do not veto the main group', () => {
  expect(pick([squat], { pending: { 'Hamstrings & glutes': 6 } })?.candidate.group).toBe('Quads');
  expect(pick([dip], { pending: { Arms: 9 } })?.candidate.group).toBe('Chest');
});
test('main-group set quota caps integer sets and is recalculated after choosing', () => {
  const pending: Counts = { Chest: 5 };
  const choice = pick([press], { pending });
  expect(choice?.sets).toBe(1);
  if (!choice) throw new Error('Missing exercise');
  applyChoice(pending, {}, choice.candidate, choice.sets);
  expect(pick([press, curl], { pending })?.candidate.ex.id).toBe('curl');
});
test('history and primary recovery independently block a movement', () => {
  const lastDone = new Map([[press.id, now - 12 * 3600000]]);
  expect(pick([press], { lastDone })).toBeUndefined();
  expect(pick([press], { recency: new Map([['chest', blocked]]) })).toBeUndefined();
  expect(pick([dip], { recency: new Map([['triceps', blocked]]) })?.candidate.ex.id).toBe('dip');
});
test('rotation chooses a fresher equivalent and balances arm focus', () => {
  const alternate = exercise('alternate', ['Chest']);
  const lastDone = new Map([[press.id, now - 60 * 3600000]]);
  expect(pick([press, alternate], { lastDone })?.candidate.ex.id).toBe('alternate');
  expect(pick([curl, pushdown], { focuses: { biceps: 3 } })?.candidate.ex.id).toBe('pushdown');
});
test('unmet assisting coverage improves an otherwise equivalent compound', () => {
  expect(pick([press, dip])?.candidate.ex.id).toBe('dip');
});
test('due favorites take precedence, reserve their main budget, and still need recovery and available quota', () => {
  const priority = new Set([press.id]);
  expect(pick([dip, press], { priorities: priority })?.candidate.ex.id).toBe(press.id);
  const reservations = new Map([[press.id, { Chest: 3 }]]);
  expect(pick([dip, curl], { pending: { Chest: 3 }, reservations })?.candidate.ex.id).toBe(curl.id);
  expect(pick([press], { priorities: priority, pending: { Chest: 6 } })).toBeUndefined();
  expect(pick([press], { priorities: priority, recency: new Map([['chest', blocked]]) })).toBeUndefined();
  expect(pick([press, dip], { priorities: new Set([press.id, dip.id]), reservations })?.candidate.ex.id).toBeTruthy();
  expect(pick([squat], { priorities: new Set([squat.id]), pending: { 'Hamstrings & glutes': 6 } })?.candidate.group).toBe('Quads');
});
test('non-main primary muscles affect benefit and recovery without changing the main group', () => {
  expect(credits(squat)).toEqual({ Quads: 1, 'Hamstrings & glutes': 1 });
  expect(pick([squat], { recency: new Map([['glutes', blocked]]) })).toBeUndefined();
  expect(pick([squat], { pending: { Quads: 5 } })?.candidate.group).toBe('Quads');
});
test('manual selection still lists a bench press when ranking excludes it for recovery', async () => {
  const app = harness(now);
  try {
    const date = '2026-11-20';
    await app.request('/workout/session/complete', 'POST', { session_id: 'bench', date, started_at: date + 'T20:00:00Z',
      finished_at: date + 'T20:30:00Z', completed_sets: [{ exercise_id: 'bench_barbell', set_number: 1, reps: 8 }],
    });
    const [ranked, catalog] = await Promise.all(['ranked', 'selectable'].map(async name =>
      (await app.request('/workout/exercises/' + name)).json()));
    expect(JSON.stringify(ranked)).not.toContain('"id":"bench_barbell"');
    expect(catalog).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'bench_barbell' })]));
  } finally { app.close(); }
});

test('warmup sets do not satisfy a weekly favorite but the first working set does', async () => {
  const app = harness(now);
  try {
    await app.request('/workout/exercises/bench_barbell', 'PATCH', { favorite: true });
    const date = '2026-11-15';
    const complete = (session_id: string, reps: number) => app.request('/workout/session/complete', 'POST', {
      session_id, date, started_at: date + 'T09:00:00Z', finished_at: date + 'T09:30:00Z',
      completed_sets: [{ exercise_id: 'bench_barbell', set_number: 1, reps }],
    });
    await complete('zero-rep', 0);
    const get = async () => (await app.request('/workout/exercises/ranked')).json<{ id: string; reason: string }[]>();
    expect((await get()).find(row => row.id === 'bench_barbell')?.reason).toMatch(/^Weekly favorite due/);
    await complete('working-set', 8);
    expect((await get()).find(row => row.id === 'bench_barbell')?.reason ?? '').not.toMatch(/^Weekly favorite due/);
  } finally { app.close(); }
});
