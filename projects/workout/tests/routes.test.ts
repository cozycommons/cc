import { expect, test } from 'vitest';
import { harness } from './harness';

test('legacy prefix and canonical prefix return the same workout data', async () => {
  const app = harness();
  try {
    for (const path of ['/health', '/exercises', '/exercises/detail', '/exercises/preferences', '/profile', '/session/active']) {
      const first = await app.request('/workout' + path);
      const second = await app.request('/api/workout' + path);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.headers.get('Cache-Control')).toBe('no-store');
      expect(await second.json()).toEqual(await first.json());
    }
  } finally { app.close(); }
});

test('preview alternatives and swaps share the original preview id and block index', async () => {
  const app = harness();
  try {
    const call = (path: string, method: string, body: unknown) => app.request('/api/workout/session/' + path, method, body);
    const original = await call('preview', 'POST', { time_budget: 'medium' });
    const preview = await original.json<{ session_id: string; blocks: { block_index: number; exercises: { exercise_id: string }[] }[] }>();
    expect(preview.blocks.length).toBeGreaterThan(0);
    const block = preview.blocks[0];
    const exercise_id = block.exercises[0].exercise_id;
    const { session_id } = preview;
    const { block_index } = block;
    const choices = await call('swap/alternatives', 'POST', { session_id, block_index, exercise_id });
    expect(choices.status).toBe(200);
    expect(await choices.json()).toHaveProperty('alternatives');
    const proposed = { session_id, block_index, old_exercise_id: exercise_id, new_exercise_id: 'does-not-exist' };
    const invalid = await call('swap/apply', 'POST', proposed);
    expect(invalid.status).toBe(404);
    expect(await invalid.json()).toEqual({ detail: 'Exercise does-not-exist not found' });
    const selected = exercise_id === 'pullup' ? 'bench_barbell' : 'pullup';
    const applied = await call('swap/apply', 'POST', { ...proposed, new_exercise_id: selected });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ session_id, blocks: expect.arrayContaining([expect.objectContaining({
      block_index, exercises: expect.arrayContaining([expect.objectContaining({ exercise_id: selected })]),
    })]) });
  } finally { app.close(); }
});

test('profile updates, activity edits and active-session deletion persist through their routes', async () => {
  const app = harness();
  try {
    const selected = { disabled_exercise_ids: ['pullup', 'pullup'], working_time_per_set_seconds: 110 };
    const profile = await app.request('/api/workout/profile', 'PUT', selected);
    expect(await profile.json()).toEqual({ disabled_exercise_ids: ['pullup'], working_time_per_set_seconds: 110 });

    const active = { session_id: 'active', session: { blocks: [] }, progress: { round: 1 } };
    expect((await app.request('/api/workout/session/active', 'PUT', active)).status).toBe(200);
    expect((await app.request('/api/workout/session/active?session_id=other', 'DELETE')).status).toBe(200);
    expect(await (await app.request('/api/workout/session/active')).json()).toMatchObject(active);
    expect((await app.request('/api/workout/session/active?session_id=active', 'DELETE')).status).toBe(200);
    expect(await (await app.request('/api/workout/session/active')).json()).toBeNull();

    const run = await (await app.request('/api/workout/activity/run', 'POST', { date: '2026-11-17', distance: 2, duration_minutes: 20 }))
      .json<{ id: string }>();
    const edit = { activity_type: 'run', date: '2026-11-18', distance: 3, duration_minutes: 30, note: 'Edited route' };
    expect((await app.request('/api/workout/activity/' + run.id, 'PATCH', edit)).status).toBe(200);
    const read = await app.request('/api/workout/activity/log?start_date=2026-11-18&end_date=2026-11-18');
    expect(await read.json()).toMatchObject([{ ...edit, id: run.id }]);
  } finally { app.close(); }
});
