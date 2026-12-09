import { expect, test } from 'vitest';
import { credits, planningGroup, weeklySets } from '../src/planning';
import { groups, targets } from '../src/repository';
import { harness } from './harness';

test.each([
  [['Chest', 'Triceps'], 'Chest'], [['Lats', 'Mid Back'], 'Back'], [['Front Delt'], 'Shoulders'],
  [['Biceps', 'Triceps'], 'Arms'], [['Quads', 'Glutes'], 'Quads'], [['Hamstrings', 'Glutes'], 'Hamstrings & glutes'],
  [['Calves'], 'Calves'], [['Core'], 'Core'], [['Unknown', 'Chest'], 'Chest'],
])('the first recognized primary assigns one planning group for %j', (primary, expected) => {
  expect(planningGroup({ primary })).toBe(expected);
});
test('standard targets total 45 direct sets across eight planning groups', () => {
  expect(groups).toHaveLength(8);
  expect(Object.values(targets).reduce((a, b) => a + b)).toBe(45);
});
test('weekly sets reject duplicate lifts, warmups, mismatched days and deleted rows', () => {
  const date = '2026-11-17';
  const lift = { activity_type: 'lift', activity_date: date, session_id: 's' };
  const sessions = [{ session_id: 's', session_date: date,
    completed_sets: [{ exercise_id: 'dip', reps: 8 }, { exercise_id: 'dip', reps: 8, warmup: true }, { reps: 0 }],
  }];
  expect([...weeklySets([{ ...lift, activity_date: '2026-11-18' }, lift, lift, { ...lift, deleted_at: date }], sessions,
    '2026-11-15', '2026-11-21')]).toEqual([{ exercise_id: 'dip', reps: 8 }]);
  const dip = { primary: ['Chest'], secondary: ['Triceps'] };
  expect(credits(dip)).toEqual({ Chest: 1, Arms: 0.5 });
  expect(credits(dip, true)).toEqual({ chest: 1, triceps: 0.5 });
});
test('ranking and preview agree, history seeds loads, and preview preserves in-progress state', async () => {
  const app = harness(Date.parse('2026-11-20T23:00:00Z'));
  try {
    const date = '2026-11-07';
    await app.request('/workout/session/complete', 'POST', {
      session_id: 'history', date, started_at: date + 'T10:00:00', finished_at: date + 'T10:30:00',
      completed_sets: Array.from({ length: 6 }, (_, index) => ({ exercise_id: 'bench_barbell', reps: 8, set_number: index + 1, weight: 61 + index })),
    });
    const active = { session_id: 'ongoing', session: { groups: [] }, progress: { round: 2 } };
    expect((await app.request('/workout/session/active', 'PUT', active)).status).toBe(200);
    expect(await (await app.request('/workout/profile/settings', 'PUT', { weekly_set_targets: targets })).json())
      .toMatchObject({ weekly_set_targets: targets });
    const favorite = (value: boolean) => app.request('/workout/exercises/bench_barbell', 'PATCH', { favorite: value });
    expect(await (await favorite(true)).json()).toMatchObject({ favorite: true });
    const response = await app.request('/workout/exercises/ranked?time_budget=low');
    const ranked = await response.json<{ id: string; target_sets: number; total_time_seconds: number }[]>();
    expect(response.status).toBe(200);
    expect(ranked.reduce((n, row) => n + row.total_time_seconds, 0)).toBeLessThanOrEqual(1800);
    const preview = await (await app.request('/workout/session/preview', 'POST', {}))
      .json<{ blocks: { exercises: { exercise_id: string; target_sets: number }[] }[] }>();
    expect(Object.fromEntries(preview.blocks.flatMap(block => block.exercises.map(ex => [ex.exercise_id, ex.target_sets]))))
      .toEqual(Object.fromEntries(ranked.map(row => [row.id, row.target_sets])));
    const catalog = await (await app.request('/workout/exercises/selectable')).json();
    expect(catalog).toEqual(expect.arrayContaining([expect.objectContaining({
      id: 'bench_barbell', target_sets: 3, seeded_weights: [61, 62, 63], last_exercise_weight: 66,
    })]));
    expect(await (await favorite(false)).json()).toMatchObject({ favorite: false });
    expect((await app.request('/workout/exercises/ranked?time_budget=bogus')).status).toBe(422);
    expect(await (await app.request('/workout/session/active')).json()).toMatchObject(active);
  } finally { app.close(); }
});
