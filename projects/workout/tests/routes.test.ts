import { expect, test, vi } from 'vitest';
import { tables, userId } from '../src/repository';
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

test('activity log uses one session query and preserves first-row and date matching semantics', async () => {
  const app = harness();
  try {
    const put = (table: string, key: string, payload: Record<string, unknown>, owner = userId) => {
      app.db.prepare('INSERT INTO workout_rows VALUES (?, ?, ?)')
        .run(table, key, JSON.stringify({ user_id: owner, ...payload }));
    };
    const date = '2026-11-17';
    const set = { exercise_id: 'pullup', reps: 8 };
    const activity = (id: string, session_id: string, activity_date = date) => {
      put(tables.activities, id, { id, session_id, activity_date, activity_type: 'lift' });
    };

    activity('matching', 'duplicate');
    activity('also-matching', 'duplicate');
    activity('wrong-date', 'mismatch');
    activity('removed', 'deleted');
    activity('foreign', 'foreign');
    activity('missing-date', 'undated');
    put(tables.sessions, 'foreign-first', {
      session_id: 'duplicate', session_date: date, completed_sets: [{ exercise_id: 'pullup', reps: 99 }],
    }, 'another-user');
    put(tables.sessions, 'first', { session_id: 'duplicate', session_date: date, completed_sets: [set] });
    put(tables.sessions, 'second', { session_id: 'duplicate', session_date: date, completed_sets: [] });
    put(tables.sessions, 'mismatched-first', { session_id: 'mismatch', session_date: '2026-11-16', completed_sets: [set] });
    put(tables.sessions, 'mismatched-second', { session_id: 'mismatch', session_date: date, completed_sets: [set] });
    put(tables.sessions, 'deleted', { session_id: 'deleted', session_date: date, completed_sets: [set], deleted_at: date });
    put(tables.sessions, 'foreign', { session_id: 'foreign', session_date: date, completed_sets: [set] }, 'another-user');
    put(tables.sessions, 'undated', { session_id: 'undated', completed_sets: [set] });

    const queries = vi.spyOn(app.storage, 'query');
    const response = await app.request('/workout/activity/log?start_date=2026-11-01&end_date=2026-11-30');
    expect(response.status).toBe(200);
    const rows = await response.json<{ id: string; completed_sets?: unknown[] }[]>();
    expect(rows.map(row => [row.id, row.completed_sets])).toEqual([
      ['matching', [expect.objectContaining({ ...set, exercise_name: expect.any(String) })]],
      ['also-matching', [expect.objectContaining(set)]],
      ['wrong-date', undefined],
      ['removed', undefined],
      ['foreign', undefined],
      ['missing-date', [expect.objectContaining(set)]],
    ]);
    expect(queries.mock.calls.filter(([, table]) => table === tables.sessions)).toHaveLength(1);
  } finally { app.close(); }
});


test('activity log enriches more than 1,000 distinct lift sessions in one SQLite query', async () => {
  const app = harness();
  try {
    const count = 1_025;
    const date = '2026-11-17';
    const insert = app.db.prepare('INSERT INTO workout_rows VALUES (?, ?, ?)');
    app.storage.transaction(() => {
      for (let index = 0; index < count; index++) {
        const session_id = `lift-${index}`;
        insert.run(tables.sessions, session_id, JSON.stringify({
          session_id, user_id: userId, session_date: date, completed_sets: [{ exercise_id: 'pullup', reps: index + 1 }],
        }));
        insert.run(tables.activities, session_id, JSON.stringify({
          id: session_id, session_id, user_id: userId, activity_date: date, activity_type: 'lift',
        }));
      }
    });
    const queries = vi.spyOn(app.storage, 'query');
    const response = await app.request(`/workout/activity/log?start_date=${date}&end_date=${date}`);
    expect(response.status).toBe(200);
    const rows = await response.json<{ session_id: string; completed_sets: { reps: number }[] }[]>();
    expect(rows.map(row => [row.session_id, row.completed_sets[0]?.reps])).toEqual(
      Array.from({ length: count }, (_, index) => [`lift-${index}`, index + 1]),
    );
    const batch = queries.mock.calls.filter(([, table]) => table === tables.sessions);
    expect(batch).toHaveLength(1);
    expect(batch[0].length).toBeLessThan(10);
  } finally { app.close(); }
});

test('out-of-order teardown writes preserve progress and cannot undo a discard from the same writer', async () => {
  const app = harness();
  try {
    const path = '/workout/session/active';
    const writer_id = '00000000-0000-4000-8000-000000000001';
    const write = (session_id: string, revision: number) => app.request(path, 'PUT', {
      session_id, writer_id, revision, session: {}, progress: { round: revision },
    });
    expect((await app.request(`${path}?session_id=discarded&writer_id=${writer_id}`, 'DELETE')).status).toBe(200);
    expect(await (await write('discarded', 1)).json()).toBeNull();
    expect(await (await app.request(path)).json()).toBeNull();

    expect((await write('continued', 3)).status).toBe(200);
    expect((await write('continued', 2)).status).toBe(200);
    expect(await (await app.request(path)).json()).toMatchObject({ session_id: 'continued', progress: { round: 3 } });
    expect((await app.request(`${path}?session_id=continued&writer_id=${writer_id}`, 'DELETE')).status).toBe(200);
    expect(await (await write('continued', 3)).json()).toBeNull();
    expect((await write('next', 4)).status).toBe(200);
    expect((await write('continued', 3)).status).toBe(200);
    expect(await (await app.request(path)).json()).toMatchObject({ session_id: 'next', progress: { round: 4 } });
  } finally { app.close(); }
});
